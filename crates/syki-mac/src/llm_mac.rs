//! Minimal macOS LLM runner for `syki-mac`.
//!
//! Uses `/usr/bin/curl` (built-in on macOS) via [`crate::curl_mac`] so no extra
//! Rust HTTP crates are needed, and delegates provider classification, URL
//! resolution, request payload building, and response cleaning to
//! [`syki_core::llm_protocol`] so macOS and Windows behave identically.
//!
//! Supports:
//! - Managed local `llama-server` (`syki-lite`, `syki-small`, `syki-diagram`)
//!   via [`crate::lite_mac::ensure_lite_server`]
//! - Native Ollama (`/api/chat`, defaulting to `http://127.0.0.1:11434`)
//! - OpenAI-compatible Chat Completions endpoints (OpenAI, OpenRouter, LM Studio,
//!   custom `http(s)://...`)
//! - Google Gemini `generateContent` API (`x-goog-api-key` header)
//! - Anthropic Messages API (`x-api-key` header)

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Value};
use syki_core::api_host::{is_loopback_api_host, normalize_api_host};
use syki_core::llm_protocol::{
    build_anthropic_messages_body, build_gemini_generate_content_body, build_ollama_chat_body,
    build_openai_chat_body, classify_managed_sidecar,
    extract_response_text as extract_protocol_text, resolve_anthropic_messages_url,
    resolve_api_key_with_env, resolve_base_url, resolve_gemini_generate_content_url, resolve_model,
    resolve_ollama_chat_url, resolve_openai_chat_url, resolve_provider, resolve_wire_protocol,
    LlmWireProtocol, ManagedSidecarTarget, DEFAULT_ANTHROPIC_VERSION,
};

use crate::curl_mac;
use crate::lite_mac;
use crate::speech_mac::EmitJs;

const DEFAULT_TIMEOUT_SECS: u64 = 120;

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

#[derive(Debug, Clone)]
struct LlmReqConfig {
    provider: String,
    base_url: String,
    model: String,
    api_key: String,
    system_prompt: String,
    temperature: Option<f64>,
    max_tokens: Option<u64>,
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

    Ok(LlmReqConfig {
        provider,
        base_url,
        model,
        api_key,
        system_prompt,
        temperature,
        max_tokens,
    })
}

fn validate_http_url(url: &str) -> Result<(), String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("AI エンドポイント (API Base URL) が設定されていません。".to_string());
    }
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err(format!("未対応の API Base URL です: {trimmed}"));
    }
    Ok(())
}

struct RequestSpec {
    url: String,
    headers: Vec<(String, String)>,
    body: Value,
    protocol: LlmWireProtocol,
    api_key: String,
}

fn build_request_spec_with_env<F>(
    cfg: &LlmReqConfig,
    prompt: &str,
    data_dir: &Path,
    env_lookup: F,
) -> Result<RequestSpec, String>
where
    F: FnMut(&str) -> Option<String>,
{
    let mut headers = vec![("Content-Type".to_string(), "application/json".to_string())];
    let resolved_provider = resolve_provider(&cfg.provider, &cfg.base_url);
    let resolved_base = resolve_base_url(&cfg.provider, &cfg.base_url);
    let resolved_model = resolve_model(&cfg.provider, &cfg.base_url, &cfg.model);
    let api_key = resolve_api_key_with_env(
        &cfg.api_key,
        &cfg.provider,
        &cfg.base_url,
        &cfg.model,
        env_lookup,
    );

    let sidecar = classify_managed_sidecar(&resolved_provider, &resolved_base, &cfg.model);
    match sidecar {
        Some(ManagedSidecarTarget::Lite | ManagedSidecarTarget::Diagram) => {
            let sidecar_model = if cfg.model.trim().is_empty() {
                if sidecar == Some(ManagedSidecarTarget::Diagram) {
                    "syki-diagram".to_string()
                } else if resolved_provider == "syki-small"
                    || cfg
                        .base_url
                        .to_ascii_lowercase()
                        .starts_with("syki-small://")
                {
                    "syki-small".to_string()
                } else {
                    "syki-lite-v8.4".to_string()
                }
            } else {
                cfg.model.clone()
            };
            let v1_base = lite_mac::ensure_lite_server(&sidecar_model, data_dir)?;
            let url = resolve_openai_chat_url(&v1_base);
            let body = build_openai_chat_body(
                &sidecar_model,
                &cfg.system_prompt,
                prompt,
                cfg.temperature,
                cfg.max_tokens,
                Some(false),
                true,
            );
            return Ok(RequestSpec {
                url,
                headers,
                body,
                protocol: LlmWireProtocol::OpenAiCompat,
                api_key: String::new(),
            });
        }
        Some(ManagedSidecarTarget::Decision)
            if !resolved_base.starts_with("http://") && !resolved_base.starts_with("https://") =>
        {
            return Err(
                "syki-decision は決定ルーター専用モデルのため、チャット推論には直接利用できません。"
                    .to_string(),
            );
        }
        Some(ManagedSidecarTarget::Decision) | None => {}
    }

    let protocol = resolve_wire_protocol(&resolved_provider, &resolved_base);
    match protocol {
        LlmWireProtocol::Ollama => {
            let url = resolve_ollama_chat_url(&resolved_base);
            validate_http_url(&url)?;
            let body = build_ollama_chat_body(&resolved_model, &cfg.system_prompt, prompt);
            Ok(RequestSpec {
                url,
                headers,
                body,
                protocol,
                api_key: String::new(),
            })
        }
        LlmWireProtocol::Anthropic => {
            let url = resolve_anthropic_messages_url(&resolved_base);
            validate_http_url(&url)?;
            if !api_key.is_empty() {
                headers.push(("x-api-key".to_string(), api_key.clone()));
            }
            headers.push((
                "anthropic-version".to_string(),
                DEFAULT_ANTHROPIC_VERSION.to_string(),
            ));
            let body = build_anthropic_messages_body(
                &resolved_model,
                &cfg.system_prompt,
                prompt,
                cfg.temperature,
                cfg.max_tokens,
            );
            Ok(RequestSpec {
                url,
                headers,
                body,
                protocol,
                api_key,
            })
        }
        LlmWireProtocol::Gemini => {
            let url = resolve_gemini_generate_content_url(&resolved_base, &resolved_model);
            validate_http_url(&url)?;
            if !api_key.is_empty() {
                headers.push(("x-goog-api-key".to_string(), api_key.clone()));
            }
            let body = build_gemini_generate_content_body(
                &resolved_model,
                &cfg.system_prompt,
                prompt,
                cfg.temperature,
                cfg.max_tokens,
            );
            Ok(RequestSpec {
                url,
                headers,
                body,
                protocol,
                api_key,
            })
        }
        LlmWireProtocol::OpenAiCompat => {
            validate_http_url(&resolved_base)?;
            let url = resolve_openai_chat_url(&resolved_base);
            if !api_key.is_empty() {
                headers.push(("Authorization".to_string(), format!("Bearer {api_key}")));
            }
            let local_compat = normalize_api_host(&resolved_base)
                .as_deref()
                .is_some_and(is_loopback_api_host);
            let body = build_openai_chat_body(
                &resolved_model,
                &cfg.system_prompt,
                prompt,
                cfg.temperature,
                cfg.max_tokens,
                Some(false),
                local_compat,
            );
            Ok(RequestSpec {
                url,
                headers,
                body,
                protocol,
                api_key,
            })
        }
    }
}

fn build_request_spec(
    cfg: &LlmReqConfig,
    prompt: &str,
    data_dir: &Path,
) -> Result<RequestSpec, String> {
    build_request_spec_with_env(cfg, prompt, data_dir, |name| std::env::var(name).ok())
}

fn extract_response_text(protocol: LlmWireProtocol, raw_body: &str) -> Result<String, String> {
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

    match extract_protocol_text(protocol, &parsed) {
        Some(s) if !s.is_empty() => Ok(s),
        Some(_) => Err("LLM から空の応答が返されました。".to_string()),
        None => Err("LLM 応答から本文を抽出できませんでした。".to_string()),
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
            let body_bytes = serde_json::to_vec(&spec.body).map_err(|e| e.to_string())?;
            let allow_http = spec.url.starts_with("http://");
            let raw_body = curl_mac::execute_curl_post_cancellable(
                &data_dir,
                "syki-llm-req",
                &spec.url,
                &spec.headers,
                &body_bytes,
                allow_http,
                DEFAULT_TIMEOUT_SECS,
                &cancel,
                &[&spec.api_key],
            )?;
            extract_response_text(spec.protocol, &raw_body)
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
    fn builds_ollama_gemini_anthropic_and_openai_requests_with_env_fallback() {
        let env = |name: &str| match name {
            "GEMINI_API_KEY" => Some("gem-env-key".to_string()),
            "ANTHROPIC_API_KEY" => Some("ant-env-key".to_string()),
            "OPENAI_API_KEY" => Some("oai-env-key".to_string()),
            _ => None,
        };
        let tmp = Path::new("/tmp");

        // Ollama defaults to http://127.0.0.1:11434/api/chat without env keys.
        let ollama_cfg = parse_llm_config(r#"{"provider":"ollama","model":"qwen2.5:7b"}"#).unwrap();
        let ollama_spec = build_request_spec_with_env(&ollama_cfg, "hi", tmp, env).unwrap();
        assert_eq!(ollama_spec.url, "http://127.0.0.1:11434/api/chat");
        assert_eq!(ollama_spec.protocol, LlmWireProtocol::Ollama);
        assert!(ollama_spec.api_key.is_empty());

        // Gemini strips /v1beta/openai, sets thinkingBudget=0 for gemini-2.5 with maxTokens<=1024,
        // and uses GEMINI_API_KEY on official host.
        let gemini_cfg = parse_llm_config(
            r#"{"provider":"gemini","baseUrl":"https://generativelanguage.googleapis.com/v1beta/openai","model":"gemini-2.5-flash","maxTokens":512}"#,
        )
        .unwrap();
        let gemini_spec = build_request_spec_with_env(&gemini_cfg, "hi", tmp, env).unwrap();
        assert_eq!(
            gemini_spec.url,
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
        );
        assert_eq!(gemini_spec.protocol, LlmWireProtocol::Gemini);
        assert_eq!(gemini_spec.api_key, "gem-env-key");
        assert!(gemini_spec
            .headers
            .contains(&("x-goog-api-key".to_string(), "gem-env-key".to_string())));
        assert_eq!(
            gemini_spec
                .body
                .pointer("/generationConfig/thinkingConfig/thinkingBudget"),
            Some(&json!(0))
        );

        // Anthropic resolves /v1/messages and uses ANTHROPIC_API_KEY on official host.
        let ant_cfg = parse_llm_config(r#"{"provider":"anthropic"}"#).unwrap();
        let ant_spec = build_request_spec_with_env(&ant_cfg, "hi", tmp, env).unwrap();
        assert_eq!(ant_spec.url, "https://api.anthropic.com/v1/messages");
        assert_eq!(ant_spec.protocol, LlmWireProtocol::Anthropic);
        assert_eq!(ant_spec.api_key, "ant-env-key");

        // Custom OpenAI-compat host never gets OPENAI_API_KEY fallback.
        let custom_cfg = parse_llm_config(
            r#"{"provider":"openai","baseUrl":"https://custom.example/v1","model":"m"}"#,
        )
        .unwrap();
        let custom_spec = build_request_spec_with_env(&custom_cfg, "hi", tmp, env).unwrap();
        assert_eq!(
            custom_spec.url,
            "https://custom.example/v1/chat/completions"
        );
        assert!(custom_spec.api_key.is_empty());

        // syki-decision is classified as ManagedSidecarTarget::Decision and rejected for direct chat.
        let dec_cfg = parse_llm_config(
            r#"{"provider":"syki-decision","baseUrl":"syki-decision://local","model":"syki-decision-v2"}"#,
        )
        .unwrap();
        assert!(build_request_spec_with_env(&dec_cfg, "hi", tmp, env).is_err());
    }

    #[test]
    fn extracts_provider_responses_and_filters_gemini_thoughts() {
        assert_eq!(
            extract_response_text(
                LlmWireProtocol::OpenAiCompat,
                r#"{"choices":[{"message":{"content":"<think>hidden</think>hello"}}]}"#,
            )
            .unwrap(),
            "hello"
        );
        assert_eq!(
            extract_response_text(
                LlmWireProtocol::Gemini,
                r#"{"candidates":[{"content":{"parts":[{"text":"reasoning","thought":true},{"text":"hi"}]}}]}"#,
            )
            .unwrap(),
            "hi"
        );
        assert_eq!(
            extract_response_text(
                LlmWireProtocol::Anthropic,
                r#"{"content":[{"type":"text","text":"hey"}]}"#,
            )
            .unwrap(),
            "hey"
        );
        assert_eq!(
            extract_response_text(
                LlmWireProtocol::Ollama,
                r#"{"message":{"content":"from-ollama"}}"#,
            )
            .unwrap(),
            "from-ollama"
        );
    }
}
