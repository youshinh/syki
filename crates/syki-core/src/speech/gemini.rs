//! Gemini cloud transcription URL helpers, request payload builders, and response parsers.

use serde_json::{json, Value};

pub const DEFAULT_GEMINI_BASE_URL: &str = "https://generativelanguage.googleapis.com";
pub const DEFAULT_GEMINI_HOST: &str = "generativelanguage.googleapis.com";
pub const NO_SPEECH_ERROR_MSG: &str = "話し声が検出されませんでした";

pub fn strip_v1beta_suffix(base: &str) -> String {
    let s = base.trim().trim_end_matches('/');
    s.strip_suffix("/v1beta").unwrap_or(s).to_string()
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

pub fn is_no_speech_error(err: &str) -> bool {
    err.contains(NO_SPEECH_ERROR_MSG) || err.contains("文字起こし結果が空でした")
}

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
        parts.push(json!({ "text": p }));
    } else if !is_dedicated_transcribe {
        parts.push(json!({
            "text": "この音声を正確に文字起こししてください。前置きや解説は不要です。句読点を含む自然な日本語テキストのみを出力してください。"
        }));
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
}
