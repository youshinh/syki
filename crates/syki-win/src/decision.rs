//! Managed local Decision Router runtime (`syki-decision-v1-IQ3_XXS.gguf` + `llama-server.exe`).
//!
//! Implements the exact training/evaluation protocol for `syki-decision-v1`:
//! - Raw `POST /completion` endpoint (never `/v1/chat/completions`)
//! - Fixed-prefix `<DECIDE>` prompt layout maximizing `cache_prompt: true`
//! - Dynamic GBNF `grammar` generation for `1..=16` choices (`0-9`, `A-F`)
//! - Temperature-scaled probability calibration + side-effect guard (`send_agent`, `run_cli`)
//! - SHA-256 verification and `-t 8` default threading for `llama-server.exe`

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::AtomicBool;
use std::sync::OnceLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::llama_sidecar::{
    build_llama_server_command, LlamaServerCommandOptions, LlamaSidecar, SidecarConfig,
    CREATE_NO_WINDOW,
};
use crate::llm::{is_cancelled, DecisionChoice, DecisionConfig, DecisionResult, LlmConfig};
use crate::model_installer::{
    self, InstallState, LlamaRuntimeStep, VerifiedFileStep, LLAMA_RUNTIME_FILE, LLAMA_RUNTIME_SIZE,
};
use crate::rpc_dispatch::EventSender;
use crate::verified_download::{FileVerifyError, VerifiedFileCache};

pub const DECISION_MODEL_ID: &str = "syki-decision-v2";
pub const DECISION_MODEL_VERSION: &str = "v2";
pub const DECISION_MODEL_FILE: &str = "syki-decision-v2-16l-Q4_K_M.gguf";
pub const DECISION_MODEL_URL: &str =
    "https://huggingface.co/youshinh/syki-decision/resolve/main/syki-decision-v2-16l-Q4_K_M.gguf";
pub const DECISION_MODEL_SHA256: &str =
    "0c845aa47a43c0b50f471c1c1d6d132a755cacb73931e1a42b1c74a26647ba11";
pub const DECISION_MODEL_SIZE: u64 = 171_840_224;

pub const DECISION_RUNTIME_FILE: &str = LLAMA_RUNTIME_FILE;
pub const DECISION_RUNTIME_SIZE: u64 = LLAMA_RUNTIME_SIZE;
pub const DECISION_AOT_RUNTIME_FILE: &str = "syki-decision-aot.exe";
pub const DECISION_AOT_WEIGHTS_FILE: &str = "syki-decision-v2-16l-Q4_K_M.weights";

/// Managed local inference backend for `syki-decision-v2`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecisionBackend {
    LlamaServer,
    AotSidecar,
}

impl DecisionBackend {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::LlamaServer => "llama",
            Self::AotSidecar => "aot",
        }
    }
}

pub const DECISION_PRESET_BASE_URL: &str = "syki-decision://local";

pub const DECISION_DEFAULT_THREADS: usize = 6;
pub const DECISION_DEFAULT_SIDE_EFFECT_TEMP: f64 = 1.5;
pub const DECISION_DEFAULT_SIDE_EFFECT_THRESHOLD: f64 = 0.75;

pub const DECISION_LICENSE_NOTICE: &str = "syki-decision v2 is derived from Qwen/Qwen3-0.6B and is licensed under the Apache License 2.0 (https://www.apache.org/licenses/LICENSE-2.0).";

const IDLE_SLEEP_SECS: u64 = 300;
const HEALTH_POLL_TIMEOUT_MS: u64 = 15_000;
const SEL_MAX_CHARS: usize = 90;

static INSTALL_STATE: InstallState = InstallState::new();
static SIDECAR: LlamaSidecar = LlamaSidecar::new(SidecarConfig {
    label: "syki-decision",
    endpoint_suffix: "/completion",
    idle_sleep_secs: IDLE_SLEEP_SECS,
    health_poll_timeout_ms: HEALTH_POLL_TIMEOUT_MS,
    health_request_timeout_ms: 500,
    poll_interval_ms: 60,
    creation_flags: CREATE_NO_WINDOW,
});

fn verified_sha256_cache() -> &'static VerifiedFileCache {
    static CACHE: OnceLock<VerifiedFileCache> = OnceLock::new();
    CACHE.get_or_init(VerifiedFileCache::new)
}

/// Returns `true` when the config targets a managed `syki-decision` model (either managed sidecar or explicit URL).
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

/// Returns the standard 8 `syki` intent choices matching training data.
#[cfg(any(test, feature = "test-helpers"))]
pub fn standard_syki_choices() -> Vec<DecisionChoice> {
    vec![
        DecisionChoice {
            id: "ask_ai".to_string(),
            description: "質問回答・説明・相談・一般的な調査（迷う場合の安全な既定）".to_string(),
        },
        DecisionChoice {
            id: "edit_note".to_string(),
            description: "選択範囲やノート本文の書き換え・要約・翻訳・校正・整形".to_string(),
        },
        DecisionChoice {
            id: "diagram".to_string(),
            description: "Mermaid図・フローチャート・シーケンス図・構成図の作成".to_string(),
        },
        DecisionChoice {
            id: "search_semantic".to_string(),
            description: "過去メモ・ノートの意味検索（曖昧な記憶や話題から探す）".to_string(),
        },
        DecisionChoice {
            id: "search_grep".to_string(),
            description: "文字列・ファイル名・変数名・エラーコード等の完全一致検索".to_string(),
        },
        DecisionChoice {
            id: "send_agent".to_string(),
            description: "外部コーディングエージェントへ実装・調査・修正タスクを送信（副作用あり）"
                .to_string(),
        },
        DecisionChoice {
            id: "run_cli".to_string(),
            description: "シェル・CLIコマンドやスクリプトの実行（副作用あり）".to_string(),
        },
        DecisionChoice {
            id: "infographic".to_string(),
            description: "インフォグラフィック・視覚的な1枚サマリーや図解カードの作成".to_string(),
        },
    ]
}

/// UI context fields serialized into `[UI]` and optional `[SEL]`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DecisionUiContext {
    pub src: String,
    pub sel: bool,
    pub file: String,
    pub content: bool,
    pub pane: String,
    pub agent: bool,
    pub sel_text: String,
}

impl Default for DecisionUiContext {
    fn default() -> Self {
        Self {
            src: "input".to_string(),
            sel: false,
            file: "none".to_string(),
            content: false,
            pane: "none".to_string(),
            agent: false,
            sel_text: String::new(),
        }
    }
}

/// History item serialized into `[H]`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DecisionHistoryItem {
    pub query: String,
    pub chosen_id: String,
    #[serde(default)]
    pub corrected_from: Option<String>,
}

/// Maps 0..15 to `'0'..'9' | 'A'..'F'`.
pub fn choice_index_to_char(idx: usize) -> Result<char, String> {
    match idx {
        0..=9 => Ok((b'0' + idx as u8) as char),
        10..=15 => Ok((b'A' + (idx - 10) as u8) as char),
        _ => Err(format!("choice count out of range (max 16): index {idx}")),
    }
}

/// Maps `'0'..'9' | 'A'..'F' | 'a'..'f'` to `0..15`.
pub fn char_to_choice_index(ch: char) -> Option<usize> {
    match ch {
        '0'..='9' => Some((ch as u8 - b'0') as usize),
        'A'..='F' => Some(10 + (ch as u8 - b'A') as usize),
        'a'..='f' => Some(10 + (ch as u8 - b'a') as usize),
        _ => None,
    }
}

/// Generates dynamic GBNF grammar for `K` choices (`1 <= K <= 16`).
pub fn build_dynamic_grammar(num_choices: usize) -> Result<String, String> {
    if num_choices == 0 || num_choices > 16 {
        return Err(format!(
            "num_choices must be between 1 and 16, got {num_choices}"
        ));
    }
    if num_choices <= 10 {
        Ok(format!("root ::= [0-{}]", num_choices - 1))
    } else {
        let hex = choice_index_to_char(num_choices - 1)?;
        Ok(format!("root ::= [0-9A-{hex}]"))
    }
}

/// Generates dynamic GBNF grammar restricted to indices where `allowed[i]` is `true`.
/// Keeps the `[DECIDE]` prompt choices intact so KV cache prefixes remain reusable.
pub fn build_dynamic_grammar_with_mask(allowed: &[bool]) -> Result<String, String> {
    if allowed.is_empty() || allowed.len() > 16 {
        return Err(format!(
            "num_choices must be between 1 and 16, got {}",
            allowed.len()
        ));
    }
    if allowed.iter().all(|&b| b) {
        return build_dynamic_grammar(allowed.len());
    }
    let mut chars = String::new();
    for (idx, &ok) in allowed.iter().enumerate() {
        if ok {
            chars.push(choice_index_to_char(idx)?);
        }
    }
    if chars.is_empty() {
        return build_dynamic_grammar(allowed.len());
    }
    Ok(format!("root ::= [{chars}]"))
}

/// Derives an allowed-choice mask from the `[UI]` line of a `[DECIDE]` prompt.
/// Excludes `edit_note` when `sel=0`, and excludes `infographic` when `sel=0 && content=0`.
pub fn extract_allowed_choice_mask(prompt: &str, choices: &[DecisionChoice]) -> Vec<bool> {
    let mut allowed = vec![true; choices.len()];
    let Some(ui_line) = prompt.lines().find(|l| l.starts_with("[UI] ")) else {
        return allowed;
    };
    let has_sel0 = ui_line.split_whitespace().any(|t| t == "sel=0");
    let has_content0 = ui_line.split_whitespace().any(|t| t == "content=0");
    if has_sel0 {
        for (i, c) in choices.iter().enumerate() {
            if c.id == "edit_note" {
                allowed[i] = false;
            }
            if has_content0 && c.id == "infographic" {
                allowed[i] = false;
            }
        }
    }
    if !allowed.iter().any(|&b| b) {
        allowed.fill(true);
    }
    allowed
}

fn normalize_src(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "input" | "bar_text" | "text" => "input".to_string(),
        "palette" | "command_palette" => "palette".to_string(),
        "voice" | "mic" => "voice".to_string(),
        "plugin" => "plugin".to_string(),
        _ => "input".to_string(),
    }
}

fn normalize_pane(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "none" | "closed" | "" => "none".to_string(),
        "preview" => "preview".to_string(),
        "chat" => "chat".to_string(),
        "agent" | "terminal" => "agent".to_string(),
        _ => "none".to_string(),
    }
}

fn normalize_single_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn format_history_ref(choices: &[DecisionChoice], id_or_idx: &str) -> String {
    let trimmed = id_or_idx.trim();
    if let Some(pos) = choices.iter().position(|c| c.id == trimmed) {
        if let Ok(ch) = choice_index_to_char(pos) {
            return ch.to_string();
        }
    }
    trimmed.to_string()
}

/// Builds the exact `<DECIDE>` prompt expected by `syki-decision-v1`.
pub fn build_syki_decision_prompt(
    choices: &[DecisionChoice],
    ui: &DecisionUiContext,
    history: &[DecisionHistoryItem],
    user_input: &str,
) -> Result<String, String> {
    if choices.is_empty() || choices.len() > 16 {
        return Err(format!(
            "choices length must be 1..=16, got {}",
            choices.len()
        ));
    }

    let mut out = String::from("<DECIDE>\n[CHOICES]\n");
    for (idx, c) in choices.iter().enumerate() {
        let key = choice_index_to_char(idx)?;
        let id = c.id.trim();
        let desc = c.description.trim();
        if desc.is_empty() {
            out.push_str(&format!("{key}: {id}\n"));
        } else {
            out.push_str(&format!("{key}: {id} - {desc}\n"));
        }
    }

    let src = normalize_src(&ui.src);
    let sel_flag = if ui.sel { 1 } else { 0 };
    let file_val = {
        let f = ui.file.trim();
        if f.is_empty() {
            "none".to_string()
        } else {
            normalize_single_line(f)
        }
    };
    let content_flag = if ui.content { 1 } else { 0 };
    let pane = normalize_pane(&ui.pane);
    let agent_flag = if ui.agent { 1 } else { 0 };

    out.push_str(&format!(
        "[UI] src={src} sel={sel_flag} file={file_val} content={content_flag} pane={pane} agent={agent_flag}\n"
    ));

    if ui.sel {
        let sel_clean = normalize_single_line(&ui.sel_text);
        if !sel_clean.is_empty() {
            let truncated: String = sel_clean.chars().take(SEL_MAX_CHARS).collect();
            out.push_str(&format!("[SEL] {truncated}\n"));
        }
    }

    if !history.is_empty() {
        out.push_str("[H]\n");
        for item in history {
            let q = normalize_single_line(&item.query).replace('"', "'");
            let chosen = format_history_ref(choices, &item.chosen_id);
            if let Some(ref wrong) = item.corrected_from {
                let wrong_ref = format_history_ref(choices, wrong);
                out.push_str(&format!(
                    "- \"{q}\" -> {chosen} (corrected from {wrong_ref})\n"
                ));
            } else {
                out.push_str(&format!("- \"{q}\" -> {chosen}\n"));
            }
        }
    }

    out.push_str("[Q]\n");
    out.push_str(user_input.trim());
    out.push_str("\n[OUT]\n");
    Ok(out)
}

/// Converts either a raw `<DECIDE>` prompt, a legacy `intent_router.js` `[UI State]` payload,
/// or a plain user query into the exact `<DECIDE>` prompt.
pub fn resolve_syki_decision_prompt(
    raw_input: &str,
    choices: &[DecisionChoice],
) -> Result<String, String> {
    let trimmed = raw_input.trim_start();
    if trimmed.starts_with("<DECIDE>\n") && raw_input.ends_with("[OUT]\n") {
        return Ok(raw_input.to_string());
    }
    if trimmed.starts_with("<DECIDE>\n") && trimmed.trim_end().ends_with("[OUT]") {
        return Ok(format!("{}\n", raw_input.trim_end()));
    }

    if trimmed.contains("[UI State]") && trimmed.contains("[User Input]") {
        let (ui, history, user_q) = parse_legacy_ui_payload(trimmed);
        return build_syki_decision_prompt(choices, &ui, &history, &user_q);
    }

    build_syki_decision_prompt(choices, &DecisionUiContext::default(), &[], raw_input)
}

fn extract_quoted_field(line: &str, key: &str) -> Option<String> {
    let needle = format!("{key}=\"");
    let start = line.find(&needle)? + needle.len();
    let rest = &line[start..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

fn extract_token_field(line: &str, key: &str) -> Option<String> {
    let needle = format!("{key}=");
    let start = line.find(&needle)? + needle.len();
    let rest = &line[start..];
    let end = rest
        .find(|c: char| c == ',' || c.is_whitespace())
        .unwrap_or(rest.len());
    Some(rest[..end].to_string())
}

fn parse_legacy_ui_payload(raw: &str) -> (DecisionUiContext, Vec<DecisionHistoryItem>, String) {
    let mut ui = DecisionUiContext::default();
    let mut history = Vec::new();
    let mut user_lines = Vec::new();

    #[derive(Copy, Clone, PartialEq, Eq)]
    enum Section {
        None,
        History,
        UserInput,
    }
    let mut sec = Section::None;

    for line in raw.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("[UI State]") {
            sec = Section::None;
            if let Some(v) = extract_token_field(rest, "source") {
                ui.src = normalize_src(&v);
            }
            if let Some(v) = extract_token_field(rest, "hasSelection") {
                ui.sel = v.starts_with("true");
            }
            if let Some(v) = extract_quoted_field(rest, "selectionPreview") {
                ui.sel_text = v;
            }
            if let Some(v) = extract_quoted_field(rest, "activeFile") {
                ui.file = v;
            }
            if let Some(v) = extract_token_field(rest, "hasContent") {
                ui.content = v == "true";
            }
            if let Some(v) = extract_token_field(rest, "rightPane") {
                ui.pane = normalize_pane(&v);
            }
            if let Some(v) = extract_token_field(rest, "agentRunning") {
                ui.agent = v == "true";
            }
            continue;
        }
        if t == "[Recent History]" {
            sec = Section::History;
            continue;
        }
        if t == "[User Input]" {
            sec = Section::UserInput;
            continue;
        }
        match sec {
            Section::History => {
                if let Some(item) = parse_history_line(t) {
                    history.push(item);
                }
            }
            Section::UserInput => user_lines.push(line),
            Section::None => {}
        }
    }

    (ui, history, user_lines.join("\n").trim().to_string())
}

fn parse_history_line(line: &str) -> Option<DecisionHistoryItem> {
    let rest = line.strip_prefix("- \"")?;
    let quote_end = rest.find("\" -> ")?;
    let query = rest[..quote_end].to_string();
    let after = rest[quote_end + 5..].trim();
    if let Some(corr_idx) = after.find(" (corrected from ") {
        let chosen_id = after[..corr_idx].trim().to_string();
        let wrong_part = after[corr_idx + " (corrected from ".len()..]
            .trim_end_matches(')')
            .trim()
            .to_string();
        Some(DecisionHistoryItem {
            query,
            chosen_id,
            corrected_from: Some(wrong_part),
        })
    } else {
        Some(DecisionHistoryItem {
            query,
            chosen_id: after.to_string(),
            corrected_from: None,
        })
    }
}

/// Returns `true` if the choice ID represents a side-effecting action.
pub fn is_side_effect_choice_id(id: &str) -> bool {
    matches!(id.trim(), "send_agent" | "run_cli")
}

const SIDE_EFFECT_SECOND_CHOICE_MIN_PROB: f64 = 0.45;

/// Evaluates `completion_probabilities` with temperature `temp` and enforces the side-effect guard
/// with an allowed-choice mask.
/// Excludes `!allowed[i]` from probability normalization, top selection, and 2nd-choice fallback,
/// and prefers `fallback_id` when the 2nd-best safe choice probability is below `0.45`.
pub fn apply_side_effect_guard_with_mask(
    raw_token: &str,
    probs_by_choice: &[Option<f64>],
    allowed: &[bool],
    choices: &[DecisionChoice],
    fallback_id: &str,
    temp: f64,
    threshold: f64,
) -> (String, String, bool, Option<f64>) {
    let k = choices.len();
    let is_allowed = |i: usize| allowed.get(i).copied().unwrap_or(true);
    let raw_idx = raw_token
        .trim()
        .chars()
        .next()
        .and_then(char_to_choice_index)
        .filter(|&i| i < k && is_allowed(i));

    let safe_temp = if temp.is_finite() && temp > 0.0 {
        temp
    } else {
        DECISION_DEFAULT_SIDE_EFFECT_TEMP
    };
    let mut scaled = vec![f64::NEG_INFINITY; k];
    let mut has_any_prob = false;
    for (i, slot) in scaled.iter_mut().enumerate() {
        if !is_allowed(i) {
            continue;
        }
        if let Some(logp) = probs_by_choice.get(i).copied().flatten() {
            if logp.is_finite() {
                *slot = logp / safe_temp;
                has_any_prob = true;
            }
        }
    }

    if !has_any_prob {
        if let Some(idx) = raw_idx {
            return (
                choices[idx].id.clone(),
                format!("raw_idx={idx}"),
                false,
                None,
            );
        }
        return (
            fallback_id.to_string(),
            "invalid_token_fallback".to_string(),
            false,
            None,
        );
    }

    let max_logit = scaled
        .iter()
        .copied()
        .filter(|v| v.is_finite())
        .fold(f64::NEG_INFINITY, f64::max);
    let mut exps = vec![0.0_f64; k];
    let mut sum = 0.0_f64;
    for i in 0..k {
        if scaled[i].is_finite() {
            let e = (scaled[i] - max_logit).exp();
            exps[i] = e;
            sum += e;
        }
    }
    let probs: Vec<f64> = if sum > 0.0 {
        exps.into_iter().map(|e| e / sum).collect()
    } else {
        vec![0.0; k]
    };

    let top_idx = raw_idx.unwrap_or_else(|| {
        probs
            .iter()
            .enumerate()
            .filter(|(i, _)| is_allowed(*i))
            .max_by(|a, b| a.1.total_cmp(b.1))
            .map(|(i, _)| i)
            .unwrap_or(0)
    });
    let top_id = &choices[top_idx].id;
    let top_prob = probs[top_idx];

    if is_side_effect_choice_id(top_id) && top_prob < threshold {
        let safe_idx = (0..k)
            .filter(|&i| is_allowed(i) && !is_side_effect_choice_id(&choices[i].id))
            .max_by(|&a, &b| probs[a].total_cmp(&probs[b]));

        let safe_id = if let Some(si) = safe_idx {
            if probs[si] >= SIDE_EFFECT_SECOND_CHOICE_MIN_PROB {
                choices[si].id.clone()
            } else if !fallback_id.trim().is_empty() {
                fallback_id.to_string()
            } else if probs[si] > 0.0 {
                choices[si].id.clone()
            } else {
                choices[0].id.clone()
            }
        } else if !fallback_id.trim().is_empty() {
            fallback_id.to_string()
        } else {
            choices[0].id.clone()
        };

        return (
            safe_id.clone(),
            format!(
                "side_effect_guard(raw={top_id}, p={top_prob:.3}<{threshold:.2}, T={safe_temp:.2})->{safe_id}"
            ),
            true,
            Some(top_prob),
        );
    }

    (
        top_id.clone(),
        format!("p={top_prob:.3}, T={safe_temp:.2}"),
        false,
        Some(top_prob),
    )
}

/// Extracts per-choice logprobs from llama.cpp `/completion` `completion_probabilities`.
pub fn extract_choice_logprobs(resp: &Value, num_choices: usize) -> Vec<Option<f64>> {
    let mut out = vec![None; num_choices];
    let Some(first) = resp
        .get("completion_probabilities")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
    else {
        return out;
    };

    // Format A: llama.cpp modern (`top_logprobs`: [{token, logprob}, ...])
    // Format B: llama.cpp legacy (`probs`: [{tok_str, prob}, ...])
    let entries = first
        .get("top_logprobs")
        .and_then(|v| v.as_array())
        .or_else(|| first.get("probs").and_then(|v| v.as_array()));

    if let Some(arr) = entries {
        for item in arr {
            let tok = item
                .get("token")
                .or_else(|| item.get("tok_str"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let trimmed = tok.trim();
            if trimmed.chars().count() != 1 {
                continue;
            }
            let Some(ch) = trimmed.chars().next() else {
                continue;
            };
            let Some(idx) = char_to_choice_index(ch) else {
                continue;
            };
            if idx >= num_choices {
                continue;
            }
            let logp = item.get("logprob").and_then(|v| v.as_f64()).or_else(|| {
                item.get("prob")
                    .and_then(|v| v.as_f64())
                    .map(|p| if p > 0.0 { p.ln() } else { -100.0 })
            });
            if let Some(lp) = logp {
                if out[idx].map(|prev| lp > prev).unwrap_or(true) {
                    out[idx] = Some(lp);
                }
            }
        }
    } else if let Some(tok) = first.get("token").and_then(|v| v.as_str()) {
        if let Some(idx) = tok.trim().chars().next().and_then(char_to_choice_index) {
            if idx < num_choices {
                if let Some(lp) = first.get("logprob").and_then(|v| v.as_f64()) {
                    out[idx] = Some(lp);
                }
            }
        }
    }

    out
}

/// Computes SHA-256 hex digest of a file and verifies against `expected_sha256`.
pub fn verify_file_sha256(path: &Path, expected_sha256: &str) -> Result<String, String> {
    let (actual, _) = verified_sha256_cache()
        .verify_file_sha256(path, expected_sha256, false, || {})
        .map_err(|err| match err {
            FileVerifyError::Stat(e) => format!("failed to stat {}: {e}", path.display()),
            FileVerifyError::Open(e) => format!("failed to open {}: {e}", path.display()),
            FileVerifyError::Read(e) => format!("failed to read {}: {e}", path.display()),
            FileVerifyError::Mismatch { expected, actual } => format!(
                "SHA-256 mismatch for {}: expected {}, got {}",
                path.display(),
                expected,
                actual
            ),
        })?;
    Ok(actual)
}

fn exe_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
}

fn trusted_model_dirs(data_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(ed) = exe_dir() {
        dirs.push(ed.join("decision"));
        dirs.push(ed.join("models"));
    }
    if let Some(dd) = data_dir {
        dirs.push(dd.join("decision"));
        dirs.push(dd.join("models"));
    }
    dirs
}

fn trusted_runtime_dirs(data_dir: Option<&Path>) -> Vec<PathBuf> {
    model_installer::trusted_llama_runtime_dirs(data_dir)
}

fn resolve_in_trusted_dirs(dirs: &[PathBuf], filename: &str) -> Option<PathBuf> {
    for dir in dirs {
        let Ok(canonical_dir) = std::fs::canonicalize(dir) else {
            continue;
        };
        let candidate = canonical_dir.join(filename);
        if !candidate.is_file() {
            continue;
        }
        let Ok(canonical_file) = std::fs::canonicalize(&candidate) else {
            continue;
        };
        if canonical_file.starts_with(&canonical_dir) && canonical_file.is_file() {
            return Some(canonical_file);
        }
    }
    None
}

fn is_in_trusted_dirs(path: &Path, dirs: &[PathBuf]) -> bool {
    let Ok(canonical_path) = std::fs::canonicalize(path) else {
        return false;
    };
    if !canonical_path.is_file() {
        return false;
    }
    dirs.iter().any(|dir| {
        std::fs::canonicalize(dir)
            .map(|canonical_dir| canonical_path.starts_with(&canonical_dir))
            .unwrap_or(false)
    })
}

/// Resolves `DECISION_MODEL_FILE` strictly from trusted app-owned directories
/// (`<exe_dir>/decision`, `<exe_dir>/models`, `<data_dir>/decision`, `<data_dir>/models`).
/// Caller-supplied `explicit` paths and environment overrides are ignored.
pub fn resolve_model_path(data_dir: Option<&Path>, _explicit: Option<&str>) -> Option<PathBuf> {
    resolve_in_trusted_dirs(&trusted_model_dirs(data_dir), DECISION_MODEL_FILE)
}

/// Resolves `DECISION_RUNTIME_FILE` strictly from trusted app-owned directories
/// (`<data_dir>/runtime`, `<exe_dir>/runtime`, and legacy feature folders).
/// Caller-supplied `explicit` paths and environment overrides are ignored.
pub fn resolve_runtime_path(data_dir: Option<&Path>, _explicit: Option<&str>) -> Option<PathBuf> {
    resolve_in_trusted_dirs(&trusted_runtime_dirs(data_dir), DECISION_RUNTIME_FILE)
}

/// Resolves `DECISION_AOT_RUNTIME_FILE` strictly from trusted app-owned directories
/// (`<exe_dir>/decision`, `<exe_dir>/ghost`, `<data_dir>/decision`, `<data_dir>/ghost`).
pub fn resolve_aot_runtime_path(data_dir: Option<&Path>) -> Option<PathBuf> {
    resolve_in_trusted_dirs(&trusted_runtime_dirs(data_dir), DECISION_AOT_RUNTIME_FILE)
}

/// Resolves `DECISION_AOT_WEIGHTS_FILE` strictly from trusted app-owned directories
/// (`<exe_dir>/decision`, `<exe_dir>/models`, `<data_dir>/decision`, `<data_dir>/models`).
pub fn resolve_aot_weights_path(data_dir: Option<&Path>) -> Option<PathBuf> {
    resolve_in_trusted_dirs(&trusted_model_dirs(data_dir), DECISION_AOT_WEIGHTS_FILE)
}

fn parse_decision_backend_spec(raw: Option<&str>, aot_installed: bool) -> DecisionBackend {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("aot") | Some("aot-llm") | Some("aot_sidecar") => DecisionBackend::AotSidecar,
        Some("auto") if aot_installed => DecisionBackend::AotSidecar,
        _ => DecisionBackend::LlamaServer,
    }
}

/// Resolves the active `syki-decision-v2` backend from `SYKI_DECISION_BACKEND`.
/// Defaults to `LlamaServer`; set `SYKI_DECISION_BACKEND=aot` (or `auto`) to enable
/// the `aot-llm` sidecar when installed in trusted app-owned directories.
pub fn resolve_decision_backend(data_dir: Option<&Path>) -> DecisionBackend {
    let aot_installed = resolve_aot_runtime_path(data_dir).is_some()
        && resolve_aot_weights_path(data_dir).is_some();
    let raw = std::env::var("SYKI_DECISION_BACKEND").ok();
    parse_decision_backend_spec(raw.as_deref(), aot_installed)
}

/// Stops the managed `syki-decision` sidecar process if running.
pub fn stop_decision_server() {
    SIDECAR.stop();
}

/// Stops the managed `syki-decision` sidecar process asynchronously without blocking the caller.
pub fn stop_decision_server_async() {
    SIDECAR.stop_async();
}

/// Reaps the managed `syki-decision` sidecar asynchronously on tray hide and detach when no lease is active.
pub fn reap_decision_server_if_idle_async() {
    let _ = SIDECAR.reap_if_idle_async();
}

#[cfg(test)]
pub(crate) fn sidecar_for_test() -> &'static LlamaSidecar {
    &SIDECAR
}

pub fn decision_dir(data_dir: &Path) -> PathBuf {
    if let Some(ed) = exe_dir() {
        let portable = ed.join("decision");
        if portable.join(DECISION_MODEL_FILE).is_file() {
            return portable;
        }
    }
    data_dir.join("decision")
}

/// Returns installation and runtime status for `syki-decision-v1`.
pub fn get_decision_status(data_dir: &Path) -> Value {
    let dir = decision_dir(data_dir);
    let model_installed = resolve_model_path(Some(data_dir), None).is_some();
    let runtime_installed = resolve_runtime_path(Some(data_dir), None).is_some();
    let aot_installed = resolve_aot_runtime_path(Some(data_dir)).is_some()
        && resolve_aot_weights_path(Some(data_dir)).is_some();
    let backend = resolve_decision_backend(Some(data_dir));
    let installed = match backend {
        DecisionBackend::LlamaServer => model_installed && runtime_installed,
        DecisionBackend::AotSidecar => aot_installed,
    };

    let (running, port) = SIDECAR.status();

    json!({
        "id": DECISION_MODEL_ID,
        "version": DECISION_MODEL_VERSION,
        "installed": installed,
        "runtimeInstalled": runtime_installed,
        "modelInstalled": model_installed,
        "backend": backend.as_str(),
        "aotInstalled": aot_installed,
        "aotRuntimeFile": DECISION_AOT_RUNTIME_FILE,
        "aotWeightsFile": DECISION_AOT_WEIGHTS_FILE,
        "installing": INSTALL_STATE.is_in_progress(),
        "running": running,
        "port": port,
        "dir": dir.to_string_lossy(),
        "modelFile": DECISION_MODEL_FILE,
        "modelUrl": DECISION_MODEL_URL,
        "modelSha256": DECISION_MODEL_SHA256,
        "modelSize": DECISION_MODEL_SIZE,
        "runtimeSize": DECISION_RUNTIME_SIZE,
        "totalSize": DECISION_MODEL_SIZE + if runtime_installed { 0 } else { DECISION_RUNTIME_SIZE },
        "presetBaseUrl": DECISION_PRESET_BASE_URL,
        "license": "Apache 2.0",
        "licenseNotice": DECISION_LICENSE_NOTICE,
        "recommended": {
            "threads": DECISION_DEFAULT_THREADS,
            "sideEffectTemp": DECISION_DEFAULT_SIDE_EFFECT_TEMP,
            "sideEffectThreshold": DECISION_DEFAULT_SIDE_EFFECT_THRESHOLD,
        }
    })
}

pub fn cancel_decision_install() {
    INSTALL_STATE.cancel();
}

pub fn remove_decision(data_dir: &Path) -> Result<(), String> {
    stop_decision_server();
    model_installer::remove_managed_model_dir(data_dir, "decision", DECISION_MODEL_FILE)
}

/// Downloads and verifies `syki-decision-v1-IQ3_XXS.gguf` (and `llama-server.exe` if absent).
pub fn install_decision_async(
    data_dir: PathBuf,
    req_id: String,
    sender: Option<EventSender>,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
) {
    let dir = data_dir.join("decision");
    model_installer::spawn_install_with_guard(
        &INSTALL_STATE,
        "decision:install",
        "Already installing syki-decision",
        req_id,
        sender,
        dir,
        task_guard,
        move |ctx| {
            let dir = ctx.dir();
            let need_runtime = resolve_runtime_path(Some(&data_dir), None).is_none();
            let need_model = !dir.join(DECISION_MODEL_FILE).is_file();
            let grand_total = (if need_runtime {
                DECISION_RUNTIME_SIZE
            } else {
                0
            }) + (if need_model { DECISION_MODEL_SIZE } else { 0 });
            let mut base_done = 0u64;

            if need_runtime {
                if !ctx.run_shared_llama_runtime_step(
                    &data_dir,
                    &LlamaRuntimeStep {
                        done: base_done,
                        total: grand_total,
                        error_total: grand_total,
                        use_stream_total: false,
                        label: "llama-server",
                        user_agent: "syki-decision-installer/0.1",
                        error_prefix: "",
                    },
                ) {
                    return;
                }
                base_done += DECISION_RUNTIME_SIZE;
            }

            if need_model {
                let tmp_model = dir.join(format!("{DECISION_MODEL_FILE}.part"));
                let final_model = dir.join(DECISION_MODEL_FILE);
                if !ctx.run_verified_file_step(
                    &VerifiedFileStep {
                        stage: "model",
                        done: base_done,
                        total: grand_total,
                        label: DECISION_MODEL_FILE,
                        url: DECISION_MODEL_URL,
                        expected_sha256: DECISION_MODEL_SHA256,
                        expected_size: DECISION_MODEL_SIZE,
                        user_agent: "syki-decision-installer/0.1",
                        tmp_path: &tmp_model,
                        dest_path: &final_model,
                    },
                    |d, _| {
                        ctx.emit(
                            "model",
                            "progress",
                            base_done + d,
                            grand_total,
                            DECISION_MODEL_FILE,
                        )
                    },
                ) {
                    return;
                }
            }

            ctx.emit("done", "done", grand_total, grand_total, "ready");
        },
    );
}

/// Ensures the managed `syki-decision` `llama-server.exe` is running and returns `/completion` URL.
///
/// Always resolves both model and runtime strictly from trusted app-owned directories
/// and enforces mandatory SHA-256 verification before spawning the sidecar.
pub fn ensure_running_completion_url(
    data_dir: Option<&Path>,
    _model_path_opt: Option<&str>,
    _runtime_path_opt: Option<&str>,
    threads_opt: Option<usize>,
    _verify_sha256: bool,
) -> Result<crate::llama_sidecar::SidecarLease, String> {
    let trusted_dirs = trusted_runtime_dirs(data_dir);
    let threads = threads_opt
        .filter(|&t| t > 0)
        .or_else(|| {
            std::env::var("SYKI_DECISION_THREADS")
                .ok()
                .and_then(|s| s.trim().parse::<usize>().ok())
                .filter(|&t| t > 0)
        })
        .unwrap_or(DECISION_DEFAULT_THREADS);

    match resolve_decision_backend(data_dir) {
        DecisionBackend::AotSidecar => {
            let weights = resolve_aot_weights_path(data_dir)
                .ok_or_else(|| format!("{DECISION_AOT_WEIGHTS_FILE} not found"))?;
            let runtime = resolve_aot_runtime_path(data_dir)
                .ok_or_else(|| format!("{DECISION_AOT_RUNTIME_FILE} not found"))?;

            SIDECAR.ensure_running(weights, |weights, port| {
                if !is_in_trusted_dirs(&runtime, &trusted_dirs) {
                    return Err(format!(
                        "refusing to launch untrusted syki-decision aot runtime: {}",
                        runtime.display()
                    ));
                }

                let mut cmd = Command::new(&runtime);
                cmd.current_dir(runtime.parent().unwrap_or_else(|| Path::new(".")))
                    .arg("--weights")
                    .arg(weights)
                    .arg("--host")
                    .arg("127.0.0.1")
                    .arg("--port")
                    .arg(port.to_string())
                    .arg("--threads")
                    .arg(threads.to_string());
                Ok(cmd)
            })
        }
        DecisionBackend::LlamaServer => {
            let model = resolve_model_path(data_dir, None)
                .ok_or_else(|| format!("{DECISION_MODEL_FILE} not found"))?;
            let runtime = resolve_runtime_path(data_dir, None)
                .ok_or_else(|| format!("{DECISION_RUNTIME_FILE} not found"))?;

            SIDECAR.ensure_running(model, |model, port| {
                verify_file_sha256(model, DECISION_MODEL_SHA256)?;

                if !is_in_trusted_dirs(&runtime, &trusted_dirs) {
                    return Err(format!(
                        "refusing to launch untrusted syki-decision runtime: {}",
                        runtime.display()
                    ));
                }

                Ok(build_llama_server_command(
                    &runtime,
                    model,
                    port,
                    &LlamaServerCommandOptions {
                        threads,
                        ctx_size: 2048,
                        parallel: Some(1),
                        skip_chat_parsing: false,
                        alias: None,
                    },
                ))
            })
        }
    }
}

fn resolve_completion_endpoint(
    cfg: &LlmConfig,
    decision_cfg: &DecisionConfig,
    data_dir: Option<&Path>,
) -> Result<(String, Option<crate::llama_sidecar::SidecarLease>), String> {
    let base = cfg.base_url.trim().trim_end_matches('/');
    if base.starts_with("http://") || base.starts_with("https://") {
        if base.ends_with("/completion") {
            return Ok((base.to_string(), None));
        }
        return Ok((format!("{base}/completion"), None));
    }
    let lease = ensure_running_completion_url(data_dir, None, None, decision_cfg.threads, true)?;
    let url = lease.url().to_string();
    Ok((url, Some(lease)))
}

fn shared_http_agent() -> &'static crate::http_client::HttpClient {
    static AGENT: OnceLock<crate::http_client::HttpClient> = OnceLock::new();
    AGENT.get_or_init(|| {
        crate::http_client::HttpClient::builder()
            .timeout_connect(Duration::from_millis(2000))
            .timeout_read(Duration::from_secs(30))
            .timeout_write(Duration::from_secs(5))
            .build()
    })
}

/// Executes a synchronous `syki-decision-v1` routing query via raw `POST /completion`.
#[allow(clippy::too_many_arguments)]
pub fn query_syki_decision_sync(
    req_id: &str,
    raw_prompt: &str,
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

    let prompt = match resolve_syki_decision_prompt(raw_prompt, choices) {
        Ok(p) => p,
        Err(e) => return DecisionResult::fallback(req_id, fallback, e),
    };

    let allowed = extract_allowed_choice_mask(&prompt, choices);
    let grammar = match build_dynamic_grammar_with_mask(&allowed) {
        Ok(g) => g,
        Err(e) => return DecisionResult::fallback(req_id, fallback, e),
    };

    let (endpoint, _decision_lease) = match resolve_completion_endpoint(cfg, decision_cfg, data_dir)
    {
        Ok(u) => u,
        Err(e) => return DecisionResult::fallback(req_id, fallback, e),
    };

    let body = json!({
        "prompt": prompt,
        "n_predict": 1,
        "temperature": 0.0,
        "n_probs": 16,
        "cache_prompt": true,
        "grammar": grammar,
    });

    let agent = shared_http_agent();
    let resp = match agent
        .post(&endpoint)
        .timeout(timeout)
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
    {
        Ok(r) => r,
        Err(e) => return DecisionResult::from_std_error(req_id, fallback, &e),
    };

    if is_cancelled(cancel_flag) {
        return DecisionResult::cancelled(req_id, fallback);
    }

    let raw_str = match resp.into_string() {
        Ok(s) => s,
        Err(e) => {
            return DecisionResult::fallback(
                req_id,
                fallback,
                format!("read completion error: {e}"),
            );
        }
    };

    let val: Value = match serde_json::from_str(&raw_str) {
        Ok(v) => v,
        Err(e) => {
            return DecisionResult::fallback(
                req_id,
                fallback,
                format!("parse completion error: {e}"),
            );
        }
    };

    let content = val
        .get("content")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let logprobs = extract_choice_logprobs(&val, choices.len());
    let temp = decision_cfg
        .side_effect_temp
        .unwrap_or(DECISION_DEFAULT_SIDE_EFFECT_TEMP);
    let threshold = decision_cfg
        .side_effect_threshold
        .unwrap_or(DECISION_DEFAULT_SIDE_EFFECT_THRESHOLD);

    let (choice_id, note, guarded, top_prob) = apply_side_effect_guard_with_mask(
        content, &logprobs, &allowed, choices, fallback, temp, threshold,
    );

    DecisionResult {
        req_id: req_id.to_string(),
        choice_id,
        reason: Some(note),
        by: if guarded {
            "guard".to_string()
        } else {
            "model".to_string()
        },
        ok: true,
        top_prob,
    }
}

#[cfg(test)]
pub(crate) fn decision_sidecar_test_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_http::{MockHttpResponse, MockHttpServer};

    #[test]
    fn dynamic_grammar_supports_1_to_16_choices() {
        assert_eq!(build_dynamic_grammar(1).unwrap(), "root ::= [0-0]");
        assert_eq!(build_dynamic_grammar(8).unwrap(), "root ::= [0-7]");
        assert_eq!(build_dynamic_grammar(10).unwrap(), "root ::= [0-9]");
        assert_eq!(build_dynamic_grammar(11).unwrap(), "root ::= [0-9A-A]");
        assert_eq!(build_dynamic_grammar(12).unwrap(), "root ::= [0-9A-B]");
        assert_eq!(build_dynamic_grammar(16).unwrap(), "root ::= [0-9A-F]");
        assert!(build_dynamic_grammar(0).is_err());
        assert!(build_dynamic_grammar(17).is_err());
    }

    #[test]
    fn prompt_builder_matches_training_spec_and_truncates_sel_to_90_chars() {
        let choices = standard_syki_choices();
        let long_sel = "あ".repeat(120);
        let ui = DecisionUiContext {
            src: "voice".to_string(),
            sel: true,
            file: "scripts/deploy.sh".to_string(),
            content: true,
            pane: "preview".to_string(),
            agent: true,
            sel_text: long_sel,
        };
        let history = vec![DecisionHistoryItem {
            query: "ビジュアルにして".to_string(),
            chosen_id: "infographic".to_string(),
            corrected_from: Some("diagram".to_string()),
        }];

        let prompt = build_syki_decision_prompt(
            &choices,
            &ui,
            &history,
            "次の比較表も同じようにビジュアルにして",
        )
        .unwrap();

        assert!(prompt.starts_with("<DECIDE>\n[CHOICES]\n0: ask_ai - "));
        assert!(prompt.contains(
            "[UI] src=voice sel=1 file=scripts/deploy.sh content=1 pane=preview agent=1\n"
        ));
        let sel_line = prompt
            .lines()
            .find(|l| l.starts_with("[SEL] "))
            .expect("missing [SEL]");
        assert_eq!(sel_line.strip_prefix("[SEL] ").unwrap().chars().count(), 90);
        assert!(prompt.contains("[H]\n- \"ビジュアルにして\" -> 7 (corrected from 2)\n"));
        assert!(prompt.ends_with("[Q]\n次の比較表も同じようにビジュアルにして\n[OUT]\n"));
    }

    #[test]
    fn prompt_builder_omits_sel_and_history_when_absent() {
        let choices = standard_syki_choices();
        let ui = DecisionUiContext {
            src: "palette".to_string(),
            sel: false,
            file: "notes/daily.md".to_string(),
            content: false,
            pane: "none".to_string(),
            agent: false,
            sel_text: "should be omitted when sel=0".to_string(),
        };
        let prompt = build_syki_decision_prompt(&choices, &ui, &[], "テスト質問").unwrap();
        assert!(!prompt.contains("[SEL]"));
        assert!(!prompt.contains("[H]"));
        assert!(prompt.ends_with("[OUT]\n"));
    }

    #[test]
    fn side_effect_guard_blocks_low_confidence_side_effect_and_allows_high_confidence() {
        let choices = standard_syki_choices();
        let allowed = vec![true; choices.len()];
        // Case 1: index 6 (run_cli) is top-1 with logprob -0.5, index 0 (ask_ai) has -0.8
        // With T=1.5: exp(-0.5/1.5)=0.7165, exp(-0.8/1.5)=0.5866 -> p(6) ~ 0.55 < 0.85 -> fallback to ask_ai
        let mut probs = vec![Some(-10.0); 8];
        probs[0] = Some(-0.8);
        probs[6] = Some(-0.5);
        let (chosen, reason, guarded, _) =
            apply_side_effect_guard_with_mask("6", &probs, &allowed, &choices, "ask_ai", 1.5, 0.85);
        assert!(guarded, "expected guard to trigger: {reason}");
        assert_eq!(chosen, "ask_ai");

        // Case 2: index 5 (send_agent) is very confident (-0.01 vs -8.0) -> p ~ 0.995 >= 0.85 -> allowed
        let mut high_probs = vec![Some(-10.0); 8];
        high_probs[0] = Some(-8.0);
        high_probs[5] = Some(-0.01);
        let (chosen2, _reason2, guarded2, _) = apply_side_effect_guard_with_mask(
            "5",
            &high_probs,
            &allowed,
            &choices,
            "ask_ai",
            1.5,
            0.85,
        );
        assert!(!guarded2);
        assert_eq!(chosen2, "send_agent");
    }

    #[test]
    fn legacy_payload_resolves_into_decide_prompt() {
        let choices = standard_syki_choices();
        let legacy = "[UI State] source=bar_text, hasSelection=true(12ch), selectionPreview=\"hello world\", activeFile=\"a.md\", hasContent=true, rightPane=chat, agentRunning=false\n\n[Recent History]\n- \"図にして\" -> 7 (corrected from 2)\n\n[User Input]\n要約して";
        let prompt = resolve_syki_decision_prompt(legacy, &choices).unwrap();
        assert!(prompt.contains("[UI] src=input sel=1 file=a.md content=1 pane=chat agent=0\n"));
        assert!(prompt.contains("[SEL] hello world\n"));
        assert!(prompt.contains("[H]\n- \"図にして\" -> 7 (corrected from 2)\n"));
        assert!(prompt.ends_with("[Q]\n要約して\n[OUT]\n"));
    }

    #[test]
    fn query_syki_decision_sync_sends_raw_completion_and_guards_side_effects() {
        let resp1 = json!({
            "content": "6",
            "completion_probabilities": [{
                "token": "6",
                "top_logprobs": [
                    {"token": "6", "logprob": -0.5},
                    {"token": "0", "logprob": -0.7}
                ]
            }]
        })
        .to_string();
        let resp2 = json!({
            "content": "B",
            "completion_probabilities": [{
                "token": "B",
                "top_logprobs": [
                    {"token": "B", "logprob": -0.05},
                    {"token": "0", "logprob": -4.0}
                ]
            }]
        })
        .to_string();
        let server = MockHttpServer::scripted(vec![
            MockHttpResponse::json("200 OK", resp1),
            MockHttpResponse::json("200 OK", resp2),
        ]);

        let cfg = LlmConfig {
            provider: "syki-decision".to_string(),
            base_url: server.base_url().to_string(),
            model: "syki-decision-v1".to_string(),
            ..Default::default()
        };
        let dcfg = DecisionConfig::default();

        // 1) 8 choices: low-confidence run_cli (6) is guarded -> ask_ai (0)
        let choices8 = standard_syki_choices();
        let res1 = query_syki_decision_sync(
            "r1",
            "rm -rf の危険性を教えて",
            &choices8,
            "ask_ai",
            &cfg,
            &dcfg,
            Duration::from_secs(5),
            None,
            None,
        );
        assert!(res1.ok);
        assert_eq!(res1.choice_id, "ask_ai");
        assert_eq!(res1.by, "guard");

        // 2) 12 choices: dynamic grammar [0-9A-B], selects choice 11 ("B")
        let choices12: Vec<DecisionChoice> = (0..12)
            .map(|i| DecisionChoice {
                id: format!("opt_{i}"),
                description: format!("Option {i}"),
            })
            .collect();
        let res2 = query_syki_decision_sync(
            "r2",
            "select option 11",
            &choices12,
            "opt_0",
            &cfg,
            &dcfg,
            Duration::from_secs(5),
            None,
            None,
        );
        assert!(res2.ok);
        assert_eq!(res2.choice_id, "opt_11");
        assert_eq!(res2.by, "model");

        let captured = server.finish();
        assert_eq!(captured.len(), 2);
        for (idx, req) in captured.iter().enumerate() {
            assert!(req.request_line().starts_with("POST /completion "));
            let req_json: Value = serde_json::from_str(req.body()).unwrap();
            assert_eq!(req_json["n_predict"], 1);
            assert_eq!(req_json["temperature"], 0.0);
            assert_eq!(req_json["n_probs"], 16);
            assert_eq!(req_json["cache_prompt"], true);
            assert!(req_json["prompt"].as_str().unwrap().ends_with("[OUT]\n"));
            if idx == 0 {
                assert_eq!(req_json["grammar"], "root ::= [023456]");
            } else {
                assert_eq!(req_json["grammar"], "root ::= [0-9A-B]");
            }
        }
    }

    #[test]
    fn manifest_constants_and_status_lifecycle_in_temp_dir() {
        let _dec_guard = decision_sidecar_test_lock();
        assert_eq!(DECISION_MODEL_SHA256.len(), 64);
        assert!(DECISION_MODEL_URL.starts_with("https://huggingface.co/youshinh/syki-decision/"));

        let tmp_dir = std::env::temp_dir().join(format!("syki_dec_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp_dir);
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let st = get_decision_status(&tmp_dir);
        assert_eq!(st["id"], "syki-decision-v2");
        assert_eq!(st["installed"], false);
        assert_eq!(st["modelSize"], DECISION_MODEL_SIZE);
        assert_eq!(st["license"], "Apache 2.0");
        assert_eq!(st["recommended"]["threads"], 6);

        let ddir = tmp_dir.join("decision");
        std::fs::create_dir_all(&ddir).unwrap();
        std::fs::write(ddir.join(DECISION_RUNTIME_FILE), b"dummy").unwrap();
        std::fs::write(ddir.join(DECISION_MODEL_FILE), b"dummy").unwrap();
        let st2 = get_decision_status(&tmp_dir);
        assert_eq!(st2["installed"], true);

        remove_decision(&tmp_dir).unwrap();
        assert!(!ddir.exists());
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn verify_file_sha256_caches_invalidates_on_mtime_and_evicts_on_mismatch() {
        use sha2::Digest;

        let tmp_dir = std::env::temp_dir().join(format!(
            "syki-decision-sha-cache-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let file_path = tmp_dir.join("model.gguf");
        let original = b"decision-model-bytes-0123456789";
        let expected = format!("{:x}", sha2::Sha256::digest(original));
        std::fs::write(&file_path, original).unwrap();

        // 1. Initial verify populates cache
        assert_eq!(verify_file_sha256(&file_path, &expected).unwrap(), expected);
        assert!(verified_sha256_cache()
            .lock()
            .unwrap()
            .contains_key(&file_path));

        // 2. Warm verify succeeds from cache
        assert_eq!(verify_file_sha256(&file_path, &expected).unwrap(), expected);

        // 3. Same-size tamper with updated mtime invalidates cache, returns mismatch format, and evicts entry
        let mut tampered = original.to_vec();
        tampered[0] ^= 0xFF;
        std::fs::write(&file_path, &tampered).unwrap();
        let cur_mtime = std::fs::metadata(&file_path).unwrap().modified().unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&file_path)
            .unwrap()
            .set_modified(cur_mtime + Duration::from_secs(10))
            .unwrap();

        let err = verify_file_sha256(&file_path, &expected).unwrap_err();
        assert!(err.starts_with("SHA-256 mismatch for "), "got: {err}");
        assert!(
            err.contains(&format!("expected {expected}, got ")),
            "got: {err}"
        );
        assert!(
            !verified_sha256_cache()
                .lock()
                .unwrap()
                .contains_key(&file_path),
            "mismatch must evict cached entry"
        );

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn gbnf_mask_and_side_effect_guard_exclude_masked_choices_and_prefer_fallback() {
        let choices = standard_syki_choices();
        let ui_no_sel = DecisionUiContext {
            sel: false,
            content: true,
            ..Default::default()
        };
        let prompt = build_syki_decision_prompt(&choices, &ui_no_sel, &[], "test").unwrap();
        let allowed = extract_allowed_choice_mask(&prompt, &choices);
        assert!(!allowed[1], "edit_note must be masked when sel=0");
        assert!(allowed[7], "infographic remains allowed when content=1");
        assert_eq!(
            build_dynamic_grammar_with_mask(&allowed).unwrap(),
            "root ::= [0234567]"
        );

        // Even if llama.cpp returns pre-grammar logprobs favoring masked index 1 (edit_note)
        // and low-confidence index 6 (run_cli), mask + 0.45 2nd-choice threshold land on ask_ai.
        let mut probs = vec![Some(-10.0); 8];
        probs[1] = Some(-0.01); // masked edit_note
        probs[3] = Some(-1.4); // search_semantic (2nd-best < 0.45)
        probs[6] = Some(-0.5); // run_cli (< 0.75)
        let (chosen, reason, guarded, top_prob) =
            apply_side_effect_guard_with_mask("6", &probs, &allowed, &choices, "ask_ai", 1.5, 0.75);
        assert!(guarded, "expected guard to trigger: {reason}");
        assert_eq!(chosen, "ask_ai");
        assert!(top_prob.is_some());
    }

    #[test]
    fn resolve_runtime_and_model_path_ignore_untrusted_explicit_paths() {
        let base =
            std::env::temp_dir().join(format!("syki_dec_trusted_dirs_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let data_dir = base.join("data");
        let untrusted_dir = base.join("untrusted");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::create_dir_all(&untrusted_dir).unwrap();

        let untrusted_runtime = untrusted_dir.join(DECISION_RUNTIME_FILE);
        let untrusted_model = untrusted_dir.join(DECISION_MODEL_FILE);
        std::fs::write(&untrusted_runtime, b"untrusted-runtime").unwrap();
        std::fs::write(&untrusted_model, b"untrusted-model").unwrap();

        // Untrusted explicit paths must be ignored when trusted dirs are empty.
        assert_eq!(
            resolve_runtime_path(Some(&data_dir), untrusted_runtime.to_str()),
            None
        );
        assert_eq!(
            resolve_model_path(Some(&data_dir), untrusted_model.to_str()),
            None
        );

        // Placing files inside trusted app-owned subdirs resolves their canonical paths.
        let trusted_decision = data_dir.join("decision");
        std::fs::create_dir_all(&trusted_decision).unwrap();
        let trusted_runtime = trusted_decision.join(DECISION_RUNTIME_FILE);
        let trusted_model = trusted_decision.join(DECISION_MODEL_FILE);
        std::fs::write(&trusted_runtime, b"trusted-runtime").unwrap();
        std::fs::write(&trusted_model, b"trusted-model").unwrap();

        assert_eq!(
            resolve_runtime_path(Some(&data_dir), untrusted_runtime.to_str()),
            Some(std::fs::canonicalize(&trusted_runtime).unwrap())
        );
        assert_eq!(
            resolve_model_path(Some(&data_dir), untrusted_model.to_str()),
            Some(std::fs::canonicalize(&trusted_model).unwrap())
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn resolve_paths_reject_symlink_escape_outside_trusted_dir() {
        use std::os::unix::fs::symlink;

        let base =
            std::env::temp_dir().join(format!("syki_dec_symlink_escape_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let data_dir = base.join("data");
        let trusted_decision = data_dir.join("decision");
        let outside_dir = base.join("outside");
        std::fs::create_dir_all(&trusted_decision).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        let outside_runtime = outside_dir.join("evil-bin");
        let outside_model = outside_dir.join("evil-model.gguf");
        std::fs::write(&outside_runtime, b"evil").unwrap();
        std::fs::write(&outside_model, b"evil").unwrap();

        symlink(
            &outside_runtime,
            trusted_decision.join(DECISION_RUNTIME_FILE),
        )
        .unwrap();
        symlink(&outside_model, trusted_decision.join(DECISION_MODEL_FILE)).unwrap();

        assert_eq!(resolve_runtime_path(Some(&data_dir), None), None);
        assert_eq!(resolve_model_path(Some(&data_dir), None), None);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn query_syki_decision_sync_never_spawns_untrusted_runtime_even_when_verify_sha256_false() {
        let base = std::env::temp_dir().join(format!("syki_dec_no_spawn_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let trusted_data_dir = base.join("trusted_data");
        let untrusted_dir = base.join("untrusted");
        std::fs::create_dir_all(&trusted_data_dir).unwrap();
        std::fs::create_dir_all(&untrusted_dir).unwrap();

        let marker_ran = untrusted_dir.join("marker.ran");
        let dummy_model = untrusted_dir.join("dummy.gguf");
        std::fs::write(&dummy_model, b"not-a-real-model").unwrap();

        #[cfg(windows)]
        let marker_bin = {
            let p = untrusted_dir.join("marker.cmd");
            std::fs::write(
                &p,
                format!("@echo executed > \"{}\"\r\n", marker_ran.display()),
            )
            .unwrap();
            p
        };

        #[cfg(not(windows))]
        let marker_bin = {
            use std::os::unix::fs::PermissionsExt;
            let p = untrusted_dir.join("marker.sh");
            std::fs::write(
                &p,
                format!("#!/bin/sh\necho executed > \"{}\"\n", marker_ran.display()),
            )
            .unwrap();
            let mut perms = std::fs::metadata(&p).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&p, perms).unwrap();
            p
        };

        let resolved = resolve_runtime_path(Some(&trusted_data_dir), marker_bin.to_str());
        assert_eq!(
            resolved, None,
            "resolve_runtime_path must return None for executables outside trusted dirs"
        );

        let cfg = LlmConfig {
            provider: "syki-decision".to_string(),
            base_url: DECISION_PRESET_BASE_URL.to_string(),
            model: DECISION_MODEL_ID.to_string(),
            ..Default::default()
        };
        let decision_cfg = DecisionConfig {
            provider: "syki-decision".to_string(),
            model_path: Some(dummy_model.to_string_lossy().to_string()),
            runtime_path: Some(marker_bin.to_string_lossy().to_string()),
            verify_sha256: Some(false),
            ..Default::default()
        };
        let choices = vec![
            DecisionChoice {
                id: "a".to_string(),
                description: "Choice A".to_string(),
            },
            DecisionChoice {
                id: "b".to_string(),
                description: "Choice B".to_string(),
            },
        ];

        let res = query_syki_decision_sync(
            "verify-1",
            "classify this",
            &choices,
            "a",
            &cfg,
            &decision_cfg,
            Duration::from_secs(2),
            None,
            Some(&trusted_data_dir),
        );
        assert!(!res.ok, "untrusted runtime must fail safely to fallback");
        assert_eq!(res.choice_id, "a");
        assert!(
            !marker_ran.exists(),
            "untrusted marker binary must never be executed"
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn ensure_running_completion_url_always_enforces_sha256() {
        let _dec_guard = decision_sidecar_test_lock();
        let base =
            std::env::temp_dir().join(format!("syki_dec_sha256_enforced_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let ddir = base.join("decision");
        std::fs::create_dir_all(&ddir).unwrap();

        std::fs::write(ddir.join(DECISION_MODEL_FILE), b"tampered-model-bytes").unwrap();
        std::fs::write(ddir.join(DECISION_RUNTIME_FILE), b"stub-runtime").unwrap();

        let err = ensure_running_completion_url(Some(&base), None, None, None, false)
            .expect_err("expected SHA-256 verification error even when verify_sha256 is false");
        assert!(
            err.contains("SHA-256 mismatch"),
            "expected SHA-256 mismatch error, got: {err}"
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn query_syki_decision_sync_pre_request_cancellation_returns_cancelled() {
        let flag = AtomicBool::new(true);
        let cfg = LlmConfig {
            provider: "syki-decision".to_string(),
            base_url: "http://127.0.0.1:1".to_string(),
            model: DECISION_MODEL_ID.to_string(),
            ..Default::default()
        };
        let choices = vec![
            DecisionChoice {
                id: "a".to_string(),
                description: "Choice A".to_string(),
            },
            DecisionChoice {
                id: "b".to_string(),
                description: "Choice B".to_string(),
            },
        ];

        let res = query_syki_decision_sync(
            "dec-pre-cancel",
            "classify this",
            &choices,
            "a",
            &cfg,
            &DecisionConfig::default(),
            Duration::from_secs(2),
            Some(&flag),
            None,
        );
        assert_eq!(res.req_id, "dec-pre-cancel");
        assert_eq!(res.choice_id, "a");
        assert_eq!(res.by, "cancelled");
        assert_eq!(res.reason.as_deref(), Some("cancelled before request"));
        assert!(!res.ok);
        assert_eq!(res.top_prob, None);
    }

    #[test]
    fn query_syki_decision_sync_post_request_cancellation_returns_cancelled() {
        use std::sync::atomic::Ordering;
        use std::sync::Arc;

        let cancel_flag = Arc::new(AtomicBool::new(false));
        let server_flag = Arc::clone(&cancel_flag);
        let server = MockHttpServer::with_handler(1, move |_idx, _req| {
            server_flag.store(true, Ordering::SeqCst);
            MockHttpResponse::json("200 OK", r#"{"content":"0"}"#)
        });

        let cfg = LlmConfig {
            provider: "syki-decision".to_string(),
            base_url: server.base_url().to_string(),
            model: DECISION_MODEL_ID.to_string(),
            ..Default::default()
        };
        let choices = vec![
            DecisionChoice {
                id: "a".to_string(),
                description: "Choice A".to_string(),
            },
            DecisionChoice {
                id: "b".to_string(),
                description: "Choice B".to_string(),
            },
        ];

        let res = query_syki_decision_sync(
            "dec-post-cancel",
            "classify this",
            &choices,
            "b",
            &cfg,
            &DecisionConfig::default(),
            Duration::from_secs(2),
            Some(cancel_flag.as_ref()),
            None,
        );
        let captured = server.finish();
        assert_eq!(captured.len(), 1);
        assert_eq!(res.req_id, "dec-post-cancel");
        assert_eq!(res.choice_id, "b");
        assert_eq!(res.by, "cancelled");
        assert_eq!(res.reason.as_deref(), Some("cancelled"));
        assert!(!res.ok);
        assert_eq!(res.top_prob, None);
    }

    #[test]
    fn query_syki_decision_sync_timeout_returns_timeout_by() {
        let server = MockHttpServer::one_shot(
            MockHttpResponse::json("200 OK", r#"{"content":"0"}"#)
                .with_delay(Duration::from_secs(3)),
        );

        let cfg = LlmConfig {
            provider: "syki-decision".to_string(),
            base_url: server.base_url().to_string(),
            model: DECISION_MODEL_ID.to_string(),
            ..Default::default()
        };
        let choices = vec![
            DecisionChoice {
                id: "a".to_string(),
                description: "Choice A".to_string(),
            },
            DecisionChoice {
                id: "b".to_string(),
                description: "Choice B".to_string(),
            },
        ];

        let res = query_syki_decision_sync(
            "dec-timeout",
            "classify this",
            &choices,
            "a",
            &cfg,
            &DecisionConfig::default(),
            Duration::from_millis(120),
            None,
            None,
        );
        drop(server);
        assert_eq!(res.req_id, "dec-timeout");
        assert_eq!(res.choice_id, "a");
        assert_eq!(res.by, "timeout");
        assert!(!res.ok);
        assert_eq!(res.top_prob, None);
    }

    #[test]
    fn decision_backend_spec_defaults_and_switches() {
        assert_eq!(
            parse_decision_backend_spec(None, false),
            DecisionBackend::LlamaServer
        );
        assert_eq!(
            parse_decision_backend_spec(None, true),
            DecisionBackend::LlamaServer
        );
        assert_eq!(
            parse_decision_backend_spec(Some("llama"), true),
            DecisionBackend::LlamaServer
        );
        assert_eq!(
            parse_decision_backend_spec(Some("aot"), false),
            DecisionBackend::AotSidecar
        );
        assert_eq!(
            parse_decision_backend_spec(Some("AOT-LLM"), false),
            DecisionBackend::AotSidecar
        );
        assert_eq!(
            parse_decision_backend_spec(Some("auto"), false),
            DecisionBackend::LlamaServer
        );
        assert_eq!(
            parse_decision_backend_spec(Some("auto"), true),
            DecisionBackend::AotSidecar
        );
    }

    #[test]
    fn resolve_aot_paths_confine_to_trusted_dirs() {
        let tmp_dir = std::env::temp_dir().join(format!(
            "syki_dec_aot_paths_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&tmp_dir);
        let decision_subdir = tmp_dir.join("decision");
        std::fs::create_dir_all(&decision_subdir).expect("mkdir decision");

        assert!(resolve_aot_runtime_path(Some(&tmp_dir)).is_none());
        assert!(resolve_aot_weights_path(Some(&tmp_dir)).is_none());

        let rt_file = decision_subdir.join(DECISION_AOT_RUNTIME_FILE);
        let wt_file = decision_subdir.join(DECISION_AOT_WEIGHTS_FILE);
        std::fs::write(&rt_file, b"stub").expect("write runtime");
        std::fs::write(&wt_file, b"weights").expect("write weights");

        let resolved_rt = resolve_aot_runtime_path(Some(&tmp_dir));
        let resolved_wt = resolve_aot_weights_path(Some(&tmp_dir));
        assert!(resolved_rt.is_some());
        assert!(resolved_wt.is_some());
        assert_eq!(
            resolved_rt.unwrap().file_name().and_then(|n| n.to_str()),
            Some(DECISION_AOT_RUNTIME_FILE)
        );
        assert_eq!(
            resolved_wt.unwrap().file_name().and_then(|n| n.to_str()),
            Some(DECISION_AOT_WEIGHTS_FILE)
        );
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn is_syki_decision_target_matches_versioned_decision_models() {
        assert!(is_syki_decision_target("", "", DECISION_MODEL_ID));
        assert!(is_syki_decision_target("", "", "syki-decision"));
        assert!(is_syki_decision_target("", "", "syki-decision-v1"));
        assert!(is_syki_decision_target("", "", "syki-decision-v2"));
        assert!(is_syki_decision_target("", "", "syki-decision-v3"));
        assert!(is_syki_decision_target("syki-decision", "", ""));
        assert!(is_syki_decision_target("syki-decision-v2", "", ""));
        assert!(is_syki_decision_target("", "syki-decision://local", ""));
        assert!(!is_syki_decision_target(
            "openai",
            "https://api.openai.com/v1",
            "gpt-4o-mini"
        ));
        assert!(!is_syki_decision_target("", "", "syki-decision2"));
    }
}
