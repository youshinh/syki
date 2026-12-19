#[allow(unused_imports)]
use super::*;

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
