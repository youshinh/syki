//! Hardened `/usr/bin/curl` POST transport helpers shared by `speech_mac` and `llm_mac`.
//!
//! Enforces:
//! - Header control-character validation and `-K -` / `--config -` stdin header passing
//!   so API keys never appear in process `argv`.
//! - Private owner-only (`0o700` dir / `0o600` file, symlink-rejecting) temporary
//!   request body files cleaned up via `syki_core::speech::temp_file::TempFileGuard`.
//! - Strict `--proto` / `--proto-redir` / `--max-redirs 0` / `--connect-timeout` flags.
//! - Stderr secret redaction (URL userinfo/query params, auth headers, and raw API keys).

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use syki_core::speech::temp_file::TempFileGuard;
use syki_core::speech::voice_cache::{ensure_private_speech_tmp_dir, write_private_temp_file};
use syki_core::voice_error::{redact_secrets, redact_url_secrets};

/// Formats a single `header = "Name: Value"\n` line for `curl --config -`,
/// rejecting empty names, `:` in header names, or control characters in name/value.
pub fn format_curl_config_header(name: &str, value: &str) -> Result<String, String> {
    if name.is_empty()
        || name.chars().any(|c| c.is_control() || c == ':')
        || value.chars().any(char::is_control)
    {
        return Err("HTTP header contains invalid control characters".to_string());
    }
    let escape = |s: &str| {
        let mut out = String::with_capacity(s.len());
        for ch in s.chars() {
            match ch {
                '\\' => out.push_str("\\\\"),
                '"' => out.push_str("\\\""),
                _ => out.push(ch),
            }
        }
        out
    };
    Ok(format!(
        "header = \"{}: {}\"\n",
        escape(name),
        escape(value)
    ))
}

/// Formats a slice of `(name, value)` HTTP headers for `curl --config -`.
pub fn build_curl_config(headers: &[(String, String)]) -> Result<String, String> {
    let mut cfg = String::new();
    for (name, value) in headers {
        cfg.push_str(&format_curl_config_header(name, value)?);
    }
    Ok(cfg)
}

/// Builds hardened `/usr/bin/curl` POST arguments reading headers from stdin (`--config -`)
/// and the request body from a private temporary file (`--data-binary @<path>`).
pub fn build_post_curl_args(
    body_path: &Path,
    url: &str,
    allow_http: bool,
    max_time_secs: u64,
) -> Vec<String> {
    let proto_val = if allow_http { "=http,https" } else { "=https" };
    let connect_timeout = max_time_secs.clamp(1, 20);
    vec![
        "-sS".to_string(),
        "--proto".to_string(),
        proto_val.to_string(),
        "--proto-redir".to_string(),
        proto_val.to_string(),
        "--max-redirs".to_string(),
        "0".to_string(),
        "--connect-timeout".to_string(),
        connect_timeout.to_string(),
        "--max-time".to_string(),
        max_time_secs.to_string(),
        "-X".to_string(),
        "POST".to_string(),
        "--config".to_string(),
        "-".to_string(),
        "--data-binary".to_string(),
        format!("@{}", body_path.to_string_lossy()),
        url.to_string(),
    ]
}

/// Writes `body` into a private owner-only (`0o700` dir / `0o600` file) JSON file under
/// `data_dir` and returns an armed [`TempFileGuard`] that removes it on drop.
pub fn write_private_request_body(
    data_dir: &Path,
    prefix: &str,
    body: &[u8],
) -> Result<TempFileGuard, String> {
    let tmp_dir = ensure_private_speech_tmp_dir(data_dir)?;
    write_private_temp_file(&tmp_dir, prefix, "json", body)
}

/// Redacts credential-bearing HTTP header lines (`x-goog-api-key`, `x-api-key`,
/// `authorization`, and `bearer`) from curl error output.
pub fn redact_header_secret_lines(msg: &str) -> String {
    let mut out = String::with_capacity(msg.len());
    for (idx, line) in msg.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        let lower = line.to_ascii_lowercase();
        let redacted = if let Some(pos) = lower.find("x-goog-api-key:") {
            let prefix_end = pos + "x-goog-api-key:".len();
            format!("{} [REDACTED]", &line[..prefix_end])
        } else if let Some(pos) = lower.find("x-api-key:") {
            let prefix_end = pos + "x-api-key:".len();
            format!("{} [REDACTED]", &line[..prefix_end])
        } else if let Some(pos) = lower.find("authorization:") {
            let prefix_end = pos + "authorization:".len();
            format!("{} [REDACTED]", &line[..prefix_end])
        } else if let Some(pos) = lower.find("bearer ") {
            let prefix_end = pos + "bearer ".len();
            format!("{}[REDACTED]", &line[..prefix_end])
        } else {
            line.to_string()
        };
        out.push_str(&redacted);
    }
    out
}

/// Redacts URL credentials, auth header lines, explicit `secrets`, and known API key patterns.
pub fn redact_curl_error(msg: &str, secrets: &[&str]) -> String {
    let mut out = redact_url_secrets(msg);
    out = redact_header_secret_lines(&out);
    for secret in secrets {
        if !secret.is_empty() {
            out = out.replace(secret, "[REDACTED]");
        }
    }
    redact_secrets(&out)
}

/// Executes a hardened, cancellable `/usr/bin/curl` POST request using stdin headers
/// and a private temporary request body file removed on drop.
#[allow(clippy::too_many_arguments)]
pub fn execute_curl_post_cancellable(
    data_dir: &Path,
    body_prefix: &str,
    url: &str,
    headers: &[(String, String)],
    body_bytes: &[u8],
    allow_http: bool,
    max_time_secs: u64,
    cancel: &AtomicBool,
    secrets: &[&str],
) -> Result<String, String> {
    if url.is_empty() || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("無効な URL です。".to_string());
    }
    let config_lines = build_curl_config(headers)?;
    let body_guard = write_private_request_body(data_dir, body_prefix, body_bytes)?;
    let curl_args = build_post_curl_args(body_guard.path(), url, allow_http, max_time_secs);

    let mut child = Command::new("/usr/bin/curl")
        .args(&curl_args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("curl 起動失敗: {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(config_lines.as_bytes());
    }

    let stdout_handle = child.stdout.take().map(|mut out| {
        std::thread::spawn(move || {
            let mut buf = String::new();
            let _ = out.read_to_string(&mut buf);
            buf
        })
    });
    let stderr_handle = child.stderr.take().map(|mut err| {
        std::thread::spawn(move || {
            let mut buf = String::new();
            let _ = err.read_to_string(&mut buf);
            buf
        })
    });

    loop {
        if cancel.load(Ordering::Acquire) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("キャンセルしました".to_string());
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                let out_txt = stdout_handle
                    .and_then(|h| h.join().ok())
                    .unwrap_or_default();
                let err_txt = stderr_handle
                    .and_then(|h| h.join().ok())
                    .unwrap_or_default();
                if !status.success() {
                    let detail = if err_txt.trim().is_empty() {
                        out_txt.trim()
                    } else {
                        err_txt.trim()
                    };
                    let redacted = redact_curl_error(detail, secrets);
                    let preview: String = redacted.chars().take(240).collect();
                    return Err(format!("LLM 通信失敗 ({status}): {preview}"));
                }
                return Ok(out_txt);
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(60)),
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("LLM 待機エラー: {e}"));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_curl_config_header_escapes_and_rejects_control_chars() {
        let line = format_curl_config_header("x-api-key", r#"sec"ret\val"#).unwrap();
        assert_eq!(line, "header = \"x-api-key: sec\\\"ret\\\\val\"\n");
        assert!(format_curl_config_header("", "val").is_err());
        assert!(format_curl_config_header("bad:name", "val").is_err());
        assert!(format_curl_config_header("X-Test", "bad\nurl = file:///etc/passwd").is_err());
        assert!(format_curl_config_header("X-Test", "bad\rval").is_err());
        assert!(format_curl_config_header("X-Test", "bad\0val").is_err());
    }

    #[test]
    fn build_post_curl_args_locks_protocols_redirects_and_timeouts() {
        let https_args = build_post_curl_args(
            Path::new("/tmp/req.json"),
            "https://api.openai.com/v1/chat/completions",
            false,
            120,
        );
        assert!(https_args.windows(2).any(|w| w == ["--proto", "=https"]));
        assert!(https_args
            .windows(2)
            .any(|w| w == ["--proto-redir", "=https"]));
        assert!(https_args.windows(2).any(|w| w == ["--max-redirs", "0"]));
        assert!(https_args
            .windows(2)
            .any(|w| w == ["--connect-timeout", "20"]));
        assert!(https_args.windows(2).any(|w| w == ["--config", "-"]));

        let http_args = build_post_curl_args(
            Path::new("/tmp/req.json"),
            "http://127.0.0.1:11434/api/chat",
            true,
            10,
        );
        assert!(http_args
            .windows(2)
            .any(|w| w == ["--proto", "=http,https"]));
        assert!(http_args
            .windows(2)
            .any(|w| w == ["--proto-redir", "=http,https"]));
        assert!(http_args
            .windows(2)
            .any(|w| w == ["--connect-timeout", "10"]));
    }

    #[test]
    fn redact_curl_error_redacts_anthropic_gemini_bearer_and_raw_secrets() {
        let raw = "curl: (7) https://u:p@host.example?api_key=q1\n> x-api-key: sk-ant-secret\n> x-goog-api-key: AIzaHeader\n> Authorization: Bearer tok123\nraw my-secret-token";
        let redacted = redact_curl_error(raw, &["my-secret-token"]);
        for leaked in [
            "u:p",
            "q1",
            "sk-ant-secret",
            "AIzaHeader",
            "tok123",
            "my-secret-token",
        ] {
            assert!(
                !redacted.contains(leaked),
                "stderr leaked {leaked}: {redacted}"
            );
        }
    }
}
