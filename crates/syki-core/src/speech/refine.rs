//! Shared second-stage voice refinement config parsing, prompt construction,
//! wire-protocol request/response helpers, and error classification.
//!
//! Used by both `syki-win` and `syki-mac` so cloud speak-to-edit and dictation
//! refinement follow identical bounds, timeout budgets, local-engine exclusions,
//! and `refineApplied` / `refineErrorCode` semantics across platforms.

use serde_json::{json, Value};

use crate::speech::gemini::extract_generate_content_text;
use crate::speech::vocabulary::{
    format_custom_vocabulary_csv, parse_custom_vocabulary, sanitize_custom_vocabulary,
};
use crate::voice_error::{
    classify_refine_error, sanitize_error_line, DEFAULT_ERROR_MAX_CHARS, SPEECH_REFINE_FAILED,
    SPEECH_REFINE_TIMEOUT,
};

pub const DEFAULT_REFINE_MODEL: &str = "gemini-flash-lite-latest";
pub const DEFAULT_REFINE_TIMEOUT_SECS: u64 = 5;
pub const MIN_REFINE_TIMEOUT_SECS: u64 = 1;
pub const MAX_REFINE_TIMEOUT_SECS: u64 = 30;
pub const MAX_REFINE_SELECTION_CHARS: usize = 8000;
pub const MAX_REFINE_LINE_CHARS: usize = 400;
pub const MAX_REFINE_TRANSCRIPT_CHARS: usize = 8000;

/// Parsed second-stage refinement configuration from `voiceConfigJson`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceRefineConfig {
    pub enabled: bool,
    pub model: String,
    pub timeout_secs: u64,
}

/// Bounded editor context sent alongside a speak-to-edit or dictation job.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct VoiceRefineContext {
    pub line: String,
    pub selection: String,
    pub custom_vocabulary: Vec<String>,
}

/// Validated refinement request ready for backend execution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceRefineRequest {
    pub config: VoiceRefineConfig,
    pub context: VoiceRefineContext,
}

/// Cloud LLM wire protocol selected for second-stage refinement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VoiceRefineProtocol {
    Gemini,
    OpenAiCompat,
}

/// Result of attempting (or skipping) second-stage voice refinement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceRefineOutcome {
    pub text: String,
    pub refine_applied: bool,
    pub refine_err: String,
    pub refine_error_code: Option<&'static str>,
}

impl VoiceRefineOutcome {
    pub fn not_requested(transcript: impl Into<String>) -> Self {
        Self {
            text: transcript.into(),
            refine_applied: false,
            refine_err: String::new(),
            refine_error_code: None,
        }
    }

    pub fn applied(refined_text: impl Into<String>) -> Self {
        Self {
            text: refined_text.into(),
            refine_applied: true,
            refine_err: String::new(),
            refine_error_code: None,
        }
    }

    pub fn failed(raw_transcript: impl Into<String>, err: impl Into<String>) -> Self {
        let raw_err = err.into();
        let sanitized = sanitize_error_line(&raw_err, DEFAULT_ERROR_MAX_CHARS);
        let code = classify_refine_error(&raw_err);
        let effective_code = if code.is_empty() {
            SPEECH_REFINE_FAILED
        } else {
            code
        };
        let effective_err = if sanitized.is_empty() {
            "voice refinement failed".to_string()
        } else {
            sanitized
        };
        Self {
            text: raw_transcript.into(),
            refine_applied: false,
            refine_err: effective_err,
            refine_error_code: Some(effective_code),
        }
    }

    pub fn timed_out(raw_transcript: impl Into<String>, timeout_secs: u64) -> Self {
        Self {
            text: raw_transcript.into(),
            refine_applied: false,
            refine_err: format!("Voice refinement timed out after {timeout_secs}s"),
            refine_error_code: Some(SPEECH_REFINE_TIMEOUT),
        }
    }
}

/// Returns `true` when `cfg.engine` specifies a local/offline speech engine.
/// Cloud refinement must never run for these engines.
pub fn is_local_speech_engine(cfg: &Value) -> bool {
    let engine = cfg
        .get("engine")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    matches!(engine.as_str(), "whisper-local" | "speech-local" | "local")
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

fn parse_clamped_timeout_secs(val: Option<&Value>) -> u64 {
    let Some(v) = val else {
        return DEFAULT_REFINE_TIMEOUT_SECS;
    };
    if let Some(n) = v.as_u64() {
        return n.clamp(MIN_REFINE_TIMEOUT_SECS, MAX_REFINE_TIMEOUT_SECS);
    }
    if let Some(n) = v.as_i64() {
        let clamped = n.clamp(
            MIN_REFINE_TIMEOUT_SECS as i64,
            MAX_REFINE_TIMEOUT_SECS as i64,
        );
        return clamped as u64;
    }
    if let Some(f) = v.as_f64() {
        if f.is_finite() {
            let rounded = f.round();
            let clamped = rounded.clamp(
                MIN_REFINE_TIMEOUT_SECS as f64,
                MAX_REFINE_TIMEOUT_SECS as f64,
            );
            return clamped as u64;
        }
    }
    DEFAULT_REFINE_TIMEOUT_SECS
}

/// Parses `refine` and `refineContext` from `voiceConfigJson`.
///
/// Returns `None` when:
/// - the active speech engine is local (`whisper-local`, `speech-local`, or `local`), or
/// - `refine.enabled` is not explicitly `true`.
pub fn parse_voice_refine_request(cfg: &Value) -> Option<VoiceRefineRequest> {
    if is_local_speech_engine(cfg) {
        return None;
    }
    let refine_obj = cfg.get("refine")?.as_object()?;
    let enabled = refine_obj
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !enabled {
        return None;
    }
    let model = refine_obj
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_REFINE_MODEL)
        .to_string();
    let timeout_secs = parse_clamped_timeout_secs(refine_obj.get("timeoutSec"));

    let ctx_obj = cfg.get("refineContext").and_then(Value::as_object);
    let line = ctx_obj
        .and_then(|o| o.get("line"))
        .and_then(Value::as_str)
        .map(|s| truncate_chars(s, MAX_REFINE_LINE_CHARS))
        .unwrap_or_default();
    let selection = ctx_obj
        .and_then(|o| o.get("selection"))
        .and_then(Value::as_str)
        .map(|s| truncate_chars(s, MAX_REFINE_SELECTION_CHARS))
        .unwrap_or_default();
    let custom_vocabulary = parse_custom_vocabulary(cfg);

    Some(VoiceRefineRequest {
        config: VoiceRefineConfig {
            enabled: true,
            model,
            timeout_secs,
        },
        context: VoiceRefineContext {
            line,
            selection,
            custom_vocabulary,
        },
    })
}

/// Determines whether refinement should speak Gemini `generateContent` or
/// OpenAI-compatible `/v1/chat/completions`.
pub fn resolve_refine_protocol(cfg: &Value, base_url: &str) -> VoiceRefineProtocol {
    let api_style = cfg
        .get("apiStyle")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let base_lower = base_url.trim().trim_end_matches('/').to_ascii_lowercase();
    if api_style == "openai"
        || base_lower.contains("/openai")
        || base_lower.ends_with("/chat/completions")
    {
        VoiceRefineProtocol::OpenAiCompat
    } else {
        VoiceRefineProtocol::Gemini
    }
}

/// Resolves an OpenAI-compatible `/v1/chat/completions` endpoint URL from `base`.
pub fn build_openai_chat_completions_url(base: &str) -> String {
    let trimmed = base.trim().trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") {
        trimmed.to_string()
    } else if trimmed.ends_with("/v1") {
        format!("{trimmed}/chat/completions")
    } else {
        format!("{trimmed}/v1/chat/completions")
    }
}

/// Builds a bounded second-stage prompt for either speak-to-edit (when `ctx.selection`
/// is non-empty) or plain dictation tidying (when `ctx.selection` is empty).
pub fn build_refine_prompt(transcript: &str, ctx: &VoiceRefineContext) -> String {
    let bounded_transcript = truncate_chars(transcript.trim(), MAX_REFINE_TRANSCRIPT_CHARS);
    let bounded_line = truncate_chars(&ctx.line, MAX_REFINE_LINE_CHARS);
    let bounded_selection = truncate_chars(&ctx.selection, MAX_REFINE_SELECTION_CHARS);
    let vocab = sanitize_custom_vocabulary(&ctx.custom_vocabulary);

    if !bounded_selection.is_empty() {
        let mut prompt = String::from(
            "You are a precise text editor. Apply the user's spoken edit instruction to the selected text.\n\
             Rules:\n\
             - Return ONLY the rewritten replacement text in the same language as the selected text.\n\
             - Do not include explanations, preambles, quotes, or markdown code fences unless requested.\n\
             - Preserve formatting, indentation, and list syntax consistent with the surrounding line when appropriate.\n",
        );
        if !bounded_line.is_empty() {
            prompt.push_str("\nSurrounding line:\n");
            prompt.push_str(&bounded_line);
            prompt.push('\n');
        }
        if !vocab.is_empty() {
            prompt.push_str(
                "\nPreferred vocabulary / exact spellings (use these exact spellings when applicable):\n",
            );
            prompt.push_str(&format_custom_vocabulary_csv(&vocab));
            prompt.push('\n');
        }
        prompt.push_str("\nSelected text:\n");
        prompt.push_str(&bounded_selection);
        prompt.push_str("\n\nSpoken instruction:\n");
        prompt.push_str(&bounded_transcript);
        prompt.push('\n');
        prompt
    } else {
        let mut prompt = String::from(
            "You are a precise dictation editor. Clean up the spoken transcript by fixing speech recognition errors, filler words, and punctuation while preserving the original meaning and language.\n\
             Rules:\n\
             - Return ONLY the cleaned text in the original language.\n\
             - Do not add commentary, quotes, or markdown code fences.\n",
        );
        if !bounded_line.is_empty() {
            prompt.push_str("\nCurrent line context:\n");
            prompt.push_str(&bounded_line);
            prompt.push('\n');
        }
        if !vocab.is_empty() {
            prompt.push_str(
                "\nPreferred vocabulary / exact spellings (use these exact spellings when applicable):\n",
            );
            prompt.push_str(&format_custom_vocabulary_csv(&vocab));
            prompt.push('\n');
        }
        prompt.push_str("\nSpoken transcript:\n");
        prompt.push_str(&bounded_transcript);
        prompt.push('\n');
        prompt
    }
}

/// Builds a Gemini `generateContent` request body for second-stage refinement.
pub fn build_gemini_refine_body(prompt: &str) -> Value {
    json!({
        "contents": [{
            "role": "user",
            "parts": [{ "text": prompt }]
        }],
        "generationConfig": {
            "temperature": 0.1
        }
    })
}

/// Builds an OpenAI-compatible `/v1/chat/completions` request body for second-stage refinement.
pub fn build_openai_refine_body(model: &str, prompt: &str) -> Value {
    json!({
        "model": model.trim_start_matches("models/"),
        "stream": false,
        "temperature": 0.1,
        "messages": [{
            "role": "user",
            "content": prompt
        }]
    })
}

/// Extracts the refined text from a Gemini or OpenAI-compatible JSON response.
/// Returns `Err` on API error payloads or empty model output.
pub fn extract_refine_response_text(
    protocol: VoiceRefineProtocol,
    val: &Value,
) -> Result<String, String> {
    if let Some(err_val) = val.get("error") {
        let err_msg = err_val
            .get("message")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| err_val.as_str().map(str::to_string))
            .unwrap_or_else(|| err_val.to_string());
        if let Some(code) = err_val.get("code").and_then(Value::as_u64) {
            return Err(format!("Refine API error ({code}): {err_msg}"));
        }
        return Err(format!("Refine API error: {err_msg}"));
    }

    let text = match protocol {
        VoiceRefineProtocol::Gemini => extract_generate_content_text(val),
        VoiceRefineProtocol::OpenAiCompat => val
            .pointer("/choices/0/message/content")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .unwrap_or_default(),
    };

    if text.is_empty() {
        return Err("Refinement returned empty output".to_string());
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_voice_refine_request_respects_enabled_defaults_and_clamping() {
        assert!(parse_voice_refine_request(&json!({})).is_none());
        assert!(parse_voice_refine_request(&json!({"refine": {"enabled": false}})).is_none());

        let default_req = parse_voice_refine_request(&json!({
            "refine": {"enabled": true},
            "refineContext": {"line": "議事録の要点をまとめる。", "selection": "議事録の要点をまとめる。"}
        }))
        .expect("enabled refine");
        assert_eq!(default_req.config.model, DEFAULT_REFINE_MODEL);
        assert_eq!(default_req.config.timeout_secs, DEFAULT_REFINE_TIMEOUT_SECS);
        assert_eq!(default_req.context.line, "議事録の要点をまとめる。");
        assert_eq!(default_req.context.selection, "議事録の要点をまとめる。");

        let clamped_low = parse_voice_refine_request(&json!({
            "refine": {"enabled": true, "model": "  gemini-2.5-flash ", "timeoutSec": 0}
        }))
        .expect("clamped low");
        assert_eq!(clamped_low.config.model, "gemini-2.5-flash");
        assert_eq!(clamped_low.config.timeout_secs, 1);

        let clamped_high = parse_voice_refine_request(&json!({
            "refine": {"enabled": true, "timeoutSec": 120}
        }))
        .expect("clamped high");
        assert_eq!(clamped_high.config.timeout_secs, 30);
    }

    #[test]
    fn parse_voice_refine_request_blocks_all_local_engines() {
        for engine in [
            "whisper-local",
            "WHISPER-LOCAL",
            "speech-local",
            "local",
            " local ",
        ] {
            let cfg = json!({
                "engine": engine,
                "refine": {"enabled": true, "model": "gemini-flash-lite-latest", "timeoutSec": 5},
                "refineContext": {"line": "hello", "selection": "hello"}
            });
            assert!(is_local_speech_engine(&cfg), "expected local for {engine}");
            assert!(
                parse_voice_refine_request(&cfg).is_none(),
                "local engine {engine} must never trigger cloud refinement"
            );
        }
    }

    #[test]
    fn build_refine_prompt_includes_selection_line_and_instruction_and_bounds_lengths() {
        let ctx = VoiceRefineContext {
            line: "- 議事録の要点をまとめる。".to_string(),
            selection: "議事録の要点をまとめる。".to_string(),
            custom_vocabulary: Vec::new(),
        };
        let prompt = build_refine_prompt("ここを箇条書きにして", &ctx);
        assert!(prompt.contains("Selected text:\n議事録の要点をまとめる。"));
        assert!(prompt.contains("Surrounding line:\n- 議事録の要点をまとめる。"));
        assert!(prompt.contains("Spoken instruction:\nここを箇条書きにして"));
        assert!(prompt.contains("same language"));

        let dictation_prompt = build_refine_prompt(
            "um hello world",
            &VoiceRefineContext {
                line: "Notes: ".to_string(),
                selection: String::new(),
                custom_vocabulary: Vec::new(),
            },
        );
        assert!(dictation_prompt.contains("Spoken transcript:\num hello world"));
        assert!(dictation_prompt.contains("Current line context:\nNotes: "));
        assert!(!dictation_prompt.contains("Selected text:"));

        let huge = "あ".repeat(MAX_REFINE_SELECTION_CHARS + 500);
        let parsed = parse_voice_refine_request(&json!({
            "refine": {"enabled": true},
            "refineContext": {"line": huge.clone(), "selection": huge}
        }))
        .unwrap();
        assert_eq!(parsed.context.line.chars().count(), MAX_REFINE_LINE_CHARS);
        assert_eq!(
            parsed.context.selection.chars().count(),
            MAX_REFINE_SELECTION_CHARS
        );
    }

    #[test]
    fn refine_prompt_includes_sanitized_custom_vocabulary_and_preserves_empty_invariance() {
        // 1. Empty / whitespace-only customVocabulary leaves prompts byte-for-byte unchanged.
        let base_edit_ctx = VoiceRefineContext {
            line: "- 議事録の要点をまとめる。".to_string(),
            selection: "議事録の要点をまとめる。".to_string(),
            custom_vocabulary: Vec::new(),
        };
        let whitespace_edit_ctx = VoiceRefineContext {
            custom_vocabulary: vec!["".to_string(), "   ".to_string(), "\r\n\t".to_string()],
            ..base_edit_ctx.clone()
        };
        assert_eq!(
            build_refine_prompt("ここを箇条書きにして", &base_edit_ctx),
            build_refine_prompt("ここを箇条書きにして", &whitespace_edit_ctx)
        );

        let base_dict_ctx = VoiceRefineContext {
            line: "Notes: ".to_string(),
            selection: String::new(),
            custom_vocabulary: Vec::new(),
        };
        let whitespace_dict_ctx = VoiceRefineContext {
            custom_vocabulary: vec!["   ".to_string(), "\x00".to_string()],
            ..base_dict_ctx.clone()
        };
        assert_eq!(
            build_refine_prompt("しき の ノート", &base_dict_ctx),
            build_refine_prompt("しき の ノート", &whitespace_dict_ctx)
        );

        // 2. Parsed request carries sanitized customVocabulary into both dictation and speak-to-edit prompts.
        let parsed_edit = parse_voice_refine_request(&json!({
            "refine": {"enabled": true},
            "refineContext": {"line": "メモ", "selection": "しき の設計"},
            "customVocabulary": ["  syki  ", "syki", "BigQuery\n", "山田太郎\x00"]
        }))
        .unwrap();
        assert_eq!(
            parsed_edit.context.custom_vocabulary,
            vec!["syki", "BigQuery", "山田太郎"]
        );
        let edit_prompt = build_refine_prompt("表記を直して", &parsed_edit.context);
        assert!(edit_prompt.contains("Preferred vocabulary / exact spellings"));
        assert!(edit_prompt.contains("syki, BigQuery, 山田太郎"));
        assert!(edit_prompt.contains("Selected text:\nしき の設計"));

        let parsed_dict = parse_voice_refine_request(&json!({
            "refine": {"enabled": true},
            "refineContext": {"line": "メモ", "selection": ""},
            "customVocabulary": ["syki", "Kubernetes"]
        }))
        .unwrap();
        let dict_prompt = build_refine_prompt("しき と くばねてす", &parsed_dict.context);
        assert!(dict_prompt.contains("Preferred vocabulary / exact spellings"));
        assert!(dict_prompt.contains("syki, Kubernetes"));
        assert!(dict_prompt.contains("Spoken transcript:\nしき と くばねてす"));

        // 3. Both Gemini and OpenAI-compatible request bodies receive the prompt.
        let gemini_body = build_gemini_refine_body(&dict_prompt);
        assert!(gemini_body["contents"][0]["parts"][0]["text"]
            .as_str()
            .unwrap()
            .contains("syki, Kubernetes"));
        let openai_body = build_openai_refine_body("gpt-4o-mini", &dict_prompt);
        assert!(openai_body["messages"][0]["content"]
            .as_str()
            .unwrap()
            .contains("syki, Kubernetes"));
    }

    #[test]
    fn protocol_url_and_response_extraction_handle_gemini_openai_and_errors() {
        assert_eq!(
            resolve_refine_protocol(&json!({}), "https://generativelanguage.googleapis.com"),
            VoiceRefineProtocol::Gemini
        );
        assert_eq!(
            resolve_refine_protocol(&json!({"apiStyle": "openai"}), "https://api.openai.com"),
            VoiceRefineProtocol::OpenAiCompat
        );
        assert_eq!(
            build_openai_chat_completions_url("https://api.openai.com"),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            build_openai_chat_completions_url("http://127.0.0.1:8080/v1/"),
            "http://127.0.0.1:8080/v1/chat/completions"
        );

        let gem_ok = extract_refine_response_text(
            VoiceRefineProtocol::Gemini,
            &json!({"candidates": [{"content": {"parts": [
                {"text": "thinking...", "thought": true},
                {"text": "- 議事録の要点をまとめる\n"}
            ]}}]}),
        )
        .unwrap();
        assert_eq!(gem_ok, "- 議事録の要点をまとめる");

        let oai_ok = extract_refine_response_text(
            VoiceRefineProtocol::OpenAiCompat,
            &json!({"choices": [{"message": {"content": "  - Bullet point  "}}]}),
        )
        .unwrap();
        assert_eq!(oai_ok, "- Bullet point");

        let empty_err = extract_refine_response_text(
            VoiceRefineProtocol::Gemini,
            &json!({"candidates": [{"content": {"parts": [{"text": "   "}]}}]}),
        )
        .unwrap_err();
        assert!(empty_err.contains("empty"));

        let api_err = extract_refine_response_text(
            VoiceRefineProtocol::Gemini,
            &json!({"error": {"code": 500, "message": "internal"}}),
        )
        .unwrap_err();
        assert!(api_err.contains("500"));
    }

    #[test]
    fn refine_outcome_redacts_secrets_and_classifies_timeout_vs_failure() {
        let failed = VoiceRefineOutcome::failed(
            "ここを箇条書きにして",
            "Refine API error (401): key AIzaSyAbCdEfGhIjKlMnOpQrStUv1234",
        );
        assert!(!failed.refine_applied);
        assert_eq!(failed.text, "ここを箇条書きにして");
        assert_eq!(failed.refine_error_code, Some(SPEECH_REFINE_FAILED));
        assert!(!failed
            .refine_err
            .contains("AIzaSyAbCdEfGhIjKlMnOpQrStUv1234"));

        let timed_out = VoiceRefineOutcome::timed_out("ここを箇条書きにして", 5);
        assert!(!timed_out.refine_applied);
        assert_eq!(timed_out.refine_error_code, Some(SPEECH_REFINE_TIMEOUT));
    }
}
