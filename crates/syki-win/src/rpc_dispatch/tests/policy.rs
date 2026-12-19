use super::*;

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
