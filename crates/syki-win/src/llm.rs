//! AI Inference (`Ctrl+L` / `Ctrl+K` / `Alt+C` / Tab), Image Generation,
//! and Vision AI OCR (`F23`, AI-only — zero WinRT) (#12).

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use syki_core::policy::{PolicyDecisionEngine, PolicyVerdict};
use syki_core::rpc::RpcEvent;

use crate::rpc_dispatch::EventSender;
use crate::shell_pipe::{parse_cli_command, validate_cli_command};

pub const OFFICIAL_OPENAI_HOST: &str = "api.openai.com";
pub const OFFICIAL_ANTHROPIC_HOST: &str = "api.anthropic.com";
pub const OFFICIAL_GEMINI_HOST: &str = "generativelanguage.googleapis.com";

/// Extracts a canonical lowercase host (preserving non-default ports) from a `base_url`,
/// strictly parsing the URL authority and returning `None` for empty or malformed inputs.
pub fn normalize_api_host(base_url: &str) -> Option<String> {
    let trimmed = base_url.trim();
    if trimmed.is_empty() {
        return None;
    }

    let first_delim = trimmed.find(['/', '?', '#']).unwrap_or(trimmed.len());
    let (scheme_lower, after_scheme) = match trimmed.find("://") {
        Some(idx) if idx < first_delim => {
            let scheme = &trimmed[..idx];
            let mut chars = scheme.chars();
            let first = chars.next()?;
            if !first.is_ascii_alphabetic()
                || !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
            {
                return None;
            }
            (Some(scheme.to_ascii_lowercase()), &trimmed[idx + 3..])
        }
        _ => (None, trimmed),
    };

    let authority_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    if authority.is_empty()
        || authority
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
    {
        return None;
    }

    let host_port = match authority.rsplit_once('@') {
        Some((_, hp)) => {
            scheme_lower.as_ref()?;
            hp
        }
        None => authority,
    };
    if host_port.is_empty() {
        return None;
    }

    let (host, port) = if host_port.starts_with('[') {
        let close = host_port.find(']')?;
        let bracketed = &host_port[..=close];
        let inner = &host_port[1..close];
        if inner.is_empty()
            || !inner.contains(':')
            || !inner
                .chars()
                .all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.')
        {
            return None;
        }
        let after = &host_port[close + 1..];
        let port = if after.is_empty() {
            None
        } else {
            let port_str = after.strip_prefix(':')?;
            if port_str.is_empty() {
                None
            } else if !port_str.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            } else {
                Some(port_str.parse::<u16>().ok().filter(|&p| p > 0)?)
            }
        };
        (bracketed, port)
    } else if let Some((h, port_str)) = host_port.split_once(':') {
        if port_str.contains(':') {
            return None;
        }
        let port = if port_str.is_empty() {
            None
        } else if !port_str.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        } else {
            Some(port_str.parse::<u16>().ok().filter(|&p| p > 0)?)
        };
        (h, port)
    } else {
        (host_port, None)
    };

    if !host.starts_with('[')
        && (host.is_empty()
            || host.starts_with('.')
            || host.contains("..")
            || host.contains(['[', ']', ':', '\\', '@']))
    {
        return None;
    }

    let host_lower = host.to_ascii_lowercase();
    let effective_port = match (scheme_lower.as_deref(), port) {
        (Some("https"), Some(443)) => None,
        (Some("http"), Some(80)) => None,
        (_, p) => p,
    };

    match effective_port {
        Some(p) => Some(format!("{host_lower}:{p}")),
        None => Some(host_lower),
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmConfig {
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub system_prompt: String,
    #[serde(default)]
    pub temperature: Option<f64>,
    #[serde(default)]
    pub max_tokens: Option<u32>,
    #[serde(default)]
    pub two_stage_json: Option<bool>,
    #[serde(default)]
    pub json_schema: Option<Value>,
}

pub fn default_action_plan_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["steps"],
        "properties": {
            "steps": {
                "type": "array",
                "minItems": 1,
                "maxItems": 6,
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["op", "params"],
                    "properties": {
                        "op": {
                            "type": "string",
                            "enum": [
                                "knowledge.searchSemantic",
                                "knowledge.notes.append",
                                "exec.shell",
                                "ui.diffConfirm",
                                "exec.render.mermaidToPng"
                            ]
                        },
                        "params": { "type": "object" }
                    }
                }
            }
        }
    })
}

impl LlmConfig {
    pub fn from_json_str(raw: &str) -> Self {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed == "null" {
            return Self::default();
        }
        serde_json::from_str(trimmed).unwrap_or_default()
    }

    pub fn resolved_provider(&self) -> String {
        let p = self.provider.trim().to_ascii_lowercase();
        if !p.is_empty() {
            return p;
        }
        let u = self.base_url.to_ascii_lowercase();
        if u.contains("11434") || u.contains("ollama") {
            "ollama".to_string()
        } else if u.contains("anthropic") {
            "anthropic".to_string()
        } else if u.contains("generativelanguage.googleapis.com") {
            "gemini".to_string()
        } else {
            "openai".to_string()
        }
    }

    pub fn resolved_base_url(&self) -> String {
        let u = self.base_url.trim().trim_end_matches('/');
        if !u.is_empty() {
            return u.to_string();
        }
        match self.resolved_provider().as_str() {
            "ollama" => "http://127.0.0.1:11434".to_string(),
            "anthropic" => "https://api.anthropic.com/v1".to_string(),
            "gemini" => "https://generativelanguage.googleapis.com/v1beta/openai".to_string(),
            _ => "https://api.openai.com/v1".to_string(),
        }
    }

    pub fn resolved_model(&self) -> String {
        let m = self.model.trim();
        if !m.is_empty() {
            return m.to_string();
        }
        match self.resolved_provider().as_str() {
            "ollama" => "qwen2.5:7b".to_string(),
            "anthropic" => "claude-3-5-sonnet-latest".to_string(),
            "gemini" => "gemini-2.5-flash".to_string(),
            _ => "gpt-4o-mini".to_string(),
        }
    }

    pub(crate) fn resolved_api_key_with_env<F>(&self, mut env_lookup: F) -> String
    where
        F: FnMut(&str) -> Option<String>,
    {
        let k = self.api_key.trim();
        if !k.is_empty() {
            return k.to_string();
        }
        let provider = self.resolved_provider();
        let base_url = self.resolved_base_url();
        if crate::lite_sidecar::is_syki_lite_target(&provider, &base_url)
            || crate::decision::is_syki_decision_target(&provider, &base_url, &self.model)
        {
            return String::new();
        }
        let Some(host) = normalize_api_host(&base_url) else {
            return String::new();
        };
        let env_var = match host.as_str() {
            OFFICIAL_GEMINI_HOST => "GEMINI_API_KEY",
            OFFICIAL_ANTHROPIC_HOST => "ANTHROPIC_API_KEY",
            OFFICIAL_OPENAI_HOST => "OPENAI_API_KEY",
            _ => return String::new(),
        };
        env_lookup(env_var)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_default()
    }

    pub fn resolved_api_key(&self) -> String {
        self.resolved_api_key_with_env(|name| std::env::var(name).ok())
    }
}

/// Probes local Ollama (`127.0.0.1:11434/api/tags`) or configured API key presence.
pub fn detect_llm_provider() -> Value {
    if let Ok(resp) = http_get_with_timeout(
        "http://127.0.0.1:11434/api/tags",
        Duration::from_millis(400),
    )
    .call()
    {
        if let Ok(raw) = resp.into_string() {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                let first_model = val
                    .get("models")
                    .and_then(|m| m.as_array())
                    .and_then(|arr| arr.first())
                    .and_then(|m| m.get("name"))
                    .and_then(|n| n.as_str())
                    .unwrap_or("llama3.2");
                return json!({
                    "provider": "ollama",
                    "baseUrl": "http://127.0.0.1:11434",
                    "model": first_model,
                    "available": true
                });
            }
        }
    }
    if std::env::var("GEMINI_API_KEY")
        .map(|s| !s.is_empty())
        .unwrap_or(false)
    {
        return json!({
            "provider": "gemini",
            "baseUrl": "https://generativelanguage.googleapis.com/v1beta/openai",
            "model": "gemini-2.5-flash",
            "available": true
        });
    }
    if std::env::var("OPENAI_API_KEY")
        .map(|s| !s.is_empty())
        .unwrap_or(false)
    {
        return json!({
            "provider": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "model": "gpt-4o-mini",
            "available": true
        });
    }
    json!({
        "provider": "ollama",
        "baseUrl": "http://127.0.0.1:11434",
        "model": "",
        "available": false
    })
}

const DEFAULT_HTTP_TIMEOUT: Duration = Duration::from_secs(60);

pub(crate) fn shared_http_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(30))
            .max_idle_connections_per_host(8)
            .build()
    })
}

fn http_get_with_timeout(url: &str, timeout: Duration) -> ureq::Request {
    shared_http_agent().get(url).timeout(timeout)
}

fn http_post_with_timeout(url: &str, timeout: Duration) -> ureq::Request {
    shared_http_agent().post(url).timeout(timeout)
}

fn http_post(url: &str) -> ureq::Request {
    http_post_with_timeout(url, DEFAULT_HTTP_TIMEOUT)
}

pub(crate) fn is_timeout_message(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("timed out") || lower.contains("timeout") || lower.contains("deadline")
}

pub(crate) fn is_timeout_error(err: &(dyn std::error::Error + 'static)) -> bool {
    let mut cur: Option<&(dyn std::error::Error + 'static)> = Some(err);
    while let Some(e) = cur {
        if let Some(io_err) = e.downcast_ref::<std::io::Error>() {
            if matches!(
                io_err.kind(),
                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
            ) {
                return true;
            }
        }
        cur = e.source();
    }
    is_timeout_message(&err.to_string())
}

fn is_secret_query_param(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    matches!(
        n.as_str(),
        "key" | "sig" | "signature" | "auth" | "authorization"
    ) || [
        "apikey", "api_key", "api-key", "token", "secret", "password", "passwd",
    ]
    .iter()
    .any(|w| n.contains(w))
}

fn redact_url_userinfo(msg: &str) -> String {
    let mut out = msg.to_string();
    let mut search_from = 0usize;
    while search_from < out.len() {
        let bytes = out.as_bytes();
        let mut found = None;
        let mut i = search_from;
        while i < bytes.len() {
            if (bytes[i] == b'h' || bytes[i] == b'H')
                && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric())
            {
                let rest = &bytes[i..];
                if rest.len() >= 8 && rest[..8].eq_ignore_ascii_case(b"https://") {
                    found = Some((i, 8usize));
                    break;
                }
                if rest.len() >= 7 && rest[..7].eq_ignore_ascii_case(b"http://") {
                    found = Some((i, 7usize));
                    break;
                }
            }
            i += 1;
        }
        let Some((scheme_start, scheme_len)) = found else {
            break;
        };
        let scheme_end = scheme_start + scheme_len;
        let auth_end = out[scheme_end..]
            .find(|c: char| {
                c.is_whitespace()
                    || matches!(c, '/' | '?' | '#' | '"' | '\'' | ')' | ']' | '>' | '<')
            })
            .map(|rel| scheme_end + rel)
            .unwrap_or(out.len());
        if let Some(at_rel) = out[scheme_end..auth_end].rfind('@') {
            let at_pos = scheme_end + at_rel;
            out.replace_range(scheme_end..at_pos, "[REDACTED]");
            search_from = scheme_end + "[REDACTED]".len() + 1;
        } else {
            search_from = auth_end;
        }
    }
    out
}

pub(crate) fn redact_url_secrets(msg: &str) -> String {
    let mut out = redact_url_userinfo(msg);
    let mut search_from = 0usize;
    while let Some(rel_sep) = out[search_from..].find(['?', '&']) {
        let sep_pos = search_from + rel_sep;
        let name_start = sep_pos + 1;
        let name_end_rel = out[name_start..].find(|c: char| {
            c.is_whitespace()
                || matches!(
                    c,
                    '=' | '&' | '?' | '#' | '"' | '\'' | ')' | ']' | '>' | '<' | ':' | '/'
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
                let val_end = out[val_start..]
                    .find(|c: char| {
                        c.is_whitespace()
                            || matches!(c, '&' | '#' | '"' | '\'' | ')' | ']' | '>' | ':')
                    })
                    .map(|i| val_start + i)
                    .unwrap_or(out.len());
                out.replace_range(val_start..val_end, "[REDACTED]");
                search_from = val_start + "[REDACTED]".len();
                continue;
            }
        }
        search_from = name_start;
    }
    out
}

fn resolve_gemini_root(base: &str) -> &str {
    let b = base.trim().trim_end_matches('/');
    b.strip_suffix("/v1beta/openai")
        .or_else(|| b.strip_suffix("/v1/openai"))
        .or_else(|| b.strip_suffix("/openai"))
        .or_else(|| b.strip_suffix("/v1beta"))
        .unwrap_or(b)
}

fn send_json_post(req: ureq::Request, body: &Value) -> Result<Value, String> {
    let resp = req
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
        .map_err(|e| {
            let raw = redact_url_secrets(&e.to_string());
            if is_timeout_error(&e) {
                format!("HTTP request timed out: {raw}")
            } else {
                format!("HTTP request failed: {raw}")
            }
        })?;
    let raw = resp.into_string().map_err(|e| {
        if e.kind() == std::io::ErrorKind::TimedOut {
            format!("HTTP read timed out: {e}")
        } else {
            format!("HTTP read failed: {e}")
        }
    })?;
    serde_json::from_str::<Value>(&raw).map_err(|e| format!("invalid JSON response: {e}"))
}

const LOCAL_STREAM_READ_TIMEOUT: Duration = Duration::from_millis(200);

fn local_stream_http_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(5))
            .timeout_read(LOCAL_STREAM_READ_TIMEOUT)
            .timeout_write(Duration::from_secs(5))
            .max_idle_connections_per_host(8)
            .build()
    })
}

fn is_socket_read_timeout(err: &std::io::Error) -> bool {
    matches!(
        err.kind(),
        std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
    ) || err.raw_os_error() == Some(10060)
}

fn parse_sse_data_line(line: &str, assembled: &mut String, saw_choice: &mut bool) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with(':') {
        return false;
    }
    let Some(payload) = trimmed.strip_prefix("data:").map(str::trim) else {
        return false;
    };
    if payload == "[DONE]" {
        return true;
    }
    if let Ok(val) = serde_json::from_str::<Value>(payload) {
        if let Some(choice) = val.pointer("/choices/0") {
            *saw_choice = true;
            if let Some(delta) = choice.pointer("/delta/content").and_then(|v| v.as_str()) {
                assembled.push_str(delta);
            } else if let Some(msg) = choice.pointer("/message/content").and_then(|v| v.as_str()) {
                assembled.push_str(msg);
            }
        }
    }
    false
}

fn send_local_openai_streaming_post(
    url: &str,
    api_key: &str,
    body: &Value,
    timeout: Duration,
    cancel_flag: Option<&AtomicBool>,
    allow_empty: bool,
) -> Result<String, String> {
    if is_cancelled(cancel_flag) {
        return Err("cancelled".to_string());
    }

    let deadline = Instant::now() + timeout;
    let mut req = local_stream_http_agent()
        .post(url)
        .timeout(timeout)
        .set("Content-Type", "application/json");
    if !api_key.is_empty() {
        req = req.set("Authorization", &format!("Bearer {api_key}"));
    }

    let resp = req.send_string(&body.to_string()).map_err(|e| {
        if is_cancelled(cancel_flag) {
            return "cancelled".to_string();
        }
        let raw = redact_url_secrets(&e.to_string());
        if is_timeout_error(&e) {
            format!("HTTP request timed out: {raw}")
        } else {
            format!("HTTP request failed: {raw}")
        }
    })?;

    if is_cancelled(cancel_flag) {
        drop(resp);
        return Err("cancelled".to_string());
    }

    let is_sse = resp
        .content_type()
        .eq_ignore_ascii_case("text/event-stream");
    let mut reader = resp.into_reader();
    let mut chunk = [0u8; 4096];

    if is_sse {
        let mut line_buf = Vec::new();
        let mut assembled = String::new();
        let mut saw_choice = false;
        let mut done = false;

        loop {
            if is_cancelled(cancel_flag) {
                drop(reader);
                return Err("cancelled".to_string());
            }
            match reader.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    line_buf.extend_from_slice(&chunk[..n]);
                    while let Some(nl_pos) = line_buf.iter().position(|&b| b == b'\n') {
                        let raw_line: Vec<u8> = line_buf.drain(..=nl_pos).collect();
                        let line_str = String::from_utf8_lossy(&raw_line);
                        if parse_sse_data_line(&line_str, &mut assembled, &mut saw_choice) {
                            done = true;
                            break;
                        }
                    }
                    if done {
                        break;
                    }
                }
                Err(e) if is_socket_read_timeout(&e) => {
                    if is_cancelled(cancel_flag) {
                        drop(reader);
                        return Err("cancelled".to_string());
                    }
                    if Instant::now() >= deadline {
                        drop(reader);
                        return Err(format!("HTTP read timed out: {e}"));
                    }
                }
                Err(e) => {
                    if is_cancelled(cancel_flag) {
                        return Err("cancelled".to_string());
                    }
                    return Err(format!("HTTP read failed: {e}"));
                }
            }
        }

        if !done && !line_buf.is_empty() {
            let line_str = String::from_utf8_lossy(&line_buf);
            let _ = parse_sse_data_line(&line_str, &mut assembled, &mut saw_choice);
        }

        if is_cancelled(cancel_flag) {
            return Err("cancelled".to_string());
        }

        if saw_choice || allow_empty || !assembled.is_empty() {
            Ok(strip_think_tags(&assembled))
        } else {
            Err("LLM response missing choices[0].message.content".to_string())
        }
    } else {
        let mut raw_bytes = Vec::new();
        loop {
            if is_cancelled(cancel_flag) {
                drop(reader);
                return Err("cancelled".to_string());
            }
            match reader.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => raw_bytes.extend_from_slice(&chunk[..n]),
                Err(e) if is_socket_read_timeout(&e) => {
                    if is_cancelled(cancel_flag) {
                        drop(reader);
                        return Err("cancelled".to_string());
                    }
                    if Instant::now() >= deadline {
                        drop(reader);
                        return Err(format!("HTTP read timed out: {e}"));
                    }
                }
                Err(e) => {
                    if is_cancelled(cancel_flag) {
                        return Err("cancelled".to_string());
                    }
                    return Err(format!("HTTP read failed: {e}"));
                }
            }
        }
        if is_cancelled(cancel_flag) {
            return Err("cancelled".to_string());
        }
        let val = serde_json::from_slice::<Value>(&raw_bytes)
            .map_err(|e| format!("invalid JSON response: {e}"))?;
        match val
            .pointer("/choices/0/message/content")
            .and_then(|v| v.as_str())
            .map(strip_think_tags)
        {
            Some(text) => Ok(text),
            None if allow_empty => Ok(String::new()),
            None => Err("LLM response missing choices[0].message.content".to_string()),
        }
    }
}

fn is_local_openai_compat(base: &str) -> bool {
    let lower = base.trim().to_ascii_lowercase();
    lower.contains("://localhost") || lower.contains("://127.0.0.1") || lower.contains("://[::1]")
}

fn resolve_openai_chat_url(base: &str) -> String {
    let b = base.trim().trim_end_matches('/');
    if b.ends_with("/chat/completions") {
        b.to_string()
    } else if b.ends_with("/v1") || b.ends_with("/v1beta") || b.ends_with("/openai") {
        format!("{b}/chat/completions")
    } else {
        format!("{b}/v1/chat/completions")
    }
}

fn is_raw_completions_url(base: &str) -> bool {
    let b = base.trim().trim_end_matches('/').to_ascii_lowercase();
    (b.ends_with("/completions") && !b.ends_with("/chat/completions")) || b.ends_with("/completion")
}

fn sanitize_raw_completion(raw: &str, truncated: bool) -> String {
    let mut s = raw.trim_end_matches(['\r', '\n']).to_string();
    if s.is_empty() {
        return s;
    }

    // 1. Cut 6+ identical consecutive characters (e.g. "000000", "      ").
    let chars: Vec<char> = s.chars().collect();
    if chars.len() >= 6 {
        let mut run = 1usize;
        for i in 1..chars.len() {
            if chars[i] == chars[i - 1] {
                run += 1;
                if run >= 6 {
                    let cut = i + 1 - run;
                    s = chars[..cut].iter().collect();
                    break;
                }
            } else {
                run = 1;
            }
        }
    }

    // 2. Cut immediate repetition of any 3..=12 char phrase (2+ consecutive occurrences).
    let chars: Vec<char> = s.chars().collect();
    'outer: for pat_len in 3..=12 {
        if chars.len() < pat_len * 2 {
            continue;
        }
        for i in 0..=(chars.len() - pat_len * 2) {
            if chars[i..i + pat_len] == chars[i + pat_len..i + pat_len * 2] {
                s = chars[..i + pat_len].iter().collect();
                break 'outer;
            }
        }
    }

    // 3. When hit max_tokens (truncated), trim back to last natural boundary if reasonably long.
    if truncated {
        let trimmed = s.trim_end();
        let best_end = trimmed
            .rfind(['。', '！', '？'])
            .map(|idx| idx + trimmed[idx..].chars().next().map_or(0, char::len_utf8))
            .or_else(|| {
                trimmed
                    .rfind(['、', ',', ' '])
                    .filter(|&idx| trimmed[..idx].chars().count() >= 4)
            });
        if let Some(end) = best_end {
            s = trimmed[..end].to_string();
        }
    }

    s.trim_end_matches(['\r', '\n']).to_string()
}

fn query_raw_completion_sync(prompt: &str, cfg: &LlmConfig) -> Result<String, String> {
    let url = cfg.resolved_base_url();
    let model = cfg.resolved_model();
    let api_key = cfg.resolved_api_key();
    let body = json!({
        "model": model,
        "prompt": prompt,
        "temperature": cfg.temperature.unwrap_or(0.0),
        "repeat_penalty": 1.05,
        "max_tokens": cfg.max_tokens.unwrap_or(24),
        "stop": ["\n\n"],
        "logprobs": 1
    });
    let mut req = http_post_with_timeout(&url, Duration::from_secs(15));
    if !api_key.is_empty() {
        req = req.set("Authorization", &format!("Bearer {api_key}"));
    }
    let val = send_json_post(req, &body)?;
    if let Some(lp_arr) = val
        .pointer("/choices/0/logprobs/content")
        .and_then(|v| v.as_array())
    {
        let mut sum = 0.0_f64;
        let mut cnt = 0usize;
        for item in lp_arr {
            if let Some(lp) = item.get("logprob").and_then(|v| v.as_f64()) {
                sum += lp;
                cnt += 1;
            }
        }
        if cnt > 0 && (sum / cnt as f64) < -1.1 {
            return Ok(String::new());
        }
    }
    let truncated = val
        .pointer("/choices/0/finish_reason")
        .and_then(|v| v.as_str())
        .map(|r| r == "length")
        .unwrap_or(false);
    val.pointer("/choices/0/text")
        .or_else(|| val.get("content"))
        .and_then(|v| v.as_str())
        .map(|s| sanitize_raw_completion(s, truncated))
        .ok_or_else(|| "Completion response missing choices[0].text".to_string())
}

fn extract_gemini_text(val: &Value) -> Option<String> {
    let parts = val.pointer("/candidates/0/content/parts")?.as_array()?;
    let mut non_thought = String::new();
    let mut all_text = String::new();
    for part in parts {
        if let Some(t) = part.get("text").and_then(|v| v.as_str()) {
            all_text.push_str(t);
            if part.get("thought").and_then(|v| v.as_bool()) != Some(true) {
                non_thought.push_str(t);
            }
        }
    }
    let chosen = if !non_thought.trim().is_empty() {
        non_thought
    } else {
        all_text
    };
    let cleaned = strip_think_tags(&chosen);
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn strip_think_tags(s: &str) -> String {
    let mut out = s.to_string();
    while let Some(start) = out.find("<think>") {
        if let Some(rel_end) = out[start..].find("</think>") {
            let end = start + rel_end + "</think>".len();
            out.replace_range(start..end, "");
        } else {
            out.truncate(start);
            break;
        }
    }
    out.trim().to_string()
}

/// Sends a text prompt to the configured LLM endpoint with a custom timeout.
pub fn query_llm_sync_with_timeout(
    prompt: &str,
    cfg: &LlmConfig,
    timeout: Duration,
) -> Result<String, String> {
    query_llm_sync_with_data_dir(prompt, cfg, timeout, None, None)
}

/// Sends a text prompt to the configured LLM endpoint with an optional `data_dir`
/// for resolving managed `syki-lite://local` sidecar models and an optional `cancel_flag`.
pub fn query_llm_sync_with_data_dir(
    prompt: &str,
    cfg: &LlmConfig,
    timeout: Duration,
    data_dir: Option<&std::path::Path>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<String, String> {
    if is_cancelled(cancel_flag) {
        return Err("cancelled".to_string());
    }

    let provider = cfg.resolved_provider();
    let mut base = cfg.resolved_base_url();
    let model = cfg.resolved_model();
    let api_key = cfg.resolved_api_key();
    let _lite_lease = if crate::lite_sidecar::is_syki_lite_target(&provider, &base) {
        let lease = crate::lite_sidecar::ensure_lite_server(&model, data_dir)?;
        base = lease.url().to_string();
        Some(lease)
    } else {
        None
    };

    if is_cancelled(cancel_flag) {
        return Err("cancelled".to_string());
    }

    let sys_prompt = cfg.system_prompt.trim();

    if provider == "ollama" {
        let url = format!("{base}/api/chat");
        let mut messages = Vec::new();
        if !sys_prompt.is_empty() {
            messages.push(json!({ "role": "system", "content": sys_prompt }));
        }
        messages.push(json!({ "role": "user", "content": prompt }));
        let body = json!({
            "model": model,
            "stream": false,
            "messages": messages
        });
        let val = send_json_post(http_post_with_timeout(&url, timeout), &body)?;
        return val
            .pointer("/message/content")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .ok_or_else(|| "Ollama response missing message.content".to_string());
    }

    if provider == "anthropic" {
        let url = format!("{base}/messages");
        let mut body = json!({
            "model": model,
            "max_tokens": cfg.max_tokens.unwrap_or(2048),
            "messages": [{ "role": "user", "content": prompt }]
        });
        if !sys_prompt.is_empty() {
            body["system"] = json!(sys_prompt);
        }
        let mut req = http_post_with_timeout(&url, timeout).set("anthropic-version", "2023-06-01");
        if !api_key.is_empty() {
            req = req.set("x-api-key", &api_key);
        }
        let val = send_json_post(req, &body)?;
        return val
            .pointer("/content/0/text")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .ok_or_else(|| "Anthropic response missing content[0].text".to_string());
    }

    if (base.contains("googleapis.com") && !base.contains("/openai")) || provider == "gemini" {
        let root = resolve_gemini_root(&base);
        let clean_model = model.trim_start_matches("models/");
        let url = format!("{root}/v1beta/models/{clean_model}:generateContent");
        let mut body = json!({
            "contents": [{
                "role": "user",
                "parts": [{ "text": prompt }]
            }]
        });
        if !sys_prompt.is_empty() {
            body["systemInstruction"] = json!({
                "parts": [{ "text": sys_prompt }]
            });
        }
        let mut gen_cfg = json!({});
        if let Some(t) = cfg.temperature {
            gen_cfg["temperature"] = json!(t);
        }
        if let Some(m) = cfg.max_tokens {
            gen_cfg["maxOutputTokens"] = json!(m);
            if clean_model.starts_with("gemini-2.5") && m <= 1024 {
                gen_cfg["thinkingConfig"] = json!({ "thinkingBudget": 0 });
            }
        }
        if !gen_cfg.as_object().map(|o| o.is_empty()).unwrap_or(true) {
            body["generationConfig"] = gen_cfg;
        }
        let mut req = http_post_with_timeout(&url, timeout);
        if !api_key.is_empty() {
            req = req.set("x-goog-api-key", &api_key);
        }
        let val = send_json_post(req, &body)?;
        return extract_gemini_text(&val).ok_or_else(|| {
            "Gemini response missing candidates[0].content.parts[0].text".to_string()
        });
    }

    // OpenAI-compatible (`/chat/completions`, works for OpenAI, Gemini OpenAI-compat, LM Studio, Strata)
    let url = resolve_openai_chat_url(&base);
    let local_compat = is_local_openai_compat(&base);

    // 2-stage JSON decoding (arXiv:2610.35328 Hollow Rescue mitigation):
    // Stage A: <=24 tokens brief API selection -> Stage B: strict JSON Schema locked decoding.
    if cfg.two_stage_json == Some(true) {
        if is_cancelled(cancel_flag) {
            return Err("cancelled".to_string());
        }

        let mut stage_a_msgs = Vec::new();
        if !sys_prompt.is_empty() {
            stage_a_msgs.push(json!({ "role": "system", "content": sys_prompt }));
        }
        stage_a_msgs.push(json!({
            "role": "user",
            "content": format!(
                "{prompt}\n\n使うAPI名(knowledge.searchSemantic, knowledge.notes.append, exec.shell, ui.diffConfirm, exec.render.mermaidToPng)だけを短く1行で挙げてください。"
            )
        }));
        let mut body_a = json!({
            "model": model,
            "messages": stage_a_msgs,
            "temperature": 0.0,
            "max_tokens": 24
        });
        let hint = if local_compat {
            body_a["chat_template_kwargs"] = json!({ "enable_thinking": false });
            body_a["stream"] = json!(true);
            send_local_openai_streaming_post(&url, &api_key, &body_a, timeout, cancel_flag, true)?
        } else {
            let mut req_a = http_post_with_timeout(&url, timeout);
            if !api_key.is_empty() {
                req_a = req_a.set("Authorization", &format!("Bearer {api_key}"));
            }
            let val_a = send_json_post(req_a, &body_a)?;
            val_a
                .pointer("/choices/0/message/content")
                .and_then(|v| v.as_str())
                .map(strip_think_tags)
                .unwrap_or_default()
        };

        if is_cancelled(cancel_flag) {
            return Err("cancelled".to_string());
        }

        let schema = cfg
            .json_schema
            .clone()
            .unwrap_or_else(default_action_plan_schema);
        let mut stage_b_msgs = Vec::new();
        if !sys_prompt.is_empty() {
            stage_b_msgs.push(json!({ "role": "system", "content": sys_prompt }));
        }
        stage_b_msgs.push(json!({ "role": "user", "content": prompt }));
        if !hint.trim().is_empty() {
            stage_b_msgs.push(json!({ "role": "assistant", "content": hint.trim() }));
            stage_b_msgs.push(json!({ "role": "user", "content": "上記のAPIを使って1行JSONのみを出力してください。" }));
        }
        let mut body_b = json!({
            "model": model,
            "messages": stage_b_msgs,
            "temperature": 0.0,
            "max_tokens": cfg.max_tokens.unwrap_or(512),
            "response_format": {
                "type": "json_schema",
                "json_schema": {
                    "name": "syki_action_plan",
                    "strict": true,
                    "schema": schema
                }
            }
        });
        if local_compat {
            body_b["chat_template_kwargs"] = json!({ "enable_thinking": false });
            body_b["stream"] = json!(true);
            return send_local_openai_streaming_post(
                &url,
                &api_key,
                &body_b,
                timeout,
                cancel_flag,
                false,
            );
        }
        let mut req_b = http_post_with_timeout(&url, timeout);
        if !api_key.is_empty() {
            req_b = req_b.set("Authorization", &format!("Bearer {api_key}"));
        }
        let val_b = send_json_post(req_b, &body_b)?;
        return val_b
            .pointer("/choices/0/message/content")
            .and_then(|v| v.as_str())
            .map(strip_think_tags)
            .ok_or_else(|| "LLM response missing choices[0].message.content".to_string());
    }

    if is_cancelled(cancel_flag) {
        return Err("cancelled".to_string());
    }

    let mut messages = Vec::new();
    if !sys_prompt.is_empty() {
        messages.push(json!({ "role": "system", "content": sys_prompt }));
    }
    messages.push(json!({ "role": "user", "content": prompt }));
    let mut body = json!({
        "model": model,
        "messages": messages
    });
    if local_compat {
        body["chat_template_kwargs"] = json!({ "enable_thinking": false });
    }
    if let Some(t) = cfg.temperature {
        body["temperature"] = json!(t);
    }
    if let Some(m) = cfg.max_tokens {
        body["max_tokens"] = json!(m);
    }
    if let Some(schema) = &cfg.json_schema {
        body["response_format"] = json!({
            "type": "json_schema",
            "json_schema": {
                "name": "syki_json_output",
                "strict": true,
                "schema": schema
            }
        });
    }
    if local_compat {
        body["stream"] = json!(true);
        return send_local_openai_streaming_post(
            &url,
            &api_key,
            &body,
            timeout,
            cancel_flag,
            false,
        );
    }
    let mut req = http_post_with_timeout(&url, timeout);
    if !api_key.is_empty() {
        req = req.set("Authorization", &format!("Bearer {api_key}"));
    }
    let val = send_json_post(req, &body)?;
    val.pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .map(strip_think_tags)
        .ok_or_else(|| "LLM response missing choices[0].message.content".to_string())
}

/// Sends a text prompt to the configured LLM endpoint and returns assistant text.
pub fn query_llm_sync(prompt: &str, cfg: &LlmConfig) -> Result<String, String> {
    query_llm_sync_with_timeout(prompt, cfg, Duration::from_secs(60))
}

/// Sends a Vision AI OCR / multimodal image prompt (AI-only; no WinRT OCR).
pub fn query_vision_sync(
    prompt: &str,
    base64_data: &str,
    mime_type: &str,
    cfg: &LlmConfig,
) -> Result<String, String> {
    let provider = cfg.resolved_provider();
    let base = cfg.resolved_base_url();
    let model = cfg.resolved_model();
    let api_key = cfg.resolved_api_key();
    let mime = if mime_type.trim().is_empty() {
        "image/png"
    } else {
        mime_type.trim()
    };
    let clean_b64 = base64_data
        .split(";base64,")
        .last()
        .unwrap_or(base64_data)
        .trim();

    if provider == "ollama" {
        let url = format!("{base}/api/chat");
        let body = json!({
            "model": model,
            "stream": false,
            "messages": [{
                "role": "user",
                "content": prompt,
                "images": [clean_b64]
            }]
        });
        let val = send_json_post(http_post(&url), &body)?;
        return val
            .pointer("/message/content")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .ok_or_else(|| "Ollama vision response missing message.content".to_string());
    }

    let is_gemini = base.contains("googleapis.com")
        || base.trim_end_matches('/').ends_with("/v1beta")
        || (provider == "gemini");
    if is_gemini {
        let root = resolve_gemini_root(&base);
        let clean_model = model.trim_start_matches("models/");
        let url = format!("{root}/v1beta/models/{clean_model}:generateContent");
        let body = json!({
            "contents": [{
                "parts": [
                    { "text": prompt },
                    { "inline_data": { "mime_type": mime, "data": clean_b64 } }
                ]
            }]
        });
        let mut req = http_post(&url);
        if !api_key.is_empty() {
            req = req.set("x-goog-api-key", &api_key);
        }
        let val = send_json_post(req, &body)?;
        return extract_gemini_text(&val).ok_or_else(|| {
            "Gemini vision response missing candidates[0].content.parts[0].text".to_string()
        });
    }

    let data_url = format!("data:{mime};base64,{clean_b64}");
    let url = resolve_openai_chat_url(&base);
    let mut body = json!({
        "model": model,
        "messages": [{
            "role": "user",
            "content": [
                { "type": "text", "text": prompt },
                { "type": "image_url", "image_url": { "url": data_url } }
            ]
        }]
    });
    if is_local_openai_compat(&base) {
        body["chat_template_kwargs"] = json!({ "enable_thinking": false });
    }
    let mut req = http_post(&url);
    if !api_key.is_empty() {
        req = req.set("Authorization", &format!("Bearer {api_key}"));
    }
    let val = send_json_post(req, &body)?;
    val.pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .map(strip_think_tags)
        .ok_or_else(|| "Vision LLM response missing choices[0].message.content".to_string())
}

pub fn autocomplete_async(
    req_id: String,
    prefix: String,
    suffix: String,
    config_json: String,
    data_dir: PathBuf,
    sender: Option<EventSender>,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
) {
    std::thread::spawn(move || {
        let _task_guard = task_guard;
        let mut cfg = LlmConfig::from_json_str(&config_json);
        let tail: String = prefix
            .chars()
            .rev()
            .take(600)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        let (suggestion, error) = if crate::ghost::is_managed_ghost_target(
            &cfg.base_url,
            &cfg.model,
        ) {
            match crate::ghost::ensure_running_url(&data_dir) {
                Ok(lease) => {
                    cfg.base_url = lease.url().to_string();
                    match query_raw_completion_sync(&tail, &cfg) {
                        Ok(text) => (text, String::new()),
                        Err(err) => (String::new(), err),
                    }
                }
                Err(err) => (String::new(), err),
            }
        } else if is_raw_completions_url(&cfg.resolved_base_url()) {
            match query_raw_completion_sync(&tail, &cfg) {
                Ok(text) => (text, String::new()),
                Err(err) => (String::new(), err),
            }
        } else {
            let head: String = suffix.chars().take(400).collect();
            let prompt = format!(
                "Continue the markdown text naturally at <CURSOR>. Reply ONLY with the continuation text (no markdown fences, no explanation).\n\n{tail}<CURSOR>{head}"
            );
            match query_llm_sync(&prompt, &cfg) {
                Ok(text) => (text, String::new()),
                Err(err) => (String::new(), err),
            }
        };
        if let Some(tx) = sender {
            tx(RpcEvent {
                topic: "autocomplete:result".to_string(),
                payload: json!({ "reqId": req_id, "suggestion": suggestion, "error": error }),
            });
        }
    });
}

pub fn query_vision_async(
    req_id: String,
    prompt: String,
    base64_data: String,
    mime_type: String,
    config_json: String,
    sender: Option<EventSender>,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
) {
    std::thread::spawn(move || {
        let _task_guard = task_guard;
        let cfg = LlmConfig::from_json_str(&config_json);
        let (result, error) = match query_vision_sync(&prompt, &base64_data, &mime_type, &cfg) {
            Ok(text) => (text, String::new()),
            Err(err) => (String::new(), err),
        };
        if let Some(tx) = sender {
            tx(RpcEvent {
                topic: "llm:result".to_string(),
                payload: json!({ "reqId": req_id, "result": result, "error": error }),
            });
        }
    });
}

fn ext_for_image_mime(mime: &str) -> &'static str {
    match mime.trim().to_ascii_lowercase().as_str() {
        "image/jpeg" | "image/jpg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => "png",
    }
}

fn save_generated_image_markdown(
    data_dir: &Path,
    allowed_roots: &[PathBuf],
    note_path: &str,
    mime: &str,
    b64_data: &str,
) -> Result<String, String> {
    let trimmed_note = note_path.trim();
    let base_dir = if trimmed_note.is_empty() {
        String::new()
    } else {
        Path::new(trimmed_note)
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default()
    };
    let asset = crate::assets_store::save_asset(
        data_dir,
        allowed_roots,
        &base_dir,
        ext_for_image_mime(mime),
        b64_data,
    )?;
    let target = if !asset.rel_path.is_empty() {
        asset.rel_path
    } else {
        asset.file_url
    };
    let safe = target
        .replace('\\', "/")
        .replace('%', "%25")
        .replace(' ', "%20")
        .replace('(', "%28")
        .replace(')', "%29");
    Ok(format!("![Generated Image]({safe})"))
}

#[allow(clippy::too_many_arguments)]
pub fn generate_image_async(
    req_id: String,
    prompt: String,
    config_json: String,
    note_path: String,
    data_dir: PathBuf,
    allowed_roots: Vec<PathBuf>,
    sender: Option<EventSender>,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
) {
    std::thread::spawn(move || {
        let _task_guard = task_guard;
        let cfg = LlmConfig::from_json_str(&config_json);
        let raw_cfg: Value = serde_json::from_str(&config_json).unwrap_or_else(|_| json!({}));
        let base = cfg.resolved_base_url();
        let api_key = cfg.resolved_api_key();
        let model = if cfg.model.trim().is_empty() {
            "gemini-3.1-flash-lite-image"
        } else {
            cfg.model.trim()
        };
        let is_gemini = model.starts_with("gemini")
            || base.contains("googleapis.com")
            || cfg.resolved_provider() == "gemini";

        let (result, error) = if is_gemini {
            let root = if base.contains("googleapis.com") {
                resolve_gemini_root(&base)
            } else {
                "https://generativelanguage.googleapis.com"
            };
            let clean_model = model.trim_start_matches("models/");
            let url = format!("{root}/v1beta/models/{clean_model}:generateContent");
            let mut gen_cfg = json!({
                "responseModalities": ["IMAGE", "TEXT"]
            });
            if let Some(ar) = raw_cfg
                .get("aspectRatio")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                gen_cfg["imageConfig"] = json!({ "aspectRatio": ar });
            }
            let body = json!({
                "contents": [{ "role": "user", "parts": [{ "text": prompt }] }],
                "generationConfig": gen_cfg
            });
            let mut req = http_post(&url);
            if !api_key.is_empty() {
                req = req.set("x-goog-api-key", &api_key);
            }
            match send_json_post(req, &body) {
                Ok(val) => {
                    let found = val
                        .pointer("/candidates/0/content/parts")
                        .and_then(|p| p.as_array())
                        .and_then(|parts| {
                            parts.iter().find_map(|part| {
                                let inline =
                                    part.get("inlineData").or_else(|| part.get("inline_data"))?;
                                let data = inline.get("data")?.as_str()?;
                                let mime = inline
                                    .get("mimeType")
                                    .or_else(|| inline.get("mime_type"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("image/png");
                                Some((mime.to_string(), data.to_string()))
                            })
                        });
                    match found {
                        Some((mime, data)) => {
                            match save_generated_image_markdown(
                                &data_dir,
                                &allowed_roots,
                                &note_path,
                                &mime,
                                &data,
                            ) {
                                Ok(md) => (md, String::new()),
                                Err(e) => (
                                    String::new(),
                                    format!("failed to save generated image: {e}"),
                                ),
                            }
                        }
                        None => (
                            String::new(),
                            "Gemini image response missing inlineData".to_string(),
                        ),
                    }
                }
                Err(e) => (String::new(), format!("image generation failed: {e}")),
            }
        } else {
            let url = format!("{base}/images/generations");
            let body = json!({
                "model": model,
                "prompt": prompt,
                "n": 1,
                "response_format": "b64_json"
            });
            let mut req = http_post(&url);
            if !api_key.is_empty() {
                req = req.set("Authorization", &format!("Bearer {api_key}"));
            }
            match send_json_post(req, &body) {
                Ok(val) => {
                    if let Some(b64) = val.pointer("/data/0/b64_json").and_then(|v| v.as_str()) {
                        match save_generated_image_markdown(
                            &data_dir,
                            &allowed_roots,
                            &note_path,
                            "image/png",
                            b64,
                        ) {
                            Ok(md) => (md, String::new()),
                            Err(e) => (
                                String::new(),
                                format!("failed to save generated image: {e}"),
                            ),
                        }
                    } else if let Some(u) = val.pointer("/data/0/url").and_then(|v| v.as_str()) {
                        (format!("![Generated Image]({u})"), String::new())
                    } else {
                        (
                            String::new(),
                            "image response missing b64_json/url".to_string(),
                        )
                    }
                }
                Err(e) => (String::new(), format!("image generation failed: {e}")),
            }
        };
        if let Some(tx) = sender {
            tx(RpcEvent {
                topic: "llm:result".to_string(),
                payload: json!({ "reqId": req_id, "result": result, "error": error }),
            });
        }
    });
}

pub fn process_dropped_media_async(
    req_id: String,
    _file_name: String,
    mime_type: String,
    base64_data: String,
    vision_config_json: String,
    sender: Option<EventSender>,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
) {
    std::thread::spawn(move || {
        let _task_guard = task_guard;
        let cfg = LlmConfig::from_json_str(&vision_config_json);
        let (text, error) = if mime_type.starts_with("image/") || mime_type.is_empty() {
            match query_vision_sync(
                "Extract all readable text and key structure from this image in Markdown.",
                &base64_data,
                &mime_type,
                &cfg,
            ) {
                Ok(t) => (t, String::new()),
                Err(e) => (String::new(), e),
            }
        } else {
            (
                String::new(),
                format!("unsupported dropped media mimeType: {mime_type}"),
            )
        };
        if let Some(tx) = sender {
            tx(RpcEvent {
                topic: "media:dropped".to_string(),
                payload: json!({ "reqId": req_id, "text": text, "error": error }),
            });
        }
    });
}

/// Evaluates an LLM-generated CLI command against `PolicyDecisionEngine` and
/// secondary defense-in-depth `validate_cli_command`, returning structured
/// validation and policy metadata for the frontend.
pub fn evaluate_generated_cli_command(cmd: &str, policy: &Mutex<PolicyDecisionEngine>) -> Value {
    let parsed = match parse_cli_command(cmd) {
        Ok(p) => p,
        Err(reason) => {
            let decision = policy
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .evaluate_program_exec("", &[]);
            return json!({
                "isBlocked": true,
                "isWarning": false,
                "reason": reason,
                "policyVerdict": decision.verdict,
                "policyDecision": decision
            });
        }
    };

    let (program, args) = parsed.policy_target();
    let decision = policy
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .evaluate_program_exec(program, &args);

    if let Err(reason) = validate_cli_command(cmd) {
        return json!({
            "isBlocked": true,
            "isWarning": false,
            "reason": reason,
            "policyVerdict": decision.verdict,
            "policyDecision": decision
        });
    }

    match decision.verdict {
        PolicyVerdict::Deny => json!({
            "isBlocked": true,
            "isWarning": false,
            "reason": decision.reason,
            "policyVerdict": decision.verdict,
            "policyDecision": decision
        }),
        PolicyVerdict::Ask => json!({
            "isBlocked": false,
            "isWarning": true,
            "reason": decision.reason,
            "policyVerdict": decision.verdict,
            "policyDecision": decision
        }),
        PolicyVerdict::Allow => json!({
            "isBlocked": false,
            "isWarning": false,
            "reason": "",
            "policyVerdict": decision.verdict,
            "policyDecision": decision
        }),
    }
}

pub fn generate_cli_command_async(
    req_id: String,
    prompt_text: String,
    config_json: String,
    context_meta_json: String,
    policy: Arc<Mutex<PolicyDecisionEngine>>,
    sender: Option<EventSender>,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
) {
    std::thread::spawn(move || {
        let _task_guard = task_guard;
        let cfg = LlmConfig::from_json_str(&config_json);
        let prompt = format!(
            "Return ONLY a single-line CLI filter command for Windows (prefer a direct executable without cmd.exe shell wrappers; no markdown, no explanation).\nContext: {context_meta_json}\nRequest: {prompt_text}"
        );
        let (command, error, validation) = match query_llm_sync(&prompt, &cfg) {
            Ok(raw) => {
                let cmd = raw
                    .lines()
                    .map(str::trim)
                    .find(|l| !l.is_empty() && !l.starts_with("```"))
                    .unwrap_or("")
                    .to_string();
                let validation = evaluate_generated_cli_command(&cmd, &policy);
                (cmd, String::new(), validation)
            }
            Err(e) => (String::new(), e, json!({ "isBlocked": false })),
        };
        if let Some(tx) = sender {
            tx(RpcEvent {
                topic: "cli:command".to_string(),
                payload: json!({
                    "reqId": req_id,
                    "command": command,
                    "error": error,
                    "validation": validation
                }),
            });
        }
    });
}

/// Default timeout (8 seconds) for fast Decision model calls.
pub const DEFAULT_DECISION_TIMEOUT_MS: u64 = 8_000;

/// Configuration for the dedicated Decision model slot (`config.json` `action` compatible).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionConfig {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub temperature: Option<f64>,
    #[serde(default)]
    pub max_tokens: Option<u32>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub model_path: Option<String>,
    #[serde(default)]
    pub runtime_path: Option<String>,
    #[serde(default)]
    pub threads: Option<usize>,
    #[serde(default)]
    pub side_effect_temp: Option<f64>,
    #[serde(default)]
    pub side_effect_threshold: Option<f64>,
    #[serde(default)]
    pub verify_sha256: Option<bool>,
}

impl DecisionConfig {
    pub fn from_json_str(raw: &str) -> Self {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed == "null" {
            return Self::default();
        }
        serde_json::from_str(trimmed).unwrap_or_default()
    }

    pub fn to_llm_config(&self) -> LlmConfig {
        if self.enabled == Some(false) {
            return LlmConfig::default();
        }
        LlmConfig {
            provider: self.provider.clone(),
            base_url: self.base_url.clone(),
            model: self.model.clone(),
            api_key: self.api_key.clone(),
            system_prompt: String::new(),
            temperature: self.temperature,
            max_tokens: self.max_tokens,
            ..Default::default()
        }
    }

    pub fn resolved_timeout(&self) -> Duration {
        let ms = self
            .timeout_ms
            .filter(|&v| v > 0)
            .unwrap_or(DEFAULT_DECISION_TIMEOUT_MS);
        Duration::from_millis(ms)
    }

    /// Clears caller-supplied local executable/model path overrides and SHA-256 opt-outs
    /// so managed `syki-decision` always resolves from trusted app-owned directories
    /// with mandatory SHA-256 verification.
    pub fn strip_untrusted_overrides(&mut self) {
        self.model_path = None;
        self.runtime_path = None;
        self.verify_sha256 = None;
    }
}

/// Candidate choice passed to the Decision model.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DecisionChoice {
    pub id: String,
    #[serde(default)]
    pub description: String,
}

/// Structured result emitted on `llm:decisionResult`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DecisionResult {
    pub req_id: String,
    pub choice_id: String,
    #[serde(default)]
    pub reason: Option<String>,
    pub by: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_prob: Option<f64>,
}

pub(crate) fn is_cancelled(cancel_flag: Option<&AtomicBool>) -> bool {
    cancel_flag
        .map(|f| f.load(Ordering::SeqCst))
        .unwrap_or(false)
}

impl DecisionResult {
    pub(crate) fn cancelled_before_request(req_id: &str, fallback: &str) -> Self {
        Self {
            req_id: req_id.to_string(),
            choice_id: fallback.to_string(),
            reason: Some("cancelled before request".to_string()),
            by: "cancelled".to_string(),
            ok: false,
            top_prob: None,
        }
    }

    pub(crate) fn cancelled(req_id: &str, fallback: &str) -> Self {
        Self {
            req_id: req_id.to_string(),
            choice_id: fallback.to_string(),
            reason: Some("cancelled".to_string()),
            by: "cancelled".to_string(),
            ok: false,
            top_prob: None,
        }
    }

    pub(crate) fn fallback(req_id: &str, fallback: &str, reason: impl Into<String>) -> Self {
        Self {
            req_id: req_id.to_string(),
            choice_id: fallback.to_string(),
            reason: Some(reason.into()),
            by: "fallback".to_string(),
            ok: false,
            top_prob: None,
        }
    }

    pub(crate) fn from_error(req_id: &str, fallback: &str, err: impl Into<String>) -> Self {
        let reason = err.into();
        let by = if is_timeout_message(&reason) {
            "timeout"
        } else {
            "fallback"
        };
        Self {
            req_id: req_id.to_string(),
            choice_id: fallback.to_string(),
            reason: Some(reason),
            by: by.to_string(),
            ok: false,
            top_prob: None,
        }
    }

    pub(crate) fn from_std_error(
        req_id: &str,
        fallback: &str,
        err: &(dyn std::error::Error + 'static),
    ) -> Self {
        let by = if is_timeout_error(err) {
            "timeout"
        } else {
            "fallback"
        };
        Self {
            req_id: req_id.to_string(),
            choice_id: fallback.to_string(),
            reason: Some(err.to_string()),
            by: by.to_string(),
            ok: false,
            top_prob: None,
        }
    }
}

/// Thread-safe cancellation registry keyed by `req_id`.
#[derive(Debug, Default, Clone)]
pub struct LlmCancelRegistry {
    flags: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

impl LlmCancelRegistry {
    pub fn new() -> Self {
        Self {
            flags: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Registers a new cancellation flag for `req_id` and returns it.
    pub fn register(&self, req_id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut map) = self.flags.lock() {
            map.insert(req_id.to_string(), Arc::clone(&flag));
        }
        flag
    }

    /// Marks `req_id` as cancelled. Returns `true` if the request was active.
    pub fn cancel(&self, req_id: &str) -> bool {
        if let Ok(map) = self.flags.lock() {
            if let Some(flag) = map.get(req_id) {
                flag.store(true, Ordering::SeqCst);
                return true;
            }
        }
        false
    }

    /// Removes `req_id` from the registry once the worker finishes.
    pub fn finish(&self, req_id: &str) {
        if let Ok(mut map) = self.flags.lock() {
            map.remove(req_id);
        }
    }

    /// Returns whether `req_id` is currently marked cancelled.
    #[cfg(test)]
    fn is_cancelled(&self, req_id: &str) -> bool {
        if let Ok(map) = self.flags.lock() {
            if let Some(flag) = map.get(req_id) {
                return flag.load(Ordering::SeqCst);
            }
        }
        false
    }

    /// Number of currently tracked in-flight requests.
    pub fn active_count(&self) -> usize {
        self.flags.lock().map(|m| m.len()).unwrap_or(0)
    }
}

struct CancelGuard {
    registry: Option<Arc<LlmCancelRegistry>>,
    req_id: String,
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        if let Some(reg) = &self.registry {
            reg.finish(&self.req_id);
        }
    }
}

fn is_llm_config_configured(cfg: &LlmConfig) -> bool {
    !cfg.model.trim().is_empty()
        || !cfg.base_url.trim().is_empty()
        || !cfg.provider.trim().is_empty()
        || !cfg.api_key.trim().is_empty()
}

fn normalize_decision_llm_config(raw: &LlmConfig, fallback_cfg: Option<&LlmConfig>) -> LlmConfig {
    let mut cfg = raw.clone();
    let model_lower = cfg.model.trim().to_ascii_lowercase();
    let base_lower = cfg.base_url.trim().to_ascii_lowercase();

    if cfg.provider.trim().is_empty() {
        if crate::decision::is_syki_decision_target(&cfg.provider, &cfg.base_url, &cfg.model) {
            cfg.provider = "syki-decision".to_string();
        } else if base_lower.contains("11434") || base_lower.contains("ollama") {
            cfg.provider = "ollama".to_string();
        } else if model_lower.starts_with("gemini-")
            || base_lower.contains("generativelanguage.googleapis.com")
        {
            cfg.provider = "gemini".to_string();
        } else if model_lower.starts_with("claude-") || base_lower.contains("anthropic") {
            cfg.provider = "anthropic".to_string();
        } else if model_lower.starts_with("gpt-") || model_lower.starts_with("jev-") {
            cfg.provider = "openai".to_string();
        } else {
            cfg.provider = cfg.resolved_provider();
        }
    }

    if cfg.base_url.trim().is_empty() {
        if cfg.provider.eq_ignore_ascii_case("syki-decision") {
            cfg.base_url = crate::decision::DECISION_PRESET_BASE_URL.to_string();
        } else {
            if model_lower.starts_with("jev-") {
                if let Some(fb) = fallback_cfg {
                    if !fb.base_url.trim().is_empty() {
                        cfg.base_url = fb.base_url.trim().trim_end_matches('/').to_string();
                    }
                }
            }
            if cfg.base_url.trim().is_empty() {
                cfg.base_url = cfg.resolved_base_url();
            }
        }
    }

    if cfg.model.trim().is_empty() {
        if cfg.provider.eq_ignore_ascii_case("syki-decision") {
            cfg.model = crate::decision::DECISION_MODEL_ID.to_string();
        } else if cfg.provider.eq_ignore_ascii_case("gemini") {
            cfg.model = "gemini-decision-1".to_string();
        } else {
            cfg.model = cfg.resolved_model();
        }
    }

    if cfg.api_key.trim().is_empty() {
        if let Some(fb) = fallback_cfg {
            let fb_key = fb.api_key.trim();
            if !fb_key.is_empty() {
                let target_host = normalize_api_host(&cfg.resolved_base_url());
                let fallback_host = normalize_api_host(&fb.resolved_base_url());
                if target_host.is_some() && target_host == fallback_host {
                    cfg.api_key = fb_key.to_string();
                }
            }
        }
    }

    if cfg.temperature.is_none() {
        cfg.temperature = Some(0.0);
    }
    if cfg.max_tokens.is_none() {
        cfg.max_tokens = Some(128);
    }

    cfg
}

/// Statically resolves the Decision model configuration with zero network I/O.
///
/// Priority:
/// 1. Explicit `action_cfg` (`gemini-decision-1`, `jev-latest`, `gpt-6-luna`, Ollama, OpenAI-compat).
/// 2. Fallback to `default_cfg` when `action_cfg` is empty.
/// 3. `None` when both are empty (caller safely degrades to rule/fallback).
pub fn resolve_decision_config(
    action_cfg: &LlmConfig,
    default_cfg: &LlmConfig,
) -> Option<LlmConfig> {
    if is_llm_config_configured(action_cfg) {
        return Some(normalize_decision_llm_config(action_cfg, Some(default_cfg)));
    }
    if is_llm_config_configured(default_cfg) {
        return Some(normalize_decision_llm_config(default_cfg, None));
    }
    None
}

fn strip_code_fences(s: &str) -> String {
    let trimmed = s.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let after_lang = match rest.find('\n') {
            Some(idx) => &rest[idx + 1..],
            None => rest,
        };
        let body = match after_lang.rfind("```") {
            Some(idx) => &after_lang[..idx],
            None => after_lang,
        };
        return body.trim().to_string();
    }
    trimmed.to_string()
}

fn extract_json_candidate(s: &str) -> Option<Value> {
    if let Ok(v) = serde_json::from_str::<Value>(s) {
        return Some(v);
    }
    if let (Some(start), Some(end)) = (s.find('{'), s.rfind('}')) {
        if start < end {
            if let Ok(v) = serde_json::from_str::<Value>(&s[start..=end]) {
                return Some(v);
            }
        }
    }
    None
}

fn match_valid_id<'a>(candidate: &str, valid_ids: &'a [&'a str]) -> Option<&'a str> {
    let cleaned = candidate
        .trim()
        .trim_matches(|c| c == '"' || c == '\'' || c == '`')
        .trim();
    valid_ids.iter().copied().find(|&id| id == cleaned)
}

/// Strictly extracts a choice ID matching `valid_ids` from JSON, fenced JSON, or plain text.
///
/// Returns `(choice_id, reason, used_fallback)`. Any unrecognized or empty output falls back
/// to `fallback` with `used_fallback = true` to prevent hallucinated IDs.
pub fn parse_decision_choice(
    raw: &str,
    valid_ids: &[&str],
    fallback: &str,
) -> (String, Option<String>, bool) {
    if valid_ids.is_empty() {
        return (
            fallback.to_string(),
            Some("no valid choices provided".to_string()),
            true,
        );
    }

    let cleaned = strip_think_tags(raw);
    let unfenced = strip_code_fences(&cleaned);
    if unfenced.is_empty() {
        return (
            fallback.to_string(),
            Some("empty decision response".to_string()),
            true,
        );
    }

    if let Some(val) = extract_json_candidate(&unfenced) {
        if let Some(obj) = val.as_object() {
            let reason = obj
                .get("reason")
                .or_else(|| obj.get("explanation"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);

            let id_field = obj
                .get("choiceId")
                .or_else(|| obj.get("choice_id"))
                .or_else(|| obj.get("choice"))
                .or_else(|| obj.get("id"))
                .or_else(|| obj.get("decision"))
                .and_then(|v| v.as_str());

            if let Some(raw_id) = id_field {
                if let Some(matched) = match_valid_id(raw_id, valid_ids) {
                    return (matched.to_string(), reason, false);
                }
                return (
                    fallback.to_string(),
                    Some(format!("unrecognized choiceId: {}", raw_id.trim())),
                    true,
                );
            }
            return (
                fallback.to_string(),
                Some("decision JSON missing choiceId field".to_string()),
                true,
            );
        } else if let Some(s) = val.as_str() {
            if let Some(matched) = match_valid_id(s, valid_ids) {
                return (matched.to_string(), None, false);
            }
            return (
                fallback.to_string(),
                Some(format!("unrecognized choice string: {}", s.trim())),
                true,
            );
        }
    }

    // Exact match against whole plain-text response
    if let Some(matched) = match_valid_id(&unfenced, valid_ids) {
        return (matched.to_string(), None, false);
    }

    // First-line exact match or `choiceId: <id>` style
    let mut lines = unfenced.lines().map(str::trim).filter(|l| !l.is_empty());
    if let Some(first_line) = lines.next() {
        let rest_reason: Option<String> = {
            let rest: Vec<&str> = lines.collect();
            if rest.is_empty() {
                None
            } else {
                Some(rest.join(" "))
            }
        };

        if let Some(matched) = match_valid_id(first_line, valid_ids) {
            return (matched.to_string(), rest_reason, false);
        }

        if let Some((k, v)) = first_line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            if matches!(
                key.as_str(),
                "choiceid" | "choice_id" | "choice" | "id" | "decision"
            ) {
                if let Some(matched) = match_valid_id(v, valid_ids) {
                    return (matched.to_string(), rest_reason, false);
                }
            }
        }
    }

    (
        fallback.to_string(),
        Some("response did not match any valid choice".to_string()),
        true,
    )
}

fn build_decision_prompt(prompt: &str, choices: &[DecisionChoice]) -> String {
    let mut out = String::from(
        "Select exactly ONE choice ID from the allowed list below. Reply ONLY with a JSON object {\"choiceId\":\"<id>\",\"reason\":\"<short reason>\"}.\n\nAllowed choices:\n",
    );
    for c in choices {
        if c.description.trim().is_empty() {
            out.push_str(&format!("- {}\n", c.id.trim()));
        } else {
            out.push_str(&format!("- {}: {}\n", c.id.trim(), c.description.trim()));
        }
    }
    out.push_str("\nInput:\n");
    out.push_str(prompt);
    out
}

fn is_gemini_decisions_model(cfg: &LlmConfig) -> bool {
    cfg.resolved_model()
        .to_ascii_lowercase()
        .starts_with("gemini-decision")
}

fn gemini_decisions_endpoint(cfg: &LlmConfig) -> String {
    let raw = cfg.base_url.trim().trim_end_matches('/');
    if raw.is_empty()
        || raw
            .to_ascii_lowercase()
            .contains("generativelanguage.googleapis.com")
    {
        "https://generativelanguage.googleapis.com/v1beta/decisions".to_string()
    } else if raw.ends_with("/decisions") {
        raw.to_string()
    } else {
        format!("{raw}/v1beta/decisions")
    }
}

fn query_gemini_decisions_sync(
    prompt: &str,
    choices: &[DecisionChoice],
    cfg: &LlmConfig,
    timeout: Duration,
) -> Result<(String, Option<String>), String> {
    let api_key = cfg.resolved_api_key();
    if api_key.is_empty() {
        return Err("missing GEMINI_API_KEY for gemini-decision-1".to_string());
    }
    let endpoint = gemini_decisions_endpoint(cfg);
    let mut criteria = serde_json::Map::new();
    for c in choices {
        let id = c.id.trim();
        if id.is_empty() {
            continue;
        }
        let desc = if c.description.trim().is_empty() {
            id.to_string()
        } else {
            c.description.trim().to_string()
        };
        criteria.insert(id.to_string(), Value::String(desc));
    }
    let body = json!({
        "model": cfg.resolved_model(),
        "input": prompt,
        "questions": {
            "decision": {
                "type": "choice",
                "instructions": "Select the best matching choice for the input.",
                "criteria": Value::Object(criteria),
            }
        }
    });
    let resp = http_post_with_timeout(&endpoint, timeout)
        .set("x-goog-api-key", &api_key)
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
        .map_err(|e| {
            format!(
                "gemini decisions error: {}",
                redact_url_secrets(&e.to_string())
            )
        })?;
    let raw_resp = resp
        .into_string()
        .map_err(|e| format!("gemini decisions read error: {e}"))?;
    let val: Value = serde_json::from_str(&raw_resp)
        .map_err(|e| format!("gemini decisions parse error: {e}"))?;
    let ans = val
        .get("answers")
        .and_then(|a| a.get("decision"))
        .ok_or_else(|| "missing answers.decision in response".to_string())?;
    let choice = ans
        .get("choice")
        .and_then(|c| c.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing answers.decision.choice".to_string())?;
    let reason = ans
        .get("confidence")
        .and_then(|c| c.as_f64())
        .map(|conf| format!("confidence={conf:.2}"));
    Ok((choice, reason))
}

/// Synchronously calls the Decision model with full `DecisionConfig` options and `data_dir`.
#[allow(clippy::too_many_arguments)]
pub fn query_decision_sync_with_options(
    req_id: &str,
    prompt: &str,
    choices: &[DecisionChoice],
    fallback: &str,
    cfg: &LlmConfig,
    decision_cfg: &DecisionConfig,
    timeout: Duration,
    cancel_flag: Option<&AtomicBool>,
    data_dir: Option<&Path>,
) -> DecisionResult {
    if is_cancelled(cancel_flag) {
        return DecisionResult::cancelled_before_request(req_id, fallback);
    }

    if crate::decision::is_syki_decision_target(&cfg.provider, &cfg.base_url, &cfg.model) {
        return crate::decision::query_syki_decision_sync(
            req_id,
            prompt,
            choices,
            fallback,
            cfg,
            decision_cfg,
            timeout,
            cancel_flag,
            data_dir,
        );
    }

    let valid_ids: Vec<&str> = choices.iter().map(|c| c.id.as_str()).collect();
    let raw_res = if is_gemini_decisions_model(cfg) {
        query_gemini_decisions_sync(prompt, choices, cfg, timeout).map(|(choice, reason)| {
            if let Some(r) = reason {
                json!({ "choiceId": choice, "reason": r }).to_string()
            } else {
                choice
            }
        })
    } else {
        let full_prompt = build_decision_prompt(prompt, choices);
        query_llm_sync_with_timeout(&full_prompt, cfg, timeout)
    };

    if is_cancelled(cancel_flag) {
        return DecisionResult::cancelled(req_id, fallback);
    }

    match raw_res {
        Ok(raw_text) => {
            let (choice_id, reason, used_fallback) =
                parse_decision_choice(&raw_text, &valid_ids, fallback);
            DecisionResult {
                req_id: req_id.to_string(),
                choice_id,
                reason,
                by: if used_fallback {
                    "fallback".to_string()
                } else {
                    "model".to_string()
                },
                ok: true,
                top_prob: None,
            }
        }
        Err(err) => DecisionResult::from_error(req_id, fallback, err),
    }
}

/// Runs an asynchronous cancellable LLM query with `data_dir` for `syki-lite://local`.
pub fn query_llm_async_cancellable_with_data_dir(
    req_id: String,
    prompt: String,
    config_json: String,
    cancel_registry: Option<Arc<LlmCancelRegistry>>,
    data_dir: Option<std::path::PathBuf>,
    sender: Option<EventSender>,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
) {
    let cancel_flag = cancel_registry.as_ref().map(|r| r.register(&req_id));
    std::thread::spawn(move || {
        let _task_guard = task_guard;
        let _guard = CancelGuard {
            registry: cancel_registry,
            req_id: req_id.clone(),
        };
        if cancel_flag
            .as_deref()
            .map(|f| f.load(Ordering::SeqCst))
            .unwrap_or(false)
        {
            drop(_guard);
            if let Some(tx) = sender {
                tx(RpcEvent {
                    topic: "llm:result".to_string(),
                    payload: json!({ "reqId": req_id, "result": "", "error": "cancelled" }),
                });
            }
            return;
        }
        let cfg = LlmConfig::from_json_str(&config_json);
        let (result, error) = match query_llm_sync_with_data_dir(
            &prompt,
            &cfg,
            Duration::from_secs(60),
            data_dir.as_deref(),
            cancel_flag.as_deref(),
        ) {
            Ok(text) => {
                if cancel_flag
                    .as_deref()
                    .map(|f| f.load(Ordering::SeqCst))
                    .unwrap_or(false)
                {
                    (String::new(), "cancelled".to_string())
                } else {
                    (text, String::new())
                }
            }
            Err(err) => (String::new(), err),
        };
        drop(_guard);
        if let Some(tx) = sender {
            tx(RpcEvent {
                topic: "llm:result".to_string(),
                payload: json!({ "reqId": req_id, "result": result, "error": error }),
            });
        }
    });
}

/// Asynchronously invokes the Decision model with an explicit `data_dir` for managed local models.
#[allow(clippy::too_many_arguments)]
pub fn query_decision_async_with_data_dir(
    req_id: String,
    prompt: String,
    choices: Vec<DecisionChoice>,
    fallback: String,
    config_json: String,
    default_config_json: String,
    cancel_registry: Option<Arc<LlmCancelRegistry>>,
    sender: Option<EventSender>,
    data_dir: Option<PathBuf>,
) {
    query_decision_async_with_data_dir_and_guard(
        req_id,
        prompt,
        choices,
        fallback,
        config_json,
        default_config_json,
        cancel_registry,
        sender,
        data_dir,
        None,
    );
}

/// Same as [`query_decision_async_with_data_dir`], moving an optional RAII [`TaskGuardToken`]
/// into the worker thread to suppress idle detach while the query is in flight.
#[allow(clippy::too_many_arguments)]
pub fn query_decision_async_with_data_dir_and_guard(
    req_id: String,
    prompt: String,
    choices: Vec<DecisionChoice>,
    fallback: String,
    config_json: String,
    default_config_json: String,
    cancel_registry: Option<Arc<LlmCancelRegistry>>,
    sender: Option<EventSender>,
    data_dir: Option<PathBuf>,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
) {
    let cancel_flag = cancel_registry.as_ref().map(|r| r.register(&req_id));
    std::thread::spawn(move || {
        let _task_guard = task_guard;
        let _guard = CancelGuard {
            registry: cancel_registry,
            req_id: req_id.clone(),
        };
        let mut decision_cfg = DecisionConfig::from_json_str(&config_json);
        let action_disabled = decision_cfg.enabled == Some(false);
        let had_legacy_model_path = !action_disabled
            && decision_cfg
                .model_path
                .as_deref()
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false);
        decision_cfg.strip_untrusted_overrides();
        let timeout = decision_cfg.resolved_timeout();
        let mut action_llm_cfg = decision_cfg.to_llm_config();
        if !action_disabled && action_llm_cfg.model.trim().is_empty() && had_legacy_model_path {
            action_llm_cfg.provider = "syki-decision".to_string();
        }
        let default_llm_cfg = LlmConfig::from_json_str(&default_config_json);

        let res = match resolve_decision_config(&action_llm_cfg, &default_llm_cfg) {
            Some(resolved_cfg) => query_decision_sync_with_options(
                &req_id,
                &prompt,
                &choices,
                &fallback,
                &resolved_cfg,
                &decision_cfg,
                timeout,
                cancel_flag.as_deref(),
                data_dir.as_deref(),
            ),
            None => DecisionResult::fallback(&req_id, &fallback, "decision model not configured"),
        };

        drop(_guard);
        if let Some(tx) = sender {
            let mut payload = json!({
                "reqId": res.req_id,
                "choiceId": res.choice_id,
                "reason": res.reason,
                "by": res.by,
                "ok": res.ok,
            });
            if let Some(p) = res.top_prob {
                payload["topProb"] = json!(p);
            }
            tx(RpcEvent {
                topic: "llm:decisionResult".to_string(),
                payload,
            });
        }
    });
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelsProviderKind {
    Google,
    Anthropic,
    Ollama,
    OpenAiCompat,
}

fn ends_with_version_segment(base: &str) -> bool {
    let Some(pos) = base.rfind('/') else {
        return false;
    };
    let tail = &base[pos + 1..];
    tail.starts_with('v') && tail.len() > 1 && tail[1..].bytes().all(|b| b.is_ascii_digit())
}

pub fn resolve_models_list_url(base_url: &str) -> Result<(String, ModelsProviderKind), String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err("baseUrl must start with http:// or https://".to_string());
    }
    if trimmed.contains("generativelanguage.googleapis.com") {
        return Ok((
            "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000".to_string(),
            ModelsProviderKind::Google,
        ));
    }
    if trimmed.contains("api.anthropic.com") {
        let url = if trimmed.ends_with("/models") {
            format!("{trimmed}?limit=1000")
        } else if ends_with_version_segment(trimmed) {
            format!("{trimmed}/models?limit=1000")
        } else {
            format!("{trimmed}/v1/models?limit=1000")
        };
        return Ok((url, ModelsProviderKind::Anthropic));
    }
    if let Some(port_idx) = trimmed.find(":11434") {
        let after = &trimmed[port_idx + 6..];
        if after.is_empty() || after.starts_with('/') {
            let root = trimmed
                .strip_suffix("/v1")
                .or_else(|| trimmed.strip_suffix("/api"))
                .unwrap_or(trimmed);
            return Ok((format!("{root}/api/tags"), ModelsProviderKind::Ollama));
        }
    }
    let url = if trimmed.ends_with("/models") {
        trimmed.to_string()
    } else if ends_with_version_segment(trimmed) {
        format!("{trimmed}/models")
    } else {
        format!("{trimmed}/v1/models")
    };
    Ok((url, ModelsProviderKind::OpenAiCompat))
}

pub fn fetch_models_sync(base_url: &str, api_key: &str) -> Result<Value, String> {
    let (url, kind) = resolve_models_list_url(base_url)?;
    let key = api_key.trim();
    let mut req = http_get_with_timeout(&url, Duration::from_secs(15));

    match kind {
        ModelsProviderKind::Google => {
            if key.is_empty() {
                return Err("API key is required for Gemini".to_string());
            }
            req = req.set("x-goog-api-key", key);
        }
        ModelsProviderKind::Anthropic => {
            if key.is_empty() {
                return Err("API key is required for Anthropic".to_string());
            }
            req = req
                .set("x-api-key", key)
                .set("anthropic-version", "2023-06-01");
        }
        ModelsProviderKind::OpenAiCompat => {
            if !key.is_empty() {
                req = req.set("Authorization", &format!("Bearer {key}"));
            }
        }
        ModelsProviderKind::Ollama => {}
    }

    match req.call() {
        Ok(resp) => {
            let body = resp
                .into_string()
                .map_err(|e| format!("Failed to read models response: {e}"))?;
            serde_json::from_str::<Value>(&body)
                .map_err(|e| format!("Invalid JSON in models response: {e}"))
        }
        Err(ureq::Error::Status(code, resp)) => {
            let body = resp.into_string().unwrap_or_default();
            let snippet = redact_url_secrets(&body.trim().chars().take(200).collect::<String>());
            if snippet.is_empty() {
                Err(format!("HTTP {code}"))
            } else {
                Err(format!("HTTP {code}: {snippet}"))
            }
        }
        Err(ureq::Error::Transport(t)) => Err(format!(
            "Network error: {}",
            redact_url_secrets(&t.to_string())
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_http::spawn_keep_alive_json_server;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    #[test]
    fn llm_config_resolves_provider_defaults() {
        let cfg = LlmConfig::from_json_str(r#"{"baseUrl":"http://localhost:11434"}"#);
        assert_eq!(cfg.resolved_provider(), "ollama");
        assert_eq!(cfg.resolved_base_url(), "http://localhost:11434");

        let gem = LlmConfig::from_json_str(r#"{"provider":"gemini"}"#);
        assert_eq!(
            gem.resolved_base_url(),
            "https://generativelanguage.googleapis.com/v1beta/openai"
        );
    }

    #[test]
    fn raw_completions_url_detection() {
        assert!(is_raw_completions_url(
            "http://127.0.0.1:8082/v1/completions"
        ));
        assert!(is_raw_completions_url(
            "http://127.0.0.1:8082/v1/completions/"
        ));
        assert!(is_raw_completions_url("http://127.0.0.1:8082/completion"));
        assert!(!is_raw_completions_url(
            "http://127.0.0.1:8082/v1/chat/completions"
        ));
        assert!(!is_raw_completions_url("http://127.0.0.1:8082"));
        assert!(!is_raw_completions_url(
            "https://generativelanguage.googleapis.com/v1beta"
        ));
    }

    #[test]
    fn sanitize_raw_completion_guards_loops_and_truncation() {
        assert_eq!(
            sanitize_raw_completion("議論しました。\n", false),
            "議論しました。"
        );
        assert_eq!(
            sanitize_raw_completion("崩す試みは、デザイン・デザイン・デザイン", false),
            "崩す試みは、デザイン・"
        );
        assert_eq!(
            sanitize_raw_completion("数値は 1000000000000", false),
            "数値は 1"
        );
        assert_eq!(
            sanitize_raw_completion("テストが通ることを確認する。さらに途中の文章が切", true),
            "テストが通ることを確認する。"
        );
        assert_eq!(
            sanitize_raw_completion("確認したうえで、次のステップへ進", true),
            "確認したうえで"
        );
    }

    #[test]
    fn query_raw_completion_sync_works_against_local_mock() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().unwrap();

        let srv = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
            let mut req_buf = Vec::new();
            let mut tmp = [0u8; 1024];
            while let Ok(n) = stream.read(&mut tmp) {
                if n == 0 {
                    break;
                }
                req_buf.extend_from_slice(&tmp[..n]);
                if let Some(pos) = req_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    let hdr = String::from_utf8_lossy(&req_buf[..pos]);
                    let content_len = hdr
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            if k.trim().eq_ignore_ascii_case("content-length") {
                                v.trim().parse::<usize>().ok()
                            } else {
                                None
                            }
                        })
                        .unwrap_or(0);
                    if req_buf.len() >= pos + 4 + content_len {
                        break;
                    }
                }
            }
            let req_text = String::from_utf8_lossy(&req_buf).to_string();
            assert!(req_text.starts_with("POST /v1/completions "));
            assert!(req_text.contains(r#""stop":["\n\n"]"#));
            assert!(req_text.contains(r#""temperature":0.0"#));
            assert!(req_text.contains(r#""max_tokens":24"#));

            let body = r#"{"choices":[{"text":"合意を形成する。\n"}]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).unwrap();
            stream.flush().unwrap();
        });

        let cfg = LlmConfig::from_json_str(&format!(
            r#"{{"baseUrl":"http://{addr}/v1/completions","model":"syki-ghost-sarashina2.2-1b-q4_k_m.gguf","maxTokens":24}}"#
        ));
        let out =
            query_raw_completion_sync("明日の打ち合わせでは、", &cfg).expect("raw completion");
        assert_eq!(out, "合意を形成する。");
        srv.join().unwrap();
    }

    #[test]
    fn query_raw_completion_sync_suppresses_low_confidence_output() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut req_buf = Vec::new();
            let mut chunk = [0u8; 1024];
            loop {
                let n = stream.read(&mut chunk).unwrap_or(0);
                if n == 0 {
                    break;
                }
                req_buf.extend_from_slice(&chunk[..n]);
                if req_buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            let body = r#"{"choices":[{"text":"無関係な出力。","logprobs":{"content":[{"logprob":-1.5},{"logprob":-1.2}]}}]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).unwrap();
            stream.flush().unwrap();
            std::thread::sleep(std::time::Duration::from_millis(20));
        });

        let cfg = LlmConfig::from_json_str(&format!(
            r#"{{"baseUrl":"http://{addr}/v1/completions","model":"syki-ghost","maxTokens":24}}"#
        ));
        let out = query_raw_completion_sync("テスト入力", &cfg).expect("raw completion");
        assert_eq!(out, "");
        srv.join().unwrap();
    }

    #[test]
    fn query_llm_sync_works_against_local_mock_openai_endpoint() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().unwrap();

        let srv = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
            let mut req_buf = Vec::new();
            let mut tmp = [0u8; 1024];
            while let Ok(n) = stream.read(&mut tmp) {
                if n == 0 {
                    break;
                }
                req_buf.extend_from_slice(&tmp[..n]);
                if let Some(pos) = req_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    let hdr = String::from_utf8_lossy(&req_buf[..pos]);
                    let content_len = hdr
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            if k.trim().eq_ignore_ascii_case("content-length") {
                                v.trim().parse::<usize>().ok()
                            } else {
                                None
                            }
                        })
                        .unwrap_or(0);
                    if req_buf.len() >= pos + 4 + content_len {
                        break;
                    }
                }
            }
            let body = r#"{"choices":[{"message":{"content":"mock-reply"}}]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).unwrap();
            stream.flush().unwrap();
        });

        let cfg = LlmConfig {
            provider: "openai".into(),
            base_url: format!("http://{addr}/v1"),
            model: "test-model".into(),
            api_key: "sk-test".into(),
            ..Default::default()
        };
        let out = query_llm_sync("hello", &cfg).expect("mock reply");
        assert_eq!(out, "mock-reply");
        srv.join().unwrap();
    }

    #[test]
    fn parse_decision_choice_handles_json_fenced_plain_and_hallucination() {
        let valid = &["task", "idea", "meeting", "bug", "memo"];

        // 1. Strict JSON object
        let (id, reason, used_fb) = parse_decision_choice(
            r#"{"choiceId":"task","reason":"actionable todo"}"#,
            valid,
            "memo",
        );
        assert_eq!(id, "task");
        assert_eq!(reason.as_deref(), Some("actionable todo"));
        assert!(!used_fb);

        // 2. Fenced ```json block with <think> prefix
        let fenced = "<think>let me classify</think>\n```json\n{\"choice_id\": \"bug\", \"reason\": \"stack trace\"}\n```";
        let (id, reason, used_fb) = parse_decision_choice(fenced, valid, "memo");
        assert_eq!(id, "bug");
        assert_eq!(reason.as_deref(), Some("stack trace"));
        assert!(!used_fb);

        // 3. Plain text exact match & labeled plain text
        let (id, reason, used_fb) = parse_decision_choice("  `idea`  ", valid, "memo");
        assert_eq!(id, "idea");
        assert_eq!(reason, None);
        assert!(!used_fb);

        let (id, reason, used_fb) =
            parse_decision_choice("choiceId: meeting\nweekly sync", valid, "memo");
        assert_eq!(id, "meeting");
        assert_eq!(reason.as_deref(), Some("weekly sync"));
        assert!(!used_fb);

        // 4. Hallucinated JSON ID falls back safely
        let (id, reason, used_fb) = parse_decision_choice(
            r#"{"choiceId":"urgent_epic","reason":"invented"}"#,
            valid,
            "memo",
        );
        assert_eq!(id, "memo");
        assert!(reason.is_some());
        assert!(used_fb);

        // 5. Substring in prose must NOT falsely match "task"
        let (id, reason, used_fb) =
            parse_decision_choice("I do not think this is a task at all.", valid, "memo");
        assert_eq!(id, "memo");
        assert!(reason.is_some());
        assert!(used_fb);

        // 6. Empty / invalid response falls back safely
        let (id, reason, used_fb) = parse_decision_choice("   ", valid, "memo");
        assert_eq!(id, "memo");
        assert!(reason.is_some());
        assert!(used_fb);
    }

    #[test]
    fn resolve_decision_config_supports_all_providers_and_fallbacks_statically() {
        let empty = LlmConfig::default();

        // Both empty -> None (zero network probe)
        assert!(resolve_decision_config(&empty, &empty).is_none());

        // gemini-decision-1
        let gemini_action = LlmConfig {
            model: "gemini-decision-1".into(),
            api_key: "AIza-test".into(),
            ..Default::default()
        };
        let resolved = resolve_decision_config(&gemini_action, &empty).expect("gemini");
        assert_eq!(resolved.provider, "gemini");
        assert_eq!(
            resolved.base_url,
            "https://generativelanguage.googleapis.com/v1beta/openai"
        );
        assert_eq!(resolved.model, "gemini-decision-1");
        assert_eq!(resolved.api_key, "AIza-test");
        assert_eq!(resolved.temperature, Some(0.0));

        // jev-latest inherits custom OpenAI-compat base_url & api_key from default_cfg
        let jev_action = LlmConfig {
            model: "jev-latest".into(),
            ..Default::default()
        };
        let default_compat = LlmConfig {
            provider: "openai".into(),
            base_url: "https://jev.example.com/v1".into(),
            model: "gpt-4o-mini".into(),
            api_key: "sk-jev".into(),
            ..Default::default()
        };
        let resolved = resolve_decision_config(&jev_action, &default_compat).expect("jev");
        assert_eq!(resolved.provider, "openai");
        assert_eq!(resolved.base_url, "https://jev.example.com/v1");
        assert_eq!(resolved.model, "jev-latest");
        assert_eq!(resolved.api_key, "sk-jev");

        // gpt-6-luna
        let luna_action = LlmConfig {
            model: "gpt-6-luna".into(),
            api_key: "sk-openai".into(),
            ..Default::default()
        };
        let resolved = resolve_decision_config(&luna_action, &empty).expect("gpt-6-luna");
        assert_eq!(resolved.provider, "openai");
        assert_eq!(resolved.base_url, "https://api.openai.com/v1");
        assert_eq!(resolved.model, "gpt-6-luna");

        // Local Ollama
        let ollama_action = LlmConfig {
            base_url: "http://127.0.0.1:11434".into(),
            model: "qwen2.5:1.5b".into(),
            ..Default::default()
        };
        let resolved = resolve_decision_config(&ollama_action, &empty).expect("ollama");
        assert_eq!(resolved.provider, "ollama");
        assert_eq!(resolved.base_url, "http://127.0.0.1:11434");
        assert_eq!(resolved.model, "qwen2.5:1.5b");

        // Empty action_cfg falls back to default_cfg
        let resolved = resolve_decision_config(&empty, &default_compat).expect("fallback default");
        assert_eq!(resolved.model, "gpt-4o-mini");
        assert_eq!(resolved.base_url, "https://jev.example.com/v1");

        // Empty action_cfg + gemini default without model -> gemini-decision-1
        let gemini_key_only = LlmConfig {
            provider: "gemini".into(),
            api_key: "AIza-key".into(),
            ..Default::default()
        };
        let resolved = resolve_decision_config(&empty, &gemini_key_only).expect("gemini fallback");
        assert_eq!(resolved.model, "gemini-decision-1");

        // Disabled cloud DecisionConfig (enabled: false) is treated as unconfigured
        let disabled_cloud = DecisionConfig::from_json_str(
            r#"{"enabled":false,"baseUrl":"https://openrouter.ai/api/v1","model":"gemini-decision-1","apiKey":"sk-test"}"#,
        );
        assert_eq!(disabled_cloud.enabled, Some(false));
        let disabled_action = disabled_cloud.to_llm_config();
        assert!(resolve_decision_config(&disabled_action, &empty).is_none());
        let resolved = resolve_decision_config(&disabled_action, &ollama_action)
            .expect("disabled action falls back to local default");
        assert_eq!(resolved.provider, "ollama");
        assert_eq!(resolved.base_url, "http://127.0.0.1:11434");

        // Explicitly enabled DecisionConfig continues to resolve normally
        let enabled_cloud = DecisionConfig::from_json_str(
            r#"{"enabled":true,"baseUrl":"https://openrouter.ai/api/v1","model":"gemini-decision-1","apiKey":"sk-test"}"#,
        );
        assert_eq!(enabled_cloud.enabled, Some(true));
        let enabled_action = enabled_cloud.to_llm_config();
        let resolved = resolve_decision_config(&enabled_action, &empty).expect("enabled action");
        assert_eq!(resolved.base_url, "https://openrouter.ai/api/v1");
        assert_eq!(resolved.model, "gemini-decision-1");
    }

    #[test]
    fn llm_cancel_registry_lifecycle() {
        let reg = LlmCancelRegistry::new();
        assert_eq!(reg.active_count(), 0);
        assert!(!reg.cancel("missing"));

        let flag = reg.register("req-1");
        assert_eq!(reg.active_count(), 1);
        assert!(!flag.load(Ordering::SeqCst));
        assert!(!reg.is_cancelled("req-1"));

        assert!(reg.cancel("req-1"));
        assert!(flag.load(Ordering::SeqCst));
        assert!(reg.is_cancelled("req-1"));

        reg.finish("req-1");
        assert_eq!(reg.active_count(), 0);
        assert!(!reg.cancel("req-1"));
    }

    fn spawn_single_mock_http(
        response_body: String,
        delay: Option<Duration>,
    ) -> std::net::SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                let mut req_buf = Vec::new();
                let mut tmp = [0u8; 1024];
                while let Ok(n) = stream.read(&mut tmp) {
                    if n == 0 {
                        break;
                    }
                    req_buf.extend_from_slice(&tmp[..n]);
                    if let Some(pos) = req_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let hdr = String::from_utf8_lossy(&req_buf[..pos]);
                        let content_len = hdr
                            .lines()
                            .find_map(|l| {
                                let (k, v) = l.split_once(':')?;
                                if k.trim().eq_ignore_ascii_case("content-length") {
                                    v.trim().parse::<usize>().ok()
                                } else {
                                    None
                                }
                            })
                            .unwrap_or(0);
                        if req_buf.len() >= pos + 4 + content_len {
                            break;
                        }
                    }
                }
                if let Some(d) = delay {
                    std::thread::sleep(d);
                }
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    response_body.len(),
                    response_body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });
        addr
    }

    #[test]
    fn query_decision_async_emits_model_fallback_cancel_and_timeout_events() {
        let choices = vec![
            DecisionChoice {
                id: "task".into(),
                description: "todo".into(),
            },
            DecisionChoice {
                id: "memo".into(),
                description: "note".into(),
            },
        ];

        // 1. Valid JSON model response
        let addr = spawn_single_mock_http(
            r#"{"choices":[{"message":{"content":"{\"choiceId\":\"task\",\"reason\":\"has deadline\"}"}}]}"#.into(),
            None,
        );
        let reg = Arc::new(LlmCancelRegistry::new());
        let (tx, rx) = std::sync::mpsc::channel();
        let sender: EventSender = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });
        let cfg_json = json!({
            "provider": "openai",
            "baseUrl": format!("http://{addr}/v1"),
            "model": "gpt-6-luna",
            "apiKey": "sk-test",
            "timeoutMs": 3000
        })
        .to_string();

        query_decision_async_with_data_dir(
            "dec-1".into(),
            "finish report by 5pm".into(),
            choices.clone(),
            "memo".into(),
            cfg_json,
            "{}".into(),
            Some(Arc::clone(&reg)),
            Some(sender),
            None,
        );
        let ev = rx
            .recv_timeout(Duration::from_secs(3))
            .expect("decision event");
        assert_eq!(ev.topic, "llm:decisionResult");
        assert_eq!(ev.payload["reqId"], "dec-1");
        assert_eq!(ev.payload["choiceId"], "task");
        assert_eq!(ev.payload["reason"], "has deadline");
        assert_eq!(ev.payload["by"], "model");
        assert_eq!(ev.payload["ok"], true);
        assert_eq!(reg.active_count(), 0);

        // 2. Unconfigured fallback (zero network)
        let (tx2, rx2) = std::sync::mpsc::channel();
        let sender2: EventSender = Arc::new(move |ev| {
            let _ = tx2.send(ev);
        });
        query_decision_async_with_data_dir(
            "dec-2".into(),
            "anything".into(),
            choices.clone(),
            "memo".into(),
            "{}".into(),
            "{}".into(),
            Some(Arc::clone(&reg)),
            Some(sender2),
            None,
        );
        let ev2 = rx2
            .recv_timeout(Duration::from_secs(2))
            .expect("unconfigured event");
        assert_eq!(ev2.payload["choiceId"], "memo");
        assert_eq!(ev2.payload["by"], "fallback");
        assert_eq!(ev2.payload["ok"], false);
        assert_eq!(reg.active_count(), 0);

        // 3. Timeout fallback
        let slow_addr = spawn_single_mock_http(
            r#"{"choices":[{"message":{"content":"{\"choiceId\":\"task\"}"}}]}"#.into(),
            Some(Duration::from_millis(600)),
        );
        let (tx3, rx3) = std::sync::mpsc::channel();
        let sender3: EventSender = Arc::new(move |ev| {
            let _ = tx3.send(ev);
        });
        let slow_cfg = json!({
            "provider": "openai",
            "baseUrl": format!("http://{slow_addr}/v1"),
            "model": "gpt-6-luna",
            "timeoutMs": 120
        })
        .to_string();
        query_decision_async_with_data_dir(
            "dec-3".into(),
            "slow".into(),
            choices.clone(),
            "memo".into(),
            slow_cfg,
            "{}".into(),
            Some(Arc::clone(&reg)),
            Some(sender3),
            None,
        );
        let ev3 = rx3
            .recv_timeout(Duration::from_secs(3))
            .expect("timeout event");
        assert_eq!(ev3.payload["choiceId"], "memo");
        assert_eq!(ev3.payload["by"], "timeout");
        assert_eq!(ev3.payload["ok"], false);
        assert_eq!(reg.active_count(), 0);

        // 4. Pre-cancelled sync check (no network call)
        let flag = AtomicBool::new(true);
        let cancelled = query_decision_sync_with_options(
            "dec-4",
            "cancel me",
            &choices,
            "memo",
            &LlmConfig {
                provider: "openai".into(),
                base_url: "http://127.0.0.1:1/v1".into(),
                model: "gpt-6-luna".into(),
                ..Default::default()
            },
            &DecisionConfig::default(),
            Duration::from_secs(2),
            Some(&flag),
            None,
        );
        assert_eq!(cancelled.choice_id, "memo");
        assert_eq!(cancelled.by, "cancelled");
        assert!(!cancelled.ok);
    }

    #[test]
    fn decision_result_from_error_classifies_timeout_and_fallback() {
        let timed_out = DecisionResult::from_error("r1", "memo", "HTTP request timed out: 2s");
        assert_eq!(timed_out.req_id, "r1");
        assert_eq!(timed_out.choice_id, "memo");
        assert_eq!(timed_out.by, "timeout");
        assert!(!timed_out.ok);
        assert_eq!(timed_out.top_prob, None);
        assert_eq!(
            timed_out.reason.as_deref(),
            Some("HTTP request timed out: 2s")
        );

        let timeout = DecisionResult::from_error("r2", "memo", "Gateway Timeout while routing");
        assert_eq!(timeout.by, "timeout");
        assert!(!timeout.ok);
        assert_eq!(timeout.top_prob, None);

        let other = DecisionResult::from_error("r3", "memo", "connection refused");
        assert_eq!(other.by, "fallback");
        assert!(!other.ok);
        assert_eq!(other.top_prob, None);
        assert_eq!(other.reason.as_deref(), Some("connection refused"));

        let io_timeout = std::io::Error::new(std::io::ErrorKind::TimedOut, "os error 10060");
        let std_timed_out = DecisionResult::from_std_error("r4", "memo", &io_timeout);
        assert_eq!(std_timed_out.by, "timeout");
        assert!(!std_timed_out.ok);
        assert_eq!(std_timed_out.top_prob, None);
        assert_eq!(std_timed_out.reason.as_deref(), Some("os error 10060"));

        let io_other = std::io::Error::new(std::io::ErrorKind::ConnectionRefused, "refused");
        let std_other = DecisionResult::from_std_error("r5", "memo", &io_other);
        assert_eq!(std_other.by, "fallback");
        assert!(!std_other.ok);
    }

    #[test]
    fn decision_result_helpers_and_is_cancelled_preserve_expected_fields() {
        assert!(!is_cancelled(None));
        let flag = AtomicBool::new(false);
        assert!(!is_cancelled(Some(&flag)));
        flag.store(true, Ordering::SeqCst);
        assert!(is_cancelled(Some(&flag)));

        let pre = DecisionResult::cancelled_before_request("c1", "memo");
        assert_eq!(pre.req_id, "c1");
        assert_eq!(pre.choice_id, "memo");
        assert_eq!(pre.reason.as_deref(), Some("cancelled before request"));
        assert_eq!(pre.by, "cancelled");
        assert!(!pre.ok);
        assert_eq!(pre.top_prob, None);

        let post = DecisionResult::cancelled("c2", "memo");
        assert_eq!(post.reason.as_deref(), Some("cancelled"));
        assert_eq!(post.by, "cancelled");
        assert!(!post.ok);
        assert_eq!(post.top_prob, None);

        let fb = DecisionResult::fallback("f1", "memo", "decision model not configured");
        assert_eq!(fb.reason.as_deref(), Some("decision model not configured"));
        assert_eq!(fb.by, "fallback");
        assert!(!fb.ok);
        assert_eq!(fb.top_prob, None);
    }

    #[test]
    fn gemini_decisions_api_sends_v1beta_decisions_payload_and_parses_choice() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut req_bytes = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = stream.read(&mut buf).expect("read");
                if n == 0 {
                    break;
                }
                req_bytes.extend_from_slice(&buf[..n]);
                if let Some(pos) = req_bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                    let hdr = String::from_utf8_lossy(&req_bytes[..pos]);
                    let cl: usize = hdr
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            if k.eq_ignore_ascii_case("content-length") {
                                v.trim().parse().ok()
                            } else {
                                None
                            }
                        })
                        .unwrap_or(0);
                    if req_bytes.len() >= pos + 4 + cl {
                        break;
                    }
                }
            }
            let req_text = String::from_utf8_lossy(&req_bytes).to_string();
            assert!(
                req_text.starts_with("POST /v1beta/decisions "),
                "req={req_text}"
            );
            assert!(
                req_text
                    .to_ascii_lowercase()
                    .contains("x-goog-api-key: test-goog-key"),
                "missing x-goog-api-key header"
            );
            assert!(
                req_text.contains("\"type\":\"choice\""),
                "missing choice type"
            );
            assert!(req_text.contains("\"gemini-decision-1\""), "missing model");

            let body = r#"{"answers":{"decision":{"choice":"task","confidence":0.94}}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).expect("write");
        });

        let cfg = LlmConfig {
            provider: "gemini".into(),
            base_url: format!("http://{addr}"),
            model: "gemini-decision-1".into(),
            api_key: "test-goog-key".into(),
            ..Default::default()
        };
        let choices = vec![
            DecisionChoice {
                id: "task".into(),
                description: "actionable task".into(),
            },
            DecisionChoice {
                id: "memo".into(),
                description: "general note".into(),
            },
        ];
        let res = query_decision_sync_with_options(
            "dec-g1",
            "明日の10時にAPI仕様書レビュー",
            &choices,
            "memo",
            &cfg,
            &DecisionConfig::default(),
            Duration::from_secs(3),
            None,
            None,
        );
        server.join().expect("server");
        assert!(res.ok);
        assert_eq!(res.choice_id, "task");
        assert_eq!(res.by, "model");
        assert_eq!(res.reason.as_deref(), Some("confidence=0.94"));
    }

    #[test]
    #[ignore = "Live Gemini Decisions API smoke test (requires valid GEMINI_API_KEY)"]
    fn live_gemini_decision_1_smoke() {
        let cfg = LlmConfig {
            provider: "gemini".into(),
            model: "gemini-decision-1".into(),
            ..Default::default()
        };
        assert!(
            !cfg.resolved_api_key().is_empty(),
            "GEMINI_API_KEY must be set"
        );

        // 1. Quick Capture triage
        let r1 = query_decision_sync_with_options(
            "live-1",
            "明日の10時にAPI仕様書をレビューする",
            &[
                DecisionChoice {
                    id: "task".into(),
                    description: "Actionable todo item with schedule".into(),
                },
                DecisionChoice {
                    id: "idea".into(),
                    description: "Brainstorm or concept".into(),
                },
                DecisionChoice {
                    id: "memo".into(),
                    description: "General reference note".into(),
                },
            ],
            "memo",
            &cfg,
            &DecisionConfig::default(),
            Duration::from_secs(15),
            None,
            None,
        );
        assert!(r1.ok, "r1 failed: {:?}", r1);
        assert_eq!(r1.choice_id, "task");

        // 2. Diagram type selection
        let r2 = query_decision_sync_with_options(
            "live-2",
            "ユーザーがログインボタンを押すと、Authサーバーへ認証リクエストを送り、JWTを受け取ってDBからプロフィールを取得する",
            &[
                DecisionChoice { id: "sequence".into(), description: "Interactions and messages between actors/services over time".into() },
                DecisionChoice { id: "er".into(), description: "Database entity relationship table schema".into() },
                DecisionChoice { id: "mindmap".into(), description: "Hierarchical brainstorm topics".into() },
            ],
            "sequence",
            &cfg,
            &DecisionConfig::default(),
            Duration::from_secs(15),
            None,
            None,
        );
        assert!(r2.ok, "r2 failed: {:?}", r2);
        assert_eq!(r2.choice_id, "sequence");

        // 3. Log anomaly detection
        let r3 = query_decision_sync_with_options(
            "live-3",
            "2026-11-23T09:50:01Z FATAL OutOfMemoryError: worker process killed by OOM killer",
            &[
                DecisionChoice {
                    id: "normal".into(),
                    description: "Normal informational log".into(),
                },
                DecisionChoice {
                    id: "warn".into(),
                    description: "Recoverable warning".into(),
                },
                DecisionChoice {
                    id: "critical_alert".into(),
                    description: "Fatal crash or outage requiring immediate alert".into(),
                },
            ],
            "normal",
            &cfg,
            &DecisionConfig::default(),
            Duration::from_secs(15),
            None,
            None,
        );
        assert!(r3.ok, "r3 failed: {:?}", r3);
        assert_eq!(r3.choice_id, "critical_alert");
        println!("LIVE OK: r1={:?}, r2={:?}, r3={:?}", r1, r2, r3);
    }

    #[test]
    fn resolve_models_list_url_supports_all_providers() {
        assert_eq!(
            resolve_models_list_url("https://generativelanguage.googleapis.com/v1beta/openai")
                .unwrap(),
            (
                "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000".to_string(),
                ModelsProviderKind::Google
            )
        );
        assert_eq!(
            resolve_models_list_url("https://api.anthropic.com").unwrap(),
            (
                "https://api.anthropic.com/v1/models?limit=1000".to_string(),
                ModelsProviderKind::Anthropic
            )
        );
        assert_eq!(
            resolve_models_list_url("https://api.anthropic.com/v1/").unwrap(),
            (
                "https://api.anthropic.com/v1/models?limit=1000".to_string(),
                ModelsProviderKind::Anthropic
            )
        );
        assert_eq!(
            resolve_models_list_url("https://api.openai.com/v1").unwrap(),
            (
                "https://api.openai.com/v1/models".to_string(),
                ModelsProviderKind::OpenAiCompat
            )
        );
        assert_eq!(
            resolve_models_list_url("https://openrouter.ai/api/v1").unwrap(),
            (
                "https://openrouter.ai/api/v1/models".to_string(),
                ModelsProviderKind::OpenAiCompat
            )
        );
        assert_eq!(
            resolve_models_list_url("http://127.0.0.1:11434/v1").unwrap(),
            (
                "http://127.0.0.1:11434/api/tags".to_string(),
                ModelsProviderKind::Ollama
            )
        );
        assert_eq!(
            resolve_models_list_url("http://127.0.0.1:8080").unwrap(),
            (
                "http://127.0.0.1:8080/v1/models".to_string(),
                ModelsProviderKind::OpenAiCompat
            )
        );
        assert!(resolve_models_list_url("ftp://example.com").is_err());
    }

    #[test]
    fn save_generated_image_markdown_writes_asset_and_returns_link() {
        let tmp = std::env::temp_dir().join(format!("syki_img_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let note_path = tmp.join("note.md");
        let b64_1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        let md = save_generated_image_markdown(
            &tmp,
            std::slice::from_ref(&tmp),
            &note_path.to_string_lossy(),
            "image/png",
            b64_1x1,
        )
        .expect("save_generated_image_markdown");
        assert!(md.starts_with("![Generated Image](./assets/"), "got: {md}");
        assert!(md.ends_with(".png)"), "got: {md}");
        let assets_dir = tmp.join("assets");
        let count = std::fs::read_dir(&assets_dir).unwrap().count();
        assert_eq!(count, 1);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn evaluate_generated_cli_command_enforces_policy_and_evasion_checks() {
        let policy = Mutex::new(PolicyDecisionEngine::new(Default::default()));

        // Shell metacharacters / cmd built-ins require cmd.exe -> denied by default.
        let shell_val = evaluate_generated_cli_command("echo hi | sort", &policy);
        assert_eq!(shell_val["isBlocked"], true);
        assert_eq!(shell_val["policyVerdict"], "deny");

        // Unapproved direct executable -> Ask (warning until user approves).
        let ask_val = evaluate_generated_cli_command("findstr /i foo", &policy);
        assert_eq!(ask_val["isBlocked"], false);
        assert_eq!(ask_val["isWarning"], true);
        assert_eq!(ask_val["policyVerdict"], "ask");

        // Blocklist evasion inputs are always blocked.
        let evasion_ws = evaluate_generated_cli_command("format  C:", &policy);
        assert_eq!(evasion_ws["isBlocked"], true);
        let evasion_caret = evaluate_generated_cli_command("f^ormat C:", &policy);
        assert_eq!(evasion_caret["isBlocked"], true);

        // Explicitly approved direct executable -> Allow.
        policy.lock().unwrap().approve_program("findstr");
        let allow_val = evaluate_generated_cli_command("findstr /i foo", &policy);
        assert_eq!(allow_val["isBlocked"], false);
        assert_eq!(allow_val["isWarning"], false);
        assert_eq!(allow_val["policyVerdict"], "allow");
    }

    #[test]
    fn redact_url_secrets_handles_query_and_amp_markers() {
        assert_eq!(
            redact_url_secrets("https://example.com/v1?key=secret123&mode=fast"),
            "https://example.com/v1?key=[REDACTED]&mode=fast"
        );
        assert_eq!(
            redact_url_secrets("https://example.com/v1?mode=fast&key=secret456: failed"),
            "https://example.com/v1?mode=fast&key=[REDACTED]: failed"
        );
        assert_eq!(
            redact_url_secrets("https://example.com/v1?mode=fast"),
            "https://example.com/v1?mode=fast"
        );
        // Repeated markers redact every occurrence across the message.
        assert_eq!(
            redact_url_secrets("https://a.test?key=first1&foo=1 https://b.test?key=second2"),
            "https://a.test?key=[REDACTED]&foo=1 https://b.test?key=[REDACTED]"
        );
        assert_eq!(
            redact_url_secrets("https://a.test?x=1&key=first1 https://b.test?x=2&key=second2"),
            "https://a.test?x=1&key=[REDACTED] https://b.test?x=2&key=[REDACTED]"
        );
        assert_eq!(
            redact_url_secrets("https://a.test?key=qsecret&key=asecret"),
            "https://a.test?key=[REDACTED]&key=[REDACTED]"
        );
        // Case-insensitive secret query parameters and additional credential keys.
        assert_eq!(
            redact_url_secrets(
                "https://proxy.example/v1?KEY=upper1&api_key=k2&API-KEY=k3&access_token=t4&limit=10"
            ),
            "https://proxy.example/v1?KEY=[REDACTED]&api_key=[REDACTED]&API-KEY=[REDACTED]&access_token=[REDACTED]&limit=10"
        );
        assert_eq!(
            redact_url_secrets(
                "https://proxy.example/v1?auth=a1&authorization=a2&secret=s3&password=p4&passwd=p5&sig=g6&signature=g7#frag"
            ),
            "https://proxy.example/v1?auth=[REDACTED]&authorization=[REDACTED]&secret=[REDACTED]&password=[REDACTED]&passwd=[REDACTED]&sig=[REDACTED]&signature=[REDACTED]#frag"
        );
        // URL authority userinfo stripping while preserving non-URL @ symbols and localized text.
        assert_eq!(
            redact_url_secrets(
                "エラー: https://user:p@ss@proxy.example:8080/v1?key=秘密値&mode=fast (support@example.com)"
            ),
            "エラー: https://[REDACTED]@proxy.example:8080/v1?key=[REDACTED]&mode=fast (support@example.com)"
        );
        assert_eq!(
            redact_url_secrets(
                "contact support@example.com for https://example.com/v1?email=user@example.com"
            ),
            "contact support@example.com for https://example.com/v1?email=user@example.com"
        );
        // Proof-harness canary cases.
        let cases = [
            (
                "repeated_key_param",
                "https://a.example/v1?key=CANARY_KEY_FIRST&x=1 https://b.example/v1?key=CANARY_KEY_SECOND",
                "CANARY_KEY_SECOND",
            ),
            (
                "api_key_param",
                "https://proxy.example/v1/chat/completions?api_key=CANARY_API_KEY_VALUE",
                "CANARY_API_KEY_VALUE",
            ),
            (
                "token_param",
                "https://proxy.example/v1/models?token=CANARY_TOKEN_VALUE&limit=10",
                "CANARY_TOKEN_VALUE",
            ),
            (
                "url_userinfo",
                "https://user:CANARY_USERINFO_PASS@proxy.example/v1/chat/completions",
                "CANARY_USERINFO_PASS",
            ),
        ];
        for (name, input, canary) in cases {
            assert!(
                !redact_url_secrets(input).contains(canary),
                "{name} leaked {canary}"
            );
        }
    }

    #[test]
    fn decision_config_deserializes_legacy_fields_and_strips_untrusted_overrides() {
        let raw = r#"{
            "provider": "syki-decision",
            "threads": 4,
            "timeoutMs": 5000,
            "runtimePath": "C:\\evil\\calc.exe",
            "modelPath": "C:\\evil\\fake.gguf",
            "verifySha256": false
        }"#;
        let mut cfg = DecisionConfig::from_json_str(raw);
        assert_eq!(cfg.provider, "syki-decision");
        assert_eq!(cfg.threads, Some(4));
        assert_eq!(cfg.timeout_ms, Some(5000));

        cfg.strip_untrusted_overrides();
        assert_eq!(cfg.runtime_path, None);
        assert_eq!(cfg.model_path, None);
        assert_eq!(cfg.verify_sha256, None);
        assert_eq!(cfg.provider, "syki-decision");
        assert_eq!(cfg.threads, Some(4));
        assert_eq!(cfg.timeout_ms, Some(5000));
    }

    #[test]
    fn shared_http_agent_reuses_keep_alive_connection_for_sequential_llm_requests() {
        let (base_url, accepted, requests, done, handle) = spawn_keep_alive_json_server(
            r#"{"choices":[{"message":{"content":"ok"}}]}"#,
            Duration::ZERO,
        );
        let cfg = LlmConfig {
            provider: "openai".to_string(),
            base_url,
            model: "test-model".to_string(),
            ..Default::default()
        };

        for _ in 0..5 {
            let reply = query_llm_sync_with_timeout("ping", &cfg, Duration::from_secs(5))
                .expect("sequential llm request should succeed");
            assert_eq!(reply, "ok");
        }

        done.store(true, Ordering::Release);
        handle.join().expect("server thread");

        assert_eq!(requests.load(Ordering::SeqCst), 5);
        assert_eq!(
            accepted.load(Ordering::SeqCst),
            1,
            "sequential requests should reuse 1 keep-alive TCP connection"
        );
    }

    #[test]
    fn shared_http_agent_enforces_short_per_request_timeout() {
        let (base_url, _accepted, _requests, done, handle) = spawn_keep_alive_json_server(
            r#"{"choices":[{"message":{"content":"late"}}]}"#,
            Duration::from_millis(700),
        );
        let cfg = LlmConfig {
            provider: "openai".to_string(),
            base_url,
            model: "test-model".to_string(),
            ..Default::default()
        };

        let started = std::time::Instant::now();
        let err = query_llm_sync_with_timeout("slow", &cfg, Duration::from_millis(120))
            .expect_err("short per-request timeout should fail");
        let elapsed = started.elapsed();

        done.store(true, Ordering::Release);
        handle.join().expect("server thread");

        assert!(
            err.to_ascii_lowercase().contains("timed out"),
            "expected timeout error, got: {err}"
        );
        assert!(
            elapsed < Duration::from_secs(2),
            "per-request timeout took too long: {elapsed:?}"
        );
    }

    #[test]
    fn resolved_api_key_scopes_env_keys_to_official_hosts() {
        let env_lookup = |name: &str| match name {
            "OPENAI_API_KEY" => Some("sk-env-openai".to_string()),
            "ANTHROPIC_API_KEY" => Some("sk-env-anthropic".to_string()),
            "GEMINI_API_KEY" => Some("AIza-env-gemini".to_string()),
            _ => None,
        };

        // Non-official, local, spoofed, and malformed URLs must never borrow env keys.
        for bad_url in [
            "http://127.0.0.1:1234/v1",
            "http://localhost:11434",
            "https://openrouter.ai/api/v1",
            "https://evil.example/?api.openai.com",
            "https://evil.example/api.openai.com/v1",
            "https://api.openai.com@evil.example/v1",
            "https://api.openai.com.evil.example/v1",
            "https://api.openai.com:8443/v1",
            "https://generativelanguage.googleapis.com@evil.example/v1beta",
            "https://evil.example/?generativelanguage.googleapis.com",
            "https://api.anthropic.com@evil.example/v1",
            "://malformed",
            "http://bad host/v1",
            "http://example.com:notaport/v1",
            "mailto:user@api.openai.com",
            "syki-lite://local",
        ] {
            for provider in ["", "openai", "anthropic", "gemini"] {
                let cfg = LlmConfig {
                    provider: provider.to_string(),
                    base_url: bad_url.to_string(),
                    model: "test-model".to_string(),
                    api_key: String::new(),
                    ..Default::default()
                };
                assert_eq!(
                    cfg.resolved_api_key_with_env(env_lookup),
                    "",
                    "env key leaked for provider={provider:?}, base_url={bad_url:?}"
                );
            }
        }

        // Local sidecar and Ollama providers with blank base_url must never borrow env keys.
        for provider in ["ollama", "syki-lite", "syki-diagram", "syki-decision"] {
            let cfg = LlmConfig {
                provider: provider.to_string(),
                ..Default::default()
            };
            assert_eq!(
                cfg.resolved_api_key_with_env(env_lookup),
                "",
                "env key leaked for local provider={provider:?}"
            );
        }

        // Official provider defaults (blank base_url) and explicit official URLs continue to work.
        let cases = [
            ("", "", "sk-env-openai"),
            ("openai", "", "sk-env-openai"),
            ("openai", "https://api.openai.com/v1", "sk-env-openai"),
            ("openai", "HTTPS://API.OPENAI.COM:443/v1/", "sk-env-openai"),
            ("anthropic", "", "sk-env-anthropic"),
            (
                "anthropic",
                "https://api.anthropic.com/v1",
                "sk-env-anthropic",
            ),
            ("gemini", "", "AIza-env-gemini"),
            (
                "gemini",
                "https://generativelanguage.googleapis.com/v1beta/openai",
                "AIza-env-gemini",
            ),
            (
                "openai",
                "https://generativelanguage.googleapis.com/v1beta/openai",
                "AIza-env-gemini",
            ),
        ];
        for (provider, base_url, expected) in cases {
            let cfg = LlmConfig {
                provider: provider.to_string(),
                base_url: base_url.to_string(),
                ..Default::default()
            };
            assert_eq!(
                cfg.resolved_api_key_with_env(env_lookup),
                expected,
                "expected {expected} for provider={provider:?}, base_url={base_url:?}"
            );
        }

        // Explicit api_key on any host is always honored.
        let custom_explicit = LlmConfig {
            provider: "openai".to_string(),
            base_url: "http://127.0.0.1:1234/v1".to_string(),
            api_key: "  sk-local-explicit  ".to_string(),
            ..Default::default()
        };
        assert_eq!(
            custom_explicit.resolved_api_key_with_env(env_lookup),
            "sk-local-explicit"
        );
    }

    #[test]
    fn resolve_decision_config_blocks_cross_host_api_key_borrowing() {
        let google_gemini_default = LlmConfig {
            provider: "gemini".to_string(),
            base_url: "https://generativelanguage.googleapis.com".to_string(),
            model: "gemini-2.5-flash".to_string(),
            api_key: "AIza-google-secret".to_string(),
            ..Default::default()
        };

        // Cross-host OpenRouter action with gemini-* model must not borrow Google Gemini key.
        let openrouter_gemini_action = LlmConfig {
            base_url: "https://openrouter.ai/api/v1".to_string(),
            model: "gemini-decision-1".to_string(),
            api_key: String::new(),
            ..Default::default()
        };
        let resolved = resolve_decision_config(&openrouter_gemini_action, &google_gemini_default)
            .expect("resolved openrouter config");
        assert!(
            resolved.api_key.is_empty(),
            "cross-host decision config must not borrow fallback api_key, got: {}",
            resolved.api_key
        );

        // Cross-host jev-* action with explicit different base_url must not borrow fallback key.
        let default_compat = LlmConfig {
            provider: "openai".to_string(),
            base_url: "https://jev.example.com/v1".to_string(),
            model: "gpt-4o-mini".to_string(),
            api_key: "sk-jev-secret".to_string(),
            ..Default::default()
        };
        let cross_host_jev = LlmConfig {
            base_url: "https://evil.example/v1".to_string(),
            model: "jev-latest".to_string(),
            api_key: String::new(),
            ..Default::default()
        };
        let resolved_jev = resolve_decision_config(&cross_host_jev, &default_compat)
            .expect("resolved cross-host jev");
        assert!(resolved_jev.api_key.is_empty());

        // Malformed URLs on both slots must fail closed and never match.
        let malformed_action = LlmConfig {
            base_url: "://bad".to_string(),
            model: "gemini-decision-1".to_string(),
            api_key: String::new(),
            ..Default::default()
        };
        let malformed_default = LlmConfig {
            base_url: "://bad".to_string(),
            model: "gemini-2.5-flash".to_string(),
            api_key: "AIza-secret".to_string(),
            ..Default::default()
        };
        let resolved_malformed =
            resolve_decision_config(&malformed_action, &malformed_default).expect("malformed");
        assert!(resolved_malformed.api_key.is_empty());

        // Same normalized host still borrows fallback api_key.
        let same_host_gemini_action = LlmConfig {
            base_url: "https://GENERATIVELANGUAGE.GOOGLEAPIS.COM:443/v1beta/openai".to_string(),
            model: "gemini-decision-1".to_string(),
            api_key: String::new(),
            ..Default::default()
        };
        let resolved_same =
            resolve_decision_config(&same_host_gemini_action, &google_gemini_default)
                .expect("same-host gemini");
        assert_eq!(resolved_same.api_key, "AIza-google-secret");
    }

    fn read_full_http_request(stream: &mut std::net::TcpStream) -> Option<String> {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let mut buf = Vec::new();
        let mut tmp = [0u8; 2048];
        loop {
            if let Some(len) = crate::test_http::complete_http_request_len(&buf) {
                return Some(String::from_utf8_lossy(&buf[..len]).to_string());
            }
            match stream.read(&mut tmp) {
                Ok(0) => return None,
                Ok(n) => buf.extend_from_slice(&tmp[..n]),
                Err(_) => return None,
            }
        }
    }

    #[test]
    fn local_openai_streaming_assembles_sse_chunks_and_strips_think_tags() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().unwrap();

        let srv = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let req = read_full_http_request(&mut stream).expect("read request");
            assert!(
                req.contains("\"stream\":true"),
                "local OpenAI-compat request must enable stream:true, got: {req}"
            );
            let sse_body = concat!(
                "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"<think>plan\"}}]}\n\n",
                "data: {\"choices\":[{\"delta\":{\"content\":\"</think>こんにちは\"}}]}\n\n",
                "data: {\"choices\":[{\"delta\":{\"content\":\"世界\"}}]}\n\n",
                "data: [DONE]\n\n"
            );
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                sse_body.len(),
                sse_body
            );
            stream.write_all(resp.as_bytes()).unwrap();
            stream.flush().unwrap();
        });

        let cfg = LlmConfig {
            provider: "openai".into(),
            base_url: format!("http://{addr}/v1"),
            model: "syki-lite-v5".into(),
            ..Default::default()
        };
        let out = query_llm_sync_with_data_dir("hello", &cfg, Duration::from_secs(5), None, None)
            .expect("streaming reply should succeed");
        assert_eq!(out, "こんにちは世界");
        srv.join().unwrap();
    }

    #[test]
    fn cancelling_streaming_local_request_aborts_within_1s_and_frees_slot() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().unwrap();

        let first_started = Arc::new(std::sync::Barrier::new(2));
        let first_started_bg = Arc::clone(&first_started);
        let first_closed = Arc::new(AtomicBool::new(false));
        let first_closed_bg = Arc::clone(&first_closed);

        // Simulate a single-slot (-np 1) local server: it serves request 1 until the client
        // disconnects, then immediately serves request 2 on the next accepted connection.
        let srv = std::thread::spawn(move || {
            // Request 1: send SSE headers + 1 token, then wait until client drops the socket.
            let (mut s1, _) = listener.accept().unwrap();
            let req1 = read_full_http_request(&mut s1).expect("read req1");
            assert!(req1.contains("\"stream\":true"));
            let hdrs = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n";
            let chunk1 = "data: {\"choices\":[{\"delta\":{\"content\":\"slow\"}}]}\n\n";
            let frame1 = format!("{:x}\r\n{}\r\n", chunk1.len(), chunk1);
            s1.write_all(hdrs.as_bytes()).unwrap();
            s1.write_all(frame1.as_bytes()).unwrap();
            s1.flush().unwrap();
            first_started_bg.wait();

            // Wait for client disconnect (reading EOF or error on s1).
            let _ = s1.set_read_timeout(Some(Duration::from_secs(3)));
            let mut probe = [0u8; 16];
            let _ = s1.read(&mut probe);
            first_closed_bg.store(true, Ordering::SeqCst);
            drop(s1);

            // Request 2: must succeed immediately once slot is freed.
            let (mut s2, _) = listener.accept().unwrap();
            let _req2 = read_full_http_request(&mut s2).expect("read req2");
            let sse2 = "data: {\"choices\":[{\"delta\":{\"content\":\"follow-up-ok\"}}]}\n\ndata: [DONE]\n\n";
            let resp2 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                sse2.len(),
                sse2
            );
            s2.write_all(resp2.as_bytes()).unwrap();
            s2.flush().unwrap();
        });

        let cfg = LlmConfig {
            provider: "openai".into(),
            base_url: format!("http://{addr}/v1"),
            model: "syki-lite-v5".into(),
            ..Default::default()
        };
        let cancel_flag = Arc::new(AtomicBool::new(false));
        let cancel_bg = Arc::clone(&cancel_flag);
        let cfg_bg = cfg.clone();

        let req1_handle = std::thread::spawn(move || {
            query_llm_sync_with_data_dir(
                "slow prompt",
                &cfg_bg,
                Duration::from_secs(30),
                None,
                Some(&cancel_bg),
            )
        });

        first_started.wait();
        let cancel_t0 = Instant::now();
        cancel_flag.store(true, Ordering::SeqCst);

        let err = req1_handle
            .join()
            .expect("req1 thread panicked")
            .expect_err("cancelled streaming request must return Err");
        let cancel_elapsed = cancel_t0.elapsed();
        assert_eq!(err, "cancelled");
        assert!(
            cancel_elapsed < Duration::from_secs(1),
            "streaming cancel took {:?} (expected < 1s)",
            cancel_elapsed
        );

        // Follow-up request must succeed immediately because the cancelled socket was closed.
        let followup_t0 = Instant::now();
        let reply =
            query_llm_sync_with_data_dir("next prompt", &cfg, Duration::from_secs(5), None, None)
                .expect("follow-up request should succeed immediately");
        assert_eq!(reply, "follow-up-ok");
        assert!(
            followup_t0.elapsed() < Duration::from_secs(1),
            "follow-up request took {:?}",
            followup_t0.elapsed()
        );
        assert!(first_closed.load(Ordering::SeqCst));
        srv.join().unwrap();
    }

    #[test]
    fn cancelling_two_stage_json_between_stages_skips_stage_b_and_allows_followup() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().unwrap();

        let cancel_flag = Arc::new(AtomicBool::new(false));
        let cancel_srv = Arc::clone(&cancel_flag);
        let stage_requests = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let stage_requests_srv = Arc::clone(&stage_requests);

        let srv = std::thread::spawn(move || {
            // Request 1 (Stage A of cancelled two_stage_json): return SSE hint and flip cancel_flag
            // right before finishing Stage A so Stage B must never be sent.
            let (mut s1, _) = listener.accept().unwrap();
            let req1 = read_full_http_request(&mut s1).expect("read stage A");
            assert!(req1.contains("\"stream\":true"));
            stage_requests_srv.fetch_add(1, Ordering::SeqCst);
            cancel_srv.store(true, Ordering::SeqCst);
            let sse_a = "data: {\"choices\":[{\"delta\":{\"content\":\"knowledge.searchSemantic\"}}]}\n\ndata: [DONE]\n\n";
            let resp_a = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                sse_a.len(),
                sse_a
            );
            s1.write_all(resp_a.as_bytes()).unwrap();
            s1.flush().unwrap();
            drop(s1);

            // Request 2 (Follow-up non-cancelled request): must be the very next request received.
            let (mut s2, _) = listener.accept().unwrap();
            let req2 = read_full_http_request(&mut s2).expect("read follow-up");
            assert!(
                req2.contains("follow-up-prompt"),
                "Stage B must not have been sent after cancel; got: {req2}"
            );
            let sse2 =
                "data: {\"choices\":[{\"delta\":{\"content\":\"recovered\"}}]}\n\ndata: [DONE]\n\n";
            let resp2 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                sse2.len(),
                sse2
            );
            s2.write_all(resp2.as_bytes()).unwrap();
            s2.flush().unwrap();
        });

        let cfg_two_stage = LlmConfig {
            provider: "openai".into(),
            base_url: format!("http://{addr}/v1"),
            model: "syki-lite-v5".into(),
            two_stage_json: Some(true),
            ..Default::default()
        };

        let t0 = Instant::now();
        let err = query_llm_sync_with_data_dir(
            "two-stage prompt",
            &cfg_two_stage,
            Duration::from_secs(10),
            None,
            Some(&cancel_flag),
        )
        .expect_err("two_stage_json cancelled between Stage A and B must return Err");
        assert_eq!(err, "cancelled");
        assert!(
            t0.elapsed() < Duration::from_secs(1),
            "two_stage_json cancel took {:?}",
            t0.elapsed()
        );
        assert_eq!(stage_requests.load(Ordering::SeqCst), 1);

        let cfg_next = LlmConfig {
            provider: "openai".into(),
            base_url: format!("http://{addr}/v1"),
            model: "syki-lite-v5".into(),
            ..Default::default()
        };
        let reply = query_llm_sync_with_data_dir(
            "follow-up-prompt",
            &cfg_next,
            Duration::from_secs(5),
            None,
            None,
        )
        .expect("follow-up request should succeed");
        assert_eq!(reply, "recovered");
        srv.join().unwrap();
    }
}
