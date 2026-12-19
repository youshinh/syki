use super::*;

pub(super) static PERF_TRACE_ENV_LOCK: Mutex<()> = Mutex::new(());

mod gdi_paint;
mod lifecycle;
mod preload;
mod resource_router;
mod window_proc;
mod worker_pool;

pub(super) fn new_notify_channel() -> (Arc<dyn Fn() + Send + Sync>, mpsc::Receiver<()>) {
    let (notify_tx, notify_rx) = mpsc::channel::<()>();
    let notify_tx = Mutex::new(notify_tx);
    let notify: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        let _ = notify_tx.lock().unwrap_or_else(|e| e.into_inner()).send(());
    });
    (notify, notify_rx)
}

pub(super) struct RpcLaneHarness {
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
