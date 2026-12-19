#[allow(unused_imports)]
use super::*;

#[derive(Debug, Clone, Copy)]
pub(super) struct ComEventTokens {
    pub(super) web_resource_requested: i64,
    pub(super) navigation_starting: i64,
    pub(super) new_window_requested: i64,
    pub(super) web_message_received: i64,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(super) struct PartialComEventTokens {
    pub(super) web_resource_requested: Option<i64>,
    pub(super) navigation_starting: Option<i64>,
    pub(super) new_window_requested: Option<i64>,
    pub(super) web_message_received: Option<i64>,
}

impl PartialComEventTokens {
    pub(super) fn into_complete(self) -> Option<ComEventTokens> {
        Some(ComEventTokens {
            web_resource_requested: self.web_resource_requested?,
            navigation_starting: self.navigation_starting?,
            new_window_requested: self.new_window_requested?,
            web_message_received: self.web_message_received?,
        })
    }
}

pub(super) fn close_webview_controller(controller: ICoreWebView2Controller) {
    let _ = unsafe { controller.Close() };
}

pub(super) fn close_controller_result(res: Result<ICoreWebView2Controller, windows::core::Error>) {
    if let Ok(controller) = res {
        close_webview_controller(controller);
    }
}

pub(super) fn remove_partial_com_event_tokens(
    webview: &ICoreWebView2,
    tokens: PartialComEventTokens,
) {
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

pub(super) struct AttachRollbackGuard<'a> {
    pub(super) state: &'a WindowState,
    pub(super) controller: Option<ICoreWebView2Controller>,
    pub(super) webview: Option<ICoreWebView2>,
    pub(super) tokens: PartialComEventTokens,
    pub(super) committed: bool,
}

impl<'a> AttachRollbackGuard<'a> {
    pub(super) fn new(state: &'a WindowState, controller: ICoreWebView2Controller) -> Self {
        Self {
            state,
            controller: Some(controller),
            webview: None,
            tokens: PartialComEventTokens::default(),
            committed: false,
        }
    }

    pub(super) fn controller(&self) -> &ICoreWebView2Controller {
        self.controller
            .as_ref()
            .expect("AttachRollbackGuard controller missing before commit")
    }

    pub(super) fn set_webview(&mut self, webview: ICoreWebView2) {
        self.webview = Some(webview);
    }

    pub(super) fn webview(&self) -> &ICoreWebView2 {
        self.webview
            .as_ref()
            .expect("AttachRollbackGuard webview accessed before initialization")
    }

    pub(super) fn commit(
        mut self,
        webview_3: Option<ICoreWebView2_3>,
        webview_19: Option<ICoreWebView2_19>,
    ) {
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

pub(super) struct PreloadReady {
    pub(super) generation: u64,
    pub(super) script: String,
    pub(super) visible: bool,
}

#[derive(Default)]
pub(super) struct PreloadState {
    pub(super) generation: u64,
    pub(super) active_attach_generation: Option<u64>,
    pub(super) attach_visible: bool,
    pub(super) attach_ready_generation: u64,
    pub(super) pending: VecDeque<PreloadReady>,
}

pub(super) struct PreloadCoordinator {
    pub(super) state: Mutex<PreloadState>,
}

pub(super) struct AttachGuard {
    pub(super) coord: Arc<PreloadCoordinator>,
    pub(super) generation: u64,
    pub(super) succeeded: bool,
}

impl Drop for AttachGuard {
    fn drop(&mut self) {
        self.coord.finish_attach(self.generation, self.succeeded);
    }
}

impl PreloadCoordinator {
    pub(super) fn new() -> Self {
        Self {
            state: Mutex::new(PreloadState::default()),
        }
    }

    pub(super) fn try_begin_attach(&self, visible: bool) -> Option<u64> {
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

    pub(super) fn is_current_attach_generation(&self, generation: u64) -> bool {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.active_attach_generation == Some(generation) && st.generation == generation
    }

    pub(super) fn finish_attach(&self, generation: u64, succeeded: bool) {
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

    pub(super) fn set_visible(&self, visible: bool) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.attach_visible = visible;
    }

    pub(super) fn upgrade_visible(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.attach_visible = true;
    }

    pub(super) fn effective_visible(&self, generation: u64) -> bool {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.generation == generation {
            st.attach_visible
        } else {
            false
        }
    }

    pub(super) fn invalidate(&self) -> u64 {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.generation = st.generation.wrapping_add(1);
        st.active_attach_generation = None;
        st.attach_ready_generation = 0;
        st.pending.clear();
        st.generation
    }

    pub(super) fn deliver(&self, generation: u64, script: String) -> bool {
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

    pub(super) fn mark_attach_ready(&self, generation: u64) -> Option<PreloadReady> {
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

    pub(super) fn take_ready(&self) -> Option<PreloadReady> {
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

#[derive(Clone, Default)]
pub(super) struct PreloadSeed {
    pub(super) config_json: Option<Option<String>>,
    pub(super) perf_params: Option<Option<serde_json::Value>>,
}

pub(super) fn prepaint_preload_hooks_js() -> &'static str {
    static HOOKS: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    HOOKS.get_or_init(|| {
        crate::assets::decode_coordinated_utf8_assets(&["/__boot_head.js", "/js/boot_look.js"])
    })
}

pub(super) fn build_preload_script_with_seed(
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
            "aiOcr": true,
            "winrtOcr": false
        },
        "ext": ext_flags,
        "perf": perf_params
    });
    let hooks = prepaint_preload_hooks_js();
    format!("window.__sykiPreload = {payload};\n{hooks}")
}

pub(super) fn apply_preload_and_navigate(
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

pub(super) enum PreloadSource {
    /// Spawn a fresh worker thread to build the preload script using a cached seed
    /// (used on detached reattach so `config.json` is reused instead of re-read).
    BuildFresh(PreloadSeed),
    /// Consume an already-spawned preload builder channel without blocking controller creation.
    Pending(mpsc::Receiver<String>),
}

pub(super) fn attach_webview_controller(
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
    // Spawn persistent two-lane RPC worker pool ONCE per window, reusing across reattaches.
    // Fast lane spawns 4 workers immediately; blocking lane spawns 4 workers lazily on first use.
    {
        let mut slot = state.rpc_pool.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_none() {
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
            let pool = Arc::new(RpcWorkerPool::new(
                Arc::clone(&state.rpc_handler),
                Arc::clone(&state.lane_classifier),
                Arc::clone(&state.event_queue),
                notify,
            ));
            *slot = Some(pool);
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

pub(super) fn finish_attach_webview_controller(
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
    let rpc_pool = {
        let slot = state.rpc_pool.lock().unwrap_or_else(|e| e.into_inner());
        Arc::clone(
            slot.as_ref()
                .expect("rpc_pool initialized before controller attach"),
        )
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum EnvReadyAction {
    /// Store the newly created WebView2 environment and attach the controller.
    AttachController,
    /// Ignore because the window is closing or already initialized.
    Ignore,
    /// Record startup failure and destroy the window so the message loop exits with an error.
    FailAndDestroy,
}

pub(super) fn decide_env_ready_action(
    is_closing: bool,
    has_env: bool,
    env_ok: bool,
) -> EnvReadyAction {
    if is_closing || has_env {
        EnvReadyAction::Ignore
    } else if env_ok {
        EnvReadyAction::AttachController
    } else {
        EnvReadyAction::FailAndDestroy
    }
}

pub(super) fn reattach_detached_webview(hwnd: HWND, state: &WindowState) {
    if state.close_handshake.is_closing() {
        return;
    }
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
