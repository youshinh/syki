//! Pure Win32 Native Quick Capture Popup (`F10a` / `#09`) — zero WebView2 overhead.
//! Supports multi-image screen snapshots (`imgcap`), WASAPI mic voice input (`speech`),
//! dark GDI surface (`#252526`), `WM_CTLCOLOREDIT`, and owner-drawn flat buttons.

use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::json;
use syki_core::rpc::RpcEvent;
use syki_core::storage::atomic::write_atomic_bytes;
use syki_core::storage::note::cyrb53_utf16_sig;
use syki_core::storage::{ConfigStore, JsonConfigStore, NoteFileStore, ScrapStore};
use windows::core::{w, HRESULT, HSTRING, PCSTR, PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    FreeLibrary, COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM,
};
use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWINDOWATTRIBUTE,
};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, BitBlt, CreateCompatibleDC, CreateDIBSection, CreateFontW, CreatePen,
    CreateSolidBrush, DeleteDC, DeleteObject, DrawTextW, EndPaint, FillRect, GetMonitorInfoW,
    GetStockObject, InvalidateRect, MonitorFromPoint, RoundRect, SelectObject, SetBkColor,
    SetBkMode, SetTextColor, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CLEARTYPE_QUALITY,
    CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DEFAULT_GUI_FONT, DEFAULT_PITCH, DIB_RGB_COLORS,
    DT_CENTER, DT_END_ELLIPSIS, DT_SINGLELINE, DT_VCENTER, FF_SWISS, HBITMAP, HDC, HFONT, HGDIOBJ,
    MONITORINFO, MONITOR_DEFAULTTONEAREST, NULL_BRUSH, OUT_DEFAULT_PRECIS, PAINTSTRUCT, PS_SOLID,
    SRCCOPY, TRANSPARENT,
};
use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress, LoadLibraryW};
use windows::Win32::UI::Controls::{
    InitCommonControlsEx, ICC_WIN95_CLASSES, INITCOMMONCONTROLSEX, TASKDIALOGCONFIG,
    TASKDIALOGCONFIG_0, TASKDIALOG_BUTTON, TDF_ALLOW_DIALOG_CANCELLATION, TD_WARNING_ICON,
    TOOLTIPS_CLASSW, TTF_IDISHWND, TTF_SUBCLASS, TTM_ADDTOOLW, TTM_UPDATETIPTEXTW, TTS_ALWAYSTIP,
    TTS_NOPREFIX, TTTOOLINFOW,
};
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::Input::Ime::{
    ImmGetCompositionStringW, ImmGetContext, ImmReleaseContext, GCS_COMPSTR,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    EnableWindow, GetKeyState, SetFocus, VK_CONTROL, VK_ESCAPE, VK_RETURN,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallWindowProcW, CreateWindowExW, DefWindowProcW, DestroyWindow, GetClientRect, GetCursorPos,
    GetDlgItem, GetParent, GetSystemMetrics, GetWindowLongPtrW, GetWindowTextLengthW,
    GetWindowTextW, IsWindow, LoadCursorW, MessageBoxW, PostMessageW, RegisterClassW, SendMessageW,
    SetForegroundWindow, SetLayeredWindowAttributes, SetWindowLongPtrW, SetWindowPos,
    SetWindowTextW, ShowWindow, CW_USEDEFAULT, GWLP_USERDATA, GWLP_WNDPROC, HMENU, IDCANCEL,
    IDC_ARROW, IDNO, IDYES, LWA_ALPHA, MB_DEFBUTTON3, MB_ICONWARNING, MB_YESNOCANCEL,
    MESSAGEBOX_RESULT, SM_CXSCREEN, SM_CYSCREEN, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    SWP_NOZORDER, SW_HIDE, SW_SHOW, WINDOW_EX_STYLE, WINDOW_STYLE, WM_APP, WM_CLOSE, WM_COMMAND,
    WM_CTLCOLOREDIT, WM_DESTROY, WM_DPICHANGED, WM_DRAWITEM, WM_ERASEBKGND, WM_IME_ENDCOMPOSITION,
    WM_IME_STARTCOMPOSITION, WM_KEYDOWN, WM_LBUTTONDOWN, WM_NCHITTEST, WM_PAINT, WM_SETFONT,
    WNDCLASSW, WNDPROC, WS_CHILD, WS_CLIPCHILDREN, WS_EX_LAYERED, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
    WS_POPUP, WS_TABSTOP, WS_VISIBLE,
};

use crate::assets_store;
use crate::imgcap;
use crate::rpc_dispatch::EventSender;
use crate::speech;

const ID_EDIT: usize = 101;
const ID_BTN_SAVE: usize = 102;
const ID_BTN_CANCEL: usize = 103;
const ID_BTN_CAPTURE: usize = 104;
const ID_BTN_MIC: usize = 105;
const ID_BTN_RETRY_AUDIO: usize = 106;
const ID_BTN_DISCARD_AUDIO: usize = 107;
const ID_BTN_REMOVE_SCREENSHOT: usize = 108;
const ID_DISMISS_KEEP_DRAFT: i32 = 1001;
const ID_DISMISS_DISCARD: i32 = 1002;
const ID_DISMISS_CANCEL: i32 = IDCANCEL.0;
const WM_APP_MIC_TRANSCRIBED: u32 = WM_APP + 1;
const WM_APP_SAVE_COMPLETED: u32 = WM_APP + 2;

const ES_MULTILINE: u32 = 0x0004;
const ES_AUTOVSCROLL: u32 = 0x0040;
const ES_WANTRETURN: u32 = 0x1000;
const EN_CHANGE: u32 = 0x0300;
const BS_OWNERDRAW: u32 = 0x000B;
const BN_CLICKED: u32 = 0;
const ODS_SELECTED: u32 = 0x0001;
const ODS_DISABLED: u32 = 0x0004;
const ODS_FOCUS: u32 = 0x0010;
const HTCAPTION: isize = 2;

const BASE_DPI: u32 = 96;

fn normalize_dpi(dpi: u32) -> u32 {
    if dpi == 0 {
        BASE_DPI
    } else {
        dpi
    }
}

fn scale_dip(dip: i32, dpi: u32) -> i32 {
    let dpi = normalize_dpi(dpi) as i64;
    let scaled = i64::from(dip) * dpi;
    if scaled >= 0 {
        ((scaled + 48) / 96) as i32
    } else {
        ((scaled - 48) / 96) as i32
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct QuickCaptureLayout {
    dpi: u32,
    window_width: i32,
    window_height: i32,
    margin_x: i32,
    edit_x: i32,
    edit_y: i32,
    edit_w: i32,
    edit_h: i32,
    btn_size: i32,
    btn_gap: i32,
    btn_y: i32,
    btn_retry_audio_x: i32,
    btn_discard_audio_x: i32,
    btn_capture_x: i32,
    btn_mic_x: i32,
    btn_cancel_x: i32,
    btn_save_x: i32,
    hint_gap: i32,
    font_height: i32,
    hint_font_height: i32,
    icon_font_height: i32,
    window_corner_radius: i32,
    btn_corner_radius: i32,
    focus_ring_width: i32,
    badge_glyph_inset: i32,
    badge_width: i32,
}

impl QuickCaptureLayout {
    fn for_dpi(dpi: u32) -> Self {
        let dpi = normalize_dpi(dpi);
        let window_width = scale_dip(640, dpi);
        let window_height = scale_dip(240, dpi);
        let margin_x = scale_dip(24, dpi);
        let edit_x = margin_x;
        let edit_y = scale_dip(22, dpi);
        let edit_w = (window_width - margin_x * 2).max(1);
        let edit_h = (window_height - scale_dip(88, dpi)).max(1);
        let btn_size = scale_dip(38, dpi);
        let btn_gap = scale_dip(8, dpi);
        let btn_step = btn_size + btn_gap;
        let btn_y = window_height - scale_dip(52, dpi);
        let right_edge = window_width - margin_x;
        let btn_save_x = right_edge - btn_size;
        let btn_cancel_x = btn_save_x - btn_step;
        let btn_mic_x = btn_cancel_x - btn_step;
        let btn_capture_x = btn_mic_x - btn_step;
        let btn_discard_audio_x = btn_capture_x - btn_step;
        let btn_retry_audio_x = btn_discard_audio_x - btn_step;
        let hint_gap = scale_dip(12, dpi);

        Self {
            dpi,
            window_width,
            window_height,
            margin_x,
            edit_x,
            edit_y,
            edit_w,
            edit_h,
            btn_size,
            btn_gap,
            btn_y,
            btn_retry_audio_x,
            btn_discard_audio_x,
            btn_capture_x,
            btn_mic_x,
            btn_cancel_x,
            btn_save_x,
            hint_gap,
            font_height: -scale_dip(16, dpi),
            hint_font_height: -scale_dip(13, dpi),
            icon_font_height: -scale_dip(16, dpi),
            window_corner_radius: scale_dip(16, dpi),
            btn_corner_radius: scale_dip(12, dpi),
            focus_ring_width: scale_dip(2, dpi).max(1),
            badge_glyph_inset: scale_dip(12, dpi),
            badge_width: scale_dip(18, dpi),
        }
    }

    fn button_specs(&self) -> [(usize, i32, bool); 6] {
        [
            (ID_BTN_RETRY_AUDIO, self.btn_retry_audio_x, false),
            (ID_BTN_DISCARD_AUDIO, self.btn_discard_audio_x, false),
            (ID_BTN_CAPTURE, self.btn_capture_x, true),
            (ID_BTN_MIC, self.btn_mic_x, true),
            (ID_BTN_CANCEL, self.btn_cancel_x, true),
            (ID_BTN_SAVE, self.btn_save_x, true),
        ]
    }

    fn hint_rect(&self, has_pending_audio: bool) -> RECT {
        let rightmost_anchor = if has_pending_audio {
            self.btn_retry_audio_x
        } else {
            self.btn_capture_x
        };
        RECT {
            left: self.margin_x,
            top: self.btn_y,
            right: (rightmost_anchor - self.hint_gap).max(self.margin_x),
            bottom: self.btn_y + self.btn_size,
        }
    }

    fn screenshot_chip_layout(&self, has_pending_audio: bool) -> ScreenshotChipLayout {
        let hint_rc = self.hint_rect(has_pending_audio);
        let inset_y = scale_dip(3, self.dpi);
        let pad_x = scale_dip(4, self.dpi);
        let pad_y = scale_dip(4, self.dpi);
        let gap = scale_dip(6, self.dpi);
        let remove_gap = scale_dip(4, self.dpi);
        let chip_top = hint_rc.top + inset_y;
        let chip_bottom = (hint_rc.bottom - inset_y).max(chip_top + 1);
        let chip_h = (chip_bottom - chip_top).max(1);
        let thumb_h = (chip_h - pad_y * 2).max(1);
        let thumb_w = scale_dip(36, self.dpi).max(1);
        let label_w = scale_dip(64, self.dpi).max(1);
        let remove_size = scale_dip(24, self.dpi).min(chip_h).max(1);
        let remove_y = chip_top + (chip_h - remove_size) / 2;

        let desired_chip_w = pad_x + thumb_w + gap + label_w + remove_gap + remove_size + pad_x;
        let max_chip_w = (hint_rc.right - hint_rc.left).max(0);
        let chip_w = desired_chip_w.min(max_chip_w);
        let chip_rect = RECT {
            left: hint_rc.left,
            top: chip_top,
            right: hint_rc.left + chip_w,
            bottom: chip_bottom,
        };

        let remove_right = (chip_rect.right - pad_x).max(chip_rect.left);
        let remove_left = (remove_right - remove_size).max(chip_rect.left);
        let remove_btn_rect = RECT {
            left: remove_left,
            top: remove_y,
            right: remove_right,
            bottom: remove_y + remove_size,
        };

        let thumb_left = (chip_rect.left + pad_x).min(remove_left);
        let thumb_right = (thumb_left + thumb_w).min(remove_left);
        let thumb_top = chip_rect.top + (chip_h - thumb_h) / 2;
        let thumb_rect = RECT {
            left: thumb_left,
            top: thumb_top,
            right: thumb_right,
            bottom: thumb_top + thumb_h,
        };

        let label_left = (thumb_rect.right + gap).min(remove_left);
        let label_right = (remove_left - remove_gap).max(label_left);
        let label_rect = RECT {
            left: label_left,
            top: chip_rect.top,
            right: label_right,
            bottom: chip_rect.bottom,
        };

        let status_gap = scale_dip(10, self.dpi);
        let remaining_left = (chip_rect.right + status_gap).min(hint_rc.right);
        let remaining_hint_rect = RECT {
            left: remaining_left,
            top: hint_rc.top,
            right: hint_rc.right,
            bottom: hint_rc.bottom,
        };

        ScreenshotChipLayout {
            chip_rect,
            thumb_rect,
            label_rect,
            remove_btn_rect,
            remaining_hint_rect,
            corner_radius: scale_dip(10, self.dpi).max(2),
            remove_corner_radius: scale_dip(6, self.dpi).max(2),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct ScreenshotChipLayout {
    chip_rect: RECT,
    thumb_rect: RECT,
    label_rect: RECT,
    remove_btn_rect: RECT,
    remaining_hint_rect: RECT,
    corner_radius: i32,
    remove_corner_radius: i32,
}

fn color_luma(bgr: u32) -> u32 {
    let r = bgr & 0xFF;
    let g = (bgr >> 8) & 0xFF;
    let b = (bgr >> 16) & 0xFF;
    (299 * r + 587 * g + 114 * b) / 1000
}

fn focus_ring_colors(theme: &QcTheme, fill_col: u32, is_accent_fill: bool) -> (u32, Option<u32>) {
    let outer = if theme.is_dark {
        0x00FF_FFFF
    } else {
        0x0016_1815
    };
    let inner = if is_accent_fill {
        let fill_luma = color_luma(fill_col);
        let outer_luma = color_luma(outer);
        if fill_luma.abs_diff(outer_luma) < 110 {
            Some(if fill_luma > 155 {
                0x0016_1815
            } else {
                0x00FF_FFFF
            })
        } else {
            None
        }
    } else {
        None
    };
    (outer, inner)
}

const QC_PENDING_DRAFT_FILE: &str = "qc-pending-draft.json";
const QC_PENDING_DRAFT_ASSETS_DIR: &str = "qc-pending-draft-assets";
const MAX_DRAFT_TEXT_BYTES: usize = 512 * 1024;
const MAX_DRAFT_SNAPSHOTS: usize = 16;
const MAX_DRAFT_TOTAL_BYTES: usize = 32 * 1024 * 1024;

use crate::ui_locale::UiLocale;

fn load_qc_locale(data_dir: &Path) -> UiLocale {
    UiLocale::load_from_data_dir(data_dir)
}

fn quick_capture_window_title(locale: UiLocale) -> &'static str {
    match locale {
        UiLocale::Ja => "クイックキャプチャ",
        UiLocale::En => "Quick Capture",
    }
}

fn recording_status_hint(locale: UiLocale) -> String {
    match locale {
        UiLocale::Ja => "録音中...".to_string(),
        UiLocale::En => "Recording...".to_string(),
    }
}

fn transcribing_status_hint(locale: UiLocale) -> String {
    match locale {
        UiLocale::Ja => "変換中...".to_string(),
        UiLocale::En => "Transcribing...".to_string(),
    }
}

fn captured_images_status_hint(locale: UiLocale, count: usize) -> String {
    match locale {
        UiLocale::Ja => format!("画像 {count} 枚"),
        UiLocale::En => {
            if count == 1 {
                "1 image".to_string()
            } else {
                format!("{count} images")
            }
        }
    }
}

fn vision_ocr_pending_marker(locale: UiLocale, stamp: &str, idx: usize) -> String {
    match locale {
        UiLocale::Ja => format!("> ⏳ 画像を文字起こし中... ({stamp}-{idx})"),
        UiLocale::En => format!("> ⏳ Transcribing image... ({stamp}-{idx})"),
    }
}

fn format_vision_ocr_fallback(locale: UiLocale) -> &'static str {
    match locale {
        UiLocale::Ja => "> (画像からテキストを抽出できませんでした)",
        UiLocale::En => "> (Could not extract text from image)",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum VisionOcrErrorKind {
    Auth,
    RateLimit,
    Network,
    LocalModel,
    Provider,
}

fn contains_any(haystack: &str, needles: &[&str]) -> bool {
    needles.iter().any(|n| haystack.contains(n))
}

fn classify_vision_ocr_error(raw: &str) -> VisionOcrErrorKind {
    let lower = raw.to_ascii_lowercase();
    if contains_any(
        &lower,
        &[
            "401",
            "403",
            "unauthorized",
            "forbidden",
            "api key",
            "invalid_api_key",
            "authentication",
            "permission_denied",
            "permission denied",
        ],
    ) {
        return VisionOcrErrorKind::Auth;
    }
    if contains_any(
        &lower,
        &[
            "429",
            "rate limit",
            "rate_limit",
            "too many requests",
            "quota",
            "resource_exhausted",
        ],
    ) {
        return VisionOcrErrorKind::RateLimit;
    }
    if contains_any(
        &lower,
        &[
            "gguf",
            "model not found",
            "model not installed",
            "runtime not found",
            "local model",
        ],
    ) || (lower.contains("llama-server")
        && contains_any(&lower, &["not found", "missing", "not installed"]))
    {
        return VisionOcrErrorKind::LocalModel;
    }
    if contains_any(
        &lower,
        &[
            "timed out",
            "timeout",
            "connectionrefused",
            "connection refused",
            "connectionreset",
            "connection reset",
            "dns",
            "failed to lookup",
            "network",
            "transport",
            "unreachable",
            "broken pipe",
            "tls",
            "ssl",
            "os error 10060",
            "os error 10061",
        ],
    ) {
        return VisionOcrErrorKind::Network;
    }
    VisionOcrErrorKind::Provider
}

fn format_vision_ocr_error(
    locale: UiLocale,
    kind: VisionOcrErrorKind,
    asset_path: Option<&str>,
) -> String {
    let summary = match (locale, kind) {
        (UiLocale::Ja, VisionOcrErrorKind::Auth) => {
            "> ⚠️ OCR失敗（認証エラー）: APIキーを確認してください"
        }
        (UiLocale::En, VisionOcrErrorKind::Auth) => {
            "> ⚠️ OCR failed (Auth): Check your Vision API key."
        }
        (UiLocale::Ja, VisionOcrErrorKind::RateLimit) => {
            "> ⚠️ OCR失敗（レート制限）: しばらく待ってから再試行してください"
        }
        (UiLocale::En, VisionOcrErrorKind::RateLimit) => {
            "> ⚠️ OCR failed (Rate limit): Wait a moment and retry."
        }
        (UiLocale::Ja, VisionOcrErrorKind::Network) => {
            "> ⚠️ OCR失敗（ネットワークエラー）: 接続先と通信状態を確認してください"
        }
        (UiLocale::En, VisionOcrErrorKind::Network) => {
            "> ⚠️ OCR failed (Network): Check your connection and endpoint."
        }
        (UiLocale::Ja, VisionOcrErrorKind::LocalModel) => {
            "> ⚠️ OCR失敗（ローカルモデル）: ローカルモデルとランタイムの導入を確認してください"
        }
        (UiLocale::En, VisionOcrErrorKind::LocalModel) => {
            "> ⚠️ OCR failed (Local model): Check that the local model and runtime are installed."
        }
        (UiLocale::Ja, VisionOcrErrorKind::Provider) => {
            "> ⚠️ OCR失敗（プロバイダエラー）: Visionモデルの応答を確認してください"
        }
        (UiLocale::En, VisionOcrErrorKind::Provider) => {
            "> ⚠️ OCR failed (Provider): Check your Vision model and provider."
        }
    };

    let Some(path) = asset_path.map(str::trim).filter(|p| !p.is_empty()) else {
        return summary.to_string();
    };
    let prefix = match locale {
        UiLocale::Ja => "\n> 再試行: `syki-cli ocr run \"",
        UiLocale::En => "\n> Retry: `syki-cli ocr run \"",
    };
    let mut out = String::with_capacity(summary.len() + prefix.len() + path.len() + 4);
    out.push_str(summary);
    out.push_str(prefix);
    for ch in path.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '`' => {}
            _ => out.push(ch),
        }
    }
    out.push_str("\"`");
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TranscriptionErrorKind {
    Auth,
    RateLimit,
    Network,
    LocalModel,
    Provider,
}

fn classify_transcription_error(raw: &str) -> TranscriptionErrorKind {
    let lower = raw.to_ascii_lowercase();
    if contains_any(&lower, &["api\u{30AD}\u{30FC}"]) {
        return TranscriptionErrorKind::Auth;
    }
    if contains_any(
        &lower,
        &[
            "local speech",
            "engine/model",
            "model not installed",
            "model file",
            "whisper-cli",
            "sherpa-onnx",
            "speech.exe",
            "ggml",
            "gguf",
            "onnx",
        ],
    ) {
        return TranscriptionErrorKind::LocalModel;
    }
    if contains_any(
        &lower,
        &["\u{63A5}\u{7D9A}\u{30A8}\u{30E9}\u{30FC}", "winhttp"],
    ) {
        return TranscriptionErrorKind::Network;
    }
    match classify_vision_ocr_error(raw) {
        VisionOcrErrorKind::Auth => TranscriptionErrorKind::Auth,
        VisionOcrErrorKind::RateLimit => TranscriptionErrorKind::RateLimit,
        VisionOcrErrorKind::Network => TranscriptionErrorKind::Network,
        VisionOcrErrorKind::LocalModel => TranscriptionErrorKind::LocalModel,
        VisionOcrErrorKind::Provider => TranscriptionErrorKind::Provider,
    }
}

fn format_transcription_failed_hint(
    locale: UiLocale,
    kind: TranscriptionErrorKind,
    has_wav: bool,
) -> String {
    match (locale, kind, has_wav) {
        (UiLocale::Ja, TranscriptionErrorKind::Auth, true) => {
            "音声変換失敗(認証): 再試行・保存可".to_string()
        }
        (UiLocale::Ja, TranscriptionErrorKind::RateLimit, true) => {
            "音声変換失敗(制限): 再試行・保存可".to_string()
        }
        (UiLocale::Ja, TranscriptionErrorKind::Network, true) => {
            "音声変換失敗(通信): 再試行・保存可".to_string()
        }
        (UiLocale::Ja, TranscriptionErrorKind::LocalModel, true) => {
            "音声変換失敗(ローカルモデル): 再試行・保存可".to_string()
        }
        (UiLocale::Ja, TranscriptionErrorKind::Provider, true) => {
            "音声変換失敗(プロバイダ): 再試行・保存可".to_string()
        }
        (UiLocale::Ja, TranscriptionErrorKind::Auth, false) => {
            "音声変換失敗(認証): そのまま保存可".to_string()
        }
        (UiLocale::Ja, TranscriptionErrorKind::RateLimit, false) => {
            "音声変換失敗(制限): そのまま保存可".to_string()
        }
        (UiLocale::Ja, TranscriptionErrorKind::Network, false) => {
            "音声変換失敗(通信): そのまま保存可".to_string()
        }
        (UiLocale::Ja, TranscriptionErrorKind::LocalModel, false) => {
            "音声変換失敗(ローカルモデル): そのまま保存可".to_string()
        }
        (UiLocale::Ja, TranscriptionErrorKind::Provider, false) => {
            "音声変換失敗(プロバイダ): そのまま保存可".to_string()
        }
        (UiLocale::En, TranscriptionErrorKind::Auth, true) => {
            "Voice failed (Auth). Retry or save.".to_string()
        }
        (UiLocale::En, TranscriptionErrorKind::RateLimit, true) => {
            "Voice failed (Rate limit). Retry or save.".to_string()
        }
        (UiLocale::En, TranscriptionErrorKind::Network, true) => {
            "Voice failed (Network). Retry or save.".to_string()
        }
        (UiLocale::En, TranscriptionErrorKind::LocalModel, true) => {
            "Voice failed (Local model). Retry or save.".to_string()
        }
        (UiLocale::En, TranscriptionErrorKind::Provider, true) => {
            "Voice failed (Provider). Retry or save.".to_string()
        }
        (UiLocale::En, TranscriptionErrorKind::Auth, false) => {
            "Voice failed (Auth). Save note as-is.".to_string()
        }
        (UiLocale::En, TranscriptionErrorKind::RateLimit, false) => {
            "Voice failed (Rate limit). Save note as-is.".to_string()
        }
        (UiLocale::En, TranscriptionErrorKind::Network, false) => {
            "Voice failed (Network). Save note as-is.".to_string()
        }
        (UiLocale::En, TranscriptionErrorKind::LocalModel, false) => {
            "Voice failed (Local model). Save note as-is.".to_string()
        }
        (UiLocale::En, TranscriptionErrorKind::Provider, false) => {
            "Voice failed (Provider). Save note as-is.".to_string()
        }
    }
}

fn pending_audio_only_save_hint(locale: UiLocale) -> String {
    match locale {
        UiLocale::Ja => "録音を変換・破棄するか、メモを入力して保存してください".to_string(),
        UiLocale::En => "Retry or discard audio, or add a note to save.".to_string(),
    }
}

fn audio_discarded_status_hint(locale: UiLocale) -> String {
    match locale {
        UiLocale::Ja => "録音を破棄しました".to_string(),
        UiLocale::En => "Staged audio discarded".to_string(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DismissDialogStrings {
    title: &'static str,
    main_instruction: &'static str,
    content: &'static str,
    keep_draft_button: &'static str,
    discard_button: &'static str,
    cancel_button: &'static str,
}

fn dismiss_dialog_strings(locale: UiLocale) -> DismissDialogStrings {
    match locale {
        UiLocale::Ja => DismissDialogStrings {
            title: quick_capture_window_title(UiLocale::Ja),
            main_instruction: "未保存の下書きをどうしますか？",
            content: "未保存のメモ・画像・録音があります。",
            keep_draft_button: "下書きを保持",
            discard_button: "破棄",
            cancel_button: "キャンセル",
        },
        UiLocale::En => DismissDialogStrings {
            title: quick_capture_window_title(UiLocale::En),
            main_instruction: "Keep or discard unsaved draft?",
            content: "You have unsaved notes, screenshots, or audio.",
            keep_draft_button: "Keep draft",
            discard_button: "Discard",
            cancel_button: "Cancel",
        },
    }
}

fn dismiss_confirm_prompt_text(locale: UiLocale) -> &'static str {
    match locale {
        UiLocale::Ja => {
            "未保存のメモ・画像・録音があります。\n\nはい: 下書きを保持して閉じる\nいいえ: 下書きを破棄して閉じる\nキャンセル: 編集を続ける"
        }
        UiLocale::En => {
            "You have unsaved notes, screenshots, or audio.\n\nYes: Keep draft for next open\nNo: Discard draft and close\nCancel: Stay open"
        }
    }
}

fn map_task_dialog_dismiss_button(button_id: i32) -> DismissPromptChoice {
    match button_id {
        ID_DISMISS_KEEP_DRAFT => DismissPromptChoice::KeepDraftAndClose,
        ID_DISMISS_DISCARD => DismissPromptChoice::DiscardAndClose,
        _ => DismissPromptChoice::StayOpen,
    }
}

fn map_fallback_messagebox_dismiss_result(res: MESSAGEBOX_RESULT) -> DismissPromptChoice {
    if res == IDYES {
        DismissPromptChoice::KeepDraftAndClose
    } else if res == IDNO {
        DismissPromptChoice::DiscardAndClose
    } else {
        DismissPromptChoice::StayOpen
    }
}

fn quick_capture_button_label_w(id: usize, locale: UiLocale) -> PCWSTR {
    match (id, locale) {
        (ID_BTN_RETRY_AUDIO, UiLocale::Ja) => w!("音声を再変換"),
        (ID_BTN_RETRY_AUDIO, UiLocale::En) => w!("Retry audio"),
        (ID_BTN_DISCARD_AUDIO, UiLocale::Ja) => w!("録音を破棄"),
        (ID_BTN_DISCARD_AUDIO, UiLocale::En) => w!("Discard audio"),
        (ID_BTN_CAPTURE, UiLocale::Ja) => w!("画面キャプチャ"),
        (ID_BTN_CAPTURE, UiLocale::En) => w!("Capture screenshot"),
        (ID_BTN_MIC, UiLocale::Ja) => w!("音声入力"),
        (ID_BTN_MIC, UiLocale::En) => w!("Voice input"),
        (ID_BTN_CANCEL, UiLocale::Ja) => w!("閉じる"),
        (ID_BTN_CANCEL, UiLocale::En) => w!("Cancel"),
        (ID_BTN_SAVE, UiLocale::Ja) => w!("保存"),
        (ID_BTN_SAVE, UiLocale::En) => w!("Save"),
        (ID_BTN_REMOVE_SCREENSHOT, UiLocale::Ja) => w!("最新の画像を削除"),
        (ID_BTN_REMOVE_SCREENSHOT, UiLocale::En) => w!("Remove latest screenshot"),
        _ => w!(""),
    }
}

fn quick_capture_button_tooltip_w(id: usize, locale: UiLocale) -> PCWSTR {
    match (id, locale) {
        (ID_BTN_RETRY_AUDIO, UiLocale::Ja) => w!("録音をもう一度文字起こし"),
        (ID_BTN_RETRY_AUDIO, UiLocale::En) => w!("Retry audio transcription"),
        (ID_BTN_DISCARD_AUDIO, UiLocale::Ja) => w!("保持中の録音を破棄"),
        (ID_BTN_DISCARD_AUDIO, UiLocale::En) => w!("Discard staged audio"),
        (ID_BTN_CAPTURE, UiLocale::Ja) => w!("画面キャプチャ"),
        (ID_BTN_CAPTURE, UiLocale::En) => w!("Capture screenshot"),
        (ID_BTN_MIC, UiLocale::Ja) => w!("音声入力"),
        (ID_BTN_MIC, UiLocale::En) => w!("Voice input"),
        (ID_BTN_CANCEL, UiLocale::Ja) => w!("閉じる (Esc)"),
        (ID_BTN_CANCEL, UiLocale::En) => w!("Cancel (Esc)"),
        (ID_BTN_SAVE, UiLocale::Ja) => w!("保存 (Ctrl+Enter)"),
        (ID_BTN_SAVE, UiLocale::En) => w!("Save (Ctrl+Enter)"),
        (ID_BTN_REMOVE_SCREENSHOT, UiLocale::Ja) => w!("最新のスクリーンショットを削除"),
        (ID_BTN_REMOVE_SCREENSHOT, UiLocale::En) => w!("Remove latest screenshot"),
        _ => w!(""),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MicCaptureError {
    NoDefaultDevice,
    StartFailed,
    InitTimedOut,
    WorkerExitedEarly,
    NoAudioCaptured,
}

fn format_mic_error(locale: UiLocale, err: MicCaptureError) -> &'static str {
    match (locale, err) {
        (UiLocale::En, MicCaptureError::NoDefaultDevice) => {
            "Microphone unavailable. Check audio input."
        }
        (UiLocale::En, MicCaptureError::InitTimedOut) => {
            "Microphone initialization timed out. Try again."
        }
        (UiLocale::En, MicCaptureError::WorkerExitedEarly) => {
            "Microphone stream stopped unexpectedly."
        }
        (UiLocale::En, MicCaptureError::NoAudioCaptured) => "No microphone audio captured.",
        (UiLocale::En, MicCaptureError::StartFailed) => {
            "Could not start microphone. Check audio permissions and device."
        }
        (UiLocale::Ja, MicCaptureError::NoDefaultDevice) => {
            "マイクが利用できません。入力デバイスを確認してください"
        }
        (UiLocale::Ja, MicCaptureError::InitTimedOut) => {
            "マイクの初期化がタイムアウトしました。再試行してください"
        }
        (UiLocale::Ja, MicCaptureError::WorkerExitedEarly) => "マイク入力が予期せず終了しました",
        (UiLocale::Ja, MicCaptureError::NoAudioCaptured) => "マイク音声が録音されませんでした",
        (UiLocale::Ja, MicCaptureError::StartFailed) => {
            "マイクを開始できませんでした。権限とデバイスを確認してください"
        }
    }
}

fn saving_status_hint(locale: UiLocale, has_mic: bool) -> String {
    match (locale, has_mic) {
        (UiLocale::Ja, true) => "音声変換・保存中...".to_string(),
        (UiLocale::Ja, false) => "保存中...".to_string(),
        (UiLocale::En, true) => "Transcribing & saving...".to_string(),
        (UiLocale::En, false) => "Saving...".to_string(),
    }
}

fn save_failed_status_hint(locale: UiLocale) -> String {
    match locale {
        UiLocale::Ja => "保存に失敗しました。再試行またはコピーしてください".to_string(),
        UiLocale::En => "Save failed. Retry or copy your note.".to_string(),
    }
}

fn draft_restored_status_hint(locale: UiLocale, snap_count: usize, has_wav: bool) -> String {
    match locale {
        UiLocale::Ja => match (snap_count > 0, has_wav) {
            (true, true) => format!("未保存の下書きを復元しました(画像{snap_count}枚・録音あり)"),
            (true, false) => format!("未保存の下書きを復元しました(画像{snap_count}枚)"),
            (false, true) => "未保存の下書きを復元しました(録音あり)".to_string(),
            (false, false) => "未保存の下書きを復元しました".to_string(),
        },
        UiLocale::En => match (snap_count > 0, has_wav) {
            (true, true) => format!("Restored unsaved draft ({snap_count} image(s), audio kept)"),
            (true, false) => format!("Restored unsaved draft ({snap_count} image(s))"),
            (false, true) => "Restored unsaved draft (audio kept)".to_string(),
            (false, false) => "Restored unsaved draft".to_string(),
        },
    }
}

fn normalize_edit_newlines(text: &str) -> String {
    text.replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\n', "\r\n")
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct QcPendingDraftManifest {
    version: u32,
    text: String,
    #[serde(default)]
    snapshot_files: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    wav_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StagedDraft {
    text: String,
    snapshots: Vec<Vec<u8>>,
    wav_path: Option<PathBuf>,
}

fn pending_draft_manifest_path(data_dir: &Path) -> PathBuf {
    data_dir.join(QC_PENDING_DRAFT_FILE)
}

fn pending_draft_assets_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(QC_PENDING_DRAFT_ASSETS_DIR)
}

static DRAFT_IO_LOCK: Mutex<()> = Mutex::new(());

fn has_staged_draft(data_dir: &Path) -> bool {
    let _draft_guard = DRAFT_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    pending_draft_manifest_path(data_dir).is_file()
}

fn stage_pending_draft_unlocked(
    data_dir: &Path,
    text: &str,
    snapshots: &[Vec<u8>],
    wav_path: Option<&Path>,
) -> Result<(), String> {
    if text.len() > MAX_DRAFT_TEXT_BYTES {
        return Err("quick capture draft text exceeds maximum size".to_string());
    }
    if snapshots.len() > MAX_DRAFT_SNAPSHOTS {
        return Err("quick capture draft snapshot count exceeds maximum".to_string());
    }
    let total_bytes = text.len() + snapshots.iter().map(Vec::len).sum::<usize>();
    if total_bytes > MAX_DRAFT_TOTAL_BYTES {
        return Err("quick capture draft exceeds maximum total size".to_string());
    }

    let assets_dir = pending_draft_assets_dir(data_dir);
    let mut snapshot_files = Vec::with_capacity(snapshots.len());
    for (idx, png) in snapshots.iter().enumerate() {
        let name = format!("snap-{idx:03}.png");
        write_atomic_bytes(&assets_dir.join(&name), png)
            .map_err(|e| format!("stage draft snapshot failed: {e}"))?;
        snapshot_files.push(name);
    }

    // Remove leftover snapshot files from a larger earlier draft.
    if let Ok(entries) = std::fs::read_dir(&assets_dir) {
        for entry in entries.flatten() {
            if let Some(name) = entry.file_name().to_str() {
                if name.starts_with("snap-")
                    && name.ends_with(".png")
                    && !snapshot_files.iter().any(|f| f == name)
                {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }
    }

    let manifest = QcPendingDraftManifest {
        version: 1,
        text: text.to_string(),
        snapshot_files,
        wav_path: wav_path.map(|p| p.to_string_lossy().into_owned()),
    };
    let serialized = serde_json::to_vec(&manifest)
        .map_err(|e| format!("serialize draft manifest failed: {e}"))?;
    write_atomic_bytes(&pending_draft_manifest_path(data_dir), &serialized)
        .map_err(|e| format!("stage draft manifest failed: {e}"))
}

fn stage_pending_draft_if_active<F>(
    data_dir: &Path,
    text: &str,
    snapshots: &[Vec<u8>],
    wav_path: Option<&Path>,
    is_active: F,
) -> Result<bool, String>
where
    F: FnOnce() -> bool,
{
    let _draft_guard = DRAFT_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if !is_active() {
        return Ok(false);
    }
    stage_pending_draft_unlocked(data_dir, text, snapshots, wav_path)?;
    Ok(true)
}

fn stage_pending_draft(
    data_dir: &Path,
    text: &str,
    snapshots: &[Vec<u8>],
    wav_path: Option<&Path>,
) -> Result<(), String> {
    stage_pending_draft_if_active(data_dir, text, snapshots, wav_path, || true).map(|_| ())
}

fn load_staged_draft(data_dir: &Path) -> Result<Option<StagedDraft>, String> {
    let _draft_guard = DRAFT_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let manifest_path = pending_draft_manifest_path(data_dir);
    if !manifest_path.is_file() {
        return Ok(None);
    }
    let raw =
        std::fs::read(&manifest_path).map_err(|e| format!("read draft manifest failed: {e}"))?;
    let manifest: QcPendingDraftManifest =
        serde_json::from_slice(&raw).map_err(|e| format!("parse draft manifest failed: {e}"))?;

    let assets_dir = pending_draft_assets_dir(data_dir);
    let mut snapshots = Vec::new();
    let mut total_bytes = manifest.text.len();
    for file_name in manifest.snapshot_files.iter().take(MAX_DRAFT_SNAPSHOTS) {
        if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
            continue;
        }
        let path = assets_dir.join(file_name);
        if let Ok(bytes) = std::fs::read(&path) {
            if total_bytes.saturating_add(bytes.len()) <= MAX_DRAFT_TOTAL_BYTES {
                total_bytes = total_bytes.saturating_add(bytes.len());
                snapshots.push(bytes);
            }
        }
    }

    let wav_path = manifest.wav_path.map(PathBuf::from).filter(|p| p.is_file());

    if manifest.text.trim().is_empty() && snapshots.is_empty() && wav_path.is_none() {
        return Ok(None);
    }

    Ok(Some(StagedDraft {
        text: manifest.text,
        snapshots,
        wav_path,
    }))
}

fn clear_staged_draft_unlocked(data_dir: &Path) {
    let _ = std::fs::remove_file(pending_draft_manifest_path(data_dir));
    let _ = std::fs::remove_dir_all(pending_draft_assets_dir(data_dir));
}

fn clear_staged_draft_if_active<F>(data_dir: &Path, is_active: F) -> bool
where
    F: FnOnce() -> bool,
{
    let _draft_guard = DRAFT_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if !is_active() {
        return false;
    }
    clear_staged_draft_unlocked(data_dir);
    true
}

fn clear_staged_draft(data_dir: &Path) {
    let _ = clear_staged_draft_if_active(data_dir, || true);
}

fn remove_staged_wav_file(wav_path: &Path) {
    if wav_path.is_file() {
        let _ = std::fs::remove_file(wav_path);
    }
}

fn discard_staged_audio(
    data_dir: &Path,
    text: &str,
    snapshots: &[Vec<u8>],
    pending_wav_path: &mut Option<PathBuf>,
) -> bool {
    let removed = if let Some(wav_path) = pending_wav_path.take() {
        remove_staged_wav_file(&wav_path);
        true
    } else {
        false
    };
    if !text.trim().is_empty() || !snapshots.is_empty() {
        let _ = stage_pending_draft(data_dir, text, snapshots, None);
    } else {
        clear_staged_draft(data_dir);
    }
    removed
}

fn remove_latest_snapshot_and_sync_draft(
    data_dir: &Path,
    text: &str,
    snapshots: &mut Vec<Vec<u8>>,
    pending_wav_path: Option<&Path>,
) -> bool {
    if snapshots.pop().is_none() {
        return false;
    }
    let valid_wav = pending_wav_path.filter(|p| p.is_file());
    if !text.trim().is_empty() || !snapshots.is_empty() || valid_wav.is_some() {
        let _ = stage_pending_draft(data_dir, text, snapshots, valid_wav);
    } else {
        clear_staged_draft(data_dir);
    }
    true
}

const MAX_THUMBNAIL_DECODE_BYTES: usize = 64 * 1024 * 1024;
const MAX_THUMBNAIL_SOURCE_DIM: u32 = 16_384;

#[derive(Debug, Clone, PartialEq, Eq)]
struct DecodedThumbnailBgra {
    width: u32,
    height: u32,
    pixels: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CachedScreenshotThumbnail {
    hbitmap: isize,
    width: i32,
    height: i32,
}

fn replace_cached_thumbnail(
    slot: &mut Option<CachedScreenshotThumbnail>,
    next: Option<CachedScreenshotThumbnail>,
) -> Option<isize> {
    let old = std::mem::replace(slot, next);
    old.and_then(|thumb| {
        if thumb.hbitmap != 0 && next.map(|n| n.hbitmap) != Some(thumb.hbitmap) {
            Some(thumb.hbitmap)
        } else {
            None
        }
    })
}

fn compute_thumbnail_dimensions(
    src_w: u32,
    src_h: u32,
    max_w: u32,
    max_h: u32,
) -> Option<(u32, u32)> {
    if src_w == 0 || src_h == 0 || max_w == 0 || max_h == 0 {
        return None;
    }
    if src_w <= max_w && src_h <= max_h {
        return Some((src_w, src_h));
    }
    let lhs = u64::from(src_w) * u64::from(max_h);
    let rhs = u64::from(max_w) * u64::from(src_h);
    if lhs >= rhs {
        let dst_w = max_w;
        let dst_h = ((u64::from(src_h) * u64::from(max_w) + u64::from(src_w) / 2)
            / u64::from(src_w))
        .clamp(1, u64::from(max_h)) as u32;
        Some((dst_w, dst_h))
    } else {
        let dst_h = max_h;
        let dst_w = ((u64::from(src_w) * u64::from(max_h) + u64::from(src_h) / 2)
            / u64::from(src_h))
        .clamp(1, u64::from(max_w)) as u32;
        Some((dst_w, dst_h))
    }
}

fn sample_png_rgba(src: &[u8], color_type: png::ColorType, idx: usize) -> (u8, u8, u8, u8) {
    match color_type {
        png::ColorType::Rgba => {
            let i = idx * 4;
            (src[i], src[i + 1], src[i + 2], src[i + 3])
        }
        png::ColorType::Rgb => {
            let i = idx * 3;
            (src[i], src[i + 1], src[i + 2], 255)
        }
        png::ColorType::GrayscaleAlpha => {
            let i = idx * 2;
            (src[i], src[i], src[i], src[i + 1])
        }
        png::ColorType::Grayscale => {
            let v = src[idx];
            (v, v, v, 255)
        }
        png::ColorType::Indexed => (0, 0, 0, 255),
    }
}

fn decode_png_thumbnail_bgra(
    png_bytes: &[u8],
    max_w: u32,
    max_h: u32,
    bg_bgr: u32,
) -> Option<DecodedThumbnailBgra> {
    let mut decoder = png::Decoder::new(Cursor::new(png_bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().ok()?;
    let info = reader.info();
    if info.width == 0
        || info.height == 0
        || info.width > MAX_THUMBNAIL_SOURCE_DIM
        || info.height > MAX_THUMBNAIL_SOURCE_DIM
    {
        return None;
    }
    let output_size = reader.output_buffer_size();
    if output_size == 0 || output_size > MAX_THUMBNAIL_DECODE_BYTES {
        return None;
    }
    let mut buf = vec![0u8; output_size];
    let frame = reader.next_frame(&mut buf).ok()?;
    let src_w = frame.width;
    let src_h = frame.height;
    let (dst_w, dst_h) = compute_thumbnail_dimensions(src_w, src_h, max_w, max_h)?;
    let src = &buf[..frame.buffer_size()];
    let expected_channels = match frame.color_type {
        png::ColorType::Rgba => 4usize,
        png::ColorType::Rgb => 3,
        png::ColorType::GrayscaleAlpha => 2,
        png::ColorType::Grayscale => 1,
        png::ColorType::Indexed => return None,
    };
    let expected_len = (src_w as usize)
        .checked_mul(src_h as usize)?
        .checked_mul(expected_channels)?;
    if src.len() < expected_len {
        return None;
    }

    let bg_r = bg_bgr & 0xFF;
    let bg_g = (bg_bgr >> 8) & 0xFF;
    let bg_b = (bg_bgr >> 16) & 0xFF;

    let mut pixels = vec![0u8; (dst_w as usize) * (dst_h as usize) * 4];
    for dy in 0..dst_h {
        let y0 = ((u64::from(dy) * u64::from(src_h)) / u64::from(dst_h)) as u32;
        let y1 = (((u64::from(dy + 1) * u64::from(src_h)) / u64::from(dst_h)) as u32)
            .max(y0 + 1)
            .min(src_h);
        let step_y = ((y1 - y0) / 4).max(1);
        for dx in 0..dst_w {
            let x0 = ((u64::from(dx) * u64::from(src_w)) / u64::from(dst_w)) as u32;
            let x1 = (((u64::from(dx + 1) * u64::from(src_w)) / u64::from(dst_w)) as u32)
                .max(x0 + 1)
                .min(src_w);
            let step_x = ((x1 - x0) / 4).max(1);

            let mut sum_r = 0u64;
            let mut sum_g = 0u64;
            let mut sum_b = 0u64;
            let mut count = 0u64;

            let mut sy = y0;
            while sy < y1 {
                let row_off = (sy as usize) * (src_w as usize);
                let mut sx = x0;
                while sx < x1 {
                    let (r, g, b, a) =
                        sample_png_rgba(src, frame.color_type, row_off + sx as usize);
                    let alpha = u32::from(a);
                    let inv_a = 255 - alpha;
                    let cr = (u32::from(r) * alpha + bg_r * inv_a) / 255;
                    let cg = (u32::from(g) * alpha + bg_g * inv_a) / 255;
                    let cb = (u32::from(b) * alpha + bg_b * inv_a) / 255;
                    sum_r += u64::from(cr);
                    sum_g += u64::from(cg);
                    sum_b += u64::from(cb);
                    count += 1;
                    sx += step_x;
                }
                sy += step_y;
            }

            let out_idx = ((dy as usize) * (dst_w as usize) + (dx as usize)) * 4;
            if let (Some(b), Some(g), Some(r)) = (
                sum_b.checked_div(count),
                sum_g.checked_div(count),
                sum_r.checked_div(count),
            ) {
                pixels[out_idx] = b.min(255) as u8;
                pixels[out_idx + 1] = g.min(255) as u8;
                pixels[out_idx + 2] = r.min(255) as u8;
                pixels[out_idx + 3] = 255;
            }
        }
    }

    Some(DecodedThumbnailBgra {
        width: dst_w,
        height: dst_h,
        pixels,
    })
}

unsafe fn create_thumbnail_hbitmap(
    png_bytes: &[u8],
    layout: &QuickCaptureLayout,
    bg_bgr: u32,
) -> Option<CachedScreenshotThumbnail> {
    let chip = layout.screenshot_chip_layout(false);
    let max_w = (chip.thumb_rect.right - chip.thumb_rect.left - 2).max(1) as u32;
    let max_h = (chip.thumb_rect.bottom - chip.thumb_rect.top - 2).max(1) as u32;
    let decoded = decode_png_thumbnail_bgra(png_bytes, max_w, max_h, bg_bgr)?;

    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: decoded.width as i32,
            biHeight: -(decoded.height as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };

    let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
    let hbitmap: HBITMAP = CreateDIBSection(None, &bmi, DIB_RGB_COLORS, &mut bits, None, 0).ok()?;
    if hbitmap.is_invalid() || bits.is_null() {
        if !hbitmap.is_invalid() {
            let _ = DeleteObject(HGDIOBJ(hbitmap.0));
        }
        return None;
    }

    std::ptr::copy_nonoverlapping(
        decoded.pixels.as_ptr(),
        bits as *mut u8,
        decoded.pixels.len(),
    );

    Some(CachedScreenshotThumbnail {
        hbitmap: hbitmap.0 as isize,
        width: decoded.width as i32,
        height: decoded.height as i32,
    })
}

unsafe fn delete_hbitmap_if_nonzero(handle: Option<isize>) {
    if let Some(raw) = handle {
        if raw != 0 {
            let _ = DeleteObject(HGDIOBJ(raw as *mut _));
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct QcTheme {
    is_dark: bool,
    bg: u32,
    field: u32,
    border: u32,
    btn: u32,
    btn_pressed: u32,
    btn_save: u32,
    btn_save_pressed: u32,
    btn_rec: u32,
    text: u32,
    text_on_save: u32,
    hint: u32,
}

fn parse_hex_bgr(hex: &str) -> Option<u32> {
    let s = hex.trim().strip_prefix('#')?;
    if s.len() != 6 {
        return None;
    }
    let r = u32::from_str_radix(&s[0..2], 16).ok()?;
    let g = u32::from_str_radix(&s[2..4], 16).ok()?;
    let b = u32::from_str_radix(&s[4..6], 16).ok()?;
    Some((b << 16) | (g << 8) | r)
}

fn darken_bgr(bgr: u32, pct: u32) -> u32 {
    let r = ((bgr & 0xFF) * pct / 100).min(255);
    let g = (((bgr >> 8) & 0xFF) * pct / 100).min(255);
    let b = (((bgr >> 16) & 0xFF) * pct / 100).min(255);
    (b << 16) | (g << 8) | r
}

const QC_THEME_CACHE_FILE: &str = "qc-theme-cache.json";

#[inline(never)]
fn get_theme_bgr(cache: &serde_json::Value, key: &str) -> Option<u32> {
    cache
        .get(key)
        .and_then(|v| v.as_str())
        .and_then(parse_hex_bgr)
}

fn apply_qc_theme_cache(theme: &mut QcTheme, cache: &serde_json::Value) {
    if let Some(is_dark) = cache.get("isDark").and_then(|v| v.as_bool()) {
        theme.is_dark = is_dark;
    }
    if let Some(bg) = get_theme_bgr(cache, "bg") {
        theme.bg = bg;
    }
    if let Some(field) = get_theme_bgr(cache, "field") {
        theme.field = field;
    }
    if let Some(border) = get_theme_bgr(cache, "border") {
        theme.border = border;
    }
    if let Some(btn) = get_theme_bgr(cache, "btn") {
        theme.btn = btn;
        theme.btn_pressed = darken_bgr(btn, 88);
    }
    if let Some(btn_pressed) = get_theme_bgr(cache, "btnPressed") {
        theme.btn_pressed = btn_pressed;
    }
    if let Some(btn_save) = get_theme_bgr(cache, "btnSave") {
        theme.btn_save = btn_save;
        theme.btn_save_pressed = darken_bgr(btn_save, 82);
        let r = btn_save & 0xFF;
        let g = (btn_save >> 8) & 0xFF;
        let b = (btn_save >> 16) & 0xFF;
        let luma = (299 * r + 587 * g + 114 * b) / 1000;
        theme.text_on_save = if luma > 155 { 0x0016_1815 } else { 0x00FF_FFFF };
    }
    if let Some(btn_save_pressed) = get_theme_bgr(cache, "btnSavePressed") {
        theme.btn_save_pressed = btn_save_pressed;
    }
    if let Some(btn_rec) = get_theme_bgr(cache, "btnRec") {
        theme.btn_rec = btn_rec;
    }
    if let Some(text) = get_theme_bgr(cache, "text") {
        theme.text = text;
    }
    if let Some(text_on_save) = get_theme_bgr(cache, "textOnSave") {
        theme.text_on_save = text_on_save;
    }
    if let Some(hint) = get_theme_bgr(cache, "hint") {
        theme.hint = hint;
    }
}

fn load_qc_theme(data_dir: &Path) -> QcTheme {
    let val = std::fs::read_to_string(data_dir.join("config.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok());
    let look = val
        .as_ref()
        .and_then(|v| v.pointer("/appearance/look"))
        .and_then(|v| v.as_str())
        .unwrap_or("ink");
    let is_dark = look != "paper";
    let accent_name = val
        .as_ref()
        .and_then(|v| {
            v.pointer("/appearance/accent")
                .and_then(|a| a.as_str())
                .or_else(|| v.pointer("/general/theme").and_then(|a| a.as_str()))
        })
        .unwrap_or("olive");
    let accent = match accent_name {
        "blue" => {
            if is_dark {
                0x00C2_7400
            } else {
                0x00B0_6900
            }
        }
        "forest" => 0x0056_662E,
        "charcoal" => {
            if is_dark {
                0x0050_5050
            } else {
                0x004A_4A4A
            }
        }
        "vermilion" => 0x002C_47B8,
        "custom" => val
            .as_ref()
            .and_then(|v| v.pointer("/appearance/accentCustom"))
            .and_then(|v| v.as_str())
            .and_then(parse_hex_bgr)
            .unwrap_or(0x002F_6B55),
        _ => 0x002F_6B55, // olive #556b2f
    };
    let r = accent & 0xFF;
    let g = (accent >> 8) & 0xFF;
    let b = (accent >> 16) & 0xFF;
    let luma = (299 * r + 587 * g + 114 * b) / 1000;
    let text_on_save = if luma > 155 { 0x0016_1815 } else { 0x00FF_FFFF };

    let mut theme = if is_dark {
        QcTheme {
            is_dark: true,
            bg: 0x0019_1A18,
            field: 0x0021_2320,
            border: 0x0036_3934,
            btn: 0x0028_2A26,
            btn_pressed: 0x0037_3A34,
            btn_save: accent,
            btn_save_pressed: darken_bgr(accent, 82),
            btn_rec: 0x0046_46D9,
            text: 0x00EB_EEEC,
            text_on_save,
            hint: 0x0090_958E,
        }
    } else {
        QcTheme {
            is_dark: false,
            bg: 0x00EF_F5F7,
            field: 0x00FF_FFFF,
            border: 0x00CE_D8DD,
            btn: 0x00E0_E9EC,
            btn_pressed: 0x00D0_DBDF,
            btn_save: accent,
            btn_save_pressed: darken_bgr(accent, 82),
            btn_rec: 0x0046_46D9,
            text: 0x0025_2623,
            text_on_save,
            hint: 0x0078_756E,
        }
    };

    if let Some(cache) = std::fs::read_to_string(data_dir.join(QC_THEME_CACHE_FILE))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
    {
        apply_qc_theme_cache(&mut theme, &cache);
    }

    theme
}

static POPUP_OPEN: AtomicBool = AtomicBool::new(false);
static CLASS_REGISTERED: AtomicBool = AtomicBool::new(false);
static POPUP_HWND: AtomicIsize = AtomicIsize::new(0);
static QC_WAV_SEQ: AtomicU64 = AtomicU64::new(1);
static DISMISS_PROMPT_OPEN: AtomicBool = AtomicBool::new(false);
static EDIT_IME_COMPOSING: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DismissPromptChoice {
    DiscardAndClose,
    KeepDraftAndClose,
    StayOpen,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DismissOutcome {
    DiscardAndClose,
    KeepDraftAndClose,
    StayOpen,
}

fn has_unsaved_capture_draft(
    body: &str,
    snapshots: &[Vec<u8>],
    has_active_mic: bool,
    transcribing: bool,
    pending_wav_path: Option<&Path>,
) -> bool {
    !body.trim().is_empty()
        || !snapshots.is_empty()
        || has_active_mic
        || transcribing
        || pending_wav_path.is_some_and(Path::is_file)
}

fn resolve_dismiss_request<F>(has_unsaved_content: bool, prompt_user: F) -> DismissOutcome
where
    F: FnOnce() -> DismissPromptChoice,
{
    if !has_unsaved_content {
        return DismissOutcome::DiscardAndClose;
    }
    match prompt_user() {
        DismissPromptChoice::DiscardAndClose => DismissOutcome::DiscardAndClose,
        DismissPromptChoice::KeepDraftAndClose => DismissOutcome::KeepDraftAndClose,
        DismissPromptChoice::StayOpen => DismissOutcome::StayOpen,
    }
}

fn apply_dismiss_outcome(
    outcome: DismissOutcome,
    data_dir: &Path,
    body: &str,
    snapshots: &[Vec<u8>],
    pending_wav_path: Option<&Path>,
) {
    match outcome {
        DismissOutcome::DiscardAndClose => {
            if let Some(wav) = pending_wav_path {
                remove_staged_wav_file(wav);
            }
            clear_staged_draft(data_dir);
        }
        DismissOutcome::KeepDraftAndClose => {
            let valid_wav = pending_wav_path.filter(|p| p.is_file());
            if !body.trim().is_empty() || !snapshots.is_empty() || valid_wav.is_some() {
                let _ = stage_pending_draft(data_dir, body, snapshots, valid_wav);
            } else {
                clear_staged_draft(data_dir);
            }
        }
        DismissOutcome::StayOpen => {}
    }
}

unsafe fn sync_quick_capture_controls(hwnd: HWND) {
    let (
        is_saving,
        is_transcribing,
        is_recording,
        has_pending_audio,
        has_direct_save,
        has_snapshots,
        dpi,
    ) = if let Ok(guard) = ACTIVE_CTX.lock() {
        if let Some(ctx) = guard.as_ref() {
            let body = read_edit_text(HWND(ctx.edit_hwnd as *mut _));
            let has_pending_audio = ctx.pending_wav_path.as_ref().is_some_and(|p| p.is_file());
            let has_direct_save = has_direct_save_content(&body, &ctx.snapshots, ctx.mic.is_some());
            (
                ctx.saving || ctx.pending_save_after_transcribe,
                ctx.transcribing,
                ctx.mic.is_some(),
                has_pending_audio,
                has_direct_save,
                !ctx.snapshots.is_empty(),
                ctx.dpi,
            )
        } else {
            (false, false, false, false, false, false, BASE_DPI)
        }
    } else {
        (false, false, false, false, false, false, BASE_DPI)
    };

    let layout = QuickCaptureLayout::for_dpi(dpi);
    let save_enabled = !is_saving && (!has_pending_audio || has_direct_save);
    if let Ok(btn) = GetDlgItem(Some(hwnd), ID_BTN_SAVE as i32) {
        let _ = EnableWindow(btn, save_enabled);
        let _ = InvalidateRect(Some(btn), None, true);
    }
    for id in [ID_BTN_CAPTURE, ID_BTN_MIC] {
        if let Ok(btn) = GetDlgItem(Some(hwnd), id as i32) {
            let _ = EnableWindow(btn, !is_saving);
            let _ = InvalidateRect(Some(btn), None, true);
        }
    }
    let audio_ctrl_enabled = has_pending_audio && !is_saving && !is_transcribing && !is_recording;
    for id in [ID_BTN_RETRY_AUDIO, ID_BTN_DISCARD_AUDIO] {
        if let Ok(btn) = GetDlgItem(Some(hwnd), id as i32) {
            let _ = ShowWindow(btn, if has_pending_audio { SW_SHOW } else { SW_HIDE });
            let _ = EnableWindow(btn, audio_ctrl_enabled);
            let _ = InvalidateRect(Some(btn), None, true);
        }
    }
    if let Ok(btn) = GetDlgItem(Some(hwnd), ID_BTN_REMOVE_SCREENSHOT as i32) {
        let chip = layout.screenshot_chip_layout(has_pending_audio);
        let remove_rc = chip.remove_btn_rect;
        let _ = SetWindowPos(
            btn,
            None,
            remove_rc.left,
            remove_rc.top,
            (remove_rc.right - remove_rc.left).max(1),
            (remove_rc.bottom - remove_rc.top).max(1),
            SWP_NOZORDER | SWP_NOACTIVATE,
        );
        let _ = ShowWindow(btn, if has_snapshots { SW_SHOW } else { SW_HIDE });
        let _ = EnableWindow(btn, has_snapshots && !is_saving);
        let _ = InvalidateRect(Some(btn), None, true);
    }
    let _ = InvalidateRect(Some(hwnd), None, false);
}

unsafe fn hide_quick_capture_popup_with_mode(hwnd: HWND, clear_draft: bool) {
    let mut dismiss_payload: Option<(PathBuf, StagedDraft)> = None;
    let mut old_thumb: Option<isize> = None;
    if let Ok(mut guard) = ACTIVE_CTX.lock() {
        if let Some(ctx) = guard.as_mut() {
            let body = read_edit_text(HWND(ctx.edit_hwnd as *mut _));
            let snapshots = std::mem::take(&mut ctx.snapshots);
            old_thumb = replace_cached_thumbnail(&mut ctx.thumbnail, None);
            let pending_wav = ctx.pending_wav_path.take();
            dismiss_payload = Some((
                ctx.data_dir.clone(),
                StagedDraft {
                    text: body,
                    snapshots,
                    wav_path: pending_wav,
                },
            ));
            ctx.reset_active_operations();
            ctx.status_hint.clear();
            ctx.status_hint_is_error = false;
            let _ = SetWindowTextW(HWND(ctx.edit_hwnd as *mut _), w!(""));
        }
    }
    delete_hbitmap_if_nonzero(old_thumb);
    if let Some((dir, draft)) = dismiss_payload {
        let outcome = if clear_draft {
            DismissOutcome::DiscardAndClose
        } else {
            DismissOutcome::KeepDraftAndClose
        };
        apply_dismiss_outcome(
            outcome,
            &dir,
            &draft.text,
            &draft.snapshots,
            draft.wav_path.as_deref(),
        );
    }
    sync_quick_capture_controls(hwnd);
    EDIT_IME_COMPOSING.store(false, Ordering::Release);
    POPUP_OPEN.store(false, Ordering::Release);
    let _ = ShowWindow(hwnd, SW_HIDE);
}

unsafe fn hide_quick_capture_popup(hwnd: HWND) {
    hide_quick_capture_popup_with_mode(hwnd, true);
}

type TaskDialogIndirectFn = unsafe extern "system" fn(
    *const TASKDIALOGCONFIG,
    *mut i32,
    *mut i32,
    *mut windows_core::BOOL,
) -> HRESULT;

unsafe fn show_dismiss_task_dialog(
    hwnd: HWND,
    locale: UiLocale,
) -> Result<DismissPromptChoice, ()> {
    let mut loaded_module = None;
    let hmod = match GetModuleHandleW(w!("comctl32.dll")) {
        Ok(m) => m,
        Err(_) => {
            let m = LoadLibraryW(w!("comctl32.dll")).map_err(|_| ())?;
            loaded_module = Some(m);
            m
        }
    };
    let _lib_guard = PaintGuard::new(move || {
        if let Some(m) = loaded_module {
            let _ = FreeLibrary(m);
        }
    });

    let proc_addr = GetProcAddress(hmod, PCSTR(c"TaskDialogIndirect".as_ptr().cast())).ok_or(())?;
    let task_dialog_indirect: TaskDialogIndirectFn = std::mem::transmute(proc_addr);

    let strings = dismiss_dialog_strings(locale);
    let title = HSTRING::from(strings.title);
    let main_instruction = HSTRING::from(strings.main_instruction);
    let content = HSTRING::from(strings.content);
    let keep_label = HSTRING::from(strings.keep_draft_button);
    let discard_label = HSTRING::from(strings.discard_button);
    let cancel_label = HSTRING::from(strings.cancel_button);

    let buttons = [
        TASKDIALOG_BUTTON {
            nButtonID: ID_DISMISS_KEEP_DRAFT,
            pszButtonText: PCWSTR(keep_label.as_ptr()),
        },
        TASKDIALOG_BUTTON {
            nButtonID: ID_DISMISS_DISCARD,
            pszButtonText: PCWSTR(discard_label.as_ptr()),
        },
        TASKDIALOG_BUTTON {
            nButtonID: ID_DISMISS_CANCEL,
            pszButtonText: PCWSTR(cancel_label.as_ptr()),
        },
    ];

    let config = TASKDIALOGCONFIG {
        cbSize: std::mem::size_of::<TASKDIALOGCONFIG>() as u32,
        hwndParent: hwnd,
        dwFlags: TDF_ALLOW_DIALOG_CANCELLATION,
        pszWindowTitle: PCWSTR(title.as_ptr()),
        Anonymous1: TASKDIALOGCONFIG_0 {
            pszMainIcon: TD_WARNING_ICON,
        },
        pszMainInstruction: PCWSTR(main_instruction.as_ptr()),
        pszContent: PCWSTR(content.as_ptr()),
        cButtons: buttons.len() as u32,
        pButtons: buttons.as_ptr(),
        nDefaultButton: ID_DISMISS_CANCEL,
        ..Default::default()
    };

    let mut pressed_button: i32 = ID_DISMISS_CANCEL;
    let hr = task_dialog_indirect(
        &config,
        &mut pressed_button,
        std::ptr::null_mut(),
        std::ptr::null_mut(),
    );
    if hr.is_err() {
        return Err(());
    }
    Ok(map_task_dialog_dismiss_button(pressed_button))
}

unsafe fn show_dismiss_confirm_dialog(hwnd: HWND, locale: UiLocale) -> DismissPromptChoice {
    if let Ok(choice) = show_dismiss_task_dialog(hwnd, locale) {
        return choice;
    }
    let title = HSTRING::from(quick_capture_window_title(locale));
    let body = HSTRING::from(dismiss_confirm_prompt_text(locale));
    let res = MessageBoxW(
        Some(hwnd),
        &body,
        &title,
        MB_YESNOCANCEL | MB_ICONWARNING | MB_DEFBUTTON3,
    );
    map_fallback_messagebox_dismiss_result(res)
}

unsafe fn request_dismiss_quick_capture_popup(hwnd: HWND) {
    if DISMISS_PROMPT_OPEN.swap(true, Ordering::AcqRel) {
        return;
    }
    let _guard = PaintGuard::new(|| {
        DISMISS_PROMPT_OPEN.store(false, Ordering::Release);
    });

    let (has_unsaved, locale) = if let Ok(guard) = ACTIVE_CTX.lock() {
        if let Some(ctx) = guard.as_ref() {
            let body = read_edit_text(HWND(ctx.edit_hwnd as *mut _));
            let unsaved = has_unsaved_capture_draft(
                &body,
                &ctx.snapshots,
                ctx.mic.is_some(),
                ctx.transcribing,
                ctx.pending_wav_path.as_deref(),
            );
            (unsaved, load_qc_locale(&ctx.data_dir))
        } else {
            (false, UiLocale::En)
        }
    } else {
        (false, UiLocale::En)
    };

    let outcome =
        resolve_dismiss_request(has_unsaved, || show_dismiss_confirm_dialog(hwnd, locale));

    match outcome {
        DismissOutcome::DiscardAndClose => hide_quick_capture_popup_with_mode(hwnd, true),
        DismissOutcome::KeepDraftAndClose => hide_quick_capture_popup_with_mode(hwnd, false),
        DismissOutcome::StayOpen => {}
    }
}

struct MicCaptureState {
    stop: Arc<AtomicBool>,
    samples: Arc<Mutex<Vec<f32>>>,
    rate: Arc<Mutex<u32>>,
    channels: Arc<Mutex<u16>>,
    join: Option<std::thread::JoinHandle<()>>,
}

type MicTranscriptionResult = Result<String, (String, Option<PathBuf>)>;

struct QuickCaptureContext {
    data_dir: PathBuf,
    event_sender: Option<EventSender>,
    edit_hwnd: isize,
    tooltip_hwnd: isize,
    orig_edit_proc: isize,
    bg_brush: isize,
    field_brush: isize,
    font: isize,
    hint_font: isize,
    icon_font: isize,
    dpi: u32,
    theme: QcTheme,
    snapshots: Vec<Vec<u8>>,
    thumbnail: Option<CachedScreenshotThumbnail>,
    mic: Option<MicCaptureState>,
    status_hint: String,
    status_hint_is_error: bool,
    transcribing: bool,
    transcription_gen: u64,
    pending_mic_result: Option<(u64, MicTranscriptionResult)>,
    pending_save_after_transcribe: bool,
    saving: bool,
    save_gen: u64,
    save_cancel: Option<Arc<AtomicBool>>,
    pending_save_result: Option<(u64, SaveWorkerOutcome)>,
    pending_wav_path: Option<PathBuf>,
}

impl QuickCaptureContext {
    fn reset_active_operations(&mut self) {
        if let Some(mic) = self.mic.take() {
            mic.stop.store(true, Ordering::Release);
        }
        reset_transcription_fields(
            &mut self.transcribing,
            &mut self.transcription_gen,
            &mut self.pending_mic_result,
        );
        self.pending_save_after_transcribe = false;
        if let Some(cancel) = self.save_cancel.take() {
            cancel.store(true, Ordering::Release);
        }
        reset_save_fields(
            &mut self.saving,
            &mut self.save_gen,
            &mut self.pending_save_result,
        );
        self.pending_wav_path = None;
    }

    fn issue_save_cancel_token(&mut self) -> Arc<AtomicBool> {
        if let Some(prev) = self.save_cancel.take() {
            prev.store(true, Ordering::Release);
        }
        let token = Arc::new(AtomicBool::new(false));
        self.save_cancel = Some(Arc::clone(&token));
        token
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SaveWorkerOutcome {
    Saved(Option<PathBuf>),
    Canceled,
    TranscriptionFailed {
        error: String,
        wav_path: Option<PathBuf>,
    },
    SaveFailed {
        error: String,
        transcribed_text: Option<String>,
    },
}

static ACTIVE_CTX: Mutex<Option<Box<QuickCaptureContext>>> = Mutex::new(None);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MicButtonAction {
    IgnoreBusy,
    StartRecording,
    StopAndTranscribe { gen: u64 },
}

fn format_qc_wav_filename(pid: u32, seq: u64) -> String {
    format!("qc-voice-{pid}-{seq}.wav")
}

fn next_qc_wav_path(cache_dir: &Path) -> PathBuf {
    let seq = QC_WAV_SEQ.fetch_add(1, Ordering::Relaxed);
    cache_dir.join(format_qc_wav_filename(std::process::id(), seq))
}

fn merge_transcript_text(existing: &str, transcript: &str) -> String {
    if existing.trim().is_empty() {
        transcript.to_string()
    } else {
        format!("{}\r\n{}", existing.trim_end(), transcript)
    }
}

fn decide_mic_button_action(
    is_recording: bool,
    transcribing: bool,
    transcription_gen: &mut u64,
) -> MicButtonAction {
    if transcribing {
        MicButtonAction::IgnoreBusy
    } else if is_recording {
        *transcription_gen = transcription_gen.wrapping_add(1);
        MicButtonAction::StopAndTranscribe {
            gen: *transcription_gen,
        }
    } else {
        MicButtonAction::StartRecording
    }
}

fn reset_transcription_fields<R>(
    transcribing: &mut bool,
    transcription_gen: &mut u64,
    pending_mic_result: &mut Option<(u64, R)>,
) {
    *transcription_gen = transcription_gen.wrapping_add(1);
    *transcribing = false;
    *pending_mic_result = None;
}

fn store_transcription_result<R>(
    current_gen: u64,
    pending_mic_result: &mut Option<(u64, R)>,
    job_gen: u64,
    result: R,
) -> bool {
    if current_gen != job_gen {
        return false;
    }
    *pending_mic_result = Some((job_gen, result));
    true
}

fn take_matching_transcription_result<R>(
    popup_open: bool,
    current_gen: u64,
    transcribing: &mut bool,
    pending_mic_result: &mut Option<(u64, R)>,
    msg_gen: u64,
) -> Option<R> {
    if !popup_open || current_gen != msg_gen {
        if pending_mic_result
            .as_ref()
            .is_some_and(|(stored_gen, _)| *stored_gen == msg_gen)
        {
            *pending_mic_result = None;
        }
        return None;
    }
    *transcribing = false;
    match pending_mic_result.take() {
        Some((stored_gen, result)) if stored_gen == msg_gen => Some(result),
        Some(other) => {
            *pending_mic_result = Some(other);
            None
        }
        None => None,
    }
}

fn apply_transcription_outcome(
    existing_text: &str,
    result: Result<String, String>,
    locale: UiLocale,
) -> (Option<String>, String) {
    match result {
        Ok(txt) if !txt.is_empty() => (
            Some(merge_transcript_text(existing_text, &txt)),
            match locale {
                UiLocale::Ja => "音声入力完了",
                UiLocale::En => "Voice input complete",
            }
            .to_string(),
        ),
        Ok(_) => (
            None,
            match locale {
                UiLocale::Ja => "音声が検出されませんでした",
                UiLocale::En => "No speech detected",
            }
            .to_string(),
        ),
        Err(err) => (None, err),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum MicTranscriptionCompletionAction {
    FinishInteractive {
        updated_text: Option<String>,
        status_hint: String,
        is_error: bool,
        pending_wav_path: Option<PathBuf>,
    },
    LaunchDeferredSave {
        updated_text: Option<String>,
        final_body: String,
    },
}

fn resolve_mic_transcription_completion(
    existing_text: &str,
    has_snapshots: bool,
    deferred_save: bool,
    result: MicTranscriptionResult,
    locale: UiLocale,
) -> MicTranscriptionCompletionAction {
    match result {
        Ok(txt) => {
            let (updated_text, status_hint) =
                apply_transcription_outcome(existing_text, Ok(txt), locale);
            if deferred_save {
                let final_body = updated_text
                    .clone()
                    .unwrap_or_else(|| existing_text.to_string());
                if has_saveable_capture_content(&final_body, &[], false, None) || has_snapshots {
                    return MicTranscriptionCompletionAction::LaunchDeferredSave {
                        updated_text,
                        final_body,
                    };
                }
            }
            MicTranscriptionCompletionAction::FinishInteractive {
                updated_text,
                status_hint,
                is_error: false,
                pending_wav_path: None,
            }
        }
        Err((err, wav_path)) => {
            let kept_wav = wav_path.filter(|p| p.is_file());
            let has_wav = kept_wav.is_some();
            let kind = classify_transcription_error(&err);
            MicTranscriptionCompletionAction::FinishInteractive {
                updated_text: None,
                status_hint: format_transcription_failed_hint(locale, kind, has_wav),
                is_error: true,
                pending_wav_path: kept_wav,
            }
        }
    }
}

fn dispatch_mic_transcription_async<R, F, N>(
    job_gen: u64,
    work: F,
    notify: N,
) -> std::thread::JoinHandle<()>
where
    R: Send + 'static,
    F: FnOnce() -> R + Send + 'static,
    N: FnOnce(u64, R) + Send + 'static,
{
    std::thread::spawn(move || {
        let result = work();
        notify(job_gen, result);
    })
}

fn complete_mic_transcription(target_hwnd: isize, job_gen: u64, result: MicTranscriptionResult) {
    let stored = if let Ok(mut guard) = ACTIVE_CTX.lock() {
        if let Some(ctx) = guard.as_mut() {
            store_transcription_result(
                ctx.transcription_gen,
                &mut ctx.pending_mic_result,
                job_gen,
                result,
            )
        } else {
            false
        }
    } else {
        false
    };
    if stored && target_hwnd != 0 && POPUP_HWND.load(Ordering::Acquire) == target_hwnd {
        // SAFETY: `target_hwnd` matches the currently live `POPUP_HWND` and
        // `WM_APP_MIC_TRANSCRIBED` carries only the generation token in `WPARAM`.
        let _ = unsafe {
            PostMessageW(
                Some(HWND(target_hwnd as *mut _)),
                WM_APP_MIC_TRANSCRIBED,
                WPARAM(job_gen as usize),
                LPARAM(0),
            )
        };
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum RetryAudioAction {
    IgnoreBusy,
    MissingAudio,
    StartRetry { gen: u64, wav_path: PathBuf },
}

fn decide_retry_audio_action(
    saving: bool,
    pending_save_after_transcribe: bool,
    transcribing: bool,
    is_recording: bool,
    pending_wav_path: Option<&Path>,
    transcription_gen: &mut u64,
) -> RetryAudioAction {
    if saving || pending_save_after_transcribe || transcribing || is_recording {
        return RetryAudioAction::IgnoreBusy;
    }
    let Some(wav_path) = pending_wav_path.filter(|p| p.is_file()) else {
        return RetryAudioAction::MissingAudio;
    };
    *transcription_gen = transcription_gen.wrapping_add(1);
    RetryAudioAction::StartRetry {
        gen: *transcription_gen,
        wav_path: wav_path.to_path_buf(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SaveRequestDecision {
    IgnoreBusy,
    DeferUntilTranscribed,
    DismissEmpty,
    PromptPendingAudioOnly,
    StartSave { job_gen: u64 },
}

fn has_direct_save_content(body: &str, snapshots: &[Vec<u8>], has_active_mic: bool) -> bool {
    !body.trim().is_empty() || !snapshots.is_empty() || has_active_mic
}

fn decide_save_request_with_audio<F>(
    saving: bool,
    pending_save_after_transcribe: bool,
    transcribing: bool,
    save_gen: &mut u64,
    inspect_content: F,
) -> SaveRequestDecision
where
    F: FnOnce() -> (bool, bool),
{
    if saving || pending_save_after_transcribe {
        return SaveRequestDecision::IgnoreBusy;
    }
    if transcribing {
        return SaveRequestDecision::DeferUntilTranscribed;
    }
    let (has_direct_save, has_pending_wav) = inspect_content();
    if !has_direct_save {
        return if has_pending_wav {
            SaveRequestDecision::PromptPendingAudioOnly
        } else {
            SaveRequestDecision::DismissEmpty
        };
    }
    match decide_save_action(saving, save_gen) {
        Some(job_gen) => SaveRequestDecision::StartSave { job_gen },
        None => SaveRequestDecision::IgnoreBusy,
    }
}

#[cfg(test)]
fn decide_save_request<F>(
    saving: bool,
    pending_save_after_transcribe: bool,
    transcribing: bool,
    save_gen: &mut u64,
    has_saveable_content: F,
) -> SaveRequestDecision
where
    F: FnOnce() -> bool,
{
    decide_save_request_with_audio(
        saving,
        pending_save_after_transcribe,
        transcribing,
        save_gen,
        || (has_saveable_content(), false),
    )
}

fn decide_save_action(saving: bool, save_gen: &mut u64) -> Option<u64> {
    if saving {
        return None;
    }
    *save_gen = save_gen.wrapping_add(1);
    Some(*save_gen)
}

fn reset_save_fields(
    saving: &mut bool,
    save_gen: &mut u64,
    pending_save_result: &mut Option<(u64, SaveWorkerOutcome)>,
) {
    *save_gen = save_gen.wrapping_add(1);
    *saving = false;
    *pending_save_result = None;
}

fn store_save_result(
    current_gen: u64,
    pending_save_result: &mut Option<(u64, SaveWorkerOutcome)>,
    job_gen: u64,
    outcome: SaveWorkerOutcome,
) -> bool {
    if current_gen != job_gen {
        return false;
    }
    *pending_save_result = Some((job_gen, outcome));
    true
}

fn take_matching_save_result(
    popup_open: bool,
    current_gen: u64,
    saving: &mut bool,
    pending_save_result: &mut Option<(u64, SaveWorkerOutcome)>,
    msg_gen: u64,
) -> Option<SaveWorkerOutcome> {
    if !popup_open || current_gen != msg_gen {
        if pending_save_result
            .as_ref()
            .is_some_and(|(stored_gen, _)| *stored_gen == msg_gen)
        {
            *pending_save_result = None;
        }
        return None;
    }
    *saving = false;
    match pending_save_result.take() {
        Some((stored_gen, outcome)) if stored_gen == msg_gen => Some(outcome),
        Some(other) => {
            *pending_save_result = Some(other);
            None
        }
        None => None,
    }
}

fn has_saveable_capture_content(
    body: &str,
    snapshots: &[Vec<u8>],
    has_active_mic: bool,
    pending_wav_path: Option<&Path>,
) -> bool {
    !body.trim().is_empty()
        || !snapshots.is_empty()
        || has_active_mic
        || pending_wav_path.is_some_and(Path::is_file)
}

const SAVE_CANCELED_ERR: &str = "quick capture save canceled";

fn execute_transactional_save<T, S, C>(
    data_dir: &Path,
    mut body: String,
    snapshots: &[Vec<u8>],
    existing_wav_path: Option<PathBuf>,
    is_canceled: C,
    transcribe_step: Option<T>,
    save_step: S,
) -> SaveWorkerOutcome
where
    T: FnOnce(&Path) -> Result<String, (String, Option<PathBuf>)>,
    S: FnOnce(&Path, &str, &[Vec<u8>]) -> Result<Option<PathBuf>, String>,
    C: Fn() -> bool,
{
    if is_canceled() {
        return SaveWorkerOutcome::Canceled;
    }
    if let Ok(false) = stage_pending_draft_if_active(
        data_dir,
        &body,
        snapshots,
        existing_wav_path.as_deref(),
        || !is_canceled(),
    ) {
        return SaveWorkerOutcome::Canceled;
    }

    let mut transcribed_text: Option<String> = None;
    let mut remaining_wav = existing_wav_path.clone();
    if let Some(transcribe) = transcribe_step {
        if is_canceled() {
            return SaveWorkerOutcome::Canceled;
        }
        match transcribe(data_dir) {
            Ok(txt) => {
                if is_canceled() {
                    return SaveWorkerOutcome::Canceled;
                }
                if !txt.is_empty() {
                    body = merge_transcript_text(&body, &txt);
                    transcribed_text = Some(txt);
                }
                remaining_wav = None;
                if let Ok(false) =
                    stage_pending_draft_if_active(data_dir, &body, snapshots, None, || {
                        !is_canceled()
                    })
                {
                    return SaveWorkerOutcome::Canceled;
                }
            }
            Err((error, wav_path)) => {
                if is_canceled() {
                    if let Some(wav) = wav_path.as_deref() {
                        remove_staged_wav_file(wav);
                    }
                    return SaveWorkerOutcome::Canceled;
                }
                let produced_wav = wav_path.clone();
                let effective_wav = wav_path.or(existing_wav_path);
                if let Ok(false) = stage_pending_draft_if_active(
                    data_dir,
                    &body,
                    snapshots,
                    effective_wav.as_deref(),
                    || !is_canceled(),
                ) {
                    if let Some(wav) = produced_wav.as_deref() {
                        remove_staged_wav_file(wav);
                    }
                    return SaveWorkerOutcome::Canceled;
                }
                return SaveWorkerOutcome::TranscriptionFailed {
                    error,
                    wav_path: effective_wav,
                };
            }
        }
    }

    if is_canceled() {
        return SaveWorkerOutcome::Canceled;
    }

    match save_step(data_dir, &body, snapshots) {
        Ok(saved_path) => {
            let _ = clear_staged_draft_if_active(data_dir, || !is_canceled());
            if let Some(wav) = existing_wav_path.as_deref() {
                remove_staged_wav_file(wav);
            }
            SaveWorkerOutcome::Saved(saved_path)
        }
        Err(error) => {
            if is_canceled() {
                return SaveWorkerOutcome::Canceled;
            }
            let _ = stage_pending_draft_if_active(
                data_dir,
                &body,
                snapshots,
                remaining_wav.as_deref(),
                || !is_canceled(),
            );
            SaveWorkerOutcome::SaveFailed {
                error,
                transcribed_text,
            }
        }
    }
}

#[repr(C)]
struct DrawItemStruct {
    ctl_type: u32,
    ctl_id: u32,
    item_id: u32,
    item_action: u32,
    item_state: u32,
    hwnd_item: HWND,
    hdc: windows::Win32::Graphics::Gdi::HDC,
    rc_item: RECT,
    item_data: usize,
}

fn resolve_vision_ocr_config(val: &serde_json::Value) -> Option<(crate::llm::LlmConfig, String)> {
    let resolved =
        crate::llm::resolve_vision_ocr_config(val, crate::llm::VisionOcrConfigMode::QuickCapture)?;
    Some((resolved.cfg, resolved.prompt))
}

fn load_vision_ocr_config(data_dir: &Path) -> Option<(crate::llm::LlmConfig, String)> {
    let config_path = data_dir.join("config.json");
    let raw = JsonConfigStore::new(&config_path)
        .load_resolved_json()
        .ok()
        .or_else(|| std::fs::read_to_string(&config_path).ok())?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    resolve_vision_ocr_config(&val)
}

fn emit_open_scrap(
    scrap_path: &Path,
    sender: &EventSender,
    appended_entry: Option<&str>,
    ocr_replace: Option<(&str, &str)>,
) {
    if let Ok(loaded) = NoteFileStore::read_note(scrap_path) {
        let mut payload = json!({
            "path": loaded.path.to_string_lossy(),
            "filePath": loaded.path.to_string_lossy(),
            "title": loaded.path.file_name().and_then(|n| n.to_str()).unwrap_or("scrap.md"),
            "fileName": loaded.path.file_name().and_then(|n| n.to_str()).unwrap_or("scrap.md"),
            "content": loaded.content,
            "encoding": loaded.encoding_name,
            "sig": cyrb53_utf16_sig(&loaded.content),
            "command": "Quick Capture"
        });
        if let Some(entry) = appended_entry {
            payload["appendedEntry"] = json!(entry);
        }
        if let Some((marker, replacement)) = ocr_replace {
            payload["ocrReplace"] = json!({ "marker": marker, "replacement": replacement });
        }
        sender(RpcEvent {
            topic: "host:openFile".to_string(),
            payload,
        });
    }
}

struct VisionOcrJob {
    marker: String,
    b64: String,
    asset_path: String,
}

fn apply_vision_ocr_outcome(
    target_path: &Path,
    marker: &str,
    asset_path: Option<&str>,
    ocr_result: Result<String, String>,
    locale: UiLocale,
    sender: Option<&EventSender>,
) -> Result<bool, String> {
    let replacement = match ocr_result {
        Ok(text) if !text.trim().is_empty() => text
            .lines()
            .map(|l| format!("> {l}"))
            .collect::<Vec<_>>()
            .join("\n"),
        Ok(_) => format_vision_ocr_fallback(locale).to_string(),
        Err(err) => {
            let kind = classify_vision_ocr_error(&err);
            format_vision_ocr_error(locale, kind, asset_path)
        }
    };
    let replaced = ScrapStore::replace_marker_in_file(target_path, marker, &replacement)
        .map_err(|e| format!("vision ocr scrap update failed: {e}"))?;
    if replaced {
        if let Some(tx) = sender {
            emit_open_scrap(target_path, tx, None, Some((marker, &replacement)));
        }
    }
    Ok(replaced)
}

const OCR_MAX_CONCURRENCY: usize = 4;

fn run_vision_ocr_jobs_parallel<F>(
    ocr_jobs: &[VisionOcrJob],
    target_path: &Path,
    locale: UiLocale,
    sender: Option<&EventSender>,
    ocr_fn: F,
) where
    F: Fn(&str) -> Result<String, String> + Sync,
{
    if ocr_jobs.is_empty() {
        return;
    }
    if ocr_jobs.len() == 1 {
        let job = &ocr_jobs[0];
        let ocr_result = ocr_fn(&job.b64);
        let _ = apply_vision_ocr_outcome(
            target_path,
            &job.marker,
            Some(&job.asset_path),
            ocr_result,
            locale,
            sender,
        );
        return;
    }

    let workers = OCR_MAX_CONCURRENCY.min(ocr_jobs.len());
    let next_idx = AtomicUsize::new(0);

    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| loop {
                let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                let Some(job) = ocr_jobs.get(idx) else {
                    break;
                };
                let ocr_result = ocr_fn(&job.b64);
                let _ = apply_vision_ocr_outcome(
                    target_path,
                    &job.marker,
                    Some(&job.asset_path),
                    ocr_result,
                    locale,
                    sender,
                );
            });
        }
    });
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SubmitCaptureOutcome {
    Saved(Option<PathBuf>),
    Canceled,
}

fn cleanup_saved_assets(paths: &[PathBuf]) {
    for path in paths {
        if path.is_file() {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Appends Quick Capture text and optional PNG snapshots (`./assets/...`) to today's daily scrap
/// and triggers background Vision AI OCR for snapshots when a vision provider is configured.
#[cfg(any(test, feature = "test-helpers"))]
pub fn submit_quick_capture_with_snapshots(
    data_dir: &Path,
    raw_text: &str,
    snapshots: &[Vec<u8>],
    event_sender: Option<&EventSender>,
) -> Result<Option<PathBuf>, String> {
    match submit_quick_capture_with_snapshots_cancellable(
        data_dir,
        raw_text,
        snapshots,
        event_sender,
        || false,
    )? {
        SubmitCaptureOutcome::Saved(path) => Ok(path),
        SubmitCaptureOutcome::Canceled => Ok(None),
    }
}

fn submit_quick_capture_with_snapshots_cancellable<C>(
    data_dir: &Path,
    raw_text: &str,
    snapshots: &[Vec<u8>],
    event_sender: Option<&EventSender>,
    is_canceled: C,
) -> Result<SubmitCaptureOutcome, String>
where
    C: Fn() -> bool,
{
    if is_canceled() {
        return Ok(SubmitCaptureOutcome::Canceled);
    }
    let trimmed = raw_text.trim();
    if trimmed.is_empty() && snapshots.is_empty() {
        return Ok(SubmitCaptureOutcome::Saved(None));
    }

    let cfg = JsonConfigStore::new(data_dir.join("config.json"));
    let scrap_dir = ScrapStore::resolve_scrap_dir(&cfg.scrap_dir());
    std::fs::create_dir_all(&scrap_dir).map_err(|e| format!("failed to create scrap dir: {e}"))?;
    let scrap_dir_str = scrap_dir.to_string_lossy().into_owned();
    let locale = load_qc_locale(data_dir);
    let vision_cfg = if !snapshots.is_empty() {
        load_vision_ocr_config(data_dir)
    } else {
        None
    };

    let now = chrono::Local::now();
    let stamp = now.format("%Y%m%d%H%M%S%3f").to_string();
    let mut body = String::from(trimmed);
    let mut ocr_jobs: Vec<VisionOcrJob> = Vec::new();
    let mut saved_asset_paths: Vec<PathBuf> = Vec::new();

    let allowed_roots = [data_dir.to_path_buf(), scrap_dir.clone()];
    for (idx, png_bytes) in snapshots.iter().enumerate() {
        if is_canceled() {
            cleanup_saved_assets(&saved_asset_paths);
            return Ok(SubmitCaptureOutcome::Canceled);
        }
        let b64 = STANDARD.encode(png_bytes);
        let saved =
            assets_store::save_asset(data_dir, &allowed_roots, &scrap_dir_str, "png", &b64)?;
        if !saved.abs_path.is_empty() {
            saved_asset_paths.push(PathBuf::from(&saved.abs_path));
        }
        if !body.is_empty() {
            body.push_str("\n\n");
        }
        let link = if saved.rel_path.is_empty() {
            saved.file_url
        } else {
            saved.rel_path
        };
        let retry_asset_path = if saved.abs_path.is_empty() {
            link.clone()
        } else {
            saved.abs_path
        };
        body.push_str(&format!("![capture]({link})"));
        if vision_cfg.is_some() {
            let marker = vision_ocr_pending_marker(locale, &stamp, idx);
            body.push('\n');
            body.push_str(&marker);
            ocr_jobs.push(VisionOcrJob {
                marker,
                b64,
                asset_path: retry_asset_path,
            });
        }
    }

    if is_canceled() {
        cleanup_saved_assets(&saved_asset_paths);
        return Ok(SubmitCaptureOutcome::Canceled);
    }

    let entry = format!(
        "---\n## [{}] Quick Capture\n\n{}\n",
        now.format("%H:%M:%S"),
        body.trim_end_matches(['\r', '\n'])
    );
    let scrap_path = ScrapStore::append_entry(&scrap_dir, &entry, now)
        .map_err(|e| format!("quick capture append failed: {e}"))?;

    if let Some(sender) = event_sender {
        emit_open_scrap(&scrap_path, sender, Some(&entry), None);
    }

    if let (Some((llm_cfg, prompt)), false) = (vision_cfg, ocr_jobs.is_empty()) {
        let target_path = scrap_path.clone();
        let data_dir_owned = data_dir.to_path_buf();
        let sender_cloned = event_sender.cloned();
        std::thread::spawn(move || {
            run_vision_ocr_jobs_parallel(
                &ocr_jobs,
                &target_path,
                locale,
                sender_cloned.as_ref(),
                |b64| {
                    crate::llm::query_vision_sync_with_data_dir(
                        &prompt,
                        b64,
                        "image/png",
                        &llm_cfg,
                        Some(&data_dir_owned),
                    )
                },
            );
        });
    }

    Ok(SubmitCaptureOutcome::Saved(Some(scrap_path)))
}

const MIC_INIT_TIMEOUT: Duration = Duration::from_secs(3);

fn classify_wasapi_init_error(msg: &str) -> MicCaptureError {
    if msg.starts_with("GetDefaultAudioEndpoint failed") {
        MicCaptureError::NoDefaultDevice
    } else {
        MicCaptureError::StartFailed
    }
}

fn start_mic_capture_with_spawner<F>(
    timeout: Duration,
    spawn_worker: F,
) -> Result<MicCaptureState, MicCaptureError>
where
    F: FnOnce(
        Arc<AtomicBool>,
        Arc<Mutex<Vec<f32>>>,
        Arc<Mutex<u32>>,
        Arc<Mutex<u16>>,
        mpsc::SyncSender<Result<(), String>>,
    ) -> std::thread::JoinHandle<()>,
{
    let stop = Arc::new(AtomicBool::new(false));
    let samples = Arc::new(Mutex::new(Vec::new()));
    let rate = Arc::new(Mutex::new(48_000u32));
    let channels = Arc::new(Mutex::new(1u16));
    let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(), String>>(1);

    let join = spawn_worker(
        Arc::clone(&stop),
        Arc::clone(&samples),
        Arc::clone(&rate),
        Arc::clone(&channels),
        ready_tx,
    );

    match ready_rx.recv_timeout(timeout) {
        Ok(Ok(())) => Ok(MicCaptureState {
            stop,
            samples,
            rate,
            channels,
            join: Some(join),
        }),
        Ok(Err(err)) => {
            stop.store(true, Ordering::Release);
            let _ = join.join();
            Err(classify_wasapi_init_error(&err))
        }
        Err(mpsc::RecvTimeoutError::Timeout) => {
            stop.store(true, Ordering::Release);
            Err(MicCaptureError::InitTimedOut)
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            stop.store(true, Ordering::Release);
            let _ = join.join();
            Err(MicCaptureError::WorkerExitedEarly)
        }
    }
}

fn start_mic_capture() -> Result<MicCaptureState, MicCaptureError> {
    start_mic_capture_with_spawner(
        MIC_INIT_TIMEOUT,
        |stop, samples, rate, channels, ready_tx| {
            std::thread::spawn(move || {
                crate::meeting_audio::capture_wasapi_stream(
                    false,
                    stop,
                    samples,
                    rate,
                    channels,
                    Some(ready_tx),
                );
            })
        },
    )
}

fn stop_mic_to_wav(data_dir: &Path, mut mic: MicCaptureState) -> Result<PathBuf, String> {
    mic.stop.store(true, Ordering::Release);
    if let Some(j) = mic.join.take() {
        let _ = j.join();
    }
    let samples = mic.samples.lock().expect("mic samples").clone();
    if samples.is_empty() {
        let locale = load_qc_locale(data_dir);
        return Err(format_mic_error(locale, MicCaptureError::NoAudioCaptured).to_string());
    }
    let rate = *mic.rate.lock().expect("rate");
    let ch = *mic.channels.lock().expect("channels");
    let pcm16 = speech::resample_f32_to_mono_16k_i16(&samples, rate, ch);
    let wav = speech::encode_wav_pcm16(&pcm16, 16_000, 1);

    let cache_dir = speech::voice_cache_dir(data_dir);
    let _ = std::fs::create_dir_all(&cache_dir);
    let wav_path = next_qc_wav_path(&cache_dir);
    write_atomic_bytes(&wav_path, &wav).map_err(|e| e.to_string())?;
    Ok(wav_path)
}

fn transcribe_staged_wav_with<F>(
    data_dir: &Path,
    wav_path: &Path,
    transcribe_fn: F,
) -> Result<String, String>
where
    F: FnOnce(&Path, &Path, &str) -> Result<String, String>,
{
    let res = transcribe_fn(data_dir, wav_path, "");
    if res.is_ok() {
        let _ = std::fs::remove_file(wav_path);
    }
    res
}

fn transcribe_staged_wav(data_dir: &Path, wav_path: &Path) -> Result<String, String> {
    transcribe_staged_wav_with(data_dir, wav_path, speech::transcribe_wav_file)
}

fn retry_staged_wav_with<F>(
    data_dir: &Path,
    wav_path: PathBuf,
    transcribe_wav: F,
) -> Result<String, (String, Option<PathBuf>)>
where
    F: FnOnce(&Path, &Path) -> Result<String, String>,
{
    transcribe_wav(data_dir, &wav_path).map_err(|err| (err, Some(wav_path)))
}

fn stop_mic_and_transcribe_with_wav_using_cancellable<S, T, C>(
    data_dir: &Path,
    mic: MicCaptureState,
    is_canceled: C,
    on_wav_staged: S,
    transcribe_wav: T,
) -> MicTranscriptionResult
where
    S: FnOnce(&Path),
    T: FnOnce(&Path, &Path) -> Result<String, String>,
    C: Fn() -> bool,
{
    if is_canceled() {
        mic.stop.store(true, Ordering::Release);
        return Err((SAVE_CANCELED_ERR.to_string(), None));
    }
    let wav_path = stop_mic_to_wav(data_dir, mic).map_err(|err| (err, None))?;
    if is_canceled() {
        remove_staged_wav_file(&wav_path);
        return Err((SAVE_CANCELED_ERR.to_string(), None));
    }
    on_wav_staged(&wav_path);
    if is_canceled() {
        remove_staged_wav_file(&wav_path);
        return Err((SAVE_CANCELED_ERR.to_string(), None));
    }
    let res = transcribe_wav(data_dir, &wav_path).map_err(|err| (err, Some(wav_path.clone())));
    if is_canceled() {
        remove_staged_wav_file(&wav_path);
    }
    res
}

fn stop_mic_and_transcribe_with_wav_using<S, T>(
    data_dir: &Path,
    mic: MicCaptureState,
    on_wav_staged: S,
    transcribe_wav: T,
) -> MicTranscriptionResult
where
    S: FnOnce(&Path),
    T: FnOnce(&Path, &Path) -> Result<String, String>,
{
    stop_mic_and_transcribe_with_wav_using_cancellable(
        data_dir,
        mic,
        || false,
        on_wav_staged,
        transcribe_wav,
    )
}

fn stop_mic_and_transcribe_with_wav<S>(
    data_dir: &Path,
    mic: MicCaptureState,
    on_wav_staged: S,
) -> MicTranscriptionResult
where
    S: FnOnce(&Path),
{
    stop_mic_and_transcribe_with_wav_using(data_dir, mic, on_wav_staged, transcribe_staged_wav)
}

fn stop_mic_and_transcribe_with_wav_cancellable<S, C>(
    data_dir: &Path,
    mic: MicCaptureState,
    is_canceled: C,
    on_wav_staged: S,
) -> MicTranscriptionResult
where
    S: FnOnce(&Path),
    C: Fn() -> bool,
{
    stop_mic_and_transcribe_with_wav_using_cancellable(
        data_dir,
        mic,
        is_canceled,
        on_wav_staged,
        transcribe_staged_wav,
    )
}

struct SaveJob {
    job_gen: u64,
    cancel: Arc<AtomicBool>,
    body: String,
    snaps: Vec<Vec<u8>>,
    active_mic: Option<MicCaptureState>,
    existing_wav: Option<PathBuf>,
    dir: PathBuf,
    sender: Option<EventSender>,
    target_hwnd: isize,
}

unsafe fn spawn_save_job(hwnd: HWND, job: SaveJob) {
    sync_quick_capture_controls(hwnd);

    let SaveJob {
        job_gen,
        cancel,
        body,
        snaps,
        active_mic,
        existing_wav,
        dir,
        sender,
        target_hwnd,
    } = job;

    std::thread::spawn(move || {
        if let Some(mic) = active_mic.as_ref() {
            mic.stop.store(true, Ordering::Release);
        }
        let cancel_for_mic = Arc::clone(&cancel);
        let transcribe_step = active_mic.map(|mic| {
            let body_for_stage = body.clone();
            let snaps_for_stage = snaps.clone();
            move |data_dir: &Path| {
                stop_mic_and_transcribe_with_wav_cancellable(
                    data_dir,
                    mic,
                    || cancel_for_mic.load(Ordering::Acquire),
                    |wav_path| {
                        let _ = stage_pending_draft_if_active(
                            data_dir,
                            &body_for_stage,
                            &snaps_for_stage,
                            Some(wav_path),
                            || !cancel_for_mic.load(Ordering::Acquire),
                        );
                    },
                )
            }
        });
        let cancel_for_exec = Arc::clone(&cancel);
        let cancel_for_submit = Arc::clone(&cancel);
        let outcome = execute_transactional_save(
            &dir,
            body,
            &snaps,
            existing_wav,
            || cancel_for_exec.load(Ordering::Acquire),
            transcribe_step,
            |data_dir, text, images| match submit_quick_capture_with_snapshots_cancellable(
                data_dir,
                text,
                images,
                sender.as_ref(),
                || cancel_for_submit.load(Ordering::Acquire),
            )? {
                SubmitCaptureOutcome::Saved(path) => Ok(path),
                SubmitCaptureOutcome::Canceled => Err(SAVE_CANCELED_ERR.to_string()),
            },
        );
        if matches!(outcome, SaveWorkerOutcome::Canceled) {
            return;
        }
        let stored = if let Ok(mut guard) = ACTIVE_CTX.lock() {
            if let Some(ctx) = guard.as_mut() {
                store_save_result(ctx.save_gen, &mut ctx.pending_save_result, job_gen, outcome)
            } else {
                false
            }
        } else {
            false
        };
        if stored && target_hwnd != 0 && POPUP_HWND.load(Ordering::Acquire) == target_hwnd {
            let _ = PostMessageW(
                Some(HWND(target_hwnd as *mut _)),
                WM_APP_SAVE_COMPLETED,
                WPARAM(job_gen as usize),
                LPARAM(0),
            );
        }
    });
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EditKeyAction {
    DismissPopup,
    TriggerSave,
    ForwardToEdit,
}

fn update_edit_ime_composing_state(flag: &AtomicBool, msg: u32) {
    match msg {
        WM_IME_STARTCOMPOSITION => flag.store(true, Ordering::Release),
        WM_IME_ENDCOMPOSITION => flag.store(false, Ordering::Release),
        _ => {}
    }
}

fn decide_edit_keydown_action(
    vk: u16,
    ctrl_down: bool,
    ime_composing_flag: bool,
    has_comp_str: bool,
) -> EditKeyAction {
    if ime_composing_flag || has_comp_str {
        return EditKeyAction::ForwardToEdit;
    }
    if vk == VK_ESCAPE.0 {
        EditKeyAction::DismissPopup
    } else if vk == VK_RETURN.0 && ctrl_down {
        EditKeyAction::TriggerSave
    } else {
        EditKeyAction::ForwardToEdit
    }
}

unsafe fn edit_has_ime_composition_string(hwnd: HWND) -> bool {
    let himc = ImmGetContext(hwnd);
    if himc.is_invalid() {
        return false;
    }
    let comp_bytes = ImmGetCompositionStringW(himc, GCS_COMPSTR, None, 0);
    let _ = ImmReleaseContext(hwnd, himc);
    comp_bytes > 0
}

unsafe extern "system" fn edit_subclass_proc(
    hwnd: HWND,
    msg: u32,
    w_param: WPARAM,
    l_param: LPARAM,
) -> LRESULT {
    update_edit_ime_composing_state(&EDIT_IME_COMPOSING, msg);
    if msg == WM_KEYDOWN {
        let vk = w_param.0 as u16;
        let ctrl_down = (GetKeyState(VK_CONTROL.0 as i32) as u16 & 0x8000) != 0;
        let is_intercept_key = vk == VK_ESCAPE.0 || (vk == VK_RETURN.0 && ctrl_down);
        if is_intercept_key {
            let ime_flag = EDIT_IME_COMPOSING.load(Ordering::Acquire);
            let has_comp_str = if ime_flag {
                true
            } else {
                edit_has_ime_composition_string(hwnd)
            };
            match decide_edit_keydown_action(vk, ctrl_down, ime_flag, has_comp_str) {
                EditKeyAction::DismissPopup => {
                    if let Ok(parent) = GetParent(hwnd) {
                        request_dismiss_quick_capture_popup(parent);
                        return LRESULT(0);
                    }
                }
                EditKeyAction::TriggerSave => {
                    if let Ok(parent) = GetParent(hwnd) {
                        let _ = SendMessageW(
                            parent,
                            WM_COMMAND,
                            Some(WPARAM(ID_BTN_SAVE)),
                            Some(LPARAM(0)),
                        );
                        return LRESULT(0);
                    }
                }
                EditKeyAction::ForwardToEdit => {}
            }
        }
    }
    let orig = GetWindowLongPtrW(hwnd, GWLP_USERDATA);
    if orig != 0 {
        let proc_fn: WNDPROC = Some(std::mem::transmute::<
            isize,
            unsafe extern "system" fn(
                windows::Win32::Foundation::HWND,
                u32,
                windows::Win32::Foundation::WPARAM,
                windows::Win32::Foundation::LPARAM,
            ) -> windows::Win32::Foundation::LRESULT,
        >(orig));
        return CallWindowProcW(proc_fn, hwnd, msg, w_param, l_param);
    }
    DefWindowProcW(hwnd, msg, w_param, l_param)
}

unsafe fn draw_round_button(dis: &DrawItemStruct) {
    let id = dis.ctl_id as usize;
    let pressed = (dis.item_state & ODS_SELECTED) != 0;
    let disabled = (dis.item_state & ODS_DISABLED) != 0;
    let focused = (dis.item_state & ODS_FOCUS) != 0;

    let (theme, icon_font, hint_font, snap_cnt, is_rec, is_saving, dpi) =
        if let Ok(guard) = ACTIVE_CTX.lock() {
            if let Some(ctx) = guard.as_ref() {
                (
                    ctx.theme,
                    ctx.icon_font,
                    ctx.hint_font,
                    ctx.snapshots.len(),
                    ctx.mic.is_some(),
                    ctx.saving || ctx.pending_save_after_transcribe,
                    ctx.dpi,
                )
            } else {
                return;
            }
        } else {
            return;
        };

    let layout = QuickCaptureLayout::for_dpi(dpi);
    let is_disabled = disabled || (is_saving && id != ID_BTN_CANCEL);
    let is_inline_remove = id == ID_BTN_REMOVE_SCREENSHOT;

    let (glyph, badge, is_save, active_rec) = match id {
        ID_BTN_SAVE => ("\u{E724}", String::new(), true, false),
        ID_BTN_CANCEL => ("\u{E711}", String::new(), false, false),
        ID_BTN_RETRY_AUDIO => ("\u{E72C}", String::new(), false, false),
        ID_BTN_DISCARD_AUDIO => ("\u{E74D}", String::new(), false, false),
        ID_BTN_REMOVE_SCREENSHOT => ("\u{E711}", String::new(), false, false),
        ID_BTN_CAPTURE => (
            "\u{E722}",
            if snap_cnt > 0 {
                snap_cnt.to_string()
            } else {
                String::new()
            },
            false,
            false,
        ),
        ID_BTN_MIC => (
            if is_rec { "\u{E71A}" } else { "\u{E720}" },
            String::new(),
            false,
            is_rec,
        ),
        _ => ("", String::new(), false, false),
    };

    let fill_col = if is_disabled {
        theme.btn
    } else if is_save {
        if pressed {
            theme.btn_save_pressed
        } else {
            theme.btn_save
        }
    } else if active_rec {
        theme.btn_rec
    } else if pressed {
        theme.btn_pressed
    } else {
        theme.btn
    };
    let border_col = if is_disabled {
        if is_inline_remove {
            theme.btn
        } else {
            theme.border
        }
    } else if is_save {
        theme.btn_save
    } else if active_rec {
        theme.btn_rec
    } else if is_inline_remove && !pressed {
        theme.btn
    } else {
        theme.border
    };
    let txt_col = if is_disabled {
        theme.hint
    } else if is_save {
        theme.text_on_save
    } else if active_rec {
        0x00FF_FFFF
    } else if is_inline_remove {
        if pressed {
            theme.text
        } else {
            theme.hint
        }
    } else {
        theme.text
    };

    let corner_radius = if is_inline_remove {
        layout.screenshot_chip_layout(false).remove_corner_radius
    } else {
        layout.btn_corner_radius
    };

    let bg_fill = if is_inline_remove {
        theme.btn
    } else {
        theme.bg
    };
    let bg_brush = CreateSolidBrush(COLORREF(bg_fill));
    FillRect(dis.hdc, &dis.rc_item, bg_brush);
    let _ = DeleteObject(HGDIOBJ(bg_brush.0));

    let brush = CreateSolidBrush(COLORREF(fill_col));
    let pen = CreatePen(PS_SOLID, 1, COLORREF(border_col));
    let old_b = SelectObject(dis.hdc, HGDIOBJ(brush.0));
    let old_p = SelectObject(dis.hdc, HGDIOBJ(pen.0));
    let _ = RoundRect(
        dis.hdc,
        dis.rc_item.left,
        dis.rc_item.top,
        dis.rc_item.right,
        dis.rc_item.bottom,
        corner_radius,
        corner_radius,
    );
    SelectObject(dis.hdc, old_b);
    SelectObject(dis.hdc, old_p);
    let _ = DeleteObject(HGDIOBJ(brush.0));
    let _ = DeleteObject(HGDIOBJ(pen.0));

    if focused && !is_disabled {
        let (outer_col, inner_col) = focus_ring_colors(&theme, fill_col, is_save || active_rec);
        let ring_w = layout.focus_ring_width;
        let inset = (ring_w + 1) / 2;
        let outer_radius = (corner_radius - ring_w).max(2);
        let focus_pen = CreatePen(PS_SOLID, ring_w, COLORREF(outer_col));
        let old_fb = SelectObject(dis.hdc, GetStockObject(NULL_BRUSH));
        let old_fp = SelectObject(dis.hdc, HGDIOBJ(focus_pen.0));
        let _ = RoundRect(
            dis.hdc,
            dis.rc_item.left + inset,
            dis.rc_item.top + inset,
            dis.rc_item.right - inset,
            dis.rc_item.bottom - inset,
            outer_radius,
            outer_radius,
        );
        SelectObject(dis.hdc, old_fp);
        let _ = DeleteObject(HGDIOBJ(focus_pen.0));

        if let Some(inner_ring_col) = inner_col {
            let inner_w = scale_dip(1, layout.dpi).max(1);
            let inner_inset = inset + ring_w;
            let inner_radius = (outer_radius - inner_w * 2).max(2);
            if dis.rc_item.right - dis.rc_item.left > inner_inset * 2 + 2
                && dis.rc_item.bottom - dis.rc_item.top > inner_inset * 2 + 2
            {
                let inner_pen = CreatePen(PS_SOLID, inner_w, COLORREF(inner_ring_col));
                let old_ip = SelectObject(dis.hdc, HGDIOBJ(inner_pen.0));
                let _ = RoundRect(
                    dis.hdc,
                    dis.rc_item.left + inner_inset,
                    dis.rc_item.top + inner_inset,
                    dis.rc_item.right - inner_inset,
                    dis.rc_item.bottom - inner_inset,
                    inner_radius,
                    inner_radius,
                );
                SelectObject(dis.hdc, old_ip);
                let _ = DeleteObject(HGDIOBJ(inner_pen.0));
            }
        }
        SelectObject(dis.hdc, old_fb);
    }

    SetBkMode(dis.hdc, TRANSPARENT);
    SetTextColor(dis.hdc, COLORREF(txt_col));
    if icon_font != 0 {
        SelectObject(dis.hdc, HGDIOBJ(icon_font as *mut _));
    }
    let mut rc = dis.rc_item;
    if !badge.is_empty() {
        rc.right -= layout.badge_glyph_inset;
        draw_centered_text(dis.hdc, glyph, &mut rc);
        if hint_font != 0 {
            SelectObject(dis.hdc, HGDIOBJ(hint_font as *mut _));
        }
        let mut brc = dis.rc_item;
        brc.left = brc.right - layout.badge_width;
        draw_centered_text(dis.hdc, &badge, &mut brc);
    } else {
        draw_centered_text(dis.hdc, glyph, &mut rc);
    }
}

unsafe fn draw_centered_text(hdc: HDC, text: &str, rc: &mut RECT) {
    let mut wide: Vec<u16> = text.encode_utf16().collect();
    let _ = DrawTextW(hdc, &mut wide, rc, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
}

unsafe fn read_edit_text(edit: HWND) -> String {
    let len = GetWindowTextLengthW(edit);
    let mut buf = vec![0u16; (len as usize) + 1];
    let copied = GetWindowTextW(edit, &mut buf);
    String::from_utf16_lossy(&buf[..copied as usize])
}

struct PaintGuard<F: FnOnce()> {
    on_drop: Option<F>,
}

impl<F: FnOnce()> PaintGuard<F> {
    fn new(on_drop: F) -> Self {
        Self {
            on_drop: Some(on_drop),
        }
    }
}

impl<F: FnOnce()> Drop for PaintGuard<F> {
    fn drop(&mut self) {
        if let Some(f) = self.on_drop.take() {
            f();
        }
    }
}

struct PaintStateSnapshot {
    theme: QcTheme,
    hint: String,
    hint_is_error: bool,
    hint_font: isize,
    has_pending_audio: bool,
    dpi: u32,
    snapshot_count: usize,
    thumbnail: Option<CachedScreenshotThumbnail>,
    locale: UiLocale,
}

fn snapshot_paint_state(
    active_ctx: &Mutex<Option<Box<QuickCaptureContext>>>,
) -> Option<PaintStateSnapshot> {
    let guard = active_ctx.lock().ok()?;
    let ctx = guard.as_ref()?;
    let has_pending_audio = ctx.pending_wav_path.as_ref().is_some_and(|p| p.is_file());
    Some(PaintStateSnapshot {
        theme: ctx.theme,
        hint: ctx.status_hint.clone(),
        hint_is_error: ctx.status_hint_is_error,
        hint_font: ctx.hint_font,
        has_pending_audio,
        dpi: ctx.dpi,
        snapshot_count: ctx.snapshots.len(),
        thumbnail: ctx.thumbnail,
        locale: load_qc_locale(&ctx.data_dir),
    })
}

fn claim_popup_destroy_ownership(popup_hwnd: &AtomicIsize, hwnd_raw: isize) -> bool {
    hwnd_raw != 0
        && popup_hwnd
            .compare_exchange(hwnd_raw, 0, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
}

fn should_skip_prewarm<F: FnOnce(isize) -> bool>(
    popup_open: &AtomicBool,
    popup_hwnd: &AtomicIsize,
    is_valid_window: F,
) -> bool {
    if popup_open.load(Ordering::Acquire) {
        return true;
    }
    let existing = popup_hwnd.load(Ordering::Acquire);
    existing != 0 && is_valid_window(existing)
}

fn hidden_popup_hwnd_to_evict<F: FnOnce(isize) -> bool>(
    popup_open: &AtomicBool,
    popup_hwnd: &AtomicIsize,
    is_valid_window: F,
) -> Option<isize> {
    if popup_open.load(Ordering::Acquire) {
        return None;
    }
    let existing = popup_hwnd.load(Ordering::Acquire);
    if existing == 0 {
        return None;
    }
    if is_valid_window(existing) {
        Some(existing)
    } else {
        let _ = popup_hwnd.compare_exchange(existing, 0, Ordering::AcqRel, Ordering::Acquire);
        None
    }
}

unsafe extern "system" fn quick_capture_wnd_proc(
    hwnd: HWND,
    msg: u32,
    w_param: WPARAM,
    l_param: LPARAM,
) -> LRESULT {
    match msg {
        WM_ERASEBKGND => LRESULT(1),
        WM_NCHITTEST => {
            let hit = DefWindowProcW(hwnd, msg, w_param, l_param);
            if hit.0 == 1 {
                LRESULT(HTCAPTION)
            } else {
                hit
            }
        }
        WM_DPICHANGED => {
            let new_dpi = normalize_dpi((w_param.0 & 0xFFFF) as u32);
            let origin = if l_param.0 != 0 {
                let suggested = &*(l_param.0 as *const RECT);
                Some((suggested.left, suggested.top))
            } else {
                None
            };
            apply_quick_capture_dpi_layout(hwnd, new_dpi, origin);
            LRESULT(0)
        }
        WM_PAINT => {
            let mut ps = PAINTSTRUCT::default();
            let hdc = BeginPaint(hwnd, &mut ps);
            let _end_paint = PaintGuard::new(|| {
                let _ = EndPaint(hwnd, &ps);
            });
            let mut rc = RECT::default();
            let _ = GetClientRect(hwnd, &mut rc);

            let Some(paint) = snapshot_paint_state(&ACTIVE_CTX) else {
                return LRESULT(0);
            };
            let theme = paint.theme;
            let layout = QuickCaptureLayout::for_dpi(paint.dpi);

            let bg = CreateSolidBrush(COLORREF(theme.bg));
            FillRect(hdc, &rc, bg);
            let _ = DeleteObject(HGDIOBJ(bg.0));

            let border_pen = CreatePen(PS_SOLID, 1, COLORREF(theme.border));
            let old_p = SelectObject(hdc, HGDIOBJ(border_pen.0));
            let old_b = SelectObject(hdc, GetStockObject(NULL_BRUSH));
            let _ = RoundRect(
                hdc,
                rc.left,
                rc.top,
                rc.right,
                rc.bottom,
                layout.window_corner_radius,
                layout.window_corner_radius,
            );
            SelectObject(hdc, old_b);
            SelectObject(hdc, old_p);
            let _ = DeleteObject(HGDIOBJ(border_pen.0));

            let mut hint_rc = layout.hint_rect(paint.has_pending_audio);
            let mut draw_hint_text = !paint.hint.is_empty();

            if paint.snapshot_count > 0 {
                let chip = layout.screenshot_chip_layout(paint.has_pending_audio);
                let chip_brush = CreateSolidBrush(COLORREF(theme.btn));
                let chip_pen = CreatePen(PS_SOLID, 1, COLORREF(theme.border));
                let old_cb = SelectObject(hdc, HGDIOBJ(chip_brush.0));
                let old_cp = SelectObject(hdc, HGDIOBJ(chip_pen.0));
                let _ = RoundRect(
                    hdc,
                    chip.chip_rect.left,
                    chip.chip_rect.top,
                    chip.chip_rect.right,
                    chip.chip_rect.bottom,
                    chip.corner_radius,
                    chip.corner_radius,
                );
                SelectObject(hdc, old_cb);
                SelectObject(hdc, old_cp);
                let _ = DeleteObject(HGDIOBJ(chip_brush.0));
                let _ = DeleteObject(HGDIOBJ(chip_pen.0));

                let thumb_bg = CreateSolidBrush(COLORREF(theme.field));
                let thumb_pen = CreatePen(PS_SOLID, 1, COLORREF(theme.border));
                let old_tb = SelectObject(hdc, HGDIOBJ(thumb_bg.0));
                let old_tp = SelectObject(hdc, HGDIOBJ(thumb_pen.0));
                let thumb_radius = scale_dip(4, paint.dpi).max(2);
                let _ = RoundRect(
                    hdc,
                    chip.thumb_rect.left,
                    chip.thumb_rect.top,
                    chip.thumb_rect.right,
                    chip.thumb_rect.bottom,
                    thumb_radius,
                    thumb_radius,
                );
                SelectObject(hdc, old_tb);
                SelectObject(hdc, old_tp);
                let _ = DeleteObject(HGDIOBJ(thumb_bg.0));
                let _ = DeleteObject(HGDIOBJ(thumb_pen.0));

                if let Some(thumb) = paint.thumbnail {
                    if thumb.hbitmap != 0 && thumb.width > 0 && thumb.height > 0 {
                        let inner_w = (chip.thumb_rect.right - chip.thumb_rect.left - 2).max(0);
                        let inner_h = (chip.thumb_rect.bottom - chip.thumb_rect.top - 2).max(0);
                        let draw_w = thumb.width.min(inner_w);
                        let draw_h = thumb.height.min(inner_h);
                        if draw_w > 0 && draw_h > 0 {
                            let dst_x = chip.thumb_rect.left + 1 + (inner_w - draw_w) / 2;
                            let dst_y = chip.thumb_rect.top + 1 + (inner_h - draw_h) / 2;
                            let mem_dc = CreateCompatibleDC(Some(hdc));
                            if !mem_dc.is_invalid() {
                                let old_bmp =
                                    SelectObject(mem_dc, HGDIOBJ(thumb.hbitmap as *mut _));
                                let _ = BitBlt(
                                    hdc,
                                    dst_x,
                                    dst_y,
                                    draw_w,
                                    draw_h,
                                    Some(mem_dc),
                                    0,
                                    0,
                                    SRCCOPY,
                                );
                                SelectObject(mem_dc, old_bmp);
                                let _ = DeleteDC(mem_dc);
                            }
                        }
                    }
                }

                let count_label = captured_images_status_hint(paint.locale, paint.snapshot_count);
                SetBkMode(hdc, TRANSPARENT);
                SetTextColor(hdc, COLORREF(theme.text));
                if paint.hint_font != 0 {
                    SelectObject(hdc, HGDIOBJ(paint.hint_font as *mut _));
                }
                let mut label_rc = chip.label_rect;
                if label_rc.right > label_rc.left {
                    let mut label_w: Vec<u16> = count_label.encode_utf16().collect();
                    let _ = DrawTextW(
                        hdc,
                        &mut label_w,
                        &mut label_rc,
                        DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS,
                    );
                }

                hint_rc = chip.remaining_hint_rect;
                if !paint.hint_is_error && paint.hint == count_label {
                    draw_hint_text = false;
                }
            }

            if draw_hint_text && hint_rc.right > hint_rc.left {
                SetBkMode(hdc, TRANSPARENT);
                let hint_color = if paint.hint_is_error {
                    if theme.is_dark {
                        0x0073_8FE5 // #e58f73 muted warm coral-amber
                    } else {
                        0x002C_47B8 // #b8472c high-contrast warm red-amber on light
                    }
                } else {
                    theme.hint
                };
                SetTextColor(hdc, COLORREF(hint_color));
                if paint.hint_font != 0 {
                    SelectObject(hdc, HGDIOBJ(paint.hint_font as *mut _));
                }
                let mut hint_w: Vec<u16> = paint.hint.encode_utf16().collect();
                let _ = DrawTextW(
                    hdc,
                    &mut hint_w,
                    &mut hint_rc,
                    DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS,
                );
            }

            LRESULT(0)
        }
        WM_CTLCOLOREDIT => {
            let hdc = windows::Win32::Graphics::Gdi::HDC(w_param.0 as *mut _);
            if let Ok(guard) = ACTIVE_CTX.lock() {
                if let Some(ctx) = guard.as_ref() {
                    SetTextColor(hdc, COLORREF(ctx.theme.text));
                    SetBkColor(hdc, COLORREF(ctx.theme.bg));
                    return LRESULT(ctx.bg_brush);
                }
            }
            DefWindowProcW(hwnd, msg, w_param, l_param)
        }
        WM_DRAWITEM => {
            if l_param.0 != 0 {
                let dis = &*(l_param.0 as *const DrawItemStruct);
                draw_round_button(dis);
                return LRESULT(1);
            }
            DefWindowProcW(hwnd, msg, w_param, l_param)
        }
        WM_COMMAND => {
            let cmd_id = w_param.0 & 0xFFFF;
            let notify = (w_param.0 >> 16) as u32;
            if cmd_id == ID_EDIT && notify == EN_CHANGE {
                let has_pending_audio = ACTIVE_CTX
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().map(|c| c.pending_wav_path.is_some()))
                    .unwrap_or(false);
                if has_pending_audio {
                    sync_quick_capture_controls(hwnd);
                }
                return LRESULT(0);
            } else if cmd_id == ID_BTN_RETRY_AUDIO && (notify == BN_CLICKED || l_param.0 == 0) {
                let retry_job = if let Ok(mut guard) = ACTIVE_CTX.lock() {
                    if let Some(ctx) = guard.as_mut() {
                        match decide_retry_audio_action(
                            ctx.saving,
                            ctx.pending_save_after_transcribe,
                            ctx.transcribing,
                            ctx.mic.is_some(),
                            ctx.pending_wav_path.as_deref(),
                            &mut ctx.transcription_gen,
                        ) {
                            RetryAudioAction::IgnoreBusy => None,
                            RetryAudioAction::MissingAudio => {
                                let body = read_edit_text(HWND(ctx.edit_hwnd as *mut _));
                                discard_staged_audio(
                                    &ctx.data_dir,
                                    &body,
                                    &ctx.snapshots,
                                    &mut ctx.pending_wav_path,
                                );
                                ctx.status_hint.clear();
                                ctx.status_hint_is_error = false;
                                None
                            }
                            RetryAudioAction::StartRetry { gen, wav_path } => {
                                ctx.transcribing = true;
                                ctx.pending_mic_result = None;
                                let locale = load_qc_locale(&ctx.data_dir);
                                ctx.status_hint = transcribing_status_hint(locale);
                                ctx.status_hint_is_error = false;
                                Some((ctx.data_dir.clone(), wav_path, gen, hwnd.0 as isize))
                            }
                        }
                    } else {
                        None
                    }
                } else {
                    None
                };

                sync_quick_capture_controls(hwnd);

                if let Some((dir, wav_path, gen, target_hwnd)) = retry_job {
                    let _ = dispatch_mic_transcription_async(
                        gen,
                        move || retry_staged_wav_with(&dir, wav_path, transcribe_staged_wav),
                        move |job_gen, result| {
                            complete_mic_transcription(target_hwnd, job_gen, result);
                        },
                    );
                }
                return LRESULT(0);
            } else if cmd_id == ID_BTN_DISCARD_AUDIO && (notify == BN_CLICKED || l_param.0 == 0) {
                if let Ok(mut guard) = ACTIVE_CTX.lock() {
                    if let Some(ctx) = guard.as_mut() {
                        if ctx.saving
                            || ctx.pending_save_after_transcribe
                            || ctx.transcribing
                            || ctx.mic.is_some()
                        {
                            return LRESULT(0);
                        }
                        let body = read_edit_text(HWND(ctx.edit_hwnd as *mut _));
                        let locale = load_qc_locale(&ctx.data_dir);
                        discard_staged_audio(
                            &ctx.data_dir,
                            &body,
                            &ctx.snapshots,
                            &mut ctx.pending_wav_path,
                        );
                        ctx.status_hint = audio_discarded_status_hint(locale);
                        ctx.status_hint_is_error = false;
                    }
                }
                sync_quick_capture_controls(hwnd);
                return LRESULT(0);
            } else if cmd_id == ID_BTN_CAPTURE && (notify == BN_CLICKED || l_param.0 == 0) {
                let (is_saving, accent_bgr, locale) = ACTIVE_CTX
                    .lock()
                    .ok()
                    .and_then(|g| {
                        g.as_ref().map(|c| {
                            (
                                c.saving || c.pending_save_after_transcribe,
                                c.theme.btn_save,
                                load_qc_locale(&c.data_dir),
                            )
                        })
                    })
                    .unwrap_or((false, 0x00C2_7400, UiLocale::Ja));
                if is_saving {
                    return LRESULT(0);
                }
                let _ = ShowWindow(hwnd, SW_HIDE);
                std::thread::sleep(std::time::Duration::from_millis(80));
                if let Ok(Some(png)) =
                    imgcap::capture_region_interactive_with_accent_and_locale(accent_bgr, locale)
                {
                    let (dpi, thumb_bg) = ACTIVE_CTX
                        .lock()
                        .ok()
                        .and_then(|g| g.as_ref().map(|c| (c.dpi, c.theme.field)))
                        .unwrap_or((BASE_DPI, 0x0021_2320));
                    let layout = QuickCaptureLayout::for_dpi(dpi);
                    let next_thumb = create_thumbnail_hbitmap(&png, &layout, thumb_bg);
                    let mut old_thumb: Option<isize> = None;
                    let mut installed = false;
                    if let Ok(mut guard) = ACTIVE_CTX.lock() {
                        if let Some(ctx) = guard.as_mut() {
                            ctx.snapshots.push(png);
                            old_thumb = replace_cached_thumbnail(&mut ctx.thumbnail, next_thumb);
                            installed = true;
                            let locale = load_qc_locale(&ctx.data_dir);
                            ctx.status_hint =
                                captured_images_status_hint(locale, ctx.snapshots.len());
                            ctx.status_hint_is_error = false;
                        }
                    }
                    if !installed {
                        delete_hbitmap_if_nonzero(next_thumb.map(|t| t.hbitmap));
                    }
                    delete_hbitmap_if_nonzero(old_thumb);
                }
                let _ = ShowWindow(hwnd, SW_SHOW);
                let _ = SetForegroundWindow(hwnd);
                sync_quick_capture_controls(hwnd);
                return LRESULT(0);
            } else if cmd_id == ID_BTN_REMOVE_SCREENSHOT && (notify == BN_CLICKED || l_param.0 == 0)
            {
                let mut next_png_for_thumb: Option<(Vec<u8>, u32, u32)> = None;
                let mut old_thumb: Option<isize> = None;
                let mut focus_edit: Option<HWND> = None;
                if let Ok(mut guard) = ACTIVE_CTX.lock() {
                    if let Some(ctx) = guard.as_mut() {
                        if ctx.saving || ctx.pending_save_after_transcribe {
                            return LRESULT(0);
                        }
                        let body = read_edit_text(HWND(ctx.edit_hwnd as *mut _));
                        let locale = load_qc_locale(&ctx.data_dir);
                        let pending_wav = ctx.pending_wav_path.clone();
                        if remove_latest_snapshot_and_sync_draft(
                            &ctx.data_dir,
                            &body,
                            &mut ctx.snapshots,
                            pending_wav.as_deref(),
                        ) {
                            if let Some(latest_png) = ctx.snapshots.last() {
                                next_png_for_thumb =
                                    Some((latest_png.clone(), ctx.dpi, ctx.theme.field));
                            } else {
                                old_thumb = replace_cached_thumbnail(&mut ctx.thumbnail, None);
                                focus_edit = Some(HWND(ctx.edit_hwnd as *mut _));
                            }
                            let busy_audio = ctx.mic.is_some() || ctx.transcribing;
                            if !busy_audio && !ctx.status_hint_is_error {
                                if ctx.snapshots.is_empty() {
                                    ctx.status_hint.clear();
                                } else {
                                    ctx.status_hint =
                                        captured_images_status_hint(locale, ctx.snapshots.len());
                                }
                            }
                        }
                    }
                }
                if let Some((png, dpi, thumb_bg)) = next_png_for_thumb {
                    let layout = QuickCaptureLayout::for_dpi(dpi);
                    let next_thumb = create_thumbnail_hbitmap(&png, &layout, thumb_bg);
                    let mut installed = false;
                    if let Ok(mut guard) = ACTIVE_CTX.lock() {
                        if let Some(ctx) = guard.as_mut() {
                            if !ctx.snapshots.is_empty() {
                                old_thumb =
                                    replace_cached_thumbnail(&mut ctx.thumbnail, next_thumb);
                                installed = true;
                            }
                        }
                    }
                    if !installed {
                        delete_hbitmap_if_nonzero(next_thumb.map(|t| t.hbitmap));
                    }
                }
                delete_hbitmap_if_nonzero(old_thumb);
                sync_quick_capture_controls(hwnd);
                if let Some(eh) = focus_edit {
                    if !eh.is_invalid() {
                        let _ = SetFocus(Some(eh));
                    }
                }
                return LRESULT(0);
            } else if cmd_id == ID_BTN_MIC && (notify == BN_CLICKED || l_param.0 == 0) {
                let mut should_start_mic: Option<(PathBuf, UiLocale)> = None;
                let stop_job = if let Ok(mut guard) = ACTIVE_CTX.lock() {
                    if let Some(ctx) = guard.as_mut() {
                        if ctx.saving || ctx.pending_save_after_transcribe {
                            return LRESULT(0);
                        }
                        match decide_mic_button_action(
                            ctx.mic.is_some(),
                            ctx.transcribing,
                            &mut ctx.transcription_gen,
                        ) {
                            MicButtonAction::IgnoreBusy => return LRESULT(0),
                            MicButtonAction::StopAndTranscribe { gen } => {
                                let mic = ctx.mic.take();
                                ctx.transcribing = true;
                                ctx.pending_mic_result = None;
                                let locale = load_qc_locale(&ctx.data_dir);
                                ctx.status_hint = transcribing_status_hint(locale);
                                ctx.status_hint_is_error = false;
                                let body = read_edit_text(HWND(ctx.edit_hwnd as *mut _));
                                let snaps = ctx.snapshots.clone();
                                mic.map(|m| {
                                    (m, ctx.data_dir.clone(), body, snaps, gen, hwnd.0 as isize)
                                })
                            }
                            MicButtonAction::StartRecording => {
                                let locale = load_qc_locale(&ctx.data_dir);
                                should_start_mic = Some((ctx.data_dir.clone(), locale));
                                None
                            }
                        }
                    } else {
                        None
                    }
                } else {
                    None
                };

                if let Some((data_dir, locale)) = should_start_mic {
                    if speech::is_local_profile_configured(&data_dir, "realtime") {
                        speech::prefetch_model_async(data_dir);
                    }
                    match start_mic_capture() {
                        Ok(mic) => {
                            if POPUP_OPEN.load(Ordering::Acquire) {
                                if let Ok(mut guard) = ACTIVE_CTX.lock() {
                                    if let Some(ctx) = guard.as_mut() {
                                        if let Some(old_wav) = ctx.pending_wav_path.take() {
                                            remove_staged_wav_file(&old_wav);
                                        }
                                        ctx.mic = Some(mic);
                                        ctx.status_hint = recording_status_hint(locale);
                                        ctx.status_hint_is_error = false;
                                    } else {
                                        mic.stop.store(true, Ordering::Release);
                                    }
                                } else {
                                    mic.stop.store(true, Ordering::Release);
                                }
                            } else {
                                mic.stop.store(true, Ordering::Release);
                            }
                        }
                        Err(err) => {
                            if let Ok(mut guard) = ACTIVE_CTX.lock() {
                                if let Some(ctx) = guard.as_mut() {
                                    ctx.mic = None;
                                    ctx.status_hint = format_mic_error(locale, err).to_string();
                                    ctx.status_hint_is_error = true;
                                }
                            }
                        }
                    }
                }

                sync_quick_capture_controls(hwnd);

                if let Some((mic, dir, body, snaps, gen, target_hwnd)) = stop_job {
                    let _ = dispatch_mic_transcription_async(
                        gen,
                        move || {
                            stop_mic_and_transcribe_with_wav(&dir, mic, |wav_path| {
                                let is_still_active = POPUP_OPEN.load(Ordering::Acquire)
                                    && ACTIVE_CTX
                                        .lock()
                                        .ok()
                                        .and_then(|g| {
                                            g.as_ref().map(|c| c.transcription_gen == gen)
                                        })
                                        .unwrap_or(false);
                                if is_still_active {
                                    let _ =
                                        stage_pending_draft(&dir, &body, &snaps, Some(wav_path));
                                }
                            })
                        },
                        move |job_gen, result| {
                            complete_mic_transcription(target_hwnd, job_gen, result);
                        },
                    );
                }
                return LRESULT(0);
            } else if cmd_id == ID_BTN_SAVE && (notify == BN_CLICKED || l_param.0 == 0) {
                enum SaveCommandOutcome {
                    Ignore,
                    Defer,
                    Dismiss,
                    PromptPendingAudioOnly,
                    Launch(Box<SaveJob>),
                }

                let command_outcome = if let Ok(mut guard) = ACTIVE_CTX.lock() {
                    if let Some(ctx) = guard.as_mut() {
                        let ctx = &mut **ctx;
                        let edit_hwnd = ctx.edit_hwnd;
                        let snapshots = &ctx.snapshots;
                        let has_active_mic = ctx.mic.is_some();
                        let pending_wav_path = &ctx.pending_wav_path;
                        let mut captured_body = String::new();
                        let mut captured_wav: Option<PathBuf> = None;
                        let decision = decide_save_request_with_audio(
                            ctx.saving,
                            ctx.pending_save_after_transcribe,
                            ctx.transcribing,
                            &mut ctx.save_gen,
                            || {
                                captured_body = read_edit_text(HWND(edit_hwnd as *mut _));
                                captured_wav = pending_wav_path.clone().filter(|p| p.is_file());
                                (
                                    has_direct_save_content(
                                        &captured_body,
                                        snapshots,
                                        has_active_mic,
                                    ),
                                    captured_wav.is_some(),
                                )
                            },
                        );
                        match decision {
                            SaveRequestDecision::IgnoreBusy => SaveCommandOutcome::Ignore,
                            SaveRequestDecision::DeferUntilTranscribed => {
                                ctx.pending_save_after_transcribe = true;
                                let locale = load_qc_locale(&ctx.data_dir);
                                ctx.status_hint = saving_status_hint(locale, true);
                                ctx.status_hint_is_error = false;
                                SaveCommandOutcome::Defer
                            }
                            SaveRequestDecision::DismissEmpty => SaveCommandOutcome::Dismiss,
                            SaveRequestDecision::PromptPendingAudioOnly => {
                                let locale = load_qc_locale(&ctx.data_dir);
                                ctx.status_hint = pending_audio_only_save_hint(locale);
                                ctx.status_hint_is_error = true;
                                SaveCommandOutcome::PromptPendingAudioOnly
                            }
                            SaveRequestDecision::StartSave { job_gen } => {
                                let active_mic = ctx.mic.take();
                                reset_transcription_fields(
                                    &mut ctx.transcribing,
                                    &mut ctx.transcription_gen,
                                    &mut ctx.pending_mic_result,
                                );
                                ctx.pending_save_after_transcribe = false;
                                ctx.saving = true;
                                ctx.pending_save_result = None;
                                let cancel = ctx.issue_save_cancel_token();
                                let locale = load_qc_locale(&ctx.data_dir);
                                ctx.status_hint = saving_status_hint(locale, active_mic.is_some());
                                ctx.status_hint_is_error = false;
                                let snaps = ctx.snapshots.clone();
                                let _ = stage_pending_draft(
                                    &ctx.data_dir,
                                    &captured_body,
                                    &snaps,
                                    captured_wav.as_deref(),
                                );
                                SaveCommandOutcome::Launch(Box::new(SaveJob {
                                    job_gen,
                                    cancel,
                                    body: captured_body,
                                    snaps,
                                    active_mic,
                                    existing_wav: captured_wav,
                                    dir: ctx.data_dir.clone(),
                                    sender: ctx.event_sender.clone(),
                                    target_hwnd: hwnd.0 as isize,
                                }))
                            }
                        }
                    } else {
                        SaveCommandOutcome::Ignore
                    }
                } else {
                    SaveCommandOutcome::Ignore
                };

                match command_outcome {
                    SaveCommandOutcome::Ignore => {}
                    SaveCommandOutcome::Defer | SaveCommandOutcome::PromptPendingAudioOnly => {
                        sync_quick_capture_controls(hwnd);
                    }
                    SaveCommandOutcome::Dismiss => {
                        hide_quick_capture_popup(hwnd);
                    }
                    SaveCommandOutcome::Launch(job) => {
                        spawn_save_job(hwnd, *job);
                    }
                }
                return LRESULT(0);
            } else if cmd_id == ID_BTN_CANCEL {
                request_dismiss_quick_capture_popup(hwnd);
                return LRESULT(0);
            }
            DefWindowProcW(hwnd, msg, w_param, l_param)
        }
        WM_APP_SAVE_COMPLETED => {
            let msg_gen = w_param.0 as u64;
            let popup_open = POPUP_OPEN.load(Ordering::Acquire);
            let matched = if let Ok(mut guard) = ACTIVE_CTX.lock() {
                if let Some(ctx) = guard.as_mut() {
                    take_matching_save_result(
                        popup_open,
                        ctx.save_gen,
                        &mut ctx.saving,
                        &mut ctx.pending_save_result,
                        msg_gen,
                    )
                    .map(|outcome| {
                        ctx.save_cancel = None;
                        (
                            outcome,
                            HWND(ctx.edit_hwnd as *mut _),
                            load_qc_locale(&ctx.data_dir),
                        )
                    })
                } else {
                    None
                }
            } else {
                None
            };

            if let Some((outcome, edit, locale)) = matched {
                match outcome {
                    SaveWorkerOutcome::Saved(_) => {
                        hide_quick_capture_popup(hwnd);
                    }
                    SaveWorkerOutcome::Canceled => {}
                    SaveWorkerOutcome::TranscriptionFailed { error, wav_path } => {
                        let kept_wav = wav_path.filter(|p| p.is_file());
                        let has_wav = kept_wav.is_some();
                        let kind = classify_transcription_error(&error);
                        if let Ok(mut guard) = ACTIVE_CTX.lock() {
                            if let Some(ctx) = guard.as_mut() {
                                if ctx.save_gen == msg_gen {
                                    ctx.pending_wav_path = kept_wav;
                                    ctx.status_hint =
                                        format_transcription_failed_hint(locale, kind, has_wav);
                                    ctx.status_hint_is_error = true;
                                }
                            }
                        }
                        sync_quick_capture_controls(hwnd);
                    }
                    SaveWorkerOutcome::SaveFailed {
                        transcribed_text, ..
                    } => {
                        if let Some(txt) = transcribed_text {
                            let existing = read_edit_text(edit);
                            let combined = merge_transcript_text(&existing, &txt);
                            let h = HSTRING::from(combined);
                            let _ = SetWindowTextW(edit, &h);
                        }
                        if let Ok(mut guard) = ACTIVE_CTX.lock() {
                            if let Some(ctx) = guard.as_mut() {
                                if ctx.save_gen == msg_gen {
                                    ctx.status_hint = save_failed_status_hint(locale);
                                    ctx.status_hint_is_error = true;
                                }
                            }
                        }
                        sync_quick_capture_controls(hwnd);
                    }
                }
            }
            LRESULT(0)
        }
        WM_APP_MIC_TRANSCRIBED => {
            let msg_gen = w_param.0 as u64;
            let popup_open = POPUP_OPEN.load(Ordering::Acquire);
            let matched = if let Ok(mut guard) = ACTIVE_CTX.lock() {
                if let Some(ctx) = guard.as_mut() {
                    take_matching_transcription_result(
                        popup_open,
                        ctx.transcription_gen,
                        &mut ctx.transcribing,
                        &mut ctx.pending_mic_result,
                        msg_gen,
                    )
                    .map(|res| {
                        let deferred_save = std::mem::take(&mut ctx.pending_save_after_transcribe);
                        (
                            res,
                            deferred_save,
                            !ctx.snapshots.is_empty(),
                            HWND(ctx.edit_hwnd as *mut _),
                            load_qc_locale(&ctx.data_dir),
                        )
                    })
                } else {
                    None
                }
            } else {
                None
            };

            if let Some((result, deferred_save, has_snapshots, edit, locale)) = matched {
                let existing = read_edit_text(edit);
                match resolve_mic_transcription_completion(
                    &existing,
                    has_snapshots,
                    deferred_save,
                    result,
                    locale,
                ) {
                    MicTranscriptionCompletionAction::LaunchDeferredSave {
                        updated_text,
                        final_body,
                    } => {
                        if let Some(combined) = updated_text {
                            let h = HSTRING::from(combined);
                            let _ = SetWindowTextW(edit, &h);
                        }
                        let deferred_job = if let Ok(mut guard) = ACTIVE_CTX.lock() {
                            if let Some(ctx) = guard.as_mut() {
                                if ctx.transcription_gen == msg_gen {
                                    ctx.pending_save_after_transcribe = false;
                                    ctx.pending_wav_path = None;
                                    if let Some(job_gen) =
                                        decide_save_action(ctx.saving, &mut ctx.save_gen)
                                    {
                                        ctx.saving = true;
                                        ctx.pending_save_result = None;
                                        let cancel = ctx.issue_save_cancel_token();
                                        ctx.status_hint = saving_status_hint(locale, false);
                                        ctx.status_hint_is_error = false;
                                        let snaps = ctx.snapshots.clone();
                                        let _ = stage_pending_draft(
                                            &ctx.data_dir,
                                            &final_body,
                                            &snaps,
                                            None,
                                        );
                                        Some(SaveJob {
                                            job_gen,
                                            cancel,
                                            body: final_body,
                                            snaps,
                                            active_mic: None,
                                            existing_wav: None,
                                            dir: ctx.data_dir.clone(),
                                            sender: ctx.event_sender.clone(),
                                            target_hwnd: hwnd.0 as isize,
                                        })
                                    } else {
                                        None
                                    }
                                } else {
                                    None
                                }
                            } else {
                                None
                            }
                        } else {
                            None
                        };
                        if let Some(job) = deferred_job {
                            spawn_save_job(hwnd, job);
                        } else {
                            sync_quick_capture_controls(hwnd);
                        }
                    }
                    MicTranscriptionCompletionAction::FinishInteractive {
                        updated_text,
                        status_hint,
                        is_error,
                        pending_wav_path,
                    } => {
                        if let Some(combined) = updated_text {
                            let h = HSTRING::from(combined);
                            let _ = SetWindowTextW(edit, &h);
                        }
                        let mut dir_to_clear: Option<PathBuf> = None;
                        if let Ok(mut guard) = ACTIVE_CTX.lock() {
                            if let Some(ctx) = guard.as_mut() {
                                if ctx.transcription_gen == msg_gen {
                                    ctx.pending_save_after_transcribe = false;
                                    ctx.pending_wav_path = pending_wav_path.clone();
                                    ctx.status_hint = status_hint;
                                    ctx.status_hint_is_error = is_error;
                                    if is_error {
                                        if pending_wav_path.is_some()
                                            || !existing.trim().is_empty()
                                            || !ctx.snapshots.is_empty()
                                        {
                                            let _ = stage_pending_draft(
                                                &ctx.data_dir,
                                                &existing,
                                                &ctx.snapshots,
                                                pending_wav_path.as_deref(),
                                            );
                                        }
                                    } else {
                                        dir_to_clear = Some(ctx.data_dir.clone());
                                    }
                                }
                            }
                        }
                        if let Some(dir) = dir_to_clear {
                            clear_staged_draft(&dir);
                        }
                        let _ = deferred_save;
                        sync_quick_capture_controls(hwnd);
                    }
                }
            }
            LRESULT(0)
        }
        WM_LBUTTONDOWN => {
            let _ = InvalidateRect(Some(hwnd), None, false);
            DefWindowProcW(hwnd, msg, w_param, l_param)
        }
        WM_CLOSE => {
            request_dismiss_quick_capture_popup(hwnd);
            LRESULT(0)
        }
        WM_DESTROY => {
            if !claim_popup_destroy_ownership(&POPUP_HWND, hwnd.0 as isize) {
                return LRESULT(0);
            }
            EDIT_IME_COMPOSING.store(false, Ordering::Release);
            if let Ok(mut guard) = ACTIVE_CTX.lock() {
                if let Some(mut ctx) = guard.take() {
                    ctx.reset_active_operations();
                    if ctx.orig_edit_proc != 0 {
                        let _ = SetWindowLongPtrW(
                            HWND(ctx.edit_hwnd as *mut _),
                            GWLP_WNDPROC,
                            ctx.orig_edit_proc,
                        );
                    }
                    if ctx.bg_brush != 0 {
                        let _ = DeleteObject(HGDIOBJ(ctx.bg_brush as *mut _));
                    }
                    if ctx.field_brush != 0 {
                        let _ = DeleteObject(HGDIOBJ(ctx.field_brush as *mut _));
                    }
                    if ctx.font != 0 {
                        let _ = DeleteObject(HGDIOBJ(ctx.font as *mut _));
                    }
                    if ctx.hint_font != 0 {
                        let _ = DeleteObject(HGDIOBJ(ctx.hint_font as *mut _));
                    }
                    if ctx.icon_font != 0 {
                        let _ = DeleteObject(HGDIOBJ(ctx.icon_font as *mut _));
                    }
                    delete_hbitmap_if_nonzero(replace_cached_thumbnail(&mut ctx.thumbnail, None));
                    if ctx.tooltip_hwnd != 0 {
                        let tt = HWND(ctx.tooltip_hwnd as *mut _);
                        if IsWindow(Some(tt)).as_bool() {
                            let _ = DestroyWindow(tt);
                        }
                    }
                }
            }
            POPUP_OPEN.store(false, Ordering::Release);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, w_param, l_param),
    }
}

unsafe fn create_ui_font(height: i32, face: PCWSTR) -> HFONT {
    CreateFontW(
        height,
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
        face,
    )
}

unsafe fn apply_quick_capture_dpi_layout(hwnd: HWND, new_dpi: u32, origin: Option<(i32, i32)>) {
    let dpi = normalize_dpi(new_dpi);
    let layout = QuickCaptureLayout::for_dpi(dpi);

    let (edit_hwnd, has_pending_audio, latest_png_and_bg) = if let Ok(guard) = ACTIVE_CTX.lock() {
        guard
            .as_ref()
            .map(|ctx| {
                let has_pending_audio = ctx.pending_wav_path.as_ref().is_some_and(|p| p.is_file());
                let latest = ctx
                    .snapshots
                    .last()
                    .map(|png| (png.clone(), ctx.theme.field));
                (HWND(ctx.edit_hwnd as *mut _), has_pending_audio, latest)
            })
            .unwrap_or((HWND::default(), false, None))
    } else {
        (HWND::default(), false, None)
    };
    if edit_hwnd.is_invalid() {
        return;
    }

    if let Some((x, y)) = origin {
        let _ = SetWindowPos(
            hwnd,
            None,
            x,
            y,
            layout.window_width,
            layout.window_height,
            SWP_NOZORDER | SWP_NOACTIVATE,
        );
    } else {
        let _ = SetWindowPos(
            hwnd,
            None,
            0,
            0,
            layout.window_width,
            layout.window_height,
            SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
        );
    }

    if !edit_hwnd.is_invalid() {
        let _ = SetWindowPos(
            edit_hwnd,
            None,
            layout.edit_x,
            layout.edit_y,
            layout.edit_w,
            layout.edit_h,
            SWP_NOZORDER | SWP_NOACTIVATE,
        );
    }

    for (id, btn_x, _) in layout.button_specs() {
        if let Ok(btn) = GetDlgItem(Some(hwnd), id as i32) {
            let _ = SetWindowPos(
                btn,
                None,
                btn_x,
                layout.btn_y,
                layout.btn_size,
                layout.btn_size,
                SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
    }
    if let Ok(btn) = GetDlgItem(Some(hwnd), ID_BTN_REMOVE_SCREENSHOT as i32) {
        let remove_rc = layout
            .screenshot_chip_layout(has_pending_audio)
            .remove_btn_rect;
        let _ = SetWindowPos(
            btn,
            None,
            remove_rc.left,
            remove_rc.top,
            (remove_rc.right - remove_rc.left).max(1),
            (remove_rc.bottom - remove_rc.top).max(1),
            SWP_NOZORDER | SWP_NOACTIVATE,
        );
    }

    let new_font = create_ui_font(layout.font_height, w!("Segoe UI"));
    let new_hint_font = create_ui_font(layout.hint_font_height, w!("Segoe UI"));
    let new_icon_font = create_ui_font(layout.icon_font_height, w!("Segoe Fluent Icons"));
    let font_handle: HGDIOBJ = if new_font.is_invalid() {
        GetStockObject(DEFAULT_GUI_FONT)
    } else {
        HGDIOBJ(new_font.0)
    };

    let new_font_raw = if new_font.is_invalid() {
        0
    } else {
        new_font.0 as isize
    };
    let new_hint_font_raw = if new_hint_font.is_invalid() {
        0
    } else {
        new_hint_font.0 as isize
    };
    let new_icon_font_raw = if new_icon_font.is_invalid() {
        0
    } else {
        new_icon_font.0 as isize
    };

    let rebuilt_thumb = latest_png_and_bg
        .as_ref()
        .and_then(|(png, bg)| create_thumbnail_hbitmap(png, &layout, *bg));

    let mut old_thumb: Option<isize> = None;
    let old_fonts = if let Ok(mut guard) = ACTIVE_CTX.lock() {
        if let Some(ctx) = guard.as_mut() {
            ctx.dpi = dpi;
            let old = (ctx.font, ctx.hint_font, ctx.icon_font);
            ctx.font = new_font_raw;
            ctx.hint_font = new_hint_font_raw;
            ctx.icon_font = new_icon_font_raw;
            if rebuilt_thumb.is_some() {
                old_thumb = replace_cached_thumbnail(&mut ctx.thumbnail, rebuilt_thumb);
            }
            Some(old)
        } else {
            None
        }
    } else {
        None
    };

    let Some((old_font, old_hint_font, old_icon_font)) = old_fonts else {
        delete_hbitmap_if_nonzero(rebuilt_thumb.map(|t| t.hbitmap));
        if new_font_raw != 0 {
            let _ = DeleteObject(HGDIOBJ(new_font_raw as *mut _));
        }
        if new_hint_font_raw != 0 {
            let _ = DeleteObject(HGDIOBJ(new_hint_font_raw as *mut _));
        }
        if new_icon_font_raw != 0 {
            let _ = DeleteObject(HGDIOBJ(new_icon_font_raw as *mut _));
        }
        return;
    };
    delete_hbitmap_if_nonzero(old_thumb);

    if !edit_hwnd.is_invalid() {
        let _ = SendMessageW(
            edit_hwnd,
            WM_SETFONT,
            Some(WPARAM(font_handle.0 as usize)),
            Some(LPARAM(1)),
        );
    }
    for (id, _, _) in layout.button_specs() {
        if let Ok(btn) = GetDlgItem(Some(hwnd), id as i32) {
            let _ = SendMessageW(
                btn,
                WM_SETFONT,
                Some(WPARAM(font_handle.0 as usize)),
                Some(LPARAM(1)),
            );
            let _ = InvalidateRect(Some(btn), None, true);
        }
    }
    if let Ok(btn) = GetDlgItem(Some(hwnd), ID_BTN_REMOVE_SCREENSHOT as i32) {
        let _ = SendMessageW(
            btn,
            WM_SETFONT,
            Some(WPARAM(font_handle.0 as usize)),
            Some(LPARAM(1)),
        );
        let _ = InvalidateRect(Some(btn), None, true);
    }

    if old_font != 0 && old_font != new_font_raw {
        let _ = DeleteObject(HGDIOBJ(old_font as *mut _));
    }
    if old_hint_font != 0 && old_hint_font != new_hint_font_raw {
        let _ = DeleteObject(HGDIOBJ(old_hint_font as *mut _));
    }
    if old_icon_font != 0 && old_icon_font != new_icon_font_raw {
        let _ = DeleteObject(HGDIOBJ(old_icon_font as *mut _));
    }

    let _ = InvalidateRect(Some(hwnd), None, true);
}

unsafe fn register_button_tooltip(
    parent: HWND,
    tooltip: HWND,
    btn: HWND,
    text: PCWSTR,
    update_existing: bool,
) {
    if tooltip.is_invalid() || btn.is_invalid() || text.is_null() {
        return;
    }
    let ti = TTTOOLINFOW {
        cbSize: std::mem::size_of::<TTTOOLINFOW>() as u32,
        uFlags: TTF_IDISHWND | TTF_SUBCLASS,
        hwnd: parent,
        uId: btn.0 as usize,
        lpszText: PWSTR(text.as_ptr() as *mut u16),
        ..Default::default()
    };
    let msg = if update_existing {
        TTM_UPDATETIPTEXTW
    } else {
        TTM_ADDTOOLW
    };
    let _ = SendMessageW(
        tooltip,
        msg,
        Some(WPARAM(0)),
        Some(LPARAM(&ti as *const TTTOOLINFOW as isize)),
    );
}

unsafe fn sync_button_labels_and_tooltips(hwnd: HWND, tooltip: HWND, locale: UiLocale) {
    for id in [
        ID_BTN_RETRY_AUDIO,
        ID_BTN_DISCARD_AUDIO,
        ID_BTN_CAPTURE,
        ID_BTN_MIC,
        ID_BTN_CANCEL,
        ID_BTN_SAVE,
        ID_BTN_REMOVE_SCREENSHOT,
    ] {
        if let Ok(btn) = GetDlgItem(Some(hwnd), id as i32) {
            let _ = SetWindowTextW(btn, quick_capture_button_label_w(id, locale));
            register_button_tooltip(
                hwnd,
                tooltip,
                btn,
                quick_capture_button_tooltip_w(id, locale),
                true,
            );
        }
    }
}

/// Pre-creates the Win32 Quick Capture popup in hidden state so the first hotkey wake takes 1-3 ms.
pub fn prewarm_quick_capture_popup(data_dir: PathBuf, event_sender: Option<EventSender>) {
    if should_skip_prewarm(&POPUP_OPEN, &POPUP_HWND, |existing| unsafe {
        IsWindow(Some(HWND(existing as *mut _))).as_bool()
    }) {
        return;
    }
    create_quick_capture_window(data_dir, event_sender, false);
}

/// Destroys the hidden prewarmed Win32 Quick Capture popup on idle detach to release
/// its HWND, GDI brushes/fonts, and `ACTIVE_CTX` heap allocations.
///
/// No-op when `POPUP_OPEN` is true so an active Quick Capture session is never disrupted;
/// subsequent hotkey activation lazily recreates the popup on demand.
pub fn evict_hidden_quick_capture_popup() -> bool {
    let Some(existing) = hidden_popup_hwnd_to_evict(&POPUP_OPEN, &POPUP_HWND, |raw| unsafe {
        IsWindow(Some(HWND(raw as *mut _))).as_bool()
    }) else {
        return false;
    };
    if POPUP_OPEN.load(Ordering::Acquire) {
        return false;
    }
    unsafe { DestroyWindow(HWND(existing as *mut _)).is_ok() }
}

fn compute_quick_capture_origin(
    work_area: RECT,
    window_width: i32,
    window_height: i32,
) -> (i32, i32) {
    let work_w = (work_area.right - work_area.left).max(0);
    let work_h = (work_area.bottom - work_area.top).max(0);
    let raw_x = work_area.left + (work_w - window_width) / 2;
    let raw_y = work_area.top + (work_h - window_height) / 4;
    let max_x = (work_area.right - window_width).max(work_area.left);
    let max_y = (work_area.bottom - window_height).max(work_area.top);
    (
        raw_x.clamp(work_area.left, max_x),
        raw_y.clamp(work_area.top, max_y),
    )
}

unsafe fn active_cursor_work_area() -> RECT {
    let mut pt = POINT::default();
    if GetCursorPos(&mut pt).is_ok() {
        let monitor = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
        if !monitor.is_invalid() {
            let mut info = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if GetMonitorInfoW(monitor, &mut info).as_bool() {
                return info.rcWork;
            }
        }
    }
    RECT {
        left: 0,
        top: 0,
        right: GetSystemMetrics(SM_CXSCREEN),
        bottom: GetSystemMetrics(SM_CYSCREEN),
    }
}

fn replace_theme_state<FCreate, FDelete>(
    current_theme: &mut QcTheme,
    bg_brush: &mut isize,
    field_brush: &mut isize,
    next_theme: QcTheme,
    mut create_brush: FCreate,
    mut delete_brush: FDelete,
) -> bool
where
    FCreate: FnMut(u32) -> isize,
    FDelete: FnMut(isize),
{
    if *current_theme == next_theme {
        return false;
    }
    let new_bg = create_brush(next_theme.bg);
    let new_field = create_brush(next_theme.field);
    let old_bg = std::mem::replace(bg_brush, new_bg);
    let old_field = std::mem::replace(field_brush, new_field);
    *current_theme = next_theme;
    if old_bg != 0 && old_bg != new_bg {
        delete_brush(old_bg);
    }
    if old_field != 0 && old_field != new_field {
        delete_brush(old_field);
    }
    true
}

unsafe fn apply_dwm_dark_mode(hwnd: HWND, is_dark: bool) {
    let dark_val: i32 = if is_dark { 1 } else { 0 };
    let _ = DwmSetWindowAttribute(
        hwnd,
        DWMWA_USE_IMMERSIVE_DARK_MODE,
        &dark_val as *const _ as *const _,
        std::mem::size_of::<i32>() as u32,
    );
}

unsafe fn invalidate_quick_capture_surfaces(hwnd: HWND, edit_hwnd: Option<HWND>) {
    if let Some(eh) = edit_hwnd {
        if !eh.is_invalid() {
            let _ = InvalidateRect(Some(eh), None, true);
        }
    }
    for id in [
        ID_BTN_SAVE,
        ID_BTN_CANCEL,
        ID_BTN_CAPTURE,
        ID_BTN_MIC,
        ID_BTN_RETRY_AUDIO,
        ID_BTN_DISCARD_AUDIO,
        ID_BTN_REMOVE_SCREENSHOT,
    ] {
        if let Ok(btn) = GetDlgItem(Some(hwnd), id as i32) {
            let _ = InvalidateRect(Some(btn), None, true);
        }
    }
    let _ = InvalidateRect(Some(hwnd), None, true);
}

/// Opens the native Win32 Quick Capture popup on the UI thread (no-op if already open).
pub fn open_quick_capture_popup(data_dir: PathBuf, event_sender: Option<EventSender>) {
    if POPUP_OPEN.swap(true, Ordering::AcqRel) {
        let existing = POPUP_HWND.load(Ordering::Acquire);
        if existing != 0 {
            let hwnd = HWND(existing as *mut _);
            unsafe {
                let _ = SetForegroundWindow(hwnd);
            }
        }
        return;
    }

    let existing = POPUP_HWND.load(Ordering::Acquire);
    if existing != 0 && unsafe { IsWindow(Some(HWND(existing as *mut _))).as_bool() } {
        let hwnd = HWND(existing as *mut _);
        let locale = load_qc_locale(&data_dir);
        let new_theme = load_qc_theme(&data_dir);
        let restored = if has_staged_draft(&data_dir) {
            load_staged_draft(&data_dir).ok().flatten()
        } else {
            None
        };
        let mut stale_brushes: Vec<isize> = Vec::with_capacity(2);
        let mut old_thumb: Option<isize> = None;
        let mut restored_thumb_png: Option<Vec<u8>> = None;
        let (edit_hwnd, tooltip_hwnd, prev_dpi, theme_changed) =
            if let Ok(mut guard) = ACTIVE_CTX.lock() {
                if let Some(ctx) = guard.as_mut() {
                    let prev_dpi = normalize_dpi(ctx.dpi);
                    let theme_changed = replace_theme_state(
                        &mut ctx.theme,
                        &mut ctx.bg_brush,
                        &mut ctx.field_brush,
                        new_theme,
                        |color| unsafe { CreateSolidBrush(COLORREF(color)) }.0 as isize,
                        |old_handle| stale_brushes.push(old_handle),
                    );
                    ctx.data_dir = data_dir;
                    ctx.event_sender = event_sender;
                    ctx.reset_active_operations();
                    old_thumb = replace_cached_thumbnail(&mut ctx.thumbnail, None);
                    let eh = HWND(ctx.edit_hwnd as *mut _);
                    let tt = HWND(ctx.tooltip_hwnd as *mut _);
                    if let Some(draft) = restored {
                        let snap_count = draft.snapshots.len();
                        let has_wav = draft.wav_path.is_some();
                        restored_thumb_png = draft.snapshots.last().cloned();
                        ctx.snapshots = draft.snapshots;
                        ctx.pending_wav_path = draft.wav_path;
                        ctx.status_hint = draft_restored_status_hint(locale, snap_count, has_wav);
                        ctx.status_hint_is_error = false;
                        let h = HSTRING::from(normalize_edit_newlines(&draft.text));
                        unsafe {
                            let _ = SetWindowTextW(eh, &h);
                        }
                    } else {
                        ctx.snapshots.clear();
                        ctx.pending_wav_path = None;
                        ctx.status_hint.clear();
                        ctx.status_hint_is_error = false;
                        unsafe {
                            let _ = SetWindowTextW(eh, w!(""));
                        }
                    }
                    (Some(eh), tt, prev_dpi, theme_changed)
                } else {
                    (None, HWND::default(), BASE_DPI, false)
                }
            } else {
                (None, HWND::default(), BASE_DPI, false)
            };
        unsafe {
            delete_hbitmap_if_nonzero(old_thumb);
            for old_brush in stale_brushes {
                let _ = DeleteObject(HGDIOBJ(old_brush as *mut _));
            }

            let work_area = active_cursor_work_area();
            let prev_layout = QuickCaptureLayout::for_dpi(prev_dpi);
            let (target_x, target_y) = compute_quick_capture_origin(
                work_area,
                prev_layout.window_width,
                prev_layout.window_height,
            );
            let _ = SetWindowPos(
                hwnd,
                None,
                target_x,
                target_y,
                0,
                0,
                SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
            );

            let target_dpi = normalize_dpi(GetDpiForWindow(hwnd));
            let target_layout = QuickCaptureLayout::for_dpi(target_dpi);
            let (final_x, final_y) = compute_quick_capture_origin(
                work_area,
                target_layout.window_width,
                target_layout.window_height,
            );
            let ctx_dpi = ACTIVE_CTX
                .lock()
                .ok()
                .and_then(|g| g.as_ref().map(|ctx| normalize_dpi(ctx.dpi)))
                .unwrap_or(prev_dpi);
            if ctx_dpi != target_dpi {
                apply_quick_capture_dpi_layout(hwnd, target_dpi, Some((final_x, final_y)));
            } else if prev_dpi != target_dpi || (final_x, final_y) != (target_x, target_y) {
                let _ = SetWindowPos(
                    hwnd,
                    None,
                    final_x,
                    final_y,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }

            if let Some(png) = restored_thumb_png {
                let thumb = create_thumbnail_hbitmap(&png, &target_layout, new_theme.field);
                let mut replaced_old: Option<isize> = None;
                let mut installed = false;
                if let Ok(mut guard) = ACTIVE_CTX.lock() {
                    if let Some(ctx) = guard.as_mut() {
                        if !ctx.snapshots.is_empty() {
                            replaced_old = replace_cached_thumbnail(&mut ctx.thumbnail, thumb);
                            installed = true;
                        }
                    }
                }
                if !installed {
                    delete_hbitmap_if_nonzero(thumb.map(|t| t.hbitmap));
                }
                delete_hbitmap_if_nonzero(replaced_old);
            }

            if theme_changed {
                apply_dwm_dark_mode(hwnd, new_theme.is_dark);
            }

            EDIT_IME_COMPOSING.store(false, Ordering::Release);
            let title_h = HSTRING::from(quick_capture_window_title(locale));
            let _ = SetWindowTextW(hwnd, &title_h);
            sync_button_labels_and_tooltips(hwnd, tooltip_hwnd, locale);
            sync_quick_capture_controls(hwnd);
            if theme_changed {
                invalidate_quick_capture_surfaces(hwnd, edit_hwnd);
            }
            let _ = ShowWindow(hwnd, SW_SHOW);
            let _ = SetForegroundWindow(hwnd);
            if let Some(eh) = edit_hwnd {
                let _ = SetFocus(Some(eh));
            }
        }
        return;
    }

    create_quick_capture_window(data_dir, event_sender, true);
}

fn create_quick_capture_window(
    data_dir: PathBuf,
    event_sender: Option<EventSender>,
    show_now: bool,
) {
    unsafe {
        if !CLASS_REGISTERED.swap(true, Ordering::AcqRel) {
            let wc = WNDCLASSW {
                lpfnWndProc: Some(quick_capture_wnd_proc),
                hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
                lpszClassName: w!("SykiQuickCaptureClass"),
                ..Default::default()
            };
            let _ = RegisterClassW(&wc);
        }

        let work_area = active_cursor_work_area();
        let init_layout = QuickCaptureLayout::for_dpi(BASE_DPI);
        let (init_x, init_y) = compute_quick_capture_origin(
            work_area,
            init_layout.window_width,
            init_layout.window_height,
        );

        let locale = load_qc_locale(&data_dir);
        let title = HSTRING::from(quick_capture_window_title(locale));
        let Ok(hwnd) = CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_LAYERED,
            w!("SykiQuickCaptureClass"),
            &title,
            WINDOW_STYLE(WS_POPUP.0 | WS_CLIPCHILDREN.0),
            init_x,
            init_y,
            init_layout.window_width,
            init_layout.window_height,
            None,
            None,
            None,
            None,
        ) else {
            POPUP_HWND.store(0, Ordering::Release);
            POPUP_OPEN.store(false, Ordering::Release);
            return;
        };

        let dpi = normalize_dpi(GetDpiForWindow(hwnd));
        let layout = QuickCaptureLayout::for_dpi(dpi);
        if layout.window_width != init_layout.window_width
            || layout.window_height != init_layout.window_height
        {
            let (x, y) =
                compute_quick_capture_origin(work_area, layout.window_width, layout.window_height);
            let _ = SetWindowPos(
                hwnd,
                None,
                x,
                y,
                layout.window_width,
                layout.window_height,
                SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }

        let theme = load_qc_theme(&data_dir);

        apply_dwm_dark_mode(hwnd, theme.is_dark);
        let corner_val: i32 = 2; // DWMWCP_ROUND
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWINDOWATTRIBUTE(33),
            &corner_val as *const _ as *const _,
            std::mem::size_of::<i32>() as u32,
        );
        let backdrop_val: i32 = 3; // DWMSBT_TRANSIENTWINDOW (Acrylic)
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWINDOWATTRIBUTE(38),
            &backdrop_val as *const _ as *const _,
            std::mem::size_of::<i32>() as u32,
        );
        let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 238, LWA_ALPHA);

        let edit_hwnd = CreateWindowExW(
            WINDOW_EX_STYLE::default(),
            w!("EDIT"),
            w!(""),
            WINDOW_STYLE(
                WS_CHILD.0
                    | WS_VISIBLE.0
                    | WS_TABSTOP.0
                    | ES_MULTILINE
                    | ES_AUTOVSCROLL
                    | ES_WANTRETURN,
            ),
            layout.edit_x,
            layout.edit_y,
            layout.edit_w,
            layout.edit_h,
            Some(hwnd),
            Some(HMENU(ID_EDIT as *mut _)),
            None,
            None,
        )
        .unwrap_or_default();

        let icc = INITCOMMONCONTROLSEX {
            dwSize: std::mem::size_of::<INITCOMMONCONTROLSEX>() as u32,
            dwICC: ICC_WIN95_CLASSES,
        };
        let _ = InitCommonControlsEx(&icc);
        let tooltip_hwnd = CreateWindowExW(
            WS_EX_TOPMOST,
            TOOLTIPS_CLASSW,
            None,
            WINDOW_STYLE(WS_POPUP.0 | TTS_NOPREFIX | TTS_ALWAYSTIP),
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            Some(hwnd),
            None,
            None,
            None,
        )
        .unwrap_or_default();
        let mut ctrls = [edit_hwnd; 8];
        for (idx, (id, btn_x, initially_visible)) in layout.button_specs().into_iter().enumerate() {
            let mut style = WS_CHILD.0 | WS_TABSTOP.0 | BS_OWNERDRAW;
            if initially_visible {
                style |= WS_VISIBLE.0;
            }
            let btn = CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                w!("BUTTON"),
                quick_capture_button_label_w(id, locale),
                WINDOW_STYLE(style),
                btn_x,
                layout.btn_y,
                layout.btn_size,
                layout.btn_size,
                Some(hwnd),
                Some(HMENU(id as *mut _)),
                None,
                None,
            )
            .unwrap_or_default();
            ctrls[idx + 1] = btn;
            register_button_tooltip(
                hwnd,
                tooltip_hwnd,
                btn,
                quick_capture_button_tooltip_w(id, locale),
                false,
            );
        }
        let remove_rc = layout.screenshot_chip_layout(false).remove_btn_rect;
        let remove_btn = CreateWindowExW(
            WINDOW_EX_STYLE::default(),
            w!("BUTTON"),
            quick_capture_button_label_w(ID_BTN_REMOVE_SCREENSHOT, locale),
            WINDOW_STYLE(WS_CHILD.0 | WS_TABSTOP.0 | BS_OWNERDRAW),
            remove_rc.left,
            remove_rc.top,
            (remove_rc.right - remove_rc.left).max(1),
            (remove_rc.bottom - remove_rc.top).max(1),
            Some(hwnd),
            Some(HMENU(ID_BTN_REMOVE_SCREENSHOT as *mut _)),
            None,
            None,
        )
        .unwrap_or_default();
        ctrls[7] = remove_btn;
        register_button_tooltip(
            hwnd,
            tooltip_hwnd,
            remove_btn,
            quick_capture_button_tooltip_w(ID_BTN_REMOVE_SCREENSHOT, locale),
            false,
        );

        let hfont = create_ui_font(layout.font_height, w!("Segoe UI"));
        let hint_font = create_ui_font(layout.hint_font_height, w!("Segoe UI"));
        let font_handle: HGDIOBJ = if hfont.is_invalid() {
            GetStockObject(DEFAULT_GUI_FONT)
        } else {
            HGDIOBJ(hfont.0)
        };
        for ctrl in ctrls {
            let _ = SendMessageW(
                ctrl,
                WM_SETFONT,
                Some(WPARAM(font_handle.0 as usize)),
                Some(LPARAM(1)),
            );
        }

        let orig_edit_proc = SetWindowLongPtrW(
            edit_hwnd,
            GWLP_WNDPROC,
            edit_subclass_proc as *const () as isize,
        );
        SetWindowLongPtrW(edit_hwnd, GWLP_USERDATA, orig_edit_proc);

        let icon_font = create_ui_font(layout.icon_font_height, w!("Segoe Fluent Icons"));
        let bg_brush = CreateSolidBrush(COLORREF(theme.bg));
        let field_brush = CreateSolidBrush(COLORREF(theme.field));

        let restored = if show_now && has_staged_draft(&data_dir) {
            load_staged_draft(&data_dir).ok().flatten()
        } else {
            None
        };
        let (init_snapshots, init_wav_path, init_status_hint) = if let Some(draft) = restored {
            let locale = load_qc_locale(&data_dir);
            let snap_count = draft.snapshots.len();
            let has_wav = draft.wav_path.is_some();
            let h = HSTRING::from(normalize_edit_newlines(&draft.text));
            let _ = SetWindowTextW(edit_hwnd, &h);
            (
                draft.snapshots,
                draft.wav_path,
                draft_restored_status_hint(locale, snap_count, has_wav),
            )
        } else {
            (Vec::new(), None, String::new())
        };

        let init_thumbnail = init_snapshots
            .last()
            .and_then(|png| create_thumbnail_hbitmap(png, &layout, theme.field));

        if let Ok(mut guard) = ACTIVE_CTX.lock() {
            *guard = Some(Box::new(QuickCaptureContext {
                data_dir,
                event_sender,
                edit_hwnd: edit_hwnd.0 as isize,
                tooltip_hwnd: tooltip_hwnd.0 as isize,
                orig_edit_proc,
                bg_brush: bg_brush.0 as isize,
                field_brush: field_brush.0 as isize,
                font: if hfont.is_invalid() {
                    0
                } else {
                    hfont.0 as isize
                },
                hint_font: if hint_font.is_invalid() {
                    0
                } else {
                    hint_font.0 as isize
                },
                icon_font: if icon_font.is_invalid() {
                    0
                } else {
                    icon_font.0 as isize
                },
                dpi,
                theme,
                snapshots: init_snapshots,
                thumbnail: init_thumbnail,
                mic: None,
                status_hint: init_status_hint,
                status_hint_is_error: false,
                transcribing: false,
                transcription_gen: 0,
                pending_mic_result: None,
                pending_save_after_transcribe: false,
                saving: false,
                save_gen: 0,
                save_cancel: None,
                pending_save_result: None,
                pending_wav_path: init_wav_path,
            }));
        }

        POPUP_HWND.store(hwnd.0 as isize, Ordering::Release);
        sync_quick_capture_controls(hwnd);
        if show_now {
            let _ = ShowWindow(hwnd, SW_SHOW);
            let _ = SetForegroundWindow(hwnd);
            let _ = SetFocus(Some(edit_hwnd));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn submit_quick_capture_appends_to_scrap_and_emits_open_file_event() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-{nanos}"));
        let scrap_dir = dir.join("scraps");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        std::fs::write(
            dir.join("config.json"),
            serde_json::json!({ "general": { "scrapDir": scrap_dir.to_string_lossy() } })
                .to_string(),
        )
        .unwrap();

        assert_eq!(
            submit_quick_capture_with_snapshots(&dir, "   ", &[], None).unwrap(),
            None
        );

        let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
        let sender: EventSender = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });
        let saved = submit_quick_capture_with_snapshots(
            &dir,
            "quick thought",
            &[b"png1".to_vec(), b"png2".to_vec()],
            Some(&sender),
        )
        .unwrap()
        .expect("saved scrap");
        assert!(saved.is_file());
        let content = std::fs::read_to_string(&saved).unwrap();
        assert!(content.contains("Quick Capture"));
        assert!(content.contains("quick thought"));
        assert_eq!(content.matches("![capture](").count(), 2);

        let ev = rx.recv_timeout(std::time::Duration::from_secs(1)).unwrap();
        assert_eq!(ev.topic, "host:openFile");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn qc_theme_cache_roundtrip_and_fallback() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-theme-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();

        // Without cache -> fallback to default dark olive theme
        let default_theme = load_qc_theme(&dir);
        assert!(default_theme.is_dark);
        assert_eq!(default_theme.bg, 0x0019_1A18);

        // Save valid theme cache and verify roundtrip
        let snapshot = serde_json::json!({
            "isDark": false,
            "bg": "#112233",
            "field": "#223344",
            "border": "#334455",
            "btn": "#445566",
            "btnSave": "#556677",
            "text": "#abcdef",
            "textOnSave": "#ffffff",
            "hint": "#8899aa"
        });
        let cache_path = dir.join(QC_THEME_CACHE_FILE);
        syki_core::storage::atomic::write_atomic_bytes(
            &cache_path,
            &serde_json::to_vec(&snapshot).unwrap(),
        )
        .unwrap();

        let loaded = load_qc_theme(&dir);
        assert!(!loaded.is_dark);
        assert_eq!(loaded.bg, parse_hex_bgr("#112233").unwrap());
        assert_eq!(loaded.field, parse_hex_bgr("#223344").unwrap());
        assert_eq!(loaded.border, parse_hex_bgr("#334455").unwrap());
        assert_eq!(loaded.btn, parse_hex_bgr("#445566").unwrap());
        assert_eq!(loaded.btn_save, parse_hex_bgr("#556677").unwrap());
        assert_eq!(loaded.text, parse_hex_bgr("#abcdef").unwrap());
        assert_eq!(loaded.text_on_save, parse_hex_bgr("#ffffff").unwrap());
        assert_eq!(loaded.hint, parse_hex_bgr("#8899aa").unwrap());

        // Invalid hex values are ignored without crashing, keeping base fallback
        let partial_invalid = serde_json::json!({
            "bg": "not-a-hex",
            "text": "#123456"
        });
        syki_core::storage::atomic::write_atomic_bytes(
            &cache_path,
            &serde_json::to_vec(&partial_invalid).unwrap(),
        )
        .unwrap();
        let partial = load_qc_theme(&dir);
        assert_eq!(partial.bg, 0x0019_1A18);
        assert_eq!(partial.text, parse_hex_bgr("#123456").unwrap());

        // Non-object payload falls back cleanly to default theme without panicking
        syki_core::storage::atomic::write_atomic_bytes(
            &cache_path,
            &serde_json::to_vec(&serde_json::json!("bad")).unwrap(),
        )
        .unwrap();
        let fallback = load_qc_theme(&dir);
        assert!(fallback.is_dark);
        assert_eq!(fallback.bg, 0x0019_1A18);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn mic_button_guards_reclick_while_transcribing_and_bumps_generation() {
        let mut gen = 0u64;
        // Idle -> start recording without bumping generation
        assert_eq!(
            decide_mic_button_action(false, false, &mut gen),
            MicButtonAction::StartRecording
        );
        assert_eq!(gen, 0);

        // Active recording -> stop and transcribe with bumped generation
        assert_eq!(
            decide_mic_button_action(true, false, &mut gen),
            MicButtonAction::StopAndTranscribe { gen: 1 }
        );
        assert_eq!(gen, 1);

        // Repeated click while transcribing is ignored and does not bump generation
        assert_eq!(
            decide_mic_button_action(false, true, &mut gen),
            MicButtonAction::IgnoreBusy
        );
        assert_eq!(
            decide_mic_button_action(true, true, &mut gen),
            MicButtonAction::IgnoreBusy
        );
        assert_eq!(gen, 1);
    }

    #[test]
    fn stale_transcription_results_are_rejected_across_lifecycle_resets() {
        let mut transcribing = true;
        let mut gen = 1u64;
        let mut pending: Option<(u64, Result<String, String>)> = None;

        // Matching generation stores and delivers result when popup is open
        assert!(store_transcription_result(
            gen,
            &mut pending,
            1,
            Ok("こんにちは".to_string())
        ));
        let delivered =
            take_matching_transcription_result(true, gen, &mut transcribing, &mut pending, 1);
        assert_eq!(delivered, Some(Ok("こんにちは".to_string())));
        assert!(!transcribing);
        assert!(pending.is_none());

        // Start a second transcription (gen = 2), then close/reset popup (gen -> 3)
        assert_eq!(
            decide_mic_button_action(true, false, &mut gen),
            MicButtonAction::StopAndTranscribe { gen: 2 }
        );
        transcribing = true;
        reset_transcription_fields(&mut transcribing, &mut gen, &mut pending);
        assert!(!transcribing);
        assert_eq!(gen, 3);
        assert!(pending.is_none());

        // Late worker from gen 2 is rejected at store time
        assert!(!store_transcription_result(
            gen,
            &mut pending,
            2,
            Ok("stale".to_string())
        ));
        assert!(pending.is_none());

        // Even if a message from gen 2 arrives on the UI thread, it is discarded
        assert_eq!(
            take_matching_transcription_result(true, gen, &mut transcribing, &mut pending, 2),
            None
        );

        // If popup is closed when a matching message arrives, it is discarded and cleared
        transcribing = true;
        assert!(store_transcription_result(
            gen,
            &mut pending,
            3,
            Ok("closed".to_string())
        ));
        assert_eq!(
            take_matching_transcription_result(false, gen, &mut transcribing, &mut pending, 3),
            None
        );
        assert!(pending.is_none());
    }

    #[test]
    fn merge_transcript_and_status_hints_preserve_format() {
        assert_eq!(merge_transcript_text("", "音声メモ"), "音声メモ");
        assert_eq!(merge_transcript_text("   \r\n  ", "音声メモ"), "音声メモ");
        assert_eq!(
            merge_transcript_text("既存テキスト\r\n", "追記"),
            "既存テキスト\r\n追記"
        );

        assert_eq!(
            apply_transcription_outcome("既存", Ok("新しい文".to_string()), UiLocale::Ja),
            (
                Some("既存\r\n新しい文".to_string()),
                "音声入力完了".to_string()
            )
        );
        assert_eq!(
            apply_transcription_outcome("既存", Ok(String::new()), UiLocale::Ja),
            (None, "音声が検出されませんでした".to_string())
        );
        assert_eq!(
            apply_transcription_outcome("existing", Ok("new line".to_string()), UiLocale::En),
            (
                Some("existing\r\nnew line".to_string()),
                "Voice input complete".to_string()
            )
        );
        assert_eq!(
            apply_transcription_outcome("existing", Ok(String::new()), UiLocale::En),
            (None, "No speech detected".to_string())
        );
        assert_eq!(
            apply_transcription_outcome("既存", Err("stt timeout".to_string()), UiLocale::Ja),
            (None, "stt timeout".to_string())
        );
        assert_eq!(
            apply_transcription_outcome("existing", Err("stt timeout".to_string()), UiLocale::En),
            (None, "stt timeout".to_string())
        );
    }

    #[test]
    fn quick_capture_hints_and_title_localize_for_en_and_ja() {
        assert_eq!(
            quick_capture_window_title(UiLocale::Ja),
            "クイックキャプチャ"
        );
        assert_eq!(quick_capture_window_title(UiLocale::En), "Quick Capture");

        assert_eq!(recording_status_hint(UiLocale::Ja), "録音中...");
        assert_eq!(recording_status_hint(UiLocale::En), "Recording...");

        assert_eq!(transcribing_status_hint(UiLocale::Ja), "変換中...");
        assert_eq!(transcribing_status_hint(UiLocale::En), "Transcribing...");

        assert_eq!(captured_images_status_hint(UiLocale::Ja, 1), "画像 1 枚");
        assert_eq!(captured_images_status_hint(UiLocale::Ja, 3), "画像 3 枚");
        assert_eq!(captured_images_status_hint(UiLocale::En, 1), "1 image");
        assert_eq!(captured_images_status_hint(UiLocale::En, 3), "3 images");

        assert_eq!(
            vision_ocr_pending_marker(UiLocale::Ja, "120000", 0),
            "> ⏳ 画像を文字起こし中... (120000-0)"
        );
        assert_eq!(
            vision_ocr_pending_marker(UiLocale::En, "120000", 0),
            "> ⏳ Transcribing image... (120000-0)"
        );
    }

    #[test]
    fn next_qc_wav_path_produces_unique_filenames_per_job() {
        let dir = Path::new("voice-cache");
        let p1 = next_qc_wav_path(dir);
        let p2 = next_qc_wav_path(dir);
        assert_ne!(p1, p2);
        assert!(p1
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("qc-voice-"));
        assert!(p1.file_name().unwrap().to_string_lossy().ends_with(".wav"));
        assert!(p2.file_name().unwrap().to_string_lossy().ends_with(".wav"));
    }

    #[test]
    fn async_mic_transcription_dispatch_does_not_block_caller() {
        use std::time::{Duration, Instant};

        let simulated_work = Duration::from_millis(400);
        let (tx, rx) = std::sync::mpsc::channel::<(u64, Result<String, String>)>();

        let dispatch_start = Instant::now();
        let handle = dispatch_mic_transcription_async(
            7,
            move || {
                std::thread::sleep(simulated_work);
                Ok("async transcript".to_string())
            },
            move |job_gen, res| {
                let _ = tx.send((job_gen, res));
            },
        );
        let dispatch_elapsed = dispatch_start.elapsed();

        assert!(
            dispatch_elapsed < Duration::from_millis(150),
            "dispatch should return immediately without blocking on transcription (took {:?})",
            dispatch_elapsed
        );

        let (received_gen, received_res) = rx
            .recv_timeout(Duration::from_secs(2))
            .expect("worker result");
        handle.join().expect("worker thread join");
        assert_eq!(received_gen, 7);
        assert_eq!(received_res, Ok("async transcript".to_string()));
    }

    #[test]
    fn submit_quick_capture_creates_missing_scrap_dir_before_saving_assets() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-firstrun-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let scrap_dir = dir.join("nested").join("scraps");
        assert!(!scrap_dir.exists());
        std::fs::write(
            dir.join("config.json"),
            serde_json::json!({ "general": { "scrapDir": scrap_dir.to_string_lossy() } })
                .to_string(),
        )
        .unwrap();

        let saved = submit_quick_capture_with_snapshots(
            &dir,
            "first run screenshot",
            &[b"png-bytes".to_vec()],
            None,
        )
        .expect("first-run snapshot save must create scrap_dir")
        .expect("saved scrap path");
        assert!(scrap_dir.is_dir());
        assert!(saved.is_file());
        let content = std::fs::read_to_string(&saved).unwrap();
        assert!(content.contains("first run screenshot"));
        assert!(content.contains("![capture](./assets/"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn staged_draft_roundtrip_bounds_and_cleanup() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-draft-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();

        assert!(!has_staged_draft(&dir));
        assert_eq!(load_staged_draft(&dir).unwrap(), None);

        let wav = dir.join("voice-cache").join("qc-voice-1.wav");
        write_atomic_bytes(&wav, b"RIFF....WAVE").unwrap();
        let snaps = vec![b"png-1".to_vec(), b"png-2".to_vec()];
        stage_pending_draft(&dir, "unsaved note", &snaps, Some(&wav)).unwrap();
        assert!(has_staged_draft(&dir));

        let loaded = load_staged_draft(&dir).unwrap().expect("staged draft");
        assert_eq!(loaded.text, "unsaved note");
        assert_eq!(loaded.snapshots, snaps);
        assert_eq!(loaded.wav_path, Some(wav.clone()));

        // Oversized snapshot count is rejected.
        let too_many = vec![b"x".to_vec(); MAX_DRAFT_SNAPSHOTS + 1];
        assert!(stage_pending_draft(&dir, "ok", &too_many, None).is_err());

        // Shrinking snapshots removes stale extra PNG files.
        stage_pending_draft(&dir, "shorter", &[b"only-one".to_vec()], None).unwrap();
        let loaded_after_shrink = load_staged_draft(&dir).unwrap().expect("shrunk draft");
        assert_eq!(loaded_after_shrink.snapshots, vec![b"only-one".to_vec()]);
        assert!(!pending_draft_assets_dir(&dir).join("snap-001.png").exists());

        // Cleanup removes manifest and staged assets while leaving voice cache WAV untouched.
        clear_staged_draft(&dir);
        assert!(!has_staged_draft(&dir));
        assert!(!pending_draft_assets_dir(&dir).exists());
        assert!(wav.is_file());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn transactional_save_retains_draft_on_save_and_transcription_failures_and_clears_on_ok() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-tx-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let snaps = vec![b"img-bytes".to_vec()];

        // 1. Simulated save failure keeps staged draft on disk.
        let failed = execute_transactional_save(
            &dir,
            "important note".to_string(),
            &snaps,
            None,
            || false,
            None::<fn(&Path) -> Result<String, (String, Option<PathBuf>)>>,
            |_, _, _| Err("disk full".to_string()),
        );
        assert_eq!(
            failed,
            SaveWorkerOutcome::SaveFailed {
                error: "disk full".to_string(),
                transcribed_text: None,
            }
        );
        let recovered = load_staged_draft(&dir)
            .unwrap()
            .expect("draft must remain after save failure");
        assert_eq!(recovered.text, "important note");
        assert_eq!(recovered.snapshots, snaps);

        // 2. Simulated transcription failure keeps WAV path, text, and snapshots in staged draft.
        let wav_path = speech::voice_cache_dir(&dir).join("qc-voice-test.wav");
        write_atomic_bytes(&wav_path, b"RIFFWAVE").unwrap();
        let wav_clone = wav_path.clone();
        let tx_failed = execute_transactional_save(
            &dir,
            "typed before voice".to_string(),
            &snaps,
            None,
            || false,
            Some(move |_: &Path| Err(("stt unavailable".to_string(), Some(wav_clone)))),
            |_, _, _| panic!("save_step must not run when transcription fails"),
        );
        assert_eq!(
            tx_failed,
            SaveWorkerOutcome::TranscriptionFailed {
                error: "stt unavailable".to_string(),
                wav_path: Some(wav_path.clone()),
            }
        );
        assert!(wav_path.is_file(), "WAV file must stay in voice_cache_dir");
        let recovered_voice = load_staged_draft(&dir)
            .unwrap()
            .expect("draft must remain after transcription failure");
        assert_eq!(recovered_voice.text, "typed before voice");
        assert_eq!(recovered_voice.snapshots, snaps);
        assert_eq!(recovered_voice.wav_path, Some(wav_path.clone()));

        // 3. Successful save removes staged draft immediately.
        let saved_target = dir.join("2026-12-11.md");
        let target_clone = saved_target.clone();
        let ok = execute_transactional_save(
            &dir,
            "typed before voice".to_string(),
            &snaps,
            Some(wav_path.clone()),
            || false,
            None::<fn(&Path) -> Result<String, (String, Option<PathBuf>)>>,
            move |_, _, _| Ok(Some(target_clone)),
        );
        assert_eq!(ok, SaveWorkerOutcome::Saved(Some(saved_target)));
        assert!(
            !has_staged_draft(&dir),
            "staged draft must be removed on confirmed save"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn voice_only_retry_transcribes_kept_wav_and_saves_transcript() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-voice-retry-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let wav_path = speech::voice_cache_dir(&dir).join("qc-voice-only-retry.wav");
        write_atomic_bytes(&wav_path, b"RIFFWAVE").unwrap();

        let existing_wav = Some(wav_path.clone()).filter(|p| p.is_file());
        assert!(has_saveable_capture_content(
            "   ",
            &[],
            false,
            existing_wav.as_deref()
        ));
        assert_eq!(
            saving_status_hint(UiLocale::En, existing_wav.is_some()),
            "Transcribing & saving..."
        );

        let saved_target = dir.join("2026-12-16.md");
        let target_clone = saved_target.clone();
        let mut saved_body = String::new();
        let retry_wav = existing_wav.clone().unwrap();
        let outcome = execute_transactional_save(
            &dir,
            String::new(),
            &[],
            existing_wav,
            || false,
            Some(move |data_dir: &Path| {
                retry_staged_wav_with(data_dir, retry_wav, |d, p| {
                    transcribe_staged_wav_with(d, p, |_, _, lang| {
                        assert_eq!(lang, "");
                        Ok("recovered voice note".into())
                    })
                })
            }),
            |_, text, images| {
                saved_body = text.to_string();
                assert!(images.is_empty());
                Ok(Some(target_clone))
            },
        );

        assert_eq!(outcome, SaveWorkerOutcome::Saved(Some(saved_target)));
        assert_eq!(saved_body, "recovered voice note");
        assert!(!wav_path.exists(), "kept WAV must be removed after success");
        assert!(!has_staged_draft(&dir));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn mixed_content_retry_merges_kept_wav_transcript_with_text_and_snapshots() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-mixed-retry-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let wav_path = speech::voice_cache_dir(&dir).join("qc-mixed-retry.wav");
        write_atomic_bytes(&wav_path, b"RIFFWAVE").unwrap();
        let snaps = vec![b"png-snap".to_vec()];

        let existing_wav = Some(wav_path.clone()).filter(|p| p.is_file());
        assert!(has_saveable_capture_content(
            "typed context",
            &snaps,
            false,
            existing_wav.as_deref()
        ));

        let saved_target = dir.join("2026-12-16.md");
        let target_clone = saved_target.clone();
        let mut saved_body = String::new();
        let mut saved_snaps: Vec<Vec<u8>> = Vec::new();
        let retry_wav = existing_wav.clone().unwrap();
        let outcome = execute_transactional_save(
            &dir,
            "typed context".to_string(),
            &snaps,
            existing_wav,
            || false,
            Some(move |data_dir: &Path| {
                retry_staged_wav_with(data_dir, retry_wav, |d, p| {
                    transcribe_staged_wav_with(d, p, |_, _, lang| {
                        assert_eq!(lang, "");
                        Ok("spoken follow-up".into())
                    })
                })
            }),
            |_, text, images| {
                saved_body = text.to_string();
                saved_snaps = images.to_vec();
                Ok(Some(target_clone))
            },
        );

        assert_eq!(outcome, SaveWorkerOutcome::Saved(Some(saved_target)));
        assert_eq!(saved_body, "typed context\r\nspoken follow-up");
        assert_eq!(saved_snaps, snaps);
        assert!(!wav_path.exists(), "kept WAV must be removed after success");
        assert!(!has_staged_draft(&dir));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn repeated_transcription_failure_keeps_wav_and_staged_draft() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-repeat-fail-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let wav_path = speech::voice_cache_dir(&dir).join("qc-repeat-fail.wav");
        write_atomic_bytes(&wav_path, b"RIFFWAVE").unwrap();
        let snaps = vec![b"snap-1".to_vec()];

        let existing_wav = Some(wav_path.clone()).filter(|p| p.is_file());
        let retry_wav = existing_wav.clone().unwrap();
        let outcome = execute_transactional_save(
            &dir,
            "draft text".to_string(),
            &snaps,
            existing_wav,
            || false,
            Some(move |data_dir: &Path| {
                retry_staged_wav_with(data_dir, retry_wav, |d, p| {
                    transcribe_staged_wav_with(d, p, |_, _, lang| {
                        assert_eq!(lang, "");
                        Err("whisper timeout".into())
                    })
                })
            }),
            |_, _, _| panic!("save_step must not run when retry transcription fails"),
        );

        assert_eq!(
            outcome,
            SaveWorkerOutcome::TranscriptionFailed {
                error: "whisper timeout".to_string(),
                wav_path: Some(wav_path.clone()),
            }
        );
        assert!(wav_path.is_file(), "WAV must remain on disk after failure");
        let recovered = load_staged_draft(&dir)
            .unwrap()
            .expect("staged draft must remain after repeated failure");
        assert_eq!(recovered.text, "draft text");
        assert_eq!(recovered.snapshots, snaps);
        assert_eq!(recovered.wav_path, Some(wav_path));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn transcribe_staged_wav_with_passes_empty_language_and_removes_wav_only_on_success() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-transcribe-lang-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let wav_path = speech::voice_cache_dir(&dir).join("qc-transcribe-lang.wav");
        write_atomic_bytes(&wav_path, b"RIFFWAVE").unwrap();

        let err = transcribe_staged_wav_with(&dir, &wav_path, |d, p, lang| {
            assert_eq!(d, dir.as_path());
            assert_eq!(p, wav_path.as_path());
            assert_eq!(lang, "");
            Err("transient failure".to_string())
        })
        .unwrap_err();
        assert_eq!(err, "transient failure");
        assert!(
            wav_path.is_file(),
            "staged WAV must remain on disk when transcription fails"
        );

        let transcript = transcribe_staged_wav_with(&dir, &wav_path, |d, p, lang| {
            assert_eq!(d, dir.as_path());
            assert_eq!(p, wav_path.as_path());
            assert_eq!(lang, "");
            Ok("hello world".to_string())
        })
        .unwrap();
        assert_eq!(transcript, "hello world");
        assert!(
            !wav_path.exists(),
            "staged WAV must be removed after successful transcription"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn missing_pending_wav_is_ignored_for_readiness_hint_and_text_save() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-missing-wav-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let missing_wav = speech::voice_cache_dir(&dir).join("deleted-externally.wav");
        assert!(!missing_wav.is_file());

        // Externally deleted WAV does not keep an otherwise empty draft saveable.
        assert!(!has_saveable_capture_content(
            "  \r\n ",
            &[],
            false,
            Some(missing_wav.as_path())
        ));

        let filtered_wav = Some(missing_wav).filter(|p| p.is_file());
        assert!(filtered_wav.is_none());
        assert_eq!(
            saving_status_hint(UiLocale::En, filtered_wav.is_some()),
            "Saving..."
        );

        // Text-only draft still saves cleanly without attempting transcription.
        assert!(has_saveable_capture_content(
            "text survives",
            &[],
            false,
            filtered_wav.as_deref()
        ));
        let saved_target = dir.join("2026-12-16.md");
        let target_clone = saved_target.clone();
        let mut saved_body = String::new();
        let outcome = execute_transactional_save(
            &dir,
            "text survives".to_string(),
            &[],
            filtered_wav,
            || false,
            None::<fn(&Path) -> Result<String, (String, Option<PathBuf>)>>,
            |_, text, _| {
                saved_body = text.to_string();
                Ok(Some(target_clone))
            },
        );

        assert_eq!(outcome, SaveWorkerOutcome::Saved(Some(saved_target)));
        assert_eq!(saved_body, "text survives");
        assert!(!has_staged_draft(&dir));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn save_generation_guards_ignore_stale_or_closed_completions() {
        let mut saving = false;
        let mut gen = 0u64;
        let mut pending: Option<(u64, SaveWorkerOutcome)> = None;

        let g1 = decide_save_action(saving, &mut gen).expect("start save 1");
        assert_eq!(g1, 1);
        saving = true;
        assert_eq!(decide_save_action(saving, &mut gen), None);

        assert!(store_save_result(
            gen,
            &mut pending,
            1,
            SaveWorkerOutcome::Saved(None)
        ));
        assert_eq!(
            take_matching_save_result(true, gen, &mut saving, &mut pending, 1),
            Some(SaveWorkerOutcome::Saved(None))
        );
        assert!(!saving);

        let g2 = decide_save_action(saving, &mut gen).expect("start save 2");
        assert_eq!(g2, 2);
        saving = true;
        reset_save_fields(&mut saving, &mut gen, &mut pending);
        assert!(!saving);
        assert_eq!(gen, 3);
        assert!(!store_save_result(
            gen,
            &mut pending,
            2,
            SaveWorkerOutcome::Saved(None)
        ));
        assert_eq!(
            take_matching_save_result(true, gen, &mut saving, &mut pending, 2),
            None
        );

        // Closed popup discards matching generation result.
        saving = true;
        assert!(store_save_result(
            gen,
            &mut pending,
            3,
            SaveWorkerOutcome::Saved(None)
        ));
        assert_eq!(
            take_matching_save_result(false, gen, &mut saving, &mut pending, 3),
            None
        );
        assert!(pending.is_none());
    }

    #[test]
    fn vision_ocr_failure_replaces_marker_with_classified_localized_error_and_retry_without_raw_error(
    ) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-ocr-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let scrap_path = dir.join("2026-12-11.md");
        let asset_a = dir.join("assets").join("a.png");
        let asset_b = dir.join("assets").join("b.png");
        write_atomic_bytes(&asset_a, b"fake-png-a").unwrap();
        write_atomic_bytes(&asset_b, b"fake-png-b").unwrap();

        let marker_ja = "> ⏳ 画像を文字起こし中... (1)";
        let marker_en = "> ⏳ Transcribing image... (2)";
        std::fs::write(
            &scrap_path,
            format!("---\n![capture](./assets/a.png)\n{marker_ja}\n\n![capture](./assets/b.png)\n{marker_en}\n"),
        )
        .unwrap();

        let replaced_ja = apply_vision_ocr_outcome(
            &scrap_path,
            marker_ja,
            Some(&asset_a.to_string_lossy()),
            Err(
                "HTTP request failed: WinHttpSendRequest: connection refused / cannot connect (winhttp error 12029): 127.0.0.1:11434"
                    .to_string(),
            ),
            UiLocale::Ja,
            None,
        )
        .unwrap();
        assert!(replaced_ja);

        let replaced_en = apply_vision_ocr_outcome(
            &scrap_path,
            marker_en,
            Some(&asset_b.to_string_lossy()),
            Err("HTTP 401 Unauthorized: invalid_api_key".to_string()),
            UiLocale::En,
            None,
        )
        .unwrap();
        assert!(replaced_en);

        let body = std::fs::read_to_string(&scrap_path).unwrap();
        assert!(!body.contains("⏳"));
        assert!(!body.contains("winhttp"));
        assert!(!body.contains("12029"));
        assert!(!body.contains("127.0.0.1"));
        assert!(!body.contains("invalid_api_key"));

        let expected_ja = format_vision_ocr_error(
            UiLocale::Ja,
            VisionOcrErrorKind::Network,
            Some(&asset_a.to_string_lossy()),
        );
        let expected_en = format_vision_ocr_error(
            UiLocale::En,
            VisionOcrErrorKind::Auth,
            Some(&asset_b.to_string_lossy()),
        );
        assert!(body.contains(&expected_ja));
        assert!(body.contains(&expected_en));
        assert!(body.contains("syki-cli ocr run"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn run_vision_ocr_jobs_parallel_speeds_up_delayed_http_requests_and_replaces_all_markers() {
        use std::time::Duration;

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-ocr-parallel-http-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let scrap_path = dir.join("2026-12-14.md");

        let delay = Duration::from_millis(180);
        let (base_url, accepted, requests, done, handle) =
            crate::test_http::spawn_keep_alive_json_server(
                r#"{"message":{"content":"extracted text"}}"#,
                delay,
            );
        let llm_cfg = crate::llm::LlmConfig {
            provider: "ollama".to_string(),
            base_url,
            model: "llava".to_string(),
            ..Default::default()
        };

        let mut scrap_initial = String::from("---\n## [12:00:00] Quick Capture\n\n");
        let mut ocr_jobs = Vec::new();
        for idx in 0..4 {
            let marker = vision_ocr_pending_marker(UiLocale::En, "20261214120000000", idx);
            scrap_initial.push_str(&format!("![capture](./assets/img-{idx}.png)\n{marker}\n\n"));
            ocr_jobs.push(VisionOcrJob {
                marker,
                b64: STANDARD.encode(format!("png-payload-{idx}")),
                asset_path: format!("./assets/img-{idx}.png"),
            });
        }
        std::fs::write(&scrap_path, &scrap_initial).unwrap();

        let active = AtomicUsize::new(0);
        let max_active = AtomicUsize::new(0);
        run_vision_ocr_jobs_parallel(&ocr_jobs, &scrap_path, UiLocale::En, None, |b64| {
            let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
            max_active.fetch_max(cur, Ordering::SeqCst);
            let res = crate::llm::query_vision_sync("Extract text", b64, "image/png", &llm_cfg);
            active.fetch_sub(1, Ordering::SeqCst);
            res
        });

        done.store(true, Ordering::Release);
        handle.join().expect("mock server thread");

        let peak = max_active.load(Ordering::SeqCst);
        assert!(
            (2..=OCR_MAX_CONCURRENCY).contains(&peak),
            "expected peak concurrent HTTP OCR requests in 2..={OCR_MAX_CONCURRENCY}, got {peak}"
        );
        assert_eq!(requests.load(Ordering::SeqCst), 4);
        assert!(
            accepted.load(Ordering::SeqCst) <= OCR_MAX_CONCURRENCY,
            "expected <= {} connections, got {}",
            OCR_MAX_CONCURRENCY,
            accepted.load(Ordering::SeqCst)
        );

        let body = std::fs::read_to_string(&scrap_path).unwrap();
        assert!(
            !body.contains("⏳"),
            "all pending markers should be replaced: {body}"
        );
        assert_eq!(body.matches("> extracted text").count(), 4);
        for idx in 0..4 {
            assert!(body.contains(&format!("![capture](./assets/img-{idx}.png)")));
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn run_vision_ocr_jobs_parallel_bounds_concurrency_and_isolates_errors() {
        use std::time::Duration;

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-ocr-parallel-bound-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let scrap_path = dir.join("2026-12-14.md");

        let mut scrap_initial = String::from("---\n## [12:00:00] Quick Capture\n\n");
        let mut ocr_jobs = Vec::new();
        for idx in 0..6 {
            let marker = vision_ocr_pending_marker(UiLocale::En, "20261214120001000", idx);
            scrap_initial.push_str(&format!("![capture](./assets/s-{idx}.png)\n{marker}\n\n"));
            ocr_jobs.push(VisionOcrJob {
                marker,
                b64: format!("img-{idx}"),
                asset_path: format!("./assets/s-{idx}.png"),
            });
        }
        std::fs::write(&scrap_path, &scrap_initial).unwrap();

        let active = AtomicUsize::new(0);
        let max_active = AtomicUsize::new(0);
        let events = Arc::new(Mutex::new(Vec::<String>::new()));
        let events_bg = Arc::clone(&events);
        let sender: EventSender = Arc::new(move |ev| {
            if let Some(marker) = ev
                .payload
                .pointer("/ocrReplace/marker")
                .and_then(|v| v.as_str())
            {
                events_bg.lock().unwrap().push(marker.to_string());
            }
        });

        run_vision_ocr_jobs_parallel(&ocr_jobs, &scrap_path, UiLocale::En, Some(&sender), |b64| {
            let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
            max_active.fetch_max(cur, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(40));
            active.fetch_sub(1, Ordering::SeqCst);
            match b64 {
                "img-1" => Err("simulated vision error".to_string()),
                "img-3" => Ok("   ".to_string()),
                other => Ok(format!("ocr-{other}")),
            }
        });

        let peak = max_active.load(Ordering::SeqCst);
        assert!(
            (2..=OCR_MAX_CONCURRENCY).contains(&peak),
            "expected peak concurrency in 2..={OCR_MAX_CONCURRENCY}, got {peak}"
        );

        let body = std::fs::read_to_string(&scrap_path).unwrap();
        assert!(!body.contains("⏳"));
        assert!(!body.contains("simulated vision error"));
        assert!(body.contains("> ocr-img-0"));
        assert!(body.contains("> ocr-img-2"));
        assert!(body.contains("> ocr-img-4"));
        assert!(body.contains("> ocr-img-5"));
        assert_eq!(
            body.matches(format_vision_ocr_fallback(UiLocale::En))
                .count(),
            1
        );
        assert!(body.contains(&format_vision_ocr_error(
            UiLocale::En,
            VisionOcrErrorKind::Provider,
            Some("./assets/s-1.png"),
        )));
        assert_eq!(events.lock().unwrap().len(), 6);

        // Single-job fast path executes inline on the caller thread without spawning extra workers.
        let single_path = dir.join("2026-12-14-single.md");
        let single_marker = vision_ocr_pending_marker(UiLocale::Ja, "20261214120002000", 0);
        std::fs::write(
            &single_path,
            format!("![capture](./assets/one.png)\n{single_marker}\n"),
        )
        .unwrap();
        let caller_tid = std::thread::current().id();
        let worker_tid = Mutex::new(None);
        let single_jobs = vec![VisionOcrJob {
            marker: single_marker,
            b64: "img-single".to_string(),
            asset_path: "./assets/one.png".to_string(),
        }];
        run_vision_ocr_jobs_parallel(&single_jobs, &single_path, UiLocale::Ja, None, |_| {
            *worker_tid.lock().unwrap() = Some(std::thread::current().id());
            Ok("単一画像".to_string())
        });
        assert_eq!(*worker_tid.lock().unwrap(), Some(caller_tid));
        let single_body = std::fs::read_to_string(&single_path).unwrap();
        assert!(single_body.contains("> 単一画像"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn start_mic_capture_readiness_channel_handles_ok_error_timeout_and_disconnect() {
        // 1. Worker reports Ok(()) -> returns MicCaptureState
        let ok_state = start_mic_capture_with_spawner(
            Duration::from_millis(200),
            |stop, _samples, _rate, _ch, ready_tx| {
                std::thread::spawn(move || {
                    let _ = ready_tx.send(Ok(()));
                    while !stop.load(Ordering::Acquire) {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                })
            },
        )
        .expect("ready mic");
        ok_state.stop.store(true, Ordering::Release);
        ok_state.join.unwrap().join().unwrap();

        // 2. Worker reports WASAPI error -> classified as typed Err without active state
        let err = start_mic_capture_with_spawner(
            Duration::from_millis(200),
            |_stop, _samples, _rate, _ch, ready_tx| {
                std::thread::spawn(move || {
                    let _ = ready_tx
                        .send(Err("GetDefaultAudioEndpoint failed: E_NOTFOUND".to_string()));
                })
            },
        )
        .err()
        .expect("expected device error");
        assert_eq!(err, MicCaptureError::NoDefaultDevice);

        // 3. Worker drops sender without signalling -> WorkerExitedEarly
        let disconnected = start_mic_capture_with_spawner(
            Duration::from_millis(200),
            |_stop, _samples, _rate, _ch, _ready_tx| std::thread::spawn(|| {}),
        )
        .err()
        .expect("expected disconnect error");
        assert_eq!(disconnected, MicCaptureError::WorkerExitedEarly);

        // 4. Worker hangs past timeout -> InitTimedOut and stop flag is raised
        let timed_out_stop = Arc::new(AtomicBool::new(false));
        let timed_out_stop_clone = Arc::clone(&timed_out_stop);
        let timed_out = start_mic_capture_with_spawner(
            Duration::from_millis(40),
            |stop, _samples, _rate, _ch, ready_tx| {
                std::thread::spawn(move || {
                    let _keep_alive = ready_tx;
                    while !stop.load(Ordering::Acquire) {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    timed_out_stop_clone.store(true, Ordering::Release);
                })
            },
        )
        .err()
        .expect("expected timeout error");
        assert_eq!(timed_out, MicCaptureError::InitTimedOut);
        std::thread::sleep(Duration::from_millis(30));
        assert!(timed_out_stop.load(Ordering::Acquire));
    }

    #[test]
    fn stop_mic_to_wav_localizes_empty_audio_error_for_en_and_ja() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-mic-empty-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();

        let make_empty_mic = || MicCaptureState {
            stop: Arc::new(AtomicBool::new(false)),
            samples: Arc::new(Mutex::new(Vec::new())),
            rate: Arc::new(Mutex::new(48_000)),
            channels: Arc::new(Mutex::new(1)),
            join: None,
        };

        std::fs::write(dir.join("config.json"), r#"{"general":{"language":"en"}}"#).unwrap();
        let err_en = stop_mic_to_wav(&dir, make_empty_mic()).unwrap_err();
        assert_eq!(err_en, "No microphone audio captured.");
        assert_ne!(err_en, "no microphone audio captured");

        std::fs::write(dir.join("config.json"), r#"{"general":{"language":"ja"}}"#).unwrap();
        let err_ja = stop_mic_to_wav(&dir, make_empty_mic()).unwrap_err();
        assert_eq!(err_ja, "マイク音声が録音されませんでした");

        assert_eq!(
            format_mic_error(UiLocale::En, MicCaptureError::NoDefaultDevice),
            "Microphone unavailable. Check audio input."
        );
        assert_eq!(
            format_mic_error(UiLocale::Ja, MicCaptureError::NoDefaultDevice),
            "マイクが利用できません。入力デバイスを確認してください"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn classify_vision_ocr_error_maps_all_four_categories() {
        assert_eq!(
            classify_vision_ocr_error("HTTP request failed: status 401 Unauthorized"),
            VisionOcrErrorKind::Auth
        );
        assert_eq!(
            classify_vision_ocr_error("HTTP 403 Forbidden: invalid api key"),
            VisionOcrErrorKind::Auth
        );
        assert_eq!(
            classify_vision_ocr_error("HTTP 429 Too Many Requests: rate limit exceeded"),
            VisionOcrErrorKind::RateLimit
        );
        assert_eq!(
            classify_vision_ocr_error("HTTP request timed out: os error 10060"),
            VisionOcrErrorKind::Network
        );
        assert_eq!(
            classify_vision_ocr_error("ConnectionRefused: 127.0.0.1:11434"),
            VisionOcrErrorKind::Network
        );
        assert_eq!(
            classify_vision_ocr_error(
                "HTTP request failed: WinHttpSendRequest: connection refused / cannot connect (winhttp error 12029)"
            ),
            VisionOcrErrorKind::Network
        );
        assert_eq!(
            classify_vision_ocr_error(
                "HTTP request timed out: WinHttpReceiveResponse: request timed out (winhttp error 12002)"
            ),
            VisionOcrErrorKind::Network
        );
        assert_eq!(
            classify_vision_ocr_error("HTTP 500 internal server error"),
            VisionOcrErrorKind::Provider
        );
        assert_eq!(
            classify_vision_ocr_error(
                "syki-lite GGUF model not found for 'syki-lite-v5'. Place syki-lite-v3-Q4_K_M.gguf in <data_dir>/models."
            ),
            VisionOcrErrorKind::LocalModel
        );
        assert_eq!(
            classify_vision_ocr_error(
                "llama-server.exe not found. Enable syki-decision/syki-ghost once or place llama-server.exe in <data_dir>/runtime."
            ),
            VisionOcrErrorKind::LocalModel
        );

        let ja_msg = format_vision_ocr_error(
            UiLocale::Ja,
            VisionOcrErrorKind::LocalModel,
            Some("./assets/capture.png"),
        );
        let en_msg = format_vision_ocr_error(
            UiLocale::En,
            VisionOcrErrorKind::LocalModel,
            Some("./assets/capture.png"),
        );
        assert!(ja_msg.contains("ローカルモデル"));
        assert!(ja_msg.contains("syki-cli ocr run \"./assets/capture.png\""));
        assert!(en_msg.contains("Local model"));
        assert!(en_msg.contains("syki-cli ocr run \"./assets/capture.png\""));
        assert!(!en_msg.contains("llama-server"));
        assert!(!en_msg.contains("http://"));
    }

    #[test]
    fn submit_quick_capture_local_vision_uses_data_dir_and_surfaces_localized_local_model_error() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-local-ocr-{nanos}"));
        let scrap_dir = dir.join("scraps");
        let models_dir = dir.join("models");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        std::fs::create_dir_all(&models_dir).unwrap();
        std::fs::write(
            models_dir.join(crate::lite_sidecar::LITE_V5_MODEL_FILE),
            b"dummy-gguf",
        )
        .unwrap();
        std::fs::write(
            dir.join("config.json"),
            serde_json::json!({
                "general": { "language": "en" },
                "scrap": { "dir": scrap_dir.to_string_lossy() },
                "vision": {
                    "baseUrl": crate::lite_sidecar::LITE_PRESET_BASE_URL,
                    "model": "syki-lite-v5",
                    "apiKey": ""
                }
            })
            .to_string(),
        )
        .unwrap();

        let png = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        let saved_path = submit_quick_capture_with_snapshots(&dir, "local ocr check", &[png], None)
            .expect("submit should succeed")
            .expect("scrap file path");

        let mut content = String::new();
        for _ in 0..100 {
            content = std::fs::read_to_string(&saved_path).unwrap_or_default();
            if content.contains("OCR failed (Local model)") {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }

        assert!(
            content.contains("> ⚠️ OCR failed (Local model): Check that the local model and runtime are installed."),
            "expected localized LocalModel error in scrap note, got:\n{content}"
        );
        assert!(
            content.contains("syki-cli ocr run \""),
            "expected sanitized CLI retry hint in scrap note, got:\n{content}"
        );
        assert!(
            !content.contains("llama-server"),
            "raw runtime binary name must not leak into scrap note:\n{content}"
        );
        assert!(
            !content.contains("syki-lite://"),
            "raw endpoint URL must not leak into scrap note:\n{content}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn quick_capture_button_labels_and_tooltips_are_non_empty_and_localized() {
        let label = |id, locale| unsafe {
            quick_capture_button_label_w(id, locale)
                .to_string()
                .unwrap()
        };
        let tip = |id, locale| unsafe {
            quick_capture_button_tooltip_w(id, locale)
                .to_string()
                .unwrap()
        };
        for id in [
            ID_BTN_RETRY_AUDIO,
            ID_BTN_DISCARD_AUDIO,
            ID_BTN_CAPTURE,
            ID_BTN_MIC,
            ID_BTN_CANCEL,
            ID_BTN_SAVE,
        ] {
            for locale in [UiLocale::Ja, UiLocale::En] {
                assert!(!label(id, locale).is_empty());
                assert!(!tip(id, locale).is_empty());
            }
        }
        assert_eq!(tip(ID_BTN_MIC, UiLocale::En), "Voice input");
        assert!(tip(ID_BTN_SAVE, UiLocale::En).contains("Ctrl+Enter"));
        assert!(tip(ID_BTN_SAVE, UiLocale::Ja).contains("Ctrl+Enter"));
        assert!(tip(ID_BTN_CANCEL, UiLocale::En).contains("Esc"));
        assert!(tip(ID_BTN_CANCEL, UiLocale::Ja).contains("Esc"));
    }

    static TEST_POPUP_STATE_LOCK: Mutex<()> = Mutex::new(());

    fn dummy_quick_capture_context() -> Box<QuickCaptureContext> {
        Box::new(QuickCaptureContext {
            data_dir: PathBuf::new(),
            event_sender: None,
            edit_hwnd: 0,
            tooltip_hwnd: 0,
            orig_edit_proc: 0,
            bg_brush: 0,
            field_brush: 0,
            font: 0,
            hint_font: 0,
            icon_font: 0,
            dpi: BASE_DPI,
            theme: load_qc_theme(Path::new("")),
            snapshots: Vec::new(),
            thumbnail: None,
            mic: None,
            status_hint: String::new(),
            status_hint_is_error: false,
            transcribing: false,
            transcription_gen: 0,
            pending_mic_result: None,
            pending_save_after_transcribe: false,
            saving: false,
            save_gen: 0,
            save_cancel: None,
            pending_save_result: None,
            pending_wav_path: None,
        })
    }

    #[test]
    fn wm_destroy_preserves_state_for_non_matching_hwnd_and_clears_for_owner() {
        let _lock = TEST_POPUP_STATE_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let owner_raw: isize = 0x1234;
        let stale_raw: isize = 0x5678;

        POPUP_HWND.store(owner_raw, Ordering::Release);
        POPUP_OPEN.store(true, Ordering::Release);
        *ACTIVE_CTX.lock().unwrap_or_else(|e| e.into_inner()) = Some(dummy_quick_capture_context());

        // Non-matching HWND teardown must not clear active popup state.
        let res = unsafe {
            quick_capture_wnd_proc(HWND(stale_raw as *mut _), WM_DESTROY, WPARAM(0), LPARAM(0))
        };
        assert_eq!(res, LRESULT(0));
        assert_eq!(POPUP_HWND.load(Ordering::Acquire), owner_raw);
        assert!(POPUP_OPEN.load(Ordering::Acquire));
        assert!(ACTIVE_CTX
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some());

        // Null HWND must also not claim ownership.
        assert!(!claim_popup_destroy_ownership(&POPUP_HWND, 0));
        assert_eq!(POPUP_HWND.load(Ordering::Acquire), owner_raw);

        // Matching owner HWND teardown clears POPUP_HWND, POPUP_OPEN, and ACTIVE_CTX.
        let res = unsafe {
            quick_capture_wnd_proc(HWND(owner_raw as *mut _), WM_DESTROY, WPARAM(0), LPARAM(0))
        };
        assert_eq!(res, LRESULT(0));
        assert_eq!(POPUP_HWND.load(Ordering::Acquire), 0);
        assert!(!POPUP_OPEN.load(Ordering::Acquire));
        assert!(ACTIVE_CTX
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_none());
    }

    #[test]
    fn prewarm_skips_when_popup_open_or_valid_hwnd_exists() {
        let _lock = TEST_POPUP_STATE_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());

        // Helper checks: POPUP_OPEN = true skips without checking window validity.
        let open = AtomicBool::new(true);
        let hwnd = AtomicIsize::new(0);
        assert!(should_skip_prewarm(&open, &hwnd, |_| false));

        // POPUP_OPEN = false with valid existing HWND skips.
        open.store(false, Ordering::Release);
        hwnd.store(0x2000, Ordering::Release);
        assert!(should_skip_prewarm(&open, &hwnd, |raw| raw == 0x2000));

        // POPUP_OPEN = false with invalid/stale HWND allows creation.
        assert!(!should_skip_prewarm(&open, &hwnd, |_| false));

        // Direct call to prewarm_quick_capture_popup with POPUP_OPEN = true is a no-op.
        POPUP_HWND.store(0, Ordering::Release);
        POPUP_OPEN.store(true, Ordering::Release);
        *ACTIVE_CTX.lock().unwrap_or_else(|e| e.into_inner()) = None;

        prewarm_quick_capture_popup(std::env::temp_dir(), None);

        assert_eq!(POPUP_HWND.load(Ordering::Acquire), 0);
        assert!(POPUP_OPEN.load(Ordering::Acquire));
        assert!(ACTIVE_CTX
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_none());

        POPUP_OPEN.store(false, Ordering::Release);
    }

    #[test]
    fn evict_hidden_quick_capture_popup_skips_when_open_and_clears_stale_or_targets_hidden() {
        let _lock = TEST_POPUP_STATE_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());

        // Helper checks: POPUP_OPEN = true must never evict.
        let open = AtomicBool::new(true);
        let hwnd = AtomicIsize::new(0x3000);
        assert_eq!(hidden_popup_hwnd_to_evict(&open, &hwnd, |_| true), None);
        assert_eq!(hwnd.load(Ordering::Acquire), 0x3000);

        // POPUP_OPEN = false with valid hidden HWND returns the HWND to destroy.
        open.store(false, Ordering::Release);
        assert_eq!(
            hidden_popup_hwnd_to_evict(&open, &hwnd, |raw| raw == 0x3000),
            Some(0x3000)
        );

        // POPUP_OPEN = false with stale/invalid HWND clears the slot and returns None.
        assert_eq!(hidden_popup_hwnd_to_evict(&open, &hwnd, |_| false), None);
        assert_eq!(hwnd.load(Ordering::Acquire), 0);

        // Direct call to evict_hidden_quick_capture_popup with POPUP_OPEN = true is a no-op.
        POPUP_HWND.store(0x4000, Ordering::Release);
        POPUP_OPEN.store(true, Ordering::Release);
        assert!(!evict_hidden_quick_capture_popup());
        assert_eq!(POPUP_HWND.load(Ordering::Acquire), 0x4000);
        assert!(POPUP_OPEN.load(Ordering::Acquire));

        POPUP_HWND.store(0, Ordering::Release);
        POPUP_OPEN.store(false, Ordering::Release);
    }

    #[test]
    fn paint_guard_runs_cleanup_on_missing_or_poisoned_context() {
        // Missing (None) context: snapshot returns None and PaintGuard still runs EndPaint cleanup.
        let empty_ctx: Mutex<Option<Box<QuickCaptureContext>>> = Mutex::new(None);
        let end_paint_called = AtomicBool::new(false);
        let painted = (|| {
            let _guard = PaintGuard::new(|| {
                end_paint_called.store(true, Ordering::Release);
            });
            let Some(_state) = snapshot_paint_state(&empty_ctx) else {
                return false;
            };
            true
        })();
        assert!(!painted);
        assert!(
            end_paint_called.load(Ordering::Acquire),
            "PaintGuard must run EndPaint cleanup when ACTIVE_CTX is None"
        );

        // Poisoned context mutex: snapshot returns None and PaintGuard still runs EndPaint cleanup.
        let poisoned_ctx: Arc<Mutex<Option<Box<QuickCaptureContext>>>> =
            Arc::new(Mutex::new(Some(dummy_quick_capture_context())));
        let poisoned_clone = Arc::clone(&poisoned_ctx);
        let _ = std::thread::spawn(move || {
            let _g = poisoned_clone.lock().unwrap();
            panic!("intentional poison for test");
        })
        .join();
        assert!(poisoned_ctx.is_poisoned());

        let end_paint_called_poisoned = AtomicBool::new(false);
        let painted_poisoned = (|| {
            let _guard = PaintGuard::new(|| {
                end_paint_called_poisoned.store(true, Ordering::Release);
            });
            let Some(_state) = snapshot_paint_state(&poisoned_ctx) else {
                return false;
            };
            true
        })();
        assert!(!painted_poisoned);
        assert!(
            end_paint_called_poisoned.load(Ordering::Acquire),
            "PaintGuard must run EndPaint cleanup when ACTIVE_CTX mutex is poisoned"
        );
    }

    #[test]
    fn stop_mic_and_transcribe_with_wav_stages_draft_before_stt_and_retains_wav_on_error() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-mic-stage-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let snaps = vec![b"snap-a".to_vec()];

        let make_mic = || MicCaptureState {
            stop: Arc::new(AtomicBool::new(false)),
            samples: Arc::new(Mutex::new(vec![0.1f32; 1600])),
            rate: Arc::new(Mutex::new(16_000)),
            channels: Arc::new(Mutex::new(1)),
            join: None,
        };

        // On STT failure, qc-pending-draft.json is already staged before STT runs and WAV is returned & kept.
        let mut staged_before_stt = false;
        let err_res = stop_mic_and_transcribe_with_wav_using(
            &dir,
            make_mic(),
            |wav_path| {
                stage_pending_draft(&dir, "typed prefix", &snaps, Some(wav_path)).unwrap();
            },
            |data_dir, wav_path| {
                assert!(wav_path.is_file());
                let draft = load_staged_draft(data_dir)
                    .unwrap()
                    .expect("draft must be staged as soon as WAV is written");
                assert_eq!(draft.text, "typed prefix");
                assert_eq!(draft.snapshots, snaps);
                assert_eq!(draft.wav_path.as_deref(), Some(wav_path));
                staged_before_stt = true;
                Err("stt timeout".to_string())
            },
        );
        assert!(staged_before_stt);
        let (err_msg, kept_wav) = err_res.unwrap_err();
        assert_eq!(err_msg, "stt timeout");
        let kept_wav = kept_wav.expect("WAV path must be returned on STT error");
        assert!(
            kept_wav.is_file(),
            "staged WAV must remain on disk after STT error"
        );

        // On STT success, transcribe_staged_wav_with removes the WAV file.
        let mut ok_wav_path: Option<PathBuf> = None;
        let ok_res = stop_mic_and_transcribe_with_wav_using(
            &dir,
            make_mic(),
            |wav_path| {
                ok_wav_path = Some(wav_path.to_path_buf());
                stage_pending_draft(&dir, "", &[], Some(wav_path)).unwrap();
            },
            |data_dir, wav_path| {
                transcribe_staged_wav_with(data_dir, wav_path, |_, _, _| {
                    Ok("transcribed ok".to_string())
                })
            },
        );
        assert_eq!(ok_res, Ok("transcribed ok".to_string()));
        assert!(
            !ok_wav_path.unwrap().exists(),
            "staged WAV must be deleted after STT succeeds"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn decide_save_request_defers_while_transcribing_and_ignores_duplicate_requests() {
        let mut save_gen = 0u64;

        // While transcribing, Save must defer BEFORE evaluating has_saveable_capture_content.
        let deferred = decide_save_request(false, false, true, &mut save_gen, || {
            panic!("has_saveable_capture_content must not run while transcribing")
        });
        assert_eq!(deferred, SaveRequestDecision::DeferUntilTranscribed);
        assert_eq!(save_gen, 0);

        // Duplicate Save/Ctrl+Enter while deferred save is pending is ignored.
        assert_eq!(
            decide_save_request(false, true, true, &mut save_gen, || true),
            SaveRequestDecision::IgnoreBusy
        );
        assert_eq!(save_gen, 0);

        // Duplicate Save while actively saving is ignored.
        assert_eq!(
            decide_save_request(true, false, false, &mut save_gen, || true),
            SaveRequestDecision::IgnoreBusy
        );
        assert_eq!(save_gen, 0);

        // Idle empty popup dismisses.
        assert_eq!(
            decide_save_request(false, false, false, &mut save_gen, || false),
            SaveRequestDecision::DismissEmpty
        );
        assert_eq!(save_gen, 0);

        // Idle non-empty popup starts save and bumps save_gen.
        assert_eq!(
            decide_save_request(false, false, false, &mut save_gen, || true),
            SaveRequestDecision::StartSave { job_gen: 1 }
        );
        assert_eq!(save_gen, 1);
    }

    #[test]
    fn deferred_save_launches_transactional_save_for_voice_only_and_mixed_captures() {
        // 1. Voice-only capture with deferred save active -> launches save with transcript.
        assert_eq!(
            resolve_mic_transcription_completion(
                "",
                false,
                true,
                Ok("spoken note".to_string()),
                UiLocale::En,
            ),
            MicTranscriptionCompletionAction::LaunchDeferredSave {
                updated_text: Some("spoken note".to_string()),
                final_body: "spoken note".to_string(),
            }
        );

        // 2. Existing text + snapshots with deferred save active -> merges transcript and launches save.
        assert_eq!(
            resolve_mic_transcription_completion(
                "typed note",
                true,
                true,
                Ok("spoken follow-up".to_string()),
                UiLocale::En,
            ),
            MicTranscriptionCompletionAction::LaunchDeferredSave {
                updated_text: Some("typed note\r\nspoken follow-up".to_string()),
                final_body: "typed note\r\nspoken follow-up".to_string(),
            }
        );

        // 3. Empty transcript with existing text and deferred save active -> saves existing text.
        assert_eq!(
            resolve_mic_transcription_completion(
                "typed note",
                false,
                true,
                Ok(String::new()),
                UiLocale::En,
            ),
            MicTranscriptionCompletionAction::LaunchDeferredSave {
                updated_text: None,
                final_body: "typed note".to_string(),
            }
        );

        // 4. Empty transcript with snapshot only and deferred save active -> saves snapshot.
        assert_eq!(
            resolve_mic_transcription_completion("", true, true, Ok(String::new()), UiLocale::En),
            MicTranscriptionCompletionAction::LaunchDeferredSave {
                updated_text: None,
                final_body: String::new(),
            }
        );

        // 5. Empty transcript with no text/snapshots and deferred save active -> interactive no-speech hint.
        assert_eq!(
            resolve_mic_transcription_completion("", false, true, Ok(String::new()), UiLocale::En),
            MicTranscriptionCompletionAction::FinishInteractive {
                updated_text: None,
                status_hint: "No speech detected".to_string(),
                is_error: false,
                pending_wav_path: None,
            }
        );
    }

    #[test]
    fn mic_stop_transcription_error_retains_wav_stages_draft_and_retries_via_existing_wav() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-mic-err-retry-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let wav_path = speech::voice_cache_dir(&dir).join("qc-mic-stop-fail.wav");
        write_atomic_bytes(&wav_path, b"RIFFWAVE").unwrap();

        let en_action = resolve_mic_transcription_completion(
            "typed context",
            false,
            true,
            Err(("stt unavailable".to_string(), Some(wav_path.clone()))),
            UiLocale::En,
        );
        assert_eq!(
            en_action,
            MicTranscriptionCompletionAction::FinishInteractive {
                updated_text: None,
                status_hint: format_transcription_failed_hint(
                    UiLocale::En,
                    TranscriptionErrorKind::Provider,
                    true,
                ),
                is_error: true,
                pending_wav_path: Some(wav_path.clone()),
            }
        );

        let ja_action = resolve_mic_transcription_completion(
            "typed context",
            false,
            false,
            Err(("stt unavailable".to_string(), Some(wav_path.clone()))),
            UiLocale::Ja,
        );
        assert_eq!(
            ja_action,
            MicTranscriptionCompletionAction::FinishInteractive {
                updated_text: None,
                status_hint: format_transcription_failed_hint(
                    UiLocale::Ja,
                    TranscriptionErrorKind::Provider,
                    true,
                ),
                is_error: true,
                pending_wav_path: Some(wav_path.clone()),
            }
        );

        // Stage draft as WM_APP_MIC_TRANSCRIBED does on error, then retry explicitly via retry_staged_wav_with.
        stage_pending_draft(&dir, "typed context", &[], Some(&wav_path)).unwrap();
        let recovered = load_staged_draft(&dir).unwrap().expect("staged draft");
        assert_eq!(recovered.text, "typed context");
        assert_eq!(recovered.wav_path, Some(wav_path.clone()));

        let retry_res = retry_staged_wav_with(&dir, wav_path.clone(), |d, wav| {
            transcribe_staged_wav_with(d, wav, |_, _, _| Ok("retried voice".to_string()))
        });
        assert_eq!(retry_res, Ok("retried voice".to_string()));
        assert!(
            !wav_path.exists(),
            "retried WAV must be removed after transcription succeeds"
        );
        let merged = resolve_mic_transcription_completion(
            "typed context",
            false,
            false,
            retry_res,
            UiLocale::En,
        );
        assert_eq!(
            merged,
            MicTranscriptionCompletionAction::FinishInteractive {
                updated_text: Some("typed context\r\nretried voice".to_string()),
                status_hint: "Voice input complete".to_string(),
                is_error: false,
                pending_wav_path: None,
            }
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn decoupled_save_as_is_saves_text_and_snapshots_without_retranscribing_and_cleans_wav() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-save-as-is-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let wav_path = speech::voice_cache_dir(&dir).join("qc-failed-audio.wav");
        write_atomic_bytes(&wav_path, b"RIFFWAVE").unwrap();
        let snaps = vec![b"png-1".to_vec()];

        let mut save_gen = 0u64;
        let decision = decide_save_request_with_audio(false, false, false, &mut save_gen, || {
            (
                has_direct_save_content("typed note", &snaps, false),
                wav_path.is_file(),
            )
        });
        assert_eq!(decision, SaveRequestDecision::StartSave { job_gen: 1 });

        let saved_target = dir.join("2026-12-18.md");
        let target_clone = saved_target.clone();
        let mut saved_body = String::new();
        let mut saved_snaps: Vec<Vec<u8>> = Vec::new();
        let outcome = execute_transactional_save(
            &dir,
            "typed note".to_string(),
            &snaps,
            Some(wav_path.clone()),
            || false,
            None::<fn(&Path) -> Result<String, (String, Option<PathBuf>)>>,
            |_, text, images| {
                saved_body = text.to_string();
                saved_snaps = images.to_vec();
                Ok(Some(target_clone))
            },
        );
        assert_eq!(outcome, SaveWorkerOutcome::Saved(Some(saved_target)));
        assert_eq!(saved_body, "typed note");
        assert_eq!(saved_snaps, snaps);
        assert!(
            !wav_path.exists(),
            "staged WAV must be deleted on save-as-is success"
        );
        assert!(!has_staged_draft(&dir));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn save_with_only_pending_failed_audio_prompts_instead_of_dismissing_or_looping() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-audio-only-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let wav_path = speech::voice_cache_dir(&dir).join("qc-audio-only.wav");
        write_atomic_bytes(&wav_path, b"RIFFWAVE").unwrap();

        let mut save_gen = 0u64;
        let decision = decide_save_request_with_audio(false, false, false, &mut save_gen, || {
            (
                has_direct_save_content("   ", &[], false),
                wav_path.is_file(),
            )
        });
        assert_eq!(decision, SaveRequestDecision::PromptPendingAudioOnly);
        assert_eq!(save_gen, 0);
        assert!(!pending_audio_only_save_hint(UiLocale::En).is_empty());
        assert!(!pending_audio_only_save_hint(UiLocale::Ja).is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn explicit_retry_audio_and_discard_audio_manage_wav_manifest_and_generations() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-retry-discard-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let wav_path = speech::voice_cache_dir(&dir).join("qc-explicit-retry.wav");
        write_atomic_bytes(&wav_path, b"RIFFWAVE").unwrap();
        let snaps = vec![b"snap-a".to_vec()];
        stage_pending_draft(&dir, "draft body", &snaps, Some(&wav_path)).unwrap();

        let mut gen = 0u64;
        // Busy states are ignored without bumping generation.
        assert_eq!(
            decide_retry_audio_action(true, false, false, false, Some(&wav_path), &mut gen),
            RetryAudioAction::IgnoreBusy
        );
        assert_eq!(
            decide_retry_audio_action(false, true, false, false, Some(&wav_path), &mut gen),
            RetryAudioAction::IgnoreBusy
        );
        assert_eq!(
            decide_retry_audio_action(false, false, true, false, Some(&wav_path), &mut gen),
            RetryAudioAction::IgnoreBusy
        );
        assert_eq!(
            decide_retry_audio_action(false, false, false, true, Some(&wav_path), &mut gen),
            RetryAudioAction::IgnoreBusy
        );
        assert_eq!(gen, 0);

        // Idle with valid staged WAV starts retry and bumps generation.
        assert_eq!(
            decide_retry_audio_action(false, false, false, false, Some(&wav_path), &mut gen),
            RetryAudioAction::StartRetry {
                gen: 1,
                wav_path: wav_path.clone(),
            }
        );
        assert_eq!(gen, 1);

        // Failed retry keeps WAV on disk.
        let retry_err = retry_staged_wav_with(&dir, wav_path.clone(), |d, p| {
            transcribe_staged_wav_with(d, p, |_, _, _| Err("HTTP 429 rate limit".to_string()))
        });
        assert!(retry_err.is_err());
        assert!(wav_path.is_file());

        // Discard Audio deletes WAV on disk, clears pending_wav_path, and preserves text/snapshots in manifest.
        let mut pending = Some(wav_path.clone());
        assert!(discard_staged_audio(
            &dir,
            "draft body",
            &snaps,
            &mut pending
        ));
        assert!(pending.is_none());
        assert!(!wav_path.exists());
        let restored = load_staged_draft(&dir).unwrap().expect("draft remains");
        assert_eq!(restored.text, "draft body");
        assert_eq!(restored.snapshots, snaps);
        assert_eq!(restored.wav_path, None);

        // Missing WAV returns MissingAudio without bumping generation.
        assert_eq!(
            decide_retry_audio_action(false, false, false, false, Some(&wav_path), &mut gen),
            RetryAudioAction::MissingAudio
        );
        assert_eq!(gen, 1);

        // Discarding audio when text & snapshots are empty clears the staged draft manifest entirely.
        let wav_empty = speech::voice_cache_dir(&dir).join("qc-empty-discard.wav");
        write_atomic_bytes(&wav_empty, b"RIFFWAVE").unwrap();
        stage_pending_draft(&dir, "", &[], Some(&wav_empty)).unwrap();
        let mut pending_empty = Some(wav_empty.clone());
        assert!(discard_staged_audio(&dir, "  ", &[], &mut pending_empty));
        assert!(!wav_empty.exists());
        assert!(!has_staged_draft(&dir));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn transcription_error_classification_and_localized_hints_cover_all_categories() {
        assert_eq!(
            classify_transcription_error("Gemini APIキーが設定されていません"),
            TranscriptionErrorKind::Auth
        );
        assert_eq!(
            classify_transcription_error("Gemini APIエラー (401): Unauthorized"),
            TranscriptionErrorKind::Auth
        );
        assert_eq!(
            classify_transcription_error("Gemini APIエラー (429): RESOURCE_EXHAUSTED"),
            TranscriptionErrorKind::RateLimit
        );
        assert_eq!(
            classify_transcription_error("Gemini接続エラー: WinHttpSendRequest timed out"),
            TranscriptionErrorKind::Network
        );
        assert_eq!(
            classify_transcription_error("local speech engine/model not installed"),
            TranscriptionErrorKind::LocalModel
        );
        assert_eq!(
            classify_transcription_error("local speech failed: whisper-cli.exe exited 1"),
            TranscriptionErrorKind::LocalModel
        );
        assert_eq!(
            classify_transcription_error("Gemini APIエラー (500): internal server error"),
            TranscriptionErrorKind::Provider
        );

        for kind in [
            TranscriptionErrorKind::Auth,
            TranscriptionErrorKind::RateLimit,
            TranscriptionErrorKind::Network,
            TranscriptionErrorKind::LocalModel,
            TranscriptionErrorKind::Provider,
        ] {
            for has_wav in [true, false] {
                let en = format_transcription_failed_hint(UiLocale::En, kind, has_wav);
                let ja = format_transcription_failed_hint(UiLocale::Ja, kind, has_wav);
                assert!(!en.is_empty());
                assert!(!ja.is_empty());
                assert_ne!(en, ja);
            }
        }

        // Verify resolve_mic_transcription_completion propagates classified reason.
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-err-class-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let wav = speech::voice_cache_dir(&dir).join("qc-err-class.wav");
        write_atomic_bytes(&wav, b"RIFFWAVE").unwrap();

        let action_en = resolve_mic_transcription_completion(
            "note",
            false,
            false,
            Err((
                "local speech engine/model not installed".to_string(),
                Some(wav.clone()),
            )),
            UiLocale::En,
        );
        assert_eq!(
            action_en,
            MicTranscriptionCompletionAction::FinishInteractive {
                updated_text: None,
                status_hint: format_transcription_failed_hint(
                    UiLocale::En,
                    TranscriptionErrorKind::LocalModel,
                    true,
                ),
                is_error: true,
                pending_wav_path: Some(wav.clone()),
            }
        );

        let action_ja = resolve_mic_transcription_completion(
            "note",
            false,
            false,
            Err((
                "Gemini APIキーが設定されていません".to_string(),
                Some(wav.clone()),
            )),
            UiLocale::Ja,
        );
        assert_eq!(
            action_ja,
            MicTranscriptionCompletionAction::FinishInteractive {
                updated_text: None,
                status_hint: format_transcription_failed_hint(
                    UiLocale::Ja,
                    TranscriptionErrorKind::Auth,
                    true,
                ),
                is_error: true,
                pending_wav_path: Some(wav),
            }
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn dismiss_guard_preserves_unsaved_draft_until_confirmed_discard() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-dismiss-guard-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let wav = speech::voice_cache_dir(&dir).join("qc-dismiss-audio.wav");
        write_atomic_bytes(&wav, b"RIFFWAVE").unwrap();
        let snaps = vec![b"snap-1".to_vec()];

        // Empty popup closes immediately without invoking prompt.
        assert!(!has_unsaved_capture_draft("  ", &[], false, false, None));
        let empty_outcome = resolve_dismiss_request(false, || {
            panic!("prompt must not be shown when popup is empty")
        });
        assert_eq!(empty_outcome, DismissOutcome::DiscardAndClose);

        // Text, snapshots, active mic, transcribing, or staged WAV all require confirmation.
        assert!(has_unsaved_capture_draft("draft", &[], false, false, None));
        assert!(has_unsaved_capture_draft("", &snaps, false, false, None));
        assert!(has_unsaved_capture_draft("", &[], true, false, None));
        assert!(has_unsaved_capture_draft("", &[], false, true, None));
        assert!(has_unsaved_capture_draft("", &[], false, false, Some(&wav)));

        // Stage an existing draft first.
        stage_pending_draft(&dir, "unsaved text", &snaps, Some(&wav)).unwrap();

        // 1. StayOpen does not clear staged draft or delete WAV.
        let stay = resolve_dismiss_request(true, || DismissPromptChoice::StayOpen);
        assert_eq!(stay, DismissOutcome::StayOpen);
        apply_dismiss_outcome(stay, &dir, "unsaved text", &snaps, Some(&wav));
        assert!(has_staged_draft(&dir));
        assert!(wav.is_file());

        // 2. KeepDraftAndClose preserves updated text, snapshots, and WAV for next open.
        let keep = resolve_dismiss_request(true, || DismissPromptChoice::KeepDraftAndClose);
        assert_eq!(keep, DismissOutcome::KeepDraftAndClose);
        apply_dismiss_outcome(keep, &dir, "updated text", &snaps, Some(&wav));
        let restored = load_staged_draft(&dir)
            .unwrap()
            .expect("kept draft must remain staged");
        assert_eq!(restored.text, "updated text");
        assert_eq!(restored.snapshots, snaps);
        assert_eq!(restored.wav_path, Some(wav.clone()));
        assert!(wav.is_file());

        // 3. Confirmed DiscardAndClose removes staged draft and deletes staged WAV.
        let discard = resolve_dismiss_request(true, || DismissPromptChoice::DiscardAndClose);
        assert_eq!(discard, DismissOutcome::DiscardAndClose);
        apply_dismiss_outcome(discard, &dir, "updated text", &snaps, Some(&wav));
        assert!(!has_staged_draft(&dir));
        assert!(!wav.exists());

        // Localized dismiss confirmation prompt is non-empty in EN and JA.
        assert!(!dismiss_confirm_prompt_text(UiLocale::En).is_empty());
        assert!(!dismiss_confirm_prompt_text(UiLocale::Ja).is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn cancel_during_deferred_save_clears_flag_and_rejects_late_transcription_results() {
        let mut ctx = dummy_quick_capture_context();
        ctx.transcribing = true;
        ctx.transcription_gen = 1;
        ctx.pending_save_after_transcribe = true;
        ctx.pending_wav_path = Some(PathBuf::from("qc-voice-pending.wav"));

        // hide_quick_capture_popup calls reset_active_operations on Cancel / Escape.
        ctx.reset_active_operations();
        assert!(!ctx.transcribing);
        assert!(!ctx.pending_save_after_transcribe);
        assert_eq!(ctx.transcription_gen, 2);
        assert!(ctx.pending_mic_result.is_none());
        assert!(ctx.pending_wav_path.is_none());

        // Late worker result from generation 1 is rejected at store time and ignored on UI thread.
        assert!(!store_transcription_result(
            ctx.transcription_gen,
            &mut ctx.pending_mic_result,
            1,
            Ok("late transcript".to_string()),
        ));
        assert_eq!(
            take_matching_transcription_result(
                false,
                ctx.transcription_gen,
                &mut ctx.transcribing,
                &mut ctx.pending_mic_result,
                1,
            ),
            None
        );
        // Even if the popup is reopened, generation 1 remains stale.
        assert_eq!(
            take_matching_transcription_result(
                true,
                ctx.transcription_gen,
                &mut ctx.transcribing,
                &mut ctx.pending_mic_result,
                1,
            ),
            None
        );
    }

    #[test]
    fn edit_ime_composition_guards_escape_and_ctrl_enter() {
        let flag = AtomicBool::new(false);

        // No active composition: Escape dismisses, Ctrl+Enter saves, plain Enter forwards.
        assert_eq!(
            decide_edit_keydown_action(VK_ESCAPE.0, false, false, false),
            EditKeyAction::DismissPopup
        );
        assert_eq!(
            decide_edit_keydown_action(VK_RETURN.0, true, false, false),
            EditKeyAction::TriggerSave
        );
        assert_eq!(
            decide_edit_keydown_action(VK_RETURN.0, false, false, false),
            EditKeyAction::ForwardToEdit
        );

        // Non-empty GCS_COMPSTR alone forwards Escape and Ctrl+Enter to the Edit control.
        assert_eq!(
            decide_edit_keydown_action(VK_ESCAPE.0, false, false, true),
            EditKeyAction::ForwardToEdit
        );
        assert_eq!(
            decide_edit_keydown_action(VK_RETURN.0, true, false, true),
            EditKeyAction::ForwardToEdit
        );

        // WM_IME_STARTCOMPOSITION sets flag so Escape and Ctrl+Enter forward.
        update_edit_ime_composing_state(&flag, WM_IME_STARTCOMPOSITION);
        assert!(flag.load(Ordering::Acquire));
        assert_eq!(
            decide_edit_keydown_action(VK_ESCAPE.0, false, flag.load(Ordering::Acquire), false),
            EditKeyAction::ForwardToEdit
        );
        assert_eq!(
            decide_edit_keydown_action(VK_RETURN.0, true, flag.load(Ordering::Acquire), false),
            EditKeyAction::ForwardToEdit
        );

        // WM_IME_ENDCOMPOSITION clears flag so Escape and Ctrl+Enter resume normal behavior.
        update_edit_ime_composing_state(&flag, WM_IME_ENDCOMPOSITION);
        assert!(!flag.load(Ordering::Acquire));
        assert_eq!(
            decide_edit_keydown_action(VK_ESCAPE.0, false, flag.load(Ordering::Acquire), false),
            EditKeyAction::DismissPopup
        );
        assert_eq!(
            decide_edit_keydown_action(VK_RETURN.0, true, flag.load(Ordering::Acquire), false),
            EditKeyAction::TriggerSave
        );
    }

    #[test]
    fn resolve_vision_ocr_config_skips_empty_vision_even_with_text_api_key() {
        let missing_vision = serde_json::json!({
            "text": {
                "baseUrl": "https://api.openai.com/v1",
                "apiKey": "sk-openai-secret"
            }
        });
        assert!(resolve_vision_ocr_config(&missing_vision).is_none());

        let empty_vision = serde_json::json!({
            "vision": {
                "provider": "  ",
                "baseUrl": "",
                "model": "",
                "apiKey": "",
                "prompt": "Custom prompt only"
            },
            "text": {
                "baseUrl": "https://api.openai.com/v1",
                "apiKey": "sk-openai-secret"
            }
        });
        assert!(resolve_vision_ocr_config(&empty_vision).is_none());
    }

    #[test]
    fn resolve_vision_ocr_config_blocks_default_gemini_and_cross_host_key_borrowing() {
        // Default frontend config seeds Gemini baseUrl with blank apiKey while text has OpenAI key.
        let default_gemini = serde_json::json!({
            "vision": {
                "baseUrl": "https://generativelanguage.googleapis.com",
                "model": "gemini-flash-lite-latest",
                "apiKey": ""
            },
            "text": {
                "baseUrl": "https://api.openai.com/v1",
                "model": "gpt-4o-mini",
                "apiKey": "sk-openai-secret"
            }
        });
        assert!(resolve_vision_ocr_config(&default_gemini).is_none());

        // Different providers with blank baseUrls resolve to different hosts -> no borrow.
        let diff_providers = serde_json::json!({
            "vision": { "provider": "anthropic", "baseUrl": "", "apiKey": "" },
            "text": { "provider": "openai", "baseUrl": "", "apiKey": "sk-openai-secret" }
        });
        assert!(resolve_vision_ocr_config(&diff_providers).is_none());

        // Spoofed userinfo host must not borrow text.apiKey.
        let spoofed = serde_json::json!({
            "vision": {
                "baseUrl": "https://api.openai.com@evil.example/v1",
                "model": "gpt-4o",
                "apiKey": ""
            },
            "text": {
                "baseUrl": "https://api.openai.com/v1",
                "apiKey": "sk-openai-secret"
            }
        });
        assert!(resolve_vision_ocr_config(&spoofed).is_none());

        // Malformed URLs on both slots must fail closed.
        let malformed = serde_json::json!({
            "vision": { "baseUrl": "://bad", "apiKey": "" },
            "text": { "baseUrl": "://bad", "apiKey": "sk-secret" }
        });
        assert!(resolve_vision_ocr_config(&malformed).is_none());
    }

    #[test]
    fn resolve_vision_ocr_config_allows_same_host_borrowing_and_preserves_provider() {
        // Normalized host parity (case + default port) borrows text.apiKey.
        let same_host = serde_json::json!({
            "vision": {
                "baseUrl": "https://API.OPENAI.COM:443/v1/",
                "model": "gpt-4o",
                "apiKey": "",
                "prompt": "Read receipt"
            },
            "text": {
                "baseUrl": "https://api.openai.com/v1",
                "apiKey": "sk-openai-secret"
            }
        });
        let (cfg, prompt) = resolve_vision_ocr_config(&same_host).expect("same-host vision config");
        assert_eq!(cfg.api_key, "sk-openai-secret");
        assert_eq!(cfg.model, "gpt-4o");
        assert_eq!(cfg.resolved_provider(), "openai");
        assert_eq!(prompt, "Read receipt");

        // Explicit vision.provider is preserved verbatim and not overwritten by heuristics.
        let anthropic = serde_json::json!({
            "vision": {
                "provider": "anthropic",
                "baseUrl": "https://api.anthropic.com/v1",
                "model": "claude-3-5-sonnet-latest",
                "apiKey": "sk-ant-secret"
            },
            "text": {
                "baseUrl": "https://api.openai.com/v1",
                "apiKey": "sk-openai-secret"
            }
        });
        let (cfg, _) =
            resolve_vision_ocr_config(&anthropic).expect("explicit anthropic vision config");
        assert_eq!(cfg.provider, "anthropic");
        assert_eq!(cfg.resolved_provider(), "anthropic");
        assert_eq!(cfg.api_key, "sk-ant-secret");
    }

    #[test]
    fn resolve_vision_ocr_config_validates_loopback_hosts_strictly() {
        // Exact loopback hosts (localhost, 127.0.0.1, [::1]) allow keyless OCR without borrowing remote text keys.
        for base_url in [
            "http://localhost:11434",
            "http://127.0.0.1:11434",
            "http://[::1]:11434",
            "http://[::1]",
        ] {
            let local_val = serde_json::json!({
                "vision": {
                    "baseUrl": base_url,
                    "model": "llava",
                    "apiKey": ""
                },
                "text": {
                    "baseUrl": "https://api.openai.com/v1",
                    "apiKey": "sk-openai-secret"
                }
            });
            let (cfg, _) = resolve_vision_ocr_config(&local_val)
                .unwrap_or_else(|| panic!("expected loopback URL {base_url} to be allowed"));
            assert!(
                cfg.api_key.is_empty(),
                "loopback URL {base_url} must not borrow remote text.apiKey"
            );
        }

        // Provider "ollama" with blank baseUrl resolves to http://127.0.0.1:11434 and is allowed keyless.
        let ollama_provider = serde_json::json!({
            "vision": {
                "provider": "ollama",
                "baseUrl": "",
                "model": "llava",
                "apiKey": ""
            },
            "text": {
                "baseUrl": "https://api.openai.com/v1",
                "apiKey": "sk-openai-secret"
            }
        });
        let (cfg, _) =
            resolve_vision_ocr_config(&ollama_provider).expect("ollama provider keyless config");
        assert_eq!(cfg.provider, "ollama");
        assert_eq!(cfg.resolved_provider(), "ollama");
        assert_eq!(cfg.resolved_base_url(), "http://127.0.0.1:11434");
        assert!(cfg.api_key.is_empty());

        // Spoofed or malformed loopback-looking URLs must be rejected when keyless.
        for spoofed_url in [
            "https://localhost.evil.com/v1",
            "https://evil.com/localhost",
            "https://127.0.0.1@evil.com/v1",
            "https://127.0.0.1.evil.com/v1",
            "http://[::1].evil.com/v1",
            "://localhost",
        ] {
            let val = serde_json::json!({
                "vision": {
                    "baseUrl": spoofed_url,
                    "model": "llava",
                    "apiKey": ""
                },
                "text": {
                    "baseUrl": "https://api.openai.com/v1",
                    "apiKey": "sk-openai-secret"
                }
            });
            assert!(
                resolve_vision_ocr_config(&val).is_none(),
                "spoofed loopback URL {spoofed_url} must be rejected"
            );
        }
    }

    #[test]
    fn load_vision_ocr_config_reads_config_json_from_data_dir() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-vision-cfg-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();

        // Missing config.json -> None.
        assert!(load_vision_ocr_config(&dir).is_none());

        // Managed local vision model (syki-lite) is accepted keyless without borrowing text.apiKey.
        let local_val = serde_json::json!({
            "vision": {
                "baseUrl": "syki-lite://local",
                "model": "syki-lite-v5",
                "apiKey": ""
            },
            "text": {
                "baseUrl": "https://api.openai.com/v1",
                "apiKey": "sk-openai-secret"
            }
        });
        let (local_cfg, _) = resolve_vision_ocr_config(&local_val)
            .expect("syki-lite should resolve in Quick Capture");
        assert!(local_cfg.api_key.is_empty());

        // Unsupported managed local target (syki-decision) is rejected in Quick Capture.
        let decision_val = serde_json::json!({
            "vision": {
                "baseUrl": "syki-decision://local",
                "model": "syki-decision",
                "apiKey": ""
            }
        });
        assert!(resolve_vision_ocr_config(&decision_val).is_none());

        // Same-host config on disk -> Some with borrowed key.
        std::fs::write(
            dir.join("config.json"),
            serde_json::json!({
                "vision": {
                    "provider": "gemini",
                    "baseUrl": "https://generativelanguage.googleapis.com",
                    "model": "gemini-2.5-flash",
                    "apiKey": ""
                },
                "text": {
                    "baseUrl": "https://generativelanguage.googleapis.com/v1beta/openai",
                    "apiKey": "AIza-shared-key"
                }
            })
            .to_string(),
        )
        .unwrap();

        let (cfg, _) = load_vision_ocr_config(&dir).expect("disk vision config");
        assert_eq!(cfg.provider, "gemini");
        assert_eq!(cfg.api_key, "AIza-shared-key");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn reset_active_operations_signals_save_cancel_token_and_bumps_save_gen() {
        let mut ctx = dummy_quick_capture_context();
        ctx.saving = true;
        ctx.save_gen = 4;
        let token = ctx.issue_save_cancel_token();
        assert!(!token.load(Ordering::Acquire));

        ctx.reset_active_operations();
        assert!(token.load(Ordering::Acquire));
        assert!(ctx.save_cancel.is_none());
        assert!(!ctx.saving);
        assert_eq!(ctx.save_gen, 5);
        assert!(ctx.pending_save_result.is_none());
    }

    #[test]
    fn transactional_save_canceled_before_transcription_skips_draft_and_side_effects() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-cancel-pre-tx-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let snaps = vec![b"png-bytes".to_vec()];
        let cancel = Arc::new(AtomicBool::new(true));

        let outcome = execute_transactional_save(
            &dir,
            "should not stage".to_string(),
            &snaps,
            None,
            || cancel.load(Ordering::Acquire),
            Some(|_: &Path| -> Result<String, (String, Option<PathBuf>)> {
                panic!("transcribe_step must not run when canceled before transcription")
            }),
            |_, _, _| panic!("save_step must not run when canceled before transcription"),
        );

        assert_eq!(outcome, SaveWorkerOutcome::Canceled);
        assert!(
            !has_staged_draft(&dir),
            "canceled save must not write qc-pending-draft.json"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn transactional_save_canceled_during_and_after_transcription_deletes_wav_and_skips_save() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-cancel-tx-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let snaps = vec![b"png-bytes".to_vec()];

        // Case 1: Canceled inside on_wav_staged before transcription starts.
        let cancel_on_stage = Arc::new(AtomicBool::new(false));
        let created_wav = Arc::new(Mutex::new(None::<PathBuf>));
        let mic1 = MicCaptureState {
            stop: Arc::new(AtomicBool::new(false)),
            samples: Arc::new(Mutex::new(vec![0.1f32; 1600])),
            rate: Arc::new(Mutex::new(16_000)),
            channels: Arc::new(Mutex::new(1)),
            join: None,
        };
        let cancel_c1 = Arc::clone(&cancel_on_stage);
        let cancel_c1_exec = Arc::clone(&cancel_on_stage);
        let created_wav_c1 = Arc::clone(&created_wav);
        let snaps_c1 = snaps.clone();
        let outcome1 = execute_transactional_save(
            &dir,
            "voice note".to_string(),
            &snaps,
            None,
            || cancel_c1_exec.load(Ordering::Acquire),
            Some(move |data_dir: &Path| {
                stop_mic_and_transcribe_with_wav_using_cancellable(
                    data_dir,
                    mic1,
                    || cancel_c1.load(Ordering::Acquire),
                    |wav_path| {
                        *created_wav_c1.lock().unwrap() = Some(wav_path.to_path_buf());
                        // Simulate user pressing Cancel right before staging completes.
                        cancel_c1.store(true, Ordering::Release);
                        let _ = stage_pending_draft_if_active(
                            data_dir,
                            "voice note",
                            &snaps_c1,
                            Some(wav_path),
                            || !cancel_c1.load(Ordering::Acquire),
                        );
                    },
                    |_, _| panic!("transcribe_wav must not run when canceled during WAV staging"),
                )
            }),
            |_, _, _| panic!("save_step must not run when canceled during WAV staging"),
        );
        assert_eq!(outcome1, SaveWorkerOutcome::Canceled);
        let wav1 = created_wav
            .lock()
            .unwrap()
            .clone()
            .expect("stop_mic_to_wav created temp wav");
        assert!(
            !wav1.exists(),
            "temporary WAV must be deleted when canceled during WAV staging"
        );
        clear_staged_draft(&dir);

        // Case 2: Canceled while transcription is running and returns Ok.
        let cancel_during_ok = Arc::new(AtomicBool::new(false));
        let wav_during_ok = Arc::new(Mutex::new(None::<PathBuf>));
        let mic2 = MicCaptureState {
            stop: Arc::new(AtomicBool::new(false)),
            samples: Arc::new(Mutex::new(vec![0.2f32; 1600])),
            rate: Arc::new(Mutex::new(16_000)),
            channels: Arc::new(Mutex::new(1)),
            join: None,
        };
        let cancel_c2 = Arc::clone(&cancel_during_ok);
        let cancel_c2_exec = Arc::clone(&cancel_during_ok);
        let wav_c2 = Arc::clone(&wav_during_ok);
        let outcome2 = execute_transactional_save(
            &dir,
            "voice note".to_string(),
            &snaps,
            None,
            || cancel_c2_exec.load(Ordering::Acquire),
            Some(move |data_dir: &Path| {
                stop_mic_and_transcribe_with_wav_using_cancellable(
                    data_dir,
                    mic2,
                    || cancel_c2.load(Ordering::Acquire),
                    |wav_path| {
                        *wav_c2.lock().unwrap() = Some(wav_path.to_path_buf());
                    },
                    |_, _| {
                        // Simulate user canceling while STT request is in flight.
                        cancel_c2.store(true, Ordering::Release);
                        clear_staged_draft(data_dir);
                        Ok("late transcript".to_string())
                    },
                )
            }),
            |_, _, _| panic!("save_step must not run when canceled during transcription"),
        );
        assert_eq!(outcome2, SaveWorkerOutcome::Canceled);
        let wav2 = wav_during_ok
            .lock()
            .unwrap()
            .clone()
            .expect("stop_mic_to_wav created temp wav");
        assert!(
            !wav2.exists(),
            "temporary WAV must be deleted when canceled during transcription"
        );
        assert!(
            !has_staged_draft(&dir),
            "post-transcription staging must be skipped after cancel"
        );

        // Case 3: Canceled while transcription is running and returns Err.
        let cancel_during_err = Arc::new(AtomicBool::new(false));
        let wav_during_err = Arc::new(Mutex::new(None::<PathBuf>));
        let mic3 = MicCaptureState {
            stop: Arc::new(AtomicBool::new(false)),
            samples: Arc::new(Mutex::new(vec![0.3f32; 1600])),
            rate: Arc::new(Mutex::new(16_000)),
            channels: Arc::new(Mutex::new(1)),
            join: None,
        };
        let cancel_c3 = Arc::clone(&cancel_during_err);
        let cancel_c3_exec = Arc::clone(&cancel_during_err);
        let wav_c3 = Arc::clone(&wav_during_err);
        let outcome3 = execute_transactional_save(
            &dir,
            "voice note".to_string(),
            &snaps,
            None,
            || cancel_c3_exec.load(Ordering::Acquire),
            Some(move |data_dir: &Path| {
                stop_mic_and_transcribe_with_wav_using_cancellable(
                    data_dir,
                    mic3,
                    || cancel_c3.load(Ordering::Acquire),
                    |wav_path| {
                        *wav_c3.lock().unwrap() = Some(wav_path.to_path_buf());
                    },
                    |_, _| {
                        cancel_c3.store(true, Ordering::Release);
                        clear_staged_draft(data_dir);
                        Err("network timeout".to_string())
                    },
                )
            }),
            |_, _, _| panic!("save_step must not run when canceled during failed transcription"),
        );
        assert_eq!(outcome3, SaveWorkerOutcome::Canceled);
        let wav3 = wav_during_err
            .lock()
            .unwrap()
            .clone()
            .expect("stop_mic_to_wav created temp wav");
        assert!(
            !wav3.exists(),
            "temporary WAV must be deleted when canceled during failed transcription"
        );
        assert!(
            !has_staged_draft(&dir),
            "failed transcription must not re-stage draft after cancel"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn submit_quick_capture_canceled_during_snapshots_and_before_append_cleans_up_pngs_and_skips_events(
    ) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-cancel-snaps-{nanos}"));
        let scrap_dir = dir.join("scraps");
        std::fs::create_dir_all(&scrap_dir).unwrap();
        let cfg = json!({
            "scrapDir": scrap_dir.to_string_lossy(),
            "llm": {
                "provider": "openai",
                "apiKey": "sk-test-unused",
                "model": "gpt-4o-mini"
            }
        });
        std::fs::write(
            dir.join("config.json"),
            serde_json::to_vec_pretty(&cfg).unwrap(),
        )
        .unwrap();

        let (tx, rx) = mpsc::channel::<RpcEvent>();
        let sender: EventSender = Arc::new(move |evt| {
            let _ = tx.send(evt);
        });
        let png1 = b"\x89PNG\r\n\x1a\nfirst-snapshot".to_vec();
        let png2 = b"\x89PNG\r\n\x1a\nsecond-snapshot".to_vec();

        // Case 1: Cancel after snapshot 0 is saved, before snapshot 1 is saved.
        // Call 1 = entry, Call 2 = before snap 0, Call 3 = before snap 1 -> true.
        let checks1 = AtomicUsize::new(0);
        let res1 = submit_quick_capture_with_snapshots_cancellable(
            &dir,
            "cancel mid snapshots",
            &[png1.clone(), png2],
            Some(&sender),
            || checks1.fetch_add(1, Ordering::AcqRel) >= 2,
        )
        .unwrap();
        assert_eq!(res1, SubmitCaptureOutcome::Canceled);
        let assets_dir = scrap_dir.join("assets");
        let remaining_pngs_1: Vec<_> = std::fs::read_dir(&assets_dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|ext| ext == "png"))
            .collect();
        assert!(
            remaining_pngs_1.is_empty(),
            "partial PNG saved before cancel must be deleted"
        );
        let scrap_files_1: Vec<_> = std::fs::read_dir(&scrap_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|ext| ext == "md"))
            .collect();
        assert!(
            scrap_files_1.is_empty(),
            "no daily scrap file may be written when canceled during snapshots"
        );
        assert!(
            rx.try_recv().is_err(),
            "no host:openFile event may be emitted when canceled"
        );

        // Case 2: Cancel after snapshot 0 is saved, immediately before ScrapStore::append_entry.
        // Call 1 = entry, Call 2 = before snap 0, Call 3 = before append_entry -> true.
        let checks2 = AtomicUsize::new(0);
        let res2 = submit_quick_capture_with_snapshots_cancellable(
            &dir,
            "cancel before append",
            &[png1],
            Some(&sender),
            || checks2.fetch_add(1, Ordering::AcqRel) >= 2,
        )
        .unwrap();
        assert_eq!(res2, SubmitCaptureOutcome::Canceled);
        let remaining_pngs_2: Vec<_> = std::fs::read_dir(&assets_dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|ext| ext == "png"))
            .collect();
        assert!(
            remaining_pngs_2.is_empty(),
            "saved PNG must be deleted when canceled immediately before append_entry"
        );
        let scrap_files_2: Vec<_> = std::fs::read_dir(&scrap_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|ext| ext == "md"))
            .collect();
        assert!(
            scrap_files_2.is_empty(),
            "no daily scrap file may be written when canceled before append_entry"
        );
        assert!(
            rx.try_recv().is_err(),
            "no host:openFile event may be emitted when canceled before append_entry"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn canceled_save_worker_draining_during_reopen_never_corrupts_new_session_draft() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-qc-cancel-reopen-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();

        let mut ctx = dummy_quick_capture_context();
        ctx.saving = true;
        ctx.save_gen = 1;
        let old_cancel = ctx.issue_save_cancel_token();
        let old_snaps = vec![b"stale-png".to_vec()];
        let new_snaps = vec![b"fresh-png".to_vec()];

        // Session 1 cancels (hide_quick_capture_popup -> reset_active_operations + clear_staged_draft).
        ctx.reset_active_operations();
        clear_staged_draft(&dir);
        assert!(old_cancel.load(Ordering::Acquire));

        // Session 2 reopens immediately and stages a new draft.
        stage_pending_draft(&dir, "fresh reopened note", &new_snaps, None).unwrap();

        // Draining Session 1 worker tries to stage, run transactional save, and clear under DRAFT_IO_LOCK.
        let staged =
            stage_pending_draft_if_active(&dir, "stale canceled note", &old_snaps, None, || {
                !old_cancel.load(Ordering::Acquire)
            })
            .unwrap();
        assert!(!staged, "stale worker must not overwrite reopened draft");

        let cleared = clear_staged_draft_if_active(&dir, || !old_cancel.load(Ordering::Acquire));
        assert!(!cleared, "stale worker must not clear reopened draft");

        let outcome = execute_transactional_save(
            &dir,
            "stale canceled note".to_string(),
            &old_snaps,
            None,
            || old_cancel.load(Ordering::Acquire),
            None::<fn(&Path) -> Result<String, (String, Option<PathBuf>)>>,
            |_, _, _| panic!("stale worker must not invoke save_step"),
        );
        assert_eq!(outcome, SaveWorkerOutcome::Canceled);

        // Session 2's staged draft must remain intact.
        let restored = load_staged_draft(&dir)
            .unwrap()
            .expect("new session draft must survive draining canceled worker");
        assert_eq!(restored.text, "fresh reopened note");
        assert_eq!(restored.snapshots, new_snaps);
        assert_eq!(restored.wav_path, None);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn quick_capture_layout_scales_margins_hint_buttons_and_fonts_across_dpis() {
        assert_eq!(
            QuickCaptureLayout::for_dpi(0),
            QuickCaptureLayout::for_dpi(96),
            "0 DPI must fall back to 96 DPI"
        );

        let cases = [
            (
                0_u32, 96_u32, 640, 240, 24, 38, 8, 12, -16, -13, -16, 16, 12, 2,
            ),
            (96, 96, 640, 240, 24, 38, 8, 12, -16, -13, -16, 16, 12, 2),
            (144, 144, 960, 360, 36, 57, 12, 18, -24, -20, -24, 24, 18, 3),
            (
                192, 192, 1280, 480, 48, 76, 16, 24, -32, -26, -32, 32, 24, 4,
            ),
        ];

        for (
            input_dpi,
            expected_dpi,
            win_w,
            win_h,
            margin_x,
            btn_size,
            btn_gap,
            hint_gap,
            font_h,
            hint_font_h,
            icon_font_h,
            win_radius,
            btn_radius,
            focus_w,
        ) in cases
        {
            let layout = QuickCaptureLayout::for_dpi(input_dpi);
            assert_eq!(layout.dpi, expected_dpi);
            assert_eq!(layout.window_width, win_w);
            assert_eq!(layout.window_height, win_h);
            assert_eq!(layout.margin_x, margin_x);
            assert_eq!(layout.btn_size, btn_size);
            assert_eq!(layout.btn_gap, btn_gap);
            assert_eq!(layout.hint_gap, hint_gap);
            assert_eq!(layout.font_height, font_h);
            assert_eq!(layout.hint_font_height, hint_font_h);
            assert_eq!(layout.icon_font_height, icon_font_h);
            assert_eq!(layout.window_corner_radius, win_radius);
            assert_eq!(layout.btn_corner_radius, btn_radius);
            assert_eq!(layout.focus_ring_width, focus_w);

            // Unified 24 DIP left/right margins across edit box, hint, and right button edge.
            assert_eq!(layout.edit_x, margin_x);
            assert_eq!(layout.edit_x + layout.edit_w, win_w - margin_x);
            assert_eq!(layout.btn_save_x + layout.btn_size, win_w - margin_x);

            // Buttons are non-overlapping and separated by btn_gap.
            let xs = [
                layout.btn_retry_audio_x,
                layout.btn_discard_audio_x,
                layout.btn_capture_x,
                layout.btn_mic_x,
                layout.btn_cancel_x,
                layout.btn_save_x,
            ];
            for pair in xs.windows(2) {
                assert_eq!(pair[1] - (pair[0] + layout.btn_size), btn_gap);
            }

            // Hint aligns vertically with the button row and stops 12 DIP before leftmost visible button.
            let hint_default = layout.hint_rect(false);
            assert_eq!(hint_default.left, margin_x);
            assert_eq!(hint_default.top, layout.btn_y);
            assert_eq!(hint_default.bottom, layout.btn_y + layout.btn_size);
            assert_eq!(layout.btn_capture_x - hint_default.right, hint_gap);
            assert!(hint_default.right > hint_default.left);

            let hint_audio = layout.hint_rect(true);
            assert_eq!(hint_audio.left, margin_x);
            assert_eq!(hint_audio.top, layout.btn_y);
            assert_eq!(hint_audio.bottom, layout.btn_y + layout.btn_size);
            assert_eq!(layout.btn_retry_audio_x - hint_audio.right, hint_gap);
            assert!(hint_audio.right > hint_audio.left);
        }
    }

    #[test]
    fn focus_ring_colors_remain_high_contrast_in_dark_and_light_themes() {
        let dark = load_qc_theme(Path::new(""));
        assert!(dark.is_dark);

        let (outer_btn, inner_btn) = focus_ring_colors(&dark, dark.btn, false);
        assert_eq!(outer_btn, 0x00FF_FFFF);
        assert_eq!(inner_btn, None);

        let (outer_save, _) = focus_ring_colors(&dark, dark.btn_save, true);
        assert_eq!(outer_save, 0x00FF_FFFF);

        let (outer_rec, _) = focus_ring_colors(&dark, dark.btn_rec, true);
        assert_eq!(outer_rec, 0x00FF_FFFF);

        let mut light = dark;
        light.is_dark = false;
        light.bg = 0x00EF_F5F7;
        light.btn = 0x00E0_E9EC;

        let (light_outer_btn, light_inner_btn) = focus_ring_colors(&light, light.btn, false);
        assert_eq!(light_outer_btn, 0x0016_1815);
        assert_eq!(light_inner_btn, None);

        // Dark accent fills on light theme get a contrasting white inner ring.
        let (light_outer_save, light_inner_save) = focus_ring_colors(&light, light.btn_save, true);
        assert_eq!(light_outer_save, 0x0016_1815);
        assert_eq!(light_inner_save, Some(0x00FF_FFFF));

        let (light_outer_rec, light_inner_rec) = focus_ring_colors(&light, light.btn_rec, true);
        assert_eq!(light_outer_rec, 0x0016_1815);
        assert_eq!(light_inner_rec, Some(0x00FF_FFFF));
    }

    #[test]
    fn compute_quick_capture_origin_centers_and_clamps_within_monitor_work_area() {
        // Primary monitor with bottom taskbar (1920x1040 work area).
        let primary = RECT {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1040,
        };
        assert_eq!(compute_quick_capture_origin(primary, 640, 240), (640, 200));

        // Secondary monitor to the left with negative X coordinates and top taskbar.
        let left_monitor = RECT {
            left: -1920,
            top: 48,
            right: 0,
            bottom: 1080,
        };
        let (lx, ly) = compute_quick_capture_origin(left_monitor, 640, 240);
        assert_eq!((lx, ly), (-1280, 246));
        assert!(lx >= left_monitor.left && lx + 640 <= left_monitor.right);
        assert!(ly >= left_monitor.top && ly + 240 <= left_monitor.bottom);

        // Secondary monitor to the right at 150% DPI (960x360 popup).
        let right_monitor = RECT {
            left: 1920,
            top: 0,
            right: 4480,
            bottom: 1400,
        };
        let (rx, ry) = compute_quick_capture_origin(right_monitor, 960, 360);
        assert_eq!((rx, ry), (2720, 260));
        assert!(rx >= right_monitor.left && rx + 960 <= right_monitor.right);
        assert!(ry >= right_monitor.top && ry + 360 <= right_monitor.bottom);

        // Very small monitor work area clamps cleanly to top-left of rcWork.
        let tiny = RECT {
            left: 100,
            top: 50,
            right: 500,
            bottom: 200,
        };
        assert_eq!(compute_quick_capture_origin(tiny, 640, 240), (100, 50));
    }

    #[test]
    fn replace_theme_state_updates_brushes_and_frees_old_handles_without_leaks() {
        let mut dark = load_qc_theme(Path::new(""));
        let mut light = dark;
        light.is_dark = false;
        light.bg = 0x00EF_F5F7;
        light.field = 0x00FF_FFFF;

        let mut light_accent = light;
        light_accent.btn_save = 0x00B0_6900;

        let mut next_handle: isize = 100;
        let mut live_handles: Vec<isize> = vec![1, 2];
        let mut bg_brush: isize = 1;
        let mut field_brush: isize = 2;

        // Same theme is a no-op (no brush allocations or deletions).
        let unchanged_theme = dark;
        let changed = replace_theme_state(
            &mut dark,
            &mut bg_brush,
            &mut field_brush,
            unchanged_theme,
            |_| {
                panic!("create_brush should not be called when theme is unchanged");
            },
            |_| {
                panic!("delete_brush should not be called when theme is unchanged");
            },
        );
        assert!(!changed);
        assert_eq!((bg_brush, field_brush), (1, 2));

        // Repeated theme changes create new brushes and delete every replaced handle.
        for next_theme in [light, light_accent, load_qc_theme(Path::new("")), light] {
            let mut created = Vec::new();
            let mut deleted = Vec::new();
            let changed = replace_theme_state(
                &mut dark,
                &mut bg_brush,
                &mut field_brush,
                next_theme,
                |_| {
                    next_handle += 1;
                    created.push(next_handle);
                    next_handle
                },
                |old| {
                    deleted.push(old);
                },
            );
            assert!(changed);
            assert_eq!(dark, next_theme);
            live_handles.extend(created);
            for old in deleted {
                let pos = live_handles
                    .iter()
                    .position(|&h| h == old)
                    .expect("deleted handle must be live");
                live_handles.remove(pos);
            }
            assert_eq!(live_handles.len(), 2);
            assert!(live_handles.contains(&bg_brush));
            assert!(live_handles.contains(&field_brush));
        }
    }

    #[test]
    fn dismiss_dialog_strings_and_button_mapping_cover_en_ja_and_safe_fallback() {
        let en = dismiss_dialog_strings(UiLocale::En);
        assert_eq!(en.title, "Quick Capture");
        assert_eq!(en.keep_draft_button, "Keep draft");
        assert_eq!(en.discard_button, "Discard");
        assert_eq!(en.cancel_button, "Cancel");
        assert!(!en.main_instruction.is_empty());
        assert!(!en.content.is_empty());

        let ja = dismiss_dialog_strings(UiLocale::Ja);
        assert_eq!(ja.title, "クイックキャプチャ");
        assert_eq!(ja.keep_draft_button, "下書きを保持");
        assert_eq!(ja.discard_button, "破棄");
        assert_eq!(ja.cancel_button, "キャンセル");
        assert!(!ja.main_instruction.is_empty());
        assert!(!ja.content.is_empty());

        // TaskDialogIndirect custom button IDs map explicitly, with Cancel/unknown staying open.
        assert_eq!(
            map_task_dialog_dismiss_button(ID_DISMISS_KEEP_DRAFT),
            DismissPromptChoice::KeepDraftAndClose
        );
        assert_eq!(
            map_task_dialog_dismiss_button(ID_DISMISS_DISCARD),
            DismissPromptChoice::DiscardAndClose
        );
        assert_eq!(
            map_task_dialog_dismiss_button(ID_DISMISS_CANCEL),
            DismissPromptChoice::StayOpen
        );
        assert_eq!(
            map_task_dialog_dismiss_button(0),
            DismissPromptChoice::StayOpen
        );
        assert_eq!(
            map_task_dialog_dismiss_button(9999),
            DismissPromptChoice::StayOpen
        );

        // Fallback MessageBoxW is inverted so Yes safely keeps the draft and No discards.
        assert_eq!(
            map_fallback_messagebox_dismiss_result(IDYES),
            DismissPromptChoice::KeepDraftAndClose
        );
        assert_eq!(
            map_fallback_messagebox_dismiss_result(IDNO),
            DismissPromptChoice::DiscardAndClose
        );
        assert_eq!(
            map_fallback_messagebox_dismiss_result(IDCANCEL),
            DismissPromptChoice::StayOpen
        );
        assert!(dismiss_confirm_prompt_text(UiLocale::En).contains("Yes: Keep draft"));
        assert!(dismiss_confirm_prompt_text(UiLocale::En).contains("No: Discard draft"));
        assert!(dismiss_confirm_prompt_text(UiLocale::Ja).contains("はい: 下書きを保持"));
        assert!(dismiss_confirm_prompt_text(UiLocale::Ja).contains("いいえ: 下書きを破棄"));
    }

    #[test]
    fn screenshot_chip_layout_scales_within_hint_rect_across_dpis() {
        let mut prev_chip_w = 0;
        let mut prev_remove_w = 0;
        for dpi in [96_u32, 144, 192] {
            let layout = QuickCaptureLayout::for_dpi(dpi);
            for has_pending_audio in [false, true] {
                let hint = layout.hint_rect(has_pending_audio);
                let chip = layout.screenshot_chip_layout(has_pending_audio);

                assert!(chip.chip_rect.left >= hint.left);
                assert!(chip.chip_rect.right <= hint.right);
                assert!(chip.chip_rect.top >= hint.top);
                assert!(chip.chip_rect.bottom <= hint.bottom);

                assert!(chip.thumb_rect.left >= chip.chip_rect.left);
                assert!(chip.thumb_rect.right > chip.thumb_rect.left);
                assert!(chip.thumb_rect.bottom > chip.thumb_rect.top);

                assert!(chip.label_rect.left >= chip.thumb_rect.right);
                assert!(chip.label_rect.right > chip.label_rect.left);

                assert!(chip.remove_btn_rect.left >= chip.label_rect.right);
                assert!(chip.remove_btn_rect.right <= chip.chip_rect.right);
                assert!(chip.remove_btn_rect.right > chip.remove_btn_rect.left);
                assert!(chip.remove_btn_rect.bottom > chip.remove_btn_rect.top);

                assert!(chip.remaining_hint_rect.left >= chip.chip_rect.right);
                assert!(chip.remaining_hint_rect.right <= hint.right);
            }
            let chip_default = layout.screenshot_chip_layout(false);
            let chip_w = chip_default.chip_rect.right - chip_default.chip_rect.left;
            let remove_w = chip_default.remove_btn_rect.right - chip_default.remove_btn_rect.left;
            assert!(chip_w > prev_chip_w);
            assert!(remove_w > prev_remove_w);
            prev_chip_w = chip_w;
            prev_remove_w = remove_w;
        }
    }

    fn encode_test_png(width: u32, height: u32, color: png::ColorType, data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut out, width, height);
            encoder.set_color(color);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().expect("png header");
            writer.write_image_data(data).expect("png data");
        }
        out
    }

    #[test]
    fn decode_png_thumbnail_bgra_downscales_and_handles_formats() {
        assert_eq!(compute_thumbnail_dimensions(0, 100, 34, 22), None);
        assert_eq!(
            compute_thumbnail_dimensions(160, 80, 34, 22),
            Some((34, 17))
        );
        assert_eq!(compute_thumbnail_dimensions(40, 120, 34, 22), Some((7, 22)));
        assert_eq!(compute_thumbnail_dimensions(12, 10, 34, 22), Some((12, 10)));

        // Landscape RGBA image (160x80 solid red #FF2040 -> BGRA [0x40, 0x20, 0xFF, 0xFF]).
        let rgba_pixels = [0xFF, 0x20, 0x40, 0xFF].repeat(160 * 80);
        let rgba_png = encode_test_png(160, 80, png::ColorType::Rgba, &rgba_pixels);
        let thumb = decode_png_thumbnail_bgra(&rgba_png, 34, 22, 0x0010_1010)
            .expect("decode landscape rgba");
        assert_eq!((thumb.width, thumb.height), (34, 17));
        assert_eq!(thumb.pixels.len(), 34 * 17 * 4);
        assert_eq!(&thumb.pixels[0..4], &[0x40, 0x20, 0xFF, 0xFF]);

        // Portrait RGB image (40x120 solid green #10C030).
        let rgb_pixels = [0x10, 0xC0, 0x30].repeat(40 * 120);
        let rgb_png = encode_test_png(40, 120, png::ColorType::Rgb, &rgb_pixels);
        let thumb_rgb =
            decode_png_thumbnail_bgra(&rgb_png, 34, 22, 0).expect("decode portrait rgb");
        assert_eq!((thumb_rgb.width, thumb_rgb.height), (7, 22));
        assert_eq!(&thumb_rgb.pixels[0..4], &[0x30, 0xC0, 0x10, 0xFF]);

        // Grayscale small image (8x6) stays unscaled.
        let gray_pixels = [0x80].repeat(8 * 6);
        let gray_png = encode_test_png(8, 6, png::ColorType::Grayscale, &gray_pixels);
        let thumb_gray = decode_png_thumbnail_bgra(&gray_png, 34, 22, 0).expect("decode grayscale");
        assert_eq!((thumb_gray.width, thumb_gray.height), (8, 6));
        assert_eq!(&thumb_gray.pixels[0..4], &[0x80, 0x80, 0x80, 0xFF]);

        // Transparent pixel composites cleanly against bg_bgr (R=0x20, G=0x40, B=0x60).
        let trans_pixels = [0x00, 0x00, 0x00, 0x00].repeat(4 * 4);
        let trans_png = encode_test_png(4, 4, png::ColorType::Rgba, &trans_pixels);
        let thumb_trans =
            decode_png_thumbnail_bgra(&trans_png, 34, 22, 0x0060_4020).expect("decode transparent");
        assert_eq!(&thumb_trans.pixels[0..4], &[0x60, 0x40, 0x20, 0xFF]);

        // Corrupted/empty input returns None.
        assert_eq!(decode_png_thumbnail_bgra(b"not-a-png", 34, 22, 0), None);
        assert_eq!(decode_png_thumbnail_bgra(&[], 34, 22, 0), None);
    }

    #[test]
    fn replace_cached_thumbnail_returns_replaced_handles_without_leaks() {
        let mut slot: Option<CachedScreenshotThumbnail> = None;
        let t1 = CachedScreenshotThumbnail {
            hbitmap: 101,
            width: 32,
            height: 20,
        };
        let t2 = CachedScreenshotThumbnail {
            hbitmap: 202,
            width: 30,
            height: 22,
        };

        assert_eq!(replace_cached_thumbnail(&mut slot, Some(t1)), None);
        assert_eq!(slot, Some(t1));
        assert_eq!(replace_cached_thumbnail(&mut slot, Some(t1)), None);
        assert_eq!(replace_cached_thumbnail(&mut slot, Some(t2)), Some(101));
        assert_eq!(slot, Some(t2));
        assert_eq!(replace_cached_thumbnail(&mut slot, None), Some(202));
        assert_eq!(slot, None);
        assert_eq!(replace_cached_thumbnail(&mut slot, None), None);
    }

    #[test]
    fn remove_latest_snapshot_and_sync_draft_preserves_text_and_audio_and_clears_when_empty() {
        let dir = std::env::temp_dir().join(format!(
            "syki-qc-remove-snap-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();

        let wav = dir.join("staged-audio.wav");
        std::fs::write(&wav, b"RIFF-test-wav").unwrap();
        let snap1 = b"png-1".to_vec();
        let snap2 = b"png-2".to_vec();
        let mut snapshots = vec![snap1.clone(), snap2.clone()];

        // Removing latest snapshot preserves earlier snapshot, editor text, and staged WAV.
        assert!(remove_latest_snapshot_and_sync_draft(
            &dir,
            "keep my note",
            &mut snapshots,
            Some(&wav),
        ));
        assert_eq!(snapshots, vec![snap1.clone()]);
        let restored = load_staged_draft(&dir)
            .unwrap()
            .expect("draft with remaining text, snapshot, and audio must stay staged");
        assert_eq!(restored.text, "keep my note");
        assert_eq!(restored.snapshots, vec![snap1]);
        assert_eq!(restored.wav_path, Some(wav.clone()));
        assert!(wav.is_file());

        // Removing last snapshot when no text or audio remain clears the staged draft.
        assert!(remove_latest_snapshot_and_sync_draft(
            &dir,
            "   ",
            &mut snapshots,
            None,
        ));
        assert!(snapshots.is_empty());
        assert!(!has_staged_draft(&dir));
        assert_eq!(load_staged_draft(&dir).unwrap(), None);

        // Removing when already empty is a no-op returning false.
        assert!(!remove_latest_snapshot_and_sync_draft(
            &dir,
            "",
            &mut snapshots,
            None,
        ));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn remove_screenshot_button_has_localized_labels_and_tooltips() {
        for locale in [UiLocale::En, UiLocale::Ja] {
            let label = unsafe {
                quick_capture_button_label_w(ID_BTN_REMOVE_SCREENSHOT, locale)
                    .to_string()
                    .unwrap()
            };
            let tip = unsafe {
                quick_capture_button_tooltip_w(ID_BTN_REMOVE_SCREENSHOT, locale)
                    .to_string()
                    .unwrap()
            };
            assert!(!label.is_empty());
            assert!(!tip.is_empty());
        }
    }
}
