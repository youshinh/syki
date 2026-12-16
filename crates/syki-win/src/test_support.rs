//! Shared crate-internal test fixtures and sidecar helpers.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Barrier;
use std::time::Duration;

use crate::llama_sidecar::LlamaSidecar;

/// Builds a valid uncompressed (STORE) ZIP archive in memory from `(name, bytes)` pairs.
pub(crate) fn make_stored_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut body = Vec::new();
    let mut cd = Vec::new();
    for (name, data) in entries {
        let off = body.len() as u32;
        let nb = name.as_bytes();
        body.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
        body.extend_from_slice(&20u16.to_le_bytes());
        body.extend_from_slice(&0u16.to_le_bytes());
        body.extend_from_slice(&0u16.to_le_bytes());
        body.extend_from_slice(&0u32.to_le_bytes());
        body.extend_from_slice(&0u32.to_le_bytes());
        body.extend_from_slice(&(data.len() as u32).to_le_bytes());
        body.extend_from_slice(&(data.len() as u32).to_le_bytes());
        body.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        body.extend_from_slice(&0u16.to_le_bytes());
        body.extend_from_slice(nb);
        body.extend_from_slice(data);

        cd.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
        cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
        cd.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&off.to_le_bytes());
        cd.extend_from_slice(nb);
    }
    let cd_off = body.len() as u32;
    let cd_size = cd.len() as u32;
    body.extend_from_slice(&cd);
    body.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    body.extend_from_slice(&0u16.to_le_bytes());
    body.extend_from_slice(&0u16.to_le_bytes());
    body.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    body.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    body.extend_from_slice(&cd_size.to_le_bytes());
    body.extend_from_slice(&cd_off.to_le_bytes());
    body.extend_from_slice(&0u16.to_le_bytes());
    body
}

/// Spawns a long-lived dummy child process with stdio redirected to null.
pub(crate) fn spawn_dummy_child() -> Result<Child, String> {
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let mut c = Command::new("ping");
        c.args(["-n", "30", "127.0.0.1"]);
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        c.creation_flags(CREATE_NO_WINDOW);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("sleep");
        c.arg("30");
        c
    };
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("failed to spawn dummy child: {e}"))
}

/// Verifies that two concurrent cold-start callers spawn only one child process and receive the same URL.
pub(crate) fn assert_concurrent_sidecar_startup(
    sidecar: &LlamaSidecar,
    model_path: &str,
) -> String {
    let spawn_count = AtomicUsize::new(0);
    let start_barrier = Barrier::new(2);
    let model = PathBuf::from(model_path);

    let (lease1, lease2) = std::thread::scope(|s| {
        let mut handles = Vec::with_capacity(2);
        for _ in 0..2 {
            let mp = model.clone();
            let spawn_ref = &spawn_count;
            let barrier_ref = &start_barrier;
            handles.push(s.spawn(move || {
                barrier_ref.wait();
                sidecar.ensure_running_with(
                    mp,
                    |_, _| {
                        spawn_ref.fetch_add(1, Ordering::SeqCst);
                        spawn_dummy_child()
                    },
                    |_, _, _| {
                        std::thread::sleep(Duration::from_millis(150));
                        Ok(())
                    },
                )
            }));
        }
        let lease1 = handles
            .remove(0)
            .join()
            .expect("thread 1 panicked")
            .unwrap();
        let lease2 = handles
            .remove(0)
            .join()
            .expect("thread 2 panicked")
            .unwrap();
        (lease1, lease2)
    });

    assert_eq!(
        lease1.url(),
        lease2.url(),
        "both concurrent callers must receive the same URL"
    );
    assert_eq!(
        spawn_count.load(Ordering::SeqCst),
        1,
        "concurrent cold starts must spawn only one child process"
    );
    lease1.url().to_string()
}
