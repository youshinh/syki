//! Managed local `syki-lite` sidecar runtime (`syki-lite://local`).
//!
//! Provides zero-config on-demand startup, low-RAM defaults (`-np 1 -c 2048 --skip-chat-parsing`),
//! and automatic 5-minute idle sleep so `llama-server.exe` consumes 0 MB when idle.

use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::ghost::{GHOST_RUNTIME_SHA256, GHOST_RUNTIME_SIZE, GHOST_RUNTIME_URL};
use crate::model_installer::{self, InstallState, StepError, VerifiedZipStep};
use crate::rpc_dispatch::EventSender;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

pub const LITE_PRESET_BASE_URL: &str = "syki-lite://local";
pub const LITE_HF_REPO_BASE: &str = "https://huggingface.co/youshinh/syki-lite/resolve/main";
pub const LITE_DEFAULT_MODEL_SIZE: u64 = 2_280_000_000;

pub const LITE_V5_MODEL_FILE: &str = "syki-lite-v5-qwen3-Q4_K_M.gguf";
pub const LITE_V5_MODEL_SHA256: &str =
    "074e7a141f89ec114612fdfda5b63f42c456f23b476310331cb1a72b4b3d6ce6";
pub const LITE_V5_MODEL_SIZE: u64 = 2_497_278_912;

pub const LITE_V4_MODEL_FILE: &str = "syki-lite-v4-Q4_K_M.gguf";
pub const LITE_V4_MODEL_SHA256: &str =
    "9da519f12900b80da2e7db6d801da24eae112105f87440d09d184987f768ae98";
pub const LITE_V4_MODEL_SIZE: u64 = 2_279_667_072;

pub const LITE_V3_MODEL_FILE: &str = "syki-lite-v3-Q4_K_M.gguf";
pub const LITE_V3_MODEL_SHA256: &str =
    "ffedd2df1a0b29bc49ef17abfb353f7d0f72cbe2e50d981f2d3836566defc3f0";
pub const LITE_V3_MODEL_SIZE: u64 = 2_279_667_072;

pub const DIAGRAM_PRESET_BASE_URL: &str = "syki-diagram://local";
pub const DIAGRAM_HF_REPO_BASE: &str = "https://huggingface.co/youshinh/syki-diagram/resolve/main";
pub const DIAGRAM_MODEL_FILE: &str = "syki-diagram-v2-qwen35-0.8b-Q4_K_M.gguf";
pub const DIAGRAM_MODEL_SHA256: &str =
    "9a39c981d56bfa6233a101c170a04290a5cef1ce7f46a321c6e5f777fa4542cc";
pub const DIAGRAM_MODEL_SIZE: u64 = 534_701_728;
pub const DIAGRAM_DEFAULT_CTX: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LiteModelDownloadSpec {
    pub repo_base: &'static str,
    pub filename: &'static str,
    pub sha256: &'static str,
    pub expected_size: u64,
}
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
    generation: u64,
}

static IDLE_WATCHER_STARTED: AtomicBool = AtomicBool::new(false);
static INSTALL_STATE: InstallState = InstallState::new();
static STOP_GENERATION: AtomicU64 = AtomicU64::new(0);

fn server_state() -> &'static Mutex<LiteServerState> {
    static STATE: OnceLock<Mutex<LiteServerState>> = OnceLock::new();
    STATE.get_or_init(|| {
        Mutex::new(LiteServerState {
            child: None,
            port: 0,
            last_used: Instant::now(),
            model_path: None,
            generation: 0,
        })
    })
}

fn startup_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn terminate_child(mut child: Child) {
    let _ = child.kill();
    let _ = child.wait();
}

struct ChildCleanupGuard(Option<Child>);

impl ChildCleanupGuard {
    fn new(child: Child) -> Self {
        Self(Some(child))
    }

    fn as_mut(&mut self) -> Option<&mut Child> {
        self.0.as_mut()
    }

    fn take(&mut self) -> Option<Child> {
        self.0.take()
    }
}

impl Drop for ChildCleanupGuard {
    fn drop(&mut self) {
        if let Some(child) = self.0.take() {
            terminate_child(child);
        }
    }
}

/// Returns `true` when the config targets the managed `syki-lite://local` or `syki-diagram://local` sidecar.
pub fn is_syki_lite_target(provider: &str, base_url: &str) -> bool {
    let p = provider.trim().to_ascii_lowercase();
    if p == "syki-lite" || p == "syki-diagram" {
        return true;
    }
    let b = base_url.trim().to_ascii_lowercase();
    b == LITE_PRESET_BASE_URL
        || b.starts_with("syki-lite://")
        || b == DIAGRAM_PRESET_BASE_URL
        || b.starts_with("syki-diagram://")
}

/// Returns candidate GGUF filenames in preference order for the requested model identifier.
pub fn model_filename_candidates(model: &str) -> Vec<String> {
    let m = model.trim();
    let lower = m.to_ascii_lowercase();
    if lower.ends_with(".gguf") {
        return vec![m.to_string()];
    }
    if lower.contains("diagram") {
        return vec![DIAGRAM_MODEL_FILE.to_string()];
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
            dirs.push(if sub.is_empty() {
                dd.to_path_buf()
            } else {
                dd.join(sub)
            });
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            for sub in subdirs {
                dirs.push(if sub.is_empty() {
                    exe_dir.to_path_buf()
                } else {
                    exe_dir.join(sub)
                });
            }
        }
    }
    if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        let hp = PathBuf::from(home);
        for sub in subdirs {
            dirs.push(if sub.is_empty() {
                hp.clone()
            } else {
                hp.join(sub)
            });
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
    let bin_name = if cfg!(windows) {
        "llama-server.exe"
    } else {
        "llama-server"
    };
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
    let is_diagram = match model_path.file_name().and_then(|n| n.to_str()) {
        Some(name) => name.to_ascii_lowercase().contains("syki-diagram"),
        None => false,
    };
    let ctx_size = if is_diagram {
        DIAGRAM_DEFAULT_CTX
    } else {
        LITE_DEFAULT_CTX
    };
    let alias = if is_diagram {
        "syki-diagram"
    } else {
        "syki-lite"
    };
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
        ctx_size.to_string(),
        "--skip-chat-parsing".to_string(),
        "--alias".to_string(),
        alias.to_string(),
    ]
}

fn find_free_port() -> Result<u16, String> {
    let listener =
        TcpListener::bind("127.0.0.1:0").map_err(|e| format!("bind port failed: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("local_addr failed: {e}"))?
        .port();
    Ok(port)
}

fn wait_for_health(
    child: &mut Child,
    port: u16,
    timeout_ms: u64,
    start_gen: u64,
) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let url = format!("http://127.0.0.1:{port}/health");
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_millis(800)))
        .build()
        .into();
    loop {
        if STOP_GENERATION.load(Ordering::Acquire) != start_gen {
            return Err("syki-lite sidecar startup cancelled".to_string());
        }
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!(
                "syki-lite sidecar exited early with status {status}"
            ));
        }
        if Instant::now() >= deadline {
            break;
        }
        if let Ok(resp) = agent.get(&url).call() {
            if resp.status() == 200 {
                return Ok(());
            }
        }
        if STOP_GENERATION.load(Ordering::Acquire) != start_gen {
            return Err("syki-lite sidecar startup cancelled".to_string());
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
        let child_to_kill = {
            let mut st = match server_state().lock() {
                Ok(g) => g,
                Err(_) => continue,
            };
            if let Some(mut child) = st.child.take() {
                if let Ok(Some(_)) = child.try_wait() {
                    st.port = 0;
                    st.model_path = None;
                    None
                } else if st.last_used.elapsed() >= Duration::from_secs(LITE_IDLE_SLEEP_SECS) {
                    st.port = 0;
                    st.model_path = None;
                    Some(child)
                } else {
                    st.child = Some(child);
                    None
                }
            } else {
                None
            }
        };
        if let Some(child) = child_to_kill {
            terminate_child(child);
        }
    });
}

fn try_reuse_running_server(model_path: &Path) -> Result<Option<String>, String> {
    let mut st = server_state()
        .lock()
        .map_err(|_| "syki-lite server state mutex poisoned".to_string())?;
    if let Some(ref mut child) = st.child {
        let alive = matches!(child.try_wait(), Ok(None));
        let same_model = st.model_path.as_deref() == Some(model_path);
        if alive && same_model && st.port > 0 {
            st.last_used = Instant::now();
            return Ok(Some(format!("http://127.0.0.1:{}/v1", st.port)));
        }
    }
    Ok(None)
}

fn ensure_lite_server_with<S, W>(
    model_path: PathBuf,
    mut spawn_child: S,
    mut wait_health: W,
) -> Result<String, String>
where
    S: FnMut(&Path, u16) -> Result<Child, String>,
    W: FnMut(&mut Child, u16, u64) -> Result<(), String>,
{
    if let Some(url) = try_reuse_running_server(&model_path)? {
        return Ok(url);
    }

    let _startup_guard = startup_lock().lock().unwrap_or_else(|e| e.into_inner());

    let (start_gen, old_child) = {
        let mut st = server_state()
            .lock()
            .map_err(|_| "syki-lite server state mutex poisoned".to_string())?;
        if let Some(ref mut child) = st.child {
            let alive = matches!(child.try_wait(), Ok(None));
            let same_model = st.model_path.as_deref() == Some(model_path.as_path());
            if alive && same_model && st.port > 0 {
                st.last_used = Instant::now();
                return Ok(format!("http://127.0.0.1:{}/v1", st.port));
            }
        }
        let old_child = st.child.take();
        st.port = 0;
        st.model_path = None;
        (st.generation, old_child)
    };

    if let Some(old) = old_child {
        terminate_child(old);
    }

    if STOP_GENERATION.load(Ordering::Acquire) != start_gen {
        return Err("syki-lite sidecar startup cancelled".to_string());
    }

    let port = find_free_port()?;
    let child = spawn_child(&model_path, port)?;
    let mut child_guard = ChildCleanupGuard::new(child);

    {
        let child_ref = child_guard
            .as_mut()
            .expect("child_guard must hold spawned child");
        wait_health(child_ref, port, start_gen)?;
    }

    let cancelled = {
        let mut st = server_state()
            .lock()
            .map_err(|_| "syki-lite server state mutex poisoned".to_string())?;
        if st.generation != start_gen {
            true
        } else {
            st.child = child_guard.take();
            st.port = port;
            st.last_used = Instant::now();
            st.model_path = Some(model_path);
            false
        }
    };

    if cancelled {
        drop(child_guard);
        return Err("syki-lite sidecar startup cancelled".to_string());
    }

    Ok(format!("http://127.0.0.1:{port}/v1"))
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

    ensure_lite_server_with(
        model_path,
        |model_path, port| {
            let args = build_server_args(model_path, port);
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
            cmd.spawn()
                .map_err(|e| format!("failed to spawn llama-server.exe: {e}"))
        },
        |child, port, start_gen| wait_for_health(child, port, HEALTH_POLL_TIMEOUT_MS, start_gen),
    )
}

/// Explicitly stops the running `syki-lite` sidecar if active.
pub fn stop_lite_server() {
    let child_to_stop = if let Ok(mut st) = server_state().lock() {
        st.generation = st.generation.wrapping_add(1);
        STOP_GENERATION.store(st.generation, Ordering::Release);
        st.port = 0;
        st.model_path = None;
        st.child.take()
    } else {
        None
    };
    if let Some(child) = child_to_stop {
        terminate_child(child);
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
    let diagram_path = resolve_lite_model_path("syki-diagram", data_dir)
        .filter(|p| p.file_name().and_then(|n| n.to_str()) == Some(DIAGRAM_MODEL_FILE));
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
        "diagramInstalled": diagram_path.is_some(),
        "v3Path": v3_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "v4Path": v4_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "v5Path": v5_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "diagramPath": diagram_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "installing": INSTALL_STATE.is_in_progress(),
        "running": running,
    })
}

pub fn cancel_lite_install() {
    INSTALL_STATE.cancel();
}

pub fn resolve_download_spec(model: &str) -> LiteModelDownloadSpec {
    let lower = model.trim().to_ascii_lowercase();
    if lower.contains("diagram") {
        LiteModelDownloadSpec {
            repo_base: DIAGRAM_HF_REPO_BASE,
            filename: DIAGRAM_MODEL_FILE,
            sha256: DIAGRAM_MODEL_SHA256,
            expected_size: DIAGRAM_MODEL_SIZE,
        }
    } else if lower.contains("v5") {
        LiteModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V5_MODEL_FILE,
            sha256: LITE_V5_MODEL_SHA256,
            expected_size: LITE_V5_MODEL_SIZE,
        }
    } else if lower.contains("v4") {
        LiteModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V4_MODEL_FILE,
            sha256: LITE_V4_MODEL_SHA256,
            expected_size: LITE_V4_MODEL_SIZE,
        }
    } else {
        LiteModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V3_MODEL_FILE,
            sha256: LITE_V3_MODEL_SHA256,
            expected_size: LITE_V3_MODEL_SIZE,
        }
    }
}

pub fn resolve_download_filename(model: &str) -> &'static str {
    resolve_download_spec(model).filename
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
        let p = PathBuf::from(home)
            .join(".cache")
            .join("huggingface")
            .join("token");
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

fn is_auth_status_error(err: &str) -> bool {
    err.contains("HTTP 401") || err.contains("HTTP 403")
}

fn download_verified_lite_model<F>(
    url: &str,
    expected_sha256: &str,
    expected_size: u64,
    dest: &Path,
    bearer_token: Option<&str>,
    cancel_flag: &AtomicBool,
    on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u64, u64),
{
    let tmp = dest.with_extension("gguf.part");
    if let Some(parent) = tmp.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    match crate::verified_download::download_verified_with_bearer(
        url,
        expected_sha256,
        expected_size,
        "syki-lite-installer/1.0",
        bearer_token,
        cancel_flag,
        Some(&tmp),
        on_progress,
    ) {
        Ok(_) => model_installer::replace_file_from_temp(&tmp, dest),
        Err(e) if e == model_installer::CANCELED_SENTINEL => Err(e),
        Err(e) if is_auth_status_error(&e) => Err(
            "認証エラー (401/403): Private リポジトリのため Hugging Face Token (hf_...) を API Key 欄または HF_TOKEN に設定してください"
                .to_string(),
        ),
        Err(e) => Err(e),
    }
}

/// Downloads `llama-server.exe` (if missing) and the selected `syki-lite` GGUF model to `<data_dir>/models/`.
pub fn install_lite_async(
    data_dir: PathBuf,
    model: String,
    hf_token: String,
    req_id: String,
    sender: Option<EventSender>,
) {
    let models_dir = data_dir.join("models");
    model_installer::spawn_install(
        &INSTALL_STATE,
        "lite:install",
        "既にダウンロードが進行中です",
        req_id,
        sender,
        models_dir,
        move |ctx| {
            // 1. Ensure llama-server.exe exists (verified against pinned GHOST_RUNTIME_SHA256)
            if resolve_lite_runtime_path(Some(&data_dir)).is_none() {
                ctx.emit(
                    "runtime",
                    "progress",
                    0,
                    GHOST_RUNTIME_SIZE,
                    "llama-server.exe",
                );
                match ctx.download_verified_zip(
                    &VerifiedZipStep {
                        url: GHOST_RUNTIME_URL,
                        expected_sha256: GHOST_RUNTIME_SHA256,
                        expected_size: GHOST_RUNTIME_SIZE,
                        user_agent: "syki-lite-installer/1.0",
                        patterns: &["llama-server.exe", "*.dll", "LICENSE*"],
                    },
                    |done, total| {
                        let tot = if total > 0 { total } else { GHOST_RUNTIME_SIZE };
                        ctx.emit("runtime", "progress", done, tot, "llama-server.exe");
                    },
                ) {
                    Ok(()) => {}
                    Err(StepError::Canceled) => {
                        ctx.emit("runtime", "canceled", 0, GHOST_RUNTIME_SIZE, "");
                        return;
                    }
                    Err(StepError::Failed(e)) => {
                        ctx.emit(
                            "runtime",
                            "error",
                            0,
                            0,
                            &format!("llama-server 取得失敗: {e}"),
                        );
                        return;
                    }
                }
            }

            // 2. Download target GGUF if missing (verified against pinned SHA-256)
            let spec = resolve_download_spec(&model);
            let dest = ctx.dir().join(spec.filename);
            if !dest.is_file() {
                let url = format!("{}/{}", spec.repo_base, spec.filename);
                let token = resolve_hf_token(&hf_token);
                ctx.emit("model", "progress", 0, spec.expected_size, spec.filename);
                if let Err(e) = download_verified_lite_model(
                    &url,
                    spec.sha256,
                    spec.expected_size,
                    &dest,
                    token.as_deref(),
                    ctx.cancel_flag(),
                    |d, t| {
                        let tot = if t > 0 { t } else { spec.expected_size };
                        ctx.emit("model", "progress", d, tot, spec.filename);
                    },
                ) {
                    ctx.emit_step_error("model", 0, 0, &e);
                    return;
                }
            }

            ctx.emit("done", "completed", 1, 1, spec.filename);
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_detection_matches_provider_and_scheme() {
        assert!(is_syki_lite_target("syki-lite", ""));
        assert!(is_syki_lite_target("custom", "syki-lite://local"));
        assert!(is_syki_lite_target("syki-diagram", ""));
        assert!(is_syki_lite_target("custom", "syki-diagram://local"));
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

        let diag_args = build_server_args(
            Path::new("C:/models/syki-diagram-v2-qwen35-0.8b-Q4_K_M.gguf"),
            19999,
        );
        assert!(diag_args.windows(2).any(|w| w == ["-c", "4096"]));
        assert!(diag_args
            .windows(2)
            .any(|w| w == ["--alias", "syki-diagram"]));
    }

    #[test]
    fn download_filename_and_status_work() {
        assert_eq!(
            resolve_download_filename("syki-lite-v5"),
            "syki-lite-v5-qwen3-Q4_K_M.gguf"
        );
        assert_eq!(
            resolve_download_filename("syki-lite-v4"),
            "syki-lite-v4-Q4_K_M.gguf"
        );
        assert_eq!(
            resolve_download_filename("syki-lite-v3"),
            "syki-lite-v3-Q4_K_M.gguf"
        );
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

        let bin_name = if cfg!(windows) {
            "llama-server.exe"
        } else {
            "llama-server"
        };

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
        assert_eq!(
            resolve_lite_runtime_path(Some(&data_dir)),
            Some(trusted_bin)
        );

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

    fn test_serial_lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| Mutex::new(()))
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    struct StopOnDrop;
    impl Drop for StopOnDrop {
        fn drop(&mut self) {
            stop_lite_server();
        }
    }

    fn spawn_dummy_child() -> Result<Child, String> {
        #[cfg(windows)]
        let mut cmd = {
            let mut c = Command::new("ping");
            c.args(["-n", "30", "127.0.0.1"]);
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            c.creation_flags(CREATE_NO_WINDOW);
            c
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut c = Command::new("sleep");
            c.arg("30");
            c
        };
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to spawn dummy child: {e}"))
    }

    #[test]
    fn get_lite_status_does_not_block_during_slow_startup() {
        use std::sync::{Arc, Barrier};

        let _serial = test_serial_lock();
        stop_lite_server();
        let _cleanup = StopOnDrop;

        let poll_started = Arc::new(Barrier::new(2));
        let poll_started_bg = Arc::clone(&poll_started);
        let model_path = PathBuf::from("test-nonblocking-status.gguf");

        let handle = std::thread::spawn(move || {
            ensure_lite_server_with(
                model_path,
                |_, _| spawn_dummy_child(),
                |_, _, _| {
                    poll_started_bg.wait();
                    std::thread::sleep(Duration::from_millis(500));
                    Ok(())
                },
            )
        });

        poll_started.wait();
        let t0 = Instant::now();
        let status = get_lite_status(None);
        let elapsed = t0.elapsed();

        assert!(
            elapsed < Duration::from_millis(50),
            "get_lite_status blocked for {:?} during 500ms startup poll (expected < 50ms)",
            elapsed
        );
        assert_eq!(status.get("running").and_then(|v| v.as_bool()), Some(false));

        let url = handle.join().expect("startup thread panicked").unwrap();
        assert!(url.starts_with("http://127.0.0.1:") && url.ends_with("/v1"));
        assert_eq!(
            get_lite_status(None)
                .get("running")
                .and_then(|v| v.as_bool()),
            Some(true)
        );
    }

    #[test]
    fn concurrent_ensure_lite_server_spawns_only_once_and_shares_url() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::{Arc, Barrier};

        let _serial = test_serial_lock();
        stop_lite_server();
        let _cleanup = StopOnDrop;

        let spawn_count = Arc::new(AtomicUsize::new(0));
        let start_barrier = Arc::new(Barrier::new(2));
        let model_path = PathBuf::from("test-concurrent-spawn.gguf");

        let mut handles = Vec::new();
        for _ in 0..2 {
            let spawn_count = Arc::clone(&spawn_count);
            let barrier = Arc::clone(&start_barrier);
            let mp = model_path.clone();
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                ensure_lite_server_with(
                    mp,
                    |_, _| {
                        spawn_count.fetch_add(1, Ordering::SeqCst);
                        spawn_dummy_child()
                    },
                    |_, _, _| {
                        std::thread::sleep(Duration::from_millis(150));
                        Ok(())
                    },
                )
            }));
        }

        let url1 = handles
            .remove(0)
            .join()
            .expect("thread 1 panicked")
            .unwrap();
        let url2 = handles
            .remove(0)
            .join()
            .expect("thread 2 panicked")
            .unwrap();
        assert_eq!(
            url1, url2,
            "both concurrent callers must receive the same URL"
        );
        assert_eq!(
            spawn_count.load(Ordering::SeqCst),
            1,
            "concurrent cold starts must spawn only one child process"
        );
    }

    #[test]
    fn stop_lite_server_during_startup_cancels_and_cleans_up_child() {
        use std::sync::{Arc, Barrier};

        let _serial = test_serial_lock();
        stop_lite_server();
        let _cleanup = StopOnDrop;

        let poll_started = Arc::new(Barrier::new(2));
        let poll_started_bg = Arc::clone(&poll_started);
        let child_pid = Arc::new(std::sync::atomic::AtomicU32::new(0));
        let child_pid_bg = Arc::clone(&child_pid);
        let model_path = PathBuf::from("test-stop-during-startup.gguf");

        let handle = std::thread::spawn(move || {
            ensure_lite_server_with(
                model_path,
                |_, _| {
                    let c = spawn_dummy_child()?;
                    child_pid_bg.store(c.id(), Ordering::Release);
                    Ok(c)
                },
                |_, _, start_gen| {
                    poll_started_bg.wait();
                    let deadline = Instant::now() + Duration::from_millis(500);
                    while Instant::now() < deadline {
                        if STOP_GENERATION.load(Ordering::Acquire) != start_gen {
                            return Err("syki-lite sidecar startup cancelled".to_string());
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Ok(())
                },
            )
        });

        poll_started.wait();
        let t0 = Instant::now();
        stop_lite_server();
        let stop_elapsed = t0.elapsed();

        assert!(
            stop_elapsed < Duration::from_millis(50),
            "stop_lite_server blocked for {:?} during startup (expected < 50ms)",
            stop_elapsed
        );

        let result = handle.join().expect("startup thread panicked");
        assert!(
            result.is_err(),
            "startup must return cancelled error when stop_lite_server is called mid-startup"
        );
        assert!(
            child_pid.load(Ordering::Acquire) > 0,
            "dummy child should have been spawned before cancellation"
        );

        let st = server_state().lock().unwrap();
        assert!(
            st.child.is_none(),
            "server_state must hold no child after cancelled startup"
        );
        assert_eq!(st.port, 0);
        assert!(st.model_path.is_none());
    }

    #[test]
    fn stop_lite_server_after_poll_but_before_commit_discards_child() {
        use std::sync::{Arc, Barrier};

        let _serial = test_serial_lock();
        stop_lite_server();
        let _cleanup = StopOnDrop;

        let poll_started = Arc::new(Barrier::new(2));
        let stop_done = Arc::new(Barrier::new(2));
        let poll_started_bg = Arc::clone(&poll_started);
        let stop_done_bg = Arc::clone(&stop_done);
        let model_path = PathBuf::from("test-stop-before-commit.gguf");

        let handle = std::thread::spawn(move || {
            ensure_lite_server_with(
                model_path,
                |_, _| spawn_dummy_child(),
                |_, _, _| {
                    poll_started_bg.wait();
                    stop_done_bg.wait();
                    // Simulate poll returning Ok(()) right as stop_lite_server completed.
                    Ok(())
                },
            )
        });

        poll_started.wait();
        stop_lite_server();
        stop_done.wait();

        let result = handle.join().expect("startup thread panicked");
        assert!(
            result.is_err(),
            "post-poll generation check must reject commit after stop_lite_server"
        );
        let st = server_state().lock().unwrap();
        assert!(st.child.is_none());
        assert_eq!(st.port, 0);
        assert!(st.model_path.is_none());
    }

    #[test]
    fn lite_download_specs_have_valid_pinned_sha256_digests() {
        for model in ["syki-lite-v5", "syki-lite-v4", "syki-lite-v3", "syki-lite"] {
            let spec = resolve_download_spec(model);
            assert!(
                crate::verified_download::validate_sha256_hex(spec.sha256).is_ok(),
                "invalid pinned SHA-256 for {model}: {}",
                spec.sha256
            );
            assert!(
                spec.expected_size > 0,
                "expected_size must be > 0 for {model}"
            );
        }
        assert_eq!(
            resolve_download_spec("syki-lite-v5").filename,
            LITE_V5_MODEL_FILE
        );
        assert_eq!(
            resolve_download_spec("syki-lite-v4").filename,
            LITE_V4_MODEL_FILE
        );
        assert_eq!(
            resolve_download_spec("syki-lite-v3").filename,
            LITE_V3_MODEL_FILE
        );
        let diag_spec = resolve_download_spec("syki-diagram");
        assert!(crate::verified_download::validate_sha256_hex(diag_spec.sha256).is_ok());
        assert_eq!(diag_spec.filename, DIAGRAM_MODEL_FILE);
        assert_eq!(diag_spec.repo_base, DIAGRAM_HF_REPO_BASE);
        assert_eq!(diag_spec.expected_size, DIAGRAM_MODEL_SIZE);
    }

    #[test]
    fn lite_model_download_rejects_unverified_marker_and_cleans_up_part_file() {
        use std::io::{Read, Write};
        use std::time::{SystemTime, UNIX_EPOCH};

        let marker: &[u8] = b"SYKI_UNVERIFIED_GGUF_MARKER";
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req_buf = [0u8; 1024];
                let _ = stream.read(&mut req_buf);
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    marker.len()
                );
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.write_all(marker);
                let _ = stream.flush();
            }
        });

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let run_dir = std::env::temp_dir().join(format!("syki-lite-unverified-{nanos}"));
        std::fs::create_dir_all(&run_dir).unwrap();

        let spec = resolve_download_spec("syki-lite-v5");
        let dest = run_dir.join(spec.filename);
        let part = dest.with_extension("gguf.part");
        let url = format!("http://127.0.0.1:{port}/{}", spec.filename);
        let cancel = AtomicBool::new(false);

        let err = download_verified_lite_model(
            &url,
            spec.sha256,
            spec.expected_size,
            &dest,
            None,
            &cancel,
            |_, _| {},
        )
        .unwrap_err();
        assert!(
            err.contains("SHA-256 verification failed"),
            "expected SHA-256 verification failure, got: {err}"
        );
        assert!(
            !dest.exists(),
            "destination GGUF must not be created on digest mismatch"
        );
        assert!(
            !part.exists(),
            ".gguf.part must be cleaned up on digest mismatch"
        );

        let _ = server.join();
        let _ = std::fs::remove_dir_all(&run_dir);
    }

    #[test]
    fn lite_model_download_accepts_verified_bytes_forwards_bearer_and_maps_401_and_cancel() {
        use sha2::{Digest, Sha256};
        use std::io::{Read, Write};
        use std::time::{SystemTime, UNIX_EPOCH};

        let payload = b"verified-syki-lite-gguf-payload".to_vec();
        let mut hasher = Sha256::new();
        hasher.update(&payload);
        let expected_sha = format!("{:x}", hasher.finalize());

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server_payload = payload.clone();
        let server = std::thread::spawn(move || {
            let mut auth_header = None;
            for i in 0..2 {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut req_buf = [0u8; 2048];
                    let n = stream.read(&mut req_buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&req_buf[..n]).to_string();
                    if i == 0 {
                        auth_header = req
                            .lines()
                            .find(|l| l.to_ascii_lowercase().starts_with("authorization:"))
                            .map(|l| l.trim().to_string());
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            server_payload.len()
                        );
                        let _ = stream.write_all(header.as_bytes());
                        let _ = stream.write_all(&server_payload);
                    } else {
                        let resp =
                            "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = stream.write_all(resp.as_bytes());
                    }
                    let _ = stream.flush();
                }
            }
            auth_header
        });

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let run_dir = std::env::temp_dir().join(format!("syki-lite-verified-{nanos}"));
        std::fs::create_dir_all(&run_dir).unwrap();

        let url = format!("http://127.0.0.1:{port}/{LITE_V5_MODEL_FILE}");
        let cancel = AtomicBool::new(false);

        // 1. Matching digest + bearer token -> renamed into dest, .part removed
        let dest = run_dir.join(LITE_V5_MODEL_FILE);
        let part = dest.with_extension("gguf.part");
        download_verified_lite_model(
            &url,
            &expected_sha,
            payload.len() as u64,
            &dest,
            Some("hf_test_bearer_123"),
            &cancel,
            |_, _| {},
        )
        .expect("verified download should succeed");
        assert_eq!(std::fs::read(&dest).unwrap(), payload);
        assert!(!part.exists(), ".gguf.part must not remain after rename");

        // 2. HTTP 403 -> surfaces 401/403 auth guidance without creating dest or .part
        let dest_403 = run_dir.join(LITE_V4_MODEL_FILE);
        let part_403 = dest_403.with_extension("gguf.part");
        let err_403 = download_verified_lite_model(
            &url,
            &expected_sha,
            payload.len() as u64,
            &dest_403,
            None,
            &cancel,
            |_, _| {},
        )
        .unwrap_err();
        assert!(
            err_403.contains("401/403"),
            "expected 401/403 auth guidance, got: {err_403}"
        );
        assert!(!dest_403.exists());
        assert!(!part_403.exists());

        // 3. Cancellation -> returns CANCELED_SENTINEL without creating dest or .part
        let dest_cancel = run_dir.join(LITE_V3_MODEL_FILE);
        let part_cancel = dest_cancel.with_extension("gguf.part");
        cancel.store(true, Ordering::Release);
        let err_cancel = download_verified_lite_model(
            &url,
            &expected_sha,
            payload.len() as u64,
            &dest_cancel,
            None,
            &cancel,
            |_, _| {},
        )
        .unwrap_err();
        assert_eq!(err_cancel, model_installer::CANCELED_SENTINEL);
        assert!(!dest_cancel.exists());
        assert!(!part_cancel.exists());

        let auth = server.join().unwrap();
        assert_eq!(
            auth.as_deref().map(|s| s.to_ascii_lowercase()),
            Some("authorization: bearer hf_test_bearer_123".to_string())
        );

        let _ = std::fs::remove_dir_all(&run_dir);
    }
}
