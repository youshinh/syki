//! Shared `syki-decision` and `syki-lite` sidecar helpers for live E2E tests.

use syki_win::decision::stop_decision_server;
use syki_win::lite_sidecar::stop_lite_server;
use syki_win::llm::{DecisionChoice, DecisionConfig, LlmConfig};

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
#[allow(dead_code)]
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
