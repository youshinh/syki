//! Shared note payload, conflict-checked save, and recursive folder scan helpers.

use std::path::Path;

use serde_json::{json, Value};

use crate::storage::note::cyrb53_utf16_sig;
use crate::storage::{DecodedNote, NoteFileStore, StorageError};

/// Default directory names skipped during recursive note folder scans.
pub const DEFAULT_SCAN_SKIP_DIRS: &[&str] =
    &["node_modules", "target", "dist", "build", "__pycache__"];

/// Extracts the display file title from `path`, falling back to `"untitled.md"`.
pub fn file_title(path: &Path) -> String {
    path.file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("untitled.md")
        .to_string()
}

/// Returns `true` if `s` is a 64-character ASCII hexadecimal SHA-256 digest.
pub fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Returns `true` if `path` has a supported note extension (`md`, `markdown`, `txt`).
pub fn is_note_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| {
            e.eq_ignore_ascii_case("md")
                || e.eq_ignore_ascii_case("markdown")
                || e.eq_ignore_ascii_case("txt")
        })
        .unwrap_or(false)
}

/// Formats a decoded note and precomputed signature into the JSON payload
/// expected by the frontend (`path`, `title`, `content`, `encoding`, `sig`).
pub fn note_payload_from_decoded(loaded: &DecodedNote, sig: String) -> Value {
    json!({
        "path": loaded.path.to_string_lossy(),
        "title": file_title(&loaded.path),
        "content": loaded.content,
        "encoding": loaded.encoding_name,
        "sig": sig,
    })
}

/// Reads a note from `path` using [`NoteFileStore::read_note_fast`] and builds
/// its JSON payload with a `cyrb53` UTF-16 content signature.
pub fn note_payload_from_path(path: &Path) -> Result<Value, StorageError> {
    let decoded = NoteFileStore::read_note_fast(path)?;
    let sig = cyrb53_utf16_sig(&decoded.content);
    Ok(note_payload_from_decoded(&decoded, sig))
}

/// Builds the JSON response for note save RPCs (`saveFile`, `saveFileChecked`,
/// `saveFileAs`, `createNoteInFolder`, `exportPlainTextAs`).
pub fn save_result_json_with_sig(path: &Path, sig: String, conflict: bool) -> Value {
    json!({
        "path": path.to_string_lossy(),
        "title": file_title(path),
        "success": !conflict,
        "conflict": conflict,
        "sig": sig,
    })
}

/// Builds the JSON response for a note save by computing `cyrb53_utf16_sig(content)`.
pub fn save_result_json(path: &Path, content: &str, conflict: bool) -> Value {
    save_result_json_with_sig(path, cyrb53_utf16_sig(content), conflict)
}

/// Performs an optimistic-concurrency conflict check (when `expected_sig` is
/// non-empty and `path` exists on disk) followed by an atomic write.
pub fn save_note_checked(
    path: &Path,
    content: &str,
    encoding: &str,
    expected_sig: &str,
) -> Result<Value, StorageError> {
    let expected = expected_sig.trim();
    if !expected.is_empty() && path.exists() {
        if let Ok(existing) = NoteFileStore::read_note_fast(path) {
            let current_sig = cyrb53_utf16_sig(&existing.content);
            if !current_sig.eq_ignore_ascii_case(expected) {
                return Ok(save_result_json_with_sig(path, current_sig, true));
            }
        }
    }
    let enc = if encoding.trim().is_empty() {
        "UTF-8"
    } else {
        encoding
    };
    NoteFileStore::write_atomic_no_sig(path, content, enc)?;
    Ok(save_result_json(path, content, false))
}

/// A single note entry returned by `scanFolderFiles`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderEntry {
    pub path: String,
    pub rel_path: String,
    pub title: String,
    pub snippet: String,
}

/// Configuration for [`scan_folder_entries`].
#[derive(Debug, Clone)]
pub struct FolderScanOptions<'a> {
    /// Maximum recursion depth (`0` scans only direct children of `root`).
    pub max_depth: usize,
    /// Maximum number of note entries to collect.
    pub max_entries: usize,
    /// Maximum number of characters to read for each entry's preview snippet.
    pub snippet_chars: usize,
    /// Directory names to skip (in addition to dot-prefixed entries).
    pub skip_dirs: &'a [&'a str],
}

impl Default for FolderScanOptions<'static> {
    fn default() -> Self {
        Self {
            max_depth: 6,
            max_entries: 500,
            snippet_chars: 120,
            skip_dirs: DEFAULT_SCAN_SKIP_DIRS,
        }
    }
}

/// Recursively scans `root` for note files (`.md`, `.markdown`, `.txt`),
/// respecting `opts.max_depth`, `opts.max_entries`, and `opts.skip_dirs`, and
/// returns entries sorted by normalized relative path.
pub fn scan_folder_entries(root: &Path, opts: &FolderScanOptions<'_>) -> Vec<FolderEntry> {
    let mut out = Vec::new();
    if !root.is_dir() {
        return out;
    }
    scan_dir_recursive(root, root, 0, opts, &mut out);
    out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    out
}

fn scan_dir_recursive(
    root: &Path,
    current: &Path,
    depth: usize,
    opts: &FolderScanOptions<'_>,
    out: &mut Vec<FolderEntry>,
) {
    if depth > opts.max_depth || out.len() >= opts.max_entries {
        return;
    }
    let Ok(rd) = std::fs::read_dir(current) else {
        return;
    };
    for entry in rd.flatten() {
        if out.len() >= opts.max_entries {
            break;
        }
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with('.') {
            continue;
        }
        if path.is_dir() {
            if opts.skip_dirs.contains(&name_str.as_ref()) {
                continue;
            }
            scan_dir_recursive(root, &path, depth + 1, opts, out);
        } else if path.is_file() && is_note_extension(&path) {
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            let snippet =
                NoteFileStore::read_note_snippet(&path, opts.snippet_chars).unwrap_or_default();
            out.push(FolderEntry {
                path: path.to_string_lossy().into_owned(),
                rel_path: rel,
                title: file_title(&path),
                snippet,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn note_payload_and_checked_save_detect_conflicts_and_write_cleanly() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("hello.md");

        let created = save_note_checked(&path, "# Title\nbody", "UTF-8", "").unwrap();
        assert_eq!(created["success"], true);
        assert_eq!(created["conflict"], false);
        assert_eq!(created["title"], "hello.md");
        let sig1 = created["sig"].as_str().unwrap().to_string();

        let payload = note_payload_from_path(&path).unwrap();
        assert_eq!(payload["content"], "# Title\nbody");
        assert_eq!(payload["encoding"], "UTF-8");
        assert_eq!(payload["sig"], sig1);

        let conflict = save_note_checked(&path, "stale", "UTF-8", "wrong-sig").unwrap();
        assert_eq!(conflict["success"], false);
        assert_eq!(conflict["conflict"], true);
        assert_eq!(conflict["sig"], sig1);

        let updated = save_note_checked(&path, "# Updated\nbody", "", &sig1).unwrap();
        assert_eq!(updated["success"], true);
        assert_eq!(updated["conflict"], false);
        assert_ne!(updated["sig"], sig1);
    }

    #[test]
    fn scan_folder_entries_respects_skip_dirs_depth_and_limits() {
        let dir = tempdir().unwrap();
        let root = dir.path();

        std::fs::write(root.join("b.md"), "second").unwrap();
        std::fs::write(root.join("a.txt"), "first").unwrap();
        std::fs::write(root.join("ignore.rs"), "not a note").unwrap();
        std::fs::write(root.join(".hidden.md"), "hidden").unwrap();

        std::fs::create_dir_all(root.join("node_modules")).unwrap();
        std::fs::write(root.join("node_modules/pkg.md"), "skip me").unwrap();

        std::fs::create_dir_all(root.join("sub/deep")).unwrap();
        std::fs::write(root.join("sub/nested.markdown"), "nested").unwrap();
        std::fs::write(root.join("sub/deep/too_deep.md"), "deep").unwrap();

        let opts = FolderScanOptions {
            max_depth: 1,
            max_entries: 10,
            snippet_chars: 40,
            skip_dirs: DEFAULT_SCAN_SKIP_DIRS,
        };
        let entries = scan_folder_entries(root, &opts);
        let rels: Vec<&str> = entries.iter().map(|e| e.rel_path.as_str()).collect();
        assert_eq!(rels, vec!["a.txt", "b.md", "sub/nested.markdown"]);

        let limited_opts = FolderScanOptions {
            max_depth: 6,
            max_entries: 2,
            snippet_chars: 40,
            skip_dirs: DEFAULT_SCAN_SKIP_DIRS,
        };
        let limited = scan_folder_entries(root, &limited_opts);
        assert_eq!(limited.len(), 2);
    }
}
