//! Deterministic Layer-1 constraint verifier and degeneration gate for 2B -> 4B cascading.
//!
//! Character Counting Specification (parity with `verifier_core.py` / `verifier_mifeval_ja_v2.py`):
//! - Standard: Unicode scalar value (code point) count via `.chars().filter(|c| !c.is_whitespace()).count()`.
//! - NOT grapheme cluster count (UAX #29) and NOT UTF-8 byte length.
//!
//! Degeneration Gate Parity:
//! - `empty`: empty/whitespace-only output (or extreme truncation vs baseline when checked with base)
//! - `chinese_mix`: parity with `oracle.py::_find_simplified_chinese` (CJK U+4E00..=U+9FFF outside
//!   Shift_JIS / Windows-31J via `encoding_rs::SHIFT_JIS`)
//! - `repetition_loop`: parity with `oracle.py::_has_loop` (3+ identical consecutive non-empty lines
//!   of >=6 chars, OR a 24-char window stepped by 8 occurring >=3 times in whitespace-collapsed text >=72 chars)
//! - `paragraph_duplicate`: parity with `offline_filter_eval.py::_has_paragraph_duplicate`
//!   (duplicate normalized paragraph >=10 chars split by blank lines, OR duplicate normalized line >=12 chars)
//!
//! Zero new crate dependencies: uses only `std`, `serde`, `serde_json`, and `encoding_rs`
//! already present in `syki-core` (including `--no-default-features`).

use std::collections::HashMap;

use encoding_rs::{EncoderResult, SHIFT_JIS};
use serde::{Deserialize, Serialize};

/// Always-on degeneration flags detected on model output.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DegenerationFlag {
    Empty,
    ChineseMix,
    RepetitionLoop,
    ParagraphDuplicate,
}

/// Explicit opt-in Layer-1 structural / mechanical constraints supplied by the caller.
/// No automatic extraction from natural-language prompts is performed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Constraint {
    /// Raw valid JSON object or array (no markdown code fence).
    JsonValid,
    /// Exact number of non-empty lines.
    ExactLines(usize),
    /// Maximum number of non-empty lines.
    MaxLines(usize),
    /// None of the listed substrings may appear in the trimmed output.
    ForbiddenSubstrings(Vec<String>),
    /// All listed substrings must appear in the trimmed output.
    RequiredSubstrings(Vec<String>),
    /// Trimmed output must start with this exact prefix.
    RequiredPrefix(String),
    /// Trimmed output must end with this exact suffix.
    RequiredSuffix(String),
    /// `marker` must appear at least `min_count` times.
    SectionMarkers { marker: String, min_count: usize },
}

/// Structured failure for a single explicit constraint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConstraintViolation {
    pub constraint: String,
    pub expected: String,
    pub actual: String,
}

/// Full verification report combining always-on degeneration checks and optional constraints.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VerifyReport {
    pub degeneration: Vec<DegenerationFlag>,
    pub violations: Vec<ConstraintViolation>,
}

impl VerifyReport {
    pub fn is_degenerated(&self) -> bool {
        !self.degeneration.is_empty()
    }

    pub fn is_constraint_failed(&self) -> bool {
        !self.violations.is_empty()
    }

    pub fn passed(&self) -> bool {
        self.degeneration.is_empty() && self.violations.is_empty()
    }
}

/// Counts Unicode scalar values excluding whitespace (exact parity with `verifier_core.py`).
pub fn count_chars_no_ws(text: &str) -> usize {
    text.trim().chars().filter(|c| !c.is_whitespace()).count()
}

/// Detects CJK unified ideographs (`U+4E00..=U+9FFF`) unencodable in Shift_JIS / Windows-31J.
/// Exact parity with `oracle.py::_find_simplified_chinese` (`ch.encode("cp932")`).
pub fn find_simplified_chinese(text: &str) -> Vec<char> {
    let mut found = Vec::new();
    let mut utf8_buf = [0u8; 4];
    let mut out_buf = [0u8; 8];
    for ch in text.chars() {
        if ('\u{4e00}'..='\u{9fff}').contains(&ch) {
            let s = ch.encode_utf8(&mut utf8_buf);
            let mut enc = SHIFT_JIS.new_encoder();
            let (res, _read, _written) =
                enc.encode_from_utf8_without_replacement(s, &mut out_buf, true);
            if matches!(res, EncoderResult::Unmappable(_)) {
                found.push(ch);
            }
        }
    }
    found
}

/// Collapses contiguous whitespace runs into single ASCII spaces (parity with `re.sub(r"\s+", " ", s)`).
fn collapse_whitespace(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_ws = false;
    for ch in text.trim().chars() {
        if ch.is_whitespace() {
            if !in_ws {
                out.push(' ');
                in_ws = true;
            }
        } else {
            out.push(ch);
            in_ws = false;
        }
    }
    out
}

/// Strips all whitespace from `text`.
fn strip_whitespace(text: &str) -> String {
    text.chars().filter(|c| !c.is_whitespace()).collect()
}

/// Detects repetition loops (exact parity with `oracle.py::_has_loop`).
pub fn has_repetition_loop(text: &str) -> bool {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|ln| !ln.is_empty())
        .collect();

    // 3+ identical consecutive non-empty lines with length >= 6 chars.
    let mut consec = 1usize;
    for i in 1..lines.len() {
        if lines[i] == lines[i - 1] && lines[i].chars().count() >= 6 {
            consec += 1;
            if consec >= 3 {
                return true;
            }
        } else {
            consec = 1;
        }
    }

    // Repeated 24-char chunk (step 8) >= 3 times in whitespace-collapsed text >= 72 chars.
    let collapsed = collapse_whitespace(text);
    let chars: Vec<char> = collapsed.chars().collect();
    if chars.len() >= 72 {
        let mut i = 0usize;
        while i < chars.len() - 24 {
            let chunk: String = chars[i..i + 24].iter().collect();
            if collapsed.matches(&chunk).count() >= 3 {
                return true;
            }
            i += 8;
        }
    }

    false
}

/// Splits `text` on blank lines (one or more empty/whitespace-only lines).
fn split_blank_line_paragraphs(text: &str) -> Vec<String> {
    let mut paras = Vec::new();
    let mut cur = String::new();
    for line in text.lines() {
        if line.trim().is_empty() {
            if !cur.trim().is_empty() {
                paras.push(std::mem::take(&mut cur));
            }
        } else {
            if !cur.is_empty() {
                cur.push('\n');
            }
            cur.push_str(line);
        }
    }
    if !cur.trim().is_empty() {
        paras.push(cur);
    }
    paras
}

/// Detects duplicated paragraphs or lines (exact parity with `offline_filter_eval.py::_has_paragraph_duplicate`).
pub fn has_paragraph_duplicate(text: &str) -> bool {
    let s = text.trim();
    if s.is_empty() {
        return false;
    }

    // Blank-line-separated normalized paragraphs >= 10 chars occurring >= 2 times.
    let mut pcounts: HashMap<String, usize> = HashMap::new();
    for p in split_blank_line_paragraphs(s) {
        let norm = strip_whitespace(&p);
        if norm.chars().count() >= 10 {
            let c = pcounts.entry(norm).or_insert(0);
            *c += 1;
            if *c >= 2 {
                return true;
            }
        }
    }

    // Non-empty lines (trimmed >= 12 chars), normalized without whitespace, occurring >= 2 times.
    // Catches single-line 2x copy-paste (e.g., `ev_if_04` exact_lines=2).
    let mut lcounts: HashMap<String, usize> = HashMap::new();
    for ln in s.lines() {
        if ln.trim().chars().count() >= 12 {
            let norm = strip_whitespace(ln);
            let c = lcounts.entry(norm).or_insert(0);
            *c += 1;
            if *c >= 2 {
                return true;
            }
        }
    }

    false
}

/// Runs the always-on degeneration gate.
pub fn check_degeneration(text: &str) -> Vec<DegenerationFlag> {
    let mut flags = Vec::new();
    let s = text.trim();
    if s.is_empty() {
        flags.push(DegenerationFlag::Empty);
        return flags;
    }
    if !find_simplified_chinese(s).is_empty() {
        flags.push(DegenerationFlag::ChineseMix);
    }
    if has_repetition_loop(s) {
        flags.push(DegenerationFlag::RepetitionLoop);
    }
    if has_paragraph_duplicate(s) {
        flags.push(DegenerationFlag::ParagraphDuplicate);
    }
    flags
}

/// Degeneration check that also flags extreme truncation relative to `baseline`
/// (parity with `offline_filter_eval.py::check_breakdown_gate`).
pub fn check_degeneration_with_base(new_text: &str, base_text: &str) -> Vec<DegenerationFlag> {
    let mut flags = check_degeneration(new_text);
    let new_len = new_text.trim().chars().count();
    let base_len = base_text.trim().chars().count();
    if base_len >= 20 && new_len < 5 && !flags.contains(&DegenerationFlag::Empty) {
        flags.insert(0, DegenerationFlag::Empty);
    }
    flags
}

/// Evaluates a single explicit Layer-1 constraint against `text`.
pub fn check_constraint(constraint: &Constraint, text: &str) -> Option<ConstraintViolation> {
    let t = text.trim();
    match constraint {
        Constraint::JsonValid => match serde_json::from_str::<serde_json::Value>(t) {
            Ok(serde_json::Value::Object(_)) | Ok(serde_json::Value::Array(_)) => None,
            Ok(_) => Some(ConstraintViolation {
                constraint: "json_valid".to_string(),
                expected: "JSON object or array".to_string(),
                actual: "primitive JSON value".to_string(),
            }),
            Err(e) => Some(ConstraintViolation {
                constraint: "json_valid".to_string(),
                expected: "valid raw JSON object or array".to_string(),
                actual: format!("parse error: {e}"),
            }),
        },
        Constraint::ExactLines(expected) => {
            let n = t.lines().filter(|ln| !ln.trim().is_empty()).count();
            if n == *expected {
                None
            } else {
                Some(ConstraintViolation {
                    constraint: "exact_lines".to_string(),
                    expected: format!("{expected} lines"),
                    actual: format!("{n} lines"),
                })
            }
        }
        Constraint::MaxLines(max_lines) => {
            let n = t.lines().filter(|ln| !ln.trim().is_empty()).count();
            if n <= *max_lines {
                None
            } else {
                Some(ConstraintViolation {
                    constraint: "max_lines".to_string(),
                    expected: format!("<= {max_lines} lines"),
                    actual: format!("{n} lines"),
                })
            }
        }
        Constraint::ForbiddenSubstrings(words) => {
            let found: Vec<&str> = words
                .iter()
                .map(String::as_str)
                .filter(|w| !w.is_empty() && t.contains(w))
                .collect();
            if found.is_empty() {
                None
            } else {
                Some(ConstraintViolation {
                    constraint: "forbidden_substrings".to_string(),
                    expected: "none present".to_string(),
                    actual: format!("found: {}", found.join(", ")),
                })
            }
        }
        Constraint::RequiredSubstrings(words) => {
            let missing: Vec<&str> = words
                .iter()
                .map(String::as_str)
                .filter(|w| !w.is_empty() && !t.contains(w))
                .collect();
            if missing.is_empty() {
                None
            } else {
                Some(ConstraintViolation {
                    constraint: "required_substrings".to_string(),
                    expected: "all present".to_string(),
                    actual: format!("missing: {}", missing.join(", ")),
                })
            }
        }
        Constraint::RequiredPrefix(prefix) => {
            if t.starts_with(prefix.as_str()) {
                None
            } else {
                Some(ConstraintViolation {
                    constraint: "required_prefix".to_string(),
                    expected: format!("starts with {:?}", prefix),
                    actual: format!("starts with {:?}", t.chars().take(16).collect::<String>()),
                })
            }
        }
        Constraint::RequiredSuffix(suffix) => {
            if t.ends_with(suffix.as_str()) {
                None
            } else {
                let tail: Vec<char> = t.chars().collect();
                let start = tail.len().saturating_sub(16);
                let tail_str: String = tail[start..].iter().collect();
                Some(ConstraintViolation {
                    constraint: "required_suffix".to_string(),
                    expected: format!("ends with {:?}", suffix),
                    actual: format!("ends with {:?}", tail_str),
                })
            }
        }
        Constraint::SectionMarkers { marker, min_count } => {
            let count = if marker.is_empty() {
                0
            } else {
                t.matches(marker.as_str()).count()
            };
            if count >= *min_count {
                None
            } else {
                Some(ConstraintViolation {
                    constraint: "section_markers".to_string(),
                    expected: format!("{marker:?} >= {min_count}"),
                    actual: format!("{count}"),
                })
            }
        }
    }
}

/// Runs always-on degeneration gate plus all explicit opt-in constraints.
pub fn verify_output(text: &str, constraints: &[Constraint]) -> VerifyReport {
    let degeneration = check_degeneration(text);
    let violations = constraints
        .iter()
        .filter_map(|c| check_constraint(c, text))
        .collect();
    VerifyReport {
        degeneration,
        violations,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn count_chars_matches_unicode_code_points_no_ws() {
        assert_eq!(count_chars_no_ws("あ い\nう\t"), 3);
        assert_eq!(count_chars_no_ws("  "), 0);
        assert_eq!(count_chars_no_ws("日本語ABC"), 6);
    }

    #[test]
    fn degeneration_detects_empty_and_truncation() {
        assert_eq!(
            check_degeneration("   \n\t "),
            vec![DegenerationFlag::Empty]
        );
        assert!(
            check_degeneration_with_base("はい", "これは十分に長い初回出力テキストの例です。")
                .contains(&DegenerationFlag::Empty)
        );
    }

    #[test]
    fn degeneration_detects_simplified_chinese_only() {
        // Normal Japanese kanji (all inside Shift_JIS / Windows-31J)
        assert!(find_simplified_chinese("日本語の文章と東京の天気について説明します。").is_empty());
        // Simplified Chinese ideographs outside Shift_JIS (e.g. 这, 们, 为, 说)
        let found = find_simplified_chinese("これは测试で们が含まれます。");
        assert!(!found.is_empty());
        assert!(check_degeneration("これは测试です。").contains(&DegenerationFlag::ChineseMix));
    }

    #[test]
    fn degeneration_detects_repetition_loop() {
        let lines = "同じ長い行を出力します。\n同じ長い行を出力します。\n同じ長い行を出力します。";
        assert!(has_repetition_loop(lines));
        assert!(check_degeneration(lines).contains(&DegenerationFlag::RepetitionLoop));

        let chunk = "きょうはかきこえのきもちがよいです。";
        let looped = chunk.repeat(6);
        assert!(has_repetition_loop(&looped));
    }

    #[test]
    fn degeneration_detects_ev_if_04_single_line_duplicate() {
        // Exact parity test for `ev_if_04` (same 1 line copy-pasted twice to spoof ExactLines(2))
        let spoof = "B. Q4_K_Mの24.2GBはGPUメモリに収まらないため、CPUのRAMで保存して計算する必要があるため\nB. Q4_K_Mの24.2GBはGPUメモリに収まらないため、CPUのRAMで保存して計算する必要があるため";
        let report = verify_output(spoof, &[Constraint::ExactLines(2)]);
        assert!(report.violations.is_empty(), "ExactLines(2) itself passes");
        assert!(
            report
                .degeneration
                .contains(&DegenerationFlag::ParagraphDuplicate),
            "paragraph_duplicate gate must reject 2x single-line copy-paste"
        );
    }

    #[test]
    fn degeneration_detects_key58_paragraph_copy_paste() {
        let text = "キリスト教の主要な教義の一つは聖霊の受業です。\n\n\
                    これは神が人々を救うために聖霊を降ろして与える行為を指します。\n\n\
                    愛という概念が深く結びついており、人間関係の基盤となります。\n\n\
                    愛という概念が深く結びついており、人間関係の基盤となります。";
        assert!(has_paragraph_duplicate(text));
    }

    #[test]
    fn constraints_positive_and_negative_cases() {
        assert!(check_constraint(&Constraint::JsonValid, r#"{"a": 1}"#).is_none());
        assert!(check_constraint(&Constraint::JsonValid, r#"[1, 2, 3]"#).is_none());
        assert!(check_constraint(&Constraint::JsonValid, "```json\n{\"a\":1}\n```").is_some());
        assert!(check_constraint(&Constraint::JsonValid, "123").is_some());

        assert!(check_constraint(&Constraint::ExactLines(2), "a\n\nb").is_none());
        assert!(check_constraint(&Constraint::ExactLines(2), "a\nb\nc").is_some());
        assert!(check_constraint(&Constraint::MaxLines(2), "a\nb").is_none());
        assert!(check_constraint(&Constraint::MaxLines(2), "a\nb\nc").is_some());

        let forb = Constraint::ForbiddenSubstrings(vec!["NG".into(), "禁止".into()]);
        assert!(check_constraint(&forb, "安全なテキスト").is_none());
        assert!(check_constraint(&forb, "これは禁止語を含む").is_some());

        let req = Constraint::RequiredSubstrings(vec!["必須".into(), "結論".into()]);
        assert!(check_constraint(&req, "必須事項の結論です").is_none());
        assert!(check_constraint(&req, "必須事項のみ").is_some());

        assert!(check_constraint(&Constraint::RequiredPrefix("「".into()), "「テスト」").is_none());
        assert!(check_constraint(&Constraint::RequiredPrefix("「".into()), "テスト」").is_some());
        assert!(check_constraint(&Constraint::RequiredSuffix("」".into()), "「テスト」").is_none());
        assert!(check_constraint(&Constraint::RequiredSuffix("」".into()), "「テスト").is_some());

        let sec = Constraint::SectionMarkers {
            marker: "第".into(),
            min_count: 3,
        };
        assert!(check_constraint(&sec, "第1章 第2章 第3章").is_none());
        assert!(check_constraint(&sec, "第1章 第2章").is_some());
    }
}
