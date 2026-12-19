use super::*;

#[test]
fn save_file_checked_detects_conflict_and_preserves_disk() {
    let (root, state) = temp_env("conflict");
    let note = root.join("note.md");
    let save1 = state.dispatch(&req(
        "saveFile",
        json!([note.to_string_lossy(), "v1\n", "UTF-8"]),
    ));
    assert!(save1.ok);
    let sig1 = save1.result.unwrap()["sig"].as_str().unwrap().to_string();

    std::fs::write(&note, "external v2\n").expect("external edit");
    let conflict = state.dispatch(&req(
        "saveFileCheckedAsync",
        json!([note.to_string_lossy(), "stale\n", "UTF-8", sig1]),
    ));
    assert!(conflict.ok);
    let res = conflict.result.unwrap();
    assert_eq!(res["conflict"], true);
    assert_eq!(std::fs::read_to_string(&note).unwrap(), "external v2\n");

    let sig2 = res["sig"].as_str().unwrap().to_string();
    let ok_save = state.dispatch(&req(
        "saveFileChecked",
        json!([note.to_string_lossy(), "merged v3\n", "UTF-8", sig2]),
    ));
    assert!(ok_save.ok);
    assert_eq!(ok_save.result.unwrap()["conflict"], false);
    assert_eq!(std::fs::read_to_string(&note).unwrap(), "merged v3\n");

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn scan_create_and_resolve_dropped_file() {
    let (root, state) = temp_env("scan");
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::write(root.join(".git/ignored.md"), "ignore").unwrap();

    let created1 = state.dispatch(&req(
        "createNoteInFolder",
        json!(["# Hello\nBody", "UTF-8", "daily.md", root.to_string_lossy()]),
    ));
    assert!(created1.ok);
    let created2 = state.dispatch(&req(
        "createNoteInFolder",
        json!(["# Hello 2", "UTF-8", "daily.md", root.to_string_lossy()]),
    ));
    assert!(created2.ok);
    assert_ne!(
        created1.result.as_ref().unwrap()["path"],
        created2.result.as_ref().unwrap()["path"]
    );

    let scanned = state.dispatch(&req("scanFolderFiles", json!([root.to_string_lossy()])));
    assert!(scanned.ok);
    let arr = scanned.result.unwrap().as_array().unwrap().clone();
    assert_eq!(arr.len(), 2);

    let size = std::fs::metadata(root.join("daily.md")).unwrap().len();
    let resolved = state.dispatch(&req(
        "resolveDroppedFile",
        json!(["daily.md", size, 0, root.to_string_lossy()]),
    ));
    assert!(resolved.ok);
    assert!(resolved
        .result
        .unwrap()
        .as_str()
        .unwrap()
        .ends_with("daily.md"));

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn watch_active_file_emits_file_changed_event() {
    let (root, state) = temp_env("watch");
    let note = root.join("watched.md");
    std::fs::write(&note, "initial\n").unwrap();

    let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
    state.set_event_sender(Arc::new(move |ev| {
        let _ = tx.send(ev);
    }));

    let w = state.dispatch(&req("watchActiveFile", json!([note.to_string_lossy()])));
    assert!(w.ok);

    std::thread::sleep(Duration::from_millis(120));
    std::fs::write(&note, "updated\n").unwrap();

    let ev = rx
        .recv_timeout(Duration::from_secs(3))
        .expect("file:changed event");
    assert_eq!(ev.topic, "file:changed");
    assert_eq!(ev.payload["content"], "updated\n");

    let uw = state.dispatch(&req("unwatchActiveFile", json!({})));
    assert!(uw.ok);
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn open_external_rejects_unsafe_schemes_and_unknown_methods_report_status() {
    let (root, state) = temp_env("ext");
    let bad = state.dispatch(&req("openExternal", json!(["file:///C:/Windows/win.ini"])));
    assert!(!bad.ok);
    let unimpl = state.dispatch(&req("someUnknownMethodForTest", json!([])));
    assert!(!unimpl.ok);
    assert!(unimpl.error.unwrap().starts_with("not_implemented_yet:"));
    for removed in ["stopGhostServer", "stopDecisionServer", "ptyLaunchElevated"] {
        let resp = state.dispatch(&req(removed, json!([])));
        assert!(!resp.ok, "{removed} should not be dispatched");
        assert!(
            resp.error
                .as_deref()
                .unwrap_or_default()
                .starts_with("not_implemented_yet:"),
            "{removed} should return not_implemented_yet, got {:?}",
            resp.error
        );
    }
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
fn open_and_reveal_path_rpc_rejects_unc_device_and_executable_targets() {
    let (root, state) = temp_env("anchor-path-validation");

    for target in [
        r"\\127.0.0.1\share\marker.txt",
        "//127.0.0.1/share/marker.txt",
        r"\\?\C:\Windows\win.ini",
        r"C:\Windows\System32\notepad.exe",
        "./marker.cmd",
        "script.bat.",
        r"C:\notes\doc.txt:stream",
    ] {
        let res = state.dispatch(&req("openPath", json!([target, root.to_string_lossy()])));
        assert!(!res.ok, "openPath must reject {target}");
    }

    for target in [
        "./inert-marker.chm",
        "./inert-marker.msix",
        "./inert-marker.diagcab",
        "./inert-marker.settingcontent-ms",
        "./inert-marker.search-ms",
        "./inert-marker.library-ms",
        "./inert-marker.sct",
    ] {
        let res = state.dispatch(&req("openPath", json!([target, root.to_string_lossy()])));
        assert!(!res.ok, "openPath must reject {target}");
        assert!(
            res.error
                .as_deref()
                .is_some_and(|e| e.contains("refused to open executable or script")),
            "openPath must reject {target} with executable/script error, got: {:?}",
            res.error
        );
    }

    for target in [
        r"\\127.0.0.1\share\marker.txt",
        "//127.0.0.1/share/marker.txt",
        r"\\.\pipe\test",
    ] {
        let res = state.dispatch(&req("revealPath", json!([target, root.to_string_lossy()])));
        assert!(!res.ok, "revealPath must reject {target}");
    }

    // UNC noteDir combined with relative path must also be rejected
    let unc_base = state.dispatch(&req("openPath", json!(["./note.md", r"\\127.0.0.1\share"])));
    assert!(!unc_base.ok);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn read_file_by_path_rpc_rejects_unc_device_and_ads_paths() {
    let (root, state) = temp_env("read-file-by-path-validation");

    for target in [
        r"\\host\share\doc.md",
        "//host/share/doc.md",
        r"/\host/share/doc.md",
        r"\/host/share/doc.md",
        r"\\?\C:\doc.md",
        r"\\.\pipe\test",
        r"\??\C:\doc.md",
        r"C:\doc.md:stream",
        "C:\\notes\\doc\0.md",
    ] {
        let res = state.dispatch(&req("readFileByPath", json!([target])));
        assert!(!res.ok, "readFileByPath must reject {target}");
    }

    // Valid local file still succeeds
    let local_note = root.join("local.md");
    std::fs::write(&local_note, "# Local Note\n").expect("write local note");
    let ok_res = state.dispatch(&req(
        "readFileByPath",
        json!([local_note.to_string_lossy()]),
    ));
    assert!(
        ok_res.ok,
        "readFileByPath must allow valid local file: {:?}",
        ok_res.error
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn check_files_disk_sig_computes_sigs_isolates_errors_and_caches_by_stamp() {
    let (root, state) = temp_env("check-files-disk-sig");
    let notes_dir = root.join("notes");
    std::fs::create_dir_all(&notes_dir).expect("mkdir notes");

    let utf8_path = notes_dir.join("utf8.md");
    let crlf_path = notes_dir.join("crlf.md");
    let sjis_path = notes_dir.join("sjis.md");
    let missing_path = notes_dir.join("missing.md");

    let utf8_text = "# Hello\nWorld 日本語\n";
    let crlf_text = "line1\r\nline2\r\n";
    let sjis_text = "Shift_JIS メモ\n二行目";

    std::fs::write(&utf8_path, utf8_text.as_bytes()).expect("write utf8");
    std::fs::write(&crlf_path, crlf_text.as_bytes()).expect("write crlf");
    NoteFileStore::write_atomic_no_sig(&sjis_path, sjis_text, "Shift_JIS").expect("write sjis");

    let batch = vec![
        utf8_path.to_string_lossy().to_string(),
        crlf_path.to_string_lossy().to_string(),
        sjis_path.to_string_lossy().to_string(),
        missing_path.to_string_lossy().to_string(),
        r"\\host\share\evil.md".to_string(),
        String::new(),
    ];

    let active_dir_before = state
        .active_note_dir
        .lock()
        .expect("active_note_dir mutex")
        .clone();

    let res1 = state.dispatch(&req("checkFilesDiskSig", json!([&batch])));
    assert!(res1.ok, "batch RPC must succeed: {:?}", res1.error);
    let items1 = res1
        .result
        .as_ref()
        .and_then(Value::as_array)
        .expect("result array");
    assert_eq!(items1.len(), 6);

    assert_eq!(items1[0]["ok"], json!(true));
    assert_eq!(items1[0]["sig"], json!(cyrb53_utf16_sig(utf8_text)));
    assert!(items1[0].get("content").is_none());

    assert_eq!(items1[1]["ok"], json!(true));
    assert_eq!(items1[1]["sig"], json!(cyrb53_utf16_sig(crlf_text)));
    assert!(items1[1].get("content").is_none());

    assert_eq!(items1[2]["ok"], json!(true));
    assert_eq!(items1[2]["sig"], json!(cyrb53_utf16_sig(sjis_text)));

    assert_eq!(items1[3]["ok"], json!(false));
    assert_eq!(items1[4]["ok"], json!(false));
    assert_eq!(items1[5]["ok"], json!(false));

    // Background disk verification must not mutate active_note_dir.
    let active_dir_after = state
        .active_note_dir
        .lock()
        .expect("active_note_dir mutex")
        .clone();
    assert_eq!(active_dir_before, active_dir_after);

    // Exactly 3 valid files were read on the first call.
    assert_eq!(
        state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        3
    );

    // Second call with unchanged files hits FileStamp cache (0 additional reads).
    let res2 = state.dispatch(&req("checkFilesDiskSig", json!([&batch])));
    assert!(res2.ok);
    let items2 = res2
        .result
        .as_ref()
        .and_then(Value::as_array)
        .expect("result array");
    assert_eq!(items2[0]["sig"], json!(cyrb53_utf16_sig(utf8_text)));
    assert_eq!(items2[1]["sig"], json!(cyrb53_utf16_sig(crlf_text)));
    assert_eq!(items2[2]["sig"], json!(cyrb53_utf16_sig(sjis_text)));
    assert_eq!(
        state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        3,
        "unchanged files must hit FileStamp cache without re-reading"
    );

    // Modify one file (changing length so FileStamp always changes) -> only that file re-reads.
    let updated_utf8 = "# Hello\nWorld 日本語 — modified!\n";
    std::fs::write(&utf8_path, updated_utf8.as_bytes()).expect("rewrite utf8");
    let res3 = state.dispatch(&req("checkFilesDiskSig", json!([&batch])));
    assert!(res3.ok);
    let items3 = res3
        .result
        .as_ref()
        .and_then(Value::as_array)
        .expect("result array");
    assert_eq!(items3[0]["sig"], json!(cyrb53_utf16_sig(updated_utf8)));
    assert_eq!(items3[1]["sig"], json!(cyrb53_utf16_sig(crlf_text)));
    assert_eq!(items3[2]["sig"], json!(cyrb53_utf16_sig(sjis_text)));
    assert_eq!(
        state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        4,
        "only the modified file should trigger a re-read"
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn check_files_disk_sig_caps_batch_and_bounds_cache() {
    let (root, state) = temp_env("check-files-disk-sig-bounds");
    let notes_dir = root.join("notes");
    std::fs::create_dir_all(&notes_dir).expect("mkdir notes");

    let mut all_paths = Vec::with_capacity(140);
    for i in 0..140 {
        let p = notes_dir.join(format!("note_{i:03}.md"));
        std::fs::write(&p, format!("note body {i}\n")).expect("write note");
        all_paths.push(p.to_string_lossy().to_string());
    }

    // Single batch with >30 paths is capped at 30.
    let res_over = state.dispatch(&req("checkFilesDiskSig", json!([&all_paths[..35]])));
    assert!(res_over.ok);
    let items_over = res_over
        .result
        .as_ref()
        .and_then(Value::as_array)
        .expect("result array");
    assert_eq!(items_over.len(), MAX_CHECK_FILES_DISK_SIG_BATCH);

    // Checking all 140 files across batches keeps cache bounded at MAX_CACHED_DISK_SIGS (128).
    for chunk in all_paths.chunks(MAX_CHECK_FILES_DISK_SIG_BATCH) {
        let res = state.dispatch(&req("checkFilesDiskSig", json!([chunk])));
        assert!(res.ok);
    }
    let cache_len = state
        .disk_sig_cache
        .lock()
        .expect("disk_sig_cache mutex")
        .len();
    assert_eq!(cache_len, MAX_CACHED_DISK_SIGS);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn scan_folder_entries_matches_read_note_and_is_faster_on_large_files() {
    let (root, _) = temp_env("scan-folder-large");
    let scan_dir = root.join("notes");
    std::fs::create_dir_all(&scan_dir).expect("mkdir notes");

    // Create 20 large (~1 MB) notes across UTF-8, Shift_JIS, and UTF-16LE.
    let filler_line = "lorem ipsum dolor sit amet consectetur adipiscing elit 0123456789\n";
    let filler = filler_line.repeat(16_000); // ~1 MB
    let mut paths = Vec::new();
    for i in 0..20 {
        let file_path = scan_dir.join(format!("note_{i:02}.md"));
        match i % 3 {
            0 => {
                let content = format!("\n  # Large UTF-8 Note {i} 日本語見出し  \n{filler}");
                std::fs::write(&file_path, content.as_bytes()).expect("write utf8");
            }
            1 => {
                let content = format!("\r\n  Shift_JIS Large Note {i} 見出し\r\n{filler}");
                NoteFileStore::write_atomic_no_sig(&file_path, &content, "Shift_JIS")
                    .expect("write sjis");
            }
            _ => {
                let content = format!("\n  UTF-16LE Large Note {i} 見出し\n{filler}");
                let mut raw = vec![0xFF, 0xFE];
                for u in content.encode_utf16() {
                    raw.extend_from_slice(&u.to_le_bytes());
                }
                std::fs::write(&file_path, raw).expect("write utf16le");
            }
        }
        paths.push(file_path);
    }

    // Baseline: full-file NoteFileStore::read_note + snippet extraction
    let baseline_start = std::time::Instant::now();
    let mut expected_snippets = Vec::with_capacity(paths.len());
    for p in &paths {
        let loaded = NoteFileStore::read_note(p).expect("read_note baseline");
        let snippet: String = loaded
            .content
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("")
            .chars()
            .take(120)
            .collect();
        expected_snippets.push(snippet);
    }
    let baseline_elapsed = baseline_start.elapsed();

    // Bounded prefix scan via scan_folder_entries
    let scan_start = std::time::Instant::now();
    let entries = scan_folder_entries(&scan_dir);
    let scan_elapsed = scan_start.elapsed();

    assert_eq!(entries.len(), paths.len());
    for (entry, expected) in entries.iter().zip(expected_snippets.iter()) {
        assert_eq!(&entry.snippet, expected);
    }
    assert!(
        scan_elapsed < baseline_elapsed,
        "expected bounded prefix scan ({scan_elapsed:?}) to be faster than full read_note ({baseline_elapsed:?})"
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn classify_storage_error_tags_io_variants() {
    let perm = StorageError::Io(std::io::Error::new(
        std::io::ErrorKind::PermissionDenied,
        "access denied",
    ));
    assert_eq!(classify_storage_error(&perm), "permission_denied");
    assert!(format_save_error("saveFile failed", &perm)
        .starts_with("[permission_denied] saveFile failed:"));

    let not_found = StorageError::Io(std::io::Error::new(
        std::io::ErrorKind::NotFound,
        "missing dir",
    ));
    assert_eq!(classify_storage_error(&not_found), "not_found");

    let sharing_locked = StorageError::Io(std::io::Error::from_raw_os_error(32));
    assert_eq!(classify_storage_error(&sharing_locked), "locked");
    let lock_violation = StorageError::Io(std::io::Error::from_raw_os_error(33));
    assert_eq!(classify_storage_error(&lock_violation), "locked");
    let would_block = StorageError::Io(std::io::Error::new(std::io::ErrorKind::WouldBlock, "busy"));
    assert_eq!(classify_storage_error(&would_block), "locked");

    let win_disk_full = StorageError::Io(std::io::Error::from_raw_os_error(112));
    assert_eq!(classify_storage_error(&win_disk_full), "disk_full");
    let win_handle_disk_full = StorageError::Io(std::io::Error::from_raw_os_error(39));
    assert_eq!(classify_storage_error(&win_handle_disk_full), "disk_full");
    let unix_enospc = StorageError::Io(std::io::Error::from_raw_os_error(28));
    assert_eq!(classify_storage_error(&unix_enospc), "disk_full");

    let generic = StorageError::Io(std::io::Error::other("boom"));
    assert_eq!(classify_storage_error(&generic), "io");
    let watch = StorageError::Watch("watcher failed".to_string());
    assert_eq!(classify_storage_error(&watch), "io");
    let lossy = StorageError::EncodingLossy {
        encoding: "Shift_JIS".to_string(),
    };
    assert_eq!(classify_storage_error(&lossy), "encoding_lossy");
    assert!(format_save_error("saveFile failed", &lossy)
        .starts_with("[encoding_lossy] saveFile failed:"));
}

#[test]
fn save_rpc_handlers_return_tagged_errors_for_readonly_and_locked_files() {
    let (root, state) = temp_env("save-err-tags");

    // Read-only target file -> [permission_denied] on Windows
    let ro_path = root.join("readonly.md");
    std::fs::write(&ro_path, "initial").expect("seed readonly file");
    let mut perms = std::fs::metadata(&ro_path).expect("meta").permissions();
    perms.set_readonly(true);
    std::fs::set_permissions(&ro_path, perms).expect("set readonly");

    let res_ro_plain = state.dispatch(&req(
        "saveFile",
        json!([ro_path.to_string_lossy(), "updated", "UTF-8"]),
    ));
    let res_ro_checked = state.dispatch(&req(
        "saveFileChecked",
        json!([ro_path.to_string_lossy(), "updated", "UTF-8", ""]),
    ));
    // Restore writable bit before assertions so cleanup always succeeds
    if let Ok(meta) = std::fs::metadata(&ro_path) {
        let mut p = meta.permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        p.set_readonly(false);
        let _ = std::fs::set_permissions(&ro_path, p);
    }
    assert!(!res_ro_plain.ok, "saveFile to read-only file must fail");
    let ro_plain_err = res_ro_plain.error.unwrap_or_default();
    assert!(
        ro_plain_err.starts_with("[permission_denied] saveFile failed:"),
        "expected [permission_denied] tag on saveFile, got: {ro_plain_err}"
    );
    assert!(
        !res_ro_checked.ok,
        "saveFileChecked to read-only file must fail"
    );
    let ro_checked_err = res_ro_checked.error.unwrap_or_default();
    assert!(
        ro_checked_err.starts_with("[permission_denied] saveFileChecked write failed:"),
        "expected [permission_denied] tag on saveFileChecked, got: {ro_checked_err}"
    );

    // Exclusively locked and read-shared locked files on Windows -> [locked]
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        for (name, share_mode) in [
            ("locked_exclusive.md", 0u32),
            ("locked_read_shared.md", 1u32),
        ] {
            let locked_path = root.join(name);
            std::fs::write(&locked_path, "initial").expect("seed locked file");
            let _guard = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(share_mode)
                .open(&locked_path)
                .expect("open locked file");
            let res_locked = state.dispatch(&req(
                "saveFileChecked",
                json!([locked_path.to_string_lossy(), "updated", "UTF-8", ""]),
            ));
            assert!(!res_locked.ok, "write to locked file ({name}) must fail");
            let locked_err = res_locked.error.unwrap_or_default();
            assert!(
                locked_err.starts_with("[locked] saveFileChecked write failed:")
                    || locked_err.starts_with("[permission_denied] saveFileChecked write failed:"),
                "expected [locked] or [permission_denied] tag for {name}, got: {locked_err}"
            );
        }
    }

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn resolve_dropped_file_in_dirs_rejects_traversal_absolute_and_unc_dirs() {
    let (root, _) = temp_env("dropped-hardening");
    let allowed_dir = root.join("allowed");
    std::fs::create_dir_all(&allowed_dir).expect("mkdir allowed");
    let valid_file = allowed_dir.join("note.md");
    std::fs::write(&valid_file, "hello").expect("write valid file");
    let outside_file = root.join("outside-drop-canary.txt");
    std::fs::write(&outside_file, "outside").expect("write outside file");

    let allowed_str = allowed_dir.to_string_lossy().into_owned();
    assert_eq!(
        resolve_dropped_file_in_dirs("note.md", 0, &allowed_str),
        valid_file.to_string_lossy()
    );
    assert!(resolve_dropped_file_in_dirs("../outside.txt", 0, &allowed_str).is_empty());
    assert!(resolve_dropped_file_in_dirs("../outside-drop-canary.txt", 0, &allowed_str).is_empty());
    assert!(
        resolve_dropped_file_in_dirs(r"..\outside-drop-canary.txt", 0, &allowed_str).is_empty()
    );
    assert!(
        resolve_dropped_file_in_dirs(&outside_file.to_string_lossy(), 0, &allowed_str,).is_empty()
    );
    assert!(resolve_dropped_file_in_dirs(r"C:\outside.txt", 0, &allowed_str).is_empty());
    assert!(resolve_dropped_file_in_dirs("/etc/passwd", 0, &allowed_str).is_empty());
    assert!(resolve_dropped_file_in_dirs("note.md:stream", 0, &allowed_str).is_empty());
    assert!(resolve_dropped_file_in_dirs("..", 0, &allowed_str).is_empty());
    assert!(resolve_dropped_file_in_dirs(".", 0, &allowed_str).is_empty());
    assert!(resolve_dropped_file_in_dirs("note.md", 0, r"\\127.0.0.1\share\marker").is_empty());

    let _ = std::fs::remove_dir_all(root);
}
