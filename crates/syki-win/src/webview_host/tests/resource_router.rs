use super::*;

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
    enqueue_event_and_schedule(&event_queue, &event_sched, "{\"ok\":true}".into(), || {});
    let (events, _) = drain_event_queue_batch(&event_queue, &event_sched, MAX_EVENTS_PER_PUMP_TICK);
    assert_eq!(events.len(), 1);
    assert!(
        ui_start.elapsed() < std::time::Duration::from_millis(50),
        "static asset and event pump must not be blocked by slow deferred resource I/O"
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
        dispatch_total < std::time::Duration::from_millis(10),
        "deferred UI-thread dispatch for 10 images should stay well under 10 ms, took {:?}",
        dispatch_total
    );

    let _ = std::fs::remove_dir_all(&dir);
}
