//! Daily Scrap journal paths (`YYYY-MM-DD.md`) and append-only entries.

use std::fs::OpenOptions;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use chrono::{DateTime, Local, NaiveDate};

use crate::storage::StorageError;

static SCRAP_APPEND_LOCK: Mutex<()> = Mutex::new(());
const READ_RETRY_BACKOFF_MS: [u64; 4] = [10, 25, 50, 100];

fn is_transient_read_lock_error(err: &std::io::Error) -> bool {
    if err.kind() == std::io::ErrorKind::PermissionDenied {
        return true;
    }
    let lowered = err.to_string().to_lowercase();
    lowered.contains("being used by another process") || lowered.contains("access is denied")
}

fn read_string_with_retry(path: &Path) -> Result<String, StorageError> {
    let mut attempt = 0_usize;
    loop {
        match std::fs::read_to_string(path) {
            Ok(content) => return Ok(content),
            Err(err)
                if is_transient_read_lock_error(&err) && attempt < READ_RETRY_BACKOFF_MS.len() =>
            {
                std::thread::sleep(Duration::from_millis(READ_RETRY_BACKOFF_MS[attempt]));
                attempt += 1;
            }
            Err(err) => return Err(StorageError::Io(err)),
        }
    }
}

/// Daily Scrap storage and `~` directory expansion.
pub struct ScrapStore;

impl ScrapStore {
    pub fn resolve_scrap_dir(dir: &Path) -> PathBuf {
        let raw = dir.to_string_lossy();
        let trimmed = raw.trim();
        let home = home_dir_from_env();

        if trimmed.is_empty() {
            return home.join("Documents").join("syki-sok").join("scraps");
        }
        if trimmed == "~" {
            return home;
        }
        if let Some(rest) = trimmed
            .strip_prefix("~/")
            .or_else(|| trimmed.strip_prefix("~\\"))
        {
            let mut out = home;
            for part in rest.split(['/', '\\']).filter(|s| !s.is_empty()) {
                out.push(part);
            }
            return out;
        }
        PathBuf::from(trimmed)
    }

    pub fn daily_path(scrap_dir: &Path, date: NaiveDate) -> PathBuf {
        Self::resolve_scrap_dir(scrap_dir).join(format!("{}.md", date.format("%Y-%m-%d")))
    }

    pub fn format_scrap_entry(content: &str, command: &str, now: DateTime<Local>) -> String {
        let heading = match command.trim() {
            "" => "CLI Pipe",
            other => other,
        };
        let normalized = content.replace("\r\n", "\n").replace('\r', "\n");
        let body = normalized.trim_end_matches('\n');
        let longest_backtick_run = body.split(|c| c != '`').map(str::len).max().unwrap_or(0);
        let fence_len = std::cmp::max(3, longest_backtick_run + 1);
        let fence = "`".repeat(fence_len);
        format!(
            "---\n## [{}] {}\n{}text\n{}\n{}\n",
            now.format("%H:%M:%S"),
            heading,
            fence,
            body,
            fence
        )
    }

    pub fn append_entry(
        scrap_dir: &Path,
        entry: &str,
        now: DateTime<Local>,
    ) -> Result<PathBuf, StorageError> {
        let _guard = SCRAP_APPEND_LOCK.lock().expect("scrap append mutex");
        let resolved_dir = Self::resolve_scrap_dir(scrap_dir);
        std::fs::create_dir_all(&resolved_dir)?;

        let target = Self::daily_path(&resolved_dir, now.date_naive());
        let mut file = OpenOptions::new().create(true).append(true).open(&target)?;

        if file.metadata()?.len() > 0 {
            file.write_all(b"\n")?;
        }
        file.write_all(entry.as_bytes())?;
        file.sync_all()?;
        #[cfg(feature = "full")]
        {
            crate::search::invalidate_search_cache(&resolved_dir);
            crate::semindex::invalidate_semantic_freshness_cache(&resolved_dir);
        }
        Ok(target)
    }

    pub fn append_formatted(
        scrap_dir: &Path,
        content: &str,
        command: &str,
    ) -> Result<PathBuf, StorageError> {
        let now = Local::now();
        let entry = Self::format_scrap_entry(content, command, now);
        Self::append_entry(scrap_dir, &entry, now)
    }

    /// Atomically replaces the first occurrence of `marker` with `replacement` in `scrap_path`
    /// while holding `SCRAP_APPEND_LOCK`, preventing races with concurrent `append_entry` calls.
    ///
    /// Returns `Ok(true)` if the marker was found and replaced, or `Ok(false)` if the marker
    /// was empty or not present in the file.
    pub fn replace_marker_in_file(
        scrap_path: &Path,
        marker: &str,
        replacement: &str,
    ) -> Result<bool, StorageError> {
        if marker.is_empty() {
            return Ok(false);
        }
        let _guard = SCRAP_APPEND_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let content = read_string_with_retry(scrap_path)?;
        if !content.contains(marker) {
            return Ok(false);
        }
        let updated = content.replacen(marker, replacement, 1);
        crate::storage::atomic::write_atomic_bytes(scrap_path, updated.as_bytes())?;
        #[cfg(feature = "full")]
        {
            if let Some(parent) = scrap_path.parent() {
                crate::search::invalidate_search_cache(parent);
            }
            crate::semindex::invalidate_semantic_freshness_cache_for_path(scrap_path);
        }
        Ok(true)
    }
}

fn home_dir_from_env() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn daily_path_expands_tilde_and_formats_date() {
        let date = NaiveDate::from_ymd_opt(2026, 9, 17).expect("valid date");
        let path = ScrapStore::daily_path(Path::new("~/Documents/syki-sok/scraps"), date);
        assert!(path.ends_with(
            Path::new("Documents")
                .join("syki-sok")
                .join("scraps")
                .join("2026-09-17.md")
        ));
    }

    #[test]
    fn append_entry_creates_daily_file_and_separates_entries() {
        let dir = tempdir().expect("tempdir");
        let now = Local::now();
        let e1 = ScrapStore::format_scrap_entry("first line\n", "echo", now);
        let e2 = ScrapStore::format_scrap_entry("second line", "", now);

        let p1 = ScrapStore::append_entry(dir.path(), &e1, now).expect("append 1");
        let p2 = ScrapStore::append_entry(dir.path(), &e2, now).expect("append 2");
        assert_eq!(p1, p2);

        let body = std::fs::read_to_string(&p1).expect("read daily scrap");
        assert!(body.contains("## ["));
        assert!(body.contains("] echo\n```text\nfirst line\n```"));
        assert!(body.contains("\n\n---\n"));
        assert!(body.contains("] CLI Pipe\n```text\nsecond line\n```"));
    }

    #[test]
    fn format_scrap_entry_uses_dynamic_backtick_fence() {
        let now = Local::now();

        let normal = ScrapStore::format_scrap_entry("hello world", "echo", now);
        assert!(normal.contains("\n```text\nhello world\n```\n"));

        let with_three =
            ScrapStore::format_scrap_entry("before\n```rs\nfn main() {}\n```\nafter", "cat", now);
        assert!(with_three.contains("\n````text\nbefore\n```rs\nfn main() {}\n```\nafter\n````\n"));

        let with_four = ScrapStore::format_scrap_entry("````md\nnested\n````", "", now);
        assert!(with_four.contains("] CLI Pipe\n`````text\n````md\nnested\n````\n`````\n"));
    }

    #[test]
    fn replace_marker_in_file_replaces_first_occurrence_atomically() {
        let dir = tempdir().expect("tempdir");
        let now = Local::now();
        let marker = "> ⏳ loading (1)";
        let entry = format!(
            "---\n## [10:00:00] Quick Capture\n\n![capture](./assets/a.png)\n{marker}\n{marker}\n"
        );
        let path = ScrapStore::append_entry(dir.path(), &entry, now).expect("append");

        let replaced = ScrapStore::replace_marker_in_file(&path, marker, "> OCR text")
            .expect("replace marker");
        assert!(replaced);

        let body = std::fs::read_to_string(&path).expect("read");
        assert_eq!(body.matches("> OCR text").count(), 1);
        assert_eq!(body.matches(marker).count(), 1);
    }

    #[test]
    fn replace_marker_in_file_returns_false_for_missing_or_empty_marker() {
        let dir = tempdir().expect("tempdir");
        let now = Local::now();
        let path = ScrapStore::append_entry(dir.path(), "---\nhello\n", now).expect("append");

        assert!(!ScrapStore::replace_marker_in_file(&path, "", "> nope").expect("empty marker"));
        assert!(
            !ScrapStore::replace_marker_in_file(&path, "> missing", "> nope")
                .expect("missing marker")
        );
        assert_eq!(
            std::fs::read_to_string(&path).expect("read"),
            "---\nhello\n"
        );
    }

    #[test]
    fn replace_marker_in_file_serializes_with_concurrent_appends() {
        let dir = tempdir().expect("tempdir");
        let now = Local::now();
        let mut markers = Vec::new();
        let mut scrap_path = PathBuf::new();
        for i in 0..8 {
            let marker = format!("> ⏳ loading ({i})");
            let entry = format!("---\n## [10:00:0{i}] Quick Capture\n\n{marker}\n");
            scrap_path = ScrapStore::append_entry(dir.path(), &entry, now).expect("seed append");
            markers.push(marker);
        }

        let mut handles = Vec::new();
        for (i, marker) in markers.into_iter().enumerate() {
            let path = scrap_path.clone();
            handles.push(std::thread::spawn(move || {
                let replacement = format!("> OCR result {i}");
                let ok = ScrapStore::replace_marker_in_file(&path, &marker, &replacement)
                    .expect("replace marker");
                assert!(ok, "marker {i} must be replaced");
            }));
        }
        for j in 0..8 {
            let dir_path = dir.path().to_path_buf();
            handles.push(std::thread::spawn(move || {
                let entry = format!("---\n## [10:01:0{j}] Concurrent\n\nentry-{j}\n");
                ScrapStore::append_entry(&dir_path, &entry, now).expect("concurrent append");
            }));
        }

        for h in handles {
            h.join().expect("thread join");
        }

        let final_body = std::fs::read_to_string(&scrap_path).expect("read final");
        assert!(
            !final_body.contains("⏳ loading"),
            "no loading markers may remain"
        );
        for i in 0..8 {
            assert!(
                final_body.contains(&format!("> OCR result {i}")),
                "missing OCR result {i}"
            );
            assert!(
                final_body.contains(&format!("entry-{i}")),
                "missing concurrent entry {i}"
            );
        }
    }
}
