//! Platform-agnostic graceful close handshake state machine and close-ack
//! message parsing shared between desktop hosts (`syki-win` and `syki-mac`).
//!
//! Kept free of OS-specific crates (`tao`, `wry`, `windows`, `libc`) so unit
//! tests run cleanly on Linux, macOS, and Windows CI.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::Value;

/// Minimum allowed fallback timeout for the graceful close handshake (in ms).
pub const CLOSE_HANDSHAKE_MIN_TIMEOUT_MS: u64 = 100;

/// Default and maximum fallback timeout for the graceful close handshake (in ms).
pub const CLOSE_HANDSHAKE_TIMEOUT_MS: u64 = 1500;

/// Outcome of requesting a graceful two-phase window close.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseDecision {
    /// First close request with an active webview: notify the frontend to flush
    /// session state (`host:flushSession` with `{"close":true}`) and arm the
    /// bounded fallback timer.
    StartFlush,
    /// A close handshake is already in flight; ignore duplicate requests
    /// without re-emitting flush or restarting the fallback timer.
    AlreadyClosing,
    /// No webview is available; complete shutdown immediately.
    CompleteNow,
}

/// Bounded, idempotent state machine for the two-phase graceful close handshake.
pub struct CloseHandshake {
    closing: AtomicBool,
    completed: AtomicBool,
    timeout_ms: u64,
}

impl CloseHandshake {
    /// Creates a new close handshake with `timeout_ms` clamped to
    /// `100..=1500` ms.
    pub fn new(timeout_ms: u64) -> Self {
        Self {
            closing: AtomicBool::new(false),
            completed: AtomicBool::new(false),
            timeout_ms: timeout_ms
                .clamp(CLOSE_HANDSHAKE_MIN_TIMEOUT_MS, CLOSE_HANDSHAKE_TIMEOUT_MS),
        }
    }

    /// Transitions into the closing state if not already closing.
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
    /// or script dispatch failure).
    pub fn complete(&self) -> bool {
        if !self.closing.load(Ordering::Acquire) {
            return false;
        }
        !self.completed.swap(true, Ordering::AcqRel)
    }

    /// Marks shutdown complete during event-loop teardown even if [`Self::begin`]
    /// was never called (e.g. external OS termination such as Dock Quit or
    /// logout). Returns `true` only once across the entire lifecycle so
    /// teardown never runs twice.
    pub fn force_complete(&self) -> bool {
        self.closing.store(true, Ordering::Release);
        !self.completed.swap(true, Ordering::AcqRel)
    }

    /// Returns `true` once [`Self::begin`] has been called.
    pub fn is_closing(&self) -> bool {
        self.closing.load(Ordering::Acquire)
    }

    /// Returns the clamped fallback timeout as a [`Duration`].
    pub fn timeout(&self) -> Duration {
        Duration::from_millis(self.timeout_ms)
    }

    /// Returns the clamped fallback timeout in milliseconds as `u32`
    /// (safe because the value is bounded to `100..=1500`).
    pub fn timeout_ms(&self) -> u32 {
        self.timeout_ms as u32
    }
}

/// Returns `true` when a parsed IPC JSON value is a valid
/// `{"__host_close_ack": true}` acknowledgment.
pub fn is_close_ack_value(val: &Value) -> bool {
    val.get("__host_close_ack")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// Returns `true` when a raw JSON IPC message string is a valid
/// `{"__host_close_ack": true}` acknowledgment.
#[cfg(test)]
fn is_close_ack_message(raw_json: &str) -> bool {
    if !raw_json.contains("__host_close_ack") {
        return false;
    }
    serde_json::from_str::<Value>(raw_json)
        .ok()
        .is_some_and(|v| is_close_ack_value(&v))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn close_handshake_transitions_and_duplicate_idempotency() {
        let hs = CloseHandshake::new(CLOSE_HANDSHAKE_TIMEOUT_MS);
        assert!(!hs.is_closing());
        assert_eq!(hs.timeout(), Duration::from_millis(1500));
        assert_eq!(hs.timeout_ms(), 1500);

        // First close starts flush; subsequent rapid close requests are ignored.
        assert_eq!(hs.begin(true), CloseDecision::StartFlush);
        assert!(hs.is_closing());
        assert_eq!(hs.begin(true), CloseDecision::AlreadyClosing);
        assert_eq!(hs.begin(false), CloseDecision::AlreadyClosing);

        // First completion (e.g. ack) succeeds; subsequent completions are no-ops.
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
        assert_eq!(hs.timeout_ms(), CLOSE_HANDSHAKE_TIMEOUT_MS as u32);
        assert_eq!(hs.begin(false), CloseDecision::CompleteNow);
        assert!(hs.is_closing());
        assert_eq!(hs.begin(true), CloseDecision::AlreadyClosing);
        assert!(!hs.complete());
    }

    #[test]
    fn close_handshake_clamps_timeout_and_ignores_complete_before_begin() {
        let low = CloseHandshake::new(0);
        assert_eq!(low.timeout(), Duration::from_millis(100));
        assert_eq!(low.timeout_ms(), 100);
        assert!(!low.complete());
        assert!(!low.is_closing());
        assert_eq!(low.begin(true), CloseDecision::StartFlush);
        assert!(low.complete());

        let mid = CloseHandshake::new(500);
        assert_eq!(mid.timeout(), Duration::from_millis(500));
        assert_eq!(mid.timeout_ms(), 500);

        let high = CloseHandshake::new(5000);
        assert_eq!(high.timeout(), Duration::from_millis(1500));
        assert_eq!(high.timeout_ms(), 1500);
    }

    #[test]
    fn close_handshake_force_complete_runs_once_across_all_states() {
        let external = CloseHandshake::new(CLOSE_HANDSHAKE_TIMEOUT_MS);
        assert!(!external.is_closing());
        assert!(external.force_complete());
        assert!(external.is_closing());
        assert!(!external.force_complete());
        assert!(!external.complete());
        assert_eq!(external.begin(true), CloseDecision::AlreadyClosing);

        let in_flight = CloseHandshake::new(CLOSE_HANDSHAKE_TIMEOUT_MS);
        assert_eq!(in_flight.begin(true), CloseDecision::StartFlush);
        assert!(in_flight.force_complete());
        assert!(!in_flight.complete());
        assert!(!in_flight.force_complete());

        let completed = CloseHandshake::new(CLOSE_HANDSHAKE_TIMEOUT_MS);
        assert_eq!(completed.begin(true), CloseDecision::StartFlush);
        assert!(completed.complete());
        assert!(!completed.force_complete());

        let no_webview = CloseHandshake::new(CLOSE_HANDSHAKE_TIMEOUT_MS);
        assert_eq!(no_webview.begin(false), CloseDecision::CompleteNow);
        assert!(!no_webview.force_complete());
    }

    #[test]
    fn close_ack_helpers_match_only_boolean_true() {
        assert!(is_close_ack_value(&json!({ "__host_close_ack": true })));
        assert!(!is_close_ack_value(&json!({ "__host_close_ack": false })));
        assert!(!is_close_ack_value(&json!({ "__host_close_ack": "true" })));
        assert!(!is_close_ack_value(
            &json!({ "method": "saveSessionDelta" })
        ));

        assert!(is_close_ack_message(r#"{"__host_close_ack":true}"#));
        assert!(!is_close_ack_message(r#"{"__host_close_ack":false}"#));
        assert!(!is_close_ack_message(r#"{"__host_close_ack":"true"}"#));
        assert!(!is_close_ack_message(
            r#"{"id":"1","method":"saveSessionDeltaSync","params":[]}"#
        ));
        assert!(!is_close_ack_message("{not-json"));
    }
}
