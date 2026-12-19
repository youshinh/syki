#[allow(unused_imports)]
use super::*;

#[test]
fn app_meta_config_and_session_roundtrip() {
    let (root, state) = temp_env("meta");
    assert!(state.dispatch(&req("getAppVersion", json!({}))).ok);
    assert!(state.dispatch(&req("uiReady", json!({}))).ok);
    let info = state.dispatch(&req("getAppInfo", json!({})));
    assert!(info.ok);
    assert_eq!(info.result.unwrap()["os"], "windows");

    let save_cfg = state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "language": "ja" } }]),
    ));
    assert!(save_cfg.ok);
    let got_cfg = state.dispatch(&req("getConfig", json!({})));
    let cfg_str = got_cfg.result.unwrap();
    let cfg_parsed: Value =
        serde_json::from_str(cfg_str.as_str().expect("getConfig returns JSON string")).unwrap();
    assert_eq!(cfg_parsed["general"]["language"], "ja");

    let save_sess = state.dispatch(&req(
        "saveSessionDeltaSync",
        json!([{
            "manifest": {
                "version": 2,
                "activeTabId": "tab-2",
                "tabs": [{ "id": "tab-2", "title": "note.md", "hasBuffer": false }]
            }
        }]),
    ));
    assert!(save_sess.ok);
    let got_sess = state.dispatch(&req("getSession", json!({})));
    let sess_str = got_sess.result.unwrap();
    let sess_parsed: Value =
        serde_json::from_str(sess_str.as_str().expect("getSession returns JSON string")).unwrap();
    assert_eq!(sess_parsed["activeTabId"], "tab-2");

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn save_session_delta_and_sync_round_trip_through_get_session() {
    let (root, state) = temp_env("session_delta");

    let delta1 = json!({
        "manifest": {
            "version": 2,
            "activeTabId": "tab-1",
            "tabCounter": 3,
            "tabs": [
                {
                    "id": "tab-1",
                    "title": "draft.md",
                    "path": "",
                    "isDirty": true,
                    "encoding": "UTF-8",
                    "cursorPos": 4,
                    "contentRev": 1,
                    "hasBuffer": true
                },
                {
                    "id": "tab-2",
                    "title": "clean.md",
                    "path": "C:\\notes\\clean.md",
                    "isDirty": false,
                    "encoding": "UTF-8",
                    "cursorPos": 0,
                    "contentRev": 0,
                    "hasBuffer": false
                }
            ]
        },
        "buffers": {
            "tab-1": "hello delta"
        },
        "removeBuffers": []
    });

    let save1 = state.dispatch(&req("saveSessionDelta", json!([delta1.to_string()])));
    assert!(save1.ok, "saveSessionDelta failed: {:?}", save1.error);

    let got1 = state.dispatch(&req("getSession", json!({})));
    assert!(got1.ok);
    let parsed1: Value =
        serde_json::from_str(got1.result.unwrap().as_str().expect("json string")).unwrap();
    assert_eq!(parsed1["activeTabId"], "tab-1");
    assert_eq!(parsed1["tabs"][0]["content"], "hello delta");
    assert!(parsed1["tabs"][1].get("content").is_none());

    // Update via saveSessionDeltaSync and verify buffer replacement + missing payload rejection.
    let delta2 = json!({
        "manifest": {
            "version": 2,
            "activeTabId": "tab-1",
            "tabCounter": 3,
            "tabs": [
                {
                    "id": "tab-1",
                    "title": "draft.md",
                    "path": "",
                    "isDirty": true,
                    "encoding": "UTF-8",
                    "cursorPos": 11,
                    "contentRev": 2,
                    "hasBuffer": true
                }
            ]
        },
        "buffers": {
            "tab-1": "updated sync"
        },
        "removeBuffers": ["tab-2"]
    });
    let save2 = state.dispatch(&req("saveSessionDeltaSync", json!([delta2])));
    assert!(save2.ok, "saveSessionDeltaSync failed: {:?}", save2.error);

    let got2 = state.dispatch(&req("getSession", json!({})));
    assert!(got2.ok);
    let parsed2: Value =
        serde_json::from_str(got2.result.unwrap().as_str().expect("json string")).unwrap();
    assert_eq!(parsed2["tabs"].as_array().unwrap().len(), 1);
    assert_eq!(parsed2["tabs"][0]["content"], "updated sync");

    let missing = state.dispatch(&req("saveSessionDelta", json!([])));
    assert!(!missing.ok);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn startup_file_is_consumed_once() {
    let (root, _) = temp_env("startup");
    let note = root.join("boot.md");
    std::fs::write(&note, "# Boot\n").expect("write");
    let env = RuntimeEnv {
        data_dir: root.clone(),
        instance_id: "test".to_string(),
    };
    let state = CoreState::new(env, Some(note));
    let first = state.dispatch(&req("getStartupFile", json!({})));
    assert!(first.ok);
    assert_eq!(first.result.unwrap()["content"], "# Boot\n");
    let second = state.dispatch(&req("getStartupFile", json!({})));
    assert!(second.ok);
    assert_eq!(second.result.unwrap(), Value::Null);
    let _ = std::fs::remove_dir_all(root);
}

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
fn append_edit_ledger_uses_cached_flag_updated_by_save_config() {
    let (root, state) = temp_env("edit-ledger-cache");

    // Disabled by default without reading config.json.
    let disabled = state.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"disabled-1"}"#]),
    ));
    assert!(disabled.ok);
    assert_eq!(disabled.result.as_ref().unwrap()["written"], false);
    assert_eq!(disabled.result.as_ref().unwrap()["reason"], "disabled");

    // Toggling general.editLedger=true via saveConfig updates the in-memory cache immediately.
    let saved_on = state.dispatch(&req(
        "saveConfig",
        json!([r#"{"general":{"editLedger":true}}"#]),
    ));
    assert!(saved_on.ok);

    // Remove config.json on disk to prove appendEditLedger does not call load_resolved_json().
    let _ = std::fs::remove_file(root.join("config.json"));
    let enabled = state.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"cached-on-1"}"#]),
    ));
    assert!(enabled.ok);
    assert_eq!(enabled.result.as_ref().unwrap()["written"], true);

    // Second append reuses cached dir-ready flag and appends cleanly.
    let enabled2 = state.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"cached-on-2"}"#]),
    ));
    assert!(enabled2.ok);
    assert_eq!(enabled2.result.as_ref().unwrap()["written"], true);
    let ledger_raw = std::fs::read_to_string(root.join("edit_ledger.jsonl")).unwrap();
    assert!(ledger_raw.contains("cached-on-1"));
    assert!(ledger_raw.contains("cached-on-2"));

    // Toggling general.editLedger=false via saveConfig disables appends immediately.
    let saved_off = state.dispatch(&req(
        "saveConfig",
        json!([r#"{"general":{"editLedger":false}}"#]),
    ));
    assert!(saved_off.ok);
    let disabled_again = state.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"disabled-2"}"#]),
    ));
    assert!(disabled_again.ok);
    assert_eq!(disabled_again.result.as_ref().unwrap()["written"], false);

    // Initializing a fresh CoreState picks up persisted general.editLedger=true from config.json.
    std::fs::write(
        root.join("config.json"),
        r#"{"general":{"editLedger":true}}"#,
    )
    .unwrap();
    let env = RuntimeEnv {
        data_dir: root.clone(),
        instance_id: "test".to_string(),
    };
    let state2 = CoreState::new(env, None);
    let _ = std::fs::remove_file(root.join("config.json"));
    let from_init = state2.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"init-on-1"}"#]),
    ));
    assert!(from_init.ok);
    assert_eq!(from_init.result.as_ref().unwrap()["written"], true);

    let _ = std::fs::remove_dir_all(root);
}
