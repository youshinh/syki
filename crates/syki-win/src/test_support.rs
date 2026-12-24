//! Shared crate-internal test fixtures and sidecar helpers.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard, OnceLock};

use crate::rpc_dispatch::EventSender;
use syki_core::rpc::RpcEvent;

static TEMP_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

/// RAII temporary directory under `std::env::temp_dir()` that removes itself on drop.
pub(crate) struct TempTestDir {
    path: PathBuf,
}

impl TempTestDir {
    /// Creates a uniquely named empty directory with the given prefix.
    pub(crate) fn new(prefix: &str) -> Self {
        let seq = TEMP_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("{prefix}-{}-{seq}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("create temp test dir");
        Self { path }
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn to_path_buf(&self) -> PathBuf {
        self.path.clone()
    }
}

impl AsRef<Path> for TempTestDir {
    fn as_ref(&self) -> &Path {
        &self.path
    }
}

impl std::ops::Deref for TempTestDir {
    type Target = Path;

    fn deref(&self) -> &Self::Target {
        &self.path
    }
}

impl Drop for TempTestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// RAII guard that captures an environment variable and restores it on drop.
pub(crate) struct EnvVarGuard {
    key: &'static str,
    prev: Option<OsString>,
}

impl EnvVarGuard {
    /// Captures the current value of `key` without modifying it and restores it on drop.
    pub(crate) fn capture(key: &'static str) -> Self {
        let prev = std::env::var_os(key);
        Self { key, prev }
    }

    /// Sets `key` to `value` and restores the previous value on drop.
    #[allow(dead_code)]
    pub(crate) fn set(key: &'static str, value: impl AsRef<OsStr>) -> Self {
        let guard = Self::capture(key);
        std::env::set_var(key, value);
        guard
    }

    /// Removes `key` and restores the previous value on drop.
    #[allow(dead_code)]
    pub(crate) fn remove(key: &'static str) -> Self {
        let guard = Self::capture(key);
        std::env::remove_var(key);
        guard
    }
}

impl Drop for EnvVarGuard {
    fn drop(&mut self) {
        match &self.prev {
            Some(v) => std::env::set_var(self.key, v),
            None => std::env::remove_var(self.key),
        }
    }
}

/// Creates a paired `EventSender` callback and `mpsc::Receiver<RpcEvent>`.
pub(crate) fn event_sender_channel() -> (EventSender, mpsc::Receiver<RpcEvent>) {
    let (tx, rx) = mpsc::channel::<RpcEvent>();
    let sender: EventSender = Arc::new(move |ev| {
        let _ = tx.send(ev);
    });
    (sender, rx)
}

/// Serializes crate tests that mutate process-global local AI sidecar singletons.
pub(crate) fn sidecar_test_serial_lock() -> MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// Builds a valid ZIP archive in memory from `(name, bytes, deflate)` tuples.
/// When `deflate` is `true`, the entry payload is compressed using raw DEFLATE (method 8);
/// otherwise it is stored uncompressed (method 0).
pub(crate) fn make_zip(entries: &[(&str, &[u8], bool)]) -> Vec<u8> {
    use std::io::Write;
    let mut body = Vec::new();
    let mut cd = Vec::new();
    for (name, data, deflate) in entries {
        let off = body.len() as u32;
        let nb = name.as_bytes();
        let (method, payload): (u16, Vec<u8>) = if *deflate {
            let mut enc =
                flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
            enc.write_all(data).unwrap();
            (8, enc.finish().unwrap())
        } else {
            (0, data.to_vec())
        };

        body.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
        body.extend_from_slice(&20u16.to_le_bytes());
        body.extend_from_slice(&0u16.to_le_bytes());
        body.extend_from_slice(&method.to_le_bytes());
        body.extend_from_slice(&0u32.to_le_bytes());
        body.extend_from_slice(&0u32.to_le_bytes());
        body.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        body.extend_from_slice(&(data.len() as u32).to_le_bytes());
        body.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        body.extend_from_slice(&0u16.to_le_bytes());
        body.extend_from_slice(nb);
        body.extend_from_slice(&payload);

        cd.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&method.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&(payload.len() as u32).to_le_bytes());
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

/// Builds a valid uncompressed (STORE) ZIP archive in memory from `(name, bytes)` pairs.
pub(crate) fn make_stored_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mixed: Vec<(&str, &[u8], bool)> = entries
        .iter()
        .map(|&(name, data)| (name, data, false))
        .collect();
    make_zip(&mixed)
}

/// Creates a directory symlink pointing `link` to `target` across Unix and Windows.
pub(crate) fn create_dir_symlink(target: &Path, link: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link)
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_dir(target, link)
    }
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
