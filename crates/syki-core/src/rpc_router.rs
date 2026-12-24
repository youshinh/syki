//! Shared static-dispatch JSON-RPC router for platform-agnostic desktop methods.
//!
//! Both `syki-win` and `syki-mac` implement [`PlatformRpcHost`] and route
//! incoming requests through [`dispatch_core_rpc`]. Platform-specific methods
//! return `None` from [`dispatch_core_rpc`] so the caller can fall through to
//! OS-specific handlers without dynamic dispatch overhead.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::notes::{
    note_payload_from_path, save_note_checked, scan_folder_entries, FolderScanOptions,
};
use crate::rpc::{RpcRequest, RpcResponse};
use crate::search::{
    normalize_path_key, scrap_filter_options, scrap_filter_options_for_roots,
    search_roots_parallel, search_scraps_parallel, ScrapFilter,
};
use crate::storage::note::cyrb53_utf16_sig;
use crate::storage::{
    ConfigStore, JsonConfigStore, NoteFileStore, ScrapStore, SessionDeltaSaveOutcome,
    SessionSaveDurability, SessionStore, StorageError,
};
use crate::APP_VERSION;

/// Extracts a parameter by positional array index or named object key.
pub fn param_value(params: &Value, idx: usize, key: &str) -> Option<Value> {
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

/// Borrows a string parameter by positional array index or named object key.
pub fn param_str_ref<'a>(params: &'a Value, idx: usize, key: &str) -> Option<&'a str> {
    match params {
        Value::Array(arr) => arr.get(idx).and_then(|v| v.as_str()),
        Value::Object(map) => map.get(key).and_then(|v| v.as_str()),
        _ => None,
    }
}

/// Extracts a string parameter by positional array index or named object key.
pub fn param_str(params: &Value, idx: usize, key: &str) -> Option<String> {
    param_str_ref(params, idx, key).map(str::to_string)
}

/// Extracts a `u64` parameter by positional array index or named object key.
pub fn param_u64(params: &Value, idx: usize, key: &str) -> Option<u64> {
    match params {
        Value::Array(arr) => arr.get(idx).and_then(|v| v.as_u64()),
        Value::Object(map) => map.get(key).and_then(|v| v.as_u64()),
        _ => None,
    }
}

/// Extracts a `bool` parameter by positional array index or named object key.
pub fn param_bool(params: &Value, idx: usize, key: &str) -> Option<bool> {
    match params {
        Value::Array(arr) => arr.get(idx).and_then(|v| v.as_bool()),
        Value::Object(map) => map.get(key).and_then(|v| v.as_bool()),
        _ => None,
    }
}

/// Extracts a JSON-encoded string parameter, serializing non-string JSON values
/// (excluding `null`) on the fly.
pub fn param_json_str(params: &Value, idx: usize, key: &str) -> Option<String> {
    let val = param_value(params, idx, key)?;
    match val {
        Value::String(s) => Some(s),
        Value::Null => None,
        other => serde_json::to_string(&other).ok(),
    }
}

/// Extracts a `Vec<String>` parameter from either a JSON array of strings or a
/// JSON-encoded string array.
pub fn param_str_vec(params: &Value, idx: usize, key: &str) -> Vec<String> {
    let Some(val) = param_value(params, idx, key) else {
        return Vec::new();
    };
    match val {
        Value::Array(arr) => arr
            .into_iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect(),
        Value::String(s) => serde_json::from_str(&s).unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// Resolves and deduplicates scrap search root directories from `params`,
/// validating each explicit path with `validate_path`.
pub fn resolve_search_roots<F>(
    params: &Value,
    index: usize,
    default_dir: &Path,
    validate_path: F,
) -> Result<Vec<PathBuf>, String>
where
    F: Fn(&Path) -> Result<(), String>,
{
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
                validate_path(&p)?;
                parsed.push(p);
            }
        }
        parsed
    };
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(candidates.len());
    for root in candidates {
        let resolved = ScrapStore::resolve_scrap_dir(&root);
        if seen.insert(normalize_path_key(&resolved)) {
            out.push(root);
        }
    }
    Ok(out)
}

/// Static-dispatch platform host interface consumed by [`dispatch_core_rpc`].
///
/// Platform crates (`syki-win`, `syki-mac`) implement this trait to supply
/// their stores, platform metadata, OS dialogs, window controls, and optional
/// caching/watcher hooks while sharing all core JSON-RPC routing and parsing.
pub trait PlatformRpcHost {
    /// Returns the shared JSON config store.
    fn config_store(&self) -> &JsonConfigStore;

    /// Returns the shared session store.
    fn session_store(&self) -> &SessionStore;

    /// Payload returned by `getAppInfo`.
    fn app_info(&self) -> Value;

    /// Payload returned by `getPlatformCapabilities`.
    fn platform_capabilities(&self) -> Value;

    /// Called on `uiReady`.
    fn on_ui_ready(&self) {}

    /// Handles `trimMemory`. Defaults to returning `Ok(true)`.
    fn trim_memory(&self, id: &str) -> RpcResponse {
        RpcResponse::ok(id, json!(true))
    }

    /// Merges and persists raw config JSON. Platforms may override to trigger
    /// side-effects (hotkeys, locale, logging) after persistence.
    fn save_config(&self, raw: &str) -> Result<(), StorageError> {
        self.config_store().merge_save_raw(raw).map(|_| ())
    }

    /// Called after `getSession` loads raw session JSON.
    fn on_session_loaded(&self, _raw: &str) {}

    /// When `Some(max_bytes)`, `saveSessionDelta` / `saveSessionDeltaSync` derives
    /// the active-tab preview in memory during commit and passes it to
    /// [`Self::on_session_saved`].
    fn session_preview_max_bytes(&self) -> Option<usize> {
        None
    }

    /// Called after `saveSessionDelta` / `saveSessionDeltaSync` commits a non-stale delta.
    fn on_session_saved(&self, _preview: Option<(String, String)>) {}

    /// Returns the startup file path (if any) for `getStartupFile`.
    fn take_startup_file(&self) -> Option<PathBuf> {
        None
    }

    /// Opens the OS file-open picker for `openFile`.
    fn pick_open_file(&self) -> Result<Option<PathBuf>, String> {
        Ok(None)
    }

    /// Opens the OS folder picker for `openFolder`.
    fn pick_folder(&self, _start_dir: Option<&str>) -> Result<Option<PathBuf>, String> {
        Ok(None)
    }

    /// Validates a user-supplied filesystem path before disk access.
    fn validate_local_path(&self, _path: &Path) -> Result<(), String> {
        Ok(())
    }

    /// Scan options used by `scanFolderFiles`.
    fn folder_scan_options(&self) -> FolderScanOptions<'static> {
        FolderScanOptions::default()
    }

    /// When `true`, an empty `dir` passed to `scanFolderFiles` returns `[]`
    /// instead of a `FILE_PATH_EMPTY` error.
    fn allow_empty_scan_dir(&self) -> bool {
        false
    }

    /// Reads a note from disk and builds its JSON payload.
    fn read_note_payload(&self, path: &Path) -> Result<Value, StorageError> {
        note_payload_from_path(path)
    }

    /// Called after a note is opened via `getStartupFile`, `openFile`, or `readFileByPath`.
    fn on_note_opened(&self, _path: &Path) {}

    /// Maximum number of paths checked in a single `checkFilesDiskSig` call.
    fn max_disk_sig_batch(&self) -> Option<usize> {
        None
    }

    /// Computes the disk-signature status object for a single path in `checkFilesDiskSig`.
    fn check_file_disk_sig(&self, raw_path: &str) -> Value {
        match NoteFileStore::read_note_fast(Path::new(raw_path)) {
            Ok(decoded) => json!({
                "path": raw_path,
                "sig": cyrb53_utf16_sig(&decoded.content),
                "ok": true,
            }),
            Err(_) => json!({
                "path": raw_path,
                "sig": "",
                "ok": false,
            }),
        }
    }

    /// Saves a note (optionally with an expected signature for conflict
    /// detection). Platforms with per-path locks, signature caches, or coded
    /// storage errors override this hook.
    #[allow(clippy::too_many_arguments)]
    fn save_note(
        &self,
        id: &str,
        path: &Path,
        content: &str,
        encoding: &str,
        expected_sig: Option<&str>,
        err_prefix: &str,
    ) -> RpcResponse {
        match save_note_checked(path, content, encoding, expected_sig.unwrap_or("")) {
            Ok(val) => RpcResponse::ok(id, val),
            Err(e) => RpcResponse::err(id, format!("{err_prefix}: {e}")),
        }
    }

    /// Handles `watchActiveFile`. Defaults to a no-op returning `true`.
    fn watch_active_file(&self, id: &str, _params: &Value) -> RpcResponse {
        RpcResponse::ok(id, json!(true))
    }

    /// Handles `unwatchActiveFile`. Defaults to a no-op returning `true`.
    fn unwatch_active_file(&self, id: &str) -> RpcResponse {
        RpcResponse::ok(id, json!(true))
    }

    /// Handles `openExternal`.
    fn open_external(&self, id: &str, _url: &str) -> RpcResponse {
        RpcResponse::ok(id, json!(true))
    }

    /// Handles `openPath`.
    fn open_path(&self, id: &str, _path: &str, _note_dir: &str) -> RpcResponse {
        RpcResponse::ok(id, json!(true))
    }

    /// Handles `revealPath` and `showInFileExplorer`.
    fn reveal_path(&self, id: &str, _path: &str, _note_dir: &str) -> RpcResponse {
        RpcResponse::ok(id, json!(true))
    }

    /// Handles `minimizeWindow`.
    fn minimize_window(&self, id: &str) -> RpcResponse {
        RpcResponse::ok(id, json!(true))
    }

    /// Handles `toggleMaximize`.
    fn toggle_maximize(&self, id: &str) -> RpcResponse {
        RpcResponse::ok(id, json!(true))
    }

    /// Handles `toggleFullscreen`.
    fn toggle_fullscreen(&self, id: &str) -> RpcResponse {
        RpcResponse::ok(id, json!(true))
    }

    /// Handles `closeWindow`.
    fn close_window(&self, id: &str) -> RpcResponse {
        RpcResponse::ok(id, json!(true))
    }

    /// Handles `forceQuit`.
    fn force_quit(&self, id: &str) -> RpcResponse {
        RpcResponse::ok(id, json!(true))
    }

    /// Formats a coded RPC error response. Platforms that attach structured
    /// `{ code, detail }` payloads override this method.
    fn format_coded_error(&self, id: &str, _code: &str, message: String) -> RpcResponse {
        RpcResponse::err(id, message)
    }

    /// Formats a file-read error response.
    fn format_file_read_error(&self, id: &str, prefix: &str, err: &StorageError) -> RpcResponse {
        self.format_coded_error(id, "FILE_READ_FAILED", format!("{prefix}: {err}"))
    }
}

/// Dispatches platform-agnostic JSON-RPC methods using static dispatch on `H`.
///
/// Returns `Some(RpcResponse)` when `req.method` is handled by the shared
/// router, or `None` when the caller should handle a platform-specific method.
pub fn dispatch_core_rpc<H: PlatformRpcHost>(host: &H, req: &RpcRequest) -> Option<RpcResponse> {
    let id = &req.id;
    let params = &req.params;

    let resp = match req.method.as_str() {
        "getAppVersion" => RpcResponse::ok(id, json!(APP_VERSION)),
        "getAppInfo" => RpcResponse::ok(id, host.app_info()),
        "getPlatformCapabilities" => RpcResponse::ok(id, host.platform_capabilities()),
        "uiReady" => {
            host.on_ui_ready();
            RpcResponse::ok(id, json!(true))
        }
        "trimMemory" => host.trim_memory(id),

        "getConfig" => match host.config_store().load_resolved_json() {
            Ok(raw) => RpcResponse::ok(id, Value::String(raw)),
            Err(e) => {
                host.format_coded_error(id, "CONFIG_LOAD_FAILED", format!("getConfig failed: {e}"))
            }
        },
        "saveConfig" => {
            let Some(cfg) = param_value(params, 0, "config") else {
                return Some(host.format_coded_error(
                    id,
                    "INVALID_PARAMS",
                    "saveConfig: missing config payload".to_string(),
                ));
            };
            let raw = match cfg {
                Value::String(s) => s,
                other => serde_json::to_string(&other).unwrap_or_else(|_| "{}".to_string()),
            };
            match host.save_config(&raw) {
                Ok(()) => RpcResponse::ok(id, json!(true)),
                Err(e) => host.format_coded_error(
                    id,
                    "CONFIG_SAVE_FAILED",
                    format!("saveConfig failed: {e}"),
                ),
            }
        }

        "getSession" => match host.session_store().load_raw() {
            Ok(raw) => {
                host.on_session_loaded(&raw);
                RpcResponse::ok(id, Value::String(raw))
            }
            Err(e) => host.format_coded_error(
                id,
                "SESSION_LOAD_FAILED",
                format!("getSession failed: {e}"),
            ),
        },
        "saveSessionDelta" | "saveSessionDeltaSync" => {
            let Some(delta) = param_value(params, 0, "delta") else {
                return Some(host.format_coded_error(
                    id,
                    "INVALID_PARAMS",
                    "saveSessionDelta: missing delta payload".to_string(),
                ));
            };
            let durability = if req.method == "saveSessionDeltaSync" {
                SessionSaveDurability::FullSync
            } else {
                SessionSaveDurability::Autosave
            };
            let preview_max_bytes = host.session_preview_max_bytes();
            let result = match delta {
                Value::String(raw) => host
                    .session_store()
                    .save_delta_raw_with_durability_and_preview(
                        &raw,
                        durability,
                        preview_max_bytes,
                    ),
                other => host
                    .session_store()
                    .save_delta_value_with_durability_and_preview(
                        &other,
                        durability,
                        preview_max_bytes,
                    ),
            };
            match result {
                Ok(SessionDeltaSaveOutcome::Committed { preview }) => {
                    host.on_session_saved(preview);
                    RpcResponse::ok(id, json!(true))
                }
                Ok(SessionDeltaSaveOutcome::Stale) => RpcResponse::ok(id, json!(true)),
                Err(e) => host.format_coded_error(
                    id,
                    "SESSION_SAVE_FAILED",
                    format!("saveSessionDelta failed: {e}"),
                ),
            }
        }

        "getStartupFile" => match host.take_startup_file() {
            Some(p) if p.is_file() => match host.read_note_payload(&p) {
                Ok(payload) => {
                    host.on_note_opened(&p);
                    RpcResponse::ok(id, payload)
                }
                Err(e) => host.format_file_read_error(id, "getStartupFile failed", &e),
            },
            _ => RpcResponse::ok(id, Value::Null),
        },

        "openFile" => match host.pick_open_file() {
            Ok(Some(path)) => match host.read_note_payload(&path) {
                Ok(payload) => {
                    host.on_note_opened(&path);
                    RpcResponse::ok(id, payload)
                }
                Err(e) => host.format_file_read_error(id, "openFile read failed", &e),
            },
            Ok(None) => RpcResponse::ok(id, Value::Null),
            Err(e) => host.format_coded_error(id, "FILE_DIALOG_FAILED", e),
        },

        "openFolder" => {
            let requested = param_str(params, 0, "startDir");
            match host.pick_folder(requested.as_deref()) {
                Ok(Some(path)) => RpcResponse::ok(id, json!(path.to_string_lossy())),
                Ok(None) => RpcResponse::ok(id, Value::Null),
                Err(e) => host.format_coded_error(id, "FILE_DIALOG_FAILED", e),
            }
        }

        "scanFolderFiles" => {
            let dir = param_str(params, 0, "dir").unwrap_or_default();
            if dir.trim().is_empty() {
                if host.allow_empty_scan_dir() {
                    return Some(RpcResponse::ok(id, json!([])));
                }
                return Some(host.format_coded_error(
                    id,
                    "FILE_PATH_EMPTY",
                    "scanFolderFiles: missing dir".to_string(),
                ));
            }
            let p = Path::new(dir.trim());
            if let Err(e) = host.validate_local_path(p) {
                return Some(RpcResponse::err(id, e));
            }
            let opts = host.folder_scan_options();
            let entries = scan_folder_entries(p, &opts);
            RpcResponse::ok(id, json!(entries))
        }

        "readFileByPath" => {
            let path = param_str(params, 0, "path").unwrap_or_default();
            if path.trim().is_empty() {
                return Some(host.format_coded_error(
                    id,
                    "FILE_PATH_EMPTY",
                    "readFileByPath: missing path".to_string(),
                ));
            }
            let p = Path::new(path.trim());
            if let Err(e) = host.validate_local_path(p) {
                return Some(RpcResponse::err(id, e));
            }
            match host.read_note_payload(p) {
                Ok(payload) => {
                    host.on_note_opened(p);
                    RpcResponse::ok(id, payload)
                }
                Err(e) => host.format_file_read_error(id, "readFileByPath failed", &e),
            }
        }

        "checkFilesDiskSig" => {
            let paths = param_str_vec(params, 0, "paths");
            let limit = host.max_disk_sig_batch().unwrap_or(paths.len());
            let mut results = Vec::with_capacity(paths.len().min(limit));
            for raw_path in paths.into_iter().take(limit) {
                results.push(host.check_file_disk_sig(&raw_path));
            }
            RpcResponse::ok(id, json!(results))
        }

        "saveFile" => {
            let path = param_str(params, 0, "path").unwrap_or_default();
            let content = param_str(params, 1, "content").unwrap_or_default();
            let encoding = param_str(params, 2, "encoding").unwrap_or_else(|| "UTF-8".into());
            if path.trim().is_empty() {
                return Some(host.format_coded_error(
                    id,
                    "FILE_PATH_EMPTY",
                    "saveFile: missing path".to_string(),
                ));
            }
            let p = Path::new(path.trim());
            if let Err(e) = host.validate_local_path(p) {
                return Some(RpcResponse::err(id, e));
            }
            host.save_note(id, p, &content, &encoding, None, "saveFile failed")
        }

        "saveFileChecked" | "saveFileCheckedAsync" => {
            let path = param_str(params, 0, "path").unwrap_or_default();
            let content = param_str(params, 1, "content").unwrap_or_default();
            let encoding = param_str(params, 2, "encoding").unwrap_or_else(|| "UTF-8".into());
            let expect_sig = param_str(params, 3, "expectSig").unwrap_or_default();
            if path.trim().is_empty() {
                return Some(host.format_coded_error(
                    id,
                    "FILE_PATH_EMPTY",
                    "saveFileChecked: missing path".to_string(),
                ));
            }
            let p = Path::new(path.trim());
            if let Err(e) = host.validate_local_path(p) {
                return Some(RpcResponse::err(id, e));
            }
            host.save_note(
                id,
                p,
                &content,
                &encoding,
                Some(&expect_sig),
                "saveFileChecked write failed",
            )
        }

        "watchActiveFile" => host.watch_active_file(id, params),
        "unwatchActiveFile" => host.unwatch_active_file(id),

        "getScrapDir" => {
            let dir = ScrapStore::resolve_scrap_dir(&host.config_store().scrap_dir());
            RpcResponse::ok(id, json!(dir.to_string_lossy()))
        }

        "searchScraps" => {
            let query = param_str(params, 0, "query").unwrap_or_default();
            let limit = param_u64(params, 1, "maxResults").unwrap_or(100) as usize;
            let filter_raw = param_str(params, 2, "filter")
                .or_else(|| param_value(params, 2, "filter").map(|v| v.to_string()))
                .unwrap_or_default();
            let filter = match ScrapFilter::parse(&filter_raw) {
                Ok(f) => f,
                Err(e) => return Some(RpcResponse::err(id, e)),
            };
            let default_dir = host.config_store().scrap_dir();
            let roots = match resolve_search_roots(params, 3, &default_dir, |p| {
                host.validate_local_path(p)
            }) {
                Ok(roots) => roots,
                Err(e) => return Some(RpcResponse::err(id, e)),
            };
            let results = if roots.len() == 1 {
                search_scraps_parallel(&roots[0], &query, limit, &filter)
            } else {
                search_roots_parallel(&roots, &query, limit, &filter)
            };
            RpcResponse::ok(id, serde_json::to_value(results).unwrap_or(json!([])))
        }

        "scrapFilterOptions" => {
            let default_dir = host.config_store().scrap_dir();
            let roots = match resolve_search_roots(params, 0, &default_dir, |p| {
                host.validate_local_path(p)
            }) {
                Ok(roots) => roots,
                Err(e) => return Some(RpcResponse::err(id, e)),
            };
            let opts = if roots.len() == 1 {
                scrap_filter_options(&roots[0])
            } else {
                scrap_filter_options_for_roots(&roots)
            };
            RpcResponse::ok(id, serde_json::to_value(opts).unwrap_or(json!({})))
        }

        "openExternal" => {
            let url = param_str(params, 0, "url").unwrap_or_default();
            host.open_external(id, &url)
        }
        "openPath" => {
            let path = param_str(params, 0, "path").unwrap_or_default();
            let note_dir = param_str(params, 1, "noteDir").unwrap_or_default();
            host.open_path(id, &path, &note_dir)
        }
        "revealPath" | "showInFileExplorer" => {
            let path = param_str(params, 0, "path").unwrap_or_default();
            let note_dir = param_str(params, 1, "noteDir").unwrap_or_default();
            host.reveal_path(id, &path, &note_dir)
        }

        "minimizeWindow" => host.minimize_window(id),
        "toggleMaximize" => host.toggle_maximize(id),
        "toggleFullscreen" => host.toggle_fullscreen(id),
        "closeWindow" => host.close_window(id),
        "forceQuit" => host.force_quit(id),

        "getAvailableSkillsJSON" => RpcResponse::ok(id, json!("[]")),
        "getSkillInstruction" => RpcResponse::ok(id, json!("")),

        _ => return None,
    };

    Some(resp)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::tempdir;

    struct MockHost {
        config: JsonConfigStore,
        session: SessionStore,
        ui_ready_calls: AtomicUsize,
        window_calls: AtomicUsize,
    }

    impl MockHost {
        fn new(root: &Path) -> Self {
            Self {
                config: JsonConfigStore::new(root.join("config.json")),
                session: SessionStore::new(root.join("session.json")),
                ui_ready_calls: AtomicUsize::new(0),
                window_calls: AtomicUsize::new(0),
            }
        }
    }

    impl PlatformRpcHost for MockHost {
        fn config_store(&self) -> &JsonConfigStore {
            &self.config
        }

        fn session_store(&self) -> &SessionStore {
            &self.session
        }

        fn app_info(&self) -> Value {
            json!({ "version": APP_VERSION, "os": "test", "runtime": "mock" })
        }

        fn platform_capabilities(&self) -> Value {
            json!({ "os": "test", "tray": false })
        }

        fn on_ui_ready(&self) {
            self.ui_ready_calls.fetch_add(1, Ordering::Relaxed);
        }

        fn minimize_window(&self, id: &str) -> RpcResponse {
            self.window_calls.fetch_add(1, Ordering::Relaxed);
            RpcResponse::ok(id, json!(true))
        }
    }

    fn req(method: &str, params: Value) -> RpcRequest {
        RpcRequest {
            id: "1".to_string(),
            method: method.to_string(),
            params,
        }
    }

    #[test]
    fn param_helpers_support_positional_and_named_forms() {
        let arr = json!(["hello", 42, true, ["a", "b"]]);
        assert_eq!(param_str(&arr, 0, "msg").as_deref(), Some("hello"));
        assert_eq!(param_u64(&arr, 1, "count"), Some(42));
        assert_eq!(param_bool(&arr, 2, "flag"), Some(true));
        assert_eq!(param_str_vec(&arr, 3, "items"), vec!["a", "b"]);

        let obj = json!({ "msg": "world", "count": 7, "flag": false, "items": ["x"] });
        assert_eq!(param_str(&obj, 0, "msg").as_deref(), Some("world"));
        assert_eq!(param_u64(&obj, 1, "count"), Some(7));
        assert_eq!(param_bool(&obj, 2, "flag"), Some(false));
        assert_eq!(param_str_vec(&obj, 3, "items"), vec!["x"]);
    }

    #[test]
    fn dispatch_core_rpc_handles_metadata_config_session_notes_and_search() {
        let dir = tempdir().unwrap();
        let host = MockHost::new(dir.path());
        let scraps = dir.path().join("scraps");
        std::fs::create_dir_all(&scraps).unwrap();

        let ver = dispatch_core_rpc(&host, &req("getAppVersion", json!([]))).unwrap();
        assert!(ver.ok);
        assert_eq!(ver.result, Some(json!(APP_VERSION)));

        let ready = dispatch_core_rpc(&host, &req("uiReady", json!([]))).unwrap();
        assert!(ready.ok);
        assert_eq!(host.ui_ready_calls.load(Ordering::Relaxed), 1);

        let save_cfg = dispatch_core_rpc(
            &host,
            &req(
                "saveConfig",
                json!([json!({ "scraps": { "scrapDir": scraps.to_string_lossy() } }).to_string()]),
            ),
        )
        .unwrap();
        assert!(save_cfg.ok);

        let note_path = scraps.join("test.md");
        let saved = dispatch_core_rpc(
            &host,
            &req(
                "saveFile",
                json!([
                    note_path.to_string_lossy(),
                    "# Hello\nunique_tok_99",
                    "UTF-8"
                ]),
            ),
        )
        .unwrap();
        assert!(saved.ok);
        let sig = saved.result.unwrap()["sig"].as_str().unwrap().to_string();

        let conflict = dispatch_core_rpc(
            &host,
            &req(
                "saveFileChecked",
                json!([note_path.to_string_lossy(), "stale", "UTF-8", "bad-sig"]),
            ),
        )
        .unwrap();
        assert!(conflict.ok);
        assert_eq!(conflict.result.unwrap()["conflict"], true);

        let read = dispatch_core_rpc(
            &host,
            &req("readFileByPath", json!([note_path.to_string_lossy()])),
        )
        .unwrap();
        assert!(read.ok);
        assert_eq!(read.result.unwrap()["sig"], sig);

        let sigs = dispatch_core_rpc(
            &host,
            &req("checkFilesDiskSig", json!([[note_path.to_string_lossy()]])),
        )
        .unwrap();
        assert!(sigs.ok);
        assert_eq!(sigs.result.unwrap()[0]["ok"], true);

        let scanned = dispatch_core_rpc(
            &host,
            &req("scanFolderFiles", json!([scraps.to_string_lossy()])),
        )
        .unwrap();
        assert!(scanned.ok);
        assert_eq!(scanned.result.unwrap().as_array().unwrap().len(), 1);

        let hits = dispatch_core_rpc(
            &host,
            &req("searchScraps", json!(["unique_tok_99", 10, ""])),
        )
        .unwrap();
        assert!(hits.ok);
        assert_eq!(hits.result.unwrap().as_array().unwrap().len(), 1);

        let win = dispatch_core_rpc(&host, &req("minimizeWindow", json!([]))).unwrap();
        assert!(win.ok);
        assert_eq!(host.window_calls.load(Ordering::Relaxed), 1);

        assert!(dispatch_core_rpc(&host, &req("platformOnlyMethod", json!([]))).is_none());
    }

    #[test]
    fn save_session_delta_passes_in_memory_preview_and_skips_stale_callback() {
        use std::sync::Mutex;

        struct PreviewHost {
            config: JsonConfigStore,
            session: SessionStore,
            saved_previews: Mutex<Vec<Option<(String, String)>>>,
        }

        impl PlatformRpcHost for PreviewHost {
            fn config_store(&self) -> &JsonConfigStore {
                &self.config
            }

            fn session_store(&self) -> &SessionStore {
                &self.session
            }

            fn app_info(&self) -> Value {
                json!({})
            }

            fn platform_capabilities(&self) -> Value {
                json!({})
            }

            fn session_preview_max_bytes(&self) -> Option<usize> {
                Some(16)
            }

            fn on_session_saved(&self, preview: Option<(String, String)>) {
                self.saved_previews.lock().unwrap().push(preview);
            }
        }

        let dir = tempdir().unwrap();
        let host = PreviewHost {
            config: JsonConfigStore::new(dir.path().join("config.json")),
            session: SessionStore::new(dir.path().join("session.json")),
            saved_previews: Mutex::new(Vec::new()),
        };

        let delta_new = json!({
            "saveSeq": 2,
            "manifest": {
                "version": 2,
                "activeTabId": "t1",
                "tabs": [{ "id": "t1", "title": "active.md", "hasBuffer": true, "contentRev": 2 }]
            },
            "buffers": { "t1": "hello preview world" }
        });
        let resp = dispatch_core_rpc(
            &host,
            &req("saveSessionDelta", json!([delta_new.to_string()])),
        )
        .unwrap();
        assert!(resp.ok);
        assert_eq!(
            *host.saved_previews.lock().unwrap(),
            vec![Some((
                "active.md".to_string(),
                "hello preview wo".to_string()
            ))]
        );

        let delta_stale = json!({
            "saveSeq": 1,
            "manifest": {
                "version": 2,
                "activeTabId": "t1",
                "tabs": [{ "id": "t1", "title": "stale.md", "hasBuffer": true, "contentRev": 1 }]
            },
            "buffers": { "t1": "stale body" }
        });
        let stale_resp = dispatch_core_rpc(
            &host,
            &req("saveSessionDeltaSync", json!([delta_stale.to_string()])),
        )
        .unwrap();
        assert!(stale_resp.ok);
        // Stale delta must NOT invoke on_session_saved.
        assert_eq!(host.saved_previews.lock().unwrap().len(), 1);
    }

    #[test]
    fn save_session_delta_accepts_structured_object_and_legacy_string_payloads() {
        let dir = tempdir().unwrap();
        let host = MockHost::new(dir.path());
        let structured_delta = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "t-obj",
                "tabs": [
                    {
                        "id": "t-obj",
                        "title": "big.md",
                        "path": "",
                        "isDirty": true,
                        "cursorPos": 15,
                        "hasBuffer": true,
                        "contentRev": 2
                    }
                ]
            },
            "buffers": { "t-obj": "structured object content" },
            "bufferRevs": { "t-obj": 2 },
            "removeBuffers": []
        });
        let resp_obj =
            dispatch_core_rpc(&host, &req("saveSessionDelta", json!([structured_delta]))).unwrap();
        assert!(
            resp_obj.ok,
            "structured saveSessionDelta failed: {:?}",
            resp_obj.error
        );

        let loaded1: Value =
            serde_json::from_str(&host.session.load_raw().unwrap()).expect("valid json");
        assert_eq!(loaded1["tabs"][0]["content"], "structured object content");
        assert_eq!(loaded1["tabs"][0]["contentRev"], 2);
        assert_eq!(loaded1["tabs"][0]["cursorPos"], 15);

        // Structured object via saveSessionDeltaSync
        let structured_sync = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "t-obj",
                "tabs": [
                    {
                        "id": "t-obj",
                        "title": "big.md",
                        "path": "",
                        "isDirty": true,
                        "cursorPos": 21,
                        "hasBuffer": true,
                        "contentRev": 3
                    }
                ]
            },
            "buffers": { "t-obj": "structured sync content" },
            "bufferRevs": { "t-obj": 3 },
            "removeBuffers": []
        });
        let resp_sync = dispatch_core_rpc(
            &host,
            &req("saveSessionDeltaSync", json!([structured_sync])),
        )
        .unwrap();
        assert!(
            resp_sync.ok,
            "structured saveSessionDeltaSync failed: {:?}",
            resp_sync.error
        );

        // Legacy stringified payload remains supported
        let legacy_str = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "t-obj",
                "tabs": [
                    {
                        "id": "t-obj",
                        "title": "big.md",
                        "path": "",
                        "isDirty": true,
                        "cursorPos": 9,
                        "hasBuffer": true,
                        "contentRev": 4
                    }
                ]
            },
            "buffers": { "t-obj": "legacy string content" },
            "bufferRevs": { "t-obj": 4 },
            "removeBuffers": []
        })
        .to_string();
        let resp_str =
            dispatch_core_rpc(&host, &req("saveSessionDelta", json!([legacy_str]))).unwrap();
        assert!(
            resp_str.ok,
            "legacy string saveSessionDelta failed: {:?}",
            resp_str.error
        );

        let loaded2: Value =
            serde_json::from_str(&host.session.load_raw().unwrap()).expect("valid json");
        assert_eq!(loaded2["tabs"][0]["content"], "legacy string content");
        assert_eq!(loaded2["tabs"][0]["contentRev"], 4);

        // Invalid non-object value fails with SESSION_SAVE_FAILED
        let resp_bad = dispatch_core_rpc(&host, &req("saveSessionDelta", json!([12345]))).unwrap();
        assert!(!resp_bad.ok);
        drop(dir);
    }

    #[test]
    fn param_str_ref_borrows_from_array_and_object_params() {
        let arr = json!(["dir", "png", "YWJj", 42]);
        assert_eq!(param_str_ref(&arr, 2, "dataBase64"), Some("YWJj"));
        assert_eq!(param_str_ref(&arr, 3, "num"), None);
        assert_eq!(param_str_ref(&arr, 9, "missing"), None);
        assert_eq!(param_str(&arr, 2, "dataBase64").as_deref(), Some("YWJj"));

        let obj = json!({ "dataBase64": "YWJj", "count": 1 });
        assert_eq!(param_str_ref(&obj, 2, "dataBase64"), Some("YWJj"));
        assert_eq!(param_str_ref(&obj, 0, "count"), None);
        assert_eq!(param_str_ref(&obj, 0, "missing"), None);
        assert_eq!(param_str(&obj, 2, "dataBase64").as_deref(), Some("YWJj"));

        assert_eq!(param_str_ref(&Value::Null, 0, "dataBase64"), None);
    }
}
