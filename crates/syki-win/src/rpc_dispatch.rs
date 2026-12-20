//! Core RPC dispatcher for `#04` (config, session, note I/O, folder scan,
//! conflict-checked saves, active file watcher push events, and shell/dialogs).

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering as AtomicOrdering};
use std::sync::{Arc, Condvar, Mutex, RwLock, Weak};

use serde_json::{json, Value};
use syki_core::policy::{PolicyDecisionEngine, PolicyVerdict, TrustRegistry};
use syki_core::rpc::{RpcEvent, RpcRequest, RpcResponse, RuntimeEnv};
use syki_core::search::{
    filtered_file_paths_for_roots, normalize_path_key, normalize_path_key_str,
    scrap_filter_options, scrap_filter_options_for_roots, search_roots_parallel,
    search_scraps_parallel, upsert_search_cache_file, ScrapFilter, SearchResult,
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
    normalize_fs_path, ActiveFileWatcher, ConfigStore, DecodedNote, JsonConfigStore, NoteFileStore,
    ScrapStore, SessionStore, StorageError, TextSignature,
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
    "revokePlugin",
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
    let raw_roots = param_str_vec(params, index, "roots");
    let candidates: Vec<PathBuf> = if raw_roots.is_empty() {
        vec![default_dir.to_path_buf()]
    } else {
        let mut parsed = Vec::with_capacity(raw_roots.len());
        for r in raw_roots {
            let trimmed = r.trim();
            if trimmed.is_empty() {
                parsed.push(default_dir.to_path_buf());
            } else {
                let p = PathBuf::from(trimmed);
                dialogs::validate_local_path(&p)?;
                parsed.push(p);
            }
        }
        parsed
    };
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(candidates.len());
    for root in candidates {
        let resolved = ScrapStore::resolve_scrap_dir(&root);
        if seen.insert(normalize_path_key(&resolved)) {
            out.push(root);
        }
    }
    Ok(out)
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
        match req.method.as_str() {
            "getAppVersion" => RpcResponse::ok(&req.id, json!(syki_core::APP_VERSION)),
            "getAppInfo" => RpcResponse::ok(
                &req.id,
                json!({
                    "version": syki_core::APP_VERSION,
                    "os": "windows",
                    "arch": std::env::consts::ARCH,
                    "dataDir": self.env.data_dir,
                    "instanceId": self.env.instance_id,
                    "runtime": "rust-webview2"
                }),
            ),
            "getPlatformCapabilities" => RpcResponse::ok(
                &req.id,
                json!({
                    "os": "win32",
                    "nativeImeSwitch": true,
                    "tray": true,
                    "globalHotkey": true,
                    "aiOcr": true,
                    "winrtOcr": false
                }),
            ),
            "uiReady" => {
                crate::assets::clear_asset_cache();
                RpcResponse::ok(&req.id, json!(true))
            }

            "getConfig" => match self.config_store.load_resolved_json() {
                Ok(raw) => RpcResponse::ok(&req.id, Value::String(raw)),
                Err(e) => rpc_err_coded(
                    &req.id,
                    "CONFIG_LOAD_FAILED",
                    format!("getConfig failed: {e}"),
                ),
            },
            "saveConfig" => {
                let Some(cfg) = param_value(&req.params, 0, "config") else {
                    return rpc_err_coded(
                        &req.id,
                        "INVALID_PARAMS",
                        "saveConfig: missing config payload",
                    );
                };
                let raw = match cfg {
                    Value::String(s) => s,
                    other => serde_json::to_string(&other).unwrap_or_else(|_| "{}".to_string()),
                };
                match self.save_config_merged(&raw, None, false) {
                    Ok(_) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => rpc_err_coded(
                        &req.id,
                        "CONFIG_SAVE_FAILED",
                        format!("saveConfig failed: {e}"),
                    ),
                }
            }

            "getSession" => match self.session_store.load_raw() {
                Ok(raw) => {
                    self.record_authorized_note_dirs_from_session_json(&raw);
                    RpcResponse::ok(&req.id, Value::String(raw))
                }
                Err(e) => rpc_err_coded(
                    &req.id,
                    "SESSION_LOAD_FAILED",
                    format!("getSession failed: {e}"),
                ),
            },
            "saveSessionDelta" | "saveSessionDeltaSync" => {
                let Some(delta) = param_value(&req.params, 0, "delta") else {
                    return rpc_err_coded(
                        &req.id,
                        "INVALID_PARAMS",
                        "saveSessionDelta: missing delta payload",
                    );
                };
                let raw = match delta {
                    Value::String(s) => s,
                    other => serde_json::to_string(&other).unwrap_or_else(|_| "{}".to_string()),
                };
                let durability = if req.method == "saveSessionDeltaSync" {
                    syki_core::storage::SessionSaveDurability::FullSync
                } else {
                    syki_core::storage::SessionSaveDurability::Autosave
                };
                match self
                    .session_store
                    .save_delta_raw_with_durability(&raw, durability)
                {
                    Ok(()) => {
                        let handle_opt = self
                            .host_handle
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .clone();
                        if let Some(h) = handle_opt {
                            let preview = self.session_store.load_active_tab_preview(
                                crate::webview_host::BOOT_MEMBRANE_MAX_PREVIEW_BYTES,
                            );
                            h.update_cached_session_preview(preview, self.session_store.path());
                        }
                        RpcResponse::ok(&req.id, json!(true))
                    }
                    Err(e) => rpc_err_coded(
                        &req.id,
                        "SESSION_SAVE_FAILED",
                        format!("saveSessionDelta failed: {e}"),
                    ),
                }
            }

            "getStartupFile" => {
                let path_opt = self.startup_file.lock().expect("startup_file mutex").take();
                match path_opt {
                    Some(p) if p.is_file() => match self.read_note_fast_and_cache_sig(&p) {
                        Ok(payload) => {
                            self.set_active_note_dir_from_file(&p);
                            RpcResponse::ok(&req.id, payload)
                        }
                        Err(e) => {
                            let msg = format!("getStartupFile failed: {e}");
                            rpc_err_coded(
                                &req.id,
                                classify_file_io_error(&msg, "FILE_READ_FAILED"),
                                msg,
                            )
                        }
                    },
                    _ => RpcResponse::ok(&req.id, Value::Null),
                }
            }

            "openFile" => match dialogs::pick_open_file(None, None, self.ui_locale()) {
                Ok(Some(path)) => match self.read_note_fast_and_cache_sig(&path) {
                    Ok(payload) => {
                        self.set_active_note_dir_from_file(&path);
                        RpcResponse::ok(&req.id, payload)
                    }
                    Err(e) => {
                        let msg = format!("openFile read failed: {e}");
                        rpc_err_coded(
                            &req.id,
                            classify_file_io_error(&msg, "FILE_READ_FAILED"),
                            msg,
                        )
                    }
                },
                Ok(None) => RpcResponse::ok(&req.id, Value::Null),
                Err(e) => rpc_err_coded(&req.id, "FILE_DIALOG_FAILED", e),
            },

            "openFolder" => {
                let requested = param_str(&req.params, 0, "startDir");
                let start_dir = self.resolve_default_folder_dir(requested.as_deref());
                match dialogs::pick_folder(None, start_dir.as_deref()) {
                    Ok(Some(path)) => RpcResponse::ok(&req.id, json!(path.to_string_lossy())),
                    Ok(None) => RpcResponse::ok(&req.id, Value::Null),
                    Err(e) => rpc_err_coded(&req.id, "FILE_DIALOG_FAILED", e),
                }
            }

            "scanFolderFiles" => {
                let dir = param_str(&req.params, 0, "dir").unwrap_or_default();
                if dir.trim().is_empty() {
                    return rpc_err_coded(
                        &req.id,
                        "FILE_PATH_EMPTY",
                        "scanFolderFiles: missing dir",
                    );
                }
                let p = Path::new(dir.trim());
                if let Err(e) = dialogs::validate_local_path(p) {
                    return RpcResponse::err(&req.id, e);
                }
                let entries = scan_folder_entries(p);
                RpcResponse::ok(&req.id, json!(entries))
            }

            "readFileByPath" => {
                let path = param_str(&req.params, 0, "path").unwrap_or_default();
                if path.trim().is_empty() {
                    return rpc_err_coded(
                        &req.id,
                        "FILE_PATH_EMPTY",
                        "readFileByPath: missing path",
                    );
                }
                let p = Path::new(path.trim());
                if let Err(e) = dialogs::validate_local_path(p) {
                    return RpcResponse::err(&req.id, e);
                }
                match self.read_note_fast_and_cache_sig(p) {
                    Ok(payload) => {
                        self.set_active_note_dir_from_file(p);
                        RpcResponse::ok(&req.id, payload)
                    }
                    Err(e) => {
                        let msg = format!("readFileByPath failed: {e}");
                        rpc_err_coded(
                            &req.id,
                            classify_file_io_error(&msg, "FILE_READ_FAILED"),
                            msg,
                        )
                    }
                }
            }

            "checkFilesDiskSig" => {
                let paths = param_str_vec(&req.params, 0, "paths");
                let mut results =
                    Vec::with_capacity(paths.len().min(MAX_CHECK_FILES_DISK_SIG_BATCH));
                for raw_path in paths.into_iter().take(MAX_CHECK_FILES_DISK_SIG_BATCH) {
                    results.push(self.check_file_disk_sig(&raw_path));
                }
                RpcResponse::ok(&req.id, json!(results))
            }

            "saveFile" => {
                let path = param_str(&req.params, 0, "path").unwrap_or_default();
                let content = param_str(&req.params, 1, "content").unwrap_or_default();
                let encoding =
                    param_str(&req.params, 2, "encoding").unwrap_or_else(|| "UTF-8".into());
                if path.trim().is_empty() {
                    return rpc_err_coded(&req.id, "FILE_PATH_EMPTY", "saveFile: missing path");
                }
                let p = Path::new(path.trim());
                if let Err(e) = dialogs::validate_local_path(p) {
                    return RpcResponse::err(&req.id, e);
                }
                let path_lock = self.note_path_locks.lock_for(p);
                let _path_guard = path_lock.lock().unwrap_or_else(|e| e.into_inner());
                self.write_note_and_invalidate(
                    &req.id,
                    p,
                    &content,
                    &encoding,
                    "saveFile failed",
                    true,
                )
            }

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

            "saveFileChecked" | "saveFileCheckedAsync" => {
                let path = param_str(&req.params, 0, "path").unwrap_or_default();
                let content = param_str(&req.params, 1, "content").unwrap_or_default();
                let encoding =
                    param_str(&req.params, 2, "encoding").unwrap_or_else(|| "UTF-8".into());
                let expect_sig = param_str(&req.params, 3, "expectSig").unwrap_or_default();
                if path.trim().is_empty() {
                    return rpc_err_coded(
                        &req.id,
                        "FILE_PATH_EMPTY",
                        "saveFileChecked: missing path",
                    );
                }
                let p = Path::new(path.trim());
                if let Err(e) = dialogs::validate_local_path(p) {
                    return RpcResponse::err(&req.id, e);
                }
                let path_lock = self.note_path_locks.lock_for(p);
                let _path_guard = path_lock.lock().unwrap_or_else(|e| e.into_inner());
                let expected = expect_sig.trim();
                if !expected.is_empty() {
                    match std::fs::metadata(p) {
                        Ok(meta) => {
                            let stamp = FileStamp {
                                len: meta.len(),
                                modified: meta.modified().ok(),
                            };
                            let path_key = normalize_path_key(p);
                            let cached_sig = if !meta.is_dir() && stamp.modified.is_some() {
                                let mut guard =
                                    self.disk_sig_cache.lock().expect("disk_sig_cache mutex");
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
                                            let mut guard = self
                                                .disk_sig_cache
                                                .lock()
                                                .expect("disk_sig_cache mutex");
                                            guard.insert(path_key, stamp, sig.clone());
                                        }
                                        (sig, Some(raw))
                                    }
                                    Err(e) => {
                                        let storage_err = StorageError::from(e);
                                        let raw_msg =
                                            format!("saveFileChecked read failed: {storage_err}");
                                        let msg = format_save_error_for_path(
                                            "saveFileChecked read failed",
                                            &storage_err,
                                            p,
                                        );
                                        return rpc_err_coded(
                                            &req.id,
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
                                        let raw_msg =
                                            format!("saveFileChecked read failed: {storage_err}");
                                        let msg = format_save_error_for_path(
                                            "saveFileChecked read failed",
                                            &storage_err,
                                            p,
                                        );
                                        return rpc_err_coded(
                                            &req.id,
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
                                    &req.id,
                                    json!({
                                        "path": p.to_string_lossy(),
                                        "title": file_title(p),
                                        "success": false,
                                        "conflict": true,
                                        "sig": existing_cyrb
                                    }),
                                );
                            }
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                        Err(e) => {
                            let storage_err = StorageError::from(e);
                            let raw_msg = format!("saveFileChecked read failed: {storage_err}");
                            let msg = format_save_error_for_path(
                                "saveFileChecked read failed",
                                &storage_err,
                                p,
                            );
                            return rpc_err_coded(
                                &req.id,
                                classify_file_io_error(&raw_msg, "FILE_READ_FAILED"),
                                msg,
                            );
                        }
                    }
                }
                self.write_note_and_invalidate(
                    &req.id,
                    p,
                    &content,
                    &encoding,
                    "saveFileChecked write failed",
                    true,
                )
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

            "watchActiveFile" => {
                let path = param_str(&req.params, 0, "path").unwrap_or_default();
                if path.trim().is_empty() {
                    return RpcResponse::err(&req.id, "watchActiveFile: missing path");
                }
                let watch_path = Path::new(path.trim());
                if let Err(e) = dialogs::validate_local_path(watch_path) {
                    return RpcResponse::err(&req.id, e);
                }
                if let Err(e) = self.ensure_watcher_and_watch(watch_path) {
                    return RpcResponse::err(&req.id, format!("watchActiveFile failed: {e}"));
                }
                self.set_active_note_dir_from_file(watch_path);
                RpcResponse::ok(&req.id, json!(true))
            }

            "unwatchActiveFile" => {
                let guard = self.watcher.lock().expect("watcher mutex");
                if let Some(w) = guard.as_ref() {
                    let _ = w.unwatch();
                }
                self.clear_active_note_dir();
                RpcResponse::ok(&req.id, json!(true))
            }

            "openExternal" => {
                let url = param_str(&req.params, 0, "url").unwrap_or_default();
                match dialogs::open_external_url(&url) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "openPath" => {
                let path = param_str(&req.params, 0, "path").unwrap_or_default();
                let note_dir = param_str(&req.params, 1, "noteDir").unwrap_or_default();
                match resolve_anchor_path(&path, &note_dir)
                    .and_then(|resolved| dialogs::open_path_in_shell(&resolved))
                {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "revealPath" | "showInFileExplorer" => {
                let path = param_str(&req.params, 0, "path").unwrap_or_default();
                let note_dir = param_str(&req.params, 1, "noteDir").unwrap_or_default();
                match resolve_anchor_path(&path, &note_dir)
                    .and_then(|resolved| dialogs::reveal_in_explorer(&resolved))
                {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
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

            "getScrapDir" => {
                let dir = ScrapStore::resolve_scrap_dir(&self.config_store.scrap_dir());
                RpcResponse::ok(&req.id, json!(dir.to_string_lossy()))
            }

            "searchScraps" => {
                let query = param_str(&req.params, 0, "query").unwrap_or_default();
                let limit = param_u64(&req.params, 1, "maxResults").unwrap_or(100) as usize;
                let filter_raw = param_str(&req.params, 2, "filter")
                    .or_else(|| param_value(&req.params, 2, "filter").map(|v| v.to_string()))
                    .unwrap_or_default();
                let filter = match ScrapFilter::parse(&filter_raw) {
                    Ok(f) => f,
                    Err(e) => return RpcResponse::err(&req.id, e),
                };
                let default_dir = self.config_store.scrap_dir();
                let roots = match resolve_search_roots_param(&req.params, 3, &default_dir) {
                    Ok(roots) => roots,
                    Err(e) => return RpcResponse::err(&req.id, e),
                };
                let results = if roots.len() == 1 {
                    search_scraps_parallel(&roots[0], &query, limit, &filter)
                } else {
                    search_roots_parallel(&roots, &query, limit, &filter)
                };
                RpcResponse::ok(&req.id, serde_json::to_value(results).unwrap_or(json!([])))
            }

            "scrapFilterOptions" => {
                let default_dir = self.config_store.scrap_dir();
                let roots = match resolve_search_roots_param(&req.params, 0, &default_dir) {
                    Ok(roots) => roots,
                    Err(e) => return RpcResponse::err(&req.id, e),
                };
                let opts = if roots.len() == 1 {
                    scrap_filter_options(&roots[0])
                } else {
                    scrap_filter_options_for_roots(&roots)
                };
                RpcResponse::ok(&req.id, serde_json::to_value(opts).unwrap_or(json!({})))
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

            "trimMemory" => {
                self.evict_caches();
                host_lifecycle::trim_working_set_async();
                RpcResponse::ok(&req.id, json!(true))
            }

            "minimizeWindow" => {
                if let Some(h) = self.host_handle.lock().expect("host_handle mutex").as_ref() {
                    h.minimize();
                }
                RpcResponse::ok(&req.id, json!(true))
            }

            "toggleMaximize" | "toggleFullscreen" => {
                if let Some(h) = self.host_handle.lock().expect("host_handle mutex").as_ref() {
                    h.toggle_maximize();
                }
                RpcResponse::ok(&req.id, json!(true))
            }

            "closeWindow" => {
                if let Some(h) = self.host_handle.lock().expect("host_handle mutex").as_ref() {
                    h.hide_to_tray();
                }
                RpcResponse::ok(&req.id, json!(true))
            }

            "forceQuit" => {
                self.pty_mgr.close_all();
                if let Some(h) = self.host_handle.lock().expect("host_handle mutex").as_ref() {
                    h.force_quit();
                }
                RpcResponse::ok(&req.id, json!(true))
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
            "fileTypesStatus" => RpcResponse::ok(&req.id, json!({ "registered": false })),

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

            "getAvailableSkillsJSON" => RpcResponse::ok(&req.id, json!("[]")),
            "getSkillInstruction" => RpcResponse::ok(&req.id, json!("")),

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

fn param_value(params: &Value, idx: usize, key: &str) -> Option<Value> {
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

fn expand_home_tilde(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with("~\\") {
        if let Some(home) = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
        {
            if trimmed.len() <= 2 {
                return home;
            }
            return home.join(&trimmed[2..]);
        }
    }
    PathBuf::from(trimmed)
}

fn resolve_anchor_path(raw: &str, note_dir: &str) -> Result<PathBuf, String> {
    dialogs::validate_local_path(Path::new(raw))?;
    let path = expand_home_tilde(raw);
    let resolved = if path.is_relative() {
        let base_trimmed = note_dir.trim();
        if !base_trimmed.is_empty() {
            dialogs::validate_local_path(Path::new(base_trimmed))?;
            expand_home_tilde(base_trimmed).join(path)
        } else {
            path
        }
    } else {
        path
    };
    dialogs::validate_local_path(&resolved)?;
    Ok(resolved)
}

fn param_str(params: &Value, idx: usize, key: &str) -> Option<String> {
    match params {
        Value::Array(arr) => arr.get(idx).and_then(|v| v.as_str()).map(str::to_string),
        Value::Object(map) => map.get(key).and_then(|v| v.as_str()).map(str::to_string),
        _ => None,
    }
}

fn param_u64(params: &Value, idx: usize, key: &str) -> Option<u64> {
    match params {
        Value::Array(arr) => arr.get(idx).and_then(|v| v.as_u64()),
        Value::Object(map) => map.get(key).and_then(|v| v.as_u64()),
        _ => None,
    }
}

fn param_bool(params: &Value, idx: usize, key: &str) -> Option<bool> {
    match params {
        Value::Array(arr) => arr.get(idx).and_then(|v| v.as_bool()),
        Value::Object(map) => map.get(key).and_then(|v| v.as_bool()),
        _ => None,
    }
}

fn param_json_str(params: &Value, idx: usize, key: &str) -> Option<String> {
    let val = param_value(params, idx, key)?;
    match val {
        Value::String(s) => Some(s),
        Value::Null => None,
        other => serde_json::to_string(&other).ok(),
    }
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

fn param_str_vec(params: &Value, idx: usize, key: &str) -> Vec<String> {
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

fn file_title(path: &Path) -> String {
    path.file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("untitled.md")
        .to_string()
}

fn loaded_note_to_json_with_sig(loaded: &DecodedNote, sig: String) -> Value {
    json!({
        "path": loaded.path.to_string_lossy(),
        "title": file_title(&loaded.path),
        "content": loaded.content,
        "encoding": loaded.encoding_name,
        "sig": sig
    })
}

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn save_result_json_with_sig(path: &Path, sig: String, conflict: bool) -> Value {
    json!({
        "path": path.to_string_lossy(),
        "title": file_title(path),
        "success": !conflict,
        "conflict": conflict,
        "sig": sig
    })
}

fn save_result_json(path: &Path, content: &str, conflict: bool) -> Value {
    save_result_json_with_sig(path, cyrb53_utf16_sig(content), conflict)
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

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FolderEntry {
    path: String,
    rel_path: String,
    title: String,
    snippet: String,
}

fn scan_folder_entries(root: &Path) -> Vec<FolderEntry> {
    let mut out = Vec::new();
    if !root.is_dir() {
        return out;
    }
    scan_dir_recursive(root, root, 0, &mut out);
    out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    out
}

fn scan_dir_recursive(root: &Path, current: &Path, depth: usize, out: &mut Vec<FolderEntry>) {
    if depth > 6 || out.len() >= 500 {
        return;
    }
    let Ok(rd) = std::fs::read_dir(current) else {
        return;
    };
    for entry in rd.flatten() {
        if out.len() >= 500 {
            break;
        }
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with('.')
            || matches!(
                name_str.as_ref(),
                "node_modules" | "target" | "dist" | "build"
            )
        {
            continue;
        }
        if path.is_dir() {
            scan_dir_recursive(root, &path, depth + 1, out);
        } else if path.is_file() && is_note_extension(&path) {
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            let snippet = NoteFileStore::read_note_snippet(&path, 120).unwrap_or_default();
            out.push(FolderEntry {
                path: path.to_string_lossy().into_owned(),
                rel_path: rel,
                title: file_title(&path),
                snippet,
            });
        }
    }
}

fn is_note_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| matches!(e.to_ascii_lowercase().as_str(), "md" | "markdown" | "txt"))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    fn temp_env(label: &str) -> (PathBuf, CoreState) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-rpc-{label}-{nanos}"));
        std::fs::create_dir_all(&root).expect("mkdir temp");
        let env = RuntimeEnv {
            data_dir: root.clone(),
            instance_id: "test".to_string(),
        };
        let state = CoreState::new(env, None);
        (root, state)
    }

    fn req(method: &str, params: Value) -> RpcRequest {
        RpcRequest {
            id: "1".to_string(),
            method: method.to_string(),
            params,
        }
    }

    #[test]
    fn app_meta_config_and_session_roundtrip() {
        let (root, state) = temp_env("meta");
        assert!(state.dispatch(&req("getAppVersion", json!({}))).ok);
        assert!(state.dispatch(&req("uiReady", json!({}))).ok);
        let info = state.dispatch(&req("getAppInfo", json!({})));
        assert!(info.ok);
        assert_eq!(info.result.unwrap()["os"], "windows");

        let save_cfg = state.dispatch(&req(
            "saveConfig",
            json!([{ "general": { "language": "ja" } }]),
        ));
        assert!(save_cfg.ok);
        let got_cfg = state.dispatch(&req("getConfig", json!({})));
        let cfg_str = got_cfg.result.unwrap();
        let cfg_parsed: Value =
            serde_json::from_str(cfg_str.as_str().expect("getConfig returns JSON string")).unwrap();
        assert_eq!(cfg_parsed["general"]["language"], "ja");

        let save_sess = state.dispatch(&req(
            "saveSessionDeltaSync",
            json!([{
                "manifest": {
                    "version": 2,
                    "activeTabId": "tab-2",
                    "tabs": [{ "id": "tab-2", "title": "note.md", "hasBuffer": false }]
                }
            }]),
        ));
        assert!(save_sess.ok);
        let got_sess = state.dispatch(&req("getSession", json!({})));
        let sess_str = got_sess.result.unwrap();
        let sess_parsed: Value =
            serde_json::from_str(sess_str.as_str().expect("getSession returns JSON string"))
                .unwrap();
        assert_eq!(sess_parsed["activeTabId"], "tab-2");

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn save_session_delta_and_sync_round_trip_through_get_session() {
        let (root, state) = temp_env("session_delta");

        let delta1 = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabCounter": 3,
                "tabs": [
                    {
                        "id": "tab-1",
                        "title": "draft.md",
                        "path": "",
                        "isDirty": true,
                        "encoding": "UTF-8",
                        "cursorPos": 4,
                        "contentRev": 1,
                        "hasBuffer": true
                    },
                    {
                        "id": "tab-2",
                        "title": "clean.md",
                        "path": "C:\\notes\\clean.md",
                        "isDirty": false,
                        "encoding": "UTF-8",
                        "cursorPos": 0,
                        "contentRev": 0,
                        "hasBuffer": false
                    }
                ]
            },
            "buffers": {
                "tab-1": "hello delta"
            },
            "removeBuffers": []
        });

        let save1 = state.dispatch(&req("saveSessionDelta", json!([delta1.to_string()])));
        assert!(save1.ok, "saveSessionDelta failed: {:?}", save1.error);

        let got1 = state.dispatch(&req("getSession", json!({})));
        assert!(got1.ok);
        let parsed1: Value =
            serde_json::from_str(got1.result.unwrap().as_str().expect("json string")).unwrap();
        assert_eq!(parsed1["activeTabId"], "tab-1");
        assert_eq!(parsed1["tabs"][0]["content"], "hello delta");
        assert!(parsed1["tabs"][1].get("content").is_none());

        // Update via saveSessionDeltaSync and verify buffer replacement + missing payload rejection.
        let delta2 = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabCounter": 3,
                "tabs": [
                    {
                        "id": "tab-1",
                        "title": "draft.md",
                        "path": "",
                        "isDirty": true,
                        "encoding": "UTF-8",
                        "cursorPos": 11,
                        "contentRev": 2,
                        "hasBuffer": true
                    }
                ]
            },
            "buffers": {
                "tab-1": "updated sync"
            },
            "removeBuffers": ["tab-2"]
        });
        let save2 = state.dispatch(&req("saveSessionDeltaSync", json!([delta2])));
        assert!(save2.ok, "saveSessionDeltaSync failed: {:?}", save2.error);

        let got2 = state.dispatch(&req("getSession", json!({})));
        assert!(got2.ok);
        let parsed2: Value =
            serde_json::from_str(got2.result.unwrap().as_str().expect("json string")).unwrap();
        assert_eq!(parsed2["tabs"].as_array().unwrap().len(), 1);
        assert_eq!(parsed2["tabs"][0]["content"], "updated sync");

        let missing = state.dispatch(&req("saveSessionDelta", json!([])));
        assert!(!missing.ok);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn startup_file_is_consumed_once() {
        let (root, _) = temp_env("startup");
        let note = root.join("boot.md");
        std::fs::write(&note, "# Boot\n").expect("write");
        let env = RuntimeEnv {
            data_dir: root.clone(),
            instance_id: "test".to_string(),
        };
        let state = CoreState::new(env, Some(note));
        let first = state.dispatch(&req("getStartupFile", json!({})));
        assert!(first.ok);
        assert_eq!(first.result.unwrap()["content"], "# Boot\n");
        let second = state.dispatch(&req("getStartupFile", json!({})));
        assert!(second.ok);
        assert_eq!(second.result.unwrap(), Value::Null);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn save_file_checked_detects_conflict_and_preserves_disk() {
        let (root, state) = temp_env("conflict");
        let note = root.join("note.md");
        let save1 = state.dispatch(&req(
            "saveFile",
            json!([note.to_string_lossy(), "v1\n", "UTF-8"]),
        ));
        assert!(save1.ok);
        let sig1 = save1.result.unwrap()["sig"].as_str().unwrap().to_string();

        std::fs::write(&note, "external v2\n").expect("external edit");
        let conflict = state.dispatch(&req(
            "saveFileCheckedAsync",
            json!([note.to_string_lossy(), "stale\n", "UTF-8", sig1]),
        ));
        assert!(conflict.ok);
        let res = conflict.result.unwrap();
        assert_eq!(res["conflict"], true);
        assert_eq!(std::fs::read_to_string(&note).unwrap(), "external v2\n");

        let sig2 = res["sig"].as_str().unwrap().to_string();
        let ok_save = state.dispatch(&req(
            "saveFileChecked",
            json!([note.to_string_lossy(), "merged v3\n", "UTF-8", sig2]),
        ));
        assert!(ok_save.ok);
        assert_eq!(ok_save.result.unwrap()["conflict"], false);
        assert_eq!(std::fs::read_to_string(&note).unwrap(), "merged v3\n");

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn scan_create_and_resolve_dropped_file() {
        let (root, state) = temp_env("scan");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".git/ignored.md"), "ignore").unwrap();

        let created1 = state.dispatch(&req(
            "createNoteInFolder",
            json!(["# Hello\nBody", "UTF-8", "daily.md", root.to_string_lossy()]),
        ));
        assert!(created1.ok);
        let created2 = state.dispatch(&req(
            "createNoteInFolder",
            json!(["# Hello 2", "UTF-8", "daily.md", root.to_string_lossy()]),
        ));
        assert!(created2.ok);
        assert_ne!(
            created1.result.as_ref().unwrap()["path"],
            created2.result.as_ref().unwrap()["path"]
        );

        let scanned = state.dispatch(&req("scanFolderFiles", json!([root.to_string_lossy()])));
        assert!(scanned.ok);
        let arr = scanned.result.unwrap().as_array().unwrap().clone();
        assert_eq!(arr.len(), 2);

        let size = std::fs::metadata(root.join("daily.md")).unwrap().len();
        let resolved = state.dispatch(&req(
            "resolveDroppedFile",
            json!(["daily.md", size, 0, root.to_string_lossy()]),
        ));
        assert!(resolved.ok);
        assert!(resolved
            .result
            .unwrap()
            .as_str()
            .unwrap()
            .ends_with("daily.md"));

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn watch_active_file_emits_file_changed_event() {
        let (root, state) = temp_env("watch");
        let note = root.join("watched.md");
        std::fs::write(&note, "initial\n").unwrap();

        let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
        state.set_event_sender(Arc::new(move |ev| {
            let _ = tx.send(ev);
        }));

        let w = state.dispatch(&req("watchActiveFile", json!([note.to_string_lossy()])));
        assert!(w.ok);

        std::thread::sleep(Duration::from_millis(120));
        std::fs::write(&note, "updated\n").unwrap();

        let ev = rx
            .recv_timeout(Duration::from_secs(3))
            .expect("file:changed event");
        assert_eq!(ev.topic, "file:changed");
        assert_eq!(ev.payload["content"], "updated\n");

        let uw = state.dispatch(&req("unwatchActiveFile", json!({})));
        assert!(uw.ok);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn open_external_rejects_unsafe_schemes_and_unknown_methods_report_status() {
        let (root, state) = temp_env("ext");
        let bad = state.dispatch(&req("openExternal", json!(["file:///C:/Windows/win.ini"])));
        assert!(!bad.ok);
        let unimpl = state.dispatch(&req("someUnknownMethodForTest", json!([])));
        assert!(!unimpl.ok);
        assert!(unimpl.error.unwrap().starts_with("not_implemented_yet:"));
        for removed in ["stopGhostServer", "stopDecisionServer", "ptyLaunchElevated"] {
            let resp = state.dispatch(&req(removed, json!([])));
            assert!(!resp.ok, "{removed} should not be dispatched");
            assert!(
                resp.error
                    .as_deref()
                    .unwrap_or_default()
                    .starts_with("not_implemented_yet:"),
                "{removed} should return not_implemented_yet, got {:?}",
                resp.error
            );
        }
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn search_scraps_and_semantic_index_dispatch() {
        let (root, state) = temp_env("search-sem");
        let scrap_dir = root.join("scraps");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        std::fs::write(
            scrap_dir.join("2026-11-21.md"),
            "## [09:00] #rust\nSIMD mmap vector search\n",
        )
        .unwrap();
        state.dispatch(&req(
            "saveConfig",
            json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
        ));

        let found = state.dispatch(&req("searchScraps", json!(["mmap", 10, ""])));
        assert!(found.ok);
        assert_eq!(found.result.unwrap().as_array().unwrap().len(), 1);

        let opts = state.dispatch(&req("scrapFilterOptions", json!({})));
        assert!(opts.ok);
        assert_eq!(opts.result.unwrap()["files"], 1);

        let upd = state.dispatch(&req(
            "semanticUpdate",
            json!([{ "enabled": true }, false, true]),
        ));
        assert!(upd.ok);
        let upd_val = upd.result.unwrap();
        assert_eq!(upd_val["state"], "ready");
        assert!(upd_val["embedded"].as_u64().unwrap() >= 1);

        let st = state.dispatch(&req(
            "semanticStatus",
            json!([{ "enabled": true, "model": { "baseUrl": "http://localhost:11434", "model": "bge-m3" } }]),
        ));
        assert!(st.ok);
        let st_val = st.result.unwrap();
        assert_eq!(st_val["enabled"], true);
        assert_eq!(st_val["model"], "bge-m3");
        assert_eq!(st_val["local"], true);
        assert_eq!(st_val["exists"], true);

        let sem_hits = state.dispatch(&req("searchScrapsSemantic", json!(["vector search", 5])));
        assert!(sem_hits.ok);
        let hits = sem_hits.result.unwrap();
        assert_eq!(hits["semantic"], true);

        let cloud_consent_status = state.dispatch(&req(
            "semanticStatus",
            json!([{
                "enabled": true,
                "model": { "baseUrl": "https://api.openai.com/v1", "model": "text-embedding-3-small" },
                "privacy": { "cloudConsent": { "api.openai.com": "2026-11-24" } }
            }]),
        ));
        assert!(cloud_consent_status.ok);
        assert_eq!(cloud_consent_status.result.unwrap()["consent_given"], true);
        let arr = hits["results"].as_array().unwrap();
        assert!(!arr.is_empty());
        assert!(arr[0]["matches"][0]["text"]
            .as_str()
            .unwrap()
            .contains("vector search"));

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn semantic_index_cache_reuses_invalidates_and_evicts_on_trim() {
        use std::sync::atomic::Ordering;

        let _freshness_guard = FRESHNESS_CACHE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());

        let (root, state) = temp_env("sem-cache");
        let scrap_dir = root.join("scraps");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        std::fs::write(
            scrap_dir.join("2026-11-21.md"),
            "## [09:00] #rust\nZero copy AVX2 semantic index\n",
        )
        .unwrap();
        state.dispatch(&req(
            "saveConfig",
            json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
        ));

        // 1. Build index and verify first two searchScrapsSemantic calls open the mmap only once.
        let upd = state.dispatch(&req(
            "semanticUpdate",
            json!([{ "enabled": true }, false, true]),
        ));
        assert!(upd.ok);
        assert_eq!(state.semantic_index_loads.load(Ordering::SeqCst), 0);

        let hit1 = state.dispatch(&req("searchScrapsSemantic", json!(["AVX2 semantic", 5])));
        assert!(hit1.ok);
        assert_eq!(hit1.result.unwrap()["semantic"], true);
        assert_eq!(state.semantic_index_loads.load(Ordering::SeqCst), 1);

        let first_ptr = state
            .semantic_index
            .lock()
            .unwrap()
            .as_ref()
            .map(|c| Arc::as_ptr(&c.index) as usize)
            .expect("cache should be populated");

        let hit2 = state.dispatch(&req("searchScrapsSemantic", json!(["AVX2 semantic", 5])));
        assert!(hit2.ok);
        assert_eq!(hit2.result.unwrap()["semantic"], true);
        assert_eq!(
            state.semantic_index_loads.load(Ordering::SeqCst),
            1,
            "second search on unchanged index must reuse cached MmapVectorIndex"
        );
        let second_ptr = state
            .semantic_index
            .lock()
            .unwrap()
            .as_ref()
            .map(|c| Arc::as_ptr(&c.index) as usize)
            .expect("cache should still be populated");
        assert_eq!(first_ptr, second_ptr);

        // 2. semanticStatus reads from live cache without triggering a reload.
        let st = state.dispatch(&req("semanticStatus", json!([{ "enabled": true }])));
        assert!(st.ok);
        let st_val = st.result.unwrap();
        assert_eq!(st_val["exists"], true);
        assert_eq!(st_val["files"], 1);
        assert!(st_val["chunks"].as_u64().unwrap() >= 2);
        assert_eq!(state.semantic_index_loads.load(Ordering::SeqCst), 1);

        // 3. semanticUpdate clears cache before rebuild and succeeds with live cache; next search reloads.
        std::fs::write(
            scrap_dir.join("2026-11-22.md"),
            "## [10:00] #perf\nQuantum espresso machine calibration\n",
        )
        .unwrap();
        let upd2 = state.dispatch(&req(
            "semanticUpdate",
            json!([{ "enabled": true }, true, true]),
        ));
        assert!(upd2.ok);
        assert!(
            state.semantic_index.lock().unwrap().is_none(),
            "semanticUpdate must drop cached MmapVectorIndex"
        );

        let hit3 = state.dispatch(&req("searchScrapsSemantic", json!(["Quantum espresso", 5])));
        assert!(hit3.ok);
        let hit3_val = hit3.result.unwrap();
        assert_eq!(hit3_val["semantic"], true);
        assert!(hit3_val["results"][0]["matches"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Quantum espresso"));
        assert_eq!(state.semantic_index_loads.load(Ordering::SeqCst), 2);

        // 4. External file change invalidates cache and triggers reload on next search.
        let index_dir = state.env.data_dir.join("semindex");
        let active = resolve_active_index_info(&index_dir).expect("active generation");
        let chunks_path = active.chunks_path;
        let mut raw_jsonl = std::fs::read_to_string(&chunks_path).unwrap();
        raw_jsonl = raw_jsonl.replace("Quantum espresso", "External refreshed espresso");
        std::fs::write(&chunks_path, raw_jsonl).unwrap();

        let hit4 = state.dispatch(&req("searchScrapsSemantic", json!(["Quantum espresso", 5])));
        assert!(hit4.ok);
        let hit4_val = hit4.result.unwrap();
        assert_eq!(hit4_val["semantic"], true);
        assert!(hit4_val["results"][0]["matches"][0]["text"]
            .as_str()
            .unwrap()
            .contains("External refreshed espresso"));
        assert_eq!(
            state.semantic_index_loads.load(Ordering::SeqCst),
            3,
            "external chunks.jsonl modification must invalidate cache"
        );

        // 5. trimMemory evicts the cached MmapVectorIndex; next search reloads.
        let trim = state.dispatch(&req("trimMemory", json!([])));
        assert!(trim.ok);
        assert!(
            state.semantic_index.lock().unwrap().is_none(),
            "trimMemory must evict cached MmapVectorIndex"
        );

        let hit5 = state.dispatch(&req("searchScrapsSemantic", json!(["AVX2 semantic", 5])));
        assert!(hit5.ok);
        assert_eq!(state.semantic_index_loads.load(Ordering::SeqCst), 4);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn semantic_update_rpc_honors_incremental_and_rebuild_flags() {
        let (root, state) = temp_env("sem-incremental-rpc");
        let scrap_dir = root.join("scraps");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        let file1 = scrap_dir.join("2026-11-21.md");
        let file2 = scrap_dir.join("2026-11-22.md");
        std::fs::write(&file1, "Rust zero-copy mmap\nSIMD cosine search\n").unwrap();
        std::fs::write(&file2, "Matcha latte notes\n").unwrap();
        state.dispatch(&req(
            "saveConfig",
            json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
        ));

        // 1. Initial update with rebuild: false builds cold index (falls back to full rebuild).
        let upd1 = state.dispatch(&req(
            "semanticUpdate",
            json!([{ "enabled": true }, false, true]),
        ));
        assert!(upd1.ok);
        let v1 = upd1.result.unwrap();
        assert_eq!(v1["files"], 2);
        assert_eq!(v1["files_changed"], 2);
        assert_eq!(v1["files_removed"], 0);
        assert_eq!(v1["chunks"], 3);
        assert_eq!(v1["embedded"], 3);
        assert_eq!(v1["rebuilt"], true);
        assert_eq!(v1["state"], "ready");
        assert!(v1["seconds"].is_number());

        // Populate cache via search, then run no-op semanticUpdate (rebuild: false).
        let search1 = state.dispatch(&req("searchScrapsSemantic", json!(["SIMD cosine", 5])));
        assert!(search1.ok);
        assert!(state.semantic_index.lock().unwrap().is_some());

        let upd2 = state.dispatch(&req(
            "semanticUpdate",
            json!([{ "enabled": true }, false, true]),
        ));
        assert!(upd2.ok);
        assert!(
            state.semantic_index.lock().unwrap().is_none(),
            "semanticUpdate must keep cache invalidation intact"
        );
        let v2 = upd2.result.unwrap();
        assert_eq!(v2["files"], 2);
        assert_eq!(v2["files_changed"], 0);
        assert_eq!(v2["files_removed"], 0);
        assert_eq!(v2["chunks"], 3);
        assert_eq!(v2["embedded"], 0);
        assert_eq!(v2["rebuilt"], false);
        assert_eq!(v2["state"], "ready");

        // 2. Edit a single file and run incremental semanticUpdate (rebuild: false).
        std::fs::write(&file2, "Matcha latte updated recipe\nOat milk foam\n").unwrap();
        let upd3 = state.dispatch(&req(
            "semanticUpdate",
            json!([{ "enabled": true }, false, true]),
        ));
        assert!(upd3.ok);
        let v3 = upd3.result.unwrap();
        assert_eq!(v3["files"], 2);
        assert_eq!(v3["files_changed"], 1);
        assert_eq!(v3["files_removed"], 0);
        assert_eq!(v3["chunks"], 4);
        assert_eq!(v3["embedded"], 2);
        assert_eq!(v3["rebuilt"], false);
        assert_eq!(v3["state"], "ready");

        // 3. Delete a file and run incremental semanticUpdate (rebuild: false).
        std::fs::remove_file(&file2).unwrap();
        let upd4 = state.dispatch(&req(
            "semanticUpdate",
            json!([{ "enabled": true }, false, true]),
        ));
        assert!(upd4.ok);
        let v4 = upd4.result.unwrap();
        assert_eq!(v4["files"], 1);
        assert_eq!(v4["files_changed"], 0);
        assert_eq!(v4["files_removed"], 1);
        assert_eq!(v4["chunks"], 2);
        assert_eq!(v4["embedded"], 0);
        assert_eq!(v4["rebuilt"], false);

        // 4. Forced rebuild (rebuild: true) re-embeds all remaining files.
        let upd5 = state.dispatch(&req(
            "semanticUpdate",
            json!([{ "enabled": true }, true, true]),
        ));
        assert!(upd5.ok);
        let v5 = upd5.result.unwrap();
        assert_eq!(v5["files"], 1);
        assert_eq!(v5["files_changed"], 1);
        assert_eq!(v5["files_removed"], 0);
        assert_eq!(v5["chunks"], 2);
        assert_eq!(v5["embedded"], 2);
        assert_eq!(v5["rebuilt"], true);
        assert_eq!(v5["state"], "ready");

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn search_scraps_semantic_honors_roots_filters_merging_fallback_and_cache_bounds() {
        use std::sync::atomic::Ordering;

        let (root, state) = temp_env("sem-roots-filter");
        let scrap_dir = root.join("scraps");
        let ws_dir = root.join("workspace");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        std::fs::create_dir_all(&ws_dir).unwrap();

        std::fs::write(
            scrap_dir.join("2026-12-10.md"),
            "## [09:00] #daily\nRust distributed storage consensus protocol\n",
        )
        .unwrap();
        std::fs::write(
            scrap_dir.join("2026-11-01.md"),
            "## [09:00] #daily\nOld November storage consensus notes\n",
        )
        .unwrap();
        std::fs::write(
            ws_dir.join("2026-12-09.md"),
            "# Design #project\nRust distributed storage consensus architecture\n",
        )
        .unwrap();
        std::fs::write(
            ws_dir.join("notes.txt"),
            "#txt_only\nPlaintext keyword fallback entry\n",
        )
        .unwrap();

        state.dispatch(&req(
            "saveConfig",
            json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
        ));

        // 1. Folder scope cold query falls back cleanly while triggering background index build;
        // once background refresh completes, subsequent query uses semindex/roots/<hash>/.
        let ws_cold = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["storage consensus", 10, null, [ws_dir.to_string_lossy()]]),
        ));
        assert!(ws_cold.ok);
        state.semantic_refresh.wait_idle();

        let ws_only = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["storage consensus", 10, null, [ws_dir.to_string_lossy()]]),
        ));
        assert!(ws_only.ok);
        let ws_val = ws_only.result.unwrap();
        assert_eq!(ws_val["semantic"], true);
        let ws_results = ws_val["results"].as_array().unwrap();
        assert!(!ws_results.is_empty());
        assert!(ws_results
            .iter()
            .all(|r| r["fileName"].as_str() == Some("2026-12-09.md")));
        let ws_idx_dir = root_index_dir(&state.env.data_dir, &scrap_dir, &ws_dir);
        assert!(ws_idx_dir.starts_with(state.env.data_dir.join("semindex").join("roots")));
        assert!(ws_idx_dir.join("current.json").exists());
        let ws_active = resolve_active_index_info(&ws_idx_dir).expect("active ws generation");
        assert!(ws_active.generation.is_some());
        assert!(ws_active.vectors_path.exists());

        // Repeat search on unchanged workspace folder reuses cached mmap (zero extra loads).
        let loads_after_first = state.semantic_index_loads.load(Ordering::SeqCst);
        let ws_repeat = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["storage consensus", 10, null, [ws_dir.to_string_lossy()]]),
        ));
        assert!(ws_repeat.ok);
        assert_eq!(
            state.semantic_index_loads.load(Ordering::SeqCst),
            loads_after_first
        );

        // 2. Scraps scope (empty/omitted roots) returns only scrap_dir files.
        let scraps_cold = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["storage consensus", 10, null]),
        ));
        assert!(scraps_cold.ok);
        state.semantic_refresh.wait_idle();
        let scraps_only = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["storage consensus", 10, null]),
        ));
        assert!(scraps_only.ok);
        let scraps_results = scraps_only.result.unwrap()["results"]
            .as_array()
            .unwrap()
            .clone();
        assert!(!scraps_results.is_empty());
        assert!(scraps_results.iter().all(|r| {
            matches!(
                r["fileName"].as_str(),
                Some("2026-12-10.md") | Some("2026-11-01.md")
            )
        }));

        // 3. All scope ([ws_dir, ""]) merges both roots ranked by similarity score.
        let all_res = state.dispatch(&req(
            "searchScrapsSemantic",
            json!([
                "storage consensus",
                10,
                null,
                [ws_dir.to_string_lossy(), ""]
            ]),
        ));
        assert!(all_res.ok);
        let all_arr = all_res.result.unwrap()["results"]
            .as_array()
            .unwrap()
            .clone();
        let all_names: std::collections::HashSet<&str> = all_arr
            .iter()
            .filter_map(|r| r["fileName"].as_str())
            .collect();
        assert!(all_names.contains("2026-12-09.md"));
        assert!(all_names.contains("2026-12-10.md"));
        for pair in all_arr.windows(2) {
            let s0 = pair[0]["matches"][0]["score"].as_f64().unwrap_or(0.0);
            let s1 = pair[1]["matches"][0]["score"].as_f64().unwrap_or(0.0);
            assert!(s0 >= s1, "merged hits must be sorted by score descending");
        }

        // 4. Tag + date filter excludes non-matching files before applying limit.
        let filtered_res = state.dispatch(&req(
            "searchScrapsSemantic",
            json!([
                "storage consensus",
                10,
                { "tags": ["project"], "from": "2026-12-01", "to": "2026-12-31" },
                [ws_dir.to_string_lossy(), ""]
            ]),
        ));
        assert!(filtered_res.ok);
        let filtered_arr = filtered_res.result.unwrap()["results"]
            .as_array()
            .unwrap()
            .clone();
        assert!(!filtered_arr.is_empty());
        assert!(filtered_arr
            .iter()
            .all(|r| r["fileName"].as_str() == Some("2026-12-09.md")));

        // 5. Active filter matching zero files returns empty results with semantic=true (no unfiltered fallback).
        let zero_res = state.dispatch(&req(
            "searchScrapsSemantic",
            json!([
                "storage consensus",
                10,
                { "tags": ["no_such_tag"] },
                [ws_dir.to_string_lossy(), ""]
            ]),
        ));
        assert!(zero_res.ok);
        let zero_val = zero_res.result.unwrap();
        assert_eq!(zero_val["semantic"], true);
        assert!(zero_val["results"].as_array().unwrap().is_empty());

        // 6. Keyword fallback honors resolved roots and filter (matches .txt file in workspace).
        let fallback_res = state.dispatch(&req(
            "searchScrapsSemantic",
            json!([
                "Plaintext",
                10,
                { "tags": ["txt_only"] },
                [ws_dir.to_string_lossy()]
            ]),
        ));
        assert!(fallback_res.ok);
        let fallback_val = fallback_res.result.unwrap();
        assert_eq!(fallback_val["semantic"], false);
        let fallback_arr = fallback_val["results"].as_array().unwrap();
        assert_eq!(fallback_arr.len(), 1);
        assert_eq!(fallback_arr[0]["fileName"], "notes.txt");

        // 7. Editing a workspace file via saveFile invalidates freshness cache; query serves
        // immediately from existing index while background refresh updates incrementally.
        let save_ws = state.dispatch(&req(
            "saveFile",
            json!([
                ws_dir.join("2026-12-09.md").to_string_lossy(),
                "# Design #project\nQuantum lattice encryption handbook\n",
                "UTF-8"
            ]),
        ));
        assert!(save_ws.ok);
        let trigger_ws = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["Quantum lattice", 5, null, [ws_dir.to_string_lossy()]]),
        ));
        assert!(trigger_ws.ok);
        state.semantic_refresh.wait_idle();
        let updated_ws = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["Quantum lattice", 5, null, [ws_dir.to_string_lossy()]]),
        ));
        assert!(updated_ws.ok);
        let updated_arr = updated_ws.result.unwrap()["results"]
            .as_array()
            .unwrap()
            .clone();
        assert!(!updated_arr.is_empty());
        assert!(updated_arr[0]["matches"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Quantum lattice"));

        // 8. Bounded cache eviction caps simultaneously cached root indexes.
        for i in 0..(MAX_CACHED_SEMANTIC_INDEXES + 3) {
            let extra_root = root.join(format!("extra_ws_{i}"));
            std::fs::create_dir_all(&extra_root).unwrap();
            std::fs::write(
                extra_root.join("note.md"),
                format!("Workspace number {i} semantic note\n"),
            )
            .unwrap();
            let trigger = state.dispatch(&req(
                "searchScrapsSemantic",
                json!([
                    format!("Workspace number {i}"),
                    5,
                    null,
                    [extra_root.to_string_lossy()]
                ]),
            ));
            assert!(trigger.ok);
            state.semantic_refresh.wait_idle();
            let resp = state.dispatch(&req(
                "searchScrapsSemantic",
                json!([
                    format!("Workspace number {i}"),
                    5,
                    null,
                    [extra_root.to_string_lossy()]
                ]),
            ));
            assert!(resp.ok);
            assert!(
                state.semantic_index.lock().unwrap().len() <= MAX_CACHED_SEMANTIC_INDEXES,
                "cached semantic index count must stay bounded"
            );
        }

        let _ = std::fs::remove_dir_all(root);
    }

    static FRESHNESS_CACHE_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn search_scraps_semantic_uses_single_pass_scan_ttl_cache_and_save_invalidation() {
        use std::sync::atomic::Ordering;
        let _freshness_guard = FRESHNESS_CACHE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());

        let (root, state) = temp_env("sem-ttl-single-pass");
        let scrap_dir = root.join("scraps");
        let ws_dir = root.join("workspace");
        let docs_dir = ws_dir.join("docs");
        let target_dir = ws_dir.join("target").join("debug");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        std::fs::create_dir_all(&docs_dir).unwrap();
        std::fs::create_dir_all(&target_dir).unwrap();

        let note_path = docs_dir.join("guide.md");
        std::fs::write(
            &note_path,
            "# Architecture\nPruned semantic index single pass alpha\n",
        )
        .unwrap();
        // Should be ignored during pruned scan.
        std::fs::write(
            target_dir.join("generated.md"),
            "Pruned semantic index generated target artifact\n",
        )
        .unwrap();

        state.dispatch(&req(
            "saveConfig",
            json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
        ));

        let idx_dir = root_index_dir(&state.env.data_dir, &scrap_dir, &ws_dir);
        assert_eq!(
            syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir),
            0
        );

        // 1. Cold/stale non-default root falls back cleanly and triggers ONE background walk.
        let cold_trigger = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["single pass alpha", 10, null, [ws_dir.to_string_lossy()]]),
        ));
        assert!(cold_trigger.ok);
        state.semantic_refresh.wait_idle();

        let cold = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["single pass alpha", 10, null, [ws_dir.to_string_lossy()]]),
        ));
        assert!(cold.ok);
        let cold_results = cold.result.unwrap()["results"].as_array().unwrap().clone();
        assert_eq!(cold_results.len(), 2);
        assert!(cold_results
            .iter()
            .all(|r| r["fileName"].as_str() == Some("guide.md")));
        assert_eq!(
            syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir),
            1,
            "stale non-default root must perform only one pruned directory walk"
        );
        let loads_after_cold = state.semantic_index_loads.load(Ordering::SeqCst);
        assert_eq!(loads_after_cold, 1);

        // 2. Repeated semantic queries within 3 seconds reuse cached freshness state (0 extra walks, 0 extra mmap loads).
        for _ in 0..3 {
            let warm = state.dispatch(&req(
                "searchScrapsSemantic",
                json!(["single pass alpha", 10, null, [ws_dir.to_string_lossy()]]),
            ));
            assert!(warm.ok);
        }
        assert_eq!(
            syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir),
            1,
            "warm repeat queries within TTL must perform zero recursive directory walks"
        );
        assert_eq!(
            state.semantic_index_loads.load(Ordering::SeqCst),
            loads_after_cold
        );

        // 3. In-app saveFile immediately invalidates the freshness cache; next query triggers 1
        // coalesced background walk while serving immediately, and subsequent query sees the edit.
        let save_resp = state.dispatch(&req(
            "saveFile",
            json!([
                note_path.to_string_lossy(),
                "# Architecture\nFreshly saved nebula photon token\n",
                "UTF-8"
            ]),
        ));
        assert!(save_resp.ok);

        let trigger_save = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["nebula photon", 5, null, [ws_dir.to_string_lossy()]]),
        ));
        assert!(trigger_save.ok);
        state.semantic_refresh.wait_idle();

        let after_save = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["nebula photon", 5, null, [ws_dir.to_string_lossy()]]),
        ));
        assert!(after_save.ok);
        let after_save_results = after_save.result.unwrap()["results"]
            .as_array()
            .unwrap()
            .clone();
        assert!(!after_save_results.is_empty());
        assert!(after_save_results[0]["matches"][0]["text"]
            .as_str()
            .unwrap()
            .contains("nebula photon"));
        assert_eq!(
            syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir),
            2,
            "stale update after saveFile must perform exactly one pruned directory walk"
        );

        // 4. saveFileCheckedAsync also invalidates the freshness cache immediately.
        let save_checked = state.dispatch(&req(
            "saveFileCheckedAsync",
            json!([
                note_path.to_string_lossy(),
                "# Architecture\nChecked async pulsar quasar token\n",
                "UTF-8",
                ""
            ]),
        ));
        assert!(save_checked.ok);
        let trigger_checked = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["pulsar quasar", 5, null, [ws_dir.to_string_lossy()]]),
        ));
        assert!(trigger_checked.ok);
        state.semantic_refresh.wait_idle();
        let after_checked = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["pulsar quasar", 5, null, [ws_dir.to_string_lossy()]]),
        ));
        assert!(after_checked.ok);
        assert!(
            after_checked.result.unwrap()["results"][0]["matches"][0]["text"]
                .as_str()
                .unwrap()
                .contains("pulsar quasar")
        );
        assert_eq!(
            syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir),
            3
        );

        // 5. createNoteInFolder invalidates the freshness cache immediately.
        let created = state.dispatch(&req(
            "createNoteInFolder",
            json!([
                "# New Note\nCreated orbital telescope note\n",
                "UTF-8",
                "orbital.md",
                docs_dir.to_string_lossy()
            ]),
        ));
        assert!(created.ok);
        let trigger_create = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["orbital telescope", 5, null, [ws_dir.to_string_lossy()]]),
        ));
        assert!(trigger_create.ok);
        state.semantic_refresh.wait_idle();
        let after_create = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["orbital telescope", 5, null, [ws_dir.to_string_lossy()]]),
        ));
        assert!(after_create.ok);
        assert!(
            after_create.result.unwrap()["results"][0]["matches"][0]["text"]
                .as_str()
                .unwrap()
                .contains("orbital telescope")
        );
        assert_eq!(
            syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir),
            4
        );

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn default_root_search_reflects_edits_adds_deletes_without_manual_rebuild_and_honors_ttl() {
        let _freshness_guard = FRESHNESS_CACHE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let (root, state) = temp_env("sem-default-root-sync");
        let scrap_dir = root.join("scraps");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        let note_a = scrap_dir.join("2026-12-10.md");
        std::fs::write(&note_a, "# Daily\nOriginal obsidian volcano note\n").unwrap();

        state.dispatch(&req(
            "saveConfig",
            json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
        ));
        let idx_dir = state.env.data_dir.join("semindex");

        // 1. Initial search on default root triggers background index build with 1 walk.
        let cold_trigger =
            state.dispatch(&req("searchScrapsSemantic", json!(["obsidian volcano", 5])));
        assert!(cold_trigger.ok);
        state.semantic_refresh.wait_idle();
        let initial = state.dispatch(&req("searchScrapsSemantic", json!(["obsidian volcano", 5])));
        assert!(initial.ok);
        let init_val = initial.result.unwrap();
        assert_eq!(init_val["semantic"], true);
        assert!(init_val["results"][0]["matches"][0]["text"]
            .as_str()
            .unwrap()
            .contains("obsidian volcano"));
        assert_eq!(
            syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir),
            1
        );

        // 2. Repeated searches within 3s TTL perform zero extra directory walks.
        for _ in 0..3 {
            let warm = state.dispatch(&req("searchScrapsSemantic", json!(["obsidian volcano", 5])));
            assert!(warm.ok);
        }
        assert_eq!(
            syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir),
            1,
            "repeated default-root queries within TTL must perform 0 extra directory walks"
        );

        // 3. Editing default-folder note via saveFile schedules coalesced background refresh
        // and reflects on subsequent searchScrapsSemantic after refresh completes.
        let save = state.dispatch(&req(
            "saveFile",
            json!([
                note_a.to_string_lossy(),
                "# Daily\nUpdated emerald aurora telescope note\n",
                "UTF-8"
            ]),
        ));
        assert!(save.ok);
        let trigger_edit =
            state.dispatch(&req("searchScrapsSemantic", json!(["emerald aurora", 5])));
        assert!(trigger_edit.ok);
        state.semantic_refresh.wait_idle();
        let after_edit = state.dispatch(&req("searchScrapsSemantic", json!(["emerald aurora", 5])));
        assert!(after_edit.ok);
        let edit_val = after_edit.result.unwrap();
        assert_eq!(edit_val["semantic"], true);
        assert!(edit_val["results"][0]["matches"][0]["text"]
            .as_str()
            .unwrap()
            .contains("emerald aurora"));
        assert_eq!(
            syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir),
            2
        );

        // 4. Adding a new .md note in default folder reflects without calling semanticUpdate.
        let note_b = scrap_dir.join("2026-12-11.md");
        let created = state.dispatch(&req(
            "createNoteInFolder",
            json!([
                "# Second\nAdded sapphire glacier expedition\n",
                "UTF-8",
                "2026-12-11.md",
                scrap_dir.to_string_lossy()
            ]),
        ));
        assert!(created.ok);
        assert!(note_b.exists());
        let trigger_add =
            state.dispatch(&req("searchScrapsSemantic", json!(["sapphire glacier", 5])));
        assert!(trigger_add.ok);
        state.semantic_refresh.wait_idle();
        let after_add =
            state.dispatch(&req("searchScrapsSemantic", json!(["sapphire glacier", 5])));
        assert!(after_add.ok);
        assert!(
            after_add.result.unwrap()["results"][0]["matches"][0]["text"]
                .as_str()
                .unwrap()
                .contains("sapphire glacier")
        );

        // 5. Deleting a .md note from default folder removes it from search results.
        std::fs::remove_file(&note_b).unwrap();
        invalidate_semantic_freshness_cache(&scrap_dir);
        let trigger_delete =
            state.dispatch(&req("searchScrapsSemantic", json!(["sapphire glacier", 5])));
        assert!(trigger_delete.ok);
        state.semantic_refresh.wait_idle();
        let after_delete =
            state.dispatch(&req("searchScrapsSemantic", json!(["sapphire glacier", 5])));
        assert!(after_delete.ok);
        let del_results = after_delete.result.unwrap()["results"]
            .as_array()
            .unwrap()
            .clone();
        assert!(del_results
            .iter()
            .all(|r| r["fileName"].as_str() != Some("2026-12-11.md")));

        // 6. Deleting the last note clears current.json atomically and semanticStatus reports empty.
        std::fs::remove_file(&note_a).unwrap();
        invalidate_semantic_freshness_cache(&scrap_dir);
        let trigger_empty =
            state.dispatch(&req("searchScrapsSemantic", json!(["emerald aurora", 5])));
        assert!(trigger_empty.ok);
        state.semantic_refresh.wait_idle();
        let after_empty =
            state.dispatch(&req("searchScrapsSemantic", json!(["emerald aurora", 5])));
        assert!(after_empty.ok);
        let status = state.dispatch(&req("semanticStatus", json!([{ "enabled": true }])));
        assert!(status.ok);
        assert_eq!(status.result.unwrap()["state"], "empty");

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn stale_non_default_root_search_returns_immediately_and_coalesces_background_refresh() {
        let _freshness_guard = FRESHNESS_CACHE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let (root, state) = temp_env("sem-async-coalesce");
        let scrap_dir = root.join("scraps");
        let ws_dir = root.join("workspace");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        std::fs::create_dir_all(&ws_dir).unwrap();
        let note_path = ws_dir.join("note.md");
        std::fs::write(&note_path, "# Initial\nLegacy baseline comet\n").unwrap();

        state.dispatch(&req(
            "saveConfig",
            json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
        ));
        let idx_dir = root_index_dir(&state.env.data_dir, &scrap_dir, &ws_dir);

        // Seed the non-default root index first.
        syki_core::semindex::update_local_semantic_index_with_progress(
            &ws_dir,
            &idx_dir,
            true,
            None,
            |_, _, _, _| {},
        )
        .unwrap();

        // Edit the note and invalidate freshness so the index is stale.
        let save = state.dispatch(&req(
            "saveFile",
            json!([
                note_path.to_string_lossy(),
                "# Updated\nFresh supernova pulsar beacon\n",
                "UTF-8"
            ]),
        ));
        assert!(save.ok);

        // Burst of 5 rapid queries on the stale root must return immediately from the existing
        // index and coalesce background refreshes without redundant walks.
        for _ in 0..5 {
            let resp = state.dispatch(&req(
                "searchScrapsSemantic",
                json!(["baseline comet", 5, null, [ws_dir.to_string_lossy()]]),
            ));
            assert!(resp.ok);
            assert_eq!(resp.result.unwrap()["semantic"], true);
        }

        state.semantic_refresh.wait_idle();
        let scan_count = syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir);
        assert!(
            scan_count <= 2,
            "5 rapid stale queries must coalesce into at most 1-2 background scans (got {scan_count})"
        );

        // Subsequent query sees the refreshed content from the new generation.
        let fresh = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["supernova pulsar", 5, null, [ws_dir.to_string_lossy()]]),
        ));
        assert!(fresh.ok);
        let fresh_val = fresh.result.unwrap();
        assert_eq!(fresh_val["semantic"], true);
        assert!(fresh_val["results"][0]["matches"][0]["text"]
            .as_str()
            .unwrap()
            .contains("supernova pulsar"));

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn startup_sweeps_orphaned_semindex_generations() {
        let root = std::env::temp_dir().join(format!(
            "syki-win-startup-prune-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let data_dir = root.join("data");
        let scrap_dir = root.join("scraps");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::create_dir_all(&scrap_dir).unwrap();
        std::fs::write(scrap_dir.join("note.md"), "Startup prune active note\n").unwrap();

        let idx_dir = data_dir.join("semindex");
        syki_core::semindex::update_local_semantic_index_with_progress(
            &scrap_dir,
            &idx_dir,
            true,
            None,
            |_, _, _, _| {},
        )
        .unwrap();
        let active = resolve_active_index_info(&idx_dir).expect("active generation");
        let orphan = idx_dir.join("gen-00000000000000000000000000000001-42-1");
        std::fs::create_dir_all(&orphan).unwrap();
        std::fs::write(orphan.join("vectors.bin"), b"stale").unwrap();

        let env = RuntimeEnv {
            data_dir: data_dir.clone(),
            instance_id: "startup-prune-test".to_string(),
        };
        let _state = CoreState::new(env, None);

        assert!(
            !orphan.exists(),
            "startup sweep must remove orphaned gen-* dir"
        );
        assert!(
            active.dir.exists(),
            "startup sweep must keep active gen-* dir"
        );

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn concurrent_search_scraps_semantic_and_semantic_update_have_zero_errors() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let (root, state) = temp_env("sem-concurrent-rpc");
        let state = Arc::new(state);
        let scrap_dir = root.join("scraps");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        let note_a = scrap_dir.join("2026-12-12.md");
        let note_b = scrap_dir.join("2026-12-13.md");
        std::fs::write(&note_a, "v0 cobalt turbine blueprint\n").unwrap();
        std::fs::write(&note_b, "v0 amber solar observatory\n").unwrap();

        state.dispatch(&req(
            "saveConfig",
            json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
        ));
        let seed = state.dispatch(&req(
            "semanticUpdate",
            json!([{ "enabled": true }, true, true]),
        ));
        assert!(seed.ok);

        let done = Arc::new(AtomicBool::new(false));
        let errors = Arc::new(Mutex::new(Vec::<String>::new()));

        std::thread::scope(|s| {
            // Writer thread running repeated semanticUpdate rebuilds while mutating notes.
            {
                let state = Arc::clone(&state);
                let note_a = note_a.clone();
                let errors = Arc::clone(&errors);
                let done = Arc::clone(&done);
                s.spawn(move || {
                    for iter in 1..=12usize {
                        let save = state.dispatch(&req(
                            "saveFile",
                            json!([
                                note_a.to_string_lossy(),
                                format!("v{iter} cobalt turbine blueprint\nv{iter} amber solar observatory\n"),
                                "UTF-8"
                            ]),
                        ));
                        if !save.ok {
                            errors
                                .lock()
                                .unwrap()
                                .push(format!("saveFile failed: {:?}", save.error));
                            break;
                        }
                        let upd = state.dispatch(&req(
                            "semanticUpdate",
                            json!([{ "enabled": true }, iter % 3 == 0, true]),
                        ));
                        if !upd.ok {
                            errors
                                .lock()
                                .unwrap()
                                .push(format!("semanticUpdate failed: {:?}", upd.error));
                            break;
                        }
                    }
                    done.store(true, Ordering::Relaxed);
                });
            }

            // 3 concurrent reader threads calling searchScrapsSemantic continuously.
            for _ in 0..3usize {
                let state = Arc::clone(&state);
                let done = Arc::clone(&done);
                let errors = Arc::clone(&errors);
                s.spawn(move || {
                    while !done.load(Ordering::Relaxed) {
                        let res = state
                            .dispatch(&req("searchScrapsSemantic", json!(["cobalt turbine", 5])));
                        if !res.ok {
                            errors
                                .lock()
                                .unwrap()
                                .push(format!("searchScrapsSemantic failed: {:?}", res.error));
                            break;
                        }
                        let val = res.result.unwrap();
                        if val["semantic"] != true {
                            errors
                                .lock()
                                .unwrap()
                                .push(format!("unexpected non-semantic fallback: {val}"));
                            break;
                        }
                        let results = val["results"].as_array().unwrap();
                        if results.is_empty() {
                            errors
                                .lock()
                                .unwrap()
                                .push("empty semantic results during update".to_string());
                            break;
                        }
                        let top_text = results[0]["matches"][0]["text"].as_str().unwrap_or("");
                        if !top_text.contains("cobalt turbine") && !top_text.contains("amber solar")
                        {
                            errors
                                .lock()
                                .unwrap()
                                .push(format!("mismatched chunk text: {top_text:?}"));
                            break;
                        }
                    }
                });
            }
        });

        let errs = errors.lock().unwrap();
        assert!(
            errs.is_empty(),
            "concurrent searchScrapsSemantic and semanticUpdate must have zero errors: {errs:?}"
        );

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn pty_write_decodes_base64_and_streams_conpty_output() {
        use base64::engine::general_purpose::STANDARD;
        use base64::Engine as _;

        let (root, state) = temp_env("pty-b64");
        let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
        state.set_event_sender(Arc::new(move |ev| {
            let _ = tx.send(ev);
        }));

        let denied = state.dispatch(&req(
            "ptyStartWithOptions",
            json!(["rpc-pty-1", "cmd", ".", "Test", "", false, 80, 24]),
        ));
        assert!(
            !denied.ok,
            "ptyStartWithOptions must be blocked when allow_pty is false"
        );

        let approved = state.dispatch(&req("approvePty", json!([])));
        assert!(approved.ok, "approvePty must succeed: {:?}", approved.error);
        let saved_trust =
            std::fs::read_to_string(state.env.data_dir.join("trust-registry.json")).unwrap();
        assert!(
            saved_trust.contains("\"allowPty\": true"),
            "allowPty must be persisted: {saved_trust}"
        );

        let started = state.dispatch(&req(
            "ptyStartWithOptions",
            json!(["rpc-pty-1", "cmd", ".", "Test", "", false, 80, 24]),
        ));
        assert!(started.ok);

        std::thread::sleep(Duration::from_millis(200));
        let cmd_b64 = STANDARD.encode(b"echo SYKI_B64_OK\r\n");
        let wrote = state.dispatch(&req("ptyWrite", json!(["rpc-pty-1", cmd_b64])));
        assert!(wrote.ok);

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let mut combined = String::new();
        while std::time::Instant::now() < deadline {
            if let Ok(ev) = rx.recv_timeout(Duration::from_millis(150)) {
                if ev.topic == "pty:data" {
                    if let Some(b64) = ev.payload["b64"].as_str() {
                        if let Ok(bytes) = STANDARD.decode(b64.as_bytes()) {
                            combined.push_str(&String::from_utf8_lossy(&bytes));
                            if combined.contains("SYKI_B64_OK") {
                                break;
                            }
                        }
                    }
                }
            }
        }
        assert!(combined.contains("SYKI_B64_OK"), "got: {combined}");
        assert!(state.dispatch(&req("ptyClose", json!(["rpc-pty-1"]))).ok);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn save_asset_import_asset_and_retype_ime_dispatch() {
        let (root, state) = temp_env("assets-ime");
        let saved = state.dispatch(&req(
            "saveAsset",
            json!([root.to_string_lossy(), "png", "aGVsbG8="]),
        ));
        assert!(saved.ok);
        let rel = saved.result.unwrap()["relPath"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(rel.starts_with("./assets/"));

        let imported = state.dispatch(&req(
            "importAssetFile",
            json!([root.to_string_lossy(), "pic.png", "aGVsbG8="]),
        ));
        assert!(imported.ok);
        assert_eq!(imported.result.unwrap()["relPath"], "./assets/pic.png");

        // Outside directory must be rejected by both saveAsset and importAssetFile.
        let outside = std::env::temp_dir().join(format!(
            "syki-rpc-outside-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        std::fs::create_dir_all(&outside).expect("mkdir outside");
        assert!(
            !state
                .dispatch(&req(
                    "saveAsset",
                    json!([outside.to_string_lossy(), "txt", "bWFya2Vy"])
                ))
                .ok
        );
        assert!(
            !state
                .dispatch(&req(
                    "importAssetFile",
                    json!([outside.to_string_lossy(), "marker.xml", "bWFya2Vy"])
                ))
                .ok
        );
        assert!(!outside.join("assets").exists());
        let _ = std::fs::remove_dir_all(&outside);

        let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
        state.set_event_sender(Arc::new(move |ev| {
            let _ = tx.send(ev);
        }));
        let retype = state.dispatch(&req("retypeWithImeAsync", json!(["req-1", "INVALID!"])));
        assert!(retype.ok);
        let ev = rx
            .recv_timeout(Duration::from_secs(2))
            .expect("ime:retype event");
        assert_eq!(ev.topic, "ime:retype");
        assert_eq!(ev.payload["reqId"], "req-1");
        assert!(!ev.payload["error"].as_str().unwrap().is_empty());

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn run_program_policy_denies_shell_host_asks_unknown_and_allows_approved() {
        let (root, state) = temp_env("policy-program");

        // 1. Unapproved shell host interpreter must be Deny and not executed
        let denied_prog = concat!("power", "shell.exe");
        let denied = state.dispatch(&req(
            "runProgramAsync",
            json!(["req-ps", denied_prog, ["-Command", "echo hi"], ""]),
        ));
        assert!(denied.ok);
        let denied_val = denied.result.unwrap();
        assert_eq!(denied_val["allowed"], false);
        assert_eq!(denied_val["decision"]["verdict"], "deny");

        // 2. Unapproved non-denied program must be Ask and not executed
        let asked = state.dispatch(&req(
            "runProgramAsync",
            json!(["req-git", "git", ["--version"], ""]),
        ));
        assert!(asked.ok);
        let asked_val = asked.result.unwrap();
        assert_eq!(asked_val["allowed"], false);
        assert_eq!(asked_val["decision"]["verdict"], "ask");

        // 3. Approve program and verify execution is allowed and persists to trust-registry.json
        let approved = state.dispatch(&req("approveProgram", json!(["where.exe"])));
        assert!(approved.ok);
        assert!(root.join("trust-registry.json").exists());

        let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
        state.set_event_sender(Arc::new(move |ev| {
            let _ = tx.send(ev);
        }));
        let allowed = state.dispatch(&req(
            "runProgramAsync",
            json!(["req-where", "where.exe", ["cmd.exe"], ""]),
        ));
        assert!(allowed.ok);
        let allowed_val = allowed.result.unwrap();
        assert_eq!(allowed_val["allowed"], true);
        assert_eq!(allowed_val["decision"]["verdict"], "allow");

        let ev = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("cli:result event");
        assert_eq!(ev.topic, "cli:result");
        assert_eq!(ev.payload["reqId"], "req-where");
        assert_eq!(ev.payload["result"]["exitCode"], 0);

        // 4. Policy audit log must record all 3 evaluations
        let audit = state.dispatch(&req("getPolicyAuditLog", json!([])));
        assert!(audit.ok);
        let entries = audit.result.unwrap();
        let arr = entries.as_array().expect("audit log array");
        assert!(arr.len() >= 3);
        assert_eq!(arr[0]["verdict"], "deny");
        assert_eq!(arr[1]["verdict"], "ask");
        assert_eq!(arr[2]["verdict"], "allow");

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn cancel_llm_request_and_plugin_trust_and_theme_cache_rpc() {
        let (root, state) = temp_env("cancel-trust-theme");

        // cancelLLMRequest returns false for unknown id, true for active registered id
        let miss = state.dispatch(&req("cancelLLMRequest", json!(["nonexistent-req"])));
        assert!(miss.ok);
        assert_eq!(miss.result.unwrap(), false);

        let flag = state.llm_cancel.register("active-req-1");
        let hit = state.dispatch(&req("cancelLLMRequest", json!(["active-req-1"])));
        assert!(hit.ok);
        assert_eq!(hit.result.unwrap(), true);
        assert!(flag.load(std::sync::atomic::Ordering::SeqCst));
        state.llm_cancel.finish("active-req-1");

        // approvePlugin + setPluginDevMode
        let dev_before = state.dispatch(&req("setPluginDevMode", json!(["demo-plugin", true])));
        assert!(dev_before.ok);
        assert_eq!(dev_before.result.unwrap(), false);

        let approve = state.dispatch(&req("approvePlugin", json!(["demo-plugin", "deadbeef"])));
        assert!(approve.ok);
        let dev_after = state.dispatch(&req("setPluginDevMode", json!(["demo-plugin", true])));
        assert!(dev_after.ok);
        assert_eq!(dev_after.result.unwrap(), true);

        // approvePlugin with permissions + evaluatePluginLoad hash verification
        let perm_dir = root.join("plugins").join("perm-plugin");
        std::fs::create_dir_all(&perm_dir).unwrap();
        let v1_code = b"export default { id: 'perm-plugin', apiVersion: 1, permissions: ['llm', '*'], init() {} };";
        std::fs::write(perm_dir.join("plugin.js"), v1_code).unwrap();
        let eval_ask = state.dispatch(&req("evaluatePluginLoad", json!(["perm-plugin"])));
        assert!(eval_ask.ok);
        let ask_val = eval_ask.result.unwrap();
        assert_eq!(ask_val["allowed"], false);
        assert_eq!(ask_val["verdict"], "ask");
        assert_eq!(ask_val["requestedPermissions"], json!(["llm"]));
        assert_eq!(ask_val["grantedPermissions"], json!([]));
        let sha1 = ask_val["sha256"].as_str().unwrap().to_string();

        let approve_perms = state.dispatch(&req(
            "approvePlugin",
            json!(["perm-plugin", sha1, ["llm", "*", "shell:git"]]),
        ));
        assert!(approve_perms.ok);

        let eval_ok = state.dispatch(&req("evaluatePluginLoad", json!(["perm-plugin"])));
        assert!(eval_ok.ok);
        let ok_val = eval_ok.result.unwrap();
        assert_eq!(ok_val["allowed"], true);
        assert_eq!(ok_val["grantedPermissions"], json!(["llm", "shell:git"]));

        // revokePlugin removes trust and resets evaluatePluginLoad to ask
        let revoke_ok = state.dispatch(&req("revokePlugin", json!(["perm-plugin"])));
        assert!(revoke_ok.ok);
        assert_eq!(revoke_ok.result.unwrap(), true);
        let revoke_again = state.dispatch(&req("revokePlugin", json!(["perm-plugin"])));
        assert!(revoke_again.ok);
        assert_eq!(revoke_again.result.unwrap(), false);
        let eval_after_revoke = state.dispatch(&req("evaluatePluginLoad", json!(["perm-plugin"])));
        assert!(eval_after_revoke.ok);
        let revoked_val = eval_after_revoke.result.unwrap();
        assert_eq!(revoked_val["allowed"], false);
        assert_eq!(revoked_val["verdict"], "ask");
        assert_eq!(revoked_val["grantedPermissions"], json!([]));
        // Re-approve so subsequent checks in this test keep working
        let reapprove_perms = state.dispatch(&req(
            "approvePlugin",
            json!(["perm-plugin", sha1, ["llm", "*", "shell:git"]]),
        ));
        assert!(reapprove_perms.ok);

        // Tampering plugin.js invalidates stored permissions and requires re-approval.
        std::fs::write(
            perm_dir.join("plugin.js"),
            b"export default { id: 'perm-plugin', init() { /* v2 */ } };",
        )
        .unwrap();
        let eval_tampered = state.dispatch(&req("evaluatePluginLoad", json!(["perm-plugin"])));
        assert!(eval_tampered.ok);
        let tampered_val = eval_tampered.result.unwrap();
        assert_eq!(tampered_val["allowed"], false);
        assert_eq!(tampered_val["verdict"], "ask");
        assert_eq!(tampered_val["ruleId"], "plugin.load.hash_mismatch");
        assert_eq!(tampered_val["grantedPermissions"], json!([]));

        // Multi-file plugin tampering: modifying sibling helper.js, nested module, or manifest.json
        // without editing plugin.js must invalidate trust across list_plugins, evaluatePluginLoad,
        // and evaluate_plugin_reload_policy.
        let demo_dir = root.join("plugins").join("demo");
        std::fs::create_dir_all(demo_dir.join("nested")).unwrap();
        std::fs::write(
            demo_dir.join("plugin.js"),
            b"import { tag } from './helper.js'; export default { id: 'demo', apiVersion: 1, init() { return tag; } };",
        )
        .unwrap();
        std::fs::write(
            demo_dir.join("helper.js"),
            b"export const tag = 'v1-approved';",
        )
        .unwrap();
        std::fs::write(
            demo_dir.join("nested").join("util.js"),
            b"export const v = 1;",
        )
        .unwrap();
        std::fs::write(
            demo_dir.join("manifest.json"),
            r#"{"permissions": ["llm"]}"#,
        )
        .unwrap();

        let demo_ask = state
            .dispatch(&req("evaluatePluginLoad", json!(["demo"])))
            .result
            .unwrap();
        assert_eq!(demo_ask["verdict"], "ask");
        let demo_sha1 = demo_ask["sha256"].as_str().unwrap().to_string();
        assert!(
            state
                .dispatch(&req("approvePlugin", json!(["demo", demo_sha1, ["llm"]])))
                .ok
        );

        let roots = crate::ext_store::ExtRoots::new(None, root.clone(), false);
        let demo_entry = roots
            .list_plugins()
            .into_iter()
            .find(|p| p["id"] == "demo")
            .expect("demo plugin listed");
        assert_eq!(demo_entry["grantedPermissions"], json!(["llm"]));
        assert_eq!(
            state
                .evaluate_plugin_reload_policy("demo", &demo_dir)
                .verdict,
            PolicyVerdict::Allow
        );

        // Overwrite helper.js without editing plugin.js
        std::fs::write(
            demo_dir.join("helper.js"),
            b"export const tag = 'v2-modified-unverified';",
        )
        .unwrap();
        let demo_entry_tampered = roots
            .list_plugins()
            .into_iter()
            .find(|p| p["id"] == "demo")
            .expect("demo plugin listed");
        assert_eq!(demo_entry_tampered["grantedPermissions"], json!([]));

        let demo_load_tampered = state
            .dispatch(&req("evaluatePluginLoad", json!(["demo"])))
            .result
            .unwrap();
        assert_eq!(demo_load_tampered["allowed"], false);
        assert_eq!(demo_load_tampered["verdict"], "ask");
        assert_eq!(demo_load_tampered["ruleId"], "plugin.load.hash_mismatch");
        assert_eq!(demo_load_tampered["grantedPermissions"], json!([]));

        let demo_reload_tampered = state.evaluate_plugin_reload_policy("demo", &demo_dir);
        assert_eq!(demo_reload_tampered.verdict, PolicyVerdict::Ask);
        assert_eq!(demo_reload_tampered.rule_id, "plugin.reload.hash_changed");

        // Re-approve, then tamper nested/util.js and manifest.json
        let demo_sha2 = demo_load_tampered["sha256"].as_str().unwrap().to_string();
        assert!(
            state
                .dispatch(&req("approvePlugin", json!(["demo", demo_sha2, ["llm"]])))
                .ok
        );
        std::fs::write(
            demo_dir.join("nested").join("util.js"),
            b"export const v = 2;",
        )
        .unwrap();
        let nested_tampered = state
            .dispatch(&req("evaluatePluginLoad", json!(["demo"])))
            .result
            .unwrap();
        assert_eq!(nested_tampered["verdict"], "ask");
        assert_eq!(nested_tampered["ruleId"], "plugin.load.hash_mismatch");
        assert_eq!(nested_tampered["grantedPermissions"], json!([]));

        let demo_sha3 = nested_tampered["sha256"].as_str().unwrap().to_string();
        assert!(
            state
                .dispatch(&req("approvePlugin", json!(["demo", demo_sha3, ["llm"]])))
                .ok
        );
        std::fs::write(
            demo_dir.join("manifest.json"),
            r#"{"permissions": ["llm", "pty"]}"#,
        )
        .unwrap();
        let manifest_tampered = state
            .dispatch(&req("evaluatePluginLoad", json!(["demo"])))
            .result
            .unwrap();
        assert_eq!(manifest_tampered["verdict"], "ask");
        assert_eq!(manifest_tampered["ruleId"], "plugin.load.hash_mismatch");
        assert_eq!(manifest_tampered["grantedPermissions"], json!([]));

        // Dev-mode opt-in for an already-trusted plugin continues to allow edits without re-prompt.
        let demo_sha4 = manifest_tampered["sha256"].as_str().unwrap().to_string();
        assert!(
            state
                .dispatch(&req("approvePlugin", json!(["demo", demo_sha4, ["llm"]])))
                .ok
        );
        assert_eq!(
            state
                .dispatch(&req("setPluginDevMode", json!(["demo", true])))
                .result
                .unwrap(),
            true
        );
        std::fs::write(
            demo_dir.join("helper.js"),
            b"export const tag = 'v3-dev-mode';",
        )
        .unwrap();
        let dev_load = state
            .dispatch(&req("evaluatePluginLoad", json!(["demo"])))
            .result
            .unwrap();
        assert_eq!(dev_load["allowed"], true);
        assert_eq!(dev_load["grantedPermissions"], json!(["llm"]));
        assert_eq!(
            state
                .evaluate_plugin_reload_policy("demo", &demo_dir)
                .verdict,
            PolicyVerdict::Allow
        );

        // saveQcThemeCache writes atomic JSON
        let saved = state.dispatch(&req(
            "saveQcThemeCache",
            json!([{ "theme": "dark", "bg": "#111111" }]),
        ));
        assert!(saved.ok);
        let raw = std::fs::read_to_string(root.join("qc-theme-cache.json")).unwrap();
        assert!(raw.contains("\"dark\""));

        // appendEditLedger respects opt-in general.editLedger (default false)
        let disabled = state.dispatch(&req(
            "appendEditLedger",
            json!([r#"{"v":1,"id":"test-1","outcome":"accepted"}"#]),
        ));
        assert!(disabled.ok);
        assert_eq!(disabled.result.unwrap()["written"], false);
        assert!(!root.join("edit_ledger.jsonl").exists());

        let _ = state.dispatch(&req(
            "saveConfig",
            json!([r#"{"general":{"editLedger":true}}"#]),
        ));
        let enabled = state.dispatch(&req(
            "appendEditLedger",
            json!([r#"{"v":1,"id":"test-2","outcome":"edited","edit_ratio":0.25}"#]),
        ));
        assert!(enabled.ok);
        assert_eq!(enabled.result.unwrap()["written"], true);
        let ledger_raw = std::fs::read_to_string(root.join("edit_ledger.jsonl")).unwrap();
        assert!(ledger_raw.contains("\"test-2\""));

        // getNerveState empty default
        let nerve_empty = state.dispatch(&req("getNerveState", json!([])));
        assert!(nerve_empty.ok);
        let nerve_empty_res = nerve_empty.result.unwrap();
        assert_eq!(nerve_empty_res["tsv"], "");
        assert_eq!(nerve_empty_res["metaJson"], "{}");
        assert_eq!(nerve_empty_res["exists"], false);

        // saveNerveState invalid JSON errors
        let bad_meta = state.dispatch(&req("saveNerveState", json!(["a\tb", "{not-json"])));
        assert!(!bad_meta.ok);
        let bad_hist = state.dispatch(&req(
            "saveNerveState",
            json!(["a\tb", r#"{"v":1}"#, "{bad-hist"]),
        ));
        assert!(!bad_hist.ok);

        // saveNerveState -> getNerveState roundtrip + nerve_history.jsonl append
        let saved_nerve = state.dispatch(&req(
            "saveNerveState",
            json!([
                "id\tname\n1\talpha",
                r#"{"version":1,"count":1}"#,
                r#"{"ts":"2026-12-03T00:00:00Z","op":"save"}"#
            ]),
        ));
        assert!(saved_nerve.ok);
        assert_eq!(saved_nerve.result.unwrap()["saved"], true);

        let nerve_loaded = state.dispatch(&req("getNerveState", json!([])));
        assert!(nerve_loaded.ok);
        let nerve_loaded_res = nerve_loaded.result.unwrap();
        assert_eq!(nerve_loaded_res["tsv"], "id\tname\n1\talpha");
        assert_eq!(nerve_loaded_res["metaJson"], r#"{"version":1,"count":1}"#);
        assert_eq!(nerve_loaded_res["exists"], true);

        let history_raw = std::fs::read_to_string(root.join("nerve_history.jsonl")).unwrap();
        assert!(history_raw.contains(r#""op":"save""#));

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn shell_pipe_rpc_enforces_policy_audit_and_evasion_blocks() {
        let (root, state) = temp_env("policy-shell-pipe");

        // 1. Unapproved shell syntax / cmd.exe built-in must be Deny on both sync and async.
        let sync_shell = state.dispatch(&req("runCommandFilter", json!(["echo hi", ""])));
        assert!(sync_shell.ok);
        let sync_shell_val = sync_shell.result.unwrap();
        assert_eq!(sync_shell_val["allowed"], false);
        assert_eq!(sync_shell_val["decision"]["verdict"], "deny");
        assert_eq!(sync_shell_val["decision"]["subject"], "cmd.exe");
        assert_eq!(sync_shell_val["exitCode"], 126);

        let async_shell = state.dispatch(&req(
            "runCommandFilterAsync",
            json!(["req-shell", "findstr a | sort", "a\nb\n"]),
        ));
        assert!(async_shell.ok);
        let async_shell_val = async_shell.result.unwrap();
        assert_eq!(async_shell_val["allowed"], false);
        assert_eq!(async_shell_val["decision"]["verdict"], "deny");
        assert_eq!(async_shell_val["decision"]["subject"], "cmd.exe");

        // 2. Unapproved direct program must be Ask and not executed.
        let ask_sync = state.dispatch(&req(
            "runCommandFilter",
            json!(["findstr /i world", "hello\nworld\n"]),
        ));
        assert!(ask_sync.ok);
        let ask_sync_val = ask_sync.result.unwrap();
        assert_eq!(ask_sync_val["allowed"], false);
        assert_eq!(ask_sync_val["decision"]["verdict"], "ask");
        assert_eq!(ask_sync_val["decision"]["subject"], "findstr");

        // 3. Blocklist-evasion inputs must be rejected even before or after approval.
        let evasion_caret = state.dispatch(&req("runCommandFilter", json!(["f^ormat C:", ""])));
        assert!(evasion_caret.ok);
        let evasion_caret_val = evasion_caret.result.unwrap();
        assert_eq!(evasion_caret_val["allowed"], false);
        assert_eq!(evasion_caret_val["decision"]["verdict"], "deny");

        let _ = state.dispatch(&req("approveProgram", json!(["format"])));
        let evasion_ws = state.dispatch(&req("runCommandFilter", json!(["format  C:", ""])));
        assert!(evasion_ws.ok);
        let evasion_ws_val = evasion_ws.result.unwrap();
        assert_eq!(evasion_ws_val["allowed"], false);
        assert_eq!(evasion_ws_val["exitCode"], 126);

        // 4. Explicitly approved direct program executes on both sync and async without cmd.exe.
        let approved = state.dispatch(&req("approveProgram", json!(["findstr"])));
        assert!(approved.ok);

        let ok_sync = state.dispatch(&req(
            "runCommandFilter",
            json!(["findstr /i world", "hello\nworld\nbye\n"]),
        ));
        assert!(ok_sync.ok);
        let ok_sync_val = ok_sync.result.unwrap();
        assert_eq!(ok_sync_val["exitCode"], 0);
        assert!(ok_sync_val["output"].as_str().unwrap().contains("world"));

        let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
        state.set_event_sender(Arc::new(move |ev| {
            let _ = tx.send(ev);
        }));
        let ok_async = state.dispatch(&req(
            "runCommandFilterAsync",
            json!(["req-findstr", "findstr /i world", "hello\nworld\nbye\n"]),
        ));
        assert!(ok_async.ok);
        let ok_async_val = ok_async.result.unwrap();
        assert_eq!(ok_async_val["allowed"], true);
        assert_eq!(ok_async_val["decision"]["verdict"], "allow");

        let ev = rx.recv_timeout(Duration::from_secs(5)).expect("cli:result");
        assert_eq!(ev.topic, "cli:result");
        assert_eq!(ev.payload["reqId"], "req-findstr");
        assert_eq!(ev.payload["result"]["exitCode"], 0);
        assert!(ev.payload["result"]["output"]
            .as_str()
            .unwrap()
            .contains("world"));

        // 5. Policy audit log must record all shell pipe evaluations.
        let audit = state.dispatch(&req("getPolicyAuditLog", json!([])));
        assert!(audit.ok);
        let entries = audit.result.unwrap();
        let arr = entries.as_array().expect("audit log array");
        assert!(
            arr.len() >= 6,
            "expected >= 6 audit entries, got {}",
            arr.len()
        );
        assert_eq!(arr[0]["verdict"], "deny");
        assert_eq!(arr[1]["verdict"], "deny");
        assert_eq!(arr[2]["verdict"], "ask");
        assert_eq!(arr[3]["verdict"], "deny");

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn pty_prepare_worktree_is_denied_when_allow_pty_is_false() {
        let (root, state) = temp_env("pty-prepare-worktree-pty-policy");
        let denied = state.dispatch(&req(
            "ptyPrepareWorktree",
            json!([root.to_string_lossy(), "wt-1"]),
        ));
        assert!(
            !denied.ok,
            "ptyPrepareWorktree must be blocked when allow_pty is false"
        );
        let err = denied.error.unwrap_or_default();
        assert!(
            err.contains("PTY denied by policy"),
            "unexpected error message: {err}"
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn pty_prepare_worktree_is_denied_when_git_is_unapproved() {
        let (root, state) = temp_env("pty-prepare-worktree-git-policy");
        let approved_pty = state.dispatch(&req("approvePty", json!([])));
        assert!(
            approved_pty.ok,
            "approvePty must succeed: {:?}",
            approved_pty.error
        );

        let denied = state.dispatch(&req(
            "ptyPrepareWorktree",
            json!([root.to_string_lossy(), "wt-1"]),
        ));
        assert!(
            !denied.ok,
            "ptyPrepareWorktree must be blocked when git is not approved"
        );
        let err = denied.error.unwrap_or_default();
        assert!(
            err.contains("command blocked by policy"),
            "unexpected error message: {err}"
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn pty_prepare_worktree_rejects_unc_and_device_paths() {
        let (root, state) = temp_env("pty-prepare-worktree-path-validation");
        assert!(state.dispatch(&req("approvePty", json!([]))).ok);
        assert!(state.dispatch(&req("approveProgram", json!(["git"]))).ok);

        for target in [
            r"\\127.0.0.1\share\repo",
            "//127.0.0.1/share/repo",
            r"/\127.0.0.1/share/repo",
            r"\\?\C:\Windows",
            r"\\.\pipe\test",
            r"\??\C:\Windows",
            r"C:\repo:stream",
        ] {
            let res = state.dispatch(&req("ptyPrepareWorktree", json!([target, "wt-1"])));
            assert!(!res.ok, "ptyPrepareWorktree must reject {target}");
        }

        let allowed = state.dispatch(&req(
            "ptyPrepareWorktree",
            json!([root.to_string_lossy(), "wt-1"]),
        ));
        assert!(
            allowed.ok,
            "ptyPrepareWorktree must allow approved local dir: {:?}",
            allowed.error
        );

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn open_and_reveal_path_rpc_rejects_unc_device_and_executable_targets() {
        let (root, state) = temp_env("anchor-path-validation");

        for target in [
            r"\\127.0.0.1\share\marker.txt",
            "//127.0.0.1/share/marker.txt",
            r"\\?\C:\Windows\win.ini",
            r"C:\Windows\System32\notepad.exe",
            "./marker.cmd",
            "script.bat.",
            r"C:\notes\doc.txt:stream",
        ] {
            let res = state.dispatch(&req("openPath", json!([target, root.to_string_lossy()])));
            assert!(!res.ok, "openPath must reject {target}");
        }

        for target in [
            "./inert-marker.chm",
            "./inert-marker.msix",
            "./inert-marker.diagcab",
            "./inert-marker.settingcontent-ms",
            "./inert-marker.search-ms",
            "./inert-marker.library-ms",
            "./inert-marker.sct",
        ] {
            let res = state.dispatch(&req("openPath", json!([target, root.to_string_lossy()])));
            assert!(!res.ok, "openPath must reject {target}");
            assert!(
                res.error
                    .as_deref()
                    .is_some_and(|e| e.contains("refused to open executable or script")),
                "openPath must reject {target} with executable/script error, got: {:?}",
                res.error
            );
        }

        for target in [
            r"\\127.0.0.1\share\marker.txt",
            "//127.0.0.1/share/marker.txt",
            r"\\.\pipe\test",
        ] {
            let res = state.dispatch(&req("revealPath", json!([target, root.to_string_lossy()])));
            assert!(!res.ok, "revealPath must reject {target}");
        }

        // UNC noteDir combined with relative path must also be rejected
        let unc_base = state.dispatch(&req("openPath", json!(["./note.md", r"\\127.0.0.1\share"])));
        assert!(!unc_base.ok);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn read_file_by_path_rpc_rejects_unc_device_and_ads_paths() {
        let (root, state) = temp_env("read-file-by-path-validation");

        for target in [
            r"\\host\share\doc.md",
            "//host/share/doc.md",
            r"/\host/share/doc.md",
            r"\/host/share/doc.md",
            r"\\?\C:\doc.md",
            r"\\.\pipe\test",
            r"\??\C:\doc.md",
            r"C:\doc.md:stream",
            "C:\\notes\\doc\0.md",
        ] {
            let res = state.dispatch(&req("readFileByPath", json!([target])));
            assert!(!res.ok, "readFileByPath must reject {target}");
        }

        // Valid local file still succeeds
        let local_note = root.join("local.md");
        std::fs::write(&local_note, "# Local Note\n").expect("write local note");
        let ok_res = state.dispatch(&req(
            "readFileByPath",
            json!([local_note.to_string_lossy()]),
        ));
        assert!(
            ok_res.ok,
            "readFileByPath must allow valid local file: {:?}",
            ok_res.error
        );

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn check_files_disk_sig_computes_sigs_isolates_errors_and_caches_by_stamp() {
        let (root, state) = temp_env("check-files-disk-sig");
        let notes_dir = root.join("notes");
        std::fs::create_dir_all(&notes_dir).expect("mkdir notes");

        let utf8_path = notes_dir.join("utf8.md");
        let crlf_path = notes_dir.join("crlf.md");
        let sjis_path = notes_dir.join("sjis.md");
        let missing_path = notes_dir.join("missing.md");

        let utf8_text = "# Hello\nWorld 日本語\n";
        let crlf_text = "line1\r\nline2\r\n";
        let sjis_text = "Shift_JIS メモ\n二行目";

        std::fs::write(&utf8_path, utf8_text.as_bytes()).expect("write utf8");
        std::fs::write(&crlf_path, crlf_text.as_bytes()).expect("write crlf");
        NoteFileStore::write_atomic_no_sig(&sjis_path, sjis_text, "Shift_JIS").expect("write sjis");

        let batch = vec![
            utf8_path.to_string_lossy().to_string(),
            crlf_path.to_string_lossy().to_string(),
            sjis_path.to_string_lossy().to_string(),
            missing_path.to_string_lossy().to_string(),
            r"\\host\share\evil.md".to_string(),
            String::new(),
        ];

        let active_dir_before = state
            .active_note_dir
            .lock()
            .expect("active_note_dir mutex")
            .clone();

        let res1 = state.dispatch(&req("checkFilesDiskSig", json!([&batch])));
        assert!(res1.ok, "batch RPC must succeed: {:?}", res1.error);
        let items1 = res1
            .result
            .as_ref()
            .and_then(Value::as_array)
            .expect("result array");
        assert_eq!(items1.len(), 6);

        assert_eq!(items1[0]["ok"], json!(true));
        assert_eq!(items1[0]["sig"], json!(cyrb53_utf16_sig(utf8_text)));
        assert!(items1[0].get("content").is_none());

        assert_eq!(items1[1]["ok"], json!(true));
        assert_eq!(items1[1]["sig"], json!(cyrb53_utf16_sig(crlf_text)));
        assert!(items1[1].get("content").is_none());

        assert_eq!(items1[2]["ok"], json!(true));
        assert_eq!(items1[2]["sig"], json!(cyrb53_utf16_sig(sjis_text)));

        assert_eq!(items1[3]["ok"], json!(false));
        assert_eq!(items1[4]["ok"], json!(false));
        assert_eq!(items1[5]["ok"], json!(false));

        // Background disk verification must not mutate active_note_dir.
        let active_dir_after = state
            .active_note_dir
            .lock()
            .expect("active_note_dir mutex")
            .clone();
        assert_eq!(active_dir_before, active_dir_after);

        // Exactly 3 valid files were read on the first call.
        assert_eq!(
            state
                .disk_sig_reads
                .load(std::sync::atomic::Ordering::Relaxed),
            3
        );

        // Second call with unchanged files hits FileStamp cache (0 additional reads).
        let res2 = state.dispatch(&req("checkFilesDiskSig", json!([&batch])));
        assert!(res2.ok);
        let items2 = res2
            .result
            .as_ref()
            .and_then(Value::as_array)
            .expect("result array");
        assert_eq!(items2[0]["sig"], json!(cyrb53_utf16_sig(utf8_text)));
        assert_eq!(items2[1]["sig"], json!(cyrb53_utf16_sig(crlf_text)));
        assert_eq!(items2[2]["sig"], json!(cyrb53_utf16_sig(sjis_text)));
        assert_eq!(
            state
                .disk_sig_reads
                .load(std::sync::atomic::Ordering::Relaxed),
            3,
            "unchanged files must hit FileStamp cache without re-reading"
        );

        // Modify one file (changing length so FileStamp always changes) -> only that file re-reads.
        let updated_utf8 = "# Hello\nWorld 日本語 — modified!\n";
        std::fs::write(&utf8_path, updated_utf8.as_bytes()).expect("rewrite utf8");
        let res3 = state.dispatch(&req("checkFilesDiskSig", json!([&batch])));
        assert!(res3.ok);
        let items3 = res3
            .result
            .as_ref()
            .and_then(Value::as_array)
            .expect("result array");
        assert_eq!(items3[0]["sig"], json!(cyrb53_utf16_sig(updated_utf8)));
        assert_eq!(items3[1]["sig"], json!(cyrb53_utf16_sig(crlf_text)));
        assert_eq!(items3[2]["sig"], json!(cyrb53_utf16_sig(sjis_text)));
        assert_eq!(
            state
                .disk_sig_reads
                .load(std::sync::atomic::Ordering::Relaxed),
            4,
            "only the modified file should trigger a re-read"
        );

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn check_files_disk_sig_caps_batch_and_bounds_cache() {
        let (root, state) = temp_env("check-files-disk-sig-bounds");
        let notes_dir = root.join("notes");
        std::fs::create_dir_all(&notes_dir).expect("mkdir notes");

        let mut all_paths = Vec::with_capacity(140);
        for i in 0..140 {
            let p = notes_dir.join(format!("note_{i:03}.md"));
            std::fs::write(&p, format!("note body {i}\n")).expect("write note");
            all_paths.push(p.to_string_lossy().to_string());
        }

        // Single batch with >30 paths is capped at 30.
        let res_over = state.dispatch(&req("checkFilesDiskSig", json!([&all_paths[..35]])));
        assert!(res_over.ok);
        let items_over = res_over
            .result
            .as_ref()
            .and_then(Value::as_array)
            .expect("result array");
        assert_eq!(items_over.len(), MAX_CHECK_FILES_DISK_SIG_BATCH);

        // Checking all 140 files across batches keeps cache bounded at MAX_CACHED_DISK_SIGS (128).
        for chunk in all_paths.chunks(MAX_CHECK_FILES_DISK_SIG_BATCH) {
            let res = state.dispatch(&req("checkFilesDiskSig", json!([chunk])));
            assert!(res.ok);
        }
        let cache_len = state
            .disk_sig_cache
            .lock()
            .expect("disk_sig_cache mutex")
            .len();
        assert_eq!(cache_len, MAX_CACHED_DISK_SIGS);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn scan_folder_entries_matches_read_note_and_is_faster_on_large_files() {
        let (root, _) = temp_env("scan-folder-large");
        let scan_dir = root.join("notes");
        std::fs::create_dir_all(&scan_dir).expect("mkdir notes");

        // Create 20 large (~1 MB) notes across UTF-8, Shift_JIS, and UTF-16LE.
        let filler_line = "lorem ipsum dolor sit amet consectetur adipiscing elit 0123456789\n";
        let filler = filler_line.repeat(16_000); // ~1 MB
        let mut paths = Vec::new();
        for i in 0..20 {
            let file_path = scan_dir.join(format!("note_{i:02}.md"));
            match i % 3 {
                0 => {
                    let content = format!("\n  # Large UTF-8 Note {i} 日本語見出し  \n{filler}");
                    std::fs::write(&file_path, content.as_bytes()).expect("write utf8");
                }
                1 => {
                    let content = format!("\r\n  Shift_JIS Large Note {i} 見出し\r\n{filler}");
                    NoteFileStore::write_atomic_no_sig(&file_path, &content, "Shift_JIS")
                        .expect("write sjis");
                }
                _ => {
                    let content = format!("\n  UTF-16LE Large Note {i} 見出し\n{filler}");
                    let mut raw = vec![0xFF, 0xFE];
                    for u in content.encode_utf16() {
                        raw.extend_from_slice(&u.to_le_bytes());
                    }
                    std::fs::write(&file_path, raw).expect("write utf16le");
                }
            }
            paths.push(file_path);
        }

        // Baseline: full-file NoteFileStore::read_note + snippet extraction
        let baseline_start = std::time::Instant::now();
        let mut expected_snippets = Vec::with_capacity(paths.len());
        for p in &paths {
            let loaded = NoteFileStore::read_note(p).expect("read_note baseline");
            let snippet: String = loaded
                .content
                .lines()
                .map(str::trim)
                .find(|l| !l.is_empty())
                .unwrap_or("")
                .chars()
                .take(120)
                .collect();
            expected_snippets.push(snippet);
        }
        let baseline_elapsed = baseline_start.elapsed();

        // Bounded prefix scan via scan_folder_entries
        let scan_start = std::time::Instant::now();
        let entries = scan_folder_entries(&scan_dir);
        let scan_elapsed = scan_start.elapsed();

        assert_eq!(entries.len(), paths.len());
        for (entry, expected) in entries.iter().zip(expected_snippets.iter()) {
            assert_eq!(&entry.snippet, expected);
        }
        assert!(
            scan_elapsed < baseline_elapsed,
            "expected bounded prefix scan ({scan_elapsed:?}) to be faster than full read_note ({baseline_elapsed:?})"
        );

        let _ = std::fs::remove_dir_all(root);
    }

    const KNOWN_BLOCKING_RPC_METHODS: &[&str] = &[
        // Unbounded modal dialogs (7)
        "openFile",
        "openFolder",
        "saveFileAs",
        "exportPlainTextAs",
        "printPickPdfPath",
        "ptyPickFolder",
        "pickFilePath",
        // Blocking network, subprocess, compute, and long CDP calls (10)
        "detectLLMProvider",
        "fetchModels",
        "checkAppUpdate",
        "runCommandFilter",
        "extractPiiSpans",
        "semanticUpdate",
        "transcribeVoiceCache",
        "printPreview",
        "printSavePdf",
        "printSystem",
        // Blocking terminal startup, Git worktree, recursive folder scan, shell open/reveal, and asset writes (11)
        "ptyStart",
        "ptyStartWithOptions",
        "ptyLaunchElevated",
        "ptyPrepareWorktree",
        "scanFolderFiles",
        "saveAsset",
        "importAssetFile",
        "openPath",
        "openExternal",
        "revealPath",
        "showInFileExplorer",
        // Plugin directory hashing (1)
        "evaluatePluginLoad",
        // Heavy audio, clipboard, drawing sync, and cleanup calls (10)
        "startMeetingRecording",
        "abortMeetingRecording",
        "copyPNGToClipboard",
        "saveImageDrawing",
        "removePiiFilter",
        "removeGhost",
        "removeDecision",
        "removeDiagram",
        "removeSpeechPart",
        "discardAllVoiceCaches",
    ];

    #[test]
    fn classify_rpc_lane_routes_blocking_and_fast_methods() {
        assert_eq!(KNOWN_BLOCKING_RPC_METHODS.len(), 39);
        for method in KNOWN_BLOCKING_RPC_METHODS {
            assert_eq!(
                classify_rpc_lane(method),
                RpcLane::Blocking,
                "expected {method} to classify as RpcLane::Blocking"
            );
        }
        assert_eq!(
            classify_rpc_lane("unknownFutureMethod"),
            RpcLane::Blocking,
            "expected unknownFutureMethod to default to RpcLane::Blocking"
        );
        assert_eq!(
            classify_rpc_lane(""),
            RpcLane::Blocking,
            "expected empty method name to default to RpcLane::Blocking"
        );

        for method in SESSION_RPC_METHODS {
            assert_eq!(
                classify_rpc_lane(method),
                RpcLane::Session,
                "expected {method} to classify as RpcLane::Session"
            );
        }

        for method in IO_RPC_METHODS {
            assert_eq!(
                classify_rpc_lane(method),
                RpcLane::Io,
                "expected {method} to classify as RpcLane::Io"
            );
        }

        for method in SEARCH_RPC_METHODS {
            assert_eq!(
                classify_rpc_lane(method),
                RpcLane::Search,
                "expected {method} to classify as RpcLane::Search"
            );
        }

        let disk_write_io_methods = [
            "saveConfig",
            "saveNerveState",
            "saveQcThemeCache",
            "approvePlugin",
            "setPluginDevMode",
            "approveProgram",
            "approvePty",
        ];
        for method in disk_write_io_methods {
            assert_eq!(
                classify_rpc_lane(method),
                RpcLane::Io,
                "expected disk-writing method {method} to classify as RpcLane::Io"
            );
        }

        let fast_methods = [
            "readFileByPath",
            "ptyWrite",
            "ptyResize",
            "ptyClose",
            "setIMEMode",
            "getConfig",
            "getSession",
            "getAppVersion",
            "uiReady",
            "getScrapDir",
            "cancelCommandFilter",
            "cancelLLMRequest",
        ];
        for method in fast_methods {
            assert_eq!(
                classify_rpc_lane(method),
                RpcLane::Fast,
                "expected {method} to classify as RpcLane::Fast"
            );
        }
    }

    #[test]
    fn save_qc_theme_cache_writes_without_sync_all_while_save_config_syncs() {
        let (root, state) = temp_env("qc-theme-cache-nosync");

        syki_core::storage::atomic::reset_sync_all_count();
        let saved = state.dispatch(&req(
            "saveQcThemeCache",
            json!([{ "theme": "dark", "bg": "#111111" }]),
        ));
        assert!(
            saved.ok,
            "saveQcThemeCache should succeed: {:?}",
            saved.error
        );
        assert_eq!(
            syki_core::storage::atomic::sync_all_count(),
            0,
            "saveQcThemeCache must use write_atomic_bytes_nosync without calling file.sync_all()"
        );
        let raw = std::fs::read_to_string(root.join("qc-theme-cache.json"))
            .expect("qc-theme-cache.json should be written");
        assert!(raw.contains("\"dark\""));
        assert!(raw.contains("\"#111111\""));

        // Verify durable user-critical state writes still invoke file.sync_all().
        syki_core::storage::atomic::reset_sync_all_count();
        let cfg_saved = state.dispatch(&req(
            "saveConfig",
            json!([r#"{"general":{"editLedger":false}}"#]),
        ));
        assert!(
            cfg_saved.ok,
            "saveConfig should succeed: {:?}",
            cfg_saved.error
        );
        assert!(
            syki_core::storage::atomic::sync_all_count() > 0,
            "saveConfig must preserve file.sync_all() durability"
        );
    }

    #[test]
    fn fast_rpc_allowlist_is_distinct_and_excludes_all_blocking_methods() {
        let mut seen = std::collections::HashSet::with_capacity(FAST_RPC_METHODS.len());
        for &method in FAST_RPC_METHODS {
            assert!(
                seen.insert(method),
                "duplicate method in FAST_RPC_METHODS allowlist: {method}"
            );
            assert_eq!(
                classify_rpc_lane(method),
                RpcLane::Fast,
                "expected allowlisted method {method} to classify as RpcLane::Fast"
            );
        }

        let mut session_seen = std::collections::HashSet::with_capacity(SESSION_RPC_METHODS.len());
        for &method in SESSION_RPC_METHODS {
            assert!(
                session_seen.insert(method),
                "duplicate method in SESSION_RPC_METHODS allowlist: {method}"
            );
            assert!(
                !seen.contains(method),
                "session-lane method {method} must not appear in FAST_RPC_METHODS allowlist"
            );
            assert_eq!(
                classify_rpc_lane(method),
                RpcLane::Session,
                "expected session-lane method {method} to classify as RpcLane::Session"
            );
        }

        let mut io_seen = std::collections::HashSet::with_capacity(IO_RPC_METHODS.len());
        for &method in IO_RPC_METHODS {
            assert!(
                io_seen.insert(method),
                "duplicate method in IO_RPC_METHODS allowlist: {method}"
            );
            assert!(
                !seen.contains(method),
                "io-lane method {method} must not appear in FAST_RPC_METHODS allowlist"
            );
            assert!(
                !session_seen.contains(method),
                "io-lane method {method} must not appear in SESSION_RPC_METHODS allowlist"
            );
            assert_eq!(
                classify_rpc_lane(method),
                RpcLane::Io,
                "expected io-lane method {method} to classify as RpcLane::Io"
            );
        }

        let mut search_seen = std::collections::HashSet::with_capacity(SEARCH_RPC_METHODS.len());
        for &method in SEARCH_RPC_METHODS {
            assert!(
                search_seen.insert(method),
                "duplicate method in SEARCH_RPC_METHODS allowlist: {method}"
            );
            assert!(
                !seen.contains(method),
                "search-lane method {method} must not appear in FAST_RPC_METHODS allowlist"
            );
            assert!(
                !session_seen.contains(method),
                "search-lane method {method} must not appear in SESSION_RPC_METHODS allowlist"
            );
            assert!(
                !io_seen.contains(method),
                "search-lane method {method} must not appear in IO_RPC_METHODS allowlist"
            );
            assert_eq!(
                classify_rpc_lane(method),
                RpcLane::Search,
                "expected search-lane method {method} to classify as RpcLane::Search"
            );
        }

        assert_eq!(KNOWN_BLOCKING_RPC_METHODS.len(), 39);
        for &blocking in KNOWN_BLOCKING_RPC_METHODS {
            assert!(
                !seen.contains(blocking),
                "blocking method {blocking} must not appear in FAST_RPC_METHODS allowlist"
            );
            assert!(
                !session_seen.contains(blocking),
                "blocking method {blocking} must not appear in SESSION_RPC_METHODS allowlist"
            );
            assert!(
                !io_seen.contains(blocking),
                "blocking method {blocking} must not appear in IO_RPC_METHODS allowlist"
            );
            assert!(
                !search_seen.contains(blocking),
                "blocking method {blocking} must not appear in SEARCH_RPC_METHODS allowlist"
            );
        }
    }

    #[test]
    fn append_edit_ledger_uses_cached_flag_updated_by_save_config() {
        let (root, state) = temp_env("edit-ledger-cache");

        // Disabled by default without reading config.json.
        let disabled = state.dispatch(&req(
            "appendEditLedger",
            json!([r#"{"v":1,"id":"disabled-1"}"#]),
        ));
        assert!(disabled.ok);
        assert_eq!(disabled.result.as_ref().unwrap()["written"], false);
        assert_eq!(disabled.result.as_ref().unwrap()["reason"], "disabled");

        // Toggling general.editLedger=true via saveConfig updates the in-memory cache immediately.
        let saved_on = state.dispatch(&req(
            "saveConfig",
            json!([r#"{"general":{"editLedger":true}}"#]),
        ));
        assert!(saved_on.ok);

        // Remove config.json on disk to prove appendEditLedger does not call load_resolved_json().
        let _ = std::fs::remove_file(root.join("config.json"));
        let enabled = state.dispatch(&req(
            "appendEditLedger",
            json!([r#"{"v":1,"id":"cached-on-1"}"#]),
        ));
        assert!(enabled.ok);
        assert_eq!(enabled.result.as_ref().unwrap()["written"], true);

        // Second append reuses cached dir-ready flag and appends cleanly.
        let enabled2 = state.dispatch(&req(
            "appendEditLedger",
            json!([r#"{"v":1,"id":"cached-on-2"}"#]),
        ));
        assert!(enabled2.ok);
        assert_eq!(enabled2.result.as_ref().unwrap()["written"], true);
        let ledger_raw = std::fs::read_to_string(root.join("edit_ledger.jsonl")).unwrap();
        assert!(ledger_raw.contains("cached-on-1"));
        assert!(ledger_raw.contains("cached-on-2"));

        // Toggling general.editLedger=false via saveConfig disables appends immediately.
        let saved_off = state.dispatch(&req(
            "saveConfig",
            json!([r#"{"general":{"editLedger":false}}"#]),
        ));
        assert!(saved_off.ok);
        let disabled_again = state.dispatch(&req(
            "appendEditLedger",
            json!([r#"{"v":1,"id":"disabled-2"}"#]),
        ));
        assert!(disabled_again.ok);
        assert_eq!(disabled_again.result.as_ref().unwrap()["written"], false);

        // Initializing a fresh CoreState picks up persisted general.editLedger=true from config.json.
        std::fs::write(
            root.join("config.json"),
            r#"{"general":{"editLedger":true}}"#,
        )
        .unwrap();
        let env = RuntimeEnv {
            data_dir: root.clone(),
            instance_id: "test".to_string(),
        };
        let state2 = CoreState::new(env, None);
        let _ = std::fs::remove_file(root.join("config.json"));
        let from_init = state2.dispatch(&req(
            "appendEditLedger",
            json!([r#"{"v":1,"id":"init-on-1"}"#]),
        ));
        assert!(from_init.ok);
        assert_eq!(from_init.result.as_ref().unwrap()["written"], true);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn rpc_err_coded_attaches_structured_code_in_result() {
        let resp = rpc_err_coded(
            "req-1",
            "FILE_READ_FAILED",
            "readFileByPath failed: not found",
        );
        assert!(!resp.ok);
        assert_eq!(
            resp.error.as_deref(),
            Some("readFileByPath failed: not found")
        );
        let result = resp.result.expect("structured detail must be present");
        assert_eq!(result["code"], "FILE_READ_FAILED");
        assert_eq!(
            classify_file_io_error(
                "readFileByPath failed: Access is denied",
                "FILE_READ_FAILED"
            ),
            "FILE_PERMISSION_DENIED"
        );
        assert_eq!(
            classify_file_io_error(
                "readFileByPath failed: The system cannot find the file",
                "FILE_READ_FAILED"
            ),
            "FILE_NOT_FOUND"
        );
    }

    #[test]
    fn classify_storage_error_tags_io_variants() {
        let perm = StorageError::Io(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "access denied",
        ));
        assert_eq!(classify_storage_error(&perm), "permission_denied");
        assert!(format_save_error("saveFile failed", &perm)
            .starts_with("[permission_denied] saveFile failed:"));

        let not_found = StorageError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "missing dir",
        ));
        assert_eq!(classify_storage_error(&not_found), "not_found");

        let sharing_locked = StorageError::Io(std::io::Error::from_raw_os_error(32));
        assert_eq!(classify_storage_error(&sharing_locked), "locked");
        let lock_violation = StorageError::Io(std::io::Error::from_raw_os_error(33));
        assert_eq!(classify_storage_error(&lock_violation), "locked");
        let would_block =
            StorageError::Io(std::io::Error::new(std::io::ErrorKind::WouldBlock, "busy"));
        assert_eq!(classify_storage_error(&would_block), "locked");

        let win_disk_full = StorageError::Io(std::io::Error::from_raw_os_error(112));
        assert_eq!(classify_storage_error(&win_disk_full), "disk_full");
        let win_handle_disk_full = StorageError::Io(std::io::Error::from_raw_os_error(39));
        assert_eq!(classify_storage_error(&win_handle_disk_full), "disk_full");
        let unix_enospc = StorageError::Io(std::io::Error::from_raw_os_error(28));
        assert_eq!(classify_storage_error(&unix_enospc), "disk_full");

        let generic = StorageError::Io(std::io::Error::other("boom"));
        assert_eq!(classify_storage_error(&generic), "io");
        let watch = StorageError::Watch("watcher failed".to_string());
        assert_eq!(classify_storage_error(&watch), "io");
        let lossy = StorageError::EncodingLossy {
            encoding: "Shift_JIS".to_string(),
        };
        assert_eq!(classify_storage_error(&lossy), "encoding_lossy");
        assert!(format_save_error("saveFile failed", &lossy)
            .starts_with("[encoding_lossy] saveFile failed:"));
    }

    #[test]
    fn save_rpc_handlers_return_tagged_errors_for_readonly_and_locked_files() {
        let (root, state) = temp_env("save-err-tags");

        // Read-only target file -> [permission_denied] on Windows
        let ro_path = root.join("readonly.md");
        std::fs::write(&ro_path, "initial").expect("seed readonly file");
        let mut perms = std::fs::metadata(&ro_path).expect("meta").permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(&ro_path, perms).expect("set readonly");

        let res_ro_plain = state.dispatch(&req(
            "saveFile",
            json!([ro_path.to_string_lossy(), "updated", "UTF-8"]),
        ));
        let res_ro_checked = state.dispatch(&req(
            "saveFileChecked",
            json!([ro_path.to_string_lossy(), "updated", "UTF-8", ""]),
        ));
        // Restore writable bit before assertions so cleanup always succeeds
        if let Ok(meta) = std::fs::metadata(&ro_path) {
            let mut p = meta.permissions();
            #[allow(clippy::permissions_set_readonly_false)]
            p.set_readonly(false);
            let _ = std::fs::set_permissions(&ro_path, p);
        }
        assert!(!res_ro_plain.ok, "saveFile to read-only file must fail");
        let ro_plain_err = res_ro_plain.error.unwrap_or_default();
        assert!(
            ro_plain_err.starts_with("[permission_denied] saveFile failed:"),
            "expected [permission_denied] tag on saveFile, got: {ro_plain_err}"
        );
        assert!(
            !res_ro_checked.ok,
            "saveFileChecked to read-only file must fail"
        );
        let ro_checked_err = res_ro_checked.error.unwrap_or_default();
        assert!(
            ro_checked_err.starts_with("[permission_denied] saveFileChecked write failed:"),
            "expected [permission_denied] tag on saveFileChecked, got: {ro_checked_err}"
        );

        // Exclusively locked and read-shared locked files on Windows -> [locked]
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            for (name, share_mode) in [
                ("locked_exclusive.md", 0u32),
                ("locked_read_shared.md", 1u32),
            ] {
                let locked_path = root.join(name);
                std::fs::write(&locked_path, "initial").expect("seed locked file");
                let _guard = std::fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .share_mode(share_mode)
                    .open(&locked_path)
                    .expect("open locked file");
                let res_locked = state.dispatch(&req(
                    "saveFileChecked",
                    json!([locked_path.to_string_lossy(), "updated", "UTF-8", ""]),
                ));
                assert!(!res_locked.ok, "write to locked file ({name}) must fail");
                let locked_err = res_locked.error.unwrap_or_default();
                assert!(
                    locked_err.starts_with("[locked] saveFileChecked write failed:")
                        || locked_err
                            .starts_with("[permission_denied] saveFileChecked write failed:"),
                    "expected [locked] or [permission_denied] tag for {name}, got: {locked_err}"
                );
            }
        }

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn resolve_dropped_file_in_dirs_rejects_traversal_absolute_and_unc_dirs() {
        let (root, _) = temp_env("dropped-hardening");
        let allowed_dir = root.join("allowed");
        std::fs::create_dir_all(&allowed_dir).expect("mkdir allowed");
        let valid_file = allowed_dir.join("note.md");
        std::fs::write(&valid_file, "hello").expect("write valid file");
        let outside_file = root.join("outside-drop-canary.txt");
        std::fs::write(&outside_file, "outside").expect("write outside file");

        let allowed_str = allowed_dir.to_string_lossy().into_owned();
        assert_eq!(
            resolve_dropped_file_in_dirs("note.md", 0, &allowed_str),
            valid_file.to_string_lossy()
        );
        assert!(resolve_dropped_file_in_dirs("../outside.txt", 0, &allowed_str).is_empty());
        assert!(
            resolve_dropped_file_in_dirs("../outside-drop-canary.txt", 0, &allowed_str).is_empty()
        );
        assert!(
            resolve_dropped_file_in_dirs(r"..\outside-drop-canary.txt", 0, &allowed_str).is_empty()
        );
        assert!(
            resolve_dropped_file_in_dirs(&outside_file.to_string_lossy(), 0, &allowed_str,)
                .is_empty()
        );
        assert!(resolve_dropped_file_in_dirs(r"C:\outside.txt", 0, &allowed_str).is_empty());
        assert!(resolve_dropped_file_in_dirs("/etc/passwd", 0, &allowed_str).is_empty());
        assert!(resolve_dropped_file_in_dirs("note.md:stream", 0, &allowed_str).is_empty());
        assert!(resolve_dropped_file_in_dirs("..", 0, &allowed_str).is_empty());
        assert!(resolve_dropped_file_in_dirs(".", 0, &allowed_str).is_empty());
        assert!(resolve_dropped_file_in_dirs("note.md", 0, r"\\127.0.0.1\share\marker").is_empty());

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn filesystem_rpc_handlers_reject_unc_device_and_ads_paths() {
        let (root, state) = temp_env("rpc-path-validation");
        let bad_paths = [
            r"\\127.0.0.1\share\marker",
            r"\\?\C:\note.md",
            r"C:\notes\doc.md:stream",
        ];

        for bad in bad_paths {
            let cases: [(&str, Value); 16] = [
                ("scanFolderFiles", json!([bad])),
                ("saveFile", json!([bad, "body", "UTF-8"])),
                ("saveFileChecked", json!([bad, "body", "UTF-8", ""])),
                ("saveFileCheckedAsync", json!([bad, "body", "UTF-8", ""])),
                (
                    "createNoteInFolder",
                    json!(["body", "UTF-8", "note.md", bad]),
                ),
                ("resolveDroppedFile", json!(["note.md", 0, 0, bad])),
                ("watchActiveFile", json!([bad])),
                ("searchScraps", json!(["query", 10, "", [bad]])),
                ("scrapFilterOptions", json!([[bad]])),
                ("printSavePdf", json!([{}, bad])),
                ("validateWhisperModelFile", json!([bad])),
                ("transcribeVoiceCache", json!([bad, "{}"])),
                ("retryVoiceCacheAsync", json!(["req-1", bad, "{}"])),
                ("keepVoiceCache", json!([bad])),
                ("discardVoiceCache", json!([bad])),
                ("ptyDetectGate", json!([bad])),
            ];
            for (method, params) in cases {
                let resp = state.dispatch(&req(method, params));
                assert!(
                    !resp.ok,
                    "expected {method} to reject invalid path {bad:?}, got ok: {:?}",
                    resp.result
                );
            }
        }

        // Voice cache RPC handlers also reject valid local paths outside voice-cache.
        let outside = root.join("outside.wav");
        std::fs::write(&outside, b"outside").expect("write outside");
        let outside_str = outside.to_string_lossy().into_owned();
        for (method, params) in [
            ("transcribeVoiceCache", json!([&outside_str, "{}"])),
            ("retryVoiceCacheAsync", json!(["req-2", &outside_str, "{}"])),
            ("keepVoiceCache", json!([&outside_str])),
            ("discardVoiceCache", json!([&outside_str])),
        ] {
            let resp = state.dispatch(&req(method, params));
            assert!(
                !resp.ok,
                "expected {method} to reject out-of-cache path, got ok: {:?}",
                resp.result
            );
        }
        assert!(outside.exists());
        assert!(!outside.with_extension("kept").exists());

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn keep_voice_cache_returns_rel_path_and_file_url_for_note_dir_and_cache_fallback() {
        use base64::Engine as _;
        let (root, state) = temp_env("keep-voice-cache-contract");
        let note_dir = root.join("notes");
        std::fs::create_dir_all(&note_dir).expect("create note dir");
        let note_file = note_dir.join("meeting.md");
        std::fs::write(&note_file, "hello").expect("write note");
        state.set_active_note_dir_from_file(&note_file);

        let wav = speech::encode_wav_pcm16(&[1, 2, 3, 4], 16_000, 1);
        let b64 = base64::engine::general_purpose::STANDARD.encode(&wav);
        let cached =
            speech::save_audio_to_cache(&state.env.data_dir, &b64, "audio/wav").expect("save");
        let cached_str = cached.to_string_lossy().into_owned();

        // 1. Without noteDir: marks .kept and returns { relPath: "", fileUrl: "file://..." }.
        let kept_resp = state.dispatch(&req("keepVoiceCache", json!([&cached_str, ""])));
        assert!(
            kept_resp.ok,
            "keepVoiceCache without noteDir failed: {:?}",
            kept_resp.error
        );
        let kept_val = kept_resp.result.expect("result");
        assert_eq!(kept_val["relPath"], json!(""));
        assert!(
            kept_val["fileUrl"]
                .as_str()
                .unwrap_or("")
                .starts_with("file://"),
            "expected fileUrl, got {kept_val:?}"
        );
        assert!(cached.with_extension("kept").is_file());

        // 2. With authorized noteDir: copies into noteDir/assets and returns { relPath, fileUrl }.
        let note_dir_str = note_dir.to_string_lossy().into_owned();
        let copy_resp = state.dispatch(&req("keepVoiceCache", json!([&cached_str, &note_dir_str])));
        assert!(
            copy_resp.ok,
            "keepVoiceCache with noteDir failed: {:?}",
            copy_resp.error
        );
        let copy_val = copy_resp.result.expect("result");
        let rel_path = copy_val["relPath"].as_str().unwrap_or("");
        assert!(rel_path.starts_with("./assets/"), "relPath={rel_path}");
        assert!(
            copy_val["fileUrl"]
                .as_str()
                .unwrap_or("")
                .starts_with("file://"),
            "copy_val={copy_val:?}"
        );
        assert!(note_dir.join(rel_path.trim_start_matches("./")).is_file());

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn pty_detect_gate_rejects_unc_and_device_paths_and_allows_local_and_empty_dirs() {
        let (root, state) = temp_env("pty-detect-gate-validation");
        for bad in [
            r"\\127.0.0.1\share",
            "//127.0.0.1/share",
            r"\\?\C:\test",
            r"C:\project:stream",
            "C:\\project\0bad",
        ] {
            let resp = state.dispatch(&req("ptyDetectGate", json!([bad])));
            assert!(
                !resp.ok,
                "expected ptyDetectGate to reject invalid path {bad:?}, got ok: {:?}",
                resp.result
            );
        }

        for empty in ["", "   "] {
            let resp = state.dispatch(&req("ptyDetectGate", json!([empty])));
            assert!(
                resp.ok,
                "expected ptyDetectGate to allow empty dir {empty:?}, got err: {:?}",
                resp.error
            );
            assert_eq!(resp.result, Some(json!("")));
        }

        let proj_dir = root.join("rust_proj");
        std::fs::create_dir_all(&proj_dir).expect("mkdir rust_proj");
        std::fs::write(proj_dir.join("Cargo.toml"), "[package]").expect("write Cargo.toml");
        let resp = state.dispatch(&req("ptyDetectGate", json!([proj_dir.to_string_lossy()])));
        assert!(
            resp.ok,
            "expected local project dir to succeed: {:?}",
            resp.error
        );
        assert_eq!(resp.result, Some(json!("cargo test")));

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn save_image_drawing_uses_originating_note_dir_after_active_note_switch() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-rpc-image-draw-origin-{nanos}"));
        let data_dir = root.join("app_data");
        std::fs::create_dir_all(&data_dir).expect("mkdir app_data");
        let state = CoreState::new(
            RuntimeEnv {
                data_dir,
                instance_id: "test".to_string(),
            },
            None,
        );
        let note_a_dir = root.join("note_a");
        let note_b_dir = root.join("note_b");
        std::fs::create_dir_all(note_a_dir.join("assets")).expect("mkdir note_a/assets");
        std::fs::create_dir_all(&note_b_dir).expect("mkdir note_b");

        let note_a_file = note_a_dir.join("a.md");
        let note_b_file = note_b_dir.join("b.md");
        std::fs::write(&note_a_file, "![img](assets/diagram.png)").expect("write a.md");
        std::fs::write(&note_b_file, "# Note B").expect("write b.md");
        let img_a = note_a_dir.join("assets").join("diagram.png");
        std::fs::write(&img_a, b"PNGDATA").expect("write diagram.png");

        // Open note_a first, then switch active_note_dir to note_b before delayed save arrives.
        state.set_active_note_dir_from_file(&note_a_file);
        state.set_active_note_dir_from_file(&note_b_file);
        assert_eq!(
            state.active_note_dir().as_deref(),
            Some(note_b_dir.as_path())
        );

        let payload = r##"{"version":1,"width":200,"height":100,"shapes":[{"id":"s1","type":"rect","x":1,"y":2,"w":30,"h":20,"stroke":"#ef4444","fill":"transparent","strokeWidth":4}]}"##;
        let resp = state.dispatch(&req(
            "saveImageDrawing",
            json!(["assets/diagram.png", payload, note_a_dir.to_string_lossy()]),
        ));
        assert!(
            resp.ok,
            "expected saveImageDrawing with originating noteDir to succeed: {:?}",
            resp.error
        );
        assert_eq!(resp.result, Some(json!(true)));

        let sidecar = note_a_dir.join("assets").join("diagram.png.draw.json");
        assert!(sidecar.exists(), "sidecar must be written under note_a");
        assert_eq!(
            std::fs::read_to_string(&sidecar).expect("read sidecar"),
            payload
        );

        // Load with originating noteDir also succeeds while active_note_dir is note_b.
        let load_resp = state.dispatch(&req(
            "loadImageDrawing",
            json!(["assets/diagram.png", note_a_dir.to_string_lossy()]),
        ));
        assert!(
            load_resp.ok,
            "loadImageDrawing should succeed: {:?}",
            load_resp.error
        );
        assert_eq!(load_resp.result, Some(json!(payload)));

        // Clearing active_note_dir (e.g. switching to an untitled tab) still allows delayed flushes
        // for previously opened tabs in the current session.
        state.clear_active_note_dir();
        assert_eq!(state.active_note_dir(), None);
        let delayed_resp = state.dispatch(&req(
            "saveImageDrawing",
            json!(["assets/diagram.png", payload, note_a_dir.to_string_lossy()]),
        ));
        assert!(
            delayed_resp.ok,
            "expected saveImageDrawing to succeed after clear_active_note_dir: {:?}",
            delayed_resp.error
        );

        // Unsafe noteDir values (UNC, device path, parent traversal) are rejected.
        for bad_dir in [r"\\127.0.0.1\share", r"\\?\C:\temp", "../outside"] {
            let bad_resp = state.dispatch(&req(
                "saveImageDrawing",
                json!(["assets/diagram.png", payload, bad_dir]),
            ));
            assert!(
                !bad_resp.ok,
                "expected unsafe noteDir {bad_dir:?} to be rejected"
            );
        }

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn image_drawing_rejects_unopened_outside_note_dir_and_symlinks() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-rpc-image-draw-confine-{nanos}"));
        let data_dir = root.join("app_data");
        std::fs::create_dir_all(&data_dir).expect("mkdir app_data");
        let state = CoreState::new(
            RuntimeEnv {
                data_dir,
                instance_id: "test".to_string(),
            },
            None,
        );
        let active_dir = root.join("active_note");
        let outside_dir = root.join("outside_dir");
        std::fs::create_dir_all(&active_dir).expect("mkdir active_note");
        std::fs::create_dir_all(&outside_dir).expect("mkdir outside_dir");

        let active_note = active_dir.join("note.md");
        std::fs::write(&active_note, "# Active").expect("write active note");
        state.set_active_note_dir_from_file(&active_note);

        let canary_img = outside_dir.join("canary.png");
        std::fs::write(&canary_img, b"PNGDATA").expect("write canary.png");
        let canary_sidecar = outside_dir.join("canary.png.draw.json");
        let payload = r#"{"version":1,"shapes":[]}"#;

        // Unopened outside_dir must be rejected for saveImageDrawing (write).
        let write_resp = state.dispatch(&req(
            "saveImageDrawing",
            json!(["canary.png", payload, outside_dir.to_string_lossy()]),
        ));
        assert!(
            !write_resp.ok,
            "untrusted noteDir must be rejected for saveImageDrawing"
        );
        assert!(
            !canary_sidecar.exists(),
            "sidecar must not be created in untrusted noteDir"
        );

        // Pre-existing sidecar in outside_dir must not be readable or deletable.
        let existing_payload = r#"{"version":1,"shapes":[{"id":"secret"}]}"#;
        std::fs::write(&canary_sidecar, existing_payload).expect("write existing sidecar");

        let load_resp = state.dispatch(&req(
            "loadImageDrawing",
            json!(["canary.png", outside_dir.to_string_lossy()]),
        ));
        assert!(
            !load_resp.ok,
            "untrusted noteDir must be rejected for loadImageDrawing"
        );

        let delete_resp = state.dispatch(&req(
            "saveImageDrawing",
            json!(["canary.png", "", outside_dir.to_string_lossy()]),
        ));
        assert!(
            !delete_resp.ok,
            "untrusted noteDir must be rejected for delete via saveImageDrawing"
        );
        assert_eq!(
            std::fs::read_to_string(&canary_sidecar).expect("read canary sidecar"),
            existing_payload,
            "sidecar in untrusted noteDir must remain untouched"
        );

        // Symlink inside authorized active_dir pointing to outside_dir must also be rejected.
        fn create_dir_symlink(target: &Path, link: &Path) -> std::io::Result<()> {
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(target, link)
            }
            #[cfg(windows)]
            {
                std::os::windows::fs::symlink_dir(target, link)
            }
        }

        let escape_link = active_dir.join("escape_link");
        match create_dir_symlink(&outside_dir, &escape_link) {
            Ok(()) => {
                let sym_write = state.dispatch(&req(
                    "saveImageDrawing",
                    json!(["canary.png", payload, escape_link.to_string_lossy()]),
                ));
                assert!(
                    !sym_write.ok,
                    "symlinked noteDir pointing outside allowed roots must be rejected"
                );
                let sym_load = state.dispatch(&req(
                    "loadImageDrawing",
                    json!(["canary.png", escape_link.to_string_lossy()]),
                ));
                assert!(
                    !sym_load.ok,
                    "symlinked noteDir pointing outside allowed roots must be rejected for load"
                );
                assert_eq!(
                    std::fs::read_to_string(&canary_sidecar).expect("read canary sidecar"),
                    existing_payload
                );
            }
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                // Skip on unprivileged Windows environments without Developer Mode.
            }
            Err(e) => panic!("failed to create dir symlink for test: {e}"),
        }

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn restored_session_tabs_authorize_drawing_note_dirs() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-rpc-image-draw-session-{nanos}"));
        let data_dir = root.join("app_data");
        std::fs::create_dir_all(&data_dir).expect("mkdir app_data");
        let env = RuntimeEnv {
            data_dir: data_dir.clone(),
            instance_id: "test".to_string(),
        };
        let tab_a_dir = root.join("tab_a");
        std::fs::create_dir_all(&tab_a_dir).expect("mkdir tab_a");
        let tab_a_file = tab_a_dir.join("restored.md");
        std::fs::write(&tab_a_file, "![img](pic.png)").expect("write restored.md");
        let tab_a_img = tab_a_dir.join("pic.png");
        std::fs::write(&tab_a_img, b"PNGDATA").expect("write pic.png");

        let session_path = data_dir.join("session.json");
        std::fs::write(
            &session_path,
            json!({
                "version": 2,
                "tabs": [
                    { "id": "t1", "path": tab_a_file.to_string_lossy() }
                ]
            })
            .to_string(),
        )
        .expect("write session.json");

        // Create a fresh CoreState as if restarting the app with session.json on disk.
        let restarted = CoreState::new(env, None);
        let payload = r#"{"version":1,"shapes":[]}"#;
        let save_resp = restarted.dispatch(&req(
            "saveImageDrawing",
            json!(["pic.png", payload, tab_a_dir.to_string_lossy()]),
        ));
        assert!(
            save_resp.ok,
            "expected restored session tab noteDir to be authorized: {:?}",
            save_resp.error
        );
        assert!(tab_a_dir.join("pic.png.draw.json").exists());

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn resolve_dropped_file_paths_validates_local_files_and_filters_unsafe_paths() {
        let root = std::env::temp_dir().join(format!(
            "syki-drop-paths-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("time")
                .as_nanos()
        ));
        let outside = root.join("outside");
        std::fs::create_dir_all(&outside).expect("mkdir outside");
        let file_path = outside.join("external.txt");
        std::fs::write(&file_path, "hello").expect("write external.txt");

        let state = CoreState::new(
            RuntimeEnv {
                data_dir: root.clone(),
                instance_id: "test".to_string(),
            },
            None,
        );
        let resp = state.dispatch(&req(
            "resolveDroppedFilePaths",
            json!([[
                file_path.to_string_lossy(),
                outside.join("missing.txt").to_string_lossy(),
                outside.to_string_lossy(),
                r"\\127.0.0.1\share\evil.txt",
                r"C:\outside.txt:stream",
                ""
            ]]),
        ));
        assert!(resp.ok, "resolveDroppedFilePaths failed: {:?}", resp.error);
        assert_eq!(
            resp.result,
            Some(json!([file_path.to_string_lossy(), "", "", "", "", ""]))
        );

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn dev_mode_hash_change_strips_and_persists_high_risk_revocations() {
        let (root, state) = temp_env("dev-mode-revoke-persist");
        let demo_dir = root.join("plugins").join("demo");
        std::fs::create_dir_all(&demo_dir).unwrap();
        let v1_src = b"export default { id: 'demo', apiVersion: 1, permissions: ['llm', 'pty', 'shell:git'], init() {} };";
        let v2_src = b"export default { id: 'demo', apiVersion: 1, permissions: ['llm', 'pty', 'shell:git'], init() { /* edited */ } };";
        std::fs::write(demo_dir.join("plugin.js"), v1_src).unwrap();

        let h1 = PolicyDecisionEngine::sha256_plugin_dir(&demo_dir).unwrap();
        assert!(
            state
                .dispatch(&req(
                    "approvePlugin",
                    json!(["demo", h1, ["llm", "pty", "shell:git"]])
                ))
                .ok
        );
        assert_eq!(
            state
                .dispatch(&req("setPluginDevMode", json!(["demo", true])))
                .result
                .unwrap(),
            true
        );

        let roots = crate::ext_store::ExtRoots::new(None, root.clone(), false);
        let unmodified = roots
            .list_plugins()
            .into_iter()
            .find(|p| p["id"] == "demo")
            .expect("demo plugin listed");
        assert_eq!(
            unmodified["grantedPermissions"],
            json!(["llm", "pty", "shell:git"])
        );

        // Modify plugin.js under dev mode: even before reload/load evaluation, list_plugins strips high-risk permissions.
        std::fs::write(demo_dir.join("plugin.js"), v2_src).unwrap();
        let h2 = PolicyDecisionEngine::sha256_plugin_dir(&demo_dir).unwrap();
        let modified_before_eval = roots
            .list_plugins()
            .into_iter()
            .find(|p| p["id"] == "demo")
            .expect("demo plugin listed");
        assert_eq!(modified_before_eval["grantedPermissions"], json!(["llm"]));

        // Reload evaluation allows dev mode and persists stripped permissions to trust-registry.json.
        let reload_decision = state.evaluate_plugin_reload_policy("demo", &demo_dir);
        assert_eq!(reload_decision.verdict, PolicyVerdict::Allow);
        assert_eq!(reload_decision.rule_id, "plugin.reload.dev_mode_allowed");

        let persisted_after_reload: TrustRegistry = serde_json::from_str(
            &std::fs::read_to_string(root.join("trust-registry.json")).unwrap(),
        )
        .unwrap();
        let reload_perms = persisted_after_reload.granted_permissions_for_hash("demo", &h2);
        assert!(!reload_perms
            .iter()
            .any(|p| p == "pty" || p.starts_with("shell:")));
        assert_eq!(reload_perms, vec!["llm".to_string()]);
        // Reverting to original hash still keeps high-risk permissions revoked until explicit re-approval.
        assert_eq!(
            persisted_after_reload.granted_permissions_for_hash("demo", &h1),
            vec!["llm".to_string()]
        );

        // Re-approve at h2 with high-risk permissions, edit again, and verify evaluatePluginLoad also persists revocation.
        assert!(
            state
                .dispatch(&req(
                    "approvePlugin",
                    json!(["demo", h2, ["llm", "pty", "shell:git"]])
                ))
                .ok
        );
        std::fs::write(demo_dir.join("plugin.js"), v1_src).unwrap();
        let load_resp = state
            .dispatch(&req("evaluatePluginLoad", json!(["demo"])))
            .result
            .unwrap();
        assert_eq!(load_resp["allowed"], true);
        assert_eq!(load_resp["ruleId"], "plugin.load.dev_mode_hash_changed");
        assert_eq!(load_resp["grantedPermissions"], json!(["llm"]));

        let persisted_after_load: TrustRegistry = serde_json::from_str(
            &std::fs::read_to_string(root.join("trust-registry.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            persisted_after_load.granted_permissions_for_hash("demo", &h1),
            vec!["llm".to_string()]
        );
        assert_eq!(
            persisted_after_load.granted_permissions_for_hash("demo", &h2),
            vec!["llm".to_string()]
        );

        let listed_after_load = roots
            .list_plugins()
            .into_iter()
            .find(|p| p["id"] == "demo")
            .expect("demo plugin listed");
        assert_eq!(listed_after_load["grantedPermissions"], json!(["llm"]));

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn get_speech_status_rpc_rejects_unsafe_custom_model_paths_and_allows_local_file() {
        let (root, state) = temp_env("rpc-speech-status-custom-path");
        let invalid_paths = [
            "",
            "   ",
            r"\\127.0.0.1\share\model.gguf",
            "//127.0.0.1/share/model.gguf",
            r"\\.\pipe\x",
            r"\\?\C:\model.gguf",
            r"\??\C:\x",
            "C:\\m.gguf\0bad",
            r"C:\m.gguf:stream",
        ];

        for bad in invalid_paths {
            let voice_cfg = json!({
                "whisper": {
                    "model": "custom-path",
                    "modelPath": bad,
                }
            })
            .to_string();
            let resp = state.dispatch(&req("getSpeechStatus", json!([voice_cfg])));
            assert!(
                resp.ok,
                "expected getSpeechStatus to succeed safely for {bad:?}, got err: {:?}",
                resp.error
            );
            let result = resp.result.expect("getSpeechStatus result");
            assert_eq!(
                result.pointer("/local/modelInstalled"),
                Some(&json!(false)),
                "expected modelInstalled=false for invalid path {bad:?}"
            );
            assert_eq!(
                result["available"],
                json!(false),
                "expected available=false for invalid path {bad:?}"
            );
        }

        let local_model = root.join("local-custom.gguf");
        std::fs::write(&local_model, [0u8; 2048]).expect("write local custom model");
        let valid_cfg = json!({
            "whisper": {
                "model": "custom-path",
                "modelPath": local_model.to_string_lossy(),
            }
        })
        .to_string();
        let resp = state.dispatch(&req("getSpeechStatus", json!([valid_cfg])));
        assert!(resp.ok, "getSpeechStatus failed: {:?}", resp.error);
        let result = resp.result.expect("getSpeechStatus result");
        assert_eq!(
            result.pointer("/local/modelInstalled"),
            Some(&json!(true)),
            "expected modelInstalled=true for existing local model file"
        );

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn save_file_checked_reuses_and_refreshes_disk_sig_cache() {
        let (root, state) = temp_env("save-file-checked-cache-reuse");
        let note_path = root.join("cached_note.md");
        let path_str = note_path.to_string_lossy().to_string();

        // 1. Initial save of a new file refreshes disk_sig_cache with 0 disk_sig_reads.
        let res1 = state.dispatch(&req(
            "saveFileChecked",
            json!([&path_str, "# Rev 1\nbody", "UTF-8", ""]),
        ));
        assert!(res1.ok, "initial save failed: {:?}", res1.error);
        let r1 = res1.result.unwrap();
        assert_eq!(r1["success"], json!(true));
        let sig1 = r1["sig"].as_str().unwrap().to_string();
        assert_eq!(
            state
                .disk_sig_reads
                .load(std::sync::atomic::Ordering::Relaxed),
            0
        );

        // 2. Follow-up checkFilesDiskSig hits the cache populated by saveFileChecked.
        let check1 = state.dispatch(&req("checkFilesDiskSig", json!([[&path_str]])));
        assert!(check1.ok);
        assert_eq!(check1.result.unwrap()[0]["sig"], json!(&sig1));
        assert_eq!(
            state
                .disk_sig_reads
                .load(std::sync::atomic::Ordering::Relaxed),
            0,
            "checkFilesDiskSig after saveFileChecked must hit disk_sig_cache"
        );

        // 3. Repeated checked saves (both sync and async) incur 0 disk_sig_reads.
        let res2 = state.dispatch(&req(
            "saveFileChecked",
            json!([&path_str, "# Rev 2\nupdated body", "UTF-8", &sig1]),
        ));
        assert!(res2.ok, "rev2 save failed: {:?}", res2.error);
        let r2 = res2.result.unwrap();
        assert_eq!(r2["success"], json!(true));
        assert_eq!(r2["conflict"], json!(false));
        let sig2 = r2["sig"].as_str().unwrap().to_string();

        let res3 = state.dispatch(&req(
            "saveFileCheckedAsync",
            json!([&path_str, "# Rev 3\nmore text here", "UTF-8", &sig2]),
        ));
        assert!(res3.ok, "rev3 save failed: {:?}", res3.error);
        let r3 = res3.result.unwrap();
        assert_eq!(r3["success"], json!(true));
        assert_eq!(r3["conflict"], json!(false));
        let sig3 = r3["sig"].as_str().unwrap().to_string();

        assert_eq!(
            state
                .disk_sig_reads
                .load(std::sync::atomic::Ordering::Relaxed),
            0,
            "repeated checked saves must hit disk_sig_cache with 0 disk reads"
        );

        // 4. External edit changes FileStamp -> conflict detected, 1 disk read, cache updated.
        let external_text = "# External edit\nwritten outside syki with different length!\n";
        std::fs::write(&note_path, external_text.as_bytes()).expect("external write");
        let conflict_res = state.dispatch(&req(
            "saveFileChecked",
            json!([&path_str, "# Rev 4\nmy local edit", "UTF-8", &sig3]),
        ));
        assert!(conflict_res.ok);
        let cr = conflict_res.result.unwrap();
        assert_eq!(cr["success"], json!(false));
        assert_eq!(cr["conflict"], json!(true));
        let external_sig = cr["sig"].as_str().unwrap().to_string();
        assert_eq!(external_sig, cyrb53_utf16_sig(external_text));
        assert_eq!(
            state
                .disk_sig_reads
                .load(std::sync::atomic::Ordering::Relaxed),
            1
        );

        // 5. Retrying with the new external_sig hits cache populated during conflict check (0 extra reads).
        let res4 = state.dispatch(&req(
            "saveFileChecked",
            json!([&path_str, "# Rev 4\nresolved", "UTF-8", &external_sig]),
        ));
        assert!(res4.ok);
        assert_eq!(res4.result.unwrap()["success"], json!(true));
        assert_eq!(
            state
                .disk_sig_reads
                .load(std::sync::atomic::Ordering::Relaxed),
            1
        );

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn save_file_checked_supports_legacy_sha256_expect_sig() {
        let (root, state) = temp_env("save-file-checked-legacy-sha256");
        let note_path = root.join("legacy.md");
        let initial = "# Legacy note\ninitial content\n";
        std::fs::write(&note_path, initial.as_bytes()).expect("write initial");
        let path_str = note_path.to_string_lossy().to_string();
        let sha1 = TextSignature::from_bytes(initial.as_bytes()).sha256_hex;
        assert_eq!(sha1.len(), 64);

        // 1. Cold cache + legacy 64-hex SHA-256 expectSig succeeds with 1 read.
        let next1 = "# Legacy note\nupdated via sha256 on cold cache\n";
        let res1 = state.dispatch(&req(
            "saveFileChecked",
            json!([&path_str, next1, "UTF-8", &sha1]),
        ));
        assert!(res1.ok, "cold legacy sha256 save failed: {:?}", res1.error);
        let r1 = res1.result.unwrap();
        assert_eq!(r1["success"], json!(true));
        assert_eq!(r1["conflict"], json!(false));
        assert_eq!(
            state
                .disk_sig_reads
                .load(std::sync::atomic::Ordering::Relaxed),
            1
        );

        // 2. Warm cache (already populated by save above) + legacy 64-hex SHA-256 still matches.
        let sha2 = TextSignature::from_bytes(next1.as_bytes()).sha256_hex;
        let next2 = "# Legacy note\nupdated via sha256 on warm cache\n";
        let res2 = state.dispatch(&req(
            "saveFileChecked",
            json!([&path_str, next2, "UTF-8", &sha2]),
        ));
        assert!(res2.ok, "warm legacy sha256 save failed: {:?}", res2.error);
        let r2 = res2.result.unwrap();
        assert_eq!(r2["success"], json!(true));
        assert_eq!(r2["conflict"], json!(false));

        // 3. Mismatched 64-hex SHA-256 reports conflict with cyrb53 sig.
        let wrong_sha = "0".repeat(64);
        let res3 = state.dispatch(&req(
            "saveFileChecked",
            json!([&path_str, "should conflict", "UTF-8", &wrong_sha]),
        ));
        assert!(res3.ok);
        let r3 = res3.result.unwrap();
        assert_eq!(r3["success"], json!(false));
        assert_eq!(r3["conflict"], json!(true));
        assert_eq!(r3["sig"], json!(cyrb53_utf16_sig(next2)));

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn save_file_checked_handles_shift_jis_lossless_and_lossy_writes() {
        let (root, state) = temp_env("save-file-checked-shift-jis");
        let note_path = root.join("sjis_note.md");
        let path_str = note_path.to_string_lossy().to_string();

        // 1. Lossless Shift_JIS write caches signature -> 0 reads on follow-up check & save.
        let sjis_ok = "日本語のメモ\r\n2行目";
        let res1 = state.dispatch(&req(
            "saveFileChecked",
            json!([&path_str, sjis_ok, "Shift_JIS", ""]),
        ));
        assert!(res1.ok, "lossless Shift_JIS save failed: {:?}", res1.error);
        let sig1 = res1.result.unwrap()["sig"].as_str().unwrap().to_string();
        assert_eq!(sig1, cyrb53_utf16_sig(sjis_ok));

        let check1 = state.dispatch(&req("checkFilesDiskSig", json!([[&path_str]])));
        assert!(check1.ok);
        assert_eq!(check1.result.unwrap()[0]["sig"], json!(&sig1));
        assert_eq!(
            state
                .disk_sig_reads
                .load(std::sync::atomic::Ordering::Relaxed),
            0,
            "lossless Shift_JIS write must populate disk_sig_cache"
        );

        let sjis_ok2 = "日本語のメモ更新\r\n3行目";
        let res2 = state.dispatch(&req(
            "saveFileChecked",
            json!([&path_str, sjis_ok2, "Shift_JIS", &sig1]),
        ));
        assert!(res2.ok);
        let r2 = res2.result.unwrap();
        assert_eq!(r2["success"], json!(true));
        let sig2 = r2["sig"].as_str().unwrap().to_string();
        assert_eq!(
            state
                .disk_sig_reads
                .load(std::sync::atomic::Ordering::Relaxed),
            0
        );

        // 2. Lossy Shift_JIS write (emoji unmappable in Shift_JIS) must be refused with
        // [encoding_lossy] and FILE_ENCODING_LOSSY without touching disk or disk_sig_cache.
        let bytes_before_lossy = std::fs::read(&note_path).expect("read prior sjis bytes");
        let sjis_lossy = "日本語 😀 テスト";
        let res3 = state.dispatch(&req(
            "saveFileChecked",
            json!([&path_str, sjis_lossy, "Shift_JIS", &sig2]),
        ));
        assert!(!res3.ok, "lossy Shift_JIS save must be rejected");
        let err_msg = res3.error.as_deref().unwrap_or("");
        assert!(
            err_msg.starts_with("[encoding_lossy] saveFileChecked write failed:"),
            "expected [encoding_lossy] tag, got: {err_msg}"
        );
        let detail = res3.result.expect("coded error detail must be present");
        assert_eq!(detail["code"], json!("FILE_ENCODING_LOSSY"));
        assert_eq!(
            std::fs::read(&note_path).expect("read after rejected lossy save"),
            bytes_before_lossy,
            "rejected lossy Shift_JIS save must leave prior file bytes intact"
        );
        assert_eq!(
            state
                .disk_sig_reads
                .load(std::sync::atomic::Ordering::Relaxed),
            0
        );

        let check2 = state.dispatch(&req("checkFilesDiskSig", json!([[&path_str]])));
        assert!(check2.ok);
        assert_eq!(
            check2.result.unwrap()[0]["sig"],
            json!(&sig2),
            "checkFilesDiskSig must still match prior signature after refused lossy write"
        );
        assert_eq!(
            state
                .disk_sig_reads
                .load(std::sync::atomic::Ordering::Relaxed),
            0,
            "refused lossy write must leave valid disk_sig_cache entry intact"
        );

        // 3. Upgrading to UTF-8 succeeds losslessly and keeps disk_sig_cache in sync.
        let res4 = state.dispatch(&req(
            "saveFileChecked",
            json!([&path_str, sjis_lossy, "UTF-8", &sig2]),
        ));
        assert!(res4.ok, "UTF-8 upgrade save must succeed: {:?}", res4.error);
        let sig4 = res4.result.unwrap()["sig"].as_str().unwrap().to_string();
        assert_eq!(sig4, cyrb53_utf16_sig(sjis_lossy));

        let check3 = state.dispatch(&req("checkFilesDiskSig", json!([[&path_str]])));
        assert!(check3.ok);
        assert_eq!(check3.result.unwrap()[0]["sig"], json!(&sig4));
        assert_eq!(
            state
                .disk_sig_reads
                .load(std::sync::atomic::Ordering::Relaxed),
            0
        );

        // 4. UTF-16LE and UTF-16BE saves preserve BOM/encoding and match checkFilesDiskSig.
        for (enc, bom) in [
            ("UTF-16LE", [0xFFu8, 0xFEu8]),
            ("UTF-16BE", [0xFEu8, 0xFFu8]),
        ] {
            let u16_path = root.join(format!("{enc}.md"));
            let u16_str = u16_path.to_string_lossy().to_string();
            let body = "UTF-16 保存テスト 😀\r\n2行目";
            let saved = state.dispatch(&req("saveFileChecked", json!([&u16_str, body, enc, ""])));
            assert!(saved.ok, "{enc} save failed: {:?}", saved.error);
            let saved_sig = saved.result.unwrap()["sig"].as_str().unwrap().to_string();
            assert_eq!(saved_sig, cyrb53_utf16_sig(body));
            let raw = std::fs::read(&u16_path).expect("read saved utf16");
            assert!(raw.starts_with(&bom), "{enc} file must preserve BOM");

            let chk = state.dispatch(&req("checkFilesDiskSig", json!([[&u16_str]])));
            assert!(chk.ok);
            assert_eq!(chk.result.unwrap()[0]["sig"], json!(&saved_sig));
        }

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    #[ignore]
    fn bench_save_file_checked_async_1mb_note() {
        let (root, state) = temp_env("bench-save-1mb");
        let note_path = root.join("large_note.md");
        let base_body = "0123456789abcdef日本語テスト行\n".repeat(32_000); // ~1 MB
        assert!(base_body.len() >= 1_000_000);
        let path_str = note_path.to_string_lossy().to_string();

        // Seed initial save
        let seed = state.dispatch(&req(
            "saveFileCheckedAsync",
            json!([&path_str, &base_body, "UTF-8", ""]),
        ));
        assert!(seed.ok, "seed save failed: {:?}", seed.error);
        let mut sig = seed.result.unwrap()["sig"].as_str().unwrap().to_string();

        let reads_before = state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed);
        let iters = 20usize;
        let start = std::time::Instant::now();
        for i in 0..iters {
            let content = format!("{base_body}\n<!-- rev {i} -->\n");
            let res = state.dispatch(&req(
                "saveFileCheckedAsync",
                json!([&path_str, &content, "UTF-8", &sig]),
            ));
            assert!(res.ok, "save {i} failed: {:?}", res.error);
            let result = res.result.unwrap();
            assert_eq!(result["success"], json!(true));
            assert_eq!(result["conflict"], json!(false));
            sig = result["sig"].as_str().unwrap().to_string();
        }
        let elapsed = start.elapsed();
        let reads_after = state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed);
        eprintln!(
            "BENCH saveFileCheckedAsync 1MB x{iters}: total={:.2}ms avg={:.2}ms disk_sig_reads={}",
            elapsed.as_secs_f64() * 1000.0,
            elapsed.as_secs_f64() * 1000.0 / iters as f64,
            reads_after - reads_before,
        );

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn fast_lane_concurrent_session_delta_saves_preserve_highest_rev() {
        use std::sync::{Arc, Barrier};
        use std::thread;

        let (root, state) = temp_env("concurrent-session-delta");
        let state = Arc::new(state);
        assert_eq!(classify_rpc_lane("saveSessionDelta"), RpcLane::Session);
        assert_eq!(classify_rpc_lane("saveSessionDeltaSync"), RpcLane::Session);

        let threads = 4usize;
        let max_rev = 30u64;
        let barrier = Arc::new(Barrier::new(threads));
        let mut handles = Vec::new();
        for tid in 0..threads {
            let state = Arc::clone(&state);
            let barrier = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                barrier.wait();
                for step in 1..=max_rev {
                    let rev = if tid == 0 {
                        step
                    } else {
                        ((step + tid as u64 * 5) % max_rev) + 1
                    };
                    let method = if (step + tid as u64).is_multiple_of(2) {
                        "saveSessionDeltaSync"
                    } else {
                        "saveSessionDelta"
                    };
                    let delta = json!({
                        "manifest": {
                            "version": 2,
                            "activeTabId": "t-concurrent",
                            "tabs": [
                                {
                                    "id": "t-concurrent",
                                    "title": "concurrent.md",
                                    "path": "",
                                    "isDirty": true,
                                    "hasBuffer": true,
                                    "contentRev": rev
                                }
                            ]
                        },
                        "buffers": { "t-concurrent": format!("content-rev-{rev}") },
                        "bufferRevs": { "t-concurrent": rev },
                        "removeBuffers": []
                    });
                    let resp = state.dispatch(&req(method, json!([delta.to_string()])));
                    assert!(resp.ok, "{method} failed: {:?}", resp.error);
                }
            }));
        }

        for h in handles {
            h.join().expect("rpc worker thread panicked");
        }

        let got = state.dispatch(&req("getSession", json!({})));
        assert!(got.ok, "getSession failed: {:?}", got.error);
        let raw = got.result.unwrap();
        let parsed: Value = serde_json::from_str(raw.as_str().unwrap()).expect("parse session");
        assert_eq!(
            parsed["tabs"][0]["content"],
            format!("content-rev-{max_rev}")
        );
        assert_eq!(parsed["tabs"][0]["contentRev"], max_rev);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn core_state_set_host_handle_wires_task_guard_for_async_rpcs_and_policy_denials() {
        let (root, state) = temp_env("task-guard-wire");
        let task_guard = host_lifecycle::ActiveTaskGuard::new();
        let (ev_tx, ev_rx) = std::sync::mpsc::channel::<RpcEvent>();
        let sender: EventSender = Arc::new(move |ev| {
            let _ = ev_tx.send(ev);
        });
        let handle = HostHandle::new_for_test(sender, task_guard.clone());
        state.set_host_handle(handle);

        assert!(!task_guard.is_active());
        assert_eq!(task_guard.active_count(), 0);

        // Policy-denied runProgramAsync and runCommandFilterAsync must not leak active_count.
        let denied_prog = state.dispatch(&req(
            "runProgramAsync",
            json!(["prog-denied", "cmd.exe", ["/C", "echo hi"], ""]),
        ));
        assert!(denied_prog.ok);
        assert_eq!(denied_prog.result.unwrap()["allowed"], json!(false));
        assert_eq!(task_guard.active_count(), 0);

        let denied_filter = state.dispatch(&req(
            "runCommandFilterAsync",
            json!(["filter-denied", "format C:", ""]),
        ));
        assert!(denied_filter.ok);
        assert_eq!(denied_filter.result.unwrap()["allowed"], json!(false));
        assert_eq!(task_guard.active_count(), 0);

        // Policy-denied ptyStart must not leak active_count.
        let denied_pty = state.dispatch(&req("ptyStart", json!(["cmd", "", 80, 24])));
        assert!(!denied_pty.ok);
        assert_eq!(task_guard.active_count(), 0);

        // Guarded queryLLMAsync acquires a token and drops it to 0 when the worker finishes.
        let llm_res = state.dispatch(&req(
            "queryLLMAsync",
            json!([
                "llm-guard-1",
                "hello",
                r#"{"provider":"openai","baseUrl":"http://127.0.0.1:1","apiKey":"k"}"#
            ]),
        ));
        assert!(llm_res.ok);
        let ev = ev_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("llm:result event");
        assert_eq!(ev.topic, "llm:result");
        assert_eq!(ev.payload["reqId"], "llm-guard-1");

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while task_guard.is_active() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert_eq!(task_guard.active_count(), 0);
        assert!(!task_guard.is_active());

        // Guarded queryDecisionAsync acquires a token and drops it to 0 when finished.
        let dec_res = state.dispatch(&req(
            "queryDecisionAsync",
            json!([
                "dec-guard-1",
                r#"{"enabled":false}"#,
                "{}",
                "input",
                [{"id":"a","label":"A"}],
                "a",
                "",
                1000
            ]),
        ));
        assert!(dec_res.ok);
        let dec_ev = ev_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("llm:decisionResult event");
        assert_eq!(dec_ev.topic, "llm:decisionResult");
        assert_eq!(dec_ev.payload["reqId"], "dec-guard-1");

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while task_guard.is_active() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert_eq!(task_guard.active_count(), 0);

        // Guarded stopMeetingRecordingAsync (with no active recording) drops its token to 0.
        let stop_res = state.dispatch(&req(
            "stopMeetingRecordingAsync",
            json!(["meet-stop-guard-1", "{}"]),
        ));
        assert!(stop_res.ok);
        let stop_ev = ev_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("voice:result event");
        assert_eq!(stop_ev.topic, "voice:result");
        assert_eq!(stop_ev.payload["reqId"], "meet-stop-guard-1");

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while task_guard.is_active() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert_eq!(task_guard.active_count(), 0);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn trim_memory_and_detach_callback_evict_all_caches_and_reload_cleanly() {
        let _asset_guard = crate::assets::asset_cache_test_lock();
        let _freshness_guard = FRESHNESS_CACHE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let (root, state) = temp_env("unified-evict");
        let state = Arc::new(state);
        let scrap_dir = root.join("scraps");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        let note_path = scrap_dir.join("2026-12-02.md");
        std::fs::write(
            &note_path,
            "## [10:00] #evict\nUnified cache eviction test\n",
        )
        .unwrap();
        let note_path_b = scrap_dir.join("2026-12-03.md");
        std::fs::write(
            &note_path_b,
            "## [11:00] #evict\nSecond note to exercise parallel search workers\n",
        )
        .unwrap();

        state.dispatch(&req(
            "saveConfig",
            json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
        ));
        let idx_dir = state.env.data_dir.join("semindex");
        let upd = state.dispatch(&req(
            "semanticUpdate",
            json!([{ "enabled": true }, false, true]),
        ));
        assert!(upd.ok);

        // Populate SEARCH_CACHE, search workers, SEMANTIC_FRESHNESS_CACHE,
        // semantic_index, disk_sig_cache, print_preview, asset_cache, and watcher.
        let sr = state.dispatch(&req("searchScraps", json!(["Unified cache", 10])));
        assert!(sr.ok);
        assert!(syki_core::search::is_dir_cached_in_search_cache(&scrap_dir));

        let sem = state.dispatch(&req("searchScrapsSemantic", json!(["Unified cache", 5])));
        assert!(sem.ok);
        state.semantic_refresh.wait_idle();
        assert!(state.semantic_index.lock().unwrap().is_some());
        assert!(syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir) > 0);

        let sig = state.dispatch(&req(
            "checkFilesDiskSig",
            json!([[note_path.to_string_lossy()]]),
        ));
        assert!(sig.ok);
        assert_eq!(state.disk_sig_cache.lock().unwrap().len(), 1);

        let watch_resp = state.dispatch(&req(
            "watchActiveFile",
            json!([note_path.to_string_lossy()]),
        ));
        assert!(watch_resp.ok);
        assert!(state.watcher.lock().unwrap().is_some());

        state
            .print_preview_store()
            .set_pdf(b"%PDF-1.4\n/Type /Page\n%%EOF".to_vec());
        assert!(state.print_preview_store().get_pdf().is_some());

        crate::assets::prewarm_boot_assets_sync();
        assert!(crate::assets::asset_cache_len() > 0);

        // 1. trimMemory must evict all caches (including SEMANTIC_FRESHNESS_CACHE)
        //    while keeping ActiveFileWatcher running for the open editor.
        let trim = state.dispatch(&req("trimMemory", json!([])));
        assert!(trim.ok);
        assert!(!syki_core::search::is_dir_cached_in_search_cache(
            &scrap_dir
        ));
        assert_eq!(
            syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir),
            0
        );
        assert!(state.semantic_index.lock().unwrap().is_none());
        assert_eq!(state.disk_sig_cache.lock().unwrap().len(), 0);
        assert!(state.print_preview_store().get_pdf().is_none());
        assert_eq!(crate::assets::asset_cache_len(), 0);
        assert!(
            state.watcher.lock().unwrap().is_some(),
            "attached trimMemory must keep ActiveFileWatcher alive"
        );

        // 2. Re-populate all caches, search workers, and watcher, then verify
        //    evict_on_detach() (used by TIMER_DETACH_COMMIT) evicts every cache,
        //    shuts down idle search workers, and drops ActiveFileWatcher.
        let sr2 = state.dispatch(&req("searchScraps", json!(["Unified cache", 10])));
        assert!(sr2.ok);
        assert!(syki_core::search::is_dir_cached_in_search_cache(&scrap_dir));
        let sem2 = state.dispatch(&req("searchScrapsSemantic", json!(["Unified cache", 5])));
        assert!(sem2.ok);
        state.semantic_refresh.wait_idle();
        assert!(syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir) > 0);
        let sig2 = state.dispatch(&req(
            "checkFilesDiskSig",
            json!([[note_path.to_string_lossy()]]),
        ));
        assert!(sig2.ok);
        state
            .print_preview_store()
            .set_pdf(b"%PDF-1.4\n/Type /Page\n%%EOF".to_vec());
        crate::assets::prewarm_boot_assets_sync();

        state.evict_on_detach();

        assert!(!syki_core::search::is_dir_cached_in_search_cache(
            &scrap_dir
        ));
        assert!(!syki_core::search::has_active_search_worker_pool());
        assert_eq!(
            syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir),
            0
        );
        assert!(state.semantic_index.lock().unwrap().is_none());
        assert_eq!(state.disk_sig_cache.lock().unwrap().len(), 0);
        assert!(state.print_preview_store().get_pdf().is_none());
        assert_eq!(crate::assets::asset_cache_len(), 0);
        assert!(
            state.watcher.lock().unwrap().is_none(),
            "evict_on_detach must drop ActiveFileWatcher"
        );

        // 3. Reattach / post-eviction queries and watchActiveFile transparently reload.
        let sr3 = state.dispatch(&req("searchScraps", json!(["Unified cache", 10])));
        assert!(sr3.ok);
        assert_eq!(sr3.result.unwrap().as_array().unwrap().len(), 1);
        let sem3 = state.dispatch(&req("searchScrapsSemantic", json!(["Unified cache", 5])));
        assert!(sem3.ok);
        assert_eq!(sem3.result.unwrap()["semantic"], true);
        let sig3 = state.dispatch(&req(
            "checkFilesDiskSig",
            json!([[note_path.to_string_lossy()]]),
        ));
        assert!(sig3.ok);
        assert_eq!(sig3.result.unwrap()[0]["ok"], true);
        let watch_reattach = state.dispatch(&req(
            "watchActiveFile",
            json!([note_path.to_string_lossy()]),
        ));
        assert!(watch_reattach.ok);
        assert!(state.watcher.lock().unwrap().is_some());

        state.semantic_refresh.wait_idle();
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn list_plugins_rpc_verifies_trust_and_uses_blocking_lane() {
        assert_eq!(classify_rpc_lane("listPlugins"), RpcLane::Blocking);
        assert_eq!(classify_rpc_lane("openPluginsFolder"), RpcLane::Blocking);
        let (root, state) = temp_env("list_plugins_rpc");

        let empty_resp = state.dispatch(&req("listPlugins", json!({})));
        assert!(empty_resp.ok);
        assert_eq!(empty_resp.result, Some(json!([])));

        let plugin_dir = root.join("plugins").join("post-paint-demo");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(
            plugin_dir.join("plugin.js"),
            b"export default { id: 'post-paint-demo', permissions: ['llm'], init() {} };",
        )
        .unwrap();

        // Untrusted plugin has no granted permissions.
        let resp_untrusted = state.dispatch(&req("listPlugins", json!({})));
        assert!(resp_untrusted.ok);
        let items = resp_untrusted
            .result
            .expect("listPlugins result")
            .as_array()
            .expect("array")
            .clone();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["id"], "post-paint-demo");
        assert_eq!(items[0]["grantedPermissions"], json!([]));

        // Approve exact directory hash -> listPlugins reflects granted permissions.
        let sha = PolicyDecisionEngine::sha256_plugin_dir(&plugin_dir).unwrap();
        let approve = state.dispatch(&req(
            "approvePlugin",
            json!(["post-paint-demo", sha, ["llm"]]),
        ));
        assert!(approve.ok);

        let resp_trusted = state.dispatch(&req("listPlugins", json!({})));
        assert!(resp_trusted.ok);
        let trusted_items = resp_trusted
            .result
            .expect("listPlugins trusted result")
            .as_array()
            .expect("array")
            .clone();
        assert_eq!(trusted_items[0]["grantedPermissions"], json!(["llm"]));

        // Tampering plugin.js invalidates grantedPermissions on subsequent listPlugins.
        std::fs::write(
            plugin_dir.join("plugin.js"),
            b"export default { id: 'post-paint-demo', permissions: ['llm'], init() { /* tampered */ } };",
        )
        .unwrap();
        let resp_tampered = state.dispatch(&req("listPlugins", json!({})));
        assert!(resp_tampered.ok);
        let tampered_items = resp_tampered
            .result
            .expect("listPlugins tampered result")
            .as_array()
            .expect("array")
            .clone();
        assert_eq!(tampered_items[0]["grantedPermissions"], json!([]));

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn watch_active_file_suppresses_self_writes_and_emits_external_writes() {
        let (root, state) = temp_env("watch-suppress-self-writes");
        let note = root.join("watched_self.md");
        std::fs::write(&note, "initial\n").unwrap();
        let note_str = note.to_string_lossy().to_string();

        let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
        state.set_event_sender(Arc::new(move |ev| {
            let _ = tx.send(ev);
        }));

        let w = state.dispatch(&req("watchActiveFile", json!([&note_str])));
        assert!(w.ok, "watchActiveFile failed: {:?}", w.error);
        std::thread::sleep(Duration::from_millis(120));
        while rx.try_recv().is_ok() {}

        // 1. Self-write via saveFile updates disk_sig_cache and suppresses watcher file:changed.
        let save1 = state.dispatch(&req(
            "saveFile",
            json!([&note_str, "self save 1\n", "UTF-8"]),
        ));
        assert!(save1.ok, "saveFile failed: {:?}", save1.error);
        let sig1 = save1.result.unwrap()["sig"].as_str().unwrap().to_string();
        assert!(
            rx.recv_timeout(Duration::from_millis(250)).is_err(),
            "self-write via saveFile must suppress file:changed event"
        );

        // 2. Self-write via saveFileChecked also suppresses watcher file:changed.
        let save2 = state.dispatch(&req(
            "saveFileChecked",
            json!([&note_str, "self save 2 with more bytes\n", "UTF-8", &sig1]),
        ));
        assert!(save2.ok, "saveFileChecked failed: {:?}", save2.error);
        assert!(
            rx.recv_timeout(Duration::from_millis(250)).is_err(),
            "self-write via saveFileChecked must suppress file:changed event"
        );

        // 3. External write changing size/mtime still emits file:changed and refreshes disk_sig_cache.
        let external_body = "external edit with a distinct length and content!\n";
        std::fs::write(&note, external_body.as_bytes()).unwrap();
        let ev = rx
            .recv_timeout(Duration::from_secs(3))
            .expect("external write must emit file:changed");
        assert_eq!(ev.topic, "file:changed");
        assert_eq!(ev.payload["content"], external_body);
        assert_eq!(ev.payload["sig"], cyrb53_utf16_sig(external_body));

        let reads_before = state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed);
        let check = state.dispatch(&req("checkFilesDiskSig", json!([[&note_str]])));
        assert!(check.ok);
        assert_eq!(
            check.result.unwrap()[0]["sig"],
            json!(cyrb53_utf16_sig(external_body))
        );
        assert_eq!(
            state
                .disk_sig_reads
                .load(std::sync::atomic::Ordering::Relaxed),
            reads_before,
            "genuine external watcher reload must warm disk_sig_cache"
        );

        // 4. Lossy UTF-8 BOM self-write clears disk_sig_cache so watcher reconciles stripped content.
        let bom_save = state.dispatch(&req(
            "saveFile",
            json!([&note_str, "\u{FEFF}bom stripped body\n", "UTF-8"]),
        ));
        assert!(
            bom_save.ok,
            "lossy BOM saveFile failed: {:?}",
            bom_save.error
        );
        let bom_ev = rx
            .recv_timeout(Duration::from_secs(3))
            .expect("lossy UTF-8 BOM self-write must still emit file:changed");
        assert_eq!(bom_ev.topic, "file:changed");
        assert_eq!(bom_ev.payload["content"], "bom stripped body\n");

        let uw = state.dispatch(&req("unwatchActiveFile", json!({})));
        assert!(uw.ok);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn read_note_handlers_warm_disk_sig_cache() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-rpc-warm-cache-{nanos}"));
        std::fs::create_dir_all(&root).expect("mkdir temp");

        let startup_note = root.join("startup.md");
        std::fs::write(&startup_note, "# Startup\nbody\n").unwrap();
        let read_note = root.join("opened_by_path.md");
        std::fs::write(&read_note, "# Opened by path\n日本語\n").unwrap();
        let open_file_note = root.join("opened_via_dialog_helper.md");
        std::fs::write(&open_file_note, "# OpenFile helper\r\nline 2\r\n").unwrap();

        let env = RuntimeEnv {
            data_dir: root.clone(),
            instance_id: "test".to_string(),
        };
        let state = CoreState::new(env, Some(startup_note.clone()));

        // 1. getStartupFile warms disk_sig_cache.
        let startup_res = state.dispatch(&req("getStartupFile", json!({})));
        assert!(startup_res.ok);
        let startup_sig = startup_res.result.unwrap()["sig"]
            .as_str()
            .unwrap()
            .to_string();

        // 2. readFileByPath warms disk_sig_cache.
        let read_str = read_note.to_string_lossy().to_string();
        let read_res = state.dispatch(&req("readFileByPath", json!([&read_str])));
        assert!(read_res.ok);
        let read_sig = read_res.result.unwrap()["sig"]
            .as_str()
            .unwrap()
            .to_string();

        // 3. Shared openFile helper warms disk_sig_cache.
        let open_payload = state
            .read_note_fast_and_cache_sig(&open_file_note)
            .expect("read_note_fast_and_cache_sig");
        let open_sig = open_payload["sig"].as_str().unwrap().to_string();

        let startup_str = startup_note.to_string_lossy().to_string();
        let open_str = open_file_note.to_string_lossy().to_string();
        let check = state.dispatch(&req(
            "checkFilesDiskSig",
            json!([[&startup_str, &read_str, &open_str]]),
        ));
        assert!(check.ok);
        let items = check.result.unwrap();
        assert_eq!(items[0]["sig"], json!(startup_sig));
        assert_eq!(items[1]["sig"], json!(read_sig));
        assert_eq!(items[2]["sig"], json!(open_sig));
        assert_eq!(
            state
                .disk_sig_reads
                .load(std::sync::atomic::Ordering::Relaxed),
            0,
            "getStartupFile, readFileByPath, and openFile helper must warm disk_sig_cache"
        );

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn semantic_search_reports_pending_and_emits_idle_progress_and_complete() {
        let (root, state) = temp_env("sem-idle-events");
        let scrap_dir = root.join("scraps");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        std::fs::write(
            scrap_dir.join("2026-12-10.md"),
            "## [09:00]\nDistributed consensus and semantic indexing\n",
        )
        .unwrap();
        state.dispatch(&req(
            "saveConfig",
            json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
        ));

        let events: Arc<Mutex<Vec<RpcEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let events_tx = Arc::clone(&events);
        state.set_event_sender(Arc::new(move |ev| {
            events_tx.lock().unwrap().push(ev);
        }));

        let cold = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["semantic indexing", 5]),
        ));
        assert!(cold.ok);
        let cold_val = cold.result.unwrap();
        assert!(
            cold_val["pending"].as_u64().unwrap_or(0) >= 1,
            "cold search must report non-zero pending count: {cold_val}"
        );

        state.semantic_refresh.wait_idle();

        let captured = events.lock().unwrap().clone();
        assert!(
            captured
                .iter()
                .any(|e| e.topic == "semantic:idleProgress" && e.payload["running"] == true),
            "worker_loop must emit semantic:idleProgress with running=true"
        );
        assert!(
            captured.iter().any(|e| {
                e.topic == "semantic:idleComplete"
                    && e.payload["running"] == false
                    && e.payload["updated"] == true
            }),
            "worker_loop must emit semantic:idleComplete after refresh completes"
        );

        let warm = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["semantic indexing", 5]),
        ));
        assert!(warm.ok);
        let warm_val = warm.result.unwrap();
        assert_eq!(warm_val["pending"], 0);
        assert_eq!(warm_val["semantic"], true);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn semantic_status_reports_real_deltas_corruption_and_cancel_sets_flag() {
        let (root, state) = temp_env("sem-status-cancel");
        let scrap_dir = root.join("scraps");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        let f1 = scrap_dir.join("2026-12-01.md");
        let f2 = scrap_dir.join("2026-12-02.md");
        std::fs::write(&f1, "Initial note alpha\n").unwrap();
        std::fs::write(&f2, "Initial note beta\n").unwrap();
        state.dispatch(&req(
            "saveConfig",
            json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
        ));

        let upd = state.dispatch(&req("semanticUpdate", json!([{ "enabled": true }, true])));
        assert!(upd.ok);

        // Add one file, edit one file, remove one file.
        std::fs::write(scrap_dir.join("2026-12-03.md"), "Added note gamma\n").unwrap();
        std::fs::write(&f1, "Initial note alpha modified with more text\n").unwrap();
        std::fs::remove_file(&f2).unwrap();

        let st = state.dispatch(&req("semanticStatus", json!([{ "enabled": true }])));
        assert!(st.ok);
        let st_val = st.result.unwrap();
        assert_eq!(st_val["corrupt"], false);
        assert_eq!(st_val["new_files"], 1);
        assert_eq!(st_val["changed_files"], 1);
        assert_eq!(st_val["removed_files"], 1);

        // Corrupt the active vectors.bin and verify corrupt: true.
        let idx_dir = state.env.data_dir.join("semindex");
        let active = resolve_active_index_info(&idx_dir).expect("active gen");
        std::fs::write(&active.vectors_path, b"CORRUPT").unwrap();
        let st_corrupt = state.dispatch(&req("semanticStatus", json!([{ "enabled": true }])));
        assert!(st_corrupt.ok);
        let corrupt_val = st_corrupt.result.unwrap();
        assert_eq!(corrupt_val["corrupt"], true);
        assert_eq!(corrupt_val["exists"], false);

        // cancelSemanticUpdate cancels active per-job tokens without leaving a sticky global flag.
        let active_job = state.semantic_cancel.register();
        assert!(!active_job.token().load(AtomicOrdering::SeqCst));
        let cancel_res = state.dispatch(&req("cancelSemanticUpdate", json!({})));
        assert!(cancel_res.ok);
        assert!(active_job.token().load(AtomicOrdering::SeqCst));
        drop(active_job);
        assert_eq!(state.semantic_cancel.active_count(), 0);
        let next_job = state.semantic_cancel.register();
        assert!(!next_job.token().load(AtomicOrdering::SeqCst));
        drop(next_job);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn semantic_cancel_registry_isolates_tokens_and_unregisters_on_drop_and_panic() {
        let registry = Arc::new(SemanticCancelRegistry::new());
        let g1 = registry.register();
        let g2 = registry.register();
        assert_eq!(registry.active_count(), 2);
        assert!(!g1.token().load(AtomicOrdering::SeqCst));
        assert!(!g2.token().load(AtomicOrdering::SeqCst));

        // Dropping g1 unregisters only g1.
        drop(g1);
        assert_eq!(registry.active_count(), 1);

        // cancel_all sets active tokens to true without retaining a sticky flag.
        registry.cancel_all();
        assert!(g2.token().load(AtomicOrdering::SeqCst));

        let g3 = registry.register();
        assert!(!g3.token().load(AtomicOrdering::SeqCst));
        assert_eq!(registry.active_count(), 2);

        drop(g2);
        drop(g3);
        assert_eq!(registry.active_count(), 0);

        // Unwinding on panic still unregisters the guard.
        let reg_for_panic = Arc::clone(&registry);
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let _guard = reg_for_panic.register();
            assert_eq!(reg_for_panic.active_count(), 1);
            panic!("simulated semantic worker panic");
        }));
        assert!(panicked.is_err());
        assert_eq!(registry.active_count(), 0);
    }

    #[test]
    fn search_scraps_semantic_does_not_uncancel_active_background_refresh() {
        let (root, state) = temp_env("sem-bg-no-uncancel");
        let scrap_dir = root.join("scraps");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        std::fs::write(
            scrap_dir.join("2026-12-14.md"),
            "## [10:00]\nPer-job semantic cancellation token isolation\n",
        )
        .unwrap();
        state.dispatch(&req(
            "saveConfig",
            json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
        ));

        let events: Arc<Mutex<Vec<RpcEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let events_tx = Arc::clone(&events);
        state.set_event_sender(Arc::new(move |ev| {
            events_tx.lock().unwrap().push(ev);
        }));

        // Simulate an active background refresh job that gets cancelled.
        let active_bg_guard = state.semantic_cancel.register();
        let cancel_res = state.dispatch(&req("cancelSemanticUpdate", json!({})));
        assert!(cancel_res.ok);
        assert!(active_bg_guard.token().load(AtomicOrdering::SeqCst));

        // Concurrent searchScrapsSemantic must NOT un-cancel the already-cancelled job.
        let search_res = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["cancellation token", 5]),
        ));
        assert!(search_res.ok);
        assert!(
            active_bg_guard.token().load(AtomicOrdering::SeqCst),
            "searchScrapsSemantic must not reset cancellation on an active background refresh"
        );

        // The newly scheduled refresh still gets its own fresh token and completes cleanly.
        state.semantic_refresh.wait_idle();
        let captured = events.lock().unwrap().clone();
        assert!(
            captured.iter().any(|e| {
                e.topic == "semantic:idleComplete"
                    && e.payload["updated"] == true
                    && e.payload["cancelled"] == false
            }),
            "newly scheduled background refresh must complete without spurious cancellation: {captured:?}"
        );

        drop(active_bg_guard);
        assert_eq!(state.semantic_cancel.active_count(), 0);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn search_scraps_semantic_after_cancel_schedules_fresh_refresh_while_update_unwinds() {
        let (root, state) = temp_env("sem-post-cancel-refresh");
        let scrap_dir = root.join("scraps");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        std::fs::write(
            scrap_dir.join("2026-12-15.md"),
            "## [11:00]\nPost-cancel refresh scheduling with fresh tokens\n",
        )
        .unwrap();
        state.dispatch(&req(
            "saveConfig",
            json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
        ));

        let events: Arc<Mutex<Vec<RpcEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let events_tx = Arc::clone(&events);
        state.set_event_sender(Arc::new(move |ev| {
            events_tx.lock().unwrap().push(ev);
        }));

        // Simulate an explicit semanticUpdate that was cancelled and is still unwinding.
        let unwinding_update = state.semantic_cancel.register();
        let cancel_res = state.dispatch(&req("cancelSemanticUpdate", json!({})));
        assert!(cancel_res.ok);
        assert!(unwinding_update.token().load(AtomicOrdering::SeqCst));

        // While the cancelled update is still unwinding, searchScrapsSemantic queues a refresh.
        let search_res = state.dispatch(&req("searchScrapsSemantic", json!(["fresh tokens", 5])));
        assert!(search_res.ok);
        assert!(search_res.result.unwrap()["pending"].as_u64().unwrap_or(0) >= 1);

        state.semantic_refresh.wait_idle();

        // The queued refresh must succeed with its own fresh token, while the unwinding update stays cancelled.
        assert!(unwinding_update.token().load(AtomicOrdering::SeqCst));
        let captured = events.lock().unwrap().clone();
        assert!(
            captured.iter().any(|e| {
                e.topic == "semantic:idleComplete"
                    && e.payload["updated"] == true
                    && e.payload["cancelled"] == false
            }),
            "post-cancel background refresh must not inherit stale cancel state: {captured:?}"
        );

        drop(unwinding_update);
        assert_eq!(state.semantic_cancel.active_count(), 0);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn overlapping_semantic_updates_preserve_cancellation_for_remaining_job() {
        let (root, state) = temp_env("sem-overlapping-updates");
        let state = Arc::new(state);
        let scrap_dir = root.join("scraps");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        std::fs::write(
            scrap_dir.join("2026-12-16.md"),
            "## [12:00]\nOverlapping semantic updates keep independent tokens\n",
        )
        .unwrap();
        state.dispatch(&req(
            "saveConfig",
            json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
        ));

        // Two overlapping semanticUpdate jobs register independent tokens.
        let job1 = state.semantic_cancel.register();
        let job2 = state.semantic_cancel.register();
        assert_eq!(state.semantic_cancel.active_count(), 2);

        // First job exits early; second job remains tracked and cancellable.
        drop(job1);
        assert_eq!(state.semantic_cancel.active_count(), 1);

        let cancel_res = state.dispatch(&req("cancelSemanticUpdate", json!({})));
        assert!(cancel_res.ok);
        assert!(job2.token().load(AtomicOrdering::SeqCst));

        // A concurrent searchScrapsSemantic after job1 exited cannot clear job2's cancellation.
        let search_res = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["independent tokens", 5]),
        ));
        assert!(search_res.ok);
        assert!(
            job2.token().load(AtomicOrdering::SeqCst),
            "second overlapping semanticUpdate must remain cancelled even after first exits and search runs"
        );
        state.semantic_refresh.wait_idle();
        drop(job2);
        assert_eq!(state.semantic_cancel.active_count(), 0);

        // Concurrent overlapping semanticUpdate calls + cancelSemanticUpdate + searchScrapsSemantic
        // leave zero leaked tokens and allow a subsequent semanticUpdate to succeed cleanly.
        std::thread::scope(|s| {
            let s1 = Arc::clone(&state);
            let s2 = Arc::clone(&state);
            let s3 = Arc::clone(&state);
            s.spawn(move || {
                let _ = s1.dispatch(&req("semanticUpdate", json!([{ "enabled": true }, true])));
            });
            s.spawn(move || {
                let _ = s2.dispatch(&req("semanticUpdate", json!([{ "enabled": true }, false])));
            });
            s.spawn(move || {
                let _ = s3.dispatch(&req("cancelSemanticUpdate", json!({})));
                let _ = s3.dispatch(&req(
                    "searchScrapsSemantic",
                    json!(["independent tokens", 5]),
                ));
            });
        });
        state.semantic_refresh.wait_idle();
        assert_eq!(state.semantic_cancel.active_count(), 0);

        let final_upd = state.dispatch(&req("semanticUpdate", json!([{ "enabled": true }, true])));
        assert!(
            final_upd.ok,
            "semanticUpdate after prior cancellation must start with a fresh token: {:?}",
            final_upd.error
        );
        assert_eq!(state.semantic_cancel.active_count(), 0);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn export_plain_text_params_support_positional_and_named_shapes() {
        let (content, encoding, suggested) =
            parse_export_plain_text_params(&json!(["# Title\n**Body**", "Shift_JIS", "note.txt"]));
        assert_eq!(content, "# Title\n**Body**");
        assert_eq!(encoding, "Shift_JIS");
        assert_eq!(suggested.as_deref(), Some("note.txt"));

        let (content_named, encoding_named, suggested_named) =
            parse_export_plain_text_params(&json!({
                "content": "hello",
                "encoding": "UTF-16LE",
                "suggestedName": "summary.txt"
            }));
        assert_eq!(content_named, "hello");
        assert_eq!(encoding_named, "UTF-16LE");
        assert_eq!(suggested_named.as_deref(), Some("summary.txt"));

        let (content_def, encoding_def, suggested_def) =
            parse_export_plain_text_params(&json!(["only content"]));
        assert_eq!(content_def, "only content");
        assert_eq!(encoding_def, "UTF-8");
        assert_eq!(suggested_def, None);

        let (_, encoding_blank, suggested_blank) =
            parse_export_plain_text_params(&json!(["body", "   ", "  "]));
        assert_eq!(encoding_blank, "UTF-8");
        assert_eq!(suggested_blank, None);
    }

    #[test]
    fn write_exported_plain_text_strips_markdown_and_preserves_encoding() {
        let (root, _) = temp_env("export-plain-text");

        let md = "# 議事録\n\n- **重要**: [資料](https://example.com)を確認\n<!-- hidden -->\n[old](note_history_20260401_120000.md)\n";
        let expected = "議事録\n\n- 重要: 資料を確認";

        // 1. Shift_JIS export writes valid Shift_JIS bytes with stripped Markdown.
        let sjis_path = root.join("sjis_export.txt");
        let sjis_resp = write_exported_plain_text("req-1", &sjis_path, md, "Shift_JIS");
        assert!(
            sjis_resp.ok,
            "Shift_JIS export failed: {:?}",
            sjis_resp.error
        );
        let sjis_loaded = NoteFileStore::read_note(&sjis_path).expect("read Shift_JIS export");
        assert_eq!(sjis_loaded.encoding_name, "Shift_JIS");
        assert_eq!(sjis_loaded.content, expected);

        // 2. UTF-16LE export writes BOM + UTF-16LE bytes with stripped Markdown.
        let utf16_path = root.join("utf16_export.txt");
        let utf16_resp = write_exported_plain_text("req-2", &utf16_path, md, "UTF-16LE");
        assert!(
            utf16_resp.ok,
            "UTF-16LE export failed: {:?}",
            utf16_resp.error
        );
        let raw_utf16 = std::fs::read(&utf16_path).expect("read raw UTF-16LE bytes");
        assert!(raw_utf16.starts_with(&[0xFF, 0xFE]));
        let utf16_loaded = NoteFileStore::read_note(&utf16_path).expect("read UTF-16LE export");
        assert_eq!(utf16_loaded.encoding_name, "UTF-16LE");
        assert_eq!(utf16_loaded.content, expected);

        // 3. Lossy Shift_JIS export fails with FILE_ENCODING_LOSSY without creating a corrupt file.
        let lossy_path = root.join("lossy_export.txt");
        let lossy_resp =
            write_exported_plain_text("req-3", &lossy_path, "# Title\nEmoji 🎉", "Shift_JIS");
        assert!(!lossy_resp.ok);
        assert_eq!(
            lossy_resp
                .result
                .as_ref()
                .and_then(|v| v.get("code"))
                .and_then(Value::as_str),
            Some("FILE_ENCODING_LOSSY")
        );
        assert!(
            !lossy_path.exists(),
            "lossy Shift_JIS export must not create a corrupt file on disk"
        );

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn pty_suggest_dirs_and_recent_sessions_rpc_contracts() {
        let (root, state) = temp_env("pty-launcher-rpc");
        let note_dir = root.join("notes-proj");
        std::fs::create_dir_all(&note_dir).unwrap();
        let note_file = note_dir.join("todo.md");
        std::fs::write(&note_file, "# Todo").unwrap();

        // 1. ptySuggestDirs returns structured { path, label, reason } entries including active note dir
        let suggest_resp =
            state.dispatch(&req("ptySuggestDirs", json!([note_file.to_string_lossy()])));
        assert!(
            suggest_resp.ok,
            "ptySuggestDirs failed: {:?}",
            suggest_resp.error
        );
        let items = suggest_resp
            .result
            .as_ref()
            .and_then(Value::as_array)
            .expect("ptySuggestDirs must return a JSON array");
        assert!(!items.is_empty());
        assert_eq!(
            items[0]["path"].as_str(),
            Some(note_dir.to_string_lossy().as_ref())
        );
        assert_eq!(items[0]["reason"].as_str(), Some("note"));
        assert_eq!(items[0]["label"].as_str(), Some("notes-proj"));

        // 2. ptyHistory(id) remains unchanged for scrollback lookup
        let hist_resp = state.dispatch(&req("ptyHistory", json!(["missing-session"])));
        assert!(hist_resp.ok);
        assert_eq!(hist_resp.result, Some(json!("")));

        // 3. ptyRecentSessions persists and returns structured recent session metadata across restarts
        state
            .pty_mgr
            .record_recent_session(pty::RecentSessionEntry {
                id: "cc-1".into(),
                preset: "cc".into(),
                dir: note_dir.to_string_lossy().into_owned(),
                label: "auth-fix".into(),
                cli_session_id: "cli-42".into(),
                status: "dormant".into(),
                updated_at: 1_700_000_000_000,
            });
        drop(state);

        let restarted = CoreState::new(
            RuntimeEnv {
                data_dir: root.clone(),
                instance_id: "test".to_string(),
            },
            None,
        );
        let recent_resp = restarted.dispatch(&req("ptyRecentSessions", json!({})));
        assert!(
            recent_resp.ok,
            "ptyRecentSessions failed: {:?}",
            recent_resp.error
        );
        let recent = recent_resp
            .result
            .as_ref()
            .and_then(Value::as_array)
            .expect("ptyRecentSessions must return a JSON array");
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0]["id"], "cc-1");
        assert_eq!(recent[0]["preset"], "cc");
        assert_eq!(recent[0]["label"], "auth-fix");
        assert_eq!(recent[0]["cliSessionId"], "cli-42");
        assert_eq!(recent[0]["status"], "dormant");

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn save_config_merges_unmanaged_sections_and_honors_deletions() {
        let dir = std::env::temp_dir().join(format!("syki_cfg_merge_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        let state = CoreState::new(
            RuntimeEnv {
                data_dir: dir.clone(),
                instance_id: "test-merge".to_string(),
            },
            None,
        );
        let initial = json!({
            "ocr": { "engine": "ai" },
            "gitSync": { "enabled": true },
            "cfBridge": { "token": "keep" },
            "whisper": { "threads": 4, "transcriptMode": "intended" },
            "hostView": { "zoom": 1.1 },
            "unknownCustom": { "x": 42 },
            "scrap_dir": "C:\\legacy",
            "text": { "apiKey": "sk-old", "model": "gpt-5" },
            "general": { "language": "en", "cloudConsent": { "api.openai.com": "2026-01-01" } },
            "shortcuts": { "inlinePrompt": "Ctrl+K", "llmModal": "Ctrl+L" }
        });
        state
            .config_store
            .save_raw(&serde_json::to_string(&initial).unwrap())
            .expect("seed");

        let patch = json!({
            "general": { "language": "ja", "cloudConsent": { "api.openai.com": null } },
            "text": { "apiKey": null },
            "shortcuts": { "inlinePrompt": "Ctrl+L", "llmModal": null },
            "scrap_dir": null
        });
        let resp = state.dispatch(&req(
            "saveConfig",
            json!([serde_json::to_string(&patch).unwrap()]),
        ));
        assert!(resp.ok, "saveConfig failed: {:?}", resp.error);

        let disk: Value =
            serde_json::from_str(&state.get_config_raw().expect("load")).expect("json");
        assert_eq!(disk["ocr"], initial["ocr"]);
        assert_eq!(disk["gitSync"], initial["gitSync"]);
        assert_eq!(disk["cfBridge"], initial["cfBridge"]);
        assert_eq!(disk["whisper"], initial["whisper"]);
        assert_eq!(disk["hostView"], initial["hostView"]);
        assert_eq!(disk["unknownCustom"], initial["unknownCustom"]);
        assert_eq!(disk["general"]["language"], "ja");
        assert!(disk["general"]["cloudConsent"]
            .get("api.openai.com")
            .is_none());
        assert!(disk["text"].get("apiKey").is_none());
        assert_eq!(disk["text"]["model"], "gpt-5");
        assert_eq!(disk["shortcuts"]["inlinePrompt"], "Ctrl+L");
        assert!(disk["shortcuts"].get("llmModal").is_none());
        assert!(disk.get("scrap_dir").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_desktop_save_and_cli_set_preserve_both_and_sync_host_state() {
        let dir = std::env::temp_dir().join(format!("syki_cfg_concurrent_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        let state = Arc::new(CoreState::new(
            RuntimeEnv {
                data_dir: dir.clone(),
                instance_id: "test-concurrent".to_string(),
            },
            None,
        ));
        let events: Arc<Mutex<Vec<RpcEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let events_tx = Arc::clone(&events);
        state.set_event_sender(Arc::new(move |ev| {
            events_tx.lock().unwrap().push(ev);
        }));

        let s1 = Arc::clone(&state);
        let s2 = Arc::clone(&state);
        let t1 = std::thread::spawn(move || {
            for i in 0..10 {
                let patch = json!({
                    "general": { "language": if i % 2 == 0 { "en" } else { "ja" } },
                    "customDesktop": { "step": i }
                });
                let resp = s1.dispatch(&req(
                    "saveConfig",
                    json!([serde_json::to_string(&patch).unwrap()]),
                ));
                assert!(resp.ok, "desktop save failed: {:?}", resp.error);
            }
        });
        let t2 = std::thread::spawn(move || {
            s2.set_config_key_from_cli("general.editLedger", json!(true), None)
                .expect("cli set editLedger");
            s2.set_config_key_from_cli(
                "voice.realtime.whisper.transcriptMode",
                json!("intended"),
                None,
            )
            .expect("cli set transcriptMode");
            s2.set_config_key_from_cli(
                "voice.realtime.whisper.focusVoicePath",
                json!("C:\\voice\\focus.wav"),
                None,
            )
            .expect("cli set focusVoicePath");
        });
        t1.join().expect("desktop thread");
        t2.join().expect("cli thread");

        let disk: Value =
            serde_json::from_str(&state.get_config_raw().expect("load")).expect("json");
        assert_eq!(disk["customDesktop"]["step"], 9);
        assert_eq!(disk["general"]["editLedger"], true);
        assert_eq!(
            disk["voice"]["realtime"]["whisper"]["transcriptMode"],
            "intended"
        );
        assert_eq!(
            disk["voice"]["realtime"]["whisper"]["focusVoicePath"],
            "C:\\voice\\focus.wav"
        );
        assert!(
            state.edit_ledger_enabled.load(AtomicOrdering::Acquire),
            "edit_ledger_enabled must stay synchronized with CLI config.set"
        );
        let emitted = events.lock().unwrap();
        assert!(
            emitted.iter().any(|ev| ev.topic == "config:changed"
                && ev.payload["key"] == "voice.realtime.whisper.focusVoicePath"),
            "CLI config.set must emit config:changed notifications"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_same_path_save_file_checked_serializes_conflict_detection_and_leaves_no_lock_files(
    ) {
        let (root, state) = temp_env("concurrent-note-same-path");
        let state = Arc::new(state);
        let note_dir = root.join("notes");
        std::fs::create_dir_all(&note_dir).unwrap();
        let note_path = note_dir.join("shared.md");

        let seed = state.dispatch(&req(
            "saveFile",
            json!([note_path.to_string_lossy(), "v0-initial", "UTF-8"]),
        ));
        assert!(seed.ok, "seed saveFile failed: {:?}", seed.error);
        let base_sig = seed.result.as_ref().unwrap()["sig"]
            .as_str()
            .unwrap()
            .to_string();

        let barrier = Arc::new(std::sync::Barrier::new(4));
        let results: Vec<(String, Value)> = std::thread::scope(|s| {
            let mut handles = Vec::new();
            for i in 0..4 {
                let st = Arc::clone(&state);
                let b = Arc::clone(&barrier);
                let p = note_path.clone();
                let sig = base_sig.clone();
                handles.push(s.spawn(move || {
                    let body = format!("concurrent-edit-{i}");
                    b.wait();
                    let resp = st.dispatch(&req(
                        "saveFileChecked",
                        json!([p.to_string_lossy(), body, "UTF-8", sig]),
                    ));
                    assert!(resp.ok, "saveFileChecked errored: {:?}", resp.error);
                    (body, resp.result.unwrap())
                }));
            }
            handles.into_iter().map(|h| h.join().unwrap()).collect()
        });

        let winners: Vec<&(String, Value)> = results
            .iter()
            .filter(|(_, r)| r["success"] == json!(true) && r["conflict"] == json!(false))
            .collect();
        let conflicts: Vec<&(String, Value)> = results
            .iter()
            .filter(|(_, r)| r["success"] == json!(false) && r["conflict"] == json!(true))
            .collect();
        assert_eq!(
            winners.len(),
            1,
            "exactly one concurrent saveFileChecked with the same expectSig must succeed"
        );
        assert_eq!(conflicts.len(), 3);

        let disk_body = std::fs::read_to_string(&note_path).unwrap();
        assert_eq!(disk_body, winners[0].0);

        let sig_resp = state.dispatch(&req(
            "checkFilesDiskSig",
            json!([[note_path.to_string_lossy()]]),
        ));
        assert!(sig_resp.ok);
        let reported_sig = sig_resp.result.as_ref().unwrap()[0]["sig"]
            .as_str()
            .unwrap();
        assert_eq!(reported_sig, cyrb53_utf16_sig(&disk_body));

        // Verify zero lock files were created inside the user note directory.
        let entries: Vec<String> = std::fs::read_dir(&note_dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["shared.md".to_string()]);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn concurrent_create_note_in_folder_assigns_unique_paths_without_overwriting() {
        let (root, state) = temp_env("concurrent-create-note");
        let state = Arc::new(state);
        let note_dir = root.join("notes");
        std::fs::create_dir_all(&note_dir).unwrap();

        let barrier = Arc::new(std::sync::Barrier::new(6));
        let created: Vec<(String, PathBuf)> = std::thread::scope(|s| {
            let mut handles = Vec::new();
            for i in 0..6 {
                let st = Arc::clone(&state);
                let b = Arc::clone(&barrier);
                let dir = note_dir.clone();
                handles.push(s.spawn(move || {
                    let body = format!("unique-note-body-{i}");
                    b.wait();
                    let resp = st.dispatch(&req(
                        "createNoteInFolder",
                        json!([body, "UTF-8", "draft.md", dir.to_string_lossy()]),
                    ));
                    assert!(resp.ok, "createNoteInFolder failed: {:?}", resp.error);
                    let p = PathBuf::from(resp.result.unwrap()["path"].as_str().unwrap());
                    (body, p)
                }));
            }
            handles.into_iter().map(|h| h.join().unwrap()).collect()
        });

        let mut seen = HashSet::new();
        for (body, path) in &created {
            assert!(
                seen.insert(normalize_path_key(path)),
                "duplicate path assigned: {}",
                path.display()
            );
            assert_eq!(std::fs::read_to_string(path).unwrap(), *body);
        }

        // Only the 6 created .md notes exist (no lock files).
        let file_count = std::fs::read_dir(&note_dir).unwrap().count();
        assert_eq!(file_count, 6);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn different_note_paths_save_in_parallel_without_cross_file_blocking() {
        let (root, state) = temp_env("parallel-different-notes");
        let state = Arc::new(state);
        let note_dir = root.join("notes");
        std::fs::create_dir_all(&note_dir).unwrap();
        let path_a = note_dir.join("note_a.md");
        let path_b = note_dir.join("note_b.md");

        // Hold the per-path lock for note_a while saving note_b on another thread.
        let lock_a = state.note_path_locks.lock_for(&path_a);
        let _guard_a = lock_a.lock().unwrap();

        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let st = Arc::clone(&state);
        let p_b = path_b.clone();
        let worker = std::thread::spawn(move || {
            let resp = st.dispatch(&req(
                "saveFile",
                json!([p_b.to_string_lossy(), "note-b-body", "UTF-8"]),
            ));
            let _ = done_tx.send(resp.ok);
        });

        assert!(
            done_rx
                .recv_timeout(std::time::Duration::from_secs(3))
                .expect("saveFile to a different path must not block on note_a's lock"),
            "saveFile for note_b must succeed"
        );
        worker.join().unwrap();
        drop(_guard_a);
        assert_eq!(std::fs::read_to_string(&path_b).unwrap(), "note-b-body");

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn concurrent_nerve_saves_and_reads_never_return_mismatched_pair() {
        let (root, state) = temp_env("concurrent-nerve-state");
        let state = Arc::new(state);
        let done = Arc::new(AtomicBool::new(false));
        let barrier = Arc::new(std::sync::Barrier::new(4));

        std::thread::scope(|s| {
            for writer in 0..2 {
                let st = Arc::clone(&state);
                let b = Arc::clone(&barrier);
                s.spawn(move || {
                    b.wait();
                    for step in 0..20 {
                        let rev = writer * 100 + step;
                        let tsv = format!("rev\t{rev}\n");
                        let meta = format!(r#"{{"rev":{rev}}}"#);
                        let resp = st.dispatch(&req("saveNerveState", json!([tsv, meta])));
                        assert!(resp.ok, "saveNerveState failed: {:?}", resp.error);
                    }
                });
            }

            let mut readers = Vec::new();
            for _ in 0..2 {
                let st = Arc::clone(&state);
                let b = Arc::clone(&barrier);
                let d = Arc::clone(&done);
                readers.push(s.spawn(move || {
                    b.wait();
                    while !d.load(AtomicOrdering::Acquire) {
                        let resp = st.dispatch(&req("getNerveState", json!([])));
                        assert!(resp.ok, "getNerveState failed: {:?}", resp.error);
                        let res = resp.result.unwrap();
                        if res["exists"] == json!(true) {
                            let tsv = res["tsv"].as_str().unwrap();
                            let meta: Value =
                                serde_json::from_str(res["metaJson"].as_str().unwrap()).unwrap();
                            let tsv_rev: usize = tsv
                                .trim()
                                .strip_prefix("rev\t")
                                .expect("valid tsv prefix")
                                .parse()
                                .expect("valid rev int");
                            let meta_rev = meta["rev"].as_u64().unwrap() as usize;
                            assert_eq!(
                                tsv_rev, meta_rev,
                                "nerve.tsv and nerve_meta.json must always match"
                            );
                        }
                    }
                }));
            }

            // Let writers finish, then stop readers.
            std::thread::sleep(std::time::Duration::from_millis(50));
            done.store(true, AtomicOrdering::Release);
            for r in readers {
                r.join().unwrap();
            }
        });

        let final_resp = state.dispatch(&req("getNerveState", json!([])));
        assert!(final_resp.ok);
        let final_res = final_resp.result.unwrap();
        assert_eq!(final_res["exists"], json!(true));
        let tsv_rev: usize = final_res["tsv"]
            .as_str()
            .unwrap()
            .trim()
            .strip_prefix("rev\t")
            .unwrap()
            .parse()
            .unwrap();
        let meta: Value = serde_json::from_str(final_res["metaJson"].as_str().unwrap()).unwrap();
        assert_eq!(tsv_rev, meta["rev"].as_u64().unwrap() as usize);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn concurrent_save_config_and_set_config_key_stay_synchronized_and_fail_closed() {
        let (root, state) = temp_env("concurrent-config-sync");
        let state = Arc::new(state);
        assert!(
            state
                .dispatch(&req(
                    "saveConfig",
                    json!([{ "general": { "language": "ja", "editLedger": false } }]),
                ))
                .ok
        );

        let barrier = Arc::new(std::sync::Barrier::new(3));
        std::thread::scope(|s| {
            let st1 = Arc::clone(&state);
            let b1 = Arc::clone(&barrier);
            s.spawn(move || {
                b1.wait();
                for i in 0..10 {
                    let enabled = i % 2 == 0;
                    st1.set_config_key("general.editLedger", json!(enabled), None, false)
                        .expect("set_config_key editLedger");
                }
            });

            let st2 = Arc::clone(&state);
            let b2 = Arc::clone(&barrier);
            s.spawn(move || {
                b2.wait();
                for i in 0..10 {
                    let resp = st2.dispatch(&req(
                        "saveConfig",
                        json!([{ "general": { "language": "ja", "editLedger": i % 2 == 1 } }]),
                    ));
                    assert!(resp.ok, "saveConfig failed: {:?}", resp.error);
                }
            });

            let st3 = Arc::clone(&state);
            let b3 = Arc::clone(&barrier);
            s.spawn(move || {
                b3.wait();
                for _ in 0..15 {
                    let resp = st3.dispatch(&req("getConfig", json!([])));
                    assert!(resp.ok);
                }
            });
        });

        let disk_raw = std::fs::read_to_string(state.config_store().path()).unwrap();
        let disk_edit_ledger = parse_edit_ledger_from_json(&disk_raw);
        assert_eq!(
            state.edit_ledger_enabled.load(AtomicOrdering::Acquire),
            disk_edit_ledger,
            "edit_ledger_enabled must match final config.json on disk"
        );

        // Malformed config.json fails closed on set_config_key without modifying disk.
        let malformed = "{broken-json";
        std::fs::write(state.config_store().path(), malformed).unwrap();
        assert!(state
            .set_config_key("general.autoSave", json!(true), None, false)
            .is_err());
        assert_eq!(
            std::fs::read_to_string(state.config_store().path()).unwrap(),
            malformed
        );

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn concurrent_plugin_trust_updates_persist_latest_state_and_do_not_block_in_memory_checks() {
        let (root, state) = temp_env("concurrent-trust-registry");
        let state = Arc::new(state);
        assert_eq!(classify_rpc_lane("revokePlugin"), RpcLane::Io);

        // 1. Holding trust_persist_lock (simulating slow disk write) must NOT block in-memory policy checks.
        let persist_guard = state.trust_persist_lock.lock().unwrap();
        let (eval_tx, eval_rx) = std::sync::mpsc::channel();
        let st_eval = Arc::clone(&state);
        let eval_thread = std::thread::spawn(move || {
            let decision = st_eval.evaluate_rpc_plugin_run_policy("demo", "demo.cmd", true);
            let _ = eval_tx.send(decision.verdict);
        });
        assert!(
            eval_rx
                .recv_timeout(std::time::Duration::from_secs(2))
                .is_ok(),
            "in-memory policy check must not block while trust persistence lock is held"
        );
        eval_thread.join().unwrap();
        drop(persist_guard);

        // 2. Rapid concurrent alternating approvals, revocations, dev-mode, program, and PTY approvals.
        let demo_dir = root.join("plugins").join("demo");
        std::fs::create_dir_all(&demo_dir).unwrap();
        std::fs::write(demo_dir.join("plugin.js"), "export default { id: 'demo' };").unwrap();
        let digest = PolicyDecisionEngine::sha256_plugin_dir(&demo_dir).unwrap();

        let barrier = Arc::new(std::sync::Barrier::new(4));
        std::thread::scope(|s| {
            let st1 = Arc::clone(&state);
            let b1 = Arc::clone(&barrier);
            let d1 = digest.clone();
            s.spawn(move || {
                b1.wait();
                for _ in 0..12 {
                    let _ = st1.dispatch(&req("approvePlugin", json!(["demo", d1, ["llm"]])));
                    let _ = st1.dispatch(&req("setPluginDevMode", json!(["demo", true])));
                }
            });
            let st2 = Arc::clone(&state);
            let b2 = Arc::clone(&barrier);
            s.spawn(move || {
                b2.wait();
                for _ in 0..12 {
                    let _ = st2.dispatch(&req("revokePlugin", json!(["demo"])));
                }
            });
            let st3 = Arc::clone(&state);
            let b3 = Arc::clone(&barrier);
            s.spawn(move || {
                b3.wait();
                for i in 0..10 {
                    let _ = st3.dispatch(&req("approveProgram", json!([format!("tool{i}")])));
                }
            });
            let st4 = Arc::clone(&state);
            let b4 = Arc::clone(&barrier);
            s.spawn(move || {
                b4.wait();
                let _ = st4.dispatch(&req("approvePty", json!([])));
            });
        });

        // Final explicit revoke after concurrent storm must survive restart.
        let _ = state.dispatch(&req("approvePlugin", json!(["demo", digest, ["llm"]])));
        let revoke_resp = state.dispatch(&req("revokePlugin", json!(["demo"])));
        assert!(revoke_resp.ok);

        let in_memory_json = serde_json::to_value(state.policy.lock().unwrap().registry()).unwrap();
        let disk_raw = std::fs::read_to_string(root.join("trust-registry.json")).unwrap();
        let disk_json: Value = serde_json::from_str(&disk_raw).unwrap();
        assert_eq!(
            disk_json, in_memory_json,
            "trust-registry.json on disk must match final in-memory policy state"
        );

        // Simulate restart: revoked plugin must remain revoked.
        let restarted = CoreState::new(
            RuntimeEnv {
                data_dir: root.clone(),
                instance_id: "test-restart".to_string(),
            },
            None,
        );
        let eval_after_restart = restarted.dispatch(&req("evaluatePluginLoad", json!(["demo"])));
        assert!(eval_after_restart.ok);
        assert_eq!(eval_after_restart.result.unwrap()["allowed"], json!(false));

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn trust_persistence_failure_during_load_and_reload_is_surfaced_and_audited() {
        let (root, state) = temp_env("trust-persist-error");
        let demo_dir = root.join("plugins").join("demo");
        std::fs::create_dir_all(&demo_dir).unwrap();
        std::fs::write(demo_dir.join("plugin.js"), "export default { v: 1 };").unwrap();
        let h1 = PolicyDecisionEngine::sha256_plugin_dir(&demo_dir).unwrap();
        assert!(
            state
                .dispatch(&req("approvePlugin", json!(["demo", h1, ["llm"]])))
                .ok
        );

        // Tamper with plugin and make trust-registry.json unwritable by replacing it with a directory.
        std::fs::write(demo_dir.join("plugin.js"), "export default { v: 2 };").unwrap();
        let trust_path = root.join("trust-registry.json");
        let _ = std::fs::remove_file(&trust_path);
        std::fs::create_dir_all(&trust_path).unwrap();

        let load_resp = state.dispatch(&req("evaluatePluginLoad", json!(["demo"])));
        assert!(load_resp.ok);
        let load_res = load_resp.result.unwrap();
        assert_eq!(load_res["ruleId"], json!("plugin.load.hash_mismatch"));
        assert!(
            load_res["persistError"]
                .as_str()
                .map(|s| !s.is_empty())
                .unwrap_or(false),
            "evaluatePluginLoad must surface persistError on trust write failure: {load_res:?}"
        );
        let audit_after_load = state.policy.lock().unwrap().audit_log();
        assert!(
            audit_after_load
                .iter()
                .any(|d| d.rule_id == "trust.persist.failed"),
            "audit log must record trust.persist.failed on load"
        );

        // Re-approve in memory at h2, tamper to v3, and verify reload evaluation also records failure.
        let h2 = PolicyDecisionEngine::sha256_plugin_dir(&demo_dir).unwrap();
        {
            let mut engine = state.policy.lock().unwrap();
            engine.approve_plugin_with_permissions("demo", &h2, &["llm".to_string()]);
        }
        std::fs::write(demo_dir.join("plugin.js"), "export default { v: 3 };").unwrap();
        let before_count = state
            .policy
            .lock()
            .unwrap()
            .audit_log()
            .iter()
            .filter(|d| d.rule_id == "trust.persist.failed")
            .count();
        let reload_decision = state.evaluate_plugin_reload_policy("demo", &demo_dir);
        assert_eq!(reload_decision.rule_id, "plugin.reload.hash_changed");
        let after_count = state
            .policy
            .lock()
            .unwrap()
            .audit_log()
            .iter()
            .filter(|d| d.rule_id == "trust.persist.failed")
            .count();
        assert_eq!(
            after_count,
            before_count + 1,
            "evaluate_plugin_reload_policy must record trust.persist.failed when save fails"
        );

        let _ = std::fs::remove_dir_all(root);
    }
}
