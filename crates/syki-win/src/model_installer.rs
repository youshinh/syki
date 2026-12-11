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

use crate::rpc_dispatch::EventSender;

/// Sentinel error string returned by verified and streaming downloaders when canceled.
pub const CANCELED_SENTINEL: &str = "__CANCELED__";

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

    /// Emits initial progress, downloads/extracts a verified ZIP archive, and dispatches
    /// `"canceled"` or `"error"` events on failure. Returns `true` on success.
    pub fn run_verified_zip_step<F>(
        &self,
        stage: &str,
        done: u64,
        total: u64,
        label: &str,
        step: &VerifiedZipStep<'_>,
        on_progress: F,
    ) -> bool
    where
        F: FnMut(u64, u64),
    {
        self.emit(stage, "progress", done, total, label);
        match self.download_verified_zip(step, on_progress) {
            Ok(()) => true,
            Err(StepError::Canceled) => {
                self.emit(stage, "canceled", done, total, "");
                false
            }
            Err(StepError::Failed(e)) => {
                self.emit(stage, "error", done, total, &e);
                false
            }
        }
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
}
