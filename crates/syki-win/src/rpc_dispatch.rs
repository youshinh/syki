//! Core RPC dispatcher for `#04` (config, session, note I/O, folder scan,
//! conflict-checked saves, active file watcher push events, and shell/dialogs).

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering as AtomicOrdering};
use std::sync::{Arc, Condvar, Mutex, RwLock, Weak};

use serde_json::{json, Value};
use syki_core::notes::{
    is_sha256_hex, note_payload_from_decoded as loaded_note_to_json_with_sig, save_result_json,
    save_result_json_with_sig, FolderScanOptions,
};
use syki_core::policy::{PolicyDecisionEngine, PolicyVerdict, TrustRegistry};
use syki_core::rpc::{RpcEvent, RpcRequest, RpcResponse, RuntimeEnv};
use syki_core::rpc_router::{
    dispatch_core_rpc, param_bool, param_json_str, param_str, param_str_vec, param_u64,
    param_value, resolve_search_roots, PlatformRpcHost,
};
use syki_core::search::{
    filtered_file_paths_for_roots, normalize_path_key, normalize_path_key_str,
    search_roots_parallel, upsert_search_cache_file, ScrapFilter, SearchResult,
};
use syki_core::semindex::{
    embed_local_hash, inspect_local_semantic_index_status, invalidate_semantic_freshness_cache,
    invalidate_semantic_freshness_cache_for_path, is_semantic_index_fresh_cached,
    prune_all_semantic_index_generations, resolve_active_index_info, root_index_dir,
    semantic_status, sync_local_semantic_index_if_stale_with_progress,
    update_local_semantic_index_with_progress, MmapVectorIndex, SEMANTIC_CANCELLED_ERR,
};
use syki_core::storage::config::{resolve_config_with_defaults, AutoDetectHints};
use syki_core::storage::note::cyrb53_utf16_sig;
use syki_core::storage::{
    normalize_fs_path, ActiveFileWatcher, ConfigStore, JsonConfigStore, NoteFileStore, ScrapStore,
    SessionStore, StorageError, TextSignature,
};

use crate::webview_host::HostHandle;
use crate::{
    assets_store, clipboard, dialogs, host_lifecycle, ime, llm, meeting_audio, printing, pty,
    shell_pipe, speech,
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
fn classify_storage_error_for_path(err: &StorageError, path: &Path) -> &'static str {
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

/// Persistence, config, trust-registry, shortcut, voice-cache, and note-save RPC methods routed to [`RpcLane::Io`].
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
    "revokePlugin",
    "setPluginDevMode",
    "approveProgram",
    "approvePty",
    "installSendToShortcut",
    "uninstallSendToShortcut",
    "keepVoiceCache",
    "discardVoiceCache",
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
    // App metadata, startup, config, session, and workspace state (12)
    "getAppVersion",
    "getAppInfo",
    "getPlatformCapabilities",
    "uiReady",
    "getConfig",
    "getSession",
    "getStartupFile",
    "getScrapDir",
    "getNerveState",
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
    // Window, tray, shortcut, and print preview teardown operations (11)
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
    // Non-blocking async-spawning RPCs, status queries, and cancellations (36)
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

fn parse_edit_ledger_from_json(raw: &str) -> bool {
    serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|cfg| cfg.pointer("/general/editLedger").and_then(Value::as_bool))
        .unwrap_or(false)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified: Option<std::time::SystemTime>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SemanticIndexStamp {
    index_dir: PathBuf,
    generation: Option<String>,
    snapshot_dir: PathBuf,
    vec_path: PathBuf,
    meta_path: PathBuf,
    vec_file: FileStamp,
    meta_file: FileStamp,
}

const MAX_CACHED_SEMANTIC_INDEXES: usize = 8;
const MAX_PENDING_SEMANTIC_REFRESHES: usize = 16;
const MAX_CACHED_DISK_SIGS: usize = 128;
const MAX_CHECK_FILES_DISK_SIG_BATCH: usize = 30;

/// Thread-safe registry that allocates an isolated cancellation token per semantic
/// indexing job so cancellation only aborts active work and never sticks globally.
struct SemanticCancelRegistry {
    next_id: AtomicU64,
    tokens: Mutex<HashMap<u64, Arc<AtomicBool>>>,
}

impl SemanticCancelRegistry {
    fn new() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            tokens: Mutex::new(HashMap::new()),
        }
    }

    fn register(self: &Arc<Self>) -> SemanticCancelGuard {
        let id = self.next_id.fetch_add(1, AtomicOrdering::Relaxed);
        let token = Arc::new(AtomicBool::new(false));
        self.tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, Arc::clone(&token));
        SemanticCancelGuard {
            registry: Arc::clone(self),
            id,
            token,
        }
    }

    fn cancel_all(&self) {
        let tokens = self.tokens.lock().unwrap_or_else(|e| e.into_inner());
        for token in tokens.values() {
            token.store(true, AtomicOrdering::SeqCst);
        }
    }

    fn unregister(&self, id: u64) {
        self.tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
    }

    #[cfg(test)]
    fn active_count(&self) -> usize {
        self.tokens.lock().unwrap_or_else(|e| e.into_inner()).len()
    }
}

struct SemanticCancelGuard {
    registry: Arc<SemanticCancelRegistry>,
    id: u64,
    token: Arc<AtomicBool>,
}

impl SemanticCancelGuard {
    fn token(&self) -> &AtomicBool {
        &self.token
    }
}

impl Drop for SemanticCancelGuard {
    fn drop(&mut self) {
        self.registry.unregister(self.id);
    }
}

struct SemanticRefreshState {
    pending: VecDeque<(PathBuf, PathBuf, (String, String))>,
    pending_keys: HashSet<(String, String)>,
    active_jobs: usize,
    worker_spawned: bool,
    shutdown: bool,
}

/// Bounded, lazily initialized single-worker coordinator that coalesces asynchronous
/// semantic index refreshes off the interactive `searchScrapsSemantic` query path.
struct SemanticRefreshCoordinator {
    inner: Arc<(Mutex<SemanticRefreshState>, Condvar)>,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
    semantic_index: Arc<Mutex<SemanticIndexCache>>,
    event_sender: Arc<Mutex<Option<EventSender>>>,
    cancel_registry: Arc<SemanticCancelRegistry>,
}

impl SemanticRefreshCoordinator {
    fn new(
        semantic_index: Arc<Mutex<SemanticIndexCache>>,
        event_sender: Arc<Mutex<Option<EventSender>>>,
        cancel_registry: Arc<SemanticCancelRegistry>,
    ) -> Self {
        Self {
            inner: Arc::new((
                Mutex::new(SemanticRefreshState {
                    pending: VecDeque::new(),
                    pending_keys: HashSet::new(),
                    active_jobs: 0,
                    worker_spawned: false,
                    shutdown: false,
                }),
                Condvar::new(),
            )),
            worker: Mutex::new(None),
            semantic_index,
            event_sender,
            cancel_registry,
        }
    }

    fn emit_event(event_sender: &Arc<Mutex<Option<EventSender>>>, topic: &str, payload: Value) {
        if let Some(tx) = event_sender
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            tx(RpcEvent {
                topic: topic.to_string(),
                payload,
            });
        }
    }

    fn cancel_pending(&self) {
        let (lock, cvar) = &*self.inner;
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        state.pending.clear();
        state.pending_keys.clear();
        if state.active_jobs == 0 {
            cvar.notify_all();
        }
    }

    fn schedule(&self, root_dir: PathBuf, index_dir: PathBuf) {
        let key = (
            normalize_path_key(&root_dir),
            normalize_path_key(&index_dir),
        );
        let need_spawn = {
            let (lock, cvar) = &*self.inner;
            let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
            if state.shutdown {
                return;
            }
            if !state.pending_keys.insert(key.clone()) {
                return;
            }
            while state.pending.len() >= MAX_PENDING_SEMANTIC_REFRESHES {
                if let Some((_, _, evicted_key)) = state.pending.pop_front() {
                    state.pending_keys.remove(&evicted_key);
                }
            }
            state.pending.push_back((root_dir, index_dir, key));
            let spawn = !state.worker_spawned;
            if spawn {
                state.worker_spawned = true;
            }
            cvar.notify_one();
            spawn
        };

        if need_spawn {
            let inner = Arc::clone(&self.inner);
            let cache = Arc::clone(&self.semantic_index);
            let event_sender = Arc::clone(&self.event_sender);
            let cancel_registry = Arc::clone(&self.cancel_registry);
            match std::thread::Builder::new()
                .name("syki-semindex-sync".to_string())
                .spawn(move || Self::worker_loop(inner, cache, event_sender, cancel_registry))
            {
                Ok(handle) => {
                    *self.worker.lock().unwrap_or_else(|e| e.into_inner()) = Some(handle);
                }
                Err(_) => {
                    let (lock, _) = &*self.inner;
                    let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
                    state.worker_spawned = false;
                }
            }
        }
    }

    fn worker_loop(
        inner: Arc<(Mutex<SemanticRefreshState>, Condvar)>,
        semantic_index: Arc<Mutex<SemanticIndexCache>>,
        event_sender: Arc<Mutex<Option<EventSender>>>,
        cancel_registry: Arc<SemanticCancelRegistry>,
    ) {
        let mut batch_updated = false;
        let mut batch_cancelled = false;
        let mut batch_emitted_progress = false;
        let mut last_files_done = 0usize;
        let mut last_files_total = 0usize;

        loop {
            let (root_dir, index_dir, cancel_guard) = {
                let (lock, cvar) = &*inner;
                let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
                loop {
                    if state.shutdown {
                        return;
                    }
                    if let Some((root_dir, index_dir, key)) = state.pending.pop_front() {
                        state.pending_keys.remove(&key);
                        state.active_jobs += 1;
                        let cancel_guard = cancel_registry.register();
                        break (root_dir, index_dir, cancel_guard);
                    }
                    state = cvar.wait(state).unwrap_or_else(|e| e.into_inner());
                }
            };

            if !is_semantic_index_fresh_cached(&root_dir, &index_dir) {
                let cache_for_before = Arc::clone(&semantic_index);
                let idx_for_before = index_dir.clone();
                let sender_for_progress = Arc::clone(&event_sender);
                let emitted_any = AtomicBool::new(false);
                let updated = sync_local_semantic_index_if_stale_with_progress(
                    &root_dir,
                    &index_dir,
                    Some(cancel_guard.token()),
                    move || {
                        cache_for_before
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&idx_for_before);
                    },
                    |files_done, files_total, _, _| {
                        emitted_any.store(true, AtomicOrdering::Relaxed);
                        Self::emit_event(
                            &sender_for_progress,
                            "semantic:idleProgress",
                            json!({
                                "running": true,
                                "filesDone": files_done,
                                "filesTotal": files_total
                            }),
                        );
                    },
                );
                if emitted_any.load(AtomicOrdering::Relaxed) {
                    batch_emitted_progress = true;
                }
                match updated {
                    Ok(Some(stats)) => {
                        semantic_index
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&index_dir);
                        batch_updated = true;
                        last_files_done = stats.files;
                        last_files_total = stats.files;
                    }
                    Ok(None) => {}
                    Err(ref e) if e == SEMANTIC_CANCELLED_ERR => {
                        batch_cancelled = true;
                    }
                    Err(_) => {}
                }
            }
            drop(cancel_guard);

            let batch_done = {
                let (lock, _) = &*inner;
                let state = lock.lock().unwrap_or_else(|e| e.into_inner());
                state.active_jobs <= 1 && state.pending.is_empty()
            };

            if batch_done {
                if batch_updated || batch_cancelled || batch_emitted_progress {
                    Self::emit_event(
                        &event_sender,
                        "semantic:idleComplete",
                        json!({
                            "running": false,
                            "filesDone": last_files_done,
                            "filesTotal": last_files_total,
                            "updated": batch_updated,
                            "cancelled": batch_cancelled
                        }),
                    );
                }
                batch_updated = false;
                batch_cancelled = false;
                batch_emitted_progress = false;
                last_files_done = 0;
                last_files_total = 0;
            }

            {
                let (lock, cvar) = &*inner;
                let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
                state.active_jobs = state.active_jobs.saturating_sub(1);
                if state.active_jobs == 0 && state.pending.is_empty() {
                    cvar.notify_all();
                }
            }
        }
    }

    #[cfg(test)]
    fn wait_idle(&self) {
        let (lock, cvar) = &*self.inner;
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        while state.active_jobs > 0 || !state.pending.is_empty() {
            state = cvar.wait(state).unwrap_or_else(|e| e.into_inner());
        }
    }
}

impl Drop for SemanticRefreshCoordinator {
    fn drop(&mut self) {
        {
            let (lock, cvar) = &*self.inner;
            let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
            state.shutdown = true;
            state.pending.clear();
            state.pending_keys.clear();
            cvar.notify_all();
        }
        self.cancel_registry.cancel_all();
        if let Some(handle) = self.worker.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = handle.join();
        }
    }
}

struct CachedDiskSig {
    path_key: String,
    stamp: FileStamp,
    sig: String,
}

struct DiskSigCache {
    entries: Vec<CachedDiskSig>,
}

impl DiskSigCache {
    fn new() -> Self {
        Self {
            entries: Vec::new(),
        }
    }

    fn get_and_touch(&mut self, path_key: &str, stamp: &FileStamp) -> Option<String> {
        let pos = self
            .entries
            .iter()
            .position(|e| e.path_key == path_key && e.stamp == *stamp)?;
        let entry = self.entries.remove(pos);
        let sig = entry.sig.clone();
        self.entries.push(entry);
        Some(sig)
    }

    fn insert(&mut self, path_key: String, stamp: FileStamp, sig: String) {
        self.entries.retain(|e| e.path_key != path_key);
        self.entries.push(CachedDiskSig {
            path_key,
            stamp,
            sig,
        });
        while self.entries.len() > MAX_CACHED_DISK_SIGS {
            self.entries.remove(0);
        }
    }

    fn remove(&mut self, path_key: &str) {
        self.entries.retain(|e| e.path_key != path_key);
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.entries.shrink_to_fit();
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }
}

struct CachedSemanticIndex {
    stamp: SemanticIndexStamp,
    index: Arc<MmapVectorIndex>,
}

struct SemanticIndexCache {
    entries: Vec<CachedSemanticIndex>,
}

impl SemanticIndexCache {
    fn new() -> Self {
        Self {
            entries: Vec::new(),
        }
    }

    fn get_if_fresh(
        &self,
        index_dir: &Path,
        stamp: &SemanticIndexStamp,
    ) -> Option<Arc<MmapVectorIndex>> {
        self.entries
            .iter()
            .find(|e| e.stamp.index_dir == index_dir && e.stamp == *stamp)
            .map(|e| Arc::clone(&e.index))
    }

    fn get_and_touch(
        &mut self,
        index_dir: &Path,
        stamp: &SemanticIndexStamp,
    ) -> Option<Arc<MmapVectorIndex>> {
        let pos = self
            .entries
            .iter()
            .position(|e| e.stamp.index_dir == index_dir && e.stamp == *stamp)?;
        let entry = self.entries.remove(pos);
        let arc = Arc::clone(&entry.index);
        self.entries.push(entry);
        Some(arc)
    }

    fn insert(&mut self, entry: CachedSemanticIndex) {
        self.entries
            .retain(|e| e.stamp.index_dir != entry.stamp.index_dir);
        self.entries.push(entry);
        while self.entries.len() > MAX_CACHED_SEMANTIC_INDEXES {
            self.entries.remove(0);
        }
    }

    fn remove(&mut self, index_dir: &Path) {
        self.entries.retain(|e| e.stamp.index_dir != index_dir);
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.entries.shrink_to_fit();
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    fn is_none(&self) -> bool {
        self.entries.is_empty()
    }

    #[cfg(test)]
    fn is_some(&self) -> bool {
        !self.entries.is_empty()
    }

    #[cfg(test)]
    fn as_ref(&self) -> Option<&CachedSemanticIndex> {
        self.entries.last()
    }
}

fn resolve_search_roots_param(
    params: &Value,
    index: usize,
    default_dir: &Path,
) -> Result<Vec<PathBuf>, String> {
    resolve_search_roots(params, index, default_dir, dialogs::validate_local_path)
}

fn read_file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = std::fs::metadata(path).ok()?;
    Some(FileStamp {
        len: meta.len(),
        modified: meta.modified().ok(),
    })
}

fn read_semantic_index_stamp(index_dir: &Path) -> Option<SemanticIndexStamp> {
    let info = resolve_active_index_info(index_dir)?;
    let vec_file = read_file_stamp(&info.vectors_path)?;
    let meta_file = read_file_stamp(&info.chunks_path)?;
    Some(SemanticIndexStamp {
        index_dir: index_dir.to_path_buf(),
        generation: info.generation,
        snapshot_dir: info.dir,
        vec_path: info.vectors_path,
        meta_path: info.chunks_path,
        vec_file,
        meta_file,
    })
}

fn rpc_err_coded(id: &str, code: &str, message: impl Into<String>) -> RpcResponse {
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

fn classify_file_io_error(msg: &str, default_code: &'static str) -> &'static str {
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

/// In-memory per-path mutex table for serializing concurrent note writes to the same file
/// without creating lock files on disk or blocking parallel writes to different files.
struct PathLockTable {
    locks: Mutex<HashMap<String, Weak<Mutex<()>>>>,
}

impl PathLockTable {
    fn new() -> Self {
        Self {
            locks: Mutex::new(HashMap::new()),
        }
    }

    fn lock_for(&self, path: &Path) -> Arc<Mutex<()>> {
        let key = normalize_path_key(&normalize_fs_path(path));
        let mut map = self.locks.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = map.get(&key).and_then(Weak::upgrade) {
            return existing;
        }
        if map.len() > 64 {
            map.retain(|_, weak| weak.strong_count() > 0);
        }
        let lock = Arc::new(Mutex::new(()));
        map.insert(key, Arc::downgrade(&lock));
        lock
    }
}

/// Shared backend state for the single-window Win32 + WebView2 host.
pub struct CoreState {
    env: RuntimeEnv,
    config_store: JsonConfigStore,
    config_write_lock: Mutex<()>,
    session_store: SessionStore,
    nerve_lock: RwLock<()>,
    note_path_locks: PathLockTable,
    watcher: Mutex<Option<ActiveFileWatcher>>,
    active_note_dir: Mutex<Option<PathBuf>>,
    authorized_note_dirs: Mutex<HashSet<PathBuf>>,
    startup_file: Mutex<Option<PathBuf>>,
    event_sender: Arc<Mutex<Option<EventSender>>>,
    host_handle: Mutex<Option<HostHandle>>,
    task_guard: Mutex<Option<host_lifecycle::ActiveTaskGuard>>,
    shell_pipe: shell_pipe::ShellPipeManager,
    print_preview: printing::PrintPreviewStore,
    pty_mgr: pty::PtyManager,
    meeting: meeting_audio::MeetingRecorder,
    policy: Arc<Mutex<PolicyDecisionEngine>>,
    trust_revision: AtomicU64,
    trust_persist_lock: Mutex<u64>,
    llm_cancel: Arc<llm::LlmCancelRegistry>,
    semantic_index: Arc<Mutex<SemanticIndexCache>>,
    semantic_cancel: Arc<SemanticCancelRegistry>,
    semantic_refresh: SemanticRefreshCoordinator,
    disk_sig_cache: Arc<Mutex<DiskSigCache>>,
    edit_ledger_enabled: AtomicBool,
    edit_ledger_dir_ready: AtomicBool,
    #[cfg(test)]
    semantic_index_loads: std::sync::atomic::AtomicUsize,
    #[cfg(test)]
    disk_sig_reads: std::sync::atomic::AtomicUsize,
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
        let pty_mgr = pty::PtyManager::with_data_dir(&env.data_dir);
        let state = Self {
            env,
            config_store,
            config_write_lock: Mutex::new(()),
            session_store,
            nerve_lock: RwLock::new(()),
            note_path_locks: PathLockTable::new(),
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
            trust_revision: AtomicU64::new(0),
            trust_persist_lock: Mutex::new(0),
            llm_cancel: Arc::new(llm::LlmCancelRegistry::new()),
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

    fn check_file_disk_sig(&self, raw_path: &str) -> Value {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return json!({
                "path": raw_path,
                "sig": "",
                "ok": false,
                "error": "checkFilesDiskSig: missing path"
            });
        }
        let p = Path::new(trimmed);
        if let Err(e) = dialogs::validate_local_path(p) {
            return json!({
                "path": raw_path,
                "sig": "",
                "ok": false,
                "error": e
            });
        }
        let stamp = match std::fs::metadata(p) {
            Ok(meta) => FileStamp {
                len: meta.len(),
                modified: meta.modified().ok(),
            },
            Err(e) => {
                return json!({
                    "path": raw_path,
                    "sig": "",
                    "ok": false,
                    "error": format!("checkFilesDiskSig failed: {e}")
                });
            }
        };
        let path_key = normalize_path_key(p);
        if stamp.modified.is_some() {
            let mut guard = self.disk_sig_cache.lock().expect("disk_sig_cache mutex");
            if let Some(sig) = guard.get_and_touch(&path_key, &stamp) {
                return json!({
                    "path": raw_path,
                    "sig": sig,
                    "ok": true
                });
            }
        }
        match NoteFileStore::read_note_content(p) {
            Ok(content) => {
                #[cfg(test)]
                self.disk_sig_reads
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let sig = cyrb53_utf16_sig(&content);
                if stamp.modified.is_some() {
                    let mut guard = self.disk_sig_cache.lock().expect("disk_sig_cache mutex");
                    guard.insert(path_key, stamp, sig.clone());
                }
                json!({
                    "path": raw_path,
                    "sig": sig,
                    "ok": true
                })
            }
            Err(e) => json!({
                "path": raw_path,
                "sig": "",
                "ok": false,
                "error": format!("checkFilesDiskSig failed: {e}")
            }),
        }
    }

    fn clear_semantic_index_cache(&self) {
        let mut guard = self
            .semantic_index
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.clear();
    }

    fn clear_disk_sig_cache(&self) {
        let mut guard = self
            .disk_sig_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.clear();
    }

    /// Evicts all rebuildable in-process caches (`SEARCH_CACHE`,
    /// `SEMANTIC_FRESHNESS_CACHE`, semantic index, `disk_sig_cache`,
    /// `PrintPreviewStore`, idle `pii::ENGINE_STATE` / `ORT_ENV`, and any
    /// remaining prewarmed boot assets) to reclaim heap memory on `trimMemory`
    /// and `TIMER_DETACH_COMMIT`.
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

    fn evict_semantic_index(&self, index_dir: &Path) {
        let mut guard = self.semantic_index.lock().expect("semantic_index mutex");
        guard.remove(index_dir);
    }

    fn cached_semantic_index_if_fresh(
        &self,
        index_dir: &Path,
    ) -> Option<(Arc<MmapVectorIndex>, SemanticIndexStamp)> {
        let stamp = read_semantic_index_stamp(index_dir)?;
        let guard = self.semantic_index.lock().expect("semantic_index mutex");
        guard
            .get_if_fresh(index_dir, &stamp)
            .map(|idx| (idx, stamp))
    }

    fn load_or_cache_semantic_index(&self, index_dir: &Path) -> Option<Arc<MmapVectorIndex>> {
        for attempt in 0..3 {
            let Some(stamp) = read_semantic_index_stamp(index_dir) else {
                if attempt < 2 {
                    std::thread::yield_now();
                    continue;
                }
                self.evict_semantic_index(index_dir);
                return None;
            };
            {
                let mut guard = self.semantic_index.lock().expect("semantic_index mutex");
                if let Some(idx) = guard.get_and_touch(index_dir, &stamp) {
                    return (!idx.is_empty()).then_some(idx);
                }
            }
            let require_manifest = stamp.generation.is_some();
            match MmapVectorIndex::open_mmap_snapshot(&stamp.snapshot_dir, require_manifest) {
                Ok(idx) => {
                    #[cfg(test)]
                    self.semantic_index_loads
                        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    if idx.is_empty() {
                        return None;
                    }
                    let arc = Arc::new(idx);
                    let mut guard = self.semantic_index.lock().expect("semantic_index mutex");
                    guard.insert(CachedSemanticIndex {
                        stamp,
                        index: Arc::clone(&arc),
                    });
                    return Some(arc);
                }
                Err(_) => {
                    // Retry if a concurrent writer swapped `current.json` and pruned the old
                    // generation between stamp resolution and opening the snapshot.
                    if attempt < 2 {
                        if let Some(next_stamp) = read_semantic_index_stamp(index_dir) {
                            if next_stamp != stamp {
                                continue;
                            }
                        }
                    }
                    return None;
                }
            }
        }
        None
    }

    fn save_trust_registry(&self, registry: &TrustRegistry) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(registry)
            .map_err(|e| format!("failed to serialize trust registry: {e}"))?;
        let path = self.env.data_dir.join("trust-registry.json");
        syki_core::storage::atomic::write_atomic_bytes(&path, &bytes)
            .map_err(|e| format!("failed to save trust registry: {e}"))
    }

    fn bump_trust_revision(&self) {
        self.trust_revision.fetch_add(1, AtomicOrdering::AcqRel);
    }

    /// Serializes trust-registry writes to disk without holding `self.policy` during disk I/O,
    /// always persisting the latest in-memory registry revision so older snapshots cannot
    /// overwrite newer trust decisions.
    fn persist_latest_trust_registry(&self) -> Result<(), String> {
        let mut last_persisted = self
            .trust_persist_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let (current_rev, snapshot) = {
            let engine = self.policy.lock().unwrap_or_else(|e| e.into_inner());
            let rev = self.trust_revision.load(AtomicOrdering::Acquire);
            (rev, engine.registry().clone())
        };
        if current_rev <= *last_persisted {
            return Ok(());
        }
        self.save_trust_registry(&snapshot)?;
        *last_persisted = current_rev;
        Ok(())
    }

    pub fn config_store(&self) -> &JsonConfigStore {
        &self.config_store
    }

    fn apply_saved_config_behaviors(
        &self,
        raw: &str,
        host_override: Option<&HostHandle>,
        emit_changed_key: Option<Option<&str>>,
    ) {
        self.edit_ledger_enabled
            .store(parse_edit_ledger_from_json(raw), AtomicOrdering::Release);
        let tray_resident = crate::webview_host::parse_tray_resident_from_json(raw);
        let stored_handle = self
            .host_handle
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(h) = host_override.or(stored_handle.as_ref()) {
            h.set_tray_resident(tray_resident);
            h.update_cached_config(raw, self.config_store.path());
            if let Some(changed_key) = emit_changed_key {
                let resolved_val =
                    resolve_config_with_defaults(raw, &AutoDetectHints::from_system());
                let payload = match changed_key {
                    Some(k) => json!({ "key": k, "config": resolved_val }),
                    None => json!({ "config": resolved_val }),
                };
                (h.event_sender)(RpcEvent {
                    topic: "config:changed".to_string(),
                    payload,
                });
            }
        } else if let Some(changed_key) = emit_changed_key {
            let sender = self
                .event_sender
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            if let Some(tx) = sender {
                let resolved_val =
                    resolve_config_with_defaults(raw, &AutoDetectHints::from_system());
                let payload = match changed_key {
                    Some(k) => json!({ "key": k, "config": resolved_val }),
                    None => json!({ "config": resolved_val }),
                };
                tx(RpcEvent {
                    topic: "config:changed".to_string(),
                    payload,
                });
            }
        }
    }

    /// Serializes a full `config.json` write through the shared config store and keeps
    /// active app behaviors (`edit_ledger_enabled`, `tray_resident`, cached host config)
    /// synchronized with disk.
    pub fn save_config_raw(
        &self,
        raw: &str,
        host_override: Option<&HostHandle>,
        emit_changed: bool,
    ) -> Result<(), StorageError> {
        let _cfg_guard = self
            .config_write_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        self.config_store.save_raw(raw)?;
        self.apply_saved_config_behaviors(raw, host_override, emit_changed.then_some(None));
        Ok(())
    }

    /// Atomically updates a single config key through the shared config store (failing closed
    /// on read/parse errors) and keeps active app behaviors synchronized with disk.
    pub fn set_config_key(
        &self,
        key: &str,
        value: Value,
        host_override: Option<&HostHandle>,
        emit_changed: bool,
    ) -> Result<String, String> {
        let _cfg_guard = self
            .config_write_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let next = self.config_store.update_key(key, value)?;
        self.apply_saved_config_behaviors(&next, host_override, emit_changed.then_some(Some(key)));
        Ok(next)
    }

    pub fn print_preview_store(&self) -> printing::PrintPreviewStore {
        self.print_preview.clone()
    }

    pub fn active_note_dir(&self) -> Option<PathBuf> {
        self.active_note_dir
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn authorize_note_dir(&self, dir: &Path) {
        if dir.as_os_str().is_empty() {
            return;
        }
        if let Ok(canon) = std::fs::canonicalize(dir) {
            if canon.is_dir() {
                self.authorized_note_dirs
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(canon);
            }
        }
    }

    fn authorize_note_dir_from_file(&self, path: &Path) {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            self.authorize_note_dir(parent);
        }
    }

    fn record_authorized_note_dirs_from_session_json(&self, raw: &str) {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return;
        }
        let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
            return;
        };
        let Some(tabs) = parsed.get("tabs").and_then(Value::as_array) else {
            return;
        };
        for tab in tabs {
            let Some(raw_path) = tab.get("path").and_then(Value::as_str) else {
                continue;
            };
            let path_str = raw_path.trim();
            if path_str.is_empty() {
                continue;
            }
            let path = Path::new(path_str);
            if dialogs::validate_local_path(path).is_ok() {
                self.authorize_note_dir_from_file(path);
            }
        }
    }

    fn set_active_note_dir_from_file(&self, path: &Path) {
        let dir = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .map(Path::to_path_buf);
        {
            let guard = self
                .active_note_dir
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if *guard == dir {
                return;
            }
        }
        if let Some(ref d) = dir {
            self.authorize_note_dir(d);
        }
        *self
            .active_note_dir
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = dir;
    }

    fn clear_active_note_dir(&self) {
        *self
            .active_note_dir
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
    }

    fn allowed_asset_roots(&self) -> Vec<PathBuf> {
        let mut roots = vec![self.env.data_dir.clone()];
        if let Some(note_dir) = self.active_note_dir() {
            roots.push(note_dir);
        }
        roots.push(ScrapStore::resolve_scrap_dir(
            &self.config_store.scrap_dir(),
        ));
        roots
    }

    fn authorized_drawing_roots(&self) -> Vec<PathBuf> {
        let mut roots = Vec::new();
        for root in self.allowed_asset_roots() {
            if let Ok(canon) = std::fs::canonicalize(&root) {
                if !roots.contains(&canon) {
                    roots.push(canon);
                }
            }
        }
        let guard = self
            .authorized_note_dirs
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for dir in guard.iter() {
            if !roots.contains(dir) {
                roots.push(dir.clone());
            }
        }
        roots
    }

    fn resolve_drawing_note_dir(
        &self,
        note_dir_param: Option<String>,
    ) -> Result<Option<PathBuf>, String> {
        if let Some(raw) = note_dir_param
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        {
            let dir_path = Path::new(&raw);
            dialogs::validate_local_path(dir_path)?;
            if dir_path
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
            {
                return Err("parent directory traversal is not allowed in noteDir".to_string());
            }
            let canonical_dir =
                std::fs::canonicalize(dir_path).map_err(|_| "noteDir not found".to_string())?;
            if !canonical_dir.is_dir() {
                return Err("noteDir is not a directory".to_string());
            }
            let authorized_roots = self.authorized_drawing_roots();
            if !authorized_roots
                .iter()
                .any(|root| canonical_dir.starts_with(root))
            {
                return Err("noteDir outside allowed roots".to_string());
            }
            return Ok(Some(canonical_dir));
        }
        Ok(self.active_note_dir())
    }

    fn resolve_default_folder_dir(&self, override_dir: Option<&str>) -> Option<PathBuf> {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Some(raw) = override_dir.map(str::trim).filter(|s| !s.is_empty()) {
            candidates.push(ScrapStore::resolve_scrap_dir(Path::new(raw)));
        }
        if let Ok(raw_cfg) = self.config_store.load_raw() {
            if let Ok(parsed) = serde_json::from_str::<Value>(&raw_cfg) {
                if let Some(dir) = parsed
                    .pointer("/general/defaultNoteDir")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    candidates.push(ScrapStore::resolve_scrap_dir(Path::new(dir)));
                }
            }
        }
        let scrap = ScrapStore::resolve_scrap_dir(&self.config_store.scrap_dir());
        candidates.push(scrap.clone());
        if let Some(parent) = scrap.parent() {
            candidates.push(parent.to_path_buf());
        }
        candidates.into_iter().find(|p| p.is_dir())
    }

    pub fn evaluate_plugin_reload_policy(
        &self,
        plugin_id: &str,
        plugin_dir: &Path,
    ) -> syki_core::policy::PolicyDecision {
        let sha256 = PolicyDecisionEngine::sha256_plugin_dir(plugin_dir).unwrap_or_default();
        let id = plugin_id.trim();
        let (decision, invalidated) = {
            let mut engine = self.policy.lock().unwrap_or_else(|e| e.into_inner());
            let prev_perms = engine.registry().plugin_permissions.get(id).cloned();
            let decision = engine.evaluate_plugin_reload_digest(plugin_id, &sha256);
            let perms_changed = engine.registry().plugin_permissions.get(id) != prev_perms.as_ref();
            let changed = decision.rule_id == "plugin.reload.hash_changed"
                || (decision.rule_id == "plugin.reload.dev_mode_allowed" && perms_changed);
            if changed {
                self.bump_trust_revision();
            }
            (decision, changed)
        };
        if invalidated {
            if let Err(err) = self.persist_latest_trust_registry() {
                eprintln!(
                    "[syki][policy] failed to persist trust registry during plugin reload ({id}): {err}"
                );
                self.policy
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .record_trust_persist_error(id, &err);
            }
        }
        decision
    }

    fn evaluate_shell_pipe_policy(
        &self,
        cmd_str: &str,
    ) -> Result<
        (shell_pipe::ParsedCommand, syki_core::policy::PolicyDecision),
        (Option<syki_core::policy::PolicyDecision>, String),
    > {
        let parsed = match shell_pipe::parse_cli_command(cmd_str) {
            Ok(p) => p,
            Err(reason) => {
                let decision = self
                    .policy
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .evaluate_program_exec("", &[]);
                return Err((Some(decision), reason));
            }
        };

        let (program, args) = parsed.policy_target();
        let decision = self
            .policy
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .evaluate_program_exec(program, &args);
        if decision.verdict != PolicyVerdict::Allow {
            let err_msg = format!(
                "command blocked by policy ({:?}): {}",
                decision.verdict, decision.reason
            );
            return Err((Some(decision), err_msg));
        }

        if let Err(reason) = shell_pipe::validate_cli_command(cmd_str) {
            return Err((None, reason));
        }

        Ok((parsed, decision))
    }

    pub fn evaluate_rpc_plugin_run_policy(
        &self,
        plugin_id: &str,
        command_id: &str,
        expose_rpc: bool,
    ) -> syki_core::policy::PolicyDecision {
        self.policy
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .evaluate_rpc_plugin_run(plugin_id, command_id, expose_rpc)
    }

    fn read_note_fast_and_cache_sig(&self, path: &Path) -> Result<Value, StorageError> {
        let stamp = read_file_stamp(path).filter(|s| s.modified.is_some());
        let loaded = NoteFileStore::read_note_fast(path)?;
        let sig = cyrb53_utf16_sig(&loaded.content);
        if let Some(stamp) = stamp {
            let mut guard = self.disk_sig_cache.lock().expect("disk_sig_cache mutex");
            guard.insert(normalize_path_key(path), stamp, sig.clone());
        }
        Ok(loaded_note_to_json_with_sig(&loaded, sig))
    }

    fn write_note_and_invalidate(
        &self,
        req_id: &str,
        path: &Path,
        content: &str,
        encoding: &str,
        err_prefix: &str,
        coded_err: bool,
    ) -> RpcResponse {
        match NoteFileStore::write_atomic_no_sig(path, content, encoding) {
            Ok(lossless) => {
                let sig = cyrb53_utf16_sig(content);
                let path_key = normalize_path_key(path);
                if lossless {
                    if let Some(stamp) = read_file_stamp(path).filter(|s| s.modified.is_some()) {
                        let mut guard = self.disk_sig_cache.lock().expect("disk_sig_cache mutex");
                        guard.insert(path_key, stamp, sig.clone());
                    } else {
                        let mut guard = self.disk_sig_cache.lock().expect("disk_sig_cache mutex");
                        guard.remove(&path_key);
                    }
                } else {
                    let mut guard = self.disk_sig_cache.lock().expect("disk_sig_cache mutex");
                    guard.remove(&path_key);
                }
                self.set_active_note_dir_from_file(path);
                let scrap_dir = self.config_store.scrap_dir();
                upsert_search_cache_file(path, lossless.then_some(content));
                invalidate_semantic_freshness_cache(&scrap_dir);
                invalidate_semantic_freshness_cache_for_path(path);
                RpcResponse::ok(req_id, save_result_json_with_sig(path, sig, false))
            }
            Err(e) => {
                let msg = format_save_error_for_path(err_prefix, &e, path);
                if coded_err {
                    let code = match &e {
                        StorageError::EncodingLossy { .. } => "FILE_ENCODING_LOSSY",
                        _ => {
                            let raw_msg = format!("{err_prefix}: {e}");
                            classify_file_io_error(&raw_msg, "FILE_SAVE_FAILED")
                        }
                    };
                    rpc_err_coded(req_id, code, msg)
                } else {
                    RpcResponse::err(req_id, msg)
                }
            }
        }
    }

    fn render_pdf_via_cdp(&self, opts_val: Value, method_name: &str) -> Result<Vec<u8>, String> {
        let settings: printing::PrintSettings = match opts_val {
            Value::String(s) => serde_json::from_str(&s).unwrap_or_default(),
            other => serde_json::from_value(other).unwrap_or_default(),
        };
        let cdp_params = settings.cdp_params()?;
        let handle = self.host_handle.lock().expect("host_handle mutex").clone();
        let Some(h) = handle else {
            return Err(format!("{method_name} requires active WebView2 host"));
        };
        h.call_devtools_protocol("Page.printToPDF", &cdp_params.to_string())
            .and_then(|raw| printing::decode_pdf_result(&raw))
    }

    fn check_pty_open_policy(&self) -> Result<(), String> {
        let decision = self
            .policy
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .evaluate_pty_open();
        if decision.verdict != PolicyVerdict::Allow {
            return Err(format!(
                "PTY denied by policy ({:?}): {}",
                decision.verdict, decision.reason
            ));
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn start_pty_session(
        &self,
        req_id: &str,
        explicit_id: &str,
        preset: &str,
        dir: &str,
        label: &str,
        cli_session_id: &str,
        cols: u16,
        rows: u16,
    ) -> RpcResponse {
        if let Err(e) = self.check_pty_open_policy() {
            return RpcResponse::err(req_id, e);
        }
        let sender = self
            .event_sender
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let task_guard = self.acquire_task_guard();
        match self.pty_mgr.start_session_with_options(
            explicit_id,
            preset,
            dir,
            label,
            cli_session_id,
            cols,
            rows,
            sender,
            task_guard,
        ) {
            Ok(info) => RpcResponse::ok(req_id, json!(info.to_string())),
            Err(e) => RpcResponse::err(req_id, e),
        }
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

    fn acquire_task_guard(&self) -> Option<host_lifecycle::TaskGuardToken> {
        self.task_guard
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(host_lifecycle::ActiveTaskGuard::acquire)
    }

    pub fn get_config_raw(&self) -> Result<String, syki_core::storage::StorageError> {
        self.config_store.load_raw()
    }

    pub fn save_config_merged(
        &self,
        patch_json: &str,
        host_override: Option<&HostHandle>,
        emit_changed: bool,
    ) -> Result<String, syki_core::storage::StorageError> {
        let _guard = self
            .config_write_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let merged = self.config_store.merge_save_raw(patch_json)?;
        self.apply_saved_config_behaviors(&merged, host_override, emit_changed.then_some(None));
        Ok(merged)
    }

    pub fn set_config_key_from_cli(
        &self,
        key: &str,
        value: Value,
        handle_override: Option<&HostHandle>,
    ) -> Result<Value, String> {
        let next = self.set_config_key(key, value, handle_override, true)?;
        Ok(resolve_config_with_defaults(
            &next,
            &AutoDetectHints::from_system(),
        ))
    }

    pub fn merge_config_from_cli(
        &self,
        patch: &Value,
        handle_override: Option<&HostHandle>,
    ) -> Result<Value, String> {
        let raw = serde_json::to_string(patch).map_err(|e| e.to_string())?;
        let merged = self
            .save_config_merged(&raw, handle_override, true)
            .map_err(|e| e.to_string())?;
        Ok(resolve_config_with_defaults(
            &merged,
            &AutoDetectHints::from_system(),
        ))
    }

    pub fn dispatch(&self, req: &RpcRequest) -> RpcResponse {
        if let Some(resp) = dispatch_core_rpc(self, req) {
            return resp;
        }
        match req.method.as_str() {
            "appendEditLedger" => {
                if !self.edit_ledger_enabled.load(AtomicOrdering::Acquire) {
                    return RpcResponse::ok(
                        &req.id,
                        json!({ "written": false, "reason": "disabled" }),
                    );
                }
                let line = match req.params.get(0) {
                    Some(Value::String(s)) => s.trim().to_string(),
                    Some(v) if v.is_object() => v.to_string(),
                    _ => return RpcResponse::err(&req.id, "appendEditLedger: missing JSON line"),
                };
                if line.is_empty() || serde_json::from_str::<Value>(&line).is_err() {
                    return RpcResponse::err(&req.id, "appendEditLedger: invalid JSON payload");
                }
                let ledger_path = self.env.data_dir.join("edit_ledger.jsonl");
                if !self.edit_ledger_dir_ready.load(AtomicOrdering::Acquire) {
                    if let Some(parent) = ledger_path.parent() {
                        if std::fs::create_dir_all(parent).is_ok() {
                            self.edit_ledger_dir_ready
                                .store(true, AtomicOrdering::Release);
                        }
                    }
                }
                let payload = format!("{line}\n");
                let append_once = |path: &Path| {
                    std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(path)
                        .and_then(|mut f| std::io::Write::write_all(&mut f, payload.as_bytes()))
                };
                let write_res = match append_once(&ledger_path) {
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        if let Some(parent) = ledger_path.parent() {
                            let _ = std::fs::create_dir_all(parent);
                        }
                        append_once(&ledger_path)
                    }
                    other => other,
                };
                match write_res {
                    Ok(_) => RpcResponse::ok(
                        &req.id,
                        json!({ "written": true, "path": ledger_path.to_string_lossy() }),
                    ),
                    Err(e) => RpcResponse::err(&req.id, format!("appendEditLedger failed: {e}")),
                }
            }

            "getNerveState" => {
                let _nerve_guard = self.nerve_lock.read().unwrap_or_else(|e| e.into_inner());
                let tsv_path = self.env.data_dir.join("nerve.tsv");
                let meta_path = self.env.data_dir.join("nerve_meta.json");
                let tsv_exists = tsv_path.exists();
                let meta_exists = meta_path.exists();
                let tsv_str = if tsv_exists {
                    match std::fs::read_to_string(&tsv_path) {
                        Ok(s) => s,
                        Err(e) => {
                            return RpcResponse::err(&req.id, format!("getNerveState failed: {e}"))
                        }
                    }
                } else {
                    String::new()
                };
                let meta_str = if meta_exists {
                    match std::fs::read_to_string(&meta_path) {
                        Ok(s) => s,
                        Err(e) => {
                            return RpcResponse::err(&req.id, format!("getNerveState failed: {e}"))
                        }
                    }
                } else {
                    "{}".to_string()
                };
                RpcResponse::ok(
                    &req.id,
                    json!({
                        "tsv": tsv_str,
                        "metaJson": meta_str,
                        "exists": tsv_exists || meta_exists
                    }),
                )
            }

            "saveNerveState" => {
                let tsv = param_str(&req.params, 0, "tsv").unwrap_or_default();
                let meta_raw = param_str(&req.params, 1, "metaJson").unwrap_or_default();
                let meta_trimmed = meta_raw.trim();
                let meta_to_write = if meta_trimmed.is_empty() {
                    "{}"
                } else {
                    if serde_json::from_str::<Value>(meta_trimmed).is_err() {
                        return RpcResponse::err(&req.id, "saveNerveState: invalid metaJson");
                    }
                    meta_trimmed
                };

                let history_val = match &req.params {
                    Value::Array(arr) => arr.get(2),
                    Value::Object(map) => map.get("historyLine"),
                    _ => None,
                };
                let history_line = match history_val {
                    None | Some(Value::Null) => None,
                    Some(Value::String(s)) => {
                        let t = s.trim();
                        if t.is_empty() {
                            None
                        } else {
                            if serde_json::from_str::<Value>(t).is_err() {
                                return RpcResponse::err(
                                    &req.id,
                                    "saveNerveState: invalid historyLine JSON",
                                );
                            }
                            Some(t.to_string())
                        }
                    }
                    Some(v) if v.is_object() => Some(v.to_string()),
                    Some(_) => {
                        return RpcResponse::err(&req.id, "saveNerveState: invalid historyLine")
                    }
                };

                let _nerve_guard = self.nerve_lock.write().unwrap_or_else(|e| e.into_inner());
                if let Err(e) = std::fs::create_dir_all(&self.env.data_dir) {
                    return RpcResponse::err(&req.id, format!("saveNerveState failed: {e}"));
                }
                if let Err(e) = syki_core::storage::atomic::write_atomic_bytes(
                    &self.env.data_dir.join("nerve.tsv"),
                    tsv.as_bytes(),
                ) {
                    return RpcResponse::err(&req.id, format!("saveNerveState failed: {e}"));
                }
                if let Err(e) = syki_core::storage::atomic::write_atomic_bytes(
                    &self.env.data_dir.join("nerve_meta.json"),
                    meta_to_write.as_bytes(),
                ) {
                    return RpcResponse::err(&req.id, format!("saveNerveState failed: {e}"));
                }
                if let Some(line) = history_line {
                    let history_path = self.env.data_dir.join("nerve_history.jsonl");
                    if let Err(e) = std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(&history_path)
                        .and_then(|mut f| {
                            std::io::Write::write_all(&mut f, format!("{line}\n").as_bytes())
                        })
                    {
                        return RpcResponse::err(&req.id, format!("saveNerveState failed: {e}"));
                    }
                }
                RpcResponse::ok(&req.id, json!({ "saved": true }))
            }

            "saveFileAs" => {
                let content = param_str(&req.params, 0, "content").unwrap_or_default();
                let encoding =
                    param_str(&req.params, 1, "encoding").unwrap_or_else(|| "UTF-8".into());
                let suggested = param_str(&req.params, 2, "suggestedPath");
                match dialogs::pick_save_file_with_kind(
                    None,
                    suggested.as_deref(),
                    dialogs::SaveFileKind::Markdown,
                    self.ui_locale(),
                ) {
                    Ok(Some(path)) => {
                        let path_lock = self.note_path_locks.lock_for(&path);
                        let _path_guard = path_lock.lock().unwrap_or_else(|e| e.into_inner());
                        self.write_note_and_invalidate(
                            &req.id,
                            &path,
                            &content,
                            &encoding,
                            "saveFileAs write failed",
                            true,
                        )
                    }
                    Ok(None) => RpcResponse::ok(&req.id, Value::Null),
                    Err(e) => rpc_err_coded(&req.id, "FILE_DIALOG_FAILED", e),
                }
            }

            "createNoteInFolder" => {
                let content = param_str(&req.params, 0, "content").unwrap_or_default();
                let encoding =
                    param_str(&req.params, 1, "encoding").unwrap_or_else(|| "UTF-8".into());
                let suggested_name = param_str(&req.params, 2, "suggestedName").unwrap_or_default();
                let folder = param_str(&req.params, 3, "folder").unwrap_or_default();
                if !folder.trim().is_empty() {
                    if let Err(e) = dialogs::validate_local_path(Path::new(folder.trim())) {
                        return RpcResponse::err(&req.id, e);
                    }
                }
                let target_dir = resolve_note_folder(&self.env, &folder);
                if let Err(e) = dialogs::validate_local_path(&target_dir) {
                    return RpcResponse::err(&req.id, e);
                }
                if let Err(e) = std::fs::create_dir_all(&target_dir) {
                    return RpcResponse::err(
                        &req.id,
                        format!("createNoteInFolder mkdir failed: {e}"),
                    );
                }
                loop {
                    let target_path = unique_note_path(&target_dir, &suggested_name);
                    let path_lock = self.note_path_locks.lock_for(&target_path);
                    let _path_guard = path_lock.lock().unwrap_or_else(|e| e.into_inner());
                    if !target_path.exists()
                        || unique_note_path(&target_dir, &suggested_name) == target_path
                    {
                        break self.write_note_and_invalidate(
                            &req.id,
                            &target_path,
                            &content,
                            &encoding,
                            "createNoteInFolder write failed",
                            false,
                        );
                    }
                }
            }

            "exportPlainTextAs" => {
                let (content, encoding, suggested) = parse_export_plain_text_params(&req.params);
                match dialogs::pick_save_file_with_kind(
                    None,
                    suggested.as_deref(),
                    dialogs::SaveFileKind::PlainText,
                    self.ui_locale(),
                ) {
                    Ok(Some(path)) => {
                        write_exported_plain_text(&req.id, &path, &content, &encoding)
                    }
                    Ok(None) => RpcResponse::ok(&req.id, Value::Null),
                    Err(e) => rpc_err_coded(&req.id, "FILE_DIALOG_FAILED", e),
                }
            }

            "resolveDroppedFile" => {
                let name = param_str(&req.params, 0, "name").unwrap_or_default();
                let size = param_u64(&req.params, 1, "size").unwrap_or(0);
                let _last_modified = param_u64(&req.params, 2, "lastModified");
                let dirs_raw = param_str(&req.params, 3, "dirs").unwrap_or_default();
                for dir in dirs_raw.lines().map(str::trim).filter(|d| !d.is_empty()) {
                    if let Err(e) = dialogs::validate_local_path(Path::new(dir)) {
                        return RpcResponse::err(&req.id, e);
                    }
                }
                let resolved = resolve_dropped_file_in_dirs(&name, size, &dirs_raw);
                RpcResponse::ok(&req.id, json!(resolved))
            }

            "resolveDroppedFilePaths" => {
                let paths = req
                    .params
                    .get(0)
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .map(|item| {
                                let p = item.as_str().map(str::trim).unwrap_or("");
                                if p.is_empty() {
                                    return String::new();
                                }
                                let path = Path::new(p);
                                if dialogs::validate_local_path(path).is_err() {
                                    return String::new();
                                }
                                if std::fs::metadata(path)
                                    .map(|m| m.is_file())
                                    .unwrap_or(false)
                                {
                                    p.to_string()
                                } else {
                                    String::new()
                                }
                            })
                            .collect::<Vec<String>>()
                    })
                    .unwrap_or_default();
                RpcResponse::ok(&req.id, json!(paths))
            }

            "saveAsset" => {
                let base_dir = param_str(&req.params, 0, "baseDir").unwrap_or_default();
                let ext = param_str(&req.params, 1, "ext").unwrap_or_default();
                let data_b64 = param_str(&req.params, 2, "dataBase64").unwrap_or_default();
                let allowed_roots = self.allowed_asset_roots();
                match assets_store::save_asset(
                    &self.env.data_dir,
                    &allowed_roots,
                    &base_dir,
                    &ext,
                    &data_b64,
                ) {
                    Ok(res) => {
                        RpcResponse::ok(&req.id, serde_json::to_value(res).unwrap_or(Value::Null))
                    }
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "importAssetFile" => {
                let base_dir = param_str(&req.params, 0, "baseDir").unwrap_or_default();
                let file_name = param_str(&req.params, 1, "fileName").unwrap_or_default();
                let data_b64 = param_str(&req.params, 2, "dataBase64").unwrap_or_default();
                let allowed_roots = self.allowed_asset_roots();
                match assets_store::import_asset_file(
                    &self.env.data_dir,
                    &allowed_roots,
                    &base_dir,
                    &file_name,
                    &data_b64,
                ) {
                    Ok(res) => {
                        RpcResponse::ok(&req.id, serde_json::to_value(res).unwrap_or(Value::Null))
                    }
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "copyPNGToClipboard" => {
                let data_url = param_str(&req.params, 0, "dataUrl").unwrap_or_default();
                match clipboard::copy_png_to_clipboard(&data_url) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "loadImageDrawing" => {
                let image_path = param_str(&req.params, 0, "imagePath").unwrap_or_default();
                let note_dir =
                    match self.resolve_drawing_note_dir(param_str(&req.params, 1, "noteDir")) {
                        Ok(dir) => dir,
                        Err(e) => return RpcResponse::err(&req.id, e),
                    };
                let extra_roots = self.authorized_drawing_roots();
                match assets_store::load_image_drawing(
                    &image_path,
                    note_dir.as_deref(),
                    &self.env.data_dir,
                    &extra_roots,
                ) {
                    Ok(opt) => {
                        RpcResponse::ok(&req.id, serde_json::to_value(opt).unwrap_or(Value::Null))
                    }
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "saveImageDrawing" => {
                let image_path = param_str(&req.params, 0, "imagePath").unwrap_or_default();
                let data_json = param_str(&req.params, 1, "dataJson").unwrap_or_default();
                let note_dir =
                    match self.resolve_drawing_note_dir(param_str(&req.params, 2, "noteDir")) {
                        Ok(dir) => dir,
                        Err(e) => return RpcResponse::err(&req.id, e),
                    };
                let extra_roots = self.authorized_drawing_roots();
                match assets_store::save_image_drawing(
                    &image_path,
                    &data_json,
                    note_dir.as_deref(),
                    &self.env.data_dir,
                    &extra_roots,
                ) {
                    Ok(ok) => RpcResponse::ok(&req.id, json!(ok)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "setIMEMode" => {
                let enable = param_bool(&req.params, 0, "enableJapanese").unwrap_or(false);
                ime::set_ime_mode(enable);
                RpcResponse::ok(&req.id, json!(true))
            }

            "retypeWithImeAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let romaji = param_str(&req.params, 1, "romaji").unwrap_or_default();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                ime::retype_with_ime_async(req_id, romaji, sender, self.acquire_task_guard());
                RpcResponse::ok(&req.id, json!(true))
            }

            "runCommandFilter" => {
                let cmd_str = param_str(&req.params, 0, "cmdStr").unwrap_or_default();
                let input = param_str(&req.params, 1, "input").unwrap_or_default();
                match self.evaluate_shell_pipe_policy(&cmd_str) {
                    Ok((parsed, _decision)) => {
                        let res = shell_pipe::run_parsed_command(&parsed, &input, None);
                        RpcResponse::ok(&req.id, serde_json::to_value(res).unwrap_or(Value::Null))
                    }
                    Err((decision, err_msg)) => {
                        let mut payload = json!({
                            "allowed": false,
                            "output": "",
                            "error": err_msg,
                            "exitCode": 126
                        });
                        if let Some(d) = decision {
                            payload["decision"] = json!(d);
                        }
                        RpcResponse::ok(&req.id, payload)
                    }
                }
            }

            "runCommandFilterAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let cmd_str = param_str(&req.params, 1, "cmdStr").unwrap_or_default();
                let input = param_str(&req.params, 2, "input").unwrap_or_default();
                match self.evaluate_shell_pipe_policy(&cmd_str) {
                    Ok((parsed, decision)) => {
                        let sender = self
                            .event_sender
                            .lock()
                            .expect("event_sender mutex")
                            .clone();
                        self.shell_pipe.run_parsed_async_with_guard(
                            req_id,
                            parsed,
                            input,
                            sender,
                            self.acquire_task_guard(),
                        );
                        RpcResponse::ok(&req.id, json!({ "allowed": true, "decision": decision }))
                    }
                    Err((decision, err_msg)) => {
                        let mut payload = json!({
                            "allowed": false,
                            "error": err_msg
                        });
                        if let Some(d) = decision {
                            payload["decision"] = json!(d);
                        }
                        RpcResponse::ok(&req.id, payload)
                    }
                }
            }

            "cancelCommandFilter" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let cancelled = self.shell_pipe.cancel(&req_id);
                RpcResponse::ok(&req.id, json!(cancelled))
            }

            "getPiiModelStatus" => {
                let status = crate::pii::get_status(&self.env.data_dir);
                RpcResponse::ok(&req.id, serde_json::to_value(status).unwrap_or(Value::Null))
            }

            "installPiiFilterAsync" => {
                let req_id = param_str(&req.params, 0, "reqId")
                    .unwrap_or_else(|| format!("pii_{}", chrono::Utc::now().timestamp_millis()));
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                crate::pii::install_pii_filter_async(
                    req_id,
                    self.env.data_dir.clone(),
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "cancelPiiFilterInstall" => {
                let cancelled = crate::pii::cancel_install();
                RpcResponse::ok(&req.id, json!(cancelled))
            }

            "removePiiFilter" => match crate::pii::remove_pii_filter(&self.env.data_dir) {
                Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                Err(e) => {
                    let detail = crate::pii::error_detail(&e);
                    RpcResponse::err_with_detail(&req.id, e, detail)
                }
            },

            "extractPiiSpans" => {
                let text = param_str(&req.params, 0, "text").unwrap_or_default();
                match crate::pii::extract_pii_spans(&self.env.data_dir, &text) {
                    Ok(spans) => {
                        RpcResponse::ok(&req.id, serde_json::to_value(spans).unwrap_or(Value::Null))
                    }
                    Err(e) => {
                        let detail = crate::pii::error_detail(&e);
                        RpcResponse::err_with_detail(&req.id, e, detail)
                    }
                }
            }

            "semanticStatus" => {
                let index_dir = self.env.data_dir.join("semindex");
                let sec = param_value(&req.params, 0, "section").unwrap_or_else(|| {
                    self.config_store
                        .load_raw()
                        .ok()
                        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                        .and_then(|v| v.get("semantic").cloned())
                        .unwrap_or_else(|| json!({}))
                });
                let enabled = sec
                    .get("enabled")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false);
                let base_url = sec
                    .pointer("/model/baseUrl")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let model = sec
                    .pointer("/model/model")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let destination = extract_host_port(base_url);
                let local = is_local_host(&destination);
                let consent_given = local
                    || sec
                        .pointer("/privacy/cloudConsent")
                        .and_then(|c| c.get(&destination))
                        .or_else(|| sec.get("consent").and_then(|c| c.get(&destination)))
                        .map(|v| {
                            v.as_bool() == Some(true)
                                || v.as_str().map(|s| !s.is_empty()).unwrap_or(false)
                        })
                        .unwrap_or(false);
                let scrap_dir = ScrapStore::resolve_scrap_dir(&self.config_store.scrap_dir());
                let folder_missing = !scrap_dir.is_dir();
                let (report, updated_time) =
                    if let Some((idx, stamp)) = self.cached_semantic_index_if_fresh(&index_dir) {
                        (
                            idx.status_report(enabled, stamp.vec_file.len),
                            stamp.vec_file.modified,
                        )
                    } else {
                        let updated_time = resolve_active_index_info(&index_dir)
                            .and_then(|info| std::fs::metadata(&info.vectors_path).ok())
                            .and_then(|m| m.modified().ok());
                        (semantic_status(&index_dir, enabled), updated_time)
                    };
                let diff = inspect_local_semantic_index_status(&scrap_dir, &index_dir);
                let exists = !diff.corrupt && report.state == "ready";
                let updated = updated_time
                    .map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339())
                    .unwrap_or_default();
                RpcResponse::ok(
                    &req.id,
                    json!({
                        "enabled": enabled,
                        "model": model,
                        "destination": destination,
                        "local": local,
                        "consent_given": consent_given,
                        "folder_missing": folder_missing,
                        "scrap_dir": scrap_dir.to_string_lossy(),
                        "exists": exists,
                        "corrupt": diff.corrupt,
                        "files": report.files_indexed,
                        "chunks": report.chunks_indexed,
                        "size_bytes": report.index_bytes,
                        "updated": updated,
                        "rebuild_needed": diff.rebuild_needed,
                        "new_files": diff.new_files,
                        "changed_files": diff.changed_files,
                        "removed_files": diff.removed_files,
                        "state": report.state,
                        "filesIndexed": report.files_indexed,
                        "chunksIndexed": report.chunks_indexed,
                        "indexBytes": report.index_bytes,
                        "simdBackend": report.simd_backend
                    }),
                )
            }

            "semanticUpdate" => {
                let sec = param_value(&req.params, 0, "section").unwrap_or_else(|| json!({}));
                if sec.get("enabled").and_then(|b| b.as_bool()) == Some(false) {
                    return RpcResponse::err(&req.id, "not_enabled");
                }
                let rebuild = param_bool(&req.params, 1, "rebuild").unwrap_or(false);
                let scrap_dir = ScrapStore::resolve_scrap_dir(&self.config_store.scrap_dir());
                let index_dir = self.env.data_dir.join("semindex");
                let cancel_guard = self.semantic_cancel.register();
                invalidate_semantic_freshness_cache(&scrap_dir);
                let sender_for_progress = Arc::clone(&self.event_sender);
                let t0 = std::time::Instant::now();
                match update_local_semantic_index_with_progress(
                    &scrap_dir,
                    &index_dir,
                    rebuild,
                    Some(cancel_guard.token()),
                    move |files_done, files_total, chunks_done, chunks_total| {
                        SemanticRefreshCoordinator::emit_event(
                            &sender_for_progress,
                            "semantic:progress",
                            json!({
                                "filesDone": files_done,
                                "filesTotal": files_total,
                                "chunksDone": chunks_done,
                                "chunksTotal": chunks_total
                            }),
                        );
                    },
                ) {
                    Ok(stats) => {
                        // Drop cached entry after publishing the new generation so in-flight
                        // readers stay non-blocking during the rebuild and new reads switch cleanly.
                        self.clear_semantic_index_cache();
                        let secs = (t0.elapsed().as_secs_f64() * 10.0).round() / 10.0;
                        SemanticRefreshCoordinator::emit_event(
                            &self.event_sender,
                            "semantic:progress",
                            json!({
                                "filesDone": stats.files,
                                "filesTotal": stats.files,
                                "chunksDone": stats.chunks,
                                "chunksTotal": stats.chunks
                            }),
                        );
                        RpcResponse::ok(
                            &req.id,
                            json!({
                                "files": stats.files,
                                "files_changed": stats.files_changed,
                                "files_removed": stats.files_removed,
                                "chunks": stats.chunks,
                                "embedded": stats.embedded,
                                "seconds": secs,
                                "rebuilt": stats.rebuilt,
                                "state": "ready"
                            }),
                        )
                    }
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "cancelSemanticUpdate" => {
                self.semantic_refresh.cancel_pending();
                self.semantic_cancel.cancel_all();
                RpcResponse::ok(&req.id, json!(true))
            }

            "searchScrapsSemantic" => {
                let query = param_str(&req.params, 0, "query").unwrap_or_default();
                let limit = param_u64(&req.params, 1, "limit").unwrap_or(20) as usize;
                let filter_raw = param_str(&req.params, 2, "filter")
                    .or_else(|| param_value(&req.params, 2, "filter").map(|v| v.to_string()))
                    .unwrap_or_default();
                let filter = ScrapFilter::parse(&filter_raw).unwrap_or_default();
                let default_dir = self.config_store.scrap_dir();
                let roots = match resolve_search_roots_param(&req.params, 3, &default_dir) {
                    Ok(roots) => roots,
                    Err(e) => return RpcResponse::err(&req.id, e),
                };

                let allowed_files = if !filter.is_empty() {
                    let allowed = filtered_file_paths_for_roots(&roots, &filter);
                    if allowed.is_empty() {
                        return RpcResponse::ok(
                            &req.id,
                            json!({
                                "results": [],
                                "notes": [],
                                "truncated": false,
                                "semantic": true,
                                "pending": 0,
                                "leftOut": 0
                            }),
                        );
                    }
                    Some(allowed)
                } else {
                    None
                };

                let mut merged_hits: Vec<SearchResult> = Vec::new();
                let mut query_vecs: std::collections::HashMap<usize, Vec<f32>> =
                    std::collections::HashMap::new();
                let mut pending_roots: usize = 0;

                for root in &roots {
                    let resolved_root = ScrapStore::resolve_scrap_dir(root);
                    let index_dir =
                        root_index_dir(&self.env.data_dir, &default_dir, &resolved_root);

                    if !is_semantic_index_fresh_cached(&resolved_root, &index_dir) {
                        self.semantic_refresh
                            .schedule(resolved_root, index_dir.clone());
                        pending_roots += 1;
                    }
                    let idx_opt = self.load_or_cache_semantic_index(&index_dir);

                    if let Some(idx) = idx_opt {
                        let dim = idx.dim();
                        let q_vec = query_vecs
                            .entry(dim)
                            .or_insert_with(|| embed_local_hash(&query, dim));
                        let hits = match allowed_files.as_ref() {
                            Some(allowed) => idx.search_filtered_normalized(q_vec, limit, allowed),
                            None => idx.search(q_vec, limit),
                        };
                        merged_hits.extend(hits);
                    }
                }

                if !merged_hits.is_empty() {
                    let mut best_by_key: std::collections::HashMap<(String, usize), SearchResult> =
                        std::collections::HashMap::with_capacity(merged_hits.len());
                    for hit in merged_hits {
                        let line = hit.matches.first().map(|m| m.line).unwrap_or(0);
                        let score = hit
                            .matches
                            .first()
                            .and_then(|m| m.score)
                            .unwrap_or(f64::NEG_INFINITY);
                        let key = (normalize_path_key_str(&hit.file_path), line);
                        match best_by_key.get(&key) {
                            Some(existing)
                                if existing
                                    .matches
                                    .first()
                                    .and_then(|m| m.score)
                                    .unwrap_or(f64::NEG_INFINITY)
                                    >= score => {}
                            _ => {
                                best_by_key.insert(key, hit);
                            }
                        }
                    }
                    let mut ranked: Vec<SearchResult> = best_by_key.into_values().collect();
                    ranked.sort_by(|a, b| {
                        let sa = a.matches.first().and_then(|m| m.score).unwrap_or(0.0);
                        let sb = b.matches.first().and_then(|m| m.score).unwrap_or(0.0);
                        sb.total_cmp(&sa)
                            .then_with(|| a.file_path.cmp(&b.file_path))
                            .then_with(|| {
                                let la = a.matches.first().map(|m| m.line).unwrap_or(0);
                                let lb = b.matches.first().map(|m| m.line).unwrap_or(0);
                                la.cmp(&lb)
                            })
                    });
                    ranked.truncate(limit.max(1));
                    return RpcResponse::ok(
                        &req.id,
                        json!({
                            "results": ranked,
                            "notes": [],
                            "truncated": false,
                            "semantic": true,
                            "pending": pending_roots,
                            "leftOut": 0
                        }),
                    );
                }

                let fallback = search_roots_parallel(&roots, &query, limit, &filter);
                RpcResponse::ok(
                    &req.id,
                    json!({
                        "results": fallback,
                        "notes": [],
                        "truncated": false,
                        "semantic": false,
                        "pending": pending_roots,
                        "leftOut": 0
                    }),
                )
            }

            "openQuickCapture" => {
                if let Some(h) = self.host_handle.lock().expect("host_handle mutex").as_ref() {
                    h.open_quick_capture();
                }
                RpcResponse::ok(&req.id, json!(true))
            }

            "updateGlobalShortcut" => {
                let spec = param_str(&req.params, 0, "shortcut").unwrap_or_default();
                let guard = self.host_handle.lock().expect("host_handle mutex");
                if let Some(h) = guard.as_ref() {
                    match h.update_main_hotkey(&spec) {
                        Ok(ok) => RpcResponse::ok(&req.id, json!(ok)),
                        Err(e) => RpcResponse::err(&req.id, e),
                    }
                } else {
                    match host_lifecycle::parse_shortcut(&spec) {
                        Some(_) => RpcResponse::ok(&req.id, json!(true)),
                        None => RpcResponse::err(&req.id, format!("invalid shortcut: {spec}")),
                    }
                }
            }

            "updateQuickCaptureShortcut" => {
                let spec = param_str(&req.params, 0, "shortcut").unwrap_or_default();
                let guard = self.host_handle.lock().expect("host_handle mutex");
                if let Some(h) = guard.as_ref() {
                    match h.update_qc_hotkey(&spec) {
                        Ok(ok) => RpcResponse::ok(&req.id, json!(ok)),
                        Err(e) => RpcResponse::err(&req.id, e),
                    }
                } else if spec.trim().is_empty() || host_lifecycle::parse_shortcut(&spec).is_some()
                {
                    RpcResponse::ok(&req.id, json!(true))
                } else {
                    RpcResponse::err(&req.id, format!("invalid shortcut: {spec}"))
                }
            }

            "isSendToShortcutInstalled" => {
                let installed = sendto_cmd_path().map(|p| p.is_file()).unwrap_or(false);
                RpcResponse::ok(&req.id, json!(installed))
            }
            "installSendToShortcut" => match sendto_cmd_path() {
                Some(p) => {
                    let exe = std::env::current_exe()
                        .map(|e| e.to_string_lossy().into_owned())
                        .unwrap_or_else(|_| "syki.exe".to_string());
                    let body = format!("@echo off\r\nstart \"\" \"{exe}\" \"%~1\"\r\n");
                    if let Some(parent) = p.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    match std::fs::write(&p, body) {
                        Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                        Err(e) => {
                            RpcResponse::err(&req.id, format!("installSendToShortcut failed: {e}"))
                        }
                    }
                }
                None => RpcResponse::err(&req.id, "APPDATA not set"),
            },
            "uninstallSendToShortcut" => match sendto_cmd_path() {
                Some(p) => {
                    if p.exists() {
                        if let Err(e) = std::fs::remove_file(&p) {
                            return RpcResponse::err(
                                &req.id,
                                format!("uninstallSendToShortcut failed: {e}"),
                            );
                        }
                    }
                    RpcResponse::ok(&req.id, json!(true))
                }
                None => RpcResponse::err(&req.id, "APPDATA not set"),
            },

            "printPreview" => {
                let opts_val = param_value(&req.params, 0, "options").unwrap_or_else(|| json!({}));
                match self.render_pdf_via_cdp(opts_val, "printPreview") {
                    Ok(pdf) => {
                        let (url, pages) = self.print_preview.set_pdf(pdf);
                        RpcResponse::ok(&req.id, json!({ "url": url, "pages": pages }))
                    }
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "printPickPdfPath" => {
                let suggested = param_str(&req.params, 0, "suggestedName");
                match printing::pick_pdf_save_path(suggested.as_deref(), self.ui_locale()) {
                    Ok(Some(p)) => RpcResponse::ok(&req.id, json!(p.to_string_lossy())),
                    Ok(None) => RpcResponse::ok(&req.id, Value::Null),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "printSavePdf" => {
                let opts_val = param_value(&req.params, 0, "options").unwrap_or_else(|| json!({}));
                let out_path = param_str(&req.params, 1, "outPath").unwrap_or_default();
                if out_path.trim().is_empty() {
                    return RpcResponse::err(&req.id, "printSavePdf: missing output path");
                }
                if let Err(e) = dialogs::validate_local_path(Path::new(out_path.trim())) {
                    return RpcResponse::err(&req.id, e);
                }
                match self.render_pdf_via_cdp(opts_val, "printSavePdf") {
                    Ok(pdf) => {
                        match syki_core::storage::atomic::write_atomic_bytes(
                            Path::new(out_path.trim()),
                            &pdf,
                        ) {
                            Ok(()) => RpcResponse::ok(&req.id, json!(out_path.trim())),
                            Err(e) => RpcResponse::err(&req.id, format!("write PDF failed: {e}")),
                        }
                    }
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "printPreviewClose" => {
                self.print_preview.clear();
                RpcResponse::ok(&req.id, json!(true))
            }

            "printSystem" => {
                let handle = self.host_handle.lock().expect("host_handle mutex").clone();
                if let Some(h) = handle {
                    match h.eval_js_rpc("window.print(); true") {
                        Ok(_) => RpcResponse::ok(&req.id, json!(true)),
                        Err(e) => RpcResponse::err(&req.id, e),
                    }
                } else {
                    RpcResponse::err(&req.id, "printSystem requires active WebView2 host")
                }
            }

            "detectLLMProvider" => RpcResponse::ok(&req.id, llm::detect_llm_provider()),

            "fetchModels" => {
                let base_url = param_str(&req.params, 0, "baseUrl").unwrap_or_default();
                let api_key = param_str(&req.params, 1, "apiKey").unwrap_or_default();
                match llm::fetch_models_sync(&base_url, &api_key) {
                    Ok(val) => RpcResponse::ok(&req.id, val),
                    Err(err) => RpcResponse::err(&req.id, err),
                }
            }

            "queryLLMAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let prompt = param_str(&req.params, 1, "prompt").unwrap_or_default();
                let config_json = param_str(&req.params, 2, "config").unwrap_or_default();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                llm::query_llm_async_cancellable_with_data_dir(
                    req_id,
                    prompt,
                    config_json,
                    Some(Arc::clone(&self.llm_cancel)),
                    Some(self.env.data_dir.clone()),
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "queryDecisionAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let mut action_cfg_json =
                    param_json_str(&req.params, 1, "actionConfig").unwrap_or_default();
                let default_cfg_json =
                    param_json_str(&req.params, 2, "defaultConfig").unwrap_or_default();
                let input = param_str(&req.params, 3, "input").unwrap_or_default();
                let choices = param_decision_choices(&req.params, 4, "choices");
                let fallback = param_str(&req.params, 5, "fallback").unwrap_or_default();
                let prompt_raw = param_str(&req.params, 6, "prompt").unwrap_or_default();
                let timeout_ms = param_u64(&req.params, 7, "timeoutMs");

                let mut cfg = llm::DecisionConfig::from_json_str(&action_cfg_json);
                cfg.strip_untrusted_overrides();
                if let Some(ms) = timeout_ms.filter(|&v| v > 0) {
                    if cfg.timeout_ms.is_none() {
                        cfg.timeout_ms = Some(ms);
                    }
                }
                if let Ok(serialized) = serde_json::to_string(&cfg) {
                    action_cfg_json = serialized;
                }

                let combined_prompt = if prompt_raw.is_empty() {
                    input
                } else if input.is_empty() {
                    prompt_raw
                } else if prompt_raw.contains("{{input}}") {
                    prompt_raw.replace("{{input}}", &input)
                } else {
                    format!("{prompt_raw}\n\n{input}")
                };

                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                llm::query_decision_async_with_data_dir_and_guard(
                    req_id,
                    combined_prompt,
                    choices,
                    fallback,
                    action_cfg_json,
                    default_cfg_json,
                    Some(Arc::clone(&self.llm_cancel)),
                    sender,
                    Some(self.env.data_dir.clone()),
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "cancelLLMRequest" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                RpcResponse::ok(&req.id, json!(self.llm_cancel.cancel(&req_id)))
            }

            "runProgramAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let program = param_str(&req.params, 1, "program").unwrap_or_default();
                let args = param_str_vec(&req.params, 2, "args");
                let stdin_data = param_str(&req.params, 3, "stdin").unwrap_or_default();

                let decision = self
                    .policy
                    .lock()
                    .expect("policy mutex")
                    .evaluate_program_exec(&program, &args);
                if decision.verdict != PolicyVerdict::Allow {
                    return RpcResponse::ok(
                        &req.id,
                        json!({ "allowed": false, "decision": decision }),
                    );
                }

                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                run_program_direct_async(
                    req_id,
                    program,
                    args,
                    stdin_data,
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!({ "allowed": true, "decision": decision }))
            }

            "getPolicyAuditLog" => {
                let log = self.policy.lock().expect("policy mutex").audit_log();
                RpcResponse::ok(&req.id, json!(log))
            }

            "listPlugins" => {
                let roots = crate::ext_store::ExtRoots::new(
                    crate::ext_store::portable_dir_from_exe(),
                    self.env.data_dir.clone(),
                    crate::ext_store::safe_mode_from_args(),
                );
                RpcResponse::ok(&req.id, json!(roots.list_plugins()))
            }

            "openPluginsFolder" => {
                let roots = crate::ext_store::ExtRoots::new(
                    crate::ext_store::portable_dir_from_exe(),
                    self.env.data_dir.clone(),
                    crate::ext_store::safe_mode_from_args(),
                );
                let plugins_dir = roots.active_plugins_dir();
                match std::fs::create_dir_all(&plugins_dir)
                    .map_err(|e| format!("failed to create plugins directory: {e}"))
                    .and_then(|()| dialogs::open_path_in_shell(&plugins_dir))
                {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "evaluatePluginLoad" => {
                let plugin_id = param_str(&req.params, 0, "pluginId").unwrap_or_default();
                let id = plugin_id.trim();
                if id.is_empty() {
                    return RpcResponse::ok(
                        &req.id,
                        json!({
                            "allowed": false,
                            "verdict": PolicyVerdict::Deny,
                            "reason": "pluginId is required",
                            "sha256": ""
                        }),
                    );
                }
                let roots = crate::ext_store::ExtRoots::new(
                    crate::ext_store::portable_dir_from_exe(),
                    self.env.data_dir.clone(),
                    crate::ext_store::safe_mode_from_args(),
                );
                let Some(resolved) = roots.resolve_plugin_entry(id) else {
                    return RpcResponse::ok(
                        &req.id,
                        json!({
                            "allowed": false,
                            "verdict": PolicyVerdict::Deny,
                            "reason": format!("plugin file not found: {id}"),
                            "sha256": ""
                        }),
                    );
                };
                let Some(plugin_dir) = resolved.path.parent() else {
                    return RpcResponse::ok(
                        &req.id,
                        json!({
                            "allowed": false,
                            "verdict": PolicyVerdict::Deny,
                            "reason": format!("failed to resolve plugin directory: {id}"),
                            "sha256": ""
                        }),
                    );
                };
                let Ok(sha256) = PolicyDecisionEngine::sha256_plugin_dir(plugin_dir) else {
                    return RpcResponse::ok(
                        &req.id,
                        json!({
                            "allowed": false,
                            "verdict": PolicyVerdict::Deny,
                            "reason": format!("failed to hash plugin directory: {id}"),
                            "sha256": ""
                        }),
                    );
                };
                let requested_permissions =
                    syki_core::policy::extract_requested_permissions(plugin_dir);
                let (decision, granted_permissions, invalidated) = {
                    let mut engine = self.policy.lock().unwrap_or_else(|e| e.into_inner());
                    let prev_perms = engine.registry().plugin_permissions.get(id).cloned();
                    let decision = engine.evaluate_plugin_load_digest(id, &sha256);
                    let granted = if decision.verdict == PolicyVerdict::Allow {
                        engine.granted_permissions_for_hash(id, &sha256)
                    } else {
                        Vec::new()
                    };
                    let perms_changed =
                        engine.registry().plugin_permissions.get(id) != prev_perms.as_ref();
                    let changed = decision.rule_id == "plugin.load.hash_mismatch"
                        || (decision.rule_id == "plugin.load.dev_mode_hash_changed"
                            && perms_changed);
                    if changed {
                        self.bump_trust_revision();
                    }
                    (decision, granted, changed)
                };
                let mut persist_error: Option<String> = None;
                if invalidated {
                    if let Err(err) = self.persist_latest_trust_registry() {
                        eprintln!(
                            "[syki][policy] failed to persist trust registry during evaluatePluginLoad ({id}): {err}"
                        );
                        self.policy
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .record_trust_persist_error(id, &err);
                        persist_error = Some(err);
                    }
                }
                let mut payload = json!({
                    "allowed": decision.verdict == PolicyVerdict::Allow,
                    "verdict": decision.verdict,
                    "ruleId": decision.rule_id,
                    "reason": decision.reason,
                    "sha256": sha256,
                    "grantedPermissions": granted_permissions,
                    "requestedPermissions": requested_permissions
                });
                if let (Some(err), Some(obj)) = (persist_error, payload.as_object_mut()) {
                    obj.insert("persistError".to_string(), Value::String(err));
                }
                RpcResponse::ok(&req.id, payload)
            }

            "approvePlugin" => {
                let plugin_id = param_str(&req.params, 0, "pluginId").unwrap_or_default();
                let sha256_hex = param_str(&req.params, 1, "sha256")
                    .or_else(|| param_str(&req.params, 1, "sha256Hex"))
                    .unwrap_or_default();
                let permissions: Vec<String> = match &req.params {
                    Value::Array(arr) => arr
                        .get(2)
                        .and_then(|v| v.as_array())
                        .map(|list| {
                            list.iter()
                                .filter_map(|v| v.as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default(),
                    Value::Object(map) => map
                        .get("permissions")
                        .and_then(|v| v.as_array())
                        .map(|list| {
                            list.iter()
                                .filter_map(|v| v.as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default(),
                    _ => Vec::new(),
                };
                if plugin_id.trim().is_empty() || sha256_hex.trim().is_empty() {
                    return RpcResponse::err(&req.id, "pluginId and sha256 are required");
                }
                {
                    let mut engine = self.policy.lock().unwrap_or_else(|e| e.into_inner());
                    engine.approve_plugin_with_permissions(&plugin_id, &sha256_hex, &permissions);
                    self.bump_trust_revision();
                }
                match self.persist_latest_trust_registry() {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "revokePlugin" => {
                let plugin_id = param_str(&req.params, 0, "pluginId").unwrap_or_default();
                let id = plugin_id.trim();
                if id.is_empty() {
                    return RpcResponse::err(&req.id, "pluginId is required");
                }
                let changed = {
                    let mut engine = self.policy.lock().unwrap_or_else(|e| e.into_inner());
                    let ok = engine.revoke_plugin(id);
                    if ok {
                        self.bump_trust_revision();
                    }
                    ok
                };
                if changed {
                    if let Err(e) = self.persist_latest_trust_registry() {
                        return RpcResponse::err(&req.id, e);
                    }
                }
                RpcResponse::ok(&req.id, json!(changed))
            }

            "setPluginDevMode" => {
                let plugin_id = param_str(&req.params, 0, "pluginId").unwrap_or_default();
                let enabled = param_bool(&req.params, 1, "enabled").unwrap_or(false);
                let changed = {
                    let mut engine = self.policy.lock().unwrap_or_else(|e| e.into_inner());
                    let ok = engine.set_dev_mode(&plugin_id, enabled);
                    if ok {
                        self.bump_trust_revision();
                    }
                    ok
                };
                if changed {
                    if let Err(e) = self.persist_latest_trust_registry() {
                        return RpcResponse::err(&req.id, e);
                    }
                }
                RpcResponse::ok(&req.id, json!(changed))
            }

            "approveProgram" => {
                let program = param_str(&req.params, 0, "program").unwrap_or_default();
                if program.trim().is_empty() {
                    return RpcResponse::err(&req.id, "program is required");
                }
                {
                    let mut engine = self.policy.lock().unwrap_or_else(|e| e.into_inner());
                    engine.approve_program(&program);
                    self.bump_trust_revision();
                }
                match self.persist_latest_trust_registry() {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "approvePty" => {
                {
                    let mut engine = self.policy.lock().unwrap_or_else(|e| e.into_inner());
                    engine.approve_pty();
                    self.bump_trust_revision();
                }
                match self.persist_latest_trust_registry() {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "saveQcThemeCache" => {
                let snapshot_val = match &req.params {
                    Value::Array(arr) => arr.first().cloned(),
                    Value::Object(map) => map
                        .get("snapshot")
                        .cloned()
                        .or_else(|| Some(req.params.clone())),
                    _ => None,
                };
                let Some(val) = snapshot_val else {
                    return RpcResponse::err(&req.id, "snapshot object is required");
                };
                let bytes = match val {
                    Value::String(s) => s.into_bytes(),
                    other => match serde_json::to_vec_pretty(&other) {
                        Ok(b) => b,
                        Err(e) => {
                            return RpcResponse::err(
                                &req.id,
                                format!("failed to serialize qc theme cache: {e}"),
                            );
                        }
                    },
                };
                let path = self.env.data_dir.join("qc-theme-cache.json");
                match syki_core::storage::atomic::write_atomic_bytes_nosync(&path, &bytes) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => {
                        RpcResponse::err(&req.id, format!("failed to save qc theme cache: {e}"))
                    }
                }
            }

            "autocompleteAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let prefix = param_str(&req.params, 1, "prefix").unwrap_or_default();
                let suffix = param_str(&req.params, 2, "suffix").unwrap_or_default();
                let config_json = param_str(&req.params, 3, "config").unwrap_or_default();
                let data_dir = self.env.data_dir.clone();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                llm::autocomplete_async(
                    req_id,
                    prefix,
                    suffix,
                    config_json,
                    data_dir,
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "getGhostStatus" => {
                RpcResponse::ok(&req.id, crate::ghost::get_ghost_status(&self.env.data_dir))
            }

            "installGhostAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let data_dir = self.env.data_dir.clone();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                crate::ghost::install_ghost_async(
                    data_dir,
                    req_id,
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "cancelGhostInstall" => {
                crate::ghost::cancel_ghost_install();
                RpcResponse::ok(&req.id, json!(true))
            }

            "getLiteStatus" => RpcResponse::ok(
                &req.id,
                crate::lite_sidecar::get_lite_status(Some(&self.env.data_dir)),
            ),

            "installLiteAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let model =
                    param_str(&req.params, 1, "model").unwrap_or_else(|| "syki-lite-v5".into());
                let hf_token = param_str(&req.params, 2, "hfToken").unwrap_or_default();
                let data_dir = self.env.data_dir.clone();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                crate::lite_sidecar::install_lite_async(
                    data_dir,
                    model,
                    hf_token,
                    req_id,
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "cancelLiteInstall" => {
                crate::lite_sidecar::cancel_lite_install();
                RpcResponse::ok(&req.id, json!(true))
            }

            "removeDiagram" => match crate::lite_sidecar::remove_diagram(&self.env.data_dir) {
                Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                Err(e) => RpcResponse::err(&req.id, e),
            },

            "removeLite" => match crate::lite_sidecar::remove_lite(&self.env.data_dir) {
                Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                Err(e) => RpcResponse::err(&req.id, e),
            },

            "removeGhost" => match crate::ghost::remove_ghost(&self.env.data_dir) {
                Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                Err(e) => RpcResponse::err(&req.id, e),
            },

            "getDecisionStatus" => RpcResponse::ok(
                &req.id,
                crate::decision::get_decision_status(&self.env.data_dir),
            ),

            "installDecisionAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let data_dir = self.env.data_dir.clone();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                crate::decision::install_decision_async(
                    data_dir,
                    req_id,
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "cancelDecisionInstall" => {
                crate::decision::cancel_decision_install();
                RpcResponse::ok(&req.id, json!(true))
            }

            "removeDecision" => match crate::decision::remove_decision(&self.env.data_dir) {
                Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                Err(e) => rpc_err_coded(&req.id, "MODEL_REMOVE_FAILED", e),
            },

            "queryVisionAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let prompt = param_str(&req.params, 1, "prompt").unwrap_or_default();
                let b64 = param_str(&req.params, 2, "base64").unwrap_or_default();
                let mime =
                    param_str(&req.params, 3, "mimeType").unwrap_or_else(|| "image/png".into());
                let config_json = param_str(&req.params, 4, "config").unwrap_or_default();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                llm::query_vision_async(
                    req_id,
                    prompt,
                    b64,
                    mime,
                    config_json,
                    Some(self.env.data_dir.clone()),
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "generateImageAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let prompt = param_str(&req.params, 1, "prompt").unwrap_or_default();
                let config_json = param_str(&req.params, 2, "config").unwrap_or_default();
                let note_path = param_str(&req.params, 3, "notePath").unwrap_or_default();
                let data_dir = self.env.data_dir.clone();
                let allowed_roots = self.allowed_asset_roots();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                llm::generate_image_async(
                    req_id,
                    prompt,
                    config_json,
                    note_path,
                    data_dir,
                    allowed_roots,
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "processDroppedMedia" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let file_name = param_str(&req.params, 1, "fileName").unwrap_or_default();
                let mime = param_str(&req.params, 2, "mimeType").unwrap_or_default();
                let b64 = param_str(&req.params, 3, "data").unwrap_or_default();
                let vision_cfg = param_str(&req.params, 4, "visionConfig").unwrap_or_default();
                let voice_cfg = param_str(&req.params, 5, "voiceConfig").unwrap_or_default();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                if speech::is_audio_media(&file_name, &mime) {
                    speech::transcribe_dropped_audio_async(
                        self.env.data_dir.clone(),
                        req_id,
                        file_name,
                        b64,
                        mime,
                        voice_cfg,
                        sender,
                        self.acquire_task_guard(),
                    );
                } else {
                    llm::process_dropped_media_async(
                        req_id,
                        file_name,
                        mime,
                        b64,
                        vision_cfg,
                        Some(self.env.data_dir.clone()),
                        sender,
                        self.acquire_task_guard(),
                    );
                }
                RpcResponse::ok(&req.id, json!(true))
            }

            "checkAppUpdate" => {
                match crate::llm::shared_http_agent()
                    .get("https://api.github.com/repos/youshinh/syki/releases/latest")
                    .timeout(std::time::Duration::from_secs(12))
                    .set("User-Agent", "syki-app")
                    .set("Accept", "application/vnd.github.v3+json")
                    .call()
                {
                    Ok(resp) => match resp.into_string() {
                        Ok(body) => match serde_json::from_str::<serde_json::Value>(&body) {
                            Ok(val) => RpcResponse::ok(&req.id, val),
                            Err(e) => RpcResponse::err(&req.id, format!("invalid JSON: {e}")),
                        },
                        Err(e) => RpcResponse::err(&req.id, format!("read response error: {e}")),
                    },
                    Err(crate::http_client::HttpError::Status(404, _)) => RpcResponse::ok(
                        &req.id,
                        json!({
                            "tag_name": syki_core::APP_VERSION,
                            "html_url": "https://github.com/youshinh/syki/releases",
                            "no_release": true
                        }),
                    ),
                    Err(crate::http_client::HttpError::Status(code, _)) => {
                        RpcResponse::err(&req.id, format!("GitHub HTTP {code}"))
                    }
                    Err(e) => RpcResponse::err(
                        &req.id,
                        format!(
                            "GitHub check failed: {}",
                            crate::llm::redact_url_secrets(&e.to_string())
                        ),
                    ),
                }
            }

            "generateCliCommandAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let prompt_text = param_str(&req.params, 1, "promptText").unwrap_or_default();
                let config_json = param_str(&req.params, 2, "config").unwrap_or_default();
                let ctx_json = param_str(&req.params, 3, "contextMeta").unwrap_or_default();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                llm::generate_cli_command_async(
                    req_id,
                    prompt_text,
                    config_json,
                    ctx_json,
                    Some(self.env.data_dir.clone()),
                    Arc::clone(&self.policy),
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "ptyAvailablePresets" => {
                RpcResponse::ok(&req.id, json!(pty::available_presets().to_string()))
            }
            "ptyList" => RpcResponse::ok(&req.id, self.pty_mgr.list_sessions()),
            "ptyStart" => {
                let preset = param_str(&req.params, 0, "preset").unwrap_or_else(|| "cmd".into());
                let dir = param_str(&req.params, 1, "dir").unwrap_or_default();
                let cols = param_u64(&req.params, 2, "cols").unwrap_or(100) as u16;
                let rows = param_u64(&req.params, 3, "rows").unwrap_or(30) as u16;
                self.start_pty_session(&req.id, "", &preset, &dir, "", "", cols, rows)
            }
            "ptyStartWithOptions" => {
                let explicit_id = param_str(&req.params, 0, "explicitId").unwrap_or_default();
                let preset = param_str(&req.params, 1, "preset").unwrap_or_else(|| "cmd".into());
                let dir = param_str(&req.params, 2, "dir").unwrap_or_default();
                let label = param_str(&req.params, 3, "label").unwrap_or_default();
                let cli_session_id = param_str(&req.params, 4, "cliSessionId").unwrap_or_default();
                let cols = param_u64(&req.params, 6, "cols").unwrap_or(100) as u16;
                let rows = param_u64(&req.params, 7, "rows").unwrap_or(30) as u16;
                self.start_pty_session(
                    &req.id,
                    &explicit_id,
                    &preset,
                    &dir,
                    &label,
                    &cli_session_id,
                    cols,
                    rows,
                )
            }
            "ptyWrite" => {
                use base64::engine::general_purpose::STANDARD;
                use base64::Engine as _;
                let id = param_str(&req.params, 0, "id").unwrap_or_default();
                let data_b64 = param_str(&req.params, 1, "data").unwrap_or_default();
                let bytes = match STANDARD.decode(data_b64.as_bytes()) {
                    Ok(b) => b,
                    Err(_) => data_b64.into_bytes(),
                };
                match self.pty_mgr.write_bytes(&id, &bytes) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
            "ptyResize" => {
                let id = param_str(&req.params, 0, "id").unwrap_or_default();
                let cols = param_u64(&req.params, 1, "cols").unwrap_or(80) as u16;
                let rows = param_u64(&req.params, 2, "rows").unwrap_or(24) as u16;
                match self.pty_mgr.resize(&id, cols, rows) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
            "ptyRename" => {
                let id = param_str(&req.params, 0, "id").unwrap_or_default();
                let label = param_str(&req.params, 1, "label").unwrap_or_default();
                match self.pty_mgr.rename(&id, &label) {
                    Ok(lbl) => RpcResponse::ok(&req.id, json!(lbl)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
            "ptySleep" => {
                let id = param_str(&req.params, 0, "id").unwrap_or_default();
                RpcResponse::ok(&req.id, json!(self.pty_mgr.sleep(&id)))
            }
            "ptyClose" => {
                let id = param_str(&req.params, 0, "id").unwrap_or_default();
                RpcResponse::ok(&req.id, json!(self.pty_mgr.close(&id)))
            }
            "ptyHistory" => {
                let id = param_str(&req.params, 0, "id").unwrap_or_default();
                RpcResponse::ok(&req.id, json!(self.pty_mgr.history(&id)))
            }
            "ptyRecentSessions" => RpcResponse::ok(&req.id, json!(self.pty_mgr.recent_sessions())),
            "ptyDetectGate" => {
                let dir = param_str(&req.params, 0, "dir").unwrap_or_default();
                let trimmed = dir.trim();
                if !trimmed.is_empty() {
                    if let Err(e) = dialogs::validate_local_path(Path::new(trimmed)) {
                        return RpcResponse::err(&req.id, e);
                    }
                }
                RpcResponse::ok(&req.id, json!(pty::detect_project_gate(Path::new(trimmed))))
            }
            "ptyPickFolder" => match dialogs::pick_folder(None, None) {
                Ok(Some(p)) => RpcResponse::ok(&req.id, json!(p.to_string_lossy())),
                Ok(None) => RpcResponse::ok(&req.id, Value::Null),
                Err(e) => RpcResponse::err(&req.id, e),
            },
            "ptyPrepareWorktree" => {
                if let Err(e) = self.check_pty_open_policy() {
                    return RpcResponse::err(&req.id, e);
                }
                let git_decision = self
                    .policy
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .evaluate_program_exec("git", &[]);
                if git_decision.verdict != PolicyVerdict::Allow {
                    return RpcResponse::err(
                        &req.id,
                        format!(
                            "command blocked by policy ({:?}): {}",
                            git_decision.verdict, git_decision.reason
                        ),
                    );
                }
                let dir = param_str(&req.params, 0, "dir").unwrap_or_default();
                let id = param_str(&req.params, 1, "id").unwrap_or_default();
                if !dir.trim().is_empty() {
                    if let Err(e) = dialogs::validate_local_path(Path::new(dir.trim())) {
                        return RpcResponse::err(&req.id, e);
                    }
                }
                RpcResponse::ok(&req.id, json!(pty::prepare_worktree(&dir, &id).to_string()))
            }
            "ptySuggestDirs" => {
                let active_path = param_str(&req.params, 0, "activePath");
                RpcResponse::ok(&req.id, json!(pty::suggest_dirs(active_path.as_deref())))
            }

            "getSpeechStatus" => {
                let voice_cfg =
                    param_str(&req.params, 0, "voiceConfigJson").unwrap_or_else(|| "{}".into());
                RpcResponse::ok(
                    &req.id,
                    speech::get_speech_status(&self.env.data_dir, &voice_cfg),
                )
            }
            "prefetchSpeechModel" => {
                speech::prefetch_model_async_with_guard(
                    self.env.data_dir.clone(),
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
            "installSpeechPartAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let part = param_str(&req.params, 1, "part").unwrap_or_else(|| "model".into());
                let voice_cfg =
                    param_str(&req.params, 2, "voiceConfigJson").unwrap_or_else(|| "{}".into());
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                speech::install_speech_part_async_with_guard(
                    self.env.data_dir.clone(),
                    req_id,
                    part,
                    voice_cfg,
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
            "cancelSpeechInstall" => {
                let req_id = param_str(&req.params, 0, "reqId");
                speech::cancel_speech_install(req_id.as_deref());
                RpcResponse::ok(&req.id, json!(true))
            }
            "removeSpeechPart" => {
                let part = param_str(&req.params, 0, "part").unwrap_or_default();
                let voice_cfg =
                    param_str(&req.params, 1, "voiceConfigJson").unwrap_or_else(|| "{}".into());
                match speech::remove_speech_part(&self.env.data_dir, &part, &voice_cfg) {
                    Ok(()) => RpcResponse::ok(&req.id, json!("")),
                    Err(e) => {
                        let mut detail = speech::error_detail(&e, Some(&part));
                        if let Some(obj) = detail.as_object_mut() {
                            obj.insert("code".to_string(), json!("SPEECH_REMOVE_FAILED"));
                        }
                        RpcResponse::err_with_detail(&req.id, e, detail)
                    }
                }
            }
            "pickFilePath" => match dialogs::pick_open_file(None, None, self.ui_locale()) {
                Ok(Some(p)) => RpcResponse::ok(&req.id, json!(p.to_string_lossy())),
                Ok(None) => RpcResponse::ok(&req.id, Value::Null),
                Err(e) => rpc_err_coded(&req.id, "FILE_DIALOG_FAILED", e),
            },
            "validateWhisperModelFile" => {
                let path = param_str(&req.params, 0, "path").unwrap_or_default();
                let p = Path::new(path.trim());
                if let Err(e) = dialogs::validate_local_path(p) {
                    return RpcResponse::err(&req.id, e);
                }
                match speech::validate_whisper_model_file(p) {
                    Ok(v) => RpcResponse::ok(&req.id, v),
                    Err(e) => {
                        let detail = speech::error_detail(&e, None);
                        RpcResponse::err_with_detail(&req.id, e, detail)
                    }
                }
            }
            "transcribeAudioAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let audio_b64 = param_str(&req.params, 1, "audioBase64").unwrap_or_default();
                let mime =
                    param_str(&req.params, 2, "mimeType").unwrap_or_else(|| "audio/webm".into());
                let voice_cfg =
                    param_str(&req.params, 3, "voiceConfigJson").unwrap_or_else(|| "{}".into());
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                speech::transcribe_audio_async_with_guard(
                    self.env.data_dir.clone(),
                    req_id,
                    audio_b64,
                    mime,
                    voice_cfg,
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
            "transcribeVoiceCache" => {
                let cache_path = param_str(&req.params, 0, "cachePath").unwrap_or_default();
                let voice_cfg =
                    param_str(&req.params, 1, "voiceConfigJson").unwrap_or_else(|| "{}".into());
                let p = Path::new(cache_path.trim());
                if let Err(e) = dialogs::validate_local_path(p) {
                    return RpcResponse::err(&req.id, e);
                }
                match speech::transcribe_cached_file_with_config(
                    &self.env.data_dir,
                    p,
                    &voice_cfg,
                    true,
                ) {
                    Ok(t) => RpcResponse::ok(&req.id, json!(t)),
                    Err(e) => {
                        let detail = speech::error_detail(&e, None);
                        RpcResponse::err_with_detail(&req.id, e, detail)
                    }
                }
            }
            "retryVoiceCacheAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let cache_path = param_str(&req.params, 1, "cachePath").unwrap_or_default();
                let voice_cfg =
                    param_str(&req.params, 2, "voiceConfigJson").unwrap_or_else(|| "{}".into());
                let p = Path::new(cache_path.trim());
                if let Err(e) = dialogs::validate_local_path(p) {
                    return RpcResponse::err(&req.id, e);
                }
                if let Err(e) = speech::resolve_confined_voice_cache_path(&self.env.data_dir, p) {
                    return RpcResponse::err(&req.id, e);
                }
                let data_dir = self.env.data_dir.clone();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                let task_guard = self.acquire_task_guard();
                std::thread::spawn(move || {
                    let _task_guard = task_guard;
                    let outcome = speech::transcribe_cached_file_outcome_with_config(
                        &data_dir,
                        Path::new(cache_path.trim()),
                        &voice_cfg,
                        true,
                    );
                    if let Some(tx) = sender {
                        tx(RpcEvent {
                            topic: "voice:result".to_string(),
                            payload: outcome.to_voice_result_payload(&req_id, ""),
                        });
                    }
                });
                RpcResponse::ok(&req.id, json!(true))
            }
            "listVoiceCaches" => {
                let list = speech::list_voice_caches(&self.env.data_dir);
                RpcResponse::ok(&req.id, serde_json::to_value(list).unwrap_or(json!([])))
            }
            "keepVoiceCache" => {
                let cache_path = param_str(&req.params, 0, "cachePath").unwrap_or_default();
                let note_dir = param_str(&req.params, 1, "noteDir").unwrap_or_default();
                let p = Path::new(cache_path.trim());
                if let Err(e) = dialogs::validate_local_path(p) {
                    return RpcResponse::err(&req.id, e);
                }
                let note_dir_trimmed = note_dir.trim();
                let note_dir_opt =
                    (!note_dir_trimmed.is_empty()).then(|| Path::new(note_dir_trimmed));
                let allowed_roots = self.authorized_drawing_roots();
                match speech::keep_voice_cache_to_note_dir(
                    &self.env.data_dir,
                    p,
                    note_dir_opt,
                    &allowed_roots,
                ) {
                    Ok(res) => {
                        RpcResponse::ok(&req.id, serde_json::to_value(res).unwrap_or(Value::Null))
                    }
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
            "discardVoiceCache" => {
                let cache_path = param_str(&req.params, 0, "cachePath").unwrap_or_default();
                let p = Path::new(cache_path.trim());
                if let Err(e) = dialogs::validate_local_path(p) {
                    return RpcResponse::err(&req.id, e);
                }
                match speech::discard_voice_cache(&self.env.data_dir, p) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
            "discardAllVoiceCaches" => match speech::discard_all_voice_caches(&self.env.data_dir) {
                Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                Err(e) => RpcResponse::err(&req.id, e),
            },

            "meetingRecordingSupported" => RpcResponse::ok(&req.id, json!(true)),
            "checkMeetingAudioAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                let task_guard = self.acquire_task_guard();
                std::thread::spawn(move || {
                    let _task_guard = task_guard;
                    let probe = meeting_audio::probe_wasapi_endpoints();
                    if let Some(tx) = sender {
                        tx(RpcEvent {
                            topic: "meeting:check".to_string(),
                            payload: json!({
                                "reqId": req_id,
                                "json": probe.to_string()
                            }),
                        });
                    }
                });
                RpcResponse::ok(&req.id, json!(true))
            }
            "startMeetingRecording" => {
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                match self
                    .meeting
                    .start_with_guard_and_sender(sender, self.acquire_task_guard())
                {
                    Ok(info) => RpcResponse::ok(&req.id, info.to_json()),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
            "stopMeetingRecordingAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let voice_cfg = param_str(&req.params, 1, "voiceConfigJson").unwrap_or_default();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                self.meeting.stop_async_with_guard(
                    self.env.data_dir.clone(),
                    req_id,
                    voice_cfg,
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
            "splitMeetingRecordingAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let voice_cfg = param_str(&req.params, 1, "voiceConfigJson").unwrap_or_default();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                self.meeting.split_async_with_guard(
                    self.env.data_dir.clone(),
                    req_id,
                    voice_cfg,
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
            "abortMeetingRecording" => RpcResponse::ok(&req.id, json!(self.meeting.abort())),

            other => RpcResponse::err(&req.id, format!("not_implemented_yet: {other}")),
        }
    }

    fn ensure_watcher_and_watch(&self, path: &Path) -> Result<(), String> {
        let mut guard = self.watcher.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            let sender_slot = self
                .event_sender
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            let disk_sig_cache = Arc::clone(&self.disk_sig_cache);
            let watcher = ActiveFileWatcher::start(Arc::new(move |changed_path| {
                let path_key = normalize_path_key(&changed_path);
                let mut loaded_opt = None;
                for attempt in 0..4 {
                    let stamp = read_file_stamp(&changed_path).filter(|s| s.modified.is_some());
                    if let Some(ref s) = stamp {
                        let mut cache = disk_sig_cache.lock().unwrap_or_else(|e| e.into_inner());
                        if cache.get_and_touch(&path_key, s).is_some() {
                            return;
                        }
                    }
                    match NoteFileStore::read_note_fast(&changed_path) {
                        Ok(loaded) => {
                            loaded_opt = Some((loaded, stamp));
                            break;
                        }
                        Err(_) if attempt < 3 => {
                            std::thread::sleep(std::time::Duration::from_millis(15));
                        }
                        Err(_) => break,
                    }
                }
                if let Some((loaded, stamp)) = loaded_opt {
                    let sig = cyrb53_utf16_sig(&loaded.content);
                    if let Some(s) = stamp {
                        let mut cache = disk_sig_cache.lock().unwrap_or_else(|e| e.into_inner());
                        cache.insert(path_key, s, sig.clone());
                    }
                    if let Some(sender) = sender_slot.as_ref() {
                        sender(RpcEvent {
                            topic: "file:changed".to_string(),
                            payload: loaded_note_to_json_with_sig(&loaded, sig),
                        });
                    }
                }
            }))
            .map_err(|e| e.to_string())?;
            *guard = Some(watcher);
        }
        guard
            .as_ref()
            .expect("watcher initialized")
            .watch(path)
            .map_err(|e| e.to_string())
    }
}

const WIN_FOLDER_SCAN_SKIP_DIRS: &[&str] = &["node_modules", "target", "dist", "build"];

const WIN_FOLDER_SCAN_OPTIONS: FolderScanOptions<'static> = FolderScanOptions {
    max_depth: 6,
    max_entries: 500,
    snippet_chars: 120,
    skip_dirs: WIN_FOLDER_SCAN_SKIP_DIRS,
};

impl PlatformRpcHost for CoreState {
    fn config_store(&self) -> &JsonConfigStore {
        &self.config_store
    }

    fn session_store(&self) -> &SessionStore {
        &self.session_store
    }

    fn app_info(&self) -> Value {
        json!({
            "version": syki_core::APP_VERSION,
            "os": "windows",
            "arch": std::env::consts::ARCH,
            "dataDir": self.env.data_dir,
            "instanceId": self.env.instance_id,
            "runtime": "rust-webview2"
        })
    }

    fn platform_capabilities(&self) -> Value {
        json!({
            "os": "win32",
            "nativeImeSwitch": true,
            "tray": true,
            "globalHotkey": true,
            "aiOcr": true
        })
    }

    fn on_ui_ready(&self) {
        crate::assets::clear_asset_cache();
    }

    fn trim_memory(&self, id: &str) -> RpcResponse {
        self.evict_caches();
        host_lifecycle::trim_working_set_async();
        RpcResponse::ok(id, json!(true))
    }

    fn save_config(&self, raw: &str) -> Result<(), StorageError> {
        self.save_config_merged(raw, None, false).map(|_| ())
    }

    fn on_session_loaded(&self, raw: &str) {
        self.record_authorized_note_dirs_from_session_json(raw);
    }

    fn session_preview_max_bytes(&self) -> Option<usize> {
        Some(crate::webview_host::BOOT_MEMBRANE_MAX_PREVIEW_BYTES)
    }

    fn on_session_saved(&self, preview: Option<(String, String)>) {
        let handle_opt = self
            .host_handle
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(h) = handle_opt {
            h.update_cached_session_preview(preview, self.session_store.path());
        }
    }

    fn take_startup_file(&self) -> Option<PathBuf> {
        self.startup_file.lock().expect("startup_file mutex").take()
    }

    fn pick_open_file(&self) -> Result<Option<PathBuf>, String> {
        dialogs::pick_open_file(None, None, self.ui_locale())
    }

    fn pick_folder(&self, start_dir: Option<&str>) -> Result<Option<PathBuf>, String> {
        let resolved = self.resolve_default_folder_dir(start_dir);
        dialogs::pick_folder(None, resolved.as_deref())
    }

    fn validate_local_path(&self, path: &Path) -> Result<(), String> {
        dialogs::validate_local_path(path)
    }

    fn folder_scan_options(&self) -> FolderScanOptions<'static> {
        WIN_FOLDER_SCAN_OPTIONS.clone()
    }

    fn read_note_payload(&self, path: &Path) -> Result<Value, StorageError> {
        self.read_note_fast_and_cache_sig(path)
    }

    fn on_note_opened(&self, path: &Path) {
        self.set_active_note_dir_from_file(path);
    }

    fn max_disk_sig_batch(&self) -> Option<usize> {
        Some(MAX_CHECK_FILES_DISK_SIG_BATCH)
    }

    fn check_file_disk_sig(&self, raw_path: &str) -> Value {
        CoreState::check_file_disk_sig(self, raw_path)
    }

    fn save_note(
        &self,
        id: &str,
        p: &Path,
        content: &str,
        encoding: &str,
        expected_sig: Option<&str>,
        err_prefix: &str,
    ) -> RpcResponse {
        let path_lock = self.note_path_locks.lock_for(p);
        let _path_guard = path_lock.lock().unwrap_or_else(|e| e.into_inner());
        let expected = expected_sig.unwrap_or("").trim();
        if !expected.is_empty() {
            match std::fs::metadata(p) {
                Ok(meta) => {
                    let stamp = FileStamp {
                        len: meta.len(),
                        modified: meta.modified().ok(),
                    };
                    let path_key = normalize_path_key(p);
                    let cached_sig = if !meta.is_dir() && stamp.modified.is_some() {
                        let mut guard = self.disk_sig_cache.lock().expect("disk_sig_cache mutex");
                        guard.get_and_touch(&path_key, &stamp)
                    } else {
                        None
                    };
                    let (existing_cyrb, raw_bytes) = match cached_sig {
                        Some(sig) => (sig, None),
                        None => match std::fs::read(p) {
                            Ok(raw) => {
                                #[cfg(test)]
                                self.disk_sig_reads
                                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                                let (decoded, _) = NoteFileStore::decode_bytes(&raw);
                                let sig = cyrb53_utf16_sig(&decoded);
                                if stamp.modified.is_some() {
                                    let mut guard =
                                        self.disk_sig_cache.lock().expect("disk_sig_cache mutex");
                                    guard.insert(path_key, stamp, sig.clone());
                                }
                                (sig, Some(raw))
                            }
                            Err(e) => {
                                let storage_err = StorageError::from(e);
                                let raw_msg = format!("saveFileChecked read failed: {storage_err}");
                                let msg = format_save_error_for_path(
                                    "saveFileChecked read failed",
                                    &storage_err,
                                    p,
                                );
                                return rpc_err_coded(
                                    id,
                                    classify_file_io_error(&raw_msg, "FILE_READ_FAILED"),
                                    msg,
                                );
                            }
                        },
                    };
                    let matches_cyrb = existing_cyrb.eq_ignore_ascii_case(expected);
                    let matches_sha = if !matches_cyrb && is_sha256_hex(expected) {
                        let raw_for_sha = match raw_bytes {
                            Some(raw) => Ok(raw),
                            None => std::fs::read(p).inspect(|_| {
                                #[cfg(test)]
                                self.disk_sig_reads
                                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                            }),
                        };
                        match raw_for_sha {
                            Ok(raw) => TextSignature::from_bytes(&raw)
                                .sha256_hex
                                .eq_ignore_ascii_case(expected),
                            Err(e) => {
                                let storage_err = StorageError::from(e);
                                let raw_msg = format!("saveFileChecked read failed: {storage_err}");
                                let msg = format_save_error_for_path(
                                    "saveFileChecked read failed",
                                    &storage_err,
                                    p,
                                );
                                return rpc_err_coded(
                                    id,
                                    classify_file_io_error(&raw_msg, "FILE_READ_FAILED"),
                                    msg,
                                );
                            }
                        }
                    } else {
                        false
                    };
                    if !matches_cyrb && !matches_sha {
                        return RpcResponse::ok(
                            id,
                            save_result_json_with_sig(p, existing_cyrb, true),
                        );
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => {
                    let storage_err = StorageError::from(e);
                    let raw_msg = format!("saveFileChecked read failed: {storage_err}");
                    let msg =
                        format_save_error_for_path("saveFileChecked read failed", &storage_err, p);
                    return rpc_err_coded(
                        id,
                        classify_file_io_error(&raw_msg, "FILE_READ_FAILED"),
                        msg,
                    );
                }
            }
        }
        self.write_note_and_invalidate(id, p, content, encoding, err_prefix, true)
    }

    fn watch_active_file(&self, id: &str, params: &Value) -> RpcResponse {
        let path = param_str(params, 0, "path").unwrap_or_default();
        if path.trim().is_empty() {
            return RpcResponse::err(id, "watchActiveFile: missing path");
        }
        let watch_path = Path::new(path.trim());
        if let Err(e) = dialogs::validate_local_path(watch_path) {
            return RpcResponse::err(id, e);
        }
        if let Err(e) = self.ensure_watcher_and_watch(watch_path) {
            return RpcResponse::err(id, format!("watchActiveFile failed: {e}"));
        }
        self.set_active_note_dir_from_file(watch_path);
        RpcResponse::ok(id, json!(true))
    }

    fn unwatch_active_file(&self, id: &str) -> RpcResponse {
        let guard = self.watcher.lock().expect("watcher mutex");
        if let Some(w) = guard.as_ref() {
            let _ = w.unwatch();
        }
        self.clear_active_note_dir();
        RpcResponse::ok(id, json!(true))
    }

    fn open_external(&self, id: &str, url: &str) -> RpcResponse {
        match dialogs::open_external_url(url) {
            Ok(()) => RpcResponse::ok(id, json!(true)),
            Err(e) => RpcResponse::err(id, e),
        }
    }

    fn open_path(&self, id: &str, path: &str, note_dir: &str) -> RpcResponse {
        match resolve_anchor_path(path, note_dir)
            .and_then(|resolved| dialogs::open_path_in_shell(&resolved))
        {
            Ok(()) => RpcResponse::ok(id, json!(true)),
            Err(e) => RpcResponse::err(id, e),
        }
    }

    fn reveal_path(&self, id: &str, path: &str, note_dir: &str) -> RpcResponse {
        match resolve_anchor_path(path, note_dir)
            .and_then(|resolved| dialogs::reveal_in_explorer(&resolved))
        {
            Ok(()) => RpcResponse::ok(id, json!(true)),
            Err(e) => RpcResponse::err(id, e),
        }
    }

    fn minimize_window(&self, id: &str) -> RpcResponse {
        if let Some(h) = self.host_handle.lock().expect("host_handle mutex").as_ref() {
            h.minimize();
        }
        RpcResponse::ok(id, json!(true))
    }

    fn toggle_maximize(&self, id: &str) -> RpcResponse {
        if let Some(h) = self.host_handle.lock().expect("host_handle mutex").as_ref() {
            h.toggle_maximize();
        }
        RpcResponse::ok(id, json!(true))
    }

    fn toggle_fullscreen(&self, id: &str) -> RpcResponse {
        if let Some(h) = self.host_handle.lock().expect("host_handle mutex").as_ref() {
            h.toggle_maximize();
        }
        RpcResponse::ok(id, json!(true))
    }

    fn close_window(&self, id: &str) -> RpcResponse {
        if let Some(h) = self.host_handle.lock().expect("host_handle mutex").as_ref() {
            h.hide_to_tray();
        }
        RpcResponse::ok(id, json!(true))
    }

    fn force_quit(&self, id: &str) -> RpcResponse {
        self.pty_mgr.close_all();
        if let Some(h) = self.host_handle.lock().expect("host_handle mutex").as_ref() {
            h.force_quit();
        }
        RpcResponse::ok(id, json!(true))
    }

    fn format_coded_error(&self, id: &str, code: &str, message: String) -> RpcResponse {
        rpc_err_coded(id, code, message)
    }

    fn format_file_read_error(&self, id: &str, prefix: &str, err: &StorageError) -> RpcResponse {
        let msg = format!("{prefix}: {err}");
        rpc_err_coded(id, classify_file_io_error(&msg, "FILE_READ_FAILED"), msg)
    }
}

fn resolve_anchor_path(raw: &str, note_dir: &str) -> Result<PathBuf, String> {
    syki_core::open_target::resolve_anchor_path(raw, note_dir)
}

fn param_decision_choices(params: &Value, idx: usize, key: &str) -> Vec<llm::DecisionChoice> {
    let Some(val) = param_value(params, idx, key) else {
        return Vec::new();
    };
    match val {
        Value::String(s) => serde_json::from_str(&s).unwrap_or_default(),
        Value::Array(_) => serde_json::from_value(val).unwrap_or_default(),
        _ => Vec::new(),
    }
}

fn run_program_direct_async(
    req_id: String,
    program: String,
    args: Vec<String>,
    stdin_data: String,
    sender: Option<EventSender>,
    task_guard: Option<host_lifecycle::TaskGuardToken>,
) {
    std::thread::spawn(move || {
        let _task_guard = task_guard;
        use std::io::Write;
        use std::process::{Command, Stdio};

        let mut cmd = Command::new(&program);
        cmd.args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let res = match cmd.spawn() {
            Ok(mut child) => {
                if let Some(mut child_stdin) = child.stdin.take() {
                    if !stdin_data.is_empty() {
                        let _ = child_stdin.write_all(stdin_data.as_bytes());
                    }
                }
                match child.wait_with_output() {
                    Ok(out) => {
                        let stdout_clean =
                            shell_pipe::strip_ansi(&String::from_utf8_lossy(&out.stdout));
                        let stderr_clean =
                            shell_pipe::strip_ansi(&String::from_utf8_lossy(&out.stderr));
                        let exit_code = out.status.code().unwrap_or(-1);
                        shell_pipe::CommandResult {
                            output: stdout_clean,
                            error: stderr_clean,
                            exit_code,
                        }
                    }
                    Err(err) => shell_pipe::CommandResult {
                        output: String::new(),
                        error: format!("program wait error: {err}"),
                        exit_code: -1,
                    },
                }
            }
            Err(err) => shell_pipe::CommandResult {
                output: String::new(),
                error: format!("failed to spawn program: {err}"),
                exit_code: -1,
            },
        };

        shell_pipe::emit_cli_result(sender, req_id, res);
    });
}

fn extract_host_port(base_url: &str) -> String {
    let s = base_url.trim();
    if s.is_empty() {
        return String::new();
    }
    let after_scheme = s.split("://").nth(1).unwrap_or(s);
    after_scheme.split('/').next().unwrap_or("").to_string()
}

fn is_local_host(host_port: &str) -> bool {
    if host_port.is_empty() {
        return true;
    }
    let host = if let Some(rest) = host_port.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    matches!(
        host.to_ascii_lowercase().as_str(),
        "localhost" | "127.0.0.1" | "::1"
    )
}

fn sendto_cmd_path() -> Option<PathBuf> {
    let appdata = std::env::var_os("APPDATA")?;
    Some(
        PathBuf::from(appdata)
            .join("Microsoft")
            .join("Windows")
            .join("SendTo")
            .join("syki.cmd"),
    )
}

fn parse_export_plain_text_params(params: &Value) -> (String, String, Option<String>) {
    let content = param_str(params, 0, "content").unwrap_or_default();
    let encoding = param_str(params, 1, "encoding")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "UTF-8".into());
    let suggested = param_str(params, 2, "suggestedName").filter(|s| !s.trim().is_empty());
    (content, encoding, suggested)
}

fn write_exported_plain_text(
    req_id: &str,
    path: &Path,
    content: &str,
    encoding: &str,
) -> RpcResponse {
    let plain_text = syki_core::plain_text::strip_markdown(content);
    match NoteFileStore::write_atomic(path, &plain_text, encoding) {
        Ok(_) => RpcResponse::ok(req_id, save_result_json(path, &plain_text, false)),
        Err(e) => {
            let msg = format_save_error_for_path("exportPlainTextAs write failed", &e, path);
            let code = match &e {
                StorageError::EncodingLossy { .. } => "FILE_ENCODING_LOSSY",
                _ => {
                    let raw_msg = format!("exportPlainTextAs write failed: {e}");
                    classify_file_io_error(&raw_msg, "FILE_SAVE_FAILED")
                }
            };
            rpc_err_coded(req_id, code, msg)
        }
    }
}

fn resolve_note_folder(env: &RuntimeEnv, folder: &str) -> PathBuf {
    let trimmed = folder.trim();
    if trimmed.is_empty() || trimmed == "~" {
        return env.data_dir.join("notes");
    }
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        if let Ok(home) = std::env::var("USERPROFILE") {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(trimmed)
}

fn unique_note_path(dir: &Path, suggested_name: &str) -> PathBuf {
    let clean = dialogs::sanitize_filename(suggested_name);
    let candidate = dir.join(&clean);
    if !candidate.exists() {
        return candidate;
    }
    let stem = Path::new(&clean)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("untitled");
    let ext = Path::new(&clean)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("md");
    for idx in 1..1000 {
        let next = dir.join(format!("{stem}-{idx}.{ext}"));
        if !next.exists() {
            return next;
        }
    }
    dir.join(format!("{stem}-copy.{ext}"))
}

fn resolve_dropped_file_in_dirs(name: &str, size: u64, dirs_raw: &str) -> String {
    let target = name.trim();
    if target.is_empty() || target.contains(['/', '\\', ':', '\0']) {
        return String::new();
    }
    let mut comps = Path::new(target).components();
    match (comps.next(), comps.next()) {
        (Some(std::path::Component::Normal(_)), None) => {}
        _ => return String::new(),
    }
    for dir in dirs_raw.lines().map(str::trim).filter(|d| !d.is_empty()) {
        let dir_path = Path::new(dir);
        if dialogs::validate_local_path(dir_path).is_err() {
            continue;
        }
        let candidate = dir_path.join(target);
        if let Ok(meta) = std::fs::metadata(&candidate) {
            if meta.is_file() && (size == 0 || meta.len() == size) {
                return candidate.to_string_lossy().into_owned();
            }
        }
    }
    String::new()
}

#[cfg(test)]
fn scan_folder_entries(root: &Path) -> Vec<syki_core::notes::FolderEntry> {
    syki_core::notes::scan_folder_entries(root, &WIN_FOLDER_SCAN_OPTIONS)
}

#[cfg(test)]
#[path = "rpc_dispatch_tests/mod.rs"]
mod tests;
