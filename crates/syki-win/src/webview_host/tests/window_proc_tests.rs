#[allow(unused_imports)]
use super::*;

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
fn host_timer_ids_are_distinct_and_nonzero() {
    let ids = [
        TIMER_IDLE_DETACH,
        TIMER_DETACH_COMMIT,
        TIMER_PREWARM_QUICK_CAPTURE,
        TIMER_CLOSE_COMMIT,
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
fn perf_event_name_sanitizes_instance_id() {
    assert_eq!(
        perf_event_name("syki-bench-123", "app_ready"),
        r"Local\syki-perf-syki-bench-123-app_ready"
    );
    assert_eq!(
        perf_event_name("my/inst:01 ", "detached"),
        r"Local\syki-perf-my_inst_01-detached"
    );
    assert_eq!(
        perf_event_name("   ", "suspended"),
        r"Local\syki-perf-primary-suspended"
    );
}

#[test]
fn perf_event_signaling_stays_inactive_when_trace_env_unset() {
    use windows::Win32::Foundation::WAIT_TIMEOUT;
    use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};

    let _env_guard = PERF_TRACE_ENV_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let prev_trace = std::env::var_os("SYKI_PERF_TRACE_FILE");
    let prev_inst = std::env::var_os("SYKI_INSTANCE_ID");
    if let Ok(mut cached) = PERF_EVENT_INSTANCE_ID.lock() {
        *cached = None;
    }

    let inst = format!("syki-test-unset-{}", std::process::id());
    let ev_name = perf_event_name(&inst, "app_ready");
    let wide: Vec<u16> = ev_name.encode_utf16().chain(std::iter::once(0)).collect();
    let handle = unsafe { CreateEventW(None, true, false, PCWSTR(wide.as_ptr())) }
        .expect("create named test event");

    std::env::remove_var("SYKI_PERF_TRACE_FILE");
    std::env::set_var("SYKI_INSTANCE_ID", &inst);

    init_perf_event_instance(&inst);
    assert!(
        PERF_EVENT_INSTANCE_ID
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_none(),
        "init_perf_event_instance must stay inactive when SYKI_PERF_TRACE_FILE is unset"
    );
    assert!(!signal_perf_lifecycle_event("app_ready"));
    write_perf_trace_event("app_ready", 12.34);

    let wait_res = unsafe { WaitForSingleObject(handle, 0) };
    assert_eq!(
        wait_res, WAIT_TIMEOUT,
        "named event must remain unsignaled when SYKI_PERF_TRACE_FILE is unset"
    );

    // Blank whitespace value must also keep signaling inactive.
    std::env::set_var("SYKI_PERF_TRACE_FILE", "   ");
    assert!(!signal_perf_lifecycle_event("app_ready"));
    let wait_blank = unsafe { WaitForSingleObject(handle, 0) };
    assert_eq!(wait_blank, WAIT_TIMEOUT);

    unsafe {
        let _ = CloseHandle(handle);
    }
    match prev_trace {
        Some(v) => std::env::set_var("SYKI_PERF_TRACE_FILE", v),
        None => std::env::remove_var("SYKI_PERF_TRACE_FILE"),
    }
    match prev_inst {
        Some(v) => std::env::set_var("SYKI_INSTANCE_ID", v),
        None => std::env::remove_var("SYKI_INSTANCE_ID"),
    }
}

#[test]
fn perf_event_signaling_fires_and_writes_trace_when_enabled() {
    use windows::Win32::Foundation::WAIT_OBJECT_0;
    use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};

    let _env_guard = PERF_TRACE_ENV_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let prev_trace = std::env::var_os("SYKI_PERF_TRACE_FILE");
    let prev_inst = std::env::var_os("SYKI_INSTANCE_ID");
    if let Ok(mut cached) = PERF_EVENT_INSTANCE_ID.lock() {
        *cached = None;
    }

    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let trace_file = std::env::temp_dir().join(format!("syki-perf-sig-{nanos}.jsonl"));
    let inst = format!("syki-test-on-{nanos}");
    std::env::set_var("SYKI_PERF_TRACE_FILE", &trace_file);
    std::env::set_var("SYKI_INSTANCE_ID", &inst);
    init_perf_event_instance(&inst);

    for (phase, ms) in [("app_ready", 42.5), ("suspended", 3.25), ("detached", 8.75)] {
        let ev_name = perf_event_name(&inst, phase);
        let wide: Vec<u16> = ev_name.encode_utf16().chain(std::iter::once(0)).collect();
        let handle = unsafe { CreateEventW(None, true, false, PCWSTR(wide.as_ptr())) }
            .expect("create named test event");

        write_perf_trace_event(phase, ms);

        let wait_res = unsafe { WaitForSingleObject(handle, 0) };
        assert_eq!(
            wait_res, WAIT_OBJECT_0,
            "phase `{phase}` should signal its Win32 named event"
        );
        unsafe {
            let _ = CloseHandle(handle);
        }
    }

    let body = std::fs::read_to_string(&trace_file).expect("trace file should be written");
    assert!(body.contains(r#"{"phase":"app_ready","ms":42.50}"#));
    assert!(body.contains(r#"{"phase":"suspended","ms":3.25}"#));
    assert!(body.contains(r#"{"phase":"detached","ms":8.75}"#));

    let _ = std::fs::remove_file(&trace_file);
    if let Ok(mut cached) = PERF_EVENT_INSTANCE_ID.lock() {
        *cached = None;
    }
    match prev_trace {
        Some(v) => std::env::set_var("SYKI_PERF_TRACE_FILE", v),
        None => std::env::remove_var("SYKI_PERF_TRACE_FILE"),
    }
    match prev_inst {
        Some(v) => std::env::set_var("SYKI_INSTANCE_ID", v),
        None => std::env::remove_var("SYKI_INSTANCE_ID"),
    }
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
