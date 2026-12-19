#[allow(unused_imports)]
use super::*;

pub(crate) const BOOT_MEMBRANE_MAX_PREVIEW_BYTES: usize = 8192;

pub(super) const fn bgr_colorref(r: u8, g: u8, b: u8) -> COLORREF {
    COLORREF((r as u32) | ((g as u32) << 8) | ((b as u32) << 16))
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct BootMembranePalette {
    pub(super) dark_title_bar: bool,
    pub(super) bg_editor: COLORREF,
    pub(super) bg_header: COLORREF,
    pub(super) bg_statusbar: COLORREF,
    pub(super) fg_editor: COLORREF,
    pub(super) fg_muted: COLORREF,
    pub(super) fg_statusbar: COLORREF,
    pub(super) fg_caret: COLORREF,
    pub(super) webview_bg: COREWEBVIEW2_COLOR,
}

impl BootMembranePalette {
    pub(super) fn from_config_value(val: Option<&serde_json::Value>) -> Self {
        let look = val
            .and_then(|v| v.pointer("/appearance/look"))
            .and_then(|v| v.as_str())
            .unwrap_or("ink");
        let legacy_theme = val
            .and_then(|v| v.pointer("/general/theme"))
            .and_then(|v| v.as_str())
            .filter(|t| matches!(*t, "olive" | "blue" | "forest" | "charcoal"));
        let accent = val
            .and_then(|v| v.pointer("/appearance/accent"))
            .and_then(|v| v.as_str())
            .filter(|a| matches!(*a, "olive" | "blue" | "forest" | "charcoal" | "vermilion"))
            .or(legacy_theme)
            .unwrap_or("olive");

        if look == "paper" {
            Self {
                dark_title_bar: false,
                bg_editor: bgr_colorref(0xFB, 0xFB, 0xF9),
                bg_header: bgr_colorref(0xE6, 0xE6, 0xE1),
                bg_statusbar: bgr_colorref(0xEC, 0xEC, 0xE7),
                fg_editor: bgr_colorref(0x16, 0x17, 0x1B),
                fg_muted: bgr_colorref(0x62, 0x63, 0x6B),
                fg_statusbar: bgr_colorref(0x49, 0x4A, 0x52),
                fg_caret: bgr_colorref(0x16, 0x17, 0x1B),
                webview_bg: COREWEBVIEW2_COLOR {
                    A: 255,
                    R: 0xFB,
                    G: 0xFB,
                    B: 0xF9,
                },
            }
        } else {
            let (bg_statusbar, fg_statusbar) = match accent {
                "blue" => (
                    bgr_colorref(0x00, 0x74, 0xC2),
                    bgr_colorref(0xFF, 0xFF, 0xFF),
                ),
                "forest" => (
                    bgr_colorref(0x1F, 0x40, 0x37),
                    bgr_colorref(0xC4, 0xC7, 0xD0),
                ),
                "charcoal" => (
                    bgr_colorref(0x33, 0x33, 0x33),
                    bgr_colorref(0xC4, 0xC7, 0xD0),
                ),
                "vermilion" => (
                    bgr_colorref(0x47, 0x26, 0x1F),
                    bgr_colorref(0xC4, 0xC7, 0xD0),
                ),
                _ => (
                    bgr_colorref(0x3B, 0x44, 0x2B),
                    bgr_colorref(0xC4, 0xC7, 0xD0),
                ),
            };
            Self {
                dark_title_bar: true,
                bg_editor: bgr_colorref(0x1E, 0x1E, 0x1E),
                bg_header: bgr_colorref(0x25, 0x25, 0x26),
                bg_statusbar,
                fg_editor: bgr_colorref(0xE2, 0xE3, 0xE8),
                fg_muted: bgr_colorref(0x9D, 0x9D, 0x9D),
                fg_statusbar,
                fg_caret: bgr_colorref(0xFF, 0xFF, 0xFF),
                webview_bg: COREWEBVIEW2_COLOR {
                    A: 255,
                    R: 0x1E,
                    G: 0x1E,
                    B: 0x1E,
                },
            }
        }
    }
}

#[derive(Debug, Clone)]
pub(super) struct BootMembraneSnapshot {
    pub(super) title: String,
    pub(super) content: String,
    pub(super) palette: BootMembranePalette,
    pub(super) font_px: i32,
}

impl BootMembraneSnapshot {
    pub(super) fn clear_text_buffers(&mut self) {
        self.title.clear();
        self.title.shrink_to_fit();
        self.content.clear();
        self.content.shrink_to_fit();
    }
}

impl Default for BootMembraneSnapshot {
    fn default() -> Self {
        Self {
            title: "Untitled".to_string(),
            content: String::new(),
            palette: BootMembranePalette::from_config_value(None),
            font_px: 14,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct FileMetaStamp {
    pub(super) exists: bool,
    pub(super) modified: Option<std::time::SystemTime>,
    pub(super) len: u64,
}

impl FileMetaStamp {
    pub(super) fn from_metadata(meta: &std::fs::Metadata) -> Self {
        if meta.is_dir() {
            Self::default()
        } else {
            Self {
                exists: true,
                modified: meta.modified().ok(),
                len: meta.len(),
            }
        }
    }

    pub(super) fn from_file(file: &std::fs::File) -> Self {
        match file.metadata() {
            Ok(meta) => Self::from_metadata(&meta),
            Err(_) => Self::default(),
        }
    }

    pub(super) fn from_path(path: &std::path::Path) -> Self {
        match std::fs::metadata(path) {
            Ok(meta) => Self::from_metadata(&meta),
            Err(_) => Self::default(),
        }
    }
}

#[derive(Debug, Clone)]
pub(super) struct CachedReattachState {
    pub(super) config_json: Option<String>,
    pub(super) config_meta: FileMetaStamp,
    pub(super) session_meta: FileMetaStamp,
    pub(super) restore_session: bool,
    pub(super) boot_membrane: BootMembraneSnapshot,
}

impl Default for CachedReattachState {
    fn default() -> Self {
        Self {
            config_json: None,
            config_meta: FileMetaStamp::default(),
            session_meta: FileMetaStamp::default(),
            restore_session: true,
            boot_membrane: BootMembraneSnapshot::default(),
        }
    }
}

pub(super) fn parse_font_px_from_config_value(cfg_val: Option<&serde_json::Value>) -> i32 {
    cfg_val
        .and_then(|v| v.pointer("/general/fontSize"))
        .and_then(|v| v.as_i64())
        .map(|px| px.clamp(10, 32) as i32)
        .unwrap_or(14)
}

pub(super) fn parse_restore_session_from_config_value(cfg_val: Option<&serde_json::Value>) -> bool {
    cfg_val
        .and_then(|v| v.pointer("/general/restoreSession"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
}

impl CachedReattachState {
    pub(super) fn from_startup(
        startup_cfg: &StartupConfigSnapshot,
        boot_membrane: BootMembraneSnapshot,
        session_meta: FileMetaStamp,
    ) -> Self {
        Self {
            config_json: startup_cfg.raw_json.clone(),
            config_meta: startup_cfg.config_meta.clone(),
            session_meta,
            restore_session: parse_restore_session_from_config_value(
                startup_cfg.parsed_val.as_ref(),
            ),
            boot_membrane,
        }
    }

    pub(super) fn apply_config_raw(&mut self, raw_json: &str, config_meta: FileMetaStamp) {
        let trimmed = raw_json.trim();
        let parsed = if trimmed.is_empty() {
            None
        } else {
            serde_json::from_str::<serde_json::Value>(trimmed).ok()
        };
        self.config_json = parsed.as_ref().map(|_| raw_json.to_string());
        self.config_meta = config_meta;
        self.boot_membrane.palette = BootMembranePalette::from_config_value(parsed.as_ref());
        self.boot_membrane.font_px = parse_font_px_from_config_value(parsed.as_ref());
        self.restore_session = parse_restore_session_from_config_value(parsed.as_ref());
        if !self.restore_session {
            self.boot_membrane.title = "Untitled".to_string();
            self.boot_membrane.content.clear();
        }
    }

    pub(super) fn apply_session_preview(
        &mut self,
        preview: Option<(String, String)>,
        session_meta: FileMetaStamp,
    ) {
        self.session_meta = session_meta;
        if let Some((title, content)) = preview.filter(|_| self.restore_session) {
            self.boot_membrane.title = title;
            self.boot_membrane.content = content;
        } else {
            self.boot_membrane.title = "Untitled".to_string();
            self.boot_membrane.content.clear();
        }
    }

    pub(super) fn build_preload_seed(&self, perf_params: Option<serde_json::Value>) -> PreloadSeed {
        PreloadSeed {
            config_json: Some(self.config_json.clone()),
            perf_params: Some(perf_params),
        }
    }
}

#[derive(Debug, Default)]
pub(super) struct ReattachRefreshOutcome {
    pub(super) config_changed: Option<serde_json::Value>,
    pub(super) boot_membrane_updated: bool,
}

/// Checks `config.json` and `session.json` file metadata off the UI thread and refreshes
/// cached reattach state only when an external disk modification occurred while detached.
pub(super) fn refresh_reattach_cache_if_stale(
    data_dir: &std::path::Path,
    reattach_cache: &Mutex<CachedReattachState>,
    tray_resident: &AtomicBool,
) -> ReattachRefreshOutcome {
    let (expected_cfg_meta, expected_sess_meta, cached_restore_session) = {
        let cache = reattach_cache.lock().unwrap_or_else(|e| e.into_inner());
        (
            cache.config_meta.clone(),
            cache.session_meta.clone(),
            cache.restore_session,
        )
    };

    let cur_cfg_meta = FileMetaStamp::from_path(&data_dir.join("config.json"));
    let cur_sess_meta = FileMetaStamp::from_path(&data_dir.join("session.json"));
    let cfg_changed = cur_cfg_meta != expected_cfg_meta;
    let sess_changed = cur_sess_meta != expected_sess_meta;
    if !cfg_changed && !sess_changed {
        return ReattachRefreshOutcome::default();
    }

    let refreshed_cfg = if cfg_changed {
        Some(read_startup_config_snapshot(data_dir))
    } else {
        None
    };
    let next_restore_session = refreshed_cfg
        .as_ref()
        .map(|cfg| parse_restore_session_from_config_value(cfg.parsed_val.as_ref()))
        .unwrap_or(cached_restore_session);
    let refreshed_preview = if next_restore_session
        && (sess_changed || (cfg_changed && next_restore_session != cached_restore_session))
    {
        syki_core::storage::SessionStore::new(data_dir.join("session.json"))
            .load_active_tab_preview(BOOT_MEMBRANE_MAX_PREVIEW_BYTES)
    } else {
        None
    };

    let mut outcome = ReattachRefreshOutcome::default();
    let mut cache = reattach_cache.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(cfg) = refreshed_cfg {
        if cache.config_meta == expected_cfg_meta {
            cache.config_json = cfg.raw_json;
            cache.config_meta = cur_cfg_meta;
            cache.boot_membrane.palette =
                BootMembranePalette::from_config_value(cfg.parsed_val.as_ref());
            cache.boot_membrane.font_px = parse_font_px_from_config_value(cfg.parsed_val.as_ref());
            cache.restore_session = next_restore_session;
            tray_resident.store(cfg.tray_resident, Ordering::Release);
            if !next_restore_session {
                cache.boot_membrane.title = "Untitled".to_string();
                cache.boot_membrane.content.clear();
            } else if next_restore_session != cached_restore_session {
                if let Some((ref title, ref content)) = refreshed_preview {
                    cache.boot_membrane.title = title.clone();
                    cache.boot_membrane.content = content.clone();
                }
            }
            outcome.boot_membrane_updated = true;
            outcome.config_changed = cfg.parsed_val;
        }
    }
    if sess_changed && cache.session_meta == expected_sess_meta {
        cache.apply_session_preview(refreshed_preview, cur_sess_meta);
        outcome.boot_membrane_updated = true;
    }
    outcome
}

pub(super) fn spawn_async_reattach_cache_refresh(hwnd: HWND, state: &WindowState) {
    let data_dir = state.data_dir.clone();
    let reattach_cache = Arc::clone(&state.reattach_cache);
    let tray_resident = Arc::clone(&state.tray_resident);
    let event_queue = Arc::clone(&state.event_queue);
    let event_pump_scheduled = Arc::clone(&state.event_pump_scheduled);
    let frontend_ready = Arc::clone(&state.frontend_ready);
    let hwnd_raw = hwnd.0 as isize;
    std::thread::spawn(move || {
        let outcome = refresh_reattach_cache_if_stale(&data_dir, &reattach_cache, &tray_resident);
        if let Some(parsed_cfg) = outcome.config_changed {
            let ev = RpcEvent {
                topic: "config:changed".to_string(),
                payload: serde_json::json!({ "config": parsed_cfg }),
            };
            if let Ok(json) = serde_json::to_string(&ev) {
                enqueue_event_and_schedule(&event_queue, &event_pump_scheduled, json, || unsafe {
                    let _ = PostMessageW(
                        Some(HWND(hwnd_raw as *mut _)),
                        WM_APP_PUSH_EVENT,
                        WPARAM(0),
                        LPARAM(0),
                    );
                });
            }
        }
        if outcome.boot_membrane_updated && !frontend_ready.is_ready() {
            unsafe {
                let _ = InvalidateRect(Some(HWND(hwnd_raw as *mut _)), None, false);
            }
        }
    });
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct BootMembraneView {
    pub(super) title: String,
    pub(super) first_line_number: usize,
    pub(super) lines: Vec<String>,
    pub(super) pending_voice: bool,
}

pub(super) fn read_boot_membrane_snapshot(
    data_dir: &std::path::Path,
    cfg_val: Option<&serde_json::Value>,
    startup_file: Option<&std::path::Path>,
) -> (BootMembraneSnapshot, FileMetaStamp) {
    let palette = BootMembranePalette::from_config_value(cfg_val);
    let font_px = parse_font_px_from_config_value(cfg_val);
    let restore_session = parse_restore_session_from_config_value(cfg_val);

    if let Some(file_path) = startup_file {
        let title = file_path
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("Untitled")
            .to_string();
        let content = syki_core::storage::NoteFileStore::read_note(file_path)
            .ok()
            .map(|loaded| {
                let mut end = BOOT_MEMBRANE_MAX_PREVIEW_BYTES.min(loaded.content.len());
                while end > 0 && !loaded.content.is_char_boundary(end) {
                    end -= 1;
                }
                loaded.content[..end].to_string()
            })
            .unwrap_or_default();
        return (
            BootMembraneSnapshot {
                title,
                content,
                palette,
                font_px,
            },
            FileMetaStamp::default(),
        );
    }

    if restore_session {
        let (preview, meta_opt) =
            syki_core::storage::SessionStore::new(data_dir.join("session.json"))
                .load_active_tab_preview_with_metadata(BOOT_MEMBRANE_MAX_PREVIEW_BYTES);
        let session_meta = meta_opt
            .as_ref()
            .map(FileMetaStamp::from_metadata)
            .unwrap_or_default();
        if let Some((title, content)) = preview {
            return (
                BootMembraneSnapshot {
                    title,
                    content,
                    palette,
                    font_px,
                },
                session_meta,
            );
        }
        return (
            BootMembraneSnapshot {
                title: "Untitled".to_string(),
                content: String::new(),
                palette,
                font_px,
            },
            session_meta,
        );
    }

    (
        BootMembraneSnapshot {
            title: "Untitled".to_string(),
            content: String::new(),
            palette,
            font_px,
        },
        FileMetaStamp::default(),
    )
}

pub(super) fn compose_boot_membrane_view(
    snap: &BootMembraneSnapshot,
    early: &EarlyStartupInput,
    max_visible_lines: usize,
) -> BootMembraneView {
    let limit = max_visible_lines.max(1);
    let (title, combined) = if early.pending_new_tab {
        ("Untitled".to_string(), early.chars.clone())
    } else if early.chars.is_empty() {
        (snap.title.clone(), snap.content.clone())
    } else {
        let mut s = String::with_capacity(snap.content.len() + early.chars.len());
        s.push_str(&snap.content);
        s.push_str(&early.chars);
        (snap.title.clone(), s)
    };

    let all_lines: Vec<&str> = combined.split('\n').collect();
    let total = all_lines.len().max(1);
    let start_idx = total.saturating_sub(limit);
    let lines: Vec<String> = all_lines[start_idx..]
        .iter()
        .map(|line| {
            line.strip_suffix('\r')
                .unwrap_or(line)
                .replace('\t', "    ")
        })
        .collect();

    BootMembraneView {
        title,
        first_line_number: start_idx + 1,
        lines,
        pending_voice: early.pending_voice,
    }
}

pub(super) fn scale_dpi_px(px: i32, dpi: u32) -> i32 {
    ((px * dpi as i32) + 48) / 96
}

pub(super) fn draw_utf16_text_if_non_empty<F>(text: &str, draw: F) -> bool
where
    F: FnOnce(&mut [u16]),
{
    if text.is_empty() {
        return false;
    }
    let mut wide: Vec<u16> = text.encode_utf16().collect();
    if wide.is_empty() {
        return false;
    }
    draw(&mut wide);
    true
}

pub(super) unsafe fn draw_boot_membrane_text(
    hdc: HDC,
    text: &str,
    rc: &mut RECT,
    format: DRAW_TEXT_FORMAT,
) -> bool {
    draw_utf16_text_if_non_empty(text, |wide| {
        let _ = DrawTextW(hdc, wide, rc, format);
    })
}

pub(super) unsafe fn paint_boot_membrane(hwnd: HWND, hdc: HDC, state: &WindowState) {
    let mut rc = RECT::default();
    let _ = GetClientRect(hwnd, &mut rc);
    let cw = (rc.right - rc.left).max(1);
    let ch = (rc.bottom - rc.top).max(1);
    let raw_dpi = GetDpiForWindow(hwnd);
    let dpi = if raw_dpi == 0 { 96 } else { raw_dpi };

    let snap = state
        .reattach_cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .boot_membrane
        .clone();
    let pal = snap.palette;
    let header_h = scale_dpi_px(38, dpi);
    let status_h = scale_dpi_px(24, dpi);
    let strip_w = scale_dpi_px(12, dpi);
    let gutter_w = scale_dpi_px(44, dpi);
    let pad_x = scale_dpi_px(14, dpi);
    let pad_y = scale_dpi_px(12, dpi);
    let text_left = strip_w + gutter_w + pad_x;
    let text_top = header_h + pad_y;
    let editor_font_px = scale_dpi_px(snap.font_px, dpi).max(10);
    let gutter_font_px = scale_dpi_px(13, dpi).max(9);
    let ui_font_px = scale_dpi_px(13, dpi).max(9);
    let line_h = ((editor_font_px * 16) / 10).max(editor_font_px + 4);
    let avail_h = (ch - text_top - status_h - pad_y).max(line_h);
    let max_lines = ((avail_h / line_h) as usize).clamp(1, 80);

    let view = {
        let early = state.early_input.borrow();
        compose_boot_membrane_view(&snap, &early, max_lines)
    };
    drop(snap);

    let mem_dc = CreateCompatibleDC(Some(hdc));
    let mem_bmp = CreateCompatibleBitmap(hdc, cw, ch);
    let old_bmp = SelectObject(mem_dc, HGDIOBJ(mem_bmp.0));

    // 1. Editor page canvas
    let bg_brush = CreateSolidBrush(pal.bg_editor);
    let _ = FillRect(mem_dc, &rc, bg_brush);
    let _ = DeleteObject(HGDIOBJ(bg_brush.0));

    SetBkMode(mem_dc, TRANSPARENT);

    // 2. Gutter line numbers
    let gutter_font = CreateFontW(
        -gutter_font_px,
        0,
        0,
        0,
        400,
        0,
        0,
        0,
        DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS,
        CLIP_DEFAULT_PRECIS,
        CLEARTYPE_QUALITY,
        (DEFAULT_PITCH.0 | FF_MODERN.0) as u32,
        w!("Consolas"),
    );
    let old_gf = if !gutter_font.is_invalid() {
        SelectObject(mem_dc, HGDIOBJ(gutter_font.0))
    } else {
        HGDIOBJ::default()
    };
    SetTextColor(mem_dc, pal.fg_muted);
    let gutter_right = strip_w + gutter_w - scale_dpi_px(6, dpi);
    for (idx, _) in view.lines.iter().enumerate() {
        let y = text_top + (idx as i32) * line_h;
        let mut num_rc = RECT {
            left: strip_w,
            top: y,
            right: gutter_right,
            bottom: y + line_h,
        };
        let label = (view.first_line_number + idx).to_string();
        let mut label_w: Vec<u16> = label.encode_utf16().collect();
        let _ = DrawTextW(
            mem_dc,
            &mut label_w,
            &mut num_rc,
            DT_RIGHT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
        );
    }
    if !gutter_font.is_invalid() {
        SelectObject(mem_dc, old_gf);
        let _ = DeleteObject(HGDIOBJ(gutter_font.0));
    }

    // 3. Editor note lines + live EarlyStartupInput echo + caret
    // Use pre-mapped Consolas (with OS GDI Font Linking to Yu Gothic UI for CJK glyphs)
    // to avoid a ~20 ms cold TTC disk fault on first WM_PAINT.
    let editor_font = CreateFontW(
        -editor_font_px,
        0,
        0,
        0,
        400,
        0,
        0,
        0,
        DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS,
        CLIP_DEFAULT_PRECIS,
        CLEARTYPE_QUALITY,
        (DEFAULT_PITCH.0 | FF_MODERN.0) as u32,
        w!("Consolas"),
    );
    let old_ef = if !editor_font.is_invalid() {
        SelectObject(mem_dc, HGDIOBJ(editor_font.0))
    } else {
        HGDIOBJ::default()
    };
    SetTextColor(mem_dc, pal.fg_editor);
    let text_right = (cw - pad_x).max(text_left + 1);
    let mut caret_x = text_left;
    let mut caret_y = text_top;
    for (idx, line) in view.lines.iter().enumerate() {
        let y = text_top + (idx as i32) * line_h;
        caret_y = y;
        if !line.is_empty() {
            let mut line_rc = RECT {
                left: text_left,
                top: y,
                right: text_right,
                bottom: y + line_h,
            };
            let mut line_w: Vec<u16> = line.encode_utf16().collect();
            let _ = DrawTextW(
                mem_dc,
                &mut line_w,
                &mut line_rc,
                DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
            );
            if idx + 1 == view.lines.len() {
                let mut calc_rc = RECT {
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: line_h,
                };
                let mut measure_w: Vec<u16> = line.encode_utf16().collect();
                let _ = DrawTextW(
                    mem_dc,
                    &mut measure_w,
                    &mut calc_rc,
                    DT_CALCRECT | DT_SINGLELINE | DT_NOPREFIX,
                );
                caret_x = (text_left + calc_rc.right).min(text_right);
            }
        } else if idx + 1 == view.lines.len() {
            caret_x = text_left;
        }
    }
    let caret_w = scale_dpi_px(2, dpi).max(1);
    let caret_pad = scale_dpi_px(2, dpi);
    let caret_rc = RECT {
        left: caret_x,
        top: caret_y + caret_pad,
        right: caret_x + caret_w,
        bottom: (caret_y + line_h - caret_pad).max(caret_y + caret_pad + 2),
    };
    let caret_brush = CreateSolidBrush(pal.fg_caret);
    let _ = FillRect(mem_dc, &caret_rc, caret_brush);
    let _ = DeleteObject(HGDIOBJ(caret_brush.0));

    if !editor_font.is_invalid() {
        SelectObject(mem_dc, old_ef);
        let _ = DeleteObject(HGDIOBJ(editor_font.0));
    }

    // 4. Top header bar + active note title & bottom status bar
    let header_rc = RECT {
        left: 0,
        top: 0,
        right: cw,
        bottom: header_h.min(ch),
    };
    let header_brush = CreateSolidBrush(pal.bg_header);
    let _ = FillRect(mem_dc, &header_rc, header_brush);
    let _ = DeleteObject(HGDIOBJ(header_brush.0));

    let status_top = (ch - status_h).max(0);
    let status_rc = RECT {
        left: 0,
        top: status_top,
        right: cw,
        bottom: ch,
    };
    let status_brush = CreateSolidBrush(pal.bg_statusbar);
    let _ = FillRect(mem_dc, &status_rc, status_brush);
    let _ = DeleteObject(HGDIOBJ(status_brush.0));

    let ui_font = CreateFontW(
        -ui_font_px,
        0,
        0,
        0,
        400,
        0,
        0,
        0,
        DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS,
        CLIP_DEFAULT_PRECIS,
        CLEARTYPE_QUALITY,
        (DEFAULT_PITCH.0 | FF_SWISS.0) as u32,
        w!("Segoe UI"),
    );
    let old_uf = if !ui_font.is_invalid() {
        SelectObject(mem_dc, HGDIOBJ(ui_font.0))
    } else {
        HGDIOBJ::default()
    };
    SetTextColor(mem_dc, pal.fg_muted);
    let mut title_rc = RECT {
        left: text_left,
        top: 0,
        right: (cw - scale_dpi_px(16, dpi)).max(text_left + 1),
        bottom: header_h,
    };
    let _ = draw_boot_membrane_text(
        mem_dc,
        &view.title,
        &mut title_rc,
        DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
    );

    SetTextColor(mem_dc, pal.fg_statusbar);
    let last_line_no = view.first_line_number + view.lines.len().saturating_sub(1);
    let last_col_no = view
        .lines
        .last()
        .map(|s| s.chars().count() + 1)
        .unwrap_or(1);
    let status_text = if view.pending_voice {
        format!("Ln {last_line_no}, Col {last_col_no}    UTF-8    Voice...")
    } else {
        format!("Ln {last_line_no}, Col {last_col_no}    UTF-8")
    };
    let mut stat_rc = RECT {
        left: scale_dpi_px(14, dpi),
        top: status_top,
        right: (cw - scale_dpi_px(14, dpi)).max(scale_dpi_px(15, dpi)),
        bottom: ch,
    };
    let _ = draw_boot_membrane_text(
        mem_dc,
        &status_text,
        &mut stat_rc,
        DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
    );
    if !ui_font.is_invalid() {
        SelectObject(mem_dc, old_uf);
        let _ = DeleteObject(HGDIOBJ(ui_font.0));
    }

    let _ = BitBlt(hdc, 0, 0, cw, ch, Some(mem_dc), 0, 0, SRCCOPY);
    SelectObject(mem_dc, old_bmp);
    let _ = DeleteObject(HGDIOBJ(mem_bmp.0));
    let _ = DeleteDC(mem_dc);

    if !state.boot_membrane_traced.get() {
        state.boot_membrane_traced.set(true);
        write_perf_trace_event(
            "boot_membrane_painted",
            state.startup_t0.elapsed().as_secs_f64() * 1000.0,
        );
    }
}

#[derive(Default)]
pub(super) struct EarlyStartupInput {
    pub(super) chars: String,
    pub(super) high_surrogate: Option<u16>,
    pub(super) pending_voice: bool,
    pub(super) pending_new_tab: bool,
}

impl EarlyStartupInput {
    pub(super) fn push_utf16_unit(&mut self, unit: u16) {
        if let Some(hi) = self.high_surrogate.take() {
            if (0xDC00..=0xDFFF).contains(&unit) {
                let code = 0x10000 + (((hi as u32 - 0xD800) << 10) | (unit as u32 - 0xDC00));
                if let Some(ch) = char::from_u32(code) {
                    self.chars.push(ch);
                }
                return;
            }
        }
        if (0xD800..=0xDBFF).contains(&unit) {
            self.high_surrogate = Some(unit);
            return;
        }
        let Some(ch) = char::from_u32(unit as u32) else {
            return;
        };
        match ch {
            '\r' => self.chars.push('\n'),
            '\x08' => {
                self.chars.pop();
            }
            '\t' => self.chars.push('\t'),
            _ if !ch.is_control() => self.chars.push(ch),
            _ => {}
        }
    }

    pub(super) fn clear(&mut self) {
        self.chars.clear();
        self.high_surrogate = None;
        self.pending_voice = false;
        self.pending_new_tab = false;
    }

    pub(super) fn take_payload_json(&mut self) -> Option<String> {
        self.high_surrogate = None;
        if self.chars.is_empty() && !self.pending_voice && !self.pending_new_tab {
            return None;
        }
        let chars = std::mem::take(&mut self.chars);
        let voice = std::mem::replace(&mut self.pending_voice, false);
        let new_tab = std::mem::replace(&mut self.pending_new_tab, false);
        Some(
            serde_json::json!({
                "topic": "startup:early_input",
                "payload": {
                    "chars": chars,
                    "voice": voice,
                    "newTab": new_tab,
                }
            })
            .to_string(),
        )
    }
}

pub(super) fn run_app_ready_reveal_and_flush(
    should_reveal: bool,
    early_input: &RefCell<EarlyStartupInput>,
    event_queue: &Mutex<VecDeque<String>>,
    event_pump_scheduled: &AtomicBool,
    on_reveal_and_focus: impl FnOnce(),
    on_post_event_pump: impl FnOnce(),
) -> bool {
    if should_reveal {
        on_reveal_and_focus();
    }
    if let Some(ev_json) = early_input.borrow_mut().take_payload_json() {
        enqueue_event_and_schedule(
            event_queue,
            event_pump_scheduled,
            ev_json,
            on_post_event_pump,
        );
    }
    should_reveal
}

pub(super) unsafe fn flush_early_startup_and_reveal(hwnd: HWND) {
    let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const WindowState;
    if ptr.is_null() {
        return;
    }
    let st = &*ptr;
    let ctrl_opt = st.controller.borrow().clone();
    let should_reveal = ctrl_opt.is_some() && IsWindowVisible(hwnd).as_bool();
    run_app_ready_reveal_and_flush(
        should_reveal,
        &st.early_input,
        &st.event_queue,
        &st.event_pump_scheduled,
        || {
            if let Some(ref ctrl) = ctrl_opt {
                let _ = ctrl.SetIsVisible(true);
                let _ = ctrl.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
            }
        },
        || {
            let _ = PostMessageW(Some(hwnd), WM_APP_PUSH_EVENT, WPARAM(0), LPARAM(0));
        },
    );
}
