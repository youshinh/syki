use super::super::*;
use super::{req, temp_env};
use std::time::Duration;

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
fn pty_prepare_worktree_rejects_unc_and_device_paths() {
    let (root, state) = temp_env("pty-prepare-worktree-path-validation");
    assert!(state.dispatch(&req("approvePty", json!([]))).ok);
    assert!(state.dispatch(&req("approveProgram", json!(["git"]))).ok);

    for target in [
        r"\\127.0.0.1\share\repo",
        "//127.0.0.1/share/repo",
        r"/\127.0.0.1/share/repo",
        r"\\?\C:\Windows",
        r"\\.\pipe\test",
        r"\??\C:\Windows",
        r"C:\repo:stream",
    ] {
        let res = state.dispatch(&req("ptyPrepareWorktree", json!([target, "wt-1"])));
        assert!(!res.ok, "ptyPrepareWorktree must reject {target}");
    }

    let allowed = state.dispatch(&req(
        "ptyPrepareWorktree",
        json!([root.to_string_lossy(), "wt-1"]),
    ));
    assert!(
        allowed.ok,
        "ptyPrepareWorktree must allow approved local dir: {:?}",
        allowed.error
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn pty_detect_gate_rejects_unc_and_device_paths_and_allows_local_and_empty_dirs() {
    let (root, state) = temp_env("pty-detect-gate-validation");
    for bad in [
        r"\\127.0.0.1\share",
        "//127.0.0.1/share",
        r"\\?\C:\test",
        r"C:\project:stream",
        "C:\\project\0bad",
    ] {
        let resp = state.dispatch(&req("ptyDetectGate", json!([bad])));
        assert!(
            !resp.ok,
            "expected ptyDetectGate to reject invalid path {bad:?}, got ok: {:?}",
            resp.result
        );
    }

    for empty in ["", "   "] {
        let resp = state.dispatch(&req("ptyDetectGate", json!([empty])));
        assert!(
            resp.ok,
            "expected ptyDetectGate to allow empty dir {empty:?}, got err: {:?}",
            resp.error
        );
        assert_eq!(resp.result, Some(json!("")));
    }

    let proj_dir = root.join("rust_proj");
    std::fs::create_dir_all(&proj_dir).expect("mkdir rust_proj");
    std::fs::write(proj_dir.join("Cargo.toml"), "[package]").expect("write Cargo.toml");
    let resp = state.dispatch(&req("ptyDetectGate", json!([proj_dir.to_string_lossy()])));
    assert!(
        resp.ok,
        "expected local project dir to succeed: {:?}",
        resp.error
    );
    assert_eq!(resp.result, Some(json!("cargo test")));

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn pty_suggest_dirs_and_recent_sessions_rpc_contracts() {
    let (root, state) = temp_env("pty-launcher-rpc");
    let note_dir = root.join("notes-proj");
    std::fs::create_dir_all(&note_dir).unwrap();
    let note_file = note_dir.join("todo.md");
    std::fs::write(&note_file, "# Todo").unwrap();

    // 1. ptySuggestDirs returns structured { path, label, reason } entries including active note dir
    let suggest_resp = state.dispatch(&req("ptySuggestDirs", json!([note_file.to_string_lossy()])));
    assert!(
        suggest_resp.ok,
        "ptySuggestDirs failed: {:?}",
        suggest_resp.error
    );
    let items = suggest_resp
        .result
        .as_ref()
        .and_then(Value::as_array)
        .expect("ptySuggestDirs must return a JSON array");
    assert!(!items.is_empty());
    assert_eq!(
        items[0]["path"].as_str(),
        Some(note_dir.to_string_lossy().as_ref())
    );
    assert_eq!(items[0]["reason"].as_str(), Some("note"));
    assert_eq!(items[0]["label"].as_str(), Some("notes-proj"));

    // 2. ptyHistory(id) remains unchanged for scrollback lookup
    let hist_resp = state.dispatch(&req("ptyHistory", json!(["missing-session"])));
    assert!(hist_resp.ok);
    assert_eq!(hist_resp.result, Some(json!("")));

    // 3. ptyRecentSessions persists and returns structured recent session metadata across restarts
    state
        .pty_mgr
        .record_recent_session(pty::RecentSessionEntry {
            id: "cc-1".into(),
            preset: "cc".into(),
            dir: note_dir.to_string_lossy().into_owned(),
            label: "auth-fix".into(),
            cli_session_id: "cli-42".into(),
            status: "dormant".into(),
            updated_at: 1_700_000_000_000,
        });
    drop(state);

    let restarted = CoreState::new(
        RuntimeEnv {
            data_dir: root.clone(),
            instance_id: "test".to_string(),
        },
        None,
    );
    let recent_resp = restarted.dispatch(&req("ptyRecentSessions", json!({})));
    assert!(
        recent_resp.ok,
        "ptyRecentSessions failed: {:?}",
        recent_resp.error
    );
    let recent = recent_resp
        .result
        .as_ref()
        .and_then(Value::as_array)
        .expect("ptyRecentSessions must return a JSON array");
    assert_eq!(recent.len(), 1);
    assert_eq!(recent[0]["id"], "cc-1");
    assert_eq!(recent[0]["preset"], "cc");
    assert_eq!(recent[0]["label"], "auth-fix");
    assert_eq!(recent[0]["cliSessionId"], "cli-42");
    assert_eq!(recent[0]["status"], "dormant");

    let _ = std::fs::remove_dir_all(root);
}
