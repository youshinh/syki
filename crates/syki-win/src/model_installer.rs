//! Shared lifecycle runner and verified download helpers for offline AI model installers.
//!
//! Consolidates atomic concurrency guards, `Drop`-based cleanup, `RpcEvent` emission,
//! and SHA-256 verified download step dispatch while keeping `verified_download.rs`
//! decoupled from RPC and threading concerns.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;

use serde_json::json;
use syki_core::rpc::RpcEvent;

use crate::host_lifecycle::TaskGuardToken;
use crate::rpc_dispatch::EventSender;

/// Sentinel error string returned by verified and streaming downloaders when canceled.
pub const CANCELED_SENTINEL: &str = "__CANCELED__";

/// Shared `llama-server.exe` runtime archive metadata used by managed local AI installers.
pub const LLAMA_RUNTIME_FILE: &str = "llama-server.exe";
pub const LLAMA_RUNTIME_URL: &str =
    "https://github.com/ggml-org/llama.cpp/releases/download/b12818/llama-b12818-bin-win-cpu-x64.zip";
pub const LLAMA_RUNTIME_SHA256: &str =
    "cc1e850be7b46be0e1e425c7c6df7eb2608970748862fd120611a1cd263e9d94";
pub const LLAMA_RUNTIME_SIZE: u64 = 25_368_893;
pub const LLAMA_RUNTIME_PATTERNS: &[&str] = &["llama-server.exe", "*.dll", "LICENSE*"];

/// Shared atomic installation state for a single offline AI installer module.
pub struct InstallState {
    in_progress: AtomicBool,
    cancelled: AtomicBool,
}

impl InstallState {
    pub const fn new() -> Self {
        Self {
            in_progress: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
        }
    }

    pub fn is_in_progress(&self) -> bool {
        self.in_progress.load(Ordering::Acquire)
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    pub fn cancel_if_running(&self) -> bool {
        if self.in_progress.load(Ordering::Acquire) {
            self.cancelled.store(true, Ordering::Release);
            true
        } else {
            false
        }
    }

    pub fn cancel_flag(&self) -> &AtomicBool {
        &self.cancelled
    }
}

/// Emits structured installer progress/status `RpcEvent`s for a fixed topic and request ID.
pub struct InstallEmitter {
    topic: &'static str,
    req_id: String,
    sender: Option<EventSender>,
}

impl InstallEmitter {
    pub fn new(topic: &'static str, req_id: String, sender: Option<EventSender>) -> Self {
        Self {
            topic,
            req_id,
            sender,
        }
    }

    pub fn emit(&self, stage: &str, state: &str, done: u64, total: u64, message: &str) {
        if let Some(ref tx) = self.sender {
            tx(RpcEvent {
                topic: self.topic.to_string(),
                payload: json!({
                    "reqId": self.req_id,
                    "stage": stage,
                    "state": state,
                    "done": done,
                    "total": total,
                    "message": message
                }),
            });
        }
    }
}

/// Outcome error for a verified download step distinguishing cancellation from failure.
#[derive(Debug, PartialEq, Eq)]
pub enum StepError {
    Canceled,
    Failed(String),
}

/// Parameters for downloading and extracting a SHA-256 verified ZIP archive.
pub struct VerifiedZipStep<'a> {
    pub url: &'a str,
    pub expected_sha256: &'a str,
    pub expected_size: u64,
    pub user_agent: &'a str,
    pub patterns: &'a [&'a str],
}

/// Parameters for downloading, extracting, and verifying the shared `llama-server.exe` runtime.
pub struct LlamaRuntimeStep<'a> {
    pub done: u64,
    pub total: u64,
    pub error_total: u64,
    pub use_stream_total: bool,
    pub label: &'a str,
    pub user_agent: &'a str,
    pub error_prefix: &'a str,
}

/// Parameters for downloading a SHA-256 verified file and swapping it into place.
pub struct VerifiedFileStep<'a> {
    pub stage: &'a str,
    pub done: u64,
    pub total: u64,
    pub label: &'a str,
    pub url: &'a str,
    pub expected_sha256: &'a str,
    pub expected_size: u64,
    pub user_agent: &'a str,
    pub tmp_path: &'a Path,
    pub dest_path: &'a Path,
}

/// Context passed to an installer worker closure inside `spawn_install`.
pub struct InstallContext {
    state: &'static InstallState,
    emitter: InstallEmitter,
    dir: PathBuf,
}

impl InstallContext {
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn cancel_flag(&self) -> &'static AtomicBool {
        self.state.cancel_flag()
    }

    pub fn emit(&self, stage: &str, state: &str, done: u64, total: u64, message: &str) {
        self.emitter.emit(stage, state, done, total, message);
    }

    /// Emits `"canceled"` with an empty message for `"__CANCELED__"`, or `"error"` otherwise.
    pub fn emit_step_error(&self, stage: &str, done: u64, total: u64, err: &str) {
        if err == CANCELED_SENTINEL {
            self.emit(stage, "canceled", done, total, "");
        } else {
            self.emit(stage, "error", done, total, err);
        }
    }

    /// Downloads and extracts a SHA-256 verified ZIP archive into `self.dir()`.
    pub fn download_verified_zip<F>(
        &self,
        step: &VerifiedZipStep<'_>,
        on_progress: F,
    ) -> Result<(), StepError>
    where
        F: FnMut(u64, u64),
    {
        match crate::verified_download::download_and_extract_verified_zip(
            step.url,
            step.expected_sha256,
            step.expected_size,
            step.user_agent,
            self.cancel_flag(),
            &self.dir,
            step.patterns,
            on_progress,
        ) {
            Ok(()) => Ok(()),
            Err(e) if e == CANCELED_SENTINEL => Err(StepError::Canceled),
            Err(e) => Err(StepError::Failed(e)),
        }
    }

    /// Downloads, extracts, and verifies the shared `llama-server.exe` runtime archive,
    /// emitting progress, `"canceled"`, and `"error"` events on the `"runtime"` stage.
    /// Returns `true` only when extraction succeeds and `llama-server.exe` is present.
    pub fn run_llama_runtime_step(&self, step: &LlamaRuntimeStep<'_>) -> bool {
        self.run_llama_runtime_step_with_zip(
            step,
            &VerifiedZipStep {
                url: LLAMA_RUNTIME_URL,
                expected_sha256: LLAMA_RUNTIME_SHA256,
                expected_size: LLAMA_RUNTIME_SIZE,
                user_agent: step.user_agent,
                patterns: LLAMA_RUNTIME_PATTERNS,
            },
        )
    }

    fn run_llama_runtime_step_with_zip(
        &self,
        step: &LlamaRuntimeStep<'_>,
        zip: &VerifiedZipStep<'_>,
    ) -> bool {
        self.emit("runtime", "progress", step.done, step.total, step.label);
        match self.download_verified_zip(zip, |d, t| {
            let total = if step.use_stream_total && t > 0 {
                t
            } else {
                step.total
            };
            self.emit("runtime", "progress", step.done + d, total, step.label);
        }) {
            Ok(()) => {}
            Err(StepError::Canceled) => {
                self.emit("runtime", "canceled", step.done, step.total, "");
                return false;
            }
            Err(StepError::Failed(e)) => {
                let msg = if step.error_prefix.is_empty() {
                    e
                } else {
                    format!("{}{e}", step.error_prefix)
                };
                self.emit("runtime", "error", step.done, step.error_total, &msg);
                return false;
            }
        }
        if !self.dir.join(LLAMA_RUNTIME_FILE).is_file() {
            let msg = format!(
                "{}{LLAMA_RUNTIME_FILE} not found in runtime archive",
                step.error_prefix
            );
            self.emit("runtime", "error", step.done, step.error_total, &msg);
            return false;
        }
        true
    }

    /// Emits initial progress, downloads a SHA-256 verified file into `step.tmp_path`,
    /// atomically swaps it into `step.dest_path` (cleaning up `tmp_path` on rename error),
    /// and dispatches `"canceled"` or `"error"` events on failure. Returns `true` on success.
    pub fn run_verified_file_step<F>(&self, step: &VerifiedFileStep<'_>, on_progress: F) -> bool
    where
        F: FnMut(u64, u64),
    {
        self.emit(step.stage, "progress", step.done, step.total, step.label);
        match crate::verified_download::download_verified(
            step.url,
            step.expected_sha256,
            step.expected_size,
            step.user_agent,
            self.cancel_flag(),
            Some(step.tmp_path),
            on_progress,
        ) {
            Ok(_) => {
                if let Err(e) = replace_file_from_temp(step.tmp_path, step.dest_path) {
                    self.emit(step.stage, "error", step.done, step.total, &e);
                    return false;
                }
                true
            }
            Err(e) => {
                self.emit_step_error(step.stage, step.done, step.total, &e);
                false
            }
        }
    }
}

/// Replaces `dest_path` with `tmp_path`, removing `tmp_path` if the rename fails.
pub fn replace_file_from_temp(tmp_path: &Path, dest_path: &Path) -> Result<(), String> {
    let _ = std::fs::remove_file(dest_path);
    if let Err(e) = std::fs::rename(tmp_path, dest_path) {
        let _ = std::fs::remove_file(tmp_path);
        return Err(e.to_string());
    }
    Ok(())
}

/// Acquires `state`, resets its cancel flag, ensures `install_dir` exists on a worker thread
/// guarded by a `Drop`-based `ResetGuard`, and invokes `run` with an `InstallContext`.
///
/// Emits an `"init"` / `"error"` event with `busy_message` and returns `None` if an install is
/// already running for `state`.
#[cfg(test)]
pub fn spawn_install<F>(
    state: &'static InstallState,
    topic: &'static str,
    busy_message: &'static str,
    req_id: String,
    sender: Option<EventSender>,
    install_dir: PathBuf,
    run: F,
) -> Option<JoinHandle<()>>
where
    F: FnOnce(&InstallContext) + Send + 'static,
{
    spawn_install_with_guard(
        state,
        topic,
        busy_message,
        req_id,
        sender,
        install_dir,
        None,
        run,
    )
}

/// Same as [`spawn_install`], moving an optional RAII [`TaskGuardToken`] into the
/// worker thread so idle detach is suppressed until installation completes, cancels, or panics.
#[allow(clippy::too_many_arguments)]
pub fn spawn_install_with_guard<F>(
    state: &'static InstallState,
    topic: &'static str,
    busy_message: &'static str,
    req_id: String,
    sender: Option<EventSender>,
    install_dir: PathBuf,
    task_guard: Option<TaskGuardToken>,
    run: F,
) -> Option<JoinHandle<()>>
where
    F: FnOnce(&InstallContext) + Send + 'static,
{
    let emitter = InstallEmitter::new(topic, req_id, sender);
    if state
        .in_progress
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        emitter.emit("init", "error", 0, 0, busy_message);
        return None;
    }

    state.cancelled.store(false, Ordering::Release);
    let handle = std::thread::spawn(move || {
        let _task_guard = task_guard;
        struct ResetGuard(&'static InstallState);
        impl Drop for ResetGuard {
            fn drop(&mut self) {
                self.0.in_progress.store(false, Ordering::Release);
            }
        }
        let _guard = ResetGuard(state);

        if let Err(e) = std::fs::create_dir_all(&install_dir) {
            emitter.emit("init", "error", 0, 0, &e.to_string());
            return;
        }

        let ctx = InstallContext {
            state,
            emitter,
            dir: install_dir,
        };
        run(&ctx);
    });
    Some(handle)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Barrier, Mutex};
    use std::time::{SystemTime, UNIX_EPOCH};

    use sha2::{Digest, Sha256};

    fn temp_test_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-model-installer-{prefix}-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn capture_sender() -> (Arc<Mutex<Vec<RpcEvent>>>, Option<EventSender>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let events_clone = Arc::clone(&events);
        let sender: EventSender = Arc::new(move |ev: RpcEvent| {
            events_clone.lock().unwrap().push(ev);
        });
        (events, Some(sender))
    }

    fn sha256_hex(data: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(data);
        format!("{:x}", h.finalize())
    }

    #[test]
    fn busy_rejection_emits_init_error_without_spawning() {
        static STATE: InstallState = InstallState::new();
        let dir = temp_test_dir("busy");
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));

        let entered_w = Arc::clone(&entered);
        let release_w = Arc::clone(&release);
        let h1 = spawn_install(
            &STATE,
            "test:install",
            "Already installing test",
            "req-1".to_string(),
            None,
            dir.clone(),
            move |_ctx| {
                entered_w.wait();
                release_w.wait();
            },
        )
        .expect("first install should spawn");

        entered.wait();
        assert!(STATE.is_in_progress());

        let (events, sender) = capture_sender();
        let h2 = spawn_install(
            &STATE,
            "test:install",
            "Already installing test",
            "req-2".to_string(),
            sender,
            dir.clone(),
            |_ctx| panic!("second worker must not run"),
        );
        assert!(h2.is_none());

        release.wait();
        h1.join().unwrap();
        assert!(!STATE.is_in_progress());

        let evs = events.lock().unwrap();
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].topic, "test:install");
        assert_eq!(evs[0].payload["reqId"], "req-2");
        assert_eq!(evs[0].payload["stage"], "init");
        assert_eq!(evs[0].payload["state"], "error");
        assert_eq!(evs[0].payload["done"], 0);
        assert_eq!(evs[0].payload["total"], 0);
        assert_eq!(evs[0].payload["message"], "Already installing test");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reset_guard_clears_in_progress_on_worker_panic() {
        static STATE: InstallState = InstallState::new();
        let dir = temp_test_dir("panic");

        let handle = spawn_install(
            &STATE,
            "test:install",
            "busy",
            "req-panic".to_string(),
            None,
            dir.clone(),
            |_ctx| {
                panic!("simulated installer crash");
            },
        )
        .expect("worker should spawn");

        assert!(handle.join().is_err());
        assert!(
            !STATE.is_in_progress(),
            "ResetGuard must clear in_progress even after panic"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn create_dir_all_failure_emits_init_error_and_skips_worker() {
        static STATE: InstallState = InstallState::new();
        let dir = temp_test_dir("mkdir-fail");
        let blocking_file = dir.join("not-a-directory");
        std::fs::write(&blocking_file, b"file").unwrap();
        let invalid_install_dir = blocking_file.join("child");

        let (events, sender) = capture_sender();
        let worker_called = Arc::new(AtomicBool::new(false));
        let worker_called_clone = Arc::clone(&worker_called);

        let handle = spawn_install(
            &STATE,
            "test:install",
            "busy",
            "req-mkdir".to_string(),
            sender,
            invalid_install_dir,
            move |_ctx| {
                worker_called_clone.store(true, Ordering::Release);
            },
        )
        .expect("worker should spawn");

        handle.join().unwrap();
        assert!(!STATE.is_in_progress());
        assert!(!worker_called.load(Ordering::Acquire));

        let evs = events.lock().unwrap();
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].topic, "test:install");
        assert_eq!(evs[0].payload["reqId"], "req-mkdir");
        assert_eq!(evs[0].payload["stage"], "init");
        assert_eq!(evs[0].payload["state"], "error");
        assert_eq!(evs[0].payload["done"], 0);
        assert_eq!(evs[0].payload["total"], 0);
        assert!(!evs[0].payload["message"].as_str().unwrap_or("").is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cancel_if_running_only_cancels_active_install() {
        static STATE: InstallState = InstallState::new();
        assert!(!STATE.cancel_if_running());
        assert!(!STATE.cancel_flag().load(Ordering::Acquire));

        let dir = temp_test_dir("cancel-if-running");
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));

        let entered_w = Arc::clone(&entered);
        let release_w = Arc::clone(&release);
        let handle = spawn_install(
            &STATE,
            "test:install",
            "busy",
            "req-cancel".to_string(),
            None,
            dir.clone(),
            move |ctx| {
                entered_w.wait();
                release_w.wait();
                assert!(ctx.cancel_flag().load(Ordering::Acquire));
            },
        )
        .expect("worker should spawn");

        entered.wait();
        assert!(STATE.cancel_if_running());
        assert!(STATE.cancel_flag().load(Ordering::Acquire));

        release.wait();
        handle.join().unwrap();
        assert!(!STATE.is_in_progress());
        assert!(!STATE.cancel_if_running());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn replace_file_from_temp_swaps_and_cleans_up_on_rename_error() {
        let dir = temp_test_dir("swap");
        let tmp = dir.join("model.tmp");
        let dest = dir.join("model.bin");

        std::fs::write(&dest, b"old-content").unwrap();
        std::fs::write(&tmp, b"new-content").unwrap();
        replace_file_from_temp(&tmp, &dest).expect("swap should succeed");
        assert_eq!(std::fs::read(&dest).unwrap(), b"new-content");
        assert!(!tmp.exists());

        // Rename fails when destination is a non-empty directory; temp file must be removed.
        let tmp2 = dir.join("model2.tmp");
        let dest_dir = dir.join("dest-dir");
        std::fs::create_dir_all(&dest_dir).unwrap();
        std::fs::write(dest_dir.join("keep"), b"x").unwrap();
        std::fs::write(&tmp2, b"payload").unwrap();

        let err = replace_file_from_temp(&tmp2, &dest_dir).unwrap_err();
        assert!(!err.is_empty());
        assert!(
            !tmp2.exists(),
            "temp file must be removed when rename fails"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn verified_file_step_swaps_on_match_and_handles_cancel_sentinel() {
        static STATE: InstallState = InstallState::new();
        let dir = temp_test_dir("file-step");
        let payload = b"verified-model-payload".to_vec();
        let expected_sha = sha256_hex(&payload);

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server_payload = payload.clone();
        let server = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req_buf = [0u8; 1024];
                let _ = stream.read(&mut req_buf);
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    server_payload.len()
                );
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.write_all(&server_payload);
                let _ = stream.flush();
            }
        });

        let (events, sender) = capture_sender();
        let url = format!("http://127.0.0.1:{port}/model.bin");
        let expected_size = payload.len() as u64;

        let handle = spawn_install(
            &STATE,
            "test:install",
            "busy",
            "req-file".to_string(),
            sender,
            dir.clone(),
            move |ctx| {
                let tmp = ctx.dir().join("model.part");
                let dest = ctx.dir().join("model.bin");
                let ok = ctx.run_verified_file_step(
                    &VerifiedFileStep {
                        stage: "model",
                        done: 0,
                        total: expected_size,
                        label: "model.bin",
                        url: &url,
                        expected_sha256: &expected_sha,
                        expected_size,
                        user_agent: "syki-test/1.0",
                        tmp_path: &tmp,
                        dest_path: &dest,
                    },
                    |d, t| ctx.emit("model", "progress", d, t, "model.bin"),
                );
                assert!(ok);
                assert!(!tmp.exists());
                assert_eq!(std::fs::read(&dest).unwrap(), payload);

                // Cancel before next step -> emits "canceled" with empty message
                ctx.cancel_flag().store(true, Ordering::Release);
                let tmp2 = ctx.dir().join("model2.part");
                let dest2 = ctx.dir().join("model2.bin");
                let ok2 = ctx.run_verified_file_step(
                    &VerifiedFileStep {
                        stage: "model",
                        done: expected_size,
                        total: expected_size,
                        label: "model2.bin",
                        url: &url,
                        expected_sha256: &expected_sha,
                        expected_size,
                        user_agent: "syki-test/1.0",
                        tmp_path: &tmp2,
                        dest_path: &dest2,
                    },
                    |_, _| {},
                );
                assert!(!ok2);
                assert!(!tmp2.exists());
                assert!(!dest2.exists());
            },
        )
        .expect("worker should spawn");

        handle.join().unwrap();
        let _ = server.join();

        let evs = events.lock().unwrap();
        let last = evs.last().expect("should emit canceled event");
        assert_eq!(last.payload["stage"], "model");
        assert_eq!(last.payload["state"], "canceled");
        assert_eq!(last.payload["done"], expected_size);
        assert_eq!(last.payload["total"], expected_size);
        assert_eq!(last.payload["message"], "");

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn make_stored_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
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

    fn serve_once(payload: Vec<u8>) -> (String, JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req_buf = [0u8; 1024];
                let _ = stream.read(&mut req_buf);
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    payload.len()
                );
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.write_all(&payload);
                let _ = stream.flush();
            }
        });
        (format!("http://127.0.0.1:{port}/runtime.zip"), handle)
    }

    #[test]
    fn llama_runtime_step_extracts_verified_archive_and_emits_progress() {
        static STATE: InstallState = InstallState::new();
        let dir = temp_test_dir("llama-ok");
        let zip_bytes = make_stored_zip(&[
            ("llama-server.exe", b"fake-llama-server"),
            ("ggml.dll", b"fake-ggml-dll"),
            ("LICENSE", b"MIT"),
            ("ignored.txt", b"should-not-extract"),
        ]);
        let zip_sha = sha256_hex(&zip_bytes);
        let zip_size = zip_bytes.len() as u64;
        let grand_total = zip_size + 1000;
        let (url, server) = serve_once(zip_bytes);

        let (events, sender) = capture_sender();
        let handle = spawn_install(
            &STATE,
            "ghost:install",
            "busy",
            "req-llama-ok".to_string(),
            sender,
            dir.clone(),
            move |ctx| {
                let ok = ctx.run_llama_runtime_step_with_zip(
                    &LlamaRuntimeStep {
                        done: 100,
                        total: grand_total,
                        error_total: grand_total,
                        use_stream_total: false,
                        label: "llama-server",
                        user_agent: "syki-test/1.0",
                        error_prefix: "",
                    },
                    &VerifiedZipStep {
                        url: &url,
                        expected_sha256: &zip_sha,
                        expected_size: zip_size,
                        user_agent: "syki-test/1.0",
                        patterns: LLAMA_RUNTIME_PATTERNS,
                    },
                );
                assert!(ok);
            },
        )
        .expect("worker should spawn");

        handle.join().unwrap();
        let _ = server.join();

        assert_eq!(
            std::fs::read(dir.join(LLAMA_RUNTIME_FILE)).unwrap(),
            b"fake-llama-server"
        );
        assert_eq!(
            std::fs::read(dir.join("ggml.dll")).unwrap(),
            b"fake-ggml-dll"
        );
        assert_eq!(std::fs::read(dir.join("LICENSE")).unwrap(), b"MIT");
        assert!(!dir.join("ignored.txt").exists());

        let evs = events.lock().unwrap();
        assert!(evs.len() >= 2, "expected initial and final progress events");
        assert_eq!(evs[0].topic, "ghost:install");
        assert_eq!(evs[0].payload["stage"], "runtime");
        assert_eq!(evs[0].payload["state"], "progress");
        assert_eq!(evs[0].payload["done"], 100);
        assert_eq!(evs[0].payload["total"], grand_total);
        assert_eq!(evs[0].payload["message"], "llama-server");

        let last = evs.last().unwrap();
        assert_eq!(last.payload["stage"], "runtime");
        assert_eq!(last.payload["state"], "progress");
        assert_eq!(last.payload["done"], 100 + zip_size);
        assert_eq!(last.payload["total"], grand_total);
        assert_eq!(last.payload["message"], "llama-server");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn llama_runtime_step_emits_canceled_with_empty_message_when_cancel_flag_set() {
        static STATE: InstallState = InstallState::new();
        let dir = temp_test_dir("llama-cancel");
        let zip_sha = sha256_hex(b"unused");

        let (events, sender) = capture_sender();
        let handle = spawn_install(
            &STATE,
            "decision:install",
            "busy",
            "req-llama-cancel".to_string(),
            sender,
            dir.clone(),
            move |ctx| {
                ctx.cancel_flag().store(true, Ordering::Release);
                let ok = ctx.run_llama_runtime_step_with_zip(
                    &LlamaRuntimeStep {
                        done: 0,
                        total: 5000,
                        error_total: 5000,
                        use_stream_total: false,
                        label: "llama-server",
                        user_agent: "syki-test/1.0",
                        error_prefix: "",
                    },
                    &VerifiedZipStep {
                        url: "http://127.0.0.1:1/unreachable.zip",
                        expected_sha256: &zip_sha,
                        expected_size: 5000,
                        user_agent: "syki-test/1.0",
                        patterns: LLAMA_RUNTIME_PATTERNS,
                    },
                );
                assert!(!ok);
            },
        )
        .expect("worker should spawn");

        handle.join().unwrap();
        assert!(!dir.join(LLAMA_RUNTIME_FILE).exists());

        let evs = events.lock().unwrap();
        let last = evs.last().expect("should emit canceled event");
        assert_eq!(last.topic, "decision:install");
        assert_eq!(last.payload["stage"], "runtime");
        assert_eq!(last.payload["state"], "canceled");
        assert_eq!(last.payload["done"], 0);
        assert_eq!(last.payload["total"], 5000);
        assert_eq!(last.payload["message"], "");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn llama_runtime_step_applies_custom_error_prefix_and_zero_error_total() {
        static STATE: InstallState = InstallState::new();
        let dir = temp_test_dir("llama-error-prefix");
        let payload = b"corrupted-runtime-zip".to_vec();
        let wrong_sha = sha256_hex(b"expected-something-else");
        let payload_size = payload.len() as u64;
        let (url, server) = serve_once(payload);

        let (events, sender) = capture_sender();
        let handle = spawn_install(
            &STATE,
            "lite:install",
            "busy",
            "req-llama-err".to_string(),
            sender,
            dir.clone(),
            move |ctx| {
                let ok = ctx.run_llama_runtime_step_with_zip(
                    &LlamaRuntimeStep {
                        done: 0,
                        total: payload_size,
                        error_total: 0,
                        use_stream_total: true,
                        label: "llama-server.exe",
                        user_agent: "syki-lite-installer/1.0",
                        error_prefix: "llama-server 取得失敗: ",
                    },
                    &VerifiedZipStep {
                        url: &url,
                        expected_sha256: &wrong_sha,
                        expected_size: payload_size,
                        user_agent: "syki-lite-installer/1.0",
                        patterns: LLAMA_RUNTIME_PATTERNS,
                    },
                );
                assert!(!ok);
            },
        )
        .expect("worker should spawn");

        handle.join().unwrap();
        let _ = server.join();

        let evs = events.lock().unwrap();
        let last = evs.last().expect("should emit error event");
        assert_eq!(last.topic, "lite:install");
        assert_eq!(last.payload["stage"], "runtime");
        assert_eq!(last.payload["state"], "error");
        assert_eq!(last.payload["done"], 0);
        assert_eq!(last.payload["total"], 0);
        let msg = last.payload["message"].as_str().unwrap();
        assert!(
            msg.starts_with("llama-server 取得失敗: "),
            "expected custom prefix, got: {msg}"
        );
        assert!(
            msg.contains("SHA-256 verification failed"),
            "expected SHA-256 detail, got: {msg}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn llama_runtime_step_fails_when_verified_archive_omits_binary() {
        static STATE: InstallState = InstallState::new();
        let dir = temp_test_dir("llama-missing-bin");
        let zip_bytes = make_stored_zip(&[("ggml.dll", b"dll-only"), ("LICENSE", b"MIT")]);
        let zip_sha = sha256_hex(&zip_bytes);
        let zip_size = zip_bytes.len() as u64;
        let (url, server) = serve_once(zip_bytes);

        let (events, sender) = capture_sender();
        let handle = spawn_install(
            &STATE,
            "lite:install",
            "busy",
            "req-llama-missing".to_string(),
            sender,
            dir.clone(),
            move |ctx| {
                let ok = ctx.run_llama_runtime_step_with_zip(
                    &LlamaRuntimeStep {
                        done: 0,
                        total: zip_size,
                        error_total: 0,
                        use_stream_total: true,
                        label: "llama-server.exe",
                        user_agent: "syki-lite-installer/1.0",
                        error_prefix: "llama-server 取得失敗: ",
                    },
                    &VerifiedZipStep {
                        url: &url,
                        expected_sha256: &zip_sha,
                        expected_size: zip_size,
                        user_agent: "syki-lite-installer/1.0",
                        patterns: LLAMA_RUNTIME_PATTERNS,
                    },
                );
                assert!(!ok);
            },
        )
        .expect("worker should spawn");

        handle.join().unwrap();
        let _ = server.join();

        assert!(dir.join("ggml.dll").is_file());
        assert!(!dir.join(LLAMA_RUNTIME_FILE).exists());

        let evs = events.lock().unwrap();
        let last = evs.last().expect("should emit error event");
        assert_eq!(last.topic, "lite:install");
        assert_eq!(last.payload["stage"], "runtime");
        assert_eq!(last.payload["state"], "error");
        assert_eq!(last.payload["done"], 0);
        assert_eq!(last.payload["total"], 0);
        assert_eq!(
            last.payload["message"],
            "llama-server 取得失敗: llama-server.exe not found in runtime archive"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn spawn_install_with_guard_holds_token_until_completion_and_releases_on_busy_or_panic() {
        static STATE: InstallState = InstallState::new();
        let dir = temp_test_dir("task-guard");
        let guard = crate::host_lifecycle::ActiveTaskGuard::new();
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let entered_w = Arc::clone(&entered);
        let release_w = Arc::clone(&release);

        let handle = spawn_install_with_guard(
            &STATE,
            "test:install",
            "busy",
            "req-guard-1".to_string(),
            None,
            dir.clone(),
            Some(guard.acquire()),
            move |_ctx| {
                entered_w.wait();
                release_w.wait();
            },
        )
        .expect("worker should spawn");

        entered.wait();
        assert!(guard.is_active());
        assert_eq!(guard.active_count(), 1);

        // Concurrent busy attempt must drop its token immediately without leaking count.
        let busy_handle = spawn_install_with_guard(
            &STATE,
            "test:install",
            "busy",
            "req-guard-busy".to_string(),
            None,
            dir.clone(),
            Some(guard.acquire()),
            |_ctx| {},
        );
        assert!(busy_handle.is_none());
        assert_eq!(guard.active_count(), 1);

        release.wait();
        handle.join().unwrap();
        assert_eq!(guard.active_count(), 0);
        assert!(!guard.is_active());

        // Panic inside worker must still release TaskGuardToken via Drop.
        let panic_handle = spawn_install_with_guard(
            &STATE,
            "test:install",
            "busy",
            "req-guard-panic".to_string(),
            None,
            dir.clone(),
            Some(guard.acquire()),
            |_ctx| {
                panic!("simulated installer panic");
            },
        )
        .expect("panic worker should spawn");
        assert!(panic_handle.join().is_err());
        assert_eq!(guard.active_count(), 0);
        assert!(!guard.is_active());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
