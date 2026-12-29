//! Minimal macOS LLM runner for `syki-mac`.
//!
//! Uses `/usr/bin/curl` (built-in on macOS) so no extra Rust HTTP crates are
//! needed. Supports:
//! - Managed local `llama-server` (`syki-lite`, `syki-small`, `syki-diagram`)
//!   via [`crate::lite_mac::ensure_lite_server`]
//! - OpenAI-compatible Chat Completions endpoints (OpenAI, OpenRouter, Ollama,
//!   LM Studio, custom `http(s)://...`)
//! - Google Gemini `generateContent` API (`x-goog-api-key` header)
//! - Anthropic Messages API (`x-api-key` header)
//!
//! Secrets are passed via `curl -K -` stdin and request bodies via a temporary
//! file removed on drop so API keys never appear in process argv and large
//! prompts do not hit OS `ARG_MAX`.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};

use crate::lite_mac;
use crate::speech_mac::EmitJs;

const DEFAULT_TIMEOUT_SECS: u64 = 120;
const MAX_TOKENS_DEFAULT: u64 = 2048;

static CANCEL_MAP: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();

fn cancel_map() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    CANCEL_MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn register_cancel(req_id: &str) -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    if !req_id.is_empty() {
        if let Ok(mut map) = cancel_map().lock() {
            map.insert(req_id.to_string(), Arc::clone(&flag));
        }
    }
    flag
}

fn unregister_cancel(req_id: &str) {
    if !req_id.is_empty() {
        if let Ok(mut map) = cancel_map().lock() {
            map.remove(req_id);
        }
    }
}

pub fn cancel_llm_request(req_id: &str) -> bool {
    let id = req_id.trim();
    if id.is_empty() {
        return false;
    }
    if let Ok(map) = cancel_map().lock() {
        if let Some(flag) = map.get(id) {
            flag.store(true, Ordering::Release);
            return true;
        }
    }
    false
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum LlmProviderKind {
    ManagedLocal,
    Gemini,
    Anthropic,
    OpenAiCompat,
}

#[derive(Debug, Clone)]
struct LlmReqConfig {
    provider: String,
    base_url: String,
    model: String,
    api_key: String,
    system_prompt: String,
    temperature: Option<f64>,
    max_tokens: Option<u64>,
    kind: LlmProviderKind,
}

fn parse_llm_config(cfg_json: &str) -> Result<LlmReqConfig, String> {
    let val: Value = if cfg_json.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(cfg_json).map_err(|e| format!("invalid LLM config JSON: {e}"))?
    };

    let get_str = |keys: &[&str]| -> String {
        for k in keys {
            if let Some(s) = val.get(*k).and_then(|v| v.as_str()) {
                let t = s.trim();
                if !t.is_empty() {
                    return t.to_string();
                }
            }
        }
        String::new()
    };

    let provider = get_str(&["provider"]).to_lowercase();
    let base_url = get_str(&["baseUrl", "base_url", "apiBaseUrl"]);
    let model = get_str(&["model", "modelName"]);
    let api_key = get_str(&["apiKey", "api_key"]);
    let system_prompt = get_str(&["systemPrompt", "system_prompt", "system"]);
    let temperature = val.get("temperature").and_then(|v| v.as_f64());
    let max_tokens = val
        .get("maxTokens")
        .or_else(|| val.get("max_tokens"))
        .and_then(|v| v.as_u64())
        .filter(|&n| n > 0);

    let kind = classify_provider(&provider, &base_url, &model);
    Ok(LlmReqConfig {
        provider,
        base_url,
        model,
        api_key,
        system_prompt,
        temperature,
        max_tokens,
        kind,
    })
}

fn classify_provider(provider: &str, base_url: &str, model: &str) -> LlmProviderKind {
    let p = provider.to_lowercase();
    let u = base_url.to_lowercase();
    let m = model.to_lowercase();

    if p == "syki-lite"
        || p == "syki-small"
        || p == "syki-diagram"
        || u.starts_with("syki-lite://")
        || u.starts_with("syki-small://")
        || u.starts_with("syki-diagram://")
        || m.starts_with("syki-lite")
        || m == "syki-small"
        || m.starts_with("syki-diagram")
    {
        return LlmProviderKind::ManagedLocal;
    }
    if p == "gemini" || u.contains("generativelanguage.googleapis.com") {
        return LlmProviderKind::Gemini;
    }
    if p == "anthropic" || p == "claude" || u.contains("api.anthropic.com") {
        return LlmProviderKind::Anthropic;
    }
    LlmProviderKind::OpenAiCompat
}

fn resolve_openai_url(base_url: &str) -> Result<String, String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("AI エンドポイント (API Base URL) が設定されていません。".to_string());
    }
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err(format!("未対応の API Base URL です: {trimmed}"));
    }
    if trimmed.ends_with("/chat/completions") {
        Ok(trimmed.to_string())
    } else if trimmed.ends_with("/v1") {
        Ok(format!("{trimmed}/chat/completions"))
    } else {
        Ok(format!("{trimmed}/v1/chat/completions"))
    }
}

fn resolve_gemini_url(base_url: &str, model: &str) -> String {
    let base = if base_url.trim().is_empty() {
        "https://generativelanguage.googleapis.com"
    } else {
        base_url.trim().trim_end_matches('/')
    };
    let mdl = if model.trim().is_empty() {
        "gemini-2.5-flash"
    } else {
        model.trim().trim_start_matches("models/")
    };
    if base.ends_with("/v1beta") || base.ends_with("/v1") {
        format!("{base}/models/{mdl}:generateContent")
    } else {
        format!("{base}/v1beta/models/{mdl}:generateContent")
    }
}

fn resolve_anthropic_url(base_url: &str) -> String {
    let base = if base_url.trim().is_empty() {
        "https://api.anthropic.com"
    } else {
        base_url.trim().trim_end_matches('/')
    };
    if base.ends_with("/messages") {
        base.to_string()
    } else if base.ends_with("/v1") {
        format!("{base}/messages")
    } else {
        format!("{base}/v1/messages")
    }
}

struct RequestSpec {
    url: String,
    headers: Vec<(String, String)>,
    body: Value,
}

fn build_request_spec(
    cfg: &LlmReqConfig,
    prompt: &str,
    data_dir: &Path,
) -> Result<RequestSpec, String> {
    let mut headers = vec![("Content-Type".to_string(), "application/json".to_string())];
    match cfg.kind {
        LlmProviderKind::ManagedLocal => {
            let model_id = if cfg.model.is_empty() {
                if cfg.provider == "syki-small" || cfg.base_url.starts_with("syki-small://") {
                    "syki-small".to_string()
                } else if cfg.provider == "syki-diagram"
                    || cfg.base_url.starts_with("syki-diagram://")
                {
                    "syki-diagram".to_string()
                } else {
                    "syki-lite-v8.4".to_string()
                }
            } else {
                cfg.model.clone()
            };
            let v1_base = lite_mac::ensure_lite_server(&model_id, data_dir)?;
            let url = format!("{}/chat/completions", v1_base.trim_end_matches('/'));
            let body = build_openai_body(cfg, &model_id, prompt);
            Ok(RequestSpec { url, headers, body })
        }
        LlmProviderKind::OpenAiCompat => {
            let url = resolve_openai_url(&cfg.base_url)?;
            if !cfg.api_key.is_empty() {
                headers.push((
                    "Authorization".to_string(),
                    format!("Bearer {}", cfg.api_key),
                ));
            }
            let model_id = if cfg.model.is_empty() {
                "gpt-4o-mini"
            } else {
                &cfg.model
            };
            let body = build_openai_body(cfg, model_id, prompt);
            Ok(RequestSpec { url, headers, body })
        }
        LlmProviderKind::Gemini => {
            let url = resolve_gemini_url(&cfg.base_url, &cfg.model);
            if !cfg.api_key.is_empty() {
                headers.push(("x-goog-api-key".to_string(), cfg.api_key.clone()));
            }
            let mut body = json!({
                "contents": [{ "role": "user", "parts": [{ "text": prompt }] }],
            });
            if !cfg.system_prompt.is_empty() {
                body["systemInstruction"] = json!({ "parts": [{ "text": cfg.system_prompt }] });
            }
            let mut gen_cfg = json!({});
            if let Some(t) = cfg.temperature {
                gen_cfg["temperature"] = json!(t);
            }
            if let Some(m) = cfg.max_tokens {
                gen_cfg["maxOutputTokens"] = json!(m);
            }
            if gen_cfg.as_object().is_some_and(|o| !o.is_empty()) {
                body["generationConfig"] = gen_cfg;
            }
            Ok(RequestSpec { url, headers, body })
        }
        LlmProviderKind::Anthropic => {
            let url = resolve_anthropic_url(&cfg.base_url);
            if !cfg.api_key.is_empty() {
                headers.push(("x-api-key".to_string(), cfg.api_key.clone()));
            }
            headers.push(("anthropic-version".to_string(), "2023-06-01".to_string()));
            let model_id = if cfg.model.is_empty() {
                "claude-3-5-sonnet-latest"
            } else {
                &cfg.model
            };
            let mut body = json!({
                "model": model_id,
                "max_tokens": cfg.max_tokens.unwrap_or(MAX_TOKENS_DEFAULT),
                "messages": [{ "role": "user", "content": prompt }],
            });
            if !cfg.system_prompt.is_empty() {
                body["system"] = json!(cfg.system_prompt);
            }
            if let Some(t) = cfg.temperature {
                body["temperature"] = json!(t);
            }
            Ok(RequestSpec { url, headers, body })
        }
    }
}

fn build_openai_body(cfg: &LlmReqConfig, model_id: &str, prompt: &str) -> Value {
    let mut messages = Vec::new();
    if !cfg.system_prompt.is_empty() {
        messages.push(json!({ "role": "system", "content": cfg.system_prompt }));
    }
    messages.push(json!({ "role": "user", "content": prompt }));
    let mut body = json!({
        "model": model_id,
        "stream": false,
        "messages": messages,
    });
    if let Some(t) = cfg.temperature {
        body["temperature"] = json!(t);
    }
    if let Some(m) = cfg.max_tokens {
        body["max_tokens"] = json!(m);
    }
    if cfg.kind == LlmProviderKind::ManagedLocal {
        if lite_mac::is_small_model_id(model_id) {
            body["chat_template_kwargs"] = json!({ "reasoning_effort": "low" });
            body["repeat_penalty"] = json!(1.0);
        } else {
            body["chat_template_kwargs"] = json!({ "enable_thinking": false });
        }
    }
    body
}

fn strip_reasoning_and_harmony(raw: &str) -> String {
    let mut out = raw.to_string();
    if let Some(pos) = out.rfind("<|channel|>final") {
        let after = &out[pos + "<|channel|>final".len()..];
        let trimmed = after.strip_prefix("<|message|>").unwrap_or(after);
        out = trimmed.to_string();
    } else {
        while let Some(start) = out.find("<|channel|>analysis") {
            if let Some(rel_end) = out[start..].find("<|end|>") {
                let end = start + rel_end + "<|end|>".len();
                out.replace_range(start..end, "");
            } else {
                out.truncate(start);
                break;
            }
        }
    }
    for tok in [
        "<|start|>assistant",
        "<|channel|>final",
        "<|channel|>commentary",
        "<|channel|>analysis",
        "<|start|>",
        "<|end|>",
        "<|message|>",
        "<|return|>",
        "<|call|>",
        "<|channel|>",
        "<|constrain|>",
    ] {
        if out.contains(tok) {
            out = out.replace(tok, "");
        }
    }
    while let Some(start) = out.find("<think>") {
        if let Some(rel_end) = out[start..].find("</think>") {
            let end = start + rel_end + "</think>".len();
            out.replace_range(start..end, "");
        } else {
            out.truncate(start);
            break;
        }
    }
    while let Some(end_tag) = out.find("</think>") {
        out.drain(..end_tag + "</think>".len());
    }
    out.trim().to_string()
}

fn escape_curl_config_value(raw: &str) -> String {
    raw.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace(['\r', '\n'], " ")
}

struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn extract_response_text(kind: &LlmProviderKind, raw_body: &str) -> Result<String, String> {
    let parsed: Value = serde_json::from_str(raw_body).map_err(|_| {
        let preview: String = raw_body.trim().chars().take(240).collect();
        format!("LLM 応答の解析に失敗しました: {preview}")
    })?;

    if let Some(err_msg) = parsed
        .get("error")
        .and_then(|e| e.get("message").or(Some(e)))
        .and_then(|v| {
            v.as_str()
                .map(str::to_string)
                .or_else(|| Some(v.to_string()))
        })
    {
        return Err(err_msg);
    }

    let text = match kind {
        LlmProviderKind::Gemini => parsed
            .get("candidates")
            .and_then(|c| c.as_array())
            .and_then(|arr| arr.first())
            .and_then(|c| c.get("content"))
            .and_then(|c| c.get("parts"))
            .and_then(|p| p.as_array())
            .map(|parts| {
                parts
                    .iter()
                    .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
                    .collect::<Vec<_>>()
                    .join("")
            }),
        LlmProviderKind::Anthropic => {
            parsed
                .get("content")
                .and_then(|c| c.as_array())
                .map(|blocks| {
                    blocks
                        .iter()
                        .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                        .collect::<Vec<_>>()
                        .join("")
                })
        }
        LlmProviderKind::ManagedLocal | LlmProviderKind::OpenAiCompat => parsed
            .get("choices")
            .and_then(|c| c.as_array())
            .and_then(|arr| arr.first())
            .and_then(|c| c.get("message").or_else(|| c.get("delta")))
            .and_then(|m| m.get("content"))
            .and_then(|t| t.as_str())
            .map(strip_reasoning_and_harmony),
    };

    match text {
        Some(s) if !s.is_empty() => Ok(s),
        Some(_) => Err("LLM から空の応答が返されました。".to_string()),
        None => Err("LLM 応答から本文を抽出できませんでした。".to_string()),
    }
}

fn execute_curl_post(
    url: &str,
    headers: &[(String, String)],
    body_json: &Value,
    cancel: &AtomicBool,
    req_id: &str,
) -> Result<String, String> {
    let body_bytes = serde_json::to_vec(body_json).map_err(|e| e.to_string())?;
    let safe_id: String = req_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(32)
        .collect();
    let tmp_path = std::env::temp_dir().join(format!(
        "syki_llm_{}_{}_{}.json",
        std::process::id(),
        safe_id,
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::write(&tmp_path, &body_bytes).map_err(|e| e.to_string())?;
    let _tmp_guard = TempFileGuard(tmp_path.clone());

    let mut config_lines = String::new();
    for (k, v) in headers {
        config_lines.push_str(&format!(
            "header = \"{}: {}\"\n",
            escape_curl_config_value(k),
            escape_curl_config_value(v)
        ));
    }

    let mut child = Command::new("/usr/bin/curl")
        .args([
            "-sS",
            "--max-time",
            &DEFAULT_TIMEOUT_SECS.to_string(),
            "-K",
            "-",
            "-X",
            "POST",
            "--data-binary",
        ])
        .arg(format!("@{}", tmp_path.display()))
        .arg(url)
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
                    let preview: String = detail.chars().take(240).collect();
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

fn emit_llm_result(emit: &Option<EmitJs>, req_id: &str, result: &str, error: &str) {
    let Some(cb) = emit else {
        return;
    };
    let msg = json!({
        "topic": "llm:result",
        "payload": {
            "reqId": req_id,
            "result": result,
            "error": error,
        }
    });
    if let Ok(raw) = serde_json::to_string(&msg) {
        cb(format!(
            "window.__sykiMacReceive && window.__sykiMacReceive({raw});"
        ));
    }
}

pub fn query_llm_async(
    req_id: String,
    prompt: String,
    cfg_json: String,
    data_dir: PathBuf,
    emit: Option<EmitJs>,
) {
    let cancel = register_cancel(&req_id);
    std::thread::spawn(move || {
        struct UnregisterGuard(String);
        impl Drop for UnregisterGuard {
            fn drop(&mut self) {
                unregister_cancel(&self.0);
            }
        }
        let _guard = UnregisterGuard(req_id.clone());

        let outcome = (|| -> Result<String, String> {
            let cfg = parse_llm_config(&cfg_json)?;
            if cancel.load(Ordering::Acquire) {
                return Err("キャンセルしました".to_string());
            }
            let spec = build_request_spec(&cfg, &prompt, &data_dir)?;
            if cancel.load(Ordering::Acquire) {
                return Err("キャンセルしました".to_string());
            }
            let raw_body =
                execute_curl_post(&spec.url, &spec.headers, &spec.body, &cancel, &req_id)?;
            extract_response_text(&cfg.kind, &raw_body)
        })();

        match outcome {
            Ok(text) => emit_llm_result(&emit, &req_id, &text, ""),
            Err(err) => emit_llm_result(&emit, &req_id, "", &err),
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_providers_accurately() {
        assert_eq!(
            classify_provider("syki-lite", "", ""),
            LlmProviderKind::ManagedLocal
        );
        assert_eq!(
            classify_provider("custom", "syki-small://local", "syki-small"),
            LlmProviderKind::ManagedLocal
        );
        assert_eq!(
            classify_provider("gemini", "", "gemini-2.5-flash"),
            LlmProviderKind::Gemini
        );
        assert_eq!(
            classify_provider("", "https://generativelanguage.googleapis.com", ""),
            LlmProviderKind::Gemini
        );
        assert_eq!(
            classify_provider("anthropic", "", ""),
            LlmProviderKind::Anthropic
        );
        assert_eq!(
            classify_provider("openai", "https://api.openai.com/v1", "gpt-4o-mini"),
            LlmProviderKind::OpenAiCompat
        );
    }

    #[test]
    fn resolves_endpoint_urls() {
        assert_eq!(
            resolve_openai_url("http://127.0.0.1:11434").unwrap(),
            "http://127.0.0.1:11434/v1/chat/completions"
        );
        assert_eq!(
            resolve_openai_url("https://api.openai.com/v1/").unwrap(),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            resolve_gemini_url("", "gemini-2.5-flash"),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
        );
        assert_eq!(
            resolve_anthropic_url(""),
            "https://api.anthropic.com/v1/messages"
        );
    }

    #[test]
    fn extracts_provider_responses() {
        assert_eq!(
            extract_response_text(
                &LlmProviderKind::OpenAiCompat,
                r#"{"choices":[{"message":{"content":"hello"}}]}"#,
            )
            .unwrap(),
            "hello"
        );
        assert_eq!(
            extract_response_text(
                &LlmProviderKind::Gemini,
                r#"{"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}"#,
            )
            .unwrap(),
            "hi"
        );
        assert_eq!(
            extract_response_text(
                &LlmProviderKind::Anthropic,
                r#"{"content":[{"type":"text","text":"hey"}]}"#,
            )
            .unwrap(),
            "hey"
        );
    }
}
