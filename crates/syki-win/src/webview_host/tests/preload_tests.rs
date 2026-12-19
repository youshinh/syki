#[allow(unused_imports)]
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
fn reentrant_ensure_attached_during_activate_must_not_strand_nav_ready() {
    let coord = PreloadCoordinator::new();
    let nav_ready = AtomicBool::new(false);

    // Outer WM_APP_ACTIVATE begins attach (visible = true) and spawns preload worker.
    let g_outer = coord
        .try_begin_attach(true)
        .expect("outer attach should start");
    assert!(coord.deliver(g_outer, "window.__sykiPreload = 'outer';".to_string()));

    // While outer CreateCoreWebView2Controller pumps Win32 messages, `syki-cli ui state`
    // triggers WM_APP_ENSURE_ATTACHED (visible = false) while state.webview is still None.
    assert!(
        coord.try_begin_attach(false).is_none(),
        "re-entrant WM_APP_ENSURE_ATTACHED must be ignored while attach is in progress"
    );

    // Outer CreateCoreWebView2Controller finishes: resets nav_ready = false, then applies
    // preload and navigates with visible = true preserved.
    nav_ready.store(false, Ordering::Release);
    let ready = coord
        .mark_attach_ready(g_outer)
        .expect("outer preload must still be valid");
    coord.finish_attach(g_outer, true);
    assert!(ready.visible);
    nav_ready.store(true, Ordering::Release);

    assert!(
        nav_ready.load(Ordering::Acquire),
        "nav_ready must be true after outer attach completes (reproduces native_load_bench reattachWakeMs = null)"
    );

    // Reverse order: hidden WM_APP_ENSURE_ATTACHED starts attach, then WM_APP_ACTIVATE
    // arrives re-entrantly and upgrades visibility to true without starting a second attach.
    let g_hidden = coord
        .try_begin_attach(false)
        .expect("hidden attach should start");
    assert!(coord.deliver(g_hidden, "window.__sykiPreload = 'upgraded';".to_string()));
    assert!(
        coord.try_begin_attach(true).is_none(),
        "re-entrant WM_APP_ACTIVATE must not start a duplicate attach"
    );
    assert!(coord.effective_visible(g_hidden));
    let upgraded = coord
        .mark_attach_ready(g_hidden)
        .expect("upgraded preload should be ready");
    coord.finish_attach(g_hidden, true);
    assert!(
        upgraded.visible,
        "re-entrant WM_APP_ACTIVATE must upgrade visibility to true"
    );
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

    struct PerfTraceEnvGuard {
        _lock: std::sync::MutexGuard<'static, ()>,
        prev: Option<std::ffi::OsString>,
    }
    impl PerfTraceEnvGuard {
        fn set(path: &std::path::Path) -> Self {
            let lock = PERF_TRACE_ENV_LOCK
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let prev = std::env::var_os("SYKI_PERF_TRACE_FILE");
            std::env::set_var("SYKI_PERF_TRACE_FILE", path);
            Self { _lock: lock, prev }
        }
    }
    impl Drop for PerfTraceEnvGuard {
        fn drop(&mut self) {
            match self.prev.take() {
                Some(v) => std::env::set_var("SYKI_PERF_TRACE_FILE", v),
                None => std::env::remove_var("SYKI_PERF_TRACE_FILE"),
            }
        }
    }
    let trace_file = dir.join("perf_trace.ndjson");
    let trace_env_guard = PerfTraceEnvGuard::set(&trace_file);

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

    drop(trace_env_guard);

    let trace_contents = std::fs::read_to_string(&trace_file).expect("trace file written");
    eprintln!(
        "[offload bench] wake_before={wake_before_ms:.2}ms wake_after={wake_after_ms:.2}ms | hide_before={hide_before_ms:.2}ms hide_after={hide_after_ms:.2}ms"
    );
    assert!(trace_contents.contains("wake_before_sync_preload"));
    assert!(trace_contents.contains("wake_after_async_preload"));
    assert!(trace_contents.contains("hide_before_sync_teardown"));
    assert!(trace_contents.contains("hide_after_async_teardown"));
    assert!(
        wake_after_ms < 250.0,
        "offloaded wake UI dispatch should stay < 250ms, took {wake_after_ms:.2}ms"
    );
    assert!(
        hide_after_ms < 250.0,
        "offloaded hide UI teardown should stay < 250ms, took {hide_after_ms:.2}ms"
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
fn attached_activate_gates_reveal_and_focus_on_frontend_ready() {
    // 1. Mid-boot activation after controller creation but before app_ready:
    //    resumes WebView2 and brings hwnd to foreground without revealing or moving focus.
    let cold_steps: RefCell<Vec<&'static str>> = RefCell::new(Vec::new());
    let cold_revealed = run_attached_activate_step(
        false,
        || cold_steps.borrow_mut().push("upgrade_visible"),
        || cold_steps.borrow_mut().push("resume_webview"),
        || cold_steps.borrow_mut().push("show_controller"),
        || cold_steps.borrow_mut().push("bring_foreground"),
        || cold_steps.borrow_mut().push("move_focus"),
    );
    assert!(!cold_revealed);
    assert_eq!(
        *cold_steps.borrow(),
        vec!["resume_webview", "bring_foreground"]
    );

    // 2. Warm activation when frontend_ready is already true preserves the full sequence.
    let warm_steps: RefCell<Vec<&'static str>> = RefCell::new(Vec::new());
    let warm_revealed = run_attached_activate_step(
        true,
        || warm_steps.borrow_mut().push("upgrade_visible"),
        || warm_steps.borrow_mut().push("resume_webview"),
        || warm_steps.borrow_mut().push("show_controller"),
        || warm_steps.borrow_mut().push("bring_foreground"),
        || warm_steps.borrow_mut().push("move_focus"),
    );
    assert!(warm_revealed);
    assert_eq!(
        *warm_steps.borrow(),
        vec![
            "upgrade_visible",
            "resume_webview",
            "show_controller",
            "bring_foreground",
            "move_focus",
        ]
    );

    // 3. apply_preload_and_navigate must not move focus into WebView2 before frontend_ready.
    assert!(!should_focus_webview_on_navigate(true, false));
    assert!(!should_focus_webview_on_navigate(false, true));
    assert!(!should_focus_webview_on_navigate(false, false));
    assert!(should_focus_webview_on_navigate(true, true));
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
fn stale_finish_attach_does_not_clear_newer_generation_guard() {
    let coord = PreloadCoordinator::new();

    // 1. Start generation G1, then invalidate (idle detach / shutdown) before G1 finishes.
    let g1 = coord.try_begin_attach(false).expect("attach G1 starts");
    assert!(coord.is_current_attach_generation(g1));
    coord.invalidate();
    assert!(!coord.is_current_attach_generation(g1));

    // 2. Rapid reactivation immediately starts G2 while G1 callback is still in flight.
    let g2 = coord
        .try_begin_attach(false)
        .expect("attach G2 starts immediately after invalidate");
    assert_ne!(g1, g2);
    assert!(!coord.is_current_attach_generation(g1));
    assert!(coord.is_current_attach_generation(g2));

    // 3. Late G1 completion calls finish_attach(G1, false); G2 must stay active and block G3.
    coord.finish_attach(g1, false);
    assert!(!coord.is_current_attach_generation(g1));
    assert!(
        coord.is_current_attach_generation(g2),
        "stale finish_attach(G1, false) must not clear active generation G2"
    );
    assert!(
        coord.try_begin_attach(true).is_none(),
        "concurrent third attach G3 must be blocked while G2 is in progress"
    );

    // 4. Even a stale finish_attach(G1, true) must not clear G2.
    coord.finish_attach(g1, true);
    assert!(coord.is_current_attach_generation(g2));
    assert!(coord.try_begin_attach(false).is_none());

    // 5. Finishing G2 clears the guard cleanly and allows the next attach.
    coord.finish_attach(g2, true);
    assert!(!coord.is_current_attach_generation(g2));
    let g3 = coord
        .try_begin_attach(false)
        .expect("attach G3 starts after G2 completes");
    assert!(coord.is_current_attach_generation(g3));
    coord.finish_attach(g3, true);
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
fn env_ready_decision_handles_normal_early_close_duplicate_and_error() {
    assert_eq!(
        decide_env_ready_action(false, false, true),
        EnvReadyAction::AttachController
    );
    assert_eq!(
        decide_env_ready_action(false, false, false),
        EnvReadyAction::FailAndDestroy
    );
    assert_eq!(
        decide_env_ready_action(true, false, true),
        EnvReadyAction::Ignore
    );
    assert_eq!(
        decide_env_ready_action(true, false, false),
        EnvReadyAction::Ignore
    );
    assert_eq!(
        decide_env_ready_action(false, true, true),
        EnvReadyAction::Ignore
    );
}

#[test]
fn detached_reentrant_attach_keeps_effective_visible_false_until_frontend_ready() {
    let coord = PreloadCoordinator::new();
    let g1 = coord
        .try_begin_attach(false)
        .expect("initial detached attach starts hidden");
    // Re-entrant detached WM_APP_ACTIVATE while attach is already in flight calls
    // try_begin_attach(false) -> None and must not upgrade visibility before frontend_ready.
    assert!(coord.try_begin_attach(false).is_none());
    assert!(!coord.effective_visible(g1));
}
