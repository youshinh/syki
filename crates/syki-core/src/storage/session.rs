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

        let needs_reassembly = parsed
            .get("tabs")
            .and_then(Value::as_array)
            .map(|tabs| {
                tabs.iter()
                    .any(|tab| tab.get("hasBuffer").and_then(Value::as_bool) == Some(true))
            })
            .unwrap_or(false);

        if !needs_reassembly {
            return Ok(text);
        }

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

        Ok(serde_json::to_string(&parsed)?)
    }

    /// Incremental delta save:
    /// 1. Validates the delta payload, manifest shape, and all tab IDs before writing.
    /// 2. Atomically writes each changed tab buffer under `session-buffers/`.
    /// 3. Atomically writes the compact manifest to `session.json`.
    /// 4. Removes explicitly deleted/cleaned buffers and sweeps orphaned buffer files.
    pub fn save_delta_raw(&self, delta_json: &str) -> Result<(), StorageError> {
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

        // Step 1: Write every changed tab buffer atomically before updating manifest.
        for (buf_path, content) in pending_writes {
            atomic::write_atomic_bytes(&buf_path, content.as_bytes())?;
        }

        // Step 2: Commit the compact manifest atomically.
        let manifest_bytes = serde_json::to_vec(manifest)?;
        atomic::write_atomic_bytes(&self.path, &manifest_bytes)?;

        // Step 3: Delete stale buffers and sweep orphans only after manifest commits.
        for buf_path in pending_removals {
            let _ = std::fs::remove_file(&buf_path);
        }
        self.sweep_orphaned_buffers(&live_buffer_files);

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
}
