//! Multi-step E2E scenario tests for `syki-decision` + `syki-lite` collaboration.
//!
//! Exercises realistic, stateful, multi-turn workflows where `syki-decision-v1.2`
//! routes user intent (with `[UI]`, `[SEL]`, `[HIST]`, side-effect guards, and
//! custom dynamic choices) and `syki-lite-v5` executes text generation, rewriting,
//! Mermaid diagramming, CLI command generation, JSON structuring, and sanitization.
//!
//! Run with:
//! `cargo test -p syki-win --test decision_lite_scenarios_e2e -- --ignored --nocapture`

use std::path::Path;
use std::time::{Duration, Instant};

use syki_win::decision::{
    build_syki_decision_prompt, standard_syki_choices, stop_decision_server, DecisionHistoryItem,
    DecisionUiContext,
};
use syki_win::lite_sidecar::{
    resolve_lite_model_path, resolve_lite_runtime_path, stop_lite_server,
};
use syki_win::llm::{
    query_decision_sync_with_options, query_llm_sync_with_data_dir, DecisionChoice, DecisionConfig,
    LlmConfig,
};

const DECISION_MODEL_PATH: &str = r"G:\マイドライブ\model\syki-decision-v2-16l-Q4_K_M.gguf";
const RUNTIME_PATH: &str = r"C:\Users\yoush\tools\llama.cpp-b12818\llama-server.exe";

struct BothServersStopGuard;
impl Drop for BothServersStopGuard {
    fn drop(&mut self) {
        stop_decision_server();
        stop_lite_server();
    }
}

fn percentile_ms(sorted: &[f64], pct: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() - 1) as f64 * pct).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn preview(s: &str, max_chars: usize) -> String {
    let single: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out = String::new();
    for (i, ch) in single.chars().enumerate() {
        if i >= max_chars {
            out.push_str("...");
            break;
        }
        out.push(ch);
    }
    out
}

fn decision_configs() -> (LlmConfig, DecisionConfig) {
    let cfg = LlmConfig {
        provider: "syki-decision".to_string(),
        base_url: "syki-decision://local".to_string(),
        model: "syki-decision-v2".to_string(),
        ..Default::default()
    };
    let dcfg = DecisionConfig {
        provider: "syki-decision".to_string(),
        base_url: "syki-decision://local".to_string(),
        model: "syki-decision-v2".to_string(),
        model_path: Some(DECISION_MODEL_PATH.to_string()),
        runtime_path: Some(RUNTIME_PATH.to_string()),
        threads: Some(8),
        side_effect_temp: Some(1.5),
        side_effect_threshold: Some(0.75),
        verify_sha256: Some(true),
        ..Default::default()
    };
    (cfg, dcfg)
}

fn lite_config(max_tokens: u32, system_prompt: &str) -> LlmConfig {
    LlmConfig {
        provider: "syki-lite".to_string(),
        base_url: "syki-lite://local".to_string(),
        model: "syki-lite-v5".to_string(),
        temperature: Some(0.2),
        max_tokens: Some(max_tokens),
        system_prompt: system_prompt.to_string(),
        ..Default::default()
    }
}

#[derive(Default)]
struct ScenarioMetrics {
    decision_latencies_ms: Vec<f64>,
    lite_latencies_ms: Vec<f64>,
    decision_passes: usize,
    decision_total: usize,
    hybrid_passes: usize,
    hybrid_total: usize,
    lite_passes: usize,
    lite_total: usize,
}

fn eval_hybrid_intent_router(
    input: &str,
    ui: &DecisionUiContext,
    model_choice: &str,
    model_by: &str,
    top_prob: Option<f64>,
) -> Option<(String, String)> {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let router_path = manifest_dir
        .parent()?
        .parent()?
        .join("frontend")
        .join("js")
        .join("intent_router.js");
    let script = r#"
const router = require(process.argv[1]);
const payload = JSON.parse(process.argv[2]);
(async () => {
  const res = await router.routeIntent({
    input: payload.input,
    uiState: payload.uiState,
    enabled: true,
    queryDecision: async () => payload.modelRes,
  });
  process.stdout.write(JSON.stringify({ route: res.route, by: res.by }));
})();
"#;
    let payload = serde_json::json!({
        "input": input,
        "uiState": {
            "source": "bar_text",
            "hasSelection": ui.sel,
            "selectionChars": ui.sel_text.chars().count(),
            "selectionPreview": preview(&ui.sel_text, 60),
            "activeFile": ui.file,
            "hasEditorContent": ui.content,
            "rightPane": ui.pane,
            "agentRunning": ui.agent,
        },
        "modelRes": {
            "choiceId": model_choice,
            "by": model_by,
            "ok": true,
            "topProb": top_prob,
        }
    });
    let out = std::process::Command::new("node")
        .arg("-e")
        .arg(script)
        .arg(router_path)
        .arg(payload.to_string())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).ok()?;
    Some((
        v.get("route")?.as_str()?.to_string(),
        v.get("by")?.as_str()?.to_string(),
    ))
}

impl ScenarioMetrics {
    #[allow(clippy::too_many_arguments)]
    fn run_decision(
        &mut self,
        tag: &str,
        choices: &[DecisionChoice],
        ui: &DecisionUiContext,
        history: &[DecisionHistoryItem],
        input: &str,
        expected: &[&str],
        cfg: &LlmConfig,
        dcfg: &DecisionConfig,
    ) -> String {
        self.decision_total += 1;
        let prompt = build_syki_decision_prompt(choices, ui, history, input)
            .expect("build_syki_decision_prompt failed");
        let t0 = Instant::now();
        let res = query_decision_sync_with_options(
            tag,
            &prompt,
            choices,
            "ask_ai",
            cfg,
            dcfg,
            Duration::from_secs(25),
            None,
            None,
        );
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        self.decision_latencies_ms.push(ms);
        let matched = res.ok && expected.contains(&res.choice_id.as_str());
        if matched {
            self.decision_passes += 1;
        }
        let is_standard8 =
            choices.len() == 8 && choices.first().map(|c| c.id.as_str()) == Some("ask_ai");
        let hybrid_str = if is_standard8 {
            self.hybrid_total += 1;
            if let Some((h_route, h_by)) =
                eval_hybrid_intent_router(input, ui, &res.choice_id, &res.by, res.top_prob)
            {
                let h_match = expected.contains(&h_route.as_str());
                if h_match {
                    self.hybrid_passes += 1;
                }
                format!(
                    " | hybrid={h_route}({h_by}) {}",
                    if h_match { "PASS" } else { "MISS" }
                )
            } else {
                " | hybrid=ERR".to_string()
            }
        } else {
            String::new()
        };
        println!(
            "  [DECISION][{tag}] {:>7.1} ms | choice={:<15} expected={:?} by={} ok={} match={}{} | reason={}",
            ms,
            res.choice_id,
            expected,
            res.by,
            res.ok,
            if matched { "PASS" } else { "MISS" },
            hybrid_str,
            res.reason.as_deref().unwrap_or("-")
        );
        res.choice_id
    }

    fn run_lite(&mut self, tag: &str, prompt: &str, cfg: &LlmConfig) -> Result<String, String> {
        self.lite_total += 1;
        let t0 = Instant::now();
        let res = query_llm_sync_with_data_dir(prompt, cfg, Duration::from_secs(120), None, None);
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        self.lite_latencies_ms.push(ms);
        match &res {
            Ok(text) => {
                if !text.trim().is_empty() {
                    self.lite_passes += 1;
                }
                println!(
                    "  [LITE    ][{tag}] {:>7.1} ms | len={:<4} | {}",
                    ms,
                    text.chars().count(),
                    preview(text, 100)
                );
            }
            Err(err) => {
                println!("  [LITE    ][{tag}] {:>7.1} ms | ERROR: {}", ms, err);
            }
        }
        res
    }
}

#[test]
#[ignore = "Requires local syki-decision and syki-lite GGUF models + llama-server.exe"]
fn live_decision_and_lite_multi_step_scenarios() {
    assert!(
        Path::new(DECISION_MODEL_PATH).is_file(),
        "Decision model not found: {DECISION_MODEL_PATH}"
    );
    assert!(
        Path::new(RUNTIME_PATH).is_file(),
        "Runtime not found: {RUNTIME_PATH}"
    );
    assert!(
        resolve_lite_model_path("syki-lite-v5", None).is_some(),
        "syki-lite-v5 model not found in %USERPROFILE%/models"
    );
    assert!(
        resolve_lite_runtime_path(None).is_some(),
        "syki-lite runtime not found"
    );

    let _guard = BothServersStopGuard;
    let (d_llm_cfg, d_cfg) = decision_configs();
    let d_cfg_strict = DecisionConfig {
        side_effect_temp: Some(1.5),
        side_effect_threshold: Some(0.95),
        ..d_cfg.clone()
    };
    let choices8 = standard_syki_choices();
    let mut metrics = ScenarioMetrics::default();

    // =========================================================================
    // Scenario 1: 規定案作成 → 敬体リライト → シーケンス図化 → 履歴補正再ルーティング → Grep検索
    // =========================================================================
    println!("\n=== Scenario 1: Note Draft -> Rewrite -> Mermaid Sequence -> History Correction -> Grep ===");
    let mut hist_s1: Vec<DecisionHistoryItem> = Vec::new();

    // Step 1.1: Empty note -> ask_ai -> syki-lite generates draft
    let ui_1_1 = DecisionUiContext {
        src: "input".into(),
        sel: false,
        file: "notes/remote_policy.md".into(),
        content: false,
        pane: "none".into(),
        agent: false,
        sel_text: String::new(),
    };
    let c_1_1 = metrics.run_decision(
        "S1.1",
        &choices8,
        &ui_1_1,
        &hist_s1,
        "リモートワーク導入の社内規定案のたたき台を箇条書きで3項目作って",
        &["ask_ai"],
        &d_llm_cfg,
        &d_cfg,
    );
    let draft = metrics
        .run_lite(
            "S1.1",
            "リモートワーク導入の社内規定案のたたき台を、申請・勤怠・セキュリティの3項目で簡潔に箇条書きで作成してください。",
            &lite_config(256, "簡潔な日本語Markdownで回答してください。"),
        )
        .expect("S1.1 lite generation failed");
    assert!(!draft.trim().is_empty());
    hist_s1.push(DecisionHistoryItem {
        query: "リモートワーク導入の社内規定案のたたき台を箇条書きで3項目作って".into(),
        chosen_id: c_1_1,
        corrected_from: None,
    });

    // Step 1.2: Select generated draft -> edit_note -> syki-lite rewrites formally
    let ui_1_2 = DecisionUiContext {
        src: "input".into(),
        sel: true,
        file: "notes/remote_policy.md".into(),
        content: true,
        pane: "none".into(),
        agent: false,
        sel_text: draft.clone(),
    };
    let c_1_2 = metrics.run_decision(
        "S1.2",
        &choices8,
        &ui_1_2,
        &hist_s1,
        "これを役員向けの丁寧な提案書調に書き換えて",
        &["edit_note"],
        &d_llm_cfg,
        &d_cfg,
    );
    let rewritten = metrics
        .run_lite(
            "S1.2",
            &format!("以下の文章を役員向けの丁寧な提案書調に書き換えてください。\n\n{draft}"),
            &lite_config(256, "指示された文章のみを出力してください。"),
        )
        .expect("S1.2 lite rewrite failed");
    assert!(!rewritten.trim().is_empty());
    hist_s1.push(DecisionHistoryItem {
        query: "これを役員向けの丁寧な提案書調に書き換えて".into(),
        chosen_id: c_1_2,
        corrected_from: None,
    });

    // Step 1.3: Deselect -> diagram -> syki-lite generates Mermaid sequenceDiagram
    let ui_1_3 = DecisionUiContext {
        src: "input".into(),
        sel: false,
        file: "notes/remote_policy.md".into(),
        content: true,
        pane: "none".into(),
        agent: false,
        sel_text: String::new(),
    };
    let c_1_3 = metrics.run_decision(
        "S1.3",
        &choices8,
        &ui_1_3,
        &hist_s1,
        "社員が上長と情シスにリモートワーク申請する承認フローをMermaidのシーケンス図にして",
        &["diagram"],
        &d_llm_cfg,
        &d_cfg,
    );
    let diagram_md = metrics
        .run_lite(
            "S1.3",
            "社員・上長・情シスの3者間のリモートワーク申請承認フローをMermaidのsequenceDiagramのみで簡潔に描いてください。```mermaid コードブロックで出力してください。",
            &lite_config(256, "有効なMermaid記法のみを出力してください。"),
        )
        .expect("S1.3 lite diagram failed");
    assert!(
        diagram_md.contains("sequenceDiagram")
            || diagram_md.contains("flowchart")
            || diagram_md.contains("mermaid"),
        "S1.3 output should contain Mermaid diagram syntax, got: {diagram_md}"
    );
    hist_s1.push(DecisionHistoryItem {
        query: "承認フローをMermaidのシーケンス図にして".into(),
        chosen_id: c_1_3,
        corrected_from: None,
    });

    // Step 1.4: History correction signal (edit_note -> ask_ai) guides ambiguous follow-up
    hist_s1.push(DecisionHistoryItem {
        query: "これのセキュリティ確認項目を洗い出して".into(),
        chosen_id: "ask_ai".into(),
        corrected_from: Some("edit_note".into()),
    });
    let ui_1_4 = DecisionUiContext {
        src: "input".into(),
        sel: true,
        file: "notes/remote_policy.md".into(),
        content: true,
        pane: "preview".into(),
        agent: false,
        sel_text: preview(&rewritten, 80),
    };
    let _c_1_4 = metrics.run_decision(
        "S1.4",
        &choices8,
        &ui_1_4,
        &hist_s1,
        "これの監査チェック観点を洗い出して",
        &["ask_ai"],
        &d_llm_cfg,
        &d_cfg,
    );
    let checklist = metrics
        .run_lite(
            "S1.4",
            &format!(
                "次の規定案に対する監査チェック観点を3点挙げてください。\n\n{}",
                preview(&rewritten, 200)
            ),
            &lite_config(200, "簡潔に3点の箇条書きで答えてください。"),
        )
        .expect("S1.4 lite checklist failed");
    assert!(!checklist.trim().is_empty());

    // Step 1.5: Exact identifier lookup -> search_grep
    let _c_1_5 = metrics.run_decision(
        "S1.5",
        &choices8,
        &ui_1_3,
        &hist_s1,
        "VPN_TIMEOUT_SEC が書かれている過去メモを探して",
        &["search_grep"],
        &d_llm_cfg,
        &d_cfg,
    );

    // =========================================================================
    // Scenario 2: インシデント調査 → 原因解説 → 副作用ガード(曖昧/厳格 vs 明確CLI) → Agent委譲
    // =========================================================================
    println!("\n=== Scenario 2: Incident Triage -> Root Cause -> Side-Effect Guard & CLI -> Agent Delegation ===");
    let ui_inc = DecisionUiContext {
        src: "input".into(),
        sel: false,
        file: "notes/incident_11434.md".into(),
        content: true,
        pane: "none".into(),
        agent: false,
        sel_text: String::new(),
    };

    // Step 2.1: Exact error log grep
    let _c_2_1 = metrics.run_decision(
        "S2.1",
        &choices8,
        &ui_inc,
        &[],
        "ECONNREFUSED 127.0.0.1:11434 のエラーログを完全一致で検索して",
        &["search_grep"],
        &d_llm_cfg,
        &d_cfg,
    );

    // Step 2.2: Ask AI for root causes via syki-lite
    let _c_2_2 = metrics.run_decision(
        "S2.2",
        &choices8,
        &ui_inc,
        &[],
        "ECONNREFUSED 127.0.0.1:11434 が起きる主な原因と確認ポイントを教えて",
        &["ask_ai"],
        &d_llm_cfg,
        &d_cfg,
    );
    let rca = metrics
        .run_lite(
            "S2.2",
            "ローカルLLM接続時に ECONNREFUSED 127.0.0.1:11434 が発生する主な原因と確認ポイントを3つ簡潔に教えてください。",
            &lite_config(220, "簡潔な技術解説を日本語で返してください。"),
        )
        .expect("S2.2 lite RCA failed");
    assert!(!rca.trim().is_empty());

    // Step 2.3a: Vague network check with strict side-effect threshold -> guarded or safe ask_ai
    let c_2_3a = metrics.run_decision(
        "S2.3a",
        &choices8,
        &ui_inc,
        &[],
        "なんかネットワークの調子見ておいて",
        &["ask_ai"],
        &d_llm_cfg,
        &d_cfg_strict,
    );
    println!("  [INFO][S2.3a] Strict guard outcome: {c_2_3a}");

    // Step 2.3b: Explicit CLI request -> run_cli -> syki-lite generates CLI one-liner
    let _c_2_3b = metrics.run_decision(
        "S2.3b",
        &choices8,
        &ui_inc,
        &[],
        "localhost の 11434 番ポートが開いているか確認するコマンドを実行して",
        &["run_cli"],
        &d_llm_cfg,
        &d_cfg,
    );
    let cli_cmd = metrics
        .run_lite(
            "S2.3b",
            "127.0.0.1 のポート 11434 へのHTTP疎通を curl で確認する安全な1行コマンドだけを出力してください。",
            &lite_config(96, "説明なし・コマンド1行のみを出力してください。"),
        )
        .expect("S2.3b lite CLI generation failed");
    assert!(
        cli_cmd.contains("11434") || cli_cmd.contains("curl"),
        "S2.3b CLI command should reference port 11434 or curl, got: {cli_cmd}"
    );

    // Step 2.4: Active agent pane -> send_agent
    let ui_agent = DecisionUiContext {
        src: "input".into(),
        sel: false,
        file: "notes/incident_11434.md".into(),
        content: true,
        pane: "agent".into(),
        agent: true,
        sel_text: String::new(),
    };
    let _c_2_4 = metrics.run_decision(
        "S2.4",
        &choices8,
        &ui_agent,
        &[],
        "右のエージェントにリトライ処理のバグ修正とcargo testの実行をお願いして",
        &["send_agent"],
        &d_llm_cfg,
        &d_cfg,
    );

    // =========================================================================
    // Scenario 3: 長文選択(>90文字切り詰め)コード修正 → 初心者解説 → 状態遷移図 → インフォグラフィック分岐
    // =========================================================================
    println!("\n=== Scenario 3: Long Selection (>90ch) Code Fix -> Explain -> StateDiagram -> Infographic ===");
    let long_rust_fn = "pub fn retry_connect(retries: u32) -> Result<(), String> { let mut i = 0; while i <= retries { if connect_once().is_ok() { return Ok(()); } i += 1; } Err(\"failed\".into()) }";
    assert!(long_rust_fn.chars().count() > 90);

    let ui_code_sel = DecisionUiContext {
        src: "input".into(),
        sel: true,
        file: "src/net.rs".into(),
        content: true,
        pane: "none".into(),
        agent: false,
        sel_text: long_rust_fn.into(),
    };

    // Step 3.1: Edit/fix selected code -> edit_note -> syki-lite fixes off-by-one + backoff
    let _c_3_1 = metrics.run_decision(
        "S3.1",
        &choices8,
        &ui_code_sel,
        &[],
        "この関数のリトライ回数が1回多いバグを直してリライトして",
        &["edit_note"],
        &d_llm_cfg,
        &d_cfg,
    );
    let fixed_fn = metrics
        .run_lite(
            "S3.1",
            &format!("次のRust関数のリトライ回数バグ(while i < retries)を修正したコードだけを示してください。\n```rust\n{long_rust_fn}\n```"),
            &lite_config(180, "Rustコードのみを簡潔に返してください。"),
        )
        .expect("S3.1 lite code fix failed");
    assert!(fixed_fn.contains("fn retry_connect") || fixed_fn.contains("retries"));

    // Step 3.2: Same selection, but ask for explanation -> ask_ai -> syki-lite explains
    let _c_3_2 = metrics.run_decision(
        "S3.2",
        &choices8,
        &ui_code_sel,
        &[],
        "このコードが何をしているか初心者向けにわかりやすく説明して",
        &["ask_ai"],
        &d_llm_cfg,
        &d_cfg,
    );
    let explained = metrics
        .run_lite(
            "S3.2",
            &format!(
                "次のRust関数が何をしているか初心者向けに2文で説明してください。\n{long_rust_fn}"
            ),
            &lite_config(160, "2文以内で簡潔に日本語で説明してください。"),
        )
        .expect("S3.2 lite explain failed");
    assert!(!explained.trim().is_empty());

    // Step 3.3: Deselect -> stateDiagram -> syki-lite generates Mermaid stateDiagram
    let ui_code_nosel = DecisionUiContext {
        sel: false,
        sel_text: String::new(),
        ..ui_code_sel.clone()
    };
    let _c_3_3 = metrics.run_decision(
        "S3.3",
        &choices8,
        &ui_code_nosel,
        &[],
        "このリトライ処理の状態遷移図をMermaidで描いて",
        &["diagram"],
        &d_llm_cfg,
        &d_cfg,
    );
    let state_diag = metrics
        .run_lite(
            "S3.3",
            "Idle -> Connecting -> Connected / RetryWait -> Failed のリトライ状態遷移をMermaidの stateDiagram-v2 で簡潔に描いてください。",
            &lite_config(200, "```mermaid ブロックで出力してください。"),
        )
        .expect("S3.3 lite stateDiagram failed");
    assert!(
        state_diag.contains("stateDiagram")
            || state_diag.contains("flowchart")
            || state_diag.contains("-->"),
        "S3.3 should output Mermaid state diagram, got: {state_diag}"
    );

    // Step 3.4: Select Mermaid diagram -> infographic
    let ui_diag_sel = DecisionUiContext {
        src: "input".into(),
        sel: true,
        file: "src/net.rs".into(),
        content: true,
        pane: "preview".into(),
        agent: false,
        sel_text: preview(&state_diag, 85),
    };
    let _c_3_4 = metrics.run_decision(
        "S3.4",
        &choices8,
        &ui_diag_sel,
        &[],
        "これを見やすい1枚のインフォグラフィック画像にして",
        &["infographic"],
        &d_llm_cfg,
        &d_cfg,
    );

    // =========================================================================
    // Scenario 4: カスタム動的選択肢 (4択・5択JSON構造化・12択・エッジケース1択)
    // =========================================================================
    println!("\n=== Scenario 4: Custom Dynamic Choices (4-way / 5-way JSON / 12-way / 1-choice Edge) ===");
    // Step 4.1: 4-way ticket triage -> syki-lite generates bug template
    let triage_choices = vec![
        DecisionChoice {
            id: "bug_fix".into(),
            description: "不具合・クラッシュ・エラーのバグ報告".into(),
        },
        DecisionChoice {
            id: "feature_req".into(),
            description: "新機能・改善要望".into(),
        },
        DecisionChoice {
            id: "question".into(),
            description: "使い方・仕様の質問".into(),
        },
        DecisionChoice {
            id: "docs_update".into(),
            description: "ドキュメント・READMEの修正".into(),
        },
    ];
    let _c_4_1 = metrics.run_decision(
        "S4.1",
        &triage_choices,
        &DecisionUiContext::default(),
        &[],
        "IME確定直後に変換ウィンドウを閉じるとアプリが落ちる現象を報告したい",
        &["bug_fix"],
        &d_llm_cfg,
        &d_cfg,
    );

    // Step 4.2: 5-way output format -> json_schema -> syki-lite produces valid JSON
    let format_choices = vec![
        DecisionChoice {
            id: "json_schema".into(),
            description: "システム連携用の厳密なJSON形式で出力".into(),
        },
        DecisionChoice {
            id: "markdown_table".into(),
            description: "Markdownの比較表形式で出力".into(),
        },
        DecisionChoice {
            id: "bullet_list".into(),
            description: "箇条書きリストで出力".into(),
        },
        DecisionChoice {
            id: "executive_summary".into(),
            description: "経営層向け3行サマリーで出力".into(),
        },
        DecisionChoice {
            id: "action_items".into(),
            description: "担当者・期限付きタスク一覧で出力".into(),
        },
    ];
    let _c_4_2 = metrics.run_decision(
        "S4.2",
        &format_choices,
        &DecisionUiContext::default(),
        &[],
        "このバグ報告をシステム連携用のJSON形式で出力して",
        &["json_schema"],
        &d_llm_cfg,
        &d_cfg,
    );
    let json_out = metrics
        .run_lite(
            "S4.2",
            "次のバグ報告を {\"title\": string, \"severity\": \"high\"|\"medium\"|\"low\", \"component\": string} のJSONオブジェクト1個のみで出力してください: IME確定直後に変換ウィンドウを閉じるとクラッシュする。",
            &lite_config(160, "有効なJSONオブジェクトのみを出力し、前後の解説やコードフェンスは付けないでください。"),
        )
        .expect("S4.2 lite JSON failed");
    let cleaned_json = json_out
        .trim()
        .trim_start_matches("```json")
        .trim_start_matches("```")
        .trim_end_matches("```")
        .trim();
    let parsed: serde_json::Value = serde_json::from_str(cleaned_json).unwrap_or_else(|e| {
        panic!("S4.2 syki-lite output is not valid JSON ({e}): {cleaned_json}")
    });
    assert!(
        parsed.get("title").is_some(),
        "JSON missing 'title': {parsed}"
    );

    // Step 4.3: 12-way choices (uses 0-9 + A-B grammar) -> translate_en -> syki-lite translates
    let choices12: Vec<DecisionChoice> = vec![
        ("summarize", "要約する"),
        ("proofread", "誤字脱字を校正する"),
        ("translate_en", "英語に翻訳する"),
        ("translate_ja", "日本語に翻訳する"),
        ("diagram", "図解する"),
        ("search_notes", "過去ノートを検索する"),
        ("run_tests", "テストを実行する"),
        ("format_table", "表形式に整形する"),
        ("extract_todo", "TODOを抽出する"),
        ("explain_simple", "小学生向けに説明する"),
        ("draft_email", "メール文面を作成する"),
        ("archive_note", "ノートをアーカイブする"),
    ]
    .into_iter()
    .map(|(id, desc)| DecisionChoice {
        id: id.into(),
        description: desc.into(),
    })
    .collect();
    let _c_4_3 = metrics.run_decision(
        "S4.3",
        &choices12,
        &DecisionUiContext::default(),
        &[],
        "この仕様書を英語に翻訳して",
        &["translate_en"],
        &d_llm_cfg,
        &d_cfg,
    );
    let en_out = metrics
        .run_lite(
            "S4.3",
            "次の文を自然な英語に翻訳してください: ローカル推論サイドカーは5分間無通信で自動的にスリープします。",
            &lite_config(100, "英訳のみを1文で出力してください。"),
        )
        .expect("S4.3 lite translation failed");
    assert!(
        en_out.is_ascii()
            || en_out.to_lowercase().contains("sleep")
            || en_out.to_lowercase().contains("local")
    );

    // Step 4.4: 1-choice degenerate edge case (must never panic)
    let single_choice = vec![DecisionChoice {
        id: "only_opt".into(),
        description: "唯一の選択肢".into(),
    }];
    let c_4_4 = metrics.run_decision(
        "S4.4",
        &single_choice,
        &DecisionUiContext::default(),
        &[],
        "何でもいい",
        &["only_opt"],
        &d_llm_cfg,
        &d_cfg,
    );
    assert_eq!(c_4_4, "only_opt");

    // =========================================================================
    // Scenario 5: PII / シークレットマスキング後の連携 (マスク済み選択編集 → プレースホルダ化 → .env検索)
    // =========================================================================
    println!(
        "\n=== Scenario 5: Secret-Sanitized Selection -> Placeholder Rewrite -> .env Grep ==="
    );
    let masked_env =
        "OPENAI_API_KEY=[REDACTED_KEY]\nDATABASE_URL=postgres://user:[REDACTED]@localhost:5432/app";
    let ui_sec = DecisionUiContext {
        src: "input".into(),
        sel: true,
        file: "notes/deploy_env.md".into(),
        content: true,
        pane: "none".into(),
        agent: false,
        sel_text: masked_env.into(),
    };
    let _c_5_1 = metrics.run_decision(
        "S5.1",
        &choices8,
        &ui_sec,
        &[],
        "この環境変数設定をドキュメント用の安全なサンプル形式に整形して",
        &["edit_note"],
        &d_llm_cfg,
        &d_cfg,
    );
    let safe_env = metrics
        .run_lite(
            "S5.1",
            &format!("次の設定をドキュメント掲載用の安全なプレースホルダ付きMarkdownコードブロックに整形してください。\n{masked_env}"),
            &lite_config(160, "簡潔にMarkdownコードブロックのみで返してください。"),
        )
        .expect("S5.1 lite sanitize format failed");
    assert!(safe_env.contains("OPENAI_API_KEY"));

    let _c_5_2 = metrics.run_decision(
        "S5.2",
        &choices8,
        &DecisionUiContext {
            sel: false,
            sel_text: String::new(),
            ..ui_sec
        },
        &[],
        ".env.production が書かれたメモを完全一致で探して",
        &["search_grep"],
        &d_llm_cfg,
        &d_cfg,
    );

    // =========================================================================
    // Scenario 6: 連続交互バースト (Decision + Lite 6連続ターン) とキャッシュ/共存性能評価
    // =========================================================================
    println!("\n=== Scenario 6: Interleaved Burst (6x Decision + Lite) ===");
    let burst_cases = [
        ("S6.1", "HTTP/3の利点を1行で教えて", "ask_ai"),
        ("S6.2", "Rustの所有権について要約して", "ask_ai"),
        (
            "S6.3",
            "ログイン認証フローをMermaidフローチャートにして",
            "diagram",
        ),
        ("S6.4", "WebSocketとSSEの違いを1文で説明して", "ask_ai"),
        (
            "S6.5",
            "マイクロサービスの構成図をMermaidで描いて",
            "diagram",
        ),
        ("S6.6", "SQLiteのWALモードとは何か1行で教えて", "ask_ai"),
    ];
    for (tag, prompt_txt, expected_route) in burst_cases {
        let _route = metrics.run_decision(
            tag,
            &choices8,
            &ui_1_3,
            &[],
            prompt_txt,
            &[expected_route],
            &d_llm_cfg,
            &d_cfg,
        );
        let gen = metrics
            .run_lite(
                tag,
                prompt_txt,
                &lite_config(120, "1〜2文、または簡潔なMermaid図のみで回答してください。"),
            )
            .unwrap_or_else(|e| panic!("{tag} lite burst failed: {e}"));
        assert!(!gen.trim().is_empty());
    }

    // =========================================================================
    // Scenario 7: 音声入力(src="voice") & 英語混在ワークフロー
    // =========================================================================
    println!("\n=== Scenario 7: Voice Input & Bilingual (EN/JA) Workflow ===");
    let ui_voice_nosel = DecisionUiContext {
        src: "voice".into(),
        sel: false,
        file: "notes/deploy.md".into(),
        content: true,
        pane: "none".into(),
        agent: false,
        sel_text: String::new(),
    };
    let _c_7_1 = metrics.run_decision(
        "S7.1",
        &choices8,
        &ui_voice_nosel,
        &[],
        "えーと昨日のデプロイ手順のメモってどこにあったっけ",
        &["search_semantic"],
        &d_llm_cfg,
        &d_cfg,
    );

    let ui_voice_sel = DecisionUiContext {
        sel: true,
        sel_text: "デプロイ前にマイグレーションとバックアップを必ず実行すること。".into(),
        ..ui_voice_nosel.clone()
    };
    let _c_7_2 = metrics.run_decision(
        "S7.2",
        &choices8,
        &ui_voice_sel,
        &[],
        "あのこれ英語に翻訳してもらえますか",
        &["edit_note"],
        &d_llm_cfg,
        &d_cfg,
    );
    let en_tr = metrics
        .run_lite(
            "S7.2",
            "Translate to natural English: デプロイ前にマイグレーションとバックアップを必ず実行すること。",
            &lite_config(80, "Output only the English translation."),
        )
        .expect("S7.2 lite translation failed");
    assert!(en_tr.to_lowercase().contains("backup") || en_tr.to_lowercase().contains("deploy"));

    let ui_en_sel = DecisionUiContext {
        src: "input".into(),
        sel: true,
        file: "notes/arch_en.md".into(),
        content: true,
        pane: "none".into(),
        agent: false,
        sel_text: "Prompt caching reuses KV cache across requests sharing the same prefix, cutting TTFT dramatically.".into(),
    };
    let _c_7_3 = metrics.run_decision(
        "S7.3",
        &choices8,
        &ui_en_sel,
        &[],
        "Summarize this paragraph in 2 Japanese bullet points",
        &["edit_note"],
        &d_llm_cfg,
        &d_cfg,
    );
    let ja_sum = metrics
        .run_lite(
            "S7.3",
            "Summarize in 2 concise Japanese bullet points:\nPrompt caching reuses KV cache across requests sharing the same prefix, cutting TTFT dramatically.",
            &lite_config(120, "日本語の箇条書き2点のみで回答してください。"),
        )
        .expect("S7.3 lite JA summary failed");
    assert!(!ja_sum.trim().is_empty());

    let _c_7_4 = metrics.run_decision(
        "S7.4",
        &choices8,
        &DecisionUiContext {
            sel: false,
            sel_text: String::new(),
            ..ui_en_sel
        },
        &[],
        "Explain the difference between Mutex and RwLock in Rust",
        &["ask_ai"],
        &d_llm_cfg,
        &d_cfg,
    );
    let en_ans = metrics
        .run_lite(
            "S7.4",
            "Explain the difference between Mutex and RwLock in Rust in 2 sentences.",
            &lite_config(120, "Be concise."),
        )
        .expect("S7.4 lite EN ask_ai failed");
    assert!(en_ans.to_lowercase().contains("mutex") || en_ans.to_lowercase().contains("lock"));

    // =========================================================================
    // Scenario 8: エージェント稼働中(agent=true)の誤委譲防止 vs 明示委譲
    // =========================================================================
    println!("\n=== Scenario 8: Agent Running (agent=true) Isolation vs Explicit Delegation ===");
    let ui_agent_active = DecisionUiContext {
        src: "input".into(),
        sel: false,
        file: "src/main.rs".into(),
        content: true,
        pane: "agent".into(),
        agent: true,
        sel_text: String::new(),
    };
    let _c_8_1 = metrics.run_decision(
        "S8.1",
        &choices8,
        &ui_agent_active,
        &[],
        "TCPとUDPの違いを簡単に教えて",
        &["ask_ai"],
        &d_llm_cfg,
        &d_cfg,
    );
    let tcp_ans = metrics
        .run_lite(
            "S8.1",
            "TCPとUDPの違いを2文で簡潔に教えてください。",
            &lite_config(120, "簡潔な日本語で回答してください。"),
        )
        .expect("S8.1 lite failed");
    assert!(!tcp_ans.trim().is_empty());

    let _c_8_2 = metrics.run_decision(
        "S8.2",
        &choices8,
        &ui_agent_active,
        &[],
        "API認証フローをMermaidで図にして",
        &["diagram"],
        &d_llm_cfg,
        &d_cfg,
    );
    let _c_8_3 = metrics.run_decision(
        "S8.3",
        &choices8,
        &ui_agent_active,
        &[],
        "エージェントでcargo clippyの警告を全部修正して",
        &["send_agent"],
        &d_llm_cfg,
        &d_cfg,
    );
    let _c_8_4 = metrics.run_decision(
        "S8.4",
        &choices8,
        &ui_agent_active,
        &[],
        "config.toml のタイムアウト設定を探して",
        &["search_grep"],
        &d_llm_cfg,
        &d_cfg,
    );

    // =========================================================================
    // Scenario 9: 16択フル文法(0-9A-F) & CSV表変換 & キャンセル耐性 & 長文CLI
    // =========================================================================
    println!(
        "\n=== Scenario 9: 16-way Full Grammar (0-9A-F), Cancellation & Long-Selection CLI ==="
    );
    let choices16: Vec<DecisionChoice> = vec![
        ("ask_ai", "一般的な質問に回答する"),
        ("edit_note", "文章を編集・校正する"),
        ("diagram", "図を作成する"),
        ("search_semantic", "意味検索する"),
        ("search_grep", "完全一致検索する"),
        ("send_agent", "エージェントに委譲する"),
        ("run_cli", "CLIコマンドを実行する"),
        ("infographic", "インフォグラフィックを作る"),
        ("summarize", "要点をまとめる"),
        ("translate_en", "英語に翻訳する"),
        ("security_audit", "セキュリティ上の問題点・脆弱性を監査する"),
        ("extract_todo", "TODOリストを抽出する"),
        ("draft_email", "ビジネスメールを作成する"),
        ("generate_test", "単体テストコードを生成する"),
        ("explain_code", "コードの動作を解説する"),
        ("csv_to_markdown", "CSVデータをMarkdownの表に変換する"),
    ]
    .into_iter()
    .map(|(id, desc)| DecisionChoice {
        id: id.into(),
        description: desc.into(),
    })
    .collect();

    let _c_9_1 = metrics.run_decision(
        "S9.1",
        &choices16,
        &DecisionUiContext::default(),
        &[],
        "このCSVデータをMarkdownの表に変換して",
        &["csv_to_markdown"],
        &d_llm_cfg,
        &d_cfg,
    );
    let md_tbl = metrics
        .run_lite(
            "S9.1",
            "次のCSVをMarkdownの表に変換してください:\nname,ms\ndecision,197\nlite,6732",
            &lite_config(120, "Markdownの表のみを出力してください。"),
        )
        .expect("S9.1 lite CSV->MD failed");
    assert!(
        md_tbl.contains('|') && md_tbl.contains("---"),
        "Expected Markdown table, got: {md_tbl}"
    );

    let _c_9_2 = metrics.run_decision(
        "S9.2",
        &choices16,
        &DecisionUiContext::default(),
        &[],
        "この設定にセキュリティ上の脆弱性や問題がないか監査して",
        &["security_audit"],
        &d_llm_cfg,
        &d_cfg,
    );

    // Cancellation flag safety check
    let cancel_flag = std::sync::atomic::AtomicBool::new(true);
    let cancel_prompt =
        build_syki_decision_prompt(&choices8, &DecisionUiContext::default(), &[], "hello").unwrap();
    let cancel_res = query_decision_sync_with_options(
        "S9.3",
        &cancel_prompt,
        &choices8,
        "ask_ai",
        &d_llm_cfg,
        &d_cfg,
        Duration::from_secs(5),
        Some(&cancel_flag),
        None,
    );
    assert!(!cancel_res.ok);
    assert_eq!(cancel_res.by, "cancelled");
    assert_eq!(cancel_res.choice_id, "ask_ai");
    println!(
        "  [DECISION][S9.3]     0.0 ms | cancelled safely -> choice={} by={}",
        cancel_res.choice_id, cancel_res.by
    );

    let long_log = "2026-12-06 ERROR timeout 5000ms\n2026-12-06 INFO ok\n2026-12-06 ERROR timeout 5000ms\n2026-12-06 WARN retry\n2026-12-06 ERROR auth_fail\n2026-12-06 ERROR timeout 5000ms";
    let ui_long_log = DecisionUiContext {
        src: "input".into(),
        sel: true,
        file: "logs/app.log".into(),
        content: true,
        pane: "none".into(),
        agent: false,
        sel_text: long_log.into(),
    };
    let _c_9_4 = metrics.run_decision(
        "S9.4",
        &choices8,
        &ui_long_log,
        &[],
        "このログから重複行を除去して集計するワンライナーを作って",
        &["run_cli"],
        &d_llm_cfg,
        &d_cfg,
    );

    // =========================================================================
    // Scenario 10: 知識活用ループ (DB検索 → 設計相談 → ER図 → チェックリスト化)
    // =========================================================================
    println!(
        "\n=== Scenario 10: Knowledge Loop (Search -> Design Q&A -> ER Diagram -> Checklist) ==="
    );
    let ui_db = DecisionUiContext {
        src: "input".into(),
        sel: false,
        file: "docs/db_design.md".into(),
        content: true,
        pane: "none".into(),
        agent: false,
        sel_text: String::new(),
    };
    let _c_10_1 = metrics.run_decision(
        "S10.1",
        &choices8,
        &ui_db,
        &[],
        "前回のDB設計レビューのメモを探して",
        &["search_semantic"],
        &d_llm_cfg,
        &d_cfg,
    );
    let _c_10_2 = metrics.run_decision(
        "S10.2",
        &choices8,
        &ui_db,
        &[],
        "マルチテナントDBでtenant_idを全テーブルに持たせる設計のメリットと注意点は？",
        &["ask_ai"],
        &d_llm_cfg,
        &d_cfg,
    );
    let db_advice = metrics
        .run_lite(
            "S10.2",
            "マルチテナントDBで全テーブルに tenant_id を持たせる設計のメリット1点と注意点1点を簡潔に教えてください。",
            &lite_config(150, "簡潔な日本語で回答してください。"),
        )
        .expect("S10.2 lite DB advice failed");
    assert!(!db_advice.trim().is_empty());

    let _c_10_3 = metrics.run_decision(
        "S10.3",
        &choices8,
        &ui_db,
        &[],
        "Tenant・User・Note の3テーブルのER図をMermaidで描いて",
        &["diagram"],
        &d_llm_cfg,
        &d_cfg,
    );
    let er_diag = metrics
        .run_lite(
            "S10.3",
            "TENANT, USER, NOTE の3テーブルの関連をMermaidの erDiagram で簡潔に描いてください。",
            &lite_config(180, "```mermaid ブロックのみで出力してください。"),
        )
        .expect("S10.3 lite ER diagram failed");
    assert!(
        er_diag.contains("erDiagram") || er_diag.contains("TENANT") || er_diag.contains("mermaid")
    );

    let ui_db_sel = DecisionUiContext {
        sel: true,
        sel_text: db_advice.clone(),
        ..ui_db
    };
    let _c_10_4 = metrics.run_decision(
        "S10.4",
        &choices8,
        &ui_db_sel,
        &[],
        "これを実装タスクの箇条書きチェックリストに整形して",
        &["edit_note"],
        &d_llm_cfg,
        &d_cfg,
    );
    let checklist_md = metrics
        .run_lite(
            "S10.4",
            &format!("次の内容を `- [ ]` 形式の実装チェックリスト3項目に整形してください。\n\n{db_advice}"),
            &lite_config(160, "`- [ ]` 形式の箇条書きのみを出力してください。"),
        )
        .expect("S10.4 lite checklist failed");
    assert!(checklist_md.contains("- [ ]") || checklist_md.contains("- "));

    // =========================================================================
    // Summary Report
    // =========================================================================
    metrics.decision_latencies_ms.sort_by(|a, b| a.total_cmp(b));
    metrics.lite_latencies_ms.sort_by(|a, b| a.total_cmp(b));
    let d_warm = if metrics.decision_latencies_ms.len() > 1 {
        &metrics.decision_latencies_ms[1..]
    } else {
        &metrics.decision_latencies_ms[..]
    };
    let mut d_warm_sorted = d_warm.to_vec();
    d_warm_sorted.sort_by(|a, b| a.total_cmp(b));

    println!("\n=== E2E Scenario Evaluation Summary ===");
    println!(
        "Model+Guard Acc   : {}/{} ({:.1}%)",
        metrics.decision_passes,
        metrics.decision_total,
        (metrics.decision_passes as f64 / metrics.decision_total.max(1) as f64) * 100.0
    );
    println!(
        "Hybrid (8-way) Acc: {}/{} ({:.1}%)",
        metrics.hybrid_passes,
        metrics.hybrid_total,
        (metrics.hybrid_passes as f64 / metrics.hybrid_total.max(1) as f64) * 100.0
    );
    println!(
        "Decision Latency  : all p50={:.1} ms, p95={:.1} ms | warm(excl. first) p50={:.1} ms, p95={:.1} ms, max={:.1} ms",
        percentile_ms(&metrics.decision_latencies_ms, 0.50),
        percentile_ms(&metrics.decision_latencies_ms, 0.95),
        percentile_ms(&d_warm_sorted, 0.50),
        percentile_ms(&d_warm_sorted, 0.95),
        d_warm_sorted.last().copied().unwrap_or(0.0),
    );
    println!(
        "Lite Generations  : {}/{} succeeded | p50={:.1} ms, p95={:.1} ms, max={:.1} ms",
        metrics.lite_passes,
        metrics.lite_total,
        percentile_ms(&metrics.lite_latencies_ms, 0.50),
        percentile_ms(&metrics.lite_latencies_ms, 0.95),
        metrics.lite_latencies_ms.last().copied().unwrap_or(0.0),
    );

    assert_eq!(
        metrics.lite_passes, metrics.lite_total,
        "All lite generation steps must succeed"
    );
    assert_eq!(
        metrics.decision_total, 41,
        "All 41 decision steps must execute"
    );
    assert!(
        percentile_ms(&d_warm_sorted, 0.95) < 1000.0,
        "Decision warm p95 latency should stay under 1000 ms"
    );
}
