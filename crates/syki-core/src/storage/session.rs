//! Editor session persistence (`session.json` + per-tab `session-buffers/`)
//! backed by atomic writes.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::storage::{atomic, StorageError};

/// Subdirectory under `<data_dir>` holding per-tab UTF-8 buffer files.
const SESSION_BUFFERS_DIR: &str = "session-buffers";

/// Maximum accepted length in bytes for a tab ID.
const MAX_TAB_ID_LEN: usize = 256;

/// Returns `true` if `stem` (case-insensitive) is a reserved Windows device name.
fn is_windows_reserved_name(stem: &str) -> bool {
    let lower = stem.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "con"
            | "prn"
            | "aux"
            | "nul"
            | "com1"
            | "com2"
            | "com3"
            | "com4"
            | "com5"
            | "com6"
            | "com7"
            | "com8"
            | "com9"
            | "lpt1"
            | "lpt2"
            | "lpt3"
            | "lpt4"
            | "lpt5"
            | "lpt6"
            | "lpt7"
            | "lpt8"
            | "lpt9"
    )
}

fn invalid_input(msg: impl Into<String>) -> StorageError {
    StorageError::Io(std::io::Error::new(
        std::io::ErrorKind::InvalidInput,
        msg.into(),
    ))
}

/// Validates a tab ID and maps it to a safe filename inside `session-buffers/`.
///
/// Rejects empty IDs, path separators, traversal sequences (`..`), control
/// characters, and excessively long IDs. Safe ASCII IDs map directly to
/// `<tab_id>.txt`; other valid IDs (or Windows reserved device names) map to a
/// deterministic SHA-256 hex filename `h-<sha256>.txt`.
pub(crate) fn buffer_filename_for_tab_id(tab_id: &str) -> Result<String, StorageError> {
    if tab_id.is_empty() || tab_id.len() > MAX_TAB_ID_LEN {
        return Err(invalid_input("invalid tab id: empty or too long"));
    }
    if tab_id == "."
        || tab_id == ".."
        || tab_id.contains("..")
        || tab_id
            .chars()
            .any(|c| matches!(c, '/' | '\\' | ':' | '\0') || c.is_control())
    {
        return Err(invalid_input(format!(
            "invalid tab id: contains disallowed path characters ({tab_id:?})"
        )));
    }

    let is_safe_ascii = tab_id.len() <= 80
        && !tab_id.starts_with('.')
        && tab_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
        && !is_windows_reserved_name(tab_id.split('.').next().unwrap_or(tab_id));

    if is_safe_ascii {
        Ok(format!("{tab_id}.txt"))
    } else {
        use std::fmt::Write as _;
        let mut hasher = Sha256::new();
        hasher.update(tab_id.as_bytes());
        let digest = hasher.finalize();
        let mut hex = String::with_capacity(64);
        for byte in digest.iter() {
            let _ = write!(hex, "{byte:02x}");
        }
        Ok(format!("h-{hex}.txt"))
    }
}

/// Controls fsync durability for per-tab buffer writes during a delta save.
///
/// In both modes, `session.json` is committed with full `sync_all()` durability
/// and every buffer file is replaced atomically via temp-file + rename.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionSaveDurability {
    /// Skip per-buffer `sync_all()` during periodic autosaves; only `session.json`
    /// issues a `sync_all()` barrier.
    Autosave,
    /// Issue `sync_all()` on every written buffer file as well as `session.json`
    /// (used for shutdown/sync flush).
    FullSync,
}

type PendingBufferWrite<'a> = (&'a str, PathBuf, &'a str, Option<u64>);

/// Result of reading `session.json` once at startup for both the native Boot Membrane
/// preview and the WebView2 preload seed.
#[derive(Debug)]
pub struct ActiveTabPreviewLoad {
    /// Active tab `(title, content_prefix)` capped to `max_bytes`, when the manifest
    /// contains at least one tab.
    pub preview: Option<(String, String)>,
    /// File metadata captured from the open `session.json` handle without a second stat.
    pub metadata: Option<std::fs::Metadata>,
    /// Validated raw `session.json` content (before any v2 `session-buffers/` reassembly).
    /// `None` when `session.json` is missing, empty/whitespace-only, or malformed JSON.
    pub raw_json: Option<String>,
}

/// Outcome of [`SessionStore::save_delta_raw_with_durability_and_preview`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionDeltaSaveOutcome {
    /// The incoming delta was stale (older `saveSeq` or `contentRev`) and aborted
    /// before touching disk.
    Stale,
    /// The delta committed cleanly. `preview` holds `(title, content_prefix)` when
    /// `preview_max_bytes` was requested and the manifest contains at least one tab.
    Committed { preview: Option<(String, String)> },
}

#[derive(Default)]
struct SessionStoreState {
    /// Highest committed `contentRev` per tab ID for monotonic buffer guards.
    committed_revs: HashMap<String, u64>,
    /// Highest committed monotonic `saveSeq` for whole-delta ordering guards.
    committed_seq: Option<u64>,
}

/// Reads and atomically persists editor tab/pane session JSON and per-tab buffers.
pub struct SessionStore {
    path: PathBuf,
    lock: Mutex<SessionStoreState>,
}

impl SessionStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            lock: Mutex::new(SessionStoreState::default()),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Directory holding per-tab content buffers (`<data_dir>/session-buffers`).
    pub fn buffers_dir(&self) -> PathBuf {
        let parent = match self.path.parent() {
            Some(dir) if !dir.as_os_str().is_empty() => dir,
            _ => Path::new("."),
        };
        parent.join(SESSION_BUFFERS_DIR)
    }

    fn buffer_path_for_tab(&self, tab_id: &str) -> Result<PathBuf, StorageError> {
        let file_name = buffer_filename_for_tab_id(tab_id)?;
        let dir = self.buffers_dir();
        let full = dir.join(&file_name);
        if full.parent() != Some(dir.as_path()) {
            return Err(invalid_input(
                "invalid tab id: resolved outside buffers dir",
            ));
        }
        Ok(full)
    }

    fn needs_buffer_reassembly(parsed: &Value) -> bool {
        parsed
            .get("tabs")
            .and_then(Value::as_array)
            .map(|tabs| {
                tabs.iter()
                    .any(|tab| tab.get("hasBuffer").and_then(Value::as_bool) == Some(true))
            })
            .unwrap_or(false)
    }

    fn reassemble_buffers(&self, parsed: &mut Value) {
        if let Some(tabs) = parsed.get_mut("tabs").and_then(Value::as_array_mut) {
            for tab in tabs.iter_mut() {
                let has_buffer = tab
                    .get("hasBuffer")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if !has_buffer {
                    continue;
                }
                let Some(tab_id) = tab.get("id").and_then(Value::as_str).map(str::to_owned) else {
                    continue;
                };
                let Ok(buf_path) = self.buffer_path_for_tab(&tab_id) else {
                    continue;
                };
                if let Ok(content) = std::fs::read_to_string(&buf_path) {
                    if let Some(obj) = tab.as_object_mut() {
                        obj.insert("content".to_string(), Value::String(content));
                    }
                }
            }
        }
    }

    /// Loads `session.json`, reassembling any `hasBuffer: true` tabs from
    /// `<data_dir>/session-buffers/`. Legacy monolithic `session.json` files
    /// and unreadable/corrupt files are returned verbatim so the frontend's
    /// existing migration and `sessionUnreadable` handling remain intact.
    pub fn load_raw(&self) -> Result<String, StorageError> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let text = match std::fs::read_to_string(&self.path) {
            Ok(text) => text,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(String::new()),
            Err(err) => return Err(StorageError::Io(err)),
        };

        let mut parsed: Value = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(_) => return Ok(text),
        };

        if !Self::needs_buffer_reassembly(&parsed) {
            return Ok(text);
        }

        self.reassemble_buffers(&mut parsed);

        Ok(serde_json::to_string(&parsed)?)
    }

    /// Loads and validates `session.json` with a single JSON parse, reassembling
    /// any `hasBuffer: true` tabs from `<data_dir>/session-buffers/`.
    ///
    /// Returns `Ok(None)` when `session.json` is missing, empty/whitespace-only,
    /// or contains malformed JSON. Valid legacy v1 and reassembled v2 payloads
    /// are returned as a JSON string identical to [`Self::load_raw`].
    pub fn load_valid_raw(&self) -> Result<Option<String>, StorageError> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let text = match std::fs::read_to_string(&self.path) {
            Ok(text) => text,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(StorageError::Io(err)),
        };

        if text.trim().is_empty() {
            return Ok(None);
        }

        let mut parsed: Value = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(_) => return Ok(None),
        };

        if !Self::needs_buffer_reassembly(&parsed) {
            return Ok(Some(text));
        }

        self.reassemble_buffers(&mut parsed);

        Ok(Some(serde_json::to_string(&parsed)?))
    }

    /// Loads and validates `session.json` with a single JSON parse, reassembling
    /// any `hasBuffer: true` tabs from `<data_dir>/session-buffers/`, and returns
    /// the parsed [`serde_json::Value`] directly without re-serializing.
    ///
    /// Returns `Ok(None)` when `session.json` is missing, empty/whitespace-only,
    /// or contains malformed JSON.
    pub fn load_valid_value(&self) -> Result<Option<Value>, StorageError> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let text = match std::fs::read_to_string(&self.path) {
            Ok(text) => text,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(StorageError::Io(err)),
        };

        if text.trim().is_empty() {
            return Ok(None);
        }

        let mut parsed: Value = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(_) => return Ok(None),
        };

        if Self::needs_buffer_reassembly(&parsed) {
            self.reassemble_buffers(&mut parsed);
        }

        Ok(Some(parsed))
    }

    /// Finalizes a previously read and validated `session.json` payload for preload injection,
    /// reassembling any `hasBuffer: true` tabs from `<data_dir>/session-buffers/` without
    /// re-reading `session.json` from disk.
    pub fn reassemble_valid_raw(&self, raw_json: String) -> Result<String, StorageError> {
        if !raw_json.contains("\"hasBuffer\"") {
            return Ok(raw_json);
        }
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut parsed: Value = match serde_json::from_str(&raw_json) {
            Ok(v) => v,
            Err(_) => return Ok(raw_json),
        };
        if !Self::needs_buffer_reassembly(&parsed) {
            return Ok(raw_json);
        }
        self.reassemble_buffers(&mut parsed);
        Ok(serde_json::to_string(&parsed)?)
    }

    /// Finalizes a previously read and validated `session.json` payload into a
    /// [`serde_json::Value`] for preload injection, reassembling any `hasBuffer: true`
    /// tabs from `<data_dir>/session-buffers/` without re-reading `session.json` from disk
    /// or re-serializing to a JSON string.
    pub fn reassemble_valid_value(&self, raw_json: &str) -> Result<Option<Value>, StorageError> {
        if raw_json.trim().is_empty() {
            return Ok(None);
        }
        let mut parsed: Value = match serde_json::from_str(raw_json) {
            Ok(v) => v,
            Err(_) => return Ok(None),
        };
        if Self::needs_buffer_reassembly(&parsed) {
            let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
            self.reassemble_buffers(&mut parsed);
        }
        Ok(Some(parsed))
    }

    /// Reads only the active tab's title and a bounded UTF-8 prefix (`<= max_bytes`) of its
    /// content without loading or reassembling inactive tabs. Used by the native Boot Membrane
    /// to paint the restored note within ~10 ms while the full Editor Canvas warms up.
    pub fn load_active_tab_preview(&self, max_bytes: usize) -> Option<(String, String)> {
        self.load_active_tab_preview_with_metadata(max_bytes).0
    }

    fn extract_active_tab_preview_from_manifest(
        &self,
        manifest: &Value,
        in_memory_buffers: Option<&[PendingBufferWrite<'_>]>,
        max_bytes: usize,
    ) -> Option<(String, String)> {
        fn truncate_utf8_str(s: &str, max_bytes: usize) -> String {
            let mut end = max_bytes.min(s.len());
            while end > 0 && !s.is_char_boundary(end) {
                end -= 1;
            }
            s[..end].to_string()
        }

        fn read_utf8_file_prefix(path: &Path, max_bytes: usize) -> Option<String> {
            use std::io::Read as _;
            if max_bytes == 0 {
                return Some(String::new());
            }
            let file = std::fs::File::open(path).ok()?;
            let mut buf = Vec::with_capacity(max_bytes.min(8192));
            file.take(max_bytes as u64).read_to_end(&mut buf).ok()?;
            match std::str::from_utf8(&buf) {
                Ok(valid) => Some(valid.to_string()),
                Err(err) => {
                    let valid_len = err.valid_up_to();
                    Some(
                        std::str::from_utf8(&buf[..valid_len])
                            .unwrap_or("")
                            .to_string(),
                    )
                }
            }
        }

        let tabs = manifest.get("tabs").and_then(Value::as_array)?;
        if tabs.is_empty() {
            return None;
        }
        let active_id = manifest.get("activeTabId").and_then(|v| match v {
            Value::String(s) if !s.is_empty() => Some(s.clone()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        });
        let active_tab = active_id
            .as_deref()
            .and_then(|want| {
                tabs.iter().find(|t| match t.get("id") {
                    Some(Value::String(s)) => s == want,
                    Some(Value::Number(n)) => n.to_string() == want,
                    _ => false,
                })
            })
            .unwrap_or(&tabs[0]);

        let path_str = active_tab
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let title = active_tab
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                if path_str.is_empty() {
                    None
                } else {
                    Path::new(path_str)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                }
            })
            .unwrap_or_else(|| "Untitled".to_string());

        let has_buffer = active_tab
            .get("hasBuffer")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let content = if has_buffer {
            active_tab
                .get("id")
                .and_then(Value::as_str)
                .and_then(|id| {
                    if let Some(in_mem) = in_memory_buffers.and_then(|writes| {
                        writes
                            .iter()
                            .rev()
                            .find(|(tab_id, _, _, _)| *tab_id == id)
                            .map(|(_, _, content, _)| *content)
                    }) {
                        return Some(truncate_utf8_str(in_mem, max_bytes));
                    }
                    self.buffer_path_for_tab(id)
                        .ok()
                        .and_then(|p| read_utf8_file_prefix(&p, max_bytes))
                })
                .unwrap_or_default()
        } else if let Some(inline) = active_tab.get("content").and_then(Value::as_str) {
            truncate_utf8_str(inline, max_bytes)
        } else if !path_str.is_empty() {
            read_utf8_file_prefix(Path::new(path_str), max_bytes).unwrap_or_default()
        } else {
            String::new()
        };

        Some((title, content))
    }

    /// Same as [`Self::load_active_tab_preview`], while also returning `std::fs::Metadata`
    /// captured from the already-open `session.json` file handle so callers avoid an extra
    /// path-based `stat` syscall on the UI thread.
    pub fn load_active_tab_preview_with_metadata(
        &self,
        max_bytes: usize,
    ) -> (Option<(String, String)>, Option<std::fs::Metadata>) {
        let loaded = self.load_active_tab_preview_with_metadata_and_raw(max_bytes);
        (loaded.preview, loaded.metadata)
    }

    /// Reads `session.json` once, capturing file metadata, validating JSON, extracting the
    /// active tab preview (`<= max_bytes`), and returning the validated raw JSON payload so
    /// startup preload can reuse it without re-reading `session.json` from disk.
    pub fn load_active_tab_preview_with_metadata_and_raw(
        &self,
        max_bytes: usize,
    ) -> ActiveTabPreviewLoad {
        use std::io::Read as _;

        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let Ok(mut file) = std::fs::File::open(&self.path) else {
            return ActiveTabPreviewLoad {
                preview: None,
                metadata: None,
                raw_json: None,
            };
        };
        let metadata = file.metadata().ok();
        let mut text = String::new();
        if file.read_to_string(&mut text).is_err() {
            return ActiveTabPreviewLoad {
                preview: None,
                metadata,
                raw_json: None,
            };
        }
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return ActiveTabPreviewLoad {
                preview: None,
                metadata,
                raw_json: None,
            };
        }
        let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
            return ActiveTabPreviewLoad {
                preview: None,
                metadata,
                raw_json: None,
            };
        };
        let preview = self.extract_active_tab_preview_from_manifest(&parsed, None, max_bytes);
        ActiveTabPreviewLoad {
            preview,
            metadata,
            raw_json: Some(text),
        }
    }

    /// Incremental delta save with explicit buffer durability:
    /// 1. Validates the delta payload, manifest shape, and all tab IDs before writing.
    /// 2. Atomically writes each changed tab buffer under `session-buffers/`.
    /// 3. Atomically writes the compact manifest to `session.json` with `sync_all()`.
    /// 4. Removes explicitly deleted/cleaned buffers and sweeps orphaned buffer files
    ///    when removals occurred or `session.json` was missing before the save.
    pub fn save_delta_raw_with_durability(
        &self,
        delta_json: &str,
        durability: SessionSaveDurability,
    ) -> Result<(), StorageError> {
        self.save_delta_raw_with_durability_and_preview(delta_json, durability, None)
            .map(|_| ())
    }

    /// Same as [`Self::save_delta_raw_with_durability`], accepting an already-parsed
    /// JSON [`Value`] directly without re-stringifying or re-parsing.
    pub fn save_delta_value_with_durability(
        &self,
        root: &Value,
        durability: SessionSaveDurability,
    ) -> Result<(), StorageError> {
        self.save_delta_value_with_durability_and_preview(root, durability, None)
            .map(|_| ())
    }

    /// Same as [`Self::save_delta_raw_with_durability`], while reporting whether the delta
    /// committed or aborted as stale, and optionally deriving the active-tab preview directly
    /// from the parsed `manifest` and written `fresh_writes` buffers in memory without
    /// re-reading `session.json` from disk.
    pub fn save_delta_raw_with_durability_and_preview(
        &self,
        delta_json: &str,
        durability: SessionSaveDurability,
        preview_max_bytes: Option<usize>,
    ) -> Result<SessionDeltaSaveOutcome, StorageError> {
        let root: Value = serde_json::from_str(delta_json)?;
        self.save_delta_value_with_durability_and_preview(&root, durability, preview_max_bytes)
    }

    /// Same as [`Self::save_delta_raw_with_durability_and_preview`], accepting an already-parsed
    /// JSON [`Value`] directly so callers that receive structured RPC objects avoid re-stringifying
    /// and re-parsing the delta payload.
    pub fn save_delta_value_with_durability_and_preview(
        &self,
        root: &Value,
        durability: SessionSaveDurability,
        preview_max_bytes: Option<usize>,
    ) -> Result<SessionDeltaSaveOutcome, StorageError> {
        let root_obj = root
            .as_object()
            .ok_or_else(|| invalid_input("session delta payload must be a JSON object"))?;

        let manifest = root_obj
            .get("manifest")
            .ok_or_else(|| invalid_input("session delta missing manifest object"))?;
        let manifest_obj = manifest
            .as_object()
            .ok_or_else(|| invalid_input("session delta manifest must be a JSON object"))?;
        let manifest_tabs = manifest_obj
            .get("tabs")
            .and_then(Value::as_array)
            .ok_or_else(|| invalid_input("session delta manifest.tabs must be an array"))?;

        // Validate manifest tab IDs, collect live buffer filenames, and record per-tab contentRev.
        let mut live_buffer_files: HashSet<String> = HashSet::new();
        let mut manifest_revs: HashMap<&str, u64> = HashMap::new();
        let mut live_buffer_tab_ids: HashSet<&str> = HashSet::new();
        for tab in manifest_tabs {
            let tab_obj = tab
                .as_object()
                .ok_or_else(|| invalid_input("session delta manifest tab must be an object"))?;
            let tab_id_opt = tab_obj.get("id").and_then(Value::as_str);
            if let (Some(tab_id), Some(rev)) = (
                tab_id_opt,
                tab_obj.get("contentRev").and_then(Value::as_u64),
            ) {
                manifest_revs.insert(tab_id, rev);
            }
            let has_buffer = tab_obj
                .get("hasBuffer")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if has_buffer {
                let tab_id = tab_id_opt.ok_or_else(|| {
                    invalid_input("manifest tab with hasBuffer must have string id")
                })?;
                let file_name = buffer_filename_for_tab_id(tab_id)?;
                live_buffer_files.insert(file_name);
                live_buffer_tab_ids.insert(tab_id);
            }
        }

        // Parse optional monotonic saveSeq (top-level or embedded in manifest) for
        // whole-delta ordering, including structural-only tab-open/close races.
        let incoming_save_seq = match root_obj
            .get("saveSeq")
            .filter(|v| !v.is_null())
            .or_else(|| manifest_obj.get("saveSeq").filter(|v| !v.is_null()))
        {
            None => None,
            Some(val) => Some(val.as_u64().ok_or_else(|| {
                invalid_input("session delta saveSeq must be a non-negative integer")
            })?),
        };

        // Parse optional per-tab bufferRevs map (takes precedence over manifest tab contentRev).
        let mut incoming_buffer_revs: HashMap<&str, u64> = manifest_revs.clone();
        if let Some(revs_val) = root_obj.get("bufferRevs") {
            let revs_obj = revs_val
                .as_object()
                .ok_or_else(|| invalid_input("session delta bufferRevs must be an object"))?;
            for (tab_id, rev_val) in revs_obj {
                let rev = rev_val.as_u64().ok_or_else(|| {
                    invalid_input(format!(
                        "bufferRevs entry for tab {tab_id:?} must be a non-negative integer"
                    ))
                })?;
                incoming_buffer_revs.insert(tab_id.as_str(), rev);
            }
        }

        // Validate all incoming buffer writes before touching disk.
        let mut pending_writes: Vec<(&str, PathBuf, &str)> = Vec::new();
        if let Some(buffers_val) = root_obj.get("buffers") {
            let buffers_obj: &Map<String, Value> = buffers_val
                .as_object()
                .ok_or_else(|| invalid_input("session delta buffers must be an object"))?;
            for (tab_id, content_val) in buffers_obj {
                let content = content_val.as_str().ok_or_else(|| {
                    invalid_input(format!(
                        "buffer content for tab {tab_id:?} must be a string"
                    ))
                })?;
                let buf_path = self.buffer_path_for_tab(tab_id)?;
                pending_writes.push((tab_id.as_str(), buf_path, content));
            }
        }

        // Validate all explicit removals before touching disk.
        let mut pending_removals: Vec<(&str, PathBuf)> = Vec::new();
        if let Some(remove_val) = root_obj.get("removeBuffers") {
            let remove_arr = remove_val
                .as_array()
                .ok_or_else(|| invalid_input("session delta removeBuffers must be an array"))?;
            for item in remove_arr {
                let tab_id = item
                    .as_str()
                    .ok_or_else(|| invalid_input("removeBuffers entries must be strings"))?;
                let buf_path = self.buffer_path_for_tab(tab_id)?;
                pending_removals.push((tab_id, buf_path));
            }
        }

        let mut state = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let session_missing_before_save = !self.path.exists();
        if session_missing_before_save {
            state.committed_revs.clear();
            state.committed_seq = None;
        }

        let is_stale_seq = match (incoming_save_seq, state.committed_seq) {
            (Some(inc), Some(cur)) => inc < cur,
            _ => false,
        };

        // Filter out stale buffer writes whose incoming contentRev is lower than
        // the last committed revision for that tab.
        let mut skipped_stale_buffer = false;
        let mut fresh_writes: Vec<(&str, PathBuf, &str, Option<u64>)> =
            Vec::with_capacity(pending_writes.len());
        for (tab_id, buf_path, content) in pending_writes {
            let incoming_rev = incoming_buffer_revs.get(tab_id).copied();
            let committed_rev = state.committed_revs.get(tab_id).copied();
            if let (Some(inc), Some(cur)) = (incoming_rev, committed_rev) {
                if inc < cur {
                    skipped_stale_buffer = true;
                    continue;
                }
            }
            fresh_writes.push((tab_id, buf_path, content, incoming_rev));
        }

        let manifest_has_stale_tab = manifest_revs.iter().any(|(tab_id, inc)| {
            state
                .committed_revs
                .get(*tab_id)
                .map(|cur| *inc < *cur)
                .unwrap_or(false)
        });

        let removal_has_stale_tab = pending_removals.iter().any(|(tab_id, _)| {
            incoming_buffer_revs
                .get(tab_id)
                .or_else(|| manifest_revs.get(tab_id))
                .zip(state.committed_revs.get(*tab_id))
                .map(|(inc, cur)| inc < cur)
                .unwrap_or(false)
        });

        // Abort any stale delta unconditionally before touching disk so an older
        // snapshot cannot write partial buffers, regress session.json, or sweep
        // live buffers created by newer deltas.
        if is_stale_seq || skipped_stale_buffer || manifest_has_stale_tab || removal_has_stale_tab {
            return Ok(SessionDeltaSaveOutcome::Stale);
        }

        // Step 1: Write every non-stale changed tab buffer atomically before updating manifest.
        if !fresh_writes.is_empty() {
            std::fs::create_dir_all(self.buffers_dir())?;
            let sync_buffers = durability == SessionSaveDurability::FullSync;
            for (tab_id, buf_path, content, incoming_rev) in &fresh_writes {
                atomic::write_atomic_bytes_in_existing_dir(
                    buf_path,
                    content.as_bytes(),
                    sync_buffers,
                )?;
                if let Some(rev) = incoming_rev {
                    let entry = state
                        .committed_revs
                        .entry((*tab_id).to_string())
                        .or_insert(0);
                    if *rev > *entry {
                        *entry = *rev;
                    }
                }
            }
        }

        // Step 2: Commit the compact manifest atomically, honoring durability for sync_all().
        let manifest_bytes = serde_json::to_vec(manifest)?;
        let sync_manifest = durability == SessionSaveDurability::FullSync;
        atomic::write_atomic_bytes_with_sync(&self.path, &manifest_bytes, sync_manifest)?;

        for tab_id in &live_buffer_tab_ids {
            if let Some(rev) = manifest_revs.get(tab_id) {
                let entry = state
                    .committed_revs
                    .entry((*tab_id).to_string())
                    .or_insert(0);
                if *rev > *entry {
                    *entry = *rev;
                }
            }
        }

        if let Some(seq) = incoming_save_seq {
            state.committed_seq = Some(state.committed_seq.map_or(seq, |cur| cur.max(seq)));
        }

        // Step 3: Delete stale buffers and sweep orphans only after a non-stale
        // manifest has committed, and only when removals occurred or session.json
        // was missing before this save (e.g. manual session reset).
        let has_removals = !pending_removals.is_empty();
        for (tab_id, buf_path) in pending_removals {
            let is_stale_removal = incoming_buffer_revs
                .get(tab_id)
                .or_else(|| manifest_revs.get(tab_id))
                .zip(state.committed_revs.get(tab_id))
                .map(|(inc, cur)| inc < cur)
                .unwrap_or(false);
            if is_stale_removal {
                continue;
            }
            let _ = std::fs::remove_file(&buf_path);
            if !live_buffer_tab_ids.contains(tab_id) {
                state.committed_revs.remove(tab_id);
            }
        }
        if has_removals || session_missing_before_save {
            self.sweep_orphaned_buffers(&live_buffer_files);
        }

        let preview = preview_max_bytes.and_then(|max_bytes| {
            self.extract_active_tab_preview_from_manifest(manifest, Some(&fresh_writes), max_bytes)
        });

        Ok(SessionDeltaSaveOutcome::Committed { preview })
    }

    fn sweep_orphaned_buffers(&self, live_buffer_files: &HashSet<String>) {
        let dir = self.buffers_dir();
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.ends_with(".txt") && !live_buffer_files.contains(name) {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn missing_session_returns_empty_string_and_saves_round_trip() {
        let dir = tempdir().expect("tempdir");
        let store = SessionStore::new(dir.path().join("session.json"));
        assert_eq!(store.load_raw().expect("missing session"), "");

        let delta = json!({
            "manifest": {
                "version": 2,
                "tabs": [{"id": "t1", "title": "note.md", "hasBuffer": false}],
                "activeTabId": "t1"
            }
        });
        store
            .save_delta_raw_with_durability(&delta.to_string(), SessionSaveDurability::Autosave)
            .expect("save session delta");
        let reloaded: Value =
            serde_json::from_str(&store.load_raw().expect("reload session")).expect("parse");
        assert_eq!(reloaded["activeTabId"], "t1");
        assert_eq!(reloaded["tabs"][0]["title"], "note.md");
    }

    #[test]
    fn malformed_session_json_is_rejected() {
        let dir = tempdir().expect("tempdir");
        let store = SessionStore::new(dir.path().join("session.json"));
        assert!(matches!(
            store.save_delta_raw_with_durability("{bad", SessionSaveDurability::Autosave),
            Err(StorageError::Json(_))
        ));
        assert!(!store.path().exists());
    }

    #[test]
    fn delta_writes_buffers_atomically_and_reassembles_on_load() {
        let dir = tempdir().expect("tempdir");
        let store = SessionStore::new(dir.path().join("session.json"));

        let delta = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabCounter": 2,
                "tabs": [
                    {
                        "id": "tab-1",
                        "title": "Untitled.md",
                        "path": "",
                        "isDirty": true,
                        "encoding": "UTF-8",
                        "cursorPos": 5,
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
                        "diskSig": "sig-clean",
                        "contentRev": 0,
                        "hasBuffer": false
                    }
                ]
            },
            "buffers": {
                "tab-1": "unsaved draft body"
            },
            "removeBuffers": []
        });

        store
            .save_delta_raw_with_durability(&delta.to_string(), SessionSaveDurability::Autosave)
            .expect("save delta");

        // Manifest itself stays compact and omits tab content.
        let raw_manifest = std::fs::read_to_string(store.path()).expect("read manifest");
        assert!(!raw_manifest.contains("unsaved draft body"));

        // Buffer file exists only for the dirty/untitled tab.
        assert_eq!(
            std::fs::read_to_string(store.buffers_dir().join("tab-1.txt")).expect("read buf"),
            "unsaved draft body"
        );
        assert!(!store.buffers_dir().join("tab-2.txt").exists());

        // load_raw reassembles dirty buffer while leaving clean file-backed tab without content.
        let loaded: Value =
            serde_json::from_str(&store.load_raw().expect("load_raw")).expect("parse");
        assert_eq!(loaded["tabs"][0]["content"], "unsaved draft body");
        assert!(loaded["tabs"][1].get("content").is_none());
    }

    #[test]
    fn delta_cleans_up_buffers_on_tab_close_and_clean_save() {
        let dir = tempdir().expect("tempdir");
        let store = SessionStore::new(dir.path().join("session.json"));

        let delta1 = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabs": [
                    { "id": "tab-1", "title": "a.md", "path": "a.md", "isDirty": true, "hasBuffer": true, "contentRev": 1 },
                    { "id": "tab-2", "title": "b.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 1 }
                ]
            },
            "buffers": {
                "tab-1": "dirty a",
                "tab-2": "dirty b"
            },
            "removeBuffers": []
        });
        store
            .save_delta_raw_with_durability(&delta1.to_string(), SessionSaveDurability::Autosave)
            .expect("delta1");
        assert!(store.buffers_dir().join("tab-1.txt").exists());
        assert!(store.buffers_dir().join("tab-2.txt").exists());

        // tab-1 becomes clean (saved to disk), tab-2 is closed.
        let delta2 = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabs": [
                    { "id": "tab-1", "title": "a.md", "path": "a.md", "isDirty": false, "hasBuffer": false, "contentRev": 1 }
                ]
            },
            "buffers": {},
            "removeBuffers": ["tab-1", "tab-2"]
        });
        store
            .save_delta_raw_with_durability(&delta2.to_string(), SessionSaveDurability::Autosave)
            .expect("delta2");
        assert!(!store.buffers_dir().join("tab-1.txt").exists());
        assert!(!store.buffers_dir().join("tab-2.txt").exists());
    }

    #[test]
    fn deleting_session_json_starts_clean_and_sweeps_orphaned_buffers_on_next_save() {
        let dir = tempdir().expect("tempdir");
        let store = SessionStore::new(dir.path().join("session.json"));

        let delta1 = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "old-tab",
                "tabs": [
                    { "id": "old-tab", "title": "old.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 1 }
                ]
            },
            "buffers": { "old-tab": "old content" }
        });
        store
            .save_delta_raw_with_durability(&delta1.to_string(), SessionSaveDurability::Autosave)
            .expect("delta1");
        assert!(store.buffers_dir().join("old-tab.txt").exists());

        // User deletes session.json to reset session.
        std::fs::remove_file(store.path()).expect("remove session.json");
        assert_eq!(store.load_raw().expect("clean session"), "");

        // Next save in fresh session sweeps orphaned old-tab.txt automatically.
        let delta2 = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "new-tab",
                "tabs": [
                    { "id": "new-tab", "title": "new.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 1 }
                ]
            },
            "buffers": { "new-tab": "fresh content" }
        });
        store
            .save_delta_raw_with_durability(&delta2.to_string(), SessionSaveDurability::Autosave)
            .expect("delta2");
        assert!(!store.buffers_dir().join("old-tab.txt").exists());
        assert!(store.buffers_dir().join("new-tab.txt").exists());
    }

    #[test]
    fn legacy_monolithic_session_loads_cleanly_and_migrates_on_delta_save() {
        let dir = tempdir().expect("tempdir");
        let store = SessionStore::new(dir.path().join("session.json"));

        let legacy = json!({
            "activeTabId": "legacy-1",
            "tabCounter": 2,
            "tabs": [
                {
                    "id": "legacy-1",
                    "title": "legacy.md",
                    "path": "",
                    "content": "legacy inline content",
                    "isDirty": true,
                    "encoding": "UTF-8",
                    "cursorPos": 4
                }
            ]
        })
        .to_string();
        std::fs::write(store.path(), &legacy).expect("write legacy");

        // Legacy monolithic session loads cleanly verbatim.
        assert_eq!(store.load_raw().expect("load legacy"), legacy);

        // Next delta save migrates cleanly to v2 manifest + buffer file.
        let migrated = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "legacy-1",
                "tabCounter": 2,
                "tabs": [
                    {
                        "id": "legacy-1",
                        "title": "legacy.md",
                        "path": "",
                        "isDirty": true,
                        "encoding": "UTF-8",
                        "cursorPos": 4,
                        "contentRev": 1,
                        "hasBuffer": true
                    }
                ]
            },
            "buffers": { "legacy-1": "legacy inline content" }
        });
        store
            .save_delta_raw_with_durability(&migrated.to_string(), SessionSaveDurability::Autosave)
            .expect("migrate delta");
        let reloaded: Value =
            serde_json::from_str(&store.load_raw().expect("reload")).expect("parse");
        assert_eq!(reloaded["tabs"][0]["content"], "legacy inline content");
    }

    #[test]
    fn invalid_tab_ids_and_malformed_manifests_are_rejected() {
        let dir = tempdir().expect("tempdir");
        let store = SessionStore::new(dir.path().join("session.json"));

        for bad_id in [
            "",
            ".",
            "..",
            "../escape",
            "a/b",
            "a\\b",
            "foo:bar",
            "bad\0id",
        ] {
            let payload = json!({
                "manifest": {
                    "version": 2,
                    "tabs": [{ "id": bad_id, "hasBuffer": true }]
                },
                "buffers": { (bad_id): "evil" }
            });
            assert!(
                store
                    .save_delta_raw_with_durability(
                        &payload.to_string(),
                        SessionSaveDurability::Autosave,
                    )
                    .is_err(),
                "expected invalid tab id {bad_id:?} to be rejected"
            );
            assert!(
                !store.path().exists(),
                "manifest must not be written on error"
            );
        }

        // Malformed JSON or missing manifest/tabs must be rejected without writing.
        assert!(matches!(
            store.save_delta_raw_with_durability("{not-json", SessionSaveDurability::Autosave),
            Err(StorageError::Json(_))
        ));
        assert!(store
            .save_delta_raw_with_durability(r#"{"buffers":{}}"#, SessionSaveDurability::Autosave)
            .is_err());
        assert!(store
            .save_delta_raw_with_durability(
                r#"{"manifest":{"tabs":"not-array"}}"#,
                SessionSaveDurability::Autosave,
            )
            .is_err());
        assert!(store
            .save_delta_raw_with_durability(
                r#"{"manifest":{"tabs":[]},"buffers":{"t1":123}}"#,
                SessionSaveDurability::Autosave,
            )
            .is_err());
        assert!(!store.path().exists());
    }

    #[test]
    fn autosave_skips_orphan_sweep_unless_removals_or_missing_session() {
        let dir = tempdir().expect("tempdir");
        let store = SessionStore::new(dir.path().join("session.json"));

        // Initial save establishes session.json and live tab-1 buffer.
        let delta1 = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabs": [
                    { "id": "tab-1", "title": "a.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 1 }
                ]
            },
            "buffers": { "tab-1": "v1" },
            "removeBuffers": []
        });
        store
            .save_delta_raw_with_durability(&delta1.to_string(), SessionSaveDurability::Autosave)
            .expect("delta1");

        // Plant a stray orphan .txt file in session-buffers/.
        let orphan = store.buffers_dir().join("stray-orphan.txt");
        std::fs::write(&orphan, "stale").expect("write orphan");

        // Autosave with existing session.json and empty removeBuffers skips sweep_orphaned_buffers.
        let delta2 = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabs": [
                    { "id": "tab-1", "title": "a.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 2 }
                ]
            },
            "buffers": { "tab-1": "v2" },
            "removeBuffers": []
        });
        store
            .save_delta_raw_with_durability(&delta2.to_string(), SessionSaveDurability::Autosave)
            .expect("delta2");
        assert!(
            orphan.exists(),
            "orphan sweep must be skipped when removeBuffers is empty and session.json exists"
        );

        // Autosave with non-empty removeBuffers runs sweep_orphaned_buffers and removes orphans.
        let delta3 = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabs": [
                    { "id": "tab-1", "title": "a.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 3 }
                ]
            },
            "buffers": { "tab-1": "v3" },
            "removeBuffers": ["closed-tab"]
        });
        store
            .save_delta_raw_with_durability(&delta3.to_string(), SessionSaveDurability::Autosave)
            .expect("delta3");
        assert!(
            !orphan.exists(),
            "orphan sweep must run when removeBuffers is non-empty"
        );

        // Plant another orphan, remove session.json, and verify empty removeBuffers still sweeps.
        std::fs::write(&orphan, "stale2").expect("write orphan 2");
        std::fs::remove_file(store.path()).expect("remove session.json");
        store
            .save_delta_raw_with_durability(&delta2.to_string(), SessionSaveDurability::Autosave)
            .expect("delta4");
        assert!(
            !orphan.exists(),
            "orphan sweep must run when session.json did not exist before save"
        );
    }

    #[test]
    fn load_valid_raw_handles_missing_empty_corrupt_and_matches_load_raw() {
        let dir = tempdir().expect("tempdir");
        let store = SessionStore::new(dir.path().join("session.json"));

        // Missing session.json -> Ok(None).
        assert_eq!(store.load_valid_raw().expect("missing"), None);

        // Empty / whitespace-only session.json -> Ok(None).
        std::fs::write(store.path(), "   \n\t ").expect("write whitespace");
        assert_eq!(store.load_valid_raw().expect("empty"), None);

        // Corrupt session.json -> Ok(None), while load_raw preserves verbatim content.
        std::fs::write(store.path(), "{corrupt").expect("write corrupt");
        assert_eq!(store.load_valid_raw().expect("corrupt"), None);
        assert_eq!(store.load_raw().expect("corrupt raw"), "{corrupt");

        // Legacy v1 monolithic session -> identical to load_raw.
        let legacy = json!({
            "activeTabId": "legacy-1",
            "tabs": [
                { "id": "legacy-1", "title": "old.md", "content": "inline v1", "isDirty": true }
            ]
        })
        .to_string();
        std::fs::write(store.path(), &legacy).expect("write legacy");
        assert_eq!(
            store.load_valid_raw().expect("legacy valid"),
            Some(store.load_raw().expect("legacy raw"))
        );

        // Reassembled v2 session -> identical to load_raw.
        let delta = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabs": [
                    { "id": "tab-1", "title": "draft.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 1 }
                ]
            },
            "buffers": { "tab-1": "v2 buffer body" },
            "removeBuffers": []
        });
        store
            .save_delta_raw_with_durability(&delta.to_string(), SessionSaveDurability::FullSync)
            .expect("save sync");
        let valid_v2 = store.load_valid_raw().expect("v2 valid");
        let raw_v2 = store.load_raw().expect("v2 raw");
        assert_eq!(valid_v2, Some(raw_v2));
        let parsed: Value = serde_json::from_str(&valid_v2.unwrap()).expect("parse v2");
        assert_eq!(parsed["tabs"][0]["content"], "v2 buffer body");
    }

    #[test]
    fn load_valid_value_handles_missing_empty_corrupt_legacy_and_v2_buffers() {
        let dir = tempdir().expect("tempdir");
        let store = SessionStore::new(dir.path().join("session.json"));

        // Missing session.json -> Ok(None).
        assert_eq!(store.load_valid_value().expect("missing"), None);

        // Empty / whitespace-only session.json -> Ok(None).
        std::fs::write(store.path(), "   \n\t ").expect("write whitespace");
        assert_eq!(store.load_valid_value().expect("empty"), None);

        // Corrupt session.json -> Ok(None).
        std::fs::write(store.path(), "{corrupt").expect("write corrupt");
        assert_eq!(store.load_valid_value().expect("corrupt"), None);

        // Legacy v1 monolithic session -> parsed Value directly.
        let legacy = json!({
            "activeTabId": "legacy-1",
            "tabs": [
                { "id": "legacy-1", "title": "old.md", "content": "inline v1", "isDirty": true }
            ]
        });
        std::fs::write(store.path(), legacy.to_string()).expect("write legacy");
        assert_eq!(
            store.load_valid_value().expect("legacy value"),
            Some(legacy)
        );

        // Reassembled v2 session -> Value with buffer content populated.
        let delta = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabs": [
                    { "id": "tab-1", "title": "draft.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 1 }
                ]
            },
            "buffers": { "tab-1": "v2 buffer body" },
            "removeBuffers": []
        });
        store
            .save_delta_raw_with_durability(&delta.to_string(), SessionSaveDurability::FullSync)
            .expect("save sync");
        let val = store
            .load_valid_value()
            .expect("v2 value")
            .expect("some value");
        assert_eq!(val["activeTabId"], "tab-1");
        assert_eq!(val["tabs"][0]["content"], "v2 buffer body");
    }

    #[test]
    fn stale_content_rev_buffer_write_is_skipped_while_legacy_without_rev_still_works() {
        let dir = tempdir().expect("tempdir");
        let store = SessionStore::new(dir.path().join("session.json"));

        // Commit rev 5 first.
        let newer = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabs": [
                    { "id": "tab-1", "title": "note.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 5 }
                ]
            },
            "buffers": { "tab-1": "rev-5-body" },
            "bufferRevs": { "tab-1": 5 },
            "removeBuffers": []
        });
        store
            .save_delta_raw_with_durability(&newer.to_string(), SessionSaveDurability::FullSync)
            .expect("save rev 5");

        // Stale rev 3 arrives later and must NOT overwrite rev 5 on disk or in session.json.
        let stale = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabs": [
                    { "id": "tab-1", "title": "note.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 3 }
                ]
            },
            "buffers": { "tab-1": "stale-rev-3-body" },
            "bufferRevs": { "tab-1": 3 },
            "removeBuffers": []
        });
        store
            .save_delta_raw_with_durability(&stale.to_string(), SessionSaveDurability::Autosave)
            .expect("stale save ok");

        let loaded: Value =
            serde_json::from_str(&store.load_raw().expect("load_raw")).expect("parse");
        assert_eq!(loaded["tabs"][0]["content"], "rev-5-body");
        assert_eq!(loaded["tabs"][0]["contentRev"], 5);

        // Backward compatibility: payload omitting contentRev / bufferRevs still succeeds.
        let no_rev = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-2",
                "tabs": [
                    { "id": "tab-2", "title": "legacy-v2.md", "path": "", "isDirty": true, "hasBuffer": true }
                ]
            },
            "buffers": { "tab-2": "no-rev-body" }
        });
        store
            .save_delta_raw_with_durability(&no_rev.to_string(), SessionSaveDurability::Autosave)
            .expect("save without rev");
        let loaded2: Value =
            serde_json::from_str(&store.load_raw().expect("load_raw 2")).expect("parse 2");
        assert_eq!(loaded2["tabs"][0]["content"], "no-rev-body");
    }

    #[test]
    fn concurrent_delta_saves_never_interleave_or_regress_content_rev() {
        use std::sync::{Arc, Barrier};
        use std::thread;

        let dir = tempdir().expect("tempdir");
        let store = Arc::new(SessionStore::new(dir.path().join("session.json")));
        let threads = 4usize;
        let barrier = Arc::new(Barrier::new(threads));

        // Pre-commit rev 100 on tab-high, then race 4 threads writing lower and higher revs
        // across Autosave and FullSync durability modes alongside concurrent loads.
        let max_rev = 40u64;
        let mut handles = Vec::new();
        for tid in 0..threads {
            let store = Arc::clone(&store);
            let barrier = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                barrier.wait();
                for step in 1..=max_rev {
                    // Thread 0 writes ascending up to max_rev, others write interleaved/lower revs
                    // so older payloads race with newer ones.
                    let rev = if tid == 0 {
                        step
                    } else {
                        ((step + tid as u64 * 7) % max_rev) + 1
                    };
                    let durability = if (step + tid as u64).is_multiple_of(2) {
                        SessionSaveDurability::FullSync
                    } else {
                        SessionSaveDurability::Autosave
                    };
                    let delta = json!({
                        "manifest": {
                            "version": 2,
                            "activeTabId": "tab-race",
                            "tabs": [
                                {
                                    "id": "tab-race",
                                    "title": "race.md",
                                    "path": "",
                                    "isDirty": true,
                                    "hasBuffer": true,
                                    "contentRev": rev
                                }
                            ]
                        },
                        "buffers": { "tab-race": format!("body-rev-{rev}") },
                        "bufferRevs": { "tab-race": rev },
                        "removeBuffers": []
                    });
                    store
                        .save_delta_raw_with_durability(&delta.to_string(), durability)
                        .expect("concurrent save");
                    if let Some(raw) = store.load_valid_raw().expect("concurrent load") {
                        let parsed: Value = serde_json::from_str(&raw).expect("valid json");
                        assert_eq!(parsed["tabs"][0]["id"], "tab-race");
                        assert!(parsed["tabs"][0]["content"].is_string());
                    }
                }
            }));
        }

        for h in handles {
            h.join().expect("worker thread panicked");
        }

        // The final persisted content MUST correspond to max_rev and never have been
        // overwritten by any lower revision.
        let final_raw = store.load_raw().expect("final load_raw");
        let parsed: Value = serde_json::from_str(&final_raw).expect("parse final");
        assert_eq!(parsed["tabs"][0]["content"], format!("body-rev-{max_rev}"));
        assert_eq!(parsed["tabs"][0]["contentRev"], max_rev);
    }

    #[test]
    fn load_active_tab_preview_reads_only_active_buffer_and_truncates_utf8_safely() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = SessionStore::new(dir.path().join("session.json"));
        assert_eq!(store.load_active_tab_preview(256), None);

        let delta = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-2",
                "tabs": [
                    {
                        "id": "tab-1",
                        "title": "first.md",
                        "path": "",
                        "isDirty": true,
                        "hasBuffer": true,
                        "contentRev": 1
                    },
                    {
                        "id": "tab-2",
                        "title": "2026-12-17.md",
                        "path": "",
                        "isDirty": true,
                        "hasBuffer": true,
                        "contentRev": 1
                    }
                ]
            },
            "buffers": {
                "tab-1": "Inactive tab body",
                "tab-2": "起動速度2倍テスト\n2行目メモ"
            },
            "bufferRevs": { "tab-1": 1, "tab-2": 1 },
            "removeBuffers": []
        });
        store
            .save_delta_raw_with_durability(&delta.to_string(), SessionSaveDurability::Autosave)
            .expect("save delta");

        let (title, full_preview) = store
            .load_active_tab_preview(1024)
            .expect("active tab preview should load");
        assert_eq!(title, "2026-12-17.md");
        assert_eq!(full_preview, "起動速度2倍テスト\n2行目メモ");

        // Truncating mid-multibyte UTF-8 character ("起動" = 6 bytes, limit 7 cuts inside '速')
        // must round down cleanly to a valid UTF-8 character boundary.
        let (_, truncated) = store
            .load_active_tab_preview(7)
            .expect("truncated preview should load");
        assert_eq!(truncated, "起動");

        // Handle-based metadata capture returns both preview and matching file length.
        let (preview_with_meta, meta) = store.load_active_tab_preview_with_metadata(1024);
        assert_eq!(
            preview_with_meta,
            Some((
                "2026-12-17.md".to_string(),
                "起動速度2倍テスト\n2行目メモ".to_string()
            ))
        );
        let meta = meta.expect("session.json metadata should be captured from open handle");
        assert_eq!(
            meta.len(),
            std::fs::metadata(dir.path().join("session.json"))
                .expect("disk metadata")
                .len()
        );

        let missing_store = SessionStore::new(dir.path().join("missing-session.json"));
        let (missing_preview, missing_meta) =
            missing_store.load_active_tab_preview_with_metadata(256);
        assert!(missing_preview.is_none());
        assert!(missing_meta.is_none());
    }

    #[test]
    fn autosave_skips_sync_all_on_manifest_and_buffers_while_full_sync_retains_sync_all() {
        let dir = tempdir().expect("tempdir");
        // Use a nested path whose parent does not exist yet to verify parent creation on Autosave.
        let session_path = dir.path().join("nested").join("state").join("session.json");
        let store = SessionStore::new(session_path.clone());

        let autosave_delta = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabs": [
                    {
                        "id": "tab-1",
                        "title": "draft.md",
                        "path": "",
                        "isDirty": true,
                        "hasBuffer": true,
                        "contentRev": 1
                    }
                ]
            },
            "buffers": { "tab-1": "autosave body" },
            "bufferRevs": { "tab-1": 1 },
            "removeBuffers": []
        });

        atomic::reset_sync_all_count();
        store
            .save_delta_raw_with_durability(
                &autosave_delta.to_string(),
                SessionSaveDurability::Autosave,
            )
            .expect("autosave delta");
        assert_eq!(
            atomic::sync_all_count(),
            0,
            "Autosave must perform zero sync_all() calls on buffers and session.json"
        );
        assert!(
            session_path.exists(),
            "session.json must be created atomically"
        );
        let loaded_auto: Value =
            serde_json::from_str(&store.load_raw().expect("load autosave")).expect("parse");
        assert_eq!(loaded_auto["tabs"][0]["content"], "autosave body");

        // Manifest-only Autosave also performs zero sync_all() calls.
        let manifest_only_auto = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabs": [
                    {
                        "id": "tab-1",
                        "title": "draft.md",
                        "path": "",
                        "isDirty": true,
                        "hasBuffer": true,
                        "contentRev": 1
                    }
                ]
            },
            "buffers": {},
            "removeBuffers": []
        });
        atomic::reset_sync_all_count();
        store
            .save_delta_raw_with_durability(
                &manifest_only_auto.to_string(),
                SessionSaveDurability::Autosave,
            )
            .expect("manifest-only autosave");
        assert_eq!(atomic::sync_all_count(), 0);

        // FullSync must retain sync_all() for both changed buffers and session.json.
        let full_sync_delta = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabs": [
                    {
                        "id": "tab-1",
                        "title": "draft.md",
                        "path": "",
                        "isDirty": true,
                        "hasBuffer": true,
                        "contentRev": 2
                    }
                ]
            },
            "buffers": { "tab-1": "shutdown durable body" },
            "bufferRevs": { "tab-1": 2 },
            "removeBuffers": []
        });
        atomic::reset_sync_all_count();
        store
            .save_delta_raw_with_durability(
                &full_sync_delta.to_string(),
                SessionSaveDurability::FullSync,
            )
            .expect("full sync delta");
        assert_eq!(
            atomic::sync_all_count(),
            2,
            "FullSync must call sync_all() for both the tab buffer and session.json"
        );
        let loaded_sync: Value =
            serde_json::from_str(&store.load_raw().expect("load full sync")).expect("parse");
        assert_eq!(loaded_sync["tabs"][0]["content"], "shutdown durable body");
    }

    #[test]
    fn stale_delta_with_remove_buffers_does_not_regress_manifest_or_sweep_newer_tabs() {
        let dir = tempdir().expect("tempdir");
        let store = SessionStore::new(dir.path().join("session.json"));

        // Newer delta commits tab-1 at rev 5 and newly created tab-2 at rev 1.
        let newer = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-2",
                "tabs": [
                    { "id": "tab-1", "title": "a.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 5 },
                    { "id": "tab-2", "title": "new.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 1 }
                ]
            },
            "buffers": {
                "tab-1": "tab-1 rev 5",
                "tab-2": "tab-2 fresh draft"
            },
            "bufferRevs": { "tab-1": 5, "tab-2": 1 },
            "removeBuffers": []
        });
        store
            .save_delta_raw_with_durability(&newer.to_string(), SessionSaveDurability::FullSync)
            .expect("commit newer delta");

        // Stale delta from before tab-2 existed arrives with tab-1 at rev 3 and a non-empty removeBuffers.
        let stale_with_removals = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabs": [
                    { "id": "tab-1", "title": "a.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 3 }
                ]
            },
            "buffers": { "tab-1": "tab-1 stale rev 3" },
            "bufferRevs": { "tab-1": 3 },
            "removeBuffers": ["closed-old-tab"]
        });
        store
            .save_delta_raw_with_durability(
                &stale_with_removals.to_string(),
                SessionSaveDurability::Autosave,
            )
            .expect("stale delta with removals should return Ok");

        // Neither session.json nor tab-2.txt may be regressed or swept.
        assert!(
            store.buffers_dir().join("tab-2.txt").exists(),
            "newer tab-2 buffer must not be swept by a stale delta"
        );
        let loaded: Value =
            serde_json::from_str(&store.load_raw().expect("load_raw")).expect("parse");
        assert_eq!(loaded["activeTabId"], "tab-2");
        assert_eq!(loaded["tabs"].as_array().unwrap().len(), 2);
        assert_eq!(loaded["tabs"][0]["content"], "tab-1 rev 5");
        assert_eq!(loaded["tabs"][0]["contentRev"], 5);
        assert_eq!(loaded["tabs"][1]["content"], "tab-2 fresh draft");

        // Also verify a stale removal whose tab is absent from manifest_revs but present in bufferRevs.
        let stale_removal_only = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-2",
                "tabs": [
                    { "id": "tab-2", "title": "new.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 1 }
                ]
            },
            "buffers": {},
            "bufferRevs": { "tab-1": 2 },
            "removeBuffers": ["tab-1"]
        });
        store
            .save_delta_raw_with_durability(
                &stale_removal_only.to_string(),
                SessionSaveDurability::Autosave,
            )
            .expect("stale removal-only delta should return Ok");
        assert!(
            store.buffers_dir().join("tab-1.txt").exists(),
            "tab-1 buffer must not be removed by stale bufferRevs removal"
        );
        let loaded2: Value =
            serde_json::from_str(&store.load_raw().expect("load_raw 2")).expect("parse 2");
        assert_eq!(loaded2["tabs"].as_array().unwrap().len(), 2);
        assert_eq!(loaded2["tabs"][0]["content"], "tab-1 rev 5");
    }

    #[test]
    fn stale_delta_with_fresh_writes_aborts_entire_payload_before_disk_writes() {
        let dir = tempdir().expect("tempdir");
        let store = SessionStore::new(dir.path().join("session.json"));

        // Commit tab-1 at rev 5.
        let newer = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabs": [
                    { "id": "tab-1", "title": "a.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 5 }
                ]
            },
            "buffers": { "tab-1": "rev-5" },
            "bufferRevs": { "tab-1": 5 },
            "removeBuffers": []
        });
        store
            .save_delta_raw_with_durability(&newer.to_string(), SessionSaveDurability::FullSync)
            .expect("save rev 5");

        // Stale delta has tab-1 at rev 2 (stale) alongside a "fresh" write for tab-other.
        let stale_mixed = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-other",
                "tabs": [
                    { "id": "tab-1", "title": "a.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 2 },
                    { "id": "tab-other", "title": "other.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 1 }
                ]
            },
            "buffers": {
                "tab-1": "stale-rev-2",
                "tab-other": "should-not-be-written"
            },
            "bufferRevs": { "tab-1": 2, "tab-other": 1 },
            "removeBuffers": []
        });
        store
            .save_delta_raw_with_durability(
                &stale_mixed.to_string(),
                SessionSaveDurability::Autosave,
            )
            .expect("stale mixed delta returns Ok");

        assert!(
            !store.buffers_dir().join("tab-other.txt").exists(),
            "stale delta must abort before writing fresh_writes buffers"
        );
        let loaded: Value =
            serde_json::from_str(&store.load_raw().expect("load_raw")).expect("parse");
        assert_eq!(loaded["activeTabId"], "tab-1");
        assert_eq!(loaded["tabs"].as_array().unwrap().len(), 1);
        assert_eq!(loaded["tabs"][0]["content"], "rev-5");
        assert_eq!(loaded["tabs"][0]["contentRev"], 5);
    }

    #[test]
    fn save_seq_prevents_structural_tab_close_versus_tab_create_race_and_resets_when_missing() {
        let dir = tempdir().expect("tempdir");
        let store = SessionStore::new(dir.path().join("session.json"));

        // Seed initial tab-1 (seq 1).
        let seq1 = json!({
            "saveSeq": 1,
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabs": [
                    { "id": "tab-1", "title": "a.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 1 }
                ]
            },
            "buffers": { "tab-1": "initial" },
            "removeBuffers": []
        });
        store
            .save_delta_raw_with_durability(&seq1.to_string(), SessionSaveDurability::Autosave)
            .expect("seq 1");

        // Newer structural delta (seq 3): tab-2 was created (tab-1 stayed at rev 1).
        let seq3_create = json!({
            "saveSeq": 3,
            "manifest": {
                "version": 2,
                "activeTabId": "tab-2",
                "tabs": [
                    { "id": "tab-1", "title": "a.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 1 },
                    { "id": "tab-2", "title": "created.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 1 }
                ]
            },
            "buffers": { "tab-2": "newly created tab" },
            "removeBuffers": []
        });
        store
            .save_delta_raw_with_durability(
                &seq3_create.to_string(),
                SessionSaveDurability::FullSync,
            )
            .expect("seq 3");

        // Older structural delta (seq 2): closed tab-old before tab-2 existed.
        // No tab contentRev is lower than committed, so only saveSeq catches this race.
        let seq2_close = json!({
            "saveSeq": 2,
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabs": [
                    { "id": "tab-1", "title": "a.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 1 }
                ]
            },
            "buffers": {},
            "removeBuffers": ["tab-old"]
        });
        store
            .save_delta_raw_with_durability(
                &seq2_close.to_string(),
                SessionSaveDurability::Autosave,
            )
            .expect("stale seq 2 returns Ok");

        assert!(
            store.buffers_dir().join("tab-2.txt").exists(),
            "stale structural delta must not sweep newly created tab-2 buffer"
        );
        let loaded: Value =
            serde_json::from_str(&store.load_raw().expect("load_raw")).expect("parse");
        assert_eq!(loaded["activeTabId"], "tab-2");
        assert_eq!(loaded["tabs"].as_array().unwrap().len(), 2);
        assert_eq!(loaded["tabs"][1]["content"], "newly created tab");

        // Invalid non-integer saveSeq is rejected before touching disk.
        let bad_seq = json!({
            "saveSeq": "not-a-number",
            "manifest": { "version": 2, "tabs": [] }
        });
        assert!(store
            .save_delta_raw_with_durability(&bad_seq.to_string(), SessionSaveDurability::Autosave)
            .is_err());

        // Deleting session.json resets committed_seq so a fresh session starting at saveSeq 1
        // succeeds and sweeps orphaned buffers.
        std::fs::remove_file(store.path()).expect("remove session.json");
        let fresh_seq1 = json!({
            "saveSeq": 1,
            "manifest": {
                "version": 2,
                "activeTabId": "fresh-1",
                "tabs": [
                    { "id": "fresh-1", "title": "fresh.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 1 }
                ]
            },
            "buffers": { "fresh-1": "after reset" },
            "removeBuffers": []
        });
        store
            .save_delta_raw_with_durability(
                &fresh_seq1.to_string(),
                SessionSaveDurability::Autosave,
            )
            .expect("fresh seq 1 after manual reset");
        assert!(!store.buffers_dir().join("tab-1.txt").exists());
        assert!(!store.buffers_dir().join("tab-2.txt").exists());
        assert!(store.buffers_dir().join("fresh-1.txt").exists());
    }

    #[test]
    fn save_delta_with_preview_matches_disk_load_and_skips_stale_deltas() {
        let dir = tempdir().expect("tempdir");
        let store = SessionStore::new(dir.path().join("session.json"));

        // 1. Active tab buffer written in this delta -> extracted in memory with UTF-8 boundary truncation.
        let delta1 = json!({
            "saveSeq": 2,
            "manifest": {
                "version": 2,
                "activeTabId": "tab-2",
                "tabs": [
                    {
                        "id": "tab-1",
                        "title": "first.md",
                        "path": "",
                        "isDirty": true,
                        "hasBuffer": true,
                        "contentRev": 1
                    },
                    {
                        "id": "tab-2",
                        "title": "2026-12-17.md",
                        "path": "",
                        "isDirty": true,
                        "hasBuffer": true,
                        "contentRev": 2
                    }
                ]
            },
            "buffers": {
                "tab-1": "Inactive tab body",
                "tab-2": "起動速度2倍テスト\n2行目メモ"
            },
            "bufferRevs": { "tab-1": 1, "tab-2": 2 },
            "removeBuffers": []
        });
        let outcome1 = store
            .save_delta_raw_with_durability_and_preview(
                &delta1.to_string(),
                SessionSaveDurability::Autosave,
                Some(7),
            )
            .expect("commit delta1");
        assert_eq!(
            outcome1,
            SessionDeltaSaveOutcome::Committed {
                preview: store.load_active_tab_preview(7),
            }
        );
        assert_eq!(
            outcome1,
            SessionDeltaSaveOutcome::Committed {
                preview: Some(("2026-12-17.md".to_string(), "起動".to_string())),
            }
        );

        // 2. Stale delta (older saveSeq) aborts early and returns Stale.
        let stale_seq = json!({
            "saveSeq": 1,
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabs": [
                    {
                        "id": "tab-1",
                        "title": "stale.md",
                        "path": "",
                        "isDirty": true,
                        "hasBuffer": true,
                        "contentRev": 1
                    }
                ]
            },
            "buffers": { "tab-1": "stale body" },
            "bufferRevs": { "tab-1": 1 },
            "removeBuffers": []
        });
        let stale_outcome = store
            .save_delta_raw_with_durability_and_preview(
                &stale_seq.to_string(),
                SessionSaveDurability::Autosave,
                Some(1024),
            )
            .expect("stale delta returns Ok");
        assert_eq!(stale_outcome, SessionDeltaSaveOutcome::Stale);

        // 3. Stale delta (older contentRev) aborts early and returns Stale.
        let stale_rev = json!({
            "saveSeq": 3,
            "manifest": {
                "version": 2,
                "activeTabId": "tab-2",
                "tabs": [
                    {
                        "id": "tab-2",
                        "title": "2026-12-17.md",
                        "path": "",
                        "isDirty": true,
                        "hasBuffer": true,
                        "contentRev": 1
                    }
                ]
            },
            "buffers": { "tab-2": "regressed content" },
            "bufferRevs": { "tab-2": 1 },
            "removeBuffers": []
        });
        assert_eq!(
            store
                .save_delta_raw_with_durability_and_preview(
                    &stale_rev.to_string(),
                    SessionSaveDurability::Autosave,
                    Some(1024),
                )
                .expect("stale rev returns Ok"),
            SessionDeltaSaveOutcome::Stale
        );

        // 4. Switching activeTabId to an already-persisted buffer (not in fresh_writes) matches disk load.
        let switch_tab = json!({
            "saveSeq": 4,
            "manifest": {
                "version": 2,
                "activeTabId": "tab-1",
                "tabs": [
                    {
                        "id": "tab-1",
                        "title": "first.md",
                        "path": "",
                        "isDirty": true,
                        "hasBuffer": true,
                        "contentRev": 1
                    },
                    {
                        "id": "tab-2",
                        "title": "2026-12-17.md",
                        "path": "",
                        "isDirty": true,
                        "hasBuffer": true,
                        "contentRev": 2
                    }
                ]
            },
            "buffers": {},
            "removeBuffers": []
        });
        let switched = store
            .save_delta_raw_with_durability_and_preview(
                &switch_tab.to_string(),
                SessionSaveDurability::FullSync,
                Some(1024),
            )
            .expect("switch active tab");
        assert_eq!(
            switched,
            SessionDeltaSaveOutcome::Committed {
                preview: store.load_active_tab_preview(1024),
            }
        );
        assert_eq!(
            switched,
            SessionDeltaSaveOutcome::Committed {
                preview: Some(("first.md".to_string(), "Inactive tab body".to_string())),
            }
        );

        // 5. Empty tabs manifest commits with preview = None, matching load_active_tab_preview.
        let empty_tabs = json!({
            "saveSeq": 5,
            "manifest": {
                "version": 2,
                "tabs": []
            },
            "buffers": {},
            "removeBuffers": ["tab-1", "tab-2"]
        });
        let empty_outcome = store
            .save_delta_raw_with_durability_and_preview(
                &empty_tabs.to_string(),
                SessionSaveDurability::Autosave,
                Some(1024),
            )
            .expect("empty tabs commit");
        assert_eq!(
            empty_outcome,
            SessionDeltaSaveOutcome::Committed { preview: None }
        );
        assert_eq!(store.load_active_tab_preview(1024), None);
    }

    #[test]
    fn save_delta_value_commits_structured_payload_with_preview_and_rejects_non_objects() {
        let dir = tempdir().expect("tempdir");
        let store = SessionStore::new(dir.path().join("session.json"));

        let delta = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-large",
                "tabs": [
                    {
                        "id": "tab-large",
                        "title": "large.md",
                        "path": "",
                        "isDirty": true,
                        "cursorPos": 123,
                        "hasBuffer": true,
                        "contentRev": 3
                    }
                ]
            },
            "buffers": { "tab-large": "Structured delta body without re-stringifying" },
            "bufferRevs": { "tab-large": 3 },
            "removeBuffers": []
        });

        let outcome = store
            .save_delta_value_with_durability_and_preview(
                &delta,
                SessionSaveDurability::Autosave,
                Some(20),
            )
            .expect("save structured value delta");
        assert_eq!(
            outcome,
            SessionDeltaSaveOutcome::Committed {
                preview: Some(("large.md".to_string(), "Structured delta bod".to_string())),
            }
        );

        let loaded: Value = serde_json::from_str(&store.load_raw().expect("load")).expect("json");
        assert_eq!(
            loaded["tabs"][0]["content"],
            "Structured delta body without re-stringifying"
        );
        assert_eq!(loaded["tabs"][0]["contentRev"], 3);
        assert_eq!(loaded["tabs"][0]["cursorPos"], 123);

        // Stale structured delta is rejected cleanly.
        let stale = json!({
            "manifest": {
                "version": 2,
                "activeTabId": "tab-large",
                "tabs": [
                    {
                        "id": "tab-large",
                        "title": "large.md",
                        "path": "",
                        "isDirty": true,
                        "hasBuffer": true,
                        "contentRev": 2
                    }
                ]
            },
            "buffers": { "tab-large": "stale body" },
            "bufferRevs": { "tab-large": 2 },
            "removeBuffers": []
        });
        let stale_outcome = store
            .save_delta_value_with_durability_and_preview(
                &stale,
                SessionSaveDurability::FullSync,
                Some(20),
            )
            .expect("stale delta outcome");
        assert_eq!(stale_outcome, SessionDeltaSaveOutcome::Stale);

        // Non-object JSON values fail validation.
        assert!(store
            .save_delta_value_with_durability(
                &json!(["not-an-object"]),
                SessionSaveDurability::Autosave
            )
            .is_err());
    }

    #[test]
    fn load_active_tab_preview_with_metadata_and_raw_reuses_single_read_and_reassembles_v2() {
        let dir = tempdir().unwrap();
        let store = SessionStore::new(dir.path().join("session.json"));

        // Missing file
        let missing = store.load_active_tab_preview_with_metadata_and_raw(1024);
        assert!(missing.preview.is_none());
        assert!(missing.metadata.is_none());
        assert!(missing.raw_json.is_none());

        // Empty / corrupt files
        std::fs::write(store.path(), "   \n").unwrap();
        let empty = store.load_active_tab_preview_with_metadata_and_raw(1024);
        assert!(empty.preview.is_none());
        assert!(empty.metadata.is_some());
        assert!(empty.raw_json.is_none());

        std::fs::write(store.path(), "{not-json").unwrap();
        let corrupt = store.load_active_tab_preview_with_metadata_and_raw(1024);
        assert!(corrupt.preview.is_none());
        assert!(corrupt.metadata.is_some());
        assert!(corrupt.raw_json.is_none());

        // Legacy v1 inline session
        let legacy = r#"{"activeTabId":"t1","tabs":[{"id":"t1","title":"Legacy.md","content":"inline body"}]}"#;
        std::fs::write(store.path(), legacy).unwrap();
        let loaded_v1 = store.load_active_tab_preview_with_metadata_and_raw(1024);
        assert_eq!(
            loaded_v1.preview,
            Some(("Legacy.md".to_string(), "inline body".to_string()))
        );
        assert_eq!(
            loaded_v1.metadata.as_ref().map(|m| m.len()),
            Some(legacy.len() as u64)
        );
        assert_eq!(loaded_v1.raw_json.as_deref(), Some(legacy));
        // Deleting session.json proves reassemble_valid_raw does not re-read session.json.
        std::fs::remove_file(store.path()).unwrap();
        assert_eq!(
            store
                .reassemble_valid_raw(loaded_v1.raw_json.unwrap())
                .unwrap(),
            legacy
        );

        // v2 delta session with hasBuffer: true
        let delta = json!({
            "saveSeq": 1,
            "manifest": {
                "version": 2,
                "activeTabId": "t2",
                "tabs": [
                    { "id": "t1", "title": "one.md", "path": "", "hasBuffer": true, "contentRev": 1 },
                    { "id": "t2", "title": "two.md", "path": "", "hasBuffer": true, "contentRev": 1 }
                ]
            },
            "buffers": {
                "t1": "first buffer",
                "t2": "second active buffer"
            }
        });
        store
            .save_delta_raw_with_durability(&delta.to_string(), SessionSaveDurability::Autosave)
            .unwrap();
        let loaded_v2 = store.load_active_tab_preview_with_metadata_and_raw(1024);
        assert_eq!(
            loaded_v2.preview,
            Some(("two.md".to_string(), "second active buffer".to_string()))
        );
        let raw_v2 = loaded_v2.raw_json.expect("validated v2 manifest");
        // Delete session.json while leaving session-buffers/ intact to prove reassemble_valid_raw
        // never re-opens session.json.
        std::fs::remove_file(store.path()).unwrap();
        let reassembled = store.reassemble_valid_raw(raw_v2).unwrap();
        let parsed: Value = serde_json::from_str(&reassembled).unwrap();
        assert_eq!(parsed["tabs"][0]["content"], "first buffer");
        assert_eq!(parsed["tabs"][1]["content"], "second active buffer");
    }

    #[test]
    fn reassemble_valid_value_handles_empty_corrupt_legacy_and_v2_buffers() {
        let dir = tempdir().unwrap();
        let store = SessionStore::new(dir.path().join("session.json"));

        assert_eq!(store.reassemble_valid_value("   \n").unwrap(), None);
        assert_eq!(store.reassemble_valid_value("{not-json").unwrap(), None);

        let legacy = r#"{"activeTabId":"t1","tabs":[{"id":"t1","title":"Legacy.md","content":"inline body"}]}"#;
        let parsed_v1 = store.reassemble_valid_value(legacy).unwrap().unwrap();
        assert_eq!(parsed_v1["tabs"][0]["content"], "inline body");

        let delta = json!({
            "saveSeq": 1,
            "manifest": {
                "version": 2,
                "activeTabId": "t2",
                "tabs": [
                    { "id": "t1", "title": "one.md", "path": "", "hasBuffer": true, "contentRev": 1 },
                    { "id": "t2", "title": "two.md", "path": "", "hasBuffer": true, "contentRev": 1 }
                ]
            },
            "buffers": {
                "t1": "first buffer",
                "t2": "second active buffer"
            }
        });
        store
            .save_delta_raw_with_durability(&delta.to_string(), SessionSaveDurability::Autosave)
            .unwrap();
        let raw_v2 = store
            .load_active_tab_preview_with_metadata_and_raw(1024)
            .raw_json
            .expect("validated v2 manifest");
        // Delete session.json while leaving session-buffers/ intact to prove reassemble_valid_value
        // never re-opens session.json.
        std::fs::remove_file(store.path()).unwrap();
        let parsed_v2 = store.reassemble_valid_value(&raw_v2).unwrap().unwrap();
        assert_eq!(parsed_v2["tabs"][0]["content"], "first buffer");
        assert_eq!(parsed_v2["tabs"][1]["content"], "second active buffer");
    }
}
