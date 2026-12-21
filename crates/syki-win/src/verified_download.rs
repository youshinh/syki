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
const PARALLEL_DOWNLOAD_MIN_BYTES: u64 = 16 * 1024 * 1024;
const PARALLEL_DOWNLOAD_CHUNK_BYTES: u64 = 8 * 1024 * 1024;
const PARALLEL_DOWNLOAD_WORKERS: usize = 8;
const PARALLEL_WRITE_FLUSH_BYTES: usize = 256 * 1024;
const PARALLEL_CHUNK_MAX_RETRIES: usize = 3;

pub(crate) use syki_core::speech::temp_file::TempFileGuard;
pub use syki_core::speech::validation::validate_sha256_hex;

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

fn format_download_http_error(url: &str, err: crate::http_client::HttpError) -> String {
    let safe_url = crate::llm::redact_url_secrets(url);
    match err {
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
}

fn parse_content_range_total(header: &str) -> Option<u64> {
    let trimmed = header.trim();
    let (_, total_part) = trimmed.split_once('/')?;
    let total_str = total_part.trim();
    if total_str == "*" || total_str.is_empty() {
        return None;
    }
    total_str.parse::<u64>().ok().filter(|&n| n > 0)
}

fn build_download_agent(read_timeout: Duration) -> crate::http_client::HttpClient {
    crate::http_client::HttpClient::builder()
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(read_timeout)
        .build()
}

fn apply_auth_header<'a>(
    mut req: crate::http_client::HttpRequest<'a>,
    bearer_token: Option<&str>,
) -> crate::http_client::HttpRequest<'a> {
    if let Some(tok) = bearer_token.map(str::trim).filter(|t| !t.is_empty()) {
        req = req.set("Authorization", &format!("Bearer {tok}"));
    }
    req
}

enum RangeDownloadAttempt {
    Done(Result<Option<Vec<u8>>, String>),
    FallbackResponse(crate::http_client::HttpResponse),
    FallbackRequest,
}

#[allow(clippy::too_many_arguments)]
fn try_download_verified_parallel_range<F>(
    agent: &crate::http_client::HttpClient,
    url: &str,
    expected: &str,
    expected_size: u64,
    user_agent: &str,
    bearer_token: Option<&str>,
    cancel_flag: &AtomicBool,
    dest_tmp: &Path,
    min_bytes: u64,
    chunk_bytes: u64,
    workers: usize,
    on_progress: &mut F,
) -> RangeDownloadAttempt
where
    F: FnMut(u64, u64),
{
    if expected_size < min_bytes || chunk_bytes == 0 || workers <= 1 {
        return RangeDownloadAttempt::FallbackRequest;
    }
    if cancel_flag.load(Ordering::Acquire) {
        return RangeDownloadAttempt::Done(Err("__CANCELED__".to_string()));
    }

    let probe_req = apply_auth_header(
        agent
            .get(url)
            .set("User-Agent", user_agent)
            .set("Range", "bytes=0-0"),
        bearer_token,
    );
    let probe_resp = match probe_req.call() {
        Ok(resp) => resp,
        Err(crate::http_client::HttpError::Status(code, resp)) => {
            if code == 416 {
                return RangeDownloadAttempt::FallbackRequest;
            }
            return RangeDownloadAttempt::Done(Err(format_download_http_error(
                url,
                crate::http_client::HttpError::Status(code, resp),
            )));
        }
        Err(_) => return RangeDownloadAttempt::FallbackRequest,
    };

    if probe_resp.status() != 206 {
        return RangeDownloadAttempt::FallbackResponse(probe_resp);
    }
    let Some(total_size) = probe_resp
        .header("Content-Range")
        .and_then(parse_content_range_total)
    else {
        return RangeDownloadAttempt::FallbackRequest;
    };
    if expected_size > 0 && total_size != expected_size {
        return RangeDownloadAttempt::FallbackRequest;
    }
    drop(probe_resp);

    if let Some(parent) = dest_tmp.parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            return RangeDownloadAttempt::Done(Err(format!(
                "Create {} failed: {e}",
                parent.display()
            )));
        }
    }

    let mut tmp_guard = TempFileGuard::new(dest_tmp.to_path_buf());
    let file = match std::fs::File::create(dest_tmp) {
        Ok(f) => f,
        Err(e) => {
            return RangeDownloadAttempt::Done(Err(format!("Create temp file failed: {e}")));
        }
    };
    if let Err(e) = file.set_len(total_size) {
        return RangeDownloadAttempt::Done(Err(format!("Allocate temp file failed: {e}")));
    }

    let mut ranges = Vec::new();
    let mut offset = 0u64;
    while offset < total_size {
        let end = offset
            .saturating_add(chunk_bytes.saturating_sub(1))
            .min(total_size - 1);
        ranges.push((offset, end));
        offset = end.saturating_add(1);
    }

    let worker_count = workers.min(ranges.len()).max(1);
    let next_idx = Mutex::new(0usize);
    let file_lock = Mutex::new(file);
    let downloaded = AtomicU64::new(0);
    let abort_flag = AtomicBool::new(false);
    let workers_done = AtomicBool::new(false);
    let first_err: Mutex<Option<String>> = Mutex::new(None);

    std::thread::scope(|scope| {
        let mut handles = Vec::with_capacity(worker_count);
        for _ in 0..worker_count {
            let h = scope.spawn(|| {
                let mut read_buf = vec![0u8; FILE_HASH_CHUNK_BYTES];
                let mut write_buf = Vec::with_capacity(PARALLEL_WRITE_FLUSH_BYTES);
                loop {
                    if cancel_flag.load(Ordering::Acquire) {
                        abort_flag.store(true, Ordering::Release);
                        let mut slot = first_err.lock().unwrap_or_else(|e| e.into_inner());
                        if slot.is_none() {
                            *slot = Some("__CANCELED__".to_string());
                        }
                        break;
                    }
                    if abort_flag.load(Ordering::Acquire) {
                        break;
                    }
                    let (start, end) = {
                        let mut idx = next_idx.lock().unwrap_or_else(|e| e.into_inner());
                        if *idx >= ranges.len() {
                            break;
                        }
                        let r = ranges[*idx];
                        *idx += 1;
                        r
                    };
                    let expected_chunk_len = end - start + 1;
                    let mut attempt = 0usize;
                    let mut chunk_ok = false;
                    let mut last_err = String::new();

                    while attempt < PARALLEL_CHUNK_MAX_RETRIES {
                        attempt += 1;
                        if cancel_flag.load(Ordering::Acquire) {
                            last_err = "__CANCELED__".to_string();
                            break;
                        }
                        if abort_flag.load(Ordering::Acquire) {
                            return;
                        }
                        let range_hdr = format!("bytes={start}-{end}");
                        let req = apply_auth_header(
                            agent
                                .get(url)
                                .set("User-Agent", user_agent)
                                .set("Range", &range_hdr),
                            bearer_token,
                        );
                        let resp = match req.call() {
                            Ok(r) => r,
                            Err(crate::http_client::HttpError::Status(code, r))
                                if matches!(code, 401 | 403 | 404) =>
                            {
                                last_err = format_download_http_error(
                                    url,
                                    crate::http_client::HttpError::Status(code, r),
                                );
                                break;
                            }
                            Err(e) => {
                                last_err = format_download_http_error(url, e);
                                if attempt < PARALLEL_CHUNK_MAX_RETRIES {
                                    std::thread::sleep(Duration::from_millis(
                                        200 * (attempt as u64),
                                    ));
                                }
                                continue;
                            }
                        };
                        if resp.status() != 206 {
                            last_err = format!(
                                "download failed: expected HTTP 206 for {range_hdr}, got {}",
                                resp.status()
                            );
                            if attempt < PARALLEL_CHUNK_MAX_RETRIES {
                                std::thread::sleep(Duration::from_millis(200 * (attempt as u64)));
                            }
                            continue;
                        }

                        let mut reader = resp.into_reader();
                        let mut written = 0u64;
                        let mut reported = 0u64;
                        let mut write_pos = start;
                        write_buf.clear();
                        let mut read_err: Option<String> = None;

                        loop {
                            if cancel_flag.load(Ordering::Acquire) {
                                read_err = Some("__CANCELED__".to_string());
                                break;
                            }
                            if abort_flag.load(Ordering::Acquire) {
                                return;
                            }
                            match reader.read(&mut read_buf) {
                                Ok(0) => break,
                                Ok(n) => {
                                    let take =
                                        (n as u64).min(expected_chunk_len.saturating_sub(written))
                                            as usize;
                                    if take == 0 {
                                        read_err = Some(format!(
                                            "read failed: range {range_hdr} exceeded expected length"
                                        ));
                                        break;
                                    }
                                    write_buf.extend_from_slice(&read_buf[..take]);
                                    written += take as u64;
                                    if write_buf.len() >= PARALLEL_WRITE_FLUSH_BYTES {
                                        if let Err(e) = write_at_locked(
                                            &file_lock,
                                            write_pos,
                                            &write_buf,
                                        ) {
                                            read_err = Some(format!("write failed: {e}"));
                                            break;
                                        }
                                        write_pos += write_buf.len() as u64;
                                        write_buf.clear();
                                    }
                                    downloaded
                                        .fetch_add(take as u64, Ordering::Relaxed);
                                    reported += take as u64;
                                }
                                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                                Err(e) => {
                                    read_err = Some(format!("read failed: {e}"));
                                    break;
                                }
                            }
                        }

                        if read_err.is_none() && !write_buf.is_empty() {
                            if let Err(e) = write_at_locked(&file_lock, write_pos, &write_buf) {
                                read_err = Some(format!("write failed: {e}"));
                            }
                            write_buf.clear();
                        }

                        if read_err.is_none() && written == expected_chunk_len {
                            chunk_ok = true;
                            break;
                        }

                        // Roll back bytes counted for this failed attempt before retrying.
                        if reported > 0 {
                            let _ = downloaded.try_update(
                                Ordering::Relaxed,
                                Ordering::Relaxed,
                                |cur| Some(cur.saturating_sub(reported)),
                            );
                        }
                        if let Some(err) = read_err {
                            last_err = err;
                        } else {
                            last_err = format!(
                                "read failed: incomplete range {range_hdr} ({written}/{expected_chunk_len})"
                            );
                        }
                        if last_err == "__CANCELED__" {
                            break;
                        }
                        if attempt < PARALLEL_CHUNK_MAX_RETRIES {
                            std::thread::sleep(Duration::from_millis(200 * (attempt as u64)));
                        }
                    }

                    if !chunk_ok {
                        abort_flag.store(true, Ordering::Release);
                        let mut slot = first_err.lock().unwrap_or_else(|e| e.into_inner());
                        if slot.is_none() {
                            *slot = Some(last_err);
                        }
                        break;
                    }
                }
            });
            handles.push(h);
        }

        let mut last_emit = Instant::now();
        while handles.iter().any(|h| !h.is_finished()) {
            std::thread::sleep(Duration::from_millis(40));
            if last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
                let done_now = downloaded.load(Ordering::Relaxed).min(total_size);
                on_progress(done_now, total_size);
                last_emit = Instant::now();
            }
        }
        workers_done.store(true, Ordering::Release);
        for h in handles {
            let _ = h.join();
        }
    });
    let _ = workers_done.load(Ordering::Acquire);

    if let Some(err) = first_err.into_inner().unwrap_or_else(|e| e.into_inner()) {
        return RangeDownloadAttempt::Done(Err(err));
    }
    if cancel_flag.load(Ordering::Acquire) {
        return RangeDownloadAttempt::Done(Err("__CANCELED__".to_string()));
    }

    let file = file_lock.into_inner().unwrap_or_else(|e| e.into_inner());
    if let Err(e) = file.sync_data() {
        return RangeDownloadAttempt::Done(Err(format!("Flush temp file failed: {e}")));
    }
    drop(file);

    let actual = match sha256_file(dest_tmp) {
        Ok(h) => h,
        Err(FileVerifyError::Stat(e))
        | Err(FileVerifyError::Open(e))
        | Err(FileVerifyError::Read(e)) => {
            return RangeDownloadAttempt::Done(Err(format!(
                "SHA-256 verification read failed: {e}"
            )));
        }
        Err(FileVerifyError::Mismatch { expected, actual }) => {
            return RangeDownloadAttempt::Done(Err(format!(
                "SHA-256 mismatch (expected {expected}, got {actual})"
            )));
        }
    };
    if actual != expected {
        return RangeDownloadAttempt::Done(Err(format!(
            "SHA-256 mismatch (expected {expected}, got {actual})"
        )));
    }

    on_progress(total_size, total_size);
    tmp_guard.disarm();
    RangeDownloadAttempt::Done(Ok(None))
}

fn write_at_locked(
    file_lock: &Mutex<std::fs::File>,
    offset: u64,
    data: &[u8],
) -> std::io::Result<()> {
    use std::io::Seek;
    let mut file = file_lock.lock().unwrap_or_else(|e| e.into_inner());
    file.seek(std::io::SeekFrom::Start(offset))?;
    file.write_all(data)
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
    mut on_progress: F,
) -> Result<Option<Vec<u8>>, String>
where
    F: FnMut(u64, u64),
{
    let expected = validate_sha256_hex(expected_sha256)?;
    if cancel_flag.load(Ordering::Acquire) {
        return Err("__CANCELED__".to_string());
    }

    let agent = build_download_agent(read_timeout);
    let fallback_resp = if let Some(tmp_path) = dest_tmp {
        match try_download_verified_parallel_range(
            &agent,
            url,
            expected,
            expected_size,
            user_agent,
            bearer_token,
            cancel_flag,
            tmp_path,
            PARALLEL_DOWNLOAD_MIN_BYTES,
            PARALLEL_DOWNLOAD_CHUNK_BYTES,
            PARALLEL_DOWNLOAD_WORKERS,
            &mut on_progress,
        ) {
            RangeDownloadAttempt::Done(res) => return res,
            RangeDownloadAttempt::FallbackResponse(resp) => Some(resp),
            RangeDownloadAttempt::FallbackRequest => None,
        }
    } else {
        None
    };

    let resp = match fallback_resp {
        Some(r) => r,
        None => {
            let req = apply_auth_header(agent.get(url).set("User-Agent", user_agent), bearer_token);
            req.call().map_err(|e| format_download_http_error(url, e))?
        }
    };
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

    #[test]
    fn parse_content_range_total_extracts_valid_total_size() {
        assert_eq!(
            parse_content_range_total("bytes 0-0/1285207712"),
            Some(1_285_207_712)
        );
        assert_eq!(parse_content_range_total("bytes 0-99/100"), Some(100));
        assert_eq!(parse_content_range_total("bytes 0-0/*"), None);
        assert_eq!(parse_content_range_total("bytes 0-0/0"), None);
        assert_eq!(parse_content_range_total("invalid"), None);
    }

    #[test]
    fn parallel_range_download_reassembles_verifies_sha256_and_rejects_mismatch() {
        let dir = temp_test_dir("parallel-range");
        let tmp = dir.join("model.gguf.part");
        let cancel = AtomicBool::new(false);
        let payload: Vec<u8> = (0..(128 * 1024usize))
            .map(|i| ((i * 31 + 17) & 0xff) as u8)
            .collect();
        let expected = sha256_hex(&payload);
        let payload_clone = payload.clone();

        let server = crate::test_http::MockHttpServer::with_handler(18, move |_idx, req| {
            if let Some(r) = req.header("range") {
                if let Some(spec) = r.strip_prefix("bytes=") {
                    if let Some((s, e)) = spec.split_once('-') {
                        let start: usize = s.parse().unwrap();
                        let end: usize = e.parse::<usize>().unwrap().min(payload_clone.len() - 1);
                        let slice = payload_clone[start..=end].to_vec();
                        return MockHttpResponse::with_status("206 Partial Content", slice)
                            .with_header(
                                "Content-Range",
                                format!("bytes {start}-{end}/{}", payload_clone.len()),
                            );
                    }
                }
            }
            MockHttpResponse::binary(payload_clone.clone())
        });

        let agent = build_download_agent(Duration::from_secs(10));
        let mut last_progress = (0u64, 0u64);
        let mut cb = |d, t| last_progress = (d, t);
        let ok = match try_download_verified_parallel_range(
            &agent,
            &format!("{}/model.gguf", server.base_url()),
            &expected,
            payload.len() as u64,
            "syki-test/1.0",
            None,
            &cancel,
            &tmp,
            1024,
            16 * 1024,
            4,
            &mut cb,
        ) {
            RangeDownloadAttempt::Done(res) => res.expect("parallel range download should succeed"),
            _ => panic!("parallel range should activate"),
        };
        assert!(ok.is_none());
        assert_eq!(std::fs::read(&tmp).unwrap(), payload);
        assert_eq!(last_progress, (payload.len() as u64, payload.len() as u64));

        // Mismatch must fail closed and delete tmp file.
        let bad_tmp = dir.join("bad.gguf.part");
        let bad_expected = sha256_hex(b"wrong-digest");
        let mut cb2 = |_, _| {};
        let err = match try_download_verified_parallel_range(
            &agent,
            &format!("{}/model.gguf", server.base_url()),
            &bad_expected,
            payload.len() as u64,
            "syki-test/1.0",
            None,
            &cancel,
            &bad_tmp,
            1024,
            16 * 1024,
            4,
            &mut cb2,
        ) {
            RangeDownloadAttempt::Done(res) => res.unwrap_err(),
            _ => panic!("parallel range should activate"),
        };
        assert!(err.contains("SHA-256 mismatch"), "got: {err}");
        assert!(!bad_tmp.exists(), "tmp file must be removed on mismatch");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
