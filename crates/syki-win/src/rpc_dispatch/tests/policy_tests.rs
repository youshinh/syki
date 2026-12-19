#[allow(unused_imports)]
use super::*;

#[test]
fn pty_write_decodes_base64_and_streams_conpty_output() {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;

    let (root, state) = temp_env("pty-b64");
    let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
    state.set_event_sender(Arc::new(move |ev| {
        let _ = tx.send(ev);
    }));

    let denied = state.dispatch(&req(
        "ptyStartWithOptions",
        json!(["rpc-pty-1", "cmd", ".", "Test", "", false, 80, 24]),
    ));
    assert!(
        !denied.ok,
        "ptyStartWithOptions must be blocked when allow_pty is false"
    );

    let approved = state.dispatch(&req("approvePty", json!([])));
    assert!(approved.ok, "approvePty must succeed: {:?}", approved.error);
    let saved_trust =
        std::fs::read_to_string(state.env.data_dir.join("trust-registry.json")).unwrap();
    assert!(
        saved_trust.contains("\"allowPty\": true"),
        "allowPty must be persisted: {saved_trust}"
    );

    let started = state.dispatch(&req(
        "ptyStartWithOptions",
        json!(["rpc-pty-1", "cmd", ".", "Test", "", false, 80, 24]),
    ));
    assert!(started.ok);

    std::thread::sleep(Duration::from_millis(200));
    let cmd_b64 = STANDARD.encode(b"echo SYKI_B64_OK\r\n");
    let wrote = state.dispatch(&req("ptyWrite", json!(["rpc-pty-1", cmd_b64])));
    assert!(wrote.ok);

    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut combined = String::new();
    while std::time::Instant::now() < deadline {
        if let Ok(ev) = rx.recv_timeout(Duration::from_millis(150)) {
            if ev.topic == "pty:data" {
                if let Some(b64) = ev.payload["b64"].as_str() {
                    if let Ok(bytes) = STANDARD.decode(b64.as_bytes()) {
                        combined.push_str(&String::from_utf8_lossy(&bytes));
                        if combined.contains("SYKI_B64_OK") {
                            break;
                        }
                    }
                }
            }
        }
    }
    assert!(combined.contains("SYKI_B64_OK"), "got: {combined}");
    assert!(state.dispatch(&req("ptyClose", json!(["rpc-pty-1"]))).ok);
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn run_program_policy_denies_shell_host_asks_unknown_and_allows_approved() {
    let (root, state) = temp_env("policy-program");

    // 1. Unapproved shell host interpreter must be Deny and not executed
    let denied_prog = concat!("power", "shell.exe");
    let denied = state.dispatch(&req(
        "runProgramAsync",
        json!(["req-ps", denied_prog, ["-Command", "echo hi"], ""]),
    ));
    assert!(denied.ok);
    let denied_val = denied.result.unwrap();
    assert_eq!(denied_val["allowed"], false);
    assert_eq!(denied_val["decision"]["verdict"], "deny");

    // 2. Unapproved non-denied program must be Ask and not executed
    let asked = state.dispatch(&req(
        "runProgramAsync",
        json!(["req-git", "git", ["--version"], ""]),
    ));
    assert!(asked.ok);
    let asked_val = asked.result.unwrap();
    assert_eq!(asked_val["allowed"], false);
    assert_eq!(asked_val["decision"]["verdict"], "ask");

    // 3. Approve program and verify execution is allowed and persists to trust-registry.json
    let approved = state.dispatch(&req("approveProgram", json!(["where.exe"])));
    assert!(approved.ok);
    assert!(root.join("trust-registry.json").exists());

    let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
    state.set_event_sender(Arc::new(move |ev| {
        let _ = tx.send(ev);
    }));
    let allowed = state.dispatch(&req(
        "runProgramAsync",
        json!(["req-where", "where.exe", ["cmd.exe"], ""]),
    ));
    assert!(allowed.ok);
    let allowed_val = allowed.result.unwrap();
    assert_eq!(allowed_val["allowed"], true);
    assert_eq!(allowed_val["decision"]["verdict"], "allow");

    let ev = rx
        .recv_timeout(Duration::from_secs(5))
        .expect("cli:result event");
    assert_eq!(ev.topic, "cli:result");
    assert_eq!(ev.payload["reqId"], "req-where");
    assert_eq!(ev.payload["result"]["exitCode"], 0);

    // 4. Policy audit log must record all 3 evaluations
    let audit = state.dispatch(&req("getPolicyAuditLog", json!([])));
    assert!(audit.ok);
    let entries = audit.result.unwrap();
    let arr = entries.as_array().expect("audit log array");
    assert!(arr.len() >= 3);
    assert_eq!(arr[0]["verdict"], "deny");
    assert_eq!(arr[1]["verdict"], "ask");
    assert_eq!(arr[2]["verdict"], "allow");

    let _ = std::fs::remove_dir_all(root);
}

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
fn shell_pipe_rpc_enforces_policy_audit_and_evasion_blocks() {
    let (root, state) = temp_env("policy-shell-pipe");

    // 1. Unapproved shell syntax / cmd.exe built-in must be Deny on both sync and async.
    let sync_shell = state.dispatch(&req("runCommandFilter", json!(["echo hi", ""])));
    assert!(sync_shell.ok);
    let sync_shell_val = sync_shell.result.unwrap();
    assert_eq!(sync_shell_val["allowed"], false);
    assert_eq!(sync_shell_val["decision"]["verdict"], "deny");
    assert_eq!(sync_shell_val["decision"]["subject"], "cmd.exe");
    assert_eq!(sync_shell_val["exitCode"], 126);

    let async_shell = state.dispatch(&req(
        "runCommandFilterAsync",
        json!(["req-shell", "findstr a | sort", "a\nb\n"]),
    ));
    assert!(async_shell.ok);
    let async_shell_val = async_shell.result.unwrap();
    assert_eq!(async_shell_val["allowed"], false);
    assert_eq!(async_shell_val["decision"]["verdict"], "deny");
    assert_eq!(async_shell_val["decision"]["subject"], "cmd.exe");

    // 2. Unapproved direct program must be Ask and not executed.
    let ask_sync = state.dispatch(&req(
        "runCommandFilter",
        json!(["findstr /i world", "hello\nworld\n"]),
    ));
    assert!(ask_sync.ok);
    let ask_sync_val = ask_sync.result.unwrap();
    assert_eq!(ask_sync_val["allowed"], false);
    assert_eq!(ask_sync_val["decision"]["verdict"], "ask");
    assert_eq!(ask_sync_val["decision"]["subject"], "findstr");

    // 3. Blocklist-evasion inputs must be rejected even before or after approval.
    let evasion_caret = state.dispatch(&req("runCommandFilter", json!(["f^ormat C:", ""])));
    assert!(evasion_caret.ok);
    let evasion_caret_val = evasion_caret.result.unwrap();
    assert_eq!(evasion_caret_val["allowed"], false);
    assert_eq!(evasion_caret_val["decision"]["verdict"], "deny");

    let _ = state.dispatch(&req("approveProgram", json!(["format"])));
    let evasion_ws = state.dispatch(&req("runCommandFilter", json!(["format  C:", ""])));
    assert!(evasion_ws.ok);
    let evasion_ws_val = evasion_ws.result.unwrap();
    assert_eq!(evasion_ws_val["allowed"], false);
    assert_eq!(evasion_ws_val["exitCode"], 126);

    // 4. Explicitly approved direct program executes on both sync and async without cmd.exe.
    let approved = state.dispatch(&req("approveProgram", json!(["findstr"])));
    assert!(approved.ok);

    let ok_sync = state.dispatch(&req(
        "runCommandFilter",
        json!(["findstr /i world", "hello\nworld\nbye\n"]),
    ));
    assert!(ok_sync.ok);
    let ok_sync_val = ok_sync.result.unwrap();
    assert_eq!(ok_sync_val["exitCode"], 0);
    assert!(ok_sync_val["output"].as_str().unwrap().contains("world"));

    let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
    state.set_event_sender(Arc::new(move |ev| {
        let _ = tx.send(ev);
    }));
    let ok_async = state.dispatch(&req(
        "runCommandFilterAsync",
        json!(["req-findstr", "findstr /i world", "hello\nworld\nbye\n"]),
    ));
    assert!(ok_async.ok);
    let ok_async_val = ok_async.result.unwrap();
    assert_eq!(ok_async_val["allowed"], true);
    assert_eq!(ok_async_val["decision"]["verdict"], "allow");

    let ev = rx.recv_timeout(Duration::from_secs(5)).expect("cli:result");
    assert_eq!(ev.topic, "cli:result");
    assert_eq!(ev.payload["reqId"], "req-findstr");
    assert_eq!(ev.payload["result"]["exitCode"], 0);
    assert!(ev.payload["result"]["output"]
        .as_str()
        .unwrap()
        .contains("world"));

    // 5. Policy audit log must record all shell pipe evaluations.
    let audit = state.dispatch(&req("getPolicyAuditLog", json!([])));
    assert!(audit.ok);
    let entries = audit.result.unwrap();
    let arr = entries.as_array().expect("audit log array");
    assert!(
        arr.len() >= 6,
        "expected >= 6 audit entries, got {}",
        arr.len()
    );
    assert_eq!(arr[0]["verdict"], "deny");
    assert_eq!(arr[1]["verdict"], "deny");
    assert_eq!(arr[2]["verdict"], "ask");
    assert_eq!(arr[3]["verdict"], "deny");

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn pty_prepare_worktree_is_denied_when_allow_pty_is_false() {
    let (root, state) = temp_env("pty-prepare-worktree-pty-policy");
    let denied = state.dispatch(&req(
        "ptyPrepareWorktree",
        json!([root.to_string_lossy(), "wt-1"]),
    ));
    assert!(
        !denied.ok,
        "ptyPrepareWorktree must be blocked when allow_pty is false"
    );
    let err = denied.error.unwrap_or_default();
    assert!(
        err.contains("PTY denied by policy"),
        "unexpected error message: {err}"
    );
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn pty_prepare_worktree_is_denied_when_git_is_unapproved() {
    let (root, state) = temp_env("pty-prepare-worktree-git-policy");
    let approved_pty = state.dispatch(&req("approvePty", json!([])));
    assert!(
        approved_pty.ok,
        "approvePty must succeed: {:?}",
        approved_pty.error
    );

    let denied = state.dispatch(&req(
        "ptyPrepareWorktree",
        json!([root.to_string_lossy(), "wt-1"]),
    ));
    assert!(
        !denied.ok,
        "ptyPrepareWorktree must be blocked when git is not approved"
    );
    let err = denied.error.unwrap_or_default();
    assert!(
        err.contains("command blocked by policy"),
        "unexpected error message: {err}"
    );
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn classify_rpc_lane_routes_blocking_and_fast_methods() {
    assert_eq!(KNOWN_BLOCKING_RPC_METHODS.len(), 39);
    for method in KNOWN_BLOCKING_RPC_METHODS {
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Blocking,
            "expected {method} to classify as RpcLane::Blocking"
        );
    }
    assert_eq!(
        classify_rpc_lane("unknownFutureMethod"),
        RpcLane::Blocking,
        "expected unknownFutureMethod to default to RpcLane::Blocking"
    );
    assert_eq!(
        classify_rpc_lane(""),
        RpcLane::Blocking,
        "expected empty method name to default to RpcLane::Blocking"
    );

    for method in SESSION_RPC_METHODS {
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Session,
            "expected {method} to classify as RpcLane::Session"
        );
    }

    for method in IO_RPC_METHODS {
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Io,
            "expected {method} to classify as RpcLane::Io"
        );
    }

    for method in SEARCH_RPC_METHODS {
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Search,
            "expected {method} to classify as RpcLane::Search"
        );
    }

    let disk_write_io_methods = [
        "saveConfig",
        "saveNerveState",
        "saveQcThemeCache",
        "approvePlugin",
        "setPluginDevMode",
        "approveProgram",
        "approvePty",
    ];
    for method in disk_write_io_methods {
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Io,
            "expected disk-writing method {method} to classify as RpcLane::Io"
        );
    }

    let fast_methods = [
        "readFileByPath",
        "ptyWrite",
        "ptyResize",
        "ptyClose",
        "setIMEMode",
        "getConfig",
        "getSession",
        "getAppVersion",
        "uiReady",
        "getScrapDir",
        "cancelCommandFilter",
        "cancelLLMRequest",
    ];
    for method in fast_methods {
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Fast,
            "expected {method} to classify as RpcLane::Fast"
        );
    }
}

#[test]
fn image_drawing_rejects_unopened_outside_note_dir_and_symlinks() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("syki-rpc-image-draw-confine-{nanos}"));
    let data_dir = root.join("app_data");
    std::fs::create_dir_all(&data_dir).expect("mkdir app_data");
    let state = CoreState::new(
        RuntimeEnv {
            data_dir,
            instance_id: "test".to_string(),
        },
        None,
    );
    let active_dir = root.join("active_note");
    let outside_dir = root.join("outside_dir");
    std::fs::create_dir_all(&active_dir).expect("mkdir active_note");
    std::fs::create_dir_all(&outside_dir).expect("mkdir outside_dir");

    let active_note = active_dir.join("note.md");
    std::fs::write(&active_note, "# Active").expect("write active note");
    state.set_active_note_dir_from_file(&active_note);

    let canary_img = outside_dir.join("canary.png");
    std::fs::write(&canary_img, b"PNGDATA").expect("write canary.png");
    let canary_sidecar = outside_dir.join("canary.png.draw.json");
    let payload = r#"{"version":1,"shapes":[]}"#;

    // Unopened outside_dir must be rejected for saveImageDrawing (write).
    let write_resp = state.dispatch(&req(
        "saveImageDrawing",
        json!(["canary.png", payload, outside_dir.to_string_lossy()]),
    ));
    assert!(
        !write_resp.ok,
        "untrusted noteDir must be rejected for saveImageDrawing"
    );
    assert!(
        !canary_sidecar.exists(),
        "sidecar must not be created in untrusted noteDir"
    );

    // Pre-existing sidecar in outside_dir must not be readable or deletable.
    let existing_payload = r#"{"version":1,"shapes":[{"id":"secret"}]}"#;
    std::fs::write(&canary_sidecar, existing_payload).expect("write existing sidecar");

    let load_resp = state.dispatch(&req(
        "loadImageDrawing",
        json!(["canary.png", outside_dir.to_string_lossy()]),
    ));
    assert!(
        !load_resp.ok,
        "untrusted noteDir must be rejected for loadImageDrawing"
    );

    let delete_resp = state.dispatch(&req(
        "saveImageDrawing",
        json!(["canary.png", "", outside_dir.to_string_lossy()]),
    ));
    assert!(
        !delete_resp.ok,
        "untrusted noteDir must be rejected for delete via saveImageDrawing"
    );
    assert_eq!(
        std::fs::read_to_string(&canary_sidecar).expect("read canary sidecar"),
        existing_payload,
        "sidecar in untrusted noteDir must remain untouched"
    );

    // Symlink inside authorized active_dir pointing to outside_dir must also be rejected.
    fn create_dir_symlink(target: &Path, link: &Path) -> std::io::Result<()> {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link)
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_dir(target, link)
        }
    }

    let escape_link = active_dir.join("escape_link");
    match create_dir_symlink(&outside_dir, &escape_link) {
        Ok(()) => {
            let sym_write = state.dispatch(&req(
                "saveImageDrawing",
                json!(["canary.png", payload, escape_link.to_string_lossy()]),
            ));
            assert!(
                !sym_write.ok,
                "symlinked noteDir pointing outside allowed roots must be rejected"
            );
            let sym_load = state.dispatch(&req(
                "loadImageDrawing",
                json!(["canary.png", escape_link.to_string_lossy()]),
            ));
            assert!(
                !sym_load.ok,
                "symlinked noteDir pointing outside allowed roots must be rejected for load"
            );
            assert_eq!(
                std::fs::read_to_string(&canary_sidecar).expect("read canary sidecar"),
                existing_payload
            );
        }
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            // Skip on unprivileged Windows environments without Developer Mode.
        }
        Err(e) => panic!("failed to create dir symlink for test: {e}"),
    }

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
fn core_state_set_host_handle_wires_task_guard_for_async_rpcs_and_policy_denials() {
    let (root, state) = temp_env("task-guard-wire");
    let task_guard = host_lifecycle::ActiveTaskGuard::new();
    let (ev_tx, ev_rx) = std::sync::mpsc::channel::<RpcEvent>();
    let sender: EventSender = Arc::new(move |ev| {
        let _ = ev_tx.send(ev);
    });
    let handle = HostHandle::new_for_test(sender, task_guard.clone());
    state.set_host_handle(handle);

    assert!(!task_guard.is_active());
    assert_eq!(task_guard.active_count(), 0);

    // Policy-denied runProgramAsync and runCommandFilterAsync must not leak active_count.
    let denied_prog = state.dispatch(&req(
        "runProgramAsync",
        json!(["prog-denied", "cmd.exe", ["/C", "echo hi"], ""]),
    ));
    assert!(denied_prog.ok);
    assert_eq!(denied_prog.result.unwrap()["allowed"], json!(false));
    assert_eq!(task_guard.active_count(), 0);

    let denied_filter = state.dispatch(&req(
        "runCommandFilterAsync",
        json!(["filter-denied", "format C:", ""]),
    ));
    assert!(denied_filter.ok);
    assert_eq!(denied_filter.result.unwrap()["allowed"], json!(false));
    assert_eq!(task_guard.active_count(), 0);

    // Policy-denied ptyStart must not leak active_count.
    let denied_pty = state.dispatch(&req("ptyStart", json!(["cmd", "", 80, 24])));
    assert!(!denied_pty.ok);
    assert_eq!(task_guard.active_count(), 0);

    // Guarded queryLLMAsync acquires a token and drops it to 0 when the worker finishes.
    let llm_res = state.dispatch(&req(
        "queryLLMAsync",
        json!([
            "llm-guard-1",
            "hello",
            r#"{"provider":"openai","baseUrl":"http://127.0.0.1:1","apiKey":"k"}"#
        ]),
    ));
    assert!(llm_res.ok);
    let ev = ev_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("llm:result event");
    assert_eq!(ev.topic, "llm:result");
    assert_eq!(ev.payload["reqId"], "llm-guard-1");

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while task_guard.is_active() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert_eq!(task_guard.active_count(), 0);
    assert!(!task_guard.is_active());

    // Guarded queryDecisionAsync acquires a token and drops it to 0 when finished.
    let dec_res = state.dispatch(&req(
        "queryDecisionAsync",
        json!([
            "dec-guard-1",
            r#"{"enabled":false}"#,
            "{}",
            "input",
            [{"id":"a","label":"A"}],
            "a",
            "",
            1000
        ]),
    ));
    assert!(dec_res.ok);
    let dec_ev = ev_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("llm:decisionResult event");
    assert_eq!(dec_ev.topic, "llm:decisionResult");
    assert_eq!(dec_ev.payload["reqId"], "dec-guard-1");

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while task_guard.is_active() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert_eq!(task_guard.active_count(), 0);

    // Guarded stopMeetingRecordingAsync (with no active recording) drops its token to 0.
    let stop_res = state.dispatch(&req(
        "stopMeetingRecordingAsync",
        json!(["meet-stop-guard-1", "{}"]),
    ));
    assert!(stop_res.ok);
    let stop_ev = ev_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("voice:result event");
    assert_eq!(stop_ev.topic, "voice:result");
    assert_eq!(stop_ev.payload["reqId"], "meet-stop-guard-1");

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while task_guard.is_active() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert_eq!(task_guard.active_count(), 0);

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
