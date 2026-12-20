use super::super::*;
use super::{req, temp_env};
use std::time::Duration;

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
fn run_program_policy_denies_shell_host_asks_unknown_and_allows_approved() {
    let (root, state) = temp_env("policy-program");

    // 1. Unapproved shell host interpreter must be Deny and not executed
    let denied_prog = concat!("power", "shell.exe");
    let denied = state.dispatch(&req(
        "runProgramAsync",
        json!(["req-ps", denied_prog, ["-Command", "echo hi"], ""]),
    ));
    assert!(denied.ok);
    let denied_val = denied.result.unwrap();
    assert_eq!(denied_val["allowed"], false);
    assert_eq!(denied_val["decision"]["verdict"], "deny");

    // 2. Unapproved non-denied program must be Ask and not executed
    let asked = state.dispatch(&req(
        "runProgramAsync",
        json!(["req-git", "git", ["--version"], ""]),
    ));
    assert!(asked.ok);
    let asked_val = asked.result.unwrap();
    assert_eq!(asked_val["allowed"], false);
    assert_eq!(asked_val["decision"]["verdict"], "ask");

    // 3. Approve program and verify execution is allowed and persists to trust-registry.json
    let approved = state.dispatch(&req("approveProgram", json!(["where.exe"])));
    assert!(approved.ok);
    assert!(root.join("trust-registry.json").exists());

    let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
    state.set_event_sender(Arc::new(move |ev| {
        let _ = tx.send(ev);
    }));
    let allowed = state.dispatch(&req(
        "runProgramAsync",
        json!(["req-where", "where.exe", ["cmd.exe"], ""]),
    ));
    assert!(allowed.ok);
    let allowed_val = allowed.result.unwrap();
    assert_eq!(allowed_val["allowed"], true);
    assert_eq!(allowed_val["decision"]["verdict"], "allow");

    let ev = rx
        .recv_timeout(Duration::from_secs(5))
        .expect("cli:result event");
    assert_eq!(ev.topic, "cli:result");
    assert_eq!(ev.payload["reqId"], "req-where");
    assert_eq!(ev.payload["result"]["exitCode"], 0);

    // 4. Policy audit log must record all 3 evaluations
    let audit = state.dispatch(&req("getPolicyAuditLog", json!([])));
    assert!(audit.ok);
    let entries = audit.result.unwrap();
    let arr = entries.as_array().expect("audit log array");
    assert!(arr.len() >= 3);
    assert_eq!(arr[0]["verdict"], "deny");
    assert_eq!(arr[1]["verdict"], "ask");
    assert_eq!(arr[2]["verdict"], "allow");

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn shell_pipe_rpc_enforces_policy_audit_and_evasion_blocks() {
    let (root, state) = temp_env("policy-shell-pipe");

    // 1. Unapproved shell syntax / cmd.exe built-in must be Deny on both sync and async.
    let sync_shell = state.dispatch(&req("runCommandFilter", json!(["echo hi", ""])));
    assert!(sync_shell.ok);
    let sync_shell_val = sync_shell.result.unwrap();
    assert_eq!(sync_shell_val["allowed"], false);
    assert_eq!(sync_shell_val["decision"]["verdict"], "deny");
    assert_eq!(sync_shell_val["decision"]["subject"], "cmd.exe");
    assert_eq!(sync_shell_val["exitCode"], 126);

    let async_shell = state.dispatch(&req(
        "runCommandFilterAsync",
        json!(["req-shell", "findstr a | sort", "a\nb\n"]),
    ));
    assert!(async_shell.ok);
    let async_shell_val = async_shell.result.unwrap();
    assert_eq!(async_shell_val["allowed"], false);
    assert_eq!(async_shell_val["decision"]["verdict"], "deny");
    assert_eq!(async_shell_val["decision"]["subject"], "cmd.exe");

    // 2. Unapproved direct program must be Ask and not executed.
    let ask_sync = state.dispatch(&req(
        "runCommandFilter",
        json!(["findstr /i world", "hello\nworld\n"]),
    ));
    assert!(ask_sync.ok);
    let ask_sync_val = ask_sync.result.unwrap();
    assert_eq!(ask_sync_val["allowed"], false);
    assert_eq!(ask_sync_val["decision"]["verdict"], "ask");
    assert_eq!(ask_sync_val["decision"]["subject"], "findstr");

    // 3. Blocklist-evasion inputs must be rejected even before or after approval.
    let evasion_caret = state.dispatch(&req("runCommandFilter", json!(["f^ormat C:", ""])));
    assert!(evasion_caret.ok);
    let evasion_caret_val = evasion_caret.result.unwrap();
    assert_eq!(evasion_caret_val["allowed"], false);
    assert_eq!(evasion_caret_val["decision"]["verdict"], "deny");

    let _ = state.dispatch(&req("approveProgram", json!(["format"])));
    let evasion_ws = state.dispatch(&req("runCommandFilter", json!(["format  C:", ""])));
    assert!(evasion_ws.ok);
    let evasion_ws_val = evasion_ws.result.unwrap();
    assert_eq!(evasion_ws_val["allowed"], false);
    assert_eq!(evasion_ws_val["exitCode"], 126);

    // 4. Explicitly approved direct program executes on both sync and async without cmd.exe.
    let approved = state.dispatch(&req("approveProgram", json!(["findstr"])));
    assert!(approved.ok);

    let ok_sync = state.dispatch(&req(
        "runCommandFilter",
        json!(["findstr /i world", "hello\nworld\nbye\n"]),
    ));
    assert!(ok_sync.ok);
    let ok_sync_val = ok_sync.result.unwrap();
    assert_eq!(ok_sync_val["exitCode"], 0);
    assert!(ok_sync_val["output"].as_str().unwrap().contains("world"));

    let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
    state.set_event_sender(Arc::new(move |ev| {
        let _ = tx.send(ev);
    }));
    let ok_async = state.dispatch(&req(
        "runCommandFilterAsync",
        json!(["req-findstr", "findstr /i world", "hello\nworld\nbye\n"]),
    ));
    assert!(ok_async.ok);
    let ok_async_val = ok_async.result.unwrap();
    assert_eq!(ok_async_val["allowed"], true);
    assert_eq!(ok_async_val["decision"]["verdict"], "allow");

    let ev = rx.recv_timeout(Duration::from_secs(5)).expect("cli:result");
    assert_eq!(ev.topic, "cli:result");
    assert_eq!(ev.payload["reqId"], "req-findstr");
    assert_eq!(ev.payload["result"]["exitCode"], 0);
    assert!(ev.payload["result"]["output"]
        .as_str()
        .unwrap()
        .contains("world"));

    // 5. Policy audit log must record all shell pipe evaluations.
    let audit = state.dispatch(&req("getPolicyAuditLog", json!([])));
    assert!(audit.ok);
    let entries = audit.result.unwrap();
    let arr = entries.as_array().expect("audit log array");
    assert!(
        arr.len() >= 6,
        "expected >= 6 audit entries, got {}",
        arr.len()
    );
    assert_eq!(arr[0]["verdict"], "deny");
    assert_eq!(arr[1]["verdict"], "deny");
    assert_eq!(arr[2]["verdict"], "ask");
    assert_eq!(arr[3]["verdict"], "deny");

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
fn filesystem_rpc_handlers_reject_unc_device_and_ads_paths() {
    let (root, state) = temp_env("rpc-path-validation");
    let bad_paths = [
        r"\\127.0.0.1\share\marker",
        r"\\?\C:\note.md",
        r"C:\notes\doc.md:stream",
    ];

    for bad in bad_paths {
        let cases: [(&str, Value); 16] = [
            ("scanFolderFiles", json!([bad])),
            ("saveFile", json!([bad, "body", "UTF-8"])),
            ("saveFileChecked", json!([bad, "body", "UTF-8", ""])),
            ("saveFileCheckedAsync", json!([bad, "body", "UTF-8", ""])),
            (
                "createNoteInFolder",
                json!(["body", "UTF-8", "note.md", bad]),
            ),
            ("resolveDroppedFile", json!(["note.md", 0, 0, bad])),
            ("watchActiveFile", json!([bad])),
            ("searchScraps", json!(["query", 10, "", [bad]])),
            ("scrapFilterOptions", json!([[bad]])),
            ("printSavePdf", json!([{}, bad])),
            ("validateWhisperModelFile", json!([bad])),
            ("transcribeVoiceCache", json!([bad, "{}"])),
            ("retryVoiceCacheAsync", json!(["req-1", bad, "{}"])),
            ("keepVoiceCache", json!([bad])),
            ("discardVoiceCache", json!([bad])),
            ("ptyDetectGate", json!([bad])),
        ];
        for (method, params) in cases {
            let resp = state.dispatch(&req(method, params));
            assert!(
                !resp.ok,
                "expected {method} to reject invalid path {bad:?}, got ok: {:?}",
                resp.result
            );
        }
    }

    // Voice cache RPC handlers also reject valid local paths outside voice-cache.
    let outside = root.join("outside.wav");
    std::fs::write(&outside, b"outside").expect("write outside");
    let outside_str = outside.to_string_lossy().into_owned();
    for (method, params) in [
        ("transcribeVoiceCache", json!([&outside_str, "{}"])),
        ("retryVoiceCacheAsync", json!(["req-2", &outside_str, "{}"])),
        ("keepVoiceCache", json!([&outside_str])),
        ("discardVoiceCache", json!([&outside_str])),
    ] {
        let resp = state.dispatch(&req(method, params));
        assert!(
            !resp.ok,
            "expected {method} to reject out-of-cache path, got ok: {:?}",
            resp.result
        );
    }
    assert!(outside.exists());
    assert!(!outside.with_extension("kept").exists());

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn keep_voice_cache_returns_rel_path_and_file_url_for_note_dir_and_cache_fallback() {
    use base64::Engine as _;
    let (root, state) = temp_env("keep-voice-cache-contract");
    let note_dir = root.join("notes");
    std::fs::create_dir_all(&note_dir).expect("create note dir");
    let note_file = note_dir.join("meeting.md");
    std::fs::write(&note_file, "hello").expect("write note");
    state.set_active_note_dir_from_file(&note_file);

    let wav = speech::encode_wav_pcm16(&[1, 2, 3, 4], 16_000, 1);
    let b64 = base64::engine::general_purpose::STANDARD.encode(&wav);
    let cached = speech::save_audio_to_cache(&state.env.data_dir, &b64, "audio/wav").expect("save");
    let cached_str = cached.to_string_lossy().into_owned();

    // 1. Without noteDir: marks .kept and returns { relPath: "", fileUrl: "file://..." }.
    let kept_resp = state.dispatch(&req("keepVoiceCache", json!([&cached_str, ""])));
    assert!(
        kept_resp.ok,
        "keepVoiceCache without noteDir failed: {:?}",
        kept_resp.error
    );
    let kept_val = kept_resp.result.expect("result");
    assert_eq!(kept_val["relPath"], json!(""));
    assert!(
        kept_val["fileUrl"]
            .as_str()
            .unwrap_or("")
            .starts_with("file://"),
        "expected fileUrl, got {kept_val:?}"
    );
    assert!(cached.with_extension("kept").is_file());

    // 2. With authorized noteDir: copies into noteDir/assets and returns { relPath, fileUrl }.
    let note_dir_str = note_dir.to_string_lossy().into_owned();
    let copy_resp = state.dispatch(&req("keepVoiceCache", json!([&cached_str, &note_dir_str])));
    assert!(
        copy_resp.ok,
        "keepVoiceCache with noteDir failed: {:?}",
        copy_resp.error
    );
    let copy_val = copy_resp.result.expect("result");
    let rel_path = copy_val["relPath"].as_str().unwrap_or("");
    assert!(rel_path.starts_with("./assets/"), "relPath={rel_path}");
    assert!(
        copy_val["fileUrl"]
            .as_str()
            .unwrap_or("")
            .starts_with("file://"),
        "copy_val={copy_val:?}"
    );
    assert!(note_dir.join(rel_path.trim_start_matches("./")).is_file());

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
fn get_speech_status_rpc_rejects_unsafe_custom_model_paths_and_allows_local_file() {
    let (root, state) = temp_env("rpc-speech-status-custom-path");
    let invalid_paths = [
        "",
        "   ",
        r"\\127.0.0.1\share\model.gguf",
        "//127.0.0.1/share/model.gguf",
        r"\\.\pipe\x",
        r"\\?\C:\model.gguf",
        r"\??\C:\x",
        "C:\\m.gguf\0bad",
        r"C:\m.gguf:stream",
    ];

    for bad in invalid_paths {
        let voice_cfg = json!({
            "whisper": {
                "model": "custom-path",
                "modelPath": bad,
            }
        })
        .to_string();
        let resp = state.dispatch(&req("getSpeechStatus", json!([voice_cfg])));
        assert!(
            resp.ok,
            "expected getSpeechStatus to succeed safely for {bad:?}, got err: {:?}",
            resp.error
        );
        let result = resp.result.expect("getSpeechStatus result");
        assert_eq!(
            result.pointer("/local/modelInstalled"),
            Some(&json!(false)),
            "expected modelInstalled=false for invalid path {bad:?}"
        );
        assert_eq!(
            result["available"],
            json!(false),
            "expected available=false for invalid path {bad:?}"
        );
    }

    let local_model = root.join("local-custom.gguf");
    std::fs::write(&local_model, [0u8; 2048]).expect("write local custom model");
    let valid_cfg = json!({
        "whisper": {
            "model": "custom-path",
            "modelPath": local_model.to_string_lossy(),
        }
    })
    .to_string();
    let resp = state.dispatch(&req("getSpeechStatus", json!([valid_cfg])));
    assert!(resp.ok, "getSpeechStatus failed: {:?}", resp.error);
    let result = resp.result.expect("getSpeechStatus result");
    assert_eq!(
        result.pointer("/local/modelInstalled"),
        Some(&json!(true)),
        "expected modelInstalled=true for existing local model file"
    );

    let _ = std::fs::remove_dir_all(root);
}
