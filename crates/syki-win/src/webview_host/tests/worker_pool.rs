use super::*;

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
fn single_shared_pool_stalls_fast_rpc_under_four_blocking_calls() {
    // Force all requests onto one shared 4-thread pool to simulate the pre-split architecture.
    let h = RpcLaneHarness::new_gated(
        FAST_RPC_WORKERS,
        |req| classify_rpc_lane(&req.method) == RpcLane::Blocking,
        |_| serde_json::json!(true),
        |_| serde_json::json!(true),
        |_| RpcLane::Fast,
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

    h.enter_barrier.wait();

    h.submit("fast-1", "saveFileChecked");
    let fast_result = h
        .notify_rx
        .recv_timeout(std::time::Duration::from_millis(60));
    assert!(
        fast_result.is_err(),
        "a single 4-thread shared pool must stall fast RPCs when 4 blocking calls hold all workers"
    );

    h.release_and_drain(
        FAST_RPC_WORKERS + 1,
        "queued RPCs should drain once blocking calls finish",
    );
}

#[test]
fn malformed_json_rpc_produces_invalid_request_envelope_on_event_queue() {
    let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    let notifications = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let notify_count = Arc::clone(&notifications);
    let notify: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        notify_count.fetch_add(1, Ordering::SeqCst);
    });

    let pool = RpcWorkerPool::new(
        Arc::new(default_tracer_handler),
        Arc::new(classify_rpc_lane),
        Arc::clone(&event_queue),
        notify,
    );

    let raw_bad = "{not json";
    pool.submit_raw(raw_bad);

    assert_eq!(notifications.load(Ordering::SeqCst), 1);
    let queued = event_queue
        .lock()
        .unwrap()
        .pop_front()
        .expect("error envelope queued");
    let expected = dispatch_rpc_message(raw_bad, &default_tracer_handler);
    assert_eq!(queued, expected);

    let parsed: RpcResponse = serde_json::from_str(&queued).expect("valid error envelope");
    assert!(!parsed.ok);
    assert_eq!(parsed.id, "");
    assert!(parsed
        .error
        .as_deref()
        .unwrap_or("")
        .starts_with("invalid rpc request:"));
    assert!(
        !pool.has_blocking_pool(),
        "malformed JSON must not spawn blocking workers"
    );
}

#[test]
fn lazy_blocking_pool_not_spawned_for_fast_rpcs() {
    let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    let (notify, notify_rx) = new_notify_channel();

    let pool = RpcWorkerPool::new(
        Arc::new(default_tracer_handler),
        Arc::new(classify_rpc_lane),
        Arc::clone(&event_queue),
        notify,
    );

    pool.submit_raw(r#"{"id":"1","method":"getAppVersion","params":{}}"#);
    pool.submit_raw(r#"{"id":"2","method":"uiReady","params":{}}"#);
    for _ in 0..2 {
        notify_rx
            .recv_timeout(std::time::Duration::from_secs(1))
            .expect("fast RPC completes");
    }
    assert!(
        !pool.has_io_pool(),
        "fast-only traffic must keep the io worker pool uninitialized"
    );
    assert!(
        !pool.has_search_pool(),
        "fast-only traffic must keep the search worker pool uninitialized"
    );
    assert!(
        !pool.has_blocking_pool(),
        "fast-only traffic must keep the blocking worker pool uninitialized"
    );
}

#[test]
fn extract_rpc_method_handles_field_order_large_params_and_escaped_strings() {
    let large_blob = "x".repeat(256 * 1024);

    // Method before large params.
    let before = format!(r#"{{"id":"1","method":"saveSessionDelta","params":["{large_blob}"]}}"#);
    assert_eq!(
        extract_rpc_method(&before).as_deref(),
        Some("saveSessionDelta")
    );

    // Method after large params containing nested objects, fake method keys, and escaped quotes/backslashes.
    let after = format!(
        r#"{{ "id": "2", "params": [{{"method": "fakeNested", "text": "quote \" and backslash \\\" and braces {{}} [] {large_blob}"}}, 42, true, null], "method": "transcribeAudioAsync" }}"#
    );
    assert_eq!(
        extract_rpc_method(&after).as_deref(),
        Some("transcribeAudioAsync")
    );

    // Escaped method key and escaped characters inside method value.
    let escaped = r#"{"id":"3","meth\u006fd":"processDroppedMedia"}"#;
    assert_eq!(
        extract_rpc_method(escaped).as_deref(),
        Some("processDroppedMedia")
    );
    let escaped_val = r#"{"id":"4","method":"custom\"Method"}"#;
    assert_eq!(
        extract_rpc_method(escaped_val).as_deref(),
        Some("custom\"Method")
    );

    // Missing, non-string, non-object, or malformed inputs return None.
    assert_eq!(extract_rpc_method(r#"{"id":"5","params":[]}"#), None);
    assert_eq!(extract_rpc_method(r#"{"id":"6","method":123}"#), None);
    assert_eq!(extract_rpc_method(r#"["not","an","object"]"#), None);
    assert_eq!(extract_rpc_method("{not json"), None);
}

#[test]
fn worker_parsed_malformed_json_after_valid_method_emits_exact_error_envelope() {
    let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    let (notify, notify_rx) = new_notify_channel();

    let pool = RpcWorkerPool::new(
        Arc::new(default_tracer_handler),
        Arc::new(classify_rpc_lane),
        Arc::clone(&event_queue),
        notify,
    );

    // Valid top-level "method" routes to the fast worker, which fails full RpcRequest parsing.
    let raw_truncated = r#"{"id":"1","method":"getAppVersion","params":[1, 2"#;
    pool.submit_raw(raw_truncated);

    notify_rx
        .recv_timeout(std::time::Duration::from_secs(1))
        .expect("worker emits invalid rpc request envelope");

    let queued = event_queue
        .lock()
        .unwrap()
        .pop_front()
        .expect("error envelope queued");
    let expected = dispatch_rpc_message(raw_truncated, &default_tracer_handler);
    assert_eq!(queued, expected);

    let parsed: RpcResponse = serde_json::from_str(&queued).expect("valid error envelope");
    assert!(!parsed.ok);
    assert!(parsed
        .error
        .as_deref()
        .unwrap_or("")
        .starts_with("invalid rpc request:"));
    assert!(!pool.has_io_pool());
    assert!(!pool.has_search_pool());
    assert!(!pool.has_blocking_pool());
}

#[test]
fn rpc_worker_pool_shutdown_clears_all_lanes_drains_inflight_and_respawns_on_reattach() {
    let enter_barrier = Arc::new(std::sync::Barrier::new(2));
    let release_barrier = Arc::new(std::sync::Barrier::new(2));
    let enter_cb = Arc::clone(&enter_barrier);
    let release_cb = Arc::clone(&release_barrier);

    let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    let (notify, notify_rx) = new_notify_channel();

    let handler: Arc<dyn Fn(&RpcRequest) -> RpcResponse + Send + Sync> =
        Arc::new(move |req: &RpcRequest| {
            if req.id == "inflight-fast" {
                enter_cb.wait();
                release_cb.wait();
            }
            RpcResponse::ok(&req.id, serde_json::json!({ "method": req.method }))
        });

    let classifier: RpcLaneClassifier = Arc::new(|method: &str| match method {
        "mFast" => RpcLane::Fast,
        "mSession" => RpcLane::Session,
        "mIo" => RpcLane::Io,
        "mSearch" => RpcLane::Search,
        _ => RpcLane::Blocking,
    });

    let pool = RpcWorkerPool::new(handler, classifier, Arc::clone(&event_queue), notify);
    assert!(pool.has_fast_pool());

    // Populate all 5 lanes so every lane has active worker threads.
    for (id, method) in [
        ("warm-session", "mSession"),
        ("warm-io", "mIo"),
        ("warm-search", "mSearch"),
        ("warm-blocking", "mBlocking"),
    ] {
        pool.submit_raw(format!(
            r#"{{"id":"{id}","method":"{method}","params":{{}}}}"#
        ));
        notify_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("warm lane RPC should complete");
    }
    event_queue.lock().unwrap().clear();
    assert!(pool.has_fast_pool());
    assert!(pool.has_session_pool());
    assert!(pool.has_io_pool());
    assert!(pool.has_search_pool());
    assert!(pool.has_blocking_pool());

    // Hold one in-flight fast RPC across detach shutdown.
    pool.submit_raw(r#"{"id":"inflight-fast","method":"mFast","params":{}}"#);
    enter_barrier.wait();

    let t0 = std::time::Instant::now();
    pool.shutdown();
    assert!(
        t0.elapsed() < std::time::Duration::from_millis(50),
        "RpcWorkerPool::shutdown must remain non-blocking"
    );
    assert!(!pool.has_fast_pool());
    assert!(!pool.has_session_pool());
    assert!(!pool.has_io_pool());
    assert!(!pool.has_search_pool());
    assert!(!pool.has_blocking_pool());

    // Release the in-flight RPC and confirm it finishes cleanly without dropping its reply.
    release_barrier.wait();
    notify_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("in-flight RPC must still deliver reply after shutdown");
    let inflight_reply = event_queue
        .lock()
        .unwrap()
        .pop_front()
        .expect("in-flight reply queued");
    let parsed: RpcResponse = serde_json::from_str(&inflight_reply).unwrap();
    assert!(parsed.ok);
    assert_eq!(parsed.id, "inflight-fast");

    // Reattach: repeated cycles lazily respawn every lane and deliver replies cleanly.
    for cycle in 0..2 {
        for (suffix, method) in [
            ("fast", "mFast"),
            ("session", "mSession"),
            ("io", "mIo"),
            ("search", "mSearch"),
            ("blocking", "mBlocking"),
        ] {
            let id = format!("reattach-{cycle}-{suffix}");
            pool.submit_raw(format!(
                r#"{{"id":"{id}","method":"{method}","params":{{}}}}"#
            ));
            notify_rx
                .recv_timeout(std::time::Duration::from_secs(2))
                .expect("respawned lane RPC should complete");
            let raw = event_queue
                .lock()
                .unwrap()
                .pop_front()
                .expect("respawned reply queued");
            let resp: RpcResponse = serde_json::from_str(&raw).unwrap();
            assert!(resp.ok);
            assert_eq!(resp.id, id);
        }
        assert!(pool.has_fast_pool());
        assert!(pool.has_session_pool());
        assert!(pool.has_io_pool());
        assert!(pool.has_search_pool());
        assert!(pool.has_blocking_pool());

        pool.shutdown();
        assert!(!pool.has_fast_pool());
        assert!(!pool.has_session_pool());
        assert!(!pool.has_io_pool());
        assert!(!pool.has_search_pool());
        assert!(!pool.has_blocking_pool());
    }
}

#[test]
fn event_pump_coalesces_wakeups_bounds_batches_and_preserves_fifo() {
    use std::sync::atomic::AtomicUsize;

    const TOTAL_EVENTS: usize = 2560;
    const PRODUCERS: usize = 8;
    const PER_PRODUCER: usize = TOTAL_EVENTS / PRODUCERS;

    let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    let scheduled = Arc::new(AtomicBool::new(false));
    let wake_posts = Arc::new(AtomicUsize::new(0));
    let (wake_tx, wake_rx) = mpsc::channel::<()>();
    let wake_tx = Arc::new(Mutex::new(wake_tx));

    let mut handles = Vec::with_capacity(PRODUCERS);
    for p in 0..PRODUCERS {
        let q = Arc::clone(&event_queue);
        let sched = Arc::clone(&scheduled);
        let posts = Arc::clone(&wake_posts);
        let tx = Arc::clone(&wake_tx);
        handles.push(std::thread::spawn(move || {
            for seq in 0..PER_PRODUCER {
                enqueue_event_and_schedule(&q, &sched, format!("{p}:{seq}"), || {
                    posts.fetch_add(1, Ordering::Relaxed);
                    let _ = tx.lock().unwrap().send(());
                });
            }
        }));
    }

    // Wait for all concurrent producers to finish enqueueing before pumping,
    // proving wake-ups coalesce to 1 initial post for the entire 2560-item burst.
    for h in handles {
        h.join().expect("producer join");
    }
    let initial_posts = wake_posts.load(Ordering::Relaxed);
    assert_eq!(
        initial_posts, 1,
        "2560 concurrent enqueues before drain must coalesce to 1 wake-up post"
    );

    let mut delivered = Vec::with_capacity(TOTAL_EVENTS);
    let mut ticks = 0usize;
    while wake_rx.try_recv().is_ok() {
        ticks += 1;
        let (batch, has_more) =
            drain_event_queue_batch(&event_queue, &scheduled, MAX_EVENTS_PER_PUMP_TICK);
        assert!(
            batch.len() <= MAX_EVENTS_PER_PUMP_TICK,
            "batch exceeded 32-item bound: {}",
            batch.len()
        );
        delivered.extend(batch);
        if has_more {
            wake_posts.fetch_add(1, Ordering::Relaxed);
            let _ = wake_tx.lock().unwrap().send(());
        }
    }

    assert_eq!(delivered.len(), TOTAL_EVENTS);
    assert_eq!(ticks, TOTAL_EVENTS / MAX_EVENTS_PER_PUMP_TICK);
    assert_eq!(
        wake_posts.load(Ordering::Relaxed),
        TOTAL_EVENTS / MAX_EVENTS_PER_PUMP_TICK
    );
    assert!(!scheduled.load(Ordering::Acquire));

    // Verify per-producer FIFO ordering across all 2560 concurrently queued items.
    let mut next_expected = [0usize; PRODUCERS];
    for item in delivered {
        let (p_str, s_str) = item.split_once(':').expect("p:seq format");
        let p: usize = p_str.parse().unwrap();
        let s: usize = s_str.parse().unwrap();
        assert_eq!(
            s, next_expected[p],
            "FIFO violation for producer {p}: got {s}, expected {}",
            next_expected[p]
        );
        next_expected[p] += 1;
    }
    assert_eq!(next_expected, [PER_PRODUCER; PRODUCERS]);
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
fn resource_worker_pool_shutdown_drains_inflight_and_respawns_lazily() {
    let enter_barrier = Arc::new(std::sync::Barrier::new(2));
    let release_barrier = Arc::new(std::sync::Barrier::new(2));
    let enter_cb = Arc::clone(&enter_barrier);
    let release_cb = Arc::clone(&release_barrier);

    let completed_queue: Arc<Mutex<VecDeque<CompletedResource>>> =
        Arc::new(Mutex::new(VecDeque::new()));
    let pump_scheduled = Arc::new(AtomicBool::new(false));
    let (wake_tx, wake_rx) = mpsc::channel::<()>();
    let wake_tx = Arc::new(Mutex::new(wake_tx));
    let post_wake: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        let _ = wake_tx.lock().unwrap().send(());
    });

    let handler: Arc<DynamicRouteHandler> = Arc::new(Box::new(move |req| {
        if req.rel_path.contains("hold.png") {
            enter_cb.wait();
            release_cb.wait();
        }
        Some(ResourceResponse::simple(200, "image/png", b"OK".to_vec()))
    }));

    let pool = ResourceWorkerPool::new(
        handler,
        Arc::clone(&completed_queue),
        Arc::clone(&pump_scheduled),
        post_wake,
    );
    assert!(!pool.has_workers());

    pool.submit(ResourceJob {
        id: 10,
        request: DynamicRouteRequest::get("/api/image?path=hold.png"),
    });
    enter_barrier.wait();
    assert!(pool.has_workers());

    let t0 = std::time::Instant::now();
    pool.shutdown();
    assert!(
        t0.elapsed() < std::time::Duration::from_millis(50),
        "ResourceWorkerPool::shutdown must remain non-blocking"
    );
    assert!(!pool.has_workers());

    // In-flight resource job must still complete cleanly after shutdown.
    release_barrier.wait();
    wake_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("in-flight resource job should finish");
    let (batch, _) = drain_completed_resources_batch(
        &completed_queue,
        &pump_scheduled,
        MAX_RESOURCES_PER_PUMP_TICK,
    );
    assert_eq!(batch.len(), 1);
    assert_eq!(batch[0].id, 10);

    // Next submission lazily respawns workers.
    pool.submit(ResourceJob {
        id: 11,
        request: DynamicRouteRequest::get("/api/image?path=after-reattach.png"),
    });
    assert!(pool.has_workers());
    wake_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("respawned resource worker should complete job");
    let (batch2, _) = drain_completed_resources_batch(
        &completed_queue,
        &pump_scheduled,
        MAX_RESOURCES_PER_PUMP_TICK,
    );
    assert_eq!(batch2.len(), 1);
    assert_eq!(batch2[0].id, 11);

    // Helper drains both pools safely and tolerates uninitialized slots.
    let rpc_slot: Mutex<Option<Arc<RpcWorkerPool>>> = Mutex::new(None);
    let res_slot: Mutex<Option<Arc<ResourceWorkerPool>>> = Mutex::new(Some(Arc::new(pool)));
    shutdown_host_worker_pools(&rpc_slot, &res_slot);
    assert!(!res_slot.lock().unwrap().as_ref().unwrap().has_workers());
}
