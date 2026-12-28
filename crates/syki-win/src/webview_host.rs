//! Virtual-origin WebView2 host and single `PostWebMessageAsJson` dispatcher (#01).
//!
//! Serves `frontend/` strictly from in-memory `include_bytes!` assets under
//! `https://app.syki.local/` and routes dynamic endpoints such as
//! `/api/print/preview.pdf` through an optional `DynamicRouteHandler`.

use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};

use syki_core::rpc::{RpcEvent, RpcRequest, RpcResponse};
use syki_core::shutdown::{CloseDecision, CloseHandshake, CLOSE_HANDSHAKE_TIMEOUT_MS};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    CreateCoreWebView2EnvironmentWithOptions, ICoreWebView2, ICoreWebView2Controller,
    ICoreWebView2Controller2, ICoreWebView2Deferral, ICoreWebView2Environment,
    ICoreWebView2EnvironmentOptions, ICoreWebView2File, ICoreWebView2Settings3,
    ICoreWebView2WebMessageReceivedEventArgs, ICoreWebView2WebMessageReceivedEventArgs2,
    ICoreWebView2WebResourceRequestedEventArgs, ICoreWebView2_19, ICoreWebView2_3,
    COREWEBVIEW2_COLOR, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL, COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC,
    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
};
use webview2_com::{
    CallDevToolsProtocolMethodCompletedHandler, CoTaskMemPWSTR,
    CreateCoreWebView2ControllerCompletedHandler, CreateCoreWebView2EnvironmentCompletedHandler,
    NavigationStartingEventHandler, NewWindowRequestedEventHandler, TrySuspendCompletedHandler,
    WebMessageReceivedEventHandler, WebResourceRequestedEventHandler,
};
use windows::core::{w, Interface, PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    CloseHandle, COLORREF, E_POINTER, HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM,
};
use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, CreateFontW, CreateSolidBrush,
    DeleteDC, DeleteObject, DrawTextW, EndPaint, FillRect, InvalidateRect, SelectObject, SetBkMode,
    SetTextColor, UpdateWindow, CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET,
    DEFAULT_PITCH, DRAW_TEXT_FORMAT, DT_CALCRECT, DT_END_ELLIPSIS, DT_LEFT, DT_NOPREFIX, DT_RIGHT,
    DT_SINGLELINE, DT_VCENTER, FF_MODERN, FF_SWISS, HDC, HGDIOBJ, OUT_DEFAULT_PRECIS, PAINTSTRUCT,
    SRCCOPY, TRANSPARENT,
};
use windows::Win32::System::Com::{CoInitializeEx, IStream, COINIT_APARTMENTTHREADED};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentThreadId, OpenEventW, SetEvent, EVENT_MODIFY_STATE,
};
use windows::Win32::UI::HiDpi::{
    GetDpiForWindow, SetProcessDpiAwareness, PROCESS_PER_MONITOR_DPI_AWARE,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetKeyState, SetActiveWindow, VK_CONTROL, VK_MENU, VK_SHIFT,
};
use windows::Win32::UI::Shell::SHCreateMemStream;
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, BringWindowToTop, CreateWindowExW, DefWindowProcW, DestroyWindow,
    DispatchMessageW, GetClientRect, GetForegroundWindow, GetMessageW, GetWindowLongPtrW,
    GetWindowThreadProcessId, IsIconic, IsWindowVisible, IsZoomed, KillTimer, PostMessageW,
    PostQuitMessage, RegisterClassW, SetForegroundWindow, SetTimer, SetWindowLongPtrW,
    SetWindowPos, ShowWindow, TranslateMessage, ASFW_ANY, CW_USEDEFAULT, GWLP_USERDATA,
    HWND_NOTOPMOST, HWND_TOPMOST, MSG, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SW_HIDE,
    SW_MAXIMIZE, SW_MINIMIZE, SW_RESTORE, SW_SHOW, WM_APP, WM_CHAR, WM_CLOSE, WM_DESTROY,
    WM_ERASEBKGND, WM_HOTKEY, WM_KEYDOWN, WM_LBUTTONDBLCLK, WM_LBUTTONUP, WM_PAINT, WM_RBUTTONUP,
    WM_SETFOCUS, WM_SIZE, WM_TIMER, WNDCLASSW, WS_EX_APPWINDOW, WS_OVERLAPPEDWINDOW,
};

use crate::assets_store::ResourceResponse;
use crate::host_lifecycle::{
    add_tray_icon, apply_hotkey, remove_tray_icon, show_tray_menu, trim_working_set_async,
    ActiveTaskGuard, CanvasHostState, CanvasState, HOTKEY_ID_MAIN, HOTKEY_ID_QUICKCAPTURE,
    TRAY_CMD_EXIT, TRAY_CMD_QUICK_CAPTURE, TRAY_CMD_SHOW, WM_TRAY_ICON,
};
use crate::rpc_dispatch::{classify_rpc_lane, EventSender, RpcLane};
use crate::ui_locale::UiLocale;

fn resolve_tray_menu_locale(data_dir: Option<&std::path::Path>) -> UiLocale {
    data_dir
        .map(UiLocale::load_from_data_dir)
        .unwrap_or(UiLocale::Ja)
}

const WM_APP_PUSH_EVENT: u32 = WM_APP + 1;
const WM_APP_ACTIVATE: u32 = WM_APP + 2;
const WM_APP_WINDOW_CMD: u32 = WM_APP + 3;
const WM_APP_DEVTOOLS_CALL: u32 = WM_APP + 4;
const WM_APP_ENSURE_ATTACHED: u32 = WM_APP + 5;
const WM_APP_RESOURCE_DONE: u32 = WM_APP + 6;
const WM_APP_PRELOAD_READY: u32 = WM_APP + 7;
const WM_APP_CLOSE_ACK: u32 = WM_APP + 8;
const WM_APP_CONTROLLER_READY: u32 = WM_APP + 9;
const WM_APP_POST_WAKE: u32 = WM_APP + 10;
const WM_APP_ENV_READY: u32 = WM_APP + 11;
const WM_APP_HIDE_ACK: u32 = WM_APP + 12;
const WM_APP_TRIM_ACK: u32 = WM_APP + 13;

const MAX_EVENTS_PER_PUMP_TICK: usize = 32;
const MAX_RESOURCES_PER_PUMP_TICK: usize = 32;

fn schedule_event_pump<F: FnOnce()>(event_pump_scheduled: &AtomicBool, post_wake: F) {
    if event_pump_scheduled
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
    {
        post_wake();
    }
}

fn enqueue_event_and_schedule<F: FnOnce()>(
    event_queue: &Mutex<VecDeque<String>>,
    event_pump_scheduled: &AtomicBool,
    events_accepted: &AtomicBool,
    json: String,
    post_wake: F,
) {
    if !events_accepted.load(Ordering::Acquire) {
        return;
    }
    {
        let mut q = event_queue.lock().unwrap_or_else(|e| e.into_inner());
        if !events_accepted.load(Ordering::Acquire) {
            return;
        }
        q.push_back(json);
    }
    schedule_event_pump(event_pump_scheduled, post_wake);
}

fn purge_detached_event_queue(
    event_queue: &Mutex<VecDeque<String>>,
    event_pump_scheduled: &AtomicBool,
    events_accepted: &AtomicBool,
) {
    let mut q = event_queue.lock().unwrap_or_else(|e| e.into_inner());
    events_accepted.store(false, Ordering::Release);
    q.clear();
    q.shrink_to_fit();
    event_pump_scheduled.store(false, Ordering::Release);
}

fn drain_event_queue_batch(
    event_queue: &Mutex<VecDeque<String>>,
    event_pump_scheduled: &AtomicBool,
    max_batch: usize,
) -> (Vec<String>, bool) {
    let mut q = event_queue.lock().unwrap_or_else(|e| e.into_inner());
    let take = q.len().min(max_batch);
    let batch: Vec<String> = q.drain(..take).collect();
    if q.is_empty() {
        event_pump_scheduled.store(false, Ordering::Release);
        (batch, false)
    } else {
        (batch, true)
    }
}

fn clear_pump_scheduled_while_detached(
    event_queue: &Mutex<VecDeque<String>>,
    event_pump_scheduled: &AtomicBool,
    preserve_events: bool,
) {
    let mut q = event_queue.lock().unwrap_or_else(|e| e.into_inner());
    if !preserve_events {
        q.clear();
        q.shrink_to_fit();
    }
    event_pump_scheduled.store(false, Ordering::Release);
}

fn reschedule_pump_if_nonempty<F: FnOnce()>(
    event_queue: &Mutex<VecDeque<String>>,
    event_pump_scheduled: &AtomicBool,
    post_wake: F,
) {
    let has_queued = !event_queue
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_empty();
    if has_queued {
        schedule_event_pump(event_pump_scheduled, post_wake);
    }
}

const TIMER_IDLE_DETACH: usize = 1;
const TIMER_DETACH_COMMIT: usize = 2;
const TIMER_PREWARM_QUICK_CAPTURE: usize = 3;
const PREWARM_QUICK_CAPTURE_DELAY_MS: u32 = 800;
const TIMER_CLOSE_COMMIT: usize = 4;
const TIMER_DETACH_TRIM: usize = 5;
const DETACH_TRIM_DELAY_MS: u32 = 250;
const TIMER_HIDE_SUSPEND: usize = 6;
const TIMER_PRE_SUSPEND_TRIM: usize = 7;

/// Callback invoked when `TIMER_DETACH_COMMIT` tears down WebView2 to evict in-process caches.
pub type DetachCallback = Arc<dyn Fn() + Send + Sync>;

const DEFAULT_CLOSE_COMMIT_MS: u32 = CLOSE_HANDSHAKE_TIMEOUT_MS as u32;
const MAX_CLOSE_COMMIT_MS: u32 = CLOSE_HANDSHAKE_TIMEOUT_MS as u32;
const DEFAULT_HIDE_COMMIT_MS: u32 = 1500;
const MAX_HIDE_COMMIT_MS: u32 = 1500;
const DEFAULT_PRE_SUSPEND_TRIM_MS: u32 = 200;
const MAX_PRE_SUSPEND_TRIM_MS: u32 = 250;

#[cfg(test)]
fn is_close_ack_message(raw_json: &str) -> bool {
    matches!(
        classify_inbound_web_message(raw_json),
        InboundWebMessage::CloseAck
    )
}

#[cfg(test)]
fn parse_hide_ack_token(raw_json: &str) -> Option<u64> {
    match classify_inbound_web_message(raw_json) {
        InboundWebMessage::HideAck { token } => Some(token),
        _ => None,
    }
}

#[cfg(test)]
fn is_trim_ack_message(raw_json: &str) -> bool {
    matches!(
        classify_inbound_web_message(raw_json),
        InboundWebMessage::TrimAck
    )
}

/// Outcome of requesting the pre-suspend memory trim handshake.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PreSuspendTrimDecision {
    /// Window is closing; skip trimming and suspension.
    IgnoreClosing,
    /// A pre-suspend trim handshake is already in flight.
    AlreadyPending,
    /// Post `{"topic":"host:trimMemory","payload":{}}` and arm `TIMER_PRE_SUSPEND_TRIM`.
    StartTrim,
    /// No live ready frontend to trim (detached, unready, or already suspended); suspend immediately.
    SuspendNow,
}

/// Bounded, idempotent state machine for the pre-suspend trim handshake.
struct PreSuspendTrimHandshake {
    pending: AtomicBool,
    timeout_ms: u32,
}

impl PreSuspendTrimHandshake {
    fn new(timeout_ms: u32) -> Self {
        Self {
            pending: AtomicBool::new(false),
            timeout_ms: timeout_ms.clamp(50, MAX_PRE_SUSPEND_TRIM_MS),
        }
    }

    fn timeout_ms(&self) -> u32 {
        self.timeout_ms
    }

    fn is_pending(&self) -> bool {
        self.pending.load(Ordering::Acquire)
    }

    fn begin(
        &self,
        is_closing: bool,
        has_webview: bool,
        frontend_ready: bool,
        canvas_state: CanvasState,
    ) -> PreSuspendTrimDecision {
        if is_closing {
            return PreSuspendTrimDecision::IgnoreClosing;
        }
        if !has_webview || !frontend_ready || canvas_state == CanvasState::Suspended {
            return PreSuspendTrimDecision::SuspendNow;
        }
        if self.pending.swap(true, Ordering::AcqRel) {
            return PreSuspendTrimDecision::AlreadyPending;
        }
        PreSuspendTrimDecision::StartTrim
    }

    /// Consumes the pending trim handshake on either `__host_trim_ack` or fallback timer expiry.
    /// Returns `true` only once per handshake.
    fn complete(&self) -> bool {
        self.pending.swap(false, Ordering::AcqRel)
    }

    /// Cancels any pending pre-suspend trim handshake (e.g. on rapid activate or close).
    fn cancel(&self) -> bool {
        self.pending.swap(false, Ordering::AcqRel)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PreSuspendTrimOutcome {
    Ignored,
    TrimStarted,
    SuspendedImmediately,
}

#[allow(clippy::too_many_arguments)]
fn run_pre_suspend_trim_step(
    trim_handshake: &PreSuspendTrimHandshake,
    is_closing: bool,
    has_webview: bool,
    frontend_ready: bool,
    canvas_state: CanvasState,
    on_post_trim: impl FnOnce() -> bool,
    on_arm_trim_timer: impl FnOnce(u32),
    on_suspend_now: impl FnOnce(),
) -> PreSuspendTrimOutcome {
    match trim_handshake.begin(is_closing, has_webview, frontend_ready, canvas_state) {
        PreSuspendTrimDecision::IgnoreClosing | PreSuspendTrimDecision::AlreadyPending => {
            PreSuspendTrimOutcome::Ignored
        }
        PreSuspendTrimDecision::SuspendNow => {
            on_suspend_now();
            PreSuspendTrimOutcome::SuspendedImmediately
        }
        PreSuspendTrimDecision::StartTrim => {
            if !on_post_trim() {
                if trim_handshake.complete() {
                    on_suspend_now();
                }
                return PreSuspendTrimOutcome::SuspendedImmediately;
            }
            on_arm_trim_timer(trim_handshake.timeout_ms());
            PreSuspendTrimOutcome::TrimStarted
        }
    }
}

/// Outcome of requesting a tray hide.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HideDecision {
    /// Window is already closing; exit supersedes hide.
    IgnoreClosing,
    /// Canvas is already suspended; keep window hidden without re-flushing.
    AlreadySuspended,
    /// A hide-save handshake is already in flight; keep waiting for its confirmation.
    AlreadyPending,
    /// Hide the desktop window immediately, post `host:flushSession` with `{"hide":true,"token":token}`,
    /// and arm `TIMER_HIDE_SUSPEND` to defer suspension until confirmation or timeout.
    StartFlush { token: u64 },
    /// No live frontend to flush (detached or not yet ready); suspend immediately.
    SuspendNow,
}

/// Coordinates deferred hide-save suspension and monotonic suspend generations
/// so delayed hide acks or stale `TrySuspend` callbacks never disrupt an active window.
struct HideSuspendCoordinator {
    next_token: AtomicU64,
    pending_token: AtomicU64,
    suspend_generation: Arc<AtomicU64>,
    timeout_ms: u32,
}

impl HideSuspendCoordinator {
    fn new(timeout_ms: u32) -> Self {
        Self {
            next_token: AtomicU64::new(1),
            pending_token: AtomicU64::new(0),
            suspend_generation: Arc::new(AtomicU64::new(0)),
            timeout_ms: timeout_ms.clamp(100, MAX_HIDE_COMMIT_MS),
        }
    }

    fn timeout_ms(&self) -> u32 {
        self.timeout_ms
    }

    #[cfg(test)]
    fn pending_token(&self) -> Option<u64> {
        let t = self.pending_token.load(Ordering::Acquire);
        if t == 0 {
            None
        } else {
            Some(t)
        }
    }

    fn suspend_generation_handle(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.suspend_generation)
    }

    fn advance_suspend_generation(&self) -> u64 {
        self.suspend_generation.fetch_add(1, Ordering::AcqRel) + 1
    }

    fn begin(
        &self,
        is_closing: bool,
        has_webview: bool,
        frontend_ready: bool,
        canvas_state: CanvasState,
    ) -> HideDecision {
        if is_closing {
            return HideDecision::IgnoreClosing;
        }
        if canvas_state == CanvasState::Suspended {
            return HideDecision::AlreadySuspended;
        }
        if self.pending_token.load(Ordering::Acquire) != 0 {
            return HideDecision::AlreadyPending;
        }
        if !has_webview || !frontend_ready {
            return HideDecision::SuspendNow;
        }
        let mut token = self.next_token.fetch_add(1, Ordering::AcqRel);
        if token == 0 {
            token = self.next_token.fetch_add(1, Ordering::AcqRel);
        }
        if self
            .pending_token
            .compare_exchange(0, token, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return HideDecision::AlreadyPending;
        }
        self.advance_suspend_generation();
        HideDecision::StartFlush { token }
    }

    /// Consumes a matching hide-save confirmation token; returns `true` only when
    /// `token` matches the currently active hide-save request.
    fn complete_ack(&self, token: u64) -> bool {
        if token == 0 {
            return false;
        }
        self.pending_token
            .compare_exchange(token, 0, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    /// Consumes a pending hide-save request on fallback timeout expiration.
    fn complete_timeout(&self) -> bool {
        self.pending_token.swap(0, Ordering::AcqRel) != 0
    }

    /// Cancels any pending hide-save request and advances the suspend generation
    /// so stale `TrySuspendCompletedHandler` callbacks cannot trim memory after wake/close.
    fn cancel(&self) -> bool {
        self.advance_suspend_generation();
        self.pending_token.swap(0, Ordering::AcqRel) != 0
    }
}

fn should_run_suspend_completion(current_gen: u64, expected_gen: u64) -> bool {
    current_gen == expected_gen
}

struct DevToolsRequest {
    method: String,
    params_json: String,
    reply_tx: mpsc::Sender<Result<String, String>>,
}

const WIN_CMD_MINIMIZE: usize = 1;
const WIN_CMD_TOGGLE_MAX: usize = 2;
const WIN_CMD_HIDE: usize = 3;
const WIN_CMD_FORCE_QUIT: usize = 4;
const WIN_CMD_QUICK_CAPTURE: usize = 5;

/// Grants foreground activation permission to the already-running instance
/// before forwarding an IPC request from a secondary launched process.
pub fn allow_set_foreground_any() {
    unsafe {
        let _ = AllowSetForegroundWindow(ASFW_ANY);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ForegroundFallbackOutcome {
    AlreadyForeground,
    ActivatedViaAttachedInput,
    ActivatedViaZOrderBounce,
}

fn run_foreground_fallback_steps(
    mut is_foreground: impl FnMut() -> bool,
    mut try_attach_input: impl FnMut() -> bool,
    mut activate_window_direct: impl FnMut(),
    mut bounce_topmost_zorder: impl FnMut(),
    mut bring_to_top_and_activate: impl FnMut(),
    mut detach_input: impl FnMut(),
) -> ForegroundFallbackOutcome {
    if is_foreground() {
        return ForegroundFallbackOutcome::AlreadyForeground;
    }
    let attached = try_attach_input();
    if attached {
        activate_window_direct();
        if is_foreground() {
            detach_input();
            return ForegroundFallbackOutcome::ActivatedViaAttachedInput;
        }
    }
    bounce_topmost_zorder();
    bring_to_top_and_activate();
    if attached {
        detach_input();
    }
    ForegroundFallbackOutcome::ActivatedViaZOrderBounce
}

/// Brings `hwnd` to the foreground and activates it without altering its
/// existing window geometry (maximized, Aero-snapped, or custom bounds).
fn bring_window_to_foreground(hwnd: HWND) {
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        } else if !IsWindowVisible(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_SHOW);
        }
        let _ = BringWindowToTop(hwnd);
        let _ = SetForegroundWindow(hwnd);
        let attached_pair: Cell<Option<(u32, u32)>> = Cell::new(None);
        let _ = run_foreground_fallback_steps(
            || GetForegroundWindow() == hwnd,
            || {
                let fg = GetForegroundWindow();
                let cur_tid = GetCurrentThreadId();
                let fg_tid = if !fg.0.is_null() {
                    GetWindowThreadProcessId(fg, None)
                } else {
                    0
                };
                let attached = fg_tid != 0
                    && fg_tid != cur_tid
                    && AttachThreadInput(fg_tid, cur_tid, true).as_bool();
                if attached {
                    attached_pair.set(Some((fg_tid, cur_tid)));
                }
                attached
            },
            || {
                let _ = SetForegroundWindow(hwnd);
                let _ = SetActiveWindow(hwnd);
            },
            || {
                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_TOPMOST),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE,
                );
                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_NOTOPMOST),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                );
            },
            || {
                let _ = BringWindowToTop(hwnd);
                let _ = SetForegroundWindow(hwnd);
                let _ = SetActiveWindow(hwnd);
            },
            || {
                if let Some((fg_tid, cur_tid)) = attached_pair.take() {
                    let _ = AttachThreadInput(fg_tid, cur_tid, false);
                }
            },
        );
    }
}

const EVAL_JS_RPC_READY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

pub(crate) struct FrontendReadySignal {
    ready: AtomicBool,
    lock: Mutex<()>,
    cvar: Condvar,
}

impl FrontendReadySignal {
    pub(crate) fn new() -> Self {
        Self::with_initial(false)
    }

    pub(crate) fn with_initial(initial: bool) -> Self {
        Self {
            ready: AtomicBool::new(initial),
            lock: Mutex::new(()),
            cvar: Condvar::new(),
        }
    }

    #[inline]
    pub(crate) fn is_ready(&self) -> bool {
        self.ready.load(Ordering::Acquire)
    }

    pub(crate) fn set_ready(&self, val: bool) {
        self.ready.store(val, Ordering::Release);
        if val {
            let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
            self.cvar.notify_all();
        }
    }

    pub(crate) fn wait(&self, timeout: std::time::Duration) -> Result<(), String> {
        if self.is_ready() {
            return Ok(());
        }
        let deadline = std::time::Instant::now() + timeout;
        let mut guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        while !self.is_ready() {
            let now = std::time::Instant::now();
            if now >= deadline {
                return Err("WebView2 frontend not ready for eval_js_rpc".to_string());
            }
            let remaining = deadline.saturating_duration_since(now);
            let (next_guard, wait_res) = self
                .cvar
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|e| e.into_inner());
            guard = next_guard;
            if wait_res.timed_out() && !self.is_ready() {
                return Err("WebView2 frontend not ready for eval_js_rpc".to_string());
            }
        }
        Ok(())
    }
}

fn should_rearm_idle_detach_on_ensure_attached(window_visible: bool, idle_detach_ms: u32) -> bool {
    !window_visible && idle_detach_ms > 0
}

fn should_run_post_wake(
    window_visible: bool,
    has_webview: bool,
    canvas_state: CanvasState,
) -> bool {
    window_visible && has_webview && canvas_state == CanvasState::Attached
}

fn should_resume_webview_on_activate(prev_canvas: CanvasState) -> bool {
    prev_canvas == CanvasState::Suspended
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EnsureAttachedAction {
    Reattach,
    ResumeFromSuspended,
    AlreadyAttached,
}

fn run_ensure_attached_step(
    has_webview: bool,
    canvas: &mut CanvasHostState,
    memory_low: &Cell<bool>,
    on_reattach: impl FnOnce(),
    on_resume: impl FnOnce(),
) -> EnsureAttachedAction {
    if !has_webview {
        canvas.wake();
        memory_low.set(false);
        on_reattach();
        EnsureAttachedAction::Reattach
    } else {
        let prev = canvas.wake();
        if prev == CanvasState::Suspended {
            memory_low.set(false);
            on_resume();
            EnsureAttachedAction::ResumeFromSuspended
        } else {
            EnsureAttachedAction::AlreadyAttached
        }
    }
}

fn run_post_wake_step(
    window_visible: bool,
    has_webview: bool,
    canvas_state: CanvasState,
    memory_low: &Cell<bool>,
    frontend_ready: bool,
    on_restore_normal_memory: impl FnOnce(),
    on_post_window_restored: impl FnOnce(),
) -> bool {
    if !should_run_post_wake(window_visible, has_webview, canvas_state) {
        return false;
    }
    if memory_low.replace(false) {
        on_restore_normal_memory();
    }
    if frontend_ready {
        on_post_window_restored();
    }
    true
}

/// Thread-safe handle to push `RpcEvent`s or control the Win32 host window.
#[derive(Clone)]
pub struct HostHandle {
    pub event_sender: EventSender,
    pub task_guard: ActiveTaskGuard,
    hwnd_raw: isize,
    hotkey_main: Arc<Mutex<String>>,
    hotkey_qc: Arc<Mutex<String>>,
    frontend_ready: Arc<FrontendReadySignal>,
    tray_resident: Arc<AtomicBool>,
    on_detach: Arc<Mutex<Option<DetachCallback>>>,
    reattach_cache: Arc<Mutex<CachedReattachState>>,
}

impl HostHandle {
    #[cfg(test)]
    pub(crate) fn new_for_test(event_sender: EventSender, task_guard: ActiveTaskGuard) -> Self {
        Self {
            event_sender,
            task_guard,
            hwnd_raw: 0,
            hotkey_main: Arc::new(Mutex::new(String::new())),
            hotkey_qc: Arc::new(Mutex::new(String::new())),
            frontend_ready: Arc::new(FrontendReadySignal::new()),
            tray_resident: Arc::new(AtomicBool::new(true)),
            on_detach: Arc::new(Mutex::new(None)),
            reattach_cache: Arc::new(Mutex::new(CachedReattachState::default())),
        }
    }

    /// Registers a callback invoked on `TIMER_DETACH_COMMIT` after WebView2 tears down.
    pub fn set_on_detach(&self, cb: DetachCallback) {
        let mut slot = self.on_detach.lock().unwrap_or_else(|e| e.into_inner());
        *slot = Some(cb);
    }

    pub fn activate_window(&self) {
        unsafe {
            let _ = PostMessageW(
                Some(HWND(self.hwnd_raw as *mut _)),
                WM_APP_ACTIVATE,
                WPARAM(0),
                LPARAM(0),
            );
        }
    }

    pub fn minimize(&self) {
        self.post_win_cmd(WIN_CMD_MINIMIZE);
    }

    pub fn toggle_maximize(&self) {
        self.post_win_cmd(WIN_CMD_TOGGLE_MAX);
    }

    pub fn hide_to_tray(&self) {
        self.post_win_cmd(WIN_CMD_HIDE);
    }

    pub fn force_quit(&self) {
        self.post_win_cmd(WIN_CMD_FORCE_QUIT);
    }

    pub fn open_quick_capture(&self) {
        self.post_win_cmd(WIN_CMD_QUICK_CAPTURE);
    }

    pub fn ensure_attached(&self) {
        unsafe {
            let _ = PostMessageW(
                Some(HWND(self.hwnd_raw as *mut _)),
                WM_APP_ENSURE_ATTACHED,
                WPARAM(0),
                LPARAM(0),
            );
        }
    }

    pub fn eval_js_rpc(&self, expr: &str) -> Result<serde_json::Value, String> {
        self.ensure_attached();
        self.frontend_ready.wait(EVAL_JS_RPC_READY_TIMEOUT)?;
        let params = serde_json::json!({
            "expression": expr,
            "awaitPromise": true,
            "returnByValue": true
        });
        let raw = self.call_devtools_protocol("Runtime.evaluate", &params.to_string())?;
        let parsed: serde_json::Value = serde_json::from_str(&raw)
            .map_err(|e| format!("invalid CDP Runtime.evaluate JSON: {e}"))?;
        if let Some(ex) = parsed.get("exceptionDetails") {
            let desc = ex
                .pointer("/exception/description")
                .or_else(|| ex.pointer("/exception/value"))
                .or_else(|| ex.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("JS evaluation exception");
            return Err(desc.to_string());
        }
        Ok(parsed
            .pointer("/result/value")
            .cloned()
            .unwrap_or(serde_json::Value::Null))
    }

    pub fn call_devtools_protocol(
        &self,
        method: &str,
        params_json: &str,
    ) -> Result<String, String> {
        let (tx, rx) = mpsc::channel();
        let req = Box::new(DevToolsRequest {
            method: method.to_string(),
            params_json: params_json.to_string(),
            reply_tx: tx,
        });
        let raw = Box::into_raw(req);
        let posted = unsafe {
            PostMessageW(
                Some(HWND(self.hwnd_raw as *mut _)),
                WM_APP_DEVTOOLS_CALL,
                WPARAM(0),
                LPARAM(raw as isize),
            )
        };
        if posted.is_err() {
            unsafe {
                let _ = Box::from_raw(raw);
            }
            return Err("failed to post CDP request to UI thread".to_string());
        }
        rx.recv_timeout(std::time::Duration::from_secs(90))
            .map_err(|e| format!("CDP call timed out: {e}"))?
    }

    pub fn update_main_hotkey(&self, spec: &str) -> Result<bool, String> {
        crate::host_lifecycle::parse_shortcut(spec)
            .ok_or_else(|| format!("invalid shortcut: {spec}"))?;
        *self.hotkey_main.lock().expect("hotkey_main mutex") = spec.to_string();
        self.post_win_cmd(10);
        Ok(true)
    }

    pub fn update_qc_hotkey(&self, spec: &str) -> Result<bool, String> {
        if !spec.trim().is_empty() {
            crate::host_lifecycle::parse_shortcut(spec)
                .ok_or_else(|| format!("invalid shortcut: {spec}"))?;
        }
        *self.hotkey_qc.lock().expect("hotkey_qc mutex") = spec.to_string();
        self.post_win_cmd(11);
        Ok(true)
    }

    pub fn set_tray_resident(&self, enabled: bool) {
        self.tray_resident.store(enabled, Ordering::Release);
    }

    /// Updates cached raw `config.json`, Boot Membrane theme/font, and `trayResident`
    /// after an in-process config write so detached wake avoids synchronous disk reads.
    pub fn update_cached_config(&self, raw_json: &str, config_path: &std::path::Path) {
        let meta = FileMetaStamp::from_path(config_path);
        let mut cache = self
            .reattach_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        cache.apply_config_raw(raw_json, meta);
        let tray_resident = parse_tray_resident_from_json(raw_json);
        self.tray_resident.store(tray_resident, Ordering::Release);
    }

    /// Updates cached active-tab preview and `session.json` metadata stamp after a
    /// session delta save so detached wake paints the latest note immediately.
    pub fn update_cached_session_preview(
        &self,
        preview: Option<(String, String)>,
        session_path: &std::path::Path,
    ) {
        let meta = FileMetaStamp::from_path(session_path);
        let mut cache = self
            .reattach_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        cache.apply_session_preview(preview, meta);
    }

    #[cfg(test)]
    pub fn is_tray_resident(&self) -> bool {
        self.tray_resident.load(Ordering::Acquire)
    }

    #[cfg(test)]
    pub(crate) fn cached_session_preview(&self) -> (String, String) {
        let cache = self
            .reattach_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        (
            cache.boot_membrane.title.clone(),
            cache.boot_membrane.content.clone(),
        )
    }

    fn post_win_cmd(&self, cmd: usize) {
        unsafe {
            let _ = PostMessageW(
                Some(HWND(self.hwnd_raw as *mut _)),
                WM_APP_WINDOW_CMD,
                WPARAM(cmd),
                LPARAM(0),
            );
        }
    }
}

pub const VIRTUAL_ORIGIN: &str = "https://app.syki.local/";

/// Returns `true` only for URIs within the trusted virtual origin `https://app.syki.local/`.
pub fn is_allowed_virtual_uri(uri: &str) -> bool {
    uri.starts_with(VIRTUAL_ORIGIN)
}

/// Returns `true` for dynamic disk-backed routes that must run on the resource worker pool
/// via WebView2 `GetDeferral()` instead of blocking the Win32 UI thread.
pub fn is_deferred_resource_route(rel: &str) -> bool {
    let route = rel.split(['?', '#']).next().unwrap_or(rel);
    route == "/api/image" || route.starts_with("/__ext/")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DynamicRouteRequest {
    pub rel_path: String,
    pub method: String,
    pub if_none_match: Option<String>,
}

impl DynamicRouteRequest {
    pub fn get(rel_path: impl Into<String>) -> Self {
        Self {
            rel_path: rel_path.into(),
            method: "GET".to_string(),
            if_none_match: None,
        }
    }
}

pub type DynamicRouteHandler =
    Box<dyn Fn(&DynamicRouteRequest) -> Option<ResourceResponse> + Send + Sync>;

#[derive(Debug, Clone)]
pub struct WebViewHostConfig {
    pub virtual_origin: &'static str,
    pub user_data_dir: PathBuf,
    pub title: String,
    pub debug: bool,
    pub startup_file: Option<PathBuf>,
}

pub type RpcLaneClassifier = Arc<dyn Fn(&str) -> RpcLane + Send + Sync>;

const FAST_RPC_WORKERS: usize = 4;
const SESSION_RPC_WORKERS: usize = 1;
const IO_RPC_WORKERS: usize = 2;
const SEARCH_RPC_WORKERS: usize = 2;
const BLOCKING_RPC_WORKERS: usize = 4;
const RESOURCE_WORKERS: usize = 4;

enum ResourceJob {
    Dynamic {
        id: u64,
        request: DynamicRouteRequest,
    },
    StaticAsset {
        id: u64,
        asset: crate::assets::EmbeddedAsset,
    },
}

struct CompletedResource {
    id: u64,
    response: Option<ResourceResponse>,
    arc_body: Option<Arc<Vec<u8>>>,
}

struct PendingResource {
    args: ICoreWebView2WebResourceRequestedEventArgs,
    deferral: ICoreWebView2Deferral,
    rel_path: String,
}

fn enqueue_completed_resource_and_schedule<F: FnOnce()>(
    completed_queue: &Mutex<VecDeque<CompletedResource>>,
    pump_scheduled: &AtomicBool,
    item: CompletedResource,
    post_wake: F,
) {
    {
        let mut q = completed_queue.lock().unwrap_or_else(|e| e.into_inner());
        q.push_back(item);
    }
    schedule_event_pump(pump_scheduled, post_wake);
}

fn drain_completed_resources_batch(
    completed_queue: &Mutex<VecDeque<CompletedResource>>,
    pump_scheduled: &AtomicBool,
    max_batch: usize,
) -> (Vec<CompletedResource>, bool) {
    let mut q = completed_queue.lock().unwrap_or_else(|e| e.into_inner());
    let take = q.len().min(max_batch);
    let batch: Vec<CompletedResource> = q.drain(..take).collect();
    if q.is_empty() {
        pump_scheduled.store(false, Ordering::Release);
        (batch, false)
    } else {
        (batch, true)
    }
}

fn complete_and_clear_pending_resources(
    pending_resources: &RefCell<HashMap<u64, PendingResource>>,
    completed_resources: &Mutex<VecDeque<CompletedResource>>,
    pump_scheduled: &AtomicBool,
) {
    let drained: Vec<PendingResource> = pending_resources
        .borrow_mut()
        .drain()
        .map(|(_, v)| v)
        .collect();
    for entry in drained {
        let _ = unsafe { entry.deferral.Complete() };
    }
    let mut q = completed_resources
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    q.clear();
    pump_scheduled.store(false, Ordering::Release);
}

fn spawn_resource_workers(
    count: usize,
    handler: Option<Arc<DynamicRouteHandler>>,
    completed_queue: Arc<Mutex<VecDeque<CompletedResource>>>,
    pump_scheduled: Arc<AtomicBool>,
    post_wake: Arc<dyn Fn() + Send + Sync>,
) -> mpsc::Sender<ResourceJob> {
    let (tx, rx) = mpsc::channel::<ResourceJob>();
    let shared_rx = Arc::new(Mutex::new(rx));
    for _ in 0..count {
        let rx = Arc::clone(&shared_rx);
        let handler = handler.clone();
        let q = Arc::clone(&completed_queue);
        let sched = Arc::clone(&pump_scheduled);
        let wake = Arc::clone(&post_wake);
        std::thread::spawn(move || loop {
            let job = {
                let guard = rx.lock().unwrap_or_else(|e| e.into_inner());
                match guard.recv() {
                    Ok(msg) => msg,
                    Err(_) => break,
                }
            };
            let completed = match job {
                ResourceJob::Dynamic { id, request } => {
                    let response = match handler.as_deref() {
                        Some(h) => {
                            match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                                h(&request)
                            })) {
                                Ok(resp) => resp,
                                Err(_) => Some(ResourceResponse::simple(
                                    500,
                                    "text/plain; charset=utf-8",
                                    b"Internal Server Error".to_vec(),
                                )),
                            }
                        }
                        None => None,
                    };
                    CompletedResource {
                        id,
                        response,
                        arc_body: None,
                    }
                }
                ResourceJob::StaticAsset { id, asset } => {
                    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        crate::assets::decode_asset_arc(asset)
                    })) {
                        Ok(decoded) => CompletedResource {
                            id,
                            response: Some(ResourceResponse::simple(200, asset.mime, Vec::new())),
                            arc_body: Some(decoded),
                        },
                        Err(_) => CompletedResource {
                            id,
                            response: Some(ResourceResponse::simple(
                                500,
                                "text/plain; charset=utf-8",
                                b"Internal Server Error".to_vec(),
                            )),
                            arc_body: None,
                        },
                    }
                }
            };
            enqueue_completed_resource_and_schedule(&q, &sched, completed, || wake());
        });
    }
    tx
}

/// Bounded worker pool for deferred WebView2 disk-backed resource I/O (`/api/image`, `/__ext/`)
/// and uncached compressed embedded static asset LZMA decoding.
/// Lazily spawns up to `RESOURCE_WORKERS` persistent threads on first deferred request.
struct ResourceWorkerPool {
    tx: Mutex<Option<mpsc::Sender<ResourceJob>>>,
    handler: Option<Arc<DynamicRouteHandler>>,
    completed_queue: Arc<Mutex<VecDeque<CompletedResource>>>,
    pump_scheduled: Arc<AtomicBool>,
    post_wake: Arc<dyn Fn() + Send + Sync>,
}

impl ResourceWorkerPool {
    fn new(
        handler: Option<Arc<DynamicRouteHandler>>,
        completed_queue: Arc<Mutex<VecDeque<CompletedResource>>>,
        pump_scheduled: Arc<AtomicBool>,
        post_wake: Arc<dyn Fn() + Send + Sync>,
    ) -> Self {
        Self {
            tx: Mutex::new(None),
            handler,
            completed_queue,
            pump_scheduled,
            post_wake,
        }
    }

    fn submit(&self, job: ResourceJob) {
        let mut slot = self.tx.lock().unwrap_or_else(|e| e.into_inner());
        let tx = slot.get_or_insert_with(|| {
            spawn_resource_workers(
                RESOURCE_WORKERS,
                self.handler.clone(),
                Arc::clone(&self.completed_queue),
                Arc::clone(&self.pump_scheduled),
                Arc::clone(&self.post_wake),
            )
        });
        let _ = tx.send(job);
    }

    /// Signals idle resource worker threads to exit once queued jobs finish.
    ///
    /// Non-blocking: drops the channel sender without joining threads on the UI
    /// thread. The next deferred resource request lazily respawns `RESOURCE_WORKERS`.
    fn shutdown(&self) {
        let tx = self.tx.lock().unwrap_or_else(|e| e.into_inner()).take();
        drop(tx);
    }

    #[cfg(test)]
    fn has_workers(&self) -> bool {
        self.tx.lock().unwrap_or_else(|e| e.into_inner()).is_some()
    }
}

fn serialize_rpc_response(resp: &RpcResponse) -> String {
    serde_json::to_string(resp)
        .unwrap_or_else(|e| format!("{{\"id\":\"\",\"ok\":false,\"error\":\"{e}\"}}"))
}

fn invalid_rpc_request_json(err: &serde_json::Error) -> String {
    let resp = RpcResponse::err("", format!("invalid rpc request: {err}"));
    serde_json::to_string(&resp)
        .unwrap_or_else(|_| "{\"id\":\"\",\"ok\":false,\"error\":\"invalid\"}".into())
}

fn extract_additional_file_paths(args: &ICoreWebView2WebMessageReceivedEventArgs) -> Vec<String> {
    let Ok(args2) = args.cast::<ICoreWebView2WebMessageReceivedEventArgs2>() else {
        return Vec::new();
    };
    let Ok(collection) = (unsafe { args2.AdditionalObjects() }) else {
        return Vec::new();
    };
    let mut count: u32 = 0;
    if unsafe { collection.Count(&mut count) }.is_err() || count == 0 {
        return Vec::new();
    }
    let mut paths = Vec::with_capacity(count as usize);
    for i in 0..count {
        let path = unsafe { collection.GetValueAtIndex(i) }
            .ok()
            .and_then(|obj| obj.cast::<ICoreWebView2File>().ok())
            .and_then(|file| {
                let mut pwstr = PWSTR::null();
                unsafe { file.Path(&mut pwstr) }.ok()?;
                Some(CoTaskMemPWSTR::from(pwstr).to_string())
            })
            .unwrap_or_default();
        paths.push(path);
    }
    paths
}

fn inject_resolved_dropped_paths(raw_json: &str, paths: &[String]) -> Option<String> {
    let mut v: serde_json::Value = serde_json::from_str(raw_json).ok()?;
    let obj = v.as_object_mut()?;
    if obj.get("method").and_then(|m| m.as_str()) != Some("resolveDroppedFilePaths") {
        return None;
    }
    obj.insert("params".to_string(), serde_json::json!([paths]));
    serde_json::to_string(&v).ok()
}

/// Parses an inbound JSON RPC request and serializes the [`RpcResponse`].
#[cfg(test)]
fn dispatch_rpc_message(raw_json: &str, handler: &dyn Fn(&RpcRequest) -> RpcResponse) -> String {
    match serde_json::from_str::<RpcRequest>(raw_json) {
        Ok(req) => serialize_rpc_response(&handler(&req)),
        Err(err) => invalid_rpc_request_json(&err),
    }
}

fn skip_json_ws(bytes: &[u8], i: &mut usize) {
    while let Some(&b) = bytes.get(*i) {
        if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
            *i += 1;
        } else {
            break;
        }
    }
}

/// Scans a JSON string starting at the opening `"` and returns
/// `(inner_start, inner_end, has_escape)`, advancing `i` past the closing `"`.
fn scan_json_string(bytes: &[u8], i: &mut usize) -> Option<(usize, usize, bool)> {
    if bytes.get(*i) != Some(&b'"') {
        return None;
    }
    *i += 1;
    let start = *i;
    let mut has_escape = false;
    while let Some(&b) = bytes.get(*i) {
        match b {
            b'\\' => {
                has_escape = true;
                *i += 2;
                if *i > bytes.len() {
                    return None;
                }
            }
            b'"' => {
                let end = *i;
                *i += 1;
                return Some((start, end, has_escape));
            }
            _ => {
                *i += 1;
            }
        }
    }
    None
}

/// Skips any JSON value starting at `i` without allocating a `serde_json::Value` tree.
fn skip_json_value(bytes: &[u8], i: &mut usize) -> bool {
    match bytes.get(*i) {
        Some(b'"') => scan_json_string(bytes, i).is_some(),
        Some(b'{' | b'[') => {
            let mut depth = 1_usize;
            *i += 1;
            while depth > 0 {
                match bytes.get(*i) {
                    None => return false,
                    Some(b'"') => {
                        if scan_json_string(bytes, i).is_none() {
                            return false;
                        }
                    }
                    Some(b'{' | b'[') => {
                        depth += 1;
                        *i += 1;
                    }
                    Some(b'}' | b']') => {
                        depth -= 1;
                        *i += 1;
                    }
                    Some(_) => {
                        *i += 1;
                    }
                }
            }
            true
        }
        Some(b'}' | b']' | b',' | b':') | None => false,
        Some(_) => {
            while let Some(&b) = bytes.get(*i) {
                if matches!(b, b' ' | b'\t' | b'\r' | b'\n' | b',' | b'}' | b']') {
                    break;
                }
                *i += 1;
            }
            true
        }
    }
}

/// Single-pass classification of an inbound WebView2 JSON message.
#[derive(Debug, Clone, PartialEq, Eq)]
enum InboundWebMessage<'a> {
    CloseAck,
    HideAck { token: u64 },
    TrimAck,
    PerfTrace { phase: &'static str },
    Rpc { method: Cow<'a, str> },
    Other,
}

fn scan_json_string_cow<'a>(raw_json: &'a str, i: &mut usize) -> Option<Cow<'a, str>> {
    let (start, end, escaped) = scan_json_string(raw_json.as_bytes(), i)?;
    if escaped {
        serde_json::from_str::<String>(&raw_json[start - 1..end + 1])
            .ok()
            .map(Cow::Owned)
    } else {
        Some(Cow::Borrowed(&raw_json[start..end]))
    }
}

fn is_json_value_delimiter(byte: Option<&u8>) -> bool {
    matches!(
        byte,
        None | Some(b' ' | b'\t' | b'\r' | b'\n' | b',' | b'}' | b']')
    )
}

/// Parses a JSON boolean at `i`, or skips any other JSON value.
/// Returns `None` on malformed syntax, `Some(Some(b))` for `true`/`false`,
/// and `Some(None)` for any other JSON value.
fn scan_json_bool_or_skip(bytes: &[u8], i: &mut usize) -> Option<Option<bool>> {
    if bytes[*i..].starts_with(b"true") && is_json_value_delimiter(bytes.get(*i + 4)) {
        *i += 4;
        return Some(Some(true));
    }
    if bytes[*i..].starts_with(b"false") && is_json_value_delimiter(bytes.get(*i + 5)) {
        *i += 5;
        return Some(Some(false));
    }
    if skip_json_value(bytes, i) {
        Some(None)
    } else {
        None
    }
}

/// Parses an unsigned JSON integer (`u64`) at `i`, or skips any other JSON value.
/// Returns `None` on malformed syntax, `Some(Some(n))` for a valid `u64`,
/// and `Some(None)` for any other JSON value (negative, float, non-number, or overflow).
fn scan_json_u64_or_skip(bytes: &[u8], i: &mut usize) -> Option<Option<u64>> {
    let start = *i;
    if let Some(&first) = bytes.get(start) {
        if first.is_ascii_digit() {
            let mut end = start + 1;
            while let Some(&b) = bytes.get(end) {
                if b.is_ascii_digit() {
                    end += 1;
                } else {
                    break;
                }
            }
            if is_json_value_delimiter(bytes.get(end)) && (first != b'0' || end == start + 1) {
                *i = end;
                let parsed = std::str::from_utf8(&bytes[start..end])
                    .ok()
                    .and_then(|s| s.parse::<u64>().ok());
                return Some(parsed);
            }
        }
    }
    if skip_json_value(bytes, i) {
        Some(None)
    } else {
        None
    }
}

/// Classifies an inbound WebView2 JSON message in a single top-level scan without
/// allocating a `serde_json::Value` tree.
///
/// Exits immediately when top-level `"method"` is encountered so `"params"` is never
/// traversed for standard `{ id, method, params }` RPC messages. Control messages
/// (`__host_close_ack`, `__host_hide_ack`, `__host_trim_ack`, and `type: "__perf_trace"`)
/// are recognized only when top-level `"method"` is absent and the object terminates cleanly.
fn classify_inbound_web_message(raw_json: &str) -> InboundWebMessage<'_> {
    let bytes = raw_json.as_bytes();
    let mut i = 0;
    skip_json_ws(bytes, &mut i);
    if bytes.get(i) != Some(&b'{') {
        return InboundWebMessage::Other;
    }
    i += 1;
    skip_json_ws(bytes, &mut i);
    if bytes.get(i) == Some(&b'}') {
        return InboundWebMessage::Other;
    }

    let mut close_ack = false;
    let mut hide_ack = false;
    let mut trim_ack = false;
    let mut hide_token: Option<u64> = None;
    let mut is_perf_trace = false;
    let mut perf_phase: Option<&'static str> = None;

    loop {
        skip_json_ws(bytes, &mut i);
        let Some(key) = scan_json_string_cow(raw_json, &mut i) else {
            return InboundWebMessage::Other;
        };
        skip_json_ws(bytes, &mut i);
        if bytes.get(i) != Some(&b':') {
            return InboundWebMessage::Other;
        }
        i += 1;
        skip_json_ws(bytes, &mut i);

        match key.as_ref() {
            "method" => {
                return match scan_json_string_cow(raw_json, &mut i) {
                    Some(method) => InboundWebMessage::Rpc { method },
                    None => InboundWebMessage::Other,
                };
            }
            "__host_close_ack" => {
                let Some(val) = scan_json_bool_or_skip(bytes, &mut i) else {
                    return InboundWebMessage::Other;
                };
                close_ack = val == Some(true);
            }
            "__host_hide_ack" => {
                let Some(val) = scan_json_bool_or_skip(bytes, &mut i) else {
                    return InboundWebMessage::Other;
                };
                hide_ack = val == Some(true);
            }
            "__host_trim_ack" => {
                let Some(val) = scan_json_bool_or_skip(bytes, &mut i) else {
                    return InboundWebMessage::Other;
                };
                trim_ack = val == Some(true);
            }
            "token" => {
                let Some(val) = scan_json_u64_or_skip(bytes, &mut i) else {
                    return InboundWebMessage::Other;
                };
                hide_token = val;
            }
            "type" => {
                if bytes.get(i) == Some(&b'"') {
                    let Some(val) = scan_json_string_cow(raw_json, &mut i) else {
                        return InboundWebMessage::Other;
                    };
                    is_perf_trace = val.as_ref() == "__perf_trace";
                } else if skip_json_value(bytes, &mut i) {
                    is_perf_trace = false;
                } else {
                    return InboundWebMessage::Other;
                }
            }
            "phase" => {
                if bytes.get(i) == Some(&b'"') {
                    let Some(val) = scan_json_string_cow(raw_json, &mut i) else {
                        return InboundWebMessage::Other;
                    };
                    perf_phase = match val.as_ref() {
                        "js_exec_start" => Some("js_exec_start"),
                        "init_app_start" => Some("init_app_start"),
                        "app_ready" => Some("app_ready"),
                        _ => None,
                    };
                } else if skip_json_value(bytes, &mut i) {
                    perf_phase = None;
                } else {
                    return InboundWebMessage::Other;
                }
            }
            _ => {
                if !skip_json_value(bytes, &mut i) {
                    return InboundWebMessage::Other;
                }
            }
        }

        skip_json_ws(bytes, &mut i);
        match bytes.get(i) {
            Some(b',') => {
                i += 1;
            }
            Some(b'}') => {
                i += 1;
                skip_json_ws(bytes, &mut i);
                if i != bytes.len() {
                    return InboundWebMessage::Other;
                }
                if close_ack {
                    return InboundWebMessage::CloseAck;
                }
                if hide_ack {
                    if let Some(token) = hide_token.filter(|&t| t > 0) {
                        return InboundWebMessage::HideAck { token };
                    }
                }
                if trim_ack {
                    return InboundWebMessage::TrimAck;
                }
                if is_perf_trace {
                    if let Some(phase) = perf_phase {
                        return InboundWebMessage::PerfTrace { phase };
                    }
                }
                return InboundWebMessage::Other;
            }
            _ => return InboundWebMessage::Other,
        }
    }
}

/// Extracts only the top-level `"method"` string from a raw JSON RPC message
/// without building a `serde_json::Value` tree for `"params"`.
#[cfg(test)]
fn extract_rpc_method(raw_json: &str) -> Option<String> {
    match classify_inbound_web_message(raw_json) {
        InboundWebMessage::Rpc { method } => Some(method.into_owned()),
        _ => None,
    }
}

fn spawn_rpc_workers(
    count: usize,
    rpc_handler: Arc<dyn Fn(&RpcRequest) -> RpcResponse + Send + Sync>,
    event_queue: Arc<Mutex<VecDeque<String>>>,
    notify: Arc<dyn Fn() + Send + Sync>,
) -> mpsc::Sender<String> {
    let (tx, rx) = mpsc::channel::<String>();
    let shared_rx = Arc::new(Mutex::new(rx));
    for _ in 0..count {
        let rx = Arc::clone(&shared_rx);
        let rpc = Arc::clone(&rpc_handler);
        let q = Arc::clone(&event_queue);
        let notify = Arc::clone(&notify);
        std::thread::spawn(move || loop {
            let parsed = {
                let raw_json = {
                    let guard = rx.lock().unwrap_or_else(|e| e.into_inner());
                    match guard.recv() {
                        Ok(msg) => msg,
                        Err(_) => break,
                    }
                };
                serde_json::from_str::<RpcRequest>(&raw_json)
            };
            let reply_json = match parsed {
                Ok(req) => {
                    let resp = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        rpc(&req)
                    })) {
                        Ok(r) => r,
                        Err(_) => RpcResponse::err(&req.id, "internal rpc error"),
                    };
                    serialize_rpc_response(&resp)
                }
                Err(err) => invalid_rpc_request_json(&err),
            };
            q.lock()
                .unwrap_or_else(|e| e.into_inner())
                .push_back(reply_json);
            notify();
        });
    }
    tx
}

/// Five-lane RPC worker pool: 4 fast workers spawned lazily on the first [`RpcLane::Fast`] call,
/// 1 FIFO session persistence worker spawned lazily on the first [`RpcLane::Session`] call,
/// 2 persistence I/O workers spawned lazily on the first [`RpcLane::Io`] call,
/// 2 interactive search workers spawned lazily on the first [`RpcLane::Search`] call, and
/// 4 blocking workers spawned lazily on the first [`RpcLane::Blocking`] call.
struct RpcWorkerPool {
    fast_tx: Mutex<Option<mpsc::Sender<String>>>,
    session_tx: Mutex<Option<mpsc::Sender<String>>>,
    io_tx: Mutex<Option<mpsc::Sender<String>>>,
    search_tx: Mutex<Option<mpsc::Sender<String>>>,
    blocking_tx: Mutex<Option<mpsc::Sender<String>>>,
    rpc_handler: Arc<dyn Fn(&RpcRequest) -> RpcResponse + Send + Sync>,
    lane_classifier: RpcLaneClassifier,
    event_queue: Arc<Mutex<VecDeque<String>>>,
    notify: Arc<dyn Fn() + Send + Sync>,
    startup_t0: std::time::Instant,
}

impl RpcWorkerPool {
    fn new(
        rpc_handler: Arc<dyn Fn(&RpcRequest) -> RpcResponse + Send + Sync>,
        lane_classifier: RpcLaneClassifier,
        event_queue: Arc<Mutex<VecDeque<String>>>,
        notify: Arc<dyn Fn() + Send + Sync>,
    ) -> Self {
        Self {
            fast_tx: Mutex::new(None),
            session_tx: Mutex::new(None),
            io_tx: Mutex::new(None),
            search_tx: Mutex::new(None),
            blocking_tx: Mutex::new(None),
            rpc_handler,
            lane_classifier,
            event_queue,
            notify,
            startup_t0: std::time::Instant::now(),
        }
    }

    fn with_startup_t0(mut self, startup_t0: std::time::Instant) -> Self {
        self.startup_t0 = startup_t0;
        self
    }

    fn send_to_lane(&self, lane: RpcLane, raw_json: String) {
        match lane {
            RpcLane::Fast => {
                let mut slot = self.fast_tx.lock().unwrap_or_else(|e| e.into_inner());
                let tx = slot.get_or_insert_with(|| {
                    let tx = spawn_rpc_workers(
                        FAST_RPC_WORKERS,
                        Arc::clone(&self.rpc_handler),
                        Arc::clone(&self.event_queue),
                        Arc::clone(&self.notify),
                    );
                    write_perf_trace_event(
                        "rpc_fast_pool_started",
                        self.startup_t0.elapsed().as_secs_f64() * 1000.0,
                    );
                    tx
                });
                let _ = tx.send(raw_json);
            }
            RpcLane::Session => {
                let mut slot = self.session_tx.lock().unwrap_or_else(|e| e.into_inner());
                let tx = slot.get_or_insert_with(|| {
                    spawn_rpc_workers(
                        SESSION_RPC_WORKERS,
                        Arc::clone(&self.rpc_handler),
                        Arc::clone(&self.event_queue),
                        Arc::clone(&self.notify),
                    )
                });
                let _ = tx.send(raw_json);
            }
            RpcLane::Io => {
                let mut slot = self.io_tx.lock().unwrap_or_else(|e| e.into_inner());
                let tx = slot.get_or_insert_with(|| {
                    spawn_rpc_workers(
                        IO_RPC_WORKERS,
                        Arc::clone(&self.rpc_handler),
                        Arc::clone(&self.event_queue),
                        Arc::clone(&self.notify),
                    )
                });
                let _ = tx.send(raw_json);
            }
            RpcLane::Search => {
                let mut slot = self.search_tx.lock().unwrap_or_else(|e| e.into_inner());
                let tx = slot.get_or_insert_with(|| {
                    spawn_rpc_workers(
                        SEARCH_RPC_WORKERS,
                        Arc::clone(&self.rpc_handler),
                        Arc::clone(&self.event_queue),
                        Arc::clone(&self.notify),
                    )
                });
                let _ = tx.send(raw_json);
            }
            RpcLane::Blocking => {
                let mut slot = self.blocking_tx.lock().unwrap_or_else(|e| e.into_inner());
                let tx = slot.get_or_insert_with(|| {
                    spawn_rpc_workers(
                        BLOCKING_RPC_WORKERS,
                        Arc::clone(&self.rpc_handler),
                        Arc::clone(&self.event_queue),
                        Arc::clone(&self.notify),
                    )
                });
                let _ = tx.send(raw_json);
            }
        }
    }

    fn classify_lane(&self, method: &str) -> RpcLane {
        (self.lane_classifier)(method)
    }

    /// Routes an already-classified raw JSON RPC payload to its lane without rescanning `"method"`.
    fn submit_raw_with_method(&self, raw_json: impl Into<String>, method: &str) {
        let lane = self.classify_lane(method);
        self.send_to_lane(lane, raw_json.into());
    }

    /// Peeks the top-level `"method"` field without allocating a `serde_json::Value` tree
    /// and routes the raw JSON string to the fast, session, io, search, or blocking lane
    /// for full parsing and execution on a worker thread.
    /// Malformed JSON or requests missing `"method"` enqueue the exact `invalid rpc request:` error envelope.
    fn submit_raw(&self, raw_json: impl Into<String>) {
        let raw_json = raw_json.into();
        if let InboundWebMessage::Rpc { method } = classify_inbound_web_message(&raw_json) {
            let lane = self.classify_lane(method.as_ref());
            drop(method);
            self.send_to_lane(lane, raw_json);
            return;
        }
        match serde_json::from_str::<RpcRequest>(&raw_json) {
            Ok(req) => {
                let lane = self.classify_lane(req.method.as_str());
                self.send_to_lane(lane, raw_json);
            }
            Err(err) => {
                let reply_json = invalid_rpc_request_json(&err);
                self.event_queue
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push_back(reply_json);
                (self.notify)();
            }
        }
    }

    /// Signals all active lane worker threads to exit once queued requests drain.
    ///
    /// Non-blocking: drops each lane's channel sender without joining threads on
    /// the UI thread. Subsequent `submit_raw` calls lazily respawn lanes on demand.
    fn shutdown(&self) {
        let fast = self
            .fast_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        let session = self
            .session_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        let io = self.io_tx.lock().unwrap_or_else(|e| e.into_inner()).take();
        let search = self
            .search_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        let blocking = self
            .blocking_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        drop((fast, session, io, search, blocking));
    }

    #[cfg(test)]
    fn has_fast_pool(&self) -> bool {
        self.fast_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    #[cfg(test)]
    fn has_session_pool(&self) -> bool {
        self.session_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    #[cfg(test)]
    fn has_io_pool(&self) -> bool {
        self.io_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    #[cfg(test)]
    fn has_search_pool(&self) -> bool {
        self.search_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    #[cfg(test)]
    fn has_blocking_pool(&self) -> bool {
        self.blocking_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }
}

fn shutdown_host_worker_pools(
    rpc_pool: &Mutex<Option<Arc<RpcWorkerPool>>>,
    resource_pool: &Mutex<Option<Arc<ResourceWorkerPool>>>,
) {
    let rpc = rpc_pool
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .cloned();
    if let Some(pool) = rpc {
        pool.shutdown();
    }
    let res = resource_pool
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .cloned();
    if let Some(pool) = res {
        pool.shutdown();
    }
}

/// Baseline RPC dispatcher for tracer-bullet boot verification (#01).
#[cfg(test)]
fn default_tracer_handler(req: &RpcRequest) -> RpcResponse {
    match req.method.as_str() {
        "getAppVersion" => RpcResponse::ok(&req.id, serde_json::json!(syki_core::APP_VERSION)),
        "uiReady" => RpcResponse::ok(&req.id, serde_json::json!(true)),
        "getPlatformCapabilities" => RpcResponse::ok(
            &req.id,
            serde_json::json!({
                "os": "win32",
                "nativeImeSwitch": true,
                "tray": true,
                "globalHotkey": true
            }),
        ),
        _ => RpcResponse::err(&req.id, format!("unknown method: {}", req.method)),
    }
}

/// Resolves a URI under [`VIRTUAL_ORIGIN`] against dynamic routes first, then bundled assets.
/// Decompresses gzip-bundled assets so WebView2's `WebResourceRequested` receives plain bytes.
#[cfg(test)]
fn resolve_virtual_request(
    uri: &str,
    dynamic_handler: Option<&DynamicRouteHandler>,
) -> Option<(u16, &'static str, Vec<u8>)> {
    if !is_allowed_virtual_uri(uri) {
        return None;
    }
    let rel = &uri[VIRTUAL_ORIGIN.len() - 1..];
    if let Some(handler) = dynamic_handler {
        let req = DynamicRouteRequest::get(rel);
        if let Some(resp) = handler(&req) {
            return Some((resp.status, resp.mime, resp.body));
        }
    }
    crate::assets::resolve_static_asset(rel)
        .map(|a| (200, a.mime, crate::assets::decode_asset_bytes(a)))
}

pub type DetachGuard = Arc<dyn Fn() -> bool + Send + Sync>;

#[derive(Debug, Clone, Copy)]
struct ComEventTokens {
    web_resource_requested: i64,
    navigation_starting: i64,
    new_window_requested: i64,
    web_message_received: i64,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct PartialComEventTokens {
    web_resource_requested: Option<i64>,
    navigation_starting: Option<i64>,
    new_window_requested: Option<i64>,
    web_message_received: Option<i64>,
}

impl PartialComEventTokens {
    fn into_complete(self) -> Option<ComEventTokens> {
        Some(ComEventTokens {
            web_resource_requested: self.web_resource_requested?,
            navigation_starting: self.navigation_starting?,
            new_window_requested: self.new_window_requested?,
            web_message_received: self.web_message_received?,
        })
    }
}

fn close_webview_controller(controller: ICoreWebView2Controller) {
    let _ = unsafe { controller.Close() };
}

fn close_controller_result(res: Result<ICoreWebView2Controller, windows::core::Error>) {
    if let Ok(controller) = res {
        close_webview_controller(controller);
    }
}

fn remove_partial_com_event_tokens(webview: &ICoreWebView2, tokens: PartialComEventTokens) {
    unsafe {
        if let Some(token) = tokens.web_resource_requested {
            let _ = webview.remove_WebResourceRequested(token);
        }
        if let Some(token) = tokens.navigation_starting {
            let _ = webview.remove_NavigationStarting(token);
        }
        if let Some(token) = tokens.new_window_requested {
            let _ = webview.remove_NewWindowRequested(token);
        }
        if let Some(token) = tokens.web_message_received {
            let _ = webview.remove_WebMessageReceived(token);
        }
    }
}

struct AttachRollbackGuard<'a> {
    state: &'a WindowState,
    controller: Option<ICoreWebView2Controller>,
    webview: Option<ICoreWebView2>,
    tokens: PartialComEventTokens,
    committed: bool,
}

impl<'a> AttachRollbackGuard<'a> {
    fn new(state: &'a WindowState, controller: ICoreWebView2Controller) -> Self {
        Self {
            state,
            controller: Some(controller),
            webview: None,
            tokens: PartialComEventTokens::default(),
            committed: false,
        }
    }

    fn controller(&self) -> &ICoreWebView2Controller {
        self.controller
            .as_ref()
            .expect("AttachRollbackGuard controller missing before commit")
    }

    fn set_webview(&mut self, webview: ICoreWebView2) {
        self.webview = Some(webview);
    }

    fn webview(&self) -> &ICoreWebView2 {
        self.webview
            .as_ref()
            .expect("AttachRollbackGuard webview accessed before initialization")
    }

    fn commit(mut self, webview_3: Option<ICoreWebView2_3>, webview_19: Option<ICoreWebView2_19>) {
        let controller = self
            .controller
            .take()
            .expect("AttachRollbackGuard controller missing at commit");
        let webview = self
            .webview
            .take()
            .expect("AttachRollbackGuard webview missing at commit");
        let com_tokens = self
            .tokens
            .into_complete()
            .expect("AttachRollbackGuard com_tokens incomplete at commit");
        *self.state.controller.borrow_mut() = Some(controller);
        *self.state.webview.borrow_mut() = Some(webview);
        *self.state.webview_3.borrow_mut() = webview_3;
        *self.state.webview_19.borrow_mut() = webview_19;
        self.state.webview_memory_low.set(false);
        clear_cached_controller_bounds(&self.state.last_controller_bounds);
        *self.state.com_tokens.borrow_mut() = Some(com_tokens);
        self.committed = true;
    }
}

impl Drop for AttachRollbackGuard<'_> {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        if let Some(webview) = self.webview.as_ref() {
            remove_partial_com_event_tokens(webview, self.tokens);
        }
        self.state.nav_ready.store(false, Ordering::Release);
        self.state.frontend_ready.set_ready(false);
        complete_and_clear_pending_resources(
            &self.state.pending_resources,
            &self.state.completed_resources,
            &self.state.resource_pump_scheduled,
        );
        *self.state.com_tokens.borrow_mut() = None;
        *self.state.webview.borrow_mut() = None;
        *self.state.webview_3.borrow_mut() = None;
        *self.state.webview_19.borrow_mut() = None;
        self.state.webview_memory_low.set(false);
        clear_cached_controller_bounds(&self.state.last_controller_bounds);
        *self.state.controller.borrow_mut() = None;
        self.webview = None;
        if let Some(controller) = self.controller.take() {
            close_webview_controller(controller);
        }
    }
}

struct PreloadReady {
    generation: u64,
    script: String,
    visible: bool,
}

#[derive(Default)]
struct PreloadState {
    generation: u64,
    active_attach_generation: Option<u64>,
    attach_visible: bool,
    attach_ready_generation: u64,
    pending: VecDeque<PreloadReady>,
}

struct PreloadCoordinator {
    state: Mutex<PreloadState>,
}

struct AttachGuard {
    coord: Arc<PreloadCoordinator>,
    generation: u64,
    succeeded: bool,
}

impl Drop for AttachGuard {
    fn drop(&mut self) {
        self.coord.finish_attach(self.generation, self.succeeded);
    }
}

impl PreloadCoordinator {
    fn new() -> Self {
        Self {
            state: Mutex::new(PreloadState::default()),
        }
    }

    fn try_begin_attach(&self, visible: bool) -> Option<u64> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.active_attach_generation.is_some() {
            if visible {
                st.attach_visible = true;
            }
            return None;
        }
        st.generation = st.generation.wrapping_add(1);
        st.active_attach_generation = Some(st.generation);
        st.attach_visible = visible;
        st.attach_ready_generation = 0;
        st.pending.clear();
        Some(st.generation)
    }

    fn is_current_attach_generation(&self, generation: u64) -> bool {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.active_attach_generation == Some(generation) && st.generation == generation
    }

    fn finish_attach(&self, generation: u64, succeeded: bool) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.active_attach_generation == Some(generation) {
            st.active_attach_generation = None;
        }
        if !succeeded && st.generation == generation {
            st.generation = st.generation.wrapping_add(1);
            st.attach_ready_generation = 0;
            st.pending.clear();
        }
    }

    fn set_visible(&self, visible: bool) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.attach_visible = visible;
    }

    fn upgrade_visible(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.attach_visible = true;
    }

    fn effective_visible(&self, generation: u64) -> bool {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.generation == generation {
            st.attach_visible
        } else {
            false
        }
    }

    fn invalidate(&self) -> u64 {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.generation = st.generation.wrapping_add(1);
        st.active_attach_generation = None;
        st.attach_ready_generation = 0;
        st.pending.clear();
        st.generation
    }

    fn deliver(&self, generation: u64, script: String) -> bool {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.generation != generation {
            return false;
        }
        let visible = st.attach_visible;
        st.pending.push_back(PreloadReady {
            generation,
            script,
            visible,
        });
        true
    }

    fn mark_attach_ready(&self, generation: u64) -> Option<PreloadReady> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.generation != generation {
            return None;
        }
        st.attach_ready_generation = generation;
        let visible = st.attach_visible;
        while let Some(mut item) = st.pending.pop_front() {
            if item.generation == generation {
                item.visible = visible;
                return Some(item);
            }
        }
        None
    }

    fn take_ready(&self) -> Option<PreloadReady> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let active_gen = st.generation;
        let ready_gen = st.attach_ready_generation;
        let visible = st.attach_visible;
        while let Some(front) = st.pending.front() {
            if front.generation != active_gen {
                st.pending.pop_front();
            } else if ready_gen == active_gen {
                let mut item = st.pending.pop_front()?;
                item.visible = visible;
                return Some(item);
            } else {
                return None;
            }
        }
        None
    }
}

struct WindowState {
    controller: Rc<RefCell<Option<ICoreWebView2Controller>>>,
    webview: Rc<RefCell<Option<ICoreWebView2>>>,
    webview_3: RefCell<Option<ICoreWebView2_3>>,
    webview_19: RefCell<Option<ICoreWebView2_19>>,
    environment: Rc<RefCell<Option<ICoreWebView2Environment>>>,
    rpc_handler: Arc<dyn Fn(&RpcRequest) -> RpcResponse + Send + Sync>,
    lane_classifier: RpcLaneClassifier,
    dynamic_handler: Option<Arc<DynamicRouteHandler>>,
    virtual_origin: &'static str,
    debug: bool,
    event_queue: Arc<Mutex<VecDeque<String>>>,
    event_pump_scheduled: Arc<AtomicBool>,
    events_accepted: Arc<AtomicBool>,
    canvas: RefCell<CanvasHostState>,
    webview_memory_low: Cell<bool>,
    activate_focus_moved: Cell<bool>,
    last_controller_bounds: Cell<Option<RECT>>,
    hotkey_main: Arc<Mutex<String>>,
    hotkey_qc: Arc<Mutex<String>>,
    tray_resident: Arc<AtomicBool>,
    data_dir: PathBuf,
    perf_params: Option<serde_json::Value>,
    idle_detach_ms: u32,
    detach_commit_ms: u32,
    close_handshake: CloseHandshake,
    hide_suspend: HideSuspendCoordinator,
    pre_suspend_trim: PreSuspendTrimHandshake,
    detach_guard: Option<DetachGuard>,
    on_detach: Arc<Mutex<Option<DetachCallback>>>,
    task_guard: ActiveTaskGuard,
    rpc_pool: Arc<Mutex<Option<Arc<RpcWorkerPool>>>>,
    resource_pool: Arc<Mutex<Option<Arc<ResourceWorkerPool>>>>,
    pending_resources: Rc<RefCell<HashMap<u64, PendingResource>>>,
    completed_resources: Arc<Mutex<VecDeque<CompletedResource>>>,
    resource_pump_scheduled: Arc<AtomicBool>,
    next_resource_id: Rc<Cell<u64>>,
    com_tokens: Rc<RefCell<Option<ComEventTokens>>>,
    preload: Arc<PreloadCoordinator>,
    nav_ready: Arc<AtomicBool>,
    frontend_ready: Arc<FrontendReadySignal>,
    event_sender: Rc<RefCell<Option<EventSender>>>,
    early_input: RefCell<EarlyStartupInput>,
    reattach_cache: Arc<Mutex<CachedReattachState>>,
    boot_membrane_traced: Cell<bool>,
    startup_t0: std::time::Instant,
    startup_preload_rx: RefCell<Option<mpsc::Receiver<String>>>,
    pending_attach_on_env_ready: Cell<bool>,
    startup_error: Rc<RefCell<Option<String>>>,
}

impl WindowState {
    fn build_cached_preload_seed(&self) -> PreloadSeed {
        let cache = self
            .reattach_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        cache.build_preload_seed(self.perf_params.clone())
    }
}

pub(crate) const BOOT_MEMBRANE_MAX_PREVIEW_BYTES: usize = 8192;

const fn bgr_colorref(r: u8, g: u8, b: u8) -> COLORREF {
    COLORREF((r as u32) | ((g as u32) << 8) | ((b as u32) << 16))
}

/// Parses `#rgb`, `#rrggbb`, or `rrggbb` into `(r, g, b)`. Matches `appearance.js` `normHex`.
fn parse_hex_rgb(raw: &str) -> Option<(u8, u8, u8)> {
    let s = raw.trim();
    let hex = s.strip_prefix('#').unwrap_or(s);
    if !hex.is_ascii() {
        return None;
    }
    match hex.len() {
        3 => {
            let bytes = hex.as_bytes();
            let nibble = |b: u8| -> Option<u8> {
                match b {
                    b'0'..=b'9' => Some(b - b'0'),
                    b'a'..=b'f' => Some(b - b'a' + 10),
                    b'A'..=b'F' => Some(b - b'A' + 10),
                    _ => None,
                }
            };
            let r = nibble(bytes[0])?;
            let g = nibble(bytes[1])?;
            let b = nibble(bytes[2])?;
            Some((r * 17, g * 17, b * 17))
        }
        6 => {
            let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
            let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
            let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
            Some((r, g, b))
        }
        _ => None,
    }
}

/// Derives the ink status bar colour from a custom accent hex, matching `appearance.js` `customAccent`.
fn custom_ink_statusbar_rgb(hex: &str) -> Option<(u8, u8, u8)> {
    let (r8, g8, b8) = parse_hex_rgb(hex)?;
    let r = r8 as f64 / 255.0;
    let g = g8 as f64 / 255.0;
    let b = b8 as f64 / 255.0;
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let l = (max + min) / 2.0;
    let (h, s) = if (max - min).abs() > f64::EPSILON {
        let d = max - min;
        let sat = if l > 0.5 {
            d / (2.0 - max - min)
        } else {
            d / (max + min)
        };
        let hue = if (max - r).abs() <= f64::EPSILON {
            (g - b) / d + if g < b { 6.0 } else { 0.0 }
        } else if (max - g).abs() <= f64::EPSILON {
            (b - r) / d + 2.0
        } else {
            (r - g) / d + 4.0
        };
        (hue * 60.0, sat)
    } else {
        (0.0, 0.0)
    };

    let hsl_to_rgb = |hue: f64, sat: f64, light: f64| -> (u8, u8, u8) {
        let c = (1.0 - (2.0 * light - 1.0).abs()) * sat;
        let hp = ((hue % 360.0) + 360.0) % 360.0 / 60.0;
        let x = c * (1.0 - ((hp % 2.0) - 1.0).abs());
        let (rr, gg, bb) = if hp < 1.0 {
            (c, x, 0.0)
        } else if hp < 2.0 {
            (x, c, 0.0)
        } else if hp < 3.0 {
            (0.0, c, x)
        } else if hp < 4.0 {
            (0.0, x, c)
        } else if hp < 5.0 {
            (x, 0.0, c)
        } else {
            (c, 0.0, x)
        };
        let m = light - c / 2.0;
        (
            ((rr + m) * 255.0).round().clamp(0.0, 255.0) as u8,
            ((gg + m) * 255.0).round().clamp(0.0, 255.0) as u8,
            ((bb + m) * 255.0).round().clamp(0.0, 255.0) as u8,
        )
    };

    let rel_lum = |rgb: (u8, u8, u8)| -> f64 {
        let lin = |v: u8| -> f64 {
            let c = v as f64 / 255.0;
            if c <= 0.03928 {
                c / 12.92
            } else {
                ((c + 0.055) / 1.055).powf(2.4)
            }
        };
        0.2126 * lin(rgb.0) + 0.7152 * lin(rgb.1) + 0.0722 * lin(rgb.2)
    };

    let sat = (s * 0.45).min(0.5);
    let mut x = 0.2_f64;
    let mut rgb = hsl_to_rgb(h, sat, x);
    for _ in 0..100 {
        rgb = hsl_to_rgb(h, sat, x);
        let contrast = (1.0 + 0.05) / (rel_lum(rgb) + 0.05);
        if contrast >= 7.0 {
            return Some(rgb);
        }
        let next = x - 0.01;
        if next < 0.02 {
            return Some(rgb);
        }
        x = next;
    }
    Some(rgb)
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct BootMembranePalette {
    dark_title_bar: bool,
    bg_editor: COLORREF,
    bg_header: COLORREF,
    bg_statusbar: COLORREF,
    fg_editor: COLORREF,
    fg_muted: COLORREF,
    fg_statusbar: COLORREF,
    fg_caret: COLORREF,
    webview_bg: COREWEBVIEW2_COLOR,
}

impl BootMembranePalette {
    fn from_config_value(val: Option<&serde_json::Value>) -> Self {
        let look = val
            .and_then(|v| v.pointer("/appearance/look"))
            .and_then(|v| v.as_str())
            .unwrap_or("ink");
        let legacy_theme = val
            .and_then(|v| v.pointer("/general/theme"))
            .and_then(|v| v.as_str())
            .filter(|t| matches!(*t, "olive" | "blue" | "forest" | "charcoal"));
        let raw_accent = val
            .and_then(|v| v.pointer("/appearance/accent"))
            .and_then(|v| v.as_str());
        let custom_statusbar_rgb = if raw_accent == Some("custom") {
            val.and_then(|v| v.pointer("/appearance/accentCustom"))
                .and_then(|v| v.as_str())
                .and_then(custom_ink_statusbar_rgb)
        } else {
            None
        };
        let accent = if custom_statusbar_rgb.is_some() {
            "custom"
        } else {
            raw_accent
                .filter(|a| matches!(*a, "olive" | "blue" | "forest" | "charcoal" | "vermilion"))
                .or(legacy_theme)
                .unwrap_or("olive")
        };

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
                "custom" => {
                    let (r, g, b) = custom_statusbar_rgb.unwrap_or((0x3B, 0x44, 0x2B));
                    (bgr_colorref(r, g, b), bgr_colorref(0xFF, 0xFF, 0xFF))
                }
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
struct BootMembraneSnapshot {
    title: String,
    content: String,
    palette: BootMembranePalette,
    font_px: i32,
}

impl BootMembraneSnapshot {
    fn clear_text_buffers(&mut self) {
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
struct FileMetaStamp {
    exists: bool,
    modified: Option<std::time::SystemTime>,
    len: u64,
}

impl FileMetaStamp {
    fn from_metadata(meta: &std::fs::Metadata) -> Self {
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

    fn from_file(file: &std::fs::File) -> Self {
        match file.metadata() {
            Ok(meta) => Self::from_metadata(&meta),
            Err(_) => Self::default(),
        }
    }

    fn from_path(path: &std::path::Path) -> Self {
        match std::fs::metadata(path) {
            Ok(meta) => Self::from_metadata(&meta),
            Err(_) => Self::default(),
        }
    }
}

#[derive(Debug, Clone)]
struct CachedReattachState {
    config_json: Option<String>,
    config_meta: FileMetaStamp,
    session_meta: FileMetaStamp,
    restore_session: bool,
    boot_membrane: BootMembraneSnapshot,
    ext_roots: Option<crate::ext_store::ExtRoots>,
    ext_flags: Option<serde_json::Value>,
}

impl Default for CachedReattachState {
    fn default() -> Self {
        Self {
            config_json: None,
            config_meta: FileMetaStamp::default(),
            session_meta: FileMetaStamp::default(),
            restore_session: true,
            boot_membrane: BootMembraneSnapshot::default(),
            ext_roots: None,
            ext_flags: None,
        }
    }
}

fn parse_font_px_from_config_value(cfg_val: Option<&serde_json::Value>) -> i32 {
    cfg_val
        .and_then(|v| v.pointer("/general/fontSize"))
        .and_then(|v| v.as_i64())
        .map(|px| px.clamp(10, 32) as i32)
        .unwrap_or(14)
}

fn parse_restore_session_from_config_value(cfg_val: Option<&serde_json::Value>) -> bool {
    cfg_val
        .and_then(|v| v.pointer("/general/restoreSession"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
}

impl CachedReattachState {
    fn from_startup(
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
            ext_roots: None,
            ext_flags: None,
        }
    }

    fn set_ext_cache(
        &mut self,
        ext_roots: crate::ext_store::ExtRoots,
        ext_flags: serde_json::Value,
    ) {
        self.ext_roots = Some(ext_roots);
        self.ext_flags = Some(ext_flags);
    }

    fn apply_config_raw(&mut self, raw_json: &str, config_meta: FileMetaStamp) {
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

    fn apply_session_preview(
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

    fn build_preload_seed(&self, perf_params: Option<serde_json::Value>) -> PreloadSeed {
        PreloadSeed {
            config_json: Some(self.config_json.clone()),
            session_json: None,
            perf_params: Some(perf_params),
            ext_flags: self.ext_flags.clone(),
            defer_session: true,
        }
    }
}

#[derive(Debug, Default)]
struct ReattachRefreshOutcome {
    config_changed: Option<serde_json::Value>,
    boot_membrane_updated: bool,
}

/// Checks `config.json`, `session.json`, and extension flags off the UI thread and refreshes
/// cached reattach state only when an external disk modification occurred while detached.
fn refresh_reattach_cache_if_stale(
    data_dir: &std::path::Path,
    reattach_cache: &Mutex<CachedReattachState>,
    tray_resident: &AtomicBool,
) -> ReattachRefreshOutcome {
    let (
        expected_cfg_meta,
        expected_sess_meta,
        cached_restore_session,
        cached_ext_roots,
        expected_ext_flags,
    ) = {
        let cache = reattach_cache.lock().unwrap_or_else(|e| e.into_inner());
        (
            cache.config_meta.clone(),
            cache.session_meta.clone(),
            cache.restore_session,
            cache.ext_roots.clone(),
            cache.ext_flags.clone(),
        )
    };

    let cur_cfg_meta = FileMetaStamp::from_path(&data_dir.join("config.json"));
    let cur_sess_meta = FileMetaStamp::from_path(&data_dir.join("session.json"));
    let cfg_changed = cur_cfg_meta != expected_cfg_meta;
    let sess_changed = cur_sess_meta != expected_sess_meta;

    let ext_roots_missing = cached_ext_roots.is_none();
    let ext_roots = cached_ext_roots.unwrap_or_else(|| {
        crate::ext_store::ExtRoots::new(
            crate::ext_store::portable_dir_from_exe(),
            data_dir.to_path_buf(),
            crate::ext_store::safe_mode_from_args(),
        )
    });
    let refreshed_ext_flags = ext_roots.preload_ext_flags();
    let ext_changed = expected_ext_flags.as_ref() != Some(&refreshed_ext_flags);

    if !cfg_changed && !sess_changed && !ext_changed && !ext_roots_missing {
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
    if cache.ext_roots.is_none() {
        cache.ext_roots = Some(ext_roots);
    }
    if ext_changed && cache.ext_flags == expected_ext_flags {
        cache.ext_flags = Some(refreshed_ext_flags);
    }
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

fn spawn_async_reattach_cache_refresh(hwnd: HWND, state: &WindowState) {
    let data_dir = state.data_dir.clone();
    let reattach_cache = Arc::clone(&state.reattach_cache);
    let tray_resident = Arc::clone(&state.tray_resident);
    let event_queue = Arc::clone(&state.event_queue);
    let event_pump_scheduled = Arc::clone(&state.event_pump_scheduled);
    let events_accepted = Arc::clone(&state.events_accepted);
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
                enqueue_event_and_schedule(
                    &event_queue,
                    &event_pump_scheduled,
                    &events_accepted,
                    json,
                    || unsafe {
                        let _ = PostMessageW(
                            Some(HWND(hwnd_raw as *mut _)),
                            WM_APP_PUSH_EVENT,
                            WPARAM(0),
                            LPARAM(0),
                        );
                    },
                );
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
struct BootMembraneView {
    title: String,
    first_line_number: usize,
    lines: Vec<String>,
    pending_voice: bool,
}

struct StartupBootMembrane {
    snapshot: BootMembraneSnapshot,
    session_meta: FileMetaStamp,
    session_json: Option<Option<String>>,
}

fn read_boot_membrane_snapshot(
    data_dir: &std::path::Path,
    cfg_val: Option<&serde_json::Value>,
    startup_file: Option<&std::path::Path>,
) -> StartupBootMembrane {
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
        let content = syki_core::storage::NoteFileStore::read_note_preview(
            file_path,
            BOOT_MEMBRANE_MAX_PREVIEW_BYTES,
        )
        .unwrap_or_default();
        return StartupBootMembrane {
            snapshot: BootMembraneSnapshot {
                title,
                content,
                palette,
                font_px,
            },
            session_meta: FileMetaStamp::default(),
            session_json: None,
        };
    }

    if restore_session {
        let loaded = syki_core::storage::SessionStore::new(data_dir.join("session.json"))
            .load_active_tab_preview_with_metadata_and_raw(BOOT_MEMBRANE_MAX_PREVIEW_BYTES);
        let session_meta = loaded
            .metadata
            .as_ref()
            .map(FileMetaStamp::from_metadata)
            .unwrap_or_default();
        let (title, content) = loaded
            .preview
            .unwrap_or_else(|| ("Untitled".to_string(), String::new()));
        return StartupBootMembrane {
            snapshot: BootMembraneSnapshot {
                title,
                content,
                palette,
                font_px,
            },
            session_meta,
            session_json: Some(loaded.raw_json),
        };
    }

    StartupBootMembrane {
        snapshot: BootMembraneSnapshot {
            title: "Untitled".to_string(),
            content: String::new(),
            palette,
            font_px,
        },
        session_meta: FileMetaStamp::default(),
        session_json: None,
    }
}

fn compose_boot_membrane_view(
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

fn scale_dpi_px(px: i32, dpi: u32) -> i32 {
    ((px * dpi as i32) + 48) / 96
}

fn draw_utf16_text_if_non_empty<F>(text: &str, draw: F) -> bool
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

unsafe fn draw_boot_membrane_text(
    hdc: HDC,
    text: &str,
    rc: &mut RECT,
    format: DRAW_TEXT_FORMAT,
) -> bool {
    draw_utf16_text_if_non_empty(text, |wide| {
        let _ = DrawTextW(hdc, wide, rc, format);
    })
}

unsafe fn paint_boot_membrane(hwnd: HWND, hdc: HDC, state: &WindowState) {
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
struct EarlyStartupInput {
    chars: String,
    high_surrogate: Option<u16>,
    pending_voice: bool,
    pending_new_tab: bool,
}

impl EarlyStartupInput {
    fn push_utf16_unit(&mut self, unit: u16) {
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

    fn clear(&mut self) {
        self.chars.clear();
        self.high_surrogate = None;
        self.pending_voice = false;
        self.pending_new_tab = false;
    }

    fn take_payload_json(&mut self) -> Option<String> {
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

fn run_app_ready_reveal_and_flush(
    should_reveal: bool,
    early_input: &RefCell<EarlyStartupInput>,
    event_queue: &Mutex<VecDeque<String>>,
    event_pump_scheduled: &AtomicBool,
    events_accepted: &AtomicBool,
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
            events_accepted,
            ev_json,
            on_post_event_pump,
        );
    }
    should_reveal
}

unsafe fn flush_early_startup_and_reveal(hwnd: HWND) {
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
        &st.events_accepted,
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

const DEFAULT_BROWSER_ARGS: &str = concat!(
    "--disable-background-networking ",
    "--disable-component-update ",
    "--no-pings ",
    "--no-first-run ",
    "--disable-sync ",
    "--disable-extensions ",
    "--disable-default-apps ",
    "--disable-features=Translate,msSmartScreenProtection,OptimizationHints,MediaRouter,CalculateNativeWinOcclusion,AutofillServerCommunication",
);

fn load_perf_params_value() -> Option<serde_json::Value> {
    let candidates: Vec<PathBuf> = [
        std::env::var_os("SYKI_PERF_PARAMS_FILE").map(PathBuf::from),
        std::env::current_exe().ok().and_then(|exe| {
            let dir = exe.parent()?;
            let local = dir.join("config").join("perf_params.json");
            if local.exists() {
                return Some(local);
            }
            // Dev layout: target/{debug,release}/syki.exe -> ../../config/perf_params.json
            let repo = dir
                .parent()?
                .parent()?
                .join("config")
                .join("perf_params.json");
            if repo.exists() {
                return Some(repo);
            }
            None
        }),
    ]
    .into_iter()
    .flatten()
    .collect();

    for path in candidates {
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        if let Some(params) = val.get("params") {
            return Some(params.clone());
        }
        return Some(val);
    }
    None
}

static PERF_EVENT_INSTANCE_ID: Mutex<Option<String>> = Mutex::new(None);

fn sanitize_perf_instance_id(raw: &str) -> String {
    let clean: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if clean.is_empty() {
        "primary".to_string()
    } else {
        clean
    }
}

/// Computes the instance-scoped Win32 named event path for a lifecycle phase.
pub fn perf_event_name(instance_id: &str, phase: &str) -> String {
    let clean = sanitize_perf_instance_id(instance_id);
    format!(r"Local\syki-perf-{clean}-{phase}")
}

fn perf_trace_file_if_enabled() -> Option<String> {
    let trace_path = std::env::var("SYKI_PERF_TRACE_FILE").ok()?;
    let trimmed = trace_path.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Registers the instance ID used for opt-in Win32 perf lifecycle events.
/// No-ops immediately when `SYKI_PERF_TRACE_FILE` is unset.
pub fn init_perf_event_instance(instance_id: &str) {
    if perf_trace_file_if_enabled().is_none() {
        return;
    }
    let clean = sanitize_perf_instance_id(instance_id);
    if let Ok(mut guard) = PERF_EVENT_INSTANCE_ID.lock() {
        *guard = Some(clean);
    }
}

fn current_perf_instance_id() -> String {
    if let Ok(guard) = PERF_EVENT_INSTANCE_ID.lock() {
        if let Some(ref id) = *guard {
            return id.clone();
        }
    }
    let raw = std::env::var("SYKI_INSTANCE_ID").unwrap_or_else(|_| "syki-sok-main".to_string());
    sanitize_perf_instance_id(&raw)
}

fn is_signaled_lifecycle_phase(phase: &str) -> bool {
    matches!(phase, "app_ready" | "suspended" | "detached")
}

/// Signals an existing instance-scoped Win32 named event for `phase` when
/// `SYKI_PERF_TRACE_FILE` is set. Returns `true` if a listener's event was opened
/// and signaled; always returns `false` with zero Win32 calls when tracing is unset.
pub fn signal_perf_lifecycle_event(phase: &str) -> bool {
    if perf_trace_file_if_enabled().is_none() || !is_signaled_lifecycle_phase(phase) {
        return false;
    }
    let instance_id = current_perf_instance_id();
    let name = perf_event_name(&instance_id, phase);
    let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let Ok(handle) = OpenEventW(EVENT_MODIFY_STATE, false, PCWSTR(wide.as_ptr())) else {
            return false;
        };
        let ok = SetEvent(handle).is_ok();
        let _ = CloseHandle(handle);
        ok
    }
}

pub fn write_perf_trace_event(phase: &str, elapsed_ms: f64) {
    let Some(trace_path) = perf_trace_file_if_enabled() else {
        return;
    };
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(trace_path)
    {
        let _ = writeln!(f, r#"{{"phase":"{}","ms":{:.2}}}"#, phase, elapsed_ms);
    }
    if is_signaled_lifecycle_phase(phase) {
        let _ = signal_perf_lifecycle_event(phase);
    }
}

fn write_boot_asset_perf_trace(rel_path: &str, startup_t0: std::time::Instant) {
    if rel_path.is_empty() || rel_path == "index.html" {
        write_perf_trace_event("html_req", startup_t0.elapsed().as_secs_f64() * 1000.0);
    } else if rel_path == "__boot_bundle.js" {
        write_perf_trace_event("js_req", startup_t0.elapsed().as_secs_f64() * 1000.0);
    }
}

fn client_rect_of(hwnd: HWND) -> RECT {
    let mut rect = RECT::default();
    unsafe {
        let _ = GetClientRect(hwnd, &mut rect);
    }
    rect
}

fn reason_phrase_for(status: u16) -> &'static str {
    match status {
        200 => "OK",
        304 => "Not Modified",
        403 => "Forbidden",
        404 => "Not Found",
        413 => "Payload Too Large",
        500 => "Internal Server Error",
        _ => "Status",
    }
}

#[derive(Clone, Default)]
struct PreloadSeed {
    config_json: Option<Option<String>>,
    session_json: Option<Option<String>>,
    perf_params: Option<Option<serde_json::Value>>,
    ext_flags: Option<serde_json::Value>,
    defer_session: bool,
}

const PREPAINT_PRELOAD_HOOK_PATHS: [&str; 2] = ["/__boot_head.js", "/js/boot_look.js"];

fn load_prepaint_preload_hooks_js() -> String {
    crate::assets::decode_coordinated_utf8_assets(&PREPAINT_PRELOAD_HOOK_PATHS)
}

fn prepaint_preload_hooks_js() -> &'static str {
    static HOOKS: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    HOOKS.get_or_init(load_prepaint_preload_hooks_js)
}

fn build_preload_script_with_seed(
    data_dir: &std::path::Path,
    seed: Option<&PreloadSeed>,
) -> String {
    let config_val = match seed.and_then(|s| s.config_json.as_ref()) {
        Some(cached) => cached.clone(),
        None => std::fs::read_to_string(data_dir.join("config.json"))
            .ok()
            .and_then(|raw| {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return None;
                }
                serde_json::from_str::<serde_json::Value>(trimmed).ok()?;
                Some(raw)
            }),
    };
    let session_val = if seed.is_some_and(|s| s.defer_session) {
        None
    } else {
        match seed.and_then(|s| s.session_json.as_ref()) {
            Some(Some(cached_raw)) => {
                syki_core::storage::SessionStore::new(data_dir.join("session.json"))
                    .reassemble_valid_value(cached_raw)
                    .ok()
                    .flatten()
            }
            Some(None) => None,
            None => syki_core::storage::SessionStore::new(data_dir.join("session.json"))
                .load_valid_value()
                .ok()
                .flatten(),
        }
    };
    let ext_flags = match seed.and_then(|s| s.ext_flags.as_ref()) {
        Some(cached) => cached.clone(),
        None => crate::ext_store::ExtRoots::new(
            crate::ext_store::portable_dir_from_exe(),
            data_dir.to_path_buf(),
            crate::ext_store::safe_mode_from_args(),
        )
        .preload_ext_flags(),
    };
    let perf_params = match seed.and_then(|s| s.perf_params.as_ref()) {
        Some(cached) => cached.clone(),
        None => load_perf_params_value(),
    };
    let payload = serde_json::json!({
        "config": config_val,
        "session": session_val,
        "caps": {
            "os": "win32",
            "nativeImeSwitch": true,
            "tray": true,
            "globalHotkey": true,
            "aiOcr": true
        },
        "ext": ext_flags,
        "perf": perf_params
    });
    let hooks = prepaint_preload_hooks_js();
    format!("window.__sykiPreload = {payload};\n{hooks}")
}

const WEB_RESOURCE_FILTER_PATTERNS: [&str; 4] = ["https://*", "http://*", "ws://*", "wss://*"];

#[cfg(test)]
fn build_response_headers(status: u16, mime: &str, rel_path: &str) -> String {
    build_response_headers_with_meta(status, mime, rel_path, None, None, None)
}

fn build_response_headers_with_meta(
    status: u16,
    mime: &str,
    rel_path: &str,
    etag: Option<&str>,
    last_modified: Option<&str>,
    content_length: Option<u64>,
) -> String {
    let route = rel_path
        .split('?')
        .next()
        .unwrap_or("")
        .trim_start_matches('/');
    let is_revalidatable =
        (status == 200 || status == 304) && (route == "api/image" || route.starts_with("__ext/"));
    let mut headers = if route == "api/image" {
        let cache_hdr = if is_revalidatable {
            "private, max-age=0, must-revalidate"
        } else {
            "no-store"
        };
        format!(
            "Content-Type: {mime}\r\nCache-Control: {cache_hdr}\r\nContent-Security-Policy: {}\r\nX-Content-Type-Options: nosniff",
            syki_core::webview_csp::SVG_CONTENT_SECURITY_POLICY
        )
    } else {
        let is_immutable_asset = crate::ext_store::is_immutable_virtual_asset(status, route);
        let cache_hdr = if is_immutable_asset {
            "public, max-age=31536000, immutable"
        } else if is_revalidatable {
            "private, max-age=0, must-revalidate"
        } else {
            "no-store"
        };
        if status == 200 && (route.is_empty() || route == "index.html") {
            format!(
                "Content-Type: {mime}\r\nCache-Control: {cache_hdr}\r\nContent-Security-Policy: {}\r\nX-Content-Type-Options: nosniff",
                crate::ext_store::content_security_policy()
            )
        } else if route.starts_with("__ext/") && mime == "image/svg+xml" {
            format!(
                "Content-Type: {mime}\r\nCache-Control: {cache_hdr}\r\nContent-Security-Policy: {}\r\nX-Content-Type-Options: nosniff",
                syki_core::webview_csp::SVG_CONTENT_SECURITY_POLICY
            )
        } else if syki_core::webview_csp::is_worker_csp_script(route, mime) {
            format!(
                "Content-Type: {mime}\r\nCache-Control: {cache_hdr}\r\nContent-Security-Policy: {}\r\nX-Content-Type-Options: nosniff",
                crate::ext_store::worker_content_security_policy()
            )
        } else {
            format!(
                "Content-Type: {mime}\r\nCache-Control: {cache_hdr}\r\nX-Content-Type-Options: nosniff"
            )
        }
    };
    if let Some(tag) = etag {
        headers.push_str("\r\nETag: ");
        headers.push_str(tag);
    }
    if let Some(lm) = last_modified {
        headers.push_str("\r\nLast-Modified: ");
        headers.push_str(lm);
    }
    if status != 304 {
        if let Some(len) = content_length {
            headers.push_str("\r\nContent-Length: ");
            headers.push_str(&len.to_string());
        }
    }
    headers
}

/// Parses `general.trayResident` from a JSON config payload (default `true`).
pub(crate) fn parse_tray_resident_from_json(raw: &str) -> bool {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(raw) else {
        return true;
    };
    val.get("general")
        .and_then(|g| g.get("trayResident"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
}

struct StartupConfigSnapshot {
    raw_json: Option<String>,
    parsed_val: Option<serde_json::Value>,
    config_meta: FileMetaStamp,
    main_hk: String,
    qc_hk: String,
    idle_detach_ms: u32,
    tray_resident: bool,
}

fn read_startup_config_snapshot(data_dir: &std::path::Path) -> StartupConfigSnapshot {
    use std::io::Read as _;

    let (raw_json, val, config_meta) = match std::fs::File::open(data_dir.join("config.json")) {
        Ok(mut file) => {
            let meta = FileMetaStamp::from_file(&file);
            let mut raw = String::new();
            match file.read_to_string(&mut raw) {
                Ok(_) => {
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        (None, None, meta)
                    } else if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(trimmed) {
                        (Some(raw), Some(parsed), meta)
                    } else {
                        (None, None, meta)
                    }
                }
                Err(_) => (None, None, meta),
            }
        }
        Err(_) => (None, None, FileMetaStamp::default()),
    };
    let main_hk = val
        .as_ref()
        .and_then(|v| v.pointer("/shortcuts/globalSummon"))
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| "Ctrl+Alt+M".to_string());
    let qc_hk = val
        .as_ref()
        .and_then(|v| v.pointer("/shortcuts/quickCapture"))
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| "Ctrl+Shift+Q".to_string());
    let idle_detach_ms = std::env::var("SYKI_IDLE_DETACH_MS")
        .ok()
        .and_then(|s| s.parse::<u32>().ok())
        .or_else(|| {
            val.as_ref()
                .and_then(|v| v.pointer("/webView/idleDetachMs"))
                .and_then(|v| v.as_u64())
                .map(|ms| ms.min(u32::MAX as u64) as u32)
        })
        .unwrap_or(300_000);
    let tray_resident = val
        .as_ref()
        .and_then(|v| v.pointer("/general/trayResident"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    StartupConfigSnapshot {
        raw_json,
        parsed_val: val,
        config_meta,
        main_hk,
        qc_hk,
        idle_detach_ms,
        tray_resident,
    }
}

fn set_webview_memory_low(wv19: Option<&ICoreWebView2_19>, low: bool) {
    if let Some(wv19) = wv19 {
        let level = if low {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
        } else {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
        };
        let _ = unsafe { wv19.SetMemoryUsageTargetLevel(level) };
    }
}

fn resume_webview(wv3: Option<&ICoreWebView2_3>, wv19: Option<&ICoreWebView2_19>) {
    set_webview_memory_low(wv19, false);
    if let Some(wv3) = wv3 {
        let _ = unsafe { wv3.Resume() };
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SuspendCompletionOutcome {
    traced_suspended: bool,
    trimmed_working_set: bool,
}

fn run_suspend_completion_step(
    current_gen: u64,
    expected_gen: u64,
    on_trace_suspended: impl FnOnce(),
) -> SuspendCompletionOutcome {
    if should_run_suspend_completion(current_gen, expected_gen) {
        on_trace_suspended();
        SuspendCompletionOutcome {
            traced_suspended: true,
            trimmed_working_set: false,
        }
    } else {
        SuspendCompletionOutcome {
            traced_suspended: false,
            trimmed_working_set: false,
        }
    }
}

fn suspend_webview_low_memory(
    wv3: Option<&ICoreWebView2_3>,
    wv19: Option<&ICoreWebView2_19>,
    t0: std::time::Instant,
    suspend_generation: Arc<AtomicU64>,
    expected_gen: u64,
) {
    set_webview_memory_low(wv19, true);
    if let Some(wv3) = wv3 {
        let gen_cb = Arc::clone(&suspend_generation);
        let handler = TrySuspendCompletedHandler::create(Box::new(move |_hr, _is_suspended| {
            run_suspend_completion_step(gen_cb.load(Ordering::Acquire), expected_gen, || {
                write_perf_trace_event("suspended", t0.elapsed().as_secs_f64() * 1000.0);
            });
            Ok(())
        }));
        if unsafe { wv3.TrySuspend(&handler) }.is_err() {
            run_suspend_completion_step(
                suspend_generation.load(Ordering::Acquire),
                expected_gen,
                || {
                    write_perf_trace_event("suspended", t0.elapsed().as_secs_f64() * 1000.0);
                },
            );
        }
    } else {
        run_suspend_completion_step(
            suspend_generation.load(Ordering::Acquire),
            expected_gen,
            || {
                write_perf_trace_event("suspended", t0.elapsed().as_secs_f64() * 1000.0);
            },
        );
    }
}

fn create_detach_guard(task_guard: &ActiveTaskGuard) -> DetachGuard {
    let g = task_guard.clone();
    Arc::new(move || g.is_active())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IdleDetachDecision {
    RescheduleIdle,
    FlushAndArmCommit,
    NoOp,
}

fn run_idle_detach_step(
    busy: bool,
    has_webview: bool,
    idle_detach_ms: u32,
    mut on_resume: impl FnMut(),
    mut on_post_flush: impl FnMut(),
    mut on_arm_commit: impl FnMut(),
    mut on_reschedule_idle: impl FnMut(),
) -> IdleDetachDecision {
    if busy {
        if idle_detach_ms > 0 {
            on_reschedule_idle();
        }
        IdleDetachDecision::RescheduleIdle
    } else if has_webview {
        on_resume();
        on_post_flush();
        on_arm_commit();
        IdleDetachDecision::FlushAndArmCommit
    } else {
        IdleDetachDecision::NoOp
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DetachCommitDecision {
    AbortedBusy,
    Committed,
}

fn run_detach_commit_step(
    busy: bool,
    has_webview: bool,
    idle_detach_ms: u32,
    mut on_resuspend: impl FnMut(),
    mut on_reschedule_idle: impl FnMut(),
    mut on_commit: impl FnMut(),
) -> DetachCommitDecision {
    if busy {
        if has_webview {
            on_resuspend();
        }
        if idle_detach_ms > 0 {
            on_reschedule_idle();
        }
        DetachCommitDecision::AbortedBusy
    } else {
        on_commit();
        DetachCommitDecision::Committed
    }
}

fn invoke_detach_callback(slot: &Mutex<Option<DetachCallback>>) {
    let cb = slot.lock().ok().and_then(|guard| guard.clone());
    if let Some(cb) = cb {
        cb();
    }
}

fn run_detach_trim_step(is_detached: bool, on_trim_async: impl FnOnce()) -> bool {
    if is_detached {
        on_trim_async();
        true
    } else {
        false
    }
}

fn reap_local_ai_sidecars_on_hide() {
    crate::ghost::reap_ghost_server_if_idle_async();
    crate::decision::reap_decision_server_if_idle_async();
    crate::lite_sidecar::reap_lite_server_if_idle_async();
}

fn commit_hide_suspend(hwnd: HWND, state: &WindowState, t0: std::time::Instant) {
    if state.close_handshake.is_closing() {
        return;
    }
    unsafe {
        let _ = KillTimer(Some(hwnd), TIMER_HIDE_SUSPEND);
        let _ = KillTimer(Some(hwnd), TIMER_PRE_SUSPEND_TRIM);
    }
    state.canvas.borrow_mut().suspend();
    if state.webview.borrow().is_some() {
        let wv3 = state.webview_3.borrow().clone();
        let wv19 = state.webview_19.borrow().clone();
        state.webview_memory_low.set(true);
        let expected_gen = state.hide_suspend.advance_suspend_generation();
        let gen_handle = state.hide_suspend.suspend_generation_handle();
        suspend_webview_low_memory(wv3.as_ref(), wv19.as_ref(), t0, gen_handle, expected_gen);
    } else {
        state.webview_memory_low.set(false);
        trim_working_set_async();
        write_perf_trace_event("suspended", t0.elapsed().as_secs_f64() * 1000.0);
    }
    if state.idle_detach_ms > 0 {
        unsafe {
            let _ = SetTimer(Some(hwnd), TIMER_IDLE_DETACH, state.idle_detach_ms, None);
        }
    }
}

fn begin_pre_suspend_trim(hwnd: HWND, state: &WindowState, t0: std::time::Instant) {
    let wv_opt = state.webview.borrow().clone();
    let canvas_state = state.canvas.borrow().state();
    run_pre_suspend_trim_step(
        &state.pre_suspend_trim,
        state.close_handshake.is_closing(),
        wv_opt.is_some(),
        state.frontend_ready.is_ready(),
        canvas_state,
        || {
            let Some(wv) = wv_opt.as_ref() else {
                return false;
            };
            let trim_w = CoTaskMemPWSTR::from(r#"{"topic":"host:trimMemory","payload":{}}"#);
            unsafe { wv.PostWebMessageAsJson(*trim_w.as_ref().as_pcwstr()) }.is_ok()
        },
        |timeout_ms| unsafe {
            let _ = SetTimer(Some(hwnd), TIMER_PRE_SUSPEND_TRIM, timeout_ms, None);
        },
        || {
            commit_hide_suspend(hwnd, state, t0);
        },
    );
}

fn begin_hide_to_tray(hwnd: HWND, state: Option<&WindowState>) {
    let t0 = std::time::Instant::now();
    let Some(state) = state else {
        let _ = unsafe { ShowWindow(hwnd, SW_HIDE) };
        reap_local_ai_sidecars_on_hide();
        write_perf_trace_event("hide_and_suspend", t0.elapsed().as_secs_f64() * 1000.0);
        return;
    };
    if state.close_handshake.is_closing() {
        return;
    }
    let _ = unsafe { ShowWindow(hwnd, SW_HIDE) };
    reap_local_ai_sidecars_on_hide();
    state.preload.set_visible(false);
    state.early_input.borrow_mut().clear();
    if let Some(ctrl) = state.controller.borrow().as_ref() {
        let _ = unsafe { ctrl.SetIsVisible(false) };
    }
    if state.pre_suspend_trim.is_pending() {
        write_perf_trace_event("hide_and_suspend", t0.elapsed().as_secs_f64() * 1000.0);
        return;
    }

    let wv_opt = state.webview.borrow().clone();
    let canvas_state = state.canvas.borrow().state();
    match state.hide_suspend.begin(
        state.close_handshake.is_closing(),
        wv_opt.is_some(),
        state.frontend_ready.is_ready(),
        canvas_state,
    ) {
        HideDecision::IgnoreClosing
        | HideDecision::AlreadySuspended
        | HideDecision::AlreadyPending => {}
        HideDecision::SuspendNow => {
            commit_hide_suspend(hwnd, state, t0);
        }
        HideDecision::StartFlush { token } => {
            unsafe {
                let _ = KillTimer(Some(hwnd), TIMER_IDLE_DETACH);
                let _ = KillTimer(Some(hwnd), TIMER_DETACH_COMMIT);
            }
            let Some(wv) = wv_opt else {
                let _ = state.hide_suspend.complete_ack(token);
                commit_hide_suspend(hwnd, state, t0);
                write_perf_trace_event("hide_and_suspend", t0.elapsed().as_secs_f64() * 1000.0);
                return;
            };
            let flush_json = format!(
                r#"{{"topic":"host:flushSession","payload":{{"hide":true,"token":{token}}}}}"#
            );
            let flush_w = CoTaskMemPWSTR::from(flush_json.as_str());
            if unsafe { wv.PostWebMessageAsJson(*flush_w.as_ref().as_pcwstr()) }.is_err() {
                if state.hide_suspend.complete_ack(token) {
                    commit_hide_suspend(hwnd, state, t0);
                }
            } else {
                unsafe {
                    let _ = SetTimer(
                        Some(hwnd),
                        TIMER_HIDE_SUSPEND,
                        state.hide_suspend.timeout_ms(),
                        None,
                    );
                }
            }
        }
    }
    write_perf_trace_event("hide_and_suspend", t0.elapsed().as_secs_f64() * 1000.0);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GracefulCloseOutcome {
    AlreadyClosing,
    DestroyedImmediately,
    FlushStarted { resumed: bool },
}

#[allow(clippy::too_many_arguments)]
fn run_graceful_close_step(
    close_handshake: &CloseHandshake,
    hide_suspend: &HideSuspendCoordinator,
    has_webview: bool,
    canvas: &mut CanvasHostState,
    webview_memory_low: &Cell<bool>,
    on_kill_timers: impl FnOnce(),
    on_resume_webview: impl FnOnce(),
    on_post_flush_close: impl FnOnce() -> bool,
    on_arm_close_timer: impl FnOnce(u32),
    on_destroy_now: impl FnOnce(),
) -> GracefulCloseOutcome {
    match close_handshake.begin(has_webview) {
        CloseDecision::AlreadyClosing => GracefulCloseOutcome::AlreadyClosing,
        CloseDecision::CompleteNow => {
            hide_suspend.cancel();
            on_kill_timers();
            on_destroy_now();
            GracefulCloseOutcome::DestroyedImmediately
        }
        CloseDecision::StartFlush => {
            hide_suspend.cancel();
            on_kill_timers();
            let prev_canvas = canvas.wake();
            let was_low = webview_memory_low.replace(false);
            let resumed = prev_canvas == CanvasState::Suspended || was_low;
            if resumed {
                on_resume_webview();
            }
            if !on_post_flush_close() {
                if close_handshake.complete() {
                    on_destroy_now();
                }
                return GracefulCloseOutcome::DestroyedImmediately;
            }
            on_arm_close_timer(close_handshake.timeout_ms());
            GracefulCloseOutcome::FlushStarted { resumed }
        }
    }
}

fn complete_graceful_close(hwnd: HWND, state: Option<&WindowState>) {
    if let Some(st) = state {
        st.hide_suspend.cancel();
        st.pre_suspend_trim.cancel();
        if !st.close_handshake.complete() {
            return;
        }
    }
    unsafe {
        let _ = KillTimer(Some(hwnd), TIMER_CLOSE_COMMIT);
        let _ = KillTimer(Some(hwnd), TIMER_HIDE_SUSPEND);
        let _ = KillTimer(Some(hwnd), TIMER_PRE_SUSPEND_TRIM);
        let _ = KillTimer(Some(hwnd), TIMER_IDLE_DETACH);
        let _ = KillTimer(Some(hwnd), TIMER_DETACH_COMMIT);
        let _ = KillTimer(Some(hwnd), TIMER_DETACH_TRIM);
        let _ = DestroyWindow(hwnd);
    }
}

fn begin_graceful_close(hwnd: HWND, state: Option<&WindowState>) {
    let Some(st) = state else {
        unsafe {
            let _ = DestroyWindow(hwnd);
        }
        return;
    };

    st.pre_suspend_trim.cancel();
    let wv_opt = st.webview.borrow().clone();
    let wv3_opt = st.webview_3.borrow().clone();
    let wv19_opt = st.webview_19.borrow().clone();
    let mut canvas = st.canvas.borrow_mut();
    run_graceful_close_step(
        &st.close_handshake,
        &st.hide_suspend,
        wv_opt.is_some(),
        &mut canvas,
        &st.webview_memory_low,
        || unsafe {
            let _ = KillTimer(Some(hwnd), TIMER_HIDE_SUSPEND);
            let _ = KillTimer(Some(hwnd), TIMER_PRE_SUSPEND_TRIM);
            let _ = KillTimer(Some(hwnd), TIMER_IDLE_DETACH);
            let _ = KillTimer(Some(hwnd), TIMER_DETACH_COMMIT);
            let _ = KillTimer(Some(hwnd), TIMER_DETACH_TRIM);
        },
        || {
            resume_webview(wv3_opt.as_ref(), wv19_opt.as_ref());
        },
        || {
            let Some(wv) = wv_opt.as_ref() else {
                return false;
            };
            let flush_w =
                CoTaskMemPWSTR::from(r#"{"topic":"host:flushSession","payload":{"close":true}}"#);
            unsafe { wv.PostWebMessageAsJson(*flush_w.as_ref().as_pcwstr()) }.is_ok()
        },
        |timeout_ms| unsafe {
            let _ = SetTimer(Some(hwnd), TIMER_CLOSE_COMMIT, timeout_ms, None);
        },
        || unsafe {
            let _ = KillTimer(Some(hwnd), TIMER_CLOSE_COMMIT);
            let _ = DestroyWindow(hwnd);
        },
    );
}

fn should_focus_webview_on_navigate(visible: bool, frontend_ready: bool) -> bool {
    visible && frontend_ready
}

fn handle_setfocus_move_focus(
    frontend_ready: bool,
    has_controller: bool,
    activate_focus_moved: &Cell<bool>,
    on_move_focus: impl FnOnce() -> bool,
) -> bool {
    if frontend_ready && has_controller && on_move_focus() {
        activate_focus_moved.set(true);
        true
    } else {
        false
    }
}

fn apply_controller_bounds_if_changed(
    cached_bounds: &Cell<Option<RECT>>,
    bounds: RECT,
    on_set_bounds: impl FnOnce(RECT) -> bool,
) -> bool {
    if cached_bounds.get() == Some(bounds) {
        return false;
    }
    if on_set_bounds(bounds) {
        cached_bounds.set(Some(bounds));
    }
    true
}

fn clear_cached_controller_bounds(cached_bounds: &Cell<Option<RECT>>) {
    cached_bounds.set(None);
}

fn run_attached_activate_step(
    frontend_ready: bool,
    activate_focus_moved: &Cell<bool>,
    on_upgrade_visible: impl FnOnce(),
    on_resume_webview: impl FnOnce(),
    on_show_controller: impl FnOnce(),
    on_bring_foreground: impl FnOnce(),
    on_move_focus: impl FnOnce(),
) -> bool {
    activate_focus_moved.set(false);
    if frontend_ready {
        on_upgrade_visible();
    }
    on_resume_webview();
    if frontend_ready {
        on_show_controller();
    }
    on_bring_foreground();
    if frontend_ready && !activate_focus_moved.get() {
        on_move_focus();
    }
    activate_focus_moved.set(false);
    frontend_ready
}

fn apply_preload_and_navigate(
    hwnd: HWND,
    state: &WindowState,
    webview: &ICoreWebView2,
    controller: Option<&ICoreWebView2Controller>,
    preload_script: &str,
    visible: bool,
) -> Result<(), windows::core::Error> {
    let preload_w = CoTaskMemPWSTR::from(preload_script);
    let origin_w = CoTaskMemPWSTR::from(state.virtual_origin);
    unsafe {
        let _ = webview.AddScriptToExecuteOnDocumentCreated(*preload_w.as_ref().as_pcwstr(), None);
        write_perf_trace_event(
            "preload_script_added",
            state.startup_t0.elapsed().as_secs_f64() * 1000.0,
        );
        write_perf_trace_event(
            "navigate_call_started",
            state.startup_t0.elapsed().as_secs_f64() * 1000.0,
        );
        webview.Navigate(*origin_w.as_ref().as_pcwstr())?;
        state.nav_ready.store(true, Ordering::Release);
        if visible {
            let _ = SetForegroundWindow(hwnd);
            if let (true, Some(ctrl)) = (
                should_focus_webview_on_navigate(visible, state.frontend_ready.is_ready()),
                controller,
            ) {
                let _ = ctrl.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
            }
        }
    }
    write_perf_trace_event(
        "navigation_started",
        state.startup_t0.elapsed().as_secs_f64() * 1000.0,
    );
    reschedule_pump_if_nonempty(&state.event_queue, &state.event_pump_scheduled, || unsafe {
        let _ = PostMessageW(Some(hwnd), WM_APP_PUSH_EVENT, WPARAM(0), LPARAM(0));
    });
    Ok(())
}

enum PreloadSource {
    /// Spawn a fresh worker thread to build the preload script using a cached seed
    /// (used on detached reattach so `config.json` is reused instead of re-read).
    BuildFresh(PreloadSeed),
    /// Consume an already-spawned preload builder channel without blocking controller creation.
    Pending(mpsc::Receiver<String>),
}

fn attach_webview_controller(
    hwnd: HWND,
    environment: &ICoreWebView2Environment,
    state: &WindowState,
    visible: bool,
    preload_source: PreloadSource,
) -> Result<bool, Box<dyn std::error::Error>> {
    let Some(preload_gen) = state.preload.try_begin_attach(visible) else {
        return Ok(false);
    };
    let attach_guard = AttachGuard {
        coord: Arc::clone(&state.preload),
        generation: preload_gen,
        succeeded: false,
    };
    let spawn_fresh_preload = |preload_seed: PreloadSeed| {
        let preload_dir = state.data_dir.clone();
        let preload_coord = Arc::clone(&state.preload);
        let hwnd_raw = hwnd.0 as isize;
        std::thread::spawn(move || {
            let script = build_preload_script_with_seed(&preload_dir, Some(&preload_seed));
            if preload_coord.deliver(preload_gen, script) {
                unsafe {
                    let _ = PostMessageW(
                        Some(HWND(hwnd_raw as *mut _)),
                        WM_APP_PRELOAD_READY,
                        WPARAM(0),
                        LPARAM(0),
                    );
                }
            }
        });
    };
    match preload_source {
        PreloadSource::Pending(rx) => match rx.try_recv() {
            Ok(script) => {
                let _ = state.preload.deliver(preload_gen, script);
            }
            Err(mpsc::TryRecvError::Empty) => {
                let preload_coord = Arc::clone(&state.preload);
                let hwnd_raw = hwnd.0 as isize;
                let preload_dir = state.data_dir.clone();
                let preload_seed = state.build_cached_preload_seed();
                std::thread::spawn(move || {
                    let script = rx.recv().unwrap_or_else(|_| {
                        build_preload_script_with_seed(&preload_dir, Some(&preload_seed))
                    });
                    if preload_coord.deliver(preload_gen, script) {
                        unsafe {
                            let _ = PostMessageW(
                                Some(HWND(hwnd_raw as *mut _)),
                                WM_APP_PRELOAD_READY,
                                WPARAM(0),
                                LPARAM(0),
                            );
                        }
                    }
                });
            }
            Err(mpsc::TryRecvError::Disconnected) => {
                spawn_fresh_preload(state.build_cached_preload_seed());
            }
        },
        PreloadSource::BuildFresh(seed) => {
            spawn_fresh_preload(seed);
        }
    }
    write_perf_trace_event(
        "controller_create_started",
        state.startup_t0.elapsed().as_secs_f64() * 1000.0,
    );
    let cb_t0 = state.startup_t0;
    let cb_hwnd_raw = hwnd.0 as isize;
    let cb_preload = Arc::clone(&state.preload);
    let handler =
        CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |error_code, ctrl| {
            write_perf_trace_event(
                "controller_create_async_callback",
                cb_t0.elapsed().as_secs_f64() * 1000.0,
            );
            let res: Result<ICoreWebView2Controller, windows::core::Error> = match error_code {
                Ok(()) => ctrl.ok_or_else(|| windows::core::Error::from(E_POINTER)),
                Err(err) => Err(err),
            };
            let boxed = Box::into_raw(Box::new(res));
            let posted = unsafe {
                PostMessageW(
                    Some(HWND(cb_hwnd_raw as *mut _)),
                    WM_APP_CONTROLLER_READY,
                    WPARAM(preload_gen as usize),
                    LPARAM(boxed as isize),
                )
            };
            if posted.is_err() {
                let res = unsafe { *Box::from_raw(boxed) };
                close_controller_result(res);
                cb_preload.finish_attach(preload_gen, false);
            }
            Ok(())
        }));
    unsafe {
        environment
            .CreateCoreWebView2Controller(hwnd, &handler)
            .map_err(webview2_com::Error::WindowsError)?;
    }
    std::mem::forget(attach_guard);
    Ok(true)
}

fn finish_attach_webview_controller(
    hwnd: HWND,
    environment: &ICoreWebView2Environment,
    state: &WindowState,
    preload_gen: u64,
    controller: ICoreWebView2Controller,
) -> Result<(), Box<dyn std::error::Error>> {
    write_perf_trace_event(
        "controller_created",
        state.startup_t0.elapsed().as_secs_f64() * 1000.0,
    );

    let mut attach_guard = AttachGuard {
        coord: Arc::clone(&state.preload),
        generation: preload_gen,
        succeeded: false,
    };
    let mut rollback_guard = AttachRollbackGuard::new(state, controller);
    // Lazily initialize the persistent five-lane RPC worker pool once per window,
    // after CreateCoreWebView2Controller completes. All lanes (including fast) spawn
    // OS threads lazily on first dispatch so reattach never blocks controller startup.
    let rpc_pool = {
        let mut slot = state.rpc_pool.lock().unwrap_or_else(|e| e.into_inner());
        Arc::clone(slot.get_or_insert_with(|| {
            let hwnd_for_msg = hwnd.0 as isize;
            let scheduled_for_notify = Arc::clone(&state.event_pump_scheduled);
            let notify: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
                schedule_event_pump(&scheduled_for_notify, || unsafe {
                    let _ = PostMessageW(
                        Some(HWND(hwnd_for_msg as *mut _)),
                        WM_APP_PUSH_EVENT,
                        WPARAM(0),
                        LPARAM(0),
                    );
                });
            });
            Arc::new(
                RpcWorkerPool::new(
                    Arc::clone(&state.rpc_handler),
                    Arc::clone(&state.lane_classifier),
                    Arc::clone(&state.event_queue),
                    notify,
                )
                .with_startup_t0(state.startup_t0),
            )
        }))
    };

    unsafe {
        if let Ok(ctrl2) =
            windows::core::Interface::cast::<ICoreWebView2Controller2>(rollback_guard.controller())
        {
            let bg = state
                .reattach_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .boot_membrane
                .palette
                .webview_bg;
            let _ = ctrl2.SetDefaultBackgroundColor(bg);
        }
        let effective_visible = state.preload.effective_visible(preload_gen);
        rollback_guard
            .controller()
            .SetBounds(client_rect_of(hwnd))?;
        rollback_guard
            .controller()
            .SetIsVisible(effective_visible)?;
    }

    let webview = unsafe { rollback_guard.controller().CoreWebView2()? };
    rollback_guard.set_webview(webview);
    let webview_3 =
        windows::core::Interface::cast::<ICoreWebView2_3>(rollback_guard.webview()).ok();
    let webview_19 =
        windows::core::Interface::cast::<ICoreWebView2_19>(rollback_guard.webview()).ok();

    if !state.debug {
        unsafe {
            let settings = rollback_guard.webview().Settings()?;
            settings.SetAreDefaultContextMenusEnabled(false)?;
            settings.SetAreDevToolsEnabled(false)?;
            if let Ok(settings3) = settings.cast::<ICoreWebView2Settings3>() {
                let _ = settings3.SetAreBrowserAcceleratorKeysEnabled(false);
            }
        }
    }
    write_perf_trace_event(
        "controller_configured",
        state.startup_t0.elapsed().as_secs_f64() * 1000.0,
    );

    // `https://*` already matches `https://app.syki.local/*`, saving one redundant COM filter call.
    // `ws://*` and `wss://*` ensure outbound WebSocket handshakes are intercepted and rejected by
    // `is_allowed_virtual_uri`.
    for pat in WEB_RESOURCE_FILTER_PATTERNS {
        let filter_pattern = CoTaskMemPWSTR::from(pat);
        unsafe {
            rollback_guard.webview().AddWebResourceRequestedFilter(
                *filter_pattern.as_ref().as_pcwstr(),
                COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
            )?;
        }
    }

    let resource_pool: Arc<ResourceWorkerPool> = {
        let mut slot = state
            .resource_pool
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = slot.as_ref() {
            Arc::clone(existing)
        } else {
            let hwnd_for_res = hwnd.0 as isize;
            let post_wake: Arc<dyn Fn() + Send + Sync> = Arc::new(move || unsafe {
                let _ = PostMessageW(
                    Some(HWND(hwnd_for_res as *mut _)),
                    WM_APP_RESOURCE_DONE,
                    WPARAM(0),
                    LPARAM(0),
                );
            });
            let pool = Arc::new(ResourceWorkerPool::new(
                state.dynamic_handler.clone(),
                Arc::clone(&state.completed_resources),
                Arc::clone(&state.resource_pump_scheduled),
                post_wake,
            ));
            *slot = Some(Arc::clone(&pool));
            pool
        }
    };

    let env_for_res = environment.clone();
    let dyn_for_res = state.dynamic_handler.clone();
    let res_pool_for_res = resource_pool;
    let pending_for_res = Rc::clone(&state.pending_resources);
    let next_res_id_for_res = Rc::clone(&state.next_resource_id);
    let startup_t0_for_res = state.startup_t0;
    let mut res_token: i64 = 0;
    unsafe {
        rollback_guard.webview().add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |_sender, args| {
                let Some(args) = args else {
                    return Ok(());
                };
                let req = args.Request()?;
                let mut uri_raw = PWSTR::null();
                req.Uri(&mut uri_raw)?;
                let uri = CoTaskMemPWSTR::from(uri_raw).to_string();

                let rel_path = uri
                    .strip_prefix(VIRTUAL_ORIGIN)
                    .unwrap_or("")
                    .split('?')
                    .next()
                    .unwrap_or("");

                if is_allowed_virtual_uri(&uri) {
                    let rel = &uri[VIRTUAL_ORIGIN.len() - 1..];
                    if is_deferred_resource_route(rel) && dyn_for_res.is_some() {
                        let mut method_raw = PWSTR::null();
                        let method = if req.Method(&mut method_raw).is_ok() {
                            CoTaskMemPWSTR::from(method_raw).to_string()
                        } else {
                            "GET".to_string()
                        };
                        let if_none_match = req.Headers().ok().and_then(|hdrs| {
                            let name = CoTaskMemPWSTR::from("If-None-Match");
                            let mut val_raw = PWSTR::null();
                            hdrs.GetHeader(*name.as_ref().as_pcwstr(), &mut val_raw)
                                .ok()?;
                            let s = CoTaskMemPWSTR::from(val_raw).to_string();
                            let trimmed = s.trim();
                            if trimmed.is_empty() {
                                None
                            } else {
                                Some(trimmed.to_string())
                            }
                        });
                        let deferral = args.GetDeferral()?;
                        let id = next_res_id_for_res.get();
                        next_res_id_for_res.set(id.wrapping_add(1));
                        pending_for_res.borrow_mut().insert(
                            id,
                            PendingResource {
                                args,
                                deferral,
                                rel_path: rel_path.to_string(),
                            },
                        );
                        res_pool_for_res.submit(ResourceJob::Dynamic {
                            id,
                            request: DynamicRouteRequest {
                                rel_path: rel.to_string(),
                                method,
                                if_none_match,
                            },
                        });
                        return Ok(());
                    }
                }

                enum SyncResourceBody {
                    Inline,
                    Shared(Arc<Vec<u8>>),
                    Static(&'static [u8]),
                }

                let (resp, body) = if !is_allowed_virtual_uri(&uri) {
                    (
                        ResourceResponse::simple(
                            403,
                            "text/plain; charset=utf-8",
                            b"Forbidden".to_vec(),
                        ),
                        SyncResourceBody::Inline,
                    )
                } else {
                    let rel = &uri[VIRTUAL_ORIGIN.len() - 1..];
                    let dyn_req = DynamicRouteRequest::get(rel);
                    if let Some(hit) = dyn_for_res.as_deref().and_then(|h| h(&dyn_req)) {
                        (hit, SyncResourceBody::Inline)
                    } else if let Some(a) = crate::assets::resolve_static_asset(rel) {
                        if !a.is_compressed {
                            (
                                ResourceResponse::simple(200, a.mime, Vec::new()),
                                SyncResourceBody::Static(a.bytes),
                            )
                        } else if let Some(cached) = crate::assets::try_take_cached_asset(a) {
                            (
                                ResourceResponse::simple(200, a.mime, Vec::new()),
                                SyncResourceBody::Shared(cached),
                            )
                        } else {
                            let deferral = args.GetDeferral()?;
                            let id = next_res_id_for_res.get();
                            next_res_id_for_res.set(id.wrapping_add(1));
                            pending_for_res.borrow_mut().insert(
                                id,
                                PendingResource {
                                    args,
                                    deferral,
                                    rel_path: rel_path.to_string(),
                                },
                            );
                            res_pool_for_res.submit(ResourceJob::StaticAsset { id, asset: a });
                            return Ok(());
                        }
                    } else {
                        (
                            ResourceResponse::simple(
                                404,
                                "text/plain; charset=utf-8",
                                b"Not Found".to_vec(),
                            ),
                            SyncResourceBody::Inline,
                        )
                    }
                };

                let stream_bytes: &[u8] = match &body {
                    SyncResourceBody::Inline => &resp.body,
                    SyncResourceBody::Shared(arc) => arc.as_slice(),
                    SyncResourceBody::Static(bytes) => bytes,
                };
                let stream: Option<IStream> = if stream_bytes.is_empty() {
                    None
                } else {
                    SHCreateMemStream(Some(stream_bytes))
                };
                write_boot_asset_perf_trace(rel_path, startup_t0_for_res);
                let effective_len = resp.content_length.or(match &body {
                    SyncResourceBody::Inline => None,
                    SyncResourceBody::Shared(arc) => Some(arc.len() as u64),
                    SyncResourceBody::Static(bytes) => Some(bytes.len() as u64),
                });
                let headers = build_response_headers_with_meta(
                    resp.status,
                    resp.mime,
                    rel_path,
                    resp.etag.as_deref(),
                    resp.last_modified.as_deref(),
                    effective_len,
                );
                let reason_w = CoTaskMemPWSTR::from(reason_phrase_for(resp.status));
                let headers_w = CoTaskMemPWSTR::from(headers.as_str());
                let response = env_for_res.CreateWebResourceResponse(
                    stream.as_ref(),
                    resp.status as i32,
                    *reason_w.as_ref().as_pcwstr(),
                    *headers_w.as_ref().as_pcwstr(),
                )?;
                args.SetResponse(&response)?;
                Ok(())
            })),
            &mut res_token,
        )?;
    }
    rollback_guard.tokens.web_resource_requested = Some(res_token);

    let mut nav_token: i64 = 0;
    unsafe {
        rollback_guard.webview().add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_sender, args| {
                let Some(args) = args else {
                    return Ok(());
                };
                let mut uri_raw = PWSTR::null();
                let allowed = if args.Uri(&mut uri_raw).is_ok() {
                    let uri = CoTaskMemPWSTR::from(uri_raw).to_string();
                    is_allowed_virtual_uri(&uri)
                } else {
                    false
                };
                if !allowed {
                    let _ = args.SetCancel(true);
                }
                Ok(())
            })),
            &mut nav_token,
        )?;
    }
    rollback_guard.tokens.navigation_starting = Some(nav_token);

    let mut new_win_token: i64 = 0;
    unsafe {
        rollback_guard.webview().add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(move |_sender, args| {
                if let Some(args) = args {
                    let _ = args.SetHandled(true);
                }
                Ok(())
            })),
            &mut new_win_token,
        )?;
    }
    rollback_guard.tokens.new_window_requested = Some(new_win_token);

    let startup_t0_for_msg = state.startup_t0;
    let frontend_ready_for_msg = Arc::clone(&state.frontend_ready);
    let event_queue_for_msg = Arc::clone(&state.event_queue);
    let event_pump_for_msg = Arc::clone(&state.event_pump_scheduled);
    let hwnd_raw_for_msg = hwnd.0 as isize;
    let mut msg_token: i64 = 0;
    unsafe {
        rollback_guard.webview().add_WebMessageReceived(
            &WebMessageReceivedEventHandler::create(Box::new(move |_sender, args| {
                let Some(args) = args else {
                    return Ok(());
                };
                let mut source_raw = PWSTR::null();
                let source_allowed = if args.Source(&mut source_raw).is_ok() {
                    let source = CoTaskMemPWSTR::from(source_raw).to_string();
                    is_allowed_virtual_uri(&source)
                } else {
                    false
                };
                if !source_allowed {
                    return Ok(());
                }
                let mut raw_pwstr = PWSTR::null();
                if args.WebMessageAsJson(&mut raw_pwstr).is_ok() {
                    let raw_json = CoTaskMemPWSTR::from(raw_pwstr).to_string();
                    match classify_inbound_web_message(&raw_json) {
                        InboundWebMessage::CloseAck => {
                            let _ = PostMessageW(
                                Some(HWND(hwnd_raw_for_msg as *mut _)),
                                WM_APP_CLOSE_ACK,
                                WPARAM(0),
                                LPARAM(0),
                            );
                            return Ok(());
                        }
                        InboundWebMessage::HideAck { token } => {
                            let _ = PostMessageW(
                                Some(HWND(hwnd_raw_for_msg as *mut _)),
                                WM_APP_HIDE_ACK,
                                WPARAM(token as usize),
                                LPARAM(0),
                            );
                            return Ok(());
                        }
                        InboundWebMessage::TrimAck => {
                            let _ = PostMessageW(
                                Some(HWND(hwnd_raw_for_msg as *mut _)),
                                WM_APP_TRIM_ACK,
                                WPARAM(0),
                                LPARAM(0),
                            );
                            return Ok(());
                        }
                        InboundWebMessage::PerfTrace { phase } => {
                            if phase == "app_ready" {
                                crate::assets::clear_asset_cache();
                                frontend_ready_for_msg.set_ready(true);
                                flush_early_startup_and_reveal(HWND(hwnd_raw_for_msg as *mut _));
                                reschedule_pump_if_nonempty(
                                    &event_queue_for_msg,
                                    &event_pump_for_msg,
                                    || {
                                        let _ = PostMessageW(
                                            Some(HWND(hwnd_raw_for_msg as *mut _)),
                                            WM_APP_PUSH_EVENT,
                                            WPARAM(0),
                                            LPARAM(0),
                                        );
                                    },
                                );
                            }
                            write_perf_trace_event(
                                phase,
                                startup_t0_for_msg.elapsed().as_secs_f64() * 1000.0,
                            );
                            return Ok(());
                        }
                        InboundWebMessage::Rpc { method } => {
                            let method_name = method.as_ref();
                            if method_name == "uiReady" {
                                crate::assets::clear_asset_cache();
                                frontend_ready_for_msg.set_ready(true);
                                flush_early_startup_and_reveal(HWND(hwnd_raw_for_msg as *mut _));
                                write_perf_trace_event(
                                    "frontend_ui_ready",
                                    startup_t0_for_msg.elapsed().as_secs_f64() * 1000.0,
                                );
                                reschedule_pump_if_nonempty(
                                    &event_queue_for_msg,
                                    &event_pump_for_msg,
                                    || {
                                        let _ = PostMessageW(
                                            Some(HWND(hwnd_raw_for_msg as *mut _)),
                                            WM_APP_PUSH_EVENT,
                                            WPARAM(0),
                                            LPARAM(0),
                                        );
                                    },
                                );
                                drop(method);
                                rpc_pool.submit_raw_with_method(raw_json, "uiReady");
                            } else if method_name == "resolveDroppedFilePaths" {
                                let paths = extract_additional_file_paths(&args);
                                if let Some(rewritten) =
                                    inject_resolved_dropped_paths(&raw_json, &paths)
                                {
                                    drop(method);
                                    rpc_pool.submit_raw_with_method(
                                        rewritten,
                                        "resolveDroppedFilePaths",
                                    );
                                } else {
                                    drop(method);
                                    rpc_pool.submit_raw_with_method(
                                        raw_json,
                                        "resolveDroppedFilePaths",
                                    );
                                }
                            } else {
                                let lane = rpc_pool.classify_lane(method_name);
                                drop(method);
                                rpc_pool.send_to_lane(lane, raw_json);
                            }
                        }
                        InboundWebMessage::Other => {
                            rpc_pool.submit_raw(raw_json);
                        }
                    }
                }
                Ok(())
            })),
            &mut msg_token,
        )?;
    }
    rollback_guard.tokens.web_message_received = Some(msg_token);

    write_perf_trace_event(
        "com_events_registered",
        state.startup_t0.elapsed().as_secs_f64() * 1000.0,
    );
    state.nav_ready.store(false, Ordering::Release);
    state.frontend_ready.set_ready(false);

    if let Some(ready) = state.preload.mark_attach_ready(preload_gen) {
        apply_preload_and_navigate(
            hwnd,
            state,
            rollback_guard.webview(),
            Some(rollback_guard.controller()),
            &ready.script,
            ready.visible,
        )?;
    }
    rollback_guard.commit(webview_3, webview_19);
    attach_guard.succeeded = true;
    write_perf_trace_event(
        "controller_ready",
        state.startup_t0.elapsed().as_secs_f64() * 1000.0,
    );
    Ok(())
}

fn cancel_detach_timers(hwnd: HWND) {
    unsafe {
        let _ = KillTimer(Some(hwnd), TIMER_HIDE_SUSPEND);
        let _ = KillTimer(Some(hwnd), TIMER_PRE_SUSPEND_TRIM);
        let _ = KillTimer(Some(hwnd), TIMER_IDLE_DETACH);
        let _ = KillTimer(Some(hwnd), TIMER_DETACH_COMMIT);
        let _ = KillTimer(Some(hwnd), TIMER_DETACH_TRIM);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EnvReadyAction {
    /// Store the newly created WebView2 environment and attach the controller.
    AttachController,
    /// Ignore because the window is closing or already initialized.
    Ignore,
    /// Record startup failure and destroy the window so the message loop exits with an error.
    FailAndDestroy,
}

fn decide_env_ready_action(is_closing: bool, has_env: bool, env_ok: bool) -> EnvReadyAction {
    if is_closing || has_env {
        EnvReadyAction::Ignore
    } else if env_ok {
        EnvReadyAction::AttachController
    } else {
        EnvReadyAction::FailAndDestroy
    }
}

fn reattach_detached_webview(hwnd: HWND, state: &WindowState) {
    if state.close_handshake.is_closing() {
        return;
    }
    state.events_accepted.store(true, Ordering::Release);
    let env_opt = state.environment.borrow().clone();
    if let Some(env) = env_opt.as_ref() {
        crate::assets::prewarm_boot_assets();
        let cached_seed = state.build_cached_preload_seed();
        let _ = attach_webview_controller(
            hwnd,
            env,
            state,
            false,
            PreloadSource::BuildFresh(cached_seed),
        );
        spawn_async_reattach_cache_refresh(hwnd, state);
    } else {
        state.pending_attach_on_env_ready.set(true);
    }
}

extern "system" fn host_wnd_proc(
    hwnd: HWND,
    msg: u32,
    w_param: WPARAM,
    l_param: LPARAM,
) -> LRESULT {
    match msg {
        WM_SETFOCUS => {
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            if !ptr.is_null() {
                let state = unsafe { &*ptr };
                let ctrl_opt = state.controller.borrow().clone();
                handle_setfocus_move_focus(
                    state.frontend_ready.is_ready(),
                    ctrl_opt.is_some(),
                    &state.activate_focus_moved,
                    || {
                        if let Some(ctrl) = ctrl_opt.as_ref() {
                            unsafe { ctrl.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC) }
                                .is_ok()
                        } else {
                            false
                        }
                    },
                );
            }
            LRESULT(0)
        }
        WM_ERASEBKGND => {
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            if !ptr.is_null() {
                let state = unsafe { &*ptr };
                if !state.frontend_ready.is_ready() {
                    return LRESULT(1);
                }
            }
            unsafe { DefWindowProcW(hwnd, msg, w_param, l_param) }
        }
        WM_PAINT => {
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            if !ptr.is_null() {
                let state = unsafe { &*ptr };
                if !state.frontend_ready.is_ready() {
                    unsafe {
                        let mut ps = PAINTSTRUCT::default();
                        let hdc = BeginPaint(hwnd, &mut ps);
                        paint_boot_membrane(hwnd, hdc, state);
                        let _ = EndPaint(hwnd, &ps);
                    }
                    return LRESULT(0);
                }
            }
            unsafe { DefWindowProcW(hwnd, msg, w_param, l_param) }
        }
        WM_KEYDOWN => {
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            if !ptr.is_null() {
                let state = unsafe { &*ptr };
                if !state.frontend_ready.is_ready() {
                    let vk = w_param.0 as u32;
                    let ctrl = unsafe { GetKeyState(VK_CONTROL.0 as i32) } < 0;
                    let shift = unsafe { GetKeyState(VK_SHIFT.0 as i32) } < 0;
                    let alt = unsafe { GetKeyState(VK_MENU.0 as i32) } < 0;
                    if ctrl && shift && !alt && vk == b'R' as u32 {
                        state.early_input.borrow_mut().pending_voice = true;
                        let _ = unsafe { InvalidateRect(Some(hwnd), None, false) };
                        return LRESULT(0);
                    }
                    if ctrl && !shift && !alt && vk == b'N' as u32 {
                        state.early_input.borrow_mut().pending_new_tab = true;
                        let _ = unsafe { InvalidateRect(Some(hwnd), None, false) };
                        return LRESULT(0);
                    }
                }
            }
            unsafe { DefWindowProcW(hwnd, msg, w_param, l_param) }
        }
        WM_CHAR => {
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            if !ptr.is_null() {
                let state = unsafe { &*ptr };
                if !state.frontend_ready.is_ready() {
                    state
                        .early_input
                        .borrow_mut()
                        .push_utf16_unit((w_param.0 & 0xFFFF) as u16);
                    let _ = unsafe { InvalidateRect(Some(hwnd), None, false) };
                    return LRESULT(0);
                }
            }
            unsafe { DefWindowProcW(hwnd, msg, w_param, l_param) }
        }
        WM_SIZE => {
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            if !ptr.is_null() {
                let state = unsafe { &*ptr };
                if let Some(ctrl) = state.controller.borrow().clone() {
                    let bounds = client_rect_of(hwnd);
                    apply_controller_bounds_if_changed(
                        &state.last_controller_bounds,
                        bounds,
                        |rect| unsafe { ctrl.SetBounds(rect) }.is_ok(),
                    );
                } else if !state.frontend_ready.is_ready() {
                    let _ = unsafe { InvalidateRect(Some(hwnd), None, false) };
                }
            }
            LRESULT(0)
        }
        WM_APP_PUSH_EVENT => {
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            if !ptr.is_null() {
                let state = unsafe { &*ptr };
                let wv_opt = state.webview.borrow().clone();
                let has_webview = wv_opt.is_some();
                let frontend_ready = state.frontend_ready.is_ready();
                if let (Some(wv), true) = (wv_opt, frontend_ready) {
                    let (batch, has_more) = drain_event_queue_batch(
                        &state.event_queue,
                        &state.event_pump_scheduled,
                        MAX_EVENTS_PER_PUMP_TICK,
                    );
                    for json in batch {
                        let w = CoTaskMemPWSTR::from(json.as_str());
                        let _ = unsafe { wv.PostWebMessageAsJson(*w.as_ref().as_pcwstr()) };
                    }
                    if has_more {
                        unsafe {
                            let _ =
                                PostMessageW(Some(hwnd), WM_APP_PUSH_EVENT, WPARAM(0), LPARAM(0));
                        }
                    }
                } else {
                    let preserve_events =
                        has_webview || state.events_accepted.load(Ordering::Acquire);
                    clear_pump_scheduled_while_detached(
                        &state.event_queue,
                        &state.event_pump_scheduled,
                        preserve_events,
                    );
                }
            }
            LRESULT(0)
        }
        WM_APP_RESOURCE_DONE => {
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            if !ptr.is_null() {
                let state = unsafe { &*ptr };
                let has_webview = state.webview.borrow().is_some();
                let env_opt = state.environment.borrow().clone();
                if has_webview {
                    let (batch, has_more) = drain_completed_resources_batch(
                        &state.completed_resources,
                        &state.resource_pump_scheduled,
                        MAX_RESOURCES_PER_PUMP_TICK,
                    );
                    for completed in batch {
                        let pending_opt =
                            state.pending_resources.borrow_mut().remove(&completed.id);
                        if let Some(pending) = pending_opt {
                            if let Some(ref env) = env_opt {
                                let resp = completed.response.unwrap_or_else(|| {
                                    ResourceResponse::simple(
                                        404,
                                        "text/plain; charset=utf-8",
                                        b"Not Found".to_vec(),
                                    )
                                });
                                let arc_body = completed.arc_body;
                                let stream: Option<IStream> = if let Some(ref arc) = arc_body {
                                    if arc.is_empty() {
                                        None
                                    } else {
                                        unsafe { SHCreateMemStream(Some(arc.as_slice())) }
                                    }
                                } else if resp.body.is_empty() {
                                    None
                                } else {
                                    unsafe { SHCreateMemStream(Some(&resp.body)) }
                                };
                                write_boot_asset_perf_trace(&pending.rel_path, state.startup_t0);
                                let effective_len = resp
                                    .content_length
                                    .or_else(|| arc_body.as_ref().map(|b| b.len() as u64));
                                let headers = build_response_headers_with_meta(
                                    resp.status,
                                    resp.mime,
                                    &pending.rel_path,
                                    resp.etag.as_deref(),
                                    resp.last_modified.as_deref(),
                                    effective_len,
                                );
                                let reason_w = CoTaskMemPWSTR::from(reason_phrase_for(resp.status));
                                let headers_w = CoTaskMemPWSTR::from(headers.as_str());
                                if let Ok(web_resp) = unsafe {
                                    env.CreateWebResourceResponse(
                                        stream.as_ref(),
                                        resp.status as i32,
                                        *reason_w.as_ref().as_pcwstr(),
                                        *headers_w.as_ref().as_pcwstr(),
                                    )
                                } {
                                    let _ = unsafe { pending.args.SetResponse(&web_resp) };
                                }
                            }
                            let _ = unsafe { pending.deferral.Complete() };
                        }
                    }
                    if has_more {
                        unsafe {
                            let _ = PostMessageW(
                                Some(hwnd),
                                WM_APP_RESOURCE_DONE,
                                WPARAM(0),
                                LPARAM(0),
                            );
                        }
                    }
                } else {
                    complete_and_clear_pending_resources(
                        &state.pending_resources,
                        &state.completed_resources,
                        &state.resource_pump_scheduled,
                    );
                }
            }
            LRESULT(0)
        }
        WM_APP_PRELOAD_READY => {
            let t0 = std::time::Instant::now();
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            if !ptr.is_null() {
                let state = unsafe { &*ptr };
                if let Some(ready) = state.preload.take_ready() {
                    let wv_opt = state.webview.borrow().clone();
                    let ctrl_opt = state.controller.borrow().clone();
                    if let Some(wv) = wv_opt {
                        let _ = apply_preload_and_navigate(
                            hwnd,
                            state,
                            &wv,
                            ctrl_opt.as_ref(),
                            &ready.script,
                            ready.visible,
                        );
                    }
                }
            }
            write_perf_trace_event("preload_ready", t0.elapsed().as_secs_f64() * 1000.0);
            LRESULT(0)
        }
        WM_APP_ENV_READY => {
            let boxed = l_param.0 as *mut Result<ICoreWebView2Environment, windows::core::Error>;
            if !boxed.is_null() {
                let res = unsafe { *Box::from_raw(boxed) };
                let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
                if !ptr.is_null() {
                    let state = unsafe { &*ptr };
                    let action = decide_env_ready_action(
                        state.close_handshake.is_closing(),
                        state.environment.borrow().is_some(),
                        res.is_ok(),
                    );
                    match (action, res) {
                        (EnvReadyAction::AttachController, Ok(environment)) => {
                            write_perf_trace_event(
                                "env_ready",
                                state.startup_t0.elapsed().as_secs_f64() * 1000.0,
                            );
                            *state.environment.borrow_mut() = Some(environment.clone());
                            let _ = state.pending_attach_on_env_ready.replace(false);
                            let preload_source = match state.startup_preload_rx.borrow_mut().take()
                            {
                                Some(rx) => PreloadSource::Pending(rx),
                                None => {
                                    PreloadSource::BuildFresh(state.build_cached_preload_seed())
                                }
                            };
                            // Never block controller creation on preload script generation; hand
                            // off the channel to PreloadCoordinator so controller creation overlaps
                            // with preload.
                            write_perf_trace_event("preload_join_wait_ms", 0.0);
                            if let Err(err) = attach_webview_controller(
                                hwnd,
                                &environment,
                                state,
                                false,
                                preload_source,
                            ) {
                                *state.startup_error.borrow_mut() = Some(err.to_string());
                                unsafe {
                                    let _ = DestroyWindow(hwnd);
                                }
                            }
                        }
                        (EnvReadyAction::FailAndDestroy, Err(err)) => {
                            *state.startup_error.borrow_mut() =
                                Some(webview2_com::Error::WindowsError(err).to_string());
                            unsafe {
                                let _ = DestroyWindow(hwnd);
                            }
                        }
                        _ => {}
                    }
                }
            }
            LRESULT(0)
        }
        WM_APP_CONTROLLER_READY => {
            let boxed = l_param.0 as *mut Result<ICoreWebView2Controller, windows::core::Error>;
            if !boxed.is_null() {
                let res = unsafe { *Box::from_raw(boxed) };
                let preload_gen = w_param.0 as u64;
                let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
                if ptr.is_null() {
                    close_controller_result(res);
                } else {
                    let state = unsafe { &*ptr };
                    let env_opt = state.environment.borrow().clone();
                    match (res, env_opt) {
                        (Ok(controller), Some(env))
                            if state.controller.borrow().is_none()
                                && state.preload.is_current_attach_generation(preload_gen) =>
                        {
                            if finish_attach_webview_controller(
                                hwnd,
                                &env,
                                state,
                                preload_gen,
                                controller,
                            )
                            .is_err()
                            {
                                state.preload.finish_attach(preload_gen, false);
                            }
                        }
                        (other_res, _) => {
                            close_controller_result(other_res);
                            state.preload.finish_attach(preload_gen, false);
                        }
                    }
                }
            }
            LRESULT(0)
        }
        WM_APP_ACTIVATE => {
            let t0 = std::time::Instant::now();
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            if !ptr.is_null() {
                let state = unsafe { &*ptr };
                cancel_detach_timers(hwnd);
                state.hide_suspend.cancel();
                state.pre_suspend_trim.cancel();
                let prev_canvas = state.canvas.borrow_mut().wake();
                let is_detached = state.webview.borrow().is_none();
                if is_detached {
                    state.webview_memory_low.set(false);
                    bring_window_to_foreground(hwnd);
                    unsafe {
                        let _ = InvalidateRect(Some(hwnd), None, false);
                        let _ = UpdateWindow(hwnd);
                    }
                    reattach_detached_webview(hwnd, state);
                } else {
                    let frontend_ready = state.frontend_ready.is_ready();
                    run_attached_activate_step(
                        frontend_ready,
                        &state.activate_focus_moved,
                        || {
                            state.preload.upgrade_visible();
                        },
                        || {
                            if should_resume_webview_on_activate(prev_canvas) {
                                if let Some(wv3) = state.webview_3.borrow().clone() {
                                    let _ = unsafe { wv3.Resume() };
                                }
                            }
                        },
                        || {
                            if let Some(ctrl) = state.controller.borrow().clone() {
                                let _ = unsafe { ctrl.SetIsVisible(true) };
                            }
                        },
                        || {
                            bring_window_to_foreground(hwnd);
                        },
                        || {
                            if let Some(ctrl) = state.controller.borrow().clone() {
                                let _ = unsafe {
                                    ctrl.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)
                                };
                            }
                        },
                    );
                    let _ =
                        unsafe { PostMessageW(Some(hwnd), WM_APP_POST_WAKE, WPARAM(0), LPARAM(0)) };
                    if frontend_ready {
                        let _ = signal_perf_lifecycle_event("app_ready");
                    }
                }
                if is_detached && state.frontend_ready.is_ready() {
                    if let Some(wv) = state.webview.borrow().as_ref() {
                        let msg_w =
                            CoTaskMemPWSTR::from(r#"{"topic":"window:restored","payload":{}}"#);
                        let _ = unsafe { wv.PostWebMessageAsJson(*msg_w.as_ref().as_pcwstr()) };
                    }
                }
            } else {
                bring_window_to_foreground(hwnd);
            }
            write_perf_trace_event("wake_activate", t0.elapsed().as_secs_f64() * 1000.0);
            LRESULT(0)
        }
        WM_APP_POST_WAKE => {
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            if !ptr.is_null() {
                let state = unsafe { &*ptr };
                let window_visible = unsafe { IsWindowVisible(hwnd).as_bool() };
                let wv_opt = state.webview.borrow().clone();
                let canvas_state = state.canvas.borrow().state();
                run_post_wake_step(
                    window_visible,
                    wv_opt.is_some(),
                    canvas_state,
                    &state.webview_memory_low,
                    state.frontend_ready.is_ready(),
                    || {
                        let wv19 = state.webview_19.borrow().clone();
                        set_webview_memory_low(wv19.as_ref(), false);
                    },
                    || {
                        if let Some(wv) = wv_opt.as_ref() {
                            let msg_w =
                                CoTaskMemPWSTR::from(r#"{"topic":"window:restored","payload":{}}"#);
                            let _ = unsafe { wv.PostWebMessageAsJson(*msg_w.as_ref().as_pcwstr()) };
                        }
                    },
                );
            }
            LRESULT(0)
        }
        WM_APP_ENSURE_ATTACHED => {
            let t0 = std::time::Instant::now();
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            if !ptr.is_null() {
                let state = unsafe { &*ptr };
                cancel_detach_timers(hwnd);
                state.hide_suspend.cancel();
                state.pre_suspend_trim.cancel();
                let has_webview = state.webview.borrow().is_some();
                let mut canvas = state.canvas.borrow_mut();
                let action = run_ensure_attached_step(
                    has_webview,
                    &mut canvas,
                    &state.webview_memory_low,
                    || {},
                    || {},
                );
                drop(canvas);
                match action {
                    EnsureAttachedAction::Reattach => {
                        reattach_detached_webview(hwnd, state);
                    }
                    EnsureAttachedAction::ResumeFromSuspended => {
                        let wv3 = state.webview_3.borrow().clone();
                        let wv19 = state.webview_19.borrow().clone();
                        resume_webview(wv3.as_ref(), wv19.as_ref());
                    }
                    EnsureAttachedAction::AlreadyAttached => {}
                }
                let window_visible = unsafe { IsWindowVisible(hwnd).as_bool() };
                if should_rearm_idle_detach_on_ensure_attached(window_visible, state.idle_detach_ms)
                {
                    unsafe {
                        let _ = SetTimer(Some(hwnd), TIMER_IDLE_DETACH, state.idle_detach_ms, None);
                    }
                }
            }
            write_perf_trace_event("wake_ensure_attached", t0.elapsed().as_secs_f64() * 1000.0);
            LRESULT(0)
        }
        WM_TIMER => {
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            if !ptr.is_null() {
                let state = unsafe { &*ptr };
                if w_param.0 == TIMER_CLOSE_COMMIT {
                    complete_graceful_close(hwnd, Some(state));
                } else if w_param.0 == TIMER_HIDE_SUSPEND {
                    unsafe {
                        let _ = KillTimer(Some(hwnd), TIMER_HIDE_SUSPEND);
                    }
                    if !state.close_handshake.is_closing() && state.hide_suspend.complete_timeout()
                    {
                        begin_pre_suspend_trim(hwnd, state, std::time::Instant::now());
                    }
                } else if w_param.0 == TIMER_PRE_SUSPEND_TRIM {
                    unsafe {
                        let _ = KillTimer(Some(hwnd), TIMER_PRE_SUSPEND_TRIM);
                    }
                    if !state.close_handshake.is_closing() && state.pre_suspend_trim.complete() {
                        commit_hide_suspend(hwnd, state, std::time::Instant::now());
                    }
                } else if w_param.0 == TIMER_IDLE_DETACH {
                    unsafe {
                        let _ = KillTimer(Some(hwnd), TIMER_IDLE_DETACH);
                    }
                    if state.close_handshake.is_closing() {
                        return LRESULT(0);
                    }
                    let busy = state.detach_guard.as_ref().map(|g| g()).unwrap_or(false);
                    let wv_opt = state.webview.borrow().clone();
                    let wv3_opt = state.webview_3.borrow().clone();
                    let wv19_opt = state.webview_19.borrow().clone();
                    run_idle_detach_step(
                        busy,
                        wv_opt.is_some(),
                        state.idle_detach_ms,
                        || {
                            state.hide_suspend.advance_suspend_generation();
                            state.webview_memory_low.set(false);
                            resume_webview(wv3_opt.as_ref(), wv19_opt.as_ref());
                        },
                        || {
                            if let Some(wv) = wv_opt.as_ref() {
                                let flush_w = CoTaskMemPWSTR::from(
                                    r#"{"topic":"host:flushSession","payload":{}}"#,
                                );
                                let _ = unsafe {
                                    wv.PostWebMessageAsJson(*flush_w.as_ref().as_pcwstr())
                                };
                            }
                        },
                        || unsafe {
                            let _ = SetTimer(
                                Some(hwnd),
                                TIMER_DETACH_COMMIT,
                                state.detach_commit_ms,
                                None,
                            );
                        },
                        || unsafe {
                            let _ =
                                SetTimer(Some(hwnd), TIMER_IDLE_DETACH, state.idle_detach_ms, None);
                        },
                    );
                } else if w_param.0 == TIMER_DETACH_COMMIT {
                    unsafe {
                        let _ = KillTimer(Some(hwnd), TIMER_DETACH_COMMIT);
                    }
                    if state.close_handshake.is_closing() {
                        return LRESULT(0);
                    }
                    let busy = state.detach_guard.as_ref().map(|g| g()).unwrap_or(false);
                    let wv_opt = state.webview.borrow().clone();
                    let wv3_opt = state.webview_3.borrow().clone();
                    let wv19_opt = state.webview_19.borrow().clone();
                    run_detach_commit_step(
                        busy,
                        wv_opt.is_some(),
                        state.idle_detach_ms,
                        || {
                            let suspend_t0 = std::time::Instant::now();
                            state.canvas.borrow_mut().suspend();
                            state.webview_memory_low.set(true);
                            let expected_gen = state.hide_suspend.advance_suspend_generation();
                            let gen_handle = state.hide_suspend.suspend_generation_handle();
                            suspend_webview_low_memory(
                                wv3_opt.as_ref(),
                                wv19_opt.as_ref(),
                                suspend_t0,
                                gen_handle,
                                expected_gen,
                            );
                        },
                        || unsafe {
                            let _ =
                                SetTimer(Some(hwnd), TIMER_IDLE_DETACH, state.idle_detach_ms, None);
                        },
                        || {
                            let detach_t0 = std::time::Instant::now();
                            state.hide_suspend.cancel();
                            state.pre_suspend_trim.cancel();
                            unsafe {
                                let _ = KillTimer(Some(hwnd), TIMER_HIDE_SUSPEND);
                                let _ = KillTimer(Some(hwnd), TIMER_PRE_SUSPEND_TRIM);
                            }
                            state.preload.invalidate();
                            state.nav_ready.store(false, Ordering::Release);
                            state.frontend_ready.set_ready(false);
                            state.early_input.borrow_mut().clear();
                            if let Some(tokens) = state.com_tokens.borrow_mut().take() {
                                if let Some(wv) = state.webview.borrow().as_ref() {
                                    unsafe {
                                        let _ = wv.remove_WebResourceRequested(
                                            tokens.web_resource_requested,
                                        );
                                        let _ = wv
                                            .remove_NavigationStarting(tokens.navigation_starting);
                                        let _ = wv
                                            .remove_NewWindowRequested(tokens.new_window_requested);
                                        let _ = wv
                                            .remove_WebMessageReceived(tokens.web_message_received);
                                    }
                                }
                            }
                            complete_and_clear_pending_resources(
                                &state.pending_resources,
                                &state.completed_resources,
                                &state.resource_pump_scheduled,
                            );
                            *state.webview.borrow_mut() = None;
                            *state.webview_3.borrow_mut() = None;
                            *state.webview_19.borrow_mut() = None;
                            state.webview_memory_low.set(false);
                            clear_cached_controller_bounds(&state.last_controller_bounds);
                            let ctrl_opt = state.controller.borrow_mut().take();
                            if let Some(ctrl) = ctrl_opt {
                                let _ = unsafe { ctrl.Close() };
                            }
                            state.canvas.borrow_mut().detach();
                            state
                                .reattach_cache
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .boot_membrane
                                .clear_text_buffers();
                            unsafe {
                                let _ = KillTimer(Some(hwnd), TIMER_PREWARM_QUICK_CAPTURE);
                            }
                            crate::quick_capture::evict_hidden_quick_capture_popup();
                            crate::assets::clear_asset_cache();
                            shutdown_host_worker_pools(&state.rpc_pool, &state.resource_pool);
                            purge_detached_event_queue(
                                &state.event_queue,
                                &state.event_pump_scheduled,
                                &state.events_accepted,
                            );
                            invoke_detach_callback(&state.on_detach);
                            unsafe {
                                let _ = SetTimer(
                                    Some(hwnd),
                                    TIMER_DETACH_TRIM,
                                    DETACH_TRIM_DELAY_MS,
                                    None,
                                );
                            }
                            write_perf_trace_event(
                                "detached",
                                detach_t0.elapsed().as_secs_f64() * 1000.0,
                            );
                        },
                    );
                } else if w_param.0 == TIMER_DETACH_TRIM {
                    unsafe {
                        let _ = KillTimer(Some(hwnd), TIMER_DETACH_TRIM);
                    }
                    run_detach_trim_step(
                        state.webview.borrow().is_none(),
                        crate::host_lifecycle::trim_working_set_async,
                    );
                } else if w_param.0 == TIMER_PREWARM_QUICK_CAPTURE {
                    unsafe {
                        let _ = KillTimer(Some(hwnd), TIMER_PREWARM_QUICK_CAPTURE);
                    }
                    let sender = state.event_sender.borrow().clone();
                    crate::quick_capture::prewarm_quick_capture_popup(
                        state.data_dir.clone(),
                        sender,
                    );
                }
            }
            LRESULT(0)
        }
        WM_APP_WINDOW_CMD => {
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            match w_param.0 {
                WIN_CMD_MINIMIZE => {
                    let _ = unsafe { ShowWindow(hwnd, SW_MINIMIZE) };
                }
                WIN_CMD_TOGGLE_MAX => unsafe {
                    if IsZoomed(hwnd).as_bool() {
                        let _ = ShowWindow(hwnd, SW_RESTORE);
                    } else {
                        let _ = ShowWindow(hwnd, SW_MAXIMIZE);
                    }
                },
                WIN_CMD_HIDE => {
                    let state = if !ptr.is_null() {
                        Some(unsafe { &*ptr })
                    } else {
                        None
                    };
                    begin_hide_to_tray(hwnd, state);
                }
                WIN_CMD_FORCE_QUIT => {
                    let state = if !ptr.is_null() {
                        Some(unsafe { &*ptr })
                    } else {
                        None
                    };
                    begin_graceful_close(hwnd, state);
                }
                WIN_CMD_QUICK_CAPTURE => {
                    if !ptr.is_null() {
                        let state = unsafe { &*ptr };
                        let sender = state.event_sender.borrow().clone();
                        crate::quick_capture::open_quick_capture_popup(
                            state.data_dir.clone(),
                            sender,
                        );
                    }
                }
                10 => {
                    if !ptr.is_null() {
                        let state = unsafe { &*ptr };
                        let spec = state.hotkey_main.lock().expect("hotkey_main mutex").clone();
                        let _ = apply_hotkey(hwnd, HOTKEY_ID_MAIN, &spec);
                    }
                }
                11 if !ptr.is_null() => {
                    let state = unsafe { &*ptr };
                    let spec = state.hotkey_qc.lock().expect("hotkey_qc mutex").clone();
                    let _ = apply_hotkey(hwnd, HOTKEY_ID_QUICKCAPTURE, &spec);
                }
                _ => {}
            }
            LRESULT(0)
        }
        WM_APP_DEVTOOLS_CALL => {
            let req = unsafe { Box::from_raw(l_param.0 as *mut DevToolsRequest) };
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            let (wv_opt, task_guard_opt) = if !ptr.is_null() {
                let state = unsafe { &*ptr };
                (
                    state.webview.borrow().clone(),
                    Some(state.task_guard.clone()),
                )
            } else {
                (None, None)
            };
            let Some(wv) = wv_opt else {
                let _ = req
                    .reply_tx
                    .send(Err("webview not initialized".to_string()));
                return LRESULT(0);
            };
            let guard_token = task_guard_opt.map(|g| g.acquire());
            let method_w = CoTaskMemPWSTR::from(req.method.as_str());
            let params_w = CoTaskMemPWSTR::from(req.params_json.as_str());
            let tx_slot = Arc::new(Mutex::new(Some((req.reply_tx, guard_token))));
            let tx_cb = Arc::clone(&tx_slot);
            let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
                move |hr, json_pwstr| {
                    if let Some((tx, _token)) =
                        tx_cb.lock().unwrap_or_else(|e| e.into_inner()).take()
                    {
                        if hr.is_err() {
                            let _ = tx.send(Err(format!("CDP error: {hr:?}")));
                        } else {
                            let out = json_pwstr.to_string();
                            let _ = tx.send(Ok(out));
                        }
                    }
                    Ok(())
                },
            ));
            if let Err(e) = unsafe {
                wv.CallDevToolsProtocolMethod(
                    *method_w.as_ref().as_pcwstr(),
                    *params_w.as_ref().as_pcwstr(),
                    &handler,
                )
            } {
                if let Some((tx, _token)) = tx_slot.lock().unwrap_or_else(|e| e.into_inner()).take()
                {
                    let _ = tx.send(Err(format!("CallDevToolsProtocolMethod error: {e}")));
                }
                eprintln!("CallDevToolsProtocolMethod error: {e}");
            }
            LRESULT(0)
        }
        WM_HOTKEY => {
            let id = w_param.0 as i32;
            if id == HOTKEY_ID_MAIN {
                let _ = unsafe { PostMessageW(Some(hwnd), WM_APP_ACTIVATE, WPARAM(0), LPARAM(0)) };
            } else if id == HOTKEY_ID_QUICKCAPTURE {
                let _ = unsafe {
                    PostMessageW(
                        Some(hwnd),
                        WM_APP_WINDOW_CMD,
                        WPARAM(WIN_CMD_QUICK_CAPTURE),
                        LPARAM(0),
                    )
                };
            }
            LRESULT(0)
        }
        WM_TRAY_ICON => {
            let kind = (l_param.0 as u32) & 0xFFFF;
            if kind == WM_LBUTTONUP || kind == WM_LBUTTONDBLCLK {
                let _ = unsafe { PostMessageW(Some(hwnd), WM_APP_ACTIVATE, WPARAM(0), LPARAM(0)) };
            } else if kind == WM_RBUTTONUP {
                let locale = {
                    let ptr =
                        unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
                    let data_dir = if !ptr.is_null() {
                        Some(unsafe { &*ptr }.data_dir.as_path())
                    } else {
                        None
                    };
                    resolve_tray_menu_locale(data_dir)
                };
                match show_tray_menu(hwnd, locale) {
                    Some(TRAY_CMD_SHOW) => {
                        let _ = unsafe {
                            PostMessageW(Some(hwnd), WM_APP_ACTIVATE, WPARAM(0), LPARAM(0))
                        };
                    }
                    Some(TRAY_CMD_QUICK_CAPTURE) => {
                        let _ = unsafe {
                            PostMessageW(
                                Some(hwnd),
                                WM_APP_WINDOW_CMD,
                                WPARAM(WIN_CMD_QUICK_CAPTURE),
                                LPARAM(0),
                            )
                        };
                    }
                    Some(TRAY_CMD_EXIT) => {
                        let ptr =
                            unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
                        let state = if !ptr.is_null() {
                            Some(unsafe { &*ptr })
                        } else {
                            None
                        };
                        begin_graceful_close(hwnd, state);
                    }
                    _ => {}
                }
            }
            LRESULT(0)
        }
        WM_APP_CLOSE_ACK => {
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            if !ptr.is_null() {
                let state = unsafe { &*ptr };
                complete_graceful_close(hwnd, Some(state));
            }
            LRESULT(0)
        }
        WM_APP_HIDE_ACK => {
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            if !ptr.is_null() {
                let state = unsafe { &*ptr };
                let token = w_param.0 as u64;
                if !state.close_handshake.is_closing() && state.hide_suspend.complete_ack(token) {
                    begin_pre_suspend_trim(hwnd, state, std::time::Instant::now());
                }
            }
            LRESULT(0)
        }
        WM_APP_TRIM_ACK => {
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            if !ptr.is_null() {
                let state = unsafe { &*ptr };
                if !state.close_handshake.is_closing() && state.pre_suspend_trim.complete() {
                    commit_hide_suspend(hwnd, state, std::time::Instant::now());
                }
            }
            LRESULT(0)
        }
        WM_CLOSE => {
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            let state_opt = if !ptr.is_null() {
                Some(unsafe { &*ptr })
            } else {
                None
            };
            if let Some(state) = state_opt {
                if state.tray_resident.load(Ordering::Acquire) {
                    begin_hide_to_tray(hwnd, Some(state));
                    return LRESULT(0);
                }
            }
            begin_graceful_close(hwnd, state_opt);
            LRESULT(0)
        }
        WM_DESTROY => {
            unsafe {
                let _ = KillTimer(Some(hwnd), TIMER_HIDE_SUSPEND);
                let _ = KillTimer(Some(hwnd), TIMER_PRE_SUSPEND_TRIM);
                let _ = KillTimer(Some(hwnd), TIMER_IDLE_DETACH);
                let _ = KillTimer(Some(hwnd), TIMER_DETACH_COMMIT);
                let _ = KillTimer(Some(hwnd), TIMER_DETACH_TRIM);
                let _ = KillTimer(Some(hwnd), TIMER_CLOSE_COMMIT);
                let _ = KillTimer(Some(hwnd), TIMER_PREWARM_QUICK_CAPTURE);
            }
            remove_tray_icon(hwnd);
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *mut WindowState;
            if !ptr.is_null() {
                unsafe {
                    let state = &*ptr;
                    state.preload.invalidate();
                    purge_detached_event_queue(
                        &state.event_queue,
                        &state.event_pump_scheduled,
                        &state.events_accepted,
                    );
                    complete_and_clear_pending_resources(
                        &state.pending_resources,
                        &state.completed_resources,
                        &state.resource_pump_scheduled,
                    );
                    SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                    let _ = Box::from_raw(ptr);
                }
            }
            crate::ghost::stop_ghost_server();
            crate::decision::stop_decision_server();
            crate::lite_sidecar::stop_lite_server();
            unsafe { PostQuitMessage(0) };
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, w_param, l_param) },
    }
}

/// Launches the single Win32 frame + WebView2 controller loop with a [`HostHandle`] callback.
pub fn run_webview_host_with_handle(
    config: WebViewHostConfig,
    rpc_handler: Arc<dyn Fn(&RpcRequest) -> RpcResponse + Send + Sync>,
    lane_classifier: Option<RpcLaneClassifier>,
    dynamic_handler: Option<Arc<DynamicRouteHandler>>,
    on_ready: Option<Box<dyn FnOnce(HostHandle)>>,
) -> Result<(), Box<dyn std::error::Error>> {
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
    }
    let _ = unsafe { SetProcessDpiAwareness(PROCESS_PER_MONITOR_DPI_AWARE) };

    let class_name = CoTaskMemPWSTR::from("SykiLiteWindowClass");
    let title_w = CoTaskMemPWSTR::from(config.title.as_str());
    let hinstance = unsafe { GetModuleHandleW(None) }
        .ok()
        .map(|h| HINSTANCE(h.0));

    let app_icon = crate::host_lifecycle::load_app_icon();
    let wnd_class = WNDCLASSW {
        lpfnWndProc: Some(host_wnd_proc),
        hInstance: hinstance.unwrap_or_default(),
        hIcon: app_icon,
        hbrBackground: unsafe { CreateSolidBrush(COLORREF(0x001E_1E1E)) },
        lpszClassName: *class_name.as_ref().as_pcwstr(),
        ..Default::default()
    };
    let atom = unsafe { RegisterClassW(&wnd_class) };
    if atom == 0 {
        return Err(windows::core::Error::from_thread().into());
    }

    let hwnd = unsafe {
        CreateWindowExW(
            WS_EX_APPWINDOW,
            *class_name.as_ref().as_pcwstr(),
            *title_w.as_ref().as_pcwstr(),
            WS_OVERLAPPEDWINDOW,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            1280,
            820,
            None,
            None,
            hinstance,
            None,
        )?
    };

    let controller_slot: Rc<RefCell<Option<ICoreWebView2Controller>>> = Rc::new(RefCell::new(None));
    let webview_slot: Rc<RefCell<Option<ICoreWebView2>>> = Rc::new(RefCell::new(None));
    let env_slot: Rc<RefCell<Option<ICoreWebView2Environment>>> = Rc::new(RefCell::new(None));
    let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    let startup_t0 = std::time::Instant::now();
    crate::assets::prewarm_boot_assets();
    let perf_params = load_perf_params_value();
    let browser_args = perf_params
        .as_ref()
        .and_then(|v| v.pointer("/webview/browserArgs"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(DEFAULT_BROWSER_ARGS)
        .to_string();
    let detach_commit_ms = perf_params
        .as_ref()
        .and_then(|v| v.pointer("/webview/detachCommitMs"))
        .and_then(|v| v.as_u64())
        .map(|ms| ms.clamp(80, 1000) as u32)
        .unwrap_or(200);
    let close_commit_ms = perf_params
        .as_ref()
        .and_then(|v| v.pointer("/webview/closeCommitMs"))
        .and_then(|v| v.as_u64())
        .map(|ms| ms.clamp(100, MAX_CLOSE_COMMIT_MS as u64) as u32)
        .unwrap_or(DEFAULT_CLOSE_COMMIT_MS);
    let hide_commit_ms = perf_params
        .as_ref()
        .and_then(|v| v.pointer("/webview/hideCommitMs"))
        .and_then(|v| v.as_u64())
        .map(|ms| ms.clamp(100, MAX_HIDE_COMMIT_MS as u64) as u32)
        .unwrap_or(DEFAULT_HIDE_COMMIT_MS);
    let data_dir = config
        .user_data_dir
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| syki_core::rpc::RuntimeEnv::from_env().data_dir);
    let startup_cfg = read_startup_config_snapshot(&data_dir);
    let StartupBootMembrane {
        snapshot: boot_membrane_init,
        session_meta: startup_session_meta,
        session_json: startup_session_raw,
    } = read_boot_membrane_snapshot(
        &data_dir,
        startup_cfg.parsed_val.as_ref(),
        config.startup_file.as_deref(),
    );
    let init_dark_title = if boot_membrane_init.palette.dark_title_bar {
        1i32
    } else {
        0i32
    };
    let reattach_cache = Arc::new(Mutex::new(CachedReattachState::from_startup(
        &startup_cfg,
        boot_membrane_init,
        startup_session_meta,
    )));
    let init_main_hk = startup_cfg.main_hk;
    let init_qc_hk = startup_cfg.qc_hk;
    let mut idle_detach_ms = startup_cfg.idle_detach_ms;
    let init_tray_resident = startup_cfg.tray_resident;
    let startup_config_raw = startup_cfg.raw_json;
    if std::env::var("SYKI_IDLE_DETACH_MS").is_err() && idle_detach_ms == 300_000 {
        if let Some(p_ms) = perf_params
            .as_ref()
            .and_then(|v| v.pointer("/webview/idleDetachMs"))
            .and_then(|v| v.as_u64())
        {
            idle_detach_ms = p_ms.clamp(60_000, 600_000) as u32;
        }
    }
    let hotkey_main = Arc::new(Mutex::new(init_main_hk.clone()));
    let hotkey_qc = Arc::new(Mutex::new(init_qc_hk.clone()));
    let tray_resident = Arc::new(AtomicBool::new(init_tray_resident));
    let event_sender_slot: Rc<RefCell<Option<EventSender>>> = Rc::new(RefCell::new(None));
    let task_guard = ActiveTaskGuard::new();
    let task_guard_for_handle = task_guard.clone();
    let detach_guard_fn: DetachGuard = create_detach_guard(&task_guard);
    let on_detach: Arc<Mutex<Option<DetachCallback>>> = Arc::new(Mutex::new(None));
    let nav_ready = Arc::new(AtomicBool::new(false));
    let frontend_ready = Arc::new(FrontendReadySignal::new());
    let event_pump_scheduled = Arc::new(AtomicBool::new(false));
    let events_accepted = Arc::new(AtomicBool::new(true));
    let startup_error: Rc<RefCell<Option<String>>> = Rc::new(RefCell::new(None));
    let lane_classifier = lane_classifier.unwrap_or_else(|| Arc::new(classify_rpc_lane));
    let boxed_state = Box::new(WindowState {
        controller: Rc::clone(&controller_slot),
        webview: Rc::clone(&webview_slot),
        webview_3: RefCell::new(None),
        webview_19: RefCell::new(None),
        environment: Rc::clone(&env_slot),
        rpc_handler,
        lane_classifier,
        dynamic_handler,
        virtual_origin: config.virtual_origin,
        debug: config.debug,
        event_queue: Arc::clone(&event_queue),
        event_pump_scheduled: Arc::clone(&event_pump_scheduled),
        events_accepted: Arc::clone(&events_accepted),
        canvas: RefCell::new(CanvasHostState::new()),
        webview_memory_low: Cell::new(false),
        activate_focus_moved: Cell::new(false),
        last_controller_bounds: Cell::new(None),
        hotkey_main: Arc::clone(&hotkey_main),
        hotkey_qc: Arc::clone(&hotkey_qc),
        tray_resident: Arc::clone(&tray_resident),
        data_dir,
        perf_params: perf_params.clone(),
        idle_detach_ms,
        detach_commit_ms,
        close_handshake: CloseHandshake::new(u64::from(close_commit_ms)),
        hide_suspend: HideSuspendCoordinator::new(hide_commit_ms),
        pre_suspend_trim: PreSuspendTrimHandshake::new(DEFAULT_PRE_SUSPEND_TRIM_MS),
        detach_guard: Some(detach_guard_fn),
        on_detach: Arc::clone(&on_detach),
        task_guard,
        rpc_pool: Arc::new(Mutex::new(None)),
        resource_pool: Arc::new(Mutex::new(None)),
        pending_resources: Rc::new(RefCell::new(HashMap::new())),
        completed_resources: Arc::new(Mutex::new(VecDeque::new())),
        resource_pump_scheduled: Arc::new(AtomicBool::new(false)),
        next_resource_id: Rc::new(Cell::new(1)),
        com_tokens: Rc::new(RefCell::new(None)),
        preload: Arc::new(PreloadCoordinator::new()),
        nav_ready: Arc::clone(&nav_ready),
        frontend_ready: Arc::clone(&frontend_ready),
        event_sender: Rc::clone(&event_sender_slot),
        early_input: RefCell::new(EarlyStartupInput::default()),
        reattach_cache: Arc::clone(&reattach_cache),
        boot_membrane_traced: Cell::new(false),
        startup_t0,
        startup_preload_rx: RefCell::new(None),
        pending_attach_on_env_ready: Cell::new(false),
        startup_error: Rc::clone(&startup_error),
    });
    let state_ptr = Box::into_raw(boxed_state);
    unsafe {
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, state_ptr as isize);
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            &init_dark_title as *const _ as *const _,
            std::mem::size_of::<i32>() as u32,
        );
    }

    // Trigger host readiness (including IpcPipeServer::start) strictly before
    // CreateCoreWebView2EnvironmentWithOptions (ADR-0002) so IPC binds early
    // and never delays entry into GetMessageW after attach_webview_controller.
    let has_on_ready = on_ready.is_some();
    if let Some(cb) = on_ready {
        let hwnd_raw = hwnd.0 as isize;
        let q_for_sender = Arc::clone(&event_queue);
        let scheduled_for_sender = Arc::clone(&event_pump_scheduled);
        let accepted_for_sender = Arc::clone(&events_accepted);
        let sender: EventSender = Arc::new(move |ev: RpcEvent| {
            if !accepted_for_sender.load(Ordering::Acquire) {
                return;
            }
            if let Ok(json) = serde_json::to_string(&ev) {
                enqueue_event_and_schedule(
                    &q_for_sender,
                    &scheduled_for_sender,
                    &accepted_for_sender,
                    json,
                    || unsafe {
                        let _ = PostMessageW(
                            Some(HWND(hwnd_raw as *mut _)),
                            WM_APP_PUSH_EVENT,
                            WPARAM(0),
                            LPARAM(0),
                        );
                    },
                );
            }
        });
        *event_sender_slot.borrow_mut() = Some(sender.clone());
        cb(HostHandle {
            event_sender: sender,
            task_guard: task_guard_for_handle,
            hwnd_raw,
            hotkey_main,
            hotkey_qc,
            frontend_ready: Arc::clone(&frontend_ready),
            tray_resident: Arc::clone(&tray_resident),
            on_detach: Arc::clone(&on_detach),
            reattach_cache: Arc::clone(&reattach_cache),
        });
        write_perf_trace_event("host_ready", startup_t0.elapsed().as_secs_f64() * 1000.0);
    }

    let user_data_str = config.user_data_dir.to_string_lossy().into_owned();
    let browser_args_for_env = browser_args;
    let preload_rx = {
        let preload_dir = unsafe { &*state_ptr }.data_dir.clone();
        let reattach_cache_for_preload = Arc::clone(&reattach_cache);
        let preload_t0 = startup_t0;
        let (ptx, prx) = mpsc::channel();
        std::thread::spawn(move || {
            let ext_roots = crate::ext_store::ExtRoots::new(
                crate::ext_store::portable_dir_from_exe(),
                preload_dir.clone(),
                crate::ext_store::safe_mode_from_args(),
            );
            let ext_flags = ext_roots.preload_ext_flags();
            {
                let mut cache = reattach_cache_for_preload
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                cache.set_ext_cache(ext_roots, ext_flags.clone());
            }
            let preload_seed = PreloadSeed {
                config_json: Some(startup_config_raw),
                session_json: startup_session_raw,
                perf_params: Some(perf_params),
                ext_flags: Some(ext_flags),
                defer_session: false,
            };
            let script = build_preload_script_with_seed(&preload_dir, Some(&preload_seed));
            write_perf_trace_event(
                "preload_build_done",
                preload_t0.elapsed().as_secs_f64() * 1000.0,
            );
            let _ = ptx.send(script);
        });
        prx
    };
    *unsafe { &*state_ptr }.startup_preload_rx.borrow_mut() = Some(preload_rx);
    write_perf_trace_event(
        "environment_create_started",
        startup_t0.elapsed().as_secs_f64() * 1000.0,
    );
    let env_hwnd_raw = hwnd.0 as isize;
    let env_handler =
        CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |error_code, env| {
            let res: Result<ICoreWebView2Environment, windows::core::Error> = match error_code {
                Ok(()) => env.ok_or_else(|| windows::core::Error::from(E_POINTER)),
                Err(err) => Err(err),
            };
            let boxed = Box::into_raw(Box::new(res));
            let posted = unsafe {
                PostMessageW(
                    Some(HWND(env_hwnd_raw as *mut _)),
                    WM_APP_ENV_READY,
                    WPARAM(0),
                    LPARAM(boxed as isize),
                )
            };
            if posted.is_err() {
                let _ = unsafe { Box::from_raw(boxed) };
            }
            Ok(())
        }));
    unsafe {
        let user_data_w = CoTaskMemPWSTR::from(user_data_str.as_str());
        let opts = webview2_com::CoreWebView2EnvironmentOptions::default();
        opts.set_additional_browser_arguments(browser_args_for_env);
        let opts_iface: ICoreWebView2EnvironmentOptions = opts.into();
        CreateCoreWebView2EnvironmentWithOptions(
            PCWSTR::null(),
            *user_data_w.as_ref().as_pcwstr(),
            &opts_iface,
            &env_handler,
        )
        .map_err(webview2_com::Error::WindowsError)?;
    }

    // Show the host frame without a synchronous UpdateWindow so GetMessageW runs
    // immediately and dispatches WM_APP_ENV_READY (starting CreateCoreWebView2Controller)
    // before WM_PAINT runs paint_boot_membrane (posted messages outrank WM_PAINT).
    unsafe {
        let _ = ShowWindow(hwnd, SW_SHOW);
    }
    write_perf_trace_event("window_shown", startup_t0.elapsed().as_secs_f64() * 1000.0);

    let _ = apply_hotkey(hwnd, HOTKEY_ID_MAIN, &init_main_hk);
    let _ = apply_hotkey(hwnd, HOTKEY_ID_QUICKCAPTURE, &init_qc_hk);
    // Offload Shell_NotifyIconW to a background thread so Explorer IPC never blocks
    // WebView2 WebResourceRequested callbacks on the UI thread during boot.
    {
        let tray_hwnd = hwnd.0 as isize;
        let tray_title = config.title.clone();
        std::thread::spawn(move || {
            let _ = add_tray_icon(HWND(tray_hwnd as *mut _), &tray_title);
        });
    }

    if has_on_ready {
        unsafe {
            let _ = SetTimer(
                Some(hwnd),
                TIMER_PREWARM_QUICK_CAPTURE,
                PREWARM_QUICK_CAPTURE_DELAY_MS,
                None,
            );
        }
    }

    let mut msg = MSG::default();
    loop {
        let res = unsafe { GetMessageW(&mut msg, None, 0, 0).0 };
        match res {
            -1 => return Err(windows::core::Error::from_thread().into()),
            0 => break,
            _ => unsafe {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            },
        }
    }

    if let Some(err) = startup_error.borrow_mut().take() {
        return Err(err.into());
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispatch_rpc_message_handles_tracer_methods_and_errors() {
        let version_reply = dispatch_rpc_message(
            r#"{"id":"1","method":"getAppVersion","params":{}}"#,
            &default_tracer_handler,
        );
        let parsed: RpcResponse = serde_json::from_str(&version_reply).expect("valid response");
        assert!(parsed.ok);
        assert_eq!(parsed.id, "1");
        assert_eq!(
            parsed.result,
            Some(serde_json::json!(syki_core::APP_VERSION))
        );

        let ready_reply = dispatch_rpc_message(
            r#"{"id":"2","method":"uiReady","params":{}}"#,
            &default_tracer_handler,
        );
        let ready: RpcResponse = serde_json::from_str(&ready_reply).expect("valid response");
        assert!(ready.ok);
        assert_eq!(ready.result, Some(serde_json::json!(true)));

        let unknown_reply = dispatch_rpc_message(
            r#"{"id":"3","method":"nope","params":{}}"#,
            &default_tracer_handler,
        );
        let unknown: RpcResponse = serde_json::from_str(&unknown_reply).expect("valid response");
        assert!(!unknown.ok);
        assert_eq!(unknown.error.as_deref(), Some("unknown method: nope"));

        let bad_json = dispatch_rpc_message("{not json", &default_tracer_handler);
        let bad: RpcResponse = serde_json::from_str(&bad_json).expect("valid error envelope");
        assert!(!bad.ok);
        assert!(bad
            .error
            .as_deref()
            .unwrap_or("")
            .starts_with("invalid rpc request:"));
    }

    #[test]
    fn resolve_virtual_request_enforces_origin_and_routes_dynamic_paths() {
        let dynamic: DynamicRouteHandler = Box::new(|req| {
            if req.rel_path == "/api/print/preview.pdf" {
                Some(ResourceResponse::simple(
                    200,
                    "application/pdf",
                    b"%PDF-1.4".to_vec(),
                ))
            } else {
                None
            }
        });

        let root = resolve_virtual_request("https://app.syki.local/", Some(&dynamic))
            .expect("root index serves");
        assert_eq!(root.0, 200);
        assert_eq!(root.1, "text/html; charset=utf-8");

        let bundle = resolve_virtual_request(
            "https://app.syki.local/__boot_bundle.js?v=1.0.0",
            Some(&dynamic),
        )
        .expect("__boot_bundle.js serves");
        assert_eq!(bundle.0, 200);
        assert_eq!(bundle.1, "application/javascript; charset=utf-8");

        let pdf = resolve_virtual_request(
            "https://app.syki.local/api/print/preview.pdf",
            Some(&dynamic),
        )
        .expect("dynamic pdf route serves");
        assert_eq!(pdf, (200, "application/pdf", b"%PDF-1.4".to_vec()));

        assert!(
            resolve_virtual_request("https://evil.example/index.html", Some(&dynamic)).is_none(),
            "external origins must never fall through"
        );
        assert!(
            resolve_virtual_request("http://app.syki.local/index.html", Some(&dynamic)).is_none(),
            "non-https origin must be rejected"
        );
    }

    #[test]
    fn tray_resident_defaults_true_and_respects_false() {
        let dir = std::env::temp_dir().join(format!("syki_tray_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");

        assert!(read_startup_config_snapshot(&dir).tray_resident);
        assert!(parse_tray_resident_from_json("invalid json"));

        let lang_only = r#"{"general":{"language":"ja"}}"#;
        std::fs::write(dir.join("config.json"), lang_only).unwrap();
        assert!(read_startup_config_snapshot(&dir).tray_resident);
        assert!(parse_tray_resident_from_json(lang_only));

        let tray_false = r#"{"general":{"trayResident":false}}"#;
        std::fs::write(dir.join("config.json"), tray_false).unwrap();
        assert!(!read_startup_config_snapshot(&dir).tray_resident);
        assert!(!parse_tray_resident_from_json(tray_false));

        let tray_true = r#"{"general":{"trayResident":true}}"#;
        std::fs::write(dir.join("config.json"), tray_true).unwrap();
        assert!(read_startup_config_snapshot(&dir).tray_resident);
        assert!(parse_tray_resident_from_json(tray_true));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn is_allowed_virtual_uri_accepts_only_virtual_origin() {
        assert!(is_allowed_virtual_uri("https://app.syki.local/"));
        assert!(is_allowed_virtual_uri("https://app.syki.local/index.html"));
        assert!(is_allowed_virtual_uri(
            "https://app.syki.local/api/image?path=test.png"
        ));

        for rejected in [
            "",
            "https://app.syki.local",
            "https://app.syki.local.evil.example/",
            "http://app.syki.local/",
            "http://app.syki.local/index.html",
            "ws://app.syki.local/",
            "wss://app.syki.local/",
            "ws://127.0.0.1:1/",
            "wss://evil.example/socket",
            "https://evil.example/",
            "https://evil.example/index.html",
            "file:///C:/Windows/win.ini",
            "data:text/html,<script>alert(1)</script>",
            "javascript:alert(1)",
            "about:blank",
        ] {
            assert!(
                !is_allowed_virtual_uri(rejected),
                "expected URI to be rejected: {rejected}"
            );
        }
    }

    #[test]
    fn response_headers_apply_csp_to_index_and_no_store_to_ext() {
        let csp = crate::ext_store::content_security_policy();
        let script_src = csp
            .split(';')
            .map(str::trim)
            .find(|d| d.starts_with("script-src "))
            .expect("CSP must include script-src");
        assert!(
            !script_src.contains("'unsafe-inline'"),
            "script-src must exclude 'unsafe-inline': {script_src}"
        );
        assert!(
            csp.contains("object-src 'none'"),
            "CSP must set object-src 'none': {csp}"
        );

        let root_hdr = build_response_headers(200, "text/html; charset=utf-8", "");
        assert!(root_hdr.contains("Cache-Control: no-store"));
        assert!(root_hdr.contains(&format!("Content-Security-Policy: {csp}")));
        assert!(root_hdr.contains("X-Content-Type-Options: nosniff"));

        let idx_hdr = build_response_headers(200, "text/html; charset=utf-8", "index.html");
        assert!(idx_hdr.contains("Content-Security-Policy:"));
        assert!(idx_hdr.contains("X-Content-Type-Options: nosniff"));

        let ext_hdr = build_response_headers_with_meta(
            200,
            "text/css; charset=utf-8",
            "__ext/r/1/user.css",
            Some("W/\"10-1-0\""),
            Some("Tue, 15 Dec 2026 03:37:04 GMT"),
            Some(16),
        );
        assert!(ext_hdr.contains("Cache-Control: private, max-age=0, must-revalidate"));
        assert!(ext_hdr.contains("ETag: W/\"10-1-0\""));
        assert!(ext_hdr.contains("Last-Modified: Tue, 15 Dec 2026 03:37:04 GMT"));
        assert!(ext_hdr.contains("Content-Length: 16"));
        assert!(!ext_hdr.contains("Content-Security-Policy:"));
        assert!(ext_hdr.contains("X-Content-Type-Options: nosniff"));

        let ext_304_hdr = build_response_headers_with_meta(
            304,
            "text/css; charset=utf-8",
            "__ext/r/1/user.css",
            Some("W/\"10-1-0\""),
            Some("Tue, 15 Dec 2026 03:37:04 GMT"),
            Some(16),
        );
        assert!(ext_304_hdr.contains("Cache-Control: private, max-age=0, must-revalidate"));
        assert!(ext_304_hdr.contains("ETag: W/\"10-1-0\""));
        assert!(!ext_304_hdr.contains("Content-Length:"));
        assert_eq!(reason_phrase_for(304), "Not Modified");
        assert_eq!(reason_phrase_for(413), "Payload Too Large");

        let ext_403_hdr =
            build_response_headers(403, "text/plain; charset=utf-8", "__ext/r/1/user.css");
        assert!(ext_403_hdr.contains("Cache-Control: no-store"));

        let ext_svg_hdr =
            build_response_headers(200, "image/svg+xml", "__ext/plugins/p1/assets/icon.svg");
        assert!(ext_svg_hdr.contains("Cache-Control: private, max-age=0, must-revalidate"));
        assert!(ext_svg_hdr.contains("Content-Security-Policy: default-src 'none'; sandbox"));
        assert!(ext_svg_hdr.contains("X-Content-Type-Options: nosniff"));

        let js_hdr =
            build_response_headers(200, "application/javascript; charset=utf-8", "js/app.js");
        assert!(js_hdr.contains("Cache-Control: public, max-age=31536000, immutable"));
        assert!(!js_hdr.contains("Content-Security-Policy:"));
        assert!(js_hdr.contains("X-Content-Type-Options: nosniff"));

        for img_path in ["api/image", "/api/image", "/api/image?path=x.svg"] {
            let svg_hdr = build_response_headers_with_meta(
                200,
                "image/svg+xml",
                img_path,
                Some("W/\"2a-5-0\""),
                None,
                Some(42),
            );
            assert!(svg_hdr.contains("Cache-Control: private, max-age=0, must-revalidate"));
            assert!(svg_hdr.contains("ETag: W/\"2a-5-0\""));
            assert!(svg_hdr.contains("Content-Length: 42"));
            assert!(svg_hdr.contains("Content-Security-Policy: default-src 'none'; sandbox"));
            assert!(svg_hdr.contains("X-Content-Type-Options: nosniff"));

            let err_hdr = build_response_headers(403, "text/plain; charset=utf-8", img_path);
            assert!(err_hdr.contains("Cache-Control: no-store"));
            assert!(err_hdr.contains("Content-Security-Policy: default-src 'none'; sandbox"));
        }

        let worker_csp = crate::ext_store::worker_content_security_policy();
        assert!(worker_csp.contains("worker-src 'none'"));
        assert!(worker_csp.contains("connect-src 'none'"));
        assert!(worker_csp.contains("script-src 'self' https://app.syki.local"));
        assert!(worker_csp.contains("object-src 'none'"));

        for worker_path in ["js/plugin_worker.js", "/js/plugin_worker.js"] {
            let hdr =
                build_response_headers(200, "application/javascript; charset=utf-8", worker_path);
            assert!(hdr.contains("Cache-Control: public, max-age=31536000, immutable"));
            assert!(hdr.contains(&format!("Content-Security-Policy: {worker_csp}")));
            assert!(hdr.contains("X-Content-Type-Options: nosniff"));
        }

        let codec_hdr = build_response_headers(
            200,
            "application/javascript; charset=utf-8",
            "js/plugin_rpc_codec.js",
        );
        assert!(codec_hdr.contains(&format!("Content-Security-Policy: {worker_csp}")));
        assert!(codec_hdr.contains("X-Content-Type-Options: nosniff"));

        for ext_js_path in [
            "__ext/r/1/plugins/p1/plugin.js",
            "/__ext/r/1/plugins/p1/plugin.js",
            "__ext/r/1/plugins/p1/nested.js?v=1",
        ] {
            let hdr =
                build_response_headers(200, "application/javascript; charset=utf-8", ext_js_path);
            assert!(hdr.contains("Cache-Control: private, max-age=0, must-revalidate"));
            assert!(hdr.contains(&format!("Content-Security-Policy: {worker_csp}")));
            assert!(hdr.contains("X-Content-Type-Options: nosniff"));
        }

        assert!(WEB_RESOURCE_FILTER_PATTERNS.contains(&"ws://*"));
        assert!(WEB_RESOURCE_FILTER_PATTERNS.contains(&"wss://*"));
    }

    fn parse_preload_json(script: &str) -> serde_json::Value {
        let first_line = script.lines().next().unwrap_or("");
        let json_str = first_line
            .strip_prefix("window.__sykiPreload = ")
            .and_then(|s| s.strip_suffix(';'))
            .expect("valid preload assignment");
        serde_json::from_str(json_str).expect("valid json")
    }

    #[test]
    fn preload_script_includes_ext_flags_and_preserves_existing_keys() {
        let dir = crate::test_support::TempTestDir::new("syki_preload_ext");
        std::fs::write(dir.join("user.css"), b"body {}").unwrap();

        let script = build_preload_script_with_seed(&dir, None);
        let parsed = parse_preload_json(&script);
        assert!(parsed.get("config").is_some());
        assert!(parsed.get("session").is_some());
        assert_eq!(parsed["caps"]["os"], "win32");
        assert_eq!(parsed["ext"]["hasUserCss"], true);
        assert!(parsed["ext"]["hasPlugins"].is_boolean());
        assert!(parsed["ext"]["safeMode"].is_boolean());
        assert!(parsed["ext"]["isPortableCss"].is_boolean());
        assert!(
            script.contains("initUserCss"),
            "preload script must include ext_css initialization"
        );
        assert!(
            script.contains("__earlyKeys"),
            "preload script must include early_key_hook"
        );
        assert!(
            script.contains("syki_look"),
            "preload script must include boot_look"
        );
    }

    #[test]
    fn preload_script_reassembles_v2_session_buffers_and_reads_legacy() {
        let dir = crate::test_support::TempTestDir::new("syki_preload_sess");

        let store = syki_core::storage::SessionStore::new(dir.join("session.json"));
        let delta = serde_json::json!({
            "manifest": {
                "version": 2,
                "activeTabId": "t1",
                "tabs": [
                    { "id": "t1", "title": "draft.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 1 }
                ]
            },
            "buffers": { "t1": "preloaded buffer text" }
        });
        store
            .save_delta_raw_with_durability(
                &delta.to_string(),
                syki_core::storage::SessionSaveDurability::Autosave,
            )
            .expect("save delta");

        let script = build_preload_script_with_seed(&dir, None);
        let parsed = parse_preload_json(&script);
        assert!(
            parsed["session"].is_object(),
            "cold-start session preload must be embedded as a JSON object, not a double-encoded string"
        );
        assert_eq!(
            parsed["session"]["tabs"][0]["content"],
            "preloaded buffer text"
        );
    }

    fn new_notify_channel() -> (Arc<dyn Fn() + Send + Sync>, mpsc::Receiver<()>) {
        let (notify_tx, notify_rx) = mpsc::channel::<()>();
        let notify_tx = Mutex::new(notify_tx);
        let notify: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            let _ = notify_tx.lock().unwrap_or_else(|e| e.into_inner()).send(());
        });
        (notify, notify_rx)
    }

    struct RpcLaneHarness {
        pool: RpcWorkerPool,
        event_queue: Arc<Mutex<VecDeque<String>>>,
        notify_rx: mpsc::Receiver<()>,
        enter_barrier: Arc<std::sync::Barrier>,
        release_barrier: Arc<std::sync::Barrier>,
    }

    impl RpcLaneHarness {
        fn new_gated(
            barrier_workers: usize,
            is_gated: impl Fn(&RpcRequest) -> bool + Send + Sync + 'static,
            gated_result: impl Fn(&RpcRequest) -> serde_json::Value + Send + Sync + 'static,
            ungated_result: impl Fn(&RpcRequest) -> serde_json::Value + Send + Sync + 'static,
            classifier: impl Fn(&str) -> RpcLane + Send + Sync + 'static,
        ) -> Self {
            let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
            let (notify, notify_rx) = new_notify_channel();

            let enter_barrier = Arc::new(std::sync::Barrier::new(barrier_workers + 1));
            let release_barrier = Arc::new(std::sync::Barrier::new(barrier_workers + 1));
            let enter_for_handler = Arc::clone(&enter_barrier);
            let release_for_handler = Arc::clone(&release_barrier);

            let handler: Arc<dyn Fn(&RpcRequest) -> RpcResponse + Send + Sync> =
                Arc::new(move |req: &RpcRequest| {
                    if is_gated(req) {
                        enter_for_handler.wait();
                        release_for_handler.wait();
                        RpcResponse::ok(&req.id, gated_result(req))
                    } else {
                        RpcResponse::ok(&req.id, ungated_result(req))
                    }
                });

            let pool = RpcWorkerPool::new(
                handler,
                Arc::new(classifier),
                Arc::clone(&event_queue),
                notify,
            );
            Self {
                pool,
                event_queue,
                notify_rx,
                enter_barrier,
                release_barrier,
            }
        }

        fn submit(&self, id: &str, method: &str) {
            self.pool.submit_raw(format!(
                r#"{{"id":"{id}","method":"{method}","params":{{}}}}"#
            ));
        }

        fn submit_batch(&self, id_prefix: &str, methods: &[&str]) {
            for (idx, method) in methods.iter().enumerate() {
                self.submit(&format!("{id_prefix}-{idx}"), method);
            }
        }

        fn submit_and_expect_within(
            &self,
            id: &str,
            method: &str,
            limit: std::time::Duration,
            timeout_msg: &str,
        ) -> RpcResponse {
            let start = std::time::Instant::now();
            self.submit(id, method);
            self.notify_rx
                .recv_timeout(limit)
                .unwrap_or_else(|_| panic!("{timeout_msg}"));
            let elapsed = start.elapsed();
            assert!(
                elapsed < limit,
                "expected {method} to complete in < {limit:?}, took {elapsed:?}"
            );
            let raw = self
                .event_queue
                .lock()
                .unwrap()
                .pop_front()
                .expect("response queued");
            let resp: RpcResponse = serde_json::from_str(&raw).expect("valid RpcResponse envelope");
            assert!(resp.ok, "expected ok=true for {method}");
            assert_eq!(resp.id, id);
            resp
        }

        fn assert_fast_probes(
            &self,
            probes: &[(&str, &str)],
            limit: std::time::Duration,
            stall_context: &str,
        ) {
            for &(id, method) in probes {
                let resp = self.submit_and_expect_within(
                    id,
                    method,
                    limit,
                    &format!("{method} must complete within {limit:?} {stall_context}"),
                );
                assert!(resp.error.is_none());
                assert_eq!(
                    resp.result,
                    Some(serde_json::json!({ "method": method, "lane": "fast" }))
                );
            }
        }

        fn release_and_drain(&self, count: usize, expect_msg: &str) -> Vec<RpcResponse> {
            self.release_barrier.wait();
            for _ in 0..count {
                self.notify_rx
                    .recv_timeout(std::time::Duration::from_secs(2))
                    .expect(expect_msg);
            }
            self.event_queue
                .lock()
                .unwrap()
                .drain(..)
                .map(|raw| serde_json::from_str(&raw).expect("valid RpcResponse envelope"))
                .collect()
        }

        fn assert_drained_ok_prefix(drained: &[RpcResponse], expected_len: usize, prefix: &str) {
            assert_eq!(drained.len(), expected_len);
            for resp in drained {
                assert!(resp.ok);
                assert!(resp.id.starts_with(prefix));
            }
        }
    }

    #[test]
    fn blocking_lane_saturation_does_not_stall_fast_rpc() {
        let h = RpcLaneHarness::new_gated(
            BLOCKING_RPC_WORKERS,
            |req| classify_rpc_lane(&req.method) == RpcLane::Blocking,
            |_| serde_json::json!({ "lane": "blocking" }),
            |_| serde_json::json!({ "lane": "fast" }),
            classify_rpc_lane,
        );
        assert!(
            !h.pool.has_blocking_pool(),
            "blocking pool must be spawned lazily on first blocking RPC"
        );

        h.submit_batch(
            "blk",
            &[
                "openFile",
                "fetchModels",
                "extractPiiSpans",
                "runCommandFilter",
            ],
        );

        // Wait until all 4 blocking workers are actively held inside the handler.
        h.enter_barrier.wait();
        assert!(
            h.pool.has_blocking_pool(),
            "blocking pool should be initialized once blocking RPCs arrive"
        );

        h.submit_and_expect_within(
            "fast-1",
            "readFileByPath",
            std::time::Duration::from_millis(250),
            "fast RPC must complete within 250 ms while all 4 blocking workers are occupied",
        );

        // Release the 4 blocking workers and confirm all 4 blocking responses complete.
        let drained = h.release_and_drain(
            BLOCKING_RPC_WORKERS,
            "blocking RPC should finish after barrier release",
        );
        RpcLaneHarness::assert_drained_ok_prefix(&drained, BLOCKING_RPC_WORKERS, "blk-");
    }

    #[test]
    fn blocking_lane_saturation_does_not_stall_search_rpc() {
        let h = RpcLaneHarness::new_gated(
            BLOCKING_RPC_WORKERS,
            |req| classify_rpc_lane(&req.method) == RpcLane::Blocking,
            |_| serde_json::json!({ "lane": "blocking" }),
            |_| serde_json::json!({ "lane": "search" }),
            classify_rpc_lane,
        );
        assert!(
            !h.pool.has_search_pool(),
            "search pool must be spawned lazily on first search RPC"
        );
        assert!(
            !h.pool.has_blocking_pool(),
            "blocking pool must be spawned lazily on first blocking RPC"
        );

        h.submit_batch(
            "blk",
            &["printSavePdf", "openFile", "fetchModels", "extractPiiSpans"],
        );

        // Hold all 4 blocking workers inside slow jobs.
        h.enter_barrier.wait();

        let search_methods = [
            "searchScraps",
            "searchScrapsSemantic",
            "checkFilesDiskSig",
            "semanticStatus",
            "scrapFilterOptions",
        ];
        for (idx, method) in search_methods.iter().enumerate() {
            h.submit_and_expect_within(
                &format!("search-{idx}"),
                method,
                std::time::Duration::from_millis(250),
                &format!(
                    "search-lane RPC {method} must complete without waiting on saturated blocking lane"
                ),
            );
        }
        assert!(
            h.pool.has_search_pool(),
            "search pool should be initialized once search RPCs arrive"
        );

        // Release all 4 blocking workers.
        h.release_and_drain(
            BLOCKING_RPC_WORKERS,
            "blocking RPC should finish after barrier release",
        );
    }

    #[test]
    fn search_lane_saturation_does_not_stall_fast_rpc() {
        let h = RpcLaneHarness::new_gated(
            SEARCH_RPC_WORKERS,
            |req| classify_rpc_lane(&req.method) == RpcLane::Search,
            |_| serde_json::json!({ "lane": "search" }),
            |_| serde_json::json!({ "lane": "fast" }),
            classify_rpc_lane,
        );

        for idx in 0..SEARCH_RPC_WORKERS {
            h.submit(&format!("srch-{idx}"), "searchScraps");
        }
        h.enter_barrier.wait();

        h.submit_and_expect_within(
            "fast-1",
            "readFileByPath",
            std::time::Duration::from_millis(250),
            "fast RPC must not stall behind saturated search lane",
        );

        h.release_and_drain(
            SEARCH_RPC_WORKERS,
            "search RPC should finish after barrier release",
        );
    }

    #[test]
    fn io_lane_saturation_does_not_stall_fast_rpc() {
        let h = RpcLaneHarness::new_gated(
            IO_RPC_WORKERS,
            |req| classify_rpc_lane(&req.method) == RpcLane::Io,
            |req| serde_json::json!({ "method": req.method, "lane": "io" }),
            |req| serde_json::json!({ "method": req.method, "lane": "fast" }),
            classify_rpc_lane,
        );
        assert!(
            !h.pool.has_io_pool(),
            "io pool must be spawned lazily on first persistence RPC"
        );

        h.submit_batch("io", &["saveFile", "appendEditLedger"]);
        h.enter_barrier.wait();
        assert!(
            h.pool.has_io_pool(),
            "io pool should be initialized once persistence RPCs arrive"
        );

        h.assert_fast_probes(
            &[
                ("fast-ime", "setIMEMode"),
                ("fast-read", "readFileByPath"),
                ("fast-win", "minimizeWindow"),
            ],
            std::time::Duration::from_millis(250),
            "while all persistence I/O workers are occupied",
        );

        let drained = h.release_and_drain(
            IO_RPC_WORKERS,
            "persistence I/O RPC should finish after barrier release",
        );
        RpcLaneHarness::assert_drained_ok_prefix(&drained, IO_RPC_WORKERS, "io-");
    }

    #[test]
    fn session_lane_serializes_saves_in_fifo_order_without_stalling_fast_rpc() {
        let exec_order = Arc::new(Mutex::new(Vec::<String>::new()));
        let exec_order_handler = Arc::clone(&exec_order);
        let first_entered = Arc::new(std::sync::Barrier::new(2));
        let first_entered_handler = Arc::clone(&first_entered);
        let release_first = Arc::new(std::sync::Barrier::new(2));
        let release_first_handler = Arc::clone(&release_first);
        let event_queue = Arc::new(Mutex::new(VecDeque::<String>::new()));
        let notify: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});

        let handler: Arc<dyn Fn(&RpcRequest) -> RpcResponse + Send + Sync> =
            Arc::new(move |req: &RpcRequest| {
                if classify_rpc_lane(&req.method) == RpcLane::Session {
                    exec_order_handler
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push(req.id.clone());
                    if req.id == "sess-1" {
                        first_entered_handler.wait();
                        release_first_handler.wait();
                    }
                    RpcResponse::ok(&req.id, serde_json::json!({ "lane": "session" }))
                } else {
                    RpcResponse::ok(&req.id, serde_json::json!({ "lane": "fast" }))
                }
            });

        let pool = RpcWorkerPool::new(
            handler,
            Arc::new(classify_rpc_lane),
            Arc::clone(&event_queue),
            notify,
        );
        assert!(
            !pool.has_session_pool(),
            "session pool must be spawned lazily on first session save RPC"
        );

        // Enqueue 4 overlapping session saves alternating async and sync methods.
        for (id, method) in [
            ("sess-1", "saveSessionDelta"),
            ("sess-2", "saveSessionDeltaSync"),
            ("sess-3", "saveSessionDelta"),
            ("sess-4", "saveSessionDeltaSync"),
        ] {
            pool.submit_raw(format!(
                r#"{{"id":"{id}","method":"{method}","params":[]}}"#
            ));
        }
        first_entered.wait();
        assert!(
            pool.has_session_pool(),
            "session pool should be initialized once session save RPCs arrive"
        );

        // While sess-1 is blocked on the single session worker, fast RPCs still complete immediately
        // and sess-2..sess-4 must not have started executing yet.
        pool.submit_raw(r#"{"id":"fast-probe","method":"setIMEMode","params":[]}"#);
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(200);
        let mut saw_fast = false;
        while std::time::Instant::now() < deadline {
            let q = event_queue.lock().unwrap_or_else(|e| e.into_inner());
            if q.iter().any(|s| s.contains("fast-probe")) {
                saw_fast = true;
                break;
            }
            drop(q);
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        assert!(
            saw_fast,
            "fast RPC must not stall while session lane is busy"
        );
        assert_eq!(
            *exec_order.lock().unwrap_or_else(|e| e.into_inner()),
            vec!["sess-1".to_string()],
            "single-worker session lane must not start sess-2 before sess-1 completes"
        );

        // Release sess-1 and verify all 4 session saves execute in strict FIFO order.
        release_first.wait();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while std::time::Instant::now() < deadline {
            if exec_order.lock().unwrap_or_else(|e| e.into_inner()).len() == 4 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        assert_eq!(
            *exec_order.lock().unwrap_or_else(|e| e.into_inner()),
            vec![
                "sess-1".to_string(),
                "sess-2".to_string(),
                "sess-3".to_string(),
                "sess-4".to_string(),
            ],
            "session saves must execute in strict FIFO submission order"
        );
    }

    #[test]
    fn single_shared_pool_stalls_fast_rpc_under_four_blocking_calls() {
        // Force all requests onto one shared 4-thread pool to simulate the pre-split architecture.
        let h = RpcLaneHarness::new_gated(
            FAST_RPC_WORKERS,
            |req| classify_rpc_lane(&req.method) == RpcLane::Blocking,
            |_| serde_json::json!(true),
            |_| serde_json::json!(true),
            |_| RpcLane::Fast,
        );

        h.submit_batch(
            "blk",
            &[
                "openFile",
                "fetchModels",
                "extractPiiSpans",
                "runCommandFilter",
            ],
        );

        h.enter_barrier.wait();

        h.submit("fast-1", "saveFileChecked");
        let fast_result = h
            .notify_rx
            .recv_timeout(std::time::Duration::from_millis(60));
        assert!(
            fast_result.is_err(),
            "a single 4-thread shared pool must stall fast RPCs when 4 blocking calls hold all workers"
        );

        h.release_and_drain(
            FAST_RPC_WORKERS + 1,
            "queued RPCs should drain once blocking calls finish",
        );
    }

    #[test]
    fn malformed_json_rpc_produces_invalid_request_envelope_on_event_queue() {
        let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let notifications = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let notify_count = Arc::clone(&notifications);
        let notify: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            notify_count.fetch_add(1, Ordering::SeqCst);
        });

        let pool = RpcWorkerPool::new(
            Arc::new(default_tracer_handler),
            Arc::new(classify_rpc_lane),
            Arc::clone(&event_queue),
            notify,
        );

        let raw_bad = "{not json";
        pool.submit_raw(raw_bad);

        assert_eq!(notifications.load(Ordering::SeqCst), 1);
        let queued = event_queue
            .lock()
            .unwrap()
            .pop_front()
            .expect("error envelope queued");
        let expected = dispatch_rpc_message(raw_bad, &default_tracer_handler);
        assert_eq!(queued, expected);

        let parsed: RpcResponse = serde_json::from_str(&queued).expect("valid error envelope");
        assert!(!parsed.ok);
        assert_eq!(parsed.id, "");
        assert!(parsed
            .error
            .as_deref()
            .unwrap_or("")
            .starts_with("invalid rpc request:"));
        assert!(
            !pool.has_blocking_pool(),
            "malformed JSON must not spawn blocking workers"
        );
    }

    fn new_default_rpc_worker_pool() -> (
        RpcWorkerPool,
        Arc<Mutex<VecDeque<String>>>,
        mpsc::Receiver<()>,
    ) {
        let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let (notify, notify_rx) = new_notify_channel();
        let pool = RpcWorkerPool::new(
            Arc::new(default_tracer_handler),
            Arc::new(classify_rpc_lane),
            Arc::clone(&event_queue),
            notify,
        );
        (pool, event_queue, notify_rx)
    }

    #[test]
    fn lazy_blocking_pool_not_spawned_for_fast_rpcs() {
        let (pool, _event_queue, notify_rx) = new_default_rpc_worker_pool();

        pool.submit_raw(r#"{"id":"1","method":"getAppVersion","params":{}}"#);
        pool.submit_raw(r#"{"id":"2","method":"uiReady","params":{}}"#);
        for _ in 0..2 {
            notify_rx
                .recv_timeout(std::time::Duration::from_secs(1))
                .expect("fast RPC completes");
        }
        assert!(
            !pool.has_io_pool(),
            "fast-only traffic must keep the io worker pool uninitialized"
        );
        assert!(
            !pool.has_search_pool(),
            "fast-only traffic must keep the search worker pool uninitialized"
        );
        assert!(
            !pool.has_blocking_pool(),
            "fast-only traffic must keep the blocking worker pool uninitialized"
        );
    }

    #[test]
    fn extract_rpc_method_handles_field_order_large_params_and_escaped_strings() {
        let large_blob = "x".repeat(256 * 1024);

        // Method before large params.
        let before =
            format!(r#"{{"id":"1","method":"saveSessionDelta","params":["{large_blob}"]}}"#);
        assert_eq!(
            extract_rpc_method(&before).as_deref(),
            Some("saveSessionDelta")
        );

        // Method after large params containing nested objects, fake method keys, and escaped quotes/backslashes.
        let after = format!(
            r#"{{ "id": "2", "params": [{{"method": "fakeNested", "text": "quote \" and backslash \\\" and braces {{}} [] {large_blob}"}}, 42, true, null], "method": "transcribeAudioAsync" }}"#
        );
        assert_eq!(
            extract_rpc_method(&after).as_deref(),
            Some("transcribeAudioAsync")
        );

        // Escaped method key and escaped characters inside method value.
        let escaped = r#"{"id":"3","meth\u006fd":"processDroppedMedia"}"#;
        assert_eq!(
            extract_rpc_method(escaped).as_deref(),
            Some("processDroppedMedia")
        );
        let escaped_val = r#"{"id":"4","method":"custom\"Method"}"#;
        assert_eq!(
            extract_rpc_method(escaped_val).as_deref(),
            Some("custom\"Method")
        );

        // Missing, non-string, non-object, or malformed inputs return None.
        assert_eq!(extract_rpc_method(r#"{"id":"5","params":[]}"#), None);
        assert_eq!(extract_rpc_method(r#"{"id":"6","method":123}"#), None);
        assert_eq!(extract_rpc_method(r#"["not","an","object"]"#), None);
        assert_eq!(extract_rpc_method("{not json"), None);
    }

    #[test]
    fn classify_inbound_web_message_handles_large_save_asset_and_control_tokens_in_params() {
        let large_base64 = "A".repeat(2 * 1024 * 1024);
        let control_tokens = r#"__host_close_ack __host_hide_ack __host_trim_ack "__perf_trace" "app_ready" "js_exec_start" "init_app_start" "uiReady" "resolveDroppedFilePaths""#;

        // Standard { id, method, params } ordering exits on "method" without scanning large params.
        let save_asset = format!(
            r#"{{"id":"1","method":"saveAsset","params":["img.png","{large_base64}",{{"note":"{control_tokens}"}}]}}"#
        );
        assert_eq!(
            classify_inbound_web_message(&save_asset),
            InboundWebMessage::Rpc {
                method: Cow::Borrowed("saveAsset")
            }
        );

        // Even when params precede method, control tokens nested inside params must not match.
        let params_first = format!(
            r#"{{"id":"2","params":[{{"__host_close_ack":true,"__host_hide_ack":true,"token":9,"__host_trim_ack":true,"type":"__perf_trace","phase":"app_ready","method":"uiReady","note":"{control_tokens}"}},"{large_base64}"],"method":"saveSessionDelta"}}"#
        );
        assert_eq!(
            classify_inbound_web_message(&params_first),
            InboundWebMessage::Rpc {
                method: Cow::Borrowed("saveSessionDelta")
            }
        );

        // Top-level "method" always takes precedence over control keys.
        assert_eq!(
            classify_inbound_web_message(
                r#"{"__host_close_ack":true,"method":"saveNote","params":[]}"#
            ),
            InboundWebMessage::Rpc {
                method: Cow::Borrowed("saveNote")
            }
        );
        assert_eq!(
            classify_inbound_web_message(
                r#"{"type":"__perf_trace","phase":"app_ready","method":"saveNote"}"#
            ),
            InboundWebMessage::Rpc {
                method: Cow::Borrowed("saveNote")
            }
        );
        assert_eq!(
            classify_inbound_web_message(r#"{"__host_close_ack":true,"method":123}"#),
            InboundWebMessage::Other
        );
    }

    #[test]
    fn classify_inbound_web_message_handles_control_messages_escaped_reordered_and_malformed() {
        // PerfTrace with standard order, reordered fields, whitespace, and escaped keys/values.
        assert_eq!(
            classify_inbound_web_message(r#"{"type":"__perf_trace","phase":"js_exec_start"}"#),
            InboundWebMessage::PerfTrace {
                phase: "js_exec_start"
            }
        );
        assert_eq!(
            classify_inbound_web_message(
                r#"  { "phase" : "app_ready" , "type" : "__perf_trace" }  "#
            ),
            InboundWebMessage::PerfTrace { phase: "app_ready" }
        );
        assert_eq!(
            classify_inbound_web_message(
                r#"{"ph\u0061se":"init_app\u005fstart","ty\u0070e":"__perf\u005ftrace"}"#
            ),
            InboundWebMessage::PerfTrace {
                phase: "init_app_start"
            }
        );
        assert_eq!(
            classify_inbound_web_message(r#"{"type":"__perf_trace","phase":"unknown_phase"}"#),
            InboundWebMessage::Other
        );
        assert_eq!(
            classify_inbound_web_message(r#"{"type":"__perf_trace"}"#),
            InboundWebMessage::Other
        );

        // Escaped keys and reordered fields for acks.
        assert_eq!(
            classify_inbound_web_message(r#" { "__host_close\u005fack" : true } "#),
            InboundWebMessage::CloseAck
        );
        assert_eq!(
            classify_inbound_web_message(r#" { "token" : 42 , "__host_hide\u005fack" : true } "#),
            InboundWebMessage::HideAck { token: 42 }
        );
        assert_eq!(
            classify_inbound_web_message(r#" { "token" : 3 , "__host_trim\u005fack" : true } "#),
            InboundWebMessage::TrimAck
        );

        // Invalid tokens, trailing commas, truncated JSON, and trailing garbage return Other.
        assert_eq!(
            classify_inbound_web_message(r#"{"__host_hide_ack":true,"token":0}"#),
            InboundWebMessage::Other
        );
        assert_eq!(
            classify_inbound_web_message(r#"{"__host_hide_ack":true,"token":-1}"#),
            InboundWebMessage::Other
        );
        assert_eq!(
            classify_inbound_web_message(r#"{"__host_hide_ack":true,"token":1.5}"#),
            InboundWebMessage::Other
        );
        assert_eq!(
            classify_inbound_web_message(r#"{"__host_hide_ack":true,"token":"42"}"#),
            InboundWebMessage::Other
        );
        assert_eq!(
            classify_inbound_web_message(r#"{"__host_close_ack":true,}"#),
            InboundWebMessage::Other
        );
        assert_eq!(
            classify_inbound_web_message(r#"{"__host_close_ack":true"#),
            InboundWebMessage::Other
        );
        assert_eq!(
            classify_inbound_web_message(r#"{"__host_close_ack":true} trailing"#),
            InboundWebMessage::Other
        );
        assert_eq!(classify_inbound_web_message("{}"), InboundWebMessage::Other);
        assert_eq!(classify_inbound_web_message("[]"), InboundWebMessage::Other);
    }

    #[test]
    fn submit_raw_with_method_routes_without_rescanning_and_other_falls_back_to_error_envelope() {
        let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let (notify, notify_rx) = new_notify_channel();

        let pool = RpcWorkerPool::new(
            Arc::new(default_tracer_handler),
            Arc::new(classify_rpc_lane),
            Arc::clone(&event_queue),
            notify,
        );

        pool.submit_raw_with_method(r#"{"id":"u1","method":"uiReady","params":{}}"#, "uiReady");
        notify_rx
            .recv_timeout(std::time::Duration::from_secs(1))
            .expect("uiReady completes via submit_raw_with_method");
        let ui_reply = event_queue
            .lock()
            .unwrap()
            .pop_front()
            .expect("uiReady reply queued");
        let ui_v: serde_json::Value = serde_json::from_str(&ui_reply).expect("valid JSON");
        assert_eq!(ui_v["id"], "u1");
        assert_eq!(ui_v["ok"], true);
        assert_eq!(ui_v["result"], true);

        // Object without "method" or valid control keys falls through to invalid rpc request envelope.
        pool.submit_raw(r#"{"type":"__perf_trace","phase":"unknown"}"#);
        notify_rx
            .recv_timeout(std::time::Duration::from_secs(1))
            .expect("invalid request emits error envelope");
        let err_reply = event_queue
            .lock()
            .unwrap()
            .pop_front()
            .expect("error reply queued");
        let err_v: serde_json::Value = serde_json::from_str(&err_reply).expect("valid JSON");
        assert_eq!(err_v["ok"], false);
        assert!(
            err_v["error"]
                .as_str()
                .unwrap_or_default()
                .starts_with("invalid rpc request:"),
            "expected invalid rpc request envelope, got {err_v}"
        );
    }

    #[test]
    fn worker_parsed_malformed_json_after_valid_method_emits_exact_error_envelope() {
        let (pool, event_queue, notify_rx) = new_default_rpc_worker_pool();

        // Valid top-level "method" routes to the fast worker, which fails full RpcRequest parsing.
        let raw_truncated = r#"{"id":"1","method":"getAppVersion","params":[1, 2"#;
        pool.submit_raw(raw_truncated);

        notify_rx
            .recv_timeout(std::time::Duration::from_secs(1))
            .expect("worker emits invalid rpc request envelope");

        let queued = event_queue
            .lock()
            .unwrap()
            .pop_front()
            .expect("error envelope queued");
        let expected = dispatch_rpc_message(raw_truncated, &default_tracer_handler);
        assert_eq!(queued, expected);

        let parsed: RpcResponse = serde_json::from_str(&queued).expect("valid error envelope");
        assert!(!parsed.ok);
        assert!(parsed
            .error
            .as_deref()
            .unwrap_or("")
            .starts_with("invalid rpc request:"));
        assert!(!pool.has_io_pool());
        assert!(!pool.has_search_pool());
        assert!(!pool.has_blocking_pool());
    }

    #[test]
    fn rpc_worker_pool_shutdown_clears_all_lanes_drains_inflight_and_respawns_on_reattach() {
        let enter_barrier = Arc::new(std::sync::Barrier::new(2));
        let release_barrier = Arc::new(std::sync::Barrier::new(2));
        let enter_cb = Arc::clone(&enter_barrier);
        let release_cb = Arc::clone(&release_barrier);

        let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let (notify, notify_rx) = new_notify_channel();

        let handler: Arc<dyn Fn(&RpcRequest) -> RpcResponse + Send + Sync> =
            Arc::new(move |req: &RpcRequest| {
                if req.id == "inflight-fast" {
                    enter_cb.wait();
                    release_cb.wait();
                }
                RpcResponse::ok(&req.id, serde_json::json!({ "method": req.method }))
            });

        let classifier: RpcLaneClassifier = Arc::new(|method: &str| match method {
            "mFast" => RpcLane::Fast,
            "mSession" => RpcLane::Session,
            "mIo" => RpcLane::Io,
            "mSearch" => RpcLane::Search,
            _ => RpcLane::Blocking,
        });

        let pool = RpcWorkerPool::new(handler, classifier, Arc::clone(&event_queue), notify);
        assert!(
            !pool.has_fast_pool(),
            "fast lane must initialize lazily on first fast-lane RPC dispatch"
        );

        // Populate all 5 lanes so every lane has active worker threads.
        for (id, method) in [
            ("warm-fast", "mFast"),
            ("warm-session", "mSession"),
            ("warm-io", "mIo"),
            ("warm-search", "mSearch"),
            ("warm-blocking", "mBlocking"),
        ] {
            pool.submit_raw(format!(
                r#"{{"id":"{id}","method":"{method}","params":{{}}}}"#
            ));
            notify_rx
                .recv_timeout(std::time::Duration::from_secs(2))
                .expect("warm lane RPC should complete");
        }
        event_queue.lock().unwrap().clear();
        assert!(pool.has_fast_pool());
        assert!(pool.has_session_pool());
        assert!(pool.has_io_pool());
        assert!(pool.has_search_pool());
        assert!(pool.has_blocking_pool());

        // Hold one in-flight fast RPC across detach shutdown.
        pool.submit_raw(r#"{"id":"inflight-fast","method":"mFast","params":{}}"#);
        enter_barrier.wait();

        let t0 = std::time::Instant::now();
        pool.shutdown();
        assert!(
            t0.elapsed() < std::time::Duration::from_millis(250),
            "RpcWorkerPool::shutdown must remain non-blocking (took {:?})",
            t0.elapsed()
        );
        assert!(!pool.has_fast_pool());
        assert!(!pool.has_session_pool());
        assert!(!pool.has_io_pool());
        assert!(!pool.has_search_pool());
        assert!(!pool.has_blocking_pool());

        // Release the in-flight RPC and confirm it finishes cleanly without dropping its reply.
        release_barrier.wait();
        notify_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("in-flight RPC must still deliver reply after shutdown");
        let inflight_reply = event_queue
            .lock()
            .unwrap()
            .pop_front()
            .expect("in-flight reply queued");
        let parsed: RpcResponse = serde_json::from_str(&inflight_reply).unwrap();
        assert!(parsed.ok);
        assert_eq!(parsed.id, "inflight-fast");

        // Reattach: repeated cycles lazily respawn every lane and deliver replies cleanly.
        for cycle in 0..2 {
            for (suffix, method) in [
                ("fast", "mFast"),
                ("session", "mSession"),
                ("io", "mIo"),
                ("search", "mSearch"),
                ("blocking", "mBlocking"),
            ] {
                let id = format!("reattach-{cycle}-{suffix}");
                pool.submit_raw(format!(
                    r#"{{"id":"{id}","method":"{method}","params":{{}}}}"#
                ));
                notify_rx
                    .recv_timeout(std::time::Duration::from_secs(2))
                    .expect("respawned lane RPC should complete");
                let raw = event_queue
                    .lock()
                    .unwrap()
                    .pop_front()
                    .expect("respawned reply queued");
                let resp: RpcResponse = serde_json::from_str(&raw).unwrap();
                assert!(resp.ok);
                assert_eq!(resp.id, id);
            }
            assert!(pool.has_fast_pool());
            assert!(pool.has_session_pool());
            assert!(pool.has_io_pool());
            assert!(pool.has_search_pool());
            assert!(pool.has_blocking_pool());

            pool.shutdown();
            assert!(!pool.has_fast_pool());
            assert!(!pool.has_session_pool());
            assert!(!pool.has_io_pool());
            assert!(!pool.has_search_pool());
            assert!(!pool.has_blocking_pool());
        }
    }

    #[test]
    fn reclassified_blocking_rpcs_do_not_stall_fast_interactive_rpcs() {
        let heavy_methods = [
            "ptyStartWithOptions",
            "ptyPrepareWorktree",
            "scanFolderFiles",
            "saveAsset",
        ];
        let h = RpcLaneHarness::new_gated(
            BLOCKING_RPC_WORKERS,
            |req| {
                matches!(
                    req.method.as_str(),
                    "ptyStartWithOptions" | "ptyPrepareWorktree" | "scanFolderFiles" | "saveAsset"
                )
            },
            |req| serde_json::json!({ "method": req.method, "lane": "blocking" }),
            |req| serde_json::json!({ "method": req.method, "lane": "fast" }),
            classify_rpc_lane,
        );

        h.submit_batch("heavy", &heavy_methods);

        // Wait until all 4 heavy RPCs are actively held inside the handler.
        h.enter_barrier.wait();
        assert!(
            h.pool.has_blocking_pool(),
            "reclassified heavy RPCs must initialize and run on the blocking worker pool"
        );

        h.assert_fast_probes(
            &[("fast-save", "saveFileChecked"), ("fast-pty", "ptyWrite")],
            std::time::Duration::from_millis(250),
            "while all 4 heavy RPCs hold blocking workers",
        );

        // Release the 4 heavy RPCs and verify all 4 complete cleanly.
        let drained = h.release_and_drain(
            BLOCKING_RPC_WORKERS,
            "heavy blocking RPC should finish after barrier release",
        );
        RpcLaneHarness::assert_drained_ok_prefix(&drained, BLOCKING_RPC_WORKERS, "heavy-");
    }

    #[test]
    fn search_and_plugin_blocking_rpcs_do_not_stall_fast_interactive_rpcs() {
        let active_methods = ["searchScraps", "scrapFilterOptions", "evaluatePluginLoad"];
        let h = RpcLaneHarness::new_gated(
            active_methods.len(),
            |req| {
                matches!(
                    req.method.as_str(),
                    "searchScraps" | "scrapFilterOptions" | "evaluatePluginLoad"
                )
            },
            |req| serde_json::json!({ "method": req.method, "lane": "off_fast" }),
            |req| serde_json::json!({ "method": req.method, "lane": "fast" }),
            classify_rpc_lane,
        );

        h.submit_batch("disk", &active_methods);

        // Wait until the search-lane and blocking-lane RPCs are actively held inside the handler.
        h.enter_barrier.wait();
        assert!(
            h.pool.has_search_pool(),
            "search RPCs must initialize and run on the dedicated search worker pool"
        );
        assert!(
            h.pool.has_blocking_pool(),
            "plugin blocking RPCs must initialize and run on the blocking worker pool"
        );

        h.assert_fast_probes(
            &[
                ("fast-pty", "ptyWrite"),
                ("fast-read", "readFileByPath"),
                ("fast-ver", "getAppVersion"),
            ],
            std::time::Duration::from_millis(250),
            "while search and plugin RPCs occupy their lanes",
        );

        // Release the search and blocking RPCs and verify all complete cleanly.
        let drained = h.release_and_drain(
            active_methods.len(),
            "off-fast RPC should finish after barrier release",
        );
        RpcLaneHarness::assert_drained_ok_prefix(&drained, active_methods.len(), "disk-");
    }

    #[test]
    fn newly_reclassified_heavy_rpcs_do_not_stall_fast_interactive_rpcs() {
        let heavy_methods = [
            "startMeetingRecording",
            "removePiiFilter",
            "checkFilesDiskSig",
            "copyPNGToClipboard",
        ];
        let h = RpcLaneHarness::new_gated(
            BLOCKING_RPC_WORKERS,
            |req| {
                matches!(
                    req.method.as_str(),
                    "startMeetingRecording"
                        | "removePiiFilter"
                        | "checkFilesDiskSig"
                        | "copyPNGToClipboard"
                )
            },
            |req| serde_json::json!({ "method": req.method, "lane": "blocking" }),
            |req| serde_json::json!({ "method": req.method, "lane": "fast" }),
            classify_rpc_lane,
        );

        h.submit_batch("reclass", &heavy_methods);

        // Wait until all 4 newly reclassified heavy RPCs occupy the blocking pool.
        h.enter_barrier.wait();
        assert!(
            h.pool.has_blocking_pool(),
            "newly reclassified heavy RPCs must initialize and run on the blocking worker pool"
        );

        h.assert_fast_probes(
            &[
                ("fast-save", "saveFile"),
                ("fast-read", "readFileByPath"),
                ("fast-pty", "ptyWrite"),
                ("fast-ime", "setIMEMode"),
            ],
            std::time::Duration::from_millis(250),
            "while all 4 newly reclassified heavy RPCs hold blocking workers",
        );

        // Release the 4 blocking workers and verify all 4 complete cleanly.
        let drained = h.release_and_drain(
            BLOCKING_RPC_WORKERS,
            "newly reclassified heavy RPC should finish after barrier release",
        );
        RpcLaneHarness::assert_drained_ok_prefix(&drained, BLOCKING_RPC_WORKERS, "reclass-");
    }

    #[test]
    fn event_pump_coalesces_wakeups_bounds_batches_and_preserves_fifo() {
        use std::sync::atomic::AtomicUsize;

        const TOTAL_EVENTS: usize = 2560;
        const PRODUCERS: usize = 8;
        const PER_PRODUCER: usize = TOTAL_EVENTS / PRODUCERS;

        let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let scheduled = Arc::new(AtomicBool::new(false));
        let events_accepted = Arc::new(AtomicBool::new(true));
        let wake_posts = Arc::new(AtomicUsize::new(0));
        let (wake_tx, wake_rx) = mpsc::channel::<()>();
        let wake_tx = Arc::new(Mutex::new(wake_tx));

        let mut handles = Vec::with_capacity(PRODUCERS);
        for p in 0..PRODUCERS {
            let q = Arc::clone(&event_queue);
            let sched = Arc::clone(&scheduled);
            let accepted = Arc::clone(&events_accepted);
            let posts = Arc::clone(&wake_posts);
            let tx = Arc::clone(&wake_tx);
            handles.push(std::thread::spawn(move || {
                for seq in 0..PER_PRODUCER {
                    enqueue_event_and_schedule(&q, &sched, &accepted, format!("{p}:{seq}"), || {
                        posts.fetch_add(1, Ordering::Relaxed);
                        let _ = tx.lock().unwrap().send(());
                    });
                }
            }));
        }

        // Wait for all concurrent producers to finish enqueueing before pumping,
        // proving wake-ups coalesce to 1 initial post for the entire 2560-item burst.
        for h in handles {
            h.join().expect("producer join");
        }
        let initial_posts = wake_posts.load(Ordering::Relaxed);
        assert_eq!(
            initial_posts, 1,
            "2560 concurrent enqueues before drain must coalesce to 1 wake-up post"
        );

        let mut delivered = Vec::with_capacity(TOTAL_EVENTS);
        let mut ticks = 0usize;
        while wake_rx.try_recv().is_ok() {
            ticks += 1;
            let (batch, has_more) =
                drain_event_queue_batch(&event_queue, &scheduled, MAX_EVENTS_PER_PUMP_TICK);
            assert!(
                batch.len() <= MAX_EVENTS_PER_PUMP_TICK,
                "batch exceeded 32-item bound: {}",
                batch.len()
            );
            delivered.extend(batch);
            if has_more {
                wake_posts.fetch_add(1, Ordering::Relaxed);
                let _ = wake_tx.lock().unwrap().send(());
            }
        }

        assert_eq!(delivered.len(), TOTAL_EVENTS);
        assert_eq!(ticks, TOTAL_EVENTS / MAX_EVENTS_PER_PUMP_TICK);
        assert_eq!(
            wake_posts.load(Ordering::Relaxed),
            TOTAL_EVENTS / MAX_EVENTS_PER_PUMP_TICK
        );
        assert!(!scheduled.load(Ordering::Acquire));

        // Verify per-producer FIFO ordering across all 2560 concurrently queued items.
        let mut next_expected = [0usize; PRODUCERS];
        for item in delivered {
            let (p_str, s_str) = item.split_once(':').expect("p:seq format");
            let p: usize = p_str.parse().unwrap();
            let s: usize = s_str.parse().unwrap();
            assert_eq!(
                s, next_expected[p],
                "FIFO violation for producer {p}: got {s}, expected {}",
                next_expected[p]
            );
            next_expected[p] += 1;
        }
        assert_eq!(next_expected, [PER_PRODUCER; PRODUCERS]);
    }

    #[test]
    fn detached_webview_purges_stale_events_and_delivers_reattach_events() {
        use std::sync::atomic::AtomicUsize;

        let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let scheduled = Arc::new(AtomicBool::new(false));
        let events_accepted = Arc::new(AtomicBool::new(true));
        let wake_posts = Arc::new(AtomicUsize::new(0));

        // 1. Pre-detach events accumulate while attached.
        for i in 0..64 {
            enqueue_event_and_schedule(
                &event_queue,
                &scheduled,
                &events_accepted,
                format!("stale-{i}"),
                || {
                    wake_posts.fetch_add(1, Ordering::Relaxed);
                },
            );
        }
        assert_eq!(wake_posts.load(Ordering::Relaxed), 1);
        assert!(scheduled.load(Ordering::Acquire));
        let cap_before_detach = event_queue.lock().unwrap().capacity();
        assert!(cap_before_detach >= 64);

        // 2. TIMER_DETACH_COMMIT purges event_queue, shrinks backing capacity,
        //    clears event_pump_scheduled, and disables event acceptance.
        purge_detached_event_queue(&event_queue, &scheduled, &events_accepted);
        assert!(!events_accepted.load(Ordering::Acquire));
        assert!(!scheduled.load(Ordering::Acquire));
        {
            let q = event_queue.lock().unwrap();
            assert!(q.is_empty());
            assert!(
                q.capacity() < cap_before_detach,
                "purge_detached_event_queue must shrink backing buffer (before={cap_before_detach}, after={})",
                q.capacity()
            );
        }

        // 3. Background events emitted while detached are dropped without growing event_queue
        //    or posting WM_APP_PUSH_EVENT.
        for i in 0..10 {
            enqueue_event_and_schedule(
                &event_queue,
                &scheduled,
                &events_accepted,
                format!("detached-bg-{i}"),
                || {
                    wake_posts.fetch_add(1, Ordering::Relaxed);
                },
            );
        }
        assert_eq!(wake_posts.load(Ordering::Relaxed), 1);
        assert!(!scheduled.load(Ordering::Acquire));
        assert!(event_queue.lock().unwrap().is_empty());

        // 4. Residual items (e.g. from an in-flight RPC worker completing after detach)
        //    are drained by WM_APP_PUSH_EVENT when detached and not reattaching.
        event_queue
            .lock()
            .unwrap()
            .push_back("residual-rpc-reply".to_string());
        scheduled.store(true, Ordering::Release);
        clear_pump_scheduled_while_detached(&event_queue, &scheduled, false);
        assert!(!scheduled.load(Ordering::Acquire));
        assert!(event_queue.lock().unwrap().is_empty());

        // 5. Reattach starts: re-enable event acceptance so wake-related events
        //    (e.g. config:changed from spawn_async_reattach_cache_refresh) are preserved
        //    until apply_preload_and_navigate reschedules WM_APP_PUSH_EVENT.
        events_accepted.store(true, Ordering::Release);
        enqueue_event_and_schedule(
            &event_queue,
            &scheduled,
            &events_accepted,
            r#"{"topic":"config:changed","payload":{"config":{}}}"#.to_string(),
            || {
                wake_posts.fetch_add(1, Ordering::Relaxed);
            },
        );
        assert_eq!(wake_posts.load(Ordering::Relaxed), 2);
        assert!(scheduled.load(Ordering::Acquire));

        // WM_APP_PUSH_EVENT arrives before frontend_ready while reattach is in progress:
        // preserve_events == true keeps the wake event and clears the scheduled flag.
        clear_pump_scheduled_while_detached(&event_queue, &scheduled, true);
        assert!(!scheduled.load(Ordering::Acquire));
        assert_eq!(event_queue.lock().unwrap().len(), 1);

        // apply_preload_and_navigate reschedules the pump and delivers only the wake event.
        reschedule_pump_if_nonempty(&event_queue, &scheduled, || {
            wake_posts.fetch_add(1, Ordering::Relaxed);
        });
        assert_eq!(wake_posts.load(Ordering::Relaxed), 3);
        assert!(scheduled.load(Ordering::Acquire));

        let (batch, has_more) =
            drain_event_queue_batch(&event_queue, &scheduled, MAX_EVENTS_PER_PUMP_TICK);
        assert!(!has_more);
        assert!(!scheduled.load(Ordering::Acquire));
        assert_eq!(
            batch,
            vec![r#"{"topic":"config:changed","payload":{"config":{}}}"#]
        );
    }

    #[test]
    fn perf_trace_records_controller_create_started_before_lazy_fast_rpc_pool() {
        let _env_guard = PERF_TRACE_ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let trace_path =
            std::env::temp_dir().join(format!("syki_rpc_lazy_trace_{}.jsonl", std::process::id()));
        let _ = std::fs::remove_file(&trace_path);
        let prev_trace = std::env::var_os("SYKI_PERF_TRACE_FILE");
        std::env::set_var("SYKI_PERF_TRACE_FILE", &trace_path);

        let t0 = std::time::Instant::now();
        let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let (notify, notify_rx) = new_notify_channel();
        let handler: Arc<dyn Fn(&RpcRequest) -> RpcResponse + Send + Sync> =
            Arc::new(|req: &RpcRequest| RpcResponse::ok(&req.id, serde_json::json!(true)));
        let classifier: RpcLaneClassifier = Arc::new(|_| RpcLane::Fast);

        // Simulate reattach: controller_create_started happens before RpcWorkerPool spawns fast workers.
        write_perf_trace_event(
            "controller_create_started",
            t0.elapsed().as_secs_f64() * 1000.0,
        );
        let pool = RpcWorkerPool::new(handler, classifier, Arc::clone(&event_queue), notify)
            .with_startup_t0(t0);
        assert!(
            !pool.has_fast_pool(),
            "RpcWorkerPool::new must not eagerly spawn fast-lane threads"
        );

        // First fast-lane RPC triggers lazy thread creation and logs rpc_fast_pool_started.
        pool.submit_raw(r#"{"id":"lazy-1","method":"uiReady","params":{}}"#);
        notify_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("lazy fast RPC should complete");
        assert!(pool.has_fast_pool());
        pool.shutdown();

        match prev_trace {
            Some(v) => std::env::set_var("SYKI_PERF_TRACE_FILE", v),
            None => std::env::remove_var("SYKI_PERF_TRACE_FILE"),
        }

        let content = std::fs::read_to_string(&trace_path).expect("perf trace file written");
        let _ = std::fs::remove_file(&trace_path);
        let phases: Vec<(String, f64)> = content
            .lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .filter_map(|v| {
                Some((
                    v.get("phase")?.as_str()?.to_string(),
                    v.get("ms")?.as_f64()?,
                ))
            })
            .collect();
        let ctrl_idx = phases
            .iter()
            .position(|(p, _)| p == "controller_create_started")
            .expect("controller_create_started recorded");
        let rpc_idx = phases
            .iter()
            .position(|(p, _)| p == "rpc_fast_pool_started")
            .expect("rpc_fast_pool_started recorded");
        assert!(
            ctrl_idx < rpc_idx,
            "controller_create_started must precede rpc_fast_pool_started: {phases:?}"
        );
        assert!(
            phases[ctrl_idx].1 <= phases[rpc_idx].1,
            "controller_create_started timestamp must be <= rpc_fast_pool_started: {phases:?}"
        );
    }

    #[test]
    fn burst_10mb_benchmark_reduces_events_postmessages_and_max_handler_duration() {
        use base64::engine::general_purpose::STANDARD;
        use base64::Engine as _;
        use std::sync::atomic::AtomicUsize;

        const CHUNK_SIZE: usize = 4096;
        const CHUNK_COUNT: usize = 2560; // 10 MiB total
        let mut payload = Vec::with_capacity(CHUNK_SIZE * CHUNK_COUNT);
        for i in 0..(CHUNK_SIZE * CHUNK_COUNT) {
            payload.push(((i * 19 + 7) & 0xff) as u8);
        }

        // Baseline (before): 4 KiB uncoalesced pty:data events, unconditional PostMessageW, unbounded drain.
        let baseline_q: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let mut before_events = 0usize;
        let mut before_post_messages = 0usize;
        for chunk in payload.chunks(CHUNK_SIZE) {
            let ev = RpcEvent {
                topic: "pty:data".to_string(),
                payload: serde_json::json!({
                    "id": "bench-before",
                    "b64": STANDARD.encode(chunk)
                }),
            };
            let json = serde_json::to_string(&ev).unwrap();
            baseline_q.lock().unwrap().push_back(json);
            before_events += 1;
            before_post_messages += 1;
        }
        let before_tick_start = std::time::Instant::now();
        let drained_before: Vec<String> = baseline_q.lock().unwrap().drain(..).collect();
        let mut before_utf16_units = 0usize;
        for json in &drained_before {
            let w = CoTaskMemPWSTR::from(json.as_str());
            let _ = std::hint::black_box(*w.as_ref().as_pcwstr());
            before_utf16_units += json.len();
        }
        let before_max_handler = before_tick_start.elapsed();

        // After: coalesced pty:data + coalesced wake-ups + 32-item bounded drain.
        let after_q: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let scheduled = Arc::new(AtomicBool::new(false));
        let after_events = Arc::new(AtomicUsize::new(0));
        let after_post_messages = Arc::new(AtomicUsize::new(0));
        let (wake_tx, wake_rx) = mpsc::channel::<()>();
        let wake_tx = Arc::new(Mutex::new(wake_tx));

        let q_for_tx = Arc::clone(&after_q);
        let sched_for_tx = Arc::clone(&scheduled);
        let accepted_for_tx = Arc::new(AtomicBool::new(true));
        let ev_count_for_tx = Arc::clone(&after_events);
        let post_count_for_tx = Arc::clone(&after_post_messages);
        let wake_for_tx = Arc::clone(&wake_tx);
        let sender: EventSender = Arc::new(move |ev: RpcEvent| {
            ev_count_for_tx.fetch_add(1, Ordering::Relaxed);
            if let Ok(json) = serde_json::to_string(&ev) {
                enqueue_event_and_schedule(
                    &q_for_tx,
                    &sched_for_tx,
                    &accepted_for_tx,
                    json,
                    || {
                        post_count_for_tx.fetch_add(1, Ordering::Relaxed);
                        let _ = wake_for_tx.lock().unwrap().send(());
                    },
                );
            }
        });

        let (chunk_tx, chunk_rx) =
            mpsc::sync_channel::<Vec<u8>>(crate::pty::TEST_PTY_COALESCE_CHANNEL_BOUND);
        let coalescer = std::thread::spawn(move || {
            crate::pty::run_pty_output_coalescer(
                chunk_rx,
                "bench-after",
                crate::pty::TEST_PTY_COALESCE_MAX_BYTES,
                crate::pty::TEST_PTY_COALESCE_WINDOW,
                crate::pty::TEST_PTY_IDLE_GAP,
                &sender,
            );
        });
        for chunk in payload.chunks(CHUNK_SIZE) {
            chunk_tx.send(chunk.to_vec()).unwrap();
        }
        drop(chunk_tx);
        coalescer.join().unwrap();

        let mut after_max_handler = std::time::Duration::ZERO;
        let mut after_delivered = Vec::new();
        let mut after_utf16_units = 0usize;
        while wake_rx.try_recv().is_ok() {
            let tick_start = std::time::Instant::now();
            let (batch, has_more) =
                drain_event_queue_batch(&after_q, &scheduled, MAX_EVENTS_PER_PUMP_TICK);
            assert!(batch.len() <= MAX_EVENTS_PER_PUMP_TICK);
            for json in &batch {
                let w = CoTaskMemPWSTR::from(json.as_str());
                let _ = std::hint::black_box(*w.as_ref().as_pcwstr());
                after_utf16_units += json.len();
            }
            if has_more {
                after_post_messages.fetch_add(1, Ordering::Relaxed);
                let _ = wake_tx.lock().unwrap().send(());
            }
            let tick_dur = tick_start.elapsed();
            if tick_dur > after_max_handler {
                after_max_handler = tick_dur;
            }
            after_delivered.extend(batch);
        }

        let after_ev = after_events.load(Ordering::Relaxed);
        let after_posts = after_post_messages.load(Ordering::Relaxed);
        eprintln!(
            "[10MB burst benchmark] pty:data events: {} -> {} | PostMessageW calls: {} -> {} | max WM_APP_PUSH_EVENT handler: {:?} -> {:?}",
            before_events,
            after_ev,
            before_post_messages,
            after_posts,
            before_max_handler,
            after_max_handler,
        );

        assert_eq!(before_events, CHUNK_COUNT);
        assert_eq!(before_post_messages, CHUNK_COUNT);
        assert!(after_ev < 170, "expected < 170 events, got {after_ev}");
        assert!(
            after_posts <= after_ev.div_ceil(MAX_EVENTS_PER_PUMP_TICK) + 2,
            "expected coalesced PostMessageW count, got {after_posts}"
        );
        assert_eq!(after_delivered.len(), after_ev);
        assert!(before_utf16_units > 0 && after_utf16_units > 0);
        assert!(
            after_max_handler < before_max_handler,
            "expected bounded handler ({after_max_handler:?}) < unbounded handler ({before_max_handler:?})"
        );
    }

    #[test]
    fn inject_resolved_dropped_paths_rewrites_matching_method_only() {
        let paths = vec![r"C:\outside\note.md".to_string(), String::new()];
        let rewritten = inject_resolved_dropped_paths(
            r#"{"id":"7","method":"resolveDroppedFilePaths","params":[]}"#,
            &paths,
        )
        .expect("should rewrite resolveDroppedFilePaths");
        let parsed: serde_json::Value = serde_json::from_str(&rewritten).expect("valid json");
        assert_eq!(parsed["id"], "7");
        assert_eq!(parsed["method"], "resolveDroppedFilePaths");
        assert_eq!(
            parsed["params"],
            serde_json::json!([[r"C:\outside\note.md", ""]])
        );

        assert!(inject_resolved_dropped_paths(
            r#"{"id":"8","method":"readFileByPath","params":["a.md"]}"#,
            &paths,
        )
        .is_none());
    }

    #[allow(clippy::type_complexity)]
    fn new_resource_pool_channels() -> (
        Arc<Mutex<VecDeque<CompletedResource>>>,
        Arc<AtomicBool>,
        Arc<dyn Fn() + Send + Sync>,
        mpsc::Receiver<()>,
    ) {
        let completed_queue = Arc::new(Mutex::new(VecDeque::new()));
        let pump_scheduled = Arc::new(AtomicBool::new(false));
        let (post_wake, wake_rx) = new_notify_channel();
        (completed_queue, pump_scheduled, post_wake, wake_rx)
    }

    #[test]
    fn resource_worker_pool_offloads_slow_dynamic_routes_and_ignores_stale_detach_completions() {
        assert!(is_deferred_resource_route("/api/image?path=pic.png"));
        assert!(is_deferred_resource_route("/__ext/user.css"));
        assert!(is_deferred_resource_route(
            "/__ext/r/1/plugins/p1/plugin.js"
        ));
        assert!(!is_deferred_resource_route("/api/print/preview.pdf"));
        assert!(!is_deferred_resource_route("/js/app.js"));
        assert!(!is_deferred_resource_route("/index.html"));

        let (completed_queue, pump_scheduled, post_wake, wake_rx) = new_resource_pool_channels();

        let enter_barrier = Arc::new(std::sync::Barrier::new(2));
        let release_barrier = Arc::new(std::sync::Barrier::new(2));
        let enter_cb = Arc::clone(&enter_barrier);
        let release_cb = Arc::clone(&release_barrier);

        let handler: Arc<DynamicRouteHandler> = Arc::new(Box::new(move |req| {
            if req.rel_path.contains("slow.png") {
                enter_cb.wait();
                release_cb.wait();
                return Some(ResourceResponse::simple(200, "image/png", b"SLOW".to_vec()));
            }
            Some(ResourceResponse::simple(
                200,
                "text/css; charset=utf-8",
                b"body{}".to_vec(),
            ))
        }));

        let pool = ResourceWorkerPool::new(
            Some(handler),
            Arc::clone(&completed_queue),
            Arc::clone(&pump_scheduled),
            post_wake,
        );

        let mut active_pending_ids = HashMap::<u64, &str>::new();
        active_pending_ids.insert(1, "api/image");
        pool.submit(ResourceJob::Dynamic {
            id: 1,
            request: DynamicRouteRequest::get("/api/image?path=slow.png"),
        });

        // Wait until the worker is blocked inside the slow image read.
        enter_barrier.wait();

        // While the slow image read is in flight, static assets and WM_APP_PUSH_EVENT draining
        // complete immediately on the UI thread without stalling.
        let ui_start = std::time::Instant::now();
        let static_hit = resolve_virtual_request("https://app.syki.local/index.html", None)
            .expect("static asset serves immediately");
        assert_eq!(static_hit.0, 200);

        let event_queue: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let event_sched = Arc::new(AtomicBool::new(false));
        let events_accepted = AtomicBool::new(true);
        enqueue_event_and_schedule(
            &event_queue,
            &event_sched,
            &events_accepted,
            "{\"ok\":true}".into(),
            || {},
        );
        let (events, _) =
            drain_event_queue_batch(&event_queue, &event_sched, MAX_EVENTS_PER_PUMP_TICK);
        assert_eq!(events.len(), 1);
        assert!(
            ui_start.elapsed() < std::time::Duration::from_millis(250),
            "static asset and event pump must not be blocked by slow deferred resource I/O (took {:?})",
            ui_start.elapsed()
        );

        // Simulate detach clearing the pending map before the slow worker completes.
        active_pending_ids.clear();
        release_barrier.wait();

        wake_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("worker completion should notify pump");
        let (batch, has_more) = drain_completed_resources_batch(
            &completed_queue,
            &pump_scheduled,
            MAX_RESOURCES_PER_PUMP_TICK,
        );
        assert!(!has_more);
        assert_eq!(batch.len(), 1);
        assert_eq!(batch[0].id, 1);
        assert!(
            active_pending_ids.remove(&batch[0].id).is_none(),
            "stale completion after detach must be ignored safely"
        );
    }

    #[test]
    fn resource_worker_pool_shutdown_drains_inflight_and_respawns_lazily() {
        let enter_barrier = Arc::new(std::sync::Barrier::new(2));
        let release_barrier = Arc::new(std::sync::Barrier::new(2));
        let enter_cb = Arc::clone(&enter_barrier);
        let release_cb = Arc::clone(&release_barrier);

        let completed_queue: Arc<Mutex<VecDeque<CompletedResource>>> =
            Arc::new(Mutex::new(VecDeque::new()));
        let pump_scheduled = Arc::new(AtomicBool::new(false));
        let (wake_tx, wake_rx) = mpsc::channel::<()>();
        let wake_tx = Arc::new(Mutex::new(wake_tx));
        let post_wake: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            let _ = wake_tx.lock().unwrap().send(());
        });

        let handler: Arc<DynamicRouteHandler> = Arc::new(Box::new(move |req| {
            if req.rel_path.contains("hold.png") {
                enter_cb.wait();
                release_cb.wait();
            }
            Some(ResourceResponse::simple(200, "image/png", b"OK".to_vec()))
        }));

        let pool = ResourceWorkerPool::new(
            Some(handler),
            Arc::clone(&completed_queue),
            Arc::clone(&pump_scheduled),
            post_wake,
        );
        assert!(!pool.has_workers());

        pool.submit(ResourceJob::Dynamic {
            id: 10,
            request: DynamicRouteRequest::get("/api/image?path=hold.png"),
        });
        enter_barrier.wait();
        assert!(pool.has_workers());

        let t0 = std::time::Instant::now();
        pool.shutdown();
        assert!(
            t0.elapsed() < std::time::Duration::from_millis(250),
            "ResourceWorkerPool::shutdown must remain non-blocking (took {:?})",
            t0.elapsed()
        );
        assert!(!pool.has_workers());

        // In-flight resource job must still complete cleanly after shutdown.
        release_barrier.wait();
        wake_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("in-flight resource job should finish");
        let (batch, _) = drain_completed_resources_batch(
            &completed_queue,
            &pump_scheduled,
            MAX_RESOURCES_PER_PUMP_TICK,
        );
        assert_eq!(batch.len(), 1);
        assert_eq!(batch[0].id, 10);

        // Next submission lazily respawns workers.
        pool.submit(ResourceJob::Dynamic {
            id: 11,
            request: DynamicRouteRequest::get("/api/image?path=after-reattach.png"),
        });
        assert!(pool.has_workers());
        wake_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("respawned resource worker should complete job");
        let (batch2, _) = drain_completed_resources_batch(
            &completed_queue,
            &pump_scheduled,
            MAX_RESOURCES_PER_PUMP_TICK,
        );
        assert_eq!(batch2.len(), 1);
        assert_eq!(batch2[0].id, 11);

        // Helper drains both pools safely and tolerates uninitialized slots.
        let rpc_slot: Mutex<Option<Arc<RpcWorkerPool>>> = Mutex::new(None);
        let res_slot: Mutex<Option<Arc<ResourceWorkerPool>>> = Mutex::new(Some(Arc::new(pool)));
        shutdown_host_worker_pools(&rpc_slot, &res_slot);
        assert!(!res_slot.lock().unwrap().as_ref().unwrap().has_workers());
    }

    #[test]
    fn resource_worker_pool_decodes_static_assets_without_dynamic_handler_and_drops_stale_on_detach(
    ) {
        let _lock = crate::assets::asset_cache_test_lock();
        crate::assets::clear_asset_cache();

        let asset = crate::assets::resolve_static_asset("/__boot_deferred.js")
            .expect("/__boot_deferred.js must be bundled");
        assert!(
            asset.is_compressed,
            "/__boot_deferred.js must be compressed"
        );
        let expected = crate::assets::decode_asset_bytes(asset);

        let completed_queue: Arc<Mutex<VecDeque<CompletedResource>>> =
            Arc::new(Mutex::new(VecDeque::new()));
        let pump_scheduled = Arc::new(AtomicBool::new(false));
        let (wake_tx, wake_rx) = mpsc::channel::<()>();
        let wake_tx = Mutex::new(wake_tx);
        let post_wake: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            let _ = wake_tx.lock().unwrap_or_else(|e| e.into_inner()).send(());
        });

        // ResourceWorkerPool initializes and serves static asset jobs even without a dynamic handler.
        let pool = ResourceWorkerPool::new(
            None,
            Arc::clone(&completed_queue),
            Arc::clone(&pump_scheduled),
            post_wake,
        );

        let mut active_pending_ids = HashMap::<u64, &str>::new();
        active_pending_ids.insert(101, "__boot_deferred.js");
        pool.submit(ResourceJob::StaticAsset { id: 101, asset });

        wake_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("static asset worker job should notify pump");
        let (batch, has_more) = drain_completed_resources_batch(
            &completed_queue,
            &pump_scheduled,
            MAX_RESOURCES_PER_PUMP_TICK,
        );
        assert!(!has_more);
        assert_eq!(batch.len(), 1);
        assert_eq!(batch[0].id, 101);
        assert!(active_pending_ids.remove(&batch[0].id).is_some());
        let resp = batch[0]
            .response
            .as_ref()
            .expect("static asset completion must include response metadata");
        assert_eq!(resp.status, 200);
        assert_eq!(resp.mime, asset.mime);
        assert!(resp.body.is_empty());
        let decoded = batch[0]
            .arc_body
            .as_ref()
            .expect("static asset completion must include decoded arc_body");
        assert_eq!(decoded.as_slice(), expected.as_slice());

        // Simulate detach clearing pending map before a static asset job completes.
        active_pending_ids.insert(102, "__boot_deferred.js");
        active_pending_ids.clear();
        pool.submit(ResourceJob::StaticAsset { id: 102, asset });

        wake_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("stale static asset worker job should still finish cleanly");
        let (stale_batch, _) = drain_completed_resources_batch(
            &completed_queue,
            &pump_scheduled,
            MAX_RESOURCES_PER_PUMP_TICK,
        );
        assert_eq!(stale_batch.len(), 1);
        assert_eq!(stale_batch[0].id, 102);
        assert!(
            active_pending_ids.remove(&stale_batch[0].id).is_none(),
            "stale static asset completion after detach must be ignored safely"
        );

        pool.shutdown();
    }

    #[test]
    fn deferred_image_route_benchmark_20mb_reduces_ui_dispatch_and_revalidates_304() {
        let dir =
            std::env::temp_dir().join(format!("syki_deferred_img_bench_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let note_dir = dir.join("note");
        let app_dir = dir.join("app");
        std::fs::create_dir_all(&note_dir).unwrap();
        std::fs::create_dir_all(app_dir.join("assets")).unwrap();

        const IMG_COUNT: usize = 10;
        const IMG_BYTES: usize = 2 * 1024 * 1024; // 2 MB each = 20 MB total
        let payload = vec![0x5Au8; IMG_BYTES];
        let mut queries = Vec::with_capacity(IMG_COUNT);
        for i in 0..IMG_COUNT {
            let p = note_dir.join(format!("img_{i}.png"));
            std::fs::write(&p, &payload).unwrap();
            let encoded: String = p
                .to_str()
                .unwrap()
                .bytes()
                .map(|b| format!("%{b:02X}"))
                .collect();
            queries.push(format!("/api/image?path={encoded}"));
        }

        let image_route = Arc::new(crate::assets_store::LocalImageRoute::new(app_dir.clone()));

        // Before: synchronous UI-thread disk reads for 10 x 2 MB images.
        let sync_start = std::time::Instant::now();
        let mut etags = Vec::with_capacity(IMG_COUNT);
        for q in &queries {
            let resp = image_route
                .serve_request(q, Some(&note_dir), "GET", None)
                .expect("image served");
            assert_eq!(resp.status, 200);
            assert_eq!(resp.body.len(), IMG_BYTES);
            etags.push(resp.etag.expect("etag"));
        }
        let sync_total = sync_start.elapsed();

        // After: deferred dispatch on ResourceWorkerPool (UI thread only enqueues jobs).
        let (completed_queue, pump_scheduled, post_wake, wake_rx) = new_resource_pool_channels();

        let route_for_pool = Arc::clone(&image_route);
        let note_for_pool = note_dir.clone();
        let handler: Arc<DynamicRouteHandler> = Arc::new(Box::new(move |req| {
            route_for_pool.serve_request(
                &req.rel_path,
                Some(&note_for_pool),
                &req.method,
                req.if_none_match.as_deref(),
            )
        }));
        let pool = ResourceWorkerPool::new(
            Some(handler),
            Arc::clone(&completed_queue),
            Arc::clone(&pump_scheduled),
            post_wake,
        );

        // Warm up the lazy worker pool with one HEAD request before timing dispatch.
        pool.submit(ResourceJob::Dynamic {
            id: 0,
            request: DynamicRouteRequest {
                rel_path: queries[0].clone(),
                method: "HEAD".to_string(),
                if_none_match: None,
            },
        });
        wake_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("warmup HEAD completes");
        let (warm_batch, _) = drain_completed_resources_batch(
            &completed_queue,
            &pump_scheduled,
            MAX_RESOURCES_PER_PUMP_TICK,
        );
        assert_eq!(warm_batch[0].response.as_ref().unwrap().status, 200);
        assert!(warm_batch[0].response.as_ref().unwrap().body.is_empty());

        let dispatch_start = std::time::Instant::now();
        for (idx, q) in queries.iter().enumerate() {
            pool.submit(ResourceJob::Dynamic {
                id: (idx + 1) as u64,
                request: DynamicRouteRequest::get(q.clone()),
            });
        }
        let dispatch_total = dispatch_start.elapsed();

        let mut received = 0usize;
        while received < IMG_COUNT {
            wake_rx
                .recv_timeout(std::time::Duration::from_secs(5))
                .expect("deferred image read completes");
            let (batch, _) = drain_completed_resources_batch(
                &completed_queue,
                &pump_scheduled,
                MAX_RESOURCES_PER_PUMP_TICK,
            );
            for item in batch {
                let resp = item.response.expect("response");
                assert_eq!(resp.status, 200);
                assert_eq!(resp.body.len(), IMG_BYTES);
                received += 1;
            }
        }

        // Conditional revalidation (304 Not Modified) reads zero file bytes.
        let reval_start = std::time::Instant::now();
        for (q, etag) in queries.iter().zip(etags.iter()) {
            let resp = image_route
                .serve_request(q, Some(&note_dir), "GET", Some(etag))
                .expect("304 response");
            assert_eq!(resp.status, 304);
            assert!(resp.body.is_empty());
        }
        let reval_total = reval_start.elapsed();

        eprintln!(
            "[20MB image benchmark] sync GET 10x2MB: {:?} | deferred UI dispatch 10x2MB: {:?} | 304 revalidation 10x2MB: {:?}",
            sync_total, dispatch_total, reval_total
        );
        assert!(
            dispatch_total < std::time::Duration::from_millis(250),
            "deferred UI-thread dispatch for 10 images should remain non-blocking (< 250 ms), took {:?}",
            dispatch_total
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn preload_coordinator_handles_async_early_and_stale_generations() {
        let coord = PreloadCoordinator::new();

        // 1. Normal async delivery: attach finishes before preload worker completes.
        let g1 = coord.try_begin_attach(true).expect("attach g1");
        assert!(coord.mark_attach_ready(g1).is_none());
        coord.finish_attach(g1, true);
        assert!(coord.deliver(g1, "window.__sykiPreload = 1;".to_string()));
        let ready = coord
            .take_ready()
            .expect("active generation should be ready");
        assert_eq!(ready.generation, g1);
        assert_eq!(ready.script, "window.__sykiPreload = 1;");
        assert!(ready.visible);
        assert!(coord.take_ready().is_none());

        // 2. Early worker completion during CreateCoreWebView2Controller:
        // WM_APP_PRELOAD_READY arriving before mark_attach_ready must NOT consume or drop it.
        let g2 = coord.try_begin_attach(false).expect("attach g2");
        assert!(coord.deliver(g2, "window.__sykiPreload = 2;".to_string()));
        assert!(
            coord.take_ready().is_none(),
            "take_ready must wait until COM handlers are registered"
        );
        let ready2 = coord
            .mark_attach_ready(g2)
            .expect("mark_attach_ready should return already-delivered preload");
        coord.finish_attach(g2, true);
        assert_eq!(ready2.generation, g2);
        assert_eq!(ready2.script, "window.__sykiPreload = 2;");
        assert!(!ready2.visible);

        // 3. Stale generation discarded after detach (TIMER_DETACH_COMMIT) or WM_DESTROY.
        let g3 = coord.try_begin_attach(true).expect("attach g3");
        assert!(coord.mark_attach_ready(g3).is_none());
        coord.finish_attach(g3, true);
        let _invalidated = coord.invalidate();
        assert!(
            !coord.deliver(g3, "stale".to_string()),
            "late worker completion after detach/destroy must be rejected"
        );
        assert!(coord.take_ready().is_none());

        // 4. Queued preload cleared when detach/destroy invalidates before WM_APP_PRELOAD_READY runs.
        let g4 = coord.try_begin_attach(true).expect("attach g4");
        assert!(coord.deliver(g4, "queued-before-detach".to_string()));
        coord.invalidate();
        coord.finish_attach(g4, true);
        assert!(
            coord.take_ready().is_none(),
            "queued preload from invalidated generation must be discarded"
        );

        // 5. Failed attach releases attach_in_progress and invalidates pending preload.
        let g5 = coord.try_begin_attach(true).expect("attach g5");
        assert!(coord.deliver(g5, "failed-attach".to_string()));
        coord.finish_attach(g5, false);
        assert!(coord.take_ready().is_none());
        let g6 = coord
            .try_begin_attach(true)
            .expect("attach g6 after failure");
        assert_ne!(g5, g6);
        assert!(!coord.deliver(g5, "late-from-failed".to_string()));
        assert!(coord.deliver(g6, "current".to_string()));
        let ready6 = coord
            .mark_attach_ready(g6)
            .expect("latest generation ready");
        coord.finish_attach(g6, true);
        assert_eq!(ready6.script, "current");
    }

    #[test]
    fn reentrant_ensure_attached_during_activate_must_not_strand_nav_ready() {
        let coord = PreloadCoordinator::new();
        let nav_ready = AtomicBool::new(false);

        // Outer WM_APP_ACTIVATE begins attach (visible = true) and spawns preload worker.
        let g_outer = coord
            .try_begin_attach(true)
            .expect("outer attach should start");
        assert!(coord.deliver(g_outer, "window.__sykiPreload = 'outer';".to_string()));

        // While outer CreateCoreWebView2Controller pumps Win32 messages, `syki-cli ui state`
        // triggers WM_APP_ENSURE_ATTACHED (visible = false) while state.webview is still None.
        assert!(
            coord.try_begin_attach(false).is_none(),
            "re-entrant WM_APP_ENSURE_ATTACHED must be ignored while attach is in progress"
        );

        // Outer CreateCoreWebView2Controller finishes: resets nav_ready = false, then applies
        // preload and navigates with visible = true preserved.
        nav_ready.store(false, Ordering::Release);
        let ready = coord
            .mark_attach_ready(g_outer)
            .expect("outer preload must still be valid");
        coord.finish_attach(g_outer, true);
        assert!(ready.visible);
        nav_ready.store(true, Ordering::Release);

        assert!(
            nav_ready.load(Ordering::Acquire),
            "nav_ready must be true after outer attach completes (reproduces native_load_bench reattachWakeMs = null)"
        );

        // Reverse order: hidden WM_APP_ENSURE_ATTACHED starts attach, then WM_APP_ACTIVATE
        // arrives re-entrantly and upgrades visibility to true without starting a second attach.
        let g_hidden = coord
            .try_begin_attach(false)
            .expect("hidden attach should start");
        assert!(coord.deliver(g_hidden, "window.__sykiPreload = 'upgraded';".to_string()));
        assert!(
            coord.try_begin_attach(true).is_none(),
            "re-entrant WM_APP_ACTIVATE must not start a duplicate attach"
        );
        assert!(coord.effective_visible(g_hidden));
        let upgraded = coord
            .mark_attach_ready(g_hidden)
            .expect("upgraded preload should be ready");
        coord.finish_attach(g_hidden, true);
        assert!(
            upgraded.visible,
            "re-entrant WM_APP_ACTIVATE must upgrade visibility to true"
        );
    }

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

        // Merge save omitting trayResident must preserve existing trayResident=false on disk.
        let req_omitted = RpcRequest {
            id: "tray-2".to_string(),
            method: "saveConfig".to_string(),
            params: serde_json::json!([r#"{"general":{"language":"ja"}}"#]),
        };
        let resp2 = dispatcher.dispatch(&req_omitted);
        assert!(resp2.ok);
        assert!(
            !shared_tray.load(Ordering::Acquire),
            "merge save omitting trayResident must preserve persisted trayResident=false"
        );

        // Explicit null deletion marker removes trayResident and restores default true.
        let req_deleted = RpcRequest {
            id: "tray-3".to_string(),
            method: "saveConfig".to_string(),
            params: serde_json::json!([r#"{"general":{"trayResident":null}}"#]),
        };
        let resp3 = dispatcher.dispatch(&req_deleted);
        assert!(resp3.ok);
        assert!(
            shared_tray.load(Ordering::Acquire),
            "deleting trayResident via null marker restores default true"
        );

        // Host-routed CLI config.set must also synchronize HostHandle trayResident.
        dispatcher
            .set_config_key_from_cli(
                "general.trayResident",
                serde_json::json!(false),
                Some(&handle),
            )
            .expect("cli set trayResident");
        assert!(
            !shared_tray.load(Ordering::Acquire),
            "CLI config.set must synchronize cached trayResident to false"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn wake_preload_and_hide_teardown_offload_latency_and_perf_trace() {
        let dir = std::env::temp_dir().join(format!("syki_offload_bench_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("plugins")).expect("create plugins dir");
        std::fs::write(
            dir.join("config.json"),
            r#"{"general":{"trayResident":true,"language":"en"}}"#,
        )
        .unwrap();
        std::fs::write(dir.join("session.json"), r#"{"tabs":[]}"#).unwrap();

        // Populate multiple installed plugins so SHA-256 hashing does realistic disk work.
        let payload = vec![b'A'; 64 * 1024];
        for i in 0..8 {
            let pdir = dir.join("plugins").join(format!("bench-plugin-{i}"));
            std::fs::create_dir_all(&pdir).unwrap();
            std::fs::write(
                pdir.join("manifest.json"),
                format!(r#"{{"id":"bench-plugin-{i}","name":"Bench {i}","version":"1.0.0","main":"plugin.js"}}"#),
            )
            .unwrap();
            std::fs::write(pdir.join("plugin.js"), &payload).unwrap();
        }

        struct PerfTraceEnvGuard {
            _lock: std::sync::MutexGuard<'static, ()>,
            prev: Option<std::ffi::OsString>,
        }
        impl PerfTraceEnvGuard {
            fn set(path: &std::path::Path) -> Self {
                let lock = PERF_TRACE_ENV_LOCK
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let prev = std::env::var_os("SYKI_PERF_TRACE_FILE");
                std::env::set_var("SYKI_PERF_TRACE_FILE", path);
                Self { _lock: lock, prev }
            }
        }
        impl Drop for PerfTraceEnvGuard {
            fn drop(&mut self) {
                match self.prev.take() {
                    Some(v) => std::env::set_var("SYKI_PERF_TRACE_FILE", v),
                    None => std::env::remove_var("SYKI_PERF_TRACE_FILE"),
                }
            }
        }
        let trace_file = dir.join("perf_trace.ndjson");
        let trace_env_guard = PerfTraceEnvGuard::set(&trace_file);

        // Before: synchronous build_preload_script_with_seed on the UI thread.
        let wake_before_t0 = std::time::Instant::now();
        let sync_script = build_preload_script_with_seed(&dir, None);
        let wake_before_ms = wake_before_t0.elapsed().as_secs_f64() * 1000.0;
        write_perf_trace_event("wake_before_sync_preload", wake_before_ms);
        assert!(sync_script.starts_with("window.__sykiPreload = "));

        // After: offload build_preload_script_with_seed to a worker thread and coordinate via PreloadCoordinator.
        let coord = Arc::new(PreloadCoordinator::new());
        let (done_tx, done_rx) = mpsc::channel::<()>();
        let wake_after_t0 = std::time::Instant::now();
        let gen = coord.try_begin_attach(true).expect("bench attach");
        {
            let preload_dir = dir.clone();
            let preload_coord = Arc::clone(&coord);
            std::thread::spawn(move || {
                let script = build_preload_script_with_seed(&preload_dir, None);
                let _ = preload_coord.deliver(gen, script);
                let _ = done_tx.send(());
            });
        }
        let early = coord.mark_attach_ready(gen);
        coord.finish_attach(gen, true);
        let wake_after_ms = wake_after_t0.elapsed().as_secs_f64() * 1000.0;
        write_perf_trace_event("wake_after_async_preload", wake_after_ms);

        let async_ready = match early {
            Some(r) => r,
            None => {
                done_rx
                    .recv_timeout(std::time::Duration::from_secs(5))
                    .expect("preload worker should complete");
                coord
                    .take_ready()
                    .expect("completed preload should be available")
            }
        };
        assert_eq!(async_ready.generation, gen);
        assert!(async_ready.script.starts_with("window.__sykiPreload = "));

        // Before vs After hide teardown: synchronous config read + sidecar stop vs cached flag + reap_if_idle_async.
        let sidecar_before =
            crate::llama_sidecar::LlamaSidecar::new(crate::llama_sidecar::SidecarConfig {
                label: "bench-before",
                endpoint_suffix: "/completion",
                idle_sleep_secs: 300,
                health_poll_timeout_ms: 5_000,
                health_request_timeout_ms: 500,
                poll_interval_ms: 50,
                creation_flags: crate::llama_sidecar::CREATE_NO_WINDOW,
            });
        let spawn_sleep_child = || {
            use std::os::windows::process::CommandExt;
            let mut cmd = std::process::Command::new("ping");
            cmd.args(["-n", "30", "127.0.0.1"])
                .creation_flags(crate::llama_sidecar::CREATE_NO_WINDOW)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .map_err(|e| e.to_string())
        };
        sidecar_before
            .ensure_running_with(
                PathBuf::from("bench.gguf"),
                |_, _| spawn_sleep_child(),
                |_, _, _| Ok(()),
            )
            .expect("before sidecar started");
        let hide_before_t0 = std::time::Instant::now();
        assert!(read_startup_config_snapshot(&dir).tray_resident);
        sidecar_before.stop();
        let hide_before_ms = hide_before_t0.elapsed().as_secs_f64() * 1000.0;
        write_perf_trace_event("hide_before_sync_teardown", hide_before_ms);

        let sidecar_after =
            crate::llama_sidecar::LlamaSidecar::new(crate::llama_sidecar::SidecarConfig {
                label: "bench-after",
                endpoint_suffix: "/completion",
                idle_sleep_secs: 300,
                health_poll_timeout_ms: 5_000,
                health_request_timeout_ms: 500,
                poll_interval_ms: 50,
                creation_flags: crate::llama_sidecar::CREATE_NO_WINDOW,
            });
        sidecar_after
            .ensure_running_with(
                PathBuf::from("bench.gguf"),
                |_, _| spawn_sleep_child(),
                |_, _, _| Ok(()),
            )
            .expect("after sidecar started");
        let cached_tray = AtomicBool::new(true);
        let hide_after_t0 = std::time::Instant::now();
        assert!(cached_tray.load(Ordering::Acquire));
        assert!(sidecar_after.reap_if_idle_async());
        let hide_after_ms = hide_after_t0.elapsed().as_secs_f64() * 1000.0;
        write_perf_trace_event("hide_after_async_teardown", hide_after_ms);

        drop(trace_env_guard);

        let trace_contents = std::fs::read_to_string(&trace_file).expect("trace file written");
        eprintln!(
            "[offload bench] wake_before={wake_before_ms:.2}ms wake_after={wake_after_ms:.2}ms | hide_before={hide_before_ms:.2}ms hide_after={hide_after_ms:.2}ms"
        );
        assert!(trace_contents.contains("wake_before_sync_preload"));
        assert!(trace_contents.contains("wake_after_async_preload"));
        assert!(trace_contents.contains("hide_before_sync_teardown"));
        assert!(trace_contents.contains("hide_after_async_teardown"));
        assert!(
            wake_after_ms < 250.0,
            "offloaded wake UI dispatch should stay < 250ms, took {wake_after_ms:.2}ms"
        );
        assert!(
            hide_after_ms < 250.0,
            "offloaded hide UI teardown should stay < 250ms, took {hide_after_ms:.2}ms"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn wait_for_frontend_ready_returns_immediately_when_already_ready() {
        let frontend_ready = FrontendReadySignal::with_initial(true);
        let t0 = std::time::Instant::now();
        let res = frontend_ready.wait(std::time::Duration::from_millis(500));
        assert!(res.is_ok());
        assert!(
            t0.elapsed() < std::time::Duration::from_millis(150),
            "warm path should not sleep for the timeout when frontend_ready is already true (took {:?})",
            t0.elapsed()
        );
    }

    #[test]
    fn wait_for_frontend_ready_waits_until_signal_arrives() {
        let frontend_ready = Arc::new(FrontendReadySignal::new());
        let setter_flag = Arc::clone(&frontend_ready);
        let handle = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(25));
            setter_flag.set_ready(true);
        });
        let res = frontend_ready.wait(std::time::Duration::from_millis(500));
        handle.join().expect("setter thread");
        assert!(res.is_ok(), "expected frontend_ready to succeed: {res:?}");
    }

    #[test]
    fn frontend_ready_signal_wakes_immediately_without_polling_quantum() {
        let signal = Arc::new(FrontendReadySignal::new());
        let setter = Arc::clone(&signal);
        let (tx_fired, rx_fired) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(20));
            let fired_at = std::time::Instant::now();
            setter.set_ready(true);
            let _ = tx_fired.send(fired_at);
        });
        let res = signal.wait(std::time::Duration::from_millis(2_000));
        let woke_at = std::time::Instant::now();
        let fired_at = rx_fired.recv().expect("fired timestamp");
        handle.join().expect("setter thread");
        assert!(res.is_ok(), "expected signal.wait to succeed: {res:?}");
        let wake_lag = woke_at.saturating_duration_since(fired_at);
        assert!(
            wake_lag < std::time::Duration::from_millis(150),
            "Condvar wakeup should complete promptly well before timeout, got {wake_lag:?}"
        );
    }

    #[test]
    fn wait_for_frontend_ready_times_out_when_never_signaled() {
        let frontend_ready = FrontendReadySignal::new();
        let res = frontend_ready.wait(std::time::Duration::from_millis(35));
        let err = res.expect_err("expected timeout error when frontend_ready stays false");
        assert!(
            err.contains("frontend not ready"),
            "unexpected timeout error message: {err}"
        );
    }

    #[test]
    fn headless_ensure_attached_rearms_idle_detach_only_when_hidden_and_enabled() {
        assert!(should_rearm_idle_detach_on_ensure_attached(false, 180_000));
        assert!(should_rearm_idle_detach_on_ensure_attached(false, 1));
        assert!(!should_rearm_idle_detach_on_ensure_attached(false, 0));
        assert!(!should_rearm_idle_detach_on_ensure_attached(true, 180_000));
        assert!(!should_rearm_idle_detach_on_ensure_attached(true, 0));
    }

    #[test]
    fn devtools_call_task_guard_defers_detach_until_completion_or_drop() {
        let guard = ActiveTaskGuard::new();
        assert!(!guard.is_active());

        let (tx, _rx) = mpsc::channel::<Result<String, String>>();
        let slot = Arc::new(Mutex::new(Some((tx, Some(guard.acquire())))));
        assert!(
            guard.is_active(),
            "detach guard must be active while CDP call is in flight"
        );

        let taken = slot.lock().unwrap().take();
        assert!(taken.is_some());
        assert!(
            guard.is_active(),
            "token stays active until completion block drops it"
        );
        drop(taken);
        assert!(
            !guard.is_active(),
            "detach guard must clear once CDP call completes"
        );
    }

    #[test]
    fn close_handshake_is_idempotent_bounded_and_handles_detached_webview() {
        // Attached WebView2 starts flush once; repeated close requests are idempotent.
        let hs = CloseHandshake::new(u64::from(DEFAULT_CLOSE_COMMIT_MS));
        assert!(!hs.is_closing());
        assert_eq!(hs.timeout_ms(), 1500);
        assert_eq!(hs.begin(true), CloseDecision::StartFlush);
        assert!(hs.is_closing());
        assert_eq!(hs.begin(true), CloseDecision::AlreadyClosing);
        assert_eq!(hs.begin(false), CloseDecision::AlreadyClosing);

        // First completion (ack or TIMER_CLOSE_COMMIT) succeeds; second is a no-op.
        assert!(hs.complete());
        assert!(!hs.complete());

        // Detached WebView2 destroys immediately without waiting for a renderer reply.
        let detached = CloseHandshake::new(9999);
        assert_eq!(
            detached.timeout_ms(),
            MAX_CLOSE_COMMIT_MS,
            "close timeout must be clamped to <= 1500 ms"
        );
        assert_eq!(detached.begin(false), CloseDecision::CompleteNow);
        assert!(!detached.complete());

        // Ack before close began must be ignored.
        let idle = CloseHandshake::new(500);
        assert!(!idle.complete());
    }

    #[test]
    fn close_ack_message_parser_recognizes_valid_ack_only() {
        assert!(is_close_ack_message(r#"{"__host_close_ack":true}"#));
        assert!(is_close_ack_message(
            r#" { "__host_close\u005fack" : true } "#
        ));
        assert!(!is_close_ack_message(r#"{"__host_close_ack":false}"#));
        assert!(!is_close_ack_message(
            r#"{"id":"1","method":"saveSessionDeltaSync","params":[]}"#
        ));
        assert!(!is_close_ack_message(
            r#"{"id":"1","method":"saveSessionDeltaSync","params":["__host_close_ack"]}"#
        ));
        assert!(!is_close_ack_message("{not-json"));
    }

    #[test]
    fn hide_ack_message_parser_recognizes_valid_tokenized_ack_only() {
        assert_eq!(
            parse_hide_ack_token(r#"{"__host_hide_ack":true,"token":1}"#),
            Some(1)
        );
        assert_eq!(
            parse_hide_ack_token(r#"{"__host_hide_ack":true,"token":42}"#),
            Some(42)
        );
        assert_eq!(
            parse_hide_ack_token(r#"{"token":42,"__host_hide_ack":true}"#),
            Some(42)
        );
        assert_eq!(
            parse_hide_ack_token(r#"{"__host_hide_ack":true,"token":0}"#),
            None
        );
        assert_eq!(
            parse_hide_ack_token(r#"{"__host_hide_ack":false,"token":7}"#),
            None
        );
        assert_eq!(parse_hide_ack_token(r#"{"__host_hide_ack":true}"#), None);
        assert_eq!(parse_hide_ack_token(r#"{"__host_close_ack":true}"#), None);
        assert_eq!(
            parse_hide_ack_token(
                r#"{"id":"1","method":"saveNote","params":[{"__host_hide_ack":true,"token":9}]}"#
            ),
            None
        );
        assert_eq!(parse_hide_ack_token("{not-json"), None);
    }

    #[test]
    fn hide_suspend_coordinator_handles_ack_timeout_restore_and_stale_tokens() {
        // 1) Normal hide-save -> matching token ack completes suspension; duplicate ack is ignored.
        let coord = HideSuspendCoordinator::new(9999);
        assert_eq!(
            coord.timeout_ms(),
            MAX_HIDE_COMMIT_MS,
            "hide timeout must be clamped to <= 1500 ms"
        );
        let d1 = coord.begin(false, true, true, CanvasState::Attached);
        let HideDecision::StartFlush { token: t1 } = d1 else {
            panic!("expected StartFlush, got {d1:?}");
        };
        assert_eq!(coord.pending_token(), Some(t1));
        assert_eq!(
            coord.begin(false, true, true, CanvasState::Attached),
            HideDecision::AlreadyPending
        );
        assert!(!coord.complete_ack(t1 + 99), "wrong token must be ignored");
        assert!(coord.complete_ack(t1), "matching token must complete");
        assert_eq!(coord.pending_token(), None);
        assert!(!coord.complete_ack(t1), "duplicate ack must be ignored");
        assert!(
            !coord.complete_timeout(),
            "timeout after ack must be ignored"
        );

        // 2) Fallback timeout completes pending hide-save; late ack after timeout is ignored.
        let d2 = coord.begin(false, true, true, CanvasState::Attached);
        let HideDecision::StartFlush { token: t2 } = d2 else {
            panic!("expected StartFlush, got {d2:?}");
        };
        assert!(t2 > t1);
        assert!(coord.complete_timeout());
        assert_eq!(coord.pending_token(), None);
        assert!(
            !coord.complete_ack(t2),
            "late ack after timeout must be ignored"
        );

        // 3) Restore mid-hide cancels pending suspension and ignores late ack & timeout;
        //    subsequent hide gets a fresh token and rejects the delayed token from the earlier hide.
        let d3 = coord.begin(false, true, true, CanvasState::Attached);
        let HideDecision::StartFlush { token: t3 } = d3 else {
            panic!("expected StartFlush, got {d3:?}");
        };
        assert!(coord.cancel(), "restore must cancel pending hide-save");
        assert_eq!(coord.pending_token(), None);
        assert!(!coord.complete_ack(t3), "late ack after restore ignored");
        assert!(
            !coord.complete_timeout(),
            "late timeout after restore ignored"
        );

        let d4 = coord.begin(false, true, true, CanvasState::Attached);
        let HideDecision::StartFlush { token: t4 } = d4 else {
            panic!("expected StartFlush, got {d4:?}");
        };
        assert!(t4 > t3);
        assert!(
            !coord.complete_ack(t3),
            "delayed token from earlier hide must not suspend newer hide"
        );
        assert_eq!(coord.pending_token(), Some(t4));
        assert!(coord.complete_ack(t4));

        // 4) Closing / already suspended / detached or unready webview edge cases.
        assert_eq!(
            coord.begin(true, true, true, CanvasState::Attached),
            HideDecision::IgnoreClosing
        );
        assert_eq!(
            coord.begin(false, true, true, CanvasState::Suspended),
            HideDecision::AlreadySuspended
        );
        assert_eq!(
            coord.begin(false, false, false, CanvasState::Detached),
            HideDecision::SuspendNow
        );
        assert_eq!(
            coord.begin(false, true, false, CanvasState::Attached),
            HideDecision::SuspendNow
        );
    }

    #[test]
    fn graceful_close_wakes_suspended_webview_and_supersedes_pending_hide() {
        // 1) Exit while suspended: wakes canvas, clears low-memory flag, resumes strictly before
        //    posting host:flushSession, and invalidates stale TrySuspend callbacks.
        let close_hs = CloseHandshake::new(u64::from(DEFAULT_CLOSE_COMMIT_MS));
        let hide_coord = HideSuspendCoordinator::new(DEFAULT_HIDE_COMMIT_MS);
        let mut canvas = CanvasHostState::new();
        assert!(canvas.suspend());
        let mem_low = Cell::new(true);
        let stale_gen = hide_coord.advance_suspend_generation();
        let gen_handle = hide_coord.suspend_generation_handle();
        let events = RefCell::new(Vec::new());

        let run_recorded_close =
            |hs: &CloseHandshake,
             hc: &HideSuspendCoordinator,
             c: &mut CanvasHostState,
             ml: &Cell<bool>,
             log: &RefCell<Vec<&'static str>>| {
                run_graceful_close_step(
                    hs,
                    hc,
                    true,
                    c,
                    ml,
                    || log.borrow_mut().push("kill_timers"),
                    || log.borrow_mut().push("resume_webview"),
                    || {
                        log.borrow_mut().push("post_flush_close");
                        true
                    },
                    |_| log.borrow_mut().push("arm_close_timer"),
                    || log.borrow_mut().push("destroy_now"),
                )
            };

        let outcome = run_recorded_close(&close_hs, &hide_coord, &mut canvas, &mem_low, &events);

        assert_eq!(
            outcome,
            GracefulCloseOutcome::FlushStarted { resumed: true }
        );
        assert_eq!(canvas.state(), CanvasState::Attached);
        assert!(!mem_low.get());
        assert_eq!(
            *events.borrow(),
            vec![
                "kill_timers",
                "resume_webview",
                "post_flush_close",
                "arm_close_timer"
            ]
        );
        assert!(
            !should_run_suspend_completion(gen_handle.load(Ordering::Acquire), stale_gen),
            "stale TrySuspend callback from before exit must be skipped"
        );

        // Duplicate exit request while closing is idempotent.
        events.borrow_mut().clear();
        let dup = run_graceful_close_step(
            &close_hs,
            &hide_coord,
            true,
            &mut canvas,
            &mem_low,
            || events.borrow_mut().push("kill_timers"),
            || events.borrow_mut().push("resume_webview"),
            || true,
            |_| events.borrow_mut().push("arm_close_timer"),
            || events.borrow_mut().push("destroy_now"),
        );
        assert_eq!(dup, GracefulCloseOutcome::AlreadyClosing);
        assert!(events.borrow().is_empty());

        // 2) Exit during in-flight hide-save: cancels pending hide token so late hide ack
        //    and timeout cannot suspend, and starts close flush without unnecessary Resume.
        let close_hs2 = CloseHandshake::new(u64::from(DEFAULT_CLOSE_COMMIT_MS));
        let hide_coord2 = HideSuspendCoordinator::new(DEFAULT_HIDE_COMMIT_MS);
        let mut canvas2 = CanvasHostState::new();
        let mem_low2 = Cell::new(false);
        let HideDecision::StartFlush { token } =
            hide_coord2.begin(false, true, true, canvas2.state())
        else {
            panic!("expected pending hide-save");
        };
        events.borrow_mut().clear();

        let outcome2 =
            run_recorded_close(&close_hs2, &hide_coord2, &mut canvas2, &mem_low2, &events);

        assert_eq!(
            outcome2,
            GracefulCloseOutcome::FlushStarted { resumed: false }
        );
        assert_eq!(hide_coord2.pending_token(), None);
        assert!(
            !hide_coord2.complete_ack(token),
            "late hide ack during exit must be ignored"
        );
        assert!(
            !hide_coord2.complete_timeout(),
            "late hide timeout during exit must be ignored"
        );
        assert_eq!(
            *events.borrow(),
            vec!["kill_timers", "post_flush_close", "arm_close_timer"]
        );

        // 3) Exit when PostWebMessageAsJson fails destroys immediately without stalling.
        let close_hs3 = CloseHandshake::new(u64::from(DEFAULT_CLOSE_COMMIT_MS));
        let hide_coord3 = HideSuspendCoordinator::new(DEFAULT_HIDE_COMMIT_MS);
        let mut canvas3 = CanvasHostState::new();
        assert!(canvas3.suspend());
        let mem_low3 = Cell::new(true);
        events.borrow_mut().clear();

        let outcome3 = run_graceful_close_step(
            &close_hs3,
            &hide_coord3,
            true,
            &mut canvas3,
            &mem_low3,
            || events.borrow_mut().push("kill_timers"),
            || events.borrow_mut().push("resume_webview"),
            || {
                events.borrow_mut().push("post_flush_close_err");
                false
            },
            |_| events.borrow_mut().push("arm_close_timer"),
            || events.borrow_mut().push("destroy_now"),
        );

        assert_eq!(outcome3, GracefulCloseOutcome::DestroyedImmediately);
        assert_eq!(
            *events.borrow(),
            vec![
                "kill_timers",
                "resume_webview",
                "post_flush_close_err",
                "destroy_now"
            ]
        );
    }

    #[test]
    fn stale_suspend_completion_callback_is_skipped_after_wake() {
        let coord = HideSuspendCoordinator::new(DEFAULT_HIDE_COMMIT_MS);
        let gen_handle = coord.suspend_generation_handle();
        let expected_gen = coord.advance_suspend_generation();
        assert!(should_run_suspend_completion(
            gen_handle.load(Ordering::Acquire),
            expected_gen
        ));

        // Waking (WM_APP_ACTIVATE / WM_APP_ENSURE_ATTACHED) calls cancel(), advancing generation.
        let _ = coord.cancel();
        assert!(
            !should_run_suspend_completion(gen_handle.load(Ordering::Acquire), expected_gen),
            "stale TrySuspend callback after wake must not trim working set"
        );
    }

    #[test]
    fn trim_ack_message_parser_recognizes_valid_ack_only() {
        assert!(is_trim_ack_message(r#"{"__host_trim_ack":true}"#));
        assert!(is_trim_ack_message(r#"{"__host_trim_ack":true,"token":3}"#));
        assert!(is_trim_ack_message(r#"{"token":3,"__host_trim_ack":true}"#));
        assert!(!is_trim_ack_message(r#"{"__host_trim_ack":false}"#));
        assert!(!is_trim_ack_message(r#"{"__host_close_ack":true}"#));
        assert!(!is_trim_ack_message(
            r#"{"id":"1","method":"trimMemory","params":{}}"#
        ));
        assert!(!is_trim_ack_message(
            r#"{"id":"1","method":"trimMemory","params":{"__host_trim_ack":true}}"#
        ));
        assert!(!is_trim_ack_message("{not-json"));
    }

    #[test]
    fn pre_suspend_trim_handshake_handles_ack_timeout_and_rapid_activate_cancel() {
        // 1) Hide starts pre-suspend trim handshake; __host_trim_ack triggers TrySuspend once.
        let trim_hs = PreSuspendTrimHandshake::new(9999);
        assert_eq!(
            trim_hs.timeout_ms(),
            MAX_PRE_SUSPEND_TRIM_MS,
            "pre-suspend trim timeout must be bounded to <= 250 ms"
        );
        let events = RefCell::new(Vec::new());
        let outcome = run_pre_suspend_trim_step(
            &trim_hs,
            false,
            true,
            true,
            CanvasState::Attached,
            || {
                events.borrow_mut().push("post_trim");
                true
            },
            |ms| {
                assert_eq!(ms, MAX_PRE_SUSPEND_TRIM_MS);
                events.borrow_mut().push("arm_trim_timer");
            },
            || events.borrow_mut().push("try_suspend"),
        );
        assert_eq!(outcome, PreSuspendTrimOutcome::TrimStarted);
        assert!(trim_hs.is_pending());
        assert_eq!(*events.borrow(), vec!["post_trim", "arm_trim_timer"]);

        // Duplicate hide while trim is pending is ignored.
        let dup = run_pre_suspend_trim_step(
            &trim_hs,
            false,
            true,
            true,
            CanvasState::Attached,
            || true,
            |_| {},
            || events.borrow_mut().push("dup_suspend"),
        );
        assert_eq!(dup, PreSuspendTrimOutcome::Ignored);

        // First __host_trim_ack triggers TrySuspend once; duplicate ack or late timeout is ignored.
        let mut suspend_calls = 0;
        if trim_hs.complete() {
            suspend_calls += 1;
        }
        if trim_hs.complete() {
            suspend_calls += 1;
        }
        assert_eq!(suspend_calls, 1);
        assert!(!trim_hs.is_pending());

        // 2) Fallback timeout expiry triggers TrySuspend when renderer never acks.
        let trim_hs2 = PreSuspendTrimHandshake::new(DEFAULT_PRE_SUSPEND_TRIM_MS);
        assert_eq!(trim_hs2.timeout_ms(), DEFAULT_PRE_SUSPEND_TRIM_MS);
        let outcome2 = run_pre_suspend_trim_step(
            &trim_hs2,
            false,
            true,
            true,
            CanvasState::Attached,
            || true,
            |_| {},
            || panic!("must not suspend before ack or timeout"),
        );
        assert_eq!(outcome2, PreSuspendTrimOutcome::TrimStarted);
        assert!(
            trim_hs2.complete(),
            "timeout expiry must complete handshake"
        );
        assert!(
            !trim_hs2.complete(),
            "late ack after timeout must be ignored"
        );

        // 3) Rapid activate cancels pending pre-suspend trim without calling TrySuspend.
        let trim_hs3 = PreSuspendTrimHandshake::new(DEFAULT_PRE_SUSPEND_TRIM_MS);
        let outcome3 = run_pre_suspend_trim_step(
            &trim_hs3,
            false,
            true,
            true,
            CanvasState::Attached,
            || true,
            |_| {},
            || panic!("must not suspend immediately"),
        );
        assert_eq!(outcome3, PreSuspendTrimOutcome::TrimStarted);
        assert!(trim_hs3.cancel(), "rapid activate must cancel pending trim");
        assert!(!trim_hs3.is_pending());
        assert!(
            !trim_hs3.complete(),
            "late __host_trim_ack or timer after activate must not suspend"
        );

        // 4) PostWebMessageAsJson failure falls back to immediate TrySuspend.
        let trim_hs4 = PreSuspendTrimHandshake::new(DEFAULT_PRE_SUSPEND_TRIM_MS);
        let mut fallback_suspends = 0;
        let outcome4 = run_pre_suspend_trim_step(
            &trim_hs4,
            false,
            true,
            true,
            CanvasState::Attached,
            || false,
            |_| panic!("must not arm timer when post fails"),
            || fallback_suspends += 1,
        );
        assert_eq!(outcome4, PreSuspendTrimOutcome::SuspendedImmediately);
        assert_eq!(fallback_suspends, 1);
        assert!(!trim_hs4.is_pending());
    }

    #[test]
    fn host_timer_ids_are_distinct_and_nonzero() {
        let ids = [
            TIMER_IDLE_DETACH,
            TIMER_DETACH_COMMIT,
            TIMER_PREWARM_QUICK_CAPTURE,
            TIMER_CLOSE_COMMIT,
            TIMER_DETACH_TRIM,
            TIMER_HIDE_SUSPEND,
            TIMER_PRE_SUSPEND_TRIM,
        ];
        for (i, &id) in ids.iter().enumerate() {
            assert_ne!(id, 0, "Win32 timer ID at index {i} must be non-zero");
            for (j, &other) in ids.iter().enumerate().skip(i + 1) {
                assert_ne!(
                    id, other,
                    "Win32 timer IDs at indices {i} and {j} must be distinct"
                );
            }
        }
        assert_eq!(PREWARM_QUICK_CAPTURE_DELAY_MS, 800);
    }

    #[test]
    fn host_handle_exposes_same_active_task_guard_as_window_detach_guard() {
        let task_guard = ActiveTaskGuard::new();
        let detach_guard = create_detach_guard(&task_guard);
        let handle = HostHandle::new_for_test(Arc::new(|_| {}), task_guard.clone());

        assert!(!detach_guard());
        let token = handle.task_guard.acquire();
        assert!(detach_guard());
        assert_eq!(handle.task_guard.active_count(), 1);
        drop(token);
        assert!(!detach_guard());
        assert_eq!(handle.task_guard.active_count(), 0);
    }

    #[test]
    fn idle_detach_resumes_before_flush_and_aborts_with_resuspend_when_busy() {
        let task_guard = ActiveTaskGuard::new();
        let detach_guard = create_detach_guard(&task_guard);

        // 1) Busy during TIMER_IDLE_DETACH: skip resume/flush/commit and reschedule idle timer.
        let active_token = task_guard.acquire();
        let events = RefCell::new(Vec::new());
        let d_busy = run_idle_detach_step(
            detach_guard(),
            true,
            300_000,
            || events.borrow_mut().push("resume"),
            || events.borrow_mut().push("post_flush"),
            || events.borrow_mut().push("arm_commit"),
            || events.borrow_mut().push("reschedule_idle"),
        );
        assert_eq!(d_busy, IdleDetachDecision::RescheduleIdle);
        assert_eq!(*events.borrow(), vec!["reschedule_idle"]);
        drop(active_token);

        // 2) Idle during TIMER_IDLE_DETACH: resume strictly before posting host:flushSession,
        //    then arm TIMER_DETACH_COMMIT.
        events.borrow_mut().clear();
        let d_idle = run_idle_detach_step(
            detach_guard(),
            true,
            300_000,
            || events.borrow_mut().push("resume"),
            || events.borrow_mut().push("post_flush"),
            || events.borrow_mut().push("arm_commit"),
            || events.borrow_mut().push("reschedule_idle"),
        );
        assert_eq!(d_idle, IdleDetachDecision::FlushAndArmCommit);
        assert_eq!(*events.borrow(), vec!["resume", "post_flush", "arm_commit"]);

        // 3) Task starts during the 200ms flush window before TIMER_DETACH_COMMIT fires:
        //    abort detach, re-suspend WebView2, and rearm TIMER_IDLE_DETACH.
        let late_token = task_guard.acquire();
        events.borrow_mut().clear();
        let c_busy = run_detach_commit_step(
            detach_guard(),
            true,
            300_000,
            || events.borrow_mut().push("resuspend"),
            || events.borrow_mut().push("reschedule_idle"),
            || events.borrow_mut().push("commit"),
        );
        assert_eq!(c_busy, DetachCommitDecision::AbortedBusy);
        assert_eq!(*events.borrow(), vec!["resuspend", "reschedule_idle"]);
        drop(late_token);

        // 4) Once all tasks finish, TIMER_DETACH_COMMIT commits cleanly.
        events.borrow_mut().clear();
        let c_idle = run_detach_commit_step(
            detach_guard(),
            true,
            300_000,
            || events.borrow_mut().push("resuspend"),
            || events.borrow_mut().push("reschedule_idle"),
            || events.borrow_mut().push("commit"),
        );
        assert_eq!(c_idle, DetachCommitDecision::Committed);
        assert_eq!(*events.borrow(), vec!["commit"]);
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
    fn detach_callback_and_delayed_trim_step_honor_detach_state() {
        let task_guard = ActiveTaskGuard::new();
        let handle = HostHandle::new_for_test(Arc::new(|_| {}), task_guard);
        let evicted = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let evicted_cb = Arc::clone(&evicted);

        handle.set_on_detach(Arc::new(move || {
            evicted_cb.fetch_add(1, Ordering::SeqCst);
        }));
        invoke_detach_callback(&handle.on_detach);
        assert_eq!(evicted.load(Ordering::SeqCst), 1);

        // Delayed trim runs async trim when still detached, and skips if reattached in the meantime.
        let mut trims = 0usize;
        assert!(run_detach_trim_step(true, || trims += 1));
        assert_eq!(trims, 1);
        assert!(!run_detach_trim_step(false, || trims += 1));
        assert_eq!(trims, 1);
    }

    #[test]
    fn startup_config_snapshot_and_preload_seed_reuse_single_read() {
        let dir = std::env::temp_dir().join(format!("syki_single_read_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let cfg_raw = r#"{"general":{"trayResident":false,"language":"ja"},"shortcuts":{"globalSummon":"Ctrl+Alt+K","quickCapture":"Ctrl+Shift+L"}}"#;
        std::fs::write(dir.join("config.json"), cfg_raw).unwrap();

        let snap = read_startup_config_snapshot(&dir);
        assert_eq!(snap.main_hk, "Ctrl+Alt+K");
        assert_eq!(snap.qc_hk, "Ctrl+Shift+L");
        assert!(!snap.tray_resident);
        assert_eq!(snap.raw_json.as_deref(), Some(cfg_raw));

        // Remove config.json on disk to prove build_preload_script_with_seed reuses the seed
        // instead of reading config.json or perf_params.json a second time.
        std::fs::remove_file(dir.join("config.json")).unwrap();
        let seed = PreloadSeed {
            config_json: Some(snap.raw_json),
            session_json: None,
            perf_params: Some(Some(serde_json::json!({
                "startup": { "backgroundSyncDelayMs": 75 }
            }))),
            ..Default::default()
        };
        let script = build_preload_script_with_seed(&dir, Some(&seed));
        let parsed = parse_preload_json(&script);
        assert_eq!(parsed["config"].as_str(), Some(cfg_raw));
        assert_eq!(parsed["perf"]["startup"]["backgroundSyncDelayMs"], 75);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn detached_reattach_hidden_attach_reveals_and_flushes_early_input_on_app_ready() {
        let coord = PreloadCoordinator::new();
        let early_input = RefCell::new(EarlyStartupInput::default());
        let event_queue: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());
        let event_pump_scheduled = AtomicBool::new(false);
        let events_accepted = AtomicBool::new(true);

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
            &events_accepted,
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
        let events_accepted = AtomicBool::new(true);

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
            &events_accepted,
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
        let stale_events_accepted = AtomicBool::new(true);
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
            &stale_events_accepted,
            || stale_reveal_calls += 1,
            || stale_pump_posts += 1,
        );
        assert!(!stale_revealed);
        assert_eq!(stale_reveal_calls, 0);
        assert_eq!(stale_pump_posts, 0);
        assert!(stale_queue.lock().unwrap().is_empty());
    }

    #[test]
    fn attached_activate_gates_reveal_and_focus_on_frontend_ready() {
        // 1. Mid-boot activation after controller creation but before app_ready:
        //    resumes WebView2 and brings hwnd to foreground without revealing or moving focus.
        let cold_focus_moved = Cell::new(false);
        let cold_steps: RefCell<Vec<&'static str>> = RefCell::new(Vec::new());
        let cold_revealed = run_attached_activate_step(
            false,
            &cold_focus_moved,
            || cold_steps.borrow_mut().push("upgrade_visible"),
            || cold_steps.borrow_mut().push("resume_webview"),
            || cold_steps.borrow_mut().push("show_controller"),
            || cold_steps.borrow_mut().push("bring_foreground"),
            || cold_steps.borrow_mut().push("move_focus"),
        );
        assert!(!cold_revealed);
        assert_eq!(
            *cold_steps.borrow(),
            vec!["resume_webview", "bring_foreground"]
        );

        // 2. Warm activation when frontend_ready is already true preserves the full sequence.
        let warm_focus_moved = Cell::new(false);
        let warm_steps: RefCell<Vec<&'static str>> = RefCell::new(Vec::new());
        let warm_revealed = run_attached_activate_step(
            true,
            &warm_focus_moved,
            || warm_steps.borrow_mut().push("upgrade_visible"),
            || warm_steps.borrow_mut().push("resume_webview"),
            || warm_steps.borrow_mut().push("show_controller"),
            || warm_steps.borrow_mut().push("bring_foreground"),
            || warm_steps.borrow_mut().push("move_focus"),
        );
        assert!(warm_revealed);
        assert_eq!(
            *warm_steps.borrow(),
            vec![
                "upgrade_visible",
                "resume_webview",
                "show_controller",
                "bring_foreground",
                "move_focus",
            ]
        );

        // 3. apply_preload_and_navigate must not move focus into WebView2 before frontend_ready.
        assert!(!should_focus_webview_on_navigate(true, false));
        assert!(!should_focus_webview_on_navigate(false, true));
        assert!(!should_focus_webview_on_navigate(false, false));
        assert!(should_focus_webview_on_navigate(true, true));
    }

    #[test]
    fn attached_activate_deduplicates_move_focus_with_wm_setfocus_and_retains_fallback() {
        let focus_moved = Cell::new(false);

        // 1. When bring_window_to_foreground synchronously triggers WM_SETFOCUS,
        //    MoveFocus executes once (inside WM_SETFOCUS) and the fallback is skipped.
        let steps: RefCell<Vec<&'static str>> = RefCell::new(Vec::new());
        let move_focus_calls = Cell::new(0usize);
        let revealed = run_attached_activate_step(
            true,
            &focus_moved,
            || steps.borrow_mut().push("upgrade_visible"),
            || steps.borrow_mut().push("resume_webview"),
            || steps.borrow_mut().push("show_controller"),
            || {
                steps.borrow_mut().push("bring_foreground");
                let moved = handle_setfocus_move_focus(true, true, &focus_moved, || {
                    steps.borrow_mut().push("wm_setfocus_move_focus");
                    move_focus_calls.set(move_focus_calls.get() + 1);
                    true
                });
                assert!(moved);
            },
            || {
                steps.borrow_mut().push("fallback_move_focus");
                move_focus_calls.set(move_focus_calls.get() + 1);
            },
        );
        assert!(revealed);
        assert_eq!(move_focus_calls.get(), 1);
        assert!(!focus_moved.get(), "flag must reset after activation");
        assert_eq!(
            *steps.borrow(),
            vec![
                "upgrade_visible",
                "resume_webview",
                "show_controller",
                "bring_foreground",
                "wm_setfocus_move_focus",
            ]
        );

        // 2. When bring_window_to_foreground does NOT trigger WM_SETFOCUS,
        //    fallback MoveFocus executes once.
        let fallback_steps: RefCell<Vec<&'static str>> = RefCell::new(Vec::new());
        let fallback_calls = Cell::new(0usize);
        let revealed_fallback = run_attached_activate_step(
            true,
            &focus_moved,
            || fallback_steps.borrow_mut().push("upgrade_visible"),
            || fallback_steps.borrow_mut().push("resume_webview"),
            || fallback_steps.borrow_mut().push("show_controller"),
            || fallback_steps.borrow_mut().push("bring_foreground"),
            || {
                fallback_steps.borrow_mut().push("fallback_move_focus");
                fallback_calls.set(fallback_calls.get() + 1);
            },
        );
        assert!(revealed_fallback);
        assert_eq!(fallback_calls.get(), 1);
        assert!(!focus_moved.get());
        assert_eq!(
            *fallback_steps.borrow(),
            vec![
                "upgrade_visible",
                "resume_webview",
                "show_controller",
                "bring_foreground",
                "fallback_move_focus",
            ]
        );

        // 3. A stale flag set by an earlier standalone WM_SETFOCUS must not suppress
        //    fallback MoveFocus on a subsequent activation that does not fire WM_SETFOCUS.
        assert!(handle_setfocus_move_focus(true, true, &focus_moved, || {
            true
        }));
        assert!(focus_moved.get());
        let after_stale_calls = Cell::new(0usize);
        run_attached_activate_step(
            true,
            &focus_moved,
            || {},
            || {},
            || {},
            || {},
            || after_stale_calls.set(after_stale_calls.get() + 1),
        );
        assert_eq!(after_stale_calls.get(), 1);
    }

    #[test]
    fn wm_size_bounds_cache_skips_unchanged_and_resets_on_detach() {
        let cached_bounds: Cell<Option<RECT>> = Cell::new(None);
        let rect_a = RECT {
            left: 0,
            top: 0,
            right: 1200,
            bottom: 800,
        };
        let rect_b = RECT {
            left: 0,
            top: 0,
            right: 1440,
            bottom: 900,
        };

        let mut applied: Vec<RECT> = Vec::new();

        // First WM_SIZE applies bounds and caches rect_a.
        assert!(apply_controller_bounds_if_changed(
            &cached_bounds,
            rect_a,
            |r| {
                applied.push(r);
                true
            }
        ));
        assert_eq!(applied, vec![rect_a]);

        // Identical rectangle skips SetBounds.
        assert!(!apply_controller_bounds_if_changed(
            &cached_bounds,
            rect_a,
            |r| {
                applied.push(r);
                true
            }
        ));
        assert_eq!(applied, vec![rect_a]);

        // Changed rectangle invokes SetBounds and updates cache to rect_b.
        assert!(apply_controller_bounds_if_changed(
            &cached_bounds,
            rect_b,
            |r| {
                applied.push(r);
                true
            }
        ));
        assert_eq!(applied, vec![rect_a, rect_b]);

        // Failed SetBounds does not overwrite cache so retry still runs.
        assert!(apply_controller_bounds_if_changed(
            &cached_bounds,
            rect_a,
            |_| false
        ));
        assert_eq!(cached_bounds.get(), Some(rect_b));

        // Controller detach resets the cache so the next WM_SIZE always applies bounds.
        clear_cached_controller_bounds(&cached_bounds);
        assert_eq!(cached_bounds.get(), None);
        assert!(apply_controller_bounds_if_changed(
            &cached_bounds,
            rect_b,
            |r| {
                applied.push(r);
                true
            }
        ));
        assert_eq!(applied, vec![rect_a, rect_b, rect_b]);
    }

    #[test]
    fn suspend_completion_skips_working_set_trim_while_detach_trim_keeps_it() {
        // Suspended completion records trace without calling trim_working_set_async.
        let mut traced = 0usize;
        let outcome = run_suspend_completion_step(3, 3, || traced += 1);
        assert_eq!(
            outcome,
            SuspendCompletionOutcome {
                traced_suspended: true,
                trimmed_working_set: false,
            }
        );
        assert_eq!(traced, 1);

        // Stale suspend generation is ignored without tracing or trimming.
        let stale = run_suspend_completion_step(4, 3, || traced += 1);
        assert_eq!(
            stale,
            SuspendCompletionOutcome {
                traced_suspended: false,
                trimmed_working_set: false,
            }
        );
        assert_eq!(traced, 1);

        // Direct call to suspend_webview_low_memory with no COM interfaces completes cleanly
        // without spawning a working-set trim thread.
        let gen = Arc::new(AtomicU64::new(7));
        suspend_webview_low_memory(None, None, std::time::Instant::now(), gen, 7);

        // TIMER_DETACH_TRIM still invokes trim_working_set_async in Detached mode only.
        let mut detach_trims = 0usize;
        assert!(run_detach_trim_step(true, || detach_trims += 1));
        assert_eq!(detach_trims, 1);
        assert!(!run_detach_trim_step(false, || detach_trims += 1));
        assert_eq!(detach_trims, 1);
    }

    #[test]
    fn async_controller_generation_guards_stale_detach_failure_and_double_attach() {
        let coord = PreloadCoordinator::new();

        // 1. Begin async attach (g1); double-attach is rejected while in progress.
        let g1 = coord.try_begin_attach(false).expect("first attach starts");
        assert!(coord.is_current_attach_generation(g1));
        assert!(coord.try_begin_attach(false).is_none());

        // 2. Detach/invalidate mid-flight rejects stale g1; stale WM_APP_CONTROLLER_READY
        //    clears attach_in_progress via finish_attach(g1, false).
        coord.invalidate();
        assert!(!coord.is_current_attach_generation(g1));
        coord.finish_attach(g1, false);

        // 3. Failed async controller creation resets state via finish_attach(g2, false).
        let g2 = coord
            .try_begin_attach(true)
            .expect("reattach after invalidate succeeds");
        assert_ne!(g1, g2);
        assert!(coord.is_current_attach_generation(g2));
        assert!(!coord.is_current_attach_generation(g1));
        coord.finish_attach(g2, false);
        assert!(!coord.is_current_attach_generation(g2));

        // 4. Subsequent attach can start cleanly after failure cleanup.
        let g3 = coord
            .try_begin_attach(true)
            .expect("attach after failure cleanup succeeds");
        assert!(coord.is_current_attach_generation(g3));
        coord.finish_attach(g3, true);
        assert!(!coord.is_current_attach_generation(g3));
    }

    #[test]
    fn stale_finish_attach_does_not_clear_newer_generation_guard() {
        let coord = PreloadCoordinator::new();

        // 1. Start generation G1, then invalidate (idle detach / shutdown) before G1 finishes.
        let g1 = coord.try_begin_attach(false).expect("attach G1 starts");
        assert!(coord.is_current_attach_generation(g1));
        coord.invalidate();
        assert!(!coord.is_current_attach_generation(g1));

        // 2. Rapid reactivation immediately starts G2 while G1 callback is still in flight.
        let g2 = coord
            .try_begin_attach(false)
            .expect("attach G2 starts immediately after invalidate");
        assert_ne!(g1, g2);
        assert!(!coord.is_current_attach_generation(g1));
        assert!(coord.is_current_attach_generation(g2));

        // 3. Late G1 completion calls finish_attach(G1, false); G2 must stay active and block G3.
        coord.finish_attach(g1, false);
        assert!(!coord.is_current_attach_generation(g1));
        assert!(
            coord.is_current_attach_generation(g2),
            "stale finish_attach(G1, false) must not clear active generation G2"
        );
        assert!(
            coord.try_begin_attach(true).is_none(),
            "concurrent third attach G3 must be blocked while G2 is in progress"
        );

        // 4. Even a stale finish_attach(G1, true) must not clear G2.
        coord.finish_attach(g1, true);
        assert!(coord.is_current_attach_generation(g2));
        assert!(coord.try_begin_attach(false).is_none());

        // 5. Finishing G2 clears the guard cleanly and allows the next attach.
        coord.finish_attach(g2, true);
        assert!(!coord.is_current_attach_generation(g2));
        let g3 = coord
            .try_begin_attach(false)
            .expect("attach G3 starts after G2 completes");
        assert!(coord.is_current_attach_generation(g3));
        coord.finish_attach(g3, true);
    }

    #[test]
    fn partial_com_event_tokens_requires_all_four_tokens_to_commit() {
        let mut partial = PartialComEventTokens::default();
        assert!(partial.into_complete().is_none());

        partial.web_resource_requested = Some(11);
        assert!(partial.into_complete().is_none());

        partial.navigation_starting = Some(22);
        assert!(partial.into_complete().is_none());

        partial.new_window_requested = Some(33);
        assert!(partial.into_complete().is_none());

        partial.web_message_received = Some(44);
        let complete = partial
            .into_complete()
            .expect("all four COM event tokens should commit");
        assert_eq!(complete.web_resource_requested, 11);
        assert_eq!(complete.navigation_starting, 22);
        assert_eq!(complete.new_window_requested, 33);
        assert_eq!(complete.web_message_received, 44);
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
            serde_json::from_str(r#"{"appearance":{"look":"paper","accent":"vermilion"}}"#)
                .unwrap();
        let paper_pal = BootMembranePalette::from_config_value(Some(&paper_cfg));
        assert!(!paper_pal.dark_title_bar);
        // Paper bg (#fbfbf9 -> BGR 0x00F9_FBFB) and neutral paper status bar (#ecece7 -> BGR 0x00E7_ECEC)
        assert_eq!(paper_pal.bg_editor, COLORREF(0x00F9_FBFB));
        assert_eq!(paper_pal.bg_statusbar, COLORREF(0x00E7_ECEC));

        // Custom accent must take precedence over stale legacy general.theme ("blue") and match
        // appearance.js customAccent('#889b7d', 'ink')['--bg-statusbar'] (#323630 -> BGR 0x0030_3632).
        let custom_cfg: serde_json::Value = serde_json::from_str(
            r##"{"appearance":{"look":"ink","accent":"custom","accentCustom":"#889b7d"},"general":{"theme":"blue"}}"##,
        )
        .unwrap();
        let custom_pal = BootMembranePalette::from_config_value(Some(&custom_cfg));
        assert!(custom_pal.dark_title_bar);
        assert_eq!(custom_pal.bg_statusbar, COLORREF(0x0030_3632));
        assert_eq!(custom_pal.fg_statusbar, COLORREF(0x00FF_FFFF));

        // Invalid custom accent falls back to legacy general.theme ("blue").
        let invalid_custom_cfg: serde_json::Value = serde_json::from_str(
            r#"{"appearance":{"look":"ink","accent":"custom","accentCustom":"not-a-color"},"general":{"theme":"blue"}}"#,
        )
        .unwrap();
        let invalid_custom_pal = BootMembranePalette::from_config_value(Some(&invalid_custom_cfg));
        assert_eq!(invalid_custom_pal.bg_statusbar, COLORREF(0x00C2_7400));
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
        let StartupBootMembrane {
            snapshot: boot_membrane,
            session_meta,
            ..
        } = read_boot_membrane_snapshot(&dir, startup_cfg.parsed_val.as_ref(), None);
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
        assert!(seed.defer_session);

        let script = build_preload_script_with_seed(&dir, Some(&seed));
        let parsed = parse_preload_json(&script);
        assert_eq!(parsed["config"].as_str(), Some(cfg_raw));
        assert_eq!(parsed["perf"]["startup"]["backgroundSyncDelayMs"], 50);
        assert!(
            parsed["session"].is_null(),
            "detached reattach preload must defer session loading to async getSession RPC"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn detached_reattach_reuses_cached_ext_flags_and_refreshes_async_when_disk_changes() {
        let dir = std::env::temp_dir().join(format!("syki_reattach_ext_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let cfg_raw = r#"{"appearance":{"look":"ink","accent":"olive"},"general":{"fontSize":14}}"#;
        std::fs::write(dir.join("config.json"), cfg_raw).unwrap();
        std::fs::write(
            dir.join("session.json"),
            r#"{"activeTabId":"t1","tabs":[{"id":"t1","title":"Note.md","content":"body"}]}"#,
        )
        .unwrap();

        let startup_cfg = read_startup_config_snapshot(&dir);
        let StartupBootMembrane {
            snapshot: boot_membrane,
            session_meta,
            ..
        } = read_boot_membrane_snapshot(&dir, startup_cfg.parsed_val.as_ref(), None);
        let mut init_cache =
            CachedReattachState::from_startup(&startup_cfg, boot_membrane, session_meta);
        let ext_roots = crate::ext_store::ExtRoots::new(None, dir.clone(), false);
        let init_flags = ext_roots.preload_ext_flags();
        assert_eq!(init_flags["hasUserCss"], false);
        assert_eq!(init_flags["hasPlugins"], false);
        init_cache.set_ext_cache(ext_roots, init_flags);

        // Add user.css and plugins/ on disk while detached.
        std::fs::write(dir.join("user.css"), b"body { color: teal; }").unwrap();
        std::fs::create_dir_all(dir.join("plugins")).unwrap();

        // Immediate detached wake reuses cached ext_flags without blocking on disk probes.
        let seed_before = init_cache.build_preload_seed(None);
        assert!(seed_before.defer_session);
        let script_before = build_preload_script_with_seed(&dir, Some(&seed_before));
        let json_before = script_before
            .lines()
            .next()
            .unwrap_or("")
            .strip_prefix("window.__sykiPreload = ")
            .and_then(|s| s.strip_suffix(';'))
            .expect("valid preload assignment");
        let parsed_before: serde_json::Value =
            serde_json::from_str(json_before).expect("valid json");
        assert_eq!(parsed_before["ext"]["hasUserCss"], false);
        assert_eq!(parsed_before["ext"]["hasPlugins"], false);
        assert!(parsed_before["session"].is_null());

        // Async refresh updates cached ext_flags off the wake path for subsequent wakes.
        let cache = Arc::new(Mutex::new(init_cache));
        let tray_resident = Arc::new(AtomicBool::new(true));
        let outcome = refresh_reattach_cache_if_stale(&dir, &cache, &tray_resident);
        assert!(outcome.config_changed.is_none());
        assert!(!outcome.boot_membrane_updated);

        let seed_after = cache.lock().unwrap().build_preload_seed(None);
        let script_after = build_preload_script_with_seed(&dir, Some(&seed_after));
        let json_after = script_after
            .lines()
            .next()
            .unwrap_or("")
            .strip_prefix("window.__sykiPreload = ")
            .and_then(|s| s.strip_suffix(';'))
            .expect("valid preload assignment");
        let parsed_after: serde_json::Value = serde_json::from_str(json_after).expect("valid json");
        assert_eq!(parsed_after["ext"]["hasUserCss"], true);
        assert_eq!(parsed_after["ext"]["hasPlugins"], true);
        assert!(parsed_after["session"].is_null());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reattach_cache_updates_on_save_and_async_refreshes_on_external_disk_edits() {
        let dir =
            std::env::temp_dir().join(format!("syki_reattach_refresh_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let cfg_v1 = r#"{"appearance":{"look":"ink","accent":"olive"},"general":{"trayResident":true,"fontSize":14}}"#;
        let sess_v1 =
            r#"{"activeTabId":"t1","tabs":[{"id":"t1","title":"Note1.md","content":"v1 body"}]}"#;
        std::fs::write(dir.join("config.json"), cfg_v1).unwrap();
        std::fs::write(dir.join("session.json"), sess_v1).unwrap();

        let startup_cfg = read_startup_config_snapshot(&dir);
        let StartupBootMembrane {
            snapshot: boot_membrane,
            session_meta,
            ..
        } = read_boot_membrane_snapshot(&dir, startup_cfg.parsed_val.as_ref(), None);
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
    fn post_wake_guard_runs_on_attached_visible_wake_and_cancels_on_hide_suspend_or_detach() {
        // Attached, visible window after wake -> run deferred post-wake COM work.
        assert!(should_run_post_wake(true, true, CanvasState::Attached));

        // User hid the window before WM_APP_POST_WAKE ran -> cancel.
        assert!(!should_run_post_wake(false, true, CanvasState::Attached));
        assert!(!should_run_post_wake(false, true, CanvasState::Suspended));

        // New suspend started before WM_APP_POST_WAKE ran -> cancel even if visible flag lags.
        assert!(!should_run_post_wake(true, true, CanvasState::Suspended));

        // WebView2 detached before WM_APP_POST_WAKE ran -> cancel.
        assert!(!should_run_post_wake(true, false, CanvasState::Attached));
        assert!(!should_run_post_wake(true, false, CanvasState::Detached));
        assert!(!should_run_post_wake(true, true, CanvasState::Detached));
    }

    #[test]
    fn foreground_fallback_skips_zorder_bounce_when_attach_thread_input_succeeds() {
        let steps: RefCell<Vec<&'static str>> = RefCell::new(Vec::new());
        let is_fg = Cell::new(false);
        let outcome = run_foreground_fallback_steps(
            || {
                steps.borrow_mut().push("check_fg");
                is_fg.get()
            },
            || {
                steps.borrow_mut().push("attach_input");
                true
            },
            || {
                steps.borrow_mut().push("activate_direct");
                is_fg.set(true);
            },
            || {
                steps.borrow_mut().push("zorder_bounce");
            },
            || {
                steps.borrow_mut().push("bring_to_top_and_activate");
            },
            || {
                steps.borrow_mut().push("detach_input");
            },
        );
        assert_eq!(
            outcome,
            ForegroundFallbackOutcome::ActivatedViaAttachedInput
        );
        assert_eq!(
            *steps.borrow(),
            vec![
                "check_fg",
                "attach_input",
                "activate_direct",
                "check_fg",
                "detach_input",
            ]
        );
    }

    #[test]
    fn foreground_fallback_already_foreground_is_noop() {
        let steps: RefCell<Vec<&'static str>> = RefCell::new(Vec::new());
        let outcome = run_foreground_fallback_steps(
            || {
                steps.borrow_mut().push("check_fg");
                true
            },
            || {
                steps.borrow_mut().push("attach_input");
                true
            },
            || steps.borrow_mut().push("activate_direct"),
            || steps.borrow_mut().push("zorder_bounce"),
            || steps.borrow_mut().push("bring_to_top_and_activate"),
            || steps.borrow_mut().push("detach_input"),
        );
        assert_eq!(outcome, ForegroundFallbackOutcome::AlreadyForeground);
        assert_eq!(*steps.borrow(), vec!["check_fg"]);
    }

    #[test]
    fn foreground_fallback_bounces_zorder_when_attach_fails_or_direct_activation_fails() {
        // Case 1: AttachThreadInput fails (e.g. UIPI isolation from elevated foreground window).
        let uipi_steps: RefCell<Vec<&'static str>> = RefCell::new(Vec::new());
        let uipi_outcome = run_foreground_fallback_steps(
            || {
                uipi_steps.borrow_mut().push("check_fg");
                false
            },
            || {
                uipi_steps.borrow_mut().push("attach_input");
                false
            },
            || uipi_steps.borrow_mut().push("activate_direct"),
            || uipi_steps.borrow_mut().push("zorder_bounce"),
            || uipi_steps.borrow_mut().push("bring_to_top_and_activate"),
            || uipi_steps.borrow_mut().push("detach_input"),
        );
        assert_eq!(
            uipi_outcome,
            ForegroundFallbackOutcome::ActivatedViaZOrderBounce
        );
        assert_eq!(
            *uipi_steps.borrow(),
            vec![
                "check_fg",
                "attach_input",
                "zorder_bounce",
                "bring_to_top_and_activate",
            ]
        );

        // Case 2: AttachThreadInput succeeds, direct activation still leaves GetForegroundWindow != hwnd.
        let stubborn_steps: RefCell<Vec<&'static str>> = RefCell::new(Vec::new());
        let stubborn_outcome = run_foreground_fallback_steps(
            || {
                stubborn_steps.borrow_mut().push("check_fg");
                false
            },
            || {
                stubborn_steps.borrow_mut().push("attach_input");
                true
            },
            || stubborn_steps.borrow_mut().push("activate_direct"),
            || stubborn_steps.borrow_mut().push("zorder_bounce"),
            || {
                stubborn_steps
                    .borrow_mut()
                    .push("bring_to_top_and_activate")
            },
            || stubborn_steps.borrow_mut().push("detach_input"),
        );
        assert_eq!(
            stubborn_outcome,
            ForegroundFallbackOutcome::ActivatedViaZOrderBounce
        );
        assert_eq!(
            *stubborn_steps.borrow(),
            vec![
                "check_fg",
                "attach_input",
                "activate_direct",
                "check_fg",
                "zorder_bounce",
                "bring_to_top_and_activate",
                "detach_input",
            ]
        );
    }

    #[test]
    fn ensure_attached_skips_resume_when_attached_and_resumes_once_when_suspended() {
        // 1. Already Attached -> zero resume calls; pending low-memory flag stays intact
        //    so a queued WM_APP_POST_WAKE can still restore NORMAL memory level once.
        let mut attached_canvas = CanvasHostState::new();
        let attached_mem_low = Cell::new(true);
        let attached_resumes = Cell::new(0usize);
        let attached_reattaches = Cell::new(0usize);
        let action = run_ensure_attached_step(
            true,
            &mut attached_canvas,
            &attached_mem_low,
            || attached_reattaches.set(attached_reattaches.get() + 1),
            || attached_resumes.set(attached_resumes.get() + 1),
        );
        assert_eq!(action, EnsureAttachedAction::AlreadyAttached);
        assert_eq!(attached_canvas.state(), CanvasState::Attached);
        assert_eq!(attached_resumes.get(), 0);
        assert_eq!(attached_reattaches.get(), 0);
        assert!(attached_mem_low.get());

        // 2. Suspended -> transitions to Attached, clears low-memory flag, and resumes once.
        let mut suspended_canvas = CanvasHostState::new();
        assert!(suspended_canvas.suspend());
        let suspended_mem_low = Cell::new(true);
        let suspended_resumes = Cell::new(0usize);
        let suspended_reattaches = Cell::new(0usize);
        let first_action = run_ensure_attached_step(
            true,
            &mut suspended_canvas,
            &suspended_mem_low,
            || suspended_reattaches.set(suspended_reattaches.get() + 1),
            || suspended_resumes.set(suspended_resumes.get() + 1),
        );
        assert_eq!(first_action, EnsureAttachedAction::ResumeFromSuspended);
        assert_eq!(suspended_canvas.state(), CanvasState::Attached);
        assert_eq!(suspended_resumes.get(), 1);
        assert_eq!(suspended_reattaches.get(), 0);
        assert!(!suspended_mem_low.get());

        // A second ensure_attached call while already Attached performs zero resume calls.
        let second_action = run_ensure_attached_step(
            true,
            &mut suspended_canvas,
            &suspended_mem_low,
            || suspended_reattaches.set(suspended_reattaches.get() + 1),
            || suspended_resumes.set(suspended_resumes.get() + 1),
        );
        assert_eq!(second_action, EnsureAttachedAction::AlreadyAttached);
        assert_eq!(suspended_resumes.get(), 1);
        assert_eq!(suspended_reattaches.get(), 0);

        // 3. Detached (has_webview == false) -> preserves reattach flow without resume_webview.
        let mut detached_canvas = CanvasHostState::new();
        assert!(detached_canvas.detach());
        let detached_mem_low = Cell::new(true);
        let detached_resumes = Cell::new(0usize);
        let detached_reattaches = Cell::new(0usize);
        let detach_action = run_ensure_attached_step(
            false,
            &mut detached_canvas,
            &detached_mem_low,
            || detached_reattaches.set(detached_reattaches.get() + 1),
            || detached_resumes.set(detached_resumes.get() + 1),
        );
        assert_eq!(detach_action, EnsureAttachedAction::Reattach);
        assert_eq!(detached_canvas.state(), CanvasState::Attached);
        assert_eq!(detached_reattaches.get(), 1);
        assert_eq!(detached_resumes.get(), 0);
        assert!(!detached_mem_low.get());
    }

    #[test]
    fn post_wake_skips_normal_memory_restore_when_already_normal() {
        // 1. Low-memory flag set -> restores NORMAL once and clears flag.
        let mem_low = Cell::new(true);
        let normal_calls = Cell::new(0usize);
        let restored_events = Cell::new(0usize);
        let ran = run_post_wake_step(
            true,
            true,
            CanvasState::Attached,
            &mem_low,
            true,
            || normal_calls.set(normal_calls.get() + 1),
            || restored_events.set(restored_events.get() + 1),
        );
        assert!(ran);
        assert_eq!(normal_calls.get(), 1);
        assert_eq!(restored_events.get(), 1);
        assert!(!mem_low.get());

        // 2. Subsequent WM_APP_POST_WAKE when memory is already normal -> skips COM call.
        let ran_again = run_post_wake_step(
            true,
            true,
            CanvasState::Attached,
            &mem_low,
            true,
            || normal_calls.set(normal_calls.get() + 1),
            || restored_events.set(restored_events.get() + 1),
        );
        assert!(ran_again);
        assert_eq!(normal_calls.get(), 1);
        assert_eq!(restored_events.get(), 2);

        // 3. Cancelled when hidden/suspended -> preserves low-memory flag without COM calls.
        let hidden_mem_low = Cell::new(true);
        let cancelled = run_post_wake_step(
            false,
            true,
            CanvasState::Suspended,
            &hidden_mem_low,
            true,
            || normal_calls.set(normal_calls.get() + 1),
            || restored_events.set(restored_events.get() + 1),
        );
        assert!(!cancelled);
        assert!(hidden_mem_low.get());
        assert_eq!(normal_calls.get(), 1);
        assert_eq!(restored_events.get(), 2);
    }

    #[test]
    fn suspended_wake_followed_by_ui_state_invokes_resume_and_normal_memory_once() {
        let mut canvas = CanvasHostState::new();
        assert!(canvas.suspend());
        let mem_low = Cell::new(true);
        let resume_calls = Cell::new(0usize);
        let normal_mem_calls = Cell::new(0usize);

        // Step 1: WM_APP_ACTIVATE wakes Suspended -> Attached and calls wv3.Resume() once.
        let prev = canvas.wake();
        assert!(should_resume_webview_on_activate(prev));
        resume_calls.set(resume_calls.get() + 1);

        // Step 2: Immediate syki-cli ui state triggers WM_APP_ENSURE_ATTACHED -> no-op.
        let ensure_action = run_ensure_attached_step(
            true,
            &mut canvas,
            &mem_low,
            || panic!("must not reattach"),
            || {
                normal_mem_calls.set(normal_mem_calls.get() + 1);
                resume_calls.set(resume_calls.get() + 1);
            },
        );
        assert_eq!(ensure_action, EnsureAttachedAction::AlreadyAttached);

        // Step 3: WM_APP_POST_WAKE restores NORMAL memory level once and clears flag.
        let ran_post_wake = run_post_wake_step(
            true,
            true,
            canvas.state(),
            &mem_low,
            true,
            || normal_mem_calls.set(normal_mem_calls.get() + 1),
            || {},
        );
        assert!(ran_post_wake);
        assert_eq!(resume_calls.get(), 1);
        assert_eq!(normal_mem_calls.get(), 1);
        assert!(!mem_low.get());

        // Step 4: Follow-up WM_APP_ACTIVATE while already Attached skips Resume and NORMAL memory.
        let prev_again = canvas.wake();
        assert!(!should_resume_webview_on_activate(prev_again));
        let _ = run_post_wake_step(
            true,
            true,
            canvas.state(),
            &mem_low,
            true,
            || normal_mem_calls.set(normal_mem_calls.get() + 1),
            || {},
        );
        assert_eq!(resume_calls.get(), 1);
        assert_eq!(normal_mem_calls.get(), 1);
    }

    #[test]
    fn env_ready_decision_handles_normal_early_close_duplicate_and_error() {
        assert_eq!(
            decide_env_ready_action(false, false, true),
            EnvReadyAction::AttachController
        );
        assert_eq!(
            decide_env_ready_action(false, false, false),
            EnvReadyAction::FailAndDestroy
        );
        assert_eq!(
            decide_env_ready_action(true, false, true),
            EnvReadyAction::Ignore
        );
        assert_eq!(
            decide_env_ready_action(true, false, false),
            EnvReadyAction::Ignore
        );
        assert_eq!(
            decide_env_ready_action(false, true, true),
            EnvReadyAction::Ignore
        );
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
        let StartupBootMembrane {
            snapshot: boot_membrane,
            session_meta,
            ..
        } = read_boot_membrane_snapshot(&dir, startup_cfg.parsed_val.as_ref(), None);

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

    #[test]
    fn detached_reentrant_attach_keeps_effective_visible_false_until_frontend_ready() {
        let coord = PreloadCoordinator::new();
        let g1 = coord
            .try_begin_attach(false)
            .expect("initial detached attach starts hidden");
        // Re-entrant detached WM_APP_ACTIVATE while attach is already in flight calls
        // try_begin_attach(false) -> None and must not upgrade visibility before frontend_ready.
        assert!(coord.try_begin_attach(false).is_none());
        assert!(!coord.effective_visible(g1));
    }

    static PERF_TRACE_ENV_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn perf_event_name_sanitizes_instance_id() {
        assert_eq!(
            perf_event_name("syki-bench-123", "app_ready"),
            r"Local\syki-perf-syki-bench-123-app_ready"
        );
        assert_eq!(
            perf_event_name("my/inst:01 ", "detached"),
            r"Local\syki-perf-my_inst_01-detached"
        );
        assert_eq!(
            perf_event_name("   ", "suspended"),
            r"Local\syki-perf-primary-suspended"
        );
    }

    /// RAII guard for perf trace environment tests.
    /// Field drop order ensures `PERF_EVENT_INSTANCE_ID` is cleared and both env vars are
    /// restored *before* `PERF_TRACE_ENV_LOCK` is released, even on panic.
    struct PerfTraceEnvGuard {
        _trace_env: crate::test_support::EnvVarGuard,
        _inst_env: crate::test_support::EnvVarGuard,
        _lock: std::sync::MutexGuard<'static, ()>,
    }

    impl PerfTraceEnvGuard {
        fn new() -> Self {
            let lock = PERF_TRACE_ENV_LOCK
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Ok(mut cached) = PERF_EVENT_INSTANCE_ID.lock() {
                *cached = None;
            }
            let trace_env = crate::test_support::EnvVarGuard::capture("SYKI_PERF_TRACE_FILE");
            let inst_env = crate::test_support::EnvVarGuard::capture("SYKI_INSTANCE_ID");
            Self {
                _trace_env: trace_env,
                _inst_env: inst_env,
                _lock: lock,
            }
        }
    }

    impl Drop for PerfTraceEnvGuard {
        fn drop(&mut self) {
            if let Ok(mut cached) = PERF_EVENT_INSTANCE_ID.lock() {
                *cached = None;
            }
        }
    }

    /// RAII wrapper around a Win32 manual-reset named event created for tests.
    struct NamedTestEvent {
        handle: windows::Win32::Foundation::HANDLE,
    }

    impl NamedTestEvent {
        fn create(ev_name: &str) -> Self {
            use windows::Win32::System::Threading::CreateEventW;
            let wide: Vec<u16> = ev_name.encode_utf16().chain(std::iter::once(0)).collect();
            let handle = unsafe { CreateEventW(None, true, false, PCWSTR(wide.as_ptr())) }
                .expect("create named test event");
            Self { handle }
        }

        fn wait_immediate(&self) -> windows::Win32::Foundation::WAIT_EVENT {
            use windows::Win32::System::Threading::WaitForSingleObject;
            unsafe { WaitForSingleObject(self.handle, 0) }
        }
    }

    impl Drop for NamedTestEvent {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.handle);
            }
        }
    }

    #[test]
    fn perf_event_signaling_stays_inactive_when_trace_env_unset() {
        use windows::Win32::Foundation::WAIT_TIMEOUT;

        let _env_guard = PerfTraceEnvGuard::new();

        let inst = format!("syki-test-unset-{}", std::process::id());
        let event = NamedTestEvent::create(&perf_event_name(&inst, "app_ready"));

        std::env::remove_var("SYKI_PERF_TRACE_FILE");
        std::env::set_var("SYKI_INSTANCE_ID", &inst);

        init_perf_event_instance(&inst);
        assert!(
            PERF_EVENT_INSTANCE_ID
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_none(),
            "init_perf_event_instance must stay inactive when SYKI_PERF_TRACE_FILE is unset"
        );
        assert!(!signal_perf_lifecycle_event("app_ready"));
        write_perf_trace_event("app_ready", 12.34);

        assert_eq!(
            event.wait_immediate(),
            WAIT_TIMEOUT,
            "named event must remain unsignaled when SYKI_PERF_TRACE_FILE is unset"
        );

        // Blank whitespace value must also keep signaling inactive.
        std::env::set_var("SYKI_PERF_TRACE_FILE", "   ");
        assert!(!signal_perf_lifecycle_event("app_ready"));
        assert_eq!(event.wait_immediate(), WAIT_TIMEOUT);
    }

    #[test]
    fn perf_event_signaling_fires_and_writes_trace_when_enabled() {
        use windows::Win32::Foundation::WAIT_OBJECT_0;

        let _env_guard = PerfTraceEnvGuard::new();

        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let trace_file = std::env::temp_dir().join(format!("syki-perf-sig-{nanos}.jsonl"));
        let inst = format!("syki-test-on-{nanos}");
        std::env::set_var("SYKI_PERF_TRACE_FILE", &trace_file);
        std::env::set_var("SYKI_INSTANCE_ID", &inst);
        init_perf_event_instance(&inst);

        for (phase, ms) in [("app_ready", 42.5), ("suspended", 3.25), ("detached", 8.75)] {
            let event = NamedTestEvent::create(&perf_event_name(&inst, phase));

            write_perf_trace_event(phase, ms);

            assert_eq!(
                event.wait_immediate(),
                WAIT_OBJECT_0,
                "phase `{phase}` should signal its Win32 named event"
            );
        }

        let body = std::fs::read_to_string(&trace_file).expect("trace file should be written");
        assert!(body.contains(r#"{"phase":"app_ready","ms":42.50}"#));
        assert!(body.contains(r#"{"phase":"suspended","ms":3.25}"#));
        assert!(body.contains(r#"{"phase":"detached","ms":8.75}"#));

        let _ = std::fs::remove_file(&trace_file);
    }

    #[test]
    fn reap_local_ai_sidecars_on_hide_preserves_leased_and_reaps_unleased_sidecars() {
        struct StopAllSidecarsOnDrop;
        impl Drop for StopAllSidecarsOnDrop {
            fn drop(&mut self) {
                crate::ghost::stop_ghost_server();
                crate::decision::stop_decision_server();
                crate::lite_sidecar::stop_lite_server();
            }
        }

        let _serial = crate::test_support::sidecar_test_serial_lock();
        crate::ghost::stop_ghost_server();
        crate::decision::stop_decision_server();
        crate::lite_sidecar::stop_lite_server();
        let _cleanup = StopAllSidecarsOnDrop;

        let ghost = crate::ghost::sidecar_for_test();
        let decision = crate::decision::sidecar_for_test();
        let lite = crate::lite_sidecar::lite_sidecar_for_test();
        let diagram = crate::lite_sidecar::diagram_sidecar_for_test();

        let ghost_lease = ghost
            .ensure_running_with(
                std::path::PathBuf::from("test-hide-reap-ghost.gguf"),
                |_, _| crate::test_support::spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("ghost startup should succeed");
        let decision_lease = decision
            .ensure_running_with(
                std::path::PathBuf::from("test-hide-reap-decision.gguf"),
                |_, _| crate::test_support::spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("decision startup should succeed");
        let lite_lease = lite
            .ensure_running_with(
                std::path::PathBuf::from("test-hide-reap-lite.gguf"),
                |_, _| crate::test_support::spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("lite startup should succeed");
        let diagram_lease = diagram
            .ensure_running_with(
                std::path::PathBuf::from("test-hide-reap-diagram.gguf"),
                |_, _| crate::test_support::spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("diagram startup should succeed");

        assert!(ghost.status().0);
        assert!(decision.status().0);
        assert!(lite.status().0);
        assert!(diagram.status().0);

        // Drop ghost and lite leases; keep decision and diagram leased.
        drop(ghost_lease);
        drop(lite_lease);
        reap_local_ai_sidecars_on_hide();
        assert_eq!(ghost.status(), (false, 0));
        assert_eq!(lite.status(), (false, 0));
        assert!(
            decision.status().0,
            "leased decision sidecar must remain running across tray hide"
        );
        assert!(
            diagram.status().0,
            "leased diagram sidecar must remain running across tray hide"
        );

        // Restart ghost and lite with active leases, then drop decision and diagram leases.
        let ghost_lease = ghost
            .ensure_running_with(
                std::path::PathBuf::from("test-hide-reap-ghost-2.gguf"),
                |_, _| crate::test_support::spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("ghost restart should succeed");
        let lite_lease = lite
            .ensure_running_with(
                std::path::PathBuf::from("test-hide-reap-lite-2.gguf"),
                |_, _| crate::test_support::spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("lite restart should succeed");
        drop(decision_lease);
        drop(diagram_lease);
        reap_local_ai_sidecars_on_hide();
        assert_eq!(decision.status(), (false, 0));
        assert_eq!(diagram.status(), (false, 0));
        assert!(
            ghost.status().0,
            "leased ghost sidecar must remain running across tray hide"
        );
        assert!(
            lite.status().0,
            "leased lite sidecar must remain running across tray hide"
        );

        // Drop remaining leases and reap again.
        drop(ghost_lease);
        drop(lite_lease);
        reap_local_ai_sidecars_on_hide();
        assert_eq!(ghost.status(), (false, 0));
        assert_eq!(lite.status(), (false, 0));
    }

    #[test]
    fn resolve_tray_menu_locale_defaults_to_ja_and_follows_config() {
        assert_eq!(resolve_tray_menu_locale(None), UiLocale::Ja);

        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-tray-locale-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();

        assert_eq!(resolve_tray_menu_locale(Some(dir.as_path())), UiLocale::Ja);

        std::fs::write(dir.join("config.json"), r#"{"general":{"language":"en"}}"#).unwrap();
        assert_eq!(resolve_tray_menu_locale(Some(dir.as_path())), UiLocale::En);

        std::fs::write(dir.join("config.json"), r#"{"general":{"language":"ja"}}"#).unwrap();
        assert_eq!(resolve_tray_menu_locale(Some(dir.as_path())), UiLocale::Ja);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn build_preload_script_with_seed_reuses_seeded_session_json_without_reading_disk() {
        let dir =
            std::env::temp_dir().join(format!("syki_preload_session_seed_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let cfg_raw = r#"{"general":{"restoreSession":true,"fontSize":14}}"#;
        let sess_raw = r#"{"activeTabId":"t1","tabs":[{"id":"t1","title":"Seeded.md","content":"seeded body"}]}"#;
        std::fs::write(dir.join("config.json"), cfg_raw).unwrap();
        std::fs::write(dir.join("session.json"), sess_raw).unwrap();

        let startup_cfg = read_startup_config_snapshot(&dir);
        let membrane = read_boot_membrane_snapshot(&dir, startup_cfg.parsed_val.as_ref(), None);
        assert_eq!(membrane.snapshot.title, "Seeded.md");
        assert_eq!(membrane.snapshot.content, "seeded body");
        assert_eq!(
            membrane.session_json,
            Some(Some(sess_raw.to_string())),
            "read_boot_membrane_snapshot must return validated raw session.json when restore_session is true"
        );

        // Delete session.json on disk to prove build_preload_script_with_seed reuses the seed
        // without touching session.json on disk.
        std::fs::remove_file(dir.join("session.json")).unwrap();
        let expected_session: serde_json::Value =
            serde_json::from_str(sess_raw).expect("valid session json");
        let seed = PreloadSeed {
            config_json: Some(startup_cfg.raw_json.clone()),
            session_json: membrane.session_json,
            perf_params: Some(None),
            ..PreloadSeed::default()
        };
        let script = build_preload_script_with_seed(&dir, Some(&seed));
        let first_line = script.lines().next().unwrap_or("");
        let json_str = first_line
            .strip_prefix("window.__sykiPreload = ")
            .and_then(|s| s.strip_suffix(';'))
            .expect("valid preload assignment");
        let parsed: serde_json::Value = serde_json::from_str(json_str).expect("valid json");
        assert_eq!(parsed["session"], expected_session);

        // Seeded as Some(None) must also avoid reading disk even if a new session.json is written.
        std::fs::write(dir.join("session.json"), sess_raw).unwrap();
        let none_seed = PreloadSeed {
            config_json: Some(startup_cfg.raw_json.clone()),
            session_json: Some(None),
            perf_params: Some(None),
            ..PreloadSeed::default()
        };
        let none_script = build_preload_script_with_seed(&dir, Some(&none_seed));
        let none_line = none_script.lines().next().unwrap_or("");
        let none_json_str = none_line
            .strip_prefix("window.__sykiPreload = ")
            .and_then(|s| s.strip_suffix(';'))
            .expect("valid preload assignment");
        let none_parsed: serde_json::Value =
            serde_json::from_str(none_json_str).expect("valid json");
        assert!(none_parsed["session"].is_null());

        // Omitting session_json (None, e.g. restore_session == false) falls back to disk.
        let fallback_seed = PreloadSeed {
            config_json: Some(startup_cfg.raw_json),
            session_json: None,
            perf_params: Some(None),
            ..PreloadSeed::default()
        };
        let fallback_script = build_preload_script_with_seed(&dir, Some(&fallback_seed));
        let fallback_line = fallback_script.lines().next().unwrap_or("");
        let fallback_json_str = fallback_line
            .strip_prefix("window.__sykiPreload = ")
            .and_then(|s| s.strip_suffix(';'))
            .expect("valid preload assignment");
        let fallback_parsed: serde_json::Value =
            serde_json::from_str(fallback_json_str).expect("valid json");
        assert_eq!(fallback_parsed["session"], expected_session);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_boot_membrane_snapshot_bounds_large_startup_file_preview_to_8192_bytes() {
        let dir =
            std::env::temp_dir().join(format!("syki_large_startup_preview_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");

        // Write a >3 MiB multibyte UTF-8 file to ensure preview stays bounded to 8,192 bytes
        // on a valid UTF-8 char boundary without reading the entire file.
        let big_file = dir.join("huge.md");
        let big_body = "あ".repeat(1_200_000);
        std::fs::write(&big_file, big_body.as_bytes()).unwrap();

        let membrane = read_boot_membrane_snapshot(&dir, None, Some(big_file.as_path()));
        assert_eq!(membrane.snapshot.title, "huge.md");
        assert!(
            membrane.snapshot.content.len() <= BOOT_MEMBRANE_MAX_PREVIEW_BYTES,
            "preview must be capped at BOOT_MEMBRANE_MAX_PREVIEW_BYTES"
        );
        assert_eq!(
            membrane.snapshot.content.len(),
            (BOOT_MEMBRANE_MAX_PREVIEW_BYTES / 3) * 3
        );
        assert!(membrane.snapshot.content.chars().all(|c| c == 'あ'));
        assert!(
            membrane.session_json.is_none(),
            "startup_file path must not claim session.json was read"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prepaint_preload_hooks_js_completes_immediately_while_lzma_decode_lock_is_held() {
        let (locked_tx, locked_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();

        let holder = std::thread::spawn(move || {
            let _guard = crate::assets::lock_lzma_decode_for_test();
            locked_tx.send(()).expect("signal lzma lock acquired");
            let _ = release_rx.recv();
        });

        locked_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("holder thread should acquire lzma_decode_lock");

        let (done_tx, done_rx) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            let uncached = load_prepaint_preload_hooks_js();
            let cached = prepaint_preload_hooks_js();
            done_tx
                .send((uncached, cached))
                .expect("send preload hooks");
        });

        let (uncached, cached) = done_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("prepaint_preload_hooks_js must not block on lzma_decode_lock");
        assert!(uncached.contains("initUserCss"));
        assert!(uncached.contains("__earlyKeys"));
        assert!(uncached.contains("syki_look"));
        assert_eq!(cached, uncached);

        let _ = release_tx.send(());
        worker.join().expect("worker thread should finish cleanly");
        holder.join().expect("holder thread should finish cleanly");
    }
}
