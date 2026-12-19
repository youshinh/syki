use super::*;

#[test]
fn cancel_llm_request_and_plugin_trust_and_theme_cache_rpc() {
    let (root, state) = temp_env("cancel-trust-theme");

    // cancelLLMRequest returns false for unknown id, true for active registered id
    let miss = state.dispatch(&req("cancelLLMRequest", json!(["nonexistent-req"])));
    assert!(miss.ok);
    assert_eq!(miss.result.unwrap(), false);

    let flag = state.llm_cancel.register("active-req-1");
    let hit = state.dispatch(&req("cancelLLMRequest", json!(["active-req-1"])));
    assert!(hit.ok);
    assert_eq!(hit.result.unwrap(), true);
    assert!(flag.load(std::sync::atomic::Ordering::SeqCst));
    state.llm_cancel.finish("active-req-1");

    // approvePlugin + setPluginDevMode
    let dev_before = state.dispatch(&req("setPluginDevMode", json!(["demo-plugin", true])));
    assert!(dev_before.ok);
    assert_eq!(dev_before.result.unwrap(), false);

    let approve = state.dispatch(&req("approvePlugin", json!(["demo-plugin", "deadbeef"])));
    assert!(approve.ok);
    let dev_after = state.dispatch(&req("setPluginDevMode", json!(["demo-plugin", true])));
    assert!(dev_after.ok);
    assert_eq!(dev_after.result.unwrap(), true);

    // approvePlugin with permissions + evaluatePluginLoad hash verification
    let perm_dir = root.join("plugins").join("perm-plugin");
    std::fs::create_dir_all(&perm_dir).unwrap();
    let v1_code = b"export default { id: 'perm-plugin', apiVersion: 1, permissions: ['llm', '*'], init() {} };";
    std::fs::write(perm_dir.join("plugin.js"), v1_code).unwrap();
    let eval_ask = state.dispatch(&req("evaluatePluginLoad", json!(["perm-plugin"])));
    assert!(eval_ask.ok);
    let ask_val = eval_ask.result.unwrap();
    assert_eq!(ask_val["allowed"], false);
    assert_eq!(ask_val["verdict"], "ask");
    assert_eq!(ask_val["requestedPermissions"], json!(["llm"]));
    assert_eq!(ask_val["grantedPermissions"], json!([]));
    let sha1 = ask_val["sha256"].as_str().unwrap().to_string();

    let approve_perms = state.dispatch(&req(
        "approvePlugin",
        json!(["perm-plugin", sha1, ["llm", "*", "shell:git"]]),
    ));
    assert!(approve_perms.ok);

    let eval_ok = state.dispatch(&req("evaluatePluginLoad", json!(["perm-plugin"])));
    assert!(eval_ok.ok);
    let ok_val = eval_ok.result.unwrap();
    assert_eq!(ok_val["allowed"], true);
    assert_eq!(ok_val["grantedPermissions"], json!(["llm", "shell:git"]));

    // revokePlugin removes trust and resets evaluatePluginLoad to ask
    let revoke_ok = state.dispatch(&req("revokePlugin", json!(["perm-plugin"])));
    assert!(revoke_ok.ok);
    assert_eq!(revoke_ok.result.unwrap(), true);
    let revoke_again = state.dispatch(&req("revokePlugin", json!(["perm-plugin"])));
    assert!(revoke_again.ok);
    assert_eq!(revoke_again.result.unwrap(), false);
    let eval_after_revoke = state.dispatch(&req("evaluatePluginLoad", json!(["perm-plugin"])));
    assert!(eval_after_revoke.ok);
    let revoked_val = eval_after_revoke.result.unwrap();
    assert_eq!(revoked_val["allowed"], false);
    assert_eq!(revoked_val["verdict"], "ask");
    assert_eq!(revoked_val["grantedPermissions"], json!([]));
    // Re-approve so subsequent checks in this test keep working
    let reapprove_perms = state.dispatch(&req(
        "approvePlugin",
        json!(["perm-plugin", sha1, ["llm", "*", "shell:git"]]),
    ));
    assert!(reapprove_perms.ok);

    // Tampering plugin.js invalidates stored permissions and requires re-approval.
    std::fs::write(
        perm_dir.join("plugin.js"),
        b"export default { id: 'perm-plugin', init() { /* v2 */ } };",
    )
    .unwrap();
    let eval_tampered = state.dispatch(&req("evaluatePluginLoad", json!(["perm-plugin"])));
    assert!(eval_tampered.ok);
    let tampered_val = eval_tampered.result.unwrap();
    assert_eq!(tampered_val["allowed"], false);
    assert_eq!(tampered_val["verdict"], "ask");
    assert_eq!(tampered_val["ruleId"], "plugin.load.hash_mismatch");
    assert_eq!(tampered_val["grantedPermissions"], json!([]));

    // Multi-file plugin tampering: modifying sibling helper.js, nested module, or manifest.json
    // without editing plugin.js must invalidate trust across list_plugins, evaluatePluginLoad,
    // and evaluate_plugin_reload_policy.
    let demo_dir = root.join("plugins").join("demo");
    std::fs::create_dir_all(demo_dir.join("nested")).unwrap();
    std::fs::write(
        demo_dir.join("plugin.js"),
        b"import { tag } from './helper.js'; export default { id: 'demo', apiVersion: 1, init() { return tag; } };",
    )
    .unwrap();
    std::fs::write(
        demo_dir.join("helper.js"),
        b"export const tag = 'v1-approved';",
    )
    .unwrap();
    std::fs::write(
        demo_dir.join("nested").join("util.js"),
        b"export const v = 1;",
    )
    .unwrap();
    std::fs::write(
        demo_dir.join("manifest.json"),
        r#"{"permissions": ["llm"]}"#,
    )
    .unwrap();

    let demo_ask = state
        .dispatch(&req("evaluatePluginLoad", json!(["demo"])))
        .result
        .unwrap();
    assert_eq!(demo_ask["verdict"], "ask");
    let demo_sha1 = demo_ask["sha256"].as_str().unwrap().to_string();
    assert!(
        state
            .dispatch(&req("approvePlugin", json!(["demo", demo_sha1, ["llm"]])))
            .ok
    );

    let roots = crate::ext_store::ExtRoots::new(None, root.clone(), false);
    let demo_entry = roots
        .list_plugins()
        .into_iter()
        .find(|p| p["id"] == "demo")
        .expect("demo plugin listed");
    assert_eq!(demo_entry["grantedPermissions"], json!(["llm"]));
    assert_eq!(
        state
            .evaluate_plugin_reload_policy("demo", &demo_dir)
            .verdict,
        PolicyVerdict::Allow
    );

    // Overwrite helper.js without editing plugin.js
    std::fs::write(
        demo_dir.join("helper.js"),
        b"export const tag = 'v2-modified-unverified';",
    )
    .unwrap();
    let demo_entry_tampered = roots
        .list_plugins()
        .into_iter()
        .find(|p| p["id"] == "demo")
        .expect("demo plugin listed");
    assert_eq!(demo_entry_tampered["grantedPermissions"], json!([]));

    let demo_load_tampered = state
        .dispatch(&req("evaluatePluginLoad", json!(["demo"])))
        .result
        .unwrap();
    assert_eq!(demo_load_tampered["allowed"], false);
    assert_eq!(demo_load_tampered["verdict"], "ask");
    assert_eq!(demo_load_tampered["ruleId"], "plugin.load.hash_mismatch");
    assert_eq!(demo_load_tampered["grantedPermissions"], json!([]));

    let demo_reload_tampered = state.evaluate_plugin_reload_policy("demo", &demo_dir);
    assert_eq!(demo_reload_tampered.verdict, PolicyVerdict::Ask);
    assert_eq!(demo_reload_tampered.rule_id, "plugin.reload.hash_changed");

    // Re-approve, then tamper nested/util.js and manifest.json
    let demo_sha2 = demo_load_tampered["sha256"].as_str().unwrap().to_string();
    assert!(
        state
            .dispatch(&req("approvePlugin", json!(["demo", demo_sha2, ["llm"]])))
            .ok
    );
    std::fs::write(
        demo_dir.join("nested").join("util.js"),
        b"export const v = 2;",
    )
    .unwrap();
    let nested_tampered = state
        .dispatch(&req("evaluatePluginLoad", json!(["demo"])))
        .result
        .unwrap();
    assert_eq!(nested_tampered["verdict"], "ask");
    assert_eq!(nested_tampered["ruleId"], "plugin.load.hash_mismatch");
    assert_eq!(nested_tampered["grantedPermissions"], json!([]));

    let demo_sha3 = nested_tampered["sha256"].as_str().unwrap().to_string();
    assert!(
        state
            .dispatch(&req("approvePlugin", json!(["demo", demo_sha3, ["llm"]])))
            .ok
    );
    std::fs::write(
        demo_dir.join("manifest.json"),
        r#"{"permissions": ["llm", "pty"]}"#,
    )
    .unwrap();
    let manifest_tampered = state
        .dispatch(&req("evaluatePluginLoad", json!(["demo"])))
        .result
        .unwrap();
    assert_eq!(manifest_tampered["verdict"], "ask");
    assert_eq!(manifest_tampered["ruleId"], "plugin.load.hash_mismatch");
    assert_eq!(manifest_tampered["grantedPermissions"], json!([]));

    // Dev-mode opt-in for an already-trusted plugin continues to allow edits without re-prompt.
    let demo_sha4 = manifest_tampered["sha256"].as_str().unwrap().to_string();
    assert!(
        state
            .dispatch(&req("approvePlugin", json!(["demo", demo_sha4, ["llm"]])))
            .ok
    );
    assert_eq!(
        state
            .dispatch(&req("setPluginDevMode", json!(["demo", true])))
            .result
            .unwrap(),
        true
    );
    std::fs::write(
        demo_dir.join("helper.js"),
        b"export const tag = 'v3-dev-mode';",
    )
    .unwrap();
    let dev_load = state
        .dispatch(&req("evaluatePluginLoad", json!(["demo"])))
        .result
        .unwrap();
    assert_eq!(dev_load["allowed"], true);
    assert_eq!(dev_load["grantedPermissions"], json!(["llm"]));
    assert_eq!(
        state
            .evaluate_plugin_reload_policy("demo", &demo_dir)
            .verdict,
        PolicyVerdict::Allow
    );

    // saveQcThemeCache writes atomic JSON
    let saved = state.dispatch(&req(
        "saveQcThemeCache",
        json!([{ "theme": "dark", "bg": "#111111" }]),
    ));
    assert!(saved.ok);
    let raw = std::fs::read_to_string(root.join("qc-theme-cache.json")).unwrap();
    assert!(raw.contains("\"dark\""));

    // appendEditLedger respects opt-in general.editLedger (default false)
    let disabled = state.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"test-1","outcome":"accepted"}"#]),
    ));
    assert!(disabled.ok);
    assert_eq!(disabled.result.unwrap()["written"], false);
    assert!(!root.join("edit_ledger.jsonl").exists());

    let _ = state.dispatch(&req(
        "saveConfig",
        json!([r#"{"general":{"editLedger":true}}"#]),
    ));
    let enabled = state.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"test-2","outcome":"edited","edit_ratio":0.25}"#]),
    ));
    assert!(enabled.ok);
    assert_eq!(enabled.result.unwrap()["written"], true);
    let ledger_raw = std::fs::read_to_string(root.join("edit_ledger.jsonl")).unwrap();
    assert!(ledger_raw.contains("\"test-2\""));

    // getNerveState empty default
    let nerve_empty = state.dispatch(&req("getNerveState", json!([])));
    assert!(nerve_empty.ok);
    let nerve_empty_res = nerve_empty.result.unwrap();
    assert_eq!(nerve_empty_res["tsv"], "");
    assert_eq!(nerve_empty_res["metaJson"], "{}");
    assert_eq!(nerve_empty_res["exists"], false);

    // saveNerveState invalid JSON errors
    let bad_meta = state.dispatch(&req("saveNerveState", json!(["a\tb", "{not-json"])));
    assert!(!bad_meta.ok);
    let bad_hist = state.dispatch(&req(
        "saveNerveState",
        json!(["a\tb", r#"{"v":1}"#, "{bad-hist"]),
    ));
    assert!(!bad_hist.ok);

    // saveNerveState -> getNerveState roundtrip + nerve_history.jsonl append
    let saved_nerve = state.dispatch(&req(
        "saveNerveState",
        json!([
            "id\tname\n1\talpha",
            r#"{"version":1,"count":1}"#,
            r#"{"ts":"2026-12-03T00:00:00Z","op":"save"}"#
        ]),
    ));
    assert!(saved_nerve.ok);
    assert_eq!(saved_nerve.result.unwrap()["saved"], true);

    let nerve_loaded = state.dispatch(&req("getNerveState", json!([])));
    assert!(nerve_loaded.ok);
    let nerve_loaded_res = nerve_loaded.result.unwrap();
    assert_eq!(nerve_loaded_res["tsv"], "id\tname\n1\talpha");
    assert_eq!(nerve_loaded_res["metaJson"], r#"{"version":1,"count":1}"#);
    assert_eq!(nerve_loaded_res["exists"], true);

    let history_raw = std::fs::read_to_string(root.join("nerve_history.jsonl")).unwrap();
    assert!(history_raw.contains(r#""op":"save""#));

    let _ = std::fs::remove_dir_all(root);
}
