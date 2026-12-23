//! Graceful close handshake state machine and single-worker FIFO session lane
//! for `syki-mac`.
//!
//! Kept free of macOS-only FFI (`tao`/`wry`/`libc`) so unit tests run both on
//! macOS CI and on non-macOS hosts without adding external dependencies.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde_json::Value;

pub const CLOSE_HANDSHAKE_TIMEOUT_MS: u64 = 1500;
pub const SESSION_DRAIN_TIMEOUT_MS: u64 = 500;

pub const FLUSH_SESSION_CLOSE_JS: &str = r#"window.__sykiMacReceive && window.__sykiMacReceive({"topic":"host:flushSession","payload":{"close":true}});"#;

/// Outcome of requesting a graceful two-phase window close.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseDecision {
    /// First close request with an active webview: emit `host:flushSession`
    /// with `{"close":true}` and arm the 1500 ms fallback timer.
    StartFlush,
    /// A close handshake is already in flight; ignore duplicate requests
    /// without re-emitting flush or restarting the fallback timer.
    AlreadyClosing,
    /// No webview is available; complete shutdown immediately.
    CompleteNow,
}

/// Bounded, idempotent state machine for the macOS graceful close handshake.
pub struct CloseHandshake {
    closing: AtomicBool,
    completed: AtomicBool,
    timeout_ms: u64,
}

impl CloseHandshake {
    pub fn new(timeout_ms: u64) -> Self {
        Self {
            closing: AtomicBool::new(false),
            completed: AtomicBool::new(false),
            timeout_ms: timeout_ms.clamp(100, CLOSE_HANDSHAKE_TIMEOUT_MS),
        }
    }

    pub fn begin(&self, has_webview: bool) -> CloseDecision {
        if self.closing.swap(true, Ordering::AcqRel) {
            return CloseDecision::AlreadyClosing;
        }
        if !has_webview {
            self.completed.store(true, Ordering::Release);
            return CloseDecision::CompleteNow;
        }
        CloseDecision::StartFlush
    }

    /// Marks the handshake complete and returns `true` only for the first
    /// completion (either frontend `__host_close_ack`, fallback timer expiry,
    /// or `evaluate_script` failure).
    pub fn complete(&self) -> bool {
        if !self.closing.load(Ordering::Acquire) {
            return false;
        }
        !self.completed.swap(true, Ordering::AcqRel)
    }

    /// Marks shutdown complete during `Event::LoopDestroyed` even if `begin()`
    /// was never called (e.g. external macOS termination via Dock Quit or
    /// logout). Returns `true` only once across the entire lifecycle so
    /// `finalize_shutdown` never runs twice.
    pub fn force_complete(&self) -> bool {
        self.closing.store(true, Ordering::Release);
        !self.completed.swap(true, Ordering::AcqRel)
    }

    pub fn is_closing(&self) -> bool {
        self.closing.load(Ordering::Acquire)
    }

    pub fn timeout(&self) -> Duration {
        Duration::from_millis(self.timeout_ms)
    }
}

pub fn is_close_ack_value(val: &Value) -> bool {
    val.get("__host_close_ack")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

pub fn is_session_rpc_method(method: &str) -> bool {
    matches!(method, "saveSessionDelta" | "saveSessionDeltaSync")
}

type SessionTask = Box<dyn FnOnce() + Send + 'static>;

struct WorkerDoneGuard {
    done: Arc<(Mutex<bool>, Condvar)>,
}

impl Drop for WorkerDoneGuard {
    fn drop(&mut self) {
        let (lock, cvar) = &*self.done;
        let mut finished = match lock.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *finished = true;
        cvar.notify_all();
    }
}

/// Dedicated single-worker FIFO queue for `saveSessionDelta` and
/// `saveSessionDeltaSync` RPCs so overlapping writes commit strictly in order
/// and in-flight writes drain cleanly before process exit.
pub struct SessionLane {
    tx: Mutex<Option<mpsc::Sender<SessionTask>>>,
    worker: Mutex<Option<JoinHandle<()>>>,
    done: Arc<(Mutex<bool>, Condvar)>,
}

impl Default for SessionLane {
    fn default() -> Self {
        Self::new()
    }
}

impl SessionLane {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::channel::<SessionTask>();
        let done = Arc::new((Mutex::new(false), Condvar::new()));
        let done_for_worker = Arc::clone(&done);
        let handle = thread::Builder::new()
            .name("syki-mac-session".to_string())
            .spawn(move || {
                let _guard = WorkerDoneGuard {
                    done: done_for_worker,
                };
                while let Ok(task) = rx.recv() {
                    task();
                }
            })
            .expect("failed to spawn syki-mac session lane worker");
        Self {
            tx: Mutex::new(Some(tx)),
            worker: Mutex::new(Some(handle)),
            done,
        }
    }

    /// Enqueues a session persistence task onto the FIFO worker.
    /// Returns `false` if the lane has already been closed for shutdown.
    pub fn enqueue<F>(&self, task: F) -> bool
    where
        F: FnOnce() + Send + 'static,
    {
        let guard = match self.tx.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        let Some(tx) = guard.as_ref() else {
            return false;
        };
        tx.send(Box::new(task)).is_ok()
    }

    /// Closes the queue channel and waits up to `timeout` for all queued and
    /// in-flight tasks to commit, then joins the worker thread.
    ///
    /// Returns `true` if the worker drained cleanly within `timeout`, or
    /// `false` if the bounded wait expired first. Idempotent across repeated calls.
    pub fn drain_and_shutdown(&self, timeout: Duration) -> bool {
        {
            let mut guard = match self.tx.lock() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            drop(guard.take());
        }

        let finished = {
            let (lock, cvar) = &*self.done;
            let guard = match lock.lock() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            if *guard {
                true
            } else {
                match cvar.wait_timeout_while(guard, timeout, |done| !*done) {
                    Ok((g, _)) => *g,
                    Err(poisoned) => *poisoned.into_inner().0,
                }
            }
        };

        if finished {
            let handle = match self.worker.lock() {
                Ok(mut g) => g.take(),
                Err(poisoned) => poisoned.into_inner().take(),
            };
            if let Some(h) = handle {
                let _ = h.join();
            }
        }
        finished
    }
}

impl Drop for SessionLane {
    fn drop(&mut self) {
        let _ = self.drain_and_shutdown(Duration::from_millis(SESSION_DRAIN_TIMEOUT_MS));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::AtomicUsize;
    use std::time::Instant;

    #[test]
    fn close_handshake_transitions_and_duplicate_idempotency() {
        let hs = CloseHandshake::new(CLOSE_HANDSHAKE_TIMEOUT_MS);
        assert!(!hs.is_closing());
        assert_eq!(
            hs.timeout(),
            Duration::from_millis(CLOSE_HANDSHAKE_TIMEOUT_MS)
        );
        assert!(FLUSH_SESSION_CLOSE_JS.contains(r#""topic":"host:flushSession""#));
        assert!(FLUSH_SESSION_CLOSE_JS.contains(r#""close":true"#));
        assert!(FLUSH_SESSION_CLOSE_JS.contains("window.__sykiMacReceive"));

        // First close starts flush; subsequent rapid close requests are ignored.
        assert_eq!(hs.begin(true), CloseDecision::StartFlush);
        assert!(hs.is_closing());
        assert_eq!(hs.begin(true), CloseDecision::AlreadyClosing);
        assert_eq!(hs.begin(false), CloseDecision::AlreadyClosing);

        // First completion (e.g. ack) succeeds; second (e.g. timer) is a no-op.
        assert!(hs.complete());
        assert!(!hs.complete());
        assert!(!hs.complete());
    }

    #[test]
    fn close_handshake_without_webview_completes_immediately() {
        let hs = CloseHandshake::new(9999);
        assert_eq!(
            hs.timeout(),
            Duration::from_millis(CLOSE_HANDSHAKE_TIMEOUT_MS)
        );
        assert_eq!(hs.begin(false), CloseDecision::CompleteNow);
        assert!(hs.is_closing());
        assert_eq!(hs.begin(true), CloseDecision::AlreadyClosing);
        assert!(!hs.complete());
    }

    #[test]
    fn close_handshake_complete_before_begin_is_noop() {
        let hs = CloseHandshake::new(50);
        assert_eq!(hs.timeout(), Duration::from_millis(100));
        assert!(!hs.complete());
        assert!(!hs.is_closing());
        assert_eq!(hs.begin(true), CloseDecision::StartFlush);
        assert!(hs.complete());
    }

    #[test]
    fn close_handshake_repeated_cmd_q_and_window_close_are_idempotent() {
        let hs = CloseHandshake::new(CLOSE_HANDSHAKE_TIMEOUT_MS);

        // Cmd+Q triggers WindowAction::Close -> starts flush.
        assert_eq!(hs.begin(true), CloseDecision::StartFlush);
        // Repeated Cmd+Q and WindowEvent::CloseRequested during the flush window are ignored.
        assert_eq!(hs.begin(true), CloseDecision::AlreadyClosing);
        assert_eq!(hs.begin(true), CloseDecision::AlreadyClosing);
        assert_eq!(hs.begin(false), CloseDecision::AlreadyClosing);

        // Normal completion runs once; subsequent LoopDestroyed force_complete is a no-op.
        assert!(hs.complete());
        assert!(!hs.force_complete());
        assert!(!hs.complete());
    }

    #[test]
    fn close_handshake_force_complete_handles_external_termination_once() {
        // Case 1: External termination (e.g. Dock Quit / logout) without begin().
        let external = CloseHandshake::new(CLOSE_HANDSHAKE_TIMEOUT_MS);
        assert!(!external.is_closing());
        assert!(external.force_complete());
        assert!(external.is_closing());
        assert!(!external.force_complete());
        assert!(!external.complete());
        assert_eq!(external.begin(true), CloseDecision::AlreadyClosing);

        // Case 2: LoopDestroyed fires while flush is still in flight.
        let in_flight = CloseHandshake::new(CLOSE_HANDSHAKE_TIMEOUT_MS);
        assert_eq!(in_flight.begin(true), CloseDecision::StartFlush);
        assert!(in_flight.force_complete());
        assert!(!in_flight.complete());
        assert!(!in_flight.force_complete());

        // Case 3: Immediate completion without webview does not re-run on LoopDestroyed.
        let no_webview = CloseHandshake::new(CLOSE_HANDSHAKE_TIMEOUT_MS);
        assert_eq!(no_webview.begin(false), CloseDecision::CompleteNow);
        assert!(!no_webview.force_complete());
    }

    #[test]
    fn is_close_ack_value_matches_only_true_boolean() {
        assert!(is_close_ack_value(&json!({ "__host_close_ack": true })));
        assert!(!is_close_ack_value(&json!({ "__host_close_ack": false })));
        assert!(!is_close_ack_value(&json!({ "__host_close_ack": "true" })));
        assert!(!is_close_ack_value(
            &json!({ "method": "saveSessionDelta" })
        ));
    }

    #[test]
    fn is_session_rpc_method_classifies_only_session_saves() {
        assert!(is_session_rpc_method("saveSessionDelta"));
        assert!(is_session_rpc_method("saveSessionDeltaSync"));
        assert!(!is_session_rpc_method("getSession"));
        assert!(!is_session_rpc_method("saveConfig"));
        assert!(!is_session_rpc_method("saveFile"));
    }

    #[test]
    fn session_lane_executes_fifo_and_drains_in_flight_writes_on_shutdown() {
        let lane = SessionLane::default();
        let order = Arc::new(Mutex::new(Vec::<usize>::new()));

        for i in 0..8usize {
            let order_ref = Arc::clone(&order);
            assert!(lane.enqueue(move || {
                if i == 0 {
                    thread::sleep(Duration::from_millis(20));
                }
                order_ref.lock().unwrap().push(i);
            }));
        }

        assert!(lane.drain_and_shutdown(Duration::from_millis(SESSION_DRAIN_TIMEOUT_MS)));
        assert_eq!(*order.lock().unwrap(), vec![0, 1, 2, 3, 4, 5, 6, 7]);
    }

    #[test]
    fn session_lane_rejects_new_tasks_after_shutdown_and_drain_is_idempotent() {
        let lane = SessionLane::new();
        let ran = Arc::new(AtomicUsize::new(0));
        let ran_ref = Arc::clone(&ran);
        assert!(lane.enqueue(move || {
            ran_ref.fetch_add(1, Ordering::SeqCst);
        }));

        assert!(lane.drain_and_shutdown(Duration::from_millis(SESSION_DRAIN_TIMEOUT_MS)));
        assert!(lane.drain_and_shutdown(Duration::from_millis(SESSION_DRAIN_TIMEOUT_MS)));
        assert_eq!(ran.load(Ordering::SeqCst), 1);

        let ran_after = Arc::clone(&ran);
        assert!(!lane.enqueue(move || {
            ran_after.fetch_add(1, Ordering::SeqCst);
        }));
        assert_eq!(ran.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn session_lane_drain_respects_bounded_timeout() {
        let lane = SessionLane::new();
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let release_worker = Arc::clone(&release);

        assert!(lane.enqueue(move || {
            let (lock, cvar) = &*release_worker;
            let guard = lock.lock().unwrap();
            let _ = cvar.wait_timeout_while(guard, Duration::from_secs(2), |go| !*go);
        }));

        let t0 = Instant::now();
        let drained = lane.drain_and_shutdown(Duration::from_millis(40));
        let elapsed = t0.elapsed();
        assert!(!drained);
        assert!(elapsed < Duration::from_millis(300));

        // Release the blocked task so Drop cleans up the worker thread quickly.
        {
            let (lock, cvar) = &*release;
            *lock.lock().unwrap() = true;
            cvar.notify_all();
        }
        assert!(lane.drain_and_shutdown(Duration::from_millis(SESSION_DRAIN_TIMEOUT_MS)));
    }
}
