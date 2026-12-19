#[allow(unused_imports)]
use super::*;

pub(super) const TIMER_IDLE_DETACH: usize = 1;
pub(super) const TIMER_DETACH_COMMIT: usize = 2;
pub(super) const TIMER_PREWARM_QUICK_CAPTURE: usize = 3;
pub(super) const PREWARM_QUICK_CAPTURE_DELAY_MS: u32 = 800;
pub(super) const TIMER_CLOSE_COMMIT: usize = 4;
pub(super) const TIMER_DETACH_TRIM: usize = 5;
pub(super) const DETACH_TRIM_DELAY_MS: u32 = 250;

/// Callback invoked when `TIMER_DETACH_COMMIT` tears down WebView2 to evict in-process caches.
pub type DetachCallback = Arc<dyn Fn() + Send + Sync>;

pub(super) const DEFAULT_CLOSE_COMMIT_MS: u32 = 1500;
pub(super) const MAX_CLOSE_COMMIT_MS: u32 = 1500;

/// Outcome of requesting a graceful two-phase window close.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum CloseDecision {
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
pub(super) struct CloseHandshake {
    pub(super) closing: AtomicBool,
    pub(super) completed: AtomicBool,
    pub(super) timeout_ms: u32,
}

impl CloseHandshake {
    pub(super) fn new(timeout_ms: u32) -> Self {
        Self {
            closing: AtomicBool::new(false),
            completed: AtomicBool::new(false),
            timeout_ms: timeout_ms.clamp(100, MAX_CLOSE_COMMIT_MS),
        }
    }

    pub(super) fn begin(&self, has_webview: bool) -> CloseDecision {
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
    pub(super) fn complete(&self) -> bool {
        if !self.closing.load(Ordering::Acquire) {
            return false;
        }
        !self.completed.swap(true, Ordering::AcqRel)
    }

    pub(super) fn is_closing(&self) -> bool {
        self.closing.load(Ordering::Acquire)
    }

    pub(super) fn timeout_ms(&self) -> u32 {
        self.timeout_ms
    }
}

pub(super) fn is_close_ack_message(raw_json: &str) -> bool {
    if !raw_json.contains("__host_close_ack") {
        return false;
    }
    serde_json::from_str::<serde_json::Value>(raw_json)
        .ok()
        .and_then(|v| v.get("__host_close_ack").and_then(|flag| flag.as_bool()))
        .unwrap_or(false)
}

pub(super) struct DevToolsRequest {
    pub(super) method: String,
    pub(super) params_json: String,
    pub(super) reply_tx: mpsc::Sender<Result<String, String>>,
}

pub(super) const WIN_CMD_MINIMIZE: usize = 1;
pub(super) const WIN_CMD_TOGGLE_MAX: usize = 2;
pub(super) const WIN_CMD_HIDE: usize = 3;
pub(super) const WIN_CMD_FORCE_QUIT: usize = 4;
pub(super) const WIN_CMD_QUICK_CAPTURE: usize = 5;

/// Grants foreground activation permission to the already-running instance
/// before forwarding an IPC request from a secondary launched process.
pub fn allow_set_foreground_any() {
    unsafe {
        let _ = AllowSetForegroundWindow(ASFW_ANY);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ForegroundFallbackOutcome {
    AlreadyForeground,
    ActivatedViaAttachedInput,
    ActivatedViaZOrderBounce,
}

pub(super) fn run_foreground_fallback_steps(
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
pub(super) fn bring_window_to_foreground(hwnd: HWND) {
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

pub(super) fn should_rearm_idle_detach_on_ensure_attached(
    window_visible: bool,
    idle_detach_ms: u32,
) -> bool {
    !window_visible && idle_detach_ms > 0
}

pub(super) fn should_run_post_wake(
    window_visible: bool,
    has_webview: bool,
    canvas_state: CanvasState,
) -> bool {
    window_visible && has_webview && canvas_state == CanvasState::Attached
}

pub(super) fn should_resume_webview_on_activate(prev_canvas: CanvasState) -> bool {
    prev_canvas == CanvasState::Suspended
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum EnsureAttachedAction {
    Reattach,
    ResumeFromSuspended,
    AlreadyAttached,
}

pub(super) fn run_ensure_attached_step(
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

pub(super) fn run_post_wake_step(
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
pub(super) fn client_rect_of(hwnd: HWND) -> RECT {
    let mut rect = RECT::default();
    unsafe {
        let _ = GetClientRect(hwnd, &mut rect);
    }
    rect
}

pub(super) fn set_webview_memory_low(wv19: Option<&ICoreWebView2_19>, low: bool) {
    if let Some(wv19) = wv19 {
        let level = if low {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
        } else {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
        };
        let _ = unsafe { wv19.SetMemoryUsageTargetLevel(level) };
    }
}

pub(super) fn resume_webview(wv3: Option<&ICoreWebView2_3>, wv19: Option<&ICoreWebView2_19>) {
    set_webview_memory_low(wv19, false);
    if let Some(wv3) = wv3 {
        let _ = unsafe { wv3.Resume() };
    }
}

pub(super) fn suspend_webview_low_memory(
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

pub(super) fn create_detach_guard(task_guard: &ActiveTaskGuard) -> DetachGuard {
    let g = task_guard.clone();
    Arc::new(move || g.is_active())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum IdleDetachDecision {
    RescheduleIdle,
    FlushAndArmCommit,
    NoOp,
}

pub(super) fn run_idle_detach_step(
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
pub(super) enum DetachCommitDecision {
    AbortedBusy,
    Committed,
}

pub(super) fn run_detach_commit_step(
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

pub(super) fn invoke_detach_callback(slot: &Mutex<Option<DetachCallback>>) {
    let cb = slot.lock().ok().and_then(|guard| guard.clone());
    if let Some(cb) = cb {
        cb();
    }
}

pub(super) fn run_detach_trim_step(is_detached: bool, on_trim_async: impl FnOnce()) -> bool {
    if is_detached {
        on_trim_async();
        true
    } else {
        false
    }
}

pub(super) fn reap_local_ai_sidecars_on_hide() {
    crate::ghost::reap_ghost_server_if_idle_async();
    crate::decision::reap_decision_server_if_idle_async();
    crate::lite_sidecar::reap_lite_server_if_idle_async();
}

pub(super) fn hide_and_suspend_window(hwnd: HWND, state: Option<&WindowState>) {
    let t0 = std::time::Instant::now();
    let _ = unsafe { ShowWindow(hwnd, SW_HIDE) };
    reap_local_ai_sidecars_on_hide();
    if let Some(state) = state {
        state.preload.set_visible(false);
        state.early_input.borrow_mut().clear();
        state.canvas.borrow_mut().suspend();
        if let Some(ctrl) = state.controller.borrow().as_ref() {
            let _ = unsafe { ctrl.SetIsVisible(false) };
        }
        if state.webview.borrow().is_some() {
            let wv3 = state.webview_3.borrow().clone();
            let wv19 = state.webview_19.borrow().clone();
            state.webview_memory_low.set(true);
            suspend_webview_low_memory(wv3.as_ref(), wv19.as_ref(), t0);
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
    write_perf_trace_event("hide_and_suspend", t0.elapsed().as_secs_f64() * 1000.0);
}

pub(super) fn complete_graceful_close(hwnd: HWND, state: Option<&WindowState>) {
    if let Some(st) = state {
        if !st.close_handshake.complete() {
            return;
        }
    }
    unsafe {
        let _ = KillTimer(Some(hwnd), TIMER_CLOSE_COMMIT);
        let _ = KillTimer(Some(hwnd), TIMER_IDLE_DETACH);
        let _ = KillTimer(Some(hwnd), TIMER_DETACH_COMMIT);
        let _ = DestroyWindow(hwnd);
    }
}

pub(super) fn begin_graceful_close(hwnd: HWND, state: Option<&WindowState>) {
    let Some(st) = state else {
        unsafe {
            let _ = DestroyWindow(hwnd);
        }
        return;
    };

    let wv_opt = st.webview.borrow().clone();
    match st.close_handshake.begin(wv_opt.is_some()) {
        CloseDecision::AlreadyClosing => {}
        CloseDecision::DestroyNow => unsafe {
            let _ = KillTimer(Some(hwnd), TIMER_IDLE_DETACH);
            let _ = KillTimer(Some(hwnd), TIMER_DETACH_COMMIT);
            let _ = KillTimer(Some(hwnd), TIMER_CLOSE_COMMIT);
            let _ = DestroyWindow(hwnd);
        },
        CloseDecision::StartFlush => {
            unsafe {
                let _ = KillTimer(Some(hwnd), TIMER_IDLE_DETACH);
                let _ = KillTimer(Some(hwnd), TIMER_DETACH_COMMIT);
            }
            let Some(wv) = wv_opt else {
                complete_graceful_close(hwnd, Some(st));
                return;
            };
            let flush_w =
                CoTaskMemPWSTR::from(r#"{"topic":"host:flushSession","payload":{"close":true}}"#);
            if unsafe { wv.PostWebMessageAsJson(*flush_w.as_ref().as_pcwstr()) }.is_err() {
                complete_graceful_close(hwnd, Some(st));
                return;
            }
            unsafe {
                let _ = SetTimer(
                    Some(hwnd),
                    TIMER_CLOSE_COMMIT,
                    st.close_handshake.timeout_ms(),
                    None,
                );
            }
        }
    }
}

pub(super) fn should_focus_webview_on_navigate(visible: bool, frontend_ready: bool) -> bool {
    visible && frontend_ready
}

pub(super) fn run_attached_activate_step(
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

pub(super) fn cancel_detach_timers(hwnd: HWND) {
    unsafe {
        let _ = KillTimer(Some(hwnd), TIMER_IDLE_DETACH);
        let _ = KillTimer(Some(hwnd), TIMER_DETACH_COMMIT);
        let _ = KillTimer(Some(hwnd), TIMER_DETACH_TRIM);
    }
}

pub(super) extern "system" fn host_wnd_proc(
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
                    clear_pump_scheduled_while_detached(
                        &state.event_queue,
                        &state.event_pump_scheduled,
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
                            suspend_webview_low_memory(
                                wv3_opt.as_ref(),
                                wv19_opt.as_ref(),
                                suspend_t0,
                            );
                        },
                        || unsafe {
                            let _ =
                                SetTimer(Some(hwnd), TIMER_IDLE_DETACH, state.idle_detach_ms, None);
                        },
                        || {
                            let detach_t0 = std::time::Instant::now();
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
                    hide_and_suspend_window(hwnd, state);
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
        WM_CLOSE => {
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WindowState;
            let state_opt = if !ptr.is_null() {
                Some(unsafe { &*ptr })
            } else {
                None
            };
            if let Some(state) = state_opt {
                if state.tray_resident.load(Ordering::Acquire) {
                    if let Some(wv) = state.webview.borrow().as_ref() {
                        let flush_w =
                            CoTaskMemPWSTR::from(r#"{"topic":"host:flushSession","payload":{}}"#);
                        let _ = unsafe { wv.PostWebMessageAsJson(*flush_w.as_ref().as_pcwstr()) };
                    }
                    hide_and_suspend_window(hwnd, Some(state));
                    return LRESULT(0);
                }
            }
            begin_graceful_close(hwnd, state_opt);
            LRESULT(0)
        }
        WM_DESTROY => {
            unsafe {
                let _ = KillTimer(Some(hwnd), TIMER_PREWARM_QUICK_CAPTURE);
            }
            remove_tray_icon(hwnd);
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *mut WindowState;
            if !ptr.is_null() {
                unsafe {
                    let state = &*ptr;
                    state.preload.invalidate();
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
