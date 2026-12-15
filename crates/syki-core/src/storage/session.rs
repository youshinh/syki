//! Editor session persistence (`session.json` + per-tab `session-buffers/`)
//! backed by atomic writes.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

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

/// Reads and atomically persists editor tab/pane session JSON and per-tab buffers.
pub struct SessionStore {
    path: PathBuf,
}

impl SessionStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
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

    /// Incremental autosave delta: writes dirty buffers atomically without
    /// per-buffer `sync_all()`, commits `session.json` with full `sync_all()`,
    /// and sweeps orphaned buffers only when removals occurred or `session.json`
    /// did not exist prior to the save.
    pub fn save_delta_raw(&self, delta_json: &str) -> Result<(), StorageError> {
        self.save_delta_raw_with_durability(delta_json, SessionSaveDurability::Autosave)
    }

    /// Shutdown/sync delta save: commits both dirty buffers and `session.json`
    /// with full `sync_all()` durability.
    pub fn save_delta_raw_sync(&self, delta_json: &str) -> Result<(), StorageError> {
        self.save_delta_raw_with_durability(delta_json, SessionSaveDurability::FullSync)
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
        let root: Value = serde_json::from_str(delta_json)?;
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

        // Validate manifest tab IDs and collect the live set of expected buffer filenames.
        let mut live_buffer_files: HashSet<String> = HashSet::new();
        for tab in manifest_tabs {
            let tab_obj = tab
                .as_object()
                .ok_or_else(|| invalid_input("session delta manifest tab must be an object"))?;
            let has_buffer = tab_obj
                .get("hasBuffer")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if has_buffer {
                let tab_id = tab_obj.get("id").and_then(Value::as_str).ok_or_else(|| {
                    invalid_input("manifest tab with hasBuffer must have string id")
                })?;
                let file_name = buffer_filename_for_tab_id(tab_id)?;
                live_buffer_files.insert(file_name);
            }
        }

        // Validate all incoming buffer writes before touching disk.
        let mut pending_writes: Vec<(PathBuf, &str)> = Vec::new();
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
                pending_writes.push((buf_path, content));
            }
        }

        // Validate all explicit removals before touching disk.
        let mut pending_removals: Vec<PathBuf> = Vec::new();
        if let Some(remove_val) = root_obj.get("removeBuffers") {
            let remove_arr = remove_val
                .as_array()
                .ok_or_else(|| invalid_input("session delta removeBuffers must be an array"))?;
            for item in remove_arr {
                let tab_id = item
                    .as_str()
                    .ok_or_else(|| invalid_input("removeBuffers entries must be strings"))?;
                let buf_path = self.buffer_path_for_tab(tab_id)?;
                pending_removals.push(buf_path);
            }
        }

        let session_missing_before_save = !self.path.exists();

        // Step 1: Write every changed tab buffer atomically before updating manifest.
        if !pending_writes.is_empty() {
            std::fs::create_dir_all(self.buffers_dir())?;
            let sync_buffers = durability == SessionSaveDurability::FullSync;
            for (buf_path, content) in pending_writes {
                atomic::write_atomic_bytes_in_existing_dir(
                    &buf_path,
                    content.as_bytes(),
                    sync_buffers,
                )?;
            }
        }

        // Step 2: Commit the compact manifest atomically with full sync_all().
        let manifest_bytes = serde_json::to_vec(manifest)?;
        atomic::write_atomic_bytes(&self.path, &manifest_bytes)?;

        // Step 3: Delete stale buffers and sweep orphans only when removals occurred
        // or session.json was missing before this save (e.g. manual session reset).
        let has_removals = !pending_removals.is_empty();
        for buf_path in pending_removals {
            let _ = std::fs::remove_file(&buf_path);
        }
        if has_removals || session_missing_before_save {
            self.sweep_orphaned_buffers(&live_buffer_files);
        }

        Ok(())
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
            .save_delta_raw(&delta.to_string())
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
            store.save_delta_raw("{bad"),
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
            .save_delta_raw(&delta.to_string())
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
        store.save_delta_raw(&delta1.to_string()).expect("delta1");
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
        store.save_delta_raw(&delta2.to_string()).expect("delta2");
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
        store.save_delta_raw(&delta1.to_string()).expect("delta1");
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
        store.save_delta_raw(&delta2.to_string()).expect("delta2");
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
            .save_delta_raw(&migrated.to_string())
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
                store.save_delta_raw(&payload.to_string()).is_err(),
                "expected invalid tab id {bad_id:?} to be rejected"
            );
            assert!(
                !store.path().exists(),
                "manifest must not be written on error"
            );
        }

        // Malformed JSON or missing manifest/tabs must be rejected without writing.
        assert!(matches!(
            store.save_delta_raw("{not-json"),
            Err(StorageError::Json(_))
        ));
        assert!(store.save_delta_raw(r#"{"buffers":{}}"#).is_err());
        assert!(store
            .save_delta_raw(r#"{"manifest":{"tabs":"not-array"}}"#)
            .is_err());
        assert!(store
            .save_delta_raw(r#"{"manifest":{"tabs":[]},"buffers":{"t1":123}}"#)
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
        store.save_delta_raw(&delta1.to_string()).expect("delta1");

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
        store.save_delta_raw(&delta2.to_string()).expect("delta2");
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
        store.save_delta_raw(&delta3.to_string()).expect("delta3");
        assert!(
            !orphan.exists(),
            "orphan sweep must run when removeBuffers is non-empty"
        );

        // Plant another orphan, remove session.json, and verify empty removeBuffers still sweeps.
        std::fs::write(&orphan, "stale2").expect("write orphan 2");
        std::fs::remove_file(store.path()).expect("remove session.json");
        store.save_delta_raw(&delta2.to_string()).expect("delta4");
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
            .save_delta_raw_sync(&delta.to_string())
            .expect("save sync");
        let valid_v2 = store.load_valid_raw().expect("v2 valid");
        let raw_v2 = store.load_raw().expect("v2 raw");
        assert_eq!(valid_v2, Some(raw_v2));
        let parsed: Value = serde_json::from_str(&valid_v2.unwrap()).expect("parse v2");
        assert_eq!(parsed["tabs"][0]["content"], "v2 buffer body");
    }
}
