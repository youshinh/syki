#[allow(unused_imports)]
use super::*;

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
fn save_qc_theme_cache_writes_without_sync_all_while_save_config_syncs() {
    let (root, state) = temp_env("qc-theme-cache-nosync");

    syki_core::storage::atomic::reset_sync_all_count();
    let saved = state.dispatch(&req(
        "saveQcThemeCache",
        json!([{ "theme": "dark", "bg": "#111111" }]),
    ));
    assert!(
        saved.ok,
        "saveQcThemeCache should succeed: {:?}",
        saved.error
    );
    assert_eq!(
        syki_core::storage::atomic::sync_all_count(),
        0,
        "saveQcThemeCache must use write_atomic_bytes_nosync without calling file.sync_all()"
    );
    let raw = std::fs::read_to_string(root.join("qc-theme-cache.json"))
        .expect("qc-theme-cache.json should be written");
    assert!(raw.contains("\"dark\""));
    assert!(raw.contains("\"#111111\""));

    // Verify durable user-critical state writes still invoke file.sync_all().
    syki_core::storage::atomic::reset_sync_all_count();
    let cfg_saved = state.dispatch(&req(
        "saveConfig",
        json!([r#"{"general":{"editLedger":false}}"#]),
    ));
    assert!(
        cfg_saved.ok,
        "saveConfig should succeed: {:?}",
        cfg_saved.error
    );
    assert!(
        syki_core::storage::atomic::sync_all_count() > 0,
        "saveConfig must preserve file.sync_all() durability"
    );
}

#[test]
fn fast_rpc_allowlist_is_distinct_and_excludes_all_blocking_methods() {
    let mut seen = std::collections::HashSet::with_capacity(FAST_RPC_METHODS.len());
    for &method in FAST_RPC_METHODS {
        assert!(
            seen.insert(method),
            "duplicate method in FAST_RPC_METHODS allowlist: {method}"
        );
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Fast,
            "expected allowlisted method {method} to classify as RpcLane::Fast"
        );
    }

    let mut session_seen = std::collections::HashSet::with_capacity(SESSION_RPC_METHODS.len());
    for &method in SESSION_RPC_METHODS {
        assert!(
            session_seen.insert(method),
            "duplicate method in SESSION_RPC_METHODS allowlist: {method}"
        );
        assert!(
            !seen.contains(method),
            "session-lane method {method} must not appear in FAST_RPC_METHODS allowlist"
        );
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Session,
            "expected session-lane method {method} to classify as RpcLane::Session"
        );
    }

    let mut io_seen = std::collections::HashSet::with_capacity(IO_RPC_METHODS.len());
    for &method in IO_RPC_METHODS {
        assert!(
            io_seen.insert(method),
            "duplicate method in IO_RPC_METHODS allowlist: {method}"
        );
        assert!(
            !seen.contains(method),
            "io-lane method {method} must not appear in FAST_RPC_METHODS allowlist"
        );
        assert!(
            !session_seen.contains(method),
            "io-lane method {method} must not appear in SESSION_RPC_METHODS allowlist"
        );
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Io,
            "expected io-lane method {method} to classify as RpcLane::Io"
        );
    }

    let mut search_seen = std::collections::HashSet::with_capacity(SEARCH_RPC_METHODS.len());
    for &method in SEARCH_RPC_METHODS {
        assert!(
            search_seen.insert(method),
            "duplicate method in SEARCH_RPC_METHODS allowlist: {method}"
        );
        assert!(
            !seen.contains(method),
            "search-lane method {method} must not appear in FAST_RPC_METHODS allowlist"
        );
        assert!(
            !session_seen.contains(method),
            "search-lane method {method} must not appear in SESSION_RPC_METHODS allowlist"
        );
        assert!(
            !io_seen.contains(method),
            "search-lane method {method} must not appear in IO_RPC_METHODS allowlist"
        );
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Search,
            "expected search-lane method {method} to classify as RpcLane::Search"
        );
    }

    assert_eq!(KNOWN_BLOCKING_RPC_METHODS.len(), 39);
    for &blocking in KNOWN_BLOCKING_RPC_METHODS {
        assert!(
            !seen.contains(blocking),
            "blocking method {blocking} must not appear in FAST_RPC_METHODS allowlist"
        );
        assert!(
            !session_seen.contains(blocking),
            "blocking method {blocking} must not appear in SESSION_RPC_METHODS allowlist"
        );
        assert!(
            !io_seen.contains(blocking),
            "blocking method {blocking} must not appear in IO_RPC_METHODS allowlist"
        );
        assert!(
            !search_seen.contains(blocking),
            "blocking method {blocking} must not appear in SEARCH_RPC_METHODS allowlist"
        );
    }
}

#[test]
fn rpc_err_coded_attaches_structured_code_in_result() {
    let resp = rpc_err_coded(
        "req-1",
        "FILE_READ_FAILED",
        "readFileByPath failed: not found",
    );
    assert!(!resp.ok);
    assert_eq!(
        resp.error.as_deref(),
        Some("readFileByPath failed: not found")
    );
    let result = resp.result.expect("structured detail must be present");
    assert_eq!(result["code"], "FILE_READ_FAILED");
    assert_eq!(
        classify_file_io_error(
            "readFileByPath failed: Access is denied",
            "FILE_READ_FAILED"
        ),
        "FILE_PERMISSION_DENIED"
    );
    assert_eq!(
        classify_file_io_error(
            "readFileByPath failed: The system cannot find the file",
            "FILE_READ_FAILED"
        ),
        "FILE_NOT_FOUND"
    );
}

#[test]
fn save_rpc_handlers_return_tagged_errors_for_readonly_and_locked_files() {
    let (root, state) = temp_env("save-err-tags");

    // Read-only target file -> [permission_denied] on Windows
    let ro_path = root.join("readonly.md");
    std::fs::write(&ro_path, "initial").expect("seed readonly file");
    let mut perms = std::fs::metadata(&ro_path).expect("meta").permissions();
    perms.set_readonly(true);
    std::fs::set_permissions(&ro_path, perms).expect("set readonly");

    let res_ro_plain = state.dispatch(&req(
        "saveFile",
        json!([ro_path.to_string_lossy(), "updated", "UTF-8"]),
    ));
    let res_ro_checked = state.dispatch(&req(
        "saveFileChecked",
        json!([ro_path.to_string_lossy(), "updated", "UTF-8", ""]),
    ));
    // Restore writable bit before assertions so cleanup always succeeds
    if let Ok(meta) = std::fs::metadata(&ro_path) {
        let mut p = meta.permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        p.set_readonly(false);
        let _ = std::fs::set_permissions(&ro_path, p);
    }
    assert!(!res_ro_plain.ok, "saveFile to read-only file must fail");
    let ro_plain_err = res_ro_plain.error.unwrap_or_default();
    assert!(
        ro_plain_err.starts_with("[permission_denied] saveFile failed:"),
        "expected [permission_denied] tag on saveFile, got: {ro_plain_err}"
    );
    assert!(
        !res_ro_checked.ok,
        "saveFileChecked to read-only file must fail"
    );
    let ro_checked_err = res_ro_checked.error.unwrap_or_default();
    assert!(
        ro_checked_err.starts_with("[permission_denied] saveFileChecked write failed:"),
        "expected [permission_denied] tag on saveFileChecked, got: {ro_checked_err}"
    );

    // Exclusively locked and read-shared locked files on Windows -> [locked]
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        for (name, share_mode) in [
            ("locked_exclusive.md", 0u32),
            ("locked_read_shared.md", 1u32),
        ] {
            let locked_path = root.join(name);
            std::fs::write(&locked_path, "initial").expect("seed locked file");
            let _guard = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(share_mode)
                .open(&locked_path)
                .expect("open locked file");
            let res_locked = state.dispatch(&req(
                "saveFileChecked",
                json!([locked_path.to_string_lossy(), "updated", "UTF-8", ""]),
            ));
            assert!(!res_locked.ok, "write to locked file ({name}) must fail");
            let locked_err = res_locked.error.unwrap_or_default();
            assert!(
                locked_err.starts_with("[locked] saveFileChecked write failed:")
                    || locked_err.starts_with("[permission_denied] saveFileChecked write failed:"),
                "expected [locked] or [permission_denied] tag for {name}, got: {locked_err}"
            );
        }
    }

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
fn fast_lane_concurrent_session_delta_saves_preserve_highest_rev() {
    use std::sync::{Arc, Barrier};
    use std::thread;

    let (root, state) = temp_env("concurrent-session-delta");
    let state = Arc::new(state);
    assert_eq!(classify_rpc_lane("saveSessionDelta"), RpcLane::Session);
    assert_eq!(classify_rpc_lane("saveSessionDeltaSync"), RpcLane::Session);

    let threads = 4usize;
    let max_rev = 30u64;
    let barrier = Arc::new(Barrier::new(threads));
    let mut handles = Vec::new();
    for tid in 0..threads {
        let state = Arc::clone(&state);
        let barrier = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            barrier.wait();
            for step in 1..=max_rev {
                let rev = if tid == 0 {
                    step
                } else {
                    ((step + tid as u64 * 5) % max_rev) + 1
                };
                let method = if (step + tid as u64).is_multiple_of(2) {
                    "saveSessionDeltaSync"
                } else {
                    "saveSessionDelta"
                };
                let delta = json!({
                    "manifest": {
                        "version": 2,
                        "activeTabId": "t-concurrent",
                        "tabs": [
                            {
                                "id": "t-concurrent",
                                "title": "concurrent.md",
                                "path": "",
                                "isDirty": true,
                                "hasBuffer": true,
                                "contentRev": rev
                            }
                        ]
                    },
                    "buffers": { "t-concurrent": format!("content-rev-{rev}") },
                    "bufferRevs": { "t-concurrent": rev },
                    "removeBuffers": []
                });
                let resp = state.dispatch(&req(method, json!([delta.to_string()])));
                assert!(resp.ok, "{method} failed: {:?}", resp.error);
            }
        }));
    }

    for h in handles {
        h.join().expect("rpc worker thread panicked");
    }

    let got = state.dispatch(&req("getSession", json!({})));
    assert!(got.ok, "getSession failed: {:?}", got.error);
    let raw = got.result.unwrap();
    let parsed: Value = serde_json::from_str(raw.as_str().unwrap()).expect("parse session");
    assert_eq!(
        parsed["tabs"][0]["content"],
        format!("content-rev-{max_rev}")
    );
    assert_eq!(parsed["tabs"][0]["contentRev"], max_rev);

    let _ = std::fs::remove_dir_all(root);
}
