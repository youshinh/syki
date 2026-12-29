//! Custom vocabulary parsing, sanitization, deduplication, and formatting helpers.
//!
//! Shared across cloud Gemini STT prompts, cloud second-stage refinement prompts,
//! and supported local speech runners (e.g. `whisper-cli.exe --prompt`).

use std::collections::HashSet;

use serde_json::Value;

/// Maximum number of custom vocabulary terms retained after sanitization.
pub const MAX_CUSTOM_VOCABULARY_TERMS: usize = 100;

/// Maximum total character budget for the comma-space-formatted vocabulary list.
/// Kept bounded so neither OS command-line limits nor LLM prompt budgets can be exceeded.
pub const MAX_CUSTOM_VOCABULARY_CHARS: usize = 2000;

const SEPARATOR: &str = ", ";
const SEPARATOR_CHARS: usize = 2;

fn sanitize_single_term(raw: &str) -> String {
    let cleaned: String = raw.chars().filter(|c| !c.is_control()).collect();
    cleaned.trim().to_string()
}

/// Sanitizes, deduplicates (preserving order), and bounds a sequence of custom vocabulary terms.
///
/// - Strips all Unicode control characters (including `\r`, `\n`, `\t`, `\0`).
/// - Trims leading and trailing whitespace.
/// - Drops empty entries and exact duplicates.
/// - Caps output at [`MAX_CUSTOM_VOCABULARY_TERMS`] terms and ensures the `, `-joined
///   representation fits within [`MAX_CUSTOM_VOCABULARY_CHARS`] characters.
pub fn sanitize_custom_vocabulary<I, S>(terms: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut used_chars = 0usize;

    for raw in terms {
        if out.len() >= MAX_CUSTOM_VOCABULARY_TERMS || used_chars >= MAX_CUSTOM_VOCABULARY_CHARS {
            break;
        }
        let term = sanitize_single_term(raw.as_ref());
        if term.is_empty() || seen.contains(&term) {
            continue;
        }
        let term_chars = term.chars().count();
        let sep_chars = if out.is_empty() { 0 } else { SEPARATOR_CHARS };
        if used_chars + sep_chars + term_chars > MAX_CUSTOM_VOCABULARY_CHARS {
            continue;
        }
        used_chars += sep_chars + term_chars;
        seen.insert(term.clone());
        out.push(term);
    }

    out
}

/// Parses and sanitizes `customVocabulary` from a `voiceConfigJson` object.
///
/// Supports both the canonical JSON array of strings (`["syki", "BigQuery"]`) and a
/// newline-separated string defensively. Returns an empty `Vec` when absent, empty, or invalid.
pub fn parse_custom_vocabulary(cfg: &Value) -> Vec<String> {
    match cfg.get("customVocabulary") {
        Some(Value::Array(items)) => {
            sanitize_custom_vocabulary(items.iter().filter_map(Value::as_str))
        }
        Some(Value::String(s)) => sanitize_custom_vocabulary(s.lines()),
        _ => Vec::new(),
    }
}

/// Formats sanitized vocabulary terms as a single comma-space-separated string.
pub fn format_custom_vocabulary_csv(terms: &[String]) -> String {
    terms.join(SEPARATOR)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_custom_vocabulary_trims_strips_controls_and_deduplicates() {
        let cfg = json!({
            "customVocabulary": [
                "  syki  ",
                "",
                "   \t\r\n  ",
                "BigQuery\r\n--bad",
                "syki",
                "山田太郎\u{0000}",
                "　Kubernetes　",
                "Kubernetes",
                42,
                null,
                "WebView2\x07"
            ]
        });

        let terms = parse_custom_vocabulary(&cfg);
        assert_eq!(
            terms,
            vec![
                "syki",
                "BigQuery--bad",
                "山田太郎",
                "Kubernetes",
                "WebView2"
            ]
        );
        assert_eq!(
            format_custom_vocabulary_csv(&terms),
            "syki, BigQuery--bad, 山田太郎, Kubernetes, WebView2"
        );
    }

    #[test]
    fn parse_custom_vocabulary_returns_empty_for_missing_or_whitespace_only() {
        assert!(parse_custom_vocabulary(&json!({})).is_empty());
        assert!(parse_custom_vocabulary(&json!({"customVocabulary": null})).is_empty());
        assert!(parse_custom_vocabulary(&json!({"customVocabulary": []})).is_empty());
        assert!(
            parse_custom_vocabulary(&json!({"customVocabulary": ["", "   ", "\r\n\t"]})).is_empty()
        );
        assert_eq!(format_custom_vocabulary_csv(&[]), "");
    }

    #[test]
    fn parse_custom_vocabulary_accepts_newline_separated_string() {
        let cfg = json!({
            "customVocabulary": "  syki \n\nBigQuery\r\nsyki\n"
        });
        assert_eq!(parse_custom_vocabulary(&cfg), vec!["syki", "BigQuery"]);
    }

    #[test]
    fn sanitize_custom_vocabulary_caps_at_100_terms() {
        let raw: Vec<String> = (0..150).map(|i| format!("term{i}")).collect();
        let sanitized = sanitize_custom_vocabulary(&raw);
        assert_eq!(sanitized.len(), MAX_CUSTOM_VOCABULARY_TERMS);
        assert_eq!(sanitized.first().map(String::as_str), Some("term0"));
        assert_eq!(sanitized.last().map(String::as_str), Some("term99"));
    }

    #[test]
    fn sanitize_custom_vocabulary_respects_char_budget_without_truncating_terms() {
        let huge = "あ".repeat(MAX_CUSTOM_VOCABULARY_CHARS + 50);
        let medium = "語".repeat(600);
        let raw = vec![
            huge,
            format!("{medium}1"),
            format!("{medium}2"),
            format!("{medium}3"),
            format!("{medium}4"),
            "syki".to_string(),
        ];
        let sanitized = sanitize_custom_vocabulary(&raw);
        let joined = format_custom_vocabulary_csv(&sanitized);
        assert!(joined.chars().count() <= MAX_CUSTOM_VOCABULARY_CHARS);
        // Oversized first term is skipped; three 601-char terms (1803 + 4 sep = 1807) + "syki" (6) fit.
        assert_eq!(sanitized.len(), 4);
        assert_eq!(sanitized.last().map(String::as_str), Some("syki"));
    }
}
