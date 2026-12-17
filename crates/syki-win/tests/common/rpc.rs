//! Shared RPC, Gemini API key, `CoreState`, and `Recorder` helpers for live E2E tests.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde_json::{json, Value};
use syki_core::rpc::{RpcEvent, RpcRequest, RuntimeEnv};
use syki_win::rpc_dispatch::CoreState;

#[allow(dead_code)]
pub fn load_gemini_key() -> String {
    if let Ok(appdata) = std::env::var("APPDATA") {
        let cfg_path = PathBuf::from(appdata).join("syki-sok").join("config.json");
        if let Ok(raw) = std::fs::read_to_string(cfg_path) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if let Some(k) = v.pointer("/text/apiKey").and_then(|x| x.as_str()) {
                    if !k.trim().is_empty() {
                        return k.trim().to_string();
                    }
                }
            }
        }
    }
    std::env::var("GEMINI_API_KEY").unwrap_or_default()
}

#[allow(dead_code)]
pub fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

#[allow(dead_code)]
pub fn make_test_state(
    temp_prefix: &str,
    instance_prefix: &str,
) -> (PathBuf, CoreState, mpsc::Receiver<RpcEvent>) {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("{temp_prefix}-{nanos}"));
    std::fs::create_dir_all(&root).unwrap();
    let env = RuntimeEnv {
        data_dir: root.clone(),
        instance_id: format!("{instance_prefix}-{nanos}"),
    };
    let state = CoreState::new(env, None);
    let (tx, rx) = mpsc::channel::<RpcEvent>();
    state.set_event_sender(Arc::new(move |ev| {
        let _ = tx.send(ev);
    }));
    (root, state, rx)
}

#[allow(dead_code)]
pub fn rpc_req(id: &str, method: &str, params: Value) -> RpcRequest {
    RpcRequest {
        id: id.to_string(),
        method: method.to_string(),
        params,
    }
}

#[allow(dead_code)]
pub fn wait_event_opt(
    rx: &mpsc::Receiver<RpcEvent>,
    req_id: &str,
    timeout_secs: u64,
) -> Result<RpcEvent, String> {
    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    loop {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            return Err(format!("timeout waiting for event reqId={req_id}"));
        }
        match rx.recv_timeout(rem) {
            Ok(ev) => {
                if ev.payload.get("reqId").and_then(|v| v.as_str()) == Some(req_id) {
                    return Ok(ev);
                }
            }
            Err(_) => return Err(format!("timeout receiving event reqId={req_id}")),
        }
    }
}

#[allow(dead_code)]
pub fn wait_event(rx: &mpsc::Receiver<RpcEvent>, req_id: &str, timeout_secs: u64) -> RpcEvent {
    wait_event_opt(rx, req_id, timeout_secs).unwrap_or_else(|e| panic!("{e}"))
}

#[allow(dead_code)]
pub fn tiny_png_b64() -> String {
    // 1x1 red PNG
    let png_bytes: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90,
        0x77, 0x53, 0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, 0x54, 0x08, 0xD7, 0x63, 0xF8,
        0xCF, 0xC0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xDD, 0x8D, 0xB0, 0x00, 0x00, 0x00,
        0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];
    STANDARD.encode(png_bytes)
}

#[allow(dead_code)]
pub struct Recorder {
    pub results: BTreeMap<String, Value>,
}

#[allow(dead_code)]
impl Recorder {
    pub fn new() -> Self {
        Self {
            results: BTreeMap::new(),
        }
    }

    pub fn record(&mut self, id: &str, name: &str, ms: u64, res: Result<String, String>) {
        match res {
            Ok(detail) => {
                println!("PASS {id} [{ms}ms] {name}: {detail}");
                self.results.insert(
                    id.to_string(),
                    json!({ "id": id, "name": name, "ok": true, "ms": ms, "detail": detail }),
                );
            }
            Err(err) => {
                println!("FAIL {id} [{ms}ms] {name}: {err}");
                self.results.insert(
                    id.to_string(),
                    json!({ "id": id, "name": name, "ok": false, "ms": ms, "error": err }),
                );
            }
        }
    }

    pub fn run<F>(&mut self, id: &str, name: &str, f: F)
    where
        F: FnOnce() -> Result<String, String>,
    {
        let t0 = Instant::now();
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));
        let ms = t0.elapsed().as_millis() as u64;
        match outcome {
            Ok(r) => self.record(id, name, ms, r),
            Err(_) => self.record(id, name, ms, Err("panic".into())),
        }
    }
}
