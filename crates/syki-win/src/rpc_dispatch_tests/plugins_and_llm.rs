use super::super::*;
use super::{req, temp_env};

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

#[test]
fn dev_mode_hash_change_strips_and_persists_high_risk_revocations() {
    let (root, state) = temp_env("dev-mode-revoke-persist");
    let demo_dir = root.join("plugins").join("demo");
    std::fs::create_dir_all(&demo_dir).unwrap();
    let v1_src = b"export default { id: 'demo', apiVersion: 1, permissions: ['llm', 'pty', 'shell:git'], init() {} };";
    let v2_src = b"export default { id: 'demo', apiVersion: 1, permissions: ['llm', 'pty', 'shell:git'], init() { /* edited */ } };";
    std::fs::write(demo_dir.join("plugin.js"), v1_src).unwrap();

    let h1 = PolicyDecisionEngine::sha256_plugin_dir(&demo_dir).unwrap();
    assert!(
        state
            .dispatch(&req(
                "approvePlugin",
                json!(["demo", h1, ["llm", "pty", "shell:git"]])
            ))
            .ok
    );
    assert_eq!(
        state
            .dispatch(&req("setPluginDevMode", json!(["demo", true])))
            .result
            .unwrap(),
        true
    );

    let roots = crate::ext_store::ExtRoots::new(None, root.clone(), false);
    let unmodified = roots
        .list_plugins()
        .into_iter()
        .find(|p| p["id"] == "demo")
        .expect("demo plugin listed");
    assert_eq!(
        unmodified["grantedPermissions"],
        json!(["llm", "pty", "shell:git"])
    );

    // Modify plugin.js under dev mode: even before reload/load evaluation, list_plugins strips high-risk permissions.
    std::fs::write(demo_dir.join("plugin.js"), v2_src).unwrap();
    let h2 = PolicyDecisionEngine::sha256_plugin_dir(&demo_dir).unwrap();
    let modified_before_eval = roots
        .list_plugins()
        .into_iter()
        .find(|p| p["id"] == "demo")
        .expect("demo plugin listed");
    assert_eq!(modified_before_eval["grantedPermissions"], json!(["llm"]));

    // Reload evaluation allows dev mode and persists stripped permissions to trust-registry.json.
    let reload_decision = state.evaluate_plugin_reload_policy("demo", &demo_dir);
    assert_eq!(reload_decision.verdict, PolicyVerdict::Allow);
    assert_eq!(reload_decision.rule_id, "plugin.reload.dev_mode_allowed");

    let persisted_after_reload: TrustRegistry =
        serde_json::from_str(&std::fs::read_to_string(root.join("trust-registry.json")).unwrap())
            .unwrap();
    let reload_perms = persisted_after_reload.granted_permissions_for_hash("demo", &h2);
    assert!(!reload_perms
        .iter()
        .any(|p| p == "pty" || p.starts_with("shell:")));
    assert_eq!(reload_perms, vec!["llm".to_string()]);
    // Reverting to original hash still keeps high-risk permissions revoked until explicit re-approval.
    assert_eq!(
        persisted_after_reload.granted_permissions_for_hash("demo", &h1),
        vec!["llm".to_string()]
    );

    // Re-approve at h2 with high-risk permissions, edit again, and verify evaluatePluginLoad also persists revocation.
    assert!(
        state
            .dispatch(&req(
                "approvePlugin",
                json!(["demo", h2, ["llm", "pty", "shell:git"]])
            ))
            .ok
    );
    std::fs::write(demo_dir.join("plugin.js"), v1_src).unwrap();
    let load_resp = state
        .dispatch(&req("evaluatePluginLoad", json!(["demo"])))
        .result
        .unwrap();
    assert_eq!(load_resp["allowed"], true);
    assert_eq!(load_resp["ruleId"], "plugin.load.dev_mode_hash_changed");
    assert_eq!(load_resp["grantedPermissions"], json!(["llm"]));

    let persisted_after_load: TrustRegistry =
        serde_json::from_str(&std::fs::read_to_string(root.join("trust-registry.json")).unwrap())
            .unwrap();
    assert_eq!(
        persisted_after_load.granted_permissions_for_hash("demo", &h1),
        vec!["llm".to_string()]
    );
    assert_eq!(
        persisted_after_load.granted_permissions_for_hash("demo", &h2),
        vec!["llm".to_string()]
    );

    let listed_after_load = roots
        .list_plugins()
        .into_iter()
        .find(|p| p["id"] == "demo")
        .expect("demo plugin listed");
    assert_eq!(listed_after_load["grantedPermissions"], json!(["llm"]));

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn list_plugins_rpc_verifies_trust_and_uses_blocking_lane() {
    assert_eq!(classify_rpc_lane("listPlugins"), RpcLane::Blocking);
    assert_eq!(classify_rpc_lane("openPluginsFolder"), RpcLane::Blocking);
    let (root, state) = temp_env("list_plugins_rpc");

    let empty_resp = state.dispatch(&req("listPlugins", json!({})));
    assert!(empty_resp.ok);
    assert_eq!(empty_resp.result, Some(json!([])));

    let plugin_dir = root.join("plugins").join("post-paint-demo");
    std::fs::create_dir_all(&plugin_dir).unwrap();
    std::fs::write(
        plugin_dir.join("plugin.js"),
        b"export default { id: 'post-paint-demo', permissions: ['llm'], init() {} };",
    )
    .unwrap();

    // Untrusted plugin has no granted permissions.
    let resp_untrusted = state.dispatch(&req("listPlugins", json!({})));
    assert!(resp_untrusted.ok);
    let items = resp_untrusted
        .result
        .expect("listPlugins result")
        .as_array()
        .expect("array")
        .clone();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["id"], "post-paint-demo");
    assert_eq!(items[0]["grantedPermissions"], json!([]));

    // Approve exact directory hash -> listPlugins reflects granted permissions.
    let sha = PolicyDecisionEngine::sha256_plugin_dir(&plugin_dir).unwrap();
    let approve = state.dispatch(&req(
        "approvePlugin",
        json!(["post-paint-demo", sha, ["llm"]]),
    ));
    assert!(approve.ok);

    let resp_trusted = state.dispatch(&req("listPlugins", json!({})));
    assert!(resp_trusted.ok);
    let trusted_items = resp_trusted
        .result
        .expect("listPlugins trusted result")
        .as_array()
        .expect("array")
        .clone();
    assert_eq!(trusted_items[0]["grantedPermissions"], json!(["llm"]));

    // Tampering plugin.js invalidates grantedPermissions on subsequent listPlugins.
    std::fs::write(
        plugin_dir.join("plugin.js"),
        b"export default { id: 'post-paint-demo', permissions: ['llm'], init() { /* tampered */ } };",
    )
    .unwrap();
    let resp_tampered = state.dispatch(&req("listPlugins", json!({})));
    assert!(resp_tampered.ok);
    let tampered_items = resp_tampered
        .result
        .expect("listPlugins tampered result")
        .as_array()
        .expect("array")
        .clone();
    assert_eq!(tampered_items[0]["grantedPermissions"], json!([]));

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn concurrent_plugin_trust_updates_persist_latest_state_and_do_not_block_in_memory_checks() {
    let (root, state) = temp_env("concurrent-trust-registry");
    let state = Arc::new(state);
    assert_eq!(classify_rpc_lane("revokePlugin"), RpcLane::Io);

    // 1. Holding trust_persist_lock (simulating slow disk write) must NOT block in-memory policy checks.
    let persist_guard = state.trust_persist_lock.lock().unwrap();
    let (eval_tx, eval_rx) = std::sync::mpsc::channel();
    let st_eval = Arc::clone(&state);
    let eval_thread = std::thread::spawn(move || {
        let decision = st_eval.evaluate_rpc_plugin_run_policy("demo", "demo.cmd", true);
        let _ = eval_tx.send(decision.verdict);
    });
    assert!(
        eval_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .is_ok(),
        "in-memory policy check must not block while trust persistence lock is held"
    );
    eval_thread.join().unwrap();
    drop(persist_guard);

    // 2. Rapid concurrent alternating approvals, revocations, dev-mode, program, and PTY approvals.
    let demo_dir = root.join("plugins").join("demo");
    std::fs::create_dir_all(&demo_dir).unwrap();
    std::fs::write(demo_dir.join("plugin.js"), "export default { id: 'demo' };").unwrap();
    let digest = PolicyDecisionEngine::sha256_plugin_dir(&demo_dir).unwrap();

    let barrier = Arc::new(std::sync::Barrier::new(4));
    std::thread::scope(|s| {
        let st1 = Arc::clone(&state);
        let b1 = Arc::clone(&barrier);
        let d1 = digest.clone();
        s.spawn(move || {
            b1.wait();
            for _ in 0..12 {
                let _ = st1.dispatch(&req("approvePlugin", json!(["demo", d1, ["llm"]])));
                let _ = st1.dispatch(&req("setPluginDevMode", json!(["demo", true])));
            }
        });
        let st2 = Arc::clone(&state);
        let b2 = Arc::clone(&barrier);
        s.spawn(move || {
            b2.wait();
            for _ in 0..12 {
                let _ = st2.dispatch(&req("revokePlugin", json!(["demo"])));
            }
        });
        let st3 = Arc::clone(&state);
        let b3 = Arc::clone(&barrier);
        s.spawn(move || {
            b3.wait();
            for i in 0..10 {
                let _ = st3.dispatch(&req("approveProgram", json!([format!("tool{i}")])));
            }
        });
        let st4 = Arc::clone(&state);
        let b4 = Arc::clone(&barrier);
        s.spawn(move || {
            b4.wait();
            let _ = st4.dispatch(&req("approvePty", json!([])));
        });
    });

    // Final explicit revoke after concurrent storm must survive restart.
    let _ = state.dispatch(&req("approvePlugin", json!(["demo", digest, ["llm"]])));
    let revoke_resp = state.dispatch(&req("revokePlugin", json!(["demo"])));
    assert!(revoke_resp.ok);

    let in_memory_json = serde_json::to_value(state.policy.lock().unwrap().registry()).unwrap();
    let disk_raw = std::fs::read_to_string(root.join("trust-registry.json")).unwrap();
    let disk_json: Value = serde_json::from_str(&disk_raw).unwrap();
    assert_eq!(
        disk_json, in_memory_json,
        "trust-registry.json on disk must match final in-memory policy state"
    );

    // Simulate restart: revoked plugin must remain revoked.
    let restarted = CoreState::new(
        RuntimeEnv {
            data_dir: root.clone(),
            instance_id: "test-restart".to_string(),
        },
        None,
    );
    let eval_after_restart = restarted.dispatch(&req("evaluatePluginLoad", json!(["demo"])));
    assert!(eval_after_restart.ok);
    assert_eq!(eval_after_restart.result.unwrap()["allowed"], json!(false));

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn trust_persistence_failure_during_load_and_reload_is_surfaced_and_audited() {
    let (root, state) = temp_env("trust-persist-error");
    let demo_dir = root.join("plugins").join("demo");
    std::fs::create_dir_all(&demo_dir).unwrap();
    std::fs::write(demo_dir.join("plugin.js"), "export default { v: 1 };").unwrap();
    let h1 = PolicyDecisionEngine::sha256_plugin_dir(&demo_dir).unwrap();
    assert!(
        state
            .dispatch(&req("approvePlugin", json!(["demo", h1, ["llm"]])))
            .ok
    );

    // Tamper with plugin and make trust-registry.json unwritable by replacing it with a directory.
    std::fs::write(demo_dir.join("plugin.js"), "export default { v: 2 };").unwrap();
    let trust_path = root.join("trust-registry.json");
    let _ = std::fs::remove_file(&trust_path);
    std::fs::create_dir_all(&trust_path).unwrap();

    let load_resp = state.dispatch(&req("evaluatePluginLoad", json!(["demo"])));
    assert!(load_resp.ok);
    let load_res = load_resp.result.unwrap();
    assert_eq!(load_res["ruleId"], json!("plugin.load.hash_mismatch"));
    assert!(
        load_res["persistError"]
            .as_str()
            .map(|s| !s.is_empty())
            .unwrap_or(false),
        "evaluatePluginLoad must surface persistError on trust write failure: {load_res:?}"
    );
    let audit_after_load = state.policy.lock().unwrap().audit_log();
    assert!(
        audit_after_load
            .iter()
            .any(|d| d.rule_id == "trust.persist.failed"),
        "audit log must record trust.persist.failed on load"
    );

    // Re-approve in memory at h2, tamper to v3, and verify reload evaluation also records failure.
    let h2 = PolicyDecisionEngine::sha256_plugin_dir(&demo_dir).unwrap();
    {
        let mut engine = state.policy.lock().unwrap();
        engine.approve_plugin_with_permissions("demo", &h2, &["llm".to_string()]);
    }
    std::fs::write(demo_dir.join("plugin.js"), "export default { v: 3 };").unwrap();
    let before_count = state
        .policy
        .lock()
        .unwrap()
        .audit_log()
        .iter()
        .filter(|d| d.rule_id == "trust.persist.failed")
        .count();
    let reload_decision = state.evaluate_plugin_reload_policy("demo", &demo_dir);
    assert_eq!(reload_decision.rule_id, "plugin.reload.hash_changed");
    let after_count = state
        .policy
        .lock()
        .unwrap()
        .audit_log()
        .iter()
        .filter(|d| d.rule_id == "trust.persist.failed")
        .count();
    assert_eq!(
        after_count,
        before_count + 1,
        "evaluate_plugin_reload_policy must record trust.persist.failed when save fails"
    );

    let _ = std::fs::remove_dir_all(root);
}
