//! Policy 2 (pure cascade) 2B -> 4B router using existing WinHTTP client (`http_client`).
//!
//! Design decisions:
//! - Default `CascadeConfig::enabled` is `false` (non-destructive single-model passthrough).
//! - Maximum escalation count is strictly 1: on failure, the original prompt is sent verbatim
//!   to `strong_endpoint` (no 2B draft or violation hints attached).
//! - Streaming UX split:
//!   - `constraints` non-empty: buffer 2B output in memory -> verify -> emit once if PASS,
//!     or stream raw 4B immediately if FAIL (zero screen rewrite).
//!   - `constraints` empty: stream 2B output directly for low TTFT; escalate to 4B only if
//!     the always-on degeneration gate triggers during or at completion of generation.
//! - Both-FAIL selection rule:
//!   - 4B Pass -> adopt 4B
//!   - 2B & 4B both ConstraintFail (neither degenerated) -> adopt 4B
//!   - 4B Degenerated & 2B non-degenerated -> fall back to 2B
//!   - Both Degenerated -> adopt 4B

use std::io::{BufRead, BufReader};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use syki_core::constraint_verify::{
    check_degeneration, verify_output, Constraint, DegenerationFlag,
};

use crate::http_client::HttpClient;

/// Which model tier produced the final output.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ModelTier {
    Fast2B,
    Strong4B,
}

/// Reason why the router escalated from `Fast2B` to `Strong4B`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EscalateReason {
    ConstraintFail,
    Degenerated,
}

/// Configuration for the 2B -> 4B cascade router.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CascadeConfig {
    /// OpenAI-compatible chat completions endpoint for `syki-lite-v8-mini` (2B).
    pub fast_endpoint: String,
    /// OpenAI-compatible chat completions endpoint for `syki-lite-v8.2` (4B).
    pub strong_endpoint: String,
    /// When `false`, requests go straight to `fast_endpoint` with no cascade overhead.
    pub enabled: bool,
}

/// Outcome returned by [`execute_cascade`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CascadeResult {
    pub text: String,
    pub model_used: ModelTier,
    pub escalated_reason: Option<EscalateReason>,
    pub latency_ms: u64,
}

/// Streaming UI events emitted during cascade execution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CascadeEvent<'a> {
    /// Incremental token/chunk from the active model stream.
    Delta(&'a str),
    /// Buffered completion passed verification (constraints non-empty, 2B path).
    EmitComplete(&'a str),
    /// Signals UI to discard prior streamed 2B output before streaming the 4B replacement.
    ReplaceWithStrong,
}

/// Minimal backend seam so cascade logic is unit-testable without live servers.
pub trait CascadeBackend {
    /// Calls `endpoint` with the raw user `prompt`, invoking `on_chunk` for each streamed text delta.
    /// Returns the full concatenated assistant text.
    fn call_stream(
        &self,
        endpoint: &str,
        prompt: &str,
        max_tokens: usize,
        on_chunk: &mut dyn FnMut(&str),
    ) -> Result<String, String>;
}

/// Production backend using `syki-win`'s existing WinHTTP client (`http_client::HttpClient`).
pub struct HttpCascadeBackend {
    client: HttpClient,
    strong_endpoint: Option<String>,
    strong_is_small: bool,
    system_prompt: Option<String>,
}

impl HttpCascadeBackend {
    pub fn new(timeout: Duration) -> Self {
        let client = HttpClient::builder()
            .timeout_connect(Duration::from_secs(10))
            .timeout_read(timeout)
            .timeout_write(Duration::from_secs(15))
            .build();
        Self {
            client,
            strong_endpoint: None,
            strong_is_small: false,
            system_prompt: None,
        }
    }

    pub fn with_strong_small(mut self, strong_endpoint: String, is_small: bool) -> Self {
        self.strong_endpoint = Some(strong_endpoint);
        self.strong_is_small = is_small;
        self
    }

    pub fn with_system_prompt(mut self, system_prompt: String) -> Self {
        let trimmed = system_prompt.trim();
        self.system_prompt = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        };
        self
    }
}

impl CascadeBackend for HttpCascadeBackend {
    fn call_stream(
        &self,
        endpoint: &str,
        prompt: &str,
        max_tokens: usize,
        on_chunk: &mut dyn FnMut(&str),
    ) -> Result<String, String> {
        let is_small_call =
            self.strong_is_small && self.strong_endpoint.as_deref() == Some(endpoint);
        let chat_template_kwargs = if is_small_call {
            serde_json::json!({"reasoning_effort": "low"})
        } else {
            serde_json::json!({"enable_thinking": false})
        };
        let mut messages = Vec::with_capacity(2);
        if let Some(sys) = self.system_prompt.as_deref() {
            messages.push(serde_json::json!({"role": "system", "content": sys}));
        }
        messages.push(serde_json::json!({"role": "user", "content": prompt}));
        let mut body = serde_json::json!({
            "model": "eval",
            "messages": messages,
            "temperature": 0.0,
            "max_tokens": max_tokens,
            "stream": true,
            "chat_template_kwargs": chat_template_kwargs,
        });
        if is_small_call {
            body["repeat_penalty"] = serde_json::json!(1.0);
        }
        let resp = self
            .client
            .post(endpoint)
            .set("Content-Type", "application/json")
            .send_string(&body.to_string())
            .map_err(|e| format!("cascade HTTP request failed ({endpoint}): {e}"))?;
        let status = resp.status();
        if !(200..300).contains(&status) {
            let err_body = resp.into_string().unwrap_or_default();
            return Err(format!("cascade HTTP {status} from {endpoint}: {err_body}"));
        }

        let reader = BufReader::new(resp.into_reader());
        let mut full = String::new();
        for line_res in reader.lines() {
            let line = line_res.map_err(|e| format!("cascade stream read error: {e}"))?;
            let trimmed = line.trim();
            if !trimmed.starts_with("data:") {
                continue;
            }
            let payload = trimmed["data:".len()..].trim();
            if payload == "[DONE]" {
                break;
            }
            let Ok(val) = serde_json::from_str::<serde_json::Value>(payload) else {
                continue;
            };
            if let Some(delta) = val
                .pointer("/choices/0/delta/content")
                .and_then(|v| v.as_str())
            {
                if !delta.is_empty() {
                    full.push_str(delta);
                    on_chunk(delta);
                }
            }
        }
        Ok(crate::llm::strip_think_tags(&full))
    }
}

/// Checks mid-stream degeneration flags (excludes `Empty` until completion).
fn has_mid_stream_degeneration(accumulated: &str) -> bool {
    check_degeneration(accumulated)
        .into_iter()
        .any(|f| !matches!(f, DegenerationFlag::Empty))
}

/// Executes Policy 2 (pure cascade) with strict max escalation count = 1.
pub fn execute_cascade(
    config: &CascadeConfig,
    backend: &dyn CascadeBackend,
    prompt: &str,
    constraints: &[Constraint],
    max_tokens: usize,
    on_event: &mut dyn FnMut(CascadeEvent<'_>),
) -> Result<CascadeResult, String> {
    let t0 = Instant::now();

    // Disabled -> single-model direct passthrough (8GB VRAM / non-destructive default).
    if !config.enabled {
        let mut sink = |chunk: &str| on_event(CascadeEvent::Delta(chunk));
        let text = backend.call_stream(&config.fast_endpoint, prompt, max_tokens, &mut sink)?;
        return Ok(CascadeResult {
            text,
            model_used: ModelTier::Fast2B,
            escalated_reason: None,
            latency_ms: t0.elapsed().as_millis() as u64,
        });
    }

    let buffered_mode = !constraints.is_empty();
    let mut streamed_any = false;
    let mut mid_degenerated = false;
    let mut acc = String::new();

    let fast_text = if buffered_mode {
        // Buffer 2B output completely in memory to prevent screen flicker on escalation.
        let mut noop = |_chunk: &str| {};
        backend.call_stream(&config.fast_endpoint, prompt, max_tokens, &mut noop)?
    } else {
        // Stream 2B directly to preserve TTFT; flag mid-stream degeneration if detected.
        let mut stream_cb = |chunk: &str| {
            acc.push_str(chunk);
            if !mid_degenerated {
                streamed_any = true;
                on_event(CascadeEvent::Delta(chunk));
                if acc.chars().count() >= 12 && has_mid_stream_degeneration(&acc) {
                    mid_degenerated = true;
                }
            }
        };
        backend.call_stream(&config.fast_endpoint, prompt, max_tokens, &mut stream_cb)?
    };

    let fast_report = verify_output(&fast_text, constraints);
    if fast_report.passed() && !mid_degenerated {
        if buffered_mode {
            on_event(CascadeEvent::EmitComplete(&fast_text));
        }
        return Ok(CascadeResult {
            text: fast_text,
            model_used: ModelTier::Fast2B,
            escalated_reason: None,
            latency_ms: t0.elapsed().as_millis() as u64,
        });
    }

    let reason = if fast_report.is_degenerated() || mid_degenerated {
        EscalateReason::Degenerated
    } else {
        EscalateReason::ConstraintFail
    };

    // Escalate once: send the raw original prompt to strong_endpoint (no 2B draft / no hints).
    if !buffered_mode && streamed_any {
        on_event(CascadeEvent::ReplaceWithStrong);
    }
    let mut strong_cb = |chunk: &str| on_event(CascadeEvent::Delta(chunk));
    let strong_text =
        backend.call_stream(&config.strong_endpoint, prompt, max_tokens, &mut strong_cb)?;
    let strong_report = verify_output(&strong_text, constraints);

    // Both-FAIL selection rule:
    // - 4B Pass -> 4B
    // - 2B & 4B both ConstraintFail (neither degenerated) -> 4B
    // - 4B Degenerated & 2B non-degenerated -> fallback to 2B
    // - Both Degenerated -> 4B
    let (chosen_text, chosen_tier) =
        if strong_report.is_degenerated() && !fast_report.is_degenerated() {
            (fast_text, ModelTier::Fast2B)
        } else {
            (strong_text, ModelTier::Strong4B)
        };

    Ok(CascadeResult {
        text: chosen_text,
        model_used: chosen_tier,
        escalated_reason: Some(reason),
        latency_ms: t0.elapsed().as_millis() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    struct MockBackend {
        fast_chunks: Vec<String>,
        strong_chunks: Vec<String>,
        calls: RefCell<Vec<(String, String)>>,
    }

    impl MockBackend {
        fn new(fast: &str, strong: &str) -> Self {
            Self {
                fast_chunks: vec![fast.to_string()],
                strong_chunks: vec![strong.to_string()],
                calls: RefCell::new(Vec::new()),
            }
        }
    }

    impl CascadeBackend for MockBackend {
        fn call_stream(
            &self,
            endpoint: &str,
            prompt: &str,
            _max_tokens: usize,
            on_chunk: &mut dyn FnMut(&str),
        ) -> Result<String, String> {
            self.calls
                .borrow_mut()
                .push((endpoint.to_string(), prompt.to_string()));
            let chunks = if endpoint == "fast" {
                &self.fast_chunks
            } else {
                &self.strong_chunks
            };
            let mut full = String::new();
            for ch in chunks {
                full.push_str(ch);
                on_chunk(ch);
            }
            Ok(full)
        }
    }

    fn cfg(enabled: bool) -> CascadeConfig {
        CascadeConfig {
            fast_endpoint: "fast".into(),
            strong_endpoint: "strong".into(),
            enabled,
        }
    }

    #[test]
    fn default_config_is_disabled() {
        assert!(!CascadeConfig::default().enabled);
    }

    #[test]
    fn disabled_passthrough_calls_only_fast() {
        let backend = MockBackend::new("fast output", "strong output");
        let mut events = Vec::new();
        let res = execute_cascade(
            &cfg(false),
            &backend,
            "hello",
            &[Constraint::JsonValid],
            128,
            &mut |e| events.push(format!("{e:?}")),
        )
        .unwrap();
        assert_eq!(res.model_used, ModelTier::Fast2B);
        assert_eq!(res.escalated_reason, None);
        assert_eq!(backend.calls.borrow().len(), 1);
    }

    #[test]
    fn buffered_constraints_pass_on_2b_emits_once() {
        let backend = MockBackend::new(r#"{"ok":true}"#, "unused");
        let mut events = Vec::new();
        let res = execute_cascade(
            &cfg(true),
            &backend,
            "json please",
            &[Constraint::JsonValid],
            128,
            &mut |e| events.push(format!("{e:?}")),
        )
        .unwrap();
        assert_eq!(res.model_used, ModelTier::Fast2B);
        assert_eq!(res.escalated_reason, None);
        assert_eq!(backend.calls.borrow().len(), 1);
        assert_eq!(events.len(), 1);
        assert!(events[0].starts_with("EmitComplete"));
    }

    #[test]
    fn buffered_constraint_fail_escalates_with_raw_prompt_and_no_flicker() {
        let backend = MockBackend::new("not json", r#"{"ok":true}"#);
        let mut events = Vec::new();
        let res = execute_cascade(
            &cfg(true),
            &backend,
            "original prompt verbatim",
            &[Constraint::JsonValid],
            128,
            &mut |e| events.push(format!("{e:?}")),
        )
        .unwrap();
        assert_eq!(res.model_used, ModelTier::Strong4B);
        assert_eq!(res.escalated_reason, Some(EscalateReason::ConstraintFail));
        assert_eq!(res.text, r#"{"ok":true}"#);
        let calls = backend.calls.borrow();
        assert_eq!(calls.len(), 2);
        assert_eq!(
            calls[1],
            ("strong".into(), "original prompt verbatim".into())
        );
        // Zero prior 2B deltas or ReplaceWithStrong emitted in buffered mode.
        assert!(events.iter().all(|e| e.starts_with("Delta(")));
    }

    #[test]
    fn both_constraint_fail_adopts_4b() {
        let backend = MockBackend::new("line1\nline2\nline3", "line1\nline2\nline3\nline4");
        let res = execute_cascade(
            &cfg(true),
            &backend,
            "two lines",
            &[Constraint::ExactLines(2)],
            128,
            &mut |_| {},
        )
        .unwrap();
        assert_eq!(res.model_used, ModelTier::Strong4B);
        assert_eq!(res.escalated_reason, Some(EscalateReason::ConstraintFail));
    }

    #[test]
    fn strong_degenerated_falls_back_to_non_degenerated_2b() {
        // 2B fails ExactLines(2) cleanly (non-degenerated); 4B emits simplified Chinese (degenerated)
        let backend = MockBackend::new("一行だけの正常な日本語回答です。", "这是测试文本。");
        let res = execute_cascade(
            &cfg(true),
            &backend,
            "two lines",
            &[Constraint::ExactLines(2)],
            128,
            &mut |_| {},
        )
        .unwrap();
        assert_eq!(res.model_used, ModelTier::Fast2B);
        assert_eq!(res.text, "一行だけの正常な日本語回答です。");
        assert_eq!(res.escalated_reason, Some(EscalateReason::ConstraintFail));
    }

    #[test]
    fn unbuffered_chat_streams_2b_directly_when_clean() {
        let backend = MockBackend::new("こんにちは、調子はいかがですか。", "unused");
        let mut events = Vec::new();
        let res = execute_cascade(&cfg(true), &backend, "hi", &[], 128, &mut |e| {
            events.push(format!("{e:?}"))
        })
        .unwrap();
        assert_eq!(res.model_used, ModelTier::Fast2B);
        assert_eq!(res.escalated_reason, None);
        assert_eq!(events, vec![r#"Delta("こんにちは、調子はいかがですか。")"#]);
    }

    #[test]
    fn unbuffered_chat_ev_if_04_duplicate_triggers_4b_replace() {
        let dup = "B. Q4_K_Mの24.2GBはGPUメモリに収まらないため、CPUのRAMで保存して計算する必要があるため\nB. Q4_K_Mの24.2GBはGPUメモリに収まらないため、CPUのRAMで保存して計算する必要があるため";
        let good = "B. GPUとCPU RAMのハイブリッドオフロード構成が適切です。";
        let backend = MockBackend::new(dup, good);
        let mut events = Vec::new();
        let res = execute_cascade(&cfg(true), &backend, "choose", &[], 128, &mut |e| {
            events.push(format!("{e:?}"))
        })
        .unwrap();
        assert_eq!(res.model_used, ModelTier::Strong4B);
        assert_eq!(res.escalated_reason, Some(EscalateReason::Degenerated));
        assert_eq!(res.text, good);
        assert!(events.iter().any(|e| e == "ReplaceWithStrong"));
    }

    /// Live 2-port E2E verification against local `llama-server` instances (2B + 4B).
    /// Run with:
    ///   cargo test --locked -p syki-win --lib cascade_router::tests::live_two_port_e2e -- --ignored --nocapture
    #[test]
    #[ignore]
    fn live_two_port_e2e() {
        let fast = std::env::var("SYKI_CASCADE_FAST_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:18961/v1/chat/completions".into());
        let strong = std::env::var("SYKI_CASCADE_STRONG_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:18962/v1/chat/completions".into());
        let config = CascadeConfig {
            fast_endpoint: fast,
            strong_endpoint: strong,
            enabled: true,
        };
        let backend = HttpCascadeBackend::new(Duration::from_secs(90));

        // 1. Clean chat (no constraints) -> expected Fast2B direct stream
        let r1 = execute_cascade(
            &config,
            &backend,
            "日本の首都を1語で答えてください。",
            &[],
            64,
            &mut |_| {},
        )
        .expect("case1");
        println!(
            "[E2E 1 chat] model={:?} escalated={:?} lat={}ms text={:?}",
            r1.model_used, r1.escalated_reason, r1.latency_ms, r1.text
        );
        assert_eq!(r1.model_used, ModelTier::Fast2B);
        assert_eq!(r1.escalated_reason, None);

        // 2. Strict JSON constraint -> Fast2B buffered check (passes or escalates cleanly to Strong4B)
        let r2 = execute_cascade(
            &config,
            &backend,
            r#"次の情報をコードブロックや説明文なしで生のJSONオブジェクトのみとして出力してください: 名前="太郎", 年齢=20"#,
            &[Constraint::JsonValid],
            128,
            &mut |_| {},
        )
        .expect("case2");
        println!(
            "[E2E 2 json] model={:?} escalated={:?} lat={}ms text={:?}",
            r2.model_used, r2.escalated_reason, r2.latency_ms, r2.text
        );
        assert!(!r2.text.trim().is_empty());

        // 3. Impossible Prefix constraint -> guarantees ConstraintFail escalation to Strong4B
        let r3 = execute_cascade(
            &config,
            &backend,
            "日本の四季を簡潔に1文で説明してください。",
            &[Constraint::RequiredPrefix(
                "[[MUST_START_WITH_MARKER]]".into(),
            )],
            128,
            &mut |_| {},
        )
        .expect("case3");
        println!(
            "[E2E 3 escalate] model={:?} escalated={:?} lat={}ms text={:?}",
            r3.model_used, r3.escalated_reason, r3.latency_ms, r3.text
        );
        assert_eq!(r3.escalated_reason, Some(EscalateReason::ConstraintFail));
    }
}
