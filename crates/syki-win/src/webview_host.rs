//! Virtual-origin WebView2 host and single `PostWebMessageAsJson` dispatcher (#01).
//!
//! Serves `frontend/` strictly from in-memory `include_bytes!` assets under
//! `https://app.syki.local/` and routes dynamic endpoints such as
//! `/api/print/preview.pdf` through an optional `DynamicRouteHandler`.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};

use syki_core::rpc::{RpcEvent, RpcRequest, RpcResponse};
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

const DEFAULT_CLOSE_COMMIT_MS: u32 = 1500;
const MAX_CLOSE_COMMIT_MS: u32 = 1500;
const DEFAULT_HIDE_COMMIT_MS: u32 = 1500;
const MAX_HIDE_COMMIT_MS: u32 = 1500;
const DEFAULT_PRE_SUSPEND_TRIM_MS: u32 = 200;
const MAX_PRE_SUSPEND_TRIM_MS: u32 = 250;

/// Outcome of requesting a graceful two-phase window close.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CloseDecision {
    /// First close request with an attached WebView2: post `host:flushSession`
    /// with `{"close":true}` and arm `TIMER_CLOSE_COMMIT`.
    StartFlush,
    /// A close handshake is already in flight; ignore duplicate requests
    /// without restarting the fallback timer.
    AlreadyClosing,
    /// No WebView2 is attached; destroy the window immediately.
    DestroyNow,
}

/// Bounded, idempotent state machine for the two-phase close handshake.
struct CloseHandshake {
    closing: AtomicBool,
    completed: AtomicBool,
    timeout_ms: u32,
}

impl CloseHandshake {
    fn new(timeout_ms: u32) -> Self {
        Self {
            closing: AtomicBool::new(false),
            completed: AtomicBool::new(false),
            timeout_ms: timeout_ms.clamp(100, MAX_CLOSE_COMMIT_MS),
        }
    }

    fn begin(&self, has_webview: bool) -> CloseDecision {
        if self.closing.swap(true, Ordering::AcqRel) {
            return CloseDecision::AlreadyClosing;
        }
        if !has_webview {
            self.completed.store(true, Ordering::Release);
            return CloseDecision::DestroyNow;
        }
        CloseDecision::StartFlush
    }

    /// Marks the handshake complete and returns `true` only for the first
    /// completion (either frontend ack or fallback timer expiration).
    fn complete(&self) -> bool {
        if !self.closing.load(Ordering::Acquire) {
            return false;
        }
        !self.completed.swap(true, Ordering::AcqRel)
    }

    fn is_closing(&self) -> bool {
        self.closing.load(Ordering::Acquire)
    }

    fn timeout_ms(&self) -> u32 {
        self.timeout_ms
    }
}

fn is_close_ack_message(raw_json: &str) -> bool {
    if !raw_json.contains("__host_close_ack") {
        return false;
    }
    serde_json::from_str::<serde_json::Value>(raw_json)
        .ok()
        .and_then(|v| v.get("__host_close_ack").and_then(|flag| flag.as_bool()))
        .unwrap_or(false)
}

fn parse_hide_ack_token(raw_json: &str) -> Option<u64> {
    if !raw_json.contains("__host_hide_ack") {
        return None;
    }
    let v = serde_json::from_str::<serde_json::Value>(raw_json).ok()?;
    if v.get("__host_hide_ack").and_then(|flag| flag.as_bool()) != Some(true) {
        return None;
    }
    let token = v.get("token").and_then(|t| t.as_u64())?;
    if token == 0 {
        return None;
    }
    Some(token)
}

fn is_trim_ack_message(raw_json: &str) -> bool {
    if !raw_json.contains("__host_trim_ack") {
        return false;
    }
    serde_json::from_str::<serde_json::Value>(raw_json)
        .ok()
        .and_then(|v| v.get("__host_trim_ack").and_then(|flag| flag.as_bool()))
        .unwrap_or(false)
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

struct ResourceJob {
    id: u64,
    request: DynamicRouteRequest,
}

struct CompletedResource {
    id: u64,
    response: Option<ResourceResponse>,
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
    handler: Arc<DynamicRouteHandler>,
    completed_queue: Arc<Mutex<VecDeque<CompletedResource>>>,
    pump_scheduled: Arc<AtomicBool>,
    post_wake: Arc<dyn Fn() + Send + Sync>,
) -> mpsc::Sender<ResourceJob> {
    let (tx, rx) = mpsc::channel::<ResourceJob>();
    let shared_rx = Arc::new(Mutex::new(rx));
    for _ in 0..count {
        let rx = Arc::clone(&shared_rx);
        let handler = Arc::clone(&handler);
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
            let response = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                handler(&job.request)
            })) {
                Ok(resp) => resp,
                Err(_) => Some(ResourceResponse::simple(
                    500,
                    "text/plain; charset=utf-8",
                    b"Internal Server Error".to_vec(),
                )),
            };
            enqueue_completed_resource_and_schedule(
                &q,
                &sched,
                CompletedResource {
                    id: job.id,
                    response,
                },
                || wake(),
            );
        });
    }
    tx
}

/// Bounded worker pool for deferred WebView2 disk-backed resource I/O (`/api/image`, `/__ext/`).
/// Lazily spawns up to `RESOURCE_WORKERS` persistent threads on first deferred request.
struct ResourceWorkerPool {
    tx: Mutex<Option<mpsc::Sender<ResourceJob>>>,
    handler: Arc<DynamicRouteHandler>,
    completed_queue: Arc<Mutex<VecDeque<CompletedResource>>>,
    pump_scheduled: Arc<AtomicBool>,
    post_wake: Arc<dyn Fn() + Send + Sync>,
}

impl ResourceWorkerPool {
    fn new(
        handler: Arc<DynamicRouteHandler>,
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
                Arc::clone(&self.handler),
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

/// Extracts only the top-level `"method"` string from a raw JSON RPC message
/// without building a `serde_json::Value` tree for `"params"`.
fn extract_rpc_method(raw_json: &str) -> Option<String> {
    let bytes = raw_json.as_bytes();
    let mut i = 0;
    skip_json_ws(bytes, &mut i);
    if bytes.get(i) != Some(&b'{') {
        return None;
    }
    i += 1;
    loop {
        skip_json_ws(bytes, &mut i);
        if bytes.get(i) == Some(&b'}') {
            return None;
        }
        let (key_start, key_end, key_escaped) = scan_json_string(bytes, &mut i)?;
        let is_method = if key_escaped {
            serde_json::from_str::<String>(&raw_json[key_start - 1..key_end + 1])
                .ok()
                .as_deref()
                == Some("method")
        } else {
            &raw_json[key_start..key_end] == "method"
        };
        skip_json_ws(bytes, &mut i);
        if bytes.get(i) != Some(&b':') {
            return None;
        }
        i += 1;
        skip_json_ws(bytes, &mut i);
        if is_method {
            let (val_start, val_end, val_escaped) = scan_json_string(bytes, &mut i)?;
            return if val_escaped {
                serde_json::from_str::<String>(&raw_json[val_start - 1..val_end + 1]).ok()
            } else {
                Some(raw_json[val_start..val_end].to_string())
            };
        }
        if !skip_json_value(bytes, &mut i) {
            return None;
        }
        skip_json_ws(bytes, &mut i);
        match bytes.get(i) {
            Some(b',') => {
                i += 1;
            }
            Some(b'}') => return None,
            _ => return None,
        }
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
            let raw_json = {
                let guard = rx.lock().unwrap_or_else(|e| e.into_inner());
                match guard.recv() {
                    Ok(msg) => msg,
                    Err(_) => break,
                }
            };
            let reply_json = match serde_json::from_str::<RpcRequest>(&raw_json) {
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

    /// Peeks the top-level `"method"` field without allocating a `serde_json::Value` tree
    /// and routes the raw JSON string to the fast, session, io, search, or blocking lane
    /// for full parsing and execution on a worker thread.
    /// Malformed JSON or requests missing `"method"` enqueue the exact `invalid rpc request:` error envelope.
    fn submit_raw(&self, raw_json: impl Into<String>) {
        let raw_json = raw_json.into();
        if let Some(method) = extract_rpc_method(&raw_json) {
            let lane = (self.lane_classifier)(method.as_str());
            self.send_to_lane(lane, raw_json);
            return;
        }
        match serde_json::from_str::<RpcRequest>(&raw_json) {
            Ok(req) => {
                let lane = (self.lane_classifier)(req.method.as_str());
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
        }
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
            perf_params: Some(perf_params),
        }
    }
}

#[derive(Debug, Default)]
struct ReattachRefreshOutcome {
    config_changed: Option<serde_json::Value>,
    boot_membrane_updated: bool,
}

/// Checks `config.json` and `session.json` file metadata off the UI thread and refreshes
/// cached reattach state only when an external disk modification occurred while detached.
fn refresh_reattach_cache_if_stale(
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

fn read_boot_membrane_snapshot(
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
    perf_params: Option<Option<serde_json::Value>>,
}

fn prepaint_preload_hooks_js() -> &'static str {
    static HOOKS: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    HOOKS.get_or_init(|| {
        crate::assets::decode_coordinated_utf8_assets(&["/__boot_head.js", "/js/boot_look.js"])
    })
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
    let session_val = syki_core::storage::SessionStore::new(data_dir.join("session.json"))
        .load_valid_raw()
        .ok()
        .flatten();
    let ext_flags = crate::ext_store::ExtRoots::new(
        crate::ext_store::portable_dir_from_exe(),
        data_dir.to_path_buf(),
        crate::ext_store::safe_mode_from_args(),
    )
    .preload_ext_flags();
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

fn is_worker_csp_script(route: &str, mime: &str) -> bool {
    if route == "js/plugin_worker.js" || route == "js/plugin_rpc_codec.js" {
        return true;
    }
    if route.starts_with("__ext/") {
        let media_type = mime.split(';').next().unwrap_or("").trim();
        return media_type.eq_ignore_ascii_case("application/javascript")
            || media_type.eq_ignore_ascii_case("text/javascript")
            || route.ends_with(".js")
            || route.ends_with(".mjs");
    }
    false
}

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
            "Content-Type: {mime}\r\nCache-Control: {cache_hdr}\r\nContent-Security-Policy: default-src 'none'; sandbox\r\nX-Content-Type-Options: nosniff"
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
                "Content-Type: {mime}\r\nCache-Control: {cache_hdr}\r\nContent-Security-Policy: default-src 'none'; sandbox\r\nX-Content-Type-Options: nosniff"
            )
        } else if is_worker_csp_script(route, mime) {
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
            if should_run_suspend_completion(gen_cb.load(Ordering::Acquire), expected_gen) {
                trim_working_set_async();
                write_perf_trace_event("suspended", t0.elapsed().as_secs_f64() * 1000.0);
            }
            Ok(())
        }));
        if unsafe { wv3.TrySuspend(&handler) }.is_err()
            && should_run_suspend_completion(
                suspend_generation.load(Ordering::Acquire),
                expected_gen,
            )
        {
            trim_working_set_async();
            write_perf_trace_event("suspended", t0.elapsed().as_secs_f64() * 1000.0);
        }
    } else if should_run_suspend_completion(
        suspend_generation.load(Ordering::Acquire),
        expected_gen,
    ) {
        trim_working_set_async();
        write_perf_trace_event("suspended", t0.elapsed().as_secs_f64() * 1000.0);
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
        CloseDecision::DestroyNow => {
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

fn run_attached_activate_step(
    frontend_ready: bool,
    on_upgrade_visible: impl FnOnce(),
    on_resume_webview: impl FnOnce(),
    on_show_controller: impl FnOnce(),
    on_bring_foreground: impl FnOnce(),
    on_move_focus: impl FnOnce(),
) -> bool {
    if frontend_ready {
        on_upgrade_visible();
    }
    on_resume_webview();
    if frontend_ready {
        on_show_controller();
    }
    on_bring_foreground();
    if frontend_ready {
        on_move_focus();
    }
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

    let resource_pool: Option<Arc<ResourceWorkerPool>> =
        state.dynamic_handler.as_ref().map(|dyn_handler| {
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
                    Arc::clone(dyn_handler),
                    Arc::clone(&state.completed_resources),
                    Arc::clone(&state.resource_pump_scheduled),
                    post_wake,
                ));
                *slot = Some(Arc::clone(&pool));
                pool
            }
        });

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
                    if is_deferred_resource_route(rel) {
                        if let Some(ref pool) = res_pool_for_res {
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
                            pool.submit(ResourceJob {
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
                }

                let (resp, arc_body): (ResourceResponse, Option<Arc<Vec<u8>>>) =
                    if !is_allowed_virtual_uri(&uri) {
                        (
                            ResourceResponse::simple(
                                403,
                                "text/plain; charset=utf-8",
                                b"Forbidden".to_vec(),
                            ),
                            None,
                        )
                    } else {
                        let rel = &uri[VIRTUAL_ORIGIN.len() - 1..];
                        let dyn_req = DynamicRouteRequest::get(rel);
                        if let Some(hit) = dyn_for_res.as_deref().and_then(|h| h(&dyn_req)) {
                            (hit, None)
                        } else if let Some(a) = crate::assets::resolve_static_asset(rel) {
                            (
                                ResourceResponse::simple(200, a.mime, Vec::new()),
                                Some(crate::assets::decode_asset_arc(a)),
                            )
                        } else {
                            (
                                ResourceResponse::simple(
                                    404,
                                    "text/plain; charset=utf-8",
                                    b"Not Found".to_vec(),
                                ),
                                None,
                            )
                        }
                    };

                let stream: Option<IStream> = if let Some(ref arc) = arc_body {
                    SHCreateMemStream(Some(arc.as_slice()))
                } else if resp.body.is_empty() {
                    None
                } else {
                    SHCreateMemStream(Some(&resp.body))
                };
                if rel_path.is_empty() || rel_path == "index.html" {
                    write_perf_trace_event(
                        "html_req",
                        startup_t0_for_res.elapsed().as_secs_f64() * 1000.0,
                    );
                } else if rel_path == "__boot_bundle.js" {
                    write_perf_trace_event(
                        "js_req",
                        startup_t0_for_res.elapsed().as_secs_f64() * 1000.0,
                    );
                }
                let effective_len = resp
                    .content_length
                    .or_else(|| arc_body.as_ref().map(|b| b.len() as u64));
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
                    if is_close_ack_message(&raw_json) {
                        let _ = PostMessageW(
                            Some(HWND(hwnd_raw_for_msg as *mut _)),
                            WM_APP_CLOSE_ACK,
                            WPARAM(0),
                            LPARAM(0),
                        );
                        return Ok(());
                    }
                    if let Some(token) = parse_hide_ack_token(&raw_json) {
                        let _ = PostMessageW(
                            Some(HWND(hwnd_raw_for_msg as *mut _)),
                            WM_APP_HIDE_ACK,
                            WPARAM(token as usize),
                            LPARAM(0),
                        );
                        return Ok(());
                    }
                    if is_trim_ack_message(&raw_json) {
                        let _ = PostMessageW(
                            Some(HWND(hwnd_raw_for_msg as *mut _)),
                            WM_APP_TRIM_ACK,
                            WPARAM(0),
                            LPARAM(0),
                        );
                        return Ok(());
                    }
                    if raw_json.contains("\"__perf_trace\"") {
                        for phase in ["js_exec_start", "init_app_start", "app_ready"] {
                            if raw_json.contains(phase) {
                                if phase == "app_ready" {
                                    crate::assets::clear_asset_cache();
                                    frontend_ready_for_msg.set_ready(true);
                                    flush_early_startup_and_reveal(HWND(
                                        hwnd_raw_for_msg as *mut _,
                                    ));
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
                        }
                    }
                    if raw_json.contains("\"uiReady\"") {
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
                    }
                    if raw_json.contains("\"resolveDroppedFilePaths\"") {
                        let paths = extract_additional_file_paths(&args);
                        if let Some(rewritten) = inject_resolved_dropped_paths(&raw_json, &paths) {
                            rpc_pool.submit_raw(rewritten);
                            return Ok(());
                        }
                    }
                    rpc_pool.submit_raw(raw_json);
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
                if state.frontend_ready.is_ready() {
                    if let Some(ctrl) = state.controller.borrow().as_ref() {
                        let _ =
                            unsafe { ctrl.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC) };
                    }
                }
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
                if let Some(ctrl) = state.controller.borrow().as_ref() {
                    let bounds = client_rect_of(hwnd);
                    let _ = unsafe { ctrl.SetBounds(bounds) };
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
                                let stream: Option<IStream> = if resp.body.is_empty() {
                                    None
                                } else {
                                    unsafe { SHCreateMemStream(Some(&resp.body)) }
                                };
                                let headers = build_response_headers_with_meta(
                                    resp.status,
                                    resp.mime,
                                    &pending.rel_path,
                                    resp.etag.as_deref(),
                                    resp.last_modified.as_deref(),
                                    resp.content_length,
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
                match show_tray_menu(hwnd) {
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
    let (boot_membrane_init, startup_session_meta) = read_boot_membrane_snapshot(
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
        hotkey_main: Arc::clone(&hotkey_main),
        hotkey_qc: Arc::clone(&hotkey_qc),
        tray_resident: Arc::clone(&tray_resident),
        data_dir,
        perf_params: perf_params.clone(),
        idle_detach_ms,
        detach_commit_ms,
        close_handshake: CloseHandshake::new(close_commit_ms),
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
        let preload_seed = PreloadSeed {
            config_json: Some(startup_config_raw),
            perf_params: Some(perf_params),
        };
        let preload_t0 = startup_t0;
        let (ptx, prx) = mpsc::channel();
        std::thread::spawn(move || {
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
#[path = "webview_host_tests/mod.rs"]
mod tests;
