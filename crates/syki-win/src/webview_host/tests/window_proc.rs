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
fn blocking_lane_saturation_does_not_stall_fast_rpc() {
    let h = RpcLaneHarness::new_gated(
        BLOCKING_RPC_WORKERS,
        |req| classify_rpc_lane(&req.method) == RpcLane::Blocking,
        |_| serde_json::json!({ "lane": "blocking" }),
        |_| serde_json::json!({ "lane": "fast" }),
        classify_rpc_lane,
    );
    assert!(
        !h.pool.has_blocking_pool(),
        "blocking pool must be spawned lazily on first blocking RPC"
    );

    h.submit_batch(
        "blk",
        &[
            "openFile",
            "fetchModels",
            "extractPiiSpans",
            "runCommandFilter",
        ],
    );

    // Wait until all 4 blocking workers are actively held inside the handler.
    h.enter_barrier.wait();
    assert!(
        h.pool.has_blocking_pool(),
        "blocking pool should be initialized once blocking RPCs arrive"
    );

    h.submit_and_expect_within(
        "fast-1",
        "readFileByPath",
        std::time::Duration::from_millis(50),
        "fast RPC must complete within 50 ms while all 4 blocking workers are occupied",
    );

    // Release the 4 blocking workers and confirm all 4 blocking responses complete.
    let drained = h.release_and_drain(
        BLOCKING_RPC_WORKERS,
        "blocking RPC should finish after barrier release",
    );
    RpcLaneHarness::assert_drained_ok_prefix(&drained, BLOCKING_RPC_WORKERS, "blk-");
}

#[test]
fn blocking_lane_saturation_does_not_stall_search_rpc() {
    let h = RpcLaneHarness::new_gated(
        BLOCKING_RPC_WORKERS,
        |req| classify_rpc_lane(&req.method) == RpcLane::Blocking,
        |_| serde_json::json!({ "lane": "blocking" }),
        |_| serde_json::json!({ "lane": "search" }),
        classify_rpc_lane,
    );
    assert!(
        !h.pool.has_search_pool(),
        "search pool must be spawned lazily on first search RPC"
    );
    assert!(
        !h.pool.has_blocking_pool(),
        "blocking pool must be spawned lazily on first blocking RPC"
    );

    h.submit_batch(
        "blk",
        &["printSavePdf", "openFile", "fetchModels", "extractPiiSpans"],
    );

    // Hold all 4 blocking workers inside slow jobs.
    h.enter_barrier.wait();

    let search_methods = [
        "searchScraps",
        "searchScrapsSemantic",
        "checkFilesDiskSig",
        "semanticStatus",
        "scrapFilterOptions",
    ];
    for (idx, method) in search_methods.iter().enumerate() {
        h.submit_and_expect_within(
            &format!("search-{idx}"),
            method,
            std::time::Duration::from_millis(100),
            &format!(
                "search-lane RPC {method} must complete without waiting on saturated blocking lane"
            ),
        );
    }
    assert!(
        h.pool.has_search_pool(),
        "search pool should be initialized once search RPCs arrive"
    );

    // Release all 4 blocking workers.
    h.release_and_drain(
        BLOCKING_RPC_WORKERS,
        "blocking RPC should finish after barrier release",
    );
}

#[test]
fn search_lane_saturation_does_not_stall_fast_rpc() {
    let h = RpcLaneHarness::new_gated(
        SEARCH_RPC_WORKERS,
        |req| classify_rpc_lane(&req.method) == RpcLane::Search,
        |_| serde_json::json!({ "lane": "search" }),
        |_| serde_json::json!({ "lane": "fast" }),
        classify_rpc_lane,
    );

    for idx in 0..SEARCH_RPC_WORKERS {
        h.submit(&format!("srch-{idx}"), "searchScraps");
    }
    h.enter_barrier.wait();

    h.submit_and_expect_within(
        "fast-1",
        "readFileByPath",
        std::time::Duration::from_millis(100),
        "fast RPC must not stall behind saturated search lane",
    );

    h.release_and_drain(
        SEARCH_RPC_WORKERS,
        "search RPC should finish after barrier release",
    );
}

#[test]
fn io_lane_saturation_does_not_stall_fast_rpc() {
    let h = RpcLaneHarness::new_gated(
        IO_RPC_WORKERS,
        |req| classify_rpc_lane(&req.method) == RpcLane::Io,
        |req| serde_json::json!({ "method": req.method, "lane": "io" }),
        |req| serde_json::json!({ "method": req.method, "lane": "fast" }),
        classify_rpc_lane,
    );
    assert!(
        !h.pool.has_io_pool(),
        "io pool must be spawned lazily on first persistence RPC"
    );

    h.submit_batch("io", &["saveFile", "appendEditLedger"]);
    h.enter_barrier.wait();
    assert!(
        h.pool.has_io_pool(),
        "io pool should be initialized once persistence RPCs arrive"
    );

    h.assert_fast_probes(
        &[
            ("fast-ime", "setIMEMode"),
            ("fast-read", "readFileByPath"),
            ("fast-win", "minimizeWindow"),
        ],
        std::time::Duration::from_millis(50),
        "while all persistence I/O workers are occupied",
    );

    let drained = h.release_and_drain(
        IO_RPC_WORKERS,
        "persistence I/O RPC should finish after barrier release",
    );
    RpcLaneHarness::assert_drained_ok_prefix(&drained, IO_RPC_WORKERS, "io-");
}

#[test]
fn session_lane_serializes_saves_in_fifo_order_without_stalling_fast_rpc() {
    let exec_order = Arc::new(Mutex::new(Vec::<String>::new()));
    let exec_order_handler = Arc::clone(&exec_order);
    let first_entered = Arc::new(std::sync::Barrier::new(2));
    let first_entered_handler = Arc::clone(&first_entered);
    let release_first = Arc::new(std::sync::Barrier::new(2));
    let release_first_handler = Arc::clone(&release_first);
    let event_queue = Arc::new(Mutex::new(VecDeque::<String>::new()));
    let notify: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});

    let handler: Arc<dyn Fn(&RpcRequest) -> RpcResponse + Send + Sync> =
        Arc::new(move |req: &RpcRequest| {
            if classify_rpc_lane(&req.method) == RpcLane::Session {
                exec_order_handler
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push(req.id.clone());
                if req.id == "sess-1" {
                    first_entered_handler.wait();
                    release_first_handler.wait();
                }
                RpcResponse::ok(&req.id, serde_json::json!({ "lane": "session" }))
            } else {
                RpcResponse::ok(&req.id, serde_json::json!({ "lane": "fast" }))
            }
        });

    let pool = RpcWorkerPool::new(
        handler,
        Arc::new(classify_rpc_lane),
        Arc::clone(&event_queue),
        notify,
    );
    assert!(
        !pool.has_session_pool(),
        "session pool must be spawned lazily on first session save RPC"
    );

    // Enqueue 4 overlapping session saves alternating async and sync methods.
    for (id, method) in [
        ("sess-1", "saveSessionDelta"),
        ("sess-2", "saveSessionDeltaSync"),
        ("sess-3", "saveSessionDelta"),
        ("sess-4", "saveSessionDeltaSync"),
    ] {
        pool.submit_raw(format!(
            r#"{{"id":"{id}","method":"{method}","params":[]}}"#
        ));
    }
    first_entered.wait();
    assert!(
        pool.has_session_pool(),
        "session pool should be initialized once session save RPCs arrive"
    );

    // While sess-1 is blocked on the single session worker, fast RPCs still complete immediately
    // and sess-2..sess-4 must not have started executing yet.
    pool.submit_raw(r#"{"id":"fast-probe","method":"setIMEMode","params":[]}"#);
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(200);
    let mut saw_fast = false;
    while std::time::Instant::now() < deadline {
        let q = event_queue.lock().unwrap_or_else(|e| e.into_inner());
        if q.iter().any(|s| s.contains("fast-probe")) {
            saw_fast = true;
            break;
        }
        drop(q);
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    assert!(
        saw_fast,
        "fast RPC must not stall while session lane is busy"
    );
    assert_eq!(
        *exec_order.lock().unwrap_or_else(|e| e.into_inner()),
        vec!["sess-1".to_string()],
        "single-worker session lane must not start sess-2 before sess-1 completes"
    );

    // Release sess-1 and verify all 4 session saves execute in strict FIFO order.
    release_first.wait();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while std::time::Instant::now() < deadline {
        if exec_order.lock().unwrap_or_else(|e| e.into_inner()).len() == 4 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    assert_eq!(
        *exec_order.lock().unwrap_or_else(|e| e.into_inner()),
        vec![
            "sess-1".to_string(),
            "sess-2".to_string(),
            "sess-3".to_string(),
            "sess-4".to_string(),
        ],
        "session saves must execute in strict FIFO submission order"
    );
}

#[test]
fn reclassified_blocking_rpcs_do_not_stall_fast_interactive_rpcs() {
    let heavy_methods = [
        "ptyStartWithOptions",
        "ptyPrepareWorktree",
        "scanFolderFiles",
        "saveAsset",
    ];
    let h = RpcLaneHarness::new_gated(
        BLOCKING_RPC_WORKERS,
        |req| {
            matches!(
                req.method.as_str(),
                "ptyStartWithOptions" | "ptyPrepareWorktree" | "scanFolderFiles" | "saveAsset"
            )
        },
        |req| serde_json::json!({ "method": req.method, "lane": "blocking" }),
        |req| serde_json::json!({ "method": req.method, "lane": "fast" }),
        classify_rpc_lane,
    );

    h.submit_batch("heavy", &heavy_methods);

    // Wait until all 4 heavy RPCs are actively held inside the handler.
    h.enter_barrier.wait();
    assert!(
        h.pool.has_blocking_pool(),
        "reclassified heavy RPCs must initialize and run on the blocking worker pool"
    );

    h.assert_fast_probes(
        &[("fast-save", "saveFileChecked"), ("fast-pty", "ptyWrite")],
        std::time::Duration::from_millis(50),
        "while all 4 heavy RPCs hold blocking workers",
    );

    // Release the 4 heavy RPCs and verify all 4 complete cleanly.
    let drained = h.release_and_drain(
        BLOCKING_RPC_WORKERS,
        "heavy blocking RPC should finish after barrier release",
    );
    RpcLaneHarness::assert_drained_ok_prefix(&drained, BLOCKING_RPC_WORKERS, "heavy-");
}

#[test]
fn search_and_plugin_blocking_rpcs_do_not_stall_fast_interactive_rpcs() {
    let active_methods = ["searchScraps", "scrapFilterOptions", "evaluatePluginLoad"];
    let h = RpcLaneHarness::new_gated(
        active_methods.len(),
        |req| {
            matches!(
                req.method.as_str(),
                "searchScraps" | "scrapFilterOptions" | "evaluatePluginLoad"
            )
        },
        |req| serde_json::json!({ "method": req.method, "lane": "off_fast" }),
        |req| serde_json::json!({ "method": req.method, "lane": "fast" }),
        classify_rpc_lane,
    );

    h.submit_batch("disk", &active_methods);

    // Wait until the search-lane and blocking-lane RPCs are actively held inside the handler.
    h.enter_barrier.wait();
    assert!(
        h.pool.has_search_pool(),
        "search RPCs must initialize and run on the dedicated search worker pool"
    );
    assert!(
        h.pool.has_blocking_pool(),
        "plugin blocking RPCs must initialize and run on the blocking worker pool"
    );

    h.assert_fast_probes(
        &[
            ("fast-pty", "ptyWrite"),
            ("fast-read", "readFileByPath"),
            ("fast-ver", "getAppVersion"),
        ],
        std::time::Duration::from_millis(50),
        "while search and plugin RPCs occupy their lanes",
    );

    // Release the search and blocking RPCs and verify all complete cleanly.
    let drained = h.release_and_drain(
        active_methods.len(),
        "off-fast RPC should finish after barrier release",
    );
    RpcLaneHarness::assert_drained_ok_prefix(&drained, active_methods.len(), "disk-");
}

#[test]
fn newly_reclassified_heavy_rpcs_do_not_stall_fast_interactive_rpcs() {
    let heavy_methods = [
        "startMeetingRecording",
        "removePiiFilter",
        "checkFilesDiskSig",
        "copyPNGToClipboard",
    ];
    let h = RpcLaneHarness::new_gated(
        BLOCKING_RPC_WORKERS,
        |req| {
            matches!(
                req.method.as_str(),
                "startMeetingRecording"
                    | "removePiiFilter"
                    | "checkFilesDiskSig"
                    | "copyPNGToClipboard"
            )
        },
        |req| serde_json::json!({ "method": req.method, "lane": "blocking" }),
        |req| serde_json::json!({ "method": req.method, "lane": "fast" }),
        classify_rpc_lane,
    );

    h.submit_batch("reclass", &heavy_methods);

    // Wait until all 4 newly reclassified heavy RPCs occupy the blocking pool.
    h.enter_barrier.wait();
    assert!(
        h.pool.has_blocking_pool(),
        "newly reclassified heavy RPCs must initialize and run on the blocking worker pool"
    );

    h.assert_fast_probes(
        &[
            ("fast-save", "saveFile"),
            ("fast-read", "readFileByPath"),
            ("fast-pty", "ptyWrite"),
            ("fast-ime", "setIMEMode"),
        ],
        std::time::Duration::from_millis(50),
        "while all 4 newly reclassified heavy RPCs hold blocking workers",
    );

    // Release the 4 blocking workers and verify all 4 complete cleanly.
    let drained = h.release_and_drain(
        BLOCKING_RPC_WORKERS,
        "newly reclassified heavy RPC should finish after barrier release",
    );
    RpcLaneHarness::assert_drained_ok_prefix(&drained, BLOCKING_RPC_WORKERS, "reclass-");
}

#[test]
fn detached_webview_preserves_queued_events_and_reschedules_on_attach() {
    use std::sync::atomic::AtomicUsize;

    let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    let scheduled = Arc::new(AtomicBool::new(false));
    let wake_posts = Arc::new(AtomicUsize::new(0));

    for i in 0..5 {
        enqueue_event_and_schedule(&event_queue, &scheduled, format!("ev-{i}"), || {
            wake_posts.fetch_add(1, Ordering::Relaxed);
        });
    }
    assert_eq!(wake_posts.load(Ordering::Relaxed), 1);
    assert!(scheduled.load(Ordering::Acquire));

    // Simulate WM_APP_PUSH_EVENT arriving while WebView2 is detached (None).
    clear_pump_scheduled_while_detached(&event_queue, &scheduled);
    assert!(!scheduled.load(Ordering::Acquire));
    assert_eq!(event_queue.lock().unwrap().len(), 5);

    // Simulate attach_webview_controller re-attaching WebView2 and rescheduling the pump.
    reschedule_pump_if_nonempty(&event_queue, &scheduled, || {
        wake_posts.fetch_add(1, Ordering::Relaxed);
    });
    assert_eq!(wake_posts.load(Ordering::Relaxed), 2);
    assert!(scheduled.load(Ordering::Acquire));

    let (batch, has_more) =
        drain_event_queue_batch(&event_queue, &scheduled, MAX_EVENTS_PER_PUMP_TICK);
    assert!(!has_more);
    assert!(!scheduled.load(Ordering::Acquire));
    assert_eq!(batch, vec!["ev-0", "ev-1", "ev-2", "ev-3", "ev-4"]);
}

#[test]
fn burst_10mb_benchmark_reduces_events_postmessages_and_max_handler_duration() {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;
    use std::sync::atomic::AtomicUsize;

    const CHUNK_SIZE: usize = 4096;
    const CHUNK_COUNT: usize = 2560; // 10 MiB total
    let mut payload = Vec::with_capacity(CHUNK_SIZE * CHUNK_COUNT);
    for i in 0..(CHUNK_SIZE * CHUNK_COUNT) {
        payload.push(((i * 19 + 7) & 0xff) as u8);
    }

    // Baseline (before): 4 KiB uncoalesced pty:data events, unconditional PostMessageW, unbounded drain.
    let baseline_q: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    let mut before_events = 0usize;
    let mut before_post_messages = 0usize;
    for chunk in payload.chunks(CHUNK_SIZE) {
        let ev = RpcEvent {
            topic: "pty:data".to_string(),
            payload: serde_json::json!({
                "id": "bench-before",
                "b64": STANDARD.encode(chunk)
            }),
        };
        let json = serde_json::to_string(&ev).unwrap();
        baseline_q.lock().unwrap().push_back(json);
        before_events += 1;
        before_post_messages += 1;
    }
    let before_tick_start = std::time::Instant::now();
    let drained_before: Vec<String> = baseline_q.lock().unwrap().drain(..).collect();
    let mut before_utf16_units = 0usize;
    for json in &drained_before {
        let w = CoTaskMemPWSTR::from(json.as_str());
        let _ = std::hint::black_box(*w.as_ref().as_pcwstr());
        before_utf16_units += json.len();
    }
    let before_max_handler = before_tick_start.elapsed();

    // After: coalesced pty:data + coalesced wake-ups + 32-item bounded drain.
    let after_q: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    let scheduled = Arc::new(AtomicBool::new(false));
    let after_events = Arc::new(AtomicUsize::new(0));
    let after_post_messages = Arc::new(AtomicUsize::new(0));
    let (wake_tx, wake_rx) = mpsc::channel::<()>();
    let wake_tx = Arc::new(Mutex::new(wake_tx));

    let q_for_tx = Arc::clone(&after_q);
    let sched_for_tx = Arc::clone(&scheduled);
    let ev_count_for_tx = Arc::clone(&after_events);
    let post_count_for_tx = Arc::clone(&after_post_messages);
    let wake_for_tx = Arc::clone(&wake_tx);
    let sender: EventSender = Arc::new(move |ev: RpcEvent| {
        ev_count_for_tx.fetch_add(1, Ordering::Relaxed);
        if let Ok(json) = serde_json::to_string(&ev) {
            enqueue_event_and_schedule(&q_for_tx, &sched_for_tx, json, || {
                post_count_for_tx.fetch_add(1, Ordering::Relaxed);
                let _ = wake_for_tx.lock().unwrap().send(());
            });
        }
    });

    let (chunk_tx, chunk_rx) =
        mpsc::sync_channel::<Vec<u8>>(crate::pty::TEST_PTY_COALESCE_CHANNEL_BOUND);
    let coalescer = std::thread::spawn(move || {
        crate::pty::run_pty_output_coalescer(
            chunk_rx,
            "bench-after",
            crate::pty::TEST_PTY_COALESCE_MAX_BYTES,
            crate::pty::TEST_PTY_COALESCE_WINDOW,
            crate::pty::TEST_PTY_IDLE_GAP,
            &sender,
        );
    });
    for chunk in payload.chunks(CHUNK_SIZE) {
        chunk_tx.send(chunk.to_vec()).unwrap();
    }
    drop(chunk_tx);
    coalescer.join().unwrap();

    let mut after_max_handler = std::time::Duration::ZERO;
    let mut after_delivered = Vec::new();
    let mut after_utf16_units = 0usize;
    while wake_rx.try_recv().is_ok() {
        let tick_start = std::time::Instant::now();
        let (batch, has_more) =
            drain_event_queue_batch(&after_q, &scheduled, MAX_EVENTS_PER_PUMP_TICK);
        assert!(batch.len() <= MAX_EVENTS_PER_PUMP_TICK);
        for json in &batch {
            let w = CoTaskMemPWSTR::from(json.as_str());
            let _ = std::hint::black_box(*w.as_ref().as_pcwstr());
            after_utf16_units += json.len();
        }
        if has_more {
            after_post_messages.fetch_add(1, Ordering::Relaxed);
            let _ = wake_tx.lock().unwrap().send(());
        }
        let tick_dur = tick_start.elapsed();
        if tick_dur > after_max_handler {
            after_max_handler = tick_dur;
        }
        after_delivered.extend(batch);
    }

    let after_ev = after_events.load(Ordering::Relaxed);
    let after_posts = after_post_messages.load(Ordering::Relaxed);
    eprintln!(
        "[10MB burst benchmark] pty:data events: {} -> {} | PostMessageW calls: {} -> {} | max WM_APP_PUSH_EVENT handler: {:?} -> {:?}",
        before_events,
        after_ev,
        before_post_messages,
        after_posts,
        before_max_handler,
        after_max_handler,
    );

    assert_eq!(before_events, CHUNK_COUNT);
    assert_eq!(before_post_messages, CHUNK_COUNT);
    assert!(after_ev < 170, "expected < 170 events, got {after_ev}");
    assert!(
        after_posts <= after_ev.div_ceil(MAX_EVENTS_PER_PUMP_TICK) + 2,
        "expected coalesced PostMessageW count, got {after_posts}"
    );
    assert_eq!(after_delivered.len(), after_ev);
    assert!(before_utf16_units > 0 && after_utf16_units > 0);
    assert!(
        after_max_handler < before_max_handler,
        "expected bounded handler ({after_max_handler:?}) < unbounded handler ({before_max_handler:?})"
    );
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

    let req_omitted = RpcRequest {
        id: "tray-2".to_string(),
        method: "saveConfig".to_string(),
        params: serde_json::json!([r#"{"general":{"language":"ja"}}"#]),
    };
    let resp2 = dispatcher.dispatch(&req_omitted);
    assert!(resp2.ok);
    assert!(
        shared_tray.load(Ordering::Acquire),
        "omitted trayResident defaults to true"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn wait_for_frontend_ready_returns_immediately_when_already_ready() {
    let frontend_ready = FrontendReadySignal::with_initial(true);
    let t0 = std::time::Instant::now();
    let res = frontend_ready.wait(std::time::Duration::from_millis(200));
    assert!(res.is_ok());
    assert!(
        t0.elapsed() < std::time::Duration::from_millis(20),
        "warm path should not sleep when frontend_ready is already true"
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
    let res = signal.wait(std::time::Duration::from_millis(500));
    let woke_at = std::time::Instant::now();
    let fired_at = rx_fired.recv().expect("fired timestamp");
    handle.join().expect("setter thread");
    assert!(res.is_ok(), "expected signal.wait to succeed: {res:?}");
    let wake_lag = woke_at.saturating_duration_since(fired_at);
    assert!(
        wake_lag < std::time::Duration::from_millis(10),
        "Condvar wakeup should not suffer 15ms polling lag, got {wake_lag:?}"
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
