//! Shared lifecycle runner and verified download helpers for offline AI model installers.
//!
//! Consolidates atomic concurrency guards, `Drop`-based cleanup, `RpcEvent` emission,
//! and SHA-256 verified download step dispatch while keeping `verified_download.rs`
//! decoupled from RPC and threading concerns.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread::JoinHandle;

use serde_json::json;
use syki_core::rpc::RpcEvent;

use crate::host_lifecycle::TaskGuardToken;
use crate::rpc_dispatch::EventSender;

/// Sentinel error string returned by verified and streaming downloaders when canceled.
pub const CANCELED_SENTINEL: &str = "__CANCELED__";

/// Shared `llama-server.exe` runtime archive metadata used by managed local AI installers.
pub const LLAMA_RUNTIME_DIR_NAME: &str = "runtime";
pub const LLAMA_RUNTIME_FILE: &str = "llama-server.exe";
pub const LLAMA_RUNTIME_URL: &str =
    "https://github.com/ggml-org/llama.cpp/releases/download/b12818/llama-b12818-bin-win-cpu-x64.zip";
pub const LLAMA_RUNTIME_SHA256: &str =
    "cc1e850be7b46be0e1e425c7c6df7eb2608970748862fd120611a1cd263e9d94";
pub const LLAMA_RUNTIME_SIZE: u64 = 25_368_893;
pub const LLAMA_RUNTIME_PATTERNS: &[&str] = &["llama-server.exe", "*.dll", "LICENSE*"];

fn llama_runtime_install_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn current_exe_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
}

/// Returns the dedicated app-owned directory for the shared `llama-server.exe` runtime (`<data_dir>/runtime`).
pub fn runtime_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(LLAMA_RUNTIME_DIR_NAME)
}

/// Returns trusted app-owned directories searched for `llama-server.exe` in priority order:
/// 1. `<data_dir>/runtime` (dedicated shared runtime directory)
/// 2. `<exe_dir>/runtime` (portable shared runtime directory)
/// 3. Legacy feature folders under `<data_dir>` (`models`, `decision`, `ghost`)
/// 4. Legacy portable folders under `<exe_dir>` (`decision`, `ghost`, `models`, `<exe_dir>`)
pub fn trusted_llama_runtime_dirs(data_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(dd) = data_dir {
        dirs.push(runtime_dir(dd));
    }
    let exe_dir = current_exe_dir();
    if let Some(ref ed) = exe_dir {
        dirs.push(ed.join(LLAMA_RUNTIME_DIR_NAME));
    }
    if let Some(dd) = data_dir {
        dirs.push(dd.join("models"));
        dirs.push(dd.join("decision"));
        dirs.push(dd.join("ghost"));
    }
    if let Some(ed) = exe_dir {
        dirs.push(ed.join("decision"));
        dirs.push(ed.join("ghost"));
        dirs.push(ed.join("models"));
        dirs.push(ed);
    }
    dirs
}

/// Resolves `filename` from `dirs`, failing closed if canonicalization fails or a
/// symlink escapes its trusted directory, and returning the canonicalized file path.
pub(crate) fn resolve_in_trusted_dirs(dirs: &[PathBuf], filename: &str) -> Option<PathBuf> {
    for dir in dirs {
        let Ok(canonical_dir) = std::fs::canonicalize(dir) else {
            continue;
        };
        let candidate = canonical_dir.join(filename);
        if !candidate.is_file() {
            continue;
        }
        let Ok(canonical_file) = std::fs::canonicalize(&candidate) else {
            continue;
        };
        if canonical_file.starts_with(&canonical_dir) && canonical_file.is_file() {
            return Some(canonical_file);
        }
    }
    None
}

/// Resolves `bin_name` from [`trusted_llama_runtime_dirs`], rejecting symlinks that escape their trusted directory.
pub fn resolve_llama_runtime_path_for(data_dir: Option<&Path>, bin_name: &str) -> Option<PathBuf> {
    resolve_in_trusted_dirs(&trusted_llama_runtime_dirs(data_dir), bin_name)
}

/// Resolves `llama-server.exe` from [`trusted_llama_runtime_dirs`].
pub fn resolve_llama_runtime_path(data_dir: Option<&Path>) -> Option<PathBuf> {
    resolve_llama_runtime_path_for(data_dir, LLAMA_RUNTIME_FILE)
}

/// Returns `true` if any managed local AI model (`syki-lite`, `syki-diagram`,
/// `syki-decision`, or `syki-ghost`) is still installed under `data_dir`.
pub fn has_any_managed_local_model(data_dir: &Path) -> bool {
    let models_dir = data_dir.join("models");
    if crate::lite_sidecar::MANAGED_LITE_MODEL_FILES
        .iter()
        .copied()
        .chain(std::iter::once(crate::lite_sidecar::DIAGRAM_MODEL_FILE))
        .any(|f| models_dir.join(f).is_file() || data_dir.join(f).is_file())
    {
        return true;
    }
    if data_dir
        .join("decision")
        .join(crate::decision::DECISION_MODEL_FILE)
        .is_file()
        || models_dir
            .join(crate::decision::DECISION_MODEL_FILE)
            .is_file()
    {
        return true;
    }
    if data_dir
        .join("ghost")
        .join(crate::ghost::GHOST_MODEL_FILE)
        .is_file()
    {
        return true;
    }
    false
}

/// Migrates a legacy `llama-server.exe` (and its DLL/LICENSE files) out of `legacy_dir`
/// into `<data_dir>/runtime` when another managed local AI model still needs the runtime.
pub fn preserve_legacy_runtime_if_needed(data_dir: &Path, legacy_dir: &Path) -> Result<(), String> {
    let _lock = llama_runtime_install_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let rt_dir = runtime_dir(data_dir);
    if rt_dir.join(LLAMA_RUNTIME_FILE).is_file()
        || !legacy_dir.join(LLAMA_RUNTIME_FILE).is_file()
        || !has_any_managed_local_model(data_dir)
    {
        return Ok(());
    }
    std::fs::create_dir_all(&rt_dir).map_err(|e| e.to_string())?;
    let entries = std::fs::read_dir(legacy_dir).map_err(|e| e.to_string())?;
    for entry in entries.flatten() {
        let src = entry.path();
        if !src.is_file() {
            continue;
        }
        let Some(name) = src.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let lower = name.to_ascii_lowercase();
        let is_runtime_file =
            lower == LLAMA_RUNTIME_FILE || lower.ends_with(".dll") || lower.starts_with("license");
        if !is_runtime_file {
            continue;
        }
        let dst = rt_dir.join(name);
        if !dst.exists() {
            std::fs::copy(&src, &dst).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Removes `<data_dir>/runtime` when no managed local AI model remains installed under `data_dir`.
/// Serialized with [`llama_runtime_install_lock`] so it cannot race with concurrent installs.
pub fn cleanup_runtime_if_unused(data_dir: &Path) -> Result<(), String> {
    let _lock = llama_runtime_install_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if !has_any_managed_local_model(data_dir) {
        let rt_dir = runtime_dir(data_dir);
        if rt_dir.exists() {
            std::fs::remove_dir_all(&rt_dir).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Removes a managed local AI feature directory under `data_dir`, migrating any legacy
/// `llama-server.exe` runtime into `<data_dir>/runtime` if another managed model still
/// requires it, and cleaning up `<data_dir>/runtime` if no managed models remain.
pub fn remove_managed_model_dir(
    data_dir: &Path,
    feature_subdir: &str,
    model_file: &str,
) -> Result<(), String> {
    let dir = data_dir.join(feature_subdir);
    if dir.exists() {
        let model_path = dir.join(model_file);
        if model_path.is_file() {
            std::fs::remove_file(&model_path).map_err(|e| e.to_string())?;
        }
        preserve_legacy_runtime_if_needed(data_dir, &dir)?;
        std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    cleanup_runtime_if_unused(data_dir)?;
    Ok(())
}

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

/// Stable error code emitted when a concurrent local model installation is rejected.
pub const INSTALL_BUSY_CODE: &str = "MODEL_INSTALL_BUSY";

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

    pub fn emit_with_code(
        &self,
        stage: &str,
        state: &str,
        done: u64,
        total: u64,
        message: &str,
        code: &str,
    ) {
        if let Some(ref tx) = self.sender {
            tx(RpcEvent {
                topic: self.topic.to_string(),
                payload: json!({
                    "reqId": self.req_id,
                    "stage": stage,
                    "state": state,
                    "done": done,
                    "total": total,
                    "message": message,
                    "code": code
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

    /// Downloads and extracts a SHA-256 verified ZIP archive into `target_dir`.
    pub fn download_verified_zip_into<F>(
        &self,
        target_dir: &Path,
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
            target_dir,
            step.patterns,
            on_progress,
        ) {
            Ok(()) => Ok(()),
            Err(e) if e == CANCELED_SENTINEL => Err(StepError::Canceled),
            Err(e) => Err(StepError::Failed(e)),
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
        self.download_verified_zip_into(&self.dir, step, on_progress)
    }

    /// Downloads, extracts, and verifies the shared `llama-server.exe` runtime archive into
    /// `<data_dir>/runtime` under a process-wide shared lock so concurrent installers do not
    /// overwrite each other.
    pub fn run_shared_llama_runtime_step(
        &self,
        data_dir: &Path,
        step: &LlamaRuntimeStep<'_>,
    ) -> bool {
        let target_dir = runtime_dir(data_dir);
        self.run_llama_runtime_step_in_dir_with_zip(
            &target_dir,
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

    #[cfg(test)]
    fn run_llama_runtime_step_with_zip(
        &self,
        step: &LlamaRuntimeStep<'_>,
        zip: &VerifiedZipStep<'_>,
    ) -> bool {
        self.run_llama_runtime_step_in_dir_with_zip(&self.dir, step, zip)
    }

    fn run_llama_runtime_step_in_dir_with_zip(
        &self,
        target_dir: &Path,
        step: &LlamaRuntimeStep<'_>,
        zip: &VerifiedZipStep<'_>,
    ) -> bool {
        self.emit("runtime", "progress", step.done, step.total, step.label);
        let _lock = llama_runtime_install_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if self.cancel_flag().load(Ordering::Acquire) {
            self.emit("runtime", "canceled", step.done, step.total, "");
            return false;
        }
        if target_dir.join(LLAMA_RUNTIME_FILE).is_file() {
            let total = if step.use_stream_total && zip.expected_size > 0 {
                zip.expected_size
            } else {
                step.total
            };
            self.emit(
                "runtime",
                "progress",
                step.done + zip.expected_size,
                total,
                step.label,
            );
            return true;
        }
        if let Err(e) = std::fs::create_dir_all(target_dir) {
            let msg = if step.error_prefix.is_empty() {
                e.to_string()
            } else {
                format!("{}{e}", step.error_prefix)
            };
            self.emit("runtime", "error", step.done, step.error_total, &msg);
            return false;
        }
        match self.download_verified_zip_into(target_dir, zip, |d, t| {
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
        if !target_dir.join(LLAMA_RUNTIME_FILE).is_file() {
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
        let msg = if busy_message.is_empty() {
            INSTALL_BUSY_CODE
        } else {
            busy_message
        };
        emitter.emit_with_code("init", "error", 0, 0, msg, INSTALL_BUSY_CODE);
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
    use std::sync::{Arc, Barrier, Mutex};
    use std::time::{SystemTime, UNIX_EPOCH};

    use sha2::{Digest, Sha256};

    use crate::test_http::{spawn_one_shot_http_server, MockHttpResponse};
    use crate::test_support::make_stored_zip;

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
    fn busy_rejection_emits_stable_install_busy_code() {
        static STATE: InstallState = InstallState::new();
        let dir = temp_test_dir("busy-code");
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));

        let entered_w = Arc::clone(&entered);
        let release_w = Arc::clone(&release);
        let h1 = spawn_install_with_guard(
            &STATE,
            "lite:install",
            INSTALL_BUSY_CODE,
            "req-busy-1".to_string(),
            None,
            dir.clone(),
            None,
            move |_ctx| {
                entered_w.wait();
                release_w.wait();
            },
        )
        .expect("first install should spawn");

        entered.wait();
        let (events, sender) = capture_sender();
        let h2 = spawn_install_with_guard(
            &STATE,
            "lite:install",
            INSTALL_BUSY_CODE,
            "req-busy-2".to_string(),
            sender,
            dir.clone(),
            None,
            |_ctx| panic!("second worker must not run"),
        );
        assert!(h2.is_none());

        release.wait();
        h1.join().unwrap();

        let evs = events.lock().unwrap();
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].topic, "lite:install");
        assert_eq!(evs[0].payload["reqId"], "req-busy-2");
        assert_eq!(evs[0].payload["stage"], "init");
        assert_eq!(evs[0].payload["state"], "error");
        assert_eq!(evs[0].payload["code"], INSTALL_BUSY_CODE);
        assert_eq!(evs[0].payload["message"], INSTALL_BUSY_CODE);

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

        let (base_url, server) =
            spawn_one_shot_http_server(MockHttpResponse::binary(payload.clone()));

        let (events, sender) = capture_sender();
        let url = format!("{base_url}/model.bin");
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

    fn serve_runtime_zip(payload: Vec<u8>) -> (String, JoinHandle<String>) {
        let (base_url, handle) = spawn_one_shot_http_server(MockHttpResponse::binary(payload));
        (format!("{base_url}/runtime.zip"), handle)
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
        let (url, server) = serve_runtime_zip(zip_bytes);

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
        let (url, server) = serve_runtime_zip(payload);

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
        let (url, server) = serve_runtime_zip(zip_bytes);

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

    #[test]
    fn trusted_llama_runtime_dirs_prioritizes_shared_runtime_dir() {
        let root = temp_test_dir("rt-priority");
        let data_dir = root.join("data");
        let rt_dir = runtime_dir(&data_dir);
        let legacy_decision = data_dir.join("decision");
        let legacy_models = data_dir.join("models");
        std::fs::create_dir_all(&rt_dir).unwrap();
        std::fs::create_dir_all(&legacy_decision).unwrap();
        std::fs::create_dir_all(&legacy_models).unwrap();

        let dirs = trusted_llama_runtime_dirs(Some(&data_dir));
        assert_eq!(dirs.first(), Some(&rt_dir));

        let legacy_bin = legacy_decision.join(LLAMA_RUNTIME_FILE);
        std::fs::write(&legacy_bin, b"legacy").unwrap();
        assert_eq!(
            resolve_llama_runtime_path(Some(&data_dir)),
            Some(std::fs::canonicalize(&legacy_bin).unwrap())
        );

        let shared_bin = rt_dir.join(LLAMA_RUNTIME_FILE);
        std::fs::write(&shared_bin, b"shared").unwrap();
        assert_eq!(
            resolve_llama_runtime_path(Some(&data_dir)),
            Some(std::fs::canonicalize(&shared_bin).unwrap())
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn concurrent_shared_llama_runtime_install_serializes_and_downloads_once() {
        static STATE_A: InstallState = InstallState::new();
        static STATE_B: InstallState = InstallState::new();

        let root = temp_test_dir("rt-concurrent");
        let data_dir = root.join("data");
        let dir_a = data_dir.join("decision");
        let dir_b = data_dir.join("models");
        let rt_dir = runtime_dir(&data_dir);

        let zip_bytes = make_stored_zip(&[
            ("llama-server.exe", b"shared-llama-server"),
            ("ggml.dll", b"shared-ggml-dll"),
        ]);
        let zip_sha = sha256_hex(&zip_bytes);
        let zip_size = zip_bytes.len() as u64;
        // One-shot server: if both installers tried to download, the second would fail.
        let (url, server) = serve_runtime_zip(zip_bytes);

        let start_barrier = Arc::new(Barrier::new(2));
        let barrier_a = Arc::clone(&start_barrier);
        let barrier_b = Arc::clone(&start_barrier);
        let rt_a = rt_dir.clone();
        let rt_b = rt_dir.clone();
        let url_a = url.clone();
        let url_b = url;
        let sha_a = zip_sha.clone();
        let sha_b = zip_sha;

        let h_a = spawn_install(
            &STATE_A,
            "decision:install",
            "busy",
            "req-a".to_string(),
            None,
            dir_a,
            move |ctx| {
                barrier_a.wait();
                let ok = ctx.run_llama_runtime_step_in_dir_with_zip(
                    &rt_a,
                    &LlamaRuntimeStep {
                        done: 0,
                        total: zip_size,
                        error_total: zip_size,
                        use_stream_total: false,
                        label: "llama-server",
                        user_agent: "syki-test/1.0",
                        error_prefix: "",
                    },
                    &VerifiedZipStep {
                        url: &url_a,
                        expected_sha256: &sha_a,
                        expected_size: zip_size,
                        user_agent: "syki-test/1.0",
                        patterns: LLAMA_RUNTIME_PATTERNS,
                    },
                );
                assert!(ok, "installer A should succeed");
            },
        )
        .expect("worker A should spawn");

        let h_b = spawn_install(
            &STATE_B,
            "lite:install",
            "busy",
            "req-b".to_string(),
            None,
            dir_b,
            move |ctx| {
                barrier_b.wait();
                let ok = ctx.run_llama_runtime_step_in_dir_with_zip(
                    &rt_b,
                    &LlamaRuntimeStep {
                        done: 0,
                        total: zip_size,
                        error_total: 0,
                        use_stream_total: true,
                        label: "llama-server.exe",
                        user_agent: "syki-test/1.0",
                        error_prefix: "",
                    },
                    &VerifiedZipStep {
                        url: &url_b,
                        expected_sha256: &sha_b,
                        expected_size: zip_size,
                        user_agent: "syki-test/1.0",
                        patterns: LLAMA_RUNTIME_PATTERNS,
                    },
                );
                assert!(ok, "installer B should succeed");
            },
        )
        .expect("worker B should spawn");

        h_a.join().unwrap();
        h_b.join().unwrap();
        let _ = server.join();

        assert_eq!(
            std::fs::read(rt_dir.join(LLAMA_RUNTIME_FILE)).unwrap(),
            b"shared-llama-server"
        );
        assert_eq!(
            std::fs::read(rt_dir.join("ggml.dll")).unwrap(),
            b"shared-ggml-dll"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cleanup_runtime_if_unused_preserves_runtime_until_last_model_removed() {
        let root = temp_test_dir("rt-cleanup");
        let data_dir = root.join("data");
        let rt_dir = runtime_dir(&data_dir);
        let models_dir = data_dir.join("models");
        std::fs::create_dir_all(&rt_dir).unwrap();
        std::fs::create_dir_all(&models_dir).unwrap();

        let rt_bin = rt_dir.join(LLAMA_RUNTIME_FILE);
        std::fs::write(&rt_bin, b"runtime").unwrap();
        let lite_model = models_dir.join(crate::lite_sidecar::LITE_V5_MODEL_FILE);
        std::fs::write(&lite_model, b"model").unwrap();

        cleanup_runtime_if_unused(&data_dir).unwrap();
        assert!(
            rt_bin.is_file(),
            "runtime must be preserved while a managed model exists"
        );

        std::fs::remove_file(&lite_model).unwrap();
        cleanup_runtime_if_unused(&data_dir).unwrap();
        assert!(
            !rt_dir.exists(),
            "runtime directory must be deleted when no managed model remains"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_in_trusted_dirs_returns_canonical_path_and_fails_closed() {
        let root = temp_test_dir("trusted-resolve");
        let missing_dir = root.join("missing");
        let trusted_dir = root.join("trusted");
        let outside_dir = root.join("outside");
        std::fs::create_dir_all(&trusted_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        // Missing directories and directory-instead-of-file entries are skipped.
        let dir_as_bin = trusted_dir.join("bin.exe");
        std::fs::create_dir_all(&dir_as_bin).unwrap();
        assert_eq!(
            resolve_in_trusted_dirs(&[missing_dir.clone(), trusted_dir.clone()], "bin.exe"),
            None
        );
        std::fs::remove_dir(&dir_as_bin).unwrap();

        // Traversal filename escaping the trusted directory is rejected (fail closed).
        let outside_bin = outside_dir.join("escape.exe");
        std::fs::write(&outside_bin, b"outside").unwrap();
        assert_eq!(
            resolve_in_trusted_dirs(std::slice::from_ref(&trusted_dir), "../outside/escape.exe"),
            None
        );

        // Regular file inside trusted directory resolves to its canonicalized path.
        let valid_bin = trusted_dir.join("valid.exe");
        std::fs::write(&valid_bin, b"valid").unwrap();
        assert_eq!(
            resolve_in_trusted_dirs(&[missing_dir, trusted_dir], "valid.exe"),
            Some(std::fs::canonicalize(&valid_bin).unwrap())
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn has_any_managed_local_model_recognizes_all_managed_lite_and_diagram_files() {
        let root = temp_test_dir("managed-local-model");
        for (idx, filename) in crate::lite_sidecar::MANAGED_LITE_MODEL_FILES
            .iter()
            .copied()
            .chain(std::iter::once(crate::lite_sidecar::DIAGRAM_MODEL_FILE))
            .enumerate()
        {
            for in_models_dir in [true, false] {
                let case_dir = root.join(format!(
                    "case-{idx}-{}",
                    if in_models_dir { "models" } else { "root" }
                ));
                let target_dir = if in_models_dir {
                    case_dir.join("models")
                } else {
                    case_dir.clone()
                };
                std::fs::create_dir_all(&target_dir).unwrap();
                assert!(
                    !has_any_managed_local_model(&case_dir),
                    "empty data_dir must not report a managed model"
                );

                let model_path = target_dir.join(filename);
                std::fs::write(&model_path, b"stub-gguf").unwrap();
                assert!(
                    has_any_managed_local_model(&case_dir),
                    "expected has_any_managed_local_model to detect {filename} (in_models_dir={in_models_dir})"
                );

                std::fs::remove_file(&model_path).unwrap();
                assert!(
                    !has_any_managed_local_model(&case_dir),
                    "expected has_any_managed_local_model to return false after removing {filename}"
                );
            }
        }
        let _ = std::fs::remove_dir_all(&root);
    }
}
