use super::super::*;
use super::{req, temp_env};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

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
fn save_asset_import_asset_and_retype_ime_dispatch() {
    let (root, state) = temp_env("assets-ime");
    let saved = state.dispatch(&req(
        "saveAsset",
        json!([root.to_string_lossy(), "png", "aGVsbG8="]),
    ));
    assert!(saved.ok);
    let rel = saved.result.unwrap()["relPath"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(rel.starts_with("./assets/"));

    let imported = state.dispatch(&req(
        "importAssetFile",
        json!([root.to_string_lossy(), "pic.png", "aGVsbG8="]),
    ));
    assert!(imported.ok);
    assert_eq!(imported.result.unwrap()["relPath"], "./assets/pic.png");

    // Outside directory must be rejected by both saveAsset and importAssetFile.
    let outside = std::env::temp_dir().join(format!(
        "syki-rpc-outside-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos()
    ));
    std::fs::create_dir_all(&outside).expect("mkdir outside");
    assert!(
        !state
            .dispatch(&req(
                "saveAsset",
                json!([outside.to_string_lossy(), "txt", "bWFya2Vy"])
            ))
            .ok
    );
    assert!(
        !state
            .dispatch(&req(
                "importAssetFile",
                json!([outside.to_string_lossy(), "marker.xml", "bWFya2Vy"])
            ))
            .ok
    );
    assert!(!outside.join("assets").exists());
    let _ = std::fs::remove_dir_all(&outside);

    let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
    state.set_event_sender(Arc::new(move |ev| {
        let _ = tx.send(ev);
    }));
    let retype = state.dispatch(&req("retypeWithImeAsync", json!(["req-1", "INVALID!"])));
    assert!(retype.ok);
    let ev = rx
        .recv_timeout(Duration::from_secs(2))
        .expect("ime:retype event");
    assert_eq!(ev.topic, "ime:retype");
    assert_eq!(ev.payload["reqId"], "req-1");
    assert!(!ev.payload["error"].as_str().unwrap().is_empty());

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
fn rpc_err_coded_attaches_structured_code_in_result() {
    let resp = rpc_err_coded(
        "req-1",
        "FILE_READ_FAILED",
        "readFileByPath failed: not found",
    );
    assert!(!resp.ok);
    assert_eq!(
        resp.error.as_deref(),
        Some("readFileByPath failed: not found")
    );
    let result = resp.result.expect("structured detail must be present");
    assert_eq!(result["code"], "FILE_READ_FAILED");
    assert_eq!(
        classify_file_io_error(
            "readFileByPath failed: Access is denied",
            "FILE_READ_FAILED"
        ),
        "FILE_PERMISSION_DENIED"
    );
    assert_eq!(
        classify_file_io_error(
            "readFileByPath failed: The system cannot find the file",
            "FILE_READ_FAILED"
        ),
        "FILE_NOT_FOUND"
    );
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
fn image_drawing_rejects_unopened_outside_note_dir_and_symlinks() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("syki-rpc-image-draw-confine-{nanos}"));
    let data_dir = root.join("app_data");
    std::fs::create_dir_all(&data_dir).expect("mkdir app_data");
    let state = CoreState::new(
        RuntimeEnv {
            data_dir,
            instance_id: "test".to_string(),
        },
        None,
    );
    let active_dir = root.join("active_note");
    let outside_dir = root.join("outside_dir");
    std::fs::create_dir_all(&active_dir).expect("mkdir active_note");
    std::fs::create_dir_all(&outside_dir).expect("mkdir outside_dir");

    let active_note = active_dir.join("note.md");
    std::fs::write(&active_note, "# Active").expect("write active note");
    state.set_active_note_dir_from_file(&active_note);

    let canary_img = outside_dir.join("canary.png");
    std::fs::write(&canary_img, b"PNGDATA").expect("write canary.png");
    let canary_sidecar = outside_dir.join("canary.png.draw.json");
    let payload = r#"{"version":1,"shapes":[]}"#;

    // Unopened outside_dir must be rejected for saveImageDrawing (write).
    let write_resp = state.dispatch(&req(
        "saveImageDrawing",
        json!(["canary.png", payload, outside_dir.to_string_lossy()]),
    ));
    assert!(
        !write_resp.ok,
        "untrusted noteDir must be rejected for saveImageDrawing"
    );
    assert!(
        !canary_sidecar.exists(),
        "sidecar must not be created in untrusted noteDir"
    );

    // Pre-existing sidecar in outside_dir must not be readable or deletable.
    let existing_payload = r#"{"version":1,"shapes":[{"id":"secret"}]}"#;
    std::fs::write(&canary_sidecar, existing_payload).expect("write existing sidecar");

    let load_resp = state.dispatch(&req(
        "loadImageDrawing",
        json!(["canary.png", outside_dir.to_string_lossy()]),
    ));
    assert!(
        !load_resp.ok,
        "untrusted noteDir must be rejected for loadImageDrawing"
    );

    let delete_resp = state.dispatch(&req(
        "saveImageDrawing",
        json!(["canary.png", "", outside_dir.to_string_lossy()]),
    ));
    assert!(
        !delete_resp.ok,
        "untrusted noteDir must be rejected for delete via saveImageDrawing"
    );
    assert_eq!(
        std::fs::read_to_string(&canary_sidecar).expect("read canary sidecar"),
        existing_payload,
        "sidecar in untrusted noteDir must remain untouched"
    );

    // Symlink inside authorized active_dir pointing to outside_dir must also be rejected.
    fn create_dir_symlink(target: &Path, link: &Path) -> std::io::Result<()> {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link)
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_dir(target, link)
        }
    }

    let escape_link = active_dir.join("escape_link");
    match create_dir_symlink(&outside_dir, &escape_link) {
        Ok(()) => {
            let sym_write = state.dispatch(&req(
                "saveImageDrawing",
                json!(["canary.png", payload, escape_link.to_string_lossy()]),
            ));
            assert!(
                !sym_write.ok,
                "symlinked noteDir pointing outside allowed roots must be rejected"
            );
            let sym_load = state.dispatch(&req(
                "loadImageDrawing",
                json!(["canary.png", escape_link.to_string_lossy()]),
            ));
            assert!(
                !sym_load.ok,
                "symlinked noteDir pointing outside allowed roots must be rejected for load"
            );
            assert_eq!(
                std::fs::read_to_string(&canary_sidecar).expect("read canary sidecar"),
                existing_payload
            );
        }
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            // Skip on unprivileged Windows environments without Developer Mode.
        }
        Err(e) => panic!("failed to create dir symlink for test: {e}"),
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
fn concurrent_same_path_save_file_checked_serializes_conflict_detection_and_leaves_no_lock_files() {
    let (root, state) = temp_env("concurrent-note-same-path");
    let state = Arc::new(state);
    let note_dir = root.join("notes");
    std::fs::create_dir_all(&note_dir).unwrap();
    let note_path = note_dir.join("shared.md");

    let seed = state.dispatch(&req(
        "saveFile",
        json!([note_path.to_string_lossy(), "v0-initial", "UTF-8"]),
    ));
    assert!(seed.ok, "seed saveFile failed: {:?}", seed.error);
    let base_sig = seed.result.as_ref().unwrap()["sig"]
        .as_str()
        .unwrap()
        .to_string();

    let barrier = Arc::new(std::sync::Barrier::new(4));
    let results: Vec<(String, Value)> = std::thread::scope(|s| {
        let mut handles = Vec::new();
        for i in 0..4 {
            let st = Arc::clone(&state);
            let b = Arc::clone(&barrier);
            let p = note_path.clone();
            let sig = base_sig.clone();
            handles.push(s.spawn(move || {
                let body = format!("concurrent-edit-{i}");
                b.wait();
                let resp = st.dispatch(&req(
                    "saveFileChecked",
                    json!([p.to_string_lossy(), body, "UTF-8", sig]),
                ));
                assert!(resp.ok, "saveFileChecked errored: {:?}", resp.error);
                (body, resp.result.unwrap())
            }));
        }
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });

    let winners: Vec<&(String, Value)> = results
        .iter()
        .filter(|(_, r)| r["success"] == json!(true) && r["conflict"] == json!(false))
        .collect();
    let conflicts: Vec<&(String, Value)> = results
        .iter()
        .filter(|(_, r)| r["success"] == json!(false) && r["conflict"] == json!(true))
        .collect();
    assert_eq!(
        winners.len(),
        1,
        "exactly one concurrent saveFileChecked with the same expectSig must succeed"
    );
    assert_eq!(conflicts.len(), 3);

    let disk_body = std::fs::read_to_string(&note_path).unwrap();
    assert_eq!(disk_body, winners[0].0);

    let sig_resp = state.dispatch(&req(
        "checkFilesDiskSig",
        json!([[note_path.to_string_lossy()]]),
    ));
    assert!(sig_resp.ok);
    let reported_sig = sig_resp.result.as_ref().unwrap()[0]["sig"]
        .as_str()
        .unwrap();
    assert_eq!(reported_sig, cyrb53_utf16_sig(&disk_body));

    // Verify zero lock files were created inside the user note directory.
    let entries: Vec<String> = std::fs::read_dir(&note_dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(entries, vec!["shared.md".to_string()]);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn concurrent_create_note_in_folder_assigns_unique_paths_without_overwriting() {
    let (root, state) = temp_env("concurrent-create-note");
    let state = Arc::new(state);
    let note_dir = root.join("notes");
    std::fs::create_dir_all(&note_dir).unwrap();

    let barrier = Arc::new(std::sync::Barrier::new(6));
    let created: Vec<(String, PathBuf)> = std::thread::scope(|s| {
        let mut handles = Vec::new();
        for i in 0..6 {
            let st = Arc::clone(&state);
            let b = Arc::clone(&barrier);
            let dir = note_dir.clone();
            handles.push(s.spawn(move || {
                let body = format!("unique-note-body-{i}");
                b.wait();
                let resp = st.dispatch(&req(
                    "createNoteInFolder",
                    json!([body, "UTF-8", "draft.md", dir.to_string_lossy()]),
                ));
                assert!(resp.ok, "createNoteInFolder failed: {:?}", resp.error);
                let p = PathBuf::from(resp.result.unwrap()["path"].as_str().unwrap());
                (body, p)
            }));
        }
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });

    let mut seen = HashSet::new();
    for (body, path) in &created {
        assert!(
            seen.insert(normalize_path_key(path)),
            "duplicate path assigned: {}",
            path.display()
        );
        assert_eq!(std::fs::read_to_string(path).unwrap(), *body);
    }

    // Only the 6 created .md notes exist (no lock files).
    let file_count = std::fs::read_dir(&note_dir).unwrap().count();
    assert_eq!(file_count, 6);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn different_note_paths_save_in_parallel_without_cross_file_blocking() {
    let (root, state) = temp_env("parallel-different-notes");
    let state = Arc::new(state);
    let note_dir = root.join("notes");
    std::fs::create_dir_all(&note_dir).unwrap();
    let path_a = note_dir.join("note_a.md");
    let path_b = note_dir.join("note_b.md");

    // Hold the per-path lock for note_a while saving note_b on another thread.
    let lock_a = state.note_path_locks.lock_for(&path_a);
    let _guard_a = lock_a.lock().unwrap();

    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let st = Arc::clone(&state);
    let p_b = path_b.clone();
    let worker = std::thread::spawn(move || {
        let resp = st.dispatch(&req(
            "saveFile",
            json!([p_b.to_string_lossy(), "note-b-body", "UTF-8"]),
        ));
        let _ = done_tx.send(resp.ok);
    });

    assert!(
        done_rx
            .recv_timeout(std::time::Duration::from_secs(3))
            .expect("saveFile to a different path must not block on note_a's lock"),
        "saveFile for note_b must succeed"
    );
    worker.join().unwrap();
    drop(_guard_a);
    assert_eq!(std::fs::read_to_string(&path_b).unwrap(), "note-b-body");

    let _ = std::fs::remove_dir_all(root);
}
