//! Managed local `syki-lite` sidecar runtime (`syki-lite://local`).
//!
//! Provides zero-config on-demand startup, low-RAM defaults (`-np 1 -c 2048 --skip-chat-parsing`),
//! and automatic 5-minute idle sleep so `llama-server.exe` consumes 0 MB when idle.

use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use syki_core::rpc::RpcEvent;

use crate::ghost::{GHOST_RUNTIME_SHA256, GHOST_RUNTIME_SIZE, GHOST_RUNTIME_URL};
use crate::rpc_dispatch::EventSender;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

pub const LITE_PRESET_BASE_URL: &str = "syki-lite://local";
pub const LITE_HF_REPO_BASE: &str = "https://huggingface.co/youshinh/syki-lite/resolve/main";
pub const LITE_DEFAULT_MODEL_SIZE: u64 = 2_280_000_000;
pub const LITE_IDLE_SLEEP_SECS: u64 = 300;
pub const LITE_DEFAULT_THREADS: usize = 8;
pub const LITE_DEFAULT_CTX: usize = 2048;
pub const LITE_DEFAULT_PARALLEL: usize = 1;
const HEALTH_POLL_TIMEOUT_MS: u64 = 15_000;

struct LiteServerState {
    child: Option<Child>,
    port: u16,
    last_used: Instant,
    model_path: Option<PathBuf>,
}

static IDLE_WATCHER_STARTED: AtomicBool = AtomicBool::new(false);
static LITE_INSTALL_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static LITE_INSTALL_CANCELLED: AtomicBool = AtomicBool::new(false);

fn server_state() -> &'static Mutex<LiteServerState> {
    static STATE: OnceLock<Mutex<LiteServerState>> = OnceLock::new();
    STATE.get_or_init(|| {
        Mutex::new(LiteServerState {
            child: None,
            port: 0,
            last_used: Instant::now(),
            model_path: None,
        })
    })
}

/// Returns `true` when the config targets the managed `syki-lite://local` sidecar.
pub fn is_syki_lite_target(provider: &str, base_url: &str) -> bool {
    let p = provider.trim().to_ascii_lowercase();
    if p == "syki-lite" {
        return true;
    }
    let b = base_url.trim().to_ascii_lowercase();
    b == LITE_PRESET_BASE_URL || b.starts_with("syki-lite://")
}

/// Returns candidate GGUF filenames in preference order for the requested model identifier.
pub fn model_filename_candidates(model: &str) -> Vec<String> {
    let m = model.trim();
    let lower = m.to_ascii_lowercase();
    if lower.ends_with(".gguf") {
        return vec![m.to_string()];
    }
    if lower.contains("v5") {
        return vec![
            "syki-lite-v5-qwen3-Q4_K_M.gguf".to_string(),
            "syki-lite-v5-Q4_K_M.gguf".to_string(),
            "syki-lite-v4-Q4_K_M.gguf".to_string(),
        ];
    }
    if lower.contains("v4") {
        return vec![
            "syki-lite-v4-Q4_K_M.gguf".to_string(),
            "syki-lite-v3-Q4_K_M.gguf".to_string(),
        ];
    }
    if lower.contains("v3") {
        return vec![
            "syki-lite-v3-Q4_K_M.gguf".to_string(),
            "syki-lite-v4-Q4_K_M.gguf".to_string(),
        ];
    }
    if lower.contains("v2") {
        return vec!["syki-lite-v2-Q4_K_M.gguf".to_string()];
    }
    vec![
        "syki-lite-v5-qwen3-Q4_K_M.gguf".to_string(),
        "syki-lite-v4-Q4_K_M.gguf".to_string(),
        "syki-lite-v3-Q4_K_M.gguf".to_string(),
        "syki-lite-Q4_K_M.gguf".to_string(),
    ]
}

fn search_dirs(data_dir: Option<&Path>, subdirs: &[&str]) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(dd) = data_dir {
        for sub in subdirs {
            dirs.push(if sub.is_empty() { dd.to_path_buf() } else { dd.join(sub) });
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            for sub in subdirs {
                dirs.push(if sub.is_empty() { exe_dir.to_path_buf() } else { exe_dir.join(sub) });
            }
        }
    }
    if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        let hp = PathBuf::from(home);
        for sub in subdirs {
            dirs.push(if sub.is_empty() { hp.clone() } else { hp.join(sub) });
        }
    }
    dirs
}

/// Resolves the local GGUF model path for `syki-lite`.
pub fn resolve_lite_model_path(model: &str, data_dir: Option<&Path>) -> Option<PathBuf> {
    let trimmed = model.trim();
    if !trimmed.is_empty() {
        let direct = PathBuf::from(trimmed);
        if direct.is_file() {
            return Some(direct);
        }
    }
    let candidates = model_filename_candidates(trimmed);
    let dirs = search_dirs(data_dir, &["models", ""]);
    for name in &candidates {
        for dir in &dirs {
            let p = dir.join(name);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

fn trusted_runtime_dirs(data_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(dd) = data_dir {
        dirs.push(dd.join("models"));
        dirs.push(dd.join("decision"));
        dirs.push(dd.join("ghost"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            dirs.push(exe_dir.to_path_buf());
        }
    }
    dirs
}

/// Resolves `llama-server.exe` from trusted app-owned directories only
/// (`<data_dir>/models`, `<data_dir>/decision`, `<data_dir>/ghost`, `<exe_dir>`).
pub fn resolve_lite_runtime_path(data_dir: Option<&Path>) -> Option<PathBuf> {
    let bin_name = if cfg!(windows) { "llama-server.exe" } else { "llama-server" };
    for dir in trusted_runtime_dirs(data_dir) {
        let p = dir.join(bin_name);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

/// Builds low-RAM CPU-friendly arguments for `llama-server.exe`.
pub fn build_server_args(model_path: &Path, port: u16) -> Vec<String> {
    vec![
        "-m".to_string(),
        model_path.to_string_lossy().to_string(),
        "--port".to_string(),
        port.to_string(),
        "--host".to_string(),
        "127.0.0.1".to_string(),
        "-ngl".to_string(),
        "0".to_string(),
        "-t".to_string(),
        LITE_DEFAULT_THREADS.to_string(),
        "-np".to_string(),
        LITE_DEFAULT_PARALLEL.to_string(),
        "-c".to_string(),
        LITE_DEFAULT_CTX.to_string(),
        "--skip-chat-parsing".to_string(),
        "--alias".to_string(),
        "syki-lite".to_string(),
    ]
}

fn find_free_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| format!("bind port failed: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("local_addr failed: {e}"))?
        .port();
    Ok(port)
}

fn wait_for_health(port: u16, timeout_ms: u64) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let url = format!("http://127.0.0.1:{port}/health");
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_millis(800))
        .build();
    while Instant::now() < deadline {
        if let Ok(resp) = agent.get(&url).call() {
            if resp.status() == 200 {
                return Ok(());
            }
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    Err(format!("syki-lite sidecar health timeout on port {port}"))
}

fn spawn_idle_watcher() {
    if IDLE_WATCHER_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(|| loop {
        std::thread::sleep(Duration::from_secs(30));
        let mut st = match server_state().lock() {
            Ok(g) => g,
            Err(_) => continue,
        };
        if let Some(mut child) = st.child.take() {
            if let Ok(Some(_)) = child.try_wait() {
                st.port = 0;
                st.model_path = None;
                continue;
            }
            if st.last_used.elapsed() >= Duration::from_secs(LITE_IDLE_SLEEP_SECS) {
                let _ = child.kill();
                let _ = child.wait();
                st.port = 0;
                st.model_path = None;
            } else {
                st.child = Some(child);
            }
        }
    });
}

/// Ensures the `syki-lite` sidecar server is running for `model` and returns its OpenAI `/v1` base URL.
pub fn ensure_lite_server(model: &str, data_dir: Option<&Path>) -> Result<String, String> {
    let model_path = resolve_lite_model_path(model, data_dir).ok_or_else(|| {
        format!(
            "syki-lite GGUF model not found for '{}'. Place syki-lite-v3-Q4_K_M.gguf or syki-lite-v4-Q4_K_M.gguf in <data_dir>/models or %USERPROFILE%/models.",
            model.trim()
        )
    })?;
    let runtime_path = resolve_lite_runtime_path(data_dir).ok_or_else(|| {
        "llama-server.exe not found. Enable syki-decision/syki-ghost once or place llama-server.exe in <data_dir>.".to_string()
    })?;

    spawn_idle_watcher();

    let mut st = server_state()
        .lock()
        .map_err(|_| "syki-lite server state mutex poisoned".to_string())?;

    if let Some(mut child) = st.child.take() {
        let alive = matches!(child.try_wait(), Ok(None));
        let same_model = st.model_path.as_ref() == Some(&model_path);
        if alive && same_model && st.port > 0 {
            st.child = Some(child);
            st.last_used = Instant::now();
            return Ok(format!("http://127.0.0.1:{}/v1", st.port));
        }
        let _ = child.kill();
        let _ = child.wait();
        st.port = 0;
        st.model_path = None;
    }

    let port = find_free_port()?;
    let args = build_server_args(&model_path, port);
    let mut cmd = Command::new(&runtime_path);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn llama-server.exe: {e}"))?;
    if let Err(err) = wait_for_health(port, HEALTH_POLL_TIMEOUT_MS) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(err);
    }

    st.child = Some(child);
    st.port = port;
    st.last_used = Instant::now();
    st.model_path = Some(model_path);
    Ok(format!("http://127.0.0.1:{port}/v1"))
}

/// Explicitly stops the running `syki-lite` sidecar if active.
pub fn stop_lite_server() {
    if let Ok(mut st) = server_state().lock() {
        if let Some(mut child) = st.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        st.port = 0;
        st.model_path = None;
    }
}

/// Returns installation & running status for `syki-lite` models and runtime.
pub fn get_lite_status(data_dir: Option<&Path>) -> Value {
    let runtime_path = resolve_lite_runtime_path(data_dir);
    let v3_path = resolve_lite_model_path("syki-lite-v3", data_dir)
        .filter(|p| p.file_name().and_then(|n| n.to_str()) == Some("syki-lite-v3-Q4_K_M.gguf"));
    let v4_path = resolve_lite_model_path("syki-lite-v4", data_dir)
        .filter(|p| p.file_name().and_then(|n| n.to_str()) == Some("syki-lite-v4-Q4_K_M.gguf"));
    let v5_path = resolve_lite_model_path("syki-lite-v5", data_dir).filter(|p| {
        matches!(
            p.file_name().and_then(|n| n.to_str()),
            Some("syki-lite-v5-qwen3-Q4_K_M.gguf" | "syki-lite-v5-Q4_K_M.gguf")
        )
    });
    let running = server_state()
        .lock()
        .ok()
        .map(|st| st.child.is_some())
        .unwrap_or(false);
    json!({
        "runtimeInstalled": runtime_path.is_some(),
        "v3Installed": v3_path.is_some(),
        "v4Installed": v4_path.is_some(),
        "v5Installed": v5_path.is_some(),
        "v3Path": v3_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "v4Path": v4_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "v5Path": v5_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "installing": LITE_INSTALL_IN_PROGRESS.load(Ordering::Acquire),
        "running": running,
    })
}

pub fn cancel_lite_install() {
    LITE_INSTALL_CANCELLED.store(true, Ordering::Release);
}

pub fn resolve_download_filename(model: &str) -> &'static str {
    let lower = model.trim().to_ascii_lowercase();
    if lower.contains("v5") {
        "syki-lite-v5-qwen3-Q4_K_M.gguf"
    } else if lower.contains("v4") {
        "syki-lite-v4-Q4_K_M.gguf"
    } else {
        "syki-lite-v3-Q4_K_M.gguf"
    }
}

fn resolve_hf_token(explicit_token: &str) -> Option<String> {
    let t = explicit_token.trim();
    if !t.is_empty() && t.starts_with("hf_") {
        return Some(t.to_string());
    }
    if let Ok(env_tok) = std::env::var("HF_TOKEN") {
        let et = env_tok.trim();
        if !et.is_empty() {
            return Some(et.to_string());
        }
    }
    if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        let p = PathBuf::from(home).join(".cache").join("huggingface").join("token");
        if let Ok(raw) = std::fs::read_to_string(p) {
            let rt = raw.trim();
            if !rt.is_empty() {
                return Some(rt.to_string());
            }
        }
    }
    if let Some(embedded) = option_env!("SYKI_LITE_HF_TOKEN") {
        let et = embedded.trim();
        if !et.is_empty() {
            return Some(et.to_string());
        }
    }
    None
}

fn download_stream_to_file<F>(
    url: &str,
    dest: &Path,
    bearer_token: Option<&str>,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u64, u64),
{
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(60))
        .build();
    let mut req = agent.get(url).set("User-Agent", "syki-lite-installer/1.0");
    if let Some(tok) = bearer_token {
        req = req.set("Authorization", &format!("Bearer {tok}"));
    }
    let resp = match req.call() {
        Ok(r) => r,
        Err(ureq::Error::Status(code, _)) if code == 401 || code == 403 => {
            return Err("認証エラー (401/403): Private リポジトリのため Hugging Face Token (hf_...) を API Key 欄または HF_TOKEN に設定してください".to_string());
        }
        Err(e) => return Err(format!("ダウンロード接続エラー: {e}")),
    };

    let total = resp
        .header("Content-Length")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(LITE_DEFAULT_MODEL_SIZE);
    let tmp = dest.with_extension("gguf.part");
    if let Some(parent) = tmp.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    let mut reader = resp.into_reader();
    let mut out = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
    let mut buf = [0u8; 65536];
    let mut done = 0u64;
    let mut last_emit = Instant::now();

    loop {
        if LITE_INSTALL_CANCELLED.load(Ordering::Acquire) {
            drop(out);
            let _ = std::fs::remove_file(&tmp);
            return Err("__CANCELED__".to_string());
        }
        let n = reader.read(&mut buf).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("読み込みエラー: {e}")
        })?;
        if n == 0 {
            break;
        }
        out.write_all(&buf[..n]).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("書き込みエラー: {e}")
        })?;
        done += n as u64;
        if last_emit.elapsed() >= Duration::from_millis(250) {
            on_progress(done, total);
            last_emit = Instant::now();
        }
    }
    out.flush().map_err(|e| e.to_string())?;
    drop(out);
    if dest.exists() {
        let _ = std::fs::remove_file(dest);
    }
    std::fs::rename(&tmp, dest).map_err(|e| e.to_string())?;
    on_progress(done, done.max(total));
    Ok(())
}

/// Downloads `llama-server.exe` (if missing) and the selected `syki-lite` GGUF model to `<data_dir>/models/`.
pub fn install_lite_async(
    data_dir: PathBuf,
    model: String,
    hf_token: String,
    req_id: String,
    sender: Option<EventSender>,
) {
    if LITE_INSTALL_IN_PROGRESS
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        if let Some(ref tx) = sender {
            tx(RpcEvent {
                topic: "lite:install".to_string(),
                payload: json!({
                    "reqId": req_id, "stage": "init", "state": "error",
                    "done": 0, "total": 0, "message": "既にダウンロードが進行中です"
                }),
            });
        }
        return;
    }

    LITE_INSTALL_CANCELLED.store(false, Ordering::Release);
    std::thread::spawn(move || {
        struct ResetGuard;
        impl Drop for ResetGuard {
            fn drop(&mut self) {
                LITE_INSTALL_IN_PROGRESS.store(false, Ordering::Release);
            }
        }
        let _guard = ResetGuard;

        let emit = |stage: &str, state: &str, done: u64, total: u64, message: &str| {
            if let Some(ref tx) = sender {
                tx(RpcEvent {
                    topic: "lite:install".to_string(),
                    payload: json!({
                        "reqId": req_id, "stage": stage, "state": state,
                        "done": done, "total": total, "message": message
                    }),
                });
            }
        };

        let models_dir = data_dir.join("models");
        if let Err(e) = std::fs::create_dir_all(&models_dir) {
            emit("init", "error", 0, 0, &e.to_string());
            return;
        }

        // 1. Ensure llama-server.exe exists (verified against pinned GHOST_RUNTIME_SHA256)
        if resolve_lite_runtime_path(Some(&data_dir)).is_none() {
            emit("runtime", "progress", 0, GHOST_RUNTIME_SIZE, "llama-server.exe");
            match crate::verified_download::download_and_extract_verified_zip(
                GHOST_RUNTIME_URL,
                GHOST_RUNTIME_SHA256,
                GHOST_RUNTIME_SIZE,
                "syki-lite-installer/1.0",
                &LITE_INSTALL_CANCELLED,
                &models_dir,
                &["llama-server.exe", "*.dll", "LICENSE*"],
                |done, total| {
                    let tot = if total > 0 { total } else { GHOST_RUNTIME_SIZE };
                    emit("runtime", "progress", done, tot, "llama-server.exe");
                },
            ) {
                Ok(()) => {}
                Err(e) if e == "__CANCELED__" => {
                    emit("runtime", "canceled", 0, GHOST_RUNTIME_SIZE, "");
                    return;
                }
                Err(e) => {
                    emit("runtime", "error", 0, 0, &format!("llama-server 取得失敗: {e}"));
                    return;
                }
            }
        }

        // 2. Download target GGUF if missing
        let filename = resolve_download_filename(&model);
        let dest = models_dir.join(filename);
        if !dest.is_file() {
            let url = format!("{LITE_HF_REPO_BASE}/{filename}");
            let token = resolve_hf_token(&hf_token);
            emit("model", "progress", 0, LITE_DEFAULT_MODEL_SIZE, filename);
            match download_stream_to_file(&url, &dest, token.as_deref(), |d, t| {
                emit("model", "progress", d, t, filename);
            }) {
                Ok(()) => {}
                Err(e) if e == "__CANCELED__" => {
                    emit("model", "canceled", 0, 0, "");
                    return;
                }
                Err(e) => {
                    emit("model", "error", 0, 0, &e);
                    return;
                }
            }
        }

        emit("done", "completed", 1, 1, filename);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_detection_matches_provider_and_scheme() {
        assert!(is_syki_lite_target("syki-lite", ""));
        assert!(is_syki_lite_target("custom", "syki-lite://local"));
        assert!(!is_syki_lite_target("ollama", "http://localhost:11434"));
    }

    #[test]
    fn model_candidates_prioritize_requested_version() {
        let v5 = model_filename_candidates("syki-lite-v5");
        assert_eq!(v5[0], "syki-lite-v5-qwen3-Q4_K_M.gguf");
        let v4 = model_filename_candidates("syki-lite-v4");
        assert_eq!(v4[0], "syki-lite-v4-Q4_K_M.gguf");
        let v3 = model_filename_candidates("syki-lite-v3");
        assert_eq!(v3[0], "syki-lite-v3-Q4_K_M.gguf");
    }

    #[test]
    fn server_args_enforce_low_ram_and_skip_chat_parsing() {
        let args = build_server_args(Path::new("C:/models/syki-lite-v3-Q4_K_M.gguf"), 19999);
        assert!(args.windows(2).any(|w| w == ["-np", "1"]));
        assert!(args.windows(2).any(|w| w == ["-c", "2048"]));
        assert!(args.windows(2).any(|w| w == ["-ngl", "0"]));
        assert!(args.contains(&"--skip-chat-parsing".to_string()));
    }

    #[test]
    fn download_filename_and_status_work() {
        assert_eq!(resolve_download_filename("syki-lite-v5"), "syki-lite-v5-qwen3-Q4_K_M.gguf");
        assert_eq!(resolve_download_filename("syki-lite-v4"), "syki-lite-v4-Q4_K_M.gguf");
        assert_eq!(resolve_download_filename("syki-lite-v3"), "syki-lite-v3-Q4_K_M.gguf");
        let st = get_lite_status(None);
        assert!(st.get("runtimeInstalled").is_some());
        assert!(st.get("v3Installed").is_some());
        assert!(st.get("v5Installed").is_some());
    }

    #[test]
    fn resolve_lite_runtime_path_restricts_to_trusted_dirs() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-lite-rt-dirs-{nanos}"));
        let data_dir = root.join("data");
        let models_dir = data_dir.join("models");
        std::fs::create_dir_all(&models_dir).unwrap();

        let bin_name = if cfg!(windows) { "llama-server.exe" } else { "llama-server" };

        // Untrusted directory outside app-owned subdirs must not be included
        let dirs = trusted_runtime_dirs(Some(&data_dir));
        assert!(dirs.contains(&data_dir.join("models")));
        assert!(dirs.contains(&data_dir.join("decision")));
        assert!(dirs.contains(&data_dir.join("ghost")));
        if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
            let hp = PathBuf::from(home);
            assert!(
                !dirs.contains(&hp),
                "trusted_runtime_dirs must not include USERPROFILE/HOME root"
            );
        }

        // Placing runtime in <data_dir>/models resolves it
        let trusted_bin = models_dir.join(bin_name);
        std::fs::write(&trusted_bin, b"stub-runtime").unwrap();
        assert_eq!(resolve_lite_runtime_path(Some(&data_dir)), Some(trusted_bin));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn lite_runtime_downloader_rejects_corrupted_bytes_without_extracting() {
        use std::io::Cursor;
        use std::time::{SystemTime, UNIX_EPOCH};

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-lite-corrupt-zip-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let cancel = AtomicBool::new(false);

        let corrupted_bytes = b"PK\x03\x04corrupted-llama-server-archive";
        let mut cursor = Cursor::new(corrupted_bytes.as_slice());
        let err = crate::verified_download::verify_and_extract_zip_from_reader(
            &mut cursor,
            GHOST_RUNTIME_SHA256,
            corrupted_bytes.len() as u64,
            &cancel,
            &dir,
            &["llama-server.exe", "*.dll", "LICENSE*"],
            |_, _| {},
        )
        .unwrap_err();
        assert!(
            err.contains("SHA-256 verification failed"),
            "expected SHA-256 mismatch error, got: {err}"
        );
        assert!(
            !dir.join("llama-server.exe").exists(),
            "llama-server.exe must not be written when archive SHA-256 mismatches"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
