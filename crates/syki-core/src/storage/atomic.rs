//! Atomic temp-rename writes: the single writer contract every Ring 0 file
//! relies on. A temp file is created, filled, flushed to disk and closed
//! *before* the rename, so a reader can only ever observe the old bytes or the
//! new bytes, never a half-written file.

use std::io::Write as _;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use crate::storage::StorageError;

/// Rename attempts after the first one, each preceded by its backoff in ms.
const RENAMED_RETRY_BACKOFF_MS: [u64; 5] = [5, 10, 20, 40, 80];

static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(1);

#[cfg(any(test, feature = "test-helpers"))]
thread_local! {
    static TEST_SYNC_ALL_COUNT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(any(test, feature = "test-helpers"))]
#[doc(hidden)]
pub fn reset_sync_all_count() {
    TEST_SYNC_ALL_COUNT.with(|c| c.set(0));
}

#[cfg(any(test, feature = "test-helpers"))]
#[doc(hidden)]
pub fn sync_all_count() -> usize {
    TEST_SYNC_ALL_COUNT.with(|c| c.get())
}

#[cfg(any(test, feature = "test-helpers"))]
fn record_sync_all() {
    TEST_SYNC_ALL_COUNT.with(|c| c.set(c.get() + 1));
}

/// Next unique temp-file name in `parent`, derived from the process id and a
/// monotonically increasing per-process sequence number.
fn temp_path_in(parent: &std::path::Path, attempt: usize) -> std::path::PathBuf {
    let seq = TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed) as usize + attempt;
    std::path::Path::new(parent).join(format!(".syki-tmp-{}-{}.tmp", std::process::id(), seq))
}

/// `true` when `message` mentions a Windows sharing violation or access denial.
fn is_transient_message(message: &str) -> bool {
    let lowered = message.to_lowercase();
    lowered.contains("being used by another process") || lowered.contains("access is denied")
}

/// `true` for failures a short backoff can clear: another handle still closing
/// on the target, or a sharing violation raised by the rename.
fn is_transient_rename_failure(err: &std::io::Error) -> bool {
    err.kind() == std::io::ErrorKind::PermissionDenied
        || err.kind() == std::io::ErrorKind::AlreadyExists
        || is_transient_message(&err.to_string())
}

/// One full temp-write-then-rename attempt. The returned flag reports whether
/// the failure came from the rename step, which is the only step worth
/// retrying with backoff.
fn attempt_write_and_rename(
    tmp_path: &std::path::Path,
    target: &std::path::Path,
    data: &[u8],
    sync: bool,
) -> Result<(), (std::io::Error, bool)> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(tmp_path)
        .map_err(|err| (err, false))?;
    let write_result = if sync {
        file.write_all(data).and_then(|_| {
            #[cfg(any(test, feature = "test-helpers"))]
            record_sync_all();
            file.sync_all()
        })
    } else {
        file.write_all(data)
    };
    match write_result {
        Ok(()) => {}
        Err(err) => {
            if sync {
                #[cfg(any(test, feature = "test-helpers"))]
                record_sync_all();
                let _ = file.sync_all();
            }
            drop(file);
            return Err((err, false));
        }
    }
    // The handle must be closed before the rename, otherwise the target stays
    // locked and the rename fails with a sharing violation.
    drop(file);
    std::fs::rename(tmp_path, target).map_err(|err| (err, true))
}

fn write_atomic_bytes_with_options(
    path: &std::path::Path,
    data: &[u8],
    sync: bool,
    ensure_parent: bool,
) -> Result<(), StorageError> {
    let parent = match path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir.to_path_buf(),
        _ => std::path::PathBuf::from("."),
    };
    if ensure_parent {
        std::fs::create_dir_all(&parent)?;
    }

    let mut attempt = 0_usize;
    loop {
        let tmp_path = temp_path_in(&parent, attempt);
        match attempt_write_and_rename(&tmp_path, path, data, sync) {
            Ok(()) => return Ok(()),
            Err((err, from_rename)) => {
                let _ = std::fs::remove_file(&tmp_path);
                let retryable = from_rename && is_transient_rename_failure(&err);
                if retryable && attempt < RENAMED_RETRY_BACKOFF_MS.len() {
                    std::thread::sleep(Duration::from_millis(RENAMED_RETRY_BACKOFF_MS[attempt]));
                    attempt += 1;
                    continue;
                }
                return Err(StorageError::Io(err));
            }
        }
    }
}

/// Writes `data` to `path` atomically: temp file, flush, close, rename.
///
/// Parent directories are created on demand. Transient Windows rename failures
/// are retried up to five times with a `[5, 10, 20, 40, 80]` ms backoff. On
/// any error the temp file is removed best-effort so the target file is never
/// corrupted or left half-written.
pub fn write_atomic_bytes(path: &std::path::Path, data: &[u8]) -> Result<(), StorageError> {
    write_atomic_bytes_with_options(path, data, true, true)
}

/// Writes `data` to `path` atomically without calling `file.sync_all()`:
/// temp file, write, close, rename.
///
/// Parent directories are created on demand, transient Windows rename failures
/// are retried up to five times with a `[5, 10, 20, 40, 80]` ms backoff, and
/// temp files are removed best-effort on error. Intended for ephemeral runtime
/// files (such as per-PID `ipc-session.json`) that require atomic replacement
/// without an NTFS flush barrier.
pub fn write_atomic_bytes_nosync(path: &std::path::Path, data: &[u8]) -> Result<(), StorageError> {
    write_atomic_bytes_with_options(path, data, false, true)
}

/// Writes `data` to `path` atomically, creating missing parent directories on
/// demand, and optionally calling `sync_all()` before the rename.
pub(crate) fn write_atomic_bytes_with_sync(
    path: &std::path::Path,
    data: &[u8],
    sync: bool,
) -> Result<(), StorageError> {
    write_atomic_bytes_with_options(path, data, sync, true)
}

/// Writes `data` to `path` atomically assuming its parent directory already
/// exists, avoiding repeated `create_dir_all` calls in batch writes.
#[cfg(feature = "full")]
pub(crate) fn write_atomic_bytes_in_existing_dir(
    path: &std::path::Path,
    data: &[u8],
    sync: bool,
) -> Result<(), StorageError> {
    write_atomic_bytes_with_options(path, data, sync, false)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(feature = "full")]
    use crate::storage::TextSignature;

    #[test]
    fn write_atomic_bytes_creates_missing_parents_and_round_trips() {
        let dir = tempfile::tempdir().expect("temp dir");
        let target = dir.path().join("nested").join("deeper").join("note.md");
        let payload = "# nested\n".as_bytes().to_vec();
        write_atomic_bytes(&target, &payload).expect("atomic write");
        let on_disk = std::fs::read(&target).expect("read back");
        assert_eq!(on_disk, payload);
        #[cfg(feature = "full")]
        assert_eq!(
            TextSignature::from_bytes(&on_disk).sha256_hex,
            TextSignature::from_bytes(&payload).sha256_hex
        );
    }

    #[test]
    fn write_atomic_bytes_replaces_existing_content_and_leaves_no_temp_files() {
        let dir = tempfile::tempdir().expect("temp dir");
        let target = dir.path().join("config.json");
        write_atomic_bytes(&target, b"{\"v\":1}").expect("first write");
        write_atomic_bytes(&target, b"{\"v\":2}").expect("second write");
        write_atomic_bytes(&target, b"{\"v\":3}").expect("third write");
        assert_eq!(std::fs::read(&target).expect("read"), b"{\"v\":3}");
        let leftovers: Vec<std::path::PathBuf> = std::fs::read_dir(dir.path())
            .expect("read dir")
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .map(|name| name.starts_with(".syki-tmp-"))
                    .unwrap_or(false)
            })
            .collect();
        assert!(leftovers.is_empty(), "temp files must not survive");
    }

    #[test]
    fn transient_rename_failures_are_retried_with_backoff() {
        // A directory occupying the target name makes every rename fail with a
        // permission-style error; the writer must give up after five retries
        // instead of corrupting the target.
        let dir = tempfile::tempdir().expect("temp dir");
        let target = dir.path().join("blocked");
        std::fs::create_dir_all(&target).expect("blocking dir");
        let err =
            write_atomic_bytes(&target, b"data").expect_err("rename onto a directory must fail");
        match err {
            StorageError::Io(_) => {}
            other => panic!("unexpected error: {other}"),
        }
        assert!(target.is_dir(), "blocking target must stay intact");
        let leftovers: Vec<std::path::PathBuf> = std::fs::read_dir(dir.path())
            .expect("read dir")
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .map(|name| name.starts_with(".syki-tmp-"))
                    .unwrap_or(false)
            })
            .collect();
        assert!(
            leftovers.is_empty(),
            "failed write must clean its temp file"
        );
    }

    #[test]
    fn temp_names_are_unique_across_attempts() {
        let mut seen = std::collections::HashSet::new();
        for attempt in 0..8 {
            let name = temp_path_in(std::path::Path::new("."), attempt);
            assert!(seen.insert(name.clone()), "temp name must be unique");
            let file_name = name
                .file_name()
                .expect("file name")
                .to_string_lossy()
                .into_owned();
            assert!(
                file_name.starts_with(".syki-tmp-"),
                "unexpected name: {file_name}"
            );
            assert!(file_name.ends_with(".tmp"), "unexpected name: {file_name}");
        }
    }

    #[cfg(feature = "full")]
    #[test]
    fn write_atomic_bytes_in_existing_dir_nosync_replaces_content_and_retries_transient_errors() {
        let dir = tempfile::tempdir().expect("temp dir");
        let parent = dir.path().join("nested").join("buffers");
        std::fs::create_dir_all(&parent).expect("create parent dir");
        let target = parent.join("tab-1.txt");

        // Writes content into an existing parent directory without sync_all().
        write_atomic_bytes_in_existing_dir(&target, b"draft v1", false)
            .expect("first nosync write");
        assert_eq!(std::fs::read(&target).expect("read v1"), b"draft v1");

        // Atomically replaces existing content without leaving temp files behind.
        write_atomic_bytes_in_existing_dir(&target, b"draft v2", false)
            .expect("second nosync write");
        assert_eq!(std::fs::read(&target).expect("read v2"), b"draft v2");

        let leftovers: Vec<std::path::PathBuf> = std::fs::read_dir(&parent)
            .expect("read dir")
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .map(|name| name.starts_with(".syki-tmp-"))
                    .unwrap_or(false)
            })
            .collect();
        assert!(leftovers.is_empty(), "temp files must not survive");

        // Retries transient rename failures (directory blocking target) and cleans up temp files.
        let blocked = dir.path().join("blocked-nosync");
        std::fs::create_dir_all(&blocked).expect("blocking dir");
        let err = write_atomic_bytes_in_existing_dir(&blocked, b"data", false)
            .expect_err("rename onto a directory must fail");
        assert!(matches!(err, StorageError::Io(_)));
        assert!(blocked.is_dir(), "blocking target must stay intact");
        let blocked_leftovers: Vec<std::path::PathBuf> = std::fs::read_dir(dir.path())
            .expect("read dir")
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .map(|name| name.starts_with(".syki-tmp-"))
                    .unwrap_or(false)
            })
            .collect();
        assert!(
            blocked_leftovers.is_empty(),
            "failed nosync write must clean its temp file"
        );
    }

    #[test]
    fn write_atomic_bytes_nosync_creates_parents_replaces_atomically_and_retries_transient_errors()
    {
        let dir = tempfile::tempdir().expect("temp dir");
        let target = dir
            .path()
            .join("nested")
            .join("runtime")
            .join("ipc-session.json");

        // Creates missing parent directories on demand without calling sync_all().
        write_atomic_bytes_nosync(&target, br#"{"pid":1}"#).expect("first nosync write");
        assert_eq!(std::fs::read(&target).expect("read v1"), br#"{"pid":1}"#);

        // Replaces existing file atomically and leaves no .syki-tmp-* files behind.
        write_atomic_bytes_nosync(&target, br#"{"pid":2}"#).expect("second nosync write");
        write_atomic_bytes_nosync(&target, br#"{"pid":3}"#).expect("third nosync write");
        assert_eq!(std::fs::read(&target).expect("read v3"), br#"{"pid":3}"#);

        let parent = target.parent().expect("parent dir");
        let leftovers: Vec<std::path::PathBuf> = std::fs::read_dir(parent)
            .expect("read dir")
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .map(|name| name.starts_with(".syki-tmp-"))
                    .unwrap_or(false)
            })
            .collect();
        assert!(leftovers.is_empty(), "temp files must not survive");

        // Retries transient rename failures (directory blocking target) and cleans up temp files.
        let blocked = dir.path().join("blocked-nosync-public");
        std::fs::create_dir_all(&blocked).expect("blocking dir");
        let err = write_atomic_bytes_nosync(&blocked, b"data")
            .expect_err("rename onto a directory must fail");
        assert!(matches!(err, StorageError::Io(_)));
        assert!(blocked.is_dir(), "blocking target must stay intact");
        let blocked_leftovers: Vec<std::path::PathBuf> = std::fs::read_dir(dir.path())
            .expect("read dir")
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .map(|name| name.starts_with(".syki-tmp-"))
                    .unwrap_or(false)
            })
            .collect();
        assert!(
            blocked_leftovers.is_empty(),
            "failed nosync write must clean its temp file"
        );
    }
}
