//! Shared SHA-256 verified downloader and archive extractor for managed native runtimes
//! and security-critical metadata files.
//!
//! All callers must supply a non-empty 64-character hexadecimal SHA-256 digest.
//! Archives are never extracted and temporary files are never returned/retained unless
//! the full downloaded stream matches the pinned digest.

use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

const MAX_IN_MEMORY_PREALLOC_BYTES: usize = 64 * 1024 * 1024;
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(120);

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
    let expected = validate_sha256_hex(expected_sha256)?;
    if cancel_flag.load(Ordering::Acquire) {
        return Err("__CANCELED__".to_string());
    }

    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(15)))
        .timeout_per_read(Some(Duration::from_secs(60)))
        .http_status_as_error(false)
        .build()
        .into();
    let mut req = agent.get(url).header("User-Agent", user_agent);
    if let Some(tok) = bearer_token.map(str::trim).filter(|t| !t.is_empty()) {
        req = req.header("Authorization", &format!("Bearer {tok}"));
    }
    let resp = req
        .call()
        .map_err(|e| format!("download failed ({url}): {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!(
            "download failed ({url}): HTTP {} {}",
            status.as_u16(),
            status.canonical_reason().unwrap_or("")
        ));
    }
    let total = resp
        .headers()
        .get("Content-Length")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(expected_size);

    let mut reader = resp.into_body().into_reader();
    read_and_verify_sha256(
        &mut reader,
        expected,
        total,
        cancel_flag,
        dest_tmp,
        on_progress,
    )
}

/// Verifies a ZIP archive stream against `expected_sha256` and extracts matching entries
/// into `dest_dir` only after the full archive digest matches.
pub fn verify_and_extract_zip_from_reader<R, F>(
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
    let zip_bytes = read_and_verify_sha256(
        reader,
        expected_sha256,
        total_size,
        cancel_flag,
        None,
        on_progress,
    )?
    .ok_or_else(|| "Verified archive bytes missing".to_string())?;
    crate::speech::extract_zip_filtered(&zip_bytes, dest_dir, patterns)
}

/// Downloads a ZIP archive from `url`, verifies its SHA-256 digest against `expected_sha256`,
/// and extracts matching entries into `dest_dir` only after verification succeeds.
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
    let zip_bytes = download_verified(
        url,
        expected_sha256,
        expected_size,
        user_agent,
        cancel_flag,
        None,
        on_progress,
    )?
    .ok_or_else(|| "Verified archive bytes missing".to_string())?;
    crate::speech::extract_zip_filtered(&zip_bytes, dest_dir, patterns)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::net::TcpListener;
    use std::time::{SystemTime, UNIX_EPOCH};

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

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server_payload = payload.clone();
        let handle = std::thread::spawn(move || {
            for _ in 0..2 {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut req_buf = [0u8; 1024];
                    let _ = stream.read(&mut req_buf);
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        server_payload.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(&server_payload);
                    let _ = stream.flush();
                }
            }
        });

        let url = format!("http://127.0.0.1:{port}/runtime.zip");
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

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server_payload = payload.clone();
        let handle = std::thread::spawn(move || {
            let mut captured_auths = Vec::new();
            for i in 0..3 {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut req_buf = [0u8; 2048];
                    let n = stream.read(&mut req_buf).unwrap_or(0);
                    let req_str = String::from_utf8_lossy(&req_buf[..n]).to_string();
                    let auth_line = req_str
                        .lines()
                        .find(|l| l.to_ascii_lowercase().starts_with("authorization:"))
                        .map(|l| l.trim().to_string());
                    captured_auths.push(auth_line);

                    if i == 2 {
                        let resp =
                            "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = stream.write_all(resp.as_bytes());
                    } else {
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            server_payload.len()
                        );
                        let _ = stream.write_all(header.as_bytes());
                        let _ = stream.write_all(&server_payload);
                    }
                    let _ = stream.flush();
                }
            }
            captured_auths
        });

        let url = format!("http://127.0.0.1:{port}/model.gguf");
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

        let auths = handle.join().unwrap();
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
}
