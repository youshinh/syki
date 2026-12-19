//! Native Win32 Japanese IME mode switching (`imm32`) and romaji retype (#05).

use std::time::Duration;

use serde_json::json;
use syki_core::rpc::RpcEvent;
use windows::Win32::UI::Input::Ime::{
    ImmGetContext, ImmReleaseContext, ImmSetConversionStatus, ImmSetOpenStatus,
    IME_CMODE_FULLSHAPE, IME_CMODE_NATIVE, IME_CONVERSION_MODE, IME_SENTENCE_MODE,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    keybd_event, GetAsyncKeyState, MapVirtualKeyW, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP,
    MAPVK_VK_TO_VSC, VK_CONTROL, VK_MENU, VK_SHIFT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetGUIThreadInfo, GetWindowThreadProcessId, GUITHREADINFO,
};

use crate::rpc_dispatch::EventSender;

const VK_IME_ON: u8 = 0x16;
const VK_IME_OFF: u8 = 0x1A;
const IME_RETYPE_MAX_KEYS: usize = 32;
const ERR_NOT_FOREGROUND: &str = "the window is no longer in front";
const ERR_MODIFIER_HELD: &str = "modifier key held during retype";

/// Validates `romaji` (`1..=32` ASCII lowercase letters) and maps each to `VK_A..VK_Z`.
pub fn ime_retype_keys(romaji: &str) -> Option<Vec<u8>> {
    if romaji.is_empty() || romaji.len() > IME_RETYPE_MAX_KEYS {
        return None;
    }
    let mut keys = Vec::with_capacity(romaji.len());
    for b in romaji.bytes() {
        if !b.is_ascii_lowercase() {
            return None;
        }
        keys.push(b - b'a' + 0x41);
    }
    Some(keys)
}

fn apply_ime_mode_win32(enable_japanese: bool) {
    unsafe {
        let mut gui = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        let target = if GetGUIThreadInfo(0, &mut gui).is_ok() && !gui.hwndFocus.is_invalid() {
            gui.hwndFocus
        } else {
            GetForegroundWindow()
        };

        if !target.is_invalid() {
            let himc = ImmGetContext(target);
            if !himc.is_invalid() {
                if enable_japanese {
                    let _ = ImmSetOpenStatus(himc, true);
                    let _ = ImmSetConversionStatus(
                        himc,
                        IME_CONVERSION_MODE(IME_CMODE_NATIVE.0 | IME_CMODE_FULLSHAPE.0),
                        IME_SENTENCE_MODE(0),
                    );
                } else {
                    let _ = ImmSetOpenStatus(himc, false);
                }
                let _ = ImmReleaseContext(target, himc);
            }
        }

        let vk = if enable_japanese {
            VK_IME_ON
        } else {
            VK_IME_OFF
        };
        keybd_event(vk, 0, KEYBD_EVENT_FLAGS(0), 0);
        keybd_event(vk, 0, KEYEVENTF_KEYUP, 0);
    }
}

fn set_ime_mode_with<F, G>(enable_japanese: bool, has_foreground: F, apply_mode: G) -> bool
where
    F: FnOnce() -> bool,
    G: FnOnce(bool),
{
    if !has_foreground() {
        return false;
    }
    apply_mode(enable_japanese);
    true
}

/// Switches the OS IME state (`imm32` + `VK_IME_ON`/`VK_IME_OFF` key assist for WebView2).
/// Returns early without injecting keystrokes if another process owns the foreground window.
pub fn set_ime_mode(enable_japanese: bool) {
    set_ime_mode_with(enable_japanese, owns_foreground, apply_ime_mode_win32);
}

fn owns_foreground() -> bool {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_invalid() {
            return false;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        pid == std::process::id()
    }
}

fn any_modifier_held() -> bool {
    unsafe {
        const MODIFIERS: [i32; 3] = [VK_CONTROL.0 as i32, VK_MENU.0 as i32, VK_SHIFT.0 as i32];
        MODIFIERS
            .iter()
            .any(|&vk| (GetAsyncKeyState(vk) as u16 & 0x8000) != 0)
    }
}

fn send_key(vk: u8) {
    unsafe {
        let scan = MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) as u8;
        keybd_event(vk, scan, KEYBD_EVENT_FLAGS(0), 0);
        std::thread::sleep(Duration::from_millis(8));
        keybd_event(vk, scan, KEYEVENTF_KEYUP, 0);
        std::thread::sleep(Duration::from_millis(8));
    }
}

fn retype_with_ime_impl<F, M, S, W>(
    romaji: &str,
    mut has_foreground: F,
    mut modifier_held: M,
    mut send_vk: S,
    mut sleep: W,
) -> String
where
    F: FnMut() -> bool,
    M: FnMut() -> bool,
    S: FnMut(u8),
    W: FnMut(Duration),
{
    let Some(keys) = ime_retype_keys(romaji) else {
        return "only a-z can be retyped".to_string();
    };
    sleep(Duration::from_millis(70));
    if !has_foreground() {
        return ERR_NOT_FOREGROUND.to_string();
    }
    if modifier_held() {
        return ERR_MODIFIER_HELD.to_string();
    }
    send_vk(VK_IME_ON);
    sleep(Duration::from_millis(60));
    for vk in keys {
        if !has_foreground() {
            return ERR_NOT_FOREGROUND.to_string();
        }
        if modifier_held() {
            return ERR_MODIFIER_HELD.to_string();
        }
        send_vk(vk);
    }
    String::new()
}

/// Spawns a background thread to retype `romaji` into the active IME composition and emits `ime:retype`.
pub fn retype_with_ime_async(
    req_id: String,
    romaji: String,
    sender: Option<EventSender>,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
) {
    std::thread::spawn(move || {
        let _task_guard = task_guard;
        let err_msg = retype_with_ime_impl(
            &romaji,
            owns_foreground,
            any_modifier_held,
            send_key,
            std::thread::sleep,
        );

        if let Some(tx) = sender {
            tx(RpcEvent {
                topic: "ime:retype".to_string(),
                payload: json!({ "reqId": req_id, "error": err_msg }),
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ime_retype_keys_accepts_lowercase_ascii_and_rejects_others() {
        assert_eq!(ime_retype_keys("iro"), Some(vec![0x49, 0x52, 0x4F]));
        assert_eq!(ime_retype_keys(""), None);
        assert_eq!(ime_retype_keys("iro-ha"), None);
        assert_eq!(ime_retype_keys("Iro"), None);
        assert_eq!(ime_retype_keys(&"a".repeat(33)), None);
    }

    #[test]
    fn set_ime_mode_skips_when_not_foreground() {
        let mut applied = Vec::new();
        let ran = set_ime_mode_with(true, || false, |jp| applied.push(jp));
        assert!(!ran);
        assert!(applied.is_empty());

        let ran_fg = set_ime_mode_with(true, || true, |jp| applied.push(jp));
        assert!(ran_fg);
        assert_eq!(applied, vec![true]);
    }

    #[test]
    fn retype_aborts_immediately_on_foreground_loss_mid_loop() {
        let mut fg_checks = 0usize;
        let mut sent = Vec::new();
        let err = retype_with_ime_impl(
            "iro",
            || {
                fg_checks += 1;
                // Allow initial check (1) and first key check (2), lose foreground on second key (3).
                fg_checks <= 2
            },
            || false,
            |vk| sent.push(vk),
            |_| {},
        );
        assert_eq!(err, ERR_NOT_FOREGROUND);
        assert_eq!(sent, vec![VK_IME_ON, 0x49]);
    }

    #[test]
    fn retype_aborts_immediately_when_modifier_held() {
        let mut sent = Vec::new();
        let err_before = retype_with_ime_impl("iro", || true, || true, |vk| sent.push(vk), |_| {});
        assert_eq!(err_before, ERR_MODIFIER_HELD);
        assert!(sent.is_empty());

        let mut mod_checks = 0usize;
        let err_mid = retype_with_ime_impl(
            "iro",
            || true,
            || {
                mod_checks += 1;
                // Clear before VK_IME_ON (1) and first key (2), held on second key (3).
                mod_checks >= 3
            },
            |vk| sent.push(vk),
            |_| {},
        );
        assert_eq!(err_mid, ERR_MODIFIER_HELD);
        assert_eq!(sent, vec![VK_IME_ON, 0x49]);
    }

    #[test]
    fn retype_sends_all_keys_when_foreground_and_no_modifiers() {
        let mut sent = Vec::new();
        let err = retype_with_ime_impl("iro", || true, || false, |vk| sent.push(vk), |_| {});
        assert!(err.is_empty());
        assert_eq!(sent, vec![VK_IME_ON, 0x49, 0x52, 0x4F]);
    }
}
