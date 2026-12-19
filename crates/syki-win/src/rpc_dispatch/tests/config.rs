use super::*;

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
fn restored_session_tabs_authorize_drawing_note_dirs() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("syki-rpc-image-draw-session-{nanos}"));
    let data_dir = root.join("app_data");
    std::fs::create_dir_all(&data_dir).expect("mkdir app_data");
    let env = RuntimeEnv {
        data_dir: data_dir.clone(),
        instance_id: "test".to_string(),
    };
    let tab_a_dir = root.join("tab_a");
    std::fs::create_dir_all(&tab_a_dir).expect("mkdir tab_a");
    let tab_a_file = tab_a_dir.join("restored.md");
    std::fs::write(&tab_a_file, "![img](pic.png)").expect("write restored.md");
    let tab_a_img = tab_a_dir.join("pic.png");
    std::fs::write(&tab_a_img, b"PNGDATA").expect("write pic.png");

    let session_path = data_dir.join("session.json");
    std::fs::write(
        &session_path,
        json!({
            "version": 2,
            "tabs": [
                { "id": "t1", "path": tab_a_file.to_string_lossy() }
            ]
        })
        .to_string(),
    )
    .expect("write session.json");

    // Create a fresh CoreState as if restarting the app with session.json on disk.
    let restarted = CoreState::new(env, None);
    let payload = r#"{"version":1,"shapes":[]}"#;
    let save_resp = restarted.dispatch(&req(
        "saveImageDrawing",
        json!(["pic.png", payload, tab_a_dir.to_string_lossy()]),
    ));
    assert!(
        save_resp.ok,
        "expected restored session tab noteDir to be authorized: {:?}",
        save_resp.error
    );
    assert!(tab_a_dir.join("pic.png.draw.json").exists());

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
