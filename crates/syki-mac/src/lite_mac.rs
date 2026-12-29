//! macOS managed local `syki-lite` / `syki-small` / `syki-diagram` sidecar runtime.
//!
//! Kept self-contained inside `syki-mac` with zero extra crate dependencies:
//! uses macOS system utilities (`/usr/bin/curl`, `/usr/bin/shasum`, `/usr/bin/tar`)
//! to download and verify the official `llama.cpp` (`b12818`) macOS binary and
//! managed GGUF models, then supervises `llama-server` on `127.0.0.1` with
//! ephemeral ports, `/health` polling, 5-minute idle sleep, and clean shutdown.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::speech_mac::EmitJs;

pub const LITE_HF_REPO_BASE: &str = "https://huggingface.co/youshinh/syki-lite/resolve/main";
pub const SMALL_HF_REPO_BASE: &str = "https://huggingface.co/youshinh/syki-small/resolve/main";
pub const DIAGRAM_HF_REPO_BASE: &str = "https://huggingface.co/youshinh/syki-diagram/resolve/main";

pub const DECISION_MODEL_FILE: &str = "syki-decision-v2-16l-Q4_K_M.gguf";
pub const DECISION_MODEL_URL: &str =
    "https://huggingface.co/youshinh/syki-decision/resolve/main/syki-decision-v2-16l-Q4_K_M.gguf";
pub const DECISION_MODEL_SHA256: &str =
    "0c845aa47a43c0b50f471c1c1d6d132a755cacb73931e1a42b1c74a26647ba11";
pub const DECISION_MODEL_SIZE: u64 = 171_840_224;

static DECISION_INSTALL_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static DECISION_INSTALL_CANCEL: AtomicBool = AtomicBool::new(false);

pub const GHOST_MODEL_ID: &str = "syki-ghost";
pub const GHOST_MODEL_VERSION: &str = "v4.7";
pub const GHOST_MODEL_FILE: &str = "syki-ghost-v4.7-IQ3_XXS.gguf";
pub const GHOST_MODEL_URL: &str =
    "https://huggingface.co/youshinh/syki-ghost/resolve/main/syki-ghost-v4.7-IQ3_XXS.gguf";
pub const GHOST_MODEL_SHA256: &str =
    "1cb9670390d97d14639b2c184c4061b06d6252c10a86ea99178dcd407ffec4dd";
pub const GHOST_MODEL_SIZE: u64 = 186_622_784;
pub const GHOST_PRESET_BASE_URL: &str = "syki-ghost://local";

static GHOST_INSTALL_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static GHOST_INSTALL_CANCEL: AtomicBool = AtomicBool::new(false);

pub const PII_MODEL_FILE: &str = "model_int8_full.onnx";
pub const PII_MODEL_URL: &str =
    "https://huggingface.co/youshinh/syki-filter/resolve/main/model_int8_full.onnx";
pub const PII_MODEL_SHA256: &str =
    "a5aa9e8254a8e570bd85ad684ec7f76ee55258bfdc326e1ed9a9c975426926b0";
pub const PII_MODEL_SIZE: u64 = 133_613_962;

pub const PII_TOKENIZER_FILE: &str = "tokenizer.json";
pub const PII_TOKENIZER_URL: &str =
    "https://huggingface.co/youshinh/syki-filter/resolve/main/tokenizer.json";
pub const PII_TOKENIZER_SHA256: &str =
    "255aae49a5d53eb49a010007d725b0cfe5b9394b169b9996defb297aa7d63c61";
pub const PII_TOKENIZER_SIZE: u64 = 6_724_973;

pub const PII_MANIFEST_FILE: &str = "manifest.json";
pub const PII_MANIFEST_URL: &str =
    "https://huggingface.co/youshinh/syki-filter/resolve/main/manifest.json";
pub const PII_MANIFEST_SHA256: &str =
    "fd035bf134478296e18dd85c09da7dcdadf15423e20b0e74f87637d27d4b0db1";
pub const PII_MANIFEST_SIZE: u64 = 382;

#[cfg(target_arch = "aarch64")]
pub const ORT_MACOS_RUNTIME: RuntimeArchiveSpec = RuntimeArchiveSpec {
    url: "https://github.com/microsoft/onnxruntime/releases/download/v1.23.2/onnxruntime-osx-arm64-1.23.2.tgz",
    sha256: "b4d513ab2b26f088c66891dbbc1408166708773d7cc4163de7bdca0e9bbb7856",
    size: 9_999_931,
};

#[cfg(not(target_arch = "aarch64"))]
pub const ORT_MACOS_RUNTIME: RuntimeArchiveSpec = RuntimeArchiveSpec {
    url: "https://github.com/microsoft/onnxruntime/releases/download/v1.23.2/onnxruntime-osx-x86_64-1.23.2.tgz",
    sha256: "d10359e16347b57d9959f7e80a225a5b4a66ed7d7e007274a15cae86836485a6",
    size: 11_676_322,
};

static PII_INSTALL_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static PII_INSTALL_CANCEL: AtomicBool = AtomicBool::new(false);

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

pub const SMALL_V5_MODEL_FILE: &str = "syki-v5-v5_grpo2c_a075-Q4_K_M.gguf";
pub const SMALL_V5_MODEL_SHA256: &str =
    "abadfd1f63bf607b6844acbea71be5f33c7a88e84dec4f1e8882edfde792371d";
pub const SMALL_V5_MODEL_SIZE: u64 = 5_304_886_080;

pub const DIAGRAM_MODEL_FILE: &str = "syki-diagram-v2-qwen35-0.8b-Q4_K_M.gguf";
pub const DIAGRAM_MODEL_SHA256: &str =
    "9a39c981d56bfa6233a101c170a04290a5cef1ce7f46a321c6e5f777fa4542cc";
pub const DIAGRAM_MODEL_SIZE: u64 = 534_701_728;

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RuntimeArchiveSpec {
    pub url: &'static str,
    pub sha256: &'static str,
    pub size: u64,
}

#[cfg(target_arch = "aarch64")]
pub const LLAMA_MACOS_RUNTIME: RuntimeArchiveSpec = RuntimeArchiveSpec {
    url: "https://github.com/ggml-org/llama.cpp/releases/download/b12818/llama-b12818-bin-macos-arm64.tar.gz",
    sha256: "b05fc72e0ed39d343f7e955d3fc67087ea56e161dc0cfb462f5f0163af372234",
    size: 16_928_757,
};

#[cfg(not(target_arch = "aarch64"))]
pub const LLAMA_MACOS_RUNTIME: RuntimeArchiveSpec = RuntimeArchiveSpec {
    url: "https://github.com/ggml-org/llama.cpp/releases/download/b12818/llama-b12818-bin-macos-x64.tar.gz",
    sha256: "fb387c67db69f9b40ff920a54353f235b8c112744a662350a3f129940dfaf85a",
    size: 12_657_418,
};

const LLAMA_RUNTIME_BIN: &str = "llama-server";
const LLAMA_RUNTIME_DIR_NAME: &str = "runtime";
const IDLE_SLEEP_SECS: u64 = 300;
const HEALTH_TIMEOUT_MS: u64 = 20_000;
const DEFAULT_THREADS: usize = 8;
const LITE_DEFAULT_CTX: usize = 2048;
const SMALL_DEFAULT_CTX: usize = 4096;
const DIAGRAM_DEFAULT_CTX: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModelDownloadSpec {
    pub repo_base: &'static str,
    pub filename: &'static str,
    pub sha256: &'static str,
    pub expected_size: u64,
}

static INSTALL_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static INSTALL_CANCEL: AtomicBool = AtomicBool::new(false);

struct RunningSidecar {
    child: Child,
    port: u16,
    model_path: PathBuf,
    last_used: Instant,
}

static LITE_SIDECAR: OnceLock<Mutex<Option<RunningSidecar>>> = OnceLock::new();
static DIAGRAM_SIDECAR: OnceLock<Mutex<Option<RunningSidecar>>> = OnceLock::new();

fn sidecar_slot(is_diagram: bool) -> &'static Mutex<Option<RunningSidecar>> {
    if is_diagram {
        DIAGRAM_SIDECAR.get_or_init(|| Mutex::new(None))
    } else {
        LITE_SIDECAR.get_or_init(|| Mutex::new(None))
    }
}

pub fn is_small_model_id(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    lower.contains("syki-small") || lower.contains("v5_grpo2c") || lower == "small"
}

fn is_diagram_model_id(model: &str) -> bool {
    model.trim().to_ascii_lowercase().contains("diagram")
}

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
            LITE_V5_MODEL_FILE.to_string(),
            "syki-lite-v5-Q4_K_M.gguf".to_string(),
            LITE_V4_MODEL_FILE.to_string(),
        ];
    }
    if lower.contains("v4") {
        return vec![
            LITE_V4_MODEL_FILE.to_string(),
            LITE_V3_MODEL_FILE.to_string(),
        ];
    }
    if lower.contains("v3") {
        return vec![
            LITE_V3_MODEL_FILE.to_string(),
            LITE_V4_MODEL_FILE.to_string(),
        ];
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
        LITE_V4_MODEL_FILE.to_string(),
        LITE_V3_MODEL_FILE.to_string(),
    ]
}

pub fn resolve_download_spec(model: &str) -> ModelDownloadSpec {
    let lower = model.trim().to_ascii_lowercase();
    if lower.contains("diagram") {
        ModelDownloadSpec {
            repo_base: DIAGRAM_HF_REPO_BASE,
            filename: DIAGRAM_MODEL_FILE,
            sha256: DIAGRAM_MODEL_SHA256,
            expected_size: DIAGRAM_MODEL_SIZE,
        }
    } else if is_small_model_id(model) {
        ModelDownloadSpec {
            repo_base: SMALL_HF_REPO_BASE,
            filename: SMALL_V5_MODEL_FILE,
            sha256: SMALL_V5_MODEL_SHA256,
            expected_size: SMALL_V5_MODEL_SIZE,
        }
    } else if lower.contains("v8-mini") || lower.contains("v8_mini") {
        ModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V8_MINI_MODEL_FILE,
            sha256: LITE_V8_MINI_MODEL_SHA256,
            expected_size: LITE_V8_MINI_MODEL_SIZE,
        }
    } else if lower.contains("v8.4") || lower.contains("v8_4") {
        ModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V8_4_MODEL_FILE,
            sha256: LITE_V8_4_MODEL_SHA256,
            expected_size: LITE_V8_4_MODEL_SIZE,
        }
    } else if lower.contains("v8.2") || lower.contains("v8_2") {
        ModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V8_2_MODEL_FILE,
            sha256: LITE_V8_2_MODEL_SHA256,
            expected_size: LITE_V8_2_MODEL_SIZE,
        }
    } else if lower.contains("v8") {
        ModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V8_MODEL_FILE,
            sha256: LITE_V8_MODEL_SHA256,
            expected_size: LITE_V8_MODEL_SIZE,
        }
    } else if lower.contains("v7-mini") || lower.contains("v7_mini") {
        ModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V7_MINI_MODEL_FILE,
            sha256: LITE_V7_MINI_MODEL_SHA256,
            expected_size: LITE_V7_MINI_MODEL_SIZE,
        }
    } else if lower.contains("mini") {
        ModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V8_MINI_MODEL_FILE,
            sha256: LITE_V8_MINI_MODEL_SHA256,
            expected_size: LITE_V8_MINI_MODEL_SIZE,
        }
    } else if lower.contains("v7") {
        ModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V7_MODEL_FILE,
            sha256: LITE_V7_MODEL_SHA256,
            expected_size: LITE_V7_MODEL_SIZE,
        }
    } else if lower.contains("v6") {
        ModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V6_MODEL_FILE,
            sha256: LITE_V6_MODEL_SHA256,
            expected_size: LITE_V6_MODEL_SIZE,
        }
    } else if lower.contains("v5") {
        ModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V5_MODEL_FILE,
            sha256: LITE_V5_MODEL_SHA256,
            expected_size: LITE_V5_MODEL_SIZE,
        }
    } else if lower.contains("v4") {
        ModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V4_MODEL_FILE,
            sha256: LITE_V4_MODEL_SHA256,
            expected_size: LITE_V4_MODEL_SIZE,
        }
    } else if lower.contains("v3") {
        ModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V3_MODEL_FILE,
            sha256: LITE_V3_MODEL_SHA256,
            expected_size: LITE_V3_MODEL_SIZE,
        }
    } else {
        ModelDownloadSpec {
            repo_base: LITE_HF_REPO_BASE,
            filename: LITE_V8_4_MODEL_FILE,
            sha256: LITE_V8_4_MODEL_SHA256,
            expected_size: LITE_V8_4_MODEL_SIZE,
        }
    }
}

pub fn build_llama_server_args(model_path: &Path, port: u16) -> Vec<String> {
    let fname = model_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    let is_diagram = fname.to_ascii_lowercase().contains("syki-diagram");
    let is_small = is_small_model_id(fname);
    let ctx_size = if is_diagram {
        DIAGRAM_DEFAULT_CTX
    } else if is_small {
        SMALL_DEFAULT_CTX
    } else {
        LITE_DEFAULT_CTX
    };
    let alias = if is_diagram {
        "syki-diagram"
    } else if is_small {
        "syki-small"
    } else {
        "syki-lite"
    };
    let ngl = if cfg!(target_arch = "aarch64") {
        "99"
    } else {
        "0"
    };
    let mut args = vec![
        "-m".to_string(),
        model_path.to_string_lossy().to_string(),
        "--host".to_string(),
        "127.0.0.1".to_string(),
        "--port".to_string(),
        port.to_string(),
        "-ngl".to_string(),
        ngl.to_string(),
        "-t".to_string(),
        DEFAULT_THREADS.to_string(),
        "-np".to_string(),
        "1".to_string(),
        "-c".to_string(),
        ctx_size.to_string(),
    ];
    if is_small {
        args.push("--reasoning".to_string());
        args.push("auto".to_string());
        args.push("--reasoning-format".to_string());
        args.push("deepseek".to_string());
        args.push("--chat-template-kwargs".to_string());
        args.push(r#"{"reasoning_effort":"low"}"#.to_string());
    } else {
        args.push("--skip-chat-parsing".to_string());
        args.push("--reasoning".to_string());
        args.push("off".to_string());
        args.push("--chat-template-kwargs".to_string());
        args.push(r#"{"enable_thinking":false}"#.to_string());
    }
    args.push("--alias".to_string());
    args.push(alias.to_string());
    args
}

pub fn resolve_runtime_path(data_dir: &Path) -> Option<PathBuf> {
    let managed = data_dir
        .join(LLAMA_RUNTIME_DIR_NAME)
        .join(LLAMA_RUNTIME_BIN);
    if managed.is_file() {
        return Some(managed);
    }
    for sys in [
        "/opt/homebrew/bin/llama-server",
        "/usr/local/bin/llama-server",
    ] {
        let p = PathBuf::from(sys);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

pub fn resolve_model_path(model: &str, data_dir: &Path) -> Option<PathBuf> {
    let candidates = model_filename_candidates(model);
    let mut dirs = vec![data_dir.join("models"), data_dir.to_path_buf()];
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        dirs.push(home.join("models"));
    }
    for name in candidates {
        for dir in &dirs {
            let p = dir.join(&name);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

fn slot_status(is_diagram: bool) -> bool {
    let Ok(mut guard) = sidecar_slot(is_diagram).lock() else {
        return false;
    };
    if let Some(ref mut proc_state) = *guard {
        if let Ok(Some(_)) = proc_state.child.try_wait() {
            *guard = None;
            return false;
        }
        return true;
    }
    false
}

pub fn get_lite_status(data_dir: &Path) -> Value {
    let runtime_path = resolve_runtime_path(data_dir);
    let find = |id: &str, file: &str| {
        resolve_model_path(id, data_dir)
            .filter(|p| p.file_name().and_then(|n| n.to_str()) == Some(file))
    };
    let v3_path = find("syki-lite-v3", LITE_V3_MODEL_FILE);
    let v4_path = find("syki-lite-v4", LITE_V4_MODEL_FILE);
    let v5_path = resolve_model_path("syki-lite-v5", data_dir).filter(|p| {
        matches!(
            p.file_name().and_then(|n| n.to_str()),
            Some(LITE_V5_MODEL_FILE | "syki-lite-v5-Q4_K_M.gguf")
        )
    });
    let v6_path = find("syki-lite-v6", LITE_V6_MODEL_FILE);
    let v7_mini_path = find("syki-lite-v7-mini", LITE_V7_MINI_MODEL_FILE);
    let v7_path = find("syki-lite-v7", LITE_V7_MODEL_FILE);
    let v8_mini_path = find("syki-lite-v8-mini", LITE_V8_MINI_MODEL_FILE);
    let v8_path = find("syki-lite-v8", LITE_V8_MODEL_FILE);
    let v8_2_path = find("syki-lite-v8.2", LITE_V8_2_MODEL_FILE);
    let v8_4_path = find("syki-lite-v8.4", LITE_V8_4_MODEL_FILE);
    let small_path = find("syki-small", SMALL_V5_MODEL_FILE);
    let diagram_path = find("syki-diagram", DIAGRAM_MODEL_FILE);

    let lite_running = slot_status(false);
    let diagram_running = slot_status(true);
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
        "installing": INSTALL_IN_PROGRESS.load(Ordering::Acquire),
        "running": lite_running || diagram_running,
        "liteRunning": lite_running,
        "diagramRunning": diagram_running,
    })
}

struct InstallProgress<'a> {
    topic: &'a str,
    emit: &'a Option<EmitJs>,
    req_id: &'a str,
    stage: &'a str,
    label: &'a str,
    cancel: &'a AtomicBool,
}

fn emit_topic_event(
    progress: &InstallProgress<'_>,
    state: &str,
    done: u64,
    total: u64,
    message: &str,
) {
    let Some(cb) = progress.emit else {
        return;
    };
    let msg = json!({
        "topic": progress.topic,
        "payload": {
            "reqId": progress.req_id,
            "stage": progress.stage,
            "state": state,
            "done": done,
            "total": total,
            "message": message,
        }
    });
    if let Ok(raw) = serde_json::to_string(&msg) {
        cb(format!(
            "window.__sykiMacReceive && window.__sykiMacReceive({raw});"
        ));
    }
}

fn emit_install_event(
    emit: &Option<EmitJs>,
    req_id: &str,
    stage: &str,
    state: &str,
    done: u64,
    total: u64,
    message: &str,
) {
    emit_topic_event(
        &InstallProgress {
            topic: "lite:install",
            emit,
            req_id,
            stage,
            label: message,
            cancel: &INSTALL_CANCEL,
        },
        state,
        done,
        total,
        message,
    );
}

fn build_download_curl_args(dest_part: &Path, url: &str, use_stdin_config: bool) -> Vec<String> {
    let mut args = vec![
        "-fSL".to_string(),
        "--proto".to_string(),
        "=https".to_string(),
        "--proto-redir".to_string(),
        "=https".to_string(),
        "--retry".to_string(),
        "2".to_string(),
        "--connect-timeout".to_string(),
        "20".to_string(),
        "-o".to_string(),
        dest_part.to_string_lossy().into_owned(),
    ];
    if use_stdin_config {
        args.push("-K".to_string());
        args.push("-".to_string());
    }
    args.push("--".to_string());
    args.push(url.to_string());
    args
}

fn format_curl_config_header(name: &str, value: &str) -> Result<String, String> {
    if name.is_empty()
        || name.chars().any(|c| c.is_control() || c == ':')
        || value.chars().any(char::is_control)
    {
        return Err("invalid HTTP header: contains invalid control characters".to_string());
    }
    let escape = |s: &str| {
        let mut out = String::with_capacity(s.len());
        for ch in s.chars() {
            match ch {
                '\\' => out.push_str("\\\\"),
                '"' => out.push_str("\\\""),
                _ => out.push(ch),
            }
        }
        out
    };
    Ok(format!(
        "header = \"{}: {}\"\n",
        escape(name),
        escape(value)
    ))
}

fn build_hf_auth_curl_config(hf_token: Option<&str>) -> Result<Option<String>, String> {
    let Some(tok) = hf_token else {
        return Ok(None);
    };
    if tok.chars().any(char::is_control) {
        return Err("invalid HuggingFace token: contains control characters".to_string());
    }
    let t = tok.trim();
    if t.is_empty() || !t.starts_with("hf_") {
        return Ok(None);
    }
    format_curl_config_header("Authorization", &format!("Bearer {t}")).map(Some)
}

fn redact_download_error(stderr: &str, hf_token: Option<&str>) -> String {
    let mut out = stderr.to_string();
    if let Some(tok) = hf_token {
        let t = tok.trim();
        if !t.is_empty() {
            out = out.replace(t, "[REDACTED]");
        }
    }
    out
}

fn download_with_curl(
    url: &str,
    dest_part: &Path,
    expected_total: u64,
    hf_token: Option<&str>,
    progress: &InstallProgress<'_>,
) -> Result<(), String> {
    let curl_config = build_hf_auth_curl_config(hf_token)?;
    if let Some(parent) = dest_part.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let _ = std::fs::remove_file(dest_part);
    let args = build_download_curl_args(dest_part, url, curl_config.is_some());
    let mut cmd = Command::new("/usr/bin/curl");
    cmd.args(&args)
        .stdin(if curl_config.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("curl spawn failed: {e}"))?;
    if let Some(cfg) = curl_config {
        let write_res = match child.stdin.take() {
            Some(mut stdin) => stdin.write_all(cfg.as_bytes()),
            None => Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "curl stdin unavailable",
            )),
        };
        if let Err(e) = write_res {
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_file(dest_part);
            return Err(format!("curl stdin write failed: {e}"));
        }
    }
    let mut last_emit = Instant::now();
    loop {
        if progress.cancel.load(Ordering::Acquire) {
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_file(dest_part);
            return Err("__CANCELED__".to_string());
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                if status.success() {
                    return Ok(());
                }
                let mut err_buf = String::new();
                if let Some(mut stderr) = child.stderr.take() {
                    let _ = stderr.read_to_string(&mut err_buf);
                }
                let _ = std::fs::remove_file(dest_part);
                let safe_err = redact_download_error(err_buf.trim(), hf_token);
                return Err(format!("download failed ({status}): {safe_err}"));
            }
            Ok(None) => {
                if last_emit.elapsed() >= Duration::from_millis(350) {
                    let done = std::fs::metadata(dest_part).map(|m| m.len()).unwrap_or(0);
                    emit_topic_event(progress, "progress", done, expected_total, progress.label);
                    last_emit = Instant::now();
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = std::fs::remove_file(dest_part);
                return Err(e.to_string());
            }
        }
    }
}

fn verify_sha256_file(
    path: &Path,
    expected_sha256: &str,
    expected_size: u64,
) -> Result<(), String> {
    let actual_size = std::fs::metadata(path).map_err(|e| e.to_string())?.len();
    if actual_size != expected_size {
        return Err(format!(
            "size mismatch: expected {expected_size}, got {actual_size}"
        ));
    }
    let out = Command::new("/usr/bin/shasum")
        .args(["-a", "256"])
        .arg(path)
        .output()
        .map_err(|e| format!("shasum failed: {e}"))?;
    if !out.status.success() {
        return Err("shasum returned non-zero status".to_string());
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let actual_hash = stdout
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if actual_hash != expected_sha256.to_ascii_lowercase() {
        return Err(format!(
            "SHA-256 mismatch: expected {expected_sha256}, got {actual_hash}"
        ));
    }
    Ok(())
}

fn extract_llama_runtime(archive_path: &Path, runtime_dir: &Path) -> Result<(), String> {
    let tmp_dir = runtime_dir.with_file_name("runtime_extract_tmp");
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).map_err(|e| e.to_string())?;
    let status = Command::new("/usr/bin/tar")
        .args(["-xzf"])
        .arg(archive_path)
        .arg("-C")
        .arg(&tmp_dir)
        .status()
        .map_err(|e| format!("tar failed: {e}"))?;
    if !status.success() {
        let _ = std::fs::remove_dir_all(&tmp_dir);
        return Err(format!("tar extraction failed ({status})"));
    }

    std::fs::create_dir_all(runtime_dir).map_err(|e| e.to_string())?;
    let mut found_server = false;
    let mut stack = vec![tmp_dir.clone()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let copy = name == LLAMA_RUNTIME_BIN
                || name.ends_with(".dylib")
                || name.starts_with("LICENSE");
            if copy {
                let target = runtime_dir.join(name);
                std::fs::copy(&path, &target).map_err(|e| e.to_string())?;
                if name == LLAMA_RUNTIME_BIN {
                    let mut perms = std::fs::metadata(&target)
                        .map_err(|e| e.to_string())?
                        .permissions();
                    perms.set_mode(0o755);
                    std::fs::set_permissions(&target, perms).map_err(|e| e.to_string())?;
                    found_server = true;
                }
            }
        }
    }
    let _ = std::fs::remove_dir_all(&tmp_dir);
    if !found_server {
        return Err("llama-server binary not found in downloaded archive".to_string());
    }
    Ok(())
}

pub fn cancel_lite_install() {
    INSTALL_CANCEL.store(true, Ordering::Release);
}

pub fn install_lite_async(
    data_dir: PathBuf,
    model: String,
    hf_token: String,
    req_id: String,
    emit: Option<EmitJs>,
) {
    if INSTALL_IN_PROGRESS
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        emit_install_event(
            &emit,
            &req_id,
            "model",
            "error",
            0,
            0,
            "既にダウンロードが進行中です",
        );
        return;
    }
    INSTALL_CANCEL.store(false, Ordering::Release);

    std::thread::spawn(move || {
        struct Guard;
        impl Drop for Guard {
            fn drop(&mut self) {
                INSTALL_IN_PROGRESS.store(false, Ordering::Release);
            }
        }
        let _guard = Guard;

        // 1. Ensure macOS llama-server runtime
        if resolve_runtime_path(&data_dir).is_none() {
            let runtime_dir = data_dir.join(LLAMA_RUNTIME_DIR_NAME);
            let archive_part = runtime_dir.join("llama-runtime.tar.gz.part");
            emit_install_event(
                &emit,
                &req_id,
                "runtime",
                "progress",
                0,
                LLAMA_MACOS_RUNTIME.size,
                "llama-server",
            );
            if let Err(e) = download_with_curl(
                LLAMA_MACOS_RUNTIME.url,
                &archive_part,
                LLAMA_MACOS_RUNTIME.size,
                None,
                &InstallProgress {
                    topic: "lite:install",
                    emit: &emit,
                    req_id: &req_id,
                    stage: "runtime",
                    label: "llama-server",
                    cancel: &INSTALL_CANCEL,
                },
            ) {
                let state = if e == "__CANCELED__" {
                    "canceled"
                } else {
                    "error"
                };
                let msg = if e == "__CANCELED__" {
                    "canceled".to_string()
                } else {
                    format!("llama-server 取得失敗: {e}")
                };
                emit_install_event(
                    &emit,
                    &req_id,
                    "runtime",
                    state,
                    0,
                    LLAMA_MACOS_RUNTIME.size,
                    &msg,
                );
                return;
            }
            if let Err(e) = verify_sha256_file(
                &archive_part,
                LLAMA_MACOS_RUNTIME.sha256,
                LLAMA_MACOS_RUNTIME.size,
            ) {
                let _ = std::fs::remove_file(&archive_part);
                emit_install_event(
                    &emit,
                    &req_id,
                    "runtime",
                    "error",
                    0,
                    LLAMA_MACOS_RUNTIME.size,
                    &format!("llama-server 検証失敗: {e}"),
                );
                return;
            }
            let extract_res = extract_llama_runtime(&archive_part, &runtime_dir);
            let _ = std::fs::remove_file(&archive_part);
            if let Err(e) = extract_res {
                emit_install_event(
                    &emit,
                    &req_id,
                    "runtime",
                    "error",
                    0,
                    LLAMA_MACOS_RUNTIME.size,
                    &format!("llama-server 展開失敗: {e}"),
                );
                return;
            }
        }

        // 2. Download & verify target GGUF model
        let spec = resolve_download_spec(&model);
        let models_dir = data_dir.join("models");
        let dest = models_dir.join(spec.filename);
        if !dest.is_file() {
            let part = models_dir.join(format!("{}.part", spec.filename));
            let url = format!("{}/{}", spec.repo_base, spec.filename);
            let token_opt = if hf_token.trim().is_empty() {
                None
            } else {
                Some(hf_token.as_str())
            };
            emit_install_event(
                &emit,
                &req_id,
                "model",
                "progress",
                0,
                spec.expected_size,
                spec.filename,
            );
            if let Err(e) = download_with_curl(
                &url,
                &part,
                spec.expected_size,
                token_opt,
                &InstallProgress {
                    topic: "lite:install",
                    emit: &emit,
                    req_id: &req_id,
                    stage: "model",
                    label: spec.filename,
                    cancel: &INSTALL_CANCEL,
                },
            ) {
                let state = if e == "__CANCELED__" {
                    "canceled"
                } else {
                    "error"
                };
                let msg = if e == "__CANCELED__" {
                    "canceled".to_string()
                } else {
                    e
                };
                emit_install_event(&emit, &req_id, "model", state, 0, spec.expected_size, &msg);
                return;
            }
            if let Err(e) = verify_sha256_file(&part, spec.sha256, spec.expected_size) {
                let _ = std::fs::remove_file(&part);
                emit_install_event(
                    &emit,
                    &req_id,
                    "model",
                    "error",
                    0,
                    spec.expected_size,
                    &format!("モデル検証失敗: {e}"),
                );
                return;
            }
            if let Err(e) = std::fs::rename(&part, &dest) {
                let _ = std::fs::remove_file(&part);
                emit_install_event(
                    &emit,
                    &req_id,
                    "model",
                    "error",
                    0,
                    spec.expected_size,
                    &format!("モデル配置失敗: {e}"),
                );
                return;
            }
        }

        emit_install_event(
            &emit,
            &req_id,
            "model",
            "completed",
            spec.expected_size,
            spec.expected_size,
            spec.filename,
        );
    });
}

fn check_health(port: u16) -> bool {
    let Ok(mut stream) =
        TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(500))
    else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    if stream
        .write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut buf = [0u8; 256];
    let n = stream.read(&mut buf).unwrap_or(0);
    if n == 0 {
        return false;
    }
    let resp = String::from_utf8_lossy(&buf[..n]);
    resp.starts_with("HTTP/1.1 200") || resp.starts_with("HTTP/1.0 200")
}

fn pick_ephemeral_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    listener
        .local_addr()
        .map(|a| a.port())
        .map_err(|e| e.to_string())
}

pub fn ensure_lite_server(model: &str, data_dir: &Path) -> Result<String, String> {
    let model_path = resolve_model_path(model, data_dir).ok_or_else(|| {
        format!(
            "Local GGUF model not found for '{}'. Download it from Settings -> AI Models.",
            model.trim()
        )
    })?;
    let runtime_path = resolve_runtime_path(data_dir).ok_or_else(|| {
        "llama-server not found. Download syki-lite / syki-small from Settings -> AI Models."
            .to_string()
    })?;
    let is_diagram = is_diagram_model_id(model);
    let slot = sidecar_slot(is_diagram);

    {
        let mut guard = slot
            .lock()
            .map_err(|_| "sidecar lock poisoned".to_string())?;
        if let Some(ref mut proc_state) = *guard {
            if proc_state.model_path == model_path
                && matches!(proc_state.child.try_wait(), Ok(None))
                && check_health(proc_state.port)
            {
                proc_state.last_used = Instant::now();
                return Ok(format!("http://127.0.0.1:{}/v1", proc_state.port));
            }
            let _ = proc_state.child.kill();
            let _ = proc_state.child.wait();
            *guard = None;
        }

        let port = pick_ephemeral_port()?;
        let args = build_llama_server_args(&model_path, port);
        let mut child = Command::new(&runtime_path)
            .current_dir(runtime_path.parent().unwrap_or_else(|| Path::new(".")))
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to launch llama-server: {e}"))?;

        let deadline = Instant::now() + Duration::from_millis(HEALTH_TIMEOUT_MS);
        while Instant::now() < deadline {
            if let Ok(Some(status)) = child.try_wait() {
                return Err(format!("llama-server exited early ({status})"));
            }
            if check_health(port) {
                *guard = Some(RunningSidecar {
                    child,
                    port,
                    model_path,
                    last_used: Instant::now(),
                });
                spawn_idle_reaper(is_diagram);
                return Ok(format!("http://127.0.0.1:{port}/v1"));
            }
            std::thread::sleep(Duration::from_millis(120));
        }

        let _ = child.kill();
        let _ = child.wait();
        Err("llama-server health check timed out".to_string())
    }
}

fn spawn_idle_reaper(is_diagram: bool) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(30));
        let Ok(mut guard) = sidecar_slot(is_diagram).lock() else {
            break;
        };
        let Some(ref mut proc_state) = *guard else {
            break;
        };
        if let Ok(Some(_)) = proc_state.child.try_wait() {
            *guard = None;
            break;
        }
        if proc_state.last_used.elapsed() >= Duration::from_secs(IDLE_SLEEP_SECS) {
            let _ = proc_state.child.kill();
            let _ = proc_state.child.wait();
            *guard = None;
            break;
        }
    });
}

fn stop_slot(is_diagram: bool) {
    if let Ok(mut guard) = sidecar_slot(is_diagram).lock() {
        if let Some(mut proc_state) = guard.take() {
            let _ = proc_state.child.kill();
            let _ = proc_state.child.wait();
        }
    }
}

pub fn stop_all_sidecars() {
    stop_slot(false);
    stop_slot(true);
}

pub fn remove_lite(data_dir: &Path) -> Result<(), String> {
    stop_slot(false);
    let models_dir = data_dir.join("models");
    for filename in MANAGED_LITE_MODEL_FILES {
        for candidate in [models_dir.join(filename), data_dir.join(filename)] {
            if candidate.is_file() {
                std::fs::remove_file(&candidate).map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
}

fn resolve_decision_model_path(data_dir: &Path) -> Option<PathBuf> {
    [
        data_dir.join("models").join(DECISION_MODEL_FILE),
        data_dir.join(DECISION_MODEL_FILE),
    ]
    .into_iter()
    .find(|p| p.is_file())
}

pub fn get_decision_status(data_dir: &Path) -> Value {
    let runtime_path = resolve_runtime_path(data_dir);
    let model_path = resolve_decision_model_path(data_dir);
    let runtime_installed = runtime_path.is_some();
    let model_installed = model_path.is_some();
    json!({
        "installed": runtime_installed && model_installed,
        "runtimeInstalled": runtime_installed,
        "modelInstalled": model_installed,
        "installing": DECISION_INSTALL_IN_PROGRESS.load(Ordering::Acquire),
        "modelPath": model_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "modelSize": DECISION_MODEL_SIZE,
    })
}

pub fn cancel_decision_install() {
    DECISION_INSTALL_CANCEL.store(true, Ordering::Release);
}

pub fn remove_decision(data_dir: &Path) -> Result<(), String> {
    for candidate in [
        data_dir.join("models").join(DECISION_MODEL_FILE),
        data_dir.join(DECISION_MODEL_FILE),
    ] {
        if candidate.is_file() {
            std::fs::remove_file(&candidate).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub fn install_decision_async(data_dir: PathBuf, req_id: String, emit: Option<EmitJs>) {
    let runtime_progress = InstallProgress {
        topic: "decision:install",
        emit: &emit,
        req_id: &req_id,
        stage: "runtime",
        label: "llama-server",
        cancel: &DECISION_INSTALL_CANCEL,
    };
    if DECISION_INSTALL_IN_PROGRESS
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        emit_topic_event(
            &runtime_progress,
            "error",
            0,
            0,
            "既にダウンロードが進行中です",
        );
        return;
    }
    DECISION_INSTALL_CANCEL.store(false, Ordering::Release);

    std::thread::spawn(move || {
        struct Guard;
        impl Drop for Guard {
            fn drop(&mut self) {
                DECISION_INSTALL_IN_PROGRESS.store(false, Ordering::Release);
            }
        }
        let _guard = Guard;

        let runtime_prog = InstallProgress {
            topic: "decision:install",
            emit: &emit,
            req_id: &req_id,
            stage: "runtime",
            label: "llama-server",
            cancel: &DECISION_INSTALL_CANCEL,
        };
        if resolve_runtime_path(&data_dir).is_none() {
            let runtime_dir = data_dir.join(LLAMA_RUNTIME_DIR_NAME);
            let archive_part = runtime_dir.join("llama-runtime.tar.gz.part");
            emit_topic_event(
                &runtime_prog,
                "progress",
                0,
                LLAMA_MACOS_RUNTIME.size,
                "llama-server",
            );
            if let Err(e) = download_with_curl(
                LLAMA_MACOS_RUNTIME.url,
                &archive_part,
                LLAMA_MACOS_RUNTIME.size,
                None,
                &runtime_prog,
            ) {
                let (state, msg) = if e == "__CANCELED__" {
                    ("canceled", "canceled".to_string())
                } else {
                    ("error", format!("llama-server 取得失敗: {e}"))
                };
                emit_topic_event(&runtime_prog, state, 0, LLAMA_MACOS_RUNTIME.size, &msg);
                return;
            }
            if let Err(e) = verify_sha256_file(
                &archive_part,
                LLAMA_MACOS_RUNTIME.sha256,
                LLAMA_MACOS_RUNTIME.size,
            ) {
                let _ = std::fs::remove_file(&archive_part);
                emit_topic_event(
                    &runtime_prog,
                    "error",
                    0,
                    LLAMA_MACOS_RUNTIME.size,
                    &format!("llama-server 検証失敗: {e}"),
                );
                return;
            }
            let extract_res = extract_llama_runtime(&archive_part, &runtime_dir);
            let _ = std::fs::remove_file(&archive_part);
            if let Err(e) = extract_res {
                emit_topic_event(
                    &runtime_prog,
                    "error",
                    0,
                    LLAMA_MACOS_RUNTIME.size,
                    &format!("llama-server 展開失敗: {e}"),
                );
                return;
            }
        }

        let model_prog = InstallProgress {
            topic: "decision:install",
            emit: &emit,
            req_id: &req_id,
            stage: "model",
            label: DECISION_MODEL_FILE,
            cancel: &DECISION_INSTALL_CANCEL,
        };
        let models_dir = data_dir.join("models");
        let dest = models_dir.join(DECISION_MODEL_FILE);
        if !dest.is_file() {
            let part = models_dir.join(format!("{DECISION_MODEL_FILE}.part"));
            emit_topic_event(
                &model_prog,
                "progress",
                0,
                DECISION_MODEL_SIZE,
                DECISION_MODEL_FILE,
            );
            if let Err(e) = download_with_curl(
                DECISION_MODEL_URL,
                &part,
                DECISION_MODEL_SIZE,
                None,
                &model_prog,
            ) {
                let (state, msg) = if e == "__CANCELED__" {
                    ("canceled", "canceled".to_string())
                } else {
                    ("error", e)
                };
                emit_topic_event(&model_prog, state, 0, DECISION_MODEL_SIZE, &msg);
                return;
            }
            if let Err(e) = verify_sha256_file(&part, DECISION_MODEL_SHA256, DECISION_MODEL_SIZE) {
                let _ = std::fs::remove_file(&part);
                emit_topic_event(
                    &model_prog,
                    "error",
                    0,
                    DECISION_MODEL_SIZE,
                    &format!("モデル検証失敗: {e}"),
                );
                return;
            }
            if let Err(e) = std::fs::rename(&part, &dest) {
                let _ = std::fs::remove_file(&part);
                emit_topic_event(
                    &model_prog,
                    "error",
                    0,
                    DECISION_MODEL_SIZE,
                    &format!("モデル配置失敗: {e}"),
                );
                return;
            }
        }

        emit_topic_event(
            &model_prog,
            "done",
            DECISION_MODEL_SIZE,
            DECISION_MODEL_SIZE,
            DECISION_MODEL_FILE,
        );
    });
}

fn ghost_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("ghost")
}

fn resolve_ghost_model_path(data_dir: &Path) -> Option<PathBuf> {
    [
        ghost_dir(data_dir).join(GHOST_MODEL_FILE),
        data_dir.join("models").join(GHOST_MODEL_FILE),
    ]
    .into_iter()
    .find(|p| p.is_file())
}

pub fn get_ghost_status(data_dir: &Path) -> Value {
    let dir = ghost_dir(data_dir);
    let runtime_installed = resolve_runtime_path(data_dir).is_some();
    let model_path = resolve_ghost_model_path(data_dir);
    let model_installed = model_path.is_some();
    let installed = runtime_installed && model_installed;

    json!({
        "id": GHOST_MODEL_ID,
        "version": GHOST_MODEL_VERSION,
        "installed": installed,
        "runtimeInstalled": runtime_installed,
        "modelInstalled": model_installed,
        "installing": GHOST_INSTALL_IN_PROGRESS.load(Ordering::Acquire),
        "running": false,
        "port": Value::Null,
        "dir": dir.to_string_lossy(),
        "modelFile": GHOST_MODEL_FILE,
        "modelUrl": GHOST_MODEL_URL,
        "modelSha256": GHOST_MODEL_SHA256,
        "modelSize": GHOST_MODEL_SIZE,
        "runtimeSize": LLAMA_MACOS_RUNTIME.size,
        "totalSize": GHOST_MODEL_SIZE + if runtime_installed { 0 } else { LLAMA_MACOS_RUNTIME.size },
        "modelPath": model_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "presetBaseUrl": GHOST_PRESET_BASE_URL,
        "license": "MIT",
    })
}

pub fn cancel_ghost_install() {
    GHOST_INSTALL_CANCEL.store(true, Ordering::Release);
}

pub fn remove_ghost(data_dir: &Path) -> Result<(), String> {
    if GHOST_INSTALL_IN_PROGRESS.load(Ordering::Acquire) {
        return Err("ダウンロード進行中は削除できません".to_string());
    }
    for candidate in [
        ghost_dir(data_dir).join(GHOST_MODEL_FILE),
        data_dir.join("models").join(GHOST_MODEL_FILE),
    ] {
        if candidate.is_file() {
            std::fs::remove_file(&candidate).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub fn install_ghost_async(data_dir: PathBuf, req_id: String, emit: Option<EmitJs>) {
    let runtime_progress = InstallProgress {
        topic: "ghost:install",
        emit: &emit,
        req_id: &req_id,
        stage: "runtime",
        label: "llama-server",
        cancel: &GHOST_INSTALL_CANCEL,
    };
    if GHOST_INSTALL_IN_PROGRESS
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        emit_topic_event(
            &runtime_progress,
            "error",
            0,
            0,
            "既にダウンロードが進行中です",
        );
        return;
    }
    GHOST_INSTALL_CANCEL.store(false, Ordering::Release);

    std::thread::spawn(move || {
        struct Guard;
        impl Drop for Guard {
            fn drop(&mut self) {
                GHOST_INSTALL_IN_PROGRESS.store(false, Ordering::Release);
            }
        }
        let _guard = Guard;

        let runtime_prog = InstallProgress {
            topic: "ghost:install",
            emit: &emit,
            req_id: &req_id,
            stage: "runtime",
            label: "llama-server",
            cancel: &GHOST_INSTALL_CANCEL,
        };
        let need_runtime = resolve_runtime_path(&data_dir).is_none();
        let dir = ghost_dir(&data_dir);
        let dest = dir.join(GHOST_MODEL_FILE);
        let need_model = resolve_ghost_model_path(&data_dir).is_none();
        let grand_total = (if need_runtime {
            LLAMA_MACOS_RUNTIME.size
        } else {
            0
        }) + (if need_model { GHOST_MODEL_SIZE } else { 0 });

        if need_runtime {
            let runtime_dir = data_dir.join(LLAMA_RUNTIME_DIR_NAME);
            let archive_part = runtime_dir.join("llama-runtime.tar.gz.part");
            emit_topic_event(&runtime_prog, "progress", 0, grand_total, "llama-server");
            if let Err(e) = download_with_curl(
                LLAMA_MACOS_RUNTIME.url,
                &archive_part,
                grand_total,
                None,
                &runtime_prog,
            ) {
                let (state, msg) = if e == "__CANCELED__" {
                    ("canceled", "canceled".to_string())
                } else {
                    ("error", format!("llama-server 取得失敗: {e}"))
                };
                emit_topic_event(&runtime_prog, state, 0, grand_total, &msg);
                return;
            }
            if let Err(e) = verify_sha256_file(
                &archive_part,
                LLAMA_MACOS_RUNTIME.sha256,
                LLAMA_MACOS_RUNTIME.size,
            ) {
                let _ = std::fs::remove_file(&archive_part);
                emit_topic_event(
                    &runtime_prog,
                    "error",
                    0,
                    grand_total,
                    &format!("llama-server 検証失敗: {e}"),
                );
                return;
            }
            let extract_res = extract_llama_runtime(&archive_part, &runtime_dir);
            let _ = std::fs::remove_file(&archive_part);
            if let Err(e) = extract_res {
                emit_topic_event(
                    &runtime_prog,
                    "error",
                    0,
                    grand_total,
                    &format!("llama-server 展開失敗: {e}"),
                );
                return;
            }
        }

        let model_prog = InstallProgress {
            topic: "ghost:install",
            emit: &emit,
            req_id: &req_id,
            stage: "model",
            label: GHOST_MODEL_FILE,
            cancel: &GHOST_INSTALL_CANCEL,
        };
        if need_model {
            let base_done = if need_runtime {
                LLAMA_MACOS_RUNTIME.size
            } else {
                0
            };
            let part = dir.join(format!("{GHOST_MODEL_FILE}.part"));
            emit_topic_event(
                &model_prog,
                "progress",
                base_done,
                grand_total,
                GHOST_MODEL_FILE,
            );
            if let Err(e) =
                download_with_curl(GHOST_MODEL_URL, &part, GHOST_MODEL_SIZE, None, &model_prog)
            {
                let (state, msg) = if e == "__CANCELED__" {
                    ("canceled", "canceled".to_string())
                } else {
                    ("error", e)
                };
                emit_topic_event(&model_prog, state, base_done, grand_total, &msg);
                return;
            }
            if let Err(e) = verify_sha256_file(&part, GHOST_MODEL_SHA256, GHOST_MODEL_SIZE) {
                let _ = std::fs::remove_file(&part);
                emit_topic_event(
                    &model_prog,
                    "error",
                    base_done,
                    grand_total,
                    &format!("モデル検証失敗: {e}"),
                );
                return;
            }
            if let Err(e) = std::fs::rename(&part, &dest) {
                let _ = std::fs::remove_file(&part);
                emit_topic_event(
                    &model_prog,
                    "error",
                    base_done,
                    grand_total,
                    &format!("モデル配置失敗: {e}"),
                );
                return;
            }
        }

        emit_topic_event(
            &model_prog,
            "done",
            grand_total,
            grand_total,
            GHOST_MODEL_FILE,
        );
    });
}

fn pii_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("pii")
}

fn resolve_ort_dylib_path(data_dir: &Path) -> Option<PathBuf> {
    let dir = pii_dir(data_dir);
    let direct = dir.join("libonnxruntime.dylib");
    if direct.is_file() {
        return Some(direct);
    }
    let entries = std::fs::read_dir(&dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
            if name.starts_with("libonnxruntime") && name.ends_with(".dylib") {
                return Some(path);
            }
        }
    }
    None
}

fn extract_ort_runtime(archive_path: &Path, pii_dir: &Path) -> Result<(), String> {
    let tmp_dir = pii_dir.with_file_name("pii_ort_extract_tmp");
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).map_err(|e| e.to_string())?;
    let status = Command::new("/usr/bin/tar")
        .args(["-xzf"])
        .arg(archive_path)
        .arg("-C")
        .arg(&tmp_dir)
        .status()
        .map_err(|e| format!("tar failed: {e}"))?;
    if !status.success() {
        let _ = std::fs::remove_dir_all(&tmp_dir);
        return Err(format!("tar extraction failed ({status})"));
    }

    std::fs::create_dir_all(pii_dir).map_err(|e| e.to_string())?;
    let mut found_dylib = false;
    let mut stack = vec![tmp_dir.clone()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.is_dir() {
                stack.push(path);
                continue;
            }
            if !meta.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.starts_with("libonnxruntime") && name.ends_with(".dylib") {
                let target = pii_dir.join(name);
                std::fs::copy(&path, &target).map_err(|e| e.to_string())?;
                if name != "libonnxruntime.dylib" {
                    let alias = pii_dir.join("libonnxruntime.dylib");
                    if !alias.is_file() {
                        std::fs::copy(&path, &alias).map_err(|e| e.to_string())?;
                    }
                }
                found_dylib = true;
            }
        }
    }
    let _ = std::fs::remove_dir_all(&tmp_dir);
    if !found_dylib {
        return Err("libonnxruntime.dylib not found in downloaded archive".to_string());
    }
    Ok(())
}

pub fn get_pii_model_status(data_dir: &Path) -> Value {
    let dir = pii_dir(data_dir);
    let model_path = dir.join(PII_MODEL_FILE);
    let tokenizer_path = dir.join(PII_TOKENIZER_FILE);
    let manifest_path = dir.join(PII_MANIFEST_FILE);
    let installed = model_path.is_file() && tokenizer_path.is_file() && manifest_path.is_file();
    let ort_ready = resolve_ort_dylib_path(data_dir).is_some();
    let downloading = PII_INSTALL_IN_PROGRESS.load(Ordering::Acquire);
    let size_bytes = if model_path.is_file() {
        std::fs::metadata(&model_path).map(|m| m.len()).unwrap_or(0)
    } else {
        0
    };
    let available = installed && ort_ready;

    json!({
        "available": available,
        "installed": installed,
        "downloading": downloading,
        "onnxruntime_ready": ort_ready,
        "size_bytes": size_bytes,
        "model_path": if model_path.is_file() { json!(model_path.to_string_lossy()) } else { Value::Null },
        "tokenizer_path": if tokenizer_path.is_file() { json!(tokenizer_path.to_string_lossy()) } else { Value::Null },
        "sha256": Value::Null,
        "error": if available {
            Value::Null
        } else {
            json!("Layer 2 PII model not installed")
        },
    })
}

pub fn cancel_pii_filter_install() {
    PII_INSTALL_CANCEL.store(true, Ordering::Release);
}

pub fn remove_pii_filter(data_dir: &Path) -> Result<(), String> {
    if PII_INSTALL_IN_PROGRESS.load(Ordering::Acquire) {
        return Err("ダウンロード進行中は削除できません".to_string());
    }
    let dir = pii_dir(data_dir);
    for fname in [PII_MODEL_FILE, PII_TOKENIZER_FILE, PII_MANIFEST_FILE] {
        let path = dir.join(fname);
        if path.is_file() {
            std::fs::remove_file(&path).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub fn install_pii_filter_async(data_dir: PathBuf, req_id: String, emit: Option<EmitJs>) {
    let runtime_progress = InstallProgress {
        topic: "pii:install",
        emit: &emit,
        req_id: &req_id,
        stage: "runtime",
        label: "libonnxruntime.dylib",
        cancel: &PII_INSTALL_CANCEL,
    };
    if PII_INSTALL_IN_PROGRESS
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        emit_topic_event(
            &runtime_progress,
            "error",
            0,
            0,
            "既にダウンロードが進行中です",
        );
        return;
    }
    PII_INSTALL_CANCEL.store(false, Ordering::Release);

    std::thread::spawn(move || {
        struct Guard;
        impl Drop for Guard {
            fn drop(&mut self) {
                PII_INSTALL_IN_PROGRESS.store(false, Ordering::Release);
            }
        }
        let _guard = Guard;

        let dir = pii_dir(&data_dir);
        let need_runtime = resolve_ort_dylib_path(&data_dir).is_none();
        let files = [
            (
                PII_MANIFEST_FILE,
                PII_MANIFEST_URL,
                PII_MANIFEST_SHA256,
                PII_MANIFEST_SIZE,
            ),
            (
                PII_TOKENIZER_FILE,
                PII_TOKENIZER_URL,
                PII_TOKENIZER_SHA256,
                PII_TOKENIZER_SIZE,
            ),
            (
                PII_MODEL_FILE,
                PII_MODEL_URL,
                PII_MODEL_SHA256,
                PII_MODEL_SIZE,
            ),
        ];
        let mut grand_total = if need_runtime {
            ORT_MACOS_RUNTIME.size
        } else {
            0
        };
        for (fname, _, _, size) in files {
            if !dir.join(fname).is_file() {
                grand_total += size;
            }
        }
        if grand_total == 0 {
            grand_total = PII_MODEL_SIZE;
        }

        let mut base_done = 0u64;
        if need_runtime {
            let runtime_prog = InstallProgress {
                topic: "pii:install",
                emit: &emit,
                req_id: &req_id,
                stage: "runtime",
                label: "libonnxruntime.dylib",
                cancel: &PII_INSTALL_CANCEL,
            };
            let archive_part = dir.join("onnxruntime-macos.tgz.part");
            emit_topic_event(
                &runtime_prog,
                "progress",
                base_done,
                grand_total,
                "libonnxruntime.dylib",
            );
            if let Err(e) = download_with_curl(
                ORT_MACOS_RUNTIME.url,
                &archive_part,
                grand_total,
                None,
                &runtime_prog,
            ) {
                let (state, msg) = if e == "__CANCELED__" {
                    ("canceled", "canceled".to_string())
                } else {
                    ("error", format!("ONNX Runtime 取得失敗: {e}"))
                };
                emit_topic_event(&runtime_prog, state, base_done, grand_total, &msg);
                return;
            }
            if let Err(e) = verify_sha256_file(
                &archive_part,
                ORT_MACOS_RUNTIME.sha256,
                ORT_MACOS_RUNTIME.size,
            ) {
                let _ = std::fs::remove_file(&archive_part);
                emit_topic_event(
                    &runtime_prog,
                    "error",
                    base_done,
                    grand_total,
                    &format!("ONNX Runtime 検証失敗: {e}"),
                );
                return;
            }
            let extract_res = extract_ort_runtime(&archive_part, &dir);
            let _ = std::fs::remove_file(&archive_part);
            if let Err(e) = extract_res {
                emit_topic_event(
                    &runtime_prog,
                    "error",
                    base_done,
                    grand_total,
                    &format!("ONNX Runtime 展開失敗: {e}"),
                );
                return;
            }
            base_done += ORT_MACOS_RUNTIME.size;
        }

        for (fname, url, expected_sha256, expected_size) in files {
            let dest = dir.join(fname);
            if dest.is_file() {
                continue;
            }
            let model_prog = InstallProgress {
                topic: "pii:install",
                emit: &emit,
                req_id: &req_id,
                stage: "model",
                label: fname,
                cancel: &PII_INSTALL_CANCEL,
            };
            let part = dir.join(format!("{fname}.part"));
            emit_topic_event(&model_prog, "progress", base_done, grand_total, fname);
            if let Err(e) = download_with_curl(url, &part, expected_size, None, &model_prog) {
                let (state, msg) = if e == "__CANCELED__" {
                    ("canceled", "canceled".to_string())
                } else {
                    ("error", format!("{fname} 取得失敗: {e}"))
                };
                emit_topic_event(&model_prog, state, base_done, grand_total, &msg);
                return;
            }
            if let Err(e) = verify_sha256_file(&part, expected_sha256, expected_size) {
                let _ = std::fs::remove_file(&part);
                emit_topic_event(
                    &model_prog,
                    "error",
                    base_done,
                    grand_total,
                    &format!("{fname} 検証失敗: {e}"),
                );
                return;
            }
            if let Err(e) = std::fs::rename(&part, &dest) {
                let _ = std::fs::remove_file(&part);
                emit_topic_event(
                    &model_prog,
                    "error",
                    base_done,
                    grand_total,
                    &format!("{fname} 配置失敗: {e}"),
                );
                return;
            }
            base_done += expected_size;
        }

        let done_prog = InstallProgress {
            topic: "pii:install",
            emit: &emit,
            req_id: &req_id,
            stage: "done",
            label: PII_MODEL_FILE,
            cancel: &PII_INSTALL_CANCEL,
        };
        emit_topic_event(&done_prog, "done", grand_total, grand_total, PII_MODEL_FILE);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_syki_small_spec_and_candidates() {
        assert!(is_small_model_id("syki-small"));
        assert_eq!(
            model_filename_candidates("syki-small"),
            vec![SMALL_V5_MODEL_FILE]
        );
        let spec = resolve_download_spec("syki-small");
        assert_eq!(spec.repo_base, SMALL_HF_REPO_BASE);
        assert_eq!(spec.filename, SMALL_V5_MODEL_FILE);
        assert_eq!(spec.sha256, SMALL_V5_MODEL_SHA256);
        assert_eq!(spec.expected_size, SMALL_V5_MODEL_SIZE);
    }

    #[test]
    fn builds_macos_server_args_for_small_and_lite() {
        let small_args =
            build_llama_server_args(Path::new("/tmp/syki-v5-v5_grpo2c_a075-Q4_K_M.gguf"), 18080);
        assert!(small_args.windows(2).any(|w| w == ["-c", "4096"]));
        assert!(small_args
            .windows(2)
            .any(|w| w == ["--alias", "syki-small"]));
        assert!(!small_args.contains(&"--skip-chat-parsing".to_string()));
        assert!(!small_args.windows(2).any(|w| w == ["--reasoning", "off"]));
        assert!(small_args.windows(2).any(|w| w == ["--reasoning", "auto"]));
        assert!(small_args
            .windows(2)
            .any(|w| w == ["--reasoning-format", "deepseek"]));
        assert!(small_args
            .windows(2)
            .any(|w| w == ["--chat-template-kwargs", r#"{"reasoning_effort":"low"}"#]));

        let lite_args = build_llama_server_args(
            Path::new("/tmp/syki-lite-v8.2-qwen35-4b-Q4_K_M.gguf"),
            18081,
        );
        assert!(lite_args.windows(2).any(|w| w == ["-c", "2048"]));
        assert!(lite_args.windows(2).any(|w| w == ["--alias", "syki-lite"]));
        assert!(lite_args.windows(2).any(|w| w == ["--reasoning", "off"]));
    }

    #[test]
    fn get_lite_and_decision_status_omit_available_and_report_canonical_flags() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-mac-status-contract-{nanos}"));
        let data_dir = root.join("data");
        let models_dir = data_dir.join("models");
        let runtime_dir = data_dir.join(LLAMA_RUNTIME_DIR_NAME);
        std::fs::create_dir_all(&models_dir).unwrap();

        // 1. Clean data_dir: no `available` field, and uninstalled when no models exist
        let lite_empty = get_lite_status(&data_dir);
        assert!(lite_empty.get("available").is_none());
        assert_eq!(lite_empty["anyModelInstalled"].as_bool(), Some(false));
        assert_eq!(lite_empty["installed"].as_bool(), Some(false));

        let dec_empty = get_decision_status(&data_dir);
        assert!(dec_empty.get("available").is_none());
        assert_eq!(dec_empty["modelInstalled"].as_bool(), Some(false));
        assert_eq!(dec_empty["installed"].as_bool(), Some(false));

        // 2. Partial install: syki-small model without managed runtime
        let small_file = models_dir.join(SMALL_V5_MODEL_FILE);
        std::fs::write(&small_file, b"gguf").unwrap();
        let lite_partial = get_lite_status(&data_dir);
        assert!(lite_partial.get("available").is_none());
        assert_eq!(lite_partial["smallInstalled"].as_bool(), Some(true));
        assert_eq!(lite_partial["anyModelInstalled"].as_bool(), Some(true));
        assert_eq!(
            lite_partial["installed"].as_bool(),
            lite_partial["runtimeInstalled"].as_bool()
        );

        // 3. Clean syki-small + managed runtime
        std::fs::create_dir_all(&runtime_dir).unwrap();
        std::fs::write(runtime_dir.join(LLAMA_RUNTIME_BIN), b"bin").unwrap();
        let lite_small_ready = get_lite_status(&data_dir);
        assert!(lite_small_ready.get("available").is_none());
        assert_eq!(lite_small_ready["runtimeInstalled"].as_bool(), Some(true));
        assert_eq!(lite_small_ready["smallInstalled"].as_bool(), Some(true));
        assert_eq!(lite_small_ready["anyModelInstalled"].as_bool(), Some(true));
        assert_eq!(lite_small_ready["installed"].as_bool(), Some(true));

        // 4. Clean syki-lite-v8.2 + managed runtime
        std::fs::remove_file(&small_file).unwrap();
        let v8_2_file = models_dir.join(LITE_V8_2_MODEL_FILE);
        std::fs::write(&v8_2_file, b"gguf").unwrap();
        let lite_v8_2_ready = get_lite_status(&data_dir);
        assert!(lite_v8_2_ready.get("available").is_none());
        assert_eq!(lite_v8_2_ready["runtimeInstalled"].as_bool(), Some(true));
        assert_eq!(lite_v8_2_ready["v8_2Installed"].as_bool(), Some(true));
        assert_eq!(lite_v8_2_ready["anyModelInstalled"].as_bool(), Some(true));
        assert_eq!(lite_v8_2_ready["installed"].as_bool(), Some(true));

        // 5. Decision model + managed runtime
        std::fs::write(models_dir.join(DECISION_MODEL_FILE), b"gguf").unwrap();
        let dec_ready = get_decision_status(&data_dir);
        assert!(dec_ready.get("available").is_none());
        assert_eq!(dec_ready["runtimeInstalled"].as_bool(), Some(true));
        assert_eq!(dec_ready["modelInstalled"].as_bool(), Some(true));
        assert_eq!(dec_ready["installed"].as_bool(), Some(true));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn ghost_and_pii_status_and_remove_lifecycle() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-mac-ghost-pii-{nanos}"));
        let data_dir = root.join("data");
        let runtime_dir = data_dir.join(LLAMA_RUNTIME_DIR_NAME);
        let ghost_dir = data_dir.join("ghost");
        let pii_dir = data_dir.join("pii");
        std::fs::create_dir_all(&runtime_dir).unwrap();
        std::fs::create_dir_all(&ghost_dir).unwrap();
        std::fs::create_dir_all(&pii_dir).unwrap();

        let ghost_empty = get_ghost_status(&data_dir);
        assert_eq!(ghost_empty["installed"].as_bool(), Some(false));
        assert_eq!(ghost_empty["runtimeInstalled"].as_bool(), Some(false));
        assert_eq!(ghost_empty["modelInstalled"].as_bool(), Some(false));

        std::fs::write(runtime_dir.join(LLAMA_RUNTIME_BIN), b"bin").unwrap();
        std::fs::write(ghost_dir.join(GHOST_MODEL_FILE), b"gguf").unwrap();
        let ghost_ready = get_ghost_status(&data_dir);
        assert_eq!(ghost_ready["installed"].as_bool(), Some(true));
        assert_eq!(ghost_ready["runtimeInstalled"].as_bool(), Some(true));
        assert_eq!(ghost_ready["modelInstalled"].as_bool(), Some(true));

        remove_ghost(&data_dir).unwrap();
        let ghost_after = get_ghost_status(&data_dir);
        assert_eq!(ghost_after["installed"].as_bool(), Some(false));
        assert_eq!(ghost_after["modelInstalled"].as_bool(), Some(false));

        let pii_empty = get_pii_model_status(&data_dir);
        assert_eq!(pii_empty["available"].as_bool(), Some(false));
        assert_eq!(pii_empty["installed"].as_bool(), Some(false));
        assert_eq!(pii_empty["onnxruntime_ready"].as_bool(), Some(false));

        std::fs::write(pii_dir.join("libonnxruntime.dylib"), b"dylib").unwrap();
        std::fs::write(pii_dir.join(PII_MODEL_FILE), b"onnx").unwrap();
        std::fs::write(pii_dir.join(PII_TOKENIZER_FILE), b"{}").unwrap();
        std::fs::write(pii_dir.join(PII_MANIFEST_FILE), b"{}").unwrap();
        let pii_ready = get_pii_model_status(&data_dir);
        assert_eq!(pii_ready["available"].as_bool(), Some(true));
        assert_eq!(pii_ready["installed"].as_bool(), Some(true));
        assert_eq!(pii_ready["onnxruntime_ready"].as_bool(), Some(true));
        assert_eq!(pii_ready["size_bytes"].as_u64(), Some(4));

        remove_pii_filter(&data_dir).unwrap();
        let pii_after = get_pii_model_status(&data_dir);
        assert_eq!(pii_after["available"].as_bool(), Some(false));
        assert_eq!(pii_after["installed"].as_bool(), Some(false));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn download_curl_args_pin_https_and_never_expose_auth() {
        let dest = Path::new("/tmp/syki-model.gguf.part");
        let url = "https://huggingface.co/youshinh/syki-lite/resolve/main/model.gguf";

        for use_stdin_config in [false, true] {
            let args = build_download_curl_args(dest, url, use_stdin_config);
            assert!(args.windows(2).any(|w| w == ["--proto", "=https"]));
            assert!(args.windows(2).any(|w| w == ["--proto-redir", "=https"]));
            assert!(args.windows(2).any(|w| w == ["--connect-timeout", "20"]));
            assert!(args
                .windows(2)
                .any(|w| w == ["-o", "/tmp/syki-model.gguf.part"]));
            assert_eq!(args.get(args.len() - 2).map(String::as_str), Some("--"));
            assert_eq!(args.last().map(String::as_str), Some(url));
            assert_eq!(args.windows(2).any(|w| w == ["-K", "-"]), use_stdin_config);
            for arg in &args {
                assert_ne!(arg, "-H");
                assert_ne!(arg, "--header");
                assert_ne!(arg, "--location-trusted");
                assert!(!arg.contains("Authorization"));
                assert!(!arg.contains("hf_"));
            }
        }
    }

    #[test]
    fn curl_config_header_escapes_special_chars_and_rejects_control_chars() {
        let cfg = build_hf_auth_curl_config(Some(r#"  hf_tok"en\123  "#))
            .unwrap()
            .expect("valid hf_ token should produce stdin config");
        assert_eq!(
            cfg,
            "header = \"Authorization: Bearer hf_tok\\\"en\\\\123\"\n"
        );

        assert_eq!(build_hf_auth_curl_config(None).unwrap(), None);
        assert_eq!(build_hf_auth_curl_config(Some("")).unwrap(), None);
        assert_eq!(build_hf_auth_curl_config(Some("   ")).unwrap(), None);
        assert_eq!(
            build_hf_auth_curl_config(Some("not_hf_token")).unwrap(),
            None
        );

        for bad in [
            "hf_bad\nurl = file:///etc/passwd",
            "hf_bad\rkey",
            "hf_bad\0key",
            "hf_bad\n",
        ] {
            let err = build_hf_auth_curl_config(Some(bad)).unwrap_err();
            assert!(!err.contains("hf_bad"), "error leaked token: {err}");
        }

        assert!(format_curl_config_header("", "val").is_err());
        assert!(format_curl_config_header("Bad:Name", "val").is_err());
        assert!(format_curl_config_header("X-Test\n", "val").is_err());
        assert!(format_curl_config_header("X-Test", "bad\rval").is_err());
        assert!(format_curl_config_header("X-Test", "bad\0val").is_err());
    }

    #[test]
    fn redact_download_error_strips_hf_token() {
        let tok = "hf_super_secret_token_12345";
        let raw = format!("curl: (22) failed with token {tok} while fetching");
        let safe = redact_download_error(&raw, Some(tok));
        assert!(!safe.contains(tok));
        assert!(safe.contains("[REDACTED]"));
        assert_eq!(
            redact_download_error("curl: (22) 404", None),
            "curl: (22) 404"
        );
    }
}
