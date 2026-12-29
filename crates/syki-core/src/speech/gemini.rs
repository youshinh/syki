//! Gemini cloud transcription URL helpers, request payload builders, and response parsers.

use std::path::Path;

use serde_json::{json, Value};

use crate::api_host::normalize_api_host;
use crate::speech::vocabulary::{format_custom_vocabulary_csv, parse_custom_vocabulary};

pub const DEFAULT_GEMINI_BASE_URL: &str = "https://generativelanguage.googleapis.com";
pub const DEFAULT_GEMINI_HOST: &str = "generativelanguage.googleapis.com";
pub const NO_SPEECH_ERROR_MSG: &str = "話し声が検出されませんでした";

pub fn strip_v1beta_suffix(base: &str) -> String {
    let s = base.trim().trim_end_matches('/');
    s.strip_suffix("/v1beta").unwrap_or(s).to_string()
}

/// Resolves the canonical host for a configured API slot, defaulting empty values to
/// [`DEFAULT_GEMINI_HOST`] when `default_to_gemini` is `true`.
pub fn resolve_slot_host(raw_base: &str, default_to_gemini: bool) -> Option<String> {
    if raw_base.trim().is_empty() {
        if default_to_gemini {
            Some(DEFAULT_GEMINI_HOST.to_string())
        } else {
            None
        }
    } else {
        normalize_api_host(raw_base)
    }
}

/// Returns `true` when `base_url` resolves canonically to [`DEFAULT_GEMINI_HOST`].
pub fn is_google_gemini_host(base_url: &str) -> bool {
    normalize_api_host(base_url).as_deref() == Some(DEFAULT_GEMINI_HOST)
}

/// Reads a fallback API key from `data_dir/config.json` (or `env_gemini_key` for Google Gemini)
/// only when the source slot's canonical host matches `target_base`.
pub fn read_fallback_gemini_key_with_env(
    data_dir: &Path,
    target_base: &str,
    env_gemini_key: Option<&str>,
) -> String {
    let Some(target_host) = resolve_slot_host(target_base, true) else {
        return String::new();
    };
    if let Ok(raw) = std::fs::read_to_string(data_dir.join("config.json")) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            for (slot, default_to_gemini) in [
                ("voice", true),
                ("vision", true),
                ("text", false),
                ("llm", false),
            ] {
                let Some(slot_obj) = val.get(slot) else {
                    continue;
                };
                let api_key = slot_obj
                    .get("apiKey")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                if api_key.is_empty() {
                    continue;
                }
                let raw_slot_base = slot_obj
                    .get("baseUrl")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let slot_host = resolve_slot_host(raw_slot_base, default_to_gemini);
                if slot_host.as_deref() == Some(target_host.as_str()) {
                    return api_key.to_string();
                }
            }
        }
    }
    if target_host == DEFAULT_GEMINI_HOST {
        if let Some(env_key) = env_gemini_key.map(str::trim).filter(|s| !s.is_empty()) {
            return env_key.to_string();
        }
    }
    String::new()
}

/// Reads a fallback Gemini API key using `config.json` and the `GEMINI_API_KEY` environment variable.
pub fn read_fallback_gemini_key(data_dir: &Path, target_base: &str) -> String {
    let env_key = std::env::var("GEMINI_API_KEY").ok();
    read_fallback_gemini_key_with_env(data_dir, target_base, env_key.as_deref())
}

pub fn resolve_cloud_base_url(cfg: &Value) -> String {
    let raw_base = cfg
        .get("baseUrl")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if raw_base.is_empty() {
        DEFAULT_GEMINI_BASE_URL.to_string()
    } else {
        strip_v1beta_suffix(raw_base)
    }
}

pub fn should_use_interactions_api(api_style: &str, model: &str) -> bool {
    api_style.eq_ignore_ascii_case("interactions")
        || (api_style.eq_ignore_ascii_case("auto") && model.contains("3.5-transcribe"))
}

pub use crate::voice_error::is_no_speech_error;

pub fn should_cloud_fallback(cfg: &Value, err: &str) -> bool {
    cfg.pointer("/whisper/cloudFallback")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        && !is_no_speech_error(err)
}

pub fn parse_language_codes(cfg: &Value) -> Vec<String> {
    cfg.get("languageCodes")
        .and_then(Value::as_array)
        .map(|codes| {
            codes
                .iter()
                .filter_map(|v| v.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

pub fn build_interactions_url(base: &str) -> String {
    format!("{base}/v1beta/interactions")
}

pub fn build_generate_content_url(base: &str, model: &str) -> String {
    format!(
        "{base}/v1beta/models/{}:generateContent",
        model.trim_start_matches("models/")
    )
}

/// Builds a Gemini Interactions API transcription request body.
pub fn build_interactions_transcription_body(
    model: &str,
    clean_b64: &str,
    mime_clean: &str,
    cfg: &Value,
) -> Value {
    let mode_str = cfg.get("mode").and_then(Value::as_str).unwrap_or("smart");
    let mode_val = if mode_str.eq_ignore_ascii_case("verbatim") {
        json!({ "type": "verbatim" })
    } else {
        json!("smart")
    };
    let mut tc = serde_json::Map::new();
    tc.insert("mode".to_string(), mode_val);
    let language_codes = parse_language_codes(cfg);
    if !language_codes.is_empty() {
        tc.insert("language_codes".to_string(), json!(language_codes));
    }
    json!({
        "model": model.trim_start_matches("models/"),
        "store": false,
        "input": [{
            "type": "audio",
            "data": clean_b64,
            "mime_type": mime_clean
        }],
        "generation_config": {
            "transcription_config": Value::Object(tc)
        }
    })
}

/// Builds a Gemini `generateContent` transcription request body.
pub fn build_generate_content_transcription_body(
    model: &str,
    clean_b64: &str,
    mime_clean: &str,
    cfg: &Value,
) -> Value {
    let custom_prompt = cfg
        .get("prompt")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let is_dedicated_transcribe = model.contains("transcribe");
    let mut parts = Vec::new();
    if let Some(p) = custom_prompt {
        if !is_dedicated_transcribe {
            let vocab = parse_custom_vocabulary(cfg);
            if !vocab.is_empty() {
                parts.push(json!({
                    "text": format!(
                        "{p}\n\n優先して使用する語彙・固有名詞（表記ゆれを避けて正確に表記してください）: {}",
                        format_custom_vocabulary_csv(&vocab)
                    )
                }));
            } else {
                parts.push(json!({ "text": p }));
            }
        } else {
            parts.push(json!({ "text": p }));
        }
    } else if !is_dedicated_transcribe {
        let base_prompt = "この音声を正確に文字起こししてください。前置きや解説は不要です。句読点を含む自然な日本語テキストのみを出力してください。";
        let vocab = parse_custom_vocabulary(cfg);
        if !vocab.is_empty() {
            parts.push(json!({
                "text": format!(
                    "{base_prompt}\n\n優先して使用する語彙・固有名詞（表記ゆれを避けて正確に表記してください）: {}",
                    format_custom_vocabulary_csv(&vocab)
                )
            }));
        } else {
            parts.push(json!({ "text": base_prompt }));
        }
    }
    parts.push(json!({
        "inline_data": { "mime_type": mime_clean, "data": clean_b64 }
    }));

    if is_dedicated_transcribe {
        let mut audio_cfg = serde_json::Map::new();
        let language_codes = parse_language_codes(cfg);
        if !language_codes.is_empty() {
            audio_cfg.insert("languageCodes".to_string(), json!(language_codes));
        }
        if let Some(wt) = cfg.get("wordTimestamp").and_then(Value::as_bool) {
            audio_cfg.insert("wordTimestamp".to_string(), json!(wt));
        }
        json!({
            "contents": [{
                "role": "user",
                "parts": parts
            }],
            "generationConfig": {
                "audioTranscriptionConfig": Value::Object(audio_cfg)
            }
        })
    } else {
        json!({
            "contents": [{
                "parts": parts
            }]
        })
    }
}

/// Parses a Gemini Interactions API response JSON into transcribed text.
pub fn extract_interactions_text(val: &Value) -> Result<String, String> {
    if let Some(status) = val.get("status").and_then(Value::as_str) {
        if !status.is_empty() && status != "completed" {
            return Err(format!("Gemini APIエラー (status: {status})"));
        }
    }
    if let Some(out) = val.get("output_text").and_then(Value::as_str) {
        let trimmed = out.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }
    let mut combined = String::new();
    if let Some(steps) = val.get("steps").and_then(Value::as_array) {
        for step in steps {
            if step.get("type").and_then(Value::as_str) != Some("model_output") {
                continue;
            }
            if let Some(contents) = step.get("content").and_then(Value::as_array) {
                for c in contents {
                    if c.get("type").and_then(Value::as_str) == Some("text") {
                        if let Some(t) = c.get("text").and_then(Value::as_str) {
                            combined.push_str(t);
                        }
                    }
                }
            }
        }
    }
    let trimmed = combined.trim();
    if trimmed.is_empty() {
        return Err(NO_SPEECH_ERROR_MSG.to_string());
    }
    Ok(trimmed.to_string())
}

/// Parses a Gemini `generateContent` response JSON into transcribed text, skipping `thought` parts.
pub fn extract_generate_content_text(val: &Value) -> String {
    let Some(parts) = val
        .pointer("/candidates/0/content/parts")
        .and_then(Value::as_array)
    else {
        return String::new();
    };
    let mut combined = String::new();
    for part in parts {
        if part.get("thought").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        if let Some(t) = part.get("text").and_then(Value::as_str) {
            combined.push_str(t);
        }
    }
    combined.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_and_api_style_helpers_work() {
        assert_eq!(
            strip_v1beta_suffix("https://proxy.example/v1beta/"),
            "https://proxy.example"
        );
        assert_eq!(resolve_cloud_base_url(&json!({})), DEFAULT_GEMINI_BASE_URL);
        assert_eq!(
            resolve_cloud_base_url(&json!({"baseUrl": "https://proxy.example/v1beta"})),
            "https://proxy.example"
        );
        assert!(!should_use_interactions_api("auto", "gemini-transcribe-1"));
        assert!(should_use_interactions_api("auto", "gemini-3.5-transcribe"));
        assert!(should_use_interactions_api(
            "interactions",
            "gemini-transcribe-1"
        ));
        assert_eq!(
            build_generate_content_url("https://proxy.example", "models/gemini-2.5-flash"),
            "https://proxy.example/v1beta/models/gemini-2.5-flash:generateContent"
        );
        assert_eq!(
            build_interactions_url("https://proxy.example"),
            "https://proxy.example/v1beta/interactions"
        );
    }

    #[test]
    fn cloud_fallback_skips_no_speech_errors() {
        let enabled = json!({"whisper": {"cloudFallback": true}});
        let disabled = json!({"whisper": {"cloudFallback": false}});

        assert!(should_cloud_fallback(&enabled, "local speech failed"));
        assert!(!should_cloud_fallback(&enabled, NO_SPEECH_ERROR_MSG));
        assert!(!should_cloud_fallback(&enabled, "文字起こし結果が空でした"));
        assert!(!should_cloud_fallback(&disabled, "local speech failed"));
    }

    #[test]
    fn interactions_body_and_response_parser() {
        let body = build_interactions_transcription_body(
            "models/gemini-3.5-transcribe",
            "AAAA",
            "audio/wav",
            &json!({"mode": "verbatim", "languageCodes": ["ja", " "]}),
        );
        assert_eq!(body["model"], "gemini-3.5-transcribe");
        assert_eq!(body["store"], false);
        assert_eq!(
            body["generation_config"]["transcription_config"]["mode"],
            json!({"type": "verbatim"})
        );
        assert_eq!(
            body["generation_config"]["transcription_config"]["language_codes"],
            json!(["ja"])
        );

        assert_eq!(
            extract_interactions_text(&json!({"status": "completed", "output_text": " テスト "}))
                .unwrap(),
            "テスト"
        );
        assert_eq!(
            extract_interactions_text(&json!({
                "steps": [
                    {"type": "model_output", "content": [{"type": "text", "text": "前半"}, {"type": "text", "text": "後半"}]}
                ]
            }))
            .unwrap(),
            "前半後半"
        );
        assert!(extract_interactions_text(&json!({"status": "failed"}))
            .unwrap_err()
            .contains("status: failed"));
        assert_eq!(
            extract_interactions_text(&json!({"status": "completed"})).unwrap_err(),
            NO_SPEECH_ERROR_MSG
        );
    }

    #[test]
    fn generate_content_body_and_response_parser() {
        let dedicated = build_generate_content_transcription_body(
            "gemini-transcribe-1",
            "AAAA",
            "audio/wav",
            &json!({"languageCodes": ["ja"], "wordTimestamp": false}),
        );
        assert_eq!(dedicated["contents"][0]["role"], "user");
        assert_eq!(
            dedicated["generationConfig"]["audioTranscriptionConfig"]["languageCodes"],
            json!(["ja"])
        );
        assert_eq!(
            dedicated["generationConfig"]["audioTranscriptionConfig"]["wordTimestamp"],
            false
        );

        let general = build_generate_content_transcription_body(
            "gemini-2.5-flash",
            "BBBB",
            "audio/webm",
            &json!({}),
        );
        assert_eq!(general["contents"][0]["parts"].as_array().unwrap().len(), 2);

        let extracted = extract_generate_content_text(&json!({
            "candidates": [{
                "content": {
                    "parts": [
                        {"thought": true, "text": "internal"},
                        {"text": "結果"}
                    ]
                }
            }]
        }));
        assert_eq!(extracted, "結果");
    }

    #[test]
    fn generate_content_injects_sanitized_custom_vocabulary_for_general_models_only() {
        let base = build_generate_content_transcription_body(
            "gemini-2.5-flash",
            "BBBB",
            "audio/webm",
            &json!({}),
        );
        let empty_vocab = build_generate_content_transcription_body(
            "gemini-2.5-flash",
            "BBBB",
            "audio/webm",
            &json!({"customVocabulary": ["", "   ", "\r\n\t"]}),
        );
        assert_eq!(
            serde_json::to_string(&base).unwrap(),
            serde_json::to_string(&empty_vocab).unwrap(),
            "empty/whitespace-only customVocabulary must leave request body byte-for-byte unchanged"
        );

        let with_vocab = build_generate_content_transcription_body(
            "gemini-2.5-flash",
            "BBBB",
            "audio/webm",
            &json!({
                "customVocabulary": ["  syki ", "syki", "山田太郎\n", "BigQuery\x00"]
            }),
        );
        let text = with_vocab["contents"][0]["parts"][0]["text"]
            .as_str()
            .unwrap();
        assert!(text.contains("syki, 山田太郎, BigQuery"));
        assert!(!text.contains('\x00'));

        let with_custom_prompt = build_generate_content_transcription_body(
            "gemini-2.5-flash",
            "BBBB",
            "audio/webm",
            &json!({
                "prompt": "Transcribe accurately.",
                "customVocabulary": ["syki", "WebView2"]
            }),
        );
        let custom_text = with_custom_prompt["contents"][0]["parts"][0]["text"]
            .as_str()
            .unwrap();
        assert!(custom_text.starts_with("Transcribe accurately."));
        assert!(custom_text.contains("syki, WebView2"));

        // Dedicated transcribe models must not gain unsupported schema keys.
        let dedicated_without = build_generate_content_transcription_body(
            "gemini-transcribe-1",
            "AAAA",
            "audio/wav",
            &json!({"languageCodes": ["ja"], "wordTimestamp": false}),
        );
        let dedicated_with = build_generate_content_transcription_body(
            "gemini-transcribe-1",
            "AAAA",
            "audio/wav",
            &json!({
                "languageCodes": ["ja"],
                "wordTimestamp": false,
                "customVocabulary": ["syki", "BigQuery"]
            }),
        );
        assert_eq!(
            serde_json::to_string(&dedicated_without).unwrap(),
            serde_json::to_string(&dedicated_with).unwrap(),
            "dedicated transcribe model body must not add unsupported schema keys"
        );

        // Interactions API body must not gain unsupported schema keys.
        let interactions_without = build_interactions_transcription_body(
            "models/gemini-3.5-transcribe",
            "AAAA",
            "audio/wav",
            &json!({"mode": "smart", "languageCodes": ["ja"]}),
        );
        let interactions_with = build_interactions_transcription_body(
            "models/gemini-3.5-transcribe",
            "AAAA",
            "audio/wav",
            &json!({
                "mode": "smart",
                "languageCodes": ["ja"],
                "customVocabulary": ["syki", "BigQuery"]
            }),
        );
        assert_eq!(
            serde_json::to_string(&interactions_without).unwrap(),
            serde_json::to_string(&interactions_with).unwrap(),
            "interactions body must not add unsupported schema keys"
        );
    }

    #[test]
    fn google_gemini_host_and_slot_host_reject_spoofs() {
        assert_eq!(
            resolve_slot_host("", true),
            Some(DEFAULT_GEMINI_HOST.to_string())
        );
        assert_eq!(resolve_slot_host("", false), None);
        assert_eq!(
            resolve_slot_host("https://API.OPENAI.COM:443/v1", false),
            Some("api.openai.com".to_string())
        );
        assert_eq!(resolve_slot_host("://invalid", true), None);

        assert!(is_google_gemini_host(
            "https://GENERATIVELANGUAGE.GOOGLEAPIS.COM:443/v1beta"
        ));
        assert!(!is_google_gemini_host(
            "https://generativelanguage.googleapis.com.example/v1beta"
        ));
        assert!(!is_google_gemini_host(
            "https://generativelanguage.googleapis.com@evil.example"
        ));
        assert!(!is_google_gemini_host(
            "https://evil.example/generativelanguage.googleapis.com"
        ));
    }

    #[test]
    fn read_fallback_gemini_key_restricts_borrowing_to_matching_hosts() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = json!({
            "voice": { "baseUrl": "https://custom-speech.example/v1beta", "apiKey": "" },
            "vision": { "baseUrl": "", "apiKey": "vision-gemini-key" },
            "text": { "baseUrl": "https://api.openai.com/v1", "apiKey": "openai-key" },
            "llm": { "baseUrl": "https://openrouter.ai/api/v1", "apiKey": "openrouter-key" }
        });
        std::fs::write(dir.path().join("config.json"), cfg.to_string()).unwrap();

        for target in [
            "https://custom-speech.example/v1beta",
            "https://generativelanguage.googleapis.com.example/v1beta",
            "https://generativelanguage.googleapis.com@evil.example/v1beta",
            "https://evil.example/generativelanguage.googleapis.com",
            "://invalid",
        ] {
            assert_eq!(
                read_fallback_gemini_key_with_env(dir.path(), target, Some("env-gemini-key")),
                "",
                "must not borrow key for {target}"
            );
        }

        assert_eq!(
            read_fallback_gemini_key_with_env(dir.path(), "", Some("env-gemini-key")),
            "vision-gemini-key"
        );
        assert_eq!(
            read_fallback_gemini_key_with_env(
                dir.path(),
                "https://GENERATIVELANGUAGE.GOOGLEAPIS.COM:443/v1beta/",
                Some("env-gemini-key")
            ),
            "vision-gemini-key"
        );
        assert_eq!(
            read_fallback_gemini_key_with_env(
                dir.path(),
                "https://API.OPENAI.COM:443/v1beta",
                Some("env-gemini-key")
            ),
            "openai-key"
        );
        assert_eq!(
            read_fallback_gemini_key_with_env(
                dir.path(),
                "https://openrouter.ai/api/v1",
                Some("env-gemini-key")
            ),
            "openrouter-key"
        );

        let cfg_empty_local = json!({
            "voice": { "baseUrl": "", "apiKey": "" },
            "vision": { "baseUrl": "", "apiKey": "" },
            "text": { "baseUrl": "", "apiKey": "ollama-local-key" },
            "llm": { "apiKey": "legacy-local-key" }
        });
        std::fs::write(dir.path().join("config.json"), cfg_empty_local.to_string()).unwrap();
        assert_eq!(
            read_fallback_gemini_key_with_env(dir.path(), DEFAULT_GEMINI_BASE_URL, None),
            ""
        );
        assert_eq!(
            read_fallback_gemini_key_with_env(
                dir.path(),
                DEFAULT_GEMINI_BASE_URL,
                Some("env-gemini-key")
            ),
            "env-gemini-key"
        );

        let cfg_text_gemini = json!({
            "text": {
                "baseUrl": "https://generativelanguage.googleapis.com/v1beta/openai",
                "apiKey": "text-gemini-key"
            }
        });
        std::fs::write(dir.path().join("config.json"), cfg_text_gemini.to_string()).unwrap();
        assert_eq!(
            read_fallback_gemini_key_with_env(
                dir.path(),
                DEFAULT_GEMINI_BASE_URL,
                Some("env-gemini-key")
            ),
            "text-gemini-key"
        );
    }

    #[test]
    fn is_no_speech_error_matches_ascii_and_japanese_messages() {
        assert!(is_no_speech_error(NO_SPEECH_ERROR_MSG));
        assert!(is_no_speech_error("文字起こし結果が空でした"));
        assert!(is_no_speech_error("No Speech detected in recording"));
        assert!(is_no_speech_error("whisper: NO SPEECH"));
        assert!(!is_no_speech_error(""));
        assert!(!is_no_speech_error("Gemini APIエラー (503): unavailable"));

        let cfg = json!({ "whisper": { "cloudFallback": true } });
        assert!(!should_cloud_fallback(&cfg, "No Speech detected"));
        assert!(should_cloud_fallback(&cfg, "local stt process crashed"));
    }
}
