use super::*;

struct CachedDiskSig {
    path_key: String,
    stamp: FileStamp,
    sig: String,
}

pub(crate) struct DiskSigCache {
    entries: Vec<CachedDiskSig>,
}

impl DiskSigCache {
    pub(crate) fn new() -> Self {
        Self {
            entries: Vec::new(),
        }
    }

    pub(crate) fn get_and_touch(&mut self, path_key: &str, stamp: &FileStamp) -> Option<String> {
        let pos = self
            .entries
            .iter()
            .position(|e| e.path_key == path_key && e.stamp == *stamp)?;
        let entry = self.entries.remove(pos);
        let sig = entry.sig.clone();
        self.entries.push(entry);
        Some(sig)
    }

    pub(crate) fn insert(&mut self, path_key: String, stamp: FileStamp, sig: String) {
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

    pub(crate) fn remove(&mut self, path_key: &str) {
        self.entries.retain(|e| e.path_key != path_key);
    }

    pub(crate) fn clear(&mut self) {
        self.entries.clear();
        self.entries.shrink_to_fit();
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }
}

pub(crate) fn expand_home_tilde(raw: &str) -> PathBuf {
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

pub(crate) fn resolve_anchor_path(raw: &str, note_dir: &str) -> Result<PathBuf, String> {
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

pub(crate) fn file_title(path: &Path) -> String {
    path.file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("untitled.md")
        .to_string()
}

pub(crate) fn loaded_note_to_json_with_sig(loaded: &DecodedNote, sig: String) -> Value {
    json!({
        "path": loaded.path.to_string_lossy(),
        "title": file_title(&loaded.path),
        "content": loaded.content,
        "encoding": loaded.encoding_name,
        "sig": sig
    })
}

pub(crate) fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(crate) fn save_result_json_with_sig(path: &Path, sig: String, conflict: bool) -> Value {
    json!({
        "path": path.to_string_lossy(),
        "title": file_title(path),
        "success": !conflict,
        "conflict": conflict,
        "sig": sig
    })
}

pub(crate) fn save_result_json(path: &Path, content: &str, conflict: bool) -> Value {
    save_result_json_with_sig(path, cyrb53_utf16_sig(content), conflict)
}

pub(crate) fn parse_export_plain_text_params(params: &Value) -> (String, String, Option<String>) {
    let content = param_str(params, 0, "content").unwrap_or_default();
    let encoding = param_str(params, 1, "encoding")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "UTF-8".into());
    let suggested = param_str(params, 2, "suggestedName").filter(|s| !s.trim().is_empty());
    (content, encoding, suggested)
}

pub(crate) fn write_exported_plain_text(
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

pub(crate) fn resolve_note_folder(env: &RuntimeEnv, folder: &str) -> PathBuf {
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

pub(crate) fn unique_note_path(dir: &Path, suggested_name: &str) -> PathBuf {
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

pub(crate) fn resolve_dropped_file_in_dirs(name: &str, size: u64, dirs_raw: &str) -> String {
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
pub(crate) struct FolderEntry {
    pub(crate) path: String,
    pub(crate) rel_path: String,
    pub(crate) title: String,
    pub(crate) snippet: String,
}

pub(crate) fn scan_folder_entries(root: &Path) -> Vec<FolderEntry> {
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

impl CoreState {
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

    pub(super) fn clear_disk_sig_cache(&self) {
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
    pub fn active_note_dir(&self) -> Option<PathBuf> {
        self.active_note_dir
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
                self.authorized_note_dirs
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

    pub(super) fn clear_active_note_dir(&self) {
        *self
            .active_note_dir
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
    }

    pub(super) fn allowed_asset_roots(&self) -> Vec<PathBuf> {
        let mut roots = vec![self.env.data_dir.clone()];
        if let Some(note_dir) = self.active_note_dir() {
            roots.push(note_dir);
        }
        roots.push(ScrapStore::resolve_scrap_dir(
            &self.config_store.scrap_dir(),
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

    pub(super) fn read_note_fast_and_cache_sig(&self, path: &Path) -> Result<Value, StorageError> {
        let stamp = read_file_stamp(path).filter(|s| s.modified.is_some());
        let loaded = NoteFileStore::read_note_fast(path)?;
        let sig = cyrb53_utf16_sig(&loaded.content);
        if let Some(stamp) = stamp {
            let mut guard = self.disk_sig_cache.lock().expect("disk_sig_cache mutex");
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

    pub(super) fn ensure_watcher_and_watch(&self, path: &Path) -> Result<(), String> {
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
    pub(super) fn dispatch_files(&self, req: &RpcRequest) -> Option<RpcResponse> {
        if !matches!(
            req.method.as_str(),
            "openFile"
                | "openFolder"
                | "scanFolderFiles"
                | "readFileByPath"
                | "checkFilesDiskSig"
                | "saveFile"
                | "appendEditLedger"
                | "saveFileChecked"
                | "saveFileCheckedAsync"
                | "saveFileAs"
                | "createNoteInFolder"
                | "exportPlainTextAs"
                | "resolveDroppedFile"
                | "resolveDroppedFilePaths"
                | "watchActiveFile"
                | "unwatchActiveFile"
                | "openExternal"
                | "openPath"
                | "revealPath"
                | "showInFileExplorer"
                | "saveAsset"
                | "importAssetFile"
                | "copyPNGToClipboard"
                | "loadImageDrawing"
                | "saveImageDrawing"
        ) {
            return None;
        }
        Some(self.handle_files(req))
    }

    fn handle_files(&self, req: &RpcRequest) -> RpcResponse {
        match req.method.as_str() {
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
                    Ok(Some(path)) => self.write_note_and_invalidate(
                        &req.id,
                        &path,
                        &content,
                        &encoding,
                        "saveFileAs write failed",
                        true,
                    ),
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
                let target_path = unique_note_path(&target_dir, &suggested_name);
                self.write_note_and_invalidate(
                    &req.id,
                    &target_path,
                    &content,
                    &encoding,
                    "createNoteInFolder write failed",
                    false,
                )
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

            _ => unreachable!(),
        }
    }
}
