//! End-to-End tests for `syki-filter` Layer 2 PII pipeline via `CoreState::dispatch`:
//! 1. `getPiiModelStatus` RPC contract
//! 2. Fail-Closed enforcement when `manifest.json` SHA-256 mismatches
//! 3. Live ONNX inference via `extractPiiSpans` with emoji/Japanese UTF-16 offset verification
//! 4. `removePiiFilter` cleanup and status reset

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use syki_core::rpc::{RpcRequest, RuntimeEnv};
use syki_win::rpc_dispatch::CoreState;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn rpc_req(id: &str, method: &str, params: Value) -> RpcRequest {
    RpcRequest {
        id: id.to_string(),
        method: method.to_string(),
        params,
    }
}

#[test]
fn pii_filter_e2e_fail_closed_and_live_rpc() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("syki-pii-e2e-{nanos}"));
    let pii_dir = root.join("pii");
    std::fs::create_dir_all(&pii_dir).unwrap();

    let dll =
        Path::new(r"C:\Users\yoush\.venv-train\Lib\site-packages\onnxruntime\capi\onnxruntime.dll");
    if dll.is_file() {
        std::env::set_var("SYKI_ORT_DLL_PATH", dll);
    }

    let state = CoreState::new(
        RuntimeEnv {
            data_dir: root.clone(),
            instance_id: format!("pii-e2e-{nanos}"),
        },
        None,
    );

    // 1. Fail-Closed test: corrupted manifest SHA-256 must reject inference
    std::fs::write(pii_dir.join("model_int8_full.onnx"), b"fake-onnx-bytes").unwrap();
    std::fs::write(pii_dir.join("tokenizer.json"), b"{}").unwrap();
    std::fs::write(
        pii_dir.join("manifest.json"),
        r#"{"sha256":"0000000000000000000000000000000000000000000000000000000000000000"}"#,
    )
    .unwrap();

    let status_bad = state.dispatch(&rpc_req("p1", "getPiiModelStatus", json!([])));
    assert!(status_bad.ok, "getPiiModelStatus should succeed");
    assert_eq!(status_bad.result.unwrap()["installed"], true);

    let fail_closed = state.dispatch(&rpc_req(
        "p2",
        "extractPiiSpans",
        json!(["株式会社テストの山田太郎様へ連絡"]),
    ));
    assert!(
        !fail_closed.ok,
        "extractPiiSpans MUST fail-closed on SHA-256 mismatch"
    );
    let err_msg = fail_closed.error.unwrap_or_default();
    assert!(
        err_msg.contains("SHA-256 mismatch"),
        "Expected SHA-256 mismatch error, got: {err_msg}"
    );

    // 2. removePiiFilter cleanup
    let rm_res = state.dispatch(&rpc_req("p3", "removePiiFilter", json!([])));
    assert!(rm_res.ok, "removePiiFilter failed: {:?}", rm_res.error);
    assert!(!pii_dir.join("model_int8_full.onnx").exists());

    // 3. Live ONNX inference via dev workspace artifacts (if present)
    let repo = repo_root();
    let dev_model = repo.join("tools/pii/artifacts/bilingual_modernbert/onnx/model_int8_full.onnx");
    let dev_tok = repo.join("tools/pii/artifacts/bilingual_modernbert/best/tokenizer.json");
    if dev_model.is_file() && dev_tok.is_file() && dll.is_file() {
        let orig_cwd = std::env::current_dir().unwrap();
        std::env::set_current_dir(&repo).unwrap();

        let status_live = state.dispatch(&rpc_req("p4", "getPiiModelStatus", json!([])));
        assert!(status_live.ok);
        assert_eq!(status_live.result.as_ref().unwrap()["available"], true);

        let text = "🚀株式会社銀河ソフトの山田太郎様（東京都渋谷区道玄坂1-12-1）へ受注番号ORD-2026-998を送付";
        let res = state.dispatch(&rpc_req("p5", "extractPiiSpans", json!([text])));
        assert!(res.ok, "Live extractPiiSpans failed: {:?}", res.error);
        let spans = res.result.unwrap();
        let arr = spans.as_array().expect("spans must be array");
        assert!(!arr.is_empty(), "Expected extracted PII spans, got empty");

        // Verify UTF-16 slice fidelity (including surrogate-pair 🚀 at start)
        let u16_units: Vec<u16> = text.encode_utf16().collect();
        for sp in arr {
            let s = sp["start"].as_u64().unwrap() as usize;
            let e = sp["end"].as_u64().unwrap() as usize;
            let decoded = String::from_utf16(&u16_units[s..e]).unwrap();
            assert_eq!(
                decoded,
                sp["text"].as_str().unwrap(),
                "UTF-16 offset mismatch"
            );
        }

        assert!(
            arr.iter()
                .any(|sp| sp["label"] == "ORG"
                    && sp["text"].as_str().unwrap().contains("銀河ソフト")),
            "Expected ORG span, got: {spans}"
        );
        assert!(
            arr.iter()
                .any(|sp| sp["label"] == "PER" && sp["text"] == "山田太郎"),
            "Expected PER span without honorific '様', got: {spans}"
        );
        assert!(
            arr.iter()
                .any(|sp| sp["label"] == "LOC" && sp["text"].as_str().unwrap().contains("道玄坂")),
            "Expected LOC span, got: {spans}"
        );

        // English PII E2E verification (trimmed Metaspace leading spaces)
        let en_text =
            "Hi John Smith from Acme Corporation, please check order ORD-2026-551 on Rust backend.";
        let en_res = state.dispatch(&rpc_req("p6", "extractPiiSpans", json!([en_text])));
        std::env::set_current_dir(orig_cwd).unwrap();
        assert!(
            en_res.ok,
            "English extractPiiSpans failed: {:?}",
            en_res.error
        );
        let en_spans = en_res.result.unwrap();
        let en_arr = en_spans.as_array().expect("en spans must be array");
        assert!(
            en_arr
                .iter()
                .any(|sp| sp["label"] == "PER" && sp["text"] == "John Smith"),
            "Expected trimmed EN PER 'John Smith', got: {en_spans}"
        );
        assert!(
            en_arr
                .iter()
                .any(|sp| sp["label"] == "ORG" && sp["text"] == "Acme Corporation"),
            "Expected trimmed EN ORG 'Acme Corporation', got: {en_spans}"
        );
        assert!(
            en_arr
                .iter()
                .any(|sp| sp["label"] == "ID" && sp["text"] == "ORD-2026-551"),
            "Expected EN ID 'ORD-2026-551', got: {en_spans}"
        );
    }

    let _ = std::fs::remove_dir_all(&root);
}
