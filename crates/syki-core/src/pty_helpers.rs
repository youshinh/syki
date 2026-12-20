//! Shared PTY working directory, directory suggestion, project gate, and preset helpers.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// A suggested working directory returned by `ptySuggestDirs`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SuggestedDir {
    pub path: String,
    pub label: String,
    pub reason: String,
}

/// Metadata for a terminal/agent preset returned by `ptyAvailablePresets`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct PtyPresetInfo {
    pub id: &'static str,
    pub label: &'static str,
    pub short: &'static str,
    pub available: bool,
}

/// Returns the canonical AI CLI preset definitions (`cc`, `codex`, `agy`)
/// annotated with caller-probed availability flags.
pub fn ai_preset_entries(has_claude: bool, has_codex: bool, has_agy: bool) -> [PtyPresetInfo; 3] {
    [
        PtyPresetInfo {
            id: "cc",
            label: "Claude Code",
            short: "cc",
            available: has_claude,
        },
        PtyPresetInfo {
            id: "codex",
            label: "Codex",
            short: "codex",
            available: has_codex,
        },
        PtyPresetInfo {
            id: "agy",
            label: "Agy",
            short: "agy",
            available: has_agy,
        },
    ]
}

/// Resolves the working directory for a new PTY session.
///
/// Prefers `dir` if it is non-empty, accepted by `is_valid_path`, and exists
/// as a directory; falls back to `home_dir` if valid and existing; otherwise
/// falls back to the process's current working directory (or `"."`).
pub fn resolve_work_dir<F>(dir: &str, home_dir: Option<&Path>, is_valid_path: F) -> PathBuf
where
    F: Fn(&Path) -> bool,
{
    let trimmed = dir.trim();
    if !trimmed.is_empty() {
        let p = PathBuf::from(trimmed);
        if is_valid_path(&p) && p.is_dir() {
            return p;
        }
    }
    if let Some(home) = home_dir {
        if is_valid_path(home) && home.is_dir() {
            return home.to_path_buf();
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn push_suggested_dir<F>(
    dirs: &mut Vec<SuggestedDir>,
    seen: &mut HashSet<String>,
    candidate: &Path,
    reason: &str,
    is_valid_path: &F,
) where
    F: Fn(&Path) -> bool,
{
    if !is_valid_path(candidate) || !candidate.is_dir() {
        return;
    }
    let path_str = candidate.to_string_lossy().into_owned();
    let dedup_key = path_str.trim_end_matches(['\\', '/']).to_ascii_lowercase();
    if dedup_key.is_empty() || !seen.insert(dedup_key) {
        return;
    }
    let label = candidate
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or(path_str.as_str())
        .to_string();
    dirs.push(SuggestedDir {
        path: path_str,
        label,
        reason: reason.to_string(),
    });
}

/// Collects deduplicated working-directory suggestions (`note`, `cwd`, `home`)
/// filtered by `is_valid_path`.
pub fn suggest_dirs<F>(
    active_path: Option<&str>,
    cwd: Option<&Path>,
    home_dir: Option<&Path>,
    is_valid_path: F,
) -> Vec<SuggestedDir>
where
    F: Fn(&Path) -> bool,
{
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    if let Some(raw) = active_path {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let p = Path::new(trimmed);
            if is_valid_path(p) {
                if p.is_dir() {
                    push_suggested_dir(&mut dirs, &mut seen, p, "note", &is_valid_path);
                } else if let Some(parent) = p.parent() {
                    if !parent.as_os_str().is_empty() {
                        push_suggested_dir(&mut dirs, &mut seen, parent, "note", &is_valid_path);
                    }
                }
            }
        }
    }
    if let Some(cwd_path) = cwd {
        push_suggested_dir(&mut dirs, &mut seen, cwd_path, "cwd", &is_valid_path);
    }
    if let Some(home_path) = home_dir {
        push_suggested_dir(&mut dirs, &mut seen, home_path, "home", &is_valid_path);
    }
    dirs
}

/// Detects the primary verification/test command for `dir`.
pub fn detect_project_gate<F>(dir: &Path, is_valid_path: F) -> &'static str
where
    F: Fn(&Path) -> bool,
{
    if !is_valid_path(dir) {
        return "";
    }
    if dir.join("Cargo.toml").is_file() {
        "cargo test"
    } else if dir.join("package.json").is_file() {
        "npm test"
    } else if dir.join("go.mod").is_file() {
        "go test ./..."
    } else if dir.join("pyproject.toml").is_file() || dir.join("pytest.ini").is_file() {
        "pytest"
    } else {
        ""
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn resolve_work_dir_prefers_valid_dir_then_home() {
        let dir = tempdir().unwrap();
        let work = dir.path().join("work");
        let home = dir.path().join("home");
        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(&home).unwrap();

        assert_eq!(
            resolve_work_dir(&work.to_string_lossy(), Some(&home), |_| true),
            work
        );
        assert_eq!(
            resolve_work_dir(&work.to_string_lossy(), Some(&home), |p| p == home),
            home
        );
        assert_eq!(resolve_work_dir("", Some(&home), |_| true), home);
    }

    #[test]
    fn suggest_dirs_deduplicates_and_orders_note_cwd_home() {
        let dir = tempdir().unwrap();
        let note_dir = dir.path().join("notes");
        let home_dir = dir.path().join("home");
        std::fs::create_dir_all(&note_dir).unwrap();
        std::fs::create_dir_all(&home_dir).unwrap();
        let note_file = note_dir.join("memo.md");
        std::fs::write(&note_file, "hi").unwrap();

        let suggested = suggest_dirs(
            Some(&note_file.to_string_lossy()),
            Some(&note_dir),
            Some(&home_dir),
            |_| true,
        );
        assert_eq!(suggested.len(), 2);
        assert_eq!(suggested[0].reason, "note");
        assert_eq!(suggested[0].label, "notes");
        assert_eq!(suggested[1].reason, "home");
        assert_eq!(suggested[1].label, "home");
    }

    #[test]
    fn detect_project_gate_recognizes_common_ecosystems() {
        let dir = tempdir().unwrap();
        assert_eq!(detect_project_gate(dir.path(), |_| true), "");
        std::fs::write(dir.path().join("Cargo.toml"), "").unwrap();
        assert_eq!(detect_project_gate(dir.path(), |_| true), "cargo test");
        assert_eq!(detect_project_gate(dir.path(), |_| false), "");
    }

    #[test]
    fn ai_preset_entries_preserve_canonical_ids_and_flags() {
        let entries = ai_preset_entries(true, false, true);
        assert_eq!(entries[0].id, "cc");
        assert!(entries[0].available);
        assert_eq!(entries[1].id, "codex");
        assert!(!entries[1].available);
        assert_eq!(entries[2].id, "agy");
        assert!(entries[2].available);
    }
}
