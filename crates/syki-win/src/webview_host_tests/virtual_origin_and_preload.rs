use super::super::*;

#[test]
fn dispatch_rpc_message_handles_tracer_methods_and_errors() {
    let version_reply = dispatch_rpc_message(
        r#"{"id":"1","method":"getAppVersion","params":{}}"#,
        &default_tracer_handler,
    );
    let parsed: RpcResponse = serde_json::from_str(&version_reply).expect("valid response");
    assert!(parsed.ok);
    assert_eq!(parsed.id, "1");
    assert_eq!(
        parsed.result,
        Some(serde_json::json!(syki_core::APP_VERSION))
    );

    let ready_reply = dispatch_rpc_message(
        r#"{"id":"2","method":"uiReady","params":{}}"#,
        &default_tracer_handler,
    );
    let ready: RpcResponse = serde_json::from_str(&ready_reply).expect("valid response");
    assert!(ready.ok);
    assert_eq!(ready.result, Some(serde_json::json!(true)));

    let unknown_reply = dispatch_rpc_message(
        r#"{"id":"3","method":"nope","params":{}}"#,
        &default_tracer_handler,
    );
    let unknown: RpcResponse = serde_json::from_str(&unknown_reply).expect("valid response");
    assert!(!unknown.ok);
    assert_eq!(unknown.error.as_deref(), Some("unknown method: nope"));

    let bad_json = dispatch_rpc_message("{not json", &default_tracer_handler);
    let bad: RpcResponse = serde_json::from_str(&bad_json).expect("valid error envelope");
    assert!(!bad.ok);
    assert!(bad
        .error
        .as_deref()
        .unwrap_or("")
        .starts_with("invalid rpc request:"));
}

#[test]
fn resolve_virtual_request_enforces_origin_and_routes_dynamic_paths() {
    let dynamic: DynamicRouteHandler = Box::new(|req| {
        if req.rel_path == "/api/print/preview.pdf" {
            Some(ResourceResponse::simple(
                200,
                "application/pdf",
                b"%PDF-1.4".to_vec(),
            ))
        } else {
            None
        }
    });

    let root = resolve_virtual_request("https://app.syki.local/", Some(&dynamic))
        .expect("root index serves");
    assert_eq!(root.0, 200);
    assert_eq!(root.1, "text/html; charset=utf-8");

    let bundle = resolve_virtual_request(
        "https://app.syki.local/__boot_bundle.js?v=1.0.0",
        Some(&dynamic),
    )
    .expect("__boot_bundle.js serves");
    assert_eq!(bundle.0, 200);
    assert_eq!(bundle.1, "application/javascript; charset=utf-8");

    let pdf = resolve_virtual_request(
        "https://app.syki.local/api/print/preview.pdf",
        Some(&dynamic),
    )
    .expect("dynamic pdf route serves");
    assert_eq!(pdf, (200, "application/pdf", b"%PDF-1.4".to_vec()));

    assert!(
        resolve_virtual_request("https://evil.example/index.html", Some(&dynamic)).is_none(),
        "external origins must never fall through"
    );
    assert!(
        resolve_virtual_request("http://app.syki.local/index.html", Some(&dynamic)).is_none(),
        "non-https origin must be rejected"
    );
}

#[test]
fn tray_resident_defaults_true_and_respects_false() {
    let dir = std::env::temp_dir().join(format!("syki_tray_test_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp dir");

    assert!(read_startup_config_snapshot(&dir).tray_resident);
    assert!(parse_tray_resident_from_json("invalid json"));

    let lang_only = r#"{"general":{"language":"ja"}}"#;
    std::fs::write(dir.join("config.json"), lang_only).unwrap();
    assert!(read_startup_config_snapshot(&dir).tray_resident);
    assert!(parse_tray_resident_from_json(lang_only));

    let tray_false = r#"{"general":{"trayResident":false}}"#;
    std::fs::write(dir.join("config.json"), tray_false).unwrap();
    assert!(!read_startup_config_snapshot(&dir).tray_resident);
    assert!(!parse_tray_resident_from_json(tray_false));

    let tray_true = r#"{"general":{"trayResident":true}}"#;
    std::fs::write(dir.join("config.json"), tray_true).unwrap();
    assert!(read_startup_config_snapshot(&dir).tray_resident);
    assert!(parse_tray_resident_from_json(tray_true));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn is_allowed_virtual_uri_accepts_only_virtual_origin() {
    assert!(is_allowed_virtual_uri("https://app.syki.local/"));
    assert!(is_allowed_virtual_uri("https://app.syki.local/index.html"));
    assert!(is_allowed_virtual_uri(
        "https://app.syki.local/api/image?path=test.png"
    ));

    for rejected in [
        "",
        "https://app.syki.local",
        "https://app.syki.local.evil.example/",
        "http://app.syki.local/",
        "http://app.syki.local/index.html",
        "ws://app.syki.local/",
        "wss://app.syki.local/",
        "ws://127.0.0.1:1/",
        "wss://evil.example/socket",
        "https://evil.example/",
        "https://evil.example/index.html",
        "file:///C:/Windows/win.ini",
        "data:text/html,<script>alert(1)</script>",
        "javascript:alert(1)",
        "about:blank",
    ] {
        assert!(
            !is_allowed_virtual_uri(rejected),
            "expected URI to be rejected: {rejected}"
        );
    }
}

#[test]
fn response_headers_apply_csp_to_index_and_no_store_to_ext() {
    let csp = crate::ext_store::content_security_policy();
    let script_src = csp
        .split(';')
        .map(str::trim)
        .find(|d| d.starts_with("script-src "))
        .expect("CSP must include script-src");
    assert!(
        !script_src.contains("'unsafe-inline'"),
        "script-src must exclude 'unsafe-inline': {script_src}"
    );
    assert!(
        csp.contains("object-src 'none'"),
        "CSP must set object-src 'none': {csp}"
    );

    let root_hdr = build_response_headers(200, "text/html; charset=utf-8", "");
    assert!(root_hdr.contains("Cache-Control: no-store"));
    assert!(root_hdr.contains(&format!("Content-Security-Policy: {csp}")));
    assert!(root_hdr.contains("X-Content-Type-Options: nosniff"));

    let idx_hdr = build_response_headers(200, "text/html; charset=utf-8", "index.html");
    assert!(idx_hdr.contains("Content-Security-Policy:"));
    assert!(idx_hdr.contains("X-Content-Type-Options: nosniff"));

    let ext_hdr = build_response_headers_with_meta(
        200,
        "text/css; charset=utf-8",
        "__ext/r/1/user.css",
        Some("W/\"10-1-0\""),
        Some("Tue, 15 Dec 2026 03:37:04 GMT"),
        Some(16),
    );
    assert!(ext_hdr.contains("Cache-Control: private, max-age=0, must-revalidate"));
    assert!(ext_hdr.contains("ETag: W/\"10-1-0\""));
    assert!(ext_hdr.contains("Last-Modified: Tue, 15 Dec 2026 03:37:04 GMT"));
    assert!(ext_hdr.contains("Content-Length: 16"));
    assert!(!ext_hdr.contains("Content-Security-Policy:"));
    assert!(ext_hdr.contains("X-Content-Type-Options: nosniff"));

    let ext_304_hdr = build_response_headers_with_meta(
        304,
        "text/css; charset=utf-8",
        "__ext/r/1/user.css",
        Some("W/\"10-1-0\""),
        Some("Tue, 15 Dec 2026 03:37:04 GMT"),
        Some(16),
    );
    assert!(ext_304_hdr.contains("Cache-Control: private, max-age=0, must-revalidate"));
    assert!(ext_304_hdr.contains("ETag: W/\"10-1-0\""));
    assert!(!ext_304_hdr.contains("Content-Length:"));
    assert_eq!(reason_phrase_for(304), "Not Modified");
    assert_eq!(reason_phrase_for(413), "Payload Too Large");

    let ext_403_hdr =
        build_response_headers(403, "text/plain; charset=utf-8", "__ext/r/1/user.css");
    assert!(ext_403_hdr.contains("Cache-Control: no-store"));

    let ext_svg_hdr =
        build_response_headers(200, "image/svg+xml", "__ext/plugins/p1/assets/icon.svg");
    assert!(ext_svg_hdr.contains("Cache-Control: private, max-age=0, must-revalidate"));
    assert!(ext_svg_hdr.contains("Content-Security-Policy: default-src 'none'; sandbox"));
    assert!(ext_svg_hdr.contains("X-Content-Type-Options: nosniff"));

    let js_hdr = build_response_headers(200, "application/javascript; charset=utf-8", "js/app.js");
    assert!(js_hdr.contains("Cache-Control: public, max-age=31536000, immutable"));
    assert!(!js_hdr.contains("Content-Security-Policy:"));
    assert!(js_hdr.contains("X-Content-Type-Options: nosniff"));

    for img_path in ["api/image", "/api/image", "/api/image?path=x.svg"] {
        let svg_hdr = build_response_headers_with_meta(
            200,
            "image/svg+xml",
            img_path,
            Some("W/\"2a-5-0\""),
            None,
            Some(42),
        );
        assert!(svg_hdr.contains("Cache-Control: private, max-age=0, must-revalidate"));
        assert!(svg_hdr.contains("ETag: W/\"2a-5-0\""));
        assert!(svg_hdr.contains("Content-Length: 42"));
        assert!(svg_hdr.contains("Content-Security-Policy: default-src 'none'; sandbox"));
        assert!(svg_hdr.contains("X-Content-Type-Options: nosniff"));

        let err_hdr = build_response_headers(403, "text/plain; charset=utf-8", img_path);
        assert!(err_hdr.contains("Cache-Control: no-store"));
        assert!(err_hdr.contains("Content-Security-Policy: default-src 'none'; sandbox"));
    }

    let worker_csp = crate::ext_store::worker_content_security_policy();
    assert!(worker_csp.contains("worker-src 'none'"));
    assert!(worker_csp.contains("connect-src 'none'"));
    assert!(worker_csp.contains("script-src 'self' https://app.syki.local"));
    assert!(worker_csp.contains("object-src 'none'"));

    for worker_path in ["js/plugin_worker.js", "/js/plugin_worker.js"] {
        let hdr = build_response_headers(200, "application/javascript; charset=utf-8", worker_path);
        assert!(hdr.contains("Cache-Control: public, max-age=31536000, immutable"));
        assert!(hdr.contains(&format!("Content-Security-Policy: {worker_csp}")));
        assert!(hdr.contains("X-Content-Type-Options: nosniff"));
    }

    let codec_hdr = build_response_headers(
        200,
        "application/javascript; charset=utf-8",
        "js/plugin_rpc_codec.js",
    );
    assert!(codec_hdr.contains(&format!("Content-Security-Policy: {worker_csp}")));
    assert!(codec_hdr.contains("X-Content-Type-Options: nosniff"));

    for ext_js_path in [
        "__ext/r/1/plugins/p1/plugin.js",
        "/__ext/r/1/plugins/p1/plugin.js",
        "__ext/r/1/plugins/p1/nested.js?v=1",
    ] {
        let hdr = build_response_headers(200, "application/javascript; charset=utf-8", ext_js_path);
        assert!(hdr.contains("Cache-Control: private, max-age=0, must-revalidate"));
        assert!(hdr.contains(&format!("Content-Security-Policy: {worker_csp}")));
        assert!(hdr.contains("X-Content-Type-Options: nosniff"));
    }

    assert!(WEB_RESOURCE_FILTER_PATTERNS.contains(&"ws://*"));
    assert!(WEB_RESOURCE_FILTER_PATTERNS.contains(&"wss://*"));
}

#[test]
fn preload_script_includes_ext_flags_and_preserves_existing_keys() {
    let dir = std::env::temp_dir().join(format!("syki_preload_ext_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp dir");
    std::fs::write(dir.join("user.css"), b"body {}").unwrap();

    let script = build_preload_script_with_seed(&dir, None);
    let first_line = script.lines().next().unwrap_or("");
    let json_str = first_line
        .strip_prefix("window.__sykiPreload = ")
        .and_then(|s| s.strip_suffix(';'))
        .expect("valid preload assignment");
    let parsed: serde_json::Value = serde_json::from_str(json_str).expect("valid json");
    assert!(parsed.get("config").is_some());
    assert!(parsed.get("session").is_some());
    assert_eq!(parsed["caps"]["os"], "win32");
    assert_eq!(parsed["ext"]["hasUserCss"], true);
    assert!(parsed["ext"]["hasPlugins"].is_boolean());
    assert!(parsed["ext"]["safeMode"].is_boolean());
    assert!(parsed["ext"]["isPortableCss"].is_boolean());
    assert!(
        script.contains("initUserCss"),
        "preload script must include ext_css initialization"
    );
    assert!(
        script.contains("__earlyKeys"),
        "preload script must include early_key_hook"
    );
    assert!(
        script.contains("syki_look"),
        "preload script must include boot_look"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn preload_script_reassembles_v2_session_buffers_and_reads_legacy() {
    let dir = std::env::temp_dir().join(format!("syki_preload_sess_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp dir");

    let store = syki_core::storage::SessionStore::new(dir.join("session.json"));
    let delta = serde_json::json!({
        "manifest": {
            "version": 2,
            "activeTabId": "t1",
            "tabs": [
                { "id": "t1", "title": "draft.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 1 }
            ]
        },
        "buffers": { "t1": "preloaded buffer text" }
    });
    store
        .save_delta_raw_with_durability(
            &delta.to_string(),
            syki_core::storage::SessionSaveDurability::Autosave,
        )
        .expect("save delta");

    let script = build_preload_script_with_seed(&dir, None);
    let first_line = script.lines().next().unwrap_or("");
    let json_str = first_line
        .strip_prefix("window.__sykiPreload = ")
        .and_then(|s| s.strip_suffix(';'))
        .expect("valid preload assignment");
    let parsed: serde_json::Value = serde_json::from_str(json_str).expect("valid json");
    let sess_str = parsed["session"]
        .as_str()
        .expect("preloaded session string");
    let sess: serde_json::Value = serde_json::from_str(sess_str).expect("valid session json");
    assert_eq!(sess["tabs"][0]["content"], "preloaded buffer text");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn inject_resolved_dropped_paths_rewrites_matching_method_only() {
    let paths = vec![r"C:\outside\note.md".to_string(), String::new()];
    let rewritten = inject_resolved_dropped_paths(
        r#"{"id":"7","method":"resolveDroppedFilePaths","params":[]}"#,
        &paths,
    )
    .expect("should rewrite resolveDroppedFilePaths");
    let parsed: serde_json::Value = serde_json::from_str(&rewritten).expect("valid json");
    assert_eq!(parsed["id"], "7");
    assert_eq!(parsed["method"], "resolveDroppedFilePaths");
    assert_eq!(
        parsed["params"],
        serde_json::json!([[r"C:\outside\note.md", ""]])
    );

    assert!(inject_resolved_dropped_paths(
        r#"{"id":"8","method":"readFileByPath","params":["a.md"]}"#,
        &paths,
    )
    .is_none());
}

#[test]
fn preload_coordinator_handles_async_early_and_stale_generations() {
    let coord = PreloadCoordinator::new();

    // 1. Normal async delivery: attach finishes before preload worker completes.
    let g1 = coord.try_begin_attach(true).expect("attach g1");
    assert!(coord.mark_attach_ready(g1).is_none());
    coord.finish_attach(g1, true);
    assert!(coord.deliver(g1, "window.__sykiPreload = 1;".to_string()));
    let ready = coord
        .take_ready()
        .expect("active generation should be ready");
    assert_eq!(ready.generation, g1);
    assert_eq!(ready.script, "window.__sykiPreload = 1;");
    assert!(ready.visible);
    assert!(coord.take_ready().is_none());

    // 2. Early worker completion during CreateCoreWebView2Controller:
    // WM_APP_PRELOAD_READY arriving before mark_attach_ready must NOT consume or drop it.
    let g2 = coord.try_begin_attach(false).expect("attach g2");
    assert!(coord.deliver(g2, "window.__sykiPreload = 2;".to_string()));
    assert!(
        coord.take_ready().is_none(),
        "take_ready must wait until COM handlers are registered"
    );
    let ready2 = coord
        .mark_attach_ready(g2)
        .expect("mark_attach_ready should return already-delivered preload");
    coord.finish_attach(g2, true);
    assert_eq!(ready2.generation, g2);
    assert_eq!(ready2.script, "window.__sykiPreload = 2;");
    assert!(!ready2.visible);

    // 3. Stale generation discarded after detach (TIMER_DETACH_COMMIT) or WM_DESTROY.
    let g3 = coord.try_begin_attach(true).expect("attach g3");
    assert!(coord.mark_attach_ready(g3).is_none());
    coord.finish_attach(g3, true);
    let _invalidated = coord.invalidate();
    assert!(
        !coord.deliver(g3, "stale".to_string()),
        "late worker completion after detach/destroy must be rejected"
    );
    assert!(coord.take_ready().is_none());

    // 4. Queued preload cleared when detach/destroy invalidates before WM_APP_PRELOAD_READY runs.
    let g4 = coord.try_begin_attach(true).expect("attach g4");
    assert!(coord.deliver(g4, "queued-before-detach".to_string()));
    coord.invalidate();
    coord.finish_attach(g4, true);
    assert!(
        coord.take_ready().is_none(),
        "queued preload from invalidated generation must be discarded"
    );

    // 5. Failed attach releases attach_in_progress and invalidates pending preload.
    let g5 = coord.try_begin_attach(true).expect("attach g5");
    assert!(coord.deliver(g5, "failed-attach".to_string()));
    coord.finish_attach(g5, false);
    assert!(coord.take_ready().is_none());
    let g6 = coord
        .try_begin_attach(true)
        .expect("attach g6 after failure");
    assert_ne!(g5, g6);
    assert!(!coord.deliver(g5, "late-from-failed".to_string()));
    assert!(coord.deliver(g6, "current".to_string()));
    let ready6 = coord
        .mark_attach_ready(g6)
        .expect("latest generation ready");
    coord.finish_attach(g6, true);
    assert_eq!(ready6.script, "current");
}

#[test]
fn cached_tray_resident_loads_at_startup_and_updates_via_host_handle() {
    let dir = std::env::temp_dir().join(format!("syki_tray_cache_test_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp dir");

    // Missing config defaults to true.
    let tray_default = read_startup_config_snapshot(&dir).tray_resident;
    assert!(tray_default);

    // Explicit false in config.json is loaded at startup.
    std::fs::write(
        dir.join("config.json"),
        r#"{"general":{"trayResident":false}}"#,
    )
    .unwrap();
    let tray_false = read_startup_config_snapshot(&dir).tray_resident;
    assert!(!tray_false);

    let shared_tray = Arc::new(AtomicBool::new(tray_false));
    let handle = HostHandle {
        event_sender: Arc::new(|_| {}),
        task_guard: ActiveTaskGuard::new(),
        hwnd_raw: 0,
        hotkey_main: Arc::new(Mutex::new("Ctrl+Alt+M".to_string())),
        hotkey_qc: Arc::new(Mutex::new("Ctrl+Shift+Q".to_string())),
        frontend_ready: Arc::new(FrontendReadySignal::new()),
        tray_resident: Arc::clone(&shared_tray),
        on_detach: Arc::new(Mutex::new(None)),
        reattach_cache: Arc::new(Mutex::new(CachedReattachState::default())),
    };
    assert!(!handle.is_tray_resident());

    // HostHandle::set_tray_resident updates the shared cache without touching disk.
    handle.set_tray_resident(true);
    assert!(shared_tray.load(Ordering::Acquire));
    assert!(handle.is_tray_resident());

    // saveConfig via CoreState updates HostHandle's cached trayResident flag.
    let dispatcher = crate::rpc_dispatch::CoreState::new(
        syki_core::rpc::RuntimeEnv {
            data_dir: dir.clone(),
            instance_id: "tray-test".to_string(),
        },
        None,
    );
    dispatcher.set_host_handle(handle.clone());
    let req = RpcRequest {
        id: "tray-1".to_string(),
        method: "saveConfig".to_string(),
        params: serde_json::json!([r#"{"general":{"trayResident":false}}"#]),
    };
    let resp = dispatcher.dispatch(&req);
    assert!(resp.ok, "saveConfig should succeed: {:?}", resp.error);
    assert!(
        !shared_tray.load(Ordering::Acquire),
        "saveConfig must update cached trayResident to false"
    );

    // Merge save omitting trayResident must preserve existing trayResident=false on disk.
    let req_omitted = RpcRequest {
        id: "tray-2".to_string(),
        method: "saveConfig".to_string(),
        params: serde_json::json!([r#"{"general":{"language":"ja"}}"#]),
    };
    let resp2 = dispatcher.dispatch(&req_omitted);
    assert!(resp2.ok);
    assert!(
        !shared_tray.load(Ordering::Acquire),
        "merge save omitting trayResident must preserve persisted trayResident=false"
    );

    // Explicit null deletion marker removes trayResident and restores default true.
    let req_deleted = RpcRequest {
        id: "tray-3".to_string(),
        method: "saveConfig".to_string(),
        params: serde_json::json!([r#"{"general":{"trayResident":null}}"#]),
    };
    let resp3 = dispatcher.dispatch(&req_deleted);
    assert!(resp3.ok);
    assert!(
        shared_tray.load(Ordering::Acquire),
        "deleting trayResident via null marker restores default true"
    );

    // Host-routed CLI config.set must also synchronize HostHandle trayResident.
    dispatcher
        .set_config_key_from_cli(
            "general.trayResident",
            serde_json::json!(false),
            Some(&handle),
        )
        .expect("cli set trayResident");
    assert!(
        !shared_tray.load(Ordering::Acquire),
        "CLI config.set must synchronize cached trayResident to false"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn startup_config_snapshot_and_preload_seed_reuse_single_read() {
    let dir = std::env::temp_dir().join(format!("syki_single_read_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp dir");

    let cfg_raw = r#"{"general":{"trayResident":false,"language":"ja"},"shortcuts":{"globalSummon":"Ctrl+Alt+K","quickCapture":"Ctrl+Shift+L"}}"#;
    std::fs::write(dir.join("config.json"), cfg_raw).unwrap();

    let snap = read_startup_config_snapshot(&dir);
    assert_eq!(snap.main_hk, "Ctrl+Alt+K");
    assert_eq!(snap.qc_hk, "Ctrl+Shift+L");
    assert!(!snap.tray_resident);
    assert_eq!(snap.raw_json.as_deref(), Some(cfg_raw));

    // Remove config.json on disk to prove build_preload_script_with_seed reuses the seed
    // instead of reading config.json or perf_params.json a second time.
    std::fs::remove_file(dir.join("config.json")).unwrap();
    let seed = PreloadSeed {
        config_json: Some(snap.raw_json),
        perf_params: Some(Some(serde_json::json!({
            "startup": { "backgroundSyncDelayMs": 75 }
        }))),
    };
    let script = build_preload_script_with_seed(&dir, Some(&seed));
    let first_line = script.lines().next().unwrap_or("");
    let json_str = first_line
        .strip_prefix("window.__sykiPreload = ")
        .and_then(|s| s.strip_suffix(';'))
        .expect("valid preload assignment");
    let parsed: serde_json::Value = serde_json::from_str(json_str).expect("valid json");
    assert_eq!(parsed["config"].as_str(), Some(cfg_raw));
    assert_eq!(parsed["perf"]["startup"]["backgroundSyncDelayMs"], 75);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn detached_reattach_passes_cached_config_json_seed_to_build_preload_script() {
    let dir = std::env::temp_dir().join(format!("syki_reattach_seed_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp dir");

    let cfg_raw = r#"{"appearance":{"look":"paper","accent":"blue"},"general":{"fontSize":16,"trayResident":false}}"#;
    std::fs::write(dir.join("config.json"), cfg_raw).unwrap();
    std::fs::write(
        dir.join("session.json"),
        r#"{"activeTabId":"t1","tabs":[{"id":"t1","title":"Cached.md","content":"hello cached"}]}"#,
    )
    .unwrap();

    let startup_cfg = read_startup_config_snapshot(&dir);
    let (boot_membrane, session_meta) =
        read_boot_membrane_snapshot(&dir, startup_cfg.parsed_val.as_ref(), None);
    let cache = CachedReattachState::from_startup(&startup_cfg, boot_membrane, session_meta);
    assert_eq!(cache.config_json.as_deref(), Some(cfg_raw));
    assert_eq!(cache.boot_membrane.title, "Cached.md");
    assert_eq!(cache.boot_membrane.content, "hello cached");
    assert!(!cache.boot_membrane.palette.dark_title_bar);
    assert_eq!(cache.boot_membrane.font_px, 16);

    // Delete config.json on disk to prove detached reattach passes PreloadSeed.config_json
    // as Some(...) and build_preload_script_with_seed reuses it without reading config.json.
    std::fs::remove_file(dir.join("config.json")).unwrap();
    let perf = Some(serde_json::json!({ "startup": { "backgroundSyncDelayMs": 50 } }));
    let seed = cache.build_preload_seed(perf);
    assert_eq!(seed.config_json, Some(Some(cfg_raw.to_string())));

    let script = build_preload_script_with_seed(&dir, Some(&seed));
    let first_line = script.lines().next().unwrap_or("");
    let json_str = first_line
        .strip_prefix("window.__sykiPreload = ")
        .and_then(|s| s.strip_suffix(';'))
        .expect("valid preload assignment");
    let parsed: serde_json::Value = serde_json::from_str(json_str).expect("valid json");
    assert_eq!(parsed["config"].as_str(), Some(cfg_raw));
    assert_eq!(parsed["perf"]["startup"]["backgroundSyncDelayMs"], 50);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn reattach_cache_updates_on_save_and_async_refreshes_on_external_disk_edits() {
    let dir = std::env::temp_dir().join(format!("syki_reattach_refresh_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp dir");

    let cfg_v1 = r#"{"appearance":{"look":"ink","accent":"olive"},"general":{"trayResident":true,"fontSize":14}}"#;
    let sess_v1 =
        r#"{"activeTabId":"t1","tabs":[{"id":"t1","title":"Note1.md","content":"v1 body"}]}"#;
    std::fs::write(dir.join("config.json"), cfg_v1).unwrap();
    std::fs::write(dir.join("session.json"), sess_v1).unwrap();

    let startup_cfg = read_startup_config_snapshot(&dir);
    let (boot_membrane, session_meta) =
        read_boot_membrane_snapshot(&dir, startup_cfg.parsed_val.as_ref(), None);
    let cache = Arc::new(Mutex::new(CachedReattachState::from_startup(
        &startup_cfg,
        boot_membrane,
        session_meta,
    )));
    let tray_resident = Arc::new(AtomicBool::new(startup_cfg.tray_resident));

    // 1. Unchanged metadata on wake -> no-op refresh.
    let noop = refresh_reattach_cache_if_stale(&dir, &cache, &tray_resident);
    assert!(noop.config_changed.is_none());
    assert!(!noop.boot_membrane_updated);

    // 2. Active-use saveConfig / saveSessionDelta update cache in-place via HostHandle.
    let handle = HostHandle {
        event_sender: Arc::new(|_| {}),
        task_guard: ActiveTaskGuard::new(),
        hwnd_raw: 0,
        hotkey_main: Arc::new(Mutex::new("Ctrl+Alt+M".to_string())),
        hotkey_qc: Arc::new(Mutex::new("Ctrl+Shift+Q".to_string())),
        frontend_ready: Arc::new(FrontendReadySignal::new()),
        tray_resident: Arc::clone(&tray_resident),
        on_detach: Arc::new(Mutex::new(None)),
        reattach_cache: Arc::clone(&cache),
    };
    let cfg_v2 = r#"{"appearance":{"look":"paper","accent":"blue"},"general":{"trayResident":false,"fontSize":18}}"#;
    std::fs::write(dir.join("config.json"), cfg_v2).unwrap();
    handle.update_cached_config(cfg_v2, &dir.join("config.json"));
    assert!(!tray_resident.load(Ordering::Acquire));
    {
        let guard = cache.lock().unwrap();
        assert_eq!(guard.config_json.as_deref(), Some(cfg_v2));
        assert!(!guard.boot_membrane.palette.dark_title_bar);
        assert_eq!(guard.boot_membrane.font_px, 18);
    }

    let sess_v2 =
        r#"{"activeTabId":"t2","tabs":[{"id":"t2","title":"Note2.md","content":"v2 body"}]}"#;
    std::fs::write(dir.join("session.json"), sess_v2).unwrap();
    handle.update_cached_session_preview(
        Some(("Note2.md".to_string(), "v2 body".to_string())),
        &dir.join("session.json"),
    );
    {
        let guard = cache.lock().unwrap();
        assert_eq!(guard.boot_membrane.title, "Note2.md");
        assert_eq!(guard.boot_membrane.content, "v2 body");
    }
    // Metadata matches after in-process updates -> still no-op.
    let noop2 = refresh_reattach_cache_if_stale(&dir, &cache, &tray_resident);
    assert!(noop2.config_changed.is_none());
    assert!(!noop2.boot_membrane_updated);

    // 3. External edit to config.json and session.json while detached -> async refresh
    //    updates cached config_json, boot_membrane, tray_resident, and emits config_changed.
    let cfg_ext = r#"{"appearance":{"look":"ink","accent":"vermilion"},"general":{"trayResident":true,"fontSize":20},"extra":"changed-len"}"#;
    let sess_ext = r#"{"activeTabId":"t3","tabs":[{"id":"t3","title":"External.md","content":"edited outside syki"}]}"#;
    std::fs::write(dir.join("config.json"), cfg_ext).unwrap();
    std::fs::write(dir.join("session.json"), sess_ext).unwrap();

    let refreshed = refresh_reattach_cache_if_stale(&dir, &cache, &tray_resident);
    assert!(refreshed.boot_membrane_updated);
    assert_eq!(
        refreshed
            .config_changed
            .as_ref()
            .and_then(|v| v.pointer("/appearance/accent"))
            .and_then(|v| v.as_str()),
        Some("vermilion")
    );
    assert!(tray_resident.load(Ordering::Acquire));
    {
        let guard = cache.lock().unwrap();
        assert_eq!(guard.config_json.as_deref(), Some(cfg_ext));
        assert!(guard.boot_membrane.palette.dark_title_bar);
        assert_eq!(guard.boot_membrane.font_px, 20);
        assert_eq!(guard.boot_membrane.title, "External.md");
        assert_eq!(guard.boot_membrane.content, "edited outside syki");
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn startup_meta_captured_from_open_handles_without_path_restat() {
    let dir = std::env::temp_dir().join(format!("syki_startup_meta_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp dir");

    let cfg_raw = r#"{"appearance":{"look":"ink","accent":"olive"},"general":{"fontSize":15}}"#;
    let sess_raw =
        r#"{"activeTabId":"t1","tabs":[{"id":"t1","title":"Memo.md","content":"hello"}]}"#;
    std::fs::write(dir.join("config.json"), cfg_raw).unwrap();
    std::fs::write(dir.join("session.json"), sess_raw).unwrap();

    let startup_cfg = read_startup_config_snapshot(&dir);
    let (boot_membrane, session_meta) =
        read_boot_membrane_snapshot(&dir, startup_cfg.parsed_val.as_ref(), None);

    // Delete both files before constructing CachedReattachState::from_startup to prove
    // it reuses metadata captured from the open handles and performs zero path stats.
    std::fs::remove_file(dir.join("config.json")).unwrap();
    std::fs::remove_file(dir.join("session.json")).unwrap();

    let cache = CachedReattachState::from_startup(&startup_cfg, boot_membrane, session_meta);
    assert!(cache.config_meta.exists);
    assert_eq!(cache.config_meta.len, cfg_raw.len() as u64);
    assert!(cache.session_meta.exists);
    assert_eq!(cache.session_meta.len, sess_raw.len() as u64);

    let _ = std::fs::remove_dir_all(&dir);
}
