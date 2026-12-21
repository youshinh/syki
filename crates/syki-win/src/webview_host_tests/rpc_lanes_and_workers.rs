use super::super::*;
use super::PERF_TRACE_ENV_LOCK;

fn new_notify_channel() -> (Arc<dyn Fn() + Send + Sync>, mpsc::Receiver<()>) {
    let (notify_tx, notify_rx) = mpsc::channel::<()>();
    let notify_tx = Mutex::new(notify_tx);
    let notify: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        let _ = notify_tx.lock().unwrap_or_else(|e| e.into_inner()).send(());
    });
    (notify, notify_rx)
}

struct RpcLaneHarness {
    pool: RpcWorkerPool,
    event_queue: Arc<Mutex<VecDeque<String>>>,
    notify_rx: mpsc::Receiver<()>,
    enter_barrier: Arc<std::sync::Barrier>,
    release_barrier: Arc<std::sync::Barrier>,
}

impl RpcLaneHarness {
    fn new_gated(
        barrier_workers: usize,
        is_gated: impl Fn(&RpcRequest) -> bool + Send + Sync + 'static,
        gated_result: impl Fn(&RpcRequest) -> serde_json::Value + Send + Sync + 'static,
        ungated_result: impl Fn(&RpcRequest) -> serde_json::Value + Send + Sync + 'static,
        classifier: impl Fn(&str) -> RpcLane + Send + Sync + 'static,
    ) -> Self {
        let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let (notify, notify_rx) = new_notify_channel();

        let enter_barrier = Arc::new(std::sync::Barrier::new(barrier_workers + 1));
        let release_barrier = Arc::new(std::sync::Barrier::new(barrier_workers + 1));
        let enter_for_handler = Arc::clone(&enter_barrier);
        let release_for_handler = Arc::clone(&release_barrier);

        let handler: Arc<dyn Fn(&RpcRequest) -> RpcResponse + Send + Sync> =
            Arc::new(move |req: &RpcRequest| {
                if is_gated(req) {
                    enter_for_handler.wait();
                    release_for_handler.wait();
                    RpcResponse::ok(&req.id, gated_result(req))
                } else {
                    RpcResponse::ok(&req.id, ungated_result(req))
                }
            });

        let pool = RpcWorkerPool::new(
            handler,
            Arc::new(classifier),
            Arc::clone(&event_queue),
            notify,
        );
        Self {
            pool,
            event_queue,
            notify_rx,
            enter_barrier,
            release_barrier,
        }
    }

    fn submit(&self, id: &str, method: &str) {
        self.pool.submit_raw(format!(
            r#"{{"id":"{id}","method":"{method}","params":{{}}}}"#
        ));
    }

    fn submit_batch(&self, id_prefix: &str, methods: &[&str]) {
        for (idx, method) in methods.iter().enumerate() {
            self.submit(&format!("{id_prefix}-{idx}"), method);
        }
    }

    fn submit_and_expect_within(
        &self,
        id: &str,
        method: &str,
        limit: std::time::Duration,
        timeout_msg: &str,
    ) -> RpcResponse {
        let start = std::time::Instant::now();
        self.submit(id, method);
        self.notify_rx
            .recv_timeout(limit)
            .unwrap_or_else(|_| panic!("{timeout_msg}"));
        let elapsed = start.elapsed();
        assert!(
            elapsed < limit,
            "expected {method} to complete in < {limit:?}, took {elapsed:?}"
        );
        let raw = self
            .event_queue
            .lock()
            .unwrap()
            .pop_front()
            .expect("response queued");
        let resp: RpcResponse = serde_json::from_str(&raw).expect("valid RpcResponse envelope");
        assert!(resp.ok, "expected ok=true for {method}");
        assert_eq!(resp.id, id);
        resp
    }

    fn assert_fast_probes(
        &self,
        probes: &[(&str, &str)],
        limit: std::time::Duration,
        stall_context: &str,
    ) {
        for &(id, method) in probes {
            let resp = self.submit_and_expect_within(
                id,
                method,
                limit,
                &format!("{method} must complete within {limit:?} {stall_context}"),
            );
            assert!(resp.error.is_none());
            assert_eq!(
                resp.result,
                Some(serde_json::json!({ "method": method, "lane": "fast" }))
            );
        }
    }

    fn release_and_drain(&self, count: usize, expect_msg: &str) -> Vec<RpcResponse> {
        self.release_barrier.wait();
        for _ in 0..count {
            self.notify_rx
                .recv_timeout(std::time::Duration::from_secs(2))
                .expect(expect_msg);
        }
        self.event_queue
            .lock()
            .unwrap()
            .drain(..)
            .map(|raw| serde_json::from_str(&raw).expect("valid RpcResponse envelope"))
            .collect()
    }

    fn assert_drained_ok_prefix(drained: &[RpcResponse], expected_len: usize, prefix: &str) {
        assert_eq!(drained.len(), expected_len);
        for resp in drained {
            assert!(resp.ok);
            assert!(resp.id.starts_with(prefix));
        }
    }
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
        std::time::Duration::from_millis(250),
        "fast RPC must complete within 250 ms while all 4 blocking workers are occupied",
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
            std::time::Duration::from_millis(250),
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
        std::time::Duration::from_millis(250),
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
        std::time::Duration::from_millis(250),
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
    assert!(
        !pool.has_fast_pool(),
        "fast lane must initialize lazily on first fast-lane RPC dispatch"
    );

    // Populate all 5 lanes so every lane has active worker threads.
    for (id, method) in [
        ("warm-fast", "mFast"),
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
        t0.elapsed() < std::time::Duration::from_millis(250),
        "RpcWorkerPool::shutdown must remain non-blocking (took {:?})",
        t0.elapsed()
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
        std::time::Duration::from_millis(250),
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
        std::time::Duration::from_millis(250),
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
        std::time::Duration::from_millis(250),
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
fn event_pump_coalesces_wakeups_bounds_batches_and_preserves_fifo() {
    use std::sync::atomic::AtomicUsize;

    const TOTAL_EVENTS: usize = 2560;
    const PRODUCERS: usize = 8;
    const PER_PRODUCER: usize = TOTAL_EVENTS / PRODUCERS;

    let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    let scheduled = Arc::new(AtomicBool::new(false));
    let events_accepted = Arc::new(AtomicBool::new(true));
    let wake_posts = Arc::new(AtomicUsize::new(0));
    let (wake_tx, wake_rx) = mpsc::channel::<()>();
    let wake_tx = Arc::new(Mutex::new(wake_tx));

    let mut handles = Vec::with_capacity(PRODUCERS);
    for p in 0..PRODUCERS {
        let q = Arc::clone(&event_queue);
        let sched = Arc::clone(&scheduled);
        let accepted = Arc::clone(&events_accepted);
        let posts = Arc::clone(&wake_posts);
        let tx = Arc::clone(&wake_tx);
        handles.push(std::thread::spawn(move || {
            for seq in 0..PER_PRODUCER {
                enqueue_event_and_schedule(&q, &sched, &accepted, format!("{p}:{seq}"), || {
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
fn detached_webview_purges_stale_events_and_delivers_reattach_events() {
    use std::sync::atomic::AtomicUsize;

    let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    let scheduled = Arc::new(AtomicBool::new(false));
    let events_accepted = Arc::new(AtomicBool::new(true));
    let wake_posts = Arc::new(AtomicUsize::new(0));

    // 1. Pre-detach events accumulate while attached.
    for i in 0..64 {
        enqueue_event_and_schedule(
            &event_queue,
            &scheduled,
            &events_accepted,
            format!("stale-{i}"),
            || {
                wake_posts.fetch_add(1, Ordering::Relaxed);
            },
        );
    }
    assert_eq!(wake_posts.load(Ordering::Relaxed), 1);
    assert!(scheduled.load(Ordering::Acquire));
    let cap_before_detach = event_queue.lock().unwrap().capacity();
    assert!(cap_before_detach >= 64);

    // 2. TIMER_DETACH_COMMIT purges event_queue, shrinks backing capacity,
    //    clears event_pump_scheduled, and disables event acceptance.
    purge_detached_event_queue(&event_queue, &scheduled, &events_accepted);
    assert!(!events_accepted.load(Ordering::Acquire));
    assert!(!scheduled.load(Ordering::Acquire));
    {
        let q = event_queue.lock().unwrap();
        assert!(q.is_empty());
        assert!(
            q.capacity() < cap_before_detach,
            "purge_detached_event_queue must shrink backing buffer (before={cap_before_detach}, after={})",
            q.capacity()
        );
    }

    // 3. Background events emitted while detached are dropped without growing event_queue
    //    or posting WM_APP_PUSH_EVENT.
    for i in 0..10 {
        enqueue_event_and_schedule(
            &event_queue,
            &scheduled,
            &events_accepted,
            format!("detached-bg-{i}"),
            || {
                wake_posts.fetch_add(1, Ordering::Relaxed);
            },
        );
    }
    assert_eq!(wake_posts.load(Ordering::Relaxed), 1);
    assert!(!scheduled.load(Ordering::Acquire));
    assert!(event_queue.lock().unwrap().is_empty());

    // 4. Residual items (e.g. from an in-flight RPC worker completing after detach)
    //    are drained by WM_APP_PUSH_EVENT when detached and not reattaching.
    event_queue
        .lock()
        .unwrap()
        .push_back("residual-rpc-reply".to_string());
    scheduled.store(true, Ordering::Release);
    clear_pump_scheduled_while_detached(&event_queue, &scheduled, false);
    assert!(!scheduled.load(Ordering::Acquire));
    assert!(event_queue.lock().unwrap().is_empty());

    // 5. Reattach starts: re-enable event acceptance so wake-related events
    //    (e.g. config:changed from spawn_async_reattach_cache_refresh) are preserved
    //    until apply_preload_and_navigate reschedules WM_APP_PUSH_EVENT.
    events_accepted.store(true, Ordering::Release);
    enqueue_event_and_schedule(
        &event_queue,
        &scheduled,
        &events_accepted,
        r#"{"topic":"config:changed","payload":{"config":{}}}"#.to_string(),
        || {
            wake_posts.fetch_add(1, Ordering::Relaxed);
        },
    );
    assert_eq!(wake_posts.load(Ordering::Relaxed), 2);
    assert!(scheduled.load(Ordering::Acquire));

    // WM_APP_PUSH_EVENT arrives before frontend_ready while reattach is in progress:
    // preserve_events == true keeps the wake event and clears the scheduled flag.
    clear_pump_scheduled_while_detached(&event_queue, &scheduled, true);
    assert!(!scheduled.load(Ordering::Acquire));
    assert_eq!(event_queue.lock().unwrap().len(), 1);

    // apply_preload_and_navigate reschedules the pump and delivers only the wake event.
    reschedule_pump_if_nonempty(&event_queue, &scheduled, || {
        wake_posts.fetch_add(1, Ordering::Relaxed);
    });
    assert_eq!(wake_posts.load(Ordering::Relaxed), 3);
    assert!(scheduled.load(Ordering::Acquire));

    let (batch, has_more) =
        drain_event_queue_batch(&event_queue, &scheduled, MAX_EVENTS_PER_PUMP_TICK);
    assert!(!has_more);
    assert!(!scheduled.load(Ordering::Acquire));
    assert_eq!(
        batch,
        vec![r#"{"topic":"config:changed","payload":{"config":{}}}"#]
    );
}

#[test]
fn perf_trace_records_controller_create_started_before_lazy_fast_rpc_pool() {
    let _env_guard = PERF_TRACE_ENV_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let trace_path =
        std::env::temp_dir().join(format!("syki_rpc_lazy_trace_{}.jsonl", std::process::id()));
    let _ = std::fs::remove_file(&trace_path);
    let prev_trace = std::env::var_os("SYKI_PERF_TRACE_FILE");
    std::env::set_var("SYKI_PERF_TRACE_FILE", &trace_path);

    let t0 = std::time::Instant::now();
    let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    let (notify, notify_rx) = new_notify_channel();
    let handler: Arc<dyn Fn(&RpcRequest) -> RpcResponse + Send + Sync> =
        Arc::new(|req: &RpcRequest| RpcResponse::ok(&req.id, serde_json::json!(true)));
    let classifier: RpcLaneClassifier = Arc::new(|_| RpcLane::Fast);

    // Simulate reattach: controller_create_started happens before RpcWorkerPool spawns fast workers.
    write_perf_trace_event(
        "controller_create_started",
        t0.elapsed().as_secs_f64() * 1000.0,
    );
    let pool = RpcWorkerPool::new(handler, classifier, Arc::clone(&event_queue), notify)
        .with_startup_t0(t0);
    assert!(
        !pool.has_fast_pool(),
        "RpcWorkerPool::new must not eagerly spawn fast-lane threads"
    );

    // First fast-lane RPC triggers lazy thread creation and logs rpc_fast_pool_started.
    pool.submit_raw(r#"{"id":"lazy-1","method":"uiReady","params":{}}"#);
    notify_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("lazy fast RPC should complete");
    assert!(pool.has_fast_pool());
    pool.shutdown();

    match prev_trace {
        Some(v) => std::env::set_var("SYKI_PERF_TRACE_FILE", v),
        None => std::env::remove_var("SYKI_PERF_TRACE_FILE"),
    }

    let content = std::fs::read_to_string(&trace_path).expect("perf trace file written");
    let _ = std::fs::remove_file(&trace_path);
    let phases: Vec<(String, f64)> = content
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter_map(|v| {
            Some((
                v.get("phase")?.as_str()?.to_string(),
                v.get("ms")?.as_f64()?,
            ))
        })
        .collect();
    let ctrl_idx = phases
        .iter()
        .position(|(p, _)| p == "controller_create_started")
        .expect("controller_create_started recorded");
    let rpc_idx = phases
        .iter()
        .position(|(p, _)| p == "rpc_fast_pool_started")
        .expect("rpc_fast_pool_started recorded");
    assert!(
        ctrl_idx < rpc_idx,
        "controller_create_started must precede rpc_fast_pool_started: {phases:?}"
    );
    assert!(
        phases[ctrl_idx].1 <= phases[rpc_idx].1,
        "controller_create_started timestamp must be <= rpc_fast_pool_started: {phases:?}"
    );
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
    let accepted_for_tx = Arc::new(AtomicBool::new(true));
    let ev_count_for_tx = Arc::clone(&after_events);
    let post_count_for_tx = Arc::clone(&after_post_messages);
    let wake_for_tx = Arc::clone(&wake_tx);
    let sender: EventSender = Arc::new(move |ev: RpcEvent| {
        ev_count_for_tx.fetch_add(1, Ordering::Relaxed);
        if let Ok(json) = serde_json::to_string(&ev) {
            enqueue_event_and_schedule(&q_for_tx, &sched_for_tx, &accepted_for_tx, json, || {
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
fn resource_worker_pool_offloads_slow_dynamic_routes_and_ignores_stale_detach_completions() {
    assert!(is_deferred_resource_route("/api/image?path=pic.png"));
    assert!(is_deferred_resource_route("/__ext/user.css"));
    assert!(is_deferred_resource_route(
        "/__ext/r/1/plugins/p1/plugin.js"
    ));
    assert!(!is_deferred_resource_route("/api/print/preview.pdf"));
    assert!(!is_deferred_resource_route("/js/app.js"));
    assert!(!is_deferred_resource_route("/index.html"));

    let completed_queue: Arc<Mutex<VecDeque<CompletedResource>>> =
        Arc::new(Mutex::new(VecDeque::new()));
    let pump_scheduled = Arc::new(AtomicBool::new(false));
    let (wake_tx, wake_rx) = mpsc::channel::<()>();
    let wake_tx = Mutex::new(wake_tx);
    let post_wake: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        let _ = wake_tx.lock().unwrap_or_else(|e| e.into_inner()).send(());
    });

    let enter_barrier = Arc::new(std::sync::Barrier::new(2));
    let release_barrier = Arc::new(std::sync::Barrier::new(2));
    let enter_cb = Arc::clone(&enter_barrier);
    let release_cb = Arc::clone(&release_barrier);

    let handler: Arc<DynamicRouteHandler> = Arc::new(Box::new(move |req| {
        if req.rel_path.contains("slow.png") {
            enter_cb.wait();
            release_cb.wait();
            return Some(ResourceResponse::simple(200, "image/png", b"SLOW".to_vec()));
        }
        Some(ResourceResponse::simple(
            200,
            "text/css; charset=utf-8",
            b"body{}".to_vec(),
        ))
    }));

    let pool = ResourceWorkerPool::new(
        handler,
        Arc::clone(&completed_queue),
        Arc::clone(&pump_scheduled),
        post_wake,
    );

    let mut active_pending_ids = HashMap::<u64, &str>::new();
    active_pending_ids.insert(1, "api/image");
    pool.submit(ResourceJob {
        id: 1,
        request: DynamicRouteRequest::get("/api/image?path=slow.png"),
    });

    // Wait until the worker is blocked inside the slow image read.
    enter_barrier.wait();

    // While the slow image read is in flight, static assets and WM_APP_PUSH_EVENT draining
    // complete immediately on the UI thread without stalling.
    let ui_start = std::time::Instant::now();
    let static_hit = resolve_virtual_request("https://app.syki.local/index.html", None)
        .expect("static asset serves immediately");
    assert_eq!(static_hit.0, 200);

    let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    let event_sched = Arc::new(AtomicBool::new(false));
    let events_accepted = AtomicBool::new(true);
    enqueue_event_and_schedule(
        &event_queue,
        &event_sched,
        &events_accepted,
        "{\"ok\":true}".into(),
        || {},
    );
    let (events, _) = drain_event_queue_batch(&event_queue, &event_sched, MAX_EVENTS_PER_PUMP_TICK);
    assert_eq!(events.len(), 1);
    assert!(
        ui_start.elapsed() < std::time::Duration::from_millis(250),
        "static asset and event pump must not be blocked by slow deferred resource I/O (took {:?})",
        ui_start.elapsed()
    );

    // Simulate detach clearing the pending map before the slow worker completes.
    active_pending_ids.clear();
    release_barrier.wait();

    wake_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("worker completion should notify pump");
    let (batch, has_more) = drain_completed_resources_batch(
        &completed_queue,
        &pump_scheduled,
        MAX_RESOURCES_PER_PUMP_TICK,
    );
    assert!(!has_more);
    assert_eq!(batch.len(), 1);
    assert_eq!(batch[0].id, 1);
    assert!(
        active_pending_ids.remove(&batch[0].id).is_none(),
        "stale completion after detach must be ignored safely"
    );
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
        t0.elapsed() < std::time::Duration::from_millis(250),
        "ResourceWorkerPool::shutdown must remain non-blocking (took {:?})",
        t0.elapsed()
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

#[test]
fn deferred_image_route_benchmark_20mb_reduces_ui_dispatch_and_revalidates_304() {
    let dir = std::env::temp_dir().join(format!("syki_deferred_img_bench_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let note_dir = dir.join("note");
    let app_dir = dir.join("app");
    std::fs::create_dir_all(&note_dir).unwrap();
    std::fs::create_dir_all(app_dir.join("assets")).unwrap();

    const IMG_COUNT: usize = 10;
    const IMG_BYTES: usize = 2 * 1024 * 1024; // 2 MB each = 20 MB total
    let payload = vec![0x5Au8; IMG_BYTES];
    let mut queries = Vec::with_capacity(IMG_COUNT);
    for i in 0..IMG_COUNT {
        let p = note_dir.join(format!("img_{i}.png"));
        std::fs::write(&p, &payload).unwrap();
        let encoded: String = p
            .to_str()
            .unwrap()
            .bytes()
            .map(|b| format!("%{b:02X}"))
            .collect();
        queries.push(format!("/api/image?path={encoded}"));
    }

    let image_route = Arc::new(crate::assets_store::LocalImageRoute::new(app_dir.clone()));

    // Before: synchronous UI-thread disk reads for 10 x 2 MB images.
    let sync_start = std::time::Instant::now();
    let mut etags = Vec::with_capacity(IMG_COUNT);
    for q in &queries {
        let resp = image_route
            .serve_request(q, Some(&note_dir), "GET", None)
            .expect("image served");
        assert_eq!(resp.status, 200);
        assert_eq!(resp.body.len(), IMG_BYTES);
        etags.push(resp.etag.expect("etag"));
    }
    let sync_total = sync_start.elapsed();

    // After: deferred dispatch on ResourceWorkerPool (UI thread only enqueues jobs).
    let completed_queue: Arc<Mutex<VecDeque<CompletedResource>>> =
        Arc::new(Mutex::new(VecDeque::new()));
    let pump_scheduled = Arc::new(AtomicBool::new(false));
    let (wake_tx, wake_rx) = mpsc::channel::<()>();
    let wake_tx = Mutex::new(wake_tx);
    let post_wake: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        let _ = wake_tx.lock().unwrap_or_else(|e| e.into_inner()).send(());
    });

    let route_for_pool = Arc::clone(&image_route);
    let note_for_pool = note_dir.clone();
    let handler: Arc<DynamicRouteHandler> = Arc::new(Box::new(move |req| {
        route_for_pool.serve_request(
            &req.rel_path,
            Some(&note_for_pool),
            &req.method,
            req.if_none_match.as_deref(),
        )
    }));
    let pool = ResourceWorkerPool::new(
        handler,
        Arc::clone(&completed_queue),
        Arc::clone(&pump_scheduled),
        post_wake,
    );

    // Warm up the lazy worker pool with one HEAD request before timing dispatch.
    pool.submit(ResourceJob {
        id: 0,
        request: DynamicRouteRequest {
            rel_path: queries[0].clone(),
            method: "HEAD".to_string(),
            if_none_match: None,
        },
    });
    wake_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("warmup HEAD completes");
    let (warm_batch, _) = drain_completed_resources_batch(
        &completed_queue,
        &pump_scheduled,
        MAX_RESOURCES_PER_PUMP_TICK,
    );
    assert_eq!(warm_batch[0].response.as_ref().unwrap().status, 200);
    assert!(warm_batch[0].response.as_ref().unwrap().body.is_empty());

    let dispatch_start = std::time::Instant::now();
    for (idx, q) in queries.iter().enumerate() {
        pool.submit(ResourceJob {
            id: (idx + 1) as u64,
            request: DynamicRouteRequest::get(q.clone()),
        });
    }
    let dispatch_total = dispatch_start.elapsed();

    let mut received = 0usize;
    while received < IMG_COUNT {
        wake_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("deferred image read completes");
        let (batch, _) = drain_completed_resources_batch(
            &completed_queue,
            &pump_scheduled,
            MAX_RESOURCES_PER_PUMP_TICK,
        );
        for item in batch {
            let resp = item.response.expect("response");
            assert_eq!(resp.status, 200);
            assert_eq!(resp.body.len(), IMG_BYTES);
            received += 1;
        }
    }

    // Conditional revalidation (304 Not Modified) reads zero file bytes.
    let reval_start = std::time::Instant::now();
    for (q, etag) in queries.iter().zip(etags.iter()) {
        let resp = image_route
            .serve_request(q, Some(&note_dir), "GET", Some(etag))
            .expect("304 response");
        assert_eq!(resp.status, 304);
        assert!(resp.body.is_empty());
    }
    let reval_total = reval_start.elapsed();

    eprintln!(
        "[20MB image benchmark] sync GET 10x2MB: {:?} | deferred UI dispatch 10x2MB: {:?} | 304 revalidation 10x2MB: {:?}",
        sync_total, dispatch_total, reval_total
    );
    assert!(
        dispatch_total < std::time::Duration::from_millis(250),
        "deferred UI-thread dispatch for 10 images should remain non-blocking (< 250 ms), took {:?}",
        dispatch_total
    );

    let _ = std::fs::remove_dir_all(&dir);
}
