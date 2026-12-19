#[allow(unused_imports)]
use super::*;

#[test]
fn concurrent_search_scraps_semantic_and_semantic_update_have_zero_errors() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let (root, state) = temp_env("sem-concurrent-rpc");
    let state = Arc::new(state);
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    let note_a = scrap_dir.join("2026-12-12.md");
    let note_b = scrap_dir.join("2026-12-13.md");
    std::fs::write(&note_a, "v0 cobalt turbine blueprint\n").unwrap();
    std::fs::write(&note_b, "v0 amber solar observatory\n").unwrap();

    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));
    let seed = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, true, true]),
    ));
    assert!(seed.ok);

    let done = Arc::new(AtomicBool::new(false));
    let errors = Arc::new(Mutex::new(Vec::<String>::new()));

    std::thread::scope(|s| {
        // Writer thread running repeated semanticUpdate rebuilds while mutating notes.
        {
            let state = Arc::clone(&state);
            let note_a = note_a.clone();
            let errors = Arc::clone(&errors);
            let done = Arc::clone(&done);
            s.spawn(move || {
                for iter in 1..=12usize {
                    let save = state.dispatch(&req(
                        "saveFile",
                        json!([
                            note_a.to_string_lossy(),
                            format!("v{iter} cobalt turbine blueprint\nv{iter} amber solar observatory\n"),
                            "UTF-8"
                        ]),
                    ));
                    if !save.ok {
                        errors
                            .lock()
                            .unwrap()
                            .push(format!("saveFile failed: {:?}", save.error));
                        break;
                    }
                    let upd = state.dispatch(&req(
                        "semanticUpdate",
                        json!([{ "enabled": true }, iter % 3 == 0, true]),
                    ));
                    if !upd.ok {
                        errors
                            .lock()
                            .unwrap()
                            .push(format!("semanticUpdate failed: {:?}", upd.error));
                        break;
                    }
                }
                done.store(true, Ordering::Relaxed);
            });
        }

        // 3 concurrent reader threads calling searchScrapsSemantic continuously.
        for _ in 0..3usize {
            let state = Arc::clone(&state);
            let done = Arc::clone(&done);
            let errors = Arc::clone(&errors);
            s.spawn(move || {
                while !done.load(Ordering::Relaxed) {
                    let res =
                        state.dispatch(&req("searchScrapsSemantic", json!(["cobalt turbine", 5])));
                    if !res.ok {
                        errors
                            .lock()
                            .unwrap()
                            .push(format!("searchScrapsSemantic failed: {:?}", res.error));
                        break;
                    }
                    let val = res.result.unwrap();
                    if val["semantic"] != true {
                        errors
                            .lock()
                            .unwrap()
                            .push(format!("unexpected non-semantic fallback: {val}"));
                        break;
                    }
                    let results = val["results"].as_array().unwrap();
                    if results.is_empty() {
                        errors
                            .lock()
                            .unwrap()
                            .push("empty semantic results during update".to_string());
                        break;
                    }
                    let top_text = results[0]["matches"][0]["text"].as_str().unwrap_or("");
                    if !top_text.contains("cobalt turbine") && !top_text.contains("amber solar") {
                        errors
                            .lock()
                            .unwrap()
                            .push(format!("mismatched chunk text: {top_text:?}"));
                        break;
                    }
                }
            });
        }
    });

    let errs = errors.lock().unwrap();
    assert!(
        errs.is_empty(),
        "concurrent searchScrapsSemantic and semanticUpdate must have zero errors: {errs:?}"
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn trim_memory_and_detach_callback_evict_all_caches_and_reload_cleanly() {
    let _asset_guard = crate::assets::asset_cache_test_lock();
    let _freshness_guard = FRESHNESS_CACHE_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let (root, state) = temp_env("unified-evict");
    let state = Arc::new(state);
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    let note_path = scrap_dir.join("2026-12-02.md");
    std::fs::write(
        &note_path,
        "## [10:00] #evict\nUnified cache eviction test\n",
    )
    .unwrap();
    let note_path_b = scrap_dir.join("2026-12-03.md");
    std::fs::write(
        &note_path_b,
        "## [11:00] #evict\nSecond note to exercise parallel search workers\n",
    )
    .unwrap();

    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));
    let idx_dir = state.env.data_dir.join("semindex");
    let upd = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, false, true]),
    ));
    assert!(upd.ok);

    // Populate SEARCH_CACHE, search workers, SEMANTIC_FRESHNESS_CACHE,
    // semantic_index, disk_sig_cache, print_preview, asset_cache, and watcher.
    let sr = state.dispatch(&req("searchScraps", json!(["Unified cache", 10])));
    assert!(sr.ok);
    assert!(syki_core::search::is_dir_cached_in_search_cache(&scrap_dir));

    let sem = state.dispatch(&req("searchScrapsSemantic", json!(["Unified cache", 5])));
    assert!(sem.ok);
    state.semantic_refresh.wait_idle();
    assert!(state.semantic_index.lock().unwrap().is_some());
    assert!(syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir) > 0);

    let sig = state.dispatch(&req(
        "checkFilesDiskSig",
        json!([[note_path.to_string_lossy()]]),
    ));
    assert!(sig.ok);
    assert_eq!(state.disk_sig_cache.lock().unwrap().len(), 1);

    let watch_resp = state.dispatch(&req(
        "watchActiveFile",
        json!([note_path.to_string_lossy()]),
    ));
    assert!(watch_resp.ok);
    assert!(state.watcher.lock().unwrap().is_some());

    state
        .print_preview_store()
        .set_pdf(b"%PDF-1.4\n/Type /Page\n%%EOF".to_vec());
    assert!(state.print_preview_store().get_pdf().is_some());

    crate::assets::prewarm_boot_assets_sync();
    assert!(crate::assets::asset_cache_len() > 0);

    // 1. trimMemory must evict all caches (including SEMANTIC_FRESHNESS_CACHE)
    //    while keeping ActiveFileWatcher running for the open editor.
    let trim = state.dispatch(&req("trimMemory", json!([])));
    assert!(trim.ok);
    assert!(!syki_core::search::is_dir_cached_in_search_cache(
        &scrap_dir
    ));
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir),
        0
    );
    assert!(state.semantic_index.lock().unwrap().is_none());
    assert_eq!(state.disk_sig_cache.lock().unwrap().len(), 0);
    assert!(state.print_preview_store().get_pdf().is_none());
    assert_eq!(crate::assets::asset_cache_len(), 0);
    assert!(
        state.watcher.lock().unwrap().is_some(),
        "attached trimMemory must keep ActiveFileWatcher alive"
    );

    // 2. Re-populate all caches, search workers, and watcher, then verify
    //    evict_on_detach() (used by TIMER_DETACH_COMMIT) evicts every cache,
    //    shuts down idle search workers, and drops ActiveFileWatcher.
    let sr2 = state.dispatch(&req("searchScraps", json!(["Unified cache", 10])));
    assert!(sr2.ok);
    assert!(syki_core::search::is_dir_cached_in_search_cache(&scrap_dir));
    let sem2 = state.dispatch(&req("searchScrapsSemantic", json!(["Unified cache", 5])));
    assert!(sem2.ok);
    state.semantic_refresh.wait_idle();
    assert!(syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir) > 0);
    let sig2 = state.dispatch(&req(
        "checkFilesDiskSig",
        json!([[note_path.to_string_lossy()]]),
    ));
    assert!(sig2.ok);
    state
        .print_preview_store()
        .set_pdf(b"%PDF-1.4\n/Type /Page\n%%EOF".to_vec());
    crate::assets::prewarm_boot_assets_sync();

    state.evict_on_detach();

    assert!(!syki_core::search::is_dir_cached_in_search_cache(
        &scrap_dir
    ));
    assert!(!syki_core::search::has_active_search_worker_pool());
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir),
        0
    );
    assert!(state.semantic_index.lock().unwrap().is_none());
    assert_eq!(state.disk_sig_cache.lock().unwrap().len(), 0);
    assert!(state.print_preview_store().get_pdf().is_none());
    assert_eq!(crate::assets::asset_cache_len(), 0);
    assert!(
        state.watcher.lock().unwrap().is_none(),
        "evict_on_detach must drop ActiveFileWatcher"
    );

    // 3. Reattach / post-eviction queries and watchActiveFile transparently reload.
    let sr3 = state.dispatch(&req("searchScraps", json!(["Unified cache", 10])));
    assert!(sr3.ok);
    assert_eq!(sr3.result.unwrap().as_array().unwrap().len(), 1);
    let sem3 = state.dispatch(&req("searchScrapsSemantic", json!(["Unified cache", 5])));
    assert!(sem3.ok);
    assert_eq!(sem3.result.unwrap()["semantic"], true);
    let sig3 = state.dispatch(&req(
        "checkFilesDiskSig",
        json!([[note_path.to_string_lossy()]]),
    ));
    assert!(sig3.ok);
    assert_eq!(sig3.result.unwrap()[0]["ok"], true);
    let watch_reattach = state.dispatch(&req(
        "watchActiveFile",
        json!([note_path.to_string_lossy()]),
    ));
    assert!(watch_reattach.ok);
    assert!(state.watcher.lock().unwrap().is_some());

    state.semantic_refresh.wait_idle();
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn semantic_search_reports_pending_and_emits_idle_progress_and_complete() {
    let (root, state) = temp_env("sem-idle-events");
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    std::fs::write(
        scrap_dir.join("2026-12-10.md"),
        "## [09:00]\nDistributed consensus and semantic indexing\n",
    )
    .unwrap();
    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));

    let events: Arc<Mutex<Vec<RpcEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let events_tx = Arc::clone(&events);
    state.set_event_sender(Arc::new(move |ev| {
        events_tx.lock().unwrap().push(ev);
    }));

    let cold = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["semantic indexing", 5]),
    ));
    assert!(cold.ok);
    let cold_val = cold.result.unwrap();
    assert!(
        cold_val["pending"].as_u64().unwrap_or(0) >= 1,
        "cold search must report non-zero pending count: {cold_val}"
    );

    state.semantic_refresh.wait_idle();

    let captured = events.lock().unwrap().clone();
    assert!(
        captured
            .iter()
            .any(|e| e.topic == "semantic:idleProgress" && e.payload["running"] == true),
        "worker_loop must emit semantic:idleProgress with running=true"
    );
    assert!(
        captured.iter().any(|e| {
            e.topic == "semantic:idleComplete"
                && e.payload["running"] == false
                && e.payload["updated"] == true
        }),
        "worker_loop must emit semantic:idleComplete after refresh completes"
    );

    let warm = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["semantic indexing", 5]),
    ));
    assert!(warm.ok);
    let warm_val = warm.result.unwrap();
    assert_eq!(warm_val["pending"], 0);
    assert_eq!(warm_val["semantic"], true);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn semantic_status_reports_real_deltas_corruption_and_cancel_sets_flag() {
    let (root, state) = temp_env("sem-status-cancel");
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    let f1 = scrap_dir.join("2026-12-01.md");
    let f2 = scrap_dir.join("2026-12-02.md");
    std::fs::write(&f1, "Initial note alpha\n").unwrap();
    std::fs::write(&f2, "Initial note beta\n").unwrap();
    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));

    let upd = state.dispatch(&req("semanticUpdate", json!([{ "enabled": true }, true])));
    assert!(upd.ok);

    // Add one file, edit one file, remove one file.
    std::fs::write(scrap_dir.join("2026-12-03.md"), "Added note gamma\n").unwrap();
    std::fs::write(&f1, "Initial note alpha modified with more text\n").unwrap();
    std::fs::remove_file(&f2).unwrap();

    let st = state.dispatch(&req("semanticStatus", json!([{ "enabled": true }])));
    assert!(st.ok);
    let st_val = st.result.unwrap();
    assert_eq!(st_val["corrupt"], false);
    assert_eq!(st_val["new_files"], 1);
    assert_eq!(st_val["changed_files"], 1);
    assert_eq!(st_val["removed_files"], 1);

    // Corrupt the active vectors.bin and verify corrupt: true.
    let idx_dir = state.env.data_dir.join("semindex");
    let active = resolve_active_index_info(&idx_dir).expect("active gen");
    std::fs::write(&active.vectors_path, b"CORRUPT").unwrap();
    let st_corrupt = state.dispatch(&req("semanticStatus", json!([{ "enabled": true }])));
    assert!(st_corrupt.ok);
    let corrupt_val = st_corrupt.result.unwrap();
    assert_eq!(corrupt_val["corrupt"], true);
    assert_eq!(corrupt_val["exists"], false);

    // cancelSemanticUpdate cancels active per-job tokens without leaving a sticky global flag.
    let active_job = state.semantic_cancel.register();
    assert!(!active_job.token().load(AtomicOrdering::SeqCst));
    let cancel_res = state.dispatch(&req("cancelSemanticUpdate", json!({})));
    assert!(cancel_res.ok);
    assert!(active_job.token().load(AtomicOrdering::SeqCst));
    drop(active_job);
    assert_eq!(state.semantic_cancel.active_count(), 0);
    let next_job = state.semantic_cancel.register();
    assert!(!next_job.token().load(AtomicOrdering::SeqCst));
    drop(next_job);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn semantic_cancel_registry_isolates_tokens_and_unregisters_on_drop_and_panic() {
    let registry = Arc::new(SemanticCancelRegistry::new());
    let g1 = registry.register();
    let g2 = registry.register();
    assert_eq!(registry.active_count(), 2);
    assert!(!g1.token().load(AtomicOrdering::SeqCst));
    assert!(!g2.token().load(AtomicOrdering::SeqCst));

    // Dropping g1 unregisters only g1.
    drop(g1);
    assert_eq!(registry.active_count(), 1);

    // cancel_all sets active tokens to true without retaining a sticky flag.
    registry.cancel_all();
    assert!(g2.token().load(AtomicOrdering::SeqCst));

    let g3 = registry.register();
    assert!(!g3.token().load(AtomicOrdering::SeqCst));
    assert_eq!(registry.active_count(), 2);

    drop(g2);
    drop(g3);
    assert_eq!(registry.active_count(), 0);

    // Unwinding on panic still unregisters the guard.
    let reg_for_panic = Arc::clone(&registry);
    let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
        let _guard = reg_for_panic.register();
        assert_eq!(reg_for_panic.active_count(), 1);
        panic!("simulated semantic worker panic");
    }));
    assert!(panicked.is_err());
    assert_eq!(registry.active_count(), 0);
}

#[test]
fn search_scraps_semantic_does_not_uncancel_active_background_refresh() {
    let (root, state) = temp_env("sem-bg-no-uncancel");
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    std::fs::write(
        scrap_dir.join("2026-12-14.md"),
        "## [10:00]\nPer-job semantic cancellation token isolation\n",
    )
    .unwrap();
    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));

    let events: Arc<Mutex<Vec<RpcEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let events_tx = Arc::clone(&events);
    state.set_event_sender(Arc::new(move |ev| {
        events_tx.lock().unwrap().push(ev);
    }));

    // Simulate an active background refresh job that gets cancelled.
    let active_bg_guard = state.semantic_cancel.register();
    let cancel_res = state.dispatch(&req("cancelSemanticUpdate", json!({})));
    assert!(cancel_res.ok);
    assert!(active_bg_guard.token().load(AtomicOrdering::SeqCst));

    // Concurrent searchScrapsSemantic must NOT un-cancel the already-cancelled job.
    let search_res = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["cancellation token", 5]),
    ));
    assert!(search_res.ok);
    assert!(
        active_bg_guard.token().load(AtomicOrdering::SeqCst),
        "searchScrapsSemantic must not reset cancellation on an active background refresh"
    );

    // The newly scheduled refresh still gets its own fresh token and completes cleanly.
    state.semantic_refresh.wait_idle();
    let captured = events.lock().unwrap().clone();
    assert!(
        captured.iter().any(|e| {
            e.topic == "semantic:idleComplete"
                && e.payload["updated"] == true
                && e.payload["cancelled"] == false
        }),
        "newly scheduled background refresh must complete without spurious cancellation: {captured:?}"
    );

    drop(active_bg_guard);
    assert_eq!(state.semantic_cancel.active_count(), 0);
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn search_scraps_semantic_after_cancel_schedules_fresh_refresh_while_update_unwinds() {
    let (root, state) = temp_env("sem-post-cancel-refresh");
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    std::fs::write(
        scrap_dir.join("2026-12-15.md"),
        "## [11:00]\nPost-cancel refresh scheduling with fresh tokens\n",
    )
    .unwrap();
    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));

    let events: Arc<Mutex<Vec<RpcEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let events_tx = Arc::clone(&events);
    state.set_event_sender(Arc::new(move |ev| {
        events_tx.lock().unwrap().push(ev);
    }));

    // Simulate an explicit semanticUpdate that was cancelled and is still unwinding.
    let unwinding_update = state.semantic_cancel.register();
    let cancel_res = state.dispatch(&req("cancelSemanticUpdate", json!({})));
    assert!(cancel_res.ok);
    assert!(unwinding_update.token().load(AtomicOrdering::SeqCst));

    // While the cancelled update is still unwinding, searchScrapsSemantic queues a refresh.
    let search_res = state.dispatch(&req("searchScrapsSemantic", json!(["fresh tokens", 5])));
    assert!(search_res.ok);
    assert!(search_res.result.unwrap()["pending"].as_u64().unwrap_or(0) >= 1);

    state.semantic_refresh.wait_idle();

    // The queued refresh must succeed with its own fresh token, while the unwinding update stays cancelled.
    assert!(unwinding_update.token().load(AtomicOrdering::SeqCst));
    let captured = events.lock().unwrap().clone();
    assert!(
        captured.iter().any(|e| {
            e.topic == "semantic:idleComplete"
                && e.payload["updated"] == true
                && e.payload["cancelled"] == false
        }),
        "post-cancel background refresh must not inherit stale cancel state: {captured:?}"
    );

    drop(unwinding_update);
    assert_eq!(state.semantic_cancel.active_count(), 0);
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn overlapping_semantic_updates_preserve_cancellation_for_remaining_job() {
    let (root, state) = temp_env("sem-overlapping-updates");
    let state = Arc::new(state);
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    std::fs::write(
        scrap_dir.join("2026-12-16.md"),
        "## [12:00]\nOverlapping semantic updates keep independent tokens\n",
    )
    .unwrap();
    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));

    // Two overlapping semanticUpdate jobs register independent tokens.
    let job1 = state.semantic_cancel.register();
    let job2 = state.semantic_cancel.register();
    assert_eq!(state.semantic_cancel.active_count(), 2);

    // First job exits early; second job remains tracked and cancellable.
    drop(job1);
    assert_eq!(state.semantic_cancel.active_count(), 1);

    let cancel_res = state.dispatch(&req("cancelSemanticUpdate", json!({})));
    assert!(cancel_res.ok);
    assert!(job2.token().load(AtomicOrdering::SeqCst));

    // A concurrent searchScrapsSemantic after job1 exited cannot clear job2's cancellation.
    let search_res = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["independent tokens", 5]),
    ));
    assert!(search_res.ok);
    assert!(
        job2.token().load(AtomicOrdering::SeqCst),
        "second overlapping semanticUpdate must remain cancelled even after first exits and search runs"
    );
    state.semantic_refresh.wait_idle();
    drop(job2);
    assert_eq!(state.semantic_cancel.active_count(), 0);

    // Concurrent overlapping semanticUpdate calls + cancelSemanticUpdate + searchScrapsSemantic
    // leave zero leaked tokens and allow a subsequent semanticUpdate to succeed cleanly.
    std::thread::scope(|s| {
        let s1 = Arc::clone(&state);
        let s2 = Arc::clone(&state);
        let s3 = Arc::clone(&state);
        s.spawn(move || {
            let _ = s1.dispatch(&req("semanticUpdate", json!([{ "enabled": true }, true])));
        });
        s.spawn(move || {
            let _ = s2.dispatch(&req("semanticUpdate", json!([{ "enabled": true }, false])));
        });
        s.spawn(move || {
            let _ = s3.dispatch(&req("cancelSemanticUpdate", json!({})));
            let _ = s3.dispatch(&req(
                "searchScrapsSemantic",
                json!(["independent tokens", 5]),
            ));
        });
    });
    state.semantic_refresh.wait_idle();
    assert_eq!(state.semantic_cancel.active_count(), 0);

    let final_upd = state.dispatch(&req("semanticUpdate", json!([{ "enabled": true }, true])));
    assert!(
        final_upd.ok,
        "semanticUpdate after prior cancellation must start with a fresh token: {:?}",
        final_upd.error
    );
    assert_eq!(state.semantic_cancel.active_count(), 0);

    let _ = std::fs::remove_dir_all(root);
}
