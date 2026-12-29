//! Managed local `syki-lite` sidecar runtime (`syki-lite://local`).
//!
//! Provides zero-config on-demand startup, low-RAM defaults (`-np 1 -c 2048 --skip-chat-parsing`),
//! and automatic 5-minute idle sleep so `llama-server.exe` consumes 0 MB when idle.

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use serde_json::{json, Value};

pub use crate::llama_sidecar::SidecarLease;
use crate::llama_sidecar::{
    build_llama_server_command, has_vulkan_backend, LlamaServerCommandOptions, LlamaSidecar,
    SidecarConfig, CREATE_NO_WINDOW,
};
use crate::model_installer::{self, InstallState, LlamaRuntimeStep, LLAMA_RUNTIME_SIZE};
use crate::rpc_dispatch::EventSender;

pub const LITE_PRESET_BASE_URL: &str = "syki-lite://local";
pub const LITE_HF_REPO_BASE: &str = "https://huggingface.co/youshinh/syki-lite/resolve/main";

pub const LITE_V8_4_MODEL_FILE: &str = "syki-lite-v8.4-qwen35-4b-Q4_K_M.gguf";
pub const LITE_V8_4_MODEL_SHA256: &str =
    "a30ccd4547ecf2b34b51d0bbfdbac49ddcdfd97dc9791da87aa6307553944ae0";
pub const LITE_V8_4_MODEL_SIZE: u64 = 2_741_241_792;

pub const LITE_V8_2_MODEL_FILE: &str = "syki-lite-v8.2-qwen35-4b-Q4_K_M.gguf";
pub const LITE_V8_2_MODEL_SHA256: &str =
    "a6c92c34341c137a897e6726d2a36525e797b77f378a3dcab536fd0478d8e3a1";
pub const LITE_V8_2_MODEL_SIZE: u64 = 2_741_241_792;

pub const LITE_V8_MODEL_FILE: &str = "syki-lite-v8-qwen35-4b-Q4_K_M.gguf";
pub const LITE_V8_MODEL_SHA256: &str =
    "444873f7ee2328f464ce6369c1af40a62b29760bdd7c6246d7703349a1cf68ba";
pub const LITE_V8_MODEL_SIZE: u64 = 2_741_241_792;

pub const LITE_V8_MINI_MODEL_FILE: &str = "syki-lite-v8-mini-qwen35-2b-Q4_K_M.gguf";
pub const LITE_V8_MINI_MODEL_SHA256: &str =
    "3f4450364e97a60a8b0fbbd88d13136abfca76b20b859ec33c9b75db1bf0606d";
pub const LITE_V8_MINI_MODEL_SIZE: u64 = 1_285_207_744;

pub const LITE_V7_MODEL_FILE: &str = "syki-lite-v7-qwen35-4b-Q4_K_M.gguf";
pub const LITE_V7_MODEL_SHA256: &str =
    "4ec56cb3e8cdec21d6c12617cc53a71867f0e0e7c4b5f4a378ece0eb63fd83dd";
pub const LITE_V7_MODEL_SIZE: u64 = 2_741_241_760;

pub const LITE_V7_MINI_MODEL_FILE: &str = "syki-lite-v7-mini-qwen35-2b-Q4_K_M.gguf";
pub const LITE_V7_MINI_MODEL_SHA256: &str =
    "0edd5845331e472f582c57e185498bc8b0d7792c8945e75351e5dfe3f012f2b2";
pub const LITE_V7_MINI_MODEL_SIZE: u64 = 1_285_207_776;

pub const LITE_V6_MODEL_FILE: &str = "syki-lite-qwen35-2b-edama-Q4_K_M.gguf";
pub const LITE_V6_MODEL_SHA256: &str =
    "73b03332c4c817ac259d8684b327f000e26b1468eb2bc8a0eeb1854e7901465e";
pub const LITE_V6_MODEL_SIZE: u64 = 1_285_207_712;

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

/// Managed local `syki-lite` GGUF filenames removed by [`remove_lite`] and checked by
/// [`crate::model_installer::has_any_managed_local_model`]. Excludes [`DIAGRAM_MODEL_FILE`].
pub const MANAGED_LITE_MODEL_FILES: &[&str] = &[
    LITE_V8_4_MODEL_FILE,
    LITE_V8_2_MODEL_FILE,
    LITE_V8_MODEL_FILE,
    LITE_V8_MINI_MODEL_FILE,
    LITE_V7_MODEL_FILE,
    LITE_V7_MINI_MODEL_FILE,
    LITE_V6_MODEL_FILE,
    LITE_V5_MODEL_FILE,
    "syki-lite-v5-Q4_K_M.gguf",
    LITE_V4_MODEL_FILE,
    LITE_V3_MODEL_FILE,
    SMALL_V5_MODEL_FILE,
];

pub const SMALL_HF_REPO_BASE: &str = "https://huggingface.co/youshinh/syki-small/resolve/main";
pub const SMALL_V5_MODEL_FILE: &str = "syki-v5-v5_grpo2c_a075-Q4_K_M.gguf";
pub const SMALL_V5_MODEL_SHA256: &str =
    "abadfd1f63bf607b6844acbea71be5f33c7a88e84dec4f1e8882edfde792371d";
pub const SMALL_V5_MODEL_SIZE: u64 = 5_304_886_080;
pub const SMALL_DEFAULT_CTX: usize = 4096;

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

static INSTALL_STATE: InstallState = InstallState::new();
static LITE_SIDECAR: LlamaSidecar = LlamaSidecar::new(SidecarConfig {
    label: "syki-lite",
    endpoint_suffix: "/v1",
    idle_sleep_secs: LITE_IDLE_SLEEP_SECS,
    health_poll_timeout_ms: HEALTH_POLL_TIMEOUT_MS,
    health_request_timeout_ms: 800,
    poll_interval_ms: 80,
    creation_flags: CREATE_NO_WINDOW,
});
static DIAGRAM_SIDECAR: LlamaSidecar = LlamaSidecar::new(SidecarConfig {
    label: "syki-diagram",
    endpoint_suffix: "/v1",
    idle_sleep_secs: LITE_IDLE_SLEEP_SECS,
    health_poll_timeout_ms: HEALTH_POLL_TIMEOUT_MS,
    health_request_timeout_ms: 800,
    poll_interval_ms: 80,
    creation_flags: CREATE_NO_WINDOW,
});
static CASCADE_FAST_SIDECAR: LlamaSidecar = LlamaSidecar::new(SidecarConfig {
    label: "syki-lite-fast",
    endpoint_suffix: "/v1",
    idle_sleep_secs: LITE_IDLE_SLEEP_SECS,
    health_poll_timeout_ms: HEALTH_POLL_TIMEOUT_MS,
    health_request_timeout_ms: 800,
    poll_interval_ms: 80,
    creation_flags: CREATE_NO_WINDOW,
});

fn is_diagram_model(model: &str, model_path: &Path) -> bool {
    model.trim().to_ascii_lowercase().contains("diagram")
        || model_path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|name| name.to_ascii_lowercase().contains("syki-diagram"))
            .unwrap_or(false)
}

fn sidecar_for_model(model: &str, model_path: &Path) -> &'static LlamaSidecar {
    if is_diagram_model(model, model_path) {
        &DIAGRAM_SIDECAR
    } else {
        &LITE_SIDECAR
    }
}

pub fn is_small_model_id(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    lower.contains("syki-small") || lower.contains("v5_grpo2c") || lower == "small"
}

pub fn local_chat_template_kwargs(model: &str) -> Value {
    if is_small_model_id(model) {
        json!({ "reasoning_effort": "low" })
    } else {
        json!({ "enable_thinking": false })
    }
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
    if is_small_model_id(m) {
        return vec![SMALL_V5_MODEL_FILE.to_string()];
    }
    if lower.contains("v8-mini") || lower.contains("v8_mini") {
        return vec![
            LITE_V8_MINI_MODEL_FILE.to_string(),
            LITE_V7_MINI_MODEL_FILE.to_string(),
            LITE_V8_4_MODEL_FILE.to_string(),
            LITE_V8_2_MODEL_FILE.to_string(),
        ];
    }
    if lower.contains("v8.4") || lower.contains("v8_4") {
        return vec![
            LITE_V8_4_MODEL_FILE.to_string(),
            LITE_V8_2_MODEL_FILE.to_string(),
            LITE_V8_MODEL_FILE.to_string(),
            LITE_V7_MODEL_FILE.to_string(),
        ];
    }
    if lower.contains("v8.2") || lower.contains("v8_2") {
        return vec![
            LITE_V8_2_MODEL_FILE.to_string(),
            LITE_V8_4_MODEL_FILE.to_string(),
            LITE_V8_MODEL_FILE.to_string(),
            LITE_V7_MODEL_FILE.to_string(),
        ];
    }
    if lower.contains("v8") {
        return vec![
            LITE_V8_MODEL_FILE.to_string(),
            LITE_V8_4_MODEL_FILE.to_string(),
            LITE_V8_2_MODEL_FILE.to_string(),
            LITE_V7_MODEL_FILE.to_string(),
        ];
    }
    if lower.contains("v7-mini") || lower.contains("v7_mini") {
        return vec![
            LITE_V7_MINI_MODEL_FILE.to_string(),
            LITE_V7_MODEL_FILE.to_string(),
            LITE_V5_MODEL_FILE.to_string(),
        ];
    }
    if lower.contains("mini") {
        return vec![
            LITE_V8_MINI_MODEL_FILE.to_string(),
            LITE_V7_MINI_MODEL_FILE.to_string(),
            LITE_V8_4_MODEL_FILE.to_string(),
            LITE_V8_2_MODEL_FILE.to_string(),
        ];
    }
    if lower.contains("v7") {
        return vec![
            LITE_V7_MODEL_FILE.to_string(),
            LITE_V7_MINI_MODEL_FILE.to_string(),
            LITE_V5_MODEL_FILE.to_string(),
        ];
    }
    if lower.contains("v6") {
        return vec![
            LITE_V6_MODEL_FILE.to_string(),
            LITE_V7_MINI_MODEL_FILE.to_string(),
            LITE_V5_MODEL_FILE.to_string(),
        ];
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
        LITE_V8_4_MODEL_FILE.to_string(),
        LITE_V8_2_MODEL_FILE.to_string(),
        LITE_V8_MODEL_FILE.to_string(),
        LITE_V8_MINI_MODEL_FILE.to_string(),
        LITE_V7_MODEL_FILE.to_string(),
        LITE_V7_MINI_MODEL_FILE.to_string(),
        LITE_V6_MODEL_FILE.to_string(),
        LITE_V5_MODEL_FILE.to_string(),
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
        if crate::dialogs::validate_local_path(&direct).is_err() {
            return None;
        }
        if direct.is_file() {
            return Some(direct);
        }
    }
    let candidates = model_filename_candidates(trimmed);
    let dirs = search_dirs(data_dir, &["models", ""]);
    for name in &candidates {
        for dir in &dirs {
            let p = dir.join(name);
            if crate::dialogs::validate_local_path(&p).is_err() {
                continue;
            }
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

#[cfg(test)]
fn trusted_runtime_dirs(data_dir: Option<&Path>) -> Vec<PathBuf> {
    model_installer::trusted_llama_runtime_dirs(data_dir)
}

/// Resolves `llama-server.exe` from trusted app-owned directories only, preferring
/// `<data_dir>/runtime`, then portable `<exe_dir>/runtime`, then legacy feature folders.
pub fn resolve_lite_runtime_path(data_dir: Option<&Path>) -> Option<PathBuf> {
    let bin_name = if cfg!(windows) {
        "llama-server.exe"
    } else {
        "llama-server"
    };
    model_installer::resolve_llama_runtime_path_for(data_dir, bin_name)
}

fn is_small_model_file(model_path: &Path) -> bool {
    model_path
        .file_name()
        .and_then(|n| n.to_str())
        .map(is_small_model_id)
        .unwrap_or(false)
}

fn lite_server_command_options(
    model_path: &Path,
    runtime_path: &Path,
) -> LlamaServerCommandOptions<'static> {
    let is_diagram = match model_path.file_name().and_then(|n| n.to_str()) {
        Some(name) => name.to_ascii_lowercase().contains("syki-diagram"),
        None => false,
    };
    let is_small = is_small_model_file(model_path);
    let gpu_layers = if has_vulkan_backend(runtime_path) {
        99
    } else {
        0
    };
    LlamaServerCommandOptions {
        threads: LITE_DEFAULT_THREADS,
        ctx_size: if is_diagram {
            DIAGRAM_DEFAULT_CTX
        } else if is_small {
            SMALL_DEFAULT_CTX
        } else {
            LITE_DEFAULT_CTX
        },
        parallel: Some(LITE_DEFAULT_PARALLEL),
        skip_chat_parsing: !is_small,
        alias: Some(if is_diagram {
            "syki-diagram"
        } else if is_small {
            "syki-small"
        } else {
            "syki-lite"
        }),
        reasoning_off: !is_small,
        reasoning_auto: is_small,
        reasoning_format: if is_small { Some("deepseek") } else { None },
        chat_template_kwargs: Some(if is_small {
            r#"{"reasoning_effort":"low"}"#
        } else {
            r#"{"enable_thinking":false}"#
        }),
        gpu_layers,
    }
}

/// Ensures the managed `syki-lite` or `syki-diagram` sidecar server is running for `model`
/// and returns an active [`SidecarLease`] for its OpenAI `/v1` base URL.
pub fn ensure_lite_server(model: &str, data_dir: Option<&Path>) -> Result<SidecarLease, String> {
    let model_path = resolve_lite_model_path(model, data_dir).ok_or_else(|| {
        format!(
            "syki-lite GGUF model not found for '{}'. Place syki-lite-v8.4-qwen35-4b-Q4_K_M.gguf (or syki-lite-v8.2-qwen35-4b-Q4_K_M.gguf / syki-lite-v8-mini-qwen35-2b-Q4_K_M.gguf) in <data_dir>/models or %USERPROFILE%/models.",
            model.trim()
        )
    })?;
    let runtime_path = resolve_lite_runtime_path(data_dir).ok_or_else(|| {
        "llama-server.exe not found. Enable syki-decision/syki-ghost once or place llama-server.exe in <data_dir>/runtime.".to_string()
    })?;

    let sidecar = sidecar_for_model(model, &model_path);
    sidecar.ensure_running(model_path, |model_path, port| {
        let opts = lite_server_command_options(model_path, &runtime_path);
        Ok(build_llama_server_command(
            &runtime_path,
            model_path,
            port,
            &opts,
        ))
    })
}

/// Active dual-port endpoints and RAII leases for 2B -> 4B cascade execution.
pub struct CascadeSidecarEndpoints {
    pub fast_url: String,
    pub strong_url: String,
    pub _fast_lease: SidecarLease,
    pub _strong_lease: SidecarLease,
}

/// Returns true when both required managed cascade models (2B `v8-mini` and the selected
/// strong model: 4B `v8.4` / legacy `v8.2` or 8B `syki-small`) and the managed `llama-server` runtime are installed.
pub fn has_cascade_lite_models_for(strong_model: &str, data_dir: Option<&Path>) -> bool {
    let fast_ok = resolve_lite_model_path("syki-lite-v8-mini", data_dir)
        .is_some_and(|p| p.file_name().and_then(|n| n.to_str()) == Some(LITE_V8_MINI_MODEL_FILE));
    let strong_trimmed = strong_model.trim();
    let strong_ok = if is_small_model_id(strong_trimmed) {
        resolve_lite_model_path("syki-small", data_dir)
            .is_some_and(|p| p.file_name().and_then(|n| n.to_str()) == Some(SMALL_V5_MODEL_FILE))
    } else if strong_trimmed.to_ascii_lowercase().contains("v8.2")
        || strong_trimmed.to_ascii_lowercase().contains("v8_2")
    {
        resolve_lite_model_path("syki-lite-v8.2", data_dir)
            .is_some_and(|p| p.file_name().and_then(|n| n.to_str()) == Some(LITE_V8_2_MODEL_FILE))
    } else {
        resolve_lite_model_path("syki-lite-v8.4", data_dir)
            .is_some_and(|p| p.file_name().and_then(|n| n.to_str()) == Some(LITE_V8_4_MODEL_FILE))
    };
    fast_ok && strong_ok && resolve_lite_runtime_path(data_dir).is_some()
}

/// Starts both the 2B (`v8-mini`) fast sidecar and 4B (`v8.4` / legacy `v8.2`) strong sidecar on separate ports.
pub fn ensure_cascade_lite_servers(
    fast_model: &str,
    strong_model: &str,
    data_dir: Option<&Path>,
) -> Result<CascadeSidecarEndpoints, String> {
    let fast_name = if fast_model.trim().is_empty() {
        "syki-lite-v8-mini"
    } else {
        fast_model.trim()
    };
    let strong_name = if strong_model.trim().is_empty() {
        "syki-lite-v8.4"
    } else {
        strong_model.trim()
    };
    let fast_path = resolve_lite_model_path(fast_name, data_dir)
        .ok_or_else(|| format!("syki-lite 2B GGUF model not found for '{fast_name}'."))?;
    let strong_path = resolve_lite_model_path(strong_name, data_dir)
        .ok_or_else(|| format!("syki-lite 4B GGUF model not found for '{strong_name}'."))?;
    if fast_path == strong_path {
        return Err(
            "Both 2B (v8-mini) and 4B (v8.4) GGUF models are required for cascade mode."
                .to_string(),
        );
    }
    let runtime_path = resolve_lite_runtime_path(data_dir).ok_or_else(|| {
        "llama-server.exe not found. Enable syki-decision/syki-ghost once or place llama-server.exe in <data_dir>/runtime.".to_string()
    })?;

    let fast_lease = CASCADE_FAST_SIDECAR.ensure_running(fast_path, |model_path, port| {
        let opts = lite_server_command_options(model_path, &runtime_path);
        Ok(build_llama_server_command(
            &runtime_path,
            model_path,
            port,
            &opts,
        ))
    })?;
    let strong_lease = LITE_SIDECAR.ensure_running(strong_path, |model_path, port| {
        let opts = lite_server_command_options(model_path, &runtime_path);
        Ok(build_llama_server_command(
            &runtime_path,
            model_path,
            port,
            &opts,
        ))
    })?;

    Ok(CascadeSidecarEndpoints {
        fast_url: format!(
            "{}/chat/completions",
            fast_lease.url().trim_end_matches('/')
        ),
        strong_url: format!(
            "{}/chat/completions",
            strong_lease.url().trim_end_matches('/')
        ),
        _fast_lease: fast_lease,
        _strong_lease: strong_lease,
    })
}

/// Explicitly stops all managed `syki-lite`, `syki-lite-fast`, and `syki-diagram` sidecars if active.
pub fn stop_lite_server() {
    LITE_SIDECAR.stop();
    CASCADE_FAST_SIDECAR.stop();
    DIAGRAM_SIDECAR.stop();
}

/// Non-blocking, lease-safe idle reclamation for all managed lite/diagram sidecars on tray hide and detach.
pub fn reap_lite_server_if_idle_async() {
    let _ = LITE_SIDECAR.reap_if_idle_async();
    let _ = CASCADE_FAST_SIDECAR.reap_if_idle_async();
    let _ = DIAGRAM_SIDECAR.reap_if_idle_async();
}

#[cfg(test)]
pub(crate) fn lite_sidecar_for_test() -> &'static LlamaSidecar {
    &LITE_SIDECAR
}

#[cfg(test)]
pub(crate) fn diagram_sidecar_for_test() -> &'static LlamaSidecar {
    &DIAGRAM_SIDECAR
}

/// Returns installation & running status for `syki-lite` and `syki-diagram` models and runtime.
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
    let v6_path = resolve_lite_model_path("syki-lite-v6", data_dir)
        .filter(|p| p.file_name().and_then(|n| n.to_str()) == Some(LITE_V6_MODEL_FILE));
    let v7_mini_path = resolve_lite_model_path("syki-lite-v7-mini", data_dir)
        .filter(|p| p.file_name().and_then(|n| n.to_str()) == Some(LITE_V7_MINI_MODEL_FILE));
    let v7_path = resolve_lite_model_path("syki-lite-v7", data_dir)
        .filter(|p| p.file_name().and_then(|n| n.to_str()) == Some(LITE_V7_MODEL_FILE));
    let v8_mini_path = resolve_lite_model_path("syki-lite-v8-mini", data_dir)
        .filter(|p| p.file_name().and_then(|n| n.to_str()) == Some(LITE_V8_MINI_MODEL_FILE));
    let v8_path = resolve_lite_model_path("syki-lite-v8", data_dir)
        .filter(|p| p.file_name().and_then(|n| n.to_str()) == Some(LITE_V8_MODEL_FILE));
    let v8_2_path = resolve_lite_model_path("syki-lite-v8.2", data_dir)
        .filter(|p| p.file_name().and_then(|n| n.to_str()) == Some(LITE_V8_2_MODEL_FILE));
    let v8_4_path = resolve_lite_model_path("syki-lite-v8.4", data_dir)
        .filter(|p| p.file_name().and_then(|n| n.to_str()) == Some(LITE_V8_4_MODEL_FILE));
    let small_path = resolve_lite_model_path("syki-small", data_dir)
        .filter(|p| p.file_name().and_then(|n| n.to_str()) == Some(SMALL_V5_MODEL_FILE));
    let diagram_path = resolve_lite_model_path("syki-diagram", data_dir)
        .filter(|p| p.file_name().and_then(|n| n.to_str()) == Some(DIAGRAM_MODEL_FILE));
    let (lite_running, _lite_port) = LITE_SIDECAR.status();
    let (diagram_running, _diagram_port) = DIAGRAM_SIDECAR.status();
    let running = lite_running || diagram_running;
    let runtime_installed = runtime_path.is_some();
    let any_model_installed = small_path.is_some()
        || v8_4_path.is_some()
        || v8_2_path.is_some()
        || v8_path.is_some()
        || v8_mini_path.is_some()
        || v7_path.is_some()
        || v7_mini_path.is_some()
        || v6_path.is_some()
        || v5_path.is_some()
        || v4_path.is_some()
        || v3_path.is_some();
    let installed = runtime_installed && any_model_installed;
    json!({
        "installed": installed,
        "anyModelInstalled": any_model_installed,
        "runtimeInstalled": runtime_installed,
        "v3Installed": v3_path.is_some(),
        "v4Installed": v4_path.is_some(),
        "v5Installed": v5_path.is_some(),
        "v6Installed": v6_path.is_some(),
        "v7MiniInstalled": v7_mini_path.is_some(),
        "v7Installed": v7_path.is_some(),
        "v8MiniInstalled": v8_mini_path.is_some(),
        "v8Installed": v8_path.is_some(),
        "v8_2Installed": v8_2_path.is_some(),
        "v8_4Installed": v8_4_path.is_some(),
        "smallInstalled": small_path.is_some(),
        "diagramInstalled": diagram_path.is_some(),
        "v3Path": v3_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "v4Path": v4_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "v5Path": v5_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "v6Path": v6_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "v7MiniPath": v7_mini_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "v7Path": v7_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "v8MiniPath": v8_mini_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "v8Path": v8_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "v8_2Path": v8_2_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "v8_4Path": v8_4_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "smallPath": small_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "diagramPath": diagram_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "installing": INSTALL_STATE.is_in_progress(),
        "running": running,
        "liteRunning": lite_running,
        "diagramRunning": diagram_running,
    })
}

pub fn cancel_lite_install() {
    INSTALL_STATE.cancel();
}

/// Removes the managed local `syki-diagram` GGUF model file from app-owned directories under `data_dir`.
/// Deletes `<data_dir>/runtime` only when no other managed local AI model remains installed.
pub fn remove_diagram(data_dir: &Path) -> Result<(), String> {
    DIAGRAM_SIDECAR.stop();
    for candidate in [
        data_dir.join("models").join(DIAGRAM_MODEL_FILE),
        data_dir.join(DIAGRAM_MODEL_FILE),
    ] {
        if candidate.is_file() {
            std::fs::remove_file(&candidate).map_err(|e| e.to_string())?;
        }
    }
    model_installer::cleanup_runtime_if_unused(data_dir)?;
    Ok(())
}

/// Removes managed local `syki-lite` GGUF model files from app-owned directories under `data_dir`,
/// leaving `DIAGRAM_MODEL_FILE` untouched and deleting `<data_dir>/runtime` only when no other
/// managed local AI model remains installed.
pub fn remove_lite(data_dir: &Path) -> Result<(), String> {
    LITE_SIDECAR.stop();
    let models_dir = data_dir.join("models");
    for filename in MANAGED_LITE_MODEL_FILES {
        for candidate in [models_dir.join(filename), data_dir.join(filename)] {
            if candidate.is_file() {
                std::fs::remove_file(&candidate).map_err(|e| e.to_string())?;
            }
        }
    }
    model_installer::cleanup_runtime_if_unused(data_dir)?;
    Ok(())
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
    } else if is_small_model_id(model) {
        LiteModelDownloadSpec {
            repo_base: SMALL_HF_REPO_BASE,
            filename: SMALL_V5_MODEL_FILE,
            sha256: SMALL_V5_MODEL_SHA256,
            expected_size: SMALL_V5_MODEL_SIZE,
        }
    } else if lower.contains("v8-mini") || lower.contains("v8_mini") {
        LiteModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V8_MINI_MODEL_FILE,
            sha256: LITE_V8_MINI_MODEL_SHA256,
            expected_size: LITE_V8_MINI_MODEL_SIZE,
        }
    } else if lower.contains("v8.4") || lower.contains("v8_4") {
        LiteModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V8_4_MODEL_FILE,
            sha256: LITE_V8_4_MODEL_SHA256,
            expected_size: LITE_V8_4_MODEL_SIZE,
        }
    } else if lower.contains("v8.2") || lower.contains("v8_2") {
        LiteModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V8_2_MODEL_FILE,
            sha256: LITE_V8_2_MODEL_SHA256,
            expected_size: LITE_V8_2_MODEL_SIZE,
        }
    } else if lower.contains("v8") {
        LiteModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V8_MODEL_FILE,
            sha256: LITE_V8_MODEL_SHA256,
            expected_size: LITE_V8_MODEL_SIZE,
        }
    } else if lower.contains("v7-mini") || lower.contains("v7_mini") {
        LiteModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V7_MINI_MODEL_FILE,
            sha256: LITE_V7_MINI_MODEL_SHA256,
            expected_size: LITE_V7_MINI_MODEL_SIZE,
        }
    } else if lower.contains("mini") {
        LiteModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V8_MINI_MODEL_FILE,
            sha256: LITE_V8_MINI_MODEL_SHA256,
            expected_size: LITE_V8_MINI_MODEL_SIZE,
        }
    } else if lower.contains("v7") {
        LiteModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V7_MODEL_FILE,
            sha256: LITE_V7_MODEL_SHA256,
            expected_size: LITE_V7_MODEL_SIZE,
        }
    } else if lower.contains("v6") {
        LiteModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V6_MODEL_FILE,
            sha256: LITE_V6_MODEL_SHA256,
            expected_size: LITE_V6_MODEL_SIZE,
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
    } else if lower.contains("v3") {
        LiteModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V3_MODEL_FILE,
            sha256: LITE_V3_MODEL_SHA256,
            expected_size: LITE_V3_MODEL_SIZE,
        }
    } else {
        LiteModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V8_4_MODEL_FILE,
            sha256: LITE_V8_4_MODEL_SHA256,
            expected_size: LITE_V8_4_MODEL_SIZE,
        }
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
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
) {
    let models_dir = data_dir.join("models");
    model_installer::spawn_install_with_guard(
        &INSTALL_STATE,
        "lite:install",
        model_installer::INSTALL_BUSY_CODE,
        req_id,
        sender,
        models_dir,
        task_guard,
        move |ctx| {
            // 1. Ensure llama-server.exe exists in `<data_dir>/runtime` (verified against pinned LLAMA_RUNTIME_SHA256)
            if resolve_lite_runtime_path(Some(&data_dir)).is_none()
                && !ctx.run_shared_llama_runtime_step(
                    &data_dir,
                    &LlamaRuntimeStep {
                        done: 0,
                        total: LLAMA_RUNTIME_SIZE,
                        error_total: 0,
                        use_stream_total: true,
                        label: "llama-server.exe",
                        user_agent: "syki-lite-installer/1.0",
                        error_prefix: "llama-server 取得失敗: ",
                    },
                )
            {
                return;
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
    use std::sync::atomic::Ordering;
    use std::time::{Duration, Instant};

    use crate::test_http::{MockHttpResponse, MockHttpServer};
    use crate::test_support::spawn_dummy_child;

    #[test]
    fn model_candidates_prioritize_requested_version() {
        let def = model_filename_candidates("syki-lite");
        assert_eq!(def[0], LITE_V8_4_MODEL_FILE);
        let v8_4 = model_filename_candidates("syki-lite-v8.4");
        assert_eq!(v8_4[0], LITE_V8_4_MODEL_FILE);
        let v8_2 = model_filename_candidates("syki-lite-v8.2");
        assert_eq!(v8_2[0], LITE_V8_2_MODEL_FILE);
        let v8 = model_filename_candidates("syki-lite-v8");
        assert_eq!(v8[0], LITE_V8_MODEL_FILE);
        let v8_mini = model_filename_candidates("syki-lite-v8-mini");
        assert_eq!(v8_mini[0], LITE_V8_MINI_MODEL_FILE);
        let v7 = model_filename_candidates("syki-lite-v7");
        assert_eq!(v7[0], LITE_V7_MODEL_FILE);
        let v7_mini = model_filename_candidates("syki-lite-v7-mini");
        assert_eq!(v7_mini[0], LITE_V7_MINI_MODEL_FILE);
        let v6 = model_filename_candidates("syki-lite-v6");
        assert_eq!(v6[0], LITE_V6_MODEL_FILE);
        let v5 = model_filename_candidates("syki-lite-v5");
        assert_eq!(v5[0], "syki-lite-v5-qwen3-Q4_K_M.gguf");
        let v4 = model_filename_candidates("syki-lite-v4");
        assert_eq!(v4[0], "syki-lite-v4-Q4_K_M.gguf");
        let v3 = model_filename_candidates("syki-lite-v3");
        assert_eq!(v3[0], "syki-lite-v3-Q4_K_M.gguf");
        let small = model_filename_candidates("syki-small");
        assert_eq!(small[0], SMALL_V5_MODEL_FILE);
    }

    #[test]
    fn server_args_enforce_low_ram_and_skip_chat_parsing() {
        let runtime = Path::new("C:/runtime/llama-server.exe");
        let lite_model = Path::new("C:/models/syki-lite-v7-qwen35-4b-Q4_K_M.gguf");
        let lite_opts = lite_server_command_options(lite_model, runtime);
        let lite_cmd = build_llama_server_command(runtime, lite_model, 19999, &lite_opts);
        let args: Vec<String> = lite_cmd
            .get_args()
            .map(|a| a.to_string_lossy().to_string())
            .collect();
        assert!(args.windows(2).any(|w| w == ["-np", "1"]));
        assert!(args.windows(2).any(|w| w == ["-c", "2048"]));
        assert!(args.windows(2).any(|w| w == ["-ngl", "0"]));
        assert!(args.contains(&"--skip-chat-parsing".to_string()));
        assert!(args.windows(2).any(|w| w == ["--reasoning", "off"]));
        assert!(args
            .windows(2)
            .any(|w| w == ["--chat-template-kwargs", r#"{"enable_thinking":false}"#]));

        let diag_model = Path::new("C:/models/syki-diagram-v2-qwen35-0.8b-Q4_K_M.gguf");
        let diag_opts = lite_server_command_options(diag_model, runtime);
        let diag_cmd = build_llama_server_command(runtime, diag_model, 19999, &diag_opts);
        let diag_args: Vec<String> = diag_cmd
            .get_args()
            .map(|a| a.to_string_lossy().to_string())
            .collect();
        assert!(diag_args.windows(2).any(|w| w == ["-c", "4096"]));
        assert!(diag_args.windows(2).any(|w| w == ["--reasoning", "off"]));
        assert!(diag_args
            .windows(2)
            .any(|w| w == ["--chat-template-kwargs", r#"{"enable_thinking":false}"#]));
        assert!(diag_args
            .windows(2)
            .any(|w| w == ["--alias", "syki-diagram"]));

        let small_model = Path::new("C:/models/syki-v5-v5_grpo2c_a075-Q4_K_M.gguf");
        let small_opts = lite_server_command_options(small_model, runtime);
        let small_cmd = build_llama_server_command(runtime, small_model, 19999, &small_opts);
        let small_args: Vec<String> = small_cmd
            .get_args()
            .map(|a| a.to_string_lossy().to_string())
            .collect();
        assert!(small_args.windows(2).any(|w| w == ["-c", "4096"]));
        assert!(small_args.windows(2).any(|w| w == ["-ngl", "0"]));
        assert!(!small_args.contains(&"--skip-chat-parsing".to_string()));
        assert!(!small_args.windows(2).any(|w| w == ["--reasoning", "off"]));
        assert!(small_args.windows(2).any(|w| w == ["--reasoning", "auto"]));
        assert!(small_args
            .windows(2)
            .any(|w| w == ["--reasoning-format", "deepseek"]));
        assert!(small_args
            .windows(2)
            .any(|w| w == ["--chat-template-kwargs", r#"{"reasoning_effort":"low"}"#]));
        assert!(small_args
            .windows(2)
            .any(|w| w == ["--alias", "syki-small"]));
    }

    #[test]
    fn download_filename_and_status_work() {
        assert_eq!(
            resolve_download_spec("syki-lite-v8.4").filename,
            LITE_V8_4_MODEL_FILE
        );
        assert_eq!(
            resolve_download_spec("syki-lite-v8.2").filename,
            LITE_V8_2_MODEL_FILE
        );
        assert_eq!(
            resolve_download_spec("syki-lite-v8").filename,
            LITE_V8_MODEL_FILE
        );
        assert_eq!(
            resolve_download_spec("syki-lite-v8-mini").filename,
            LITE_V8_MINI_MODEL_FILE
        );
        assert_eq!(
            resolve_download_spec("syki-lite-v7").filename,
            LITE_V7_MODEL_FILE
        );
        assert_eq!(
            resolve_download_spec("syki-lite-v7-mini").filename,
            LITE_V7_MINI_MODEL_FILE
        );
        assert_eq!(
            resolve_download_spec("syki-lite-v6").filename,
            LITE_V6_MODEL_FILE
        );
        assert_eq!(
            resolve_download_spec("syki-lite").filename,
            LITE_V8_4_MODEL_FILE
        );
        assert_eq!(
            resolve_download_spec("syki-lite-v5").filename,
            "syki-lite-v5-qwen3-Q4_K_M.gguf"
        );
        assert_eq!(
            resolve_download_spec("syki-lite-v4").filename,
            "syki-lite-v4-Q4_K_M.gguf"
        );
        assert_eq!(
            resolve_download_spec("syki-lite-v3").filename,
            "syki-lite-v3-Q4_K_M.gguf"
        );
        let small_spec = resolve_download_spec("syki-small");
        assert_eq!(small_spec.repo_base, SMALL_HF_REPO_BASE);
        assert_eq!(small_spec.filename, SMALL_V5_MODEL_FILE);
        assert_eq!(small_spec.sha256, SMALL_V5_MODEL_SHA256);
        assert_eq!(small_spec.expected_size, SMALL_V5_MODEL_SIZE);
        assert_eq!(
            local_chat_template_kwargs("syki-small"),
            json!({ "reasoning_effort": "low" })
        );
        assert_eq!(
            local_chat_template_kwargs("syki-lite-v8.2"),
            json!({ "enable_thinking": false })
        );
        let st = get_lite_status(None);
        assert!(st.get("installed").and_then(|v| v.as_bool()).is_some());
        assert!(st
            .get("anyModelInstalled")
            .and_then(|v| v.as_bool())
            .is_some());
        assert!(st.get("runtimeInstalled").is_some());
        assert!(st.get("v3Installed").is_some());
        assert!(st.get("v4Installed").is_some());
        assert!(st.get("v5Installed").is_some());
        assert!(st.get("v6Installed").is_some());
        assert!(st.get("v7MiniInstalled").is_some());
        assert!(st.get("v7Installed").is_some());
        assert!(st.get("v8MiniInstalled").is_some());
        assert!(st.get("v8Installed").is_some());
        assert!(st.get("v8_2Installed").is_some());
        assert!(st.get("v8_4Installed").is_some());
        assert!(st.get("smallInstalled").is_some());
        assert_eq!(
            st["installed"].as_bool(),
            Some(
                st["runtimeInstalled"].as_bool().unwrap_or(false)
                    && st["anyModelInstalled"].as_bool().unwrap_or(false)
            )
        );
    }

    #[test]
    fn get_lite_status_reports_canonical_installed_and_any_model_flags() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-lite-status-contract-{nanos}"));
        let data_dir = root.join("data");
        let models_dir = data_dir.join("models");
        let runtime_dir = data_dir.join("runtime");
        std::fs::create_dir_all(&models_dir).unwrap();

        let bin_name = if cfg!(windows) {
            "llama-server.exe"
        } else {
            "llama-server"
        };

        // 1. Clean data_dir with no runtime or models
        let empty = get_lite_status(Some(&data_dir));
        assert_eq!(
            empty["installed"].as_bool(),
            Some(
                empty["runtimeInstalled"].as_bool().unwrap_or(false)
                    && empty["anyModelInstalled"].as_bool().unwrap_or(false)
            )
        );
        if empty["anyModelInstalled"].as_bool() == Some(false) {
            assert_eq!(empty["installed"].as_bool(), Some(false));
        }

        // 2. Model-only (v8.2) without runtime in data_dir
        let v8_2_file = models_dir.join(LITE_V8_2_MODEL_FILE);
        std::fs::write(&v8_2_file, b"gguf").unwrap();
        let v8_2_no_rt = get_lite_status(Some(&data_dir));
        assert_eq!(v8_2_no_rt["v8_2Installed"].as_bool(), Some(true));
        assert_eq!(v8_2_no_rt["anyModelInstalled"].as_bool(), Some(true));
        if v8_2_no_rt["runtimeInstalled"].as_bool() == Some(false) {
            assert_eq!(v8_2_no_rt["installed"].as_bool(), Some(false));
        }

        // 3. Clean v8.2 + runtime
        std::fs::create_dir_all(&runtime_dir).unwrap();
        std::fs::write(runtime_dir.join(bin_name), b"bin").unwrap();
        let v8_2_ready = get_lite_status(Some(&data_dir));
        assert_eq!(v8_2_ready["runtimeInstalled"].as_bool(), Some(true));
        assert_eq!(v8_2_ready["v8_2Installed"].as_bool(), Some(true));
        assert_eq!(v8_2_ready["anyModelInstalled"].as_bool(), Some(true));
        assert_eq!(v8_2_ready["installed"].as_bool(), Some(true));

        // 4. Clean syki-small + runtime
        std::fs::remove_file(&v8_2_file).unwrap();
        let small_file = models_dir.join(SMALL_V5_MODEL_FILE);
        std::fs::write(&small_file, b"gguf").unwrap();
        let small_ready = get_lite_status(Some(&data_dir));
        assert_eq!(small_ready["runtimeInstalled"].as_bool(), Some(true));
        assert_eq!(small_ready["smallInstalled"].as_bool(), Some(true));
        assert_eq!(small_ready["anyModelInstalled"].as_bool(), Some(true));
        assert_eq!(small_ready["installed"].as_bool(), Some(true));

        let _ = std::fs::remove_dir_all(&root);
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
            Some(std::fs::canonicalize(&trusted_bin).unwrap())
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
            model_installer::LLAMA_RUNTIME_SHA256,
            corrupted_bytes.len() as u64,
            &cancel,
            &dir,
            model_installer::LLAMA_RUNTIME_PATTERNS,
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
        crate::test_support::sidecar_test_serial_lock()
    }

    struct StopOnDrop;
    impl Drop for StopOnDrop {
        fn drop(&mut self) {
            stop_lite_server();
        }
    }

    #[test]
    fn lite_wrapper_delegates_status_and_stop_to_sidecar() {
        let _serial = test_serial_lock();
        stop_lite_server();
        let _cleanup = StopOnDrop;

        let lease = LITE_SIDECAR
            .ensure_running_with(
                PathBuf::from("test-wrapper-delegation-sync.gguf"),
                |_, _| spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("startup should succeed");
        assert!(
            lease.url().starts_with("http://127.0.0.1:") && lease.url().ends_with("/v1"),
            "unexpected lite sidecar URL: {}",
            lease.url()
        );
        assert_eq!(
            get_lite_status(None)
                .get("running")
                .and_then(|v| v.as_bool()),
            Some(true)
        );

        stop_lite_server();
        assert_eq!(
            get_lite_status(None)
                .get("running")
                .and_then(|v| v.as_bool()),
            Some(false)
        );
        drop(lease);

        let lease_async = LITE_SIDECAR
            .ensure_running_with(
                PathBuf::from("test-wrapper-delegation-async.gguf"),
                |_, _| spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("restart should succeed");
        assert!(
            lease_async.url().starts_with("http://127.0.0.1:")
                && lease_async.url().ends_with("/v1"),
            "unexpected lite sidecar URL: {}",
            lease_async.url()
        );
        assert_eq!(
            get_lite_status(None)
                .get("running")
                .and_then(|v| v.as_bool()),
            Some(true)
        );

        drop(lease_async);
        reap_lite_server_if_idle_async();
        assert_eq!(
            get_lite_status(None)
                .get("running")
                .and_then(|v| v.as_bool()),
            Some(false)
        );
    }

    #[test]
    fn lite_download_specs_have_valid_pinned_sha256_digests() {
        for model in [
            "syki-lite-v8.2",
            "syki-lite-v8",
            "syki-lite-v8-mini",
            "syki-lite-v7",
            "syki-lite-v7-mini",
            "syki-lite-v6",
            "syki-lite-v5",
            "syki-lite-v4",
            "syki-lite-v3",
            "syki-lite",
        ] {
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
            resolve_download_spec("syki-lite-v7").filename,
            LITE_V7_MODEL_FILE
        );
        assert_eq!(
            resolve_download_spec("syki-lite-v7-mini").filename,
            LITE_V7_MINI_MODEL_FILE
        );
        assert_eq!(
            resolve_download_spec("syki-lite-v6").filename,
            LITE_V6_MODEL_FILE
        );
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
        use std::time::{SystemTime, UNIX_EPOCH};

        let marker: &[u8] = b"SYKI_UNVERIFIED_GGUF_MARKER";
        let server = MockHttpServer::one_shot(MockHttpResponse::binary(marker));

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let run_dir = std::env::temp_dir().join(format!("syki-lite-unverified-{nanos}"));
        std::fs::create_dir_all(&run_dir).unwrap();

        let spec = resolve_download_spec("syki-lite-v5");
        let dest = run_dir.join(spec.filename);
        let part = dest.with_extension("gguf.part");
        let url = format!("{}/{}", server.base_url(), spec.filename);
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

        let captured = server.finish();
        assert_eq!(captured.len(), 1);
        let _ = std::fs::remove_dir_all(&run_dir);
    }

    #[test]
    fn lite_model_download_accepts_verified_bytes_forwards_bearer_and_maps_401_and_cancel() {
        use sha2::{Digest, Sha256};
        use std::time::{SystemTime, UNIX_EPOCH};

        let payload = b"verified-syki-lite-gguf-payload".to_vec();
        let mut hasher = Sha256::new();
        hasher.update(&payload);
        let expected_sha = format!("{:x}", hasher.finalize());

        let server = MockHttpServer::scripted(vec![
            MockHttpResponse::binary(payload.clone()),
            MockHttpResponse::with_status("403 Forbidden", Vec::new()),
        ]);

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let run_dir = std::env::temp_dir().join(format!("syki-lite-verified-{nanos}"));
        std::fs::create_dir_all(&run_dir).unwrap();

        let url = format!("{}/{LITE_V5_MODEL_FILE}", server.base_url());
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

        let captured = server.finish();
        assert_eq!(captured.len(), 2);
        assert_eq!(
            captured[0]
                .header("authorization")
                .map(|s| s.to_ascii_lowercase()),
            Some("bearer hf_test_bearer_123".to_string())
        );

        let _ = std::fs::remove_dir_all(&run_dir);
    }

    #[test]
    fn resolve_lite_model_path_rejects_unc_and_device_paths_and_resolves_local_models() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-lite-model-path-{nanos}"));
        let data_dir = root.join("data");
        let models_dir = data_dir.join("models");
        std::fs::create_dir_all(&models_dir).unwrap();

        let v5_file = models_dir.join(LITE_V5_MODEL_FILE);
        std::fs::write(&v5_file, b"stub-gguf").unwrap();
        let custom_file = models_dir.join("custom-local.gguf");
        std::fs::write(&custom_file, b"stub-custom").unwrap();
        let direct_file = root.join("direct-local.gguf");
        std::fs::write(&direct_file, b"stub-direct").unwrap();

        for bad in [
            r"\\127.0.0.1\share",
            "//127.0.0.1/share",
            r"\\?\C:\test",
            r"\\127.0.0.1\share\model.gguf",
            "//127.0.0.1/share/model.gguf",
            r"\\?\C:\test\model.gguf",
            r"C:\models\model.gguf:stream",
            "C:\\models\\a\0b.gguf",
        ] {
            assert_eq!(
                resolve_lite_model_path(bad, Some(&data_dir)),
                None,
                "expected resolve_lite_model_path to reject invalid path {bad:?}"
            );
        }

        // Valid local model names and direct local paths continue to resolve.
        assert_eq!(
            resolve_lite_model_path("syki-lite-v5", Some(&data_dir)),
            Some(v5_file)
        );
        assert_eq!(
            resolve_lite_model_path("custom-local.gguf", Some(&data_dir)),
            Some(custom_file)
        );
        assert_eq!(
            resolve_lite_model_path(&direct_file.to_string_lossy(), Some(&data_dir)),
            Some(direct_file)
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn remove_lite_deletes_managed_lite_models_only() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let _serial = test_serial_lock();

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-lite-remove-{nanos}"));
        let data_dir = root.join("data");
        let models_dir = data_dir.join("models");
        std::fs::create_dir_all(&models_dir).unwrap();

        let v5_models = models_dir.join(LITE_V5_MODEL_FILE);
        let v4_models = models_dir.join(LITE_V4_MODEL_FILE);
        let v3_models = models_dir.join(LITE_V3_MODEL_FILE);
        let v3_root = data_dir.join(LITE_V3_MODEL_FILE);
        let diagram_file = models_dir.join(DIAGRAM_MODEL_FILE);
        let runtime_file = models_dir.join("llama-server.exe");

        for f in [
            &v5_models,
            &v4_models,
            &v3_models,
            &v3_root,
            &diagram_file,
            &runtime_file,
        ] {
            std::fs::write(f, b"stub").unwrap();
        }

        remove_lite(&data_dir).expect("remove_lite should succeed");

        assert!(!v5_models.exists(), "LITE_V5_MODEL_FILE should be deleted");
        assert!(!v4_models.exists(), "LITE_V4_MODEL_FILE should be deleted");
        assert!(
            !v3_models.exists(),
            "LITE_V3_MODEL_FILE in models/ should be deleted"
        );
        assert!(
            !v3_root.exists(),
            "LITE_V3_MODEL_FILE in data_dir should be deleted"
        );
        assert!(
            diagram_file.exists(),
            "DIAGRAM_MODEL_FILE must be preserved"
        );
        assert!(runtime_file.exists(), "llama-server.exe must be preserved");

        let _ = std::fs::remove_dir_all(&root);
    }

    fn ensure_lite_server_with<S, W>(
        model: &str,
        data_dir: Option<&Path>,
        spawn_child: S,
        wait_health: W,
    ) -> Result<SidecarLease, String>
    where
        S: FnMut(&Path, u16) -> Result<std::process::Child, String>,
        W: FnMut(&mut std::process::Child, u16, u64) -> Result<(), String>,
    {
        let model_path = resolve_lite_model_path(model, data_dir)
            .ok_or_else(|| format!("syki-lite GGUF model not found for '{}'", model.trim()))?;
        let sidecar = sidecar_for_model(model, &model_path);
        sidecar.ensure_running_with(model_path, spawn_child, wait_health)
    }

    #[test]
    fn concurrent_lite_and_diagram_use_separate_sidecar_slots_without_killing_lite() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let _serial = test_serial_lock();
        stop_lite_server();
        let _cleanup = StopOnDrop;

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-lite-slots-{nanos}"));
        let data_dir = root.join("data");
        let models_dir = data_dir.join("models");
        std::fs::create_dir_all(&models_dir).unwrap();
        std::fs::write(models_dir.join(LITE_V5_MODEL_FILE), b"lite-model").unwrap();
        std::fs::write(models_dir.join(DIAGRAM_MODEL_FILE), b"diagram-model").unwrap();

        let lite_lease = ensure_lite_server_with(
            "syki-lite-v5",
            Some(&data_dir),
            |_, _| spawn_dummy_child(),
            |_, _, _| Ok(()),
        )
        .expect("syki-lite startup should succeed");
        let (lite_running_before, lite_port_before) = LITE_SIDECAR.status();
        assert!(lite_running_before);
        assert!(lite_port_before > 0);

        let t0 = Instant::now();
        let diagram_lease = ensure_lite_server_with(
            "syki-diagram",
            Some(&data_dir),
            |_, _| spawn_dummy_child(),
            |_, _, _| Ok(()),
        )
        .expect("syki-diagram startup should succeed immediately in its own slot");
        let elapsed = t0.elapsed();

        assert!(
            elapsed < Duration::from_secs(2),
            "syki-diagram took {:?} while syki-lite lease was active (must not wait 65s)",
            elapsed
        );
        assert_ne!(
            lite_lease.url(),
            diagram_lease.url(),
            "syki-lite and syki-diagram must run on independent loopback ports"
        );
        assert_eq!(
            LITE_SIDECAR.status(),
            (true, lite_port_before),
            "syki-lite child must remain alive on its original port"
        );
        assert!(DIAGRAM_SIDECAR.status().0);

        let status = get_lite_status(Some(&data_dir));
        assert_eq!(status["running"], true);
        assert_eq!(status["liteRunning"], true);
        assert_eq!(status["diagramRunning"], true);

        stop_lite_server();
        let status_after = get_lite_status(Some(&data_dir));
        assert_eq!(status_after["running"], false);
        assert_eq!(status_after["liteRunning"], false);
        assert_eq!(status_after["diagramRunning"], false);
        assert_eq!(LITE_SIDECAR.status(), (false, 0));
        assert_eq!(DIAGRAM_SIDECAR.status(), (false, 0));

        drop(diagram_lease);
        drop(lite_lease);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cascade_fast_and_strong_use_separate_sidecar_slots() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let _serial = test_serial_lock();
        stop_lite_server();
        let _cleanup = StopOnDrop;

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-lite-cascade-slots-{nanos}"));
        let data_dir = root.join("data");
        let models_dir = data_dir.join("models");
        std::fs::create_dir_all(&models_dir).unwrap();
        std::fs::write(models_dir.join(LITE_V8_MINI_MODEL_FILE), b"fast-2b").unwrap();
        std::fs::write(models_dir.join(LITE_V8_2_MODEL_FILE), b"strong-4b").unwrap();

        let fast_path = resolve_lite_model_path("syki-lite-v8-mini", Some(&data_dir)).unwrap();
        let strong_path = resolve_lite_model_path("syki-lite-v8.2", Some(&data_dir)).unwrap();

        let fast_lease = CASCADE_FAST_SIDECAR
            .ensure_running_with(fast_path, |_, _| spawn_dummy_child(), |_, _, _| Ok(()))
            .expect("fast 2B startup should succeed");
        let strong_lease = LITE_SIDECAR
            .ensure_running_with(strong_path, |_, _| spawn_dummy_child(), |_, _, _| Ok(()))
            .expect("strong 4B startup should succeed");

        assert_ne!(fast_lease.url(), strong_lease.url());
        assert!(CASCADE_FAST_SIDECAR.status().0);
        assert!(LITE_SIDECAR.status().0);

        stop_lite_server();
        assert_eq!(CASCADE_FAST_SIDECAR.status(), (false, 0));
        assert_eq!(LITE_SIDECAR.status(), (false, 0));

        drop(strong_lease);
        drop(fast_lease);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn uninstalling_other_features_preserves_shared_runtime_until_last_model_removed() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let _serial = test_serial_lock();
        let _dec_guard = crate::decision::decision_sidecar_test_lock();

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-shared-rt-uninstall-{nanos}"));
        let data_dir = root.join("data");
        let rt_dir = model_installer::runtime_dir(&data_dir);
        let models_dir = data_dir.join("models");
        let decision_dir = data_dir.join("decision");
        let ghost_dir = data_dir.join("ghost");
        std::fs::create_dir_all(&rt_dir).unwrap();
        std::fs::create_dir_all(&models_dir).unwrap();
        std::fs::create_dir_all(&decision_dir).unwrap();
        std::fs::create_dir_all(&ghost_dir).unwrap();

        let bin_name = if cfg!(windows) {
            "llama-server.exe"
        } else {
            "llama-server"
        };
        let rt_bin = rt_dir.join(bin_name);
        std::fs::write(&rt_bin, b"shared-runtime").unwrap();
        let canonical_rt_bin = std::fs::canonicalize(&rt_bin).unwrap();
        std::fs::write(rt_dir.join("ggml.dll"), b"shared-dll").unwrap();
        std::fs::write(
            decision_dir.join(crate::decision::DECISION_MODEL_FILE),
            b"decision-gguf",
        )
        .unwrap();
        std::fs::write(
            ghost_dir.join(crate::ghost::GHOST_MODEL_FILE),
            b"ghost-gguf",
        )
        .unwrap();
        std::fs::write(models_dir.join(LITE_V5_MODEL_FILE), b"lite-gguf").unwrap();
        std::fs::write(models_dir.join(DIAGRAM_MODEL_FILE), b"diagram-gguf").unwrap();

        // Removing decision leaves runtime intact in <data_dir>/runtime for lite, diagram, and ghost.
        crate::decision::remove_decision(&data_dir).expect("remove_decision should succeed");
        assert!(!decision_dir.exists());
        assert_eq!(
            resolve_lite_runtime_path(Some(&data_dir)),
            Some(canonical_rt_bin.clone())
        );
        assert!(crate::ghost::resolve_ghost_runtime_path(Some(&data_dir)).is_some());

        // Removing ghost leaves runtime intact for lite and diagram.
        crate::ghost::remove_ghost(&data_dir).expect("remove_ghost should succeed");
        assert!(!ghost_dir.exists());
        assert_eq!(
            resolve_lite_runtime_path(Some(&data_dir)),
            Some(canonical_rt_bin.clone())
        );

        // Removing lite leaves runtime intact because diagram is still installed.
        remove_lite(&data_dir).expect("remove_lite should succeed");
        assert_eq!(
            resolve_lite_runtime_path(Some(&data_dir)),
            Some(canonical_rt_bin)
        );

        // Removing the last remaining model removes <data_dir>/runtime cleanly.
        remove_diagram(&data_dir).expect("remove_diagram should succeed");
        assert!(
            !rt_dir.exists(),
            "<data_dir>/runtime must be removed once no managed local AI model remains"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn remove_decision_migrates_legacy_runtime_when_lite_still_installed() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let _serial = test_serial_lock();
        let _dec_guard = crate::decision::decision_sidecar_test_lock();

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-legacy-rt-migrate-{nanos}"));
        let data_dir = root.join("data");
        let models_dir = data_dir.join("models");
        let decision_dir = data_dir.join("decision");
        std::fs::create_dir_all(&models_dir).unwrap();
        std::fs::create_dir_all(&decision_dir).unwrap();

        std::fs::write(
            decision_dir.join(model_installer::LLAMA_RUNTIME_FILE),
            b"legacy-runtime",
        )
        .unwrap();
        std::fs::write(decision_dir.join("ggml.dll"), b"legacy-dll").unwrap();
        std::fs::write(
            decision_dir.join(crate::decision::DECISION_MODEL_FILE),
            b"decision-gguf",
        )
        .unwrap();
        std::fs::write(models_dir.join(LITE_V5_MODEL_FILE), b"lite-gguf").unwrap();

        crate::decision::remove_decision(&data_dir).expect("remove_decision should succeed");
        assert!(!decision_dir.exists());
        let expected_rt =
            model_installer::runtime_dir(&data_dir).join(model_installer::LLAMA_RUNTIME_FILE);
        assert!(
            expected_rt.is_file(),
            "legacy runtime must be preserved in <data_dir>/runtime when syki-lite remains"
        );
        assert!(model_installer::runtime_dir(&data_dir)
            .join("ggml.dll")
            .is_file());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn reap_lite_server_if_idle_async_reaps_unleased_lite_and_diagram_sidecars() {
        let _serial = test_serial_lock();
        stop_lite_server();
        let _cleanup = StopOnDrop;

        let lite_lease = LITE_SIDECAR
            .ensure_running_with(
                PathBuf::from("test-reap-lite.gguf"),
                |_, _| spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("lite startup should succeed");
        let diagram_lease = DIAGRAM_SIDECAR
            .ensure_running_with(
                PathBuf::from("test-reap-diagram.gguf"),
                |_, _| spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("diagram startup should succeed");

        assert!(LITE_SIDECAR.status().0);
        assert!(DIAGRAM_SIDECAR.status().0);

        // Drop only the lite lease; diagram remains leased.
        drop(lite_lease);
        reap_lite_server_if_idle_async();
        assert_eq!(LITE_SIDECAR.status(), (false, 0));
        assert!(
            DIAGRAM_SIDECAR.status().0,
            "leased diagram sidecar must remain running across detach reap"
        );

        // Drop diagram lease and reap again.
        drop(diagram_lease);
        reap_lite_server_if_idle_async();
        assert_eq!(DIAGRAM_SIDECAR.status(), (false, 0));
    }

    #[test]
    fn ensure_cascade_lite_servers_rejects_identical_fast_and_strong_model_paths() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-cascade-same-path-{nanos}"));
        let models_dir = root.join("models");
        std::fs::create_dir_all(&models_dir).unwrap();
        let only_4b = models_dir.join(LITE_V8_2_MODEL_FILE);
        std::fs::write(&only_4b, b"dummy-4b").unwrap();

        let only_4b_str = only_4b.to_string_lossy().to_string();
        let err = match ensure_cascade_lite_servers(&only_4b_str, &only_4b_str, Some(&root)) {
            Ok(_) => panic!("identical fast and strong model paths must be rejected"),
            Err(e) => e,
        };
        assert!(
            err.contains("Both 2B (v8-mini) and 4B (v8.4)"),
            "unexpected error: {err}"
        );

        let _ = std::fs::remove_dir_all(&root);
    }
}
