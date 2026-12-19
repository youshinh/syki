//! Shared `syki-decision` and `syki-lite` sidecar helpers for live E2E tests.

use syki_win::decision::stop_decision_server;
use syki_win::lite_sidecar::stop_lite_server;
use syki_win::llm::{DecisionConfig, LlmConfig};

#[allow(dead_code)]
pub const MODEL_PATH: &str = r"G:\マイドライブ\model\syki-decision-v2-16l-Q4_K_M.gguf";
#[allow(dead_code)]
pub const RUNTIME_PATH: &str = r"C:\Users\yoush\tools\llama.cpp-b12818\llama-server.exe";

#[allow(dead_code)]
pub struct ServerStopGuard;
impl Drop for ServerStopGuard {
    fn drop(&mut self) {
        stop_decision_server();
    }
}

#[allow(dead_code)]
pub struct BothServersStopGuard;
impl Drop for BothServersStopGuard {
    fn drop(&mut self) {
        stop_decision_server();
        stop_lite_server();
    }
}

#[allow(dead_code)]
pub fn percentile_ms(sorted: &[f64], pct: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() - 1) as f64 * pct).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

#[allow(dead_code)]
pub fn decision_llm_config(model: &str) -> LlmConfig {
    LlmConfig {
        provider: "syki-decision".to_string(),
        base_url: "syki-decision://local".to_string(),
        model: model.to_string(),
        ..Default::default()
    }
}

#[allow(dead_code)]
pub fn decision_config(model: &str, threads: usize, side_effect_threshold: f64) -> DecisionConfig {
    DecisionConfig {
        provider: "syki-decision".to_string(),
        base_url: "syki-decision://local".to_string(),
        model: model.to_string(),
        model_path: Some(MODEL_PATH.to_string()),
        runtime_path: Some(RUNTIME_PATH.to_string()),
        threads: Some(threads),
        side_effect_temp: Some(1.5),
        side_effect_threshold: Some(side_effect_threshold),
        verify_sha256: Some(true),
        ..Default::default()
    }
}

#[allow(dead_code)]
pub fn decision_configs(
    model: &str,
    threads: usize,
    side_effect_threshold: f64,
) -> (LlmConfig, DecisionConfig) {
    (
        decision_llm_config(model),
        decision_config(model, threads, side_effect_threshold),
    )
}

/// Returns the standard 8 `syki` intent choices matching training data.
#[allow(unused_imports)]
pub use syki_win::decision::standard_syki_choices;
