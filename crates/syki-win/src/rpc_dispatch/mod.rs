//! Core RPC dispatcher for `#04` (config, session, note I/O, folder scan,
//! conflict-checked saves, active file watcher push events, and shell/dialogs).

pub(super) use std::collections::{HashMap, HashSet, VecDeque};
pub(super) use std::path::{Path, PathBuf};
pub(super) use std::sync::atomic::{AtomicBool, AtomicU64, Ordering as AtomicOrdering};
pub(super) use std::sync::{Arc, Condvar, Mutex};

pub(super) use serde_json::{json, Value};
pub(super) use syki_core::policy::{PolicyDecisionEngine, PolicyVerdict, TrustRegistry};
pub(super) use syki_core::rpc::{RpcEvent, RpcRequest, RpcResponse, RuntimeEnv};
pub(super) use syki_core::search::{
    filtered_file_paths_for_roots, normalize_path_key, normalize_path_key_str,
    scrap_filter_options, scrap_filter_options_for_roots, search_roots_parallel,
    search_scraps_parallel, upsert_search_cache_file, ScrapFilter, SearchResult,
};
pub(super) use syki_core::semindex::{
    embed_local_hash, inspect_local_semantic_index_status, invalidate_semantic_freshness_cache,
    invalidate_semantic_freshness_cache_for_path, is_semantic_index_fresh_cached,
    prune_all_semantic_index_generations, resolve_active_index_info, root_index_dir,
    semantic_status, sync_local_semantic_index_if_stale_with_progress,
    update_local_semantic_index_with_progress, MmapVectorIndex, SEMANTIC_CANCELLED_ERR,
};
pub(super) use syki_core::storage::note::cyrb53_utf16_sig;
pub(super) use syki_core::storage::{
    ActiveFileWatcher, ConfigStore, DecodedNote, JsonConfigStore, NoteFileStore, ScrapStore,
    SessionStore, StorageError, TextSignature,
};

pub(super) use crate::webview_host::HostHandle;
pub(super) use crate::{
    assets_store, clipboard, dialogs, host_lifecycle, ime, meeting_audio, printing, shell_pipe,
};

mod config;
mod files;
mod llm;
mod policy;
mod pty;
mod search;
mod speech;
mod window;

#[cfg(test)]
mod tests;

pub(super) use self::config::parse_edit_ledger_from_json;
pub(super) use self::files::DiskSigCache;
#[cfg(test)]
pub(super) use self::files::{
    parse_export_plain_text_params, resolve_dropped_file_in_dirs, scan_folder_entries,
    write_exported_plain_text,
};
pub(super) use self::policy::{extract_host_port, is_local_host};
pub(super) use self::search::{
    read_file_stamp, FileStamp, SemanticCancelRegistry, SemanticIndexCache,
    SemanticRefreshCoordinator,
};

pub type EventSender = Arc<dyn Fn(RpcEvent) + Send + Sync>;

/// Maps a [`StorageError`] into a stable bracketed tag for frontend save-recovery UI.
pub(crate) fn classify_storage_error(err: &StorageError) -> &'static str {
    match err {
        StorageError::EncodingLossy { .. } => "encoding_lossy",
        StorageError::Io(io_err) => {
            // Check OS error codes first because Windows sharing/lock violations
            // (ERROR_SHARING_VIOLATION=32, ERROR_LOCK_VIOLATION=33) and disk-full
            // codes (ERROR_DISK_FULL=112, ERROR_HANDLE_DISK_FULL=39, ENOSPC=28)
            // map to generic ErrorKind variants on stable Rust.
            match io_err.raw_os_error() {
                Some(32) | Some(33) => return "locked",
                Some(112) | Some(39) | Some(28) => return "disk_full",
                _ => {}
            }
            match io_err.kind() {
                std::io::ErrorKind::PermissionDenied => "permission_denied",
                std::io::ErrorKind::NotFound => "not_found",
                std::io::ErrorKind::WouldBlock => "locked",
                _ => "io",
            }
        }
        _ => "io",
    }
}

#[cfg(test)]
pub(crate) fn format_save_error(prefix: &str, err: &StorageError) -> String {
    format!("[{}] {prefix}: {err}", classify_storage_error(err))
}

/// On Windows, `std::fs::rename` (used by atomic writes) returns
/// `ERROR_ACCESS_DENIED` (5) both for read-only/ACL-denied targets and for
/// targets held open by another process without `FILE_SHARE_DELETE`.
/// Probing an existing writable file with a non-truncating exclusive write open
/// surfaces `ERROR_SHARING_VIOLATION` (32) / `ERROR_LOCK_VIOLATION` (33) as
/// `"locked"` while preserving `"permission_denied"` for read-only or ACL errors.
pub(super) fn classify_storage_error_for_path(err: &StorageError, path: &Path) -> &'static str {
    let tag = classify_storage_error(err);
    #[cfg(windows)]
    if tag == "permission_denied" {
        use std::os::windows::fs::OpenOptionsExt;
        if let Ok(meta) = std::fs::metadata(path) {
            if meta.is_file() && !meta.permissions().readonly() {
                if let Err(probe_err) = std::fs::OpenOptions::new()
                    .write(true)
                    .share_mode(0)
                    .open(path)
                {
                    if matches!(probe_err.raw_os_error(), Some(32) | Some(33)) {
                        return "locked";
                    }
                }
            }
        }
    }
    #[cfg(not(windows))]
    let _ = path;
    tag
}

pub(crate) fn format_save_error_for_path(prefix: &str, err: &StorageError, path: &Path) -> String {
    format!(
        "[{}] {prefix}: {err}",
        classify_storage_error_for_path(err, path)
    )
}

/// Worker pool lane for routing inbound WebView2 RPC calls.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RpcLane {
    /// Interactive editor RPCs that must stay responsive under blocking load.
    Fast,
    /// Single-worker FIFO lane for session delta persistence (`saveSessionDelta`,
    /// `saveSessionDeltaSync`) so overlapping saves execute strictly in order.
    Session,
    /// Persistence and disk-write RPCs (edit ledger, note saves)
    /// isolated from interactive fast RPCs so disk flushes cannot stall UI controls.
    Io,
    /// Interactive search, filter-option, and disk-signature RPCs isolated from
    /// both long-running blocking operations and ultra-fast UI control RPCs.
    Search,
    /// Unbounded modal dialogs, blocking network/subprocess calls, ONNX inference,
    /// semantic index rebuilds, voice transcription, and long print CDP calls.
    Blocking,
}

/// Session persistence RPC methods routed to the single-worker FIFO [`RpcLane::Session`].
const SESSION_RPC_METHODS: &[&str] = &["saveSessionDelta", "saveSessionDeltaSync"];

/// Persistence, config, trust-registry, and note-save RPC methods routed to [`RpcLane::Io`].
const IO_RPC_METHODS: &[&str] = &[
    "appendEditLedger",
    "saveFile",
    "saveFileChecked",
    "saveFileCheckedAsync",
    "createNoteInFolder",
    "saveConfig",
    "saveNerveState",
    "saveQcThemeCache",
    "approvePlugin",
    "setPluginDevMode",
    "approveProgram",
    "approvePty",
];

/// Interactive query and disk-freshness RPC methods routed to [`RpcLane::Search`].
const SEARCH_RPC_METHODS: &[&str] = &[
    "searchScraps",
    "searchScrapsSemantic",
    "checkFilesDiskSig",
    "semanticStatus",
    "scrapFilterOptions",
];

/// Explicit allowlist of lightweight interactive, startup, status, cancellation,
/// and async-spawning RPC methods routed to [`RpcLane::Fast`].
///
/// Any method not listed here (including heavy/blocking RPCs and future
/// unclassified methods) defaults to [`RpcLane::Blocking`] so it cannot starve
/// the 4-thread fast worker pool.
const FAST_RPC_METHODS: &[&str] = &[
    // App metadata, startup, config, session, and workspace state (13)
    "getAppVersion",
    "getAppInfo",
    "getPlatformCapabilities",
    "uiReady",
    "getConfig",
    "getSession",
    "getStartupFile",
    "getScrapDir",
    "getNerveState",
    "fileTypesStatus",
    "getPolicyAuditLog",
    "getAvailableSkillsJSON",
    "getSkillInstruction",
    // Interactive file, note, drawing read, media handoff, and IME operations (8)
    "readFileByPath",
    "resolveDroppedFile",
    "resolveDroppedFilePaths",
    "watchActiveFile",
    "unwatchActiveFile",
    "loadImageDrawing",
    "setIMEMode",
    "processDroppedMedia",
    // Window, tray, shortcut, and print preview teardown operations (13)
    "trimMemory",
    "minimizeWindow",
    "toggleMaximize",
    "toggleFullscreen",
    "closeWindow",
    "forceQuit",
    "openQuickCapture",
    "updateGlobalShortcut",
    "updateQuickCaptureShortcut",
    "isSendToShortcutInstalled",
    "installSendToShortcut",
    "uninstallSendToShortcut",
    "printPreviewClose",
    // Interactive PTY operations (11)
    "ptyAvailablePresets",
    "ptyList",
    "ptyWrite",
    "ptyResize",
    "ptyRename",
    "ptySleep",
    "ptyClose",
    "ptyHistory",
    "ptyRecentSessions",
    "ptyDetectGate",
    "ptySuggestDirs",
    // Non-blocking async-spawning RPCs, status queries, and cancellations (38)
    "retypeWithImeAsync",
    "runCommandFilterAsync",
    "cancelCommandFilter",
    "getPiiModelStatus",
    "installPiiFilterAsync",
    "cancelPiiFilterInstall",
    "cancelSemanticUpdate",
    "queryLLMAsync",
    "queryDecisionAsync",
    "cancelLLMRequest",
    "runProgramAsync",
    "autocompleteAsync",
    "getGhostStatus",
    "installGhostAsync",
    "cancelGhostInstall",
    "getLiteStatus",
    "installLiteAsync",
    "cancelLiteInstall",
    "getDecisionStatus",
    "installDecisionAsync",
    "cancelDecisionInstall",
    "queryVisionAsync",
    "generateImageAsync",
    "generateCliCommandAsync",
    "getSpeechStatus",
    "prefetchSpeechModel",
    "installSpeechPartAsync",
    "cancelSpeechInstall",
    "validateWhisperModelFile",
    "transcribeAudioAsync",
    "retryVoiceCacheAsync",
    "listVoiceCaches",
    "keepVoiceCache",
    "discardVoiceCache",
    "meetingRecordingSupported",
    "checkMeetingAudioAsync",
    "stopMeetingRecordingAsync",
    "splitMeetingRecordingAsync",
];

/// Deterministically classifies an RPC method name into [`RpcLane::Fast`],
/// [`RpcLane::Session`], [`RpcLane::Io`], [`RpcLane::Search`], or [`RpcLane::Blocking`].
///
/// Only methods explicitly present in [`FAST_RPC_METHODS`] route to [`RpcLane::Fast`],
/// session delta methods in [`SESSION_RPC_METHODS`] route to the single-worker FIFO
/// [`RpcLane::Session`], persistence and note-save methods in [`IO_RPC_METHODS`] route
/// to [`RpcLane::Io`], interactive search/disk-freshness methods in [`SEARCH_RPC_METHODS`]
/// route to [`RpcLane::Search`], and all other methods (including heavy RPCs and unknown
/// future methods) default to [`RpcLane::Blocking`].
pub fn classify_rpc_lane(method: &str) -> RpcLane {
    if FAST_RPC_METHODS.contains(&method) {
        RpcLane::Fast
    } else if SESSION_RPC_METHODS.contains(&method) {
        RpcLane::Session
    } else if IO_RPC_METHODS.contains(&method) {
        RpcLane::Io
    } else if SEARCH_RPC_METHODS.contains(&method) {
        RpcLane::Search
    } else {
        RpcLane::Blocking
    }
}

pub(super) const MAX_CACHED_SEMANTIC_INDEXES: usize = 8;
pub(super) const MAX_PENDING_SEMANTIC_REFRESHES: usize = 16;
pub(super) const MAX_CACHED_DISK_SIGS: usize = 128;
pub(super) const MAX_CHECK_FILES_DISK_SIG_BATCH: usize = 30;
pub(super) fn rpc_err_coded(id: &str, code: &str, message: impl Into<String>) -> RpcResponse {
    let msg = message.into();
    let compact: String = msg.split_whitespace().collect::<Vec<_>>().join(" ");
    let detail: String = compact.chars().take(240).collect();
    RpcResponse::err_with_detail(
        id,
        msg,
        json!({
            "code": code,
            "detail": detail,
        }),
    )
}

pub(super) fn classify_file_io_error(msg: &str, default_code: &'static str) -> &'static str {
    let lower = msg.to_ascii_lowercase();
    if lower.contains("access is denied")
        || lower.contains("permission denied")
        || lower.contains("os error 5")
    {
        "FILE_PERMISSION_DENIED"
    } else if lower.contains("cannot find the file")
        || lower.contains("not found")
        || lower.contains("no such file")
        || lower.contains("os error 2")
        || lower.contains("os error 3")
    {
        "FILE_NOT_FOUND"
    } else if lower.contains("is a directory") || msg.contains("ディレクトリ") {
        "FILE_IS_DIRECTORY"
    } else {
        default_code
    }
}

/// Shared backend state for the single-window Win32 + WebView2 host.
pub struct CoreState {
    pub(super) env: RuntimeEnv,
    pub(super) config_store: JsonConfigStore,
    pub(super) session_store: SessionStore,
    pub(super) watcher: Mutex<Option<ActiveFileWatcher>>,
    pub(super) active_note_dir: Mutex<Option<PathBuf>>,
    pub(super) authorized_note_dirs: Mutex<HashSet<PathBuf>>,
    pub(super) startup_file: Mutex<Option<PathBuf>>,
    pub(super) event_sender: Arc<Mutex<Option<EventSender>>>,
    pub(super) host_handle: Mutex<Option<HostHandle>>,
    pub(super) task_guard: Mutex<Option<host_lifecycle::ActiveTaskGuard>>,
    pub(super) shell_pipe: shell_pipe::ShellPipeManager,
    pub(super) print_preview: printing::PrintPreviewStore,
    pub(super) pty_mgr: crate::pty::PtyManager,
    pub(super) meeting: meeting_audio::MeetingRecorder,
    pub(super) policy: Arc<Mutex<PolicyDecisionEngine>>,
    pub(super) llm_cancel: Arc<crate::llm::LlmCancelRegistry>,
    pub(super) semantic_index: Arc<Mutex<SemanticIndexCache>>,
    pub(super) semantic_cancel: Arc<SemanticCancelRegistry>,
    pub(super) semantic_refresh: SemanticRefreshCoordinator,
    pub(super) disk_sig_cache: Arc<Mutex<DiskSigCache>>,
    pub(super) edit_ledger_enabled: AtomicBool,
    pub(super) edit_ledger_dir_ready: AtomicBool,
    #[cfg(test)]
    pub(super) semantic_index_loads: std::sync::atomic::AtomicUsize,
    #[cfg(test)]
    pub(super) disk_sig_reads: std::sync::atomic::AtomicUsize,
}

impl CoreState {
    pub fn new(env: RuntimeEnv, startup_file: Option<PathBuf>) -> Self {
        let config_store = JsonConfigStore::new(env.data_dir.join("config.json"));
        let edit_ledger_enabled = config_store
            .load_raw()
            .ok()
            .map(|raw| parse_edit_ledger_from_json(&raw))
            .unwrap_or(false);
        let session_store = SessionStore::new(env.data_dir.join("session.json"));
        let trust_path = env.data_dir.join("trust-registry.json");
        let trust_registry: TrustRegistry = std::fs::read_to_string(&trust_path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        let initial_note_dir = startup_file
            .as_deref()
            .and_then(|p| p.parent())
            .filter(|p| !p.as_os_str().is_empty())
            .map(Path::to_path_buf);
        let event_sender = Arc::new(Mutex::new(None));
        let semantic_index = Arc::new(Mutex::new(SemanticIndexCache::new()));
        let semantic_cancel = Arc::new(SemanticCancelRegistry::new());
        let semantic_refresh = SemanticRefreshCoordinator::new(
            Arc::clone(&semantic_index),
            Arc::clone(&event_sender),
            Arc::clone(&semantic_cancel),
        );
        let pty_mgr = crate::pty::PtyManager::with_data_dir(&env.data_dir);
        let state = Self {
            env,
            config_store,
            session_store,
            watcher: Mutex::new(None),
            active_note_dir: Mutex::new(initial_note_dir),
            authorized_note_dirs: Mutex::new(HashSet::new()),
            startup_file: Mutex::new(startup_file),
            event_sender,
            host_handle: Mutex::new(None),
            task_guard: Mutex::new(None),
            shell_pipe: shell_pipe::ShellPipeManager::new(),
            print_preview: printing::PrintPreviewStore::new(),
            pty_mgr,
            meeting: meeting_audio::MeetingRecorder::new(),
            policy: Arc::new(Mutex::new(PolicyDecisionEngine::new(trust_registry))),
            llm_cancel: Arc::new(crate::llm::LlmCancelRegistry::new()),
            semantic_index,
            semantic_cancel,
            semantic_refresh,
            disk_sig_cache: Arc::new(Mutex::new(DiskSigCache::new())),
            edit_ledger_enabled: AtomicBool::new(edit_ledger_enabled),
            edit_ledger_dir_ready: AtomicBool::new(false),
            #[cfg(test)]
            semantic_index_loads: std::sync::atomic::AtomicUsize::new(0),
            #[cfg(test)]
            disk_sig_reads: std::sync::atomic::AtomicUsize::new(0),
        };
        if let Some(dir) = state.active_note_dir() {
            state.authorize_note_dir(&dir);
        }
        if let Ok(raw_session) = std::fs::read_to_string(state.session_store.path()) {
            state.record_authorized_note_dirs_from_session_json(&raw_session);
        }
        prune_all_semantic_index_generations(&state.env.data_dir);
        state
    }

    pub fn evict_caches(&self) {
        syki_core::search::clear_search_cache();
        syki_core::semindex::clear_semantic_freshness_cache();
        self.clear_semantic_index_cache();
        self.clear_disk_sig_cache();
        self.print_preview.clear();
        let _ = crate::pii::evict_engine_state();
        crate::assets::clear_asset_cache();
    }

    /// Evicts all rebuildable caches, shuts down idle search worker threads,
    /// reaps unleased local AI sidecars (`syki-ghost`, `syki-decision`,
    /// `syki-lite`, `syki-diagram`), and drops the active file watcher when
    /// transitioning to idle detached state.
    ///
    /// Attached `trimMemory` calls `evict_caches` instead so `ActiveFileWatcher`
    /// continues delivering external edits to the open editor. Reattach
    /// transparently reloads caches, respawns search workers on demand,
    /// restarts local AI sidecars on the next AI request, and recreates
    /// `ActiveFileWatcher` on the next `watchActiveFile` RPC.
    pub fn evict_on_detach(&self) {
        self.evict_caches();
        syki_core::search::evict_search_worker_pool();
        crate::ghost::reap_ghost_server_if_idle_async();
        crate::decision::reap_decision_server_if_idle_async();
        crate::lite_sidecar::reap_lite_server_if_idle_async();
        let mut watcher_guard = self.watcher.lock().unwrap_or_else(|e| e.into_inner());
        *watcher_guard = None;
    }

    pub fn ui_locale(&self) -> crate::ui_locale::UiLocale {
        crate::ui_locale::UiLocale::load_from_data_dir(&self.env.data_dir)
    }

    pub fn set_event_sender(&self, sender: EventSender) {
        *self.event_sender.lock().unwrap_or_else(|e| e.into_inner()) = Some(sender);
    }

    pub fn set_host_handle(&self, handle: HostHandle) {
        self.set_event_sender(handle.event_sender.clone());
        *self.task_guard.lock().unwrap_or_else(|e| e.into_inner()) =
            Some(handle.task_guard.clone());
        *self.host_handle.lock().unwrap_or_else(|e| e.into_inner()) = Some(handle);
    }

    pub(super) fn acquire_task_guard(&self) -> Option<host_lifecycle::TaskGuardToken> {
        self.task_guard
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(host_lifecycle::ActiveTaskGuard::acquire)
    }

    pub fn dispatch(&self, req: &RpcRequest) -> RpcResponse {
        if let Some(resp) = self.dispatch_config(req) {
            return resp;
        }
        if let Some(resp) = self.dispatch_files(req) {
            return resp;
        }
        if let Some(resp) = self.dispatch_search(req) {
            return resp;
        }
        if let Some(resp) = self.dispatch_window(req) {
            return resp;
        }
        if let Some(resp) = self.dispatch_policy(req) {
            return resp;
        }
        if let Some(resp) = self.dispatch_llm(req) {
            return resp;
        }
        if let Some(resp) = self.dispatch_pty(req) {
            return resp;
        }
        if let Some(resp) = self.dispatch_speech(req) {
            return resp;
        }
        RpcResponse::err(&req.id, format!("not_implemented_yet: {}", req.method))
    }
}

pub(super) fn param_value(params: &Value, idx: usize, key: &str) -> Option<Value> {
    match params {
        Value::Array(arr) => arr.get(idx).cloned(),
        Value::Object(map) => map.get(key).cloned().or_else(|| {
            if idx == 0 && !map.is_empty() {
                Some(Value::Object(map.clone()))
            } else {
                None
            }
        }),
        _ => None,
    }
}

pub(super) fn param_str(params: &Value, idx: usize, key: &str) -> Option<String> {
    match params {
        Value::Array(arr) => arr.get(idx).and_then(|v| v.as_str()).map(str::to_string),
        Value::Object(map) => map.get(key).and_then(|v| v.as_str()).map(str::to_string),
        _ => None,
    }
}

pub(super) fn param_u64(params: &Value, idx: usize, key: &str) -> Option<u64> {
    match params {
        Value::Array(arr) => arr.get(idx).and_then(|v| v.as_u64()),
        Value::Object(map) => map.get(key).and_then(|v| v.as_u64()),
        _ => None,
    }
}

pub(super) fn param_bool(params: &Value, idx: usize, key: &str) -> Option<bool> {
    match params {
        Value::Array(arr) => arr.get(idx).and_then(|v| v.as_bool()),
        Value::Object(map) => map.get(key).and_then(|v| v.as_bool()),
        _ => None,
    }
}

pub(super) fn param_json_str(params: &Value, idx: usize, key: &str) -> Option<String> {
    let val = param_value(params, idx, key)?;
    match val {
        Value::String(s) => Some(s),
        Value::Null => None,
        other => serde_json::to_string(&other).ok(),
    }
}

pub(super) fn param_decision_choices(
    params: &Value,
    idx: usize,
    key: &str,
) -> Vec<crate::llm::DecisionChoice> {
    let Some(val) = param_value(params, idx, key) else {
        return Vec::new();
    };
    match val {
        Value::String(s) => serde_json::from_str(&s).unwrap_or_default(),
        Value::Array(_) => serde_json::from_value(val).unwrap_or_default(),
        _ => Vec::new(),
    }
}

pub(super) fn param_str_vec(params: &Value, idx: usize, key: &str) -> Vec<String> {
    let Some(val) = param_value(params, idx, key) else {
        return Vec::new();
    };
    match val {
        Value::Array(arr) => arr
            .into_iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect(),
        Value::String(s) => serde_json::from_str(&s).unwrap_or_default(),
        _ => Vec::new(),
    }
}
