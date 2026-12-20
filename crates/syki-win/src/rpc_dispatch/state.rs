//! Core RPC dispatcher for `#04` (config, session, note I/O, folder scan,
//! conflict-checked saves, active file watcher push events, and shell/dialogs).

#[allow(unused_imports)]
use std::collections::{HashMap, HashSet, VecDeque};
#[allow(unused_imports)]
use std::path::{Path, PathBuf};
#[allow(unused_imports)]
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering as AtomicOrdering};
#[allow(unused_imports)]
use std::sync::{Arc, Condvar, Mutex, RwLock, Weak};

#[allow(unused_imports)]
use serde_json::{json, Value};
#[allow(unused_imports)]
use syki_core::notes::{
    is_sha256_hex, note_payload_from_decoded as loaded_note_to_json_with_sig, save_result_json,
    save_result_json_with_sig, FolderScanOptions,
};
#[allow(unused_imports)]
use syki_core::policy::{PolicyDecisionEngine, PolicyVerdict, TrustRegistry};
#[allow(unused_imports)]
use syki_core::rpc::{RpcEvent, RpcRequest, RpcResponse, RuntimeEnv};
#[allow(unused_imports)]
use syki_core::rpc_router::{
    dispatch_core_rpc, param_bool, param_json_str, param_str, param_str_vec, param_u64,
    param_value, resolve_search_roots, PlatformRpcHost,
};
#[allow(unused_imports)]
use syki_core::search::{
    filtered_file_paths_for_roots, normalize_path_key, normalize_path_key_str,
    search_roots_parallel, upsert_search_cache_file, ScrapFilter, SearchResult,
};
#[allow(unused_imports)]
use syki_core::semindex::{
    embed_local_hash, inspect_local_semantic_index_status, invalidate_semantic_freshness_cache,
    invalidate_semantic_freshness_cache_for_path, is_semantic_index_fresh_cached,
    prune_all_semantic_index_generations, resolve_active_index_info, root_index_dir,
    semantic_status, sync_local_semantic_index_if_stale_with_progress,
    update_local_semantic_index_with_progress, MmapVectorIndex, SEMANTIC_CANCELLED_ERR,
};
#[allow(unused_imports)]
use syki_core::storage::config::{resolve_config_with_defaults, AutoDetectHints};
#[allow(unused_imports)]
use syki_core::storage::note::cyrb53_utf16_sig;
#[allow(unused_imports)]
use syki_core::storage::{
    normalize_fs_path, ActiveFileWatcher, ConfigStore, JsonConfigStore, NoteFileStore, ScrapStore,
    SessionStore, StorageError, TextSignature,
};

#[allow(unused_imports)]
use crate::webview_host::HostHandle;
#[allow(unused_imports)]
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

pub(super) fn parse_edit_ledger_from_json(raw: &str) -> bool {
    serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|cfg| cfg.pointer("/general/editLedger").and_then(Value::as_bool))
        .unwrap_or(false)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct FileStamp {
    pub(super) len: u64,
    pub(super) modified: Option<std::time::SystemTime>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct SemanticIndexStamp {
    pub(super) index_dir: PathBuf,
    pub(super) generation: Option<String>,
    pub(super) snapshot_dir: PathBuf,
    pub(super) vec_path: PathBuf,
    pub(super) meta_path: PathBuf,
    pub(super) vec_file: FileStamp,
    pub(super) meta_file: FileStamp,
}

pub(super) const MAX_CACHED_SEMANTIC_INDEXES: usize = 8;
const MAX_PENDING_SEMANTIC_REFRESHES: usize = 16;
pub(super) const MAX_CACHED_DISK_SIGS: usize = 128;
pub(super) const MAX_CHECK_FILES_DISK_SIG_BATCH: usize = 30;

/// Thread-safe registry that allocates an isolated cancellation token per semantic
/// indexing job so cancellation only aborts active work and never sticks globally.
pub(crate) struct SemanticCancelRegistry {
    next_id: AtomicU64,
    tokens: Mutex<HashMap<u64, Arc<AtomicBool>>>,
}

impl SemanticCancelRegistry {
    pub(super) fn new() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            tokens: Mutex::new(HashMap::new()),
        }
    }

    pub(super) fn register(self: &Arc<Self>) -> SemanticCancelGuard {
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

    pub(super) fn cancel_all(&self) {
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
    pub(super) fn active_count(&self) -> usize {
        self.tokens.lock().unwrap_or_else(|e| e.into_inner()).len()
    }
}

pub(super) struct SemanticCancelGuard {
    registry: Arc<SemanticCancelRegistry>,
    id: u64,
    token: Arc<AtomicBool>,
}

impl SemanticCancelGuard {
    pub(super) fn token(&self) -> &AtomicBool {
        &self.token
    }
}

impl Drop for SemanticCancelGuard {
    fn drop(&mut self) {
        self.registry.unregister(self.id);
    }
}

pub(super) struct SemanticRefreshState {
    pending: VecDeque<(PathBuf, PathBuf, (String, String))>,
    pending_keys: HashSet<(String, String)>,
    active_jobs: usize,
    worker_spawned: bool,
    shutdown: bool,
}

/// Bounded, lazily initialized single-worker coordinator that coalesces asynchronous
/// semantic index refreshes off the interactive `searchScrapsSemantic` query path.
pub(crate) struct SemanticRefreshCoordinator {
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

    pub(super) fn emit_event(
        event_sender: &Arc<Mutex<Option<EventSender>>>,
        topic: &str,
        payload: Value,
    ) {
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

    pub(super) fn cancel_pending(&self) {
        let (lock, cvar) = &*self.inner;
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        state.pending.clear();
        state.pending_keys.clear();
        if state.active_jobs == 0 {
            cvar.notify_all();
        }
    }

    pub(super) fn schedule(&self, root_dir: PathBuf, index_dir: PathBuf) {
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
    pub(super) fn wait_idle(&self) {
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

pub(super) struct CachedDiskSig {
    path_key: String,
    stamp: FileStamp,
    sig: String,
}

pub(crate) struct DiskSigCache {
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
    pub(super) fn len(&self) -> usize {
        self.entries.len()
    }
}

pub(super) struct CachedSemanticIndex {
    stamp: SemanticIndexStamp,
    pub(super) index: Arc<MmapVectorIndex>,
}

pub(crate) struct SemanticIndexCache {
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
    pub(super) fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    pub(super) fn is_none(&self) -> bool {
        self.entries.is_empty()
    }

    #[cfg(test)]
    pub(super) fn is_some(&self) -> bool {
        !self.entries.is_empty()
    }

    #[cfg(test)]
    pub(super) fn as_ref(&self) -> Option<&CachedSemanticIndex> {
        self.entries.last()
    }
}

pub(super) fn resolve_search_roots_param(
    params: &Value,
    index: usize,
    default_dir: &Path,
) -> Result<Vec<PathBuf>, String> {
    resolve_search_roots(params, index, default_dir, dialogs::validate_local_path)
}

pub(super) fn read_file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = std::fs::metadata(path).ok()?;
    Some(FileStamp {
        len: meta.len(),
        modified: meta.modified().ok(),
    })
}

pub(super) fn read_semantic_index_stamp(index_dir: &Path) -> Option<SemanticIndexStamp> {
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

/// In-memory per-path mutex table for serializing concurrent note writes to the same file
/// without creating lock files on disk or blocking parallel writes to different files.
pub(crate) struct PathLockTable {
    locks: Mutex<HashMap<String, Weak<Mutex<()>>>>,
}

impl PathLockTable {
    fn new() -> Self {
        Self {
            locks: Mutex::new(HashMap::new()),
        }
    }

    pub(super) fn lock_for(&self, path: &Path) -> Arc<Mutex<()>> {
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

/// Partitioned workspace, file-watch, path-lock, edit-ledger, and disk-signature state handle.
pub(crate) struct WorkspaceState {
    pub(crate) env: RuntimeEnv,
    pub(crate) note_path_locks: PathLockTable,
    pub(crate) watcher: Mutex<Option<ActiveFileWatcher>>,
    pub(crate) active_note_dir: Mutex<Option<PathBuf>>,
    pub(crate) authorized_note_dirs: Mutex<HashSet<PathBuf>>,
    pub(crate) startup_file: Mutex<Option<PathBuf>>,
    pub(crate) edit_ledger_enabled: AtomicBool,
    pub(crate) edit_ledger_dir_ready: AtomicBool,
    pub(crate) disk_sig_cache: Arc<Mutex<DiskSigCache>>,
    #[cfg(test)]
    pub(crate) disk_sig_reads: std::sync::atomic::AtomicUsize,
}

/// Partitioned config, session, and nerve persistence state handle.
pub(crate) struct ConfigSessionState {
    pub(crate) config_store: JsonConfigStore,
    pub(crate) config_write_lock: Mutex<()>,
    pub(crate) session_store: SessionStore,
    pub(crate) nerve_lock: RwLock<()>,
}

/// Partitioned policy engine and trust-registry state handle.
pub(crate) struct PolicyTrustState {
    pub(crate) policy: Arc<Mutex<PolicyDecisionEngine>>,
    pub(crate) trust_revision: AtomicU64,
    pub(crate) trust_persist_lock: Mutex<u64>,
}

/// Partitioned semantic search index and background refresh state handle.
pub(crate) struct SearchSemanticState {
    pub(crate) semantic_index: Arc<Mutex<SemanticIndexCache>>,
    pub(crate) semantic_cancel: Arc<SemanticCancelRegistry>,
    pub(crate) semantic_refresh: SemanticRefreshCoordinator,
    #[cfg(test)]
    pub(crate) semantic_index_loads: std::sync::atomic::AtomicUsize,
}

/// Partitioned AI / LLM request cancellation state handle.
pub(crate) struct AiLlmState {
    pub(crate) llm_cancel: Arc<llm::LlmCancelRegistry>,
}

/// Partitioned Win32 / WebView2 host, event-sender, lifecycle guard, and print-preview state handle.
pub(crate) struct HostUiState {
    pub(crate) event_sender: Arc<Mutex<Option<EventSender>>>,
    pub(crate) host_handle: Mutex<Option<HostHandle>>,
    pub(crate) task_guard: Mutex<Option<host_lifecycle::ActiveTaskGuard>>,
    pub(crate) print_preview: printing::PrintPreviewStore,
}

/// Partitioned shell pipe, PTY manager, and meeting audio recorder state handle.
pub(crate) struct MediaPtyState {
    pub(crate) shell_pipe: shell_pipe::ShellPipeManager,
    pub(crate) pty_mgr: pty::PtyManager,
    pub(crate) meeting: meeting_audio::MeetingRecorder,
}

/// Shared backend state for the single-window Win32 + WebView2 host,
/// partitioned into domain-owned state handles.
pub struct CoreState {
    pub(crate) workspace: WorkspaceState,
    pub(crate) config_session: ConfigSessionState,
    pub(crate) policy_trust: PolicyTrustState,
    pub(crate) search_semantic: SearchSemanticState,
    pub(crate) ai_llm: AiLlmState,
    pub(crate) host_ui: HostUiState,
    pub(crate) media_pty: MediaPtyState,
}

impl CoreState {
    #[allow(dead_code)]
    pub(crate) fn workspace(&self) -> &WorkspaceState {
        &self.workspace
    }
    #[allow(dead_code)]
    pub(crate) fn config_session(&self) -> &ConfigSessionState {
        &self.config_session
    }
    #[allow(dead_code)]
    pub(crate) fn policy_trust(&self) -> &PolicyTrustState {
        &self.policy_trust
    }
    #[allow(dead_code)]
    pub(crate) fn search_semantic(&self) -> &SearchSemanticState {
        &self.search_semantic
    }
    #[allow(dead_code)]
    pub(crate) fn ai_llm(&self) -> &AiLlmState {
        &self.ai_llm
    }
    #[allow(dead_code)]
    pub(crate) fn host_ui(&self) -> &HostUiState {
        &self.host_ui
    }
    #[allow(dead_code)]
    pub(crate) fn media_pty(&self) -> &MediaPtyState {
        &self.media_pty
    }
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
            workspace: WorkspaceState {
                env,
                note_path_locks: PathLockTable::new(),
                watcher: Mutex::new(None),
                active_note_dir: Mutex::new(initial_note_dir),
                authorized_note_dirs: Mutex::new(HashSet::new()),
                startup_file: Mutex::new(startup_file),
                edit_ledger_enabled: AtomicBool::new(edit_ledger_enabled),
                edit_ledger_dir_ready: AtomicBool::new(false),
                disk_sig_cache: Arc::new(Mutex::new(DiskSigCache::new())),
                #[cfg(test)]
                disk_sig_reads: std::sync::atomic::AtomicUsize::new(0),
            },
            config_session: ConfigSessionState {
                config_store,
                config_write_lock: Mutex::new(()),
                session_store,
                nerve_lock: RwLock::new(()),
            },
            policy_trust: PolicyTrustState {
                policy: Arc::new(Mutex::new(PolicyDecisionEngine::new(trust_registry))),
                trust_revision: AtomicU64::new(0),
                trust_persist_lock: Mutex::new(0),
            },
            search_semantic: SearchSemanticState {
                semantic_index,
                semantic_cancel,
                semantic_refresh,
                #[cfg(test)]
                semantic_index_loads: std::sync::atomic::AtomicUsize::new(0),
            },
            ai_llm: AiLlmState {
                llm_cancel: Arc::new(llm::LlmCancelRegistry::new()),
            },
            host_ui: HostUiState {
                event_sender,
                host_handle: Mutex::new(None),
                task_guard: Mutex::new(None),
                print_preview: printing::PrintPreviewStore::new(),
            },
            media_pty: MediaPtyState {
                shell_pipe: shell_pipe::ShellPipeManager::new(),
                pty_mgr,
                meeting: meeting_audio::MeetingRecorder::new(),
            },
        };
        if let Some(dir) = state.active_note_dir() {
            state.authorize_note_dir(&dir);
        }
        if let Ok(raw_session) = std::fs::read_to_string(state.config_session.session_store.path())
        {
            state.record_authorized_note_dirs_from_session_json(&raw_session);
        }
        prune_all_semantic_index_generations(&state.workspace.env.data_dir);
        state
    }

    pub(super) fn check_file_disk_sig(&self, raw_path: &str) -> Value {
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
            let mut guard = self
                .workspace
                .disk_sig_cache
                .lock()
                .expect("disk_sig_cache mutex");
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
                self.workspace
                    .disk_sig_reads
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let sig = cyrb53_utf16_sig(&content);
                if stamp.modified.is_some() {
                    let mut guard = self
                        .workspace
                        .disk_sig_cache
                        .lock()
                        .expect("disk_sig_cache mutex");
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

    pub(super) fn clear_semantic_index_cache(&self) {
        let mut guard = self
            .search_semantic
            .semantic_index
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.clear();
    }

    pub(super) fn clear_disk_sig_cache(&self) {
        let mut guard = self
            .workspace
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
        self.host_ui.print_preview.clear();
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
        let mut watcher_guard = self
            .workspace
            .watcher
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *watcher_guard = None;
    }

    pub(super) fn evict_semantic_index(&self, index_dir: &Path) {
        let mut guard = self
            .search_semantic
            .semantic_index
            .lock()
            .expect("semantic_index mutex");
        guard.remove(index_dir);
    }

    pub(super) fn cached_semantic_index_if_fresh(
        &self,
        index_dir: &Path,
    ) -> Option<(Arc<MmapVectorIndex>, SemanticIndexStamp)> {
        let stamp = read_semantic_index_stamp(index_dir)?;
        let guard = self
            .search_semantic
            .semantic_index
            .lock()
            .expect("semantic_index mutex");
        guard
            .get_if_fresh(index_dir, &stamp)
            .map(|idx| (idx, stamp))
    }

    pub(super) fn load_or_cache_semantic_index(
        &self,
        index_dir: &Path,
    ) -> Option<Arc<MmapVectorIndex>> {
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
                let mut guard = self
                    .search_semantic
                    .semantic_index
                    .lock()
                    .expect("semantic_index mutex");
                if let Some(idx) = guard.get_and_touch(index_dir, &stamp) {
                    return (!idx.is_empty()).then_some(idx);
                }
            }
            let require_manifest = stamp.generation.is_some();
            match MmapVectorIndex::open_mmap_snapshot(&stamp.snapshot_dir, require_manifest) {
                Ok(idx) => {
                    #[cfg(test)]
                    self.search_semantic
                        .semantic_index_loads
                        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    if idx.is_empty() {
                        return None;
                    }
                    let arc = Arc::new(idx);
                    let mut guard = self
                        .search_semantic
                        .semantic_index
                        .lock()
                        .expect("semantic_index mutex");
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

    pub(super) fn save_trust_registry(&self, registry: &TrustRegistry) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(registry)
            .map_err(|e| format!("failed to serialize trust registry: {e}"))?;
        let path = self.workspace.env.data_dir.join("trust-registry.json");
        syki_core::storage::atomic::write_atomic_bytes(&path, &bytes)
            .map_err(|e| format!("failed to save trust registry: {e}"))
    }

    pub(super) fn bump_trust_revision(&self) {
        self.policy_trust
            .trust_revision
            .fetch_add(1, AtomicOrdering::AcqRel);
    }

    /// Serializes trust-registry writes to disk without holding `self.policy_trust.policy` during disk I/O,
    /// always persisting the latest in-memory registry revision so older snapshots cannot
    /// overwrite newer trust decisions.
    pub(super) fn persist_latest_trust_registry(&self) -> Result<(), String> {
        let mut last_persisted = self
            .policy_trust
            .trust_persist_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let (current_rev, snapshot) = {
            let engine = self
                .policy_trust
                .policy
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let rev = self
                .policy_trust
                .trust_revision
                .load(AtomicOrdering::Acquire);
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
        &self.config_session.config_store
    }

    pub(super) fn apply_saved_config_behaviors(
        &self,
        raw: &str,
        host_override: Option<&HostHandle>,
        emit_changed_key: Option<Option<&str>>,
    ) {
        self.workspace
            .edit_ledger_enabled
            .store(parse_edit_ledger_from_json(raw), AtomicOrdering::Release);
        let tray_resident = crate::webview_host::parse_tray_resident_from_json(raw);
        let stored_handle = self
            .host_ui
            .host_handle
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(h) = host_override.or(stored_handle.as_ref()) {
            h.set_tray_resident(tray_resident);
            h.update_cached_config(raw, self.config_session.config_store.path());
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
                .host_ui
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
            .config_session
            .config_write_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        self.config_session.config_store.save_raw(raw)?;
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
            .config_session
            .config_write_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let next = self.config_session.config_store.update_key(key, value)?;
        self.apply_saved_config_behaviors(&next, host_override, emit_changed.then_some(Some(key)));
        Ok(next)
    }

    pub fn print_preview_store(&self) -> printing::PrintPreviewStore {
        self.host_ui.print_preview.clone()
    }

    pub fn active_note_dir(&self) -> Option<PathBuf> {
        self.workspace
            .active_note_dir
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub(super) fn authorize_note_dir(&self, dir: &Path) {
        if dir.as_os_str().is_empty() {
            return;
        }
        if let Ok(canon) = std::fs::canonicalize(dir) {
            if canon.is_dir() {
                self.workspace
                    .authorized_note_dirs
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(canon);
            }
        }
    }

    pub(super) fn authorize_note_dir_from_file(&self, path: &Path) {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            self.authorize_note_dir(parent);
        }
    }

    pub(super) fn record_authorized_note_dirs_from_session_json(&self, raw: &str) {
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

    pub(super) fn set_active_note_dir_from_file(&self, path: &Path) {
        let dir = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .map(Path::to_path_buf);
        {
            let guard = self
                .workspace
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
            .workspace
            .active_note_dir
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = dir;
    }

    pub(super) fn clear_active_note_dir(&self) {
        *self
            .workspace
            .active_note_dir
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
    }

    pub(super) fn allowed_asset_roots(&self) -> Vec<PathBuf> {
        let mut roots = vec![self.workspace.env.data_dir.clone()];
        if let Some(note_dir) = self.active_note_dir() {
            roots.push(note_dir);
        }
        roots.push(ScrapStore::resolve_scrap_dir(
            &self.config_session.config_store.scrap_dir(),
        ));
        roots
    }

    pub(super) fn authorized_drawing_roots(&self) -> Vec<PathBuf> {
        let mut roots = Vec::new();
        for root in self.allowed_asset_roots() {
            if let Ok(canon) = std::fs::canonicalize(&root) {
                if !roots.contains(&canon) {
                    roots.push(canon);
                }
            }
        }
        let guard = self
            .workspace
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

    pub(super) fn resolve_drawing_note_dir(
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

    pub(super) fn resolve_default_folder_dir(&self, override_dir: Option<&str>) -> Option<PathBuf> {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Some(raw) = override_dir.map(str::trim).filter(|s| !s.is_empty()) {
            candidates.push(ScrapStore::resolve_scrap_dir(Path::new(raw)));
        }
        if let Ok(raw_cfg) = self.config_session.config_store.load_raw() {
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
        let scrap = ScrapStore::resolve_scrap_dir(&self.config_session.config_store.scrap_dir());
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
            let mut engine = self
                .policy_trust
                .policy
                .lock()
                .unwrap_or_else(|e| e.into_inner());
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
                self.policy_trust
                    .policy
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .record_trust_persist_error(id, &err);
            }
        }
        decision
    }

    pub(super) fn evaluate_shell_pipe_policy(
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
                    .policy_trust
                    .policy
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .evaluate_program_exec("", &[]);
                return Err((Some(decision), reason));
            }
        };

        let (program, args) = parsed.policy_target();
        let decision = self
            .policy_trust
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
        self.policy_trust
            .policy
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .evaluate_rpc_plugin_run(plugin_id, command_id, expose_rpc)
    }

    pub(super) fn read_note_fast_and_cache_sig(&self, path: &Path) -> Result<Value, StorageError> {
        let stamp = read_file_stamp(path).filter(|s| s.modified.is_some());
        let loaded = NoteFileStore::read_note_fast(path)?;
        let sig = cyrb53_utf16_sig(&loaded.content);
        if let Some(stamp) = stamp {
            let mut guard = self
                .workspace
                .disk_sig_cache
                .lock()
                .expect("disk_sig_cache mutex");
            guard.insert(normalize_path_key(path), stamp, sig.clone());
        }
        Ok(loaded_note_to_json_with_sig(&loaded, sig))
    }

    pub(super) fn write_note_and_invalidate(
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
                        let mut guard = self
                            .workspace
                            .disk_sig_cache
                            .lock()
                            .expect("disk_sig_cache mutex");
                        guard.insert(path_key, stamp, sig.clone());
                    } else {
                        let mut guard = self
                            .workspace
                            .disk_sig_cache
                            .lock()
                            .expect("disk_sig_cache mutex");
                        guard.remove(&path_key);
                    }
                } else {
                    let mut guard = self
                        .workspace
                        .disk_sig_cache
                        .lock()
                        .expect("disk_sig_cache mutex");
                    guard.remove(&path_key);
                }
                self.set_active_note_dir_from_file(path);
                let scrap_dir = self.config_session.config_store.scrap_dir();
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

    pub(super) fn render_pdf_via_cdp(
        &self,
        opts_val: Value,
        method_name: &str,
    ) -> Result<Vec<u8>, String> {
        let settings: printing::PrintSettings = match opts_val {
            Value::String(s) => serde_json::from_str(&s).unwrap_or_default(),
            other => serde_json::from_value(other).unwrap_or_default(),
        };
        let cdp_params = settings.cdp_params()?;
        let handle = self
            .host_ui
            .host_handle
            .lock()
            .expect("host_handle mutex")
            .clone();
        let Some(h) = handle else {
            return Err(format!("{method_name} requires active WebView2 host"));
        };
        h.call_devtools_protocol("Page.printToPDF", &cdp_params.to_string())
            .and_then(|raw| printing::decode_pdf_result(&raw))
    }

    pub(super) fn check_pty_open_policy(&self) -> Result<(), String> {
        let decision = self
            .policy_trust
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
    pub(super) fn start_pty_session(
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
            .host_ui
            .event_sender
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let task_guard = self.acquire_task_guard();
        match self.media_pty.pty_mgr.start_session_with_options(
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
        crate::ui_locale::UiLocale::load_from_data_dir(&self.workspace.env.data_dir)
    }

    pub fn set_event_sender(&self, sender: EventSender) {
        *self
            .host_ui
            .event_sender
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(sender);
    }

    pub fn set_host_handle(&self, handle: HostHandle) {
        self.set_event_sender(handle.event_sender.clone());
        *self
            .host_ui
            .task_guard
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(handle.task_guard.clone());
        *self
            .host_ui
            .host_handle
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(handle);
    }

    pub(super) fn acquire_task_guard(&self) -> Option<host_lifecycle::TaskGuardToken> {
        self.host_ui
            .task_guard
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(host_lifecycle::ActiveTaskGuard::acquire)
    }

    pub fn get_config_raw(&self) -> Result<String, syki_core::storage::StorageError> {
        self.config_session.config_store.load_raw()
    }

    pub fn save_config_merged(
        &self,
        patch_json: &str,
        host_override: Option<&HostHandle>,
        emit_changed: bool,
    ) -> Result<String, syki_core::storage::StorageError> {
        let _guard = self
            .config_session
            .config_write_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let merged = self
            .config_session
            .config_store
            .merge_save_raw(patch_json)?;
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

    pub(super) fn ensure_watcher_and_watch(&self, path: &Path) -> Result<(), String> {
        let mut guard = self
            .workspace
            .watcher
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            let sender_slot = self
                .host_ui
                .event_sender
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            let disk_sig_cache = Arc::clone(&self.workspace.disk_sig_cache);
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
        &self.config_session.config_store
    }

    fn session_store(&self) -> &SessionStore {
        &self.config_session.session_store
    }

    fn app_info(&self) -> Value {
        json!({
            "version": syki_core::APP_VERSION,
            "os": "windows",
            "arch": std::env::consts::ARCH,
            "dataDir": self.workspace.env.data_dir,
            "instanceId": self.workspace.env.instance_id,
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

    fn on_session_saved(&self) {
        let handle_opt = self
            .host_ui
            .host_handle
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(h) = handle_opt {
            let preview = self
                .config_session
                .session_store
                .load_active_tab_preview(crate::webview_host::BOOT_MEMBRANE_MAX_PREVIEW_BYTES);
            h.update_cached_session_preview(preview, self.config_session.session_store.path());
        }
    }

    fn take_startup_file(&self) -> Option<PathBuf> {
        self.workspace
            .startup_file
            .lock()
            .expect("startup_file mutex")
            .take()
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
        let path_lock = self.workspace.note_path_locks.lock_for(p);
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
                        let mut guard = self
                            .workspace
                            .disk_sig_cache
                            .lock()
                            .expect("disk_sig_cache mutex");
                        guard.get_and_touch(&path_key, &stamp)
                    } else {
                        None
                    };
                    let (existing_cyrb, raw_bytes) = match cached_sig {
                        Some(sig) => (sig, None),
                        None => match std::fs::read(p) {
                            Ok(raw) => {
                                #[cfg(test)]
                                self.workspace
                                    .disk_sig_reads
                                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                                let (decoded, _) = NoteFileStore::decode_bytes(&raw);
                                let sig = cyrb53_utf16_sig(&decoded);
                                if stamp.modified.is_some() {
                                    let mut guard = self
                                        .workspace
                                        .disk_sig_cache
                                        .lock()
                                        .expect("disk_sig_cache mutex");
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
                                self.workspace
                                    .disk_sig_reads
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
        let guard = self.workspace.watcher.lock().expect("watcher mutex");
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
        if let Some(h) = self
            .host_ui
            .host_handle
            .lock()
            .expect("host_handle mutex")
            .as_ref()
        {
            h.minimize();
        }
        RpcResponse::ok(id, json!(true))
    }

    fn toggle_maximize(&self, id: &str) -> RpcResponse {
        if let Some(h) = self
            .host_ui
            .host_handle
            .lock()
            .expect("host_handle mutex")
            .as_ref()
        {
            h.toggle_maximize();
        }
        RpcResponse::ok(id, json!(true))
    }

    fn toggle_fullscreen(&self, id: &str) -> RpcResponse {
        if let Some(h) = self
            .host_ui
            .host_handle
            .lock()
            .expect("host_handle mutex")
            .as_ref()
        {
            h.toggle_maximize();
        }
        RpcResponse::ok(id, json!(true))
    }

    fn close_window(&self, id: &str) -> RpcResponse {
        if let Some(h) = self
            .host_ui
            .host_handle
            .lock()
            .expect("host_handle mutex")
            .as_ref()
        {
            h.hide_to_tray();
        }
        RpcResponse::ok(id, json!(true))
    }

    fn force_quit(&self, id: &str) -> RpcResponse {
        self.media_pty.pty_mgr.close_all();
        if let Some(h) = self
            .host_ui
            .host_handle
            .lock()
            .expect("host_handle mutex")
            .as_ref()
        {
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

pub(super) fn resolve_anchor_path(raw: &str, note_dir: &str) -> Result<PathBuf, String> {
    syki_core::open_target::resolve_anchor_path(raw, note_dir)
}

pub(super) fn param_decision_choices(
    params: &Value,
    idx: usize,
    key: &str,
) -> Vec<llm::DecisionChoice> {
    let Some(val) = param_value(params, idx, key) else {
        return Vec::new();
    };
    match val {
        Value::String(s) => serde_json::from_str(&s).unwrap_or_default(),
        Value::Array(_) => serde_json::from_value(val).unwrap_or_default(),
        _ => Vec::new(),
    }
}

pub(super) fn run_program_direct_async(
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

pub(super) fn extract_host_port(base_url: &str) -> String {
    let s = base_url.trim();
    if s.is_empty() {
        return String::new();
    }
    let after_scheme = s.split("://").nth(1).unwrap_or(s);
    after_scheme.split('/').next().unwrap_or("").to_string()
}

pub(super) fn is_local_host(host_port: &str) -> bool {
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

pub(super) fn sendto_cmd_path() -> Option<PathBuf> {
    let appdata = std::env::var_os("APPDATA")?;
    Some(
        PathBuf::from(appdata)
            .join("Microsoft")
            .join("Windows")
            .join("SendTo")
            .join("syki.cmd"),
    )
}

pub(super) fn parse_export_plain_text_params(params: &Value) -> (String, String, Option<String>) {
    let content = param_str(params, 0, "content").unwrap_or_default();
    let encoding = param_str(params, 1, "encoding")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "UTF-8".into());
    let suggested = param_str(params, 2, "suggestedName").filter(|s| !s.trim().is_empty());
    (content, encoding, suggested)
}

pub(super) fn write_exported_plain_text(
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

pub(super) fn resolve_note_folder(env: &RuntimeEnv, folder: &str) -> PathBuf {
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

pub(super) fn unique_note_path(dir: &Path, suggested_name: &str) -> PathBuf {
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

pub(super) fn resolve_dropped_file_in_dirs(name: &str, size: u64, dirs_raw: &str) -> String {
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
pub(super) fn scan_folder_entries(root: &Path) -> Vec<syki_core::notes::FolderEntry> {
    syki_core::notes::scan_folder_entries(root, &WIN_FOLDER_SCAN_OPTIONS)
}
