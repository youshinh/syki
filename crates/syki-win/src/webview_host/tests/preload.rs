use super::*;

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
fn wake_preload_and_hide_teardown_offload_latency_and_perf_trace() {
    let dir = std::env::temp_dir().join(format!("syki_offload_bench_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("plugins")).expect("create plugins dir");
    std::fs::write(
        dir.join("config.json"),
        r#"{"general":{"trayResident":true,"language":"en"}}"#,
    )
    .unwrap();
    std::fs::write(dir.join("session.json"), r#"{"tabs":[]}"#).unwrap();

    // Populate multiple installed plugins so SHA-256 hashing does realistic disk work.
    let payload = vec![b'A'; 64 * 1024];
    for i in 0..8 {
        let pdir = dir.join("plugins").join(format!("bench-plugin-{i}"));
        std::fs::create_dir_all(&pdir).unwrap();
        std::fs::write(
            pdir.join("manifest.json"),
            format!(r#"{{"id":"bench-plugin-{i}","name":"Bench {i}","version":"1.0.0","main":"plugin.js"}}"#),
        )
        .unwrap();
        std::fs::write(pdir.join("plugin.js"), &payload).unwrap();
    }

    let _env_guard = PERF_TRACE_ENV_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let trace_file = dir.join("perf_trace.ndjson");
    let prev_trace = std::env::var_os("SYKI_PERF_TRACE_FILE");
    std::env::set_var("SYKI_PERF_TRACE_FILE", &trace_file);

    // Before: synchronous build_preload_script_with_seed on the UI thread.
    let wake_before_t0 = std::time::Instant::now();
    let sync_script = build_preload_script_with_seed(&dir, None);
    let wake_before_ms = wake_before_t0.elapsed().as_secs_f64() * 1000.0;
    write_perf_trace_event("wake_before_sync_preload", wake_before_ms);
    assert!(sync_script.starts_with("window.__sykiPreload = "));

    // After: offload build_preload_script_with_seed to a worker thread and coordinate via PreloadCoordinator.
    let coord = Arc::new(PreloadCoordinator::new());
    let (done_tx, done_rx) = mpsc::channel::<()>();
    let wake_after_t0 = std::time::Instant::now();
    let gen = coord.try_begin_attach(true).expect("bench attach");
    {
        let preload_dir = dir.clone();
        let preload_coord = Arc::clone(&coord);
        std::thread::spawn(move || {
            let script = build_preload_script_with_seed(&preload_dir, None);
            let _ = preload_coord.deliver(gen, script);
            let _ = done_tx.send(());
        });
    }
    let early = coord.mark_attach_ready(gen);
    coord.finish_attach(gen, true);
    let wake_after_ms = wake_after_t0.elapsed().as_secs_f64() * 1000.0;
    write_perf_trace_event("wake_after_async_preload", wake_after_ms);

    let async_ready = match early {
        Some(r) => r,
        None => {
            done_rx
                .recv_timeout(std::time::Duration::from_secs(5))
                .expect("preload worker should complete");
            coord
                .take_ready()
                .expect("completed preload should be available")
        }
    };
    assert_eq!(async_ready.generation, gen);
    assert!(async_ready.script.starts_with("window.__sykiPreload = "));

    // Before vs After hide teardown: synchronous config read + sidecar stop vs cached flag + stop_async.
    let sidecar_before =
        crate::llama_sidecar::LlamaSidecar::new(crate::llama_sidecar::SidecarConfig {
            label: "bench-before",
            endpoint_suffix: "/completion",
            idle_sleep_secs: 300,
            health_poll_timeout_ms: 5_000,
            health_request_timeout_ms: 500,
            poll_interval_ms: 50,
            creation_flags: crate::llama_sidecar::CREATE_NO_WINDOW,
        });
    let spawn_sleep_child = || {
        use std::os::windows::process::CommandExt;
        let mut cmd = std::process::Command::new("ping");
        cmd.args(["-n", "30", "127.0.0.1"])
            .creation_flags(crate::llama_sidecar::CREATE_NO_WINDOW)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())
    };
    sidecar_before
        .ensure_running_with(
            PathBuf::from("bench.gguf"),
            |_, _| spawn_sleep_child(),
            |_, _, _| Ok(()),
        )
        .expect("before sidecar started");
    let hide_before_t0 = std::time::Instant::now();
    assert!(read_startup_config_snapshot(&dir).tray_resident);
    sidecar_before.stop();
    let hide_before_ms = hide_before_t0.elapsed().as_secs_f64() * 1000.0;
    write_perf_trace_event("hide_before_sync_teardown", hide_before_ms);

    let sidecar_after =
        crate::llama_sidecar::LlamaSidecar::new(crate::llama_sidecar::SidecarConfig {
            label: "bench-after",
            endpoint_suffix: "/completion",
            idle_sleep_secs: 300,
            health_poll_timeout_ms: 5_000,
            health_request_timeout_ms: 500,
            poll_interval_ms: 50,
            creation_flags: crate::llama_sidecar::CREATE_NO_WINDOW,
        });
    sidecar_after
        .ensure_running_with(
            PathBuf::from("bench.gguf"),
            |_, _| spawn_sleep_child(),
            |_, _, _| Ok(()),
        )
        .expect("after sidecar started");
    let cached_tray = AtomicBool::new(true);
    let hide_after_t0 = std::time::Instant::now();
    assert!(cached_tray.load(Ordering::Acquire));
    sidecar_after.stop_async();
    let hide_after_ms = hide_after_t0.elapsed().as_secs_f64() * 1000.0;
    write_perf_trace_event("hide_after_async_teardown", hide_after_ms);

    match prev_trace {
        Some(v) => std::env::set_var("SYKI_PERF_TRACE_FILE", v),
        None => std::env::remove_var("SYKI_PERF_TRACE_FILE"),
    }

    let trace_contents = std::fs::read_to_string(&trace_file).expect("trace file written");
    eprintln!(
        "[offload bench] wake_before={wake_before_ms:.2}ms wake_after={wake_after_ms:.2}ms | hide_before={hide_before_ms:.2}ms hide_after={hide_after_ms:.2}ms"
    );
    assert!(trace_contents.contains("wake_before_sync_preload"));
    assert!(trace_contents.contains("wake_after_async_preload"));
    assert!(trace_contents.contains("hide_before_sync_teardown"));
    assert!(trace_contents.contains("hide_after_async_teardown"));
    assert!(
        wake_after_ms < 50.0,
        "offloaded wake UI dispatch should stay < 50ms, took {wake_after_ms:.2}ms"
    );
    assert!(
        hide_after_ms < 50.0,
        "offloaded hide UI teardown should stay < 50ms, took {hide_after_ms:.2}ms"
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
fn async_controller_generation_guards_stale_detach_failure_and_double_attach() {
    let coord = PreloadCoordinator::new();

    // 1. Begin async attach (g1); double-attach is rejected while in progress.
    let g1 = coord.try_begin_attach(false).expect("first attach starts");
    assert!(coord.is_current_attach_generation(g1));
    assert!(coord.try_begin_attach(false).is_none());

    // 2. Detach/invalidate mid-flight rejects stale g1; stale WM_APP_CONTROLLER_READY
    //    clears attach_in_progress via finish_attach(g1, false).
    coord.invalidate();
    assert!(!coord.is_current_attach_generation(g1));
    coord.finish_attach(g1, false);

    // 3. Failed async controller creation resets state via finish_attach(g2, false).
    let g2 = coord
        .try_begin_attach(true)
        .expect("reattach after invalidate succeeds");
    assert_ne!(g1, g2);
    assert!(coord.is_current_attach_generation(g2));
    assert!(!coord.is_current_attach_generation(g1));
    coord.finish_attach(g2, false);
    assert!(!coord.is_current_attach_generation(g2));

    // 4. Subsequent attach can start cleanly after failure cleanup.
    let g3 = coord
        .try_begin_attach(true)
        .expect("attach after failure cleanup succeeds");
    assert!(coord.is_current_attach_generation(g3));
    coord.finish_attach(g3, true);
    assert!(!coord.is_current_attach_generation(g3));
}

#[test]
fn partial_com_event_tokens_requires_all_four_tokens_to_commit() {
    let mut partial = PartialComEventTokens::default();
    assert!(partial.into_complete().is_none());

    partial.web_resource_requested = Some(11);
    assert!(partial.into_complete().is_none());

    partial.navigation_starting = Some(22);
    assert!(partial.into_complete().is_none());

    partial.new_window_requested = Some(33);
    assert!(partial.into_complete().is_none());

    partial.web_message_received = Some(44);
    let complete = partial
        .into_complete()
        .expect("all four COM event tokens should commit");
    assert_eq!(complete.web_resource_requested, 11);
    assert_eq!(complete.navigation_starting, 22);
    assert_eq!(complete.new_window_requested, 33);
    assert_eq!(complete.web_message_received, 44);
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
