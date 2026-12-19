use super::*;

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
