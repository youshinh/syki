//! Shared SHA-256 verified downloader and archive extractor for managed native runtimes
//! and security-critical metadata files.
//!
//! All callers must supply a non-empty 64-character hexadecimal SHA-256 digest.
//! Archives are never extracted and temporary files are never returned/retained unless
//! the full downloaded stream matches the pinned digest.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

use sha2::{Digest, Sha256};

const MAX_IN_MEMORY_PREALLOC_BYTES: usize = 64 * 1024 * 1024;
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(120);
pub(crate) const DEFAULT_DOWNLOAD_READ_TIMEOUT: Duration = Duration::from_secs(60);
static ZIP_TMP_SEQ: AtomicU64 = AtomicU64::new(0);
const FILE_HASH_CHUNK_BYTES: usize = 64 * 1024;

/// RAII guard that removes a temporary file on drop unless disarmed.
pub(crate) struct TempFileGuard {
    path: Option<PathBuf>,
}

impl TempFileGuard {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    pub(crate) fn path(&self) -> &Path {
        self.path.as_deref().unwrap_or_else(|| Path::new(""))
    }

    pub(crate) fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(p) = self.path.take() {
            let _ = std::fs::remove_file(p);
        }
    }
}

fn unique_zip_tmp_path(dest_dir: &Path) -> PathBuf {
    let seq = ZIP_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    dest_dir.join(format!(".dl-zip-{}-{seq}.tmp", std::process::id()))
}

/// Cached metadata and digest for a previously verified file on disk.
#[derive(Debug, Clone)]
pub(crate) struct VerifiedFileEntry {
    pub(crate) size: u64,
    pub(crate) modified: SystemTime,
    pub(crate) sha256: String,
}

/// Structured error returned by cached on-disk SHA-256 verification so callers can
/// preserve their exact user-facing and fail-closed error formats.
#[derive(Debug)]
pub(crate) enum FileVerifyError {
    Stat(std::io::Error),
    Open(std::io::Error),
    Read(std::io::Error),
    Mismatch { expected: String, actual: String },
}

/// Computes the lowercase hex SHA-256 digest of a file using 64 KiB streaming reads
/// with `ErrorKind::Interrupted` retries.
pub(crate) fn sha256_file(path: &Path) -> Result<String, FileVerifyError> {
    let mut file = std::fs::File::open(path).map_err(FileVerifyError::Open)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; FILE_HASH_CHUNK_BYTES];
    loop {
        match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => hasher.update(&buf[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(FileVerifyError::Read(e)),
        }
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn read_file_and_sha256(path: &Path) -> Result<(String, Vec<u8>), FileVerifyError> {
    let mut file = std::fs::File::open(path).map_err(FileVerifyError::Open)?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(FileVerifyError::Read)?;
    let actual = format!("{:x}", Sha256::digest(&bytes));
    Ok((actual, bytes))
}

/// Process-local cache of verified `(path -> (size, modified, sha256))` entries.
pub(crate) struct VerifiedFileCache {
    entries: Mutex<HashMap<PathBuf, VerifiedFileEntry>>,
}

impl VerifiedFileCache {
    pub(crate) fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn clear(&self) {
        if let Ok(mut cache) = self.entries.lock() {
            cache.clear();
        }
    }

    #[cfg(test)]
    pub(crate) fn lock(
        &self,
    ) -> std::sync::LockResult<std::sync::MutexGuard<'_, HashMap<PathBuf, VerifiedFileEntry>>> {
        self.entries.lock()
    }

    /// Verifies `path` against `expected_sha256`, reusing a cached digest when both
    /// file size and `modified` timestamp match.
    ///
    /// - Invokes `on_hash_compute` only when a cache miss requires hashing the file.
    /// - When `return_bytes` is `true` and a cache miss occurs, reads the file once and
    ///   returns `Ok((sha256, Some(bytes)))`; on cache hit returns `Ok((sha256, None))`.
    /// - Evicts any stale cache entry for `path` on SHA-256 mismatch.
    pub(crate) fn verify_file_sha256(
        &self,
        path: &Path,
        expected_sha256: &str,
        return_bytes: bool,
        on_hash_compute: impl FnOnce(),
    ) -> Result<(String, Option<Vec<u8>>), FileVerifyError> {
        let expected = expected_sha256.trim();
        let meta = std::fs::metadata(path).map_err(FileVerifyError::Stat)?;
        let cache_key = meta.modified().ok().map(|modified| (meta.len(), modified));

        if let Some((size, modified)) = cache_key {
            if let Ok(cache) = self.entries.lock() {
                if let Some(entry) = cache.get(path) {
                    if entry.size == size
                        && entry.modified == modified
                        && entry.sha256.eq_ignore_ascii_case(expected)
                    {
                        return Ok((entry.sha256.clone(), None));
                    }
                }
            }
        }

        on_hash_compute();

        let (actual_sha, bytes_opt) = if return_bytes {
            let (sha, bytes) = read_file_and_sha256(path)?;
            (sha, Some(bytes))
        } else {
            (sha256_file(path)?, None)
        };

        if !expected.eq_ignore_ascii_case(&actual_sha) {
            if let Ok(mut cache) = self.entries.lock() {
                cache.remove(path);
            }
            return Err(FileVerifyError::Mismatch {
                expected: expected.to_string(),
                actual: actual_sha,
            });
        }

        if let Some((size, modified)) = cache_key {
            if let Ok(mut cache) = self.entries.lock() {
                cache.insert(
                    path.to_path_buf(),
                    VerifiedFileEntry {
                        size,
                        modified,
                        sha256: actual_sha.clone(),
                    },
                );
            }
        }

        Ok((actual_sha, bytes_opt))
    }
}

/// Validates that `expected_sha256` is a non-empty 64-character hexadecimal SHA-256 digest.
pub fn validate_sha256_hex(expected_sha256: &str) -> Result<&str, String> {
    let trimmed = expected_sha256.trim();
    if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!(
            "Invalid expected SHA-256 digest: must be 64 hex characters (got {} chars)",
            trimmed.len()
        ));
    }
    Ok(trimmed)
}

/// Reads all bytes from `reader`, hashing incrementally with SHA-256, checking `cancel_flag`,
/// reporting progress via `on_progress`, and verifying against `expected_sha256`.
///
/// - When `dest_tmp` is `Some(path)`, writes bytes to `path` and removes `path` on cancel,
///   I/O error, or SHA-256 mismatch, returning `Ok(None)` on success.
/// - When `dest_tmp` is `None`, buffers bytes in memory and returns `Ok(Some(bytes))` only
///   after SHA-256 verification succeeds.
pub fn read_and_verify_sha256<R, F>(
    reader: &mut R,
    expected_sha256: &str,
    total_size: u64,
    cancel_flag: &AtomicBool,
    dest_tmp: Option<&Path>,
    mut on_progress: F,
) -> Result<Option<Vec<u8>>, String>
where
    R: Read + ?Sized,
    F: FnMut(u64, u64),
{
    let expected = validate_sha256_hex(expected_sha256)?;

    if cancel_flag.load(Ordering::Acquire) {
        return Err("__CANCELED__".to_string());
    }

    let mut hasher = Sha256::new();
    let mut done = 0u64;
    let mut buf = vec![0u8; 64 * 1024];
    let mut mem_buf = if dest_tmp.is_none() {
        let cap = usize::try_from(total_size)
            .unwrap_or(MAX_IN_MEMORY_PREALLOC_BYTES)
            .min(MAX_IN_MEMORY_PREALLOC_BYTES);
        Vec::with_capacity(cap)
    } else {
        Vec::new()
    };
    let mut file = match dest_tmp {
        Some(p) => Some(
            std::fs::File::create(p).map_err(|e| format!("Create {} failed: {e}", p.display()))?,
        ),
        None => None,
    };

    let mut last_emit = Instant::now();
    loop {
        if cancel_flag.load(Ordering::Acquire) {
            drop(file);
            if let Some(p) = dest_tmp {
                let _ = std::fs::remove_file(p);
            }
            return Err("__CANCELED__".to_string());
        }
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                hasher.update(&buf[..n]);
                if let Some(ref mut f) = file {
                    if let Err(e) = f.write_all(&buf[..n]) {
                        drop(file);
                        if let Some(p) = dest_tmp {
                            let _ = std::fs::remove_file(p);
                        }
                        return Err(format!("write failed: {e}"));
                    }
                } else {
                    mem_buf.extend_from_slice(&buf[..n]);
                }
                done += n as u64;
                if last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
                    on_progress(done, total_size);
                    last_emit = Instant::now();
                }
            }
            Err(e) => {
                drop(file);
                if let Some(p) = dest_tmp {
                    let _ = std::fs::remove_file(p);
                }
                return Err(format!("read failed: {e}"));
            }
        }
    }

    if let Some(ref mut f) = file {
        if let Err(e) = f.flush() {
            drop(file);
            if let Some(p) = dest_tmp {
                let _ = std::fs::remove_file(p);
            }
            return Err(format!("flush failed: {e}"));
        }
    }
    drop(file);

    let actual = format!("{:x}", hasher.finalize());
    if !actual.eq_ignore_ascii_case(expected) {
        if let Some(p) = dest_tmp {
            let _ = std::fs::remove_file(p);
        }
        return Err(format!(
            "SHA-256 verification failed (expected {expected}, got {actual})"
        ));
    }

    on_progress(done, total_size.max(done));

    if dest_tmp.is_none() {
        Ok(Some(mem_buf))
    } else {
        Ok(None)
    }
}

/// Downloads `url` and verifies its SHA-256 digest against `expected_sha256`.
///
/// Fails closed if `expected_sha256` is empty/malformed, if the download is canceled,
/// or if the SHA-256 digest does not match.
pub fn download_verified<F>(
    url: &str,
    expected_sha256: &str,
    expected_size: u64,
    user_agent: &str,
    cancel_flag: &AtomicBool,
    dest_tmp: Option<&Path>,
    on_progress: F,
) -> Result<Option<Vec<u8>>, String>
where
    F: FnMut(u64, u64),
{
    download_verified_with_bearer(
        url,
        expected_sha256,
        expected_size,
        user_agent,
        None,
        cancel_flag,
        dest_tmp,
        on_progress,
    )
}

/// Downloads `url` with an optional HTTP `Authorization: Bearer <token>` header
/// and verifies its SHA-256 digest against `expected_sha256`.
///
/// Fails closed if `expected_sha256` is empty/malformed, if the download is canceled,
/// or if the SHA-256 digest does not match. HTTP status errors preserve the numeric
/// status code (e.g. `HTTP 401` / `HTTP 403`) in the returned error string.
#[allow(clippy::too_many_arguments)]
pub fn download_verified_with_bearer<F>(
    url: &str,
    expected_sha256: &str,
    expected_size: u64,
    user_agent: &str,
    bearer_token: Option<&str>,
    cancel_flag: &AtomicBool,
    dest_tmp: Option<&Path>,
    on_progress: F,
) -> Result<Option<Vec<u8>>, String>
where
    F: FnMut(u64, u64),
{
    download_verified_with_bearer_and_read_timeout(
        url,
        expected_sha256,
        expected_size,
        user_agent,
        bearer_token,
        DEFAULT_DOWNLOAD_READ_TIMEOUT,
        cancel_flag,
        dest_tmp,
        on_progress,
    )
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn download_verified_with_read_timeout<F>(
    url: &str,
    expected_sha256: &str,
    expected_size: u64,
    user_agent: &str,
    read_timeout: Duration,
    cancel_flag: &AtomicBool,
    dest_tmp: Option<&Path>,
    on_progress: F,
) -> Result<Option<Vec<u8>>, String>
where
    F: FnMut(u64, u64),
{
    download_verified_with_bearer_and_read_timeout(
        url,
        expected_sha256,
        expected_size,
        user_agent,
        None,
        read_timeout,
        cancel_flag,
        dest_tmp,
        on_progress,
    )
}

#[allow(clippy::too_many_arguments)]
fn download_verified_with_bearer_and_read_timeout<F>(
    url: &str,
    expected_sha256: &str,
    expected_size: u64,
    user_agent: &str,
    bearer_token: Option<&str>,
    read_timeout: Duration,
    cancel_flag: &AtomicBool,
    dest_tmp: Option<&Path>,
    on_progress: F,
) -> Result<Option<Vec<u8>>, String>
where
    F: FnMut(u64, u64),
{
    let expected = validate_sha256_hex(expected_sha256)?;
    if cancel_flag.load(Ordering::Acquire) {
        return Err("__CANCELED__".to_string());
    }

    let agent = crate::http_client::HttpClient::builder()
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(read_timeout)
        .build();
    let mut req = agent.get(url).set("User-Agent", user_agent);
    if let Some(tok) = bearer_token.map(str::trim).filter(|t| !t.is_empty()) {
        req = req.set("Authorization", &format!("Bearer {tok}"));
    }
    let resp = req.call().map_err(|e| {
        let safe_url = crate::llm::redact_url_secrets(url);
        match e {
            crate::http_client::HttpError::Status(code, resp) => {
                format!(
                    "download failed ({safe_url}): HTTP {code} {}",
                    resp.status_text()
                )
            }
            other => format!(
                "download failed ({safe_url}): {}",
                crate::llm::redact_url_secrets(&other.to_string())
            ),
        }
    })?;
    let total = resp
        .header("Content-Length")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(expected_size);

    let mut reader = resp.into_reader();
    read_and_verify_sha256(
        &mut reader,
        expected,
        total,
        cancel_flag,
        dest_tmp,
        on_progress,
    )
}

/// Verifies a ZIP archive stream against `expected_sha256` on disk and extracts matching entries
/// into `dest_dir` only after the full archive digest matches.
#[cfg(test)]
pub(crate) fn verify_and_extract_zip_from_reader<R, F>(
    reader: &mut R,
    expected_sha256: &str,
    total_size: u64,
    cancel_flag: &AtomicBool,
    dest_dir: &Path,
    patterns: &[&str],
    on_progress: F,
) -> Result<(), String>
where
    R: Read + ?Sized,
    F: FnMut(u64, u64),
{
    std::fs::create_dir_all(dest_dir)
        .map_err(|e| format!("Create {} failed: {e}", dest_dir.display()))?;
    let tmp_guard = TempFileGuard::new(unique_zip_tmp_path(dest_dir));
    read_and_verify_sha256(
        reader,
        expected_sha256,
        total_size,
        cancel_flag,
        Some(tmp_guard.path()),
        on_progress,
    )?;
    crate::speech::extract_zip_filtered_from_path(
        tmp_guard.path(),
        dest_dir,
        patterns,
        Some(cancel_flag),
    )
}

/// Downloads a ZIP archive from `url` to a disk-backed temporary file, verifies its SHA-256 digest
/// against `expected_sha256`, and streams matching entries into `dest_dir` only after verification succeeds.
#[allow(clippy::too_many_arguments)]
pub fn download_and_extract_verified_zip<F>(
    url: &str,
    expected_sha256: &str,
    expected_size: u64,
    user_agent: &str,
    cancel_flag: &AtomicBool,
    dest_dir: &Path,
    patterns: &[&str],
    on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u64, u64),
{
    std::fs::create_dir_all(dest_dir)
        .map_err(|e| format!("Create {} failed: {e}", dest_dir.display()))?;
    let tmp_guard = TempFileGuard::new(unique_zip_tmp_path(dest_dir));
    download_verified(
        url,
        expected_sha256,
        expected_size,
        user_agent,
        cancel_flag,
        Some(tmp_guard.path()),
        on_progress,
    )?;
    crate::speech::extract_zip_filtered_from_path(
        tmp_guard.path(),
        dest_dir,
        patterns,
        Some(cancel_flag),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::time::{SystemTime, UNIX_EPOCH};

    use crate::test_http::{spawn_scripted_http_server, MockHttpResponse};

    fn sha256_hex(data: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(data);
        format!("{:x}", h.finalize())
    }

    fn temp_test_dir(prefix: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-{prefix}-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn rejects_empty_or_malformed_sha256_before_writing() {
        let dir = temp_test_dir("bad-sha");
        let tmp = dir.join("out.bin");
        let cancel = AtomicBool::new(false);

        for bad in ["", "   ", "abc123", &"g".repeat(64)] {
            let mut cur = Cursor::new(b"hello");
            let err = read_and_verify_sha256(&mut cur, bad, 5, &cancel, Some(&tmp), |_, _| {})
                .unwrap_err();
            assert!(err.contains("Invalid expected SHA-256"), "got: {err}");
            assert!(
                !tmp.exists(),
                "temp file must not be created for invalid hash"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_corrupted_bytes_and_cleans_up_temp_file() {
        let dir = temp_test_dir("corrupt-sha");
        let tmp = dir.join("payload.tmp");
        let cancel = AtomicBool::new(false);
        let expected = sha256_hex(b"expected-trusted-binary");

        let mut cur = Cursor::new(b"corrupted-tampered-bytes");
        let err = read_and_verify_sha256(&mut cur, &expected, 24, &cancel, Some(&tmp), |_, _| {})
            .unwrap_err();
        assert!(err.contains("SHA-256 verification failed"), "got: {err}");
        assert!(
            !tmp.exists(),
            "temp file must be deleted on SHA-256 mismatch"
        );

        let mut cur_mem = Cursor::new(b"corrupted-tampered-bytes");
        let err_mem = read_and_verify_sha256(&mut cur_mem, &expected, 24, &cancel, None, |_, _| {})
            .unwrap_err();
        assert!(
            err_mem.contains("SHA-256 verification failed"),
            "got: {err_mem}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn honors_cancel_flag_and_cleans_up_temp_file() {
        let dir = temp_test_dir("cancel-sha");
        let tmp = dir.join("payload.tmp");
        let cancel = AtomicBool::new(true);
        let expected = sha256_hex(b"payload");

        let mut cur = Cursor::new(b"payload");
        let err = read_and_verify_sha256(&mut cur, &expected, 7, &cancel, Some(&tmp), |_, _| {})
            .unwrap_err();
        assert_eq!(err, "__CANCELED__");
        assert!(!tmp.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn download_verified_http_roundtrip_accepts_match_and_rejects_mismatch() {
        let payload = b"verified-runtime-payload-bytes".to_vec();
        let good_sha = sha256_hex(&payload);
        let bad_sha = sha256_hex(b"different-bytes");

        let (base_url, handle) =
            spawn_scripted_http_server(vec![MockHttpResponse::binary(payload.clone()); 2]);

        let url = format!("{base_url}/runtime.zip");
        let cancel = AtomicBool::new(false);
        let dir = temp_test_dir("http-verify");
        let tmp = dir.join("download.tmp");

        let got = download_verified(
            &url,
            &good_sha,
            0,
            "syki-test/1.0",
            &cancel,
            None,
            |_, _| {},
        )
        .expect("matching SHA-256 should succeed")
        .expect("in-memory bytes should be returned");
        assert_eq!(got, payload);

        let err = download_verified(
            &url,
            &bad_sha,
            0,
            "syki-test/1.0",
            &cancel,
            Some(&tmp),
            |_, _| {},
        )
        .unwrap_err();
        assert!(err.contains("SHA-256 verification failed"), "got: {err}");
        assert!(
            !tmp.exists(),
            "mismatched download must not leave temp file"
        );

        let _ = handle.join();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn download_verified_with_bearer_sends_auth_header_rejects_mismatch_and_preserves_401() {
        let payload = b"bearer-protected-model-bytes".to_vec();
        let good_sha = sha256_hex(&payload);
        let bad_sha = sha256_hex(b"other-bytes");

        let (base_url, handle) = spawn_scripted_http_server(vec![
            MockHttpResponse::binary(payload.clone()),
            MockHttpResponse::binary(payload.clone()),
            MockHttpResponse::with_status("401 Unauthorized", Vec::new()),
        ]);

        let url = format!("{base_url}/model.gguf");
        let cancel = AtomicBool::new(false);
        let dir = temp_test_dir("bearer-verify");
        let ok_tmp = dir.join("ok.part");
        let bad_tmp = dir.join("bad.part");

        // 1. Matching digest with bearer token succeeds and writes temp file
        download_verified_with_bearer(
            &url,
            &good_sha,
            0,
            "syki-test/1.0",
            Some("hf_secret_test_token"),
            &cancel,
            Some(&ok_tmp),
            |_, _| {},
        )
        .expect("matching bearer download should succeed");
        assert_eq!(std::fs::read(&ok_tmp).unwrap(), payload);

        // 2. Mismatched digest fails and removes temp file
        let err = download_verified_with_bearer(
            &url,
            &bad_sha,
            0,
            "syki-test/1.0",
            Some("hf_secret_test_token"),
            &cancel,
            Some(&bad_tmp),
            |_, _| {},
        )
        .unwrap_err();
        assert!(err.contains("SHA-256 verification failed"), "got: {err}");
        assert!(
            !bad_tmp.exists(),
            "mismatched download must delete .part file"
        );

        // 3. 401 Unauthorized preserves HTTP 401 status detail
        let err_401 = download_verified_with_bearer(
            &url,
            &good_sha,
            0,
            "syki-test/1.0",
            None,
            &cancel,
            Some(&bad_tmp),
            |_, _| {},
        )
        .unwrap_err();
        assert!(
            err_401.contains("HTTP 401"),
            "expected HTTP 401 in error, got: {err_401}"
        );
        assert!(!bad_tmp.exists());

        let auths: Vec<Option<String>> = handle
            .join()
            .unwrap()
            .into_iter()
            .map(|req_str| {
                req_str
                    .lines()
                    .find(|l| l.to_ascii_lowercase().starts_with("authorization:"))
                    .map(|l| l.trim().to_string())
            })
            .collect();
        assert_eq!(
            auths[0].as_deref().map(|s| s.to_ascii_lowercase()),
            Some("authorization: bearer hf_secret_test_token".to_string())
        );
        assert_eq!(
            auths[1].as_deref().map(|s| s.to_ascii_lowercase()),
            Some("authorization: bearer hf_secret_test_token".to_string())
        );
        assert_eq!(auths[2], None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn download_and_extract_verified_zip_streams_to_disk_and_cleans_up_temp_files() {
        let zip_bytes = crate::test_support::make_stored_zip(&[
            ("bin/runtime.dll", b"disk-backed-runtime"),
            ("bin/ignored.txt", b"skip-me"),
        ]);
        let good_sha = sha256_hex(&zip_bytes);
        let bad_sha = sha256_hex(b"wrong-archive-bytes");

        let (base_url, handle) =
            spawn_scripted_http_server(vec![MockHttpResponse::binary(zip_bytes.clone()); 2]);
        let url = format!("{base_url}/archive.zip");
        let cancel = AtomicBool::new(false);

        // 1. Valid archive extracts matched entry and leaves no .tmp files behind
        let ok_dir = temp_test_dir("zip-disk-ok");
        download_and_extract_verified_zip(
            &url,
            &good_sha,
            zip_bytes.len() as u64,
            "syki-test/1.0",
            &cancel,
            &ok_dir,
            &["*.dll"],
            |_, _| {},
        )
        .expect("verified zip download should succeed");
        assert_eq!(
            std::fs::read(ok_dir.join("runtime.dll")).unwrap(),
            b"disk-backed-runtime"
        );
        assert!(!ok_dir.join("ignored.txt").exists());
        let leftover_ok: Vec<_> = std::fs::read_dir(&ok_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(
            leftover_ok.is_empty(),
            "expected no .tmp files after zip extraction, found: {leftover_ok:?}"
        );

        // 2. SHA-256 mismatch extracts nothing and deletes .tmp file
        let bad_dir = temp_test_dir("zip-disk-bad");
        let err = download_and_extract_verified_zip(
            &url,
            &bad_sha,
            zip_bytes.len() as u64,
            "syki-test/1.0",
            &cancel,
            &bad_dir,
            &["*.dll"],
            |_, _| {},
        )
        .unwrap_err();
        assert!(err.contains("SHA-256 verification failed"), "got: {err}");
        assert!(!bad_dir.join("runtime.dll").exists());
        let leftover_bad: Vec<_> = std::fs::read_dir(&bad_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(
            leftover_bad.is_empty(),
            "expected no .tmp files after SHA-256 mismatch, found: {leftover_bad:?}"
        );

        let _ = handle.join();
        let _ = std::fs::remove_dir_all(&ok_dir);
        let _ = std::fs::remove_dir_all(&bad_dir);
    }

    #[test]
    fn verified_file_cache_hits_invalidates_on_mtime_and_evicts_on_mismatch() {
        let dir = temp_test_dir("file-cache");
        let file_path = dir.join("artifact.bin");
        let payload = b"verified-file-cache-payload-0123456789";
        let expected = sha256_hex(payload);
        std::fs::write(&file_path, payload).unwrap();

        let cache = VerifiedFileCache::new();
        let mut computes = 0usize;

        // 1. Cold verify computes hash and optionally returns bytes
        let (sha1, bytes1) = cache
            .verify_file_sha256(&file_path, &expected, true, || computes += 1)
            .unwrap();
        assert_eq!(sha1, expected);
        assert_eq!(bytes1.as_deref(), Some(payload.as_slice()));
        assert_eq!(computes, 1);

        // 2. Warm verify hits cache without re-hashing
        let (sha2, bytes2) = cache
            .verify_file_sha256(&file_path, &expected, true, || computes += 1)
            .unwrap();
        assert_eq!(sha2, expected);
        assert!(bytes2.is_none());
        assert_eq!(computes, 1);

        // 3. Modified timestamp invalidates cache and triggers re-hash
        let orig_mtime = std::fs::metadata(&file_path).unwrap().modified().unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&file_path)
            .unwrap()
            .set_modified(orig_mtime + Duration::from_secs(10))
            .unwrap();
        let (sha3, bytes3) = cache
            .verify_file_sha256(&file_path, &expected, false, || computes += 1)
            .unwrap();
        assert_eq!(sha3, expected);
        assert!(bytes3.is_none());
        assert_eq!(computes, 2);

        // 4. Mismatch evicts entry from cache
        let wrong = sha256_hex(b"different-expected-payload");
        let err = cache
            .verify_file_sha256(&file_path, &wrong, false, || computes += 1)
            .unwrap_err();
        assert!(matches!(err, FileVerifyError::Mismatch { .. }));
        assert_eq!(computes, 3);
        assert!(
            !cache.lock().unwrap().contains_key(&file_path),
            "mismatch must evict cached entry"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn download_verified_times_out_on_midstream_stall_and_deletes_partial_tmp() {
        let dir = temp_test_dir("midstream-stall");
        let tmp = dir.join("partial.tmp");
        let cancel = AtomicBool::new(false);
        let expected = sha256_hex(b"never-completed-payload");

        let server = crate::test_http::StallingHttpServer::mid_stream(4096, b"partial-bytes");
        let err = download_verified_with_read_timeout(
            &format!("{}/model.bin", server.base_url()),
            &expected,
            4096,
            "syki-test/1.0",
            Duration::from_millis(400),
            &cancel,
            Some(&tmp),
            |_, _| {},
        )
        .unwrap_err();
        drop(server);

        assert!(
            err.starts_with("read failed:"),
            "expected read failure on mid-stream stall, got: {err}"
        );
        assert!(
            !tmp.exists(),
            "partial temp file must be deleted on mid-stream timeout"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
