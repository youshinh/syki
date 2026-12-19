#[allow(unused_imports)]
use super::*;

#[test]
fn cached_tray_resident_loads_at_startup_and_updates_via_host_handle() {
    let dir = std::env::temp_dir().join(format!("syki_tray_cache_test_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp dir");

    // Missing config defaults to true.
    let tray_default = read_startup_config_snapshot(&dir).tray_resident;
    assert!(tray_default);

    // Explicit false in config.json is loaded at startup.
    std::fs::write(
        dir.join("config.json"),
        r#"{"general":{"trayResident":false}}"#,
    )
    .unwrap();
    let tray_false = read_startup_config_snapshot(&dir).tray_resident;
    assert!(!tray_false);

    let shared_tray = Arc::new(AtomicBool::new(tray_false));
    let handle = HostHandle {
        event_sender: Arc::new(|_| {}),
        task_guard: ActiveTaskGuard::new(),
        hwnd_raw: 0,
        hotkey_main: Arc::new(Mutex::new("Ctrl+Alt+M".to_string())),
        hotkey_qc: Arc::new(Mutex::new("Ctrl+Shift+Q".to_string())),
        frontend_ready: Arc::new(FrontendReadySignal::new()),
        tray_resident: Arc::clone(&shared_tray),
        on_detach: Arc::new(Mutex::new(None)),
        reattach_cache: Arc::new(Mutex::new(CachedReattachState::default())),
    };
    assert!(!handle.is_tray_resident());

    // HostHandle::set_tray_resident updates the shared cache without touching disk.
    handle.set_tray_resident(true);
    assert!(shared_tray.load(Ordering::Acquire));
    assert!(handle.is_tray_resident());

    // saveConfig via CoreState updates HostHandle's cached trayResident flag.
    let dispatcher = crate::rpc_dispatch::CoreState::new(
        syki_core::rpc::RuntimeEnv {
            data_dir: dir.clone(),
            instance_id: "tray-test".to_string(),
        },
        None,
    );
    dispatcher.set_host_handle(handle.clone());
    let req = RpcRequest {
        id: "tray-1".to_string(),
        method: "saveConfig".to_string(),
        params: serde_json::json!([r#"{"general":{"trayResident":false}}"#]),
    };
    let resp = dispatcher.dispatch(&req);
    assert!(resp.ok, "saveConfig should succeed: {:?}", resp.error);
    assert!(
        !shared_tray.load(Ordering::Acquire),
        "saveConfig must update cached trayResident to false"
    );

    let req_omitted = RpcRequest {
        id: "tray-2".to_string(),
        method: "saveConfig".to_string(),
        params: serde_json::json!([r#"{"general":{"language":"ja"}}"#]),
    };
    let resp2 = dispatcher.dispatch(&req_omitted);
    assert!(resp2.ok);
    assert!(
        shared_tray.load(Ordering::Acquire),
        "omitted trayResident defaults to true"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn early_startup_input_buffers_text_surrogates_backspace_and_shortcuts() {
    let mut buf = EarlyStartupInput::default();
    assert!(buf.take_payload_json().is_none());

    for unit in "ab".encode_utf16() {
        buf.push_utf16_unit(unit);
    }
    buf.push_utf16_unit(0x0008); // Backspace deletes 'b'
    buf.push_utf16_unit(b'\r' as u16); // CR becomes '\n'
    for unit in "あ😀".encode_utf16() {
        buf.push_utf16_unit(unit);
    }
    buf.pending_voice = true;
    buf.pending_new_tab = true;

    let raw = buf.take_payload_json().expect("payload should exist");
    let parsed: serde_json::Value = serde_json::from_str(&raw).expect("valid json");
    assert_eq!(parsed["topic"], "startup:early_input");
    assert_eq!(parsed["payload"]["chars"], "a\nあ😀");
    assert_eq!(parsed["payload"]["voice"], true);
    assert_eq!(parsed["payload"]["newTab"], true);
    assert!(buf.take_payload_json().is_none());
}

#[test]
fn detached_reattach_hidden_attach_reveals_and_flushes_early_input_on_app_ready() {
    let coord = PreloadCoordinator::new();
    let early_input = RefCell::new(EarlyStartupInput::default());
    let event_queue: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());
    let event_pump_scheduled = AtomicBool::new(false);

    // WM_APP_ACTIVATE reveals Win32 frame immediately and attaches WebView2 with visible = false.
    let gen = coord
        .try_begin_attach(false)
        .expect("detached activate attach should start");
    assert!(!coord.effective_visible(gen));

    // User types while WebView2 initializes (frontend_ready == false).
    for unit in "hi".encode_utf16() {
        early_input.borrow_mut().push_utf16_unit(unit);
    }
    early_input.borrow_mut().pending_new_tab = true;

    assert!(coord.deliver(gen, "window.__sykiPreload = {};".to_string()));
    let ready = coord
        .mark_attach_ready(gen)
        .expect("preload should be ready");
    coord.finish_attach(gen, true);
    assert!(
        !ready.visible,
        "controller stays hidden until app_ready so EarlyStartupInput keeps focus"
    );

    // app_ready fires: reveals controller, hands off focus, and flushes startup:early_input.
    let mut reveal_and_focus_calls = 0usize;
    let mut pump_posts = 0usize;
    let revealed = run_app_ready_reveal_and_flush(
        true,
        &early_input,
        &event_queue,
        &event_pump_scheduled,
        || reveal_and_focus_calls += 1,
        || pump_posts += 1,
    );
    assert!(revealed);
    assert_eq!(reveal_and_focus_calls, 1);
    assert_eq!(pump_posts, 1);
    assert!(early_input.borrow_mut().take_payload_json().is_none());

    let queued = event_queue
        .lock()
        .unwrap()
        .pop_front()
        .expect("startup:early_input must be enqueued");
    let parsed: serde_json::Value = serde_json::from_str(&queued).expect("valid json");
    assert_eq!(parsed["topic"], "startup:early_input");
    assert_eq!(parsed["payload"]["chars"], "hi");
    assert_eq!(parsed["payload"]["newTab"], true);
}

#[test]
fn reentrant_activate_preserves_hidden_attach_until_readiness_and_clears_stale_early_input() {
    let coord = PreloadCoordinator::new();
    let early_input = RefCell::new(EarlyStartupInput::default());
    let event_queue: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());
    let event_pump_scheduled = AtomicBool::new(false);

    // 1. WM_APP_ENSURE_ATTACHED begins hidden attach; WM_APP_ACTIVATE arrives re-entrantly.
    let g_hidden = coord
        .try_begin_attach(false)
        .expect("ensure_attached should start");
    assert!(coord.deliver(g_hidden, "window.__sykiPreload = {};".to_string()));
    // Re-entrant attach_webview_controller(..., false, PreloadSource::BuildFresh) returns early (None).
    // WM_APP_ACTIVATE must NOT upgrade visibility before frontend_ready so Boot Membrane stays
    // visible and hwnd keeps focus for early keystroke buffering.
    assert!(coord.try_begin_attach(false).is_none());
    assert!(
        !coord.effective_visible(g_hidden),
        "re-entrant WM_APP_ACTIVATE must leave effective_visible false while attach is in flight"
    );

    // User types while attach finishes before app_ready.
    for unit in "abc".encode_utf16() {
        early_input.borrow_mut().push_utf16_unit(unit);
    }
    early_input.borrow_mut().pending_voice = true;

    let ready = coord
        .mark_attach_ready(g_hidden)
        .expect("hidden preload should complete");
    coord.finish_attach(g_hidden, true);
    assert!(
        !ready.visible,
        "controller must stay hidden until app_ready / uiReady"
    );

    // Once app_ready arrives on the visible window, flush_early_startup_and_reveal reveals
    // WebView2, transfers focus, and flushes buffered keystrokes.
    let mut reveal_calls = 0usize;
    let mut pump_posts = 0usize;
    let revealed = run_app_ready_reveal_and_flush(
        true,
        &early_input,
        &event_queue,
        &event_pump_scheduled,
        || reveal_calls += 1,
        || pump_posts += 1,
    );
    assert!(revealed);
    assert_eq!(reveal_calls, 1);
    assert_eq!(pump_posts, 1);
    let queued = event_queue
        .lock()
        .unwrap()
        .pop_front()
        .expect("startup:early_input must be enqueued on app_ready");
    let parsed: serde_json::Value = serde_json::from_str(&queued).expect("valid json");
    assert_eq!(parsed["topic"], "startup:early_input");
    assert_eq!(parsed["payload"]["chars"], "abc");
    assert_eq!(parsed["payload"]["voice"], true);

    // 2. Keystrokes buffered before app_ready are discarded on hide/detach and never replayed.
    let stale_input = RefCell::new(EarlyStartupInput::default());
    let stale_queue: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());
    let stale_pump_scheduled = AtomicBool::new(false);
    for unit in "stale".encode_utf16() {
        stale_input.borrow_mut().push_utf16_unit(unit);
    }
    stale_input.borrow_mut().pending_voice = true;
    stale_input.borrow_mut().clear();

    let mut stale_reveal_calls = 0usize;
    let mut stale_pump_posts = 0usize;
    let stale_revealed = run_app_ready_reveal_and_flush(
        false,
        &stale_input,
        &stale_queue,
        &stale_pump_scheduled,
        || stale_reveal_calls += 1,
        || stale_pump_posts += 1,
    );
    assert!(!stale_revealed);
    assert_eq!(stale_reveal_calls, 0);
    assert_eq!(stale_pump_posts, 0);
    assert!(stale_queue.lock().unwrap().is_empty());
}

#[test]
fn boot_membrane_palette_matches_css_tokens_for_ink_and_paper() {
    let default_pal = BootMembranePalette::from_config_value(None);
    assert!(default_pal.dark_title_bar);
    assert_eq!(default_pal.bg_editor, COLORREF(0x001E_1E1E));
    assert_eq!(default_pal.bg_header, COLORREF(0x0026_2525));
    // Dark Olive status bar (#3b442b -> BGR 0x002B_443B)
    assert_eq!(default_pal.bg_statusbar, COLORREF(0x002B_443B));

    let blue_cfg: serde_json::Value =
        serde_json::from_str(r#"{"general":{"theme":"blue"}}"#).unwrap();
    let blue_pal = BootMembranePalette::from_config_value(Some(&blue_cfg));
    assert!(blue_pal.dark_title_bar);
    // Classic Blue status bar (#0074c2 -> BGR 0x00C2_7400)
    assert_eq!(blue_pal.bg_statusbar, COLORREF(0x00C2_7400));

    let paper_cfg: serde_json::Value =
        serde_json::from_str(r#"{"appearance":{"look":"paper","accent":"vermilion"}}"#).unwrap();
    let paper_pal = BootMembranePalette::from_config_value(Some(&paper_cfg));
    assert!(!paper_pal.dark_title_bar);
    // Paper bg (#fbfbf9 -> BGR 0x00F9_FBFB) and neutral paper status bar (#ecece7 -> BGR 0x00E7_ECEC)
    assert_eq!(paper_pal.bg_editor, COLORREF(0x00F9_FBFB));
    assert_eq!(paper_pal.bg_statusbar, COLORREF(0x00E7_ECEC));
}

#[test]
fn boot_membrane_view_composes_restored_note_live_typing_backspace_and_ctrl_n() {
    let snap = BootMembraneSnapshot {
        title: "2026-12-17.md".to_string(),
        content: "Line 1\nLine 2".to_string(),
        palette: BootMembranePalette::from_config_value(None),
        font_px: 14,
    };
    let mut early = EarlyStartupInput::default();

    // Initial frame before any typing: shows restored note and line numbers 1..=2.
    let v0 = compose_boot_membrane_view(&snap, &early, 20);
    assert_eq!(v0.title, "2026-12-17.md");
    assert_eq!(v0.first_line_number, 1);
    assert_eq!(v0.lines, vec!["Line 1".to_string(), "Line 2".to_string()]);

    // User types "\nHello!" + Backspace while WebView2 is still booting -> live echo!
    for unit in "\rHello!".encode_utf16() {
        early.push_utf16_unit(unit);
    }
    early.push_utf16_unit(0x08); // Backspace deletes '!'
    let v1 = compose_boot_membrane_view(&snap, &early, 20);
    assert_eq!(
        v1.lines,
        vec![
            "Line 1".to_string(),
            "Line 2".to_string(),
            "Hello".to_string()
        ]
    );

    // User presses Ctrl+N before app_ready -> immediately presents Untitled buffer.
    early.pending_new_tab = true;
    early.chars.clear();
    for unit in "New note".encode_utf16() {
        early.push_utf16_unit(unit);
    }
    let v2 = compose_boot_membrane_view(&snap, &early, 20);
    assert_eq!(v2.title, "Untitled");
    assert_eq!(v2.first_line_number, 1);
    assert_eq!(v2.lines, vec!["New note".to_string()]);
}

#[test]
fn boot_membrane_clear_text_buffers_shrinks_and_preserves_palette() {
    let palette = BootMembranePalette::from_config_value(None);
    let mut snap = BootMembraneSnapshot {
        title: "2026-12-17.md".to_string(),
        content: "x".repeat(BOOT_MEMBRANE_MAX_PREVIEW_BYTES),
        palette,
        font_px: 15,
    };
    assert!(snap.content.capacity() >= BOOT_MEMBRANE_MAX_PREVIEW_BYTES);

    snap.clear_text_buffers();

    assert!(snap.title.is_empty());
    assert_eq!(snap.title.capacity(), 0);
    assert!(snap.content.is_empty());
    assert_eq!(snap.content.capacity(), 0);
    assert_eq!(snap.palette, palette);
    assert_eq!(snap.font_px, 15);

    let view = compose_boot_membrane_view(&snap, &EarlyStartupInput::default(), 20);
    assert_eq!(view.title, "");
    assert_eq!(view.lines, vec![String::new()]);
}

#[test]
fn boot_membrane_draw_text_skips_empty_utf16_slices() {
    let palette = BootMembranePalette::from_config_value(None);
    let mut snap = BootMembraneSnapshot {
        title: "2026-12-18.md".to_string(),
        content: "detached body".to_string(),
        palette,
        font_px: 15,
    };
    snap.clear_text_buffers();
    let view = compose_boot_membrane_view(&snap, &EarlyStartupInput::default(), 20);
    assert!(view.title.is_empty());

    let mut draw_calls = 0usize;
    let title_drawn = draw_utf16_text_if_non_empty(&view.title, |_| {
        draw_calls += 1;
    });
    assert!(!title_drawn);
    assert_eq!(draw_calls, 0);

    let empty_stat_drawn = draw_utf16_text_if_non_empty("", |_| {
        draw_calls += 1;
    });
    assert!(!empty_stat_drawn);
    assert_eq!(draw_calls, 0);

    // SAFETY: Empty text returns before calling Win32 DrawTextW, so HDC::default() is never dereferenced.
    let mut rc = RECT::default();
    let gdi_empty_drawn = unsafe {
        draw_boot_membrane_text(
            HDC::default(),
            &view.title,
            &mut rc,
            DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
        )
    };
    assert!(!gdi_empty_drawn);

    let mut captured_wide: Vec<u16> = Vec::new();
    let non_empty_drawn = draw_utf16_text_if_non_empty("メモ.md", |wide| {
        draw_calls += 1;
        captured_wide.extend_from_slice(wide);
    });
    assert!(non_empty_drawn);
    assert_eq!(draw_calls, 1);
    assert_eq!(captured_wide, "メモ.md".encode_utf16().collect::<Vec<_>>());
}

#[test]
fn detached_reattach_passes_cached_config_json_seed_to_build_preload_script() {
    let dir = std::env::temp_dir().join(format!("syki_reattach_seed_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp dir");

    let cfg_raw = r#"{"appearance":{"look":"paper","accent":"blue"},"general":{"fontSize":16,"trayResident":false}}"#;
    std::fs::write(dir.join("config.json"), cfg_raw).unwrap();
    std::fs::write(
        dir.join("session.json"),
        r#"{"activeTabId":"t1","tabs":[{"id":"t1","title":"Cached.md","content":"hello cached"}]}"#,
    )
    .unwrap();

    let startup_cfg = read_startup_config_snapshot(&dir);
    let (boot_membrane, session_meta) =
        read_boot_membrane_snapshot(&dir, startup_cfg.parsed_val.as_ref(), None);
    let cache = CachedReattachState::from_startup(&startup_cfg, boot_membrane, session_meta);
    assert_eq!(cache.config_json.as_deref(), Some(cfg_raw));
    assert_eq!(cache.boot_membrane.title, "Cached.md");
    assert_eq!(cache.boot_membrane.content, "hello cached");
    assert!(!cache.boot_membrane.palette.dark_title_bar);
    assert_eq!(cache.boot_membrane.font_px, 16);

    // Delete config.json on disk to prove detached reattach passes PreloadSeed.config_json
    // as Some(...) and build_preload_script_with_seed reuses it without reading config.json.
    std::fs::remove_file(dir.join("config.json")).unwrap();
    let perf = Some(serde_json::json!({ "startup": { "backgroundSyncDelayMs": 50 } }));
    let seed = cache.build_preload_seed(perf);
    assert_eq!(seed.config_json, Some(Some(cfg_raw.to_string())));

    let script = build_preload_script_with_seed(&dir, Some(&seed));
    let first_line = script.lines().next().unwrap_or("");
    let json_str = first_line
        .strip_prefix("window.__sykiPreload = ")
        .and_then(|s| s.strip_suffix(';'))
        .expect("valid preload assignment");
    let parsed: serde_json::Value = serde_json::from_str(json_str).expect("valid json");
    assert_eq!(parsed["config"].as_str(), Some(cfg_raw));
    assert_eq!(parsed["perf"]["startup"]["backgroundSyncDelayMs"], 50);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn reattach_cache_updates_on_save_and_async_refreshes_on_external_disk_edits() {
    let dir = std::env::temp_dir().join(format!("syki_reattach_refresh_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp dir");

    let cfg_v1 = r#"{"appearance":{"look":"ink","accent":"olive"},"general":{"trayResident":true,"fontSize":14}}"#;
    let sess_v1 =
        r#"{"activeTabId":"t1","tabs":[{"id":"t1","title":"Note1.md","content":"v1 body"}]}"#;
    std::fs::write(dir.join("config.json"), cfg_v1).unwrap();
    std::fs::write(dir.join("session.json"), sess_v1).unwrap();

    let startup_cfg = read_startup_config_snapshot(&dir);
    let (boot_membrane, session_meta) =
        read_boot_membrane_snapshot(&dir, startup_cfg.parsed_val.as_ref(), None);
    let cache = Arc::new(Mutex::new(CachedReattachState::from_startup(
        &startup_cfg,
        boot_membrane,
        session_meta,
    )));
    let tray_resident = Arc::new(AtomicBool::new(startup_cfg.tray_resident));

    // 1. Unchanged metadata on wake -> no-op refresh.
    let noop = refresh_reattach_cache_if_stale(&dir, &cache, &tray_resident);
    assert!(noop.config_changed.is_none());
    assert!(!noop.boot_membrane_updated);

    // 2. Active-use saveConfig / saveSessionDelta update cache in-place via HostHandle.
    let handle = HostHandle {
        event_sender: Arc::new(|_| {}),
        task_guard: ActiveTaskGuard::new(),
        hwnd_raw: 0,
        hotkey_main: Arc::new(Mutex::new("Ctrl+Alt+M".to_string())),
        hotkey_qc: Arc::new(Mutex::new("Ctrl+Shift+Q".to_string())),
        frontend_ready: Arc::new(FrontendReadySignal::new()),
        tray_resident: Arc::clone(&tray_resident),
        on_detach: Arc::new(Mutex::new(None)),
        reattach_cache: Arc::clone(&cache),
    };
    let cfg_v2 = r#"{"appearance":{"look":"paper","accent":"blue"},"general":{"trayResident":false,"fontSize":18}}"#;
    std::fs::write(dir.join("config.json"), cfg_v2).unwrap();
    handle.update_cached_config(cfg_v2, &dir.join("config.json"));
    assert!(!tray_resident.load(Ordering::Acquire));
    {
        let guard = cache.lock().unwrap();
        assert_eq!(guard.config_json.as_deref(), Some(cfg_v2));
        assert!(!guard.boot_membrane.palette.dark_title_bar);
        assert_eq!(guard.boot_membrane.font_px, 18);
    }

    let sess_v2 =
        r#"{"activeTabId":"t2","tabs":[{"id":"t2","title":"Note2.md","content":"v2 body"}]}"#;
    std::fs::write(dir.join("session.json"), sess_v2).unwrap();
    handle.update_cached_session_preview(
        Some(("Note2.md".to_string(), "v2 body".to_string())),
        &dir.join("session.json"),
    );
    {
        let guard = cache.lock().unwrap();
        assert_eq!(guard.boot_membrane.title, "Note2.md");
        assert_eq!(guard.boot_membrane.content, "v2 body");
    }
    // Metadata matches after in-process updates -> still no-op.
    let noop2 = refresh_reattach_cache_if_stale(&dir, &cache, &tray_resident);
    assert!(noop2.config_changed.is_none());
    assert!(!noop2.boot_membrane_updated);

    // 3. External edit to config.json and session.json while detached -> async refresh
    //    updates cached config_json, boot_membrane, tray_resident, and emits config_changed.
    let cfg_ext = r#"{"appearance":{"look":"ink","accent":"vermilion"},"general":{"trayResident":true,"fontSize":20},"extra":"changed-len"}"#;
    let sess_ext = r#"{"activeTabId":"t3","tabs":[{"id":"t3","title":"External.md","content":"edited outside syki"}]}"#;
    std::fs::write(dir.join("config.json"), cfg_ext).unwrap();
    std::fs::write(dir.join("session.json"), sess_ext).unwrap();

    let refreshed = refresh_reattach_cache_if_stale(&dir, &cache, &tray_resident);
    assert!(refreshed.boot_membrane_updated);
    assert_eq!(
        refreshed
            .config_changed
            .as_ref()
            .and_then(|v| v.pointer("/appearance/accent"))
            .and_then(|v| v.as_str()),
        Some("vermilion")
    );
    assert!(tray_resident.load(Ordering::Acquire));
    {
        let guard = cache.lock().unwrap();
        assert_eq!(guard.config_json.as_deref(), Some(cfg_ext));
        assert!(guard.boot_membrane.palette.dark_title_bar);
        assert_eq!(guard.boot_membrane.font_px, 20);
        assert_eq!(guard.boot_membrane.title, "External.md");
        assert_eq!(guard.boot_membrane.content, "edited outside syki");
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn startup_meta_captured_from_open_handles_without_path_restat() {
    let dir = std::env::temp_dir().join(format!("syki_startup_meta_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp dir");

    let cfg_raw = r#"{"appearance":{"look":"ink","accent":"olive"},"general":{"fontSize":15}}"#;
    let sess_raw =
        r#"{"activeTabId":"t1","tabs":[{"id":"t1","title":"Memo.md","content":"hello"}]}"#;
    std::fs::write(dir.join("config.json"), cfg_raw).unwrap();
    std::fs::write(dir.join("session.json"), sess_raw).unwrap();

    let startup_cfg = read_startup_config_snapshot(&dir);
    let (boot_membrane, session_meta) =
        read_boot_membrane_snapshot(&dir, startup_cfg.parsed_val.as_ref(), None);

    // Delete both files before constructing CachedReattachState::from_startup to prove
    // it reuses metadata captured from the open handles and performs zero path stats.
    std::fs::remove_file(dir.join("config.json")).unwrap();
    std::fs::remove_file(dir.join("session.json")).unwrap();

    let cache = CachedReattachState::from_startup(&startup_cfg, boot_membrane, session_meta);
    assert!(cache.config_meta.exists);
    assert_eq!(cache.config_meta.len, cfg_raw.len() as u64);
    assert!(cache.session_meta.exists);
    assert_eq!(cache.session_meta.len, sess_raw.len() as u64);

    let _ = std::fs::remove_dir_all(&dir);
}
