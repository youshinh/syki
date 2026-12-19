#[allow(unused_imports)]
use super::*;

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

#[test]
fn save_image_drawing_uses_originating_note_dir_after_active_note_switch() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("syki-rpc-image-draw-origin-{nanos}"));
    let data_dir = root.join("app_data");
    std::fs::create_dir_all(&data_dir).expect("mkdir app_data");
    let state = CoreState::new(
        RuntimeEnv {
            data_dir,
            instance_id: "test".to_string(),
        },
        None,
    );
    let note_a_dir = root.join("note_a");
    let note_b_dir = root.join("note_b");
    std::fs::create_dir_all(note_a_dir.join("assets")).expect("mkdir note_a/assets");
    std::fs::create_dir_all(&note_b_dir).expect("mkdir note_b");

    let note_a_file = note_a_dir.join("a.md");
    let note_b_file = note_b_dir.join("b.md");
    std::fs::write(&note_a_file, "![img](assets/diagram.png)").expect("write a.md");
    std::fs::write(&note_b_file, "# Note B").expect("write b.md");
    let img_a = note_a_dir.join("assets").join("diagram.png");
    std::fs::write(&img_a, b"PNGDATA").expect("write diagram.png");

    // Open note_a first, then switch active_note_dir to note_b before delayed save arrives.
    state.set_active_note_dir_from_file(&note_a_file);
    state.set_active_note_dir_from_file(&note_b_file);
    assert_eq!(
        state.active_note_dir().as_deref(),
        Some(note_b_dir.as_path())
    );

    let payload = r##"{"version":1,"width":200,"height":100,"shapes":[{"id":"s1","type":"rect","x":1,"y":2,"w":30,"h":20,"stroke":"#ef4444","fill":"transparent","strokeWidth":4}]}"##;
    let resp = state.dispatch(&req(
        "saveImageDrawing",
        json!(["assets/diagram.png", payload, note_a_dir.to_string_lossy()]),
    ));
    assert!(
        resp.ok,
        "expected saveImageDrawing with originating noteDir to succeed: {:?}",
        resp.error
    );
    assert_eq!(resp.result, Some(json!(true)));

    let sidecar = note_a_dir.join("assets").join("diagram.png.draw.json");
    assert!(sidecar.exists(), "sidecar must be written under note_a");
    assert_eq!(
        std::fs::read_to_string(&sidecar).expect("read sidecar"),
        payload
    );

    // Load with originating noteDir also succeeds while active_note_dir is note_b.
    let load_resp = state.dispatch(&req(
        "loadImageDrawing",
        json!(["assets/diagram.png", note_a_dir.to_string_lossy()]),
    ));
    assert!(
        load_resp.ok,
        "loadImageDrawing should succeed: {:?}",
        load_resp.error
    );
    assert_eq!(load_resp.result, Some(json!(payload)));

    // Clearing active_note_dir (e.g. switching to an untitled tab) still allows delayed flushes
    // for previously opened tabs in the current session.
    state.clear_active_note_dir();
    assert_eq!(state.active_note_dir(), None);
    let delayed_resp = state.dispatch(&req(
        "saveImageDrawing",
        json!(["assets/diagram.png", payload, note_a_dir.to_string_lossy()]),
    ));
    assert!(
        delayed_resp.ok,
        "expected saveImageDrawing to succeed after clear_active_note_dir: {:?}",
        delayed_resp.error
    );

    // Unsafe noteDir values (UNC, device path, parent traversal) are rejected.
    for bad_dir in [r"\\127.0.0.1\share", r"\\?\C:\temp", "../outside"] {
        let bad_resp = state.dispatch(&req(
            "saveImageDrawing",
            json!(["assets/diagram.png", payload, bad_dir]),
        ));
        assert!(
            !bad_resp.ok,
            "expected unsafe noteDir {bad_dir:?} to be rejected"
        );
    }

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn restored_session_tabs_authorize_drawing_note_dirs() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("syki-rpc-image-draw-session-{nanos}"));
    let data_dir = root.join("app_data");
    std::fs::create_dir_all(&data_dir).expect("mkdir app_data");
    let env = RuntimeEnv {
        data_dir: data_dir.clone(),
        instance_id: "test".to_string(),
    };
    let tab_a_dir = root.join("tab_a");
    std::fs::create_dir_all(&tab_a_dir).expect("mkdir tab_a");
    let tab_a_file = tab_a_dir.join("restored.md");
    std::fs::write(&tab_a_file, "![img](pic.png)").expect("write restored.md");
    let tab_a_img = tab_a_dir.join("pic.png");
    std::fs::write(&tab_a_img, b"PNGDATA").expect("write pic.png");

    let session_path = data_dir.join("session.json");
    std::fs::write(
        &session_path,
        json!({
            "version": 2,
            "tabs": [
                { "id": "t1", "path": tab_a_file.to_string_lossy() }
            ]
        })
        .to_string(),
    )
    .expect("write session.json");

    // Create a fresh CoreState as if restarting the app with session.json on disk.
    let restarted = CoreState::new(env, None);
    let payload = r#"{"version":1,"shapes":[]}"#;
    let save_resp = restarted.dispatch(&req(
        "saveImageDrawing",
        json!(["pic.png", payload, tab_a_dir.to_string_lossy()]),
    ));
    assert!(
        save_resp.ok,
        "expected restored session tab noteDir to be authorized: {:?}",
        save_resp.error
    );
    assert!(tab_a_dir.join("pic.png.draw.json").exists());

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn resolve_dropped_file_paths_validates_local_files_and_filters_unsafe_paths() {
    let root = std::env::temp_dir().join(format!(
        "syki-drop-paths-test-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("time")
            .as_nanos()
    ));
    let outside = root.join("outside");
    std::fs::create_dir_all(&outside).expect("mkdir outside");
    let file_path = outside.join("external.txt");
    std::fs::write(&file_path, "hello").expect("write external.txt");

    let state = CoreState::new(
        RuntimeEnv {
            data_dir: root.clone(),
            instance_id: "test".to_string(),
        },
        None,
    );
    let resp = state.dispatch(&req(
        "resolveDroppedFilePaths",
        json!([[
            file_path.to_string_lossy(),
            outside.join("missing.txt").to_string_lossy(),
            outside.to_string_lossy(),
            r"\\127.0.0.1\share\evil.txt",
            r"C:\outside.txt:stream",
            ""
        ]]),
    ));
    assert!(resp.ok, "resolveDroppedFilePaths failed: {:?}", resp.error);
    assert_eq!(
        resp.result,
        Some(json!([file_path.to_string_lossy(), "", "", "", "", ""]))
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn save_file_checked_reuses_and_refreshes_disk_sig_cache() {
    let (root, state) = temp_env("save-file-checked-cache-reuse");
    let note_path = root.join("cached_note.md");
    let path_str = note_path.to_string_lossy().to_string();

    // 1. Initial save of a new file refreshes disk_sig_cache with 0 disk_sig_reads.
    let res1 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, "# Rev 1\nbody", "UTF-8", ""]),
    ));
    assert!(res1.ok, "initial save failed: {:?}", res1.error);
    let r1 = res1.result.unwrap();
    assert_eq!(r1["success"], json!(true));
    let sig1 = r1["sig"].as_str().unwrap().to_string();
    assert_eq!(
        state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        0
    );

    // 2. Follow-up checkFilesDiskSig hits the cache populated by saveFileChecked.
    let check1 = state.dispatch(&req("checkFilesDiskSig", json!([[&path_str]])));
    assert!(check1.ok);
    assert_eq!(check1.result.unwrap()[0]["sig"], json!(&sig1));
    assert_eq!(
        state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        0,
        "checkFilesDiskSig after saveFileChecked must hit disk_sig_cache"
    );

    // 3. Repeated checked saves (both sync and async) incur 0 disk_sig_reads.
    let res2 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, "# Rev 2\nupdated body", "UTF-8", &sig1]),
    ));
    assert!(res2.ok, "rev2 save failed: {:?}", res2.error);
    let r2 = res2.result.unwrap();
    assert_eq!(r2["success"], json!(true));
    assert_eq!(r2["conflict"], json!(false));
    let sig2 = r2["sig"].as_str().unwrap().to_string();

    let res3 = state.dispatch(&req(
        "saveFileCheckedAsync",
        json!([&path_str, "# Rev 3\nmore text here", "UTF-8", &sig2]),
    ));
    assert!(res3.ok, "rev3 save failed: {:?}", res3.error);
    let r3 = res3.result.unwrap();
    assert_eq!(r3["success"], json!(true));
    assert_eq!(r3["conflict"], json!(false));
    let sig3 = r3["sig"].as_str().unwrap().to_string();

    assert_eq!(
        state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        0,
        "repeated checked saves must hit disk_sig_cache with 0 disk reads"
    );

    // 4. External edit changes FileStamp -> conflict detected, 1 disk read, cache updated.
    let external_text = "# External edit\nwritten outside syki with different length!\n";
    std::fs::write(&note_path, external_text.as_bytes()).expect("external write");
    let conflict_res = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, "# Rev 4\nmy local edit", "UTF-8", &sig3]),
    ));
    assert!(conflict_res.ok);
    let cr = conflict_res.result.unwrap();
    assert_eq!(cr["success"], json!(false));
    assert_eq!(cr["conflict"], json!(true));
    let external_sig = cr["sig"].as_str().unwrap().to_string();
    assert_eq!(external_sig, cyrb53_utf16_sig(external_text));
    assert_eq!(
        state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        1
    );

    // 5. Retrying with the new external_sig hits cache populated during conflict check (0 extra reads).
    let res4 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, "# Rev 4\nresolved", "UTF-8", &external_sig]),
    ));
    assert!(res4.ok);
    assert_eq!(res4.result.unwrap()["success"], json!(true));
    assert_eq!(
        state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        1
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn save_file_checked_supports_legacy_sha256_expect_sig() {
    let (root, state) = temp_env("save-file-checked-legacy-sha256");
    let note_path = root.join("legacy.md");
    let initial = "# Legacy note\ninitial content\n";
    std::fs::write(&note_path, initial.as_bytes()).expect("write initial");
    let path_str = note_path.to_string_lossy().to_string();
    let sha1 = TextSignature::from_bytes(initial.as_bytes()).sha256_hex;
    assert_eq!(sha1.len(), 64);

    // 1. Cold cache + legacy 64-hex SHA-256 expectSig succeeds with 1 read.
    let next1 = "# Legacy note\nupdated via sha256 on cold cache\n";
    let res1 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, next1, "UTF-8", &sha1]),
    ));
    assert!(res1.ok, "cold legacy sha256 save failed: {:?}", res1.error);
    let r1 = res1.result.unwrap();
    assert_eq!(r1["success"], json!(true));
    assert_eq!(r1["conflict"], json!(false));
    assert_eq!(
        state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        1
    );

    // 2. Warm cache (already populated by save above) + legacy 64-hex SHA-256 still matches.
    let sha2 = TextSignature::from_bytes(next1.as_bytes()).sha256_hex;
    let next2 = "# Legacy note\nupdated via sha256 on warm cache\n";
    let res2 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, next2, "UTF-8", &sha2]),
    ));
    assert!(res2.ok, "warm legacy sha256 save failed: {:?}", res2.error);
    let r2 = res2.result.unwrap();
    assert_eq!(r2["success"], json!(true));
    assert_eq!(r2["conflict"], json!(false));

    // 3. Mismatched 64-hex SHA-256 reports conflict with cyrb53 sig.
    let wrong_sha = "0".repeat(64);
    let res3 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, "should conflict", "UTF-8", &wrong_sha]),
    ));
    assert!(res3.ok);
    let r3 = res3.result.unwrap();
    assert_eq!(r3["success"], json!(false));
    assert_eq!(r3["conflict"], json!(true));
    assert_eq!(r3["sig"], json!(cyrb53_utf16_sig(next2)));

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn save_file_checked_handles_shift_jis_lossless_and_lossy_writes() {
    let (root, state) = temp_env("save-file-checked-shift-jis");
    let note_path = root.join("sjis_note.md");
    let path_str = note_path.to_string_lossy().to_string();

    // 1. Lossless Shift_JIS write caches signature -> 0 reads on follow-up check & save.
    let sjis_ok = "日本語のメモ\r\n2行目";
    let res1 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, sjis_ok, "Shift_JIS", ""]),
    ));
    assert!(res1.ok, "lossless Shift_JIS save failed: {:?}", res1.error);
    let sig1 = res1.result.unwrap()["sig"].as_str().unwrap().to_string();
    assert_eq!(sig1, cyrb53_utf16_sig(sjis_ok));

    let check1 = state.dispatch(&req("checkFilesDiskSig", json!([[&path_str]])));
    assert!(check1.ok);
    assert_eq!(check1.result.unwrap()[0]["sig"], json!(&sig1));
    assert_eq!(
        state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        0,
        "lossless Shift_JIS write must populate disk_sig_cache"
    );

    let sjis_ok2 = "日本語のメモ更新\r\n3行目";
    let res2 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, sjis_ok2, "Shift_JIS", &sig1]),
    ));
    assert!(res2.ok);
    let r2 = res2.result.unwrap();
    assert_eq!(r2["success"], json!(true));
    let sig2 = r2["sig"].as_str().unwrap().to_string();
    assert_eq!(
        state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        0
    );

    // 2. Lossy Shift_JIS write (emoji unmappable in Shift_JIS) must be refused with
    // [encoding_lossy] and FILE_ENCODING_LOSSY without touching disk or disk_sig_cache.
    let bytes_before_lossy = std::fs::read(&note_path).expect("read prior sjis bytes");
    let sjis_lossy = "日本語 😀 テスト";
    let res3 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, sjis_lossy, "Shift_JIS", &sig2]),
    ));
    assert!(!res3.ok, "lossy Shift_JIS save must be rejected");
    let err_msg = res3.error.as_deref().unwrap_or("");
    assert!(
        err_msg.starts_with("[encoding_lossy] saveFileChecked write failed:"),
        "expected [encoding_lossy] tag, got: {err_msg}"
    );
    let detail = res3.result.expect("coded error detail must be present");
    assert_eq!(detail["code"], json!("FILE_ENCODING_LOSSY"));
    assert_eq!(
        std::fs::read(&note_path).expect("read after rejected lossy save"),
        bytes_before_lossy,
        "rejected lossy Shift_JIS save must leave prior file bytes intact"
    );
    assert_eq!(
        state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        0
    );

    let check2 = state.dispatch(&req("checkFilesDiskSig", json!([[&path_str]])));
    assert!(check2.ok);
    assert_eq!(
        check2.result.unwrap()[0]["sig"],
        json!(&sig2),
        "checkFilesDiskSig must still match prior signature after refused lossy write"
    );
    assert_eq!(
        state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        0,
        "refused lossy write must leave valid disk_sig_cache entry intact"
    );

    // 3. Upgrading to UTF-8 succeeds losslessly and keeps disk_sig_cache in sync.
    let res4 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, sjis_lossy, "UTF-8", &sig2]),
    ));
    assert!(res4.ok, "UTF-8 upgrade save must succeed: {:?}", res4.error);
    let sig4 = res4.result.unwrap()["sig"].as_str().unwrap().to_string();
    assert_eq!(sig4, cyrb53_utf16_sig(sjis_lossy));

    let check3 = state.dispatch(&req("checkFilesDiskSig", json!([[&path_str]])));
    assert!(check3.ok);
    assert_eq!(check3.result.unwrap()[0]["sig"], json!(&sig4));
    assert_eq!(
        state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        0
    );

    // 4. UTF-16LE and UTF-16BE saves preserve BOM/encoding and match checkFilesDiskSig.
    for (enc, bom) in [
        ("UTF-16LE", [0xFFu8, 0xFEu8]),
        ("UTF-16BE", [0xFEu8, 0xFFu8]),
    ] {
        let u16_path = root.join(format!("{enc}.md"));
        let u16_str = u16_path.to_string_lossy().to_string();
        let body = "UTF-16 保存テスト 😀\r\n2行目";
        let saved = state.dispatch(&req("saveFileChecked", json!([&u16_str, body, enc, ""])));
        assert!(saved.ok, "{enc} save failed: {:?}", saved.error);
        let saved_sig = saved.result.unwrap()["sig"].as_str().unwrap().to_string();
        assert_eq!(saved_sig, cyrb53_utf16_sig(body));
        let raw = std::fs::read(&u16_path).expect("read saved utf16");
        assert!(raw.starts_with(&bom), "{enc} file must preserve BOM");

        let chk = state.dispatch(&req("checkFilesDiskSig", json!([[&u16_str]])));
        assert!(chk.ok);
        assert_eq!(chk.result.unwrap()[0]["sig"], json!(&saved_sig));
    }

    let _ = std::fs::remove_dir_all(root);
}

#[test]
#[ignore]
fn bench_save_file_checked_async_1mb_note() {
    let (root, state) = temp_env("bench-save-1mb");
    let note_path = root.join("large_note.md");
    let base_body = "0123456789abcdef日本語テスト行\n".repeat(32_000); // ~1 MB
    assert!(base_body.len() >= 1_000_000);
    let path_str = note_path.to_string_lossy().to_string();

    // Seed initial save
    let seed = state.dispatch(&req(
        "saveFileCheckedAsync",
        json!([&path_str, &base_body, "UTF-8", ""]),
    ));
    assert!(seed.ok, "seed save failed: {:?}", seed.error);
    let mut sig = seed.result.unwrap()["sig"].as_str().unwrap().to_string();

    let reads_before = state
        .disk_sig_reads
        .load(std::sync::atomic::Ordering::Relaxed);
    let iters = 20usize;
    let start = std::time::Instant::now();
    for i in 0..iters {
        let content = format!("{base_body}\n<!-- rev {i} -->\n");
        let res = state.dispatch(&req(
            "saveFileCheckedAsync",
            json!([&path_str, &content, "UTF-8", &sig]),
        ));
        assert!(res.ok, "save {i} failed: {:?}", res.error);
        let result = res.result.unwrap();
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["conflict"], json!(false));
        sig = result["sig"].as_str().unwrap().to_string();
    }
    let elapsed = start.elapsed();
    let reads_after = state
        .disk_sig_reads
        .load(std::sync::atomic::Ordering::Relaxed);
    eprintln!(
        "BENCH saveFileCheckedAsync 1MB x{iters}: total={:.2}ms avg={:.2}ms disk_sig_reads={}",
        elapsed.as_secs_f64() * 1000.0,
        elapsed.as_secs_f64() * 1000.0 / iters as f64,
        reads_after - reads_before,
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn watch_active_file_suppresses_self_writes_and_emits_external_writes() {
    let (root, state) = temp_env("watch-suppress-self-writes");
    let note = root.join("watched_self.md");
    std::fs::write(&note, "initial\n").unwrap();
    let note_str = note.to_string_lossy().to_string();

    let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
    state.set_event_sender(Arc::new(move |ev| {
        let _ = tx.send(ev);
    }));

    let w = state.dispatch(&req("watchActiveFile", json!([&note_str])));
    assert!(w.ok, "watchActiveFile failed: {:?}", w.error);
    std::thread::sleep(Duration::from_millis(120));
    while rx.try_recv().is_ok() {}

    // 1. Self-write via saveFile updates disk_sig_cache and suppresses watcher file:changed.
    let save1 = state.dispatch(&req(
        "saveFile",
        json!([&note_str, "self save 1\n", "UTF-8"]),
    ));
    assert!(save1.ok, "saveFile failed: {:?}", save1.error);
    let sig1 = save1.result.unwrap()["sig"].as_str().unwrap().to_string();
    assert!(
        rx.recv_timeout(Duration::from_millis(250)).is_err(),
        "self-write via saveFile must suppress file:changed event"
    );

    // 2. Self-write via saveFileChecked also suppresses watcher file:changed.
    let save2 = state.dispatch(&req(
        "saveFileChecked",
        json!([&note_str, "self save 2 with more bytes\n", "UTF-8", &sig1]),
    ));
    assert!(save2.ok, "saveFileChecked failed: {:?}", save2.error);
    assert!(
        rx.recv_timeout(Duration::from_millis(250)).is_err(),
        "self-write via saveFileChecked must suppress file:changed event"
    );

    // 3. External write changing size/mtime still emits file:changed and refreshes disk_sig_cache.
    let external_body = "external edit with a distinct length and content!\n";
    std::fs::write(&note, external_body.as_bytes()).unwrap();
    let ev = rx
        .recv_timeout(Duration::from_secs(3))
        .expect("external write must emit file:changed");
    assert_eq!(ev.topic, "file:changed");
    assert_eq!(ev.payload["content"], external_body);
    assert_eq!(ev.payload["sig"], cyrb53_utf16_sig(external_body));

    let reads_before = state
        .disk_sig_reads
        .load(std::sync::atomic::Ordering::Relaxed);
    let check = state.dispatch(&req("checkFilesDiskSig", json!([[&note_str]])));
    assert!(check.ok);
    assert_eq!(
        check.result.unwrap()[0]["sig"],
        json!(cyrb53_utf16_sig(external_body))
    );
    assert_eq!(
        state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        reads_before,
        "genuine external watcher reload must warm disk_sig_cache"
    );

    // 4. Lossy UTF-8 BOM self-write clears disk_sig_cache so watcher reconciles stripped content.
    let bom_save = state.dispatch(&req(
        "saveFile",
        json!([&note_str, "\u{FEFF}bom stripped body\n", "UTF-8"]),
    ));
    assert!(
        bom_save.ok,
        "lossy BOM saveFile failed: {:?}",
        bom_save.error
    );
    let bom_ev = rx
        .recv_timeout(Duration::from_secs(3))
        .expect("lossy UTF-8 BOM self-write must still emit file:changed");
    assert_eq!(bom_ev.topic, "file:changed");
    assert_eq!(bom_ev.payload["content"], "bom stripped body\n");

    let uw = state.dispatch(&req("unwatchActiveFile", json!({})));
    assert!(uw.ok);
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn read_note_handlers_warm_disk_sig_cache() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("syki-rpc-warm-cache-{nanos}"));
    std::fs::create_dir_all(&root).expect("mkdir temp");

    let startup_note = root.join("startup.md");
    std::fs::write(&startup_note, "# Startup\nbody\n").unwrap();
    let read_note = root.join("opened_by_path.md");
    std::fs::write(&read_note, "# Opened by path\n日本語\n").unwrap();
    let open_file_note = root.join("opened_via_dialog_helper.md");
    std::fs::write(&open_file_note, "# OpenFile helper\r\nline 2\r\n").unwrap();

    let env = RuntimeEnv {
        data_dir: root.clone(),
        instance_id: "test".to_string(),
    };
    let state = CoreState::new(env, Some(startup_note.clone()));

    // 1. getStartupFile warms disk_sig_cache.
    let startup_res = state.dispatch(&req("getStartupFile", json!({})));
    assert!(startup_res.ok);
    let startup_sig = startup_res.result.unwrap()["sig"]
        .as_str()
        .unwrap()
        .to_string();

    // 2. readFileByPath warms disk_sig_cache.
    let read_str = read_note.to_string_lossy().to_string();
    let read_res = state.dispatch(&req("readFileByPath", json!([&read_str])));
    assert!(read_res.ok);
    let read_sig = read_res.result.unwrap()["sig"]
        .as_str()
        .unwrap()
        .to_string();

    // 3. Shared openFile helper warms disk_sig_cache.
    let open_payload = state
        .read_note_fast_and_cache_sig(&open_file_note)
        .expect("read_note_fast_and_cache_sig");
    let open_sig = open_payload["sig"].as_str().unwrap().to_string();

    let startup_str = startup_note.to_string_lossy().to_string();
    let open_str = open_file_note.to_string_lossy().to_string();
    let check = state.dispatch(&req(
        "checkFilesDiskSig",
        json!([[&startup_str, &read_str, &open_str]]),
    ));
    assert!(check.ok);
    let items = check.result.unwrap();
    assert_eq!(items[0]["sig"], json!(startup_sig));
    assert_eq!(items[1]["sig"], json!(read_sig));
    assert_eq!(items[2]["sig"], json!(open_sig));
    assert_eq!(
        state
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        0,
        "getStartupFile, readFileByPath, and openFile helper must warm disk_sig_cache"
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn export_plain_text_params_support_positional_and_named_shapes() {
    let (content, encoding, suggested) =
        parse_export_plain_text_params(&json!(["# Title\n**Body**", "Shift_JIS", "note.txt"]));
    assert_eq!(content, "# Title\n**Body**");
    assert_eq!(encoding, "Shift_JIS");
    assert_eq!(suggested.as_deref(), Some("note.txt"));

    let (content_named, encoding_named, suggested_named) = parse_export_plain_text_params(&json!({
        "content": "hello",
        "encoding": "UTF-16LE",
        "suggestedName": "summary.txt"
    }));
    assert_eq!(content_named, "hello");
    assert_eq!(encoding_named, "UTF-16LE");
    assert_eq!(suggested_named.as_deref(), Some("summary.txt"));

    let (content_def, encoding_def, suggested_def) =
        parse_export_plain_text_params(&json!(["only content"]));
    assert_eq!(content_def, "only content");
    assert_eq!(encoding_def, "UTF-8");
    assert_eq!(suggested_def, None);

    let (_, encoding_blank, suggested_blank) =
        parse_export_plain_text_params(&json!(["body", "   ", "  "]));
    assert_eq!(encoding_blank, "UTF-8");
    assert_eq!(suggested_blank, None);
}

#[test]
fn write_exported_plain_text_strips_markdown_and_preserves_encoding() {
    let (root, _) = temp_env("export-plain-text");

    let md = "# 議事録\n\n- **重要**: [資料](https://example.com)を確認\n<!-- hidden -->\n[old](note_history_20260401_120000.md)\n";
    let expected = "議事録\n\n- 重要: 資料を確認";

    // 1. Shift_JIS export writes valid Shift_JIS bytes with stripped Markdown.
    let sjis_path = root.join("sjis_export.txt");
    let sjis_resp = write_exported_plain_text("req-1", &sjis_path, md, "Shift_JIS");
    assert!(
        sjis_resp.ok,
        "Shift_JIS export failed: {:?}",
        sjis_resp.error
    );
    let sjis_loaded = NoteFileStore::read_note(&sjis_path).expect("read Shift_JIS export");
    assert_eq!(sjis_loaded.encoding_name, "Shift_JIS");
    assert_eq!(sjis_loaded.content, expected);

    // 2. UTF-16LE export writes BOM + UTF-16LE bytes with stripped Markdown.
    let utf16_path = root.join("utf16_export.txt");
    let utf16_resp = write_exported_plain_text("req-2", &utf16_path, md, "UTF-16LE");
    assert!(
        utf16_resp.ok,
        "UTF-16LE export failed: {:?}",
        utf16_resp.error
    );
    let raw_utf16 = std::fs::read(&utf16_path).expect("read raw UTF-16LE bytes");
    assert!(raw_utf16.starts_with(&[0xFF, 0xFE]));
    let utf16_loaded = NoteFileStore::read_note(&utf16_path).expect("read UTF-16LE export");
    assert_eq!(utf16_loaded.encoding_name, "UTF-16LE");
    assert_eq!(utf16_loaded.content, expected);

    // 3. Lossy Shift_JIS export fails with FILE_ENCODING_LOSSY without creating a corrupt file.
    let lossy_path = root.join("lossy_export.txt");
    let lossy_resp =
        write_exported_plain_text("req-3", &lossy_path, "# Title\nEmoji 🎉", "Shift_JIS");
    assert!(!lossy_resp.ok);
    assert_eq!(
        lossy_resp
            .result
            .as_ref()
            .and_then(|v| v.get("code"))
            .and_then(Value::as_str),
        Some("FILE_ENCODING_LOSSY")
    );
    assert!(
        !lossy_path.exists(),
        "lossy Shift_JIS export must not create a corrupt file on disk"
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn pty_suggest_dirs_and_recent_sessions_rpc_contracts() {
    let (root, state) = temp_env("pty-launcher-rpc");
    let note_dir = root.join("notes-proj");
    std::fs::create_dir_all(&note_dir).unwrap();
    let note_file = note_dir.join("todo.md");
    std::fs::write(&note_file, "# Todo").unwrap();

    // 1. ptySuggestDirs returns structured { path, label, reason } entries including active note dir
    let suggest_resp = state.dispatch(&req("ptySuggestDirs", json!([note_file.to_string_lossy()])));
    assert!(
        suggest_resp.ok,
        "ptySuggestDirs failed: {:?}",
        suggest_resp.error
    );
    let items = suggest_resp
        .result
        .as_ref()
        .and_then(Value::as_array)
        .expect("ptySuggestDirs must return a JSON array");
    assert!(!items.is_empty());
    assert_eq!(
        items[0]["path"].as_str(),
        Some(note_dir.to_string_lossy().as_ref())
    );
    assert_eq!(items[0]["reason"].as_str(), Some("note"));
    assert_eq!(items[0]["label"].as_str(), Some("notes-proj"));

    // 2. ptyHistory(id) remains unchanged for scrollback lookup
    let hist_resp = state.dispatch(&req("ptyHistory", json!(["missing-session"])));
    assert!(hist_resp.ok);
    assert_eq!(hist_resp.result, Some(json!("")));

    // 3. ptyRecentSessions persists and returns structured recent session metadata across restarts
    state
        .pty_mgr
        .record_recent_session(pty::RecentSessionEntry {
            id: "cc-1".into(),
            preset: "cc".into(),
            dir: note_dir.to_string_lossy().into_owned(),
            label: "auth-fix".into(),
            cli_session_id: "cli-42".into(),
            status: "dormant".into(),
            updated_at: 1_700_000_000_000,
        });
    drop(state);

    let restarted = CoreState::new(
        RuntimeEnv {
            data_dir: root.clone(),
            instance_id: "test".to_string(),
        },
        None,
    );
    let recent_resp = restarted.dispatch(&req("ptyRecentSessions", json!({})));
    assert!(
        recent_resp.ok,
        "ptyRecentSessions failed: {:?}",
        recent_resp.error
    );
    let recent = recent_resp
        .result
        .as_ref()
        .and_then(Value::as_array)
        .expect("ptyRecentSessions must return a JSON array");
    assert_eq!(recent.len(), 1);
    assert_eq!(recent[0]["id"], "cc-1");
    assert_eq!(recent[0]["preset"], "cc");
    assert_eq!(recent[0]["label"], "auth-fix");
    assert_eq!(recent[0]["cliSessionId"], "cli-42");
    assert_eq!(recent[0]["status"], "dormant");

    let _ = std::fs::remove_dir_all(root);
}
