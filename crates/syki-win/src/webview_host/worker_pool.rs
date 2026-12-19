#[allow(unused_imports)]
use super::*;

pub(super) const WM_APP_PUSH_EVENT: u32 = WM_APP + 1;
pub(super) const WM_APP_ACTIVATE: u32 = WM_APP + 2;
pub(super) const WM_APP_WINDOW_CMD: u32 = WM_APP + 3;
pub(super) const WM_APP_DEVTOOLS_CALL: u32 = WM_APP + 4;
pub(super) const WM_APP_ENSURE_ATTACHED: u32 = WM_APP + 5;
pub(super) const WM_APP_RESOURCE_DONE: u32 = WM_APP + 6;
pub(super) const WM_APP_PRELOAD_READY: u32 = WM_APP + 7;
pub(super) const WM_APP_CLOSE_ACK: u32 = WM_APP + 8;
pub(super) const WM_APP_CONTROLLER_READY: u32 = WM_APP + 9;
pub(super) const WM_APP_POST_WAKE: u32 = WM_APP + 10;
pub(super) const WM_APP_ENV_READY: u32 = WM_APP + 11;

pub(super) const MAX_EVENTS_PER_PUMP_TICK: usize = 32;
pub(super) const MAX_RESOURCES_PER_PUMP_TICK: usize = 32;

pub(super) fn schedule_event_pump<F: FnOnce()>(event_pump_scheduled: &AtomicBool, post_wake: F) {
    if event_pump_scheduled
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
    {
        post_wake();
    }
}

pub(super) fn enqueue_event_and_schedule<F: FnOnce()>(
    event_queue: &Mutex<VecDeque<String>>,
    event_pump_scheduled: &AtomicBool,
    json: String,
    post_wake: F,
) {
    {
        let mut q = event_queue.lock().unwrap_or_else(|e| e.into_inner());
        q.push_back(json);
    }
    schedule_event_pump(event_pump_scheduled, post_wake);
}

pub(super) fn drain_event_queue_batch(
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

pub(super) fn clear_pump_scheduled_while_detached(
    event_queue: &Mutex<VecDeque<String>>,
    event_pump_scheduled: &AtomicBool,
) {
    let _q = event_queue.lock().unwrap_or_else(|e| e.into_inner());
    event_pump_scheduled.store(false, Ordering::Release);
}

pub(super) fn reschedule_pump_if_nonempty<F: FnOnce()>(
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

pub(super) const FAST_RPC_WORKERS: usize = 4;
pub(super) const SESSION_RPC_WORKERS: usize = 1;
pub(super) const IO_RPC_WORKERS: usize = 2;
pub(super) const SEARCH_RPC_WORKERS: usize = 2;
pub(super) const BLOCKING_RPC_WORKERS: usize = 4;
pub(super) const RESOURCE_WORKERS: usize = 4;

pub(super) struct ResourceJob {
    pub(super) id: u64,
    pub(super) request: DynamicRouteRequest,
}

pub(super) struct CompletedResource {
    pub(super) id: u64,
    pub(super) response: Option<ResourceResponse>,
}

pub(super) struct PendingResource {
    pub(super) args: ICoreWebView2WebResourceRequestedEventArgs,
    pub(super) deferral: ICoreWebView2Deferral,
    pub(super) rel_path: String,
}

pub(super) fn enqueue_completed_resource_and_schedule<F: FnOnce()>(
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

pub(super) fn drain_completed_resources_batch(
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

pub(super) fn complete_and_clear_pending_resources(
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

pub(super) fn spawn_resource_workers(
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
pub(super) struct ResourceWorkerPool {
    pub(super) tx: Mutex<Option<mpsc::Sender<ResourceJob>>>,
    pub(super) handler: Arc<DynamicRouteHandler>,
    pub(super) completed_queue: Arc<Mutex<VecDeque<CompletedResource>>>,
    pub(super) pump_scheduled: Arc<AtomicBool>,
    pub(super) post_wake: Arc<dyn Fn() + Send + Sync>,
}

impl ResourceWorkerPool {
    pub(super) fn new(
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

    pub(super) fn submit(&self, job: ResourceJob) {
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
    pub(super) fn shutdown(&self) {
        let tx = self.tx.lock().unwrap_or_else(|e| e.into_inner()).take();
        drop(tx);
    }

    #[cfg(test)]
    pub(super) fn has_workers(&self) -> bool {
        self.tx.lock().unwrap_or_else(|e| e.into_inner()).is_some()
    }
}

pub(super) fn serialize_rpc_response(resp: &RpcResponse) -> String {
    serde_json::to_string(resp)
        .unwrap_or_else(|e| format!("{{\"id\":\"\",\"ok\":false,\"error\":\"{e}\"}}"))
}

pub(super) fn invalid_rpc_request_json(err: &serde_json::Error) -> String {
    let resp = RpcResponse::err("", format!("invalid rpc request: {err}"));
    serde_json::to_string(&resp)
        .unwrap_or_else(|_| "{\"id\":\"\",\"ok\":false,\"error\":\"invalid\"}".into())
}

pub(super) fn extract_additional_file_paths(
    args: &ICoreWebView2WebMessageReceivedEventArgs,
) -> Vec<String> {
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

pub(super) fn inject_resolved_dropped_paths(raw_json: &str, paths: &[String]) -> Option<String> {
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
pub(super) fn dispatch_rpc_message(
    raw_json: &str,
    handler: &dyn Fn(&RpcRequest) -> RpcResponse,
) -> String {
    match serde_json::from_str::<RpcRequest>(raw_json) {
        Ok(req) => serialize_rpc_response(&handler(&req)),
        Err(err) => invalid_rpc_request_json(&err),
    }
}

pub(super) fn skip_json_ws(bytes: &[u8], i: &mut usize) {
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
pub(super) fn scan_json_string(bytes: &[u8], i: &mut usize) -> Option<(usize, usize, bool)> {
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
pub(super) fn skip_json_value(bytes: &[u8], i: &mut usize) -> bool {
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
pub(super) fn extract_rpc_method(raw_json: &str) -> Option<String> {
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

pub(super) fn spawn_rpc_workers(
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

/// Five-lane RPC worker pool: 4 persistent fast workers spawned upfront,
/// 1 FIFO session persistence worker spawned lazily on the first [`RpcLane::Session`] call,
/// 2 persistence I/O workers spawned lazily on the first [`RpcLane::Io`] call,
/// 2 interactive search workers spawned lazily on the first [`RpcLane::Search`] call, and
/// 4 blocking workers spawned lazily on the first [`RpcLane::Blocking`] call.
pub(super) struct RpcWorkerPool {
    pub(super) fast_tx: Mutex<Option<mpsc::Sender<String>>>,
    pub(super) session_tx: Mutex<Option<mpsc::Sender<String>>>,
    pub(super) io_tx: Mutex<Option<mpsc::Sender<String>>>,
    pub(super) search_tx: Mutex<Option<mpsc::Sender<String>>>,
    pub(super) blocking_tx: Mutex<Option<mpsc::Sender<String>>>,
    pub(super) rpc_handler: Arc<dyn Fn(&RpcRequest) -> RpcResponse + Send + Sync>,
    pub(super) lane_classifier: RpcLaneClassifier,
    pub(super) event_queue: Arc<Mutex<VecDeque<String>>>,
    pub(super) notify: Arc<dyn Fn() + Send + Sync>,
}

impl RpcWorkerPool {
    pub(super) fn new(
        rpc_handler: Arc<dyn Fn(&RpcRequest) -> RpcResponse + Send + Sync>,
        lane_classifier: RpcLaneClassifier,
        event_queue: Arc<Mutex<VecDeque<String>>>,
        notify: Arc<dyn Fn() + Send + Sync>,
    ) -> Self {
        let fast_tx = spawn_rpc_workers(
            FAST_RPC_WORKERS,
            Arc::clone(&rpc_handler),
            Arc::clone(&event_queue),
            Arc::clone(&notify),
        );
        Self {
            fast_tx: Mutex::new(Some(fast_tx)),
            session_tx: Mutex::new(None),
            io_tx: Mutex::new(None),
            search_tx: Mutex::new(None),
            blocking_tx: Mutex::new(None),
            rpc_handler,
            lane_classifier,
            event_queue,
            notify,
        }
    }

    pub(super) fn send_to_lane(&self, lane: RpcLane, raw_json: String) {
        match lane {
            RpcLane::Fast => {
                let mut slot = self.fast_tx.lock().unwrap_or_else(|e| e.into_inner());
                let tx = slot.get_or_insert_with(|| {
                    spawn_rpc_workers(
                        FAST_RPC_WORKERS,
                        Arc::clone(&self.rpc_handler),
                        Arc::clone(&self.event_queue),
                        Arc::clone(&self.notify),
                    )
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
    pub(super) fn submit_raw(&self, raw_json: impl Into<String>) {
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
    pub(super) fn shutdown(&self) {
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
    pub(super) fn has_fast_pool(&self) -> bool {
        self.fast_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    #[cfg(test)]
    pub(super) fn has_session_pool(&self) -> bool {
        self.session_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    #[cfg(test)]
    pub(super) fn has_io_pool(&self) -> bool {
        self.io_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    #[cfg(test)]
    pub(super) fn has_search_pool(&self) -> bool {
        self.search_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    #[cfg(test)]
    pub(super) fn has_blocking_pool(&self) -> bool {
        self.blocking_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }
}

pub(super) fn shutdown_host_worker_pools(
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
pub(super) fn default_tracer_handler(req: &RpcRequest) -> RpcResponse {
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
