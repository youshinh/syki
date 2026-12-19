use super::*;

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
