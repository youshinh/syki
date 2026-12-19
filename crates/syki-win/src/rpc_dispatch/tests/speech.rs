use super::*;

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
