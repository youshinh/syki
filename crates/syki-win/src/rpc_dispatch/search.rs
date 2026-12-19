use super::*;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FileStamp {
    pub(crate) len: u64,
    pub(crate) modified: Option<std::time::SystemTime>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SemanticIndexStamp {
    index_dir: PathBuf,
    generation: Option<String>,
    snapshot_dir: PathBuf,
    vec_path: PathBuf,
    meta_path: PathBuf,
    vec_file: FileStamp,
    meta_file: FileStamp,
}

pub(crate) struct SemanticCancelRegistry {
    next_id: AtomicU64,
    tokens: Mutex<HashMap<u64, Arc<AtomicBool>>>,
}

impl SemanticCancelRegistry {
    pub(crate) fn new() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            tokens: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn register(self: &Arc<Self>) -> SemanticCancelGuard {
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

    pub(super) fn unregister(&self, id: u64) {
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

pub(crate) struct SemanticCancelGuard {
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

struct SemanticRefreshState {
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
    pub(crate) fn new(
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
    pub(crate) fn wait_idle(&self) {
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

pub(crate) struct CachedSemanticIndex {
    pub(crate) stamp: SemanticIndexStamp,
    pub(crate) index: Arc<MmapVectorIndex>,
}

pub(crate) struct SemanticIndexCache {
    pub(crate) entries: Vec<CachedSemanticIndex>,
}

impl SemanticIndexCache {
    pub(crate) fn new() -> Self {
        Self {
            entries: Vec::new(),
        }
    }

    pub(super) fn get_if_fresh(
        &self,
        index_dir: &Path,
        stamp: &SemanticIndexStamp,
    ) -> Option<Arc<MmapVectorIndex>> {
        self.entries
            .iter()
            .find(|e| e.stamp.index_dir == index_dir && e.stamp == *stamp)
            .map(|e| Arc::clone(&e.index))
    }

    pub(crate) fn get_and_touch(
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

    pub(crate) fn insert(&mut self, entry: CachedSemanticIndex) {
        self.entries
            .retain(|e| e.stamp.index_dir != entry.stamp.index_dir);
        self.entries.push(entry);
        while self.entries.len() > MAX_CACHED_SEMANTIC_INDEXES {
            self.entries.remove(0);
        }
    }

    pub(super) fn remove(&mut self, index_dir: &Path) {
        self.entries.retain(|e| e.stamp.index_dir != index_dir);
    }

    pub(crate) fn clear(&mut self) {
        self.entries.clear();
        self.entries.shrink_to_fit();
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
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

pub(crate) fn resolve_search_roots_param(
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

pub(crate) fn read_file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = std::fs::metadata(path).ok()?;
    Some(FileStamp {
        len: meta.len(),
        modified: meta.modified().ok(),
    })
}

pub(crate) fn read_semantic_index_stamp(index_dir: &Path) -> Option<SemanticIndexStamp> {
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

impl CoreState {
    pub(super) fn clear_semantic_index_cache(&self) {
        let mut guard = self
            .semantic_index
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.clear();
    }

    pub(super) fn evict_semantic_index(&self, index_dir: &Path) {
        let mut guard = self.semantic_index.lock().expect("semantic_index mutex");
        guard.remove(index_dir);
    }

    pub(super) fn cached_semantic_index_if_fresh(
        &self,
        index_dir: &Path,
    ) -> Option<(Arc<MmapVectorIndex>, SemanticIndexStamp)> {
        let stamp = read_semantic_index_stamp(index_dir)?;
        let guard = self.semantic_index.lock().expect("semantic_index mutex");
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

    pub(super) fn dispatch_search(&self, req: &RpcRequest) -> Option<RpcResponse> {
        if !matches!(
            req.method.as_str(),
            "getScrapDir"
                | "searchScraps"
                | "scrapFilterOptions"
                | "semanticStatus"
                | "semanticUpdate"
                | "cancelSemanticUpdate"
                | "searchScrapsSemantic"
        ) {
            return None;
        }
        Some(self.handle_search(req))
    }

    fn handle_search(&self, req: &RpcRequest) -> RpcResponse {
        match req.method.as_str() {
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

            _ => unreachable!(),
        }
    }
}
