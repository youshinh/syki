use super::super::*;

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
