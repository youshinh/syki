use super::super::*;
use super::{req, temp_env, FRESHNESS_CACHE_TEST_LOCK};

#[test]
fn search_scraps_and_semantic_index_dispatch() {
    let (root, state) = temp_env("search-sem");
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    std::fs::write(
        scrap_dir.join("2026-11-21.md"),
        "## [09:00] #rust\nSIMD mmap vector search\n",
    )
    .unwrap();
    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));

    let found = state.dispatch(&req("searchScraps", json!(["mmap", 10, ""])));
    assert!(found.ok);
    assert_eq!(found.result.unwrap().as_array().unwrap().len(), 1);

    let opts = state.dispatch(&req("scrapFilterOptions", json!({})));
    assert!(opts.ok);
    assert_eq!(opts.result.unwrap()["files"], 1);

    let upd = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, false, true]),
    ));
    assert!(upd.ok);
    let upd_val = upd.result.unwrap();
    assert_eq!(upd_val["state"], "ready");
    assert!(upd_val["embedded"].as_u64().unwrap() >= 1);

    let st = state.dispatch(&req(
        "semanticStatus",
        json!([{ "enabled": true, "model": { "baseUrl": "http://localhost:11434", "model": "bge-m3" } }]),
    ));
    assert!(st.ok);
    let st_val = st.result.unwrap();
    assert_eq!(st_val["enabled"], true);
    assert_eq!(st_val["model"], "bge-m3");
    assert_eq!(st_val["local"], true);
    assert_eq!(st_val["exists"], true);

    let sem_hits = state.dispatch(&req("searchScrapsSemantic", json!(["vector search", 5])));
    assert!(sem_hits.ok);
    let hits = sem_hits.result.unwrap();
    assert_eq!(hits["semantic"], true);

    let cloud_consent_status = state.dispatch(&req(
        "semanticStatus",
        json!([{
            "enabled": true,
            "model": { "baseUrl": "https://api.openai.com/v1", "model": "text-embedding-3-small" },
            "privacy": { "cloudConsent": { "api.openai.com": "2026-11-24" } }
        }]),
    ));
    assert!(cloud_consent_status.ok);
    assert_eq!(cloud_consent_status.result.unwrap()["consent_given"], true);
    let arr = hits["results"].as_array().unwrap();
    assert!(!arr.is_empty());
    assert!(arr[0]["matches"][0]["text"]
        .as_str()
        .unwrap()
        .contains("vector search"));

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn semantic_index_cache_reuses_invalidates_and_evicts_on_trim() {
    use std::sync::atomic::Ordering;

    let _freshness_guard = FRESHNESS_CACHE_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());

    let (root, state) = temp_env("sem-cache");
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    std::fs::write(
        scrap_dir.join("2026-11-21.md"),
        "## [09:00] #rust\nZero copy AVX2 semantic index\n",
    )
    .unwrap();
    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));

    // 1. Build index and verify first two searchScrapsSemantic calls open the mmap only once.
    let upd = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, false, true]),
    ));
    assert!(upd.ok);
    assert_eq!(state.semantic_index_loads.load(Ordering::SeqCst), 0);

    let hit1 = state.dispatch(&req("searchScrapsSemantic", json!(["AVX2 semantic", 5])));
    assert!(hit1.ok);
    assert_eq!(hit1.result.unwrap()["semantic"], true);
    assert_eq!(state.semantic_index_loads.load(Ordering::SeqCst), 1);

    let first_ptr = state
        .semantic_index
        .lock()
        .unwrap()
        .as_ref()
        .map(|c| Arc::as_ptr(&c.index) as usize)
        .expect("cache should be populated");

    let hit2 = state.dispatch(&req("searchScrapsSemantic", json!(["AVX2 semantic", 5])));
    assert!(hit2.ok);
    assert_eq!(hit2.result.unwrap()["semantic"], true);
    assert_eq!(
        state.semantic_index_loads.load(Ordering::SeqCst),
        1,
        "second search on unchanged index must reuse cached MmapVectorIndex"
    );
    let second_ptr = state
        .semantic_index
        .lock()
        .unwrap()
        .as_ref()
        .map(|c| Arc::as_ptr(&c.index) as usize)
        .expect("cache should still be populated");
    assert_eq!(first_ptr, second_ptr);

    // 2. semanticStatus reads from live cache without triggering a reload.
    let st = state.dispatch(&req("semanticStatus", json!([{ "enabled": true }])));
    assert!(st.ok);
    let st_val = st.result.unwrap();
    assert_eq!(st_val["exists"], true);
    assert_eq!(st_val["files"], 1);
    assert!(st_val["chunks"].as_u64().unwrap() >= 2);
    assert_eq!(state.semantic_index_loads.load(Ordering::SeqCst), 1);

    // 3. semanticUpdate clears cache before rebuild and succeeds with live cache; next search reloads.
    std::fs::write(
        scrap_dir.join("2026-11-22.md"),
        "## [10:00] #perf\nQuantum espresso machine calibration\n",
    )
    .unwrap();
    let upd2 = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, true, true]),
    ));
    assert!(upd2.ok);
    assert!(
        state.semantic_index.lock().unwrap().is_none(),
        "semanticUpdate must drop cached MmapVectorIndex"
    );

    let hit3 = state.dispatch(&req("searchScrapsSemantic", json!(["Quantum espresso", 5])));
    assert!(hit3.ok);
    let hit3_val = hit3.result.unwrap();
    assert_eq!(hit3_val["semantic"], true);
    assert!(hit3_val["results"][0]["matches"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Quantum espresso"));
    assert_eq!(state.semantic_index_loads.load(Ordering::SeqCst), 2);

    // 4. External generation swap invalidates cache and triggers reload on next search
    // without mutating the live memory-mapped chunks.jsonl in-place (which Windows forbids).
    let index_dir = state.env.data_dir.join("semindex");
    let active = resolve_active_index_info(&index_dir).expect("active generation");
    let prev_gen_dir = active.dir.clone();
    let ext_gen_id = "gen-external-refresh-test";
    let ext_gen_dir = index_dir.join(ext_gen_id);
    std::fs::create_dir_all(&ext_gen_dir).unwrap();
    std::fs::copy(&active.vectors_path, ext_gen_dir.join("vectors.bin")).unwrap();
    std::fs::copy(&active.manifest_path, ext_gen_dir.join("manifest.json")).unwrap();
    let mut raw_jsonl = std::fs::read_to_string(&active.chunks_path).unwrap();
    raw_jsonl = raw_jsonl.replace("Quantum espresso", "External refreshed espresso");
    std::fs::write(ext_gen_dir.join("chunks.jsonl"), raw_jsonl).unwrap();
    std::fs::write(
        index_dir.join("current.json"),
        format!("{{\"version\":1,\"generation\":\"{ext_gen_id}\"}}"),
    )
    .unwrap();

    let hit4 = state.dispatch(&req("searchScrapsSemantic", json!(["Quantum espresso", 5])));
    assert!(hit4.ok);
    let hit4_val = hit4.result.unwrap();
    assert_eq!(hit4_val["semantic"], true);
    assert!(hit4_val["results"][0]["matches"][0]["text"]
        .as_str()
        .unwrap()
        .contains("External refreshed espresso"));
    assert_eq!(
        state.semantic_index_loads.load(Ordering::SeqCst),
        3,
        "external generation swap must invalidate cache"
    );

    // 5. trimMemory evicts the cached MmapVectorIndex; superseded generation can be pruned cleanly and next search reloads.
    let trim = state.dispatch(&req("trimMemory", json!([])));
    assert!(trim.ok);
    assert!(
        state.semantic_index.lock().unwrap().is_none(),
        "trimMemory must evict cached MmapVectorIndex"
    );
    prune_all_semantic_index_generations(&state.env.data_dir);
    assert!(
        !prev_gen_dir.exists(),
        "evicted superseded generation directory must be pruned cleanly"
    );
    assert!(
        ext_gen_dir.exists(),
        "active generation directory must remain after prune"
    );

    let hit5 = state.dispatch(&req("searchScrapsSemantic", json!(["AVX2 semantic", 5])));
    assert!(hit5.ok);
    assert_eq!(state.semantic_index_loads.load(Ordering::SeqCst), 4);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn semantic_update_rpc_honors_incremental_and_rebuild_flags() {
    let (root, state) = temp_env("sem-incremental-rpc");
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    let file1 = scrap_dir.join("2026-11-21.md");
    let file2 = scrap_dir.join("2026-11-22.md");
    std::fs::write(&file1, "Rust zero-copy mmap\nSIMD cosine search\n").unwrap();
    std::fs::write(&file2, "Matcha latte notes\n").unwrap();
    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));

    // 1. Initial update with rebuild: false builds cold index (falls back to full rebuild).
    let upd1 = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, false, true]),
    ));
    assert!(upd1.ok);
    let v1 = upd1.result.unwrap();
    assert_eq!(v1["files"], 2);
    assert_eq!(v1["files_changed"], 2);
    assert_eq!(v1["files_removed"], 0);
    assert_eq!(v1["chunks"], 3);
    assert_eq!(v1["embedded"], 3);
    assert_eq!(v1["rebuilt"], true);
    assert_eq!(v1["state"], "ready");
    assert!(v1["seconds"].is_number());

    // Populate cache via search, then run no-op semanticUpdate (rebuild: false).
    let search1 = state.dispatch(&req("searchScrapsSemantic", json!(["SIMD cosine", 5])));
    assert!(search1.ok);
    assert!(state.semantic_index.lock().unwrap().is_some());

    let upd2 = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, false, true]),
    ));
    assert!(upd2.ok);
    assert!(
        state.semantic_index.lock().unwrap().is_none(),
        "semanticUpdate must keep cache invalidation intact"
    );
    let v2 = upd2.result.unwrap();
    assert_eq!(v2["files"], 2);
    assert_eq!(v2["files_changed"], 0);
    assert_eq!(v2["files_removed"], 0);
    assert_eq!(v2["chunks"], 3);
    assert_eq!(v2["embedded"], 0);
    assert_eq!(v2["rebuilt"], false);
    assert_eq!(v2["state"], "ready");

    // 2. Edit a single file and run incremental semanticUpdate (rebuild: false).
    std::fs::write(&file2, "Matcha latte updated recipe\nOat milk foam\n").unwrap();
    let upd3 = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, false, true]),
    ));
    assert!(upd3.ok);
    let v3 = upd3.result.unwrap();
    assert_eq!(v3["files"], 2);
    assert_eq!(v3["files_changed"], 1);
    assert_eq!(v3["files_removed"], 0);
    assert_eq!(v3["chunks"], 4);
    assert_eq!(v3["embedded"], 2);
    assert_eq!(v3["rebuilt"], false);
    assert_eq!(v3["state"], "ready");

    // 3. Delete a file and run incremental semanticUpdate (rebuild: false).
    std::fs::remove_file(&file2).unwrap();
    let upd4 = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, false, true]),
    ));
    assert!(upd4.ok);
    let v4 = upd4.result.unwrap();
    assert_eq!(v4["files"], 1);
    assert_eq!(v4["files_changed"], 0);
    assert_eq!(v4["files_removed"], 1);
    assert_eq!(v4["chunks"], 2);
    assert_eq!(v4["embedded"], 0);
    assert_eq!(v4["rebuilt"], false);

    // 4. Forced rebuild (rebuild: true) re-embeds all remaining files.
    let upd5 = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, true, true]),
    ));
    assert!(upd5.ok);
    let v5 = upd5.result.unwrap();
    assert_eq!(v5["files"], 1);
    assert_eq!(v5["files_changed"], 1);
    assert_eq!(v5["files_removed"], 0);
    assert_eq!(v5["chunks"], 2);
    assert_eq!(v5["embedded"], 2);
    assert_eq!(v5["rebuilt"], true);
    assert_eq!(v5["state"], "ready");

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn search_scraps_semantic_honors_roots_filters_merging_fallback_and_cache_bounds() {
    use std::sync::atomic::Ordering;

    let (root, state) = temp_env("sem-roots-filter");
    let scrap_dir = root.join("scraps");
    let ws_dir = root.join("workspace");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    std::fs::create_dir_all(&ws_dir).unwrap();

    std::fs::write(
        scrap_dir.join("2026-12-10.md"),
        "## [09:00] #daily\nRust distributed storage consensus protocol\n",
    )
    .unwrap();
    std::fs::write(
        scrap_dir.join("2026-11-01.md"),
        "## [09:00] #daily\nOld November storage consensus notes\n",
    )
    .unwrap();
    std::fs::write(
        ws_dir.join("2026-12-09.md"),
        "# Design #project\nRust distributed storage consensus architecture\n",
    )
    .unwrap();
    std::fs::write(
        ws_dir.join("notes.txt"),
        "#txt_only\nPlaintext keyword fallback entry\n",
    )
    .unwrap();

    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));

    // 1. Folder scope cold query falls back cleanly while triggering background index build;
    // once background refresh completes, subsequent query uses semindex/roots/<hash>/.
    let ws_cold = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["storage consensus", 10, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(ws_cold.ok);
    state.semantic_refresh.wait_idle();

    let ws_only = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["storage consensus", 10, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(ws_only.ok);
    let ws_val = ws_only.result.unwrap();
    assert_eq!(ws_val["semantic"], true);
    let ws_results = ws_val["results"].as_array().unwrap();
    assert!(!ws_results.is_empty());
    assert!(ws_results
        .iter()
        .all(|r| r["fileName"].as_str() == Some("2026-12-09.md")));
    let ws_idx_dir = root_index_dir(&state.env.data_dir, &scrap_dir, &ws_dir);
    assert!(ws_idx_dir.starts_with(state.env.data_dir.join("semindex").join("roots")));
    assert!(ws_idx_dir.join("current.json").exists());
    let ws_active = resolve_active_index_info(&ws_idx_dir).expect("active ws generation");
    assert!(ws_active.generation.is_some());
    assert!(ws_active.vectors_path.exists());

    // Repeat search on unchanged workspace folder reuses cached mmap (zero extra loads).
    let loads_after_first = state.semantic_index_loads.load(Ordering::SeqCst);
    let ws_repeat = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["storage consensus", 10, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(ws_repeat.ok);
    assert_eq!(
        state.semantic_index_loads.load(Ordering::SeqCst),
        loads_after_first
    );

    // 2. Scraps scope (empty/omitted roots) returns only scrap_dir files.
    let scraps_cold = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["storage consensus", 10, null]),
    ));
    assert!(scraps_cold.ok);
    state.semantic_refresh.wait_idle();
    let scraps_only = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["storage consensus", 10, null]),
    ));
    assert!(scraps_only.ok);
    let scraps_results = scraps_only.result.unwrap()["results"]
        .as_array()
        .unwrap()
        .clone();
    assert!(!scraps_results.is_empty());
    assert!(scraps_results.iter().all(|r| {
        matches!(
            r["fileName"].as_str(),
            Some("2026-12-10.md") | Some("2026-11-01.md")
        )
    }));

    // 3. All scope ([ws_dir, ""]) merges both roots ranked by similarity score.
    let all_res = state.dispatch(&req(
        "searchScrapsSemantic",
        json!([
            "storage consensus",
            10,
            null,
            [ws_dir.to_string_lossy(), ""]
        ]),
    ));
    assert!(all_res.ok);
    let all_arr = all_res.result.unwrap()["results"]
        .as_array()
        .unwrap()
        .clone();
    let all_names: std::collections::HashSet<&str> = all_arr
        .iter()
        .filter_map(|r| r["fileName"].as_str())
        .collect();
    assert!(all_names.contains("2026-12-09.md"));
    assert!(all_names.contains("2026-12-10.md"));
    for pair in all_arr.windows(2) {
        let s0 = pair[0]["matches"][0]["score"].as_f64().unwrap_or(0.0);
        let s1 = pair[1]["matches"][0]["score"].as_f64().unwrap_or(0.0);
        assert!(s0 >= s1, "merged hits must be sorted by score descending");
    }

    // 4. Tag + date filter excludes non-matching files before applying limit.
    let filtered_res = state.dispatch(&req(
        "searchScrapsSemantic",
        json!([
            "storage consensus",
            10,
            { "tags": ["project"], "from": "2026-12-01", "to": "2026-12-31" },
            [ws_dir.to_string_lossy(), ""]
        ]),
    ));
    assert!(filtered_res.ok);
    let filtered_arr = filtered_res.result.unwrap()["results"]
        .as_array()
        .unwrap()
        .clone();
    assert!(!filtered_arr.is_empty());
    assert!(filtered_arr
        .iter()
        .all(|r| r["fileName"].as_str() == Some("2026-12-09.md")));

    // 5. Active filter matching zero files returns empty results with semantic=true (no unfiltered fallback).
    let zero_res = state.dispatch(&req(
        "searchScrapsSemantic",
        json!([
            "storage consensus",
            10,
            { "tags": ["no_such_tag"] },
            [ws_dir.to_string_lossy(), ""]
        ]),
    ));
    assert!(zero_res.ok);
    let zero_val = zero_res.result.unwrap();
    assert_eq!(zero_val["semantic"], true);
    assert!(zero_val["results"].as_array().unwrap().is_empty());

    // 6. Keyword fallback honors resolved roots and filter (matches .txt file in workspace).
    let fallback_res = state.dispatch(&req(
        "searchScrapsSemantic",
        json!([
            "Plaintext",
            10,
            { "tags": ["txt_only"] },
            [ws_dir.to_string_lossy()]
        ]),
    ));
    assert!(fallback_res.ok);
    let fallback_val = fallback_res.result.unwrap();
    assert_eq!(fallback_val["semantic"], false);
    let fallback_arr = fallback_val["results"].as_array().unwrap();
    assert_eq!(fallback_arr.len(), 1);
    assert_eq!(fallback_arr[0]["fileName"], "notes.txt");

    // 7. Editing a workspace file via saveFile invalidates freshness cache; query serves
    // immediately from existing index while background refresh updates incrementally.
    let save_ws = state.dispatch(&req(
        "saveFile",
        json!([
            ws_dir.join("2026-12-09.md").to_string_lossy(),
            "# Design #project\nQuantum lattice encryption handbook\n",
            "UTF-8"
        ]),
    ));
    assert!(save_ws.ok);
    let trigger_ws = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["Quantum lattice", 5, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(trigger_ws.ok);
    state.semantic_refresh.wait_idle();
    let updated_ws = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["Quantum lattice", 5, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(updated_ws.ok);
    let updated_arr = updated_ws.result.unwrap()["results"]
        .as_array()
        .unwrap()
        .clone();
    assert!(!updated_arr.is_empty());
    assert!(updated_arr[0]["matches"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Quantum lattice"));

    // 8. Bounded cache eviction caps simultaneously cached root indexes.
    for i in 0..(MAX_CACHED_SEMANTIC_INDEXES + 3) {
        let extra_root = root.join(format!("extra_ws_{i}"));
        std::fs::create_dir_all(&extra_root).unwrap();
        std::fs::write(
            extra_root.join("note.md"),
            format!("Workspace number {i} semantic note\n"),
        )
        .unwrap();
        let trigger = state.dispatch(&req(
            "searchScrapsSemantic",
            json!([
                format!("Workspace number {i}"),
                5,
                null,
                [extra_root.to_string_lossy()]
            ]),
        ));
        assert!(trigger.ok);
        state.semantic_refresh.wait_idle();
        let resp = state.dispatch(&req(
            "searchScrapsSemantic",
            json!([
                format!("Workspace number {i}"),
                5,
                null,
                [extra_root.to_string_lossy()]
            ]),
        ));
        assert!(resp.ok);
        assert!(
            state.semantic_index.lock().unwrap().len() <= MAX_CACHED_SEMANTIC_INDEXES,
            "cached semantic index count must stay bounded"
        );
    }

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn search_scraps_semantic_uses_single_pass_scan_ttl_cache_and_save_invalidation() {
    use std::sync::atomic::Ordering;
    let _freshness_guard = FRESHNESS_CACHE_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());

    let (root, state) = temp_env("sem-ttl-single-pass");
    let scrap_dir = root.join("scraps");
    let ws_dir = root.join("workspace");
    let docs_dir = ws_dir.join("docs");
    let target_dir = ws_dir.join("target").join("debug");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    std::fs::create_dir_all(&docs_dir).unwrap();
    std::fs::create_dir_all(&target_dir).unwrap();

    let note_path = docs_dir.join("guide.md");
    std::fs::write(
        &note_path,
        "# Architecture\nPruned semantic index single pass alpha\n",
    )
    .unwrap();
    // Should be ignored during pruned scan.
    std::fs::write(
        target_dir.join("generated.md"),
        "Pruned semantic index generated target artifact\n",
    )
    .unwrap();

    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));

    let idx_dir = root_index_dir(&state.env.data_dir, &scrap_dir, &ws_dir);
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir),
        0
    );

    // 1. Cold/stale non-default root falls back cleanly and triggers ONE background walk.
    let cold_trigger = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["single pass alpha", 10, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(cold_trigger.ok);
    state.semantic_refresh.wait_idle();

    let cold = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["single pass alpha", 10, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(cold.ok);
    let cold_results = cold.result.unwrap()["results"].as_array().unwrap().clone();
    assert_eq!(cold_results.len(), 2);
    assert!(cold_results
        .iter()
        .all(|r| r["fileName"].as_str() == Some("guide.md")));
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir),
        1,
        "stale non-default root must perform only one pruned directory walk"
    );
    let loads_after_cold = state.semantic_index_loads.load(Ordering::SeqCst);
    assert_eq!(loads_after_cold, 1);

    // 2. Repeated semantic queries within 3 seconds reuse cached freshness state (0 extra walks, 0 extra mmap loads).
    for _ in 0..3 {
        let warm = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["single pass alpha", 10, null, [ws_dir.to_string_lossy()]]),
        ));
        assert!(warm.ok);
    }
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir),
        1,
        "warm repeat queries within TTL must perform zero recursive directory walks"
    );
    assert_eq!(
        state.semantic_index_loads.load(Ordering::SeqCst),
        loads_after_cold
    );

    // 3. In-app saveFile immediately invalidates the freshness cache; next query triggers 1
    // coalesced background walk while serving immediately, and subsequent query sees the edit.
    let save_resp = state.dispatch(&req(
        "saveFile",
        json!([
            note_path.to_string_lossy(),
            "# Architecture\nFreshly saved nebula photon token\n",
            "UTF-8"
        ]),
    ));
    assert!(save_resp.ok);

    let trigger_save = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["nebula photon", 5, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(trigger_save.ok);
    state.semantic_refresh.wait_idle();

    let after_save = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["nebula photon", 5, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(after_save.ok);
    let after_save_results = after_save.result.unwrap()["results"]
        .as_array()
        .unwrap()
        .clone();
    assert!(!after_save_results.is_empty());
    assert!(after_save_results[0]["matches"][0]["text"]
        .as_str()
        .unwrap()
        .contains("nebula photon"));
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir),
        2,
        "stale update after saveFile must perform exactly one pruned directory walk"
    );

    // 4. saveFileCheckedAsync also invalidates the freshness cache immediately.
    let save_checked = state.dispatch(&req(
        "saveFileCheckedAsync",
        json!([
            note_path.to_string_lossy(),
            "# Architecture\nChecked async pulsar quasar token\n",
            "UTF-8",
            ""
        ]),
    ));
    assert!(save_checked.ok);
    let trigger_checked = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["pulsar quasar", 5, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(trigger_checked.ok);
    state.semantic_refresh.wait_idle();
    let after_checked = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["pulsar quasar", 5, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(after_checked.ok);
    assert!(
        after_checked.result.unwrap()["results"][0]["matches"][0]["text"]
            .as_str()
            .unwrap()
            .contains("pulsar quasar")
    );
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir),
        3
    );

    // 5. createNoteInFolder invalidates the freshness cache immediately.
    let created = state.dispatch(&req(
        "createNoteInFolder",
        json!([
            "# New Note\nCreated orbital telescope note\n",
            "UTF-8",
            "orbital.md",
            docs_dir.to_string_lossy()
        ]),
    ));
    assert!(created.ok);
    let trigger_create = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["orbital telescope", 5, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(trigger_create.ok);
    state.semantic_refresh.wait_idle();
    let after_create = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["orbital telescope", 5, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(after_create.ok);
    assert!(
        after_create.result.unwrap()["results"][0]["matches"][0]["text"]
            .as_str()
            .unwrap()
            .contains("orbital telescope")
    );
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir),
        4
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn default_root_search_reflects_edits_adds_deletes_without_manual_rebuild_and_honors_ttl() {
    let _freshness_guard = FRESHNESS_CACHE_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let (root, state) = temp_env("sem-default-root-sync");
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    let note_a = scrap_dir.join("2026-12-10.md");
    std::fs::write(&note_a, "# Daily\nOriginal obsidian volcano note\n").unwrap();

    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));
    let idx_dir = state.env.data_dir.join("semindex");

    // 1. Initial search on default root triggers background index build with 1 walk.
    let cold_trigger = state.dispatch(&req("searchScrapsSemantic", json!(["obsidian volcano", 5])));
    assert!(cold_trigger.ok);
    state.semantic_refresh.wait_idle();
    let initial = state.dispatch(&req("searchScrapsSemantic", json!(["obsidian volcano", 5])));
    assert!(initial.ok);
    let init_val = initial.result.unwrap();
    assert_eq!(init_val["semantic"], true);
    assert!(init_val["results"][0]["matches"][0]["text"]
        .as_str()
        .unwrap()
        .contains("obsidian volcano"));
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir),
        1
    );

    // 2. Repeated searches within 3s TTL perform zero extra directory walks.
    for _ in 0..3 {
        let warm = state.dispatch(&req("searchScrapsSemantic", json!(["obsidian volcano", 5])));
        assert!(warm.ok);
    }
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir),
        1,
        "repeated default-root queries within TTL must perform 0 extra directory walks"
    );

    // 3. Editing default-folder note via saveFile schedules coalesced background refresh
    // and reflects on subsequent searchScrapsSemantic after refresh completes.
    let save = state.dispatch(&req(
        "saveFile",
        json!([
            note_a.to_string_lossy(),
            "# Daily\nUpdated emerald aurora telescope note\n",
            "UTF-8"
        ]),
    ));
    assert!(save.ok);
    let trigger_edit = state.dispatch(&req("searchScrapsSemantic", json!(["emerald aurora", 5])));
    assert!(trigger_edit.ok);
    state.semantic_refresh.wait_idle();
    let after_edit = state.dispatch(&req("searchScrapsSemantic", json!(["emerald aurora", 5])));
    assert!(after_edit.ok);
    let edit_val = after_edit.result.unwrap();
    assert_eq!(edit_val["semantic"], true);
    assert!(edit_val["results"][0]["matches"][0]["text"]
        .as_str()
        .unwrap()
        .contains("emerald aurora"));
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir),
        2
    );

    // 4. Adding a new .md note in default folder reflects without calling semanticUpdate.
    let note_b = scrap_dir.join("2026-12-11.md");
    let created = state.dispatch(&req(
        "createNoteInFolder",
        json!([
            "# Second\nAdded sapphire glacier expedition\n",
            "UTF-8",
            "2026-12-11.md",
            scrap_dir.to_string_lossy()
        ]),
    ));
    assert!(created.ok);
    assert!(note_b.exists());
    let trigger_add = state.dispatch(&req("searchScrapsSemantic", json!(["sapphire glacier", 5])));
    assert!(trigger_add.ok);
    state.semantic_refresh.wait_idle();
    let after_add = state.dispatch(&req("searchScrapsSemantic", json!(["sapphire glacier", 5])));
    assert!(after_add.ok);
    assert!(
        after_add.result.unwrap()["results"][0]["matches"][0]["text"]
            .as_str()
            .unwrap()
            .contains("sapphire glacier")
    );

    // 5. Deleting a .md note from default folder removes it from search results.
    std::fs::remove_file(&note_b).unwrap();
    invalidate_semantic_freshness_cache(&scrap_dir);
    let trigger_delete =
        state.dispatch(&req("searchScrapsSemantic", json!(["sapphire glacier", 5])));
    assert!(trigger_delete.ok);
    state.semantic_refresh.wait_idle();
    let after_delete = state.dispatch(&req("searchScrapsSemantic", json!(["sapphire glacier", 5])));
    assert!(after_delete.ok);
    let del_results = after_delete.result.unwrap()["results"]
        .as_array()
        .unwrap()
        .clone();
    assert!(del_results
        .iter()
        .all(|r| r["fileName"].as_str() != Some("2026-12-11.md")));

    // 6. Deleting the last note clears current.json atomically and semanticStatus reports empty.
    std::fs::remove_file(&note_a).unwrap();
    invalidate_semantic_freshness_cache(&scrap_dir);
    let trigger_empty = state.dispatch(&req("searchScrapsSemantic", json!(["emerald aurora", 5])));
    assert!(trigger_empty.ok);
    state.semantic_refresh.wait_idle();
    let after_empty = state.dispatch(&req("searchScrapsSemantic", json!(["emerald aurora", 5])));
    assert!(after_empty.ok);
    let status = state.dispatch(&req("semanticStatus", json!([{ "enabled": true }])));
    assert!(status.ok);
    assert_eq!(status.result.unwrap()["state"], "empty");

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn stale_non_default_root_search_returns_immediately_and_coalesces_background_refresh() {
    let _freshness_guard = FRESHNESS_CACHE_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let (root, state) = temp_env("sem-async-coalesce");
    let scrap_dir = root.join("scraps");
    let ws_dir = root.join("workspace");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    std::fs::create_dir_all(&ws_dir).unwrap();
    let note_path = ws_dir.join("note.md");
    std::fs::write(&note_path, "# Initial\nLegacy baseline comet\n").unwrap();

    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));
    let idx_dir = root_index_dir(&state.env.data_dir, &scrap_dir, &ws_dir);

    // Seed the non-default root index first.
    syki_core::semindex::update_local_semantic_index_with_progress(
        &ws_dir,
        &idx_dir,
        true,
        None,
        |_, _, _, _| {},
    )
    .unwrap();

    // Edit the note and invalidate freshness so the index is stale.
    let save = state.dispatch(&req(
        "saveFile",
        json!([
            note_path.to_string_lossy(),
            "# Updated\nFresh supernova pulsar beacon\n",
            "UTF-8"
        ]),
    ));
    assert!(save.ok);

    // Burst of 5 rapid queries on the stale root must return immediately from the existing
    // index and coalesce background refreshes without redundant walks.
    for _ in 0..5 {
        let resp = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["baseline comet", 5, null, [ws_dir.to_string_lossy()]]),
        ));
        assert!(resp.ok);
        assert_eq!(resp.result.unwrap()["semantic"], true);
    }

    state.semantic_refresh.wait_idle();
    let scan_count = syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir);
    assert!(
        scan_count <= 2,
        "5 rapid stale queries must coalesce into at most 1-2 background scans (got {scan_count})"
    );

    // Subsequent query sees the refreshed content from the new generation.
    let fresh = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["supernova pulsar", 5, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(fresh.ok);
    let fresh_val = fresh.result.unwrap();
    assert_eq!(fresh_val["semantic"], true);
    assert!(fresh_val["results"][0]["matches"][0]["text"]
        .as_str()
        .unwrap()
        .contains("supernova pulsar"));

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn startup_sweeps_orphaned_semindex_generations() {
    let root = std::env::temp_dir().join(format!(
        "syki-win-startup-prune-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let data_dir = root.join("data");
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&scrap_dir).unwrap();
    std::fs::write(scrap_dir.join("note.md"), "Startup prune active note\n").unwrap();

    let idx_dir = data_dir.join("semindex");
    syki_core::semindex::update_local_semantic_index_with_progress(
        &scrap_dir,
        &idx_dir,
        true,
        None,
        |_, _, _, _| {},
    )
    .unwrap();
    let active = resolve_active_index_info(&idx_dir).expect("active generation");
    let orphan = idx_dir.join("gen-00000000000000000000000000000001-42-1");
    std::fs::create_dir_all(&orphan).unwrap();
    std::fs::write(orphan.join("vectors.bin"), b"stale").unwrap();

    let env = RuntimeEnv {
        data_dir: data_dir.clone(),
        instance_id: "startup-prune-test".to_string(),
    };
    let _state = CoreState::new(env, None);

    assert!(
        !orphan.exists(),
        "startup sweep must remove orphaned gen-* dir"
    );
    assert!(
        active.dir.exists(),
        "startup sweep must keep active gen-* dir"
    );

    let _ = std::fs::remove_dir_all(root);
}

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
