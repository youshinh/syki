use super::super::*;
use super::{req, temp_env, FRESHNESS_CACHE_TEST_LOCK};

#[test]
fn app_meta_config_and_session_roundtrip() {
    let (root, state) = temp_env("meta");
    assert!(state.dispatch(&req("getAppVersion", json!({}))).ok);
    assert!(state.dispatch(&req("uiReady", json!({}))).ok);
    let info = state.dispatch(&req("getAppInfo", json!({})));
    assert!(info.ok);
    assert_eq!(info.result.unwrap()["os"], "windows");

    let save_cfg = state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "language": "ja" } }]),
    ));
    assert!(save_cfg.ok);
    let got_cfg = state.dispatch(&req("getConfig", json!({})));
    let cfg_str = got_cfg.result.unwrap();
    let cfg_parsed: Value =
        serde_json::from_str(cfg_str.as_str().expect("getConfig returns JSON string")).unwrap();
    assert_eq!(cfg_parsed["general"]["language"], "ja");

    let save_sess = state.dispatch(&req(
        "saveSessionDeltaSync",
        json!([{
            "manifest": {
                "version": 2,
                "activeTabId": "tab-2",
                "tabs": [{ "id": "tab-2", "title": "note.md", "hasBuffer": false }]
            }
        }]),
    ));
    assert!(save_sess.ok);
    let got_sess = state.dispatch(&req("getSession", json!({})));
    let sess_str = got_sess.result.unwrap();
    let sess_parsed: Value =
        serde_json::from_str(sess_str.as_str().expect("getSession returns JSON string")).unwrap();
    assert_eq!(sess_parsed["activeTabId"], "tab-2");

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn save_session_delta_and_sync_round_trip_through_get_session() {
    let (root, state) = temp_env("session_delta");

    let delta1 = json!({
        "manifest": {
            "version": 2,
            "activeTabId": "tab-1",
            "tabCounter": 3,
            "tabs": [
                {
                    "id": "tab-1",
                    "title": "draft.md",
                    "path": "",
                    "isDirty": true,
                    "encoding": "UTF-8",
                    "cursorPos": 4,
                    "contentRev": 1,
                    "hasBuffer": true
                },
                {
                    "id": "tab-2",
                    "title": "clean.md",
                    "path": "C:\\notes\\clean.md",
                    "isDirty": false,
                    "encoding": "UTF-8",
                    "cursorPos": 0,
                    "contentRev": 0,
                    "hasBuffer": false
                }
            ]
        },
        "buffers": {
            "tab-1": "hello delta"
        },
        "removeBuffers": []
    });

    let save1 = state.dispatch(&req("saveSessionDelta", json!([delta1.to_string()])));
    assert!(save1.ok, "saveSessionDelta failed: {:?}", save1.error);

    let got1 = state.dispatch(&req("getSession", json!({})));
    assert!(got1.ok);
    let parsed1: Value =
        serde_json::from_str(got1.result.unwrap().as_str().expect("json string")).unwrap();
    assert_eq!(parsed1["activeTabId"], "tab-1");
    assert_eq!(parsed1["tabs"][0]["content"], "hello delta");
    assert!(parsed1["tabs"][1].get("content").is_none());

    // Update via saveSessionDeltaSync and verify buffer replacement + missing payload rejection.
    let delta2 = json!({
        "manifest": {
            "version": 2,
            "activeTabId": "tab-1",
            "tabCounter": 3,
            "tabs": [
                {
                    "id": "tab-1",
                    "title": "draft.md",
                    "path": "",
                    "isDirty": true,
                    "encoding": "UTF-8",
                    "cursorPos": 11,
                    "contentRev": 2,
                    "hasBuffer": true
                }
            ]
        },
        "buffers": {
            "tab-1": "updated sync"
        },
        "removeBuffers": ["tab-2"]
    });
    let save2 = state.dispatch(&req("saveSessionDeltaSync", json!([delta2])));
    assert!(save2.ok, "saveSessionDeltaSync failed: {:?}", save2.error);

    let got2 = state.dispatch(&req("getSession", json!({})));
    assert!(got2.ok);
    let parsed2: Value =
        serde_json::from_str(got2.result.unwrap().as_str().expect("json string")).unwrap();
    assert_eq!(parsed2["tabs"].as_array().unwrap().len(), 1);
    assert_eq!(parsed2["tabs"][0]["content"], "updated sync");

    let missing = state.dispatch(&req("saveSessionDelta", json!([])));
    assert!(!missing.ok);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn startup_file_is_consumed_once() {
    let (root, _) = temp_env("startup");
    let note = root.join("boot.md");
    std::fs::write(&note, "# Boot\n").expect("write");
    let env = RuntimeEnv {
        data_dir: root.clone(),
        instance_id: "test".to_string(),
    };
    let state = CoreState::new(env, Some(note));
    let first = state.dispatch(&req("getStartupFile", json!({})));
    assert!(first.ok);
    assert_eq!(first.result.unwrap()["content"], "# Boot\n");
    let second = state.dispatch(&req("getStartupFile", json!({})));
    assert!(second.ok);
    assert_eq!(second.result.unwrap(), Value::Null);
    let _ = std::fs::remove_dir_all(root);
}

const KNOWN_BLOCKING_RPC_METHODS: &[&str] = &[
    // Unbounded modal dialogs (7)
    "openFile",
    "openFolder",
    "saveFileAs",
    "exportPlainTextAs",
    "printPickPdfPath",
    "ptyPickFolder",
    "pickFilePath",
    // Blocking network, subprocess, compute, and long CDP calls (10)
    "detectLLMProvider",
    "fetchModels",
    "checkAppUpdate",
    "runCommandFilter",
    "extractPiiSpans",
    "semanticUpdate",
    "transcribeVoiceCache",
    "printPreview",
    "printSavePdf",
    "printSystem",
    // Blocking terminal startup, Git worktree, recursive folder scan, shell open/reveal, and asset writes (11)
    "ptyStart",
    "ptyStartWithOptions",
    "ptyLaunchElevated",
    "ptyPrepareWorktree",
    "scanFolderFiles",
    "saveAsset",
    "importAssetFile",
    "openPath",
    "openExternal",
    "revealPath",
    "showInFileExplorer",
    // Plugin directory hashing (1)
    "evaluatePluginLoad",
    // Heavy audio, clipboard, drawing sync, and cleanup calls (10)
    "startMeetingRecording",
    "abortMeetingRecording",
    "copyPNGToClipboard",
    "saveImageDrawing",
    "removePiiFilter",
    "removeGhost",
    "removeDecision",
    "removeDiagram",
    "removeSpeechPart",
    "discardAllVoiceCaches",
];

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
        "installSendToShortcut",
        "uninstallSendToShortcut",
        "keepVoiceCache",
        "discardVoiceCache",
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
fn append_edit_ledger_uses_cached_flag_updated_by_save_config() {
    let (root, state) = temp_env("edit-ledger-cache");

    // Disabled by default without reading config.json.
    let disabled = state.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"disabled-1"}"#]),
    ));
    assert!(disabled.ok);
    assert_eq!(disabled.result.as_ref().unwrap()["written"], false);
    assert_eq!(disabled.result.as_ref().unwrap()["reason"], "disabled");

    // Toggling general.editLedger=true via saveConfig updates the in-memory cache immediately.
    let saved_on = state.dispatch(&req(
        "saveConfig",
        json!([r#"{"general":{"editLedger":true}}"#]),
    ));
    assert!(saved_on.ok);

    // Remove config.json on disk to prove appendEditLedger does not call load_resolved_json().
    let _ = std::fs::remove_file(root.join("config.json"));
    let enabled = state.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"cached-on-1"}"#]),
    ));
    assert!(enabled.ok);
    assert_eq!(enabled.result.as_ref().unwrap()["written"], true);

    // Second append reuses cached dir-ready flag and appends cleanly.
    let enabled2 = state.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"cached-on-2"}"#]),
    ));
    assert!(enabled2.ok);
    assert_eq!(enabled2.result.as_ref().unwrap()["written"], true);
    let ledger_raw = std::fs::read_to_string(root.join("edit_ledger.jsonl")).unwrap();
    assert!(ledger_raw.contains("cached-on-1"));
    assert!(ledger_raw.contains("cached-on-2"));

    // Toggling general.editLedger=false via saveConfig disables appends immediately.
    let saved_off = state.dispatch(&req(
        "saveConfig",
        json!([r#"{"general":{"editLedger":false}}"#]),
    ));
    assert!(saved_off.ok);
    let disabled_again = state.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"disabled-2"}"#]),
    ));
    assert!(disabled_again.ok);
    assert_eq!(disabled_again.result.as_ref().unwrap()["written"], false);

    // Initializing a fresh CoreState picks up persisted general.editLedger=true from config.json.
    std::fs::write(
        root.join("config.json"),
        r#"{"general":{"editLedger":true}}"#,
    )
    .unwrap();
    let env = RuntimeEnv {
        data_dir: root.clone(),
        instance_id: "test".to_string(),
    };
    let state2 = CoreState::new(env, None);
    let _ = std::fs::remove_file(root.join("config.json"));
    let from_init = state2.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"init-on-1"}"#]),
    ));
    assert!(from_init.ok);
    assert_eq!(from_init.result.as_ref().unwrap()["written"], true);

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

#[test]
fn save_session_delta_updates_cached_preview_in_memory_and_ignores_stale_deltas() {
    let (root, state) = temp_env("session-preview-in-memory");
    let task_guard = host_lifecycle::ActiveTaskGuard::new();
    let handle = HostHandle::new_for_test(Arc::new(|_| {}), task_guard);
    state.set_host_handle(handle.clone());

    let fresh_delta = json!({
        "saveSeq": 2,
        "manifest": {
            "version": 2,
            "activeTabId": "tab-active",
            "tabs": [
                {
                    "id": "tab-active",
                    "title": "fresh.md",
                    "path": "",
                    "isDirty": true,
                    "hasBuffer": true,
                    "contentRev": 2
                }
            ]
        },
        "buffers": { "tab-active": "latest body" },
        "bufferRevs": { "tab-active": 2 },
        "removeBuffers": []
    });
    let fresh_resp = state.dispatch(&req("saveSessionDelta", json!([fresh_delta.to_string()])));
    assert!(
        fresh_resp.ok,
        "saveSessionDelta failed: {:?}",
        fresh_resp.error
    );
    assert_eq!(
        handle.cached_session_preview(),
        ("fresh.md".to_string(), "latest body".to_string())
    );

    let stale_delta = json!({
        "saveSeq": 1,
        "manifest": {
            "version": 2,
            "activeTabId": "tab-active",
            "tabs": [
                {
                    "id": "tab-active",
                    "title": "stale.md",
                    "path": "",
                    "isDirty": true,
                    "hasBuffer": true,
                    "contentRev": 1
                }
            ]
        },
        "buffers": { "tab-active": "stale body" },
        "bufferRevs": { "tab-active": 1 },
        "removeBuffers": []
    });
    let stale_resp = state.dispatch(&req(
        "saveSessionDeltaSync",
        json!([stale_delta.to_string()]),
    ));
    assert!(
        stale_resp.ok,
        "stale saveSessionDeltaSync failed: {:?}",
        stale_resp.error
    );
    // Stale delta must leave the cached boot-membrane preview untouched.
    assert_eq!(
        handle.cached_session_preview(),
        ("fresh.md".to_string(), "latest body".to_string())
    );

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
fn trim_memory_and_detach_callback_evict_all_caches_and_reload_cleanly() {
    let _asset_guard = crate::assets::asset_cache_test_lock();
    let _freshness_guard = FRESHNESS_CACHE_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let (root, state) = temp_env("unified-evict");
    let state = Arc::new(state);
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    let note_path = scrap_dir.join("2026-12-02.md");
    std::fs::write(
        &note_path,
        "## [10:00] #evict\nUnified cache eviction test\n",
    )
    .unwrap();
    let note_path_b = scrap_dir.join("2026-12-03.md");
    std::fs::write(
        &note_path_b,
        "## [11:00] #evict\nSecond note to exercise parallel search workers\n",
    )
    .unwrap();

    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));
    let idx_dir = state.env.data_dir.join("semindex");
    let upd = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, false, true]),
    ));
    assert!(upd.ok);

    // Populate SEARCH_CACHE, search workers, SEMANTIC_FRESHNESS_CACHE,
    // semantic_index, disk_sig_cache, print_preview, asset_cache, and watcher.
    let sr = state.dispatch(&req("searchScraps", json!(["Unified cache", 10])));
    assert!(sr.ok);
    assert!(syki_core::search::is_dir_cached_in_search_cache(&scrap_dir));

    let sem = state.dispatch(&req("searchScrapsSemantic", json!(["Unified cache", 5])));
    assert!(sem.ok);
    state.semantic_refresh.wait_idle();
    assert!(state.semantic_index.lock().unwrap().is_some());
    assert!(syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir) > 0);

    let sig = state.dispatch(&req(
        "checkFilesDiskSig",
        json!([[note_path.to_string_lossy()]]),
    ));
    assert!(sig.ok);
    assert_eq!(state.disk_sig_cache.lock().unwrap().len(), 1);

    let watch_resp = state.dispatch(&req(
        "watchActiveFile",
        json!([note_path.to_string_lossy()]),
    ));
    assert!(watch_resp.ok);
    assert!(state.watcher.lock().unwrap().is_some());

    state
        .print_preview_store()
        .set_pdf(b"%PDF-1.4\n/Type /Page\n%%EOF".to_vec());
    assert!(state.print_preview_store().get_pdf().is_some());

    crate::assets::prewarm_boot_assets_sync();
    assert!(crate::assets::asset_cache_len() > 0);

    // 1. trimMemory must evict all caches (including SEMANTIC_FRESHNESS_CACHE)
    //    while keeping ActiveFileWatcher running for the open editor.
    let trim = state.dispatch(&req("trimMemory", json!([])));
    assert!(trim.ok);
    assert!(!syki_core::search::is_dir_cached_in_search_cache(
        &scrap_dir
    ));
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir),
        0
    );
    assert!(state.semantic_index.lock().unwrap().is_none());
    assert_eq!(state.disk_sig_cache.lock().unwrap().len(), 0);
    assert!(state.print_preview_store().get_pdf().is_none());
    assert_eq!(crate::assets::asset_cache_len(), 0);
    assert!(
        state.watcher.lock().unwrap().is_some(),
        "attached trimMemory must keep ActiveFileWatcher alive"
    );

    // 2. Re-populate all caches, search workers, and watcher, then verify
    //    evict_on_detach() (used by TIMER_DETACH_COMMIT) evicts every cache,
    //    shuts down idle search workers, and drops ActiveFileWatcher.
    let sr2 = state.dispatch(&req("searchScraps", json!(["Unified cache", 10])));
    assert!(sr2.ok);
    assert!(syki_core::search::is_dir_cached_in_search_cache(&scrap_dir));
    let sem2 = state.dispatch(&req("searchScrapsSemantic", json!(["Unified cache", 5])));
    assert!(sem2.ok);
    state.semantic_refresh.wait_idle();
    assert!(syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir) > 0);
    let sig2 = state.dispatch(&req(
        "checkFilesDiskSig",
        json!([[note_path.to_string_lossy()]]),
    ));
    assert!(sig2.ok);
    state
        .print_preview_store()
        .set_pdf(b"%PDF-1.4\n/Type /Page\n%%EOF".to_vec());
    crate::assets::prewarm_boot_assets_sync();

    state.evict_on_detach();

    assert!(!syki_core::search::is_dir_cached_in_search_cache(
        &scrap_dir
    ));
    assert!(!syki_core::search::has_active_search_worker_pool());
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir),
        0
    );
    assert!(state.semantic_index.lock().unwrap().is_none());
    assert_eq!(state.disk_sig_cache.lock().unwrap().len(), 0);
    assert!(state.print_preview_store().get_pdf().is_none());
    assert_eq!(crate::assets::asset_cache_len(), 0);
    assert!(
        state.watcher.lock().unwrap().is_none(),
        "evict_on_detach must drop ActiveFileWatcher"
    );

    // 3. Reattach / post-eviction queries and watchActiveFile transparently reload.
    let sr3 = state.dispatch(&req("searchScraps", json!(["Unified cache", 10])));
    assert!(sr3.ok);
    assert_eq!(sr3.result.unwrap().as_array().unwrap().len(), 1);
    let sem3 = state.dispatch(&req("searchScrapsSemantic", json!(["Unified cache", 5])));
    assert!(sem3.ok);
    assert_eq!(sem3.result.unwrap()["semantic"], true);
    let sig3 = state.dispatch(&req(
        "checkFilesDiskSig",
        json!([[note_path.to_string_lossy()]]),
    ));
    assert!(sig3.ok);
    assert_eq!(sig3.result.unwrap()[0]["ok"], true);
    let watch_reattach = state.dispatch(&req(
        "watchActiveFile",
        json!([note_path.to_string_lossy()]),
    ));
    assert!(watch_reattach.ok);
    assert!(state.watcher.lock().unwrap().is_some());

    state.semantic_refresh.wait_idle();
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn save_config_merges_unmanaged_sections_and_honors_deletions() {
    let dir = std::env::temp_dir().join(format!("syki_cfg_merge_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("mkdir");
    let state = CoreState::new(
        RuntimeEnv {
            data_dir: dir.clone(),
            instance_id: "test-merge".to_string(),
        },
        None,
    );
    let initial = json!({
        "ocr": { "engine": "ai" },
        "gitSync": { "enabled": true },
        "cfBridge": { "token": "keep" },
        "whisper": { "threads": 4, "transcriptMode": "intended" },
        "hostView": { "zoom": 1.1 },
        "unknownCustom": { "x": 42 },
        "scrap_dir": "C:\\legacy",
        "text": { "apiKey": "sk-old", "model": "gpt-5" },
        "general": { "language": "en", "cloudConsent": { "api.openai.com": "2026-01-01" } },
        "shortcuts": { "inlinePrompt": "Ctrl+K", "llmModal": "Ctrl+L" }
    });
    state
        .config_store
        .save_raw(&serde_json::to_string(&initial).unwrap())
        .expect("seed");

    let patch = json!({
        "general": { "language": "ja", "cloudConsent": { "api.openai.com": null } },
        "text": { "apiKey": null },
        "shortcuts": { "inlinePrompt": "Ctrl+L", "llmModal": null },
        "scrap_dir": null
    });
    let resp = state.dispatch(&req(
        "saveConfig",
        json!([serde_json::to_string(&patch).unwrap()]),
    ));
    assert!(resp.ok, "saveConfig failed: {:?}", resp.error);

    let disk: Value = serde_json::from_str(&state.get_config_raw().expect("load")).expect("json");
    assert_eq!(disk["ocr"], initial["ocr"]);
    assert_eq!(disk["gitSync"], initial["gitSync"]);
    assert_eq!(disk["cfBridge"], initial["cfBridge"]);
    assert_eq!(disk["whisper"], initial["whisper"]);
    assert_eq!(disk["hostView"], initial["hostView"]);
    assert_eq!(disk["unknownCustom"], initial["unknownCustom"]);
    assert_eq!(disk["general"]["language"], "ja");
    assert!(disk["general"]["cloudConsent"]
        .get("api.openai.com")
        .is_none());
    assert!(disk["text"].get("apiKey").is_none());
    assert_eq!(disk["text"]["model"], "gpt-5");
    assert_eq!(disk["shortcuts"]["inlinePrompt"], "Ctrl+L");
    assert!(disk["shortcuts"].get("llmModal").is_none());
    assert!(disk.get("scrap_dir").is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn concurrent_desktop_save_and_cli_set_preserve_both_and_sync_host_state() {
    let dir = std::env::temp_dir().join(format!("syki_cfg_concurrent_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("mkdir");
    let state = Arc::new(CoreState::new(
        RuntimeEnv {
            data_dir: dir.clone(),
            instance_id: "test-concurrent".to_string(),
        },
        None,
    ));
    let events: Arc<Mutex<Vec<RpcEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let events_tx = Arc::clone(&events);
    state.set_event_sender(Arc::new(move |ev| {
        events_tx.lock().unwrap().push(ev);
    }));

    let s1 = Arc::clone(&state);
    let s2 = Arc::clone(&state);
    let t1 = std::thread::spawn(move || {
        for i in 0..10 {
            let patch = json!({
                "general": { "language": if i % 2 == 0 { "en" } else { "ja" } },
                "customDesktop": { "step": i }
            });
            let resp = s1.dispatch(&req(
                "saveConfig",
                json!([serde_json::to_string(&patch).unwrap()]),
            ));
            assert!(resp.ok, "desktop save failed: {:?}", resp.error);
        }
    });
    let t2 = std::thread::spawn(move || {
        s2.set_config_key_from_cli("general.editLedger", json!(true), None)
            .expect("cli set editLedger");
        s2.set_config_key_from_cli(
            "voice.realtime.whisper.transcriptMode",
            json!("intended"),
            None,
        )
        .expect("cli set transcriptMode");
        s2.set_config_key_from_cli(
            "voice.realtime.whisper.focusVoicePath",
            json!("C:\\voice\\focus.wav"),
            None,
        )
        .expect("cli set focusVoicePath");
    });
    t1.join().expect("desktop thread");
    t2.join().expect("cli thread");

    let disk: Value = serde_json::from_str(&state.get_config_raw().expect("load")).expect("json");
    assert_eq!(disk["customDesktop"]["step"], 9);
    assert_eq!(disk["general"]["editLedger"], true);
    assert_eq!(
        disk["voice"]["realtime"]["whisper"]["transcriptMode"],
        "intended"
    );
    assert_eq!(
        disk["voice"]["realtime"]["whisper"]["focusVoicePath"],
        "C:\\voice\\focus.wav"
    );
    assert!(
        state.edit_ledger_enabled.load(AtomicOrdering::Acquire),
        "edit_ledger_enabled must stay synchronized with CLI config.set"
    );
    let emitted = events.lock().unwrap();
    assert!(
        emitted.iter().any(|ev| ev.topic == "config:changed"
            && ev.payload["key"] == "voice.realtime.whisper.focusVoicePath"),
        "CLI config.set must emit config:changed notifications"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn concurrent_nerve_saves_and_reads_never_return_mismatched_pair() {
    let (root, state) = temp_env("concurrent-nerve-state");
    let state = Arc::new(state);
    let done = Arc::new(AtomicBool::new(false));
    let barrier = Arc::new(std::sync::Barrier::new(4));

    std::thread::scope(|s| {
        for writer in 0..2 {
            let st = Arc::clone(&state);
            let b = Arc::clone(&barrier);
            s.spawn(move || {
                b.wait();
                for step in 0..20 {
                    let rev = writer * 100 + step;
                    let tsv = format!("rev\t{rev}\n");
                    let meta = format!(r#"{{"rev":{rev}}}"#);
                    let resp = st.dispatch(&req("saveNerveState", json!([tsv, meta])));
                    assert!(resp.ok, "saveNerveState failed: {:?}", resp.error);
                }
            });
        }

        let mut readers = Vec::new();
        for _ in 0..2 {
            let st = Arc::clone(&state);
            let b = Arc::clone(&barrier);
            let d = Arc::clone(&done);
            readers.push(s.spawn(move || {
                b.wait();
                while !d.load(AtomicOrdering::Acquire) {
                    let resp = st.dispatch(&req("getNerveState", json!([])));
                    assert!(resp.ok, "getNerveState failed: {:?}", resp.error);
                    let res = resp.result.unwrap();
                    if res["exists"] == json!(true) {
                        let tsv = res["tsv"].as_str().unwrap();
                        let meta: Value =
                            serde_json::from_str(res["metaJson"].as_str().unwrap()).unwrap();
                        let tsv_rev: usize = tsv
                            .trim()
                            .strip_prefix("rev\t")
                            .expect("valid tsv prefix")
                            .parse()
                            .expect("valid rev int");
                        let meta_rev = meta["rev"].as_u64().unwrap() as usize;
                        assert_eq!(
                            tsv_rev, meta_rev,
                            "nerve.tsv and nerve_meta.json must always match"
                        );
                    }
                }
            }));
        }

        // Let writers finish, then stop readers.
        std::thread::sleep(std::time::Duration::from_millis(50));
        done.store(true, AtomicOrdering::Release);
        for r in readers {
            r.join().unwrap();
        }
    });

    let final_resp = state.dispatch(&req("getNerveState", json!([])));
    assert!(final_resp.ok);
    let final_res = final_resp.result.unwrap();
    assert_eq!(final_res["exists"], json!(true));
    let tsv_rev: usize = final_res["tsv"]
        .as_str()
        .unwrap()
        .trim()
        .strip_prefix("rev\t")
        .unwrap()
        .parse()
        .unwrap();
    let meta: Value = serde_json::from_str(final_res["metaJson"].as_str().unwrap()).unwrap();
    assert_eq!(tsv_rev, meta["rev"].as_u64().unwrap() as usize);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn concurrent_save_config_and_set_config_key_stay_synchronized_and_fail_closed() {
    let (root, state) = temp_env("concurrent-config-sync");
    let state = Arc::new(state);
    assert!(
        state
            .dispatch(&req(
                "saveConfig",
                json!([{ "general": { "language": "ja", "editLedger": false } }]),
            ))
            .ok
    );

    let barrier = Arc::new(std::sync::Barrier::new(3));
    std::thread::scope(|s| {
        let st1 = Arc::clone(&state);
        let b1 = Arc::clone(&barrier);
        s.spawn(move || {
            b1.wait();
            for i in 0..10 {
                let enabled = i % 2 == 0;
                st1.set_config_key("general.editLedger", json!(enabled), None, false)
                    .expect("set_config_key editLedger");
            }
        });

        let st2 = Arc::clone(&state);
        let b2 = Arc::clone(&barrier);
        s.spawn(move || {
            b2.wait();
            for i in 0..10 {
                let resp = st2.dispatch(&req(
                    "saveConfig",
                    json!([{ "general": { "language": "ja", "editLedger": i % 2 == 1 } }]),
                ));
                assert!(resp.ok, "saveConfig failed: {:?}", resp.error);
            }
        });

        let st3 = Arc::clone(&state);
        let b3 = Arc::clone(&barrier);
        s.spawn(move || {
            b3.wait();
            for _ in 0..15 {
                let resp = st3.dispatch(&req("getConfig", json!([])));
                assert!(resp.ok);
            }
        });
    });

    let disk_raw = std::fs::read_to_string(state.config_store().path()).unwrap();
    let disk_edit_ledger = parse_edit_ledger_from_json(&disk_raw);
    assert_eq!(
        state.edit_ledger_enabled.load(AtomicOrdering::Acquire),
        disk_edit_ledger,
        "edit_ledger_enabled must match final config.json on disk"
    );

    // Malformed config.json fails closed on set_config_key without modifying disk.
    let malformed = "{broken-json";
    std::fs::write(state.config_store().path(), malformed).unwrap();
    assert!(state
        .set_config_key("general.autoSave", json!(true), None, false)
        .is_err());
    assert_eq!(
        std::fs::read_to_string(state.config_store().path()).unwrap(),
        malformed
    );

    let _ = std::fs::remove_dir_all(root);
}
