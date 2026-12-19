//! Virtual-origin WebView2 host and single `PostWebMessageAsJson` dispatcher (#01).
//!
//! Serves `frontend/` strictly from in-memory `include_bytes!` assets under
//! `https://app.syki.local/` and routes dynamic endpoints such as
//! `/api/print/preview.pdf` through an optional `DynamicRouteHandler`.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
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

mod gdi_paint;
mod preload;
mod resource_router;
mod window_proc;
mod worker_pool;

#[cfg(test)]
mod tests;

pub(crate) use self::gdi_paint::BOOT_MEMBRANE_MAX_PREVIEW_BYTES;
use self::gdi_paint::*;
use self::preload::*;
use self::resource_router::*;
pub use self::resource_router::{
    is_allowed_virtual_uri, is_deferred_resource_route, DynamicRouteHandler, DynamicRouteRequest,
    VIRTUAL_ORIGIN,
};
pub use self::window_proc::allow_set_foreground_any;
use self::window_proc::*;
pub use self::worker_pool::RpcLaneClassifier;
use self::worker_pool::*;

pub type DetachCallback = Arc<dyn Fn() + Send + Sync>;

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

pub struct WebViewHostConfig {
    pub virtual_origin: &'static str,
    pub user_data_dir: PathBuf,
    pub title: String,
    pub debug: bool,
    pub startup_file: Option<PathBuf>,
}

pub type DetachGuard = Arc<dyn Fn() -> bool + Send + Sync>;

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

const DEFAULT_BROWSER_ARGS: &str =
    "--disable-background-networking --disable-component-update --no-pings";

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
) {
    set_webview_memory_low(wv19, true);
    if let Some(wv3) = wv3 {
        let handler = TrySuspendCompletedHandler::create(Box::new(move |_hr, _is_suspended| {
            trim_working_set_async();
            write_perf_trace_event("suspended", t0.elapsed().as_secs_f64() * 1000.0);
            Ok(())
        }));
        if unsafe { wv3.TrySuspend(&handler) }.is_err() {
            trim_working_set_async();
            write_perf_trace_event("suspended", t0.elapsed().as_secs_f64() * 1000.0);
        }
    } else {
        trim_working_set_async();
        write_perf_trace_event("suspended", t0.elapsed().as_secs_f64() * 1000.0);
    }
}

fn create_detach_guard(task_guard: &ActiveTaskGuard) -> DetachGuard {
    let g = task_guard.clone();
    Arc::new(move || g.is_active())
}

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
        let sender: EventSender = Arc::new(move |ev: RpcEvent| {
            if let Ok(json) = serde_json::to_string(&ev) {
                enqueue_event_and_schedule(&q_for_sender, &scheduled_for_sender, json, || unsafe {
                    let _ = PostMessageW(
                        Some(HWND(hwnd_raw as *mut _)),
                        WM_APP_PUSH_EVENT,
                        WPARAM(0),
                        LPARAM(0),
                    );
                });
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
