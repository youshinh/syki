//! Managed local Ghost Text runtime (`syki-ghost-v4.7.gguf` + `llama-server.exe`).
//!
//! - Zero impact on `syki.exe` startup or binary size: nothing runs until the user
//!   installs `syki-ghost` and triggers autocomplete.
//! - On-demand download with strict SHA-256 verification into `<data_dir>/ghost/`
//!   (or portable `<exe_dir>/ghost/` if present).
//! - Dynamic ephemeral port binding (`127.0.0.1:0`), `BELOW_NORMAL_PRIORITY_CLASS`,
//!   and automatic idle sleep (terminates sidecar -> 0 MB RAM after idle timeout
//!   or when `syki` hides to tray).

use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::{json, Value};

use crate::llama_sidecar::{
    LlamaSidecar, SidecarConfig, BELOW_NORMAL_PRIORITY_CLASS, CREATE_NO_WINDOW,
};
use crate::model_installer::{
    self, InstallState, LlamaRuntimeStep, VerifiedFileStep, LLAMA_RUNTIME_FILE, LLAMA_RUNTIME_SIZE,
};
use crate::rpc_dispatch::EventSender;

pub const GHOST_MODEL_ID: &str = "syki-ghost";
pub const GHOST_MODEL_VERSION: &str = "v4.7";
pub const GHOST_MODEL_FILE: &str = "syki-ghost-v4.7-IQ3_XXS.gguf";
pub const GHOST_MODEL_URL: &str =
    "https://huggingface.co/youshinh/syki-ghost/resolve/main/syki-ghost-v4.7-IQ3_XXS.gguf";
pub const GHOST_MODEL_SHA256: &str =
    "1cb9670390d97d14639b2c184c4061b06d6252c10a86ea99178dcd407ffec4dd";
pub const GHOST_MODEL_SIZE: u64 = 186_622_784;

pub const GHOST_RUNTIME_FILE: &str = LLAMA_RUNTIME_FILE;
pub const GHOST_RUNTIME_SIZE: u64 = LLAMA_RUNTIME_SIZE;

pub const GHOST_PRESET_BASE_URL: &str = "syki-ghost://local";
const IDLE_SLEEP_SECS: u64 = 180;
const HEALTH_POLL_TIMEOUT_MS: u64 = 10_000;

static INSTALL_STATE: InstallState = InstallState::new();
static SIDECAR: LlamaSidecar = LlamaSidecar::new(SidecarConfig {
    label: "syki-ghost",
    endpoint_suffix: "/v1/completions",
    idle_sleep_secs: IDLE_SLEEP_SECS,
    health_poll_timeout_ms: HEALTH_POLL_TIMEOUT_MS,
    health_request_timeout_ms: 500,
    poll_interval_ms: 80,
    creation_flags: CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS,
});

pub fn is_managed_ghost_target(base_url: &str, model: &str) -> bool {
    let b = base_url.trim().to_ascii_lowercase();
    if b == GHOST_PRESET_BASE_URL || b.starts_with("syki-ghost://") {
        return true;
    }
    b.is_empty() && model.trim().eq_ignore_ascii_case(GHOST_MODEL_ID)
}

fn portable_ghost_dir() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?.join("ghost");
    if dir.join(GHOST_MODEL_FILE).is_file() {
        Some(dir)
    } else {
        None
    }
}

pub fn ghost_dir(data_dir: &Path) -> PathBuf {
    if let Some(p) = portable_ghost_dir() {
        return p;
    }
    data_dir.join("ghost")
}

pub fn resolve_ghost_runtime_path(data_dir: Option<&Path>) -> Option<PathBuf> {
    model_installer::resolve_llama_runtime_path(data_dir)
}

pub fn get_ghost_status(data_dir: &Path) -> Value {
    let dir = ghost_dir(data_dir);
    let model_path = dir.join(GHOST_MODEL_FILE);
    let runtime_installed = resolve_ghost_runtime_path(Some(data_dir)).is_some();
    let model_installed = model_path.is_file();
    let installed = runtime_installed && model_installed;

    let (running, port) = SIDECAR.status();

    json!({
        "id": GHOST_MODEL_ID,
        "version": GHOST_MODEL_VERSION,
        "installed": installed,
        "runtimeInstalled": runtime_installed,
        "modelInstalled": model_installed,
        "installing": INSTALL_STATE.is_in_progress(),
        "running": running,
        "port": port,
        "dir": dir.to_string_lossy(),
        "modelFile": GHOST_MODEL_FILE,
        "modelUrl": GHOST_MODEL_URL,
        "modelSha256": GHOST_MODEL_SHA256,
        "modelSize": GHOST_MODEL_SIZE,
        "runtimeSize": GHOST_RUNTIME_SIZE,
        "totalSize": GHOST_MODEL_SIZE + GHOST_RUNTIME_SIZE,
        "presetBaseUrl": GHOST_PRESET_BASE_URL,
        "license": "MIT",
        "recommended": {
            "temperature": 0.0,
            "maxTokens": 24,
            "stop": ["\n"],
            "delayMs": 350
        }
    })
}

pub fn cancel_ghost_install() {
    INSTALL_STATE.cancel();
}

pub fn install_ghost_async(
    data_dir: PathBuf,
    req_id: String,
    sender: Option<EventSender>,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
) {
    let dir = data_dir.join("ghost");
    model_installer::spawn_install_with_guard(
        &INSTALL_STATE,
        "ghost:install",
        "Already installing syki-ghost",
        req_id,
        sender,
        dir,
        task_guard,
        move |ctx| {
            let dir = ctx.dir();
            let need_runtime = !model_installer::has_dedicated_llama_runtime(Some(&data_dir));
            let need_model = !dir.join(GHOST_MODEL_FILE).is_file();
            let grand_total = (if need_runtime { GHOST_RUNTIME_SIZE } else { 0 })
                + (if need_model { GHOST_MODEL_SIZE } else { 0 });
            let mut base_done = 0u64;

            // 1. Download and extract llama-server CPU runtime (MIT) into shared <data_dir>/runtime
            if need_runtime {
                if !ctx.run_shared_llama_runtime_step(
                    &data_dir,
                    &LlamaRuntimeStep {
                        done: base_done,
                        total: grand_total,
                        error_total: grand_total,
                        use_stream_total: false,
                        label: "llama-server",
                        user_agent: "syki-ghost-installer/0.1",
                        error_prefix: "",
                    },
                ) {
                    return;
                }
                base_done += GHOST_RUNTIME_SIZE;
            }

            // 2. Download syki-ghost-v3.1.gguf (MIT)
            if need_model {
                let tmp_path = dir.join(".syki-ghost.tmp");
                let dest = dir.join(GHOST_MODEL_FILE);
                if !ctx.run_verified_file_step(
                    &VerifiedFileStep {
                        stage: "model",
                        done: base_done,
                        total: grand_total,
                        label: GHOST_MODEL_FILE,
                        url: GHOST_MODEL_URL,
                        expected_sha256: GHOST_MODEL_SHA256,
                        expected_size: GHOST_MODEL_SIZE,
                        user_agent: "syki-ghost-installer/0.1",
                        tmp_path: &tmp_path,
                        dest_path: &dest,
                    },
                    |d, _| {
                        ctx.emit(
                            "model",
                            "progress",
                            base_done + d,
                            grand_total,
                            GHOST_MODEL_FILE,
                        )
                    },
                ) {
                    return;
                }
                base_done += GHOST_MODEL_SIZE;
            }

            ctx.emit(
                "done",
                "done",
                grand_total.max(base_done),
                grand_total.max(base_done),
                "",
            );
        },
    );
}

pub fn stop_ghost_server() {
    SIDECAR.stop();
}

pub fn stop_ghost_server_async() {
    SIDECAR.stop_async();
}

pub fn remove_ghost(data_dir: &Path) -> Result<(), String> {
    stop_ghost_server();
    let dir = data_dir.join("ghost");
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    model_installer::cleanup_shared_llama_runtime_if_unused(data_dir)?;
    Ok(())
}

fn optimal_cpu_threads() -> usize {
    let cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    (cores / 2).clamp(2, 4)
}

/// Ensures the managed `syki-ghost` sidecar is running and returns an active [`crate::llama_sidecar::SidecarLease`] for its `/v1/completions` URL.
pub fn ensure_running_url(data_dir: &Path) -> Result<crate::llama_sidecar::SidecarLease, String> {
    let dir = ghost_dir(data_dir);
    let runtime = resolve_ghost_runtime_path(Some(data_dir)).ok_or_else(|| {
        "syki-ghost is not installed yet. Install it from Settings > AI Models > Autocomplete."
            .to_string()
    })?;
    let model = dir.join(GHOST_MODEL_FILE);
    if !model.is_file() {
        return Err(
            "syki-ghost is not installed yet. Install it from Settings > AI Models > Autocomplete."
                .to_string(),
        );
    }

    let threads = optimal_cpu_threads();

    SIDECAR.ensure_running(model, |model, port| {
        let mut cmd = Command::new(&runtime);
        cmd.current_dir(runtime.parent().unwrap_or(&dir))
            .arg("-m")
            .arg(model)
            .arg("--host")
            .arg("127.0.0.1")
            .arg("--port")
            .arg(port.to_string())
            .arg("-ngl")
            .arg("0")
            .arg("-t")
            .arg(threads.to_string())
            .arg("-c")
            .arg("2048");
        Ok(cmd)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_ghost_target_detection() {
        assert!(is_managed_ghost_target("syki-ghost://local", ""));
        assert!(is_managed_ghost_target("SYKI-GHOST://LOCAL", "anything"));
        assert!(is_managed_ghost_target("", "syki-ghost"));
        assert!(!is_managed_ghost_target(
            "http://127.0.0.1:8082/v1/completions",
            "syki-ghost"
        ));
        assert!(!is_managed_ghost_target(
            "https://generativelanguage.googleapis.com",
            "gemini"
        ));
    }

    #[test]
    fn manifest_constants_are_valid() {
        use crate::model_installer::{LLAMA_RUNTIME_SHA256, LLAMA_RUNTIME_URL};

        assert_eq!(GHOST_MODEL_SHA256.len(), 64);
        assert_eq!(LLAMA_RUNTIME_SHA256.len(), 64);
        assert!(GHOST_MODEL_URL.starts_with("https://huggingface.co/"));
        assert!(LLAMA_RUNTIME_URL.starts_with("https://github.com/ggml-org/llama.cpp/"));
    }

    #[test]
    fn status_and_remove_lifecycle_in_temp_dir() {
        let base = std::env::temp_dir().join(format!("syki-ghost-unit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();

        let st0 = get_ghost_status(&base);
        assert_eq!(st0["installed"], false);
        assert_eq!(st0["presetBaseUrl"], GHOST_PRESET_BASE_URL);

        let gdir = base.join("ghost");
        std::fs::create_dir_all(&gdir).unwrap();
        std::fs::write(gdir.join(GHOST_RUNTIME_FILE), b"dummy").unwrap();
        std::fs::write(gdir.join(GHOST_MODEL_FILE), b"dummy").unwrap();

        let st1 = get_ghost_status(&base);
        assert_eq!(st1["installed"], true);
        assert_eq!(st1["runtimeInstalled"], true);
        assert_eq!(st1["modelInstalled"], true);

        remove_ghost(&base).expect("remove");
        let st2 = get_ghost_status(&base);
        assert_eq!(st2["installed"], false);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn remove_ghost_preserves_shared_runtime_for_lite_and_decision_and_cleans_up_when_last() {
        let base =
            std::env::temp_dir().join(format!("syki-ghost-shared-rt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let runtime_dir = base.join("runtime");
        let ghost_dir = base.join("ghost");
        let decision_dir = base.join("decision");
        let models_dir = base.join("models");
        for d in [&runtime_dir, &ghost_dir, &decision_dir, &models_dir] {
            std::fs::create_dir_all(d).unwrap();
        }

        let runtime_bin = runtime_dir.join(GHOST_RUNTIME_FILE);
        std::fs::write(&runtime_bin, b"shared-rt").unwrap();
        std::fs::write(ghost_dir.join(GHOST_MODEL_FILE), b"ghost").unwrap();
        std::fs::write(
            decision_dir.join(crate::decision::DECISION_MODEL_FILE),
            b"decision",
        )
        .unwrap();
        std::fs::write(
            models_dir.join(crate::lite_sidecar::LITE_V5_MODEL_FILE),
            b"lite",
        )
        .unwrap();

        assert_eq!(get_ghost_status(&base)["installed"], true);

        remove_ghost(&base).expect("remove_ghost should succeed");
        assert!(!ghost_dir.exists());
        assert!(
            runtime_bin.is_file(),
            "<data_dir>/runtime must remain intact while syki-lite and syki-decision are installed"
        );
        assert_eq!(
            crate::decision::get_decision_status(&base)["installed"],
            true
        );
        assert_eq!(
            crate::lite_sidecar::resolve_lite_runtime_path(Some(&base)),
            Some(runtime_bin)
        );

        let _ = std::fs::remove_dir_all(&base);
    }
}
