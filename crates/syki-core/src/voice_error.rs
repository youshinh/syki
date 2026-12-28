//! Shared voice and meeting error-code vocabulary, secret redaction,
//! error classification, and structured IPC payload builders.
//!
//! Used by both `syki-win` and `syki-mac` so `voice:result` and `meeting:fault`
//! payloads carry identical, language-neutral error codes and backend-redacted
//! single-line diagnostics across platforms.

use serde_json::{json, Value};

/// Legacy Japanese no-speech sentinel retained for backward compatibility in `error`.
pub const NO_SPEECH_ERROR_MSG: &str = "話し声が検出されませんでした";

/// Default maximum length (in Unicode scalar values) for compacted error details.
pub const DEFAULT_ERROR_MAX_CHARS: usize = 300;

// ---- Shared voice & meeting error-code vocabulary ----------------------------------------------

pub const SPEECH_NO_SPEECH: &str = "SPEECH_NO_SPEECH";
pub const SPEECH_CLOUD_TRANSPORT: &str = "SPEECH_CLOUD_TRANSPORT";
pub const SPEECH_CLOUD_AUTH: &str = "SPEECH_CLOUD_AUTH";
pub const SPEECH_CLOUD_RATE_LIMIT: &str = "SPEECH_CLOUD_RATE_LIMIT";
pub const SPEECH_CLOUD_API_ERROR: &str = "SPEECH_CLOUD_API_ERROR";
pub const SPEECH_REFINE_TIMEOUT: &str = "SPEECH_REFINE_TIMEOUT";
pub const SPEECH_REFINE_FAILED: &str = "SPEECH_REFINE_FAILED";
pub const MEETING_STREAM_DEGRADED: &str = "MEETING_STREAM_DEGRADED";
pub const MEETING_STREAM_STOPPED: &str = "MEETING_STREAM_STOPPED";

// Existing local speech & install error codes.
pub const SPEECH_EXTRACT_FAILED: &str = "SPEECH_EXTRACT_FAILED";
pub const SPEECH_TAR_SPAWN_FAILED: &str = "SPEECH_TAR_SPAWN_FAILED";
pub const SPEECH_PROCESS_SPAWN_FAILED: &str = "SPEECH_PROCESS_SPAWN_FAILED";
pub const SPEECH_TRANSCRIBE_FAILED: &str = "SPEECH_TRANSCRIBE_FAILED";
pub const SPEECH_DOWNLOAD_FAILED: &str = "SPEECH_DOWNLOAD_FAILED";
pub const SPEECH_SHA256_MISMATCH: &str = "SPEECH_SHA256_MISMATCH";
pub const SPEECH_REMOVE_FAILED: &str = "SPEECH_REMOVE_FAILED";
pub const SPEECH_PART_UNSUPPORTED: &str = "SPEECH_PART_UNSUPPORTED";
pub const SPEECH_IO_FAILED: &str = "SPEECH_IO_FAILED";
pub const SPEECH_TRANSCODER_MISSING: &str = "SPEECH_TRANSCODER_MISSING";
pub const SPEECH_BUSY: &str = "SPEECH_BUSY";
pub const SPEECH_CONFIG_INVALID: &str = "SPEECH_CONFIG_INVALID";
pub const SPEECH_CACHE_NOT_FOUND: &str = "SPEECH_CACHE_NOT_FOUND";

const REDACTED: &str = "[REDACTED]";

fn is_secret_query_param(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "key" | "sig" | "signature" | "auth" | "authorization"
    ) || [
        "apikey", "api_key", "api-key", "token", "secret", "password", "passwd",
    ]
    .iter()
    .any(|w| lower.contains(w))
}

fn redact_url_userinfo(msg: &str) -> String {
    let mut out = msg.to_string();
    let mut search_from = 0usize;
    while let Some(rel) = out[search_from..].find("://") {
        let scheme_end = search_from + rel + 3;
        let auth_end = out[scheme_end..]
            .find(|c: char| {
                c.is_whitespace()
                    || matches!(c, '/' | '?' | '#' | '"' | '\'' | ')' | ']' | '>' | '<')
            })
            .map(|i| scheme_end + i)
            .unwrap_or(out.len());
        if let Some(at_rel) = out[scheme_end..auth_end].rfind('@') {
            let at_pos = scheme_end + at_rel;
            out.replace_range(scheme_end..at_pos, REDACTED);
            search_from = scheme_end + REDACTED.len() + 1;
        } else {
            search_from = auth_end;
        }
    }
    out
}

fn redact_query_params(msg: &str) -> String {
    let mut out = msg.to_string();
    let mut search_from = 0usize;
    while let Some(rel_sep) = out[search_from..].find(['?', '&', ';']) {
        let sep_pos = search_from + rel_sep;
        let name_start = sep_pos + 1;
        let name_end_rel = out[name_start..].find(|c: char| {
            c.is_whitespace()
                || matches!(
                    c,
                    '=' | '&' | '?' | ';' | '#' | '"' | '\'' | ')' | ']' | '>' | '<' | ':' | '/'
                )
        });
        let Some(rel_end) = name_end_rel else {
            break;
        };
        let eq_pos = name_start + rel_end;
        if out.as_bytes().get(eq_pos) == Some(&b'=') {
            let param_name = &out[name_start..eq_pos];
            if !param_name.is_empty() && is_secret_query_param(param_name) {
                let val_start = eq_pos + 1;
                let scan_start = if out[val_start..].starts_with(REDACTED) {
                    val_start + REDACTED.len()
                } else {
                    val_start
                };
                let val_end = out[scan_start..]
                    .find(|c: char| {
                        c.is_whitespace()
                            || matches!(
                                c,
                                '&' | ';' | '#' | '"' | '\'' | ')' | ']' | '>' | '<' | ':'
                            )
                    })
                    .map(|i| scan_start + i)
                    .unwrap_or(out.len());
                if val_end == val_start + REDACTED.len() && &out[val_start..val_end] == REDACTED {
                    search_from = val_end;
                    continue;
                }
                out.replace_range(val_start..val_end, REDACTED);
                search_from = val_start + REDACTED.len();
                continue;
            }
        }
        search_from = name_start;
    }
    out
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')
}

fn is_bearer_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-')
}

fn is_word_boundary_before(bytes: &[u8], idx: usize) -> bool {
    if idx == 0 {
        return true;
    }
    let prev = bytes[idx - 1];
    !(prev.is_ascii_alphanumeric() || prev == b'_')
}

fn redact_prefixed_keys(
    msg: &str,
    prefix: &str,
    min_suffix_len: usize,
    word_boundary: bool,
) -> String {
    let mut out = msg.to_string();
    let mut search_from = 0usize;
    while let Some(rel) = out[search_from..].find(prefix) {
        let start = search_from + rel;
        let bytes = out.as_bytes();
        if word_boundary && !is_word_boundary_before(bytes, start) {
            search_from = start + prefix.len();
            continue;
        }
        let suffix_start = start + prefix.len();
        let mut end = suffix_start;
        while end < bytes.len() && is_token_char(bytes[end]) {
            end += 1;
        }
        if end - suffix_start >= min_suffix_len {
            out.replace_range(start..end, REDACTED);
            search_from = start + REDACTED.len();
        } else {
            search_from = end.max(start + prefix.len());
        }
    }
    out
}

fn redact_bearer_tokens(msg: &str) -> String {
    let mut out = msg.to_string();
    let mut search_from = 0usize;
    while search_from < out.len() {
        let lower = out[search_from..].to_ascii_lowercase();
        let Some(rel) = lower.find("bearer") else {
            break;
        };
        let start = search_from + rel;
        let bytes = out.as_bytes();
        if !is_word_boundary_before(bytes, start) {
            search_from = start + 6;
            continue;
        }
        let after_word = start + 6;
        let mut tok_start = after_word;
        while tok_start < bytes.len() && bytes[tok_start].is_ascii_whitespace() {
            tok_start += 1;
        }
        if tok_start == after_word {
            search_from = after_word;
            continue;
        }
        let mut tok_end = tok_start;
        while tok_end < bytes.len() && is_bearer_token_char(bytes[tok_end]) {
            tok_end += 1;
        }
        if tok_end - tok_start >= 8 {
            out.replace_range(tok_start..tok_end, REDACTED);
            search_from = tok_start + REDACTED.len();
        } else {
            search_from = tok_end.max(tok_start);
        }
    }
    out
}

/// Scrubs URL authority userinfo (for any URL scheme) and secret query parameter values
/// (`?`, `&`, and `;` delimiters) idempotently.
pub fn redact_url_secrets(msg: &str) -> String {
    if msg.is_empty() {
        return String::new();
    }
    let s = redact_url_userinfo(msg);
    redact_query_params(&s)
}

/// Scrubs URL credentials, secret query parameters (`?key=...`, `&api_key=...`, etc.),
/// Google API keys (`AIza...`), OpenAI/Anthropic-style keys (`sk-...`), and `Bearer` tokens.
pub fn redact_secrets(msg: &str) -> String {
    if msg.is_empty() {
        return String::new();
    }
    let s = redact_url_secrets(msg);
    let s = redact_prefixed_keys(&s, "AIza", 16, false);
    let s = redact_prefixed_keys(&s, "sk-", 16, true);
    redact_bearer_tokens(&s)
}

/// Redacts secrets, collapses newlines/whitespace into a single line, and truncates to `max_chars`.
pub fn sanitize_error_line(msg: &str, max_chars: usize) -> String {
    if msg.trim().is_empty() {
        return String::new();
    }
    let redacted = redact_secrets(msg);
    let compact: String = redacted.split_whitespace().collect::<Vec<_>>().join(" ");
    let limit = if max_chars == 0 {
        DEFAULT_ERROR_MAX_CHARS
    } else {
        max_chars
    };
    let mut chars = compact.chars();
    let taken: String = chars.by_ref().take(limit).collect();
    if chars.next().is_some() {
        format!("{taken}…")
    } else {
        taken
    }
}

/// Returns true when an error message represents an empty / silent recording.
pub fn is_no_speech_error(err: &str) -> bool {
    if err.is_empty() {
        return false;
    }
    let lower = err.to_ascii_lowercase();
    err.contains("話し声が検出されませんでした")
        || err.contains("文字起こし結果が空でした")
        || lower.contains("no speech")
}

/// Maps a cloud STT HTTP status code to a stable speech error code.
#[cfg(test)]
pub fn classify_cloud_http_status(status: u16) -> &'static str {
    match status {
        401 | 403 => SPEECH_CLOUD_AUTH,
        429 => SPEECH_CLOUD_RATE_LIMIT,
        _ => SPEECH_CLOUD_API_ERROR,
    }
}

fn contains_http_status(err: &str, status: u16) -> bool {
    let needle_paren = format!("({status})");
    let needle_status = format!("status: {status}");
    let needle_http = format!("http {status}");
    let lower = err.to_ascii_lowercase();
    err.contains(&needle_paren) || lower.contains(&needle_status) || lower.contains(&needle_http)
}

/// Classifies a speech runtime, model install, local STT, or cloud STT error string
/// into a stable, language-neutral error code.
pub fn classify_speech_error(err: &str) -> &'static str {
    let lower = err.to_ascii_lowercase();
    if is_no_speech_error(err) {
        return SPEECH_NO_SPEECH;
    }
    if err.contains("APIキーが設定されていません")
        || contains_http_status(err, 401)
        || contains_http_status(err, 403)
        || lower.contains("unauthenticated")
        || lower.contains("permission_denied")
        || lower.contains("invalid_api_key")
        || (lower.contains("api key")
            && (lower.contains("not set")
                || lower.contains("missing")
                || lower.contains("invalid")
                || lower.contains("not valid")
                || lower.contains("unauthorized")))
    {
        return SPEECH_CLOUD_AUTH;
    }
    if contains_http_status(err, 429)
        || lower.contains("rate limit")
        || lower.contains("too many requests")
        || lower.contains("resource_exhausted")
        || lower.contains("quota exceeded")
    {
        return SPEECH_CLOUD_RATE_LIMIT;
    }
    if err.contains("Gemini接続エラー")
        || err.contains("Gemini応答読込エラー")
        || lower.contains("gemini connection error")
        || lower.contains("gemini response read error")
        || lower.contains("curl timed out")
        || lower.contains("curl wait failed")
        || lower.contains("curl spawn failed")
    {
        return SPEECH_CLOUD_TRANSPORT;
    }
    if err.contains("Gemini APIエラー")
        || err.contains("Gemini応答解析エラー")
        || lower.contains("gemini api error")
        || lower.contains("gemini response parse error")
    {
        return SPEECH_CLOUD_API_ERROR;
    }
    if lower.contains("audio transcoder missing")
        || lower.contains("transcoder missing")
        || lower.contains("brew install ffmpeg")
        || err.contains("ffmpeg が必要です")
    {
        return SPEECH_TRANSCODER_MISSING;
    }
    if lower.contains("invalid speech config") || lower.contains("speech_config_invalid") {
        return SPEECH_CONFIG_INVALID;
    }
    if lower.contains("voice cache file not found")
        || err.contains("キャッシュファイルが見つかりません")
        || lower.contains("speech_cache_not_found")
    {
        return SPEECH_CACHE_NOT_FOUND;
    }
    if lower.contains("already in progress") || lower.contains("speech_busy") {
        return SPEECH_BUSY;
    }
    if err.contains("展開に失敗しました") {
        SPEECH_EXTRACT_FAILED
    } else if err.contains("tar 実行失敗") {
        SPEECH_TAR_SPAWN_FAILED
    } else if lower.contains("local speech spawn failed") {
        SPEECH_PROCESS_SPAWN_FAILED
    } else if lower.contains("local speech failed")
        || lower.contains("local speech timed out")
        || lower.contains("local speech wait failed")
    {
        SPEECH_TRANSCRIBE_FAILED
    } else if err.contains("SHA-256") || lower.contains("sha256") || lower.contains("sha-256") {
        SPEECH_SHA256_MISMATCH
    } else if err.contains("ダウンロード失敗")
        || err.contains("受信エラー")
        || lower.starts_with("download failed")
        || lower.starts_with("download wait failed")
        || lower.contains("download url must use https")
        || lower.starts_with("read failed:")
        || lower.contains("winhttp read timed out")
        || lower.contains("http response read timed out")
        || lower.contains("winhttpreaddata")
    {
        SPEECH_DOWNLOAD_FAILED
    } else if lower.contains("zip") {
        SPEECH_EXTRACT_FAILED
    } else if err.contains("この項目はインストールできません")
        || lower.contains("speech component is not supported")
    {
        SPEECH_PART_UNSUPPORTED
    } else if lower.contains("remove") || lower.contains("permission denied") {
        SPEECH_REMOVE_FAILED
    } else {
        SPEECH_IO_FAILED
    }
}

/// Classifies a second-stage speech refinement error into a stable code.
pub fn classify_refine_error(refine_err: &str) -> &'static str {
    if refine_err.trim().is_empty() {
        return "";
    }
    let lower = refine_err.to_ascii_lowercase();
    if refine_err.contains("以内に終わりませんでした")
        || refine_err.contains("タイムアウト")
        || lower.contains("timed out")
        || lower.contains("timeout")
    {
        SPEECH_REFINE_TIMEOUT
    } else {
        SPEECH_REFINE_FAILED
    }
}

/// Maps a meeting capture fault state to a stable fault error code.
pub fn classify_meeting_fault(stopped: bool) -> &'static str {
    if stopped {
        MEETING_STREAM_STOPPED
    } else {
        MEETING_STREAM_DEGRADED
    }
}

/// Builds a backward-compatible, redacted `voice:result` JSON payload with structured error codes.
#[allow(clippy::too_many_arguments)]
pub fn build_voice_result_payload(
    req_id: &str,
    text: &str,
    error: &str,
    error_code: Option<&str>,
    no_speech: bool,
    cache_path: &str,
    refine_err: &str,
    refine_error_code: Option<&str>,
    refine_applied: bool,
    failed_chunks: Option<&[usize]>,
) -> Value {
    let sanitized_error = sanitize_error_line(error, DEFAULT_ERROR_MAX_CHARS);
    let sanitized_refine_err = sanitize_error_line(refine_err, DEFAULT_ERROR_MAX_CHARS);
    let effective_no_speech = no_speech || is_no_speech_error(error);

    let effective_error_code = if effective_no_speech {
        Some(SPEECH_NO_SPEECH)
    } else if let Some(code) = error_code.filter(|s| !s.is_empty()) {
        Some(code)
    } else if !sanitized_error.is_empty() {
        Some(classify_speech_error(error))
    } else {
        None
    };

    let effective_refine_code = if let Some(code) = refine_error_code.filter(|s| !s.is_empty()) {
        Some(code)
    } else if !sanitized_refine_err.is_empty() {
        Some(classify_refine_error(refine_err))
    } else {
        None
    };

    let effective_refine_applied =
        refine_applied && sanitized_refine_err.is_empty() && effective_refine_code.is_none();

    let mut payload = json!({
        "reqId": req_id,
        "text": text,
        "error": sanitized_error,
        "cachePath": cache_path,
        "refineErr": sanitized_refine_err,
        "refineApplied": effective_refine_applied
    });
    if effective_no_speech {
        payload["noSpeech"] = json!(true);
    }
    if let Some(code) = effective_error_code {
        payload["errorCode"] = json!(code);
    }
    if let Some(code) = effective_refine_code {
        payload["refineErrorCode"] = json!(code);
    }
    if let Some(failed) = failed_chunks {
        if !failed.is_empty() {
            payload["failedChunks"] = json!(failed);
        }
    }
    payload
}

/// Builds a structured, redacted JSON outcome payload for `transcribeVoiceCache`.
///
/// Always includes `text`, `partial`, `noSpeech`, `error`, `errorCode`, `failedChunks`,
/// and `cachePath` so callers can branch cleanly on full success, partial chunk recovery,
/// silent (`noSpeech`) recordings, and hard failures without deleting the cache prematurely.
pub fn build_voice_cache_outcome_payload(
    text: &str,
    error: &str,
    error_code: Option<&str>,
    no_speech: bool,
    cache_path: &str,
    failed_chunks: Option<&[usize]>,
) -> Value {
    let sanitized_error = sanitize_error_line(error, DEFAULT_ERROR_MAX_CHARS);
    let effective_no_speech = (no_speech || is_no_speech_error(error)) && text.trim().is_empty();
    let failed: Vec<usize> = failed_chunks.map(|s| s.to_vec()).unwrap_or_default();
    let partial = !effective_no_speech
        && !text.trim().is_empty()
        && (!sanitized_error.is_empty() || !failed.is_empty());

    let effective_error_code = if effective_no_speech {
        SPEECH_NO_SPEECH
    } else if let Some(code) = error_code.filter(|s| !s.is_empty()) {
        code
    } else if !sanitized_error.is_empty() {
        classify_speech_error(error)
    } else {
        ""
    };

    json!({
        "text": text,
        "partial": partial,
        "noSpeech": effective_no_speech,
        "error": sanitized_error,
        "errorCode": effective_error_code,
        "failedChunks": failed,
        "cachePath": cache_path,
    })
}

/// Builds a backward-compatible, redacted `meeting:fault` JSON payload with a structured `errorCode`.
pub fn build_meeting_fault_payload(
    stream: &str,
    hresult: Option<&str>,
    error: &str,
    loopback_live: bool,
    microphone_live: bool,
    stopped: bool,
    has_buffered_audio: bool,
) -> Value {
    let degraded = !stopped && (loopback_live || microphone_live);
    let error_code = classify_meeting_fault(stopped);
    let sanitized_error = sanitize_error_line(error, DEFAULT_ERROR_MAX_CHARS);
    json!({
        "stream": stream,
        "hresult": hresult,
        "error": sanitized_error,
        "errorCode": error_code,
        "loopbackLive": loopback_live,
        "microphoneLive": microphone_live,
        "degraded": degraded,
        "stopped": stopped,
        "hasBufferedAudio": has_buffered_audio
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redact_secrets_scrubs_query_keys_google_openai_and_bearer_tokens() {
        let raw = "POST https://alice:pw@generativelanguage.googleapis.com/v1beta/models/x:generateContent?key=AIzaSyAbCdEfGhIjKlMnOpQrStUv1234&api_key=my_secret_123&mode=fast\nAuthorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig\nfallback AIzaSyZzYyXxWwVvUuTtSsRrQqPp0000 and sk-proj1234567890abcdef";
        let out = redact_secrets(raw);
        for secret in [
            "alice:pw",
            "AIzaSyAbCdEfGhIjKlMnOpQrStUv1234",
            "my_secret_123",
            "eyJhbGciOiJIUzI1NiJ9.payload.sig",
            "AIzaSyZzYyXxWwVvUuTtSsRrQqPp0000",
            "sk-proj1234567890abcdef",
        ] {
            assert!(!out.contains(secret), "leaked secret {secret} in: {out}");
        }
        assert!(
            out.contains("mode=fast"),
            "non-secret param preserved: {out}"
        );
        assert!(
            out.contains("Authorization: Bearer [REDACTED]"),
            "bearer label preserved: {out}"
        );
    }

    #[test]
    fn redact_secrets_is_idempotent_on_already_redacted_urls_and_queries() {
        let transport = "https://user:pass@generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=AIzaSecret1&alt=json&KEY=AIzaSecret2&api_key=ApiSecret3&token=TokSecret4: Connection Failed";
        let once = redact_secrets(transport);
        let twice = redact_secrets(&once);
        let expected_transport = "https://[REDACTED]@generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=[REDACTED]&alt=json&KEY=[REDACTED]&api_key=[REDACTED]&token=[REDACTED]: Connection Failed";
        assert_eq!(once, expected_transport);
        assert_eq!(twice, expected_transport);

        let api_err = r#"{"error":"bad url https://proxy.test?key=LeakOne&foo=1&key=LeakTwo"}"#;
        let once_err = redact_secrets(api_err);
        let twice_err = redact_secrets(&once_err);
        let expected_err =
            r#"{"error":"bad url https://proxy.test?key=[REDACTED]&foo=1&key=[REDACTED]"}"#;
        assert_eq!(once_err, expected_err);
        assert_eq!(twice_err, expected_err);

        // Preserve surrounding brackets and still scrub values that merely start with [REDACTED].
        let bracketed = "[http://alice:pw@127.0.0.1:8080/m?token=&api_key=k9]";
        let once_b = redact_secrets(bracketed);
        let twice_b = redact_secrets(&once_b);
        let expected_b = "[http://[REDACTED]@127.0.0.1:8080/m?token=[REDACTED]&api_key=[REDACTED]]";
        assert_eq!(once_b, expected_b);
        assert_eq!(twice_b, expected_b);

        let prefixed = "https://proxy.test?key=[REDACTED]leaked_tail&foo=1";
        assert_eq!(
            redact_secrets(prefixed),
            "https://proxy.test?key=[REDACTED]&foo=1"
        );
    }

    #[test]
    fn redact_url_secrets_covers_any_scheme_semicolons_and_substring_params() {
        // Any-scheme userinfo scrubbing while preserving non-URL @ symbols.
        assert_eq!(
            redact_url_secrets(
                "socks5://alice:s3cr3t@proxy.local:1080/path ftp://bob:pw@files.example/a contact support@example.com"
            ),
            "socks5://[REDACTED]@proxy.local:1080/path ftp://[REDACTED]@files.example/a contact support@example.com"
        );

        // Semicolon-delimited query parameters plus exact (sig, signature, auth, authorization)
        // and substring (client_secret, refresh_token, x-goog-api-key, user_passwd) matches.
        let raw = "https://proxy.example/v1?client_secret=cs1;refresh_token=rt2;sig=sg3;signature=sg4;auth=au5;authorization=au6;x-goog-api-key=gk7;user_passwd=pw8;mode=fast#frag";
        let once = redact_url_secrets(raw);
        let expected = "https://proxy.example/v1?client_secret=[REDACTED];refresh_token=[REDACTED];sig=[REDACTED];signature=[REDACTED];auth=[REDACTED];authorization=[REDACTED];x-goog-api-key=[REDACTED];user_passwd=[REDACTED];mode=fast#frag";
        assert_eq!(once, expected);
        assert_eq!(redact_url_secrets(&once), expected);

        // Empty secret values and bracketed URLs remain idempotent.
        let bracketed =
            "[http://alice:pw@127.0.0.1:8080/m?token=&client_secret=s9] <https://host/p?sig=g0>";
        let expected_b = "[http://[REDACTED]@127.0.0.1:8080/m?token=[REDACTED]&client_secret=[REDACTED]] <https://host/p?sig=[REDACTED]>";
        assert_eq!(redact_url_secrets(bracketed), expected_b);
        assert_eq!(redact_url_secrets(expected_b), expected_b);
    }

    #[test]
    fn sanitize_error_line_compacts_multiline_and_truncates() {
        let raw = "line1\n  line2\r\n\tkey=secret?api_key=topsecret123456\nline3";
        let line = sanitize_error_line(raw, 300);
        assert!(!line.contains('\n'));
        assert!(!line.contains('\r'));
        assert!(!line.contains("topsecret123456"));
        assert!(line.contains("line1 line2"));

        let long = "a".repeat(350);
        let truncated = sanitize_error_line(&long, 300);
        assert_eq!(truncated.chars().count(), 301);
        assert!(truncated.ends_with('…'));
    }

    #[test]
    fn classify_speech_error_maps_cloud_local_and_no_speech_paths() {
        assert_eq!(classify_speech_error(NO_SPEECH_ERROR_MSG), SPEECH_NO_SPEECH);
        assert_eq!(
            classify_speech_error("文字起こし結果が空でした"),
            SPEECH_NO_SPEECH
        );
        assert_eq!(
            classify_speech_error("Gemini APIキーが設定されていません"),
            SPEECH_CLOUD_AUTH
        );
        assert_eq!(
            classify_speech_error("Gemini APIエラー (401): API key not valid"),
            SPEECH_CLOUD_AUTH
        );
        assert_eq!(
            classify_speech_error("Gemini APIエラー (403): PERMISSION_DENIED"),
            SPEECH_CLOUD_AUTH
        );
        assert_eq!(
            classify_speech_error("Gemini APIエラー (429): RESOURCE_EXHAUSTED"),
            SPEECH_CLOUD_RATE_LIMIT
        );
        assert_eq!(
            classify_speech_error("Gemini APIエラー (500): internal error"),
            SPEECH_CLOUD_API_ERROR
        );
        assert_eq!(
            classify_speech_error("Gemini接続エラー: connection reset"),
            SPEECH_CLOUD_TRANSPORT
        );
        assert_eq!(
            classify_speech_error("Gemini応答読込エラー: unexpected eof"),
            SPEECH_CLOUD_TRANSPORT
        );
        assert_eq!(
            classify_speech_error("local speech failed: exit 1"),
            SPEECH_TRANSCRIBE_FAILED
        );
        assert_eq!(
            classify_speech_error("local speech spawn failed: not found"),
            SPEECH_PROCESS_SPAWN_FAILED
        );
        assert_eq!(
            classify_speech_error(
                "audio transcoder missing (ffmpeg required for non-WAV input): unsupported format"
            ),
            SPEECH_TRANSCODER_MISSING
        );
        assert_eq!(
            classify_speech_error(
                "local speech failed (WebM/M4A→WAV変換に ffmpeg が必要です。`brew install ffmpeg` を実行してください): exit 1"
            ),
            SPEECH_TRANSCODER_MISSING
        );
        assert_eq!(
            classify_speech_error("speech model installation already in progress"),
            SPEECH_BUSY
        );
        assert_eq!(
            classify_speech_error("invalid speech config: baseUrl host is invalid"),
            SPEECH_CONFIG_INVALID
        );
        assert_eq!(
            classify_speech_error("voice cache file not found"),
            SPEECH_CACHE_NOT_FOUND
        );
        assert_eq!(
            classify_speech_error("キャッシュファイルが見つかりません"),
            SPEECH_CACHE_NOT_FOUND
        );
        assert_eq!(
            classify_speech_error("Gemini API key is not set"),
            SPEECH_CLOUD_AUTH
        );
        assert_eq!(
            classify_speech_error("Gemini connection error: connection reset"),
            SPEECH_CLOUD_TRANSPORT
        );
        assert_eq!(
            classify_speech_error("Gemini API error (500): internal error"),
            SPEECH_CLOUD_API_ERROR
        );
        assert_eq!(
            classify_speech_error("Gemini response parse error: invalid json"),
            SPEECH_CLOUD_API_ERROR
        );
        assert_eq!(classify_cloud_http_status(401), SPEECH_CLOUD_AUTH);
        assert_eq!(classify_cloud_http_status(403), SPEECH_CLOUD_AUTH);
        assert_eq!(classify_cloud_http_status(429), SPEECH_CLOUD_RATE_LIMIT);
        assert_eq!(classify_cloud_http_status(503), SPEECH_CLOUD_API_ERROR);
    }

    #[test]
    fn classify_refine_and_meeting_fault_codes() {
        assert_eq!(
            classify_refine_error("推敲が5秒以内に終わりませんでした"),
            SPEECH_REFINE_TIMEOUT
        );
        assert_eq!(
            classify_refine_error("refine request timed out"),
            SPEECH_REFINE_TIMEOUT
        );
        assert_eq!(
            classify_refine_error("Gemini APIエラー (500)"),
            SPEECH_REFINE_FAILED
        );
        assert_eq!(classify_refine_error(""), "");
        assert_eq!(classify_meeting_fault(false), MEETING_STREAM_DEGRADED);
        assert_eq!(classify_meeting_fault(true), MEETING_STREAM_STOPPED);
    }

    #[test]
    fn build_voice_result_payload_sets_codes_no_speech_and_redacts() {
        let no_speech = build_voice_result_payload(
            "req-1",
            "",
            NO_SPEECH_ERROR_MSG,
            None,
            true,
            "",
            "",
            None,
            false,
            None,
        );
        assert_eq!(no_speech["errorCode"], SPEECH_NO_SPEECH);
        assert_eq!(no_speech["noSpeech"], json!(true));
        assert_eq!(no_speech["error"], NO_SPEECH_ERROR_MSG);
        assert_eq!(no_speech["refineApplied"], json!(false));
        assert!(no_speech.get("refineErrorCode").is_none());

        let cloud_err = build_voice_result_payload(
            "req-2",
            "",
            "Gemini APIエラー (401):\n{\"error\":\"invalid key AIzaSyAbCdEfGhIjKlMnOpQrStUv1234\"}",
            None,
            false,
            "/tmp/a.wav",
            "推敲が5秒以内に終わりませんでした (Bearer tok_1234567890)",
            None,
            true,
            Some(&[1, 2]),
        );
        assert_eq!(cloud_err["errorCode"], SPEECH_CLOUD_AUTH);
        assert_eq!(cloud_err["refineErrorCode"], SPEECH_REFINE_TIMEOUT);
        assert_eq!(cloud_err["refineApplied"], json!(false));
        assert_eq!(cloud_err["failedChunks"], json!([1, 2]));
        let err_str = cloud_err["error"].as_str().unwrap();
        assert!(!err_str.contains('\n'));
        assert!(!err_str.contains("AIzaSyAbCdEfGhIjKlMnOpQrStUv1234"));
        let ref_str = cloud_err["refineErr"].as_str().unwrap();
        assert!(!ref_str.contains("tok_1234567890"));

        let ok = build_voice_result_payload(
            "req-3", "hello", "", None, false, "", "", None, false, None,
        );
        assert!(ok.get("errorCode").is_none());
        assert!(ok.get("refineErrorCode").is_none());
        assert!(ok.get("noSpeech").is_none());
        assert_eq!(ok["refineApplied"], json!(false));

        let refined = build_voice_result_payload(
            "req-4",
            "- 議事録の要点をまとめる",
            "",
            None,
            false,
            "",
            "",
            None,
            true,
            None,
        );
        assert_eq!(refined["refineApplied"], json!(true));
        assert_eq!(refined["refineErr"], "");
        assert!(refined.get("refineErrorCode").is_none());

        let meeting_err = build_voice_result_payload(
            "req-42",
            "hello world",
            "some error",
            None,
            false,
            "/tmp/meeting.wav",
            "",
            None,
            false,
            None,
        );
        assert_eq!(
            meeting_err,
            json!({
                "reqId": "req-42",
                "text": "hello world",
                "error": "some error",
                "errorCode": "SPEECH_IO_FAILED",
                "cachePath": "/tmp/meeting.wav",
                "refineErr": "",
                "refineApplied": false
            })
        );
    }

    #[test]
    fn build_meeting_fault_payload_sets_code_and_redacts_multiline_error() {
        let degraded = build_meeting_fault_payload(
            "microphone",
            Some("0x88890004"),
            "device invalidated\nwith sk-proj1234567890abcdef",
            true,
            false,
            false,
            true,
        );
        assert_eq!(degraded["hresult"], json!("0x88890004"));
        assert_eq!(degraded["errorCode"], MEETING_STREAM_DEGRADED);
        assert_eq!(degraded["degraded"], json!(true));
        assert_eq!(degraded["stopped"], json!(false));
        let err = degraded["error"].as_str().unwrap();
        assert!(!err.contains('\n'));
        assert!(!err.contains("sk-proj1234567890abcdef"));

        let stopped = build_meeting_fault_payload(
            "loopback",
            None,
            "all devices disconnected",
            false,
            false,
            true,
            true,
        );
        assert_eq!(stopped["hresult"], Value::Null);
        assert_eq!(stopped["errorCode"], MEETING_STREAM_STOPPED);
        assert_eq!(stopped["degraded"], json!(false));
        assert_eq!(stopped["stopped"], json!(true));
    }

    #[test]
    fn build_voice_cache_outcome_payload_covers_success_partial_nospeech_and_failure() {
        let ok = build_voice_cache_outcome_payload(
            "hello world",
            "",
            None,
            false,
            "/tmp/voice-cache/a.wav",
            None,
        );
        assert_eq!(
            ok,
            json!({
                "text": "hello world",
                "partial": false,
                "noSpeech": false,
                "error": "",
                "errorCode": "",
                "failedChunks": [],
                "cachePath": "/tmp/voice-cache/a.wav",
            })
        );

        let partial = build_voice_cache_outcome_payload(
            "chunk 1 ok",
            "Gemini APIエラー (429): RESOURCE_EXHAUSTED AIzaSyAbCdEfGhIjKlMnOpQrStUv1234",
            None,
            false,
            "/tmp/voice-cache/b.wav",
            Some(&[1, 3]),
        );
        assert_eq!(partial["text"], "chunk 1 ok");
        assert_eq!(partial["partial"], json!(true));
        assert_eq!(partial["noSpeech"], json!(false));
        assert_eq!(partial["errorCode"], SPEECH_CLOUD_RATE_LIMIT);
        assert_eq!(partial["failedChunks"], json!([1, 3]));
        assert_eq!(partial["cachePath"], "/tmp/voice-cache/b.wav");
        assert!(!partial["error"]
            .as_str()
            .unwrap()
            .contains("AIzaSyAbCdEfGhIjKlMnOpQrStUv1234"));

        let silent = build_voice_cache_outcome_payload(
            "",
            NO_SPEECH_ERROR_MSG,
            None,
            true,
            "/tmp/voice-cache/c.wav",
            None,
        );
        assert_eq!(
            silent,
            json!({
                "text": "",
                "partial": false,
                "noSpeech": true,
                "error": NO_SPEECH_ERROR_MSG,
                "errorCode": SPEECH_NO_SPEECH,
                "failedChunks": [],
                "cachePath": "/tmp/voice-cache/c.wav",
            })
        );

        // Empty text with failed chunk is a hard failure, not partial.
        let hard_fail = build_voice_cache_outcome_payload(
            "",
            "Gemini接続エラー: timeout",
            None,
            false,
            "/tmp/voice-cache/d.wav",
            Some(&[0]),
        );
        assert_eq!(hard_fail["text"], "");
        assert_eq!(hard_fail["partial"], json!(false));
        assert_eq!(hard_fail["noSpeech"], json!(false));
        assert_eq!(hard_fail["errorCode"], SPEECH_CLOUD_TRANSPORT);
        assert_eq!(hard_fail["failedChunks"], json!([0]));
        assert_eq!(hard_fail["cachePath"], "/tmp/voice-cache/d.wav");
    }
}
