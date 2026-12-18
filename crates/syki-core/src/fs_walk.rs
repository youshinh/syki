//! Shared crate-internal filesystem traversal and directory-cache helpers.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};

use crate::storage::ScrapStore;

/// Short TTL for reusing cached directory snapshots when tracked directory timestamps match.
pub(crate) const DIR_CACHE_TTL: Duration = Duration::from_secs(3);

/// Normalizes a raw path string into a canonical cache/comparison key.
pub fn normalize_path_key_str(raw: &str) -> String {
    let normalized = raw.replace('\\', "/");
    let trimmed = normalized.trim_end_matches('/');
    #[cfg(windows)]
    {
        trimmed.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        trimmed.to_string()
    }
}

/// Normalizes a `Path` into a canonical cache/comparison key.
pub fn normalize_path_key(path: &Path) -> String {
    normalize_path_key_str(&path.to_string_lossy())
}

/// Resolves `path` via `ScrapStore::resolve_scrap_dir` and returns its normalized non-empty key.
pub(crate) fn resolved_path_key(path: &Path) -> Option<String> {
    let resolved = ScrapStore::resolve_scrap_dir(path);
    let key = normalize_path_key(&resolved);
    if key.is_empty() {
        None
    } else {
        Some(key)
    }
}

/// Returns `true` when `path_key` equals `root_key` or is a descendant of `root_key`.
pub(crate) fn is_path_under_root(path_key: &str, root_key: &str) -> bool {
    if root_key.is_empty() || path_key.is_empty() {
        return false;
    }
    if path_key == root_key {
        return true;
    }
    path_key
        .strip_prefix(root_key)
        .map(|rest| rest.starts_with('/'))
        .unwrap_or(false)
}

/// Returns the modification timestamp of `dir` in nanoseconds since `UNIX_EPOCH`, or `0` on error.
pub(crate) fn dir_mtime_ns(dir: &Path) -> u128 {
    std::fs::metadata(dir)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

/// Returns `true` when `dir_mtimes` is non-empty and every tracked directory still has the same
/// non-zero modification timestamp on disk.
pub(crate) fn all_dir_mtimes_unchanged(dir_mtimes: &[(PathBuf, u128)]) -> bool {
    !dir_mtimes.is_empty()
        && dir_mtimes
            .iter()
            .all(|(p, prev)| *prev != 0 && dir_mtime_ns(p) == *prev)
}

/// Returns `true` when a cached directory scan is within `DIR_CACHE_TTL` and all tracked
/// directory timestamps are unchanged.
pub(crate) fn is_dir_cache_fresh(last_scan: Instant, dir_mtimes: &[(PathBuf, u128)]) -> bool {
    last_scan.elapsed() < DIR_CACHE_TTL && all_dir_mtimes_unchanged(dir_mtimes)
}

/// Extracts `(mtime_ns, len)` from file metadata, falling back to `0` for missing timestamps.
pub(crate) fn meta_mtime_len(meta: &std::fs::Metadata) -> (u128, u64) {
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    (mtime_ns, meta.len())
}

/// Controls how `walk_files_recursive` handles `entry.metadata()` errors on matched files.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MetadataErrorPolicy {
    /// Record the file with `(mtime_ns = 0, len = 0)`.
    FallbackZero,
    /// Skip the file entry without adding it to the output list.
    SkipEntry,
}

/// Configuration for `walk_files_recursive`.
#[derive(Debug, Clone, Copy)]
pub(crate) struct WalkOptions<'a> {
    pub(crate) allowed_extensions: &'a [&'a str],
    pub(crate) on_metadata_error: MetadataErrorPolicy,
}

/// A file discovered during recursive traversal along with its metadata snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WalkedFile {
    pub(crate) path: PathBuf,
    pub(crate) mtime_ns: u128,
    pub(crate) len: u64,
}

fn should_skip_dir_name(name: &str) -> bool {
    name.starts_with('.') || matches!(name, "node_modules" | "target" | "dist" | "build")
}

pub(crate) fn matches_allowed_extension(path: &Path, allowed_extensions: &[&str]) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| {
            allowed_extensions
                .iter()
                .any(|allowed| ext.eq_ignore_ascii_case(allowed))
        })
        .unwrap_or(false)
}

/// Recursively walks `dir`, recording visited directory mtimes in `dir_mtimes` and matching files
/// in `out`. Skips dotfiles and `node_modules`, `target`, `dist`, and `build` directories.
pub(crate) fn walk_files_recursive(
    dir: &Path,
    options: WalkOptions<'_>,
    out: &mut Vec<WalkedFile>,
    dir_mtimes: &mut Vec<(PathBuf, u128)>,
) {
    dir_mtimes.push((dir.to_path_buf(), dir_mtime_ns(dir)));
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let p = entry.path();
        if ft.is_dir() {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if !should_skip_dir_name(name) {
                walk_files_recursive(&p, options, out, dir_mtimes);
            }
        } else if ft.is_file() && matches_allowed_extension(&p, options.allowed_extensions) {
            let (mtime_ns, len) = match entry.metadata() {
                Ok(meta) => meta_mtime_len(&meta),
                Err(_) => match options.on_metadata_error {
                    MetadataErrorPolicy::FallbackZero => (0, 0),
                    MetadataErrorPolicy::SkipEntry => continue,
                },
            };
            out.push(WalkedFile {
                path: p,
                mtime_ns,
                len,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::time::SystemTime;

    fn temp_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "syki_fs_walk_test_{}_{}_{}",
            name,
            std::process::id(),
            nanos
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn normalize_path_key_handles_separators_and_trailing_slashes() {
        #[cfg(windows)]
        {
            assert_eq!(
                normalize_path_key_str(r"C:\Notes\SubDir\\\"),
                "c:/notes/subdir"
            );
            assert_eq!(
                normalize_path_key_str("C:/Notes/File.MD"),
                "c:/notes/file.md"
            );
        }
        #[cfg(not(windows))]
        {
            assert_eq!(
                normalize_path_key_str(r"/tmp/Notes\SubDir///"),
                "/tmp/Notes/SubDir"
            );
            assert_eq!(
                normalize_path_key_str("/tmp/Notes/File.MD"),
                "/tmp/Notes/File.MD"
            );
        }
        assert_eq!(normalize_path_key_str("///"), "");
        assert_eq!(normalize_path_key_str(""), "");
        assert_eq!(
            normalize_path_key(Path::new("/tmp/notes/")),
            normalize_path_key_str("/tmp/notes/")
        );
        assert_eq!(resolved_path_key(Path::new("///")), None);
        assert!(resolved_path_key(Path::new("/tmp/notes")).is_some());
    }

    #[test]
    fn is_path_under_root_checks_boundaries_and_empty_inputs() {
        assert!(!is_path_under_root("", "/root"));
        assert!(!is_path_under_root("/root/a.md", ""));
        assert!(!is_path_under_root("", ""));
        assert!(is_path_under_root("/root", "/root"));
        assert!(is_path_under_root("/root/a.md", "/root"));
        assert!(is_path_under_root("/root/sub/a.md", "/root"));
        assert!(!is_path_under_root("/root_other/a.md", "/root"));
        assert!(!is_path_under_root("/other/a.md", "/root"));
    }

    #[test]
    fn dir_mtime_and_cache_freshness_checks_handle_edge_cases() {
        let dir = temp_dir("freshness");
        let mtime = dir_mtime_ns(&dir);
        assert_ne!(mtime, 0);

        // Empty slice or zero mtime is never fresh.
        assert!(!all_dir_mtimes_unchanged(&[]));
        assert!(!all_dir_mtimes_unchanged(&[(dir.clone(), 0)]));

        // Matching mtime within TTL is fresh.
        let tracked = vec![(dir.clone(), mtime)];
        assert!(all_dir_mtimes_unchanged(&tracked));
        assert!(is_dir_cache_fresh(Instant::now(), &tracked));

        // Mismatched mtime is stale.
        let stale_tracked = vec![(dir.clone(), mtime.saturating_sub(1))];
        assert!(!all_dir_mtimes_unchanged(&stale_tracked));
        assert!(!is_dir_cache_fresh(Instant::now(), &stale_tracked));

        // Expired TTL is stale even with matching mtime.
        let expired = Instant::now() - DIR_CACHE_TTL - Duration::from_secs(1);
        assert!(!is_dir_cache_fresh(expired, &tracked));

        // Missing directory returns 0 mtime.
        let missing = dir.join("does_not_exist");
        assert_eq!(dir_mtime_ns(&missing), 0);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn walk_files_recursive_prunes_dirs_and_respects_allowed_extensions() {
        let dir = temp_dir("walk_opts");
        let nested = dir.join("notes");
        std::fs::create_dir_all(&nested).unwrap();

        std::fs::write(dir.join("a.md"), "alpha").unwrap();
        std::fs::write(nested.join("B.MD"), "beta").unwrap();
        std::fs::write(nested.join("c.markdown"), "gamma").unwrap();
        std::fs::write(nested.join("d.TXT"), "delta").unwrap();
        std::fs::write(nested.join("e.rs"), "epsilon").unwrap();

        for skip in [".git", ".hidden", "node_modules", "target", "dist", "build"] {
            let skip_dir = dir.join(skip).join("sub");
            std::fs::create_dir_all(&skip_dir).unwrap();
            std::fs::write(skip_dir.join("ignored.md"), "skip").unwrap();
        }

        // Full-text search options: md, markdown, txt
        let mut search_files = Vec::new();
        let mut search_dirs = Vec::new();
        walk_files_recursive(
            &dir,
            WalkOptions {
                allowed_extensions: &["md", "markdown", "txt"],
                on_metadata_error: MetadataErrorPolicy::FallbackZero,
            },
            &mut search_files,
            &mut search_dirs,
        );
        let search_names: HashSet<String> = search_files
            .iter()
            .filter_map(|f| f.path.file_name().and_then(|n| n.to_str()))
            .map(|s| s.to_string())
            .collect();
        assert_eq!(search_names.len(), 4);
        assert!(search_names.contains("a.md"));
        assert!(search_names.contains("B.MD"));
        assert!(search_names.contains("c.markdown"));
        assert!(search_names.contains("d.TXT"));
        assert!(!search_names.contains("e.rs"));
        assert!(!search_names.contains("ignored.md"));

        let tracked_dirs: HashSet<PathBuf> = search_dirs.into_iter().map(|(p, _)| p).collect();
        assert_eq!(tracked_dirs.len(), 2);
        assert!(tracked_dirs.contains(&dir));
        assert!(tracked_dirs.contains(&nested));

        // Semantic index options: md only
        let mut sem_files = Vec::new();
        let mut sem_dirs = Vec::new();
        walk_files_recursive(
            &dir,
            WalkOptions {
                allowed_extensions: &["md"],
                on_metadata_error: MetadataErrorPolicy::SkipEntry,
            },
            &mut sem_files,
            &mut sem_dirs,
        );
        let sem_names: HashSet<String> = sem_files
            .iter()
            .filter_map(|f| f.path.file_name().and_then(|n| n.to_str()))
            .map(|s| s.to_string())
            .collect();
        assert_eq!(sem_names.len(), 2);
        assert!(sem_names.contains("a.md"));
        assert!(sem_names.contains("B.MD"));
        assert!(!sem_names.contains("c.markdown"));
        assert!(!sem_names.contains("d.TXT"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn walk_files_recursive_on_missing_dir_records_zero_mtime_and_returns_empty() {
        let missing = std::env::temp_dir().join(format!(
            "syki_fs_walk_missing_{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut files = Vec::new();
        let mut dirs = Vec::new();
        walk_files_recursive(
            &missing,
            WalkOptions {
                allowed_extensions: &["md"],
                on_metadata_error: MetadataErrorPolicy::SkipEntry,
            },
            &mut files,
            &mut dirs,
        );
        assert!(files.is_empty());
        assert_eq!(dirs, vec![(missing, 0)]);
    }
}
