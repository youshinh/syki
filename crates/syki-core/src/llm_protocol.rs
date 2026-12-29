//! Shared LLM wire-protocol classification, endpoint URL resolution,
//! request payload builders, and response text sanitization/extraction.
//!
//! Used by both `syki-win` and `syki-mac` so provider routing, official-host
//! environment API key fallback, Gemini `thinkingConfig` / `thought: true`
//! handling, and `<think>` / Harmony tag stripping behave identically across
//! platforms without adding OS bindings or HTTP client crates to `syki-core`.

use serde_json::{json, Value};

use crate::api_host::normalize_api_host;

pub const OFFICIAL_OPENAI_HOST: &str = "api.openai.com";
pub const OFFICIAL_ANTHROPIC_HOST: &str = "api.anthropic.com";
pub const OFFICIAL_GEMINI_HOST: &str = "generativelanguage.googleapis.com";

pub const DEFAULT_OLLAMA_BASE_URL: &str = "http://127.0.0.1:11434";
pub const DEFAULT_OPENAI_BASE_URL: &str = "https://api.openai.com/v1";
pub const DEFAULT_ANTHROPIC_BASE_URL: &str = "https://api.anthropic.com/v1";
pub const DEFAULT_GEMINI_BASE_URL: &str = "https://generativelanguage.googleapis.com/v1beta/openai";
pub const DEFAULT_GEMINI_API_ROOT: &str = "https://generativelanguage.googleapis.com";

pub const DEFAULT_ANTHROPIC_VERSION: &str = "2023-06-01";
pub const DEFAULT_MAX_TOKENS: u64 = 2048;

pub const LITE_PRESET_BASE_URL: &str = "syki-lite://local";
pub const DIAGRAM_PRESET_BASE_URL: &str = "syki-diagram://local";
pub const DECISION_PRESET_BASE_URL: &str = "syki-decision://local";
pub const DECISION_MODEL_ID: &str = "syki-decision-v2";

/// Managed local sidecar targets handled directly by the host runtime.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ManagedSidecarTarget {
    Decision,
    Lite,
    Diagram,
}

/// Wire protocol used to communicate with an LLM or VLM endpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LlmWireProtocol {
    Ollama,
    Anthropic,
    Gemini,
    OpenAiCompat,
}

/// Returns `true` when `model` refers to the managed `syki-small` reasoning model.
pub fn is_small_model_id(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    lower.contains("syki-small") || lower.contains("v5_grpo2c") || lower == "small"
}

/// Returns `true` when `(provider, base_url, model)` targets a managed `syki-decision` model.
pub fn is_syki_decision_target(provider: &str, base_url: &str, model: &str) -> bool {
    let p = provider.trim().to_ascii_lowercase();
    if p == "syki-decision" || p == DECISION_MODEL_ID || p.starts_with("syki-decision-") {
        return true;
    }
    let b = base_url.trim().to_ascii_lowercase();
    if b == DECISION_PRESET_BASE_URL || b.starts_with("syki-decision://") {
        return true;
    }
    let m = model.trim().to_ascii_lowercase();
    m == "syki-decision" || m == DECISION_MODEL_ID || m.starts_with("syki-decision-")
}

/// Classifies whether `(provider, base_url, model)` targets a managed local sidecar.
pub fn classify_managed_sidecar(
    provider: &str,
    base_url: &str,
    model: &str,
) -> Option<ManagedSidecarTarget> {
    if is_syki_decision_target(provider, base_url, model) {
        return Some(ManagedSidecarTarget::Decision);
    }
    let p = provider.trim().to_ascii_lowercase();
    let b = base_url.trim().to_ascii_lowercase();
    let m = model.trim().to_ascii_lowercase();
    if p == "syki-diagram"
        || b == DIAGRAM_PRESET_BASE_URL
        || b.starts_with("syki-diagram://")
        || m.starts_with("syki-diagram")
    {
        return Some(ManagedSidecarTarget::Diagram);
    }
    if p == "syki-lite"
        || p == "syki-small"
        || b == LITE_PRESET_BASE_URL
        || b.starts_with("syki-lite://")
        || b.starts_with("syki-small://")
        || is_small_model_id(model)
    {
        return Some(ManagedSidecarTarget::Lite);
    }
    None
}

/// Resolves the canonical lowercase provider identifier from explicit `provider` and `base_url`.
pub fn resolve_provider(provider: &str, base_url: &str) -> String {
    let p = provider.trim().to_ascii_lowercase();
    if !p.is_empty() {
        return p;
    }
    let u = base_url.to_ascii_lowercase();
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

/// Resolves the base URL for `(provider, base_url)`, applying provider defaults when blank.
pub fn resolve_base_url(provider: &str, base_url: &str) -> String {
    let u = base_url.trim().trim_end_matches('/');
    if !u.is_empty() {
        return u.to_string();
    }
    match resolve_provider(provider, base_url).as_str() {
        "ollama" => DEFAULT_OLLAMA_BASE_URL.to_string(),
        "anthropic" | "claude" => DEFAULT_ANTHROPIC_BASE_URL.to_string(),
        "gemini" => DEFAULT_GEMINI_BASE_URL.to_string(),
        _ => DEFAULT_OPENAI_BASE_URL.to_string(),
    }
}

/// Resolves the model name for `(provider, base_url, model)`, applying provider defaults when blank.
pub fn resolve_model(provider: &str, base_url: &str, model: &str) -> String {
    let m = model.trim();
    if !m.is_empty() {
        return m.to_string();
    }
    match resolve_provider(provider, base_url).as_str() {
        "ollama" => "qwen2.5:7b".to_string(),
        "anthropic" | "claude" => "claude-3-5-sonnet-latest".to_string(),
        "gemini" => "gemini-2.5-flash".to_string(),
        _ => "gpt-4o-mini".to_string(),
    }
}

/// Resolves the wire protocol from a normalized provider name and resolved base URL.
pub fn resolve_wire_protocol(provider: &str, base: &str) -> LlmWireProtocol {
    let p = provider.trim().to_ascii_lowercase();
    let b = base.trim().trim_end_matches('/').to_ascii_lowercase();
    if p == "ollama" {
        return LlmWireProtocol::Ollama;
    }
    if p == "anthropic" || p == "claude" || b.contains("anthropic") {
        return LlmWireProtocol::Anthropic;
    }
    if p == "gemini"
        || (b.contains("googleapis.com") && !b.contains("/openai"))
        || b.ends_with("/v1beta")
    {
        return LlmWireProtocol::Gemini;
    }
    LlmWireProtocol::OpenAiCompat
}

/// Returns the official environment variable name for `base_url` if and only if its
/// normalized authority matches an official cloud API host.
pub fn official_env_api_key_var(base_url: &str) -> Option<&'static str> {
    let host = normalize_api_host(base_url)?;
    match host.as_str() {
        OFFICIAL_GEMINI_HOST => Some("GEMINI_API_KEY"),
        OFFICIAL_ANTHROPIC_HOST => Some("ANTHROPIC_API_KEY"),
        OFFICIAL_OPENAI_HOST => Some("OPENAI_API_KEY"),
        _ => None,
    }
}

/// Resolves the effective API key with a custom environment lookup function.
///
/// Environment variable fallbacks apply only to official cloud hosts and never
/// to managed local sidecars or custom endpoints.
pub fn resolve_api_key_with_env<F>(
    explicit_api_key: &str,
    provider: &str,
    base_url: &str,
    model: &str,
    mut env_lookup: F,
) -> String
where
    F: FnMut(&str) -> Option<String>,
{
    let k = explicit_api_key.trim();
    if !k.is_empty() {
        return k.to_string();
    }
    let resolved_provider = resolve_provider(provider, base_url);
    let resolved_base_url = resolve_base_url(provider, base_url);
    if classify_managed_sidecar(&resolved_provider, &resolved_base_url, model).is_some() {
        return String::new();
    }
    let Some(env_var) = official_env_api_key_var(&resolved_base_url) else {
        return String::new();
    };
    env_lookup(env_var)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_default()
}

/// Returns `chat_template_kwargs` for managed local `llama-server` models.
pub fn local_chat_template_kwargs(model: &str) -> Value {
    if is_small_model_id(model) {
        json!({ "reasoning_effort": "low" })
    } else {
        json!({ "enable_thinking": false })
    }
}

/// Strips `/v1beta/openai`, `/v1/openai`, `/openai`, or `/v1beta` suffixes from a Gemini base URL.
pub fn resolve_gemini_root(base: &str) -> &str {
    let b = base.trim().trim_end_matches('/');
    b.strip_suffix("/v1beta/openai")
        .or_else(|| b.strip_suffix("/v1/openai"))
        .or_else(|| b.strip_suffix("/openai"))
        .or_else(|| b.strip_suffix("/v1beta"))
        .unwrap_or(b)
}

/// Builds the native Gemini `generateContent` endpoint URL, stripping `/v1beta/openai` if present.
pub fn resolve_gemini_generate_content_url(base: &str, model: &str) -> String {
    let root = resolve_gemini_root(base);
    let root = if root.is_empty() {
        DEFAULT_GEMINI_API_ROOT
    } else {
        root
    };
    let clean_model = model.trim().trim_start_matches("models/");
    let clean_model = if clean_model.is_empty() {
        "gemini-2.5-flash"
    } else {
        clean_model
    };
    format!("{root}/v1beta/models/{clean_model}:generateContent")
}

/// Builds the native Ollama `/api/chat` endpoint URL, defaulting to `http://127.0.0.1:11434`.
pub fn resolve_ollama_chat_url(base: &str) -> String {
    let b = base.trim().trim_end_matches('/');
    let b = if b.is_empty() {
        DEFAULT_OLLAMA_BASE_URL
    } else {
        b
    };
    if b.ends_with("/api/chat") {
        b.to_string()
    } else {
        format!("{b}/api/chat")
    }
}

/// Builds the Anthropic `/messages` endpoint URL.
pub fn resolve_anthropic_messages_url(base: &str) -> String {
    let b = base.trim().trim_end_matches('/');
    let b = if b.is_empty() {
        DEFAULT_ANTHROPIC_BASE_URL
    } else {
        b
    };
    if b.ends_with("/messages") {
        b.to_string()
    } else if b.ends_with("/v1") {
        format!("{b}/messages")
    } else {
        format!("{b}/v1/messages")
    }
}

/// Builds the OpenAI-compatible `/chat/completions` endpoint URL.
pub fn resolve_openai_chat_url(base: &str) -> String {
    let b = base.trim().trim_end_matches('/');
    if b.ends_with("/chat/completions") {
        b.to_string()
    } else if b.ends_with("/v1") || b.ends_with("/v1beta") || b.ends_with("/openai") {
        format!("{b}/chat/completions")
    } else {
        format!("{b}/v1/chat/completions")
    }
}

/// Builds a native Ollama `/api/chat` JSON request payload.
pub fn build_ollama_chat_body(model: &str, system_prompt: &str, prompt: &str) -> Value {
    let mut messages = Vec::new();
    let sys = system_prompt.trim();
    if !sys.is_empty() {
        messages.push(json!({ "role": "system", "content": sys }));
    }
    messages.push(json!({ "role": "user", "content": prompt }));
    json!({
        "model": model,
        "stream": false,
        "messages": messages
    })
}

/// Builds an Anthropic Messages API JSON request payload.
pub fn build_anthropic_messages_body(
    model: &str,
    system_prompt: &str,
    prompt: &str,
    temperature: Option<f64>,
    max_tokens: Option<u64>,
) -> Value {
    let mut body = json!({
        "model": model,
        "max_tokens": max_tokens.unwrap_or(DEFAULT_MAX_TOKENS),
        "messages": [{ "role": "user", "content": prompt }]
    });
    let sys = system_prompt.trim();
    if !sys.is_empty() {
        body["system"] = json!(sys);
    }
    if let Some(t) = temperature {
        body["temperature"] = json!(t);
    }
    body
}

/// Builds a native Gemini `generateContent` JSON request payload.
///
/// For `gemini-2.5*` models with `max_tokens <= 1024`, sets
/// `generationConfig.thinkingConfig.thinkingBudget = 0` so thinking tokens do
/// not exhaust the small output budget.
pub fn build_gemini_generate_content_body(
    model: &str,
    system_prompt: &str,
    prompt: &str,
    temperature: Option<f64>,
    max_tokens: Option<u64>,
) -> Value {
    let clean_model = model.trim().trim_start_matches("models/");
    let mut body = json!({
        "contents": [{
            "role": "user",
            "parts": [{ "text": prompt }]
        }]
    });
    let sys = system_prompt.trim();
    if !sys.is_empty() {
        body["systemInstruction"] = json!({
            "parts": [{ "text": sys }]
        });
    }
    let mut gen_cfg = json!({});
    if let Some(t) = temperature {
        gen_cfg["temperature"] = json!(t);
    }
    if let Some(m) = max_tokens {
        gen_cfg["maxOutputTokens"] = json!(m);
        if clean_model.starts_with("gemini-2.5") && m <= 1024 {
            gen_cfg["thinkingConfig"] = json!({ "thinkingBudget": 0 });
        }
    }
    if gen_cfg.as_object().is_some_and(|o| !o.is_empty()) {
        body["generationConfig"] = gen_cfg;
    }
    body
}

/// Builds an OpenAI-compatible Chat Completions JSON request payload.
pub fn build_openai_chat_body(
    model: &str,
    system_prompt: &str,
    prompt: &str,
    temperature: Option<f64>,
    max_tokens: Option<u64>,
    stream: Option<bool>,
    local_compat: bool,
) -> Value {
    let mut messages = Vec::new();
    let sys = system_prompt.trim();
    if !sys.is_empty() {
        messages.push(json!({ "role": "system", "content": sys }));
    }
    messages.push(json!({ "role": "user", "content": prompt }));
    let mut body = json!({
        "model": model,
        "messages": messages,
    });
    if let Some(s) = stream {
        body["stream"] = json!(s);
    }
    if local_compat {
        body["chat_template_kwargs"] = local_chat_template_kwargs(model);
        if is_small_model_id(model) {
            body["repeat_penalty"] = json!(1.0);
        }
    }
    if let Some(t) = temperature {
        body["temperature"] = json!(t);
    }
    if let Some(m) = max_tokens {
        body["max_tokens"] = json!(m);
    }
    body
}

/// Strips Harmony channel tags and `<think>...</think>` reasoning blocks from LLM output.
pub fn strip_think_tags(s: &str) -> String {
    let mut out = s.to_string();
    // Harmony channel tags: prefer final channel output if present.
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

/// Extracts sanitized assistant text from a Gemini `generateContent` JSON response,
/// filtering `thought: true` parts when non-thought text is present.
pub fn extract_gemini_text(val: &Value) -> Option<String> {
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

/// Extracts sanitized assistant text from an Anthropic Messages JSON response.
pub fn extract_anthropic_text(val: &Value) -> Option<String> {
    let blocks = val.get("content")?.as_array()?;
    let mut out = String::new();
    let mut found = false;
    for block in blocks {
        if let Some(t) = block.get("text").and_then(|v| v.as_str()) {
            out.push_str(t);
            found = true;
        }
    }
    if !found {
        return None;
    }
    let cleaned = strip_think_tags(&out);
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

/// Extracts sanitized assistant text from an Ollama `/api/chat` JSON response.
pub fn extract_ollama_text(val: &Value) -> Option<String> {
    let raw = val.pointer("/message/content").and_then(|v| v.as_str())?;
    let cleaned = strip_think_tags(raw);
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

/// Extracts sanitized assistant text from an OpenAI-compatible Chat Completions JSON response.
pub fn extract_openai_chat_text(val: &Value) -> Option<String> {
    let raw = val
        .pointer("/choices/0")
        .and_then(|c| c.get("message").or_else(|| c.get("delta")))
        .and_then(|m| m.get("content"))
        .and_then(|v| v.as_str())?;
    Some(strip_think_tags(raw))
}

/// Extracts sanitized assistant text for the given wire protocol.
pub fn extract_response_text(protocol: LlmWireProtocol, val: &Value) -> Option<String> {
    match protocol {
        LlmWireProtocol::Ollama => extract_ollama_text(val),
        LlmWireProtocol::Anthropic => extract_anthropic_text(val),
        LlmWireProtocol::Gemini => extract_gemini_text(val),
        LlmWireProtocol::OpenAiCompat => extract_openai_chat_text(val),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_managed_sidecars_including_decision_lite_and_diagram() {
        assert_eq!(
            classify_managed_sidecar("syki-decision", "", ""),
            Some(ManagedSidecarTarget::Decision)
        );
        assert_eq!(
            classify_managed_sidecar("", "syki-decision://local", ""),
            Some(ManagedSidecarTarget::Decision)
        );
        assert_eq!(
            classify_managed_sidecar("", "", "syki-decision-v2"),
            Some(ManagedSidecarTarget::Decision)
        );
        assert_eq!(
            classify_managed_sidecar("", "", "syki-decision-v3"),
            Some(ManagedSidecarTarget::Decision)
        );
        assert_eq!(
            classify_managed_sidecar("syki-diagram", "", ""),
            Some(ManagedSidecarTarget::Diagram)
        );
        assert_eq!(
            classify_managed_sidecar("", "syki-diagram://local", ""),
            Some(ManagedSidecarTarget::Diagram)
        );
        assert_eq!(
            classify_managed_sidecar("syki-lite", "", ""),
            Some(ManagedSidecarTarget::Lite)
        );
        assert_eq!(
            classify_managed_sidecar("", "syki-lite://local", ""),
            Some(ManagedSidecarTarget::Lite)
        );
        assert_eq!(
            classify_managed_sidecar("custom", "syki-small://local", "syki-small"),
            Some(ManagedSidecarTarget::Lite)
        );
        // Explicit OpenAI-compat endpoint with syki-lite model name is not a managed sidecar.
        assert_eq!(
            classify_managed_sidecar("openai", "http://127.0.0.1:8080/v1", "syki-lite-v5"),
            None
        );
        assert_eq!(
            classify_managed_sidecar("openai", "https://api.openai.com/v1", "gpt-4o-mini"),
            None
        );
    }

    #[test]
    fn resolves_providers_defaults_and_wire_protocols() {
        assert_eq!(resolve_provider("", "http://127.0.0.1:11434"), "ollama");
        assert_eq!(
            resolve_provider("", "https://api.anthropic.com/v1"),
            "anthropic"
        );
        assert_eq!(
            resolve_provider(
                "",
                "https://generativelanguage.googleapis.com/v1beta/openai"
            ),
            "gemini"
        );
        assert_eq!(resolve_provider("", ""), "openai");

        assert_eq!(resolve_base_url("ollama", ""), "http://127.0.0.1:11434");
        assert_eq!(
            resolve_base_url("anthropic", ""),
            "https://api.anthropic.com/v1"
        );
        assert_eq!(
            resolve_base_url("claude", ""),
            "https://api.anthropic.com/v1"
        );
        assert_eq!(
            resolve_base_url("gemini", ""),
            "https://generativelanguage.googleapis.com/v1beta/openai"
        );
        assert_eq!(resolve_base_url("openai", ""), "https://api.openai.com/v1");

        assert_eq!(
            resolve_wire_protocol("ollama", "http://127.0.0.1:11434"),
            LlmWireProtocol::Ollama
        );
        assert_eq!(
            resolve_wire_protocol("anthropic", "http://127.0.0.1:8080/v1"),
            LlmWireProtocol::Anthropic
        );
        assert_eq!(
            resolve_wire_protocol("claude", "http://127.0.0.1:8080/v1"),
            LlmWireProtocol::Anthropic
        );
        assert_eq!(
            resolve_wire_protocol("openai", "https://api.anthropic.com/v1"),
            LlmWireProtocol::Anthropic
        );
        assert_eq!(
            resolve_wire_protocol(
                "gemini",
                "https://generativelanguage.googleapis.com/v1beta/openai"
            ),
            LlmWireProtocol::Gemini
        );
        assert_eq!(
            resolve_wire_protocol(
                "openai",
                "https://generativelanguage.googleapis.com/v1beta/openai"
            ),
            LlmWireProtocol::OpenAiCompat
        );
        assert_eq!(
            resolve_wire_protocol("openai", "http://127.0.0.1:8080/v1beta"),
            LlmWireProtocol::Gemini
        );
        assert_eq!(
            resolve_wire_protocol("openai", "http://127.0.0.1:8080/v1"),
            LlmWireProtocol::OpenAiCompat
        );
    }

    #[test]
    fn resolves_endpoint_urls_and_strips_gemini_openai_suffix() {
        assert_eq!(
            resolve_gemini_root("https://generativelanguage.googleapis.com/v1beta/openai/"),
            "https://generativelanguage.googleapis.com"
        );
        assert_eq!(
            resolve_gemini_generate_content_url(
                "https://generativelanguage.googleapis.com/v1beta/openai",
                "models/gemini-2.5-flash"
            ),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
        );
        assert_eq!(
            resolve_gemini_generate_content_url("", "gemini-2.5-flash"),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
        );
        assert_eq!(
            resolve_ollama_chat_url(""),
            "http://127.0.0.1:11434/api/chat"
        );
        assert_eq!(
            resolve_ollama_chat_url("http://127.0.0.1:11434/"),
            "http://127.0.0.1:11434/api/chat"
        );
        assert_eq!(
            resolve_anthropic_messages_url(""),
            "https://api.anthropic.com/v1/messages"
        );
        assert_eq!(
            resolve_anthropic_messages_url("https://api.anthropic.com"),
            "https://api.anthropic.com/v1/messages"
        );
        assert_eq!(
            resolve_anthropic_messages_url("http://127.0.0.1:8080/v1"),
            "http://127.0.0.1:8080/v1/messages"
        );
        assert_eq!(
            resolve_openai_chat_url("http://127.0.0.1:11434"),
            "http://127.0.0.1:11434/v1/chat/completions"
        );
        assert_eq!(
            resolve_openai_chat_url("https://api.openai.com/v1/"),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            resolve_openai_chat_url("https://generativelanguage.googleapis.com/v1beta/openai"),
            "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
        );
    }

    #[test]
    fn env_api_key_fallback_only_applies_to_official_hosts() {
        let env = |name: &str| match name {
            "GEMINI_API_KEY" => Some("gem-env".to_string()),
            "ANTHROPIC_API_KEY" => Some("ant-env".to_string()),
            "OPENAI_API_KEY" => Some("oai-env".to_string()),
            _ => None,
        };

        assert_eq!(
            resolve_api_key_with_env("", "gemini", "", "gemini-2.5-flash", env),
            "gem-env"
        );
        assert_eq!(
            resolve_api_key_with_env("", "anthropic", "", "claude-3-5-sonnet-latest", env),
            "ant-env"
        );
        assert_eq!(
            resolve_api_key_with_env("", "openai", "", "gpt-4o-mini", env),
            "oai-env"
        );
        // Explicit key wins.
        assert_eq!(
            resolve_api_key_with_env("explicit", "openai", "", "gpt-4o-mini", env),
            "explicit"
        );
        // Custom hosts, spoofed userinfo hosts, Ollama, and managed sidecars must never get env keys.
        for (prov, base, model) in [
            ("openai", "https://custom.example.com/v1", "gpt-4o-mini"),
            (
                "anthropic",
                "https://api.anthropic.com@evil.example/v1",
                "claude",
            ),
            ("ollama", "", "qwen2.5:7b"),
            ("syki-lite", "syki-lite://local", "syki-lite-v8.2"),
            ("syki-decision", "syki-decision://local", "syki-decision-v2"),
            ("syki-diagram", "syki-diagram://local", "syki-diagram"),
        ] {
            assert_eq!(
                resolve_api_key_with_env("", prov, base, model, env),
                "",
                "expected no env key for ({prov}, {base}, {model})"
            );
        }
    }

    #[test]
    fn builds_gemini_25_thinking_budget_cap_when_max_tokens_le_1024() {
        let capped = build_gemini_generate_content_body(
            "models/gemini-2.5-flash",
            "sys",
            "hello",
            Some(0.2),
            Some(1024),
        );
        assert_eq!(
            capped.pointer("/generationConfig/thinkingConfig/thinkingBudget"),
            Some(&json!(0))
        );
        assert_eq!(
            capped.pointer("/generationConfig/maxOutputTokens"),
            Some(&json!(1024))
        );
        assert_eq!(
            capped.pointer("/systemInstruction/parts/0/text"),
            Some(&json!("sys"))
        );

        let uncapped =
            build_gemini_generate_content_body("gemini-2.5-flash", "", "hello", None, Some(2048));
        assert_eq!(uncapped.pointer("/generationConfig/thinkingConfig"), None);

        let non_25 =
            build_gemini_generate_content_body("gemini-2.0-flash", "", "hello", None, Some(512));
        assert_eq!(non_25.pointer("/generationConfig/thinkingConfig"), None);
    }

    #[test]
    fn strips_think_and_harmony_tags_and_filters_gemini_thoughts() {
        assert_eq!(strip_think_tags("<think>secret</think>回答"), "回答");
        assert_eq!(strip_think_tags("回答<think>unclosed reasoning"), "回答");
        assert_eq!(strip_think_tags("<think>only unclosed"), "");
        assert_eq!(
            strip_think_tags("internal thought</think>\n最終回答"),
            "最終回答"
        );
        assert_eq!(
            strip_think_tags("<|channel|>analysis<|message|>plan<|end|><|start|>assistant<|channel|>final<|message|>最終回答<|return|>"),
            "最終回答"
        );

        let gemini_thought_resp = json!({
            "candidates": [{
                "content": {
                    "parts": [
                        { "text": "hidden chain of thought", "thought": true },
                        { "text": "<think>more thought</think>Clean Answer" }
                    ]
                }
            }]
        });
        assert_eq!(
            extract_gemini_text(&gemini_thought_resp).as_deref(),
            Some("Clean Answer")
        );

        let ollama_resp = json!({ "message": { "content": "<think>plan</think>from-ollama" } });
        assert_eq!(
            extract_response_text(LlmWireProtocol::Ollama, &ollama_resp).as_deref(),
            Some("from-ollama")
        );

        let anthropic_resp = json!({
            "content": [
                { "type": "text", "text": "hello " },
                { "type": "text", "text": "world" }
            ]
        });
        assert_eq!(
            extract_response_text(LlmWireProtocol::Anthropic, &anthropic_resp).as_deref(),
            Some("hello world")
        );
    }
}
