use super::*;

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
fn early_startup_input_buffers_text_surrogates_backspace_and_shortcuts() {
    let mut buf = EarlyStartupInput::default();
    assert!(buf.take_payload_json().is_none());

    for unit in "ab".encode_utf16() {
        buf.push_utf16_unit(unit);
    }
    buf.push_utf16_unit(0x0008); // Backspace deletes 'b'
    buf.push_utf16_unit(b'\r' as u16); // CR becomes '\n'
    for unit in "あ😀".encode_utf16() {
        buf.push_utf16_unit(unit);
    }
    buf.pending_voice = true;
    buf.pending_new_tab = true;

    let raw = buf.take_payload_json().expect("payload should exist");
    let parsed: serde_json::Value = serde_json::from_str(&raw).expect("valid json");
    assert_eq!(parsed["topic"], "startup:early_input");
    assert_eq!(parsed["payload"]["chars"], "a\nあ😀");
    assert_eq!(parsed["payload"]["voice"], true);
    assert_eq!(parsed["payload"]["newTab"], true);
    assert!(buf.take_payload_json().is_none());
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
