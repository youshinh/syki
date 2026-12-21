use super::super::*;
use super::PERF_TRACE_ENV_LOCK;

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

    // Before vs After hide teardown: synchronous config read + sidecar stop vs cached flag + reap_if_idle_async.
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
    assert!(sidecar_after.reap_if_idle_async());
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
fn wait_for_frontend_ready_returns_immediately_when_already_ready() {
    let frontend_ready = FrontendReadySignal::with_initial(true);
    let t0 = std::time::Instant::now();
    let res = frontend_ready.wait(std::time::Duration::from_millis(500));
    assert!(res.is_ok());
    assert!(
        t0.elapsed() < std::time::Duration::from_millis(150),
        "warm path should not sleep for the timeout when frontend_ready is already true (took {:?})",
        t0.elapsed()
    );
}

#[test]
fn wait_for_frontend_ready_waits_until_signal_arrives() {
    let frontend_ready = Arc::new(FrontendReadySignal::new());
    let setter_flag = Arc::clone(&frontend_ready);
    let handle = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(25));
        setter_flag.set_ready(true);
    });
    let res = frontend_ready.wait(std::time::Duration::from_millis(500));
    handle.join().expect("setter thread");
    assert!(res.is_ok(), "expected frontend_ready to succeed: {res:?}");
}

#[test]
fn frontend_ready_signal_wakes_immediately_without_polling_quantum() {
    let signal = Arc::new(FrontendReadySignal::new());
    let setter = Arc::clone(&signal);
    let (tx_fired, rx_fired) = std::sync::mpsc::channel();
    let handle = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(20));
        let fired_at = std::time::Instant::now();
        setter.set_ready(true);
        let _ = tx_fired.send(fired_at);
    });
    let res = signal.wait(std::time::Duration::from_millis(2_000));
    let woke_at = std::time::Instant::now();
    let fired_at = rx_fired.recv().expect("fired timestamp");
    handle.join().expect("setter thread");
    assert!(res.is_ok(), "expected signal.wait to succeed: {res:?}");
    let wake_lag = woke_at.saturating_duration_since(fired_at);
    assert!(
        wake_lag < std::time::Duration::from_millis(150),
        "Condvar wakeup should complete promptly well before timeout, got {wake_lag:?}"
    );
}

#[test]
fn wait_for_frontend_ready_times_out_when_never_signaled() {
    let frontend_ready = FrontendReadySignal::new();
    let res = frontend_ready.wait(std::time::Duration::from_millis(35));
    let err = res.expect_err("expected timeout error when frontend_ready stays false");
    assert!(
        err.contains("frontend not ready"),
        "unexpected timeout error message: {err}"
    );
}

#[test]
fn headless_ensure_attached_rearms_idle_detach_only_when_hidden_and_enabled() {
    assert!(should_rearm_idle_detach_on_ensure_attached(false, 180_000));
    assert!(should_rearm_idle_detach_on_ensure_attached(false, 1));
    assert!(!should_rearm_idle_detach_on_ensure_attached(false, 0));
    assert!(!should_rearm_idle_detach_on_ensure_attached(true, 180_000));
    assert!(!should_rearm_idle_detach_on_ensure_attached(true, 0));
}

#[test]
fn devtools_call_task_guard_defers_detach_until_completion_or_drop() {
    let guard = ActiveTaskGuard::new();
    assert!(!guard.is_active());

    let (tx, _rx) = mpsc::channel::<Result<String, String>>();
    let slot = Arc::new(Mutex::new(Some((tx, Some(guard.acquire())))));
    assert!(
        guard.is_active(),
        "detach guard must be active while CDP call is in flight"
    );

    let taken = slot.lock().unwrap().take();
    assert!(taken.is_some());
    assert!(
        guard.is_active(),
        "token stays active until completion block drops it"
    );
    drop(taken);
    assert!(
        !guard.is_active(),
        "detach guard must clear once CDP call completes"
    );
}

#[test]
fn close_handshake_is_idempotent_bounded_and_handles_detached_webview() {
    // Attached WebView2 starts flush once; repeated close requests are idempotent.
    let hs = CloseHandshake::new(DEFAULT_CLOSE_COMMIT_MS);
    assert!(!hs.is_closing());
    assert_eq!(hs.timeout_ms(), 1500);
    assert_eq!(hs.begin(true), CloseDecision::StartFlush);
    assert!(hs.is_closing());
    assert_eq!(hs.begin(true), CloseDecision::AlreadyClosing);
    assert_eq!(hs.begin(false), CloseDecision::AlreadyClosing);

    // First completion (ack or TIMER_CLOSE_COMMIT) succeeds; second is a no-op.
    assert!(hs.complete());
    assert!(!hs.complete());

    // Detached WebView2 destroys immediately without waiting for a renderer reply.
    let detached = CloseHandshake::new(9999);
    assert_eq!(
        detached.timeout_ms(),
        MAX_CLOSE_COMMIT_MS,
        "close timeout must be clamped to <= 1500 ms"
    );
    assert_eq!(detached.begin(false), CloseDecision::DestroyNow);
    assert!(!detached.complete());

    // Ack before close began must be ignored.
    let idle = CloseHandshake::new(500);
    assert!(!idle.complete());
}

#[test]
fn close_ack_message_parser_recognizes_valid_ack_only() {
    assert!(is_close_ack_message(r#"{"__host_close_ack":true}"#));
    assert!(!is_close_ack_message(r#"{"__host_close_ack":false}"#));
    assert!(!is_close_ack_message(
        r#"{"id":"1","method":"saveSessionDeltaSync","params":[]}"#
    ));
    assert!(!is_close_ack_message("{not-json"));
}

#[test]
fn hide_ack_message_parser_recognizes_valid_tokenized_ack_only() {
    assert_eq!(
        parse_hide_ack_token(r#"{"__host_hide_ack":true,"token":1}"#),
        Some(1)
    );
    assert_eq!(
        parse_hide_ack_token(r#"{"__host_hide_ack":true,"token":42}"#),
        Some(42)
    );
    assert_eq!(
        parse_hide_ack_token(r#"{"__host_hide_ack":true,"token":0}"#),
        None
    );
    assert_eq!(
        parse_hide_ack_token(r#"{"__host_hide_ack":false,"token":7}"#),
        None
    );
    assert_eq!(parse_hide_ack_token(r#"{"__host_hide_ack":true}"#), None);
    assert_eq!(parse_hide_ack_token(r#"{"__host_close_ack":true}"#), None);
    assert_eq!(parse_hide_ack_token("{not-json"), None);
}

#[test]
fn hide_suspend_coordinator_handles_ack_timeout_restore_and_stale_tokens() {
    // 1) Normal hide-save -> matching token ack completes suspension; duplicate ack is ignored.
    let coord = HideSuspendCoordinator::new(9999);
    assert_eq!(
        coord.timeout_ms(),
        MAX_HIDE_COMMIT_MS,
        "hide timeout must be clamped to <= 1500 ms"
    );
    let d1 = coord.begin(false, true, true, CanvasState::Attached);
    let HideDecision::StartFlush { token: t1 } = d1 else {
        panic!("expected StartFlush, got {d1:?}");
    };
    assert_eq!(coord.pending_token(), Some(t1));
    assert_eq!(
        coord.begin(false, true, true, CanvasState::Attached),
        HideDecision::AlreadyPending
    );
    assert!(!coord.complete_ack(t1 + 99), "wrong token must be ignored");
    assert!(coord.complete_ack(t1), "matching token must complete");
    assert_eq!(coord.pending_token(), None);
    assert!(!coord.complete_ack(t1), "duplicate ack must be ignored");
    assert!(
        !coord.complete_timeout(),
        "timeout after ack must be ignored"
    );

    // 2) Fallback timeout completes pending hide-save; late ack after timeout is ignored.
    let d2 = coord.begin(false, true, true, CanvasState::Attached);
    let HideDecision::StartFlush { token: t2 } = d2 else {
        panic!("expected StartFlush, got {d2:?}");
    };
    assert!(t2 > t1);
    assert!(coord.complete_timeout());
    assert_eq!(coord.pending_token(), None);
    assert!(
        !coord.complete_ack(t2),
        "late ack after timeout must be ignored"
    );

    // 3) Restore mid-hide cancels pending suspension and ignores late ack & timeout;
    //    subsequent hide gets a fresh token and rejects the delayed token from the earlier hide.
    let d3 = coord.begin(false, true, true, CanvasState::Attached);
    let HideDecision::StartFlush { token: t3 } = d3 else {
        panic!("expected StartFlush, got {d3:?}");
    };
    assert!(coord.cancel(), "restore must cancel pending hide-save");
    assert_eq!(coord.pending_token(), None);
    assert!(!coord.complete_ack(t3), "late ack after restore ignored");
    assert!(
        !coord.complete_timeout(),
        "late timeout after restore ignored"
    );

    let d4 = coord.begin(false, true, true, CanvasState::Attached);
    let HideDecision::StartFlush { token: t4 } = d4 else {
        panic!("expected StartFlush, got {d4:?}");
    };
    assert!(t4 > t3);
    assert!(
        !coord.complete_ack(t3),
        "delayed token from earlier hide must not suspend newer hide"
    );
    assert_eq!(coord.pending_token(), Some(t4));
    assert!(coord.complete_ack(t4));

    // 4) Closing / already suspended / detached or unready webview edge cases.
    assert_eq!(
        coord.begin(true, true, true, CanvasState::Attached),
        HideDecision::IgnoreClosing
    );
    assert_eq!(
        coord.begin(false, true, true, CanvasState::Suspended),
        HideDecision::AlreadySuspended
    );
    assert_eq!(
        coord.begin(false, false, false, CanvasState::Detached),
        HideDecision::SuspendNow
    );
    assert_eq!(
        coord.begin(false, true, false, CanvasState::Attached),
        HideDecision::SuspendNow
    );
}

#[test]
fn graceful_close_wakes_suspended_webview_and_supersedes_pending_hide() {
    // 1) Exit while suspended: wakes canvas, clears low-memory flag, resumes strictly before
    //    posting host:flushSession, and invalidates stale TrySuspend callbacks.
    let close_hs = CloseHandshake::new(DEFAULT_CLOSE_COMMIT_MS);
    let hide_coord = HideSuspendCoordinator::new(DEFAULT_HIDE_COMMIT_MS);
    let mut canvas = CanvasHostState::new();
    assert!(canvas.suspend());
    let mem_low = Cell::new(true);
    let stale_gen = hide_coord.advance_suspend_generation();
    let gen_handle = hide_coord.suspend_generation_handle();
    let events = RefCell::new(Vec::new());

    let outcome = run_graceful_close_step(
        &close_hs,
        &hide_coord,
        true,
        &mut canvas,
        &mem_low,
        || events.borrow_mut().push("kill_timers"),
        || events.borrow_mut().push("resume_webview"),
        || {
            events.borrow_mut().push("post_flush_close");
            true
        },
        |_| events.borrow_mut().push("arm_close_timer"),
        || events.borrow_mut().push("destroy_now"),
    );

    assert_eq!(
        outcome,
        GracefulCloseOutcome::FlushStarted { resumed: true }
    );
    assert_eq!(canvas.state(), CanvasState::Attached);
    assert!(!mem_low.get());
    assert_eq!(
        *events.borrow(),
        vec![
            "kill_timers",
            "resume_webview",
            "post_flush_close",
            "arm_close_timer"
        ]
    );
    assert!(
        !should_run_suspend_completion(gen_handle.load(Ordering::Acquire), stale_gen),
        "stale TrySuspend callback from before exit must be skipped"
    );

    // Duplicate exit request while closing is idempotent.
    events.borrow_mut().clear();
    let dup = run_graceful_close_step(
        &close_hs,
        &hide_coord,
        true,
        &mut canvas,
        &mem_low,
        || events.borrow_mut().push("kill_timers"),
        || events.borrow_mut().push("resume_webview"),
        || true,
        |_| events.borrow_mut().push("arm_close_timer"),
        || events.borrow_mut().push("destroy_now"),
    );
    assert_eq!(dup, GracefulCloseOutcome::AlreadyClosing);
    assert!(events.borrow().is_empty());

    // 2) Exit during in-flight hide-save: cancels pending hide token so late hide ack
    //    and timeout cannot suspend, and starts close flush without unnecessary Resume.
    let close_hs2 = CloseHandshake::new(DEFAULT_CLOSE_COMMIT_MS);
    let hide_coord2 = HideSuspendCoordinator::new(DEFAULT_HIDE_COMMIT_MS);
    let mut canvas2 = CanvasHostState::new();
    let mem_low2 = Cell::new(false);
    let HideDecision::StartFlush { token } = hide_coord2.begin(false, true, true, canvas2.state())
    else {
        panic!("expected pending hide-save");
    };
    events.borrow_mut().clear();

    let outcome2 = run_graceful_close_step(
        &close_hs2,
        &hide_coord2,
        true,
        &mut canvas2,
        &mem_low2,
        || events.borrow_mut().push("kill_timers"),
        || events.borrow_mut().push("resume_webview"),
        || {
            events.borrow_mut().push("post_flush_close");
            true
        },
        |_| events.borrow_mut().push("arm_close_timer"),
        || events.borrow_mut().push("destroy_now"),
    );

    assert_eq!(
        outcome2,
        GracefulCloseOutcome::FlushStarted { resumed: false }
    );
    assert_eq!(hide_coord2.pending_token(), None);
    assert!(
        !hide_coord2.complete_ack(token),
        "late hide ack during exit must be ignored"
    );
    assert!(
        !hide_coord2.complete_timeout(),
        "late hide timeout during exit must be ignored"
    );
    assert_eq!(
        *events.borrow(),
        vec!["kill_timers", "post_flush_close", "arm_close_timer"]
    );

    // 3) Exit when PostWebMessageAsJson fails destroys immediately without stalling.
    let close_hs3 = CloseHandshake::new(DEFAULT_CLOSE_COMMIT_MS);
    let hide_coord3 = HideSuspendCoordinator::new(DEFAULT_HIDE_COMMIT_MS);
    let mut canvas3 = CanvasHostState::new();
    assert!(canvas3.suspend());
    let mem_low3 = Cell::new(true);
    events.borrow_mut().clear();

    let outcome3 = run_graceful_close_step(
        &close_hs3,
        &hide_coord3,
        true,
        &mut canvas3,
        &mem_low3,
        || events.borrow_mut().push("kill_timers"),
        || events.borrow_mut().push("resume_webview"),
        || {
            events.borrow_mut().push("post_flush_close_err");
            false
        },
        |_| events.borrow_mut().push("arm_close_timer"),
        || events.borrow_mut().push("destroy_now"),
    );

    assert_eq!(outcome3, GracefulCloseOutcome::DestroyedImmediately);
    assert_eq!(
        *events.borrow(),
        vec![
            "kill_timers",
            "resume_webview",
            "post_flush_close_err",
            "destroy_now"
        ]
    );
}

#[test]
fn stale_suspend_completion_callback_is_skipped_after_wake() {
    let coord = HideSuspendCoordinator::new(DEFAULT_HIDE_COMMIT_MS);
    let gen_handle = coord.suspend_generation_handle();
    let expected_gen = coord.advance_suspend_generation();
    assert!(should_run_suspend_completion(
        gen_handle.load(Ordering::Acquire),
        expected_gen
    ));

    // Waking (WM_APP_ACTIVATE / WM_APP_ENSURE_ATTACHED) calls cancel(), advancing generation.
    let _ = coord.cancel();
    assert!(
        !should_run_suspend_completion(gen_handle.load(Ordering::Acquire), expected_gen),
        "stale TrySuspend callback after wake must not trim working set"
    );
}

#[test]
fn trim_ack_message_parser_recognizes_valid_ack_only() {
    assert!(is_trim_ack_message(r#"{"__host_trim_ack":true}"#));
    assert!(is_trim_ack_message(r#"{"__host_trim_ack":true,"token":3}"#));
    assert!(!is_trim_ack_message(r#"{"__host_trim_ack":false}"#));
    assert!(!is_trim_ack_message(r#"{"__host_close_ack":true}"#));
    assert!(!is_trim_ack_message(
        r#"{"id":"1","method":"trimMemory","params":{}}"#
    ));
    assert!(!is_trim_ack_message("{not-json"));
}

#[test]
fn pre_suspend_trim_handshake_handles_ack_timeout_and_rapid_activate_cancel() {
    // 1) Hide starts pre-suspend trim handshake; __host_trim_ack triggers TrySuspend once.
    let trim_hs = PreSuspendTrimHandshake::new(9999);
    assert_eq!(
        trim_hs.timeout_ms(),
        MAX_PRE_SUSPEND_TRIM_MS,
        "pre-suspend trim timeout must be bounded to <= 250 ms"
    );
    let events = RefCell::new(Vec::new());
    let outcome = run_pre_suspend_trim_step(
        &trim_hs,
        false,
        true,
        true,
        CanvasState::Attached,
        || {
            events.borrow_mut().push("post_trim");
            true
        },
        |ms| {
            assert_eq!(ms, MAX_PRE_SUSPEND_TRIM_MS);
            events.borrow_mut().push("arm_trim_timer");
        },
        || events.borrow_mut().push("try_suspend"),
    );
    assert_eq!(outcome, PreSuspendTrimOutcome::TrimStarted);
    assert!(trim_hs.is_pending());
    assert_eq!(*events.borrow(), vec!["post_trim", "arm_trim_timer"]);

    // Duplicate hide while trim is pending is ignored.
    let dup = run_pre_suspend_trim_step(
        &trim_hs,
        false,
        true,
        true,
        CanvasState::Attached,
        || true,
        |_| {},
        || events.borrow_mut().push("dup_suspend"),
    );
    assert_eq!(dup, PreSuspendTrimOutcome::Ignored);

    // First __host_trim_ack triggers TrySuspend once; duplicate ack or late timeout is ignored.
    let mut suspend_calls = 0;
    if trim_hs.complete() {
        suspend_calls += 1;
    }
    if trim_hs.complete() {
        suspend_calls += 1;
    }
    assert_eq!(suspend_calls, 1);
    assert!(!trim_hs.is_pending());

    // 2) Fallback timeout expiry triggers TrySuspend when renderer never acks.
    let trim_hs2 = PreSuspendTrimHandshake::new(DEFAULT_PRE_SUSPEND_TRIM_MS);
    assert_eq!(trim_hs2.timeout_ms(), DEFAULT_PRE_SUSPEND_TRIM_MS);
    let outcome2 = run_pre_suspend_trim_step(
        &trim_hs2,
        false,
        true,
        true,
        CanvasState::Attached,
        || true,
        |_| {},
        || panic!("must not suspend before ack or timeout"),
    );
    assert_eq!(outcome2, PreSuspendTrimOutcome::TrimStarted);
    assert!(
        trim_hs2.complete(),
        "timeout expiry must complete handshake"
    );
    assert!(
        !trim_hs2.complete(),
        "late ack after timeout must be ignored"
    );

    // 3) Rapid activate cancels pending pre-suspend trim without calling TrySuspend.
    let trim_hs3 = PreSuspendTrimHandshake::new(DEFAULT_PRE_SUSPEND_TRIM_MS);
    let outcome3 = run_pre_suspend_trim_step(
        &trim_hs3,
        false,
        true,
        true,
        CanvasState::Attached,
        || true,
        |_| {},
        || panic!("must not suspend immediately"),
    );
    assert_eq!(outcome3, PreSuspendTrimOutcome::TrimStarted);
    assert!(trim_hs3.cancel(), "rapid activate must cancel pending trim");
    assert!(!trim_hs3.is_pending());
    assert!(
        !trim_hs3.complete(),
        "late __host_trim_ack or timer after activate must not suspend"
    );

    // 4) PostWebMessageAsJson failure falls back to immediate TrySuspend.
    let trim_hs4 = PreSuspendTrimHandshake::new(DEFAULT_PRE_SUSPEND_TRIM_MS);
    let mut fallback_suspends = 0;
    let outcome4 = run_pre_suspend_trim_step(
        &trim_hs4,
        false,
        true,
        true,
        CanvasState::Attached,
        || false,
        |_| panic!("must not arm timer when post fails"),
        || fallback_suspends += 1,
    );
    assert_eq!(outcome4, PreSuspendTrimOutcome::SuspendedImmediately);
    assert_eq!(fallback_suspends, 1);
    assert!(!trim_hs4.is_pending());
}

#[test]
fn host_timer_ids_are_distinct_and_nonzero() {
    let ids = [
        TIMER_IDLE_DETACH,
        TIMER_DETACH_COMMIT,
        TIMER_PREWARM_QUICK_CAPTURE,
        TIMER_CLOSE_COMMIT,
        TIMER_DETACH_TRIM,
        TIMER_HIDE_SUSPEND,
        TIMER_PRE_SUSPEND_TRIM,
    ];
    for (i, &id) in ids.iter().enumerate() {
        assert_ne!(id, 0, "Win32 timer ID at index {i} must be non-zero");
        for (j, &other) in ids.iter().enumerate().skip(i + 1) {
            assert_ne!(
                id, other,
                "Win32 timer IDs at indices {i} and {j} must be distinct"
            );
        }
    }
    assert_eq!(PREWARM_QUICK_CAPTURE_DELAY_MS, 800);
}

#[test]
fn host_handle_exposes_same_active_task_guard_as_window_detach_guard() {
    let task_guard = ActiveTaskGuard::new();
    let detach_guard = create_detach_guard(&task_guard);
    let handle = HostHandle::new_for_test(Arc::new(|_| {}), task_guard.clone());

    assert!(!detach_guard());
    let token = handle.task_guard.acquire();
    assert!(detach_guard());
    assert_eq!(handle.task_guard.active_count(), 1);
    drop(token);
    assert!(!detach_guard());
    assert_eq!(handle.task_guard.active_count(), 0);
}

#[test]
fn idle_detach_resumes_before_flush_and_aborts_with_resuspend_when_busy() {
    let task_guard = ActiveTaskGuard::new();
    let detach_guard = create_detach_guard(&task_guard);

    // 1) Busy during TIMER_IDLE_DETACH: skip resume/flush/commit and reschedule idle timer.
    let active_token = task_guard.acquire();
    let events = RefCell::new(Vec::new());
    let d_busy = run_idle_detach_step(
        detach_guard(),
        true,
        300_000,
        || events.borrow_mut().push("resume"),
        || events.borrow_mut().push("post_flush"),
        || events.borrow_mut().push("arm_commit"),
        || events.borrow_mut().push("reschedule_idle"),
    );
    assert_eq!(d_busy, IdleDetachDecision::RescheduleIdle);
    assert_eq!(*events.borrow(), vec!["reschedule_idle"]);
    drop(active_token);

    // 2) Idle during TIMER_IDLE_DETACH: resume strictly before posting host:flushSession,
    //    then arm TIMER_DETACH_COMMIT.
    events.borrow_mut().clear();
    let d_idle = run_idle_detach_step(
        detach_guard(),
        true,
        300_000,
        || events.borrow_mut().push("resume"),
        || events.borrow_mut().push("post_flush"),
        || events.borrow_mut().push("arm_commit"),
        || events.borrow_mut().push("reschedule_idle"),
    );
    assert_eq!(d_idle, IdleDetachDecision::FlushAndArmCommit);
    assert_eq!(*events.borrow(), vec!["resume", "post_flush", "arm_commit"]);

    // 3) Task starts during the 200ms flush window before TIMER_DETACH_COMMIT fires:
    //    abort detach, re-suspend WebView2, and rearm TIMER_IDLE_DETACH.
    let late_token = task_guard.acquire();
    events.borrow_mut().clear();
    let c_busy = run_detach_commit_step(
        detach_guard(),
        true,
        300_000,
        || events.borrow_mut().push("resuspend"),
        || events.borrow_mut().push("reschedule_idle"),
        || events.borrow_mut().push("commit"),
    );
    assert_eq!(c_busy, DetachCommitDecision::AbortedBusy);
    assert_eq!(*events.borrow(), vec!["resuspend", "reschedule_idle"]);
    drop(late_token);

    // 4) Once all tasks finish, TIMER_DETACH_COMMIT commits cleanly.
    events.borrow_mut().clear();
    let c_idle = run_detach_commit_step(
        detach_guard(),
        true,
        300_000,
        || events.borrow_mut().push("resuspend"),
        || events.borrow_mut().push("reschedule_idle"),
        || events.borrow_mut().push("commit"),
    );
    assert_eq!(c_idle, DetachCommitDecision::Committed);
    assert_eq!(*events.borrow(), vec!["commit"]);
}

#[test]
fn detach_callback_and_delayed_trim_step_honor_detach_state() {
    let task_guard = ActiveTaskGuard::new();
    let handle = HostHandle::new_for_test(Arc::new(|_| {}), task_guard);
    let evicted = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let evicted_cb = Arc::clone(&evicted);

    handle.set_on_detach(Arc::new(move || {
        evicted_cb.fetch_add(1, Ordering::SeqCst);
    }));
    invoke_detach_callback(&handle.on_detach);
    assert_eq!(evicted.load(Ordering::SeqCst), 1);

    // Delayed trim runs async trim when still detached, and skips if reattached in the meantime.
    let mut trims = 0usize;
    assert!(run_detach_trim_step(true, || trims += 1));
    assert_eq!(trims, 1);
    assert!(!run_detach_trim_step(false, || trims += 1));
    assert_eq!(trims, 1);
}

#[test]
fn detached_reattach_hidden_attach_reveals_and_flushes_early_input_on_app_ready() {
    let coord = PreloadCoordinator::new();
    let early_input = RefCell::new(EarlyStartupInput::default());
    let event_queue: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());
    let event_pump_scheduled = AtomicBool::new(false);
    let events_accepted = AtomicBool::new(true);

    // WM_APP_ACTIVATE reveals Win32 frame immediately and attaches WebView2 with visible = false.
    let gen = coord
        .try_begin_attach(false)
        .expect("detached activate attach should start");
    assert!(!coord.effective_visible(gen));

    // User types while WebView2 initializes (frontend_ready == false).
    for unit in "hi".encode_utf16() {
        early_input.borrow_mut().push_utf16_unit(unit);
    }
    early_input.borrow_mut().pending_new_tab = true;

    assert!(coord.deliver(gen, "window.__sykiPreload = {};".to_string()));
    let ready = coord
        .mark_attach_ready(gen)
        .expect("preload should be ready");
    coord.finish_attach(gen, true);
    assert!(
        !ready.visible,
        "controller stays hidden until app_ready so EarlyStartupInput keeps focus"
    );

    // app_ready fires: reveals controller, hands off focus, and flushes startup:early_input.
    let mut reveal_and_focus_calls = 0usize;
    let mut pump_posts = 0usize;
    let revealed = run_app_ready_reveal_and_flush(
        true,
        &early_input,
        &event_queue,
        &event_pump_scheduled,
        &events_accepted,
        || reveal_and_focus_calls += 1,
        || pump_posts += 1,
    );
    assert!(revealed);
    assert_eq!(reveal_and_focus_calls, 1);
    assert_eq!(pump_posts, 1);
    assert!(early_input.borrow_mut().take_payload_json().is_none());

    let queued = event_queue
        .lock()
        .unwrap()
        .pop_front()
        .expect("startup:early_input must be enqueued");
    let parsed: serde_json::Value = serde_json::from_str(&queued).expect("valid json");
    assert_eq!(parsed["topic"], "startup:early_input");
    assert_eq!(parsed["payload"]["chars"], "hi");
    assert_eq!(parsed["payload"]["newTab"], true);
}

#[test]
fn reentrant_activate_preserves_hidden_attach_until_readiness_and_clears_stale_early_input() {
    let coord = PreloadCoordinator::new();
    let early_input = RefCell::new(EarlyStartupInput::default());
    let event_queue: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());
    let event_pump_scheduled = AtomicBool::new(false);
    let events_accepted = AtomicBool::new(true);

    // 1. WM_APP_ENSURE_ATTACHED begins hidden attach; WM_APP_ACTIVATE arrives re-entrantly.
    let g_hidden = coord
        .try_begin_attach(false)
        .expect("ensure_attached should start");
    assert!(coord.deliver(g_hidden, "window.__sykiPreload = {};".to_string()));
    // Re-entrant attach_webview_controller(..., false, PreloadSource::BuildFresh) returns early (None).
    // WM_APP_ACTIVATE must NOT upgrade visibility before frontend_ready so Boot Membrane stays
    // visible and hwnd keeps focus for early keystroke buffering.
    assert!(coord.try_begin_attach(false).is_none());
    assert!(
        !coord.effective_visible(g_hidden),
        "re-entrant WM_APP_ACTIVATE must leave effective_visible false while attach is in flight"
    );

    // User types while attach finishes before app_ready.
    for unit in "abc".encode_utf16() {
        early_input.borrow_mut().push_utf16_unit(unit);
    }
    early_input.borrow_mut().pending_voice = true;

    let ready = coord
        .mark_attach_ready(g_hidden)
        .expect("hidden preload should complete");
    coord.finish_attach(g_hidden, true);
    assert!(
        !ready.visible,
        "controller must stay hidden until app_ready / uiReady"
    );

    // Once app_ready arrives on the visible window, flush_early_startup_and_reveal reveals
    // WebView2, transfers focus, and flushes buffered keystrokes.
    let mut reveal_calls = 0usize;
    let mut pump_posts = 0usize;
    let revealed = run_app_ready_reveal_and_flush(
        true,
        &early_input,
        &event_queue,
        &event_pump_scheduled,
        &events_accepted,
        || reveal_calls += 1,
        || pump_posts += 1,
    );
    assert!(revealed);
    assert_eq!(reveal_calls, 1);
    assert_eq!(pump_posts, 1);
    let queued = event_queue
        .lock()
        .unwrap()
        .pop_front()
        .expect("startup:early_input must be enqueued on app_ready");
    let parsed: serde_json::Value = serde_json::from_str(&queued).expect("valid json");
    assert_eq!(parsed["topic"], "startup:early_input");
    assert_eq!(parsed["payload"]["chars"], "abc");
    assert_eq!(parsed["payload"]["voice"], true);

    // 2. Keystrokes buffered before app_ready are discarded on hide/detach and never replayed.
    let stale_input = RefCell::new(EarlyStartupInput::default());
    let stale_queue: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());
    let stale_pump_scheduled = AtomicBool::new(false);
    let stale_events_accepted = AtomicBool::new(true);
    for unit in "stale".encode_utf16() {
        stale_input.borrow_mut().push_utf16_unit(unit);
    }
    stale_input.borrow_mut().pending_voice = true;
    stale_input.borrow_mut().clear();

    let mut stale_reveal_calls = 0usize;
    let mut stale_pump_posts = 0usize;
    let stale_revealed = run_app_ready_reveal_and_flush(
        false,
        &stale_input,
        &stale_queue,
        &stale_pump_scheduled,
        &stale_events_accepted,
        || stale_reveal_calls += 1,
        || stale_pump_posts += 1,
    );
    assert!(!stale_revealed);
    assert_eq!(stale_reveal_calls, 0);
    assert_eq!(stale_pump_posts, 0);
    assert!(stale_queue.lock().unwrap().is_empty());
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
fn post_wake_guard_runs_on_attached_visible_wake_and_cancels_on_hide_suspend_or_detach() {
    // Attached, visible window after wake -> run deferred post-wake COM work.
    assert!(should_run_post_wake(true, true, CanvasState::Attached));

    // User hid the window before WM_APP_POST_WAKE ran -> cancel.
    assert!(!should_run_post_wake(false, true, CanvasState::Attached));
    assert!(!should_run_post_wake(false, true, CanvasState::Suspended));

    // New suspend started before WM_APP_POST_WAKE ran -> cancel even if visible flag lags.
    assert!(!should_run_post_wake(true, true, CanvasState::Suspended));

    // WebView2 detached before WM_APP_POST_WAKE ran -> cancel.
    assert!(!should_run_post_wake(true, false, CanvasState::Attached));
    assert!(!should_run_post_wake(true, false, CanvasState::Detached));
    assert!(!should_run_post_wake(true, true, CanvasState::Detached));
}

#[test]
fn foreground_fallback_skips_zorder_bounce_when_attach_thread_input_succeeds() {
    let steps: RefCell<Vec<&'static str>> = RefCell::new(Vec::new());
    let is_fg = Cell::new(false);
    let outcome = run_foreground_fallback_steps(
        || {
            steps.borrow_mut().push("check_fg");
            is_fg.get()
        },
        || {
            steps.borrow_mut().push("attach_input");
            true
        },
        || {
            steps.borrow_mut().push("activate_direct");
            is_fg.set(true);
        },
        || {
            steps.borrow_mut().push("zorder_bounce");
        },
        || {
            steps.borrow_mut().push("bring_to_top_and_activate");
        },
        || {
            steps.borrow_mut().push("detach_input");
        },
    );
    assert_eq!(
        outcome,
        ForegroundFallbackOutcome::ActivatedViaAttachedInput
    );
    assert_eq!(
        *steps.borrow(),
        vec![
            "check_fg",
            "attach_input",
            "activate_direct",
            "check_fg",
            "detach_input",
        ]
    );
}

#[test]
fn foreground_fallback_already_foreground_is_noop() {
    let steps: RefCell<Vec<&'static str>> = RefCell::new(Vec::new());
    let outcome = run_foreground_fallback_steps(
        || {
            steps.borrow_mut().push("check_fg");
            true
        },
        || {
            steps.borrow_mut().push("attach_input");
            true
        },
        || steps.borrow_mut().push("activate_direct"),
        || steps.borrow_mut().push("zorder_bounce"),
        || steps.borrow_mut().push("bring_to_top_and_activate"),
        || steps.borrow_mut().push("detach_input"),
    );
    assert_eq!(outcome, ForegroundFallbackOutcome::AlreadyForeground);
    assert_eq!(*steps.borrow(), vec!["check_fg"]);
}

#[test]
fn foreground_fallback_bounces_zorder_when_attach_fails_or_direct_activation_fails() {
    // Case 1: AttachThreadInput fails (e.g. UIPI isolation from elevated foreground window).
    let uipi_steps: RefCell<Vec<&'static str>> = RefCell::new(Vec::new());
    let uipi_outcome = run_foreground_fallback_steps(
        || {
            uipi_steps.borrow_mut().push("check_fg");
            false
        },
        || {
            uipi_steps.borrow_mut().push("attach_input");
            false
        },
        || uipi_steps.borrow_mut().push("activate_direct"),
        || uipi_steps.borrow_mut().push("zorder_bounce"),
        || uipi_steps.borrow_mut().push("bring_to_top_and_activate"),
        || uipi_steps.borrow_mut().push("detach_input"),
    );
    assert_eq!(
        uipi_outcome,
        ForegroundFallbackOutcome::ActivatedViaZOrderBounce
    );
    assert_eq!(
        *uipi_steps.borrow(),
        vec![
            "check_fg",
            "attach_input",
            "zorder_bounce",
            "bring_to_top_and_activate",
        ]
    );

    // Case 2: AttachThreadInput succeeds, direct activation still leaves GetForegroundWindow != hwnd.
    let stubborn_steps: RefCell<Vec<&'static str>> = RefCell::new(Vec::new());
    let stubborn_outcome = run_foreground_fallback_steps(
        || {
            stubborn_steps.borrow_mut().push("check_fg");
            false
        },
        || {
            stubborn_steps.borrow_mut().push("attach_input");
            true
        },
        || stubborn_steps.borrow_mut().push("activate_direct"),
        || stubborn_steps.borrow_mut().push("zorder_bounce"),
        || {
            stubborn_steps
                .borrow_mut()
                .push("bring_to_top_and_activate")
        },
        || stubborn_steps.borrow_mut().push("detach_input"),
    );
    assert_eq!(
        stubborn_outcome,
        ForegroundFallbackOutcome::ActivatedViaZOrderBounce
    );
    assert_eq!(
        *stubborn_steps.borrow(),
        vec![
            "check_fg",
            "attach_input",
            "activate_direct",
            "check_fg",
            "zorder_bounce",
            "bring_to_top_and_activate",
            "detach_input",
        ]
    );
}

#[test]
fn ensure_attached_skips_resume_when_attached_and_resumes_once_when_suspended() {
    // 1. Already Attached -> zero resume calls; pending low-memory flag stays intact
    //    so a queued WM_APP_POST_WAKE can still restore NORMAL memory level once.
    let mut attached_canvas = CanvasHostState::new();
    let attached_mem_low = Cell::new(true);
    let attached_resumes = Cell::new(0usize);
    let attached_reattaches = Cell::new(0usize);
    let action = run_ensure_attached_step(
        true,
        &mut attached_canvas,
        &attached_mem_low,
        || attached_reattaches.set(attached_reattaches.get() + 1),
        || attached_resumes.set(attached_resumes.get() + 1),
    );
    assert_eq!(action, EnsureAttachedAction::AlreadyAttached);
    assert_eq!(attached_canvas.state(), CanvasState::Attached);
    assert_eq!(attached_resumes.get(), 0);
    assert_eq!(attached_reattaches.get(), 0);
    assert!(attached_mem_low.get());

    // 2. Suspended -> transitions to Attached, clears low-memory flag, and resumes once.
    let mut suspended_canvas = CanvasHostState::new();
    assert!(suspended_canvas.suspend());
    let suspended_mem_low = Cell::new(true);
    let suspended_resumes = Cell::new(0usize);
    let suspended_reattaches = Cell::new(0usize);
    let first_action = run_ensure_attached_step(
        true,
        &mut suspended_canvas,
        &suspended_mem_low,
        || suspended_reattaches.set(suspended_reattaches.get() + 1),
        || suspended_resumes.set(suspended_resumes.get() + 1),
    );
    assert_eq!(first_action, EnsureAttachedAction::ResumeFromSuspended);
    assert_eq!(suspended_canvas.state(), CanvasState::Attached);
    assert_eq!(suspended_resumes.get(), 1);
    assert_eq!(suspended_reattaches.get(), 0);
    assert!(!suspended_mem_low.get());

    // A second ensure_attached call while already Attached performs zero resume calls.
    let second_action = run_ensure_attached_step(
        true,
        &mut suspended_canvas,
        &suspended_mem_low,
        || suspended_reattaches.set(suspended_reattaches.get() + 1),
        || suspended_resumes.set(suspended_resumes.get() + 1),
    );
    assert_eq!(second_action, EnsureAttachedAction::AlreadyAttached);
    assert_eq!(suspended_resumes.get(), 1);
    assert_eq!(suspended_reattaches.get(), 0);

    // 3. Detached (has_webview == false) -> preserves reattach flow without resume_webview.
    let mut detached_canvas = CanvasHostState::new();
    assert!(detached_canvas.detach());
    let detached_mem_low = Cell::new(true);
    let detached_resumes = Cell::new(0usize);
    let detached_reattaches = Cell::new(0usize);
    let detach_action = run_ensure_attached_step(
        false,
        &mut detached_canvas,
        &detached_mem_low,
        || detached_reattaches.set(detached_reattaches.get() + 1),
        || detached_resumes.set(detached_resumes.get() + 1),
    );
    assert_eq!(detach_action, EnsureAttachedAction::Reattach);
    assert_eq!(detached_canvas.state(), CanvasState::Attached);
    assert_eq!(detached_reattaches.get(), 1);
    assert_eq!(detached_resumes.get(), 0);
    assert!(!detached_mem_low.get());
}

#[test]
fn post_wake_skips_normal_memory_restore_when_already_normal() {
    // 1. Low-memory flag set -> restores NORMAL once and clears flag.
    let mem_low = Cell::new(true);
    let normal_calls = Cell::new(0usize);
    let restored_events = Cell::new(0usize);
    let ran = run_post_wake_step(
        true,
        true,
        CanvasState::Attached,
        &mem_low,
        true,
        || normal_calls.set(normal_calls.get() + 1),
        || restored_events.set(restored_events.get() + 1),
    );
    assert!(ran);
    assert_eq!(normal_calls.get(), 1);
    assert_eq!(restored_events.get(), 1);
    assert!(!mem_low.get());

    // 2. Subsequent WM_APP_POST_WAKE when memory is already normal -> skips COM call.
    let ran_again = run_post_wake_step(
        true,
        true,
        CanvasState::Attached,
        &mem_low,
        true,
        || normal_calls.set(normal_calls.get() + 1),
        || restored_events.set(restored_events.get() + 1),
    );
    assert!(ran_again);
    assert_eq!(normal_calls.get(), 1);
    assert_eq!(restored_events.get(), 2);

    // 3. Cancelled when hidden/suspended -> preserves low-memory flag without COM calls.
    let hidden_mem_low = Cell::new(true);
    let cancelled = run_post_wake_step(
        false,
        true,
        CanvasState::Suspended,
        &hidden_mem_low,
        true,
        || normal_calls.set(normal_calls.get() + 1),
        || restored_events.set(restored_events.get() + 1),
    );
    assert!(!cancelled);
    assert!(hidden_mem_low.get());
    assert_eq!(normal_calls.get(), 1);
    assert_eq!(restored_events.get(), 2);
}

#[test]
fn suspended_wake_followed_by_ui_state_invokes_resume_and_normal_memory_once() {
    let mut canvas = CanvasHostState::new();
    assert!(canvas.suspend());
    let mem_low = Cell::new(true);
    let resume_calls = Cell::new(0usize);
    let normal_mem_calls = Cell::new(0usize);

    // Step 1: WM_APP_ACTIVATE wakes Suspended -> Attached and calls wv3.Resume() once.
    let prev = canvas.wake();
    assert!(should_resume_webview_on_activate(prev));
    resume_calls.set(resume_calls.get() + 1);

    // Step 2: Immediate syki-cli ui state triggers WM_APP_ENSURE_ATTACHED -> no-op.
    let ensure_action = run_ensure_attached_step(
        true,
        &mut canvas,
        &mem_low,
        || panic!("must not reattach"),
        || {
            normal_mem_calls.set(normal_mem_calls.get() + 1);
            resume_calls.set(resume_calls.get() + 1);
        },
    );
    assert_eq!(ensure_action, EnsureAttachedAction::AlreadyAttached);

    // Step 3: WM_APP_POST_WAKE restores NORMAL memory level once and clears flag.
    let ran_post_wake = run_post_wake_step(
        true,
        true,
        canvas.state(),
        &mem_low,
        true,
        || normal_mem_calls.set(normal_mem_calls.get() + 1),
        || {},
    );
    assert!(ran_post_wake);
    assert_eq!(resume_calls.get(), 1);
    assert_eq!(normal_mem_calls.get(), 1);
    assert!(!mem_low.get());

    // Step 4: Follow-up WM_APP_ACTIVATE while already Attached skips Resume and NORMAL memory.
    let prev_again = canvas.wake();
    assert!(!should_resume_webview_on_activate(prev_again));
    let _ = run_post_wake_step(
        true,
        true,
        canvas.state(),
        &mem_low,
        true,
        || normal_mem_calls.set(normal_mem_calls.get() + 1),
        || {},
    );
    assert_eq!(resume_calls.get(), 1);
    assert_eq!(normal_mem_calls.get(), 1);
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

#[test]
fn reap_local_ai_sidecars_on_hide_preserves_leased_and_reaps_unleased_sidecars() {
    struct StopAllSidecarsOnDrop;
    impl Drop for StopAllSidecarsOnDrop {
        fn drop(&mut self) {
            crate::ghost::stop_ghost_server();
            crate::decision::stop_decision_server();
            crate::lite_sidecar::stop_lite_server();
        }
    }

    let _serial = crate::test_support::sidecar_test_serial_lock();
    crate::ghost::stop_ghost_server();
    crate::decision::stop_decision_server();
    crate::lite_sidecar::stop_lite_server();
    let _cleanup = StopAllSidecarsOnDrop;

    let ghost = crate::ghost::sidecar_for_test();
    let decision = crate::decision::sidecar_for_test();
    let lite = crate::lite_sidecar::lite_sidecar_for_test();
    let diagram = crate::lite_sidecar::diagram_sidecar_for_test();

    let ghost_lease = ghost
        .ensure_running_with(
            std::path::PathBuf::from("test-hide-reap-ghost.gguf"),
            |_, _| crate::test_support::spawn_dummy_child(),
            |_, _, _| Ok(()),
        )
        .expect("ghost startup should succeed");
    let decision_lease = decision
        .ensure_running_with(
            std::path::PathBuf::from("test-hide-reap-decision.gguf"),
            |_, _| crate::test_support::spawn_dummy_child(),
            |_, _, _| Ok(()),
        )
        .expect("decision startup should succeed");
    let lite_lease = lite
        .ensure_running_with(
            std::path::PathBuf::from("test-hide-reap-lite.gguf"),
            |_, _| crate::test_support::spawn_dummy_child(),
            |_, _, _| Ok(()),
        )
        .expect("lite startup should succeed");
    let diagram_lease = diagram
        .ensure_running_with(
            std::path::PathBuf::from("test-hide-reap-diagram.gguf"),
            |_, _| crate::test_support::spawn_dummy_child(),
            |_, _, _| Ok(()),
        )
        .expect("diagram startup should succeed");

    assert!(ghost.status().0);
    assert!(decision.status().0);
    assert!(lite.status().0);
    assert!(diagram.status().0);

    // Drop ghost and lite leases; keep decision and diagram leased.
    drop(ghost_lease);
    drop(lite_lease);
    reap_local_ai_sidecars_on_hide();
    assert_eq!(ghost.status(), (false, 0));
    assert_eq!(lite.status(), (false, 0));
    assert!(
        decision.status().0,
        "leased decision sidecar must remain running across tray hide"
    );
    assert!(
        diagram.status().0,
        "leased diagram sidecar must remain running across tray hide"
    );

    // Restart ghost and lite with active leases, then drop decision and diagram leases.
    let ghost_lease = ghost
        .ensure_running_with(
            std::path::PathBuf::from("test-hide-reap-ghost-2.gguf"),
            |_, _| crate::test_support::spawn_dummy_child(),
            |_, _, _| Ok(()),
        )
        .expect("ghost restart should succeed");
    let lite_lease = lite
        .ensure_running_with(
            std::path::PathBuf::from("test-hide-reap-lite-2.gguf"),
            |_, _| crate::test_support::spawn_dummy_child(),
            |_, _, _| Ok(()),
        )
        .expect("lite restart should succeed");
    drop(decision_lease);
    drop(diagram_lease);
    reap_local_ai_sidecars_on_hide();
    assert_eq!(decision.status(), (false, 0));
    assert_eq!(diagram.status(), (false, 0));
    assert!(
        ghost.status().0,
        "leased ghost sidecar must remain running across tray hide"
    );
    assert!(
        lite.status().0,
        "leased lite sidecar must remain running across tray hide"
    );

    // Drop remaining leases and reap again.
    drop(ghost_lease);
    drop(lite_lease);
    reap_local_ai_sidecars_on_hide();
    assert_eq!(ghost.status(), (false, 0));
    assert_eq!(lite.status(), (false, 0));
}
