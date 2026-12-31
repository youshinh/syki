//! Shared local AI model catalog, candidate resolution, server profile selection,
//! Hugging Face token fallback, and status payload construction.
//!
//! Used by both `syki-win` and `syki-mac` so model versions, SHA-256 digests,
//! byte sizes, candidate fallback order, `llama-server` profiles, and status
//! JSON schemas stay aligned from a single source of truth.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

pub const LITE_HF_REPO_BASE: &str = "https://huggingface.co/youshinh/syki-lite/resolve/main";
pub const SMALL_HF_REPO_BASE: &str = "https://huggingface.co/youshinh/syki-small/resolve/main";
pub const DIAGRAM_HF_REPO_BASE: &str = "https://huggingface.co/youshinh/syki-diagram/resolve/main";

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
pub const LITE_V5_LEGACY_MODEL_FILE: &str = "syki-lite-v5-Q4_K_M.gguf";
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

pub const DIAGRAM_V2_LEGACY_MODEL_FILE: &str = "syki-diagram-v2-qwen35-0.8b-Q4_K_M.gguf";
pub const DIAGRAM_MODEL_FILE: &str = "syki-diagram-v3-qwen35-0.8b-Q4_K_M.gguf";
pub const DIAGRAM_MODEL_SHA256: &str =
    "43eb2e5df91e722ecc9bd6b82159aec9059dbad79a2005ce6fe6c6a8527ef6b7";
pub const DIAGRAM_MODEL_SIZE: u64 = 534_701_728;

pub const DECISION_MODEL_FILE: &str = "syki-decision-v2-16l-Q4_K_M.gguf";
pub const DECISION_MODEL_URL: &str =
    "https://huggingface.co/youshinh/syki-decision/resolve/main/syki-decision-v2-16l-Q4_K_M.gguf";
pub const DECISION_MODEL_SHA256: &str =
    "0c845aa47a43c0b50f471c1c1d6d132a755cacb73931e1a42b1c74a26647ba11";
pub const DECISION_MODEL_SIZE: u64 = 171_840_224;

/// Managed local `syki-lite` / `syki-small` GGUF filenames removed by `remove_lite`
/// and checked when determining whether the shared `llama-server` runtime is still needed.
/// Excludes [`DIAGRAM_MODEL_FILE`].
pub const MANAGED_LITE_MODEL_FILES: &[&str] = &[
    LITE_V8_4_MODEL_FILE,
    LITE_V8_2_MODEL_FILE,
    LITE_V8_MODEL_FILE,
    LITE_V8_MINI_MODEL_FILE,
    LITE_V7_MODEL_FILE,
    LITE_V7_MINI_MODEL_FILE,
    LITE_V6_MODEL_FILE,
    LITE_V5_MODEL_FILE,
    LITE_V5_LEGACY_MODEL_FILE,
    LITE_V4_MODEL_FILE,
    LITE_V3_MODEL_FILE,
    SMALL_V5_MODEL_FILE,
];

pub const LITE_DEFAULT_CTX: usize = 2048;
pub const SMALL_DEFAULT_CTX: usize = 4096;
pub const DIAGRAM_DEFAULT_CTX: usize = 4096;

/// Stable error code emitted when a concurrent local model installation is rejected.
pub const INSTALL_BUSY_CODE: &str = "MODEL_INSTALL_BUSY";

/// Download metadata for a managed GGUF model.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModelDownloadSpec {
    pub repo_base: &'static str,
    pub filename: &'static str,
    pub sha256: &'static str,
    pub expected_size: u64,
}

/// Platform-independent `llama-server` configuration profile derived from a GGUF filename.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LlamaServerProfile {
    pub ctx_size: usize,
    pub alias: &'static str,
    pub skip_chat_parsing: bool,
    pub reasoning_off: bool,
    pub reasoning_auto: bool,
    pub reasoning_format: Option<&'static str>,
    pub chat_template_kwargs: &'static str,
}

/// Resolved local GGUF paths for all managed `syki-lite` / `syki-small` / `syki-diagram` slots.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct LiteModelPaths {
    pub v3: Option<PathBuf>,
    pub v4: Option<PathBuf>,
    pub v5: Option<PathBuf>,
    pub v6: Option<PathBuf>,
    pub v7_mini: Option<PathBuf>,
    pub v7: Option<PathBuf>,
    pub v8_mini: Option<PathBuf>,
    pub v8: Option<PathBuf>,
    pub v8_2: Option<PathBuf>,
    pub v8_4: Option<PathBuf>,
    pub small: Option<PathBuf>,
    pub diagram: Option<PathBuf>,
}

impl LiteModelPaths {
    /// Resolves each managed model slot using `resolver` and filters to exact expected filenames.
    pub fn resolve_with<F>(mut resolver: F) -> Self
    where
        F: FnMut(&str) -> Option<PathBuf>,
    {
        fn find_exact<F: FnMut(&str) -> Option<PathBuf>>(
            resolver: &mut F,
            id: &str,
            file: &str,
        ) -> Option<PathBuf> {
            resolver(id).filter(|p| p.file_name().and_then(|n| n.to_str()) == Some(file))
        }
        let v3 = find_exact(&mut resolver, "syki-lite-v3", LITE_V3_MODEL_FILE);
        let v4 = find_exact(&mut resolver, "syki-lite-v4", LITE_V4_MODEL_FILE);
        let v5 = resolver("syki-lite-v5").filter(|p| {
            matches!(
                p.file_name().and_then(|n| n.to_str()),
                Some(LITE_V5_MODEL_FILE | LITE_V5_LEGACY_MODEL_FILE)
            )
        });
        let v6 = find_exact(&mut resolver, "syki-lite-v6", LITE_V6_MODEL_FILE);
        let v7_mini = find_exact(&mut resolver, "syki-lite-v7-mini", LITE_V7_MINI_MODEL_FILE);
        let v7 = find_exact(&mut resolver, "syki-lite-v7", LITE_V7_MODEL_FILE);
        let v8_mini = find_exact(&mut resolver, "syki-lite-v8-mini", LITE_V8_MINI_MODEL_FILE);
        let v8 = find_exact(&mut resolver, "syki-lite-v8", LITE_V8_MODEL_FILE);
        let v8_2 = find_exact(&mut resolver, "syki-lite-v8.2", LITE_V8_2_MODEL_FILE);
        let v8_4 = find_exact(&mut resolver, "syki-lite-v8.4", LITE_V8_4_MODEL_FILE);
        let small = find_exact(&mut resolver, "syki-small", SMALL_V5_MODEL_FILE);
        let diagram = find_exact(&mut resolver, "syki-diagram", DIAGRAM_MODEL_FILE);
        Self {
            v3,
            v4,
            v5,
            v6,
            v7_mini,
            v7,
            v8_mini,
            v8,
            v8_2,
            v8_4,
            small,
            diagram,
        }
    }
}

/// Returns `true` if `model` identifies a `syki-small` model.
pub fn is_small_model_id(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    lower.contains("syki-small") || lower.contains("v5_grpo2c") || lower == "small"
}

/// Returns `true` if `model` identifies a `syki-diagram` model.
pub fn is_diagram_model_id(model: &str) -> bool {
    model.trim().to_ascii_lowercase().contains("diagram")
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
            LITE_V5_MODEL_FILE.to_string(),
            LITE_V5_LEGACY_MODEL_FILE.to_string(),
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
        LITE_V4_MODEL_FILE.to_string(),
        LITE_V3_MODEL_FILE.to_string(),
        "syki-lite-Q4_K_M.gguf".to_string(),
    ]
}

/// Resolves the pinned Hugging Face download specification for `model`.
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

fn resolve_hf_token_with(
    explicit_token: &str,
    env_token: Option<&str>,
    home_dir: Option<&Path>,
    embedded_token: Option<&str>,
) -> Option<String> {
    let t = explicit_token.trim();
    if !t.is_empty() && t.starts_with("hf_") {
        return Some(t.to_string());
    }
    if let Some(env_tok) = env_token {
        let et = env_tok.trim();
        if !et.is_empty() {
            return Some(et.to_string());
        }
    }
    if let Some(home) = home_dir {
        let p = home.join(".cache").join("huggingface").join("token");
        if let Ok(raw) = std::fs::read_to_string(p) {
            let rt = raw.trim();
            if !rt.is_empty() {
                return Some(rt.to_string());
            }
        }
    }
    if let Some(embedded) = embedded_token {
        let et = embedded.trim();
        if !et.is_empty() {
            return Some(et.to_string());
        }
    }
    None
}

/// Resolves a Hugging Face bearer token from:
/// 1. `explicit_token` (if it starts with `"hf_"`)
/// 2. `HF_TOKEN` environment variable
/// 3. `~/.cache/huggingface/token` (using `USERPROFILE` or `HOME`)
/// 4. Compile-time `SYKI_LITE_HF_TOKEN`
pub fn resolve_hf_token(explicit_token: &str) -> Option<String> {
    let env_token = std::env::var("HF_TOKEN").ok();
    let home_dir = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()
        .map(PathBuf::from);
    resolve_hf_token_with(
        explicit_token,
        env_token.as_deref(),
        home_dir.as_deref(),
        option_env!("SYKI_LITE_HF_TOKEN"),
    )
}

/// Computes the `llama-server` profile (context size, alias, reasoning flags, and
/// chat-template kwargs) for a GGUF model filename.
pub fn server_profile_for_model_filename(filename: &str) -> LlamaServerProfile {
    let is_diagram = filename.to_ascii_lowercase().contains("syki-diagram");
    let is_small = is_small_model_id(filename);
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
    LlamaServerProfile {
        ctx_size,
        alias,
        skip_chat_parsing: !is_small,
        reasoning_off: !is_small,
        reasoning_auto: is_small,
        reasoning_format: if is_small { Some("deepseek") } else { None },
        chat_template_kwargs: if is_small {
            r#"{"reasoning_effort":"low"}"#
        } else {
            r#"{"enable_thinking":false}"#
        },
    }
}

fn path_to_string_or_empty(path: &Option<PathBuf>) -> String {
    path.as_ref()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// Builds the canonical JSON payload returned by `get_lite_status` on both macOS and Windows.
pub fn build_lite_status_payload(
    paths: &LiteModelPaths,
    runtime_installed: bool,
    installing: bool,
    lite_running: bool,
    diagram_running: bool,
) -> Value {
    let any_model_installed = paths.small.is_some()
        || paths.v8_4.is_some()
        || paths.v8_2.is_some()
        || paths.v8.is_some()
        || paths.v8_mini.is_some()
        || paths.v7.is_some()
        || paths.v7_mini.is_some()
        || paths.v6.is_some()
        || paths.v5.is_some()
        || paths.v4.is_some()
        || paths.v3.is_some();
    let installed = runtime_installed && any_model_installed;

    json!({
        "installed": installed,
        "anyModelInstalled": any_model_installed,
        "runtimeInstalled": runtime_installed,
        "v3Installed": paths.v3.is_some(),
        "v4Installed": paths.v4.is_some(),
        "v5Installed": paths.v5.is_some(),
        "v6Installed": paths.v6.is_some(),
        "v7MiniInstalled": paths.v7_mini.is_some(),
        "v7Installed": paths.v7.is_some(),
        "v8MiniInstalled": paths.v8_mini.is_some(),
        "v8Installed": paths.v8.is_some(),
        "v8_2Installed": paths.v8_2.is_some(),
        "v8_4Installed": paths.v8_4.is_some(),
        "smallInstalled": paths.small.is_some(),
        "diagramInstalled": paths.diagram.is_some(),
        "v3Path": path_to_string_or_empty(&paths.v3),
        "v4Path": path_to_string_or_empty(&paths.v4),
        "v5Path": path_to_string_or_empty(&paths.v5),
        "v6Path": path_to_string_or_empty(&paths.v6),
        "v7MiniPath": path_to_string_or_empty(&paths.v7_mini),
        "v7Path": path_to_string_or_empty(&paths.v7),
        "v8MiniPath": path_to_string_or_empty(&paths.v8_mini),
        "v8Path": path_to_string_or_empty(&paths.v8),
        "v8_2Path": path_to_string_or_empty(&paths.v8_2),
        "v8_4Path": path_to_string_or_empty(&paths.v8_4),
        "smallPath": path_to_string_or_empty(&paths.small),
        "diagramPath": path_to_string_or_empty(&paths.diagram),
        "installing": installing,
        "running": lite_running || diagram_running,
        "liteRunning": lite_running,
        "diagramRunning": diagram_running,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_id_classifiers_cover_small_and_diagram() {
        assert!(is_small_model_id("syki-small"));
        assert!(is_small_model_id("  SYKI-SMALL-v5 "));
        assert!(is_small_model_id("syki-v5-v5_grpo2c_a075-Q4_K_M.gguf"));
        assert!(is_small_model_id("small"));
        assert!(!is_small_model_id("syki-lite-v8.2"));

        assert!(is_diagram_model_id("syki-diagram"));
        assert!(is_diagram_model_id("  DIAGRAM "));
        assert!(!is_diagram_model_id("syki-lite"));
    }

    #[test]
    fn model_filename_candidates_cover_all_versions_and_legacy_fallbacks() {
        assert_eq!(
            model_filename_candidates("custom.gguf"),
            vec!["custom.gguf"]
        );
        assert_eq!(
            model_filename_candidates("syki-diagram"),
            vec![DIAGRAM_MODEL_FILE]
        );
        assert_eq!(
            model_filename_candidates("syki-small"),
            vec![SMALL_V5_MODEL_FILE]
        );
        assert_eq!(
            model_filename_candidates("syki-lite-v8-mini")[0],
            LITE_V8_MINI_MODEL_FILE
        );
        assert_eq!(
            model_filename_candidates("syki-lite-v8.4")[0],
            LITE_V8_4_MODEL_FILE
        );
        assert_eq!(
            model_filename_candidates("syki-lite-v8.2")[0],
            LITE_V8_2_MODEL_FILE
        );
        assert_eq!(
            model_filename_candidates("syki-lite-v8")[0],
            LITE_V8_MODEL_FILE
        );
        assert_eq!(
            model_filename_candidates("syki-lite-v7-mini")[0],
            LITE_V7_MINI_MODEL_FILE
        );
        assert_eq!(
            model_filename_candidates("mini")[0],
            LITE_V8_MINI_MODEL_FILE
        );
        assert_eq!(
            model_filename_candidates("syki-lite-v7")[0],
            LITE_V7_MODEL_FILE
        );
        assert_eq!(
            model_filename_candidates("syki-lite-v6")[0],
            LITE_V6_MODEL_FILE
        );
        assert_eq!(
            model_filename_candidates("syki-lite-v5"),
            vec![
                LITE_V5_MODEL_FILE,
                LITE_V5_LEGACY_MODEL_FILE,
                LITE_V4_MODEL_FILE,
            ]
        );
        assert_eq!(
            model_filename_candidates("syki-lite-v4"),
            vec![LITE_V4_MODEL_FILE, LITE_V3_MODEL_FILE]
        );
        assert_eq!(
            model_filename_candidates("syki-lite-v3"),
            vec![LITE_V3_MODEL_FILE, LITE_V4_MODEL_FILE]
        );
        assert_eq!(
            model_filename_candidates("syki-lite-v2"),
            vec!["syki-lite-v2-Q4_K_M.gguf"]
        );
        let default_candidates = model_filename_candidates("syki-lite");
        assert_eq!(default_candidates[0], LITE_V8_4_MODEL_FILE);
        assert_eq!(
            default_candidates.last().map(String::as_str),
            Some("syki-lite-Q4_K_M.gguf")
        );
    }

    #[test]
    fn resolve_download_spec_routes_all_14_branches() {
        let cases = [
            (
                "syki-diagram",
                DIAGRAM_HF_REPO_BASE,
                DIAGRAM_MODEL_FILE,
                DIAGRAM_MODEL_SHA256,
                DIAGRAM_MODEL_SIZE,
            ),
            (
                "syki-small",
                SMALL_HF_REPO_BASE,
                SMALL_V5_MODEL_FILE,
                SMALL_V5_MODEL_SHA256,
                SMALL_V5_MODEL_SIZE,
            ),
            (
                "syki-lite-v8-mini",
                LITE_HF_REPO_BASE,
                LITE_V8_MINI_MODEL_FILE,
                LITE_V8_MINI_MODEL_SHA256,
                LITE_V8_MINI_MODEL_SIZE,
            ),
            (
                "syki-lite-v8.4",
                LITE_HF_REPO_BASE,
                LITE_V8_4_MODEL_FILE,
                LITE_V8_4_MODEL_SHA256,
                LITE_V8_4_MODEL_SIZE,
            ),
            (
                "syki-lite-v8.2",
                LITE_HF_REPO_BASE,
                LITE_V8_2_MODEL_FILE,
                LITE_V8_2_MODEL_SHA256,
                LITE_V8_2_MODEL_SIZE,
            ),
            (
                "syki-lite-v8",
                LITE_HF_REPO_BASE,
                LITE_V8_MODEL_FILE,
                LITE_V8_MODEL_SHA256,
                LITE_V8_MODEL_SIZE,
            ),
            (
                "syki-lite-v7-mini",
                LITE_HF_REPO_BASE,
                LITE_V7_MINI_MODEL_FILE,
                LITE_V7_MINI_MODEL_SHA256,
                LITE_V7_MINI_MODEL_SIZE,
            ),
            (
                "syki-lite-mini",
                LITE_HF_REPO_BASE,
                LITE_V8_MINI_MODEL_FILE,
                LITE_V8_MINI_MODEL_SHA256,
                LITE_V8_MINI_MODEL_SIZE,
            ),
            (
                "syki-lite-v7",
                LITE_HF_REPO_BASE,
                LITE_V7_MODEL_FILE,
                LITE_V7_MODEL_SHA256,
                LITE_V7_MODEL_SIZE,
            ),
            (
                "syki-lite-v6",
                LITE_HF_REPO_BASE,
                LITE_V6_MODEL_FILE,
                LITE_V6_MODEL_SHA256,
                LITE_V6_MODEL_SIZE,
            ),
            (
                "syki-lite-v5",
                LITE_HF_REPO_BASE,
                LITE_V5_MODEL_FILE,
                LITE_V5_MODEL_SHA256,
                LITE_V5_MODEL_SIZE,
            ),
            (
                "syki-lite-v4",
                LITE_HF_REPO_BASE,
                LITE_V4_MODEL_FILE,
                LITE_V4_MODEL_SHA256,
                LITE_V4_MODEL_SIZE,
            ),
            (
                "syki-lite-v3",
                LITE_HF_REPO_BASE,
                LITE_V3_MODEL_FILE,
                LITE_V3_MODEL_SHA256,
                LITE_V3_MODEL_SIZE,
            ),
            (
                "syki-lite",
                LITE_HF_REPO_BASE,
                LITE_V8_4_MODEL_FILE,
                LITE_V8_4_MODEL_SHA256,
                LITE_V8_4_MODEL_SIZE,
            ),
        ];
        for (model, repo_base, filename, sha256, expected_size) in cases {
            let spec = resolve_download_spec(model);
            assert_eq!(spec.repo_base, repo_base, "repo_base mismatch for {model}");
            assert_eq!(spec.filename, filename, "filename mismatch for {model}");
            assert_eq!(spec.sha256, sha256, "sha256 mismatch for {model}");
            assert_eq!(
                spec.expected_size, expected_size,
                "expected_size mismatch for {model}"
            );
        }
    }

    #[test]
    fn resolve_hf_token_follows_priority_and_validates_explicit_prefix() {
        let tmp = tempfile::tempdir().unwrap();
        let cache_dir = tmp.path().join(".cache").join("huggingface");
        std::fs::create_dir_all(&cache_dir).unwrap();
        std::fs::write(cache_dir.join("token"), "  hf_cached_token \n").unwrap();

        // 1. Explicit hf_ token wins
        assert_eq!(
            resolve_hf_token_with(
                " hf_explicit ",
                Some("hf_env"),
                Some(tmp.path()),
                Some("hf_emb")
            ),
            Some("hf_explicit".to_string())
        );

        // 2. Non-hf_ explicit token falls through to HF_TOKEN env
        assert_eq!(
            resolve_hf_token_with(
                "not-an-hf-token",
                Some(" hf_env "),
                Some(tmp.path()),
                Some("hf_emb")
            ),
            Some("hf_env".to_string())
        );

        // 3. Missing env token falls through to ~/.cache/huggingface/token
        assert_eq!(
            resolve_hf_token_with("", None, Some(tmp.path()), Some("hf_emb")),
            Some("hf_cached_token".to_string())
        );

        // 4. Missing cache falls through to embedded token
        let empty_home = tempfile::tempdir().unwrap();
        assert_eq!(
            resolve_hf_token_with("", Some("   "), Some(empty_home.path()), Some(" hf_emb ")),
            Some("hf_emb".to_string())
        );

        // 5. All absent -> None
        assert_eq!(
            resolve_hf_token_with("", None, Some(empty_home.path()), None),
            None
        );
    }

    #[test]
    fn server_profile_for_model_filename_matches_lite_small_and_diagram() {
        let lite = server_profile_for_model_filename(LITE_V8_2_MODEL_FILE);
        assert_eq!(lite.ctx_size, LITE_DEFAULT_CTX);
        assert_eq!(lite.alias, "syki-lite");
        assert!(lite.skip_chat_parsing);
        assert!(lite.reasoning_off);
        assert!(!lite.reasoning_auto);
        assert_eq!(lite.reasoning_format, None);
        assert_eq!(lite.chat_template_kwargs, r#"{"enable_thinking":false}"#);

        let diagram = server_profile_for_model_filename(DIAGRAM_MODEL_FILE);
        assert_eq!(diagram.ctx_size, DIAGRAM_DEFAULT_CTX);
        assert_eq!(diagram.alias, "syki-diagram");
        assert!(diagram.skip_chat_parsing);
        assert!(diagram.reasoning_off);
        assert!(!diagram.reasoning_auto);
        assert_eq!(diagram.reasoning_format, None);
        assert_eq!(diagram.chat_template_kwargs, r#"{"enable_thinking":false}"#);

        let small = server_profile_for_model_filename(SMALL_V5_MODEL_FILE);
        assert_eq!(small.ctx_size, SMALL_DEFAULT_CTX);
        assert_eq!(small.alias, "syki-small");
        assert!(!small.skip_chat_parsing);
        assert!(!small.reasoning_off);
        assert!(small.reasoning_auto);
        assert_eq!(small.reasoning_format, Some("deepseek"));
        assert_eq!(small.chat_template_kwargs, r#"{"reasoning_effort":"low"}"#);
    }

    #[test]
    fn build_lite_status_payload_preserves_all_keys_and_semantics() {
        let empty =
            build_lite_status_payload(&LiteModelPaths::default(), false, false, false, false);
        let obj = empty.as_object().unwrap();
        assert_eq!(obj.len(), 31);
        assert!(obj.get("available").is_none());
        assert_eq!(empty["installed"], false);
        assert_eq!(empty["anyModelInstalled"], false);
        assert_eq!(empty["runtimeInstalled"], false);
        assert_eq!(empty["running"], false);

        // Diagram alone does not count toward anyModelInstalled / installed
        let diag_only = LiteModelPaths {
            diagram: Some(PathBuf::from(format!("/tmp/{DIAGRAM_MODEL_FILE}"))),
            ..LiteModelPaths::default()
        };
        let diag_status = build_lite_status_payload(&diag_only, true, false, false, true);
        assert_eq!(diag_status["diagramInstalled"], true);
        assert_eq!(
            diag_status["diagramPath"],
            format!("/tmp/{DIAGRAM_MODEL_FILE}")
        );
        assert_eq!(diag_status["anyModelInstalled"], false);
        assert_eq!(diag_status["installed"], false);
        assert_eq!(diag_status["running"], true);
        assert_eq!(diag_status["liteRunning"], false);
        assert_eq!(diag_status["diagramRunning"], true);

        // Legacy v2 GGUF alone must not satisfy v3 diagramInstalled so users get upgraded to v3
        let legacy_v2_only = LiteModelPaths::resolve_with(|id| match id {
            "syki-diagram" => Some(PathBuf::from(format!(
                "/models/{DIAGRAM_V2_LEGACY_MODEL_FILE}"
            ))),
            _ => None,
        });
        assert_eq!(legacy_v2_only.diagram, None);

        // v8.4 + v8.2 + runtime sets installed=true
        let ready_paths = LiteModelPaths::resolve_with(|id| match id {
            "syki-lite-v8.4" => Some(PathBuf::from(format!("/models/{LITE_V8_4_MODEL_FILE}"))),
            "syki-lite-v8.2" => Some(PathBuf::from(format!("/models/{LITE_V8_2_MODEL_FILE}"))),
            "syki-lite-v5" => Some(PathBuf::from(format!(
                "/models/{LITE_V5_LEGACY_MODEL_FILE}"
            ))),
            _ => None,
        });
        let ready = build_lite_status_payload(&ready_paths, true, true, true, false);
        assert_eq!(ready["installed"], true);
        assert_eq!(ready["anyModelInstalled"], true);
        assert_eq!(ready["v8_4Installed"], true);
        assert_eq!(ready["v8_4Path"], format!("/models/{LITE_V8_4_MODEL_FILE}"));
        assert_eq!(ready["v8_2Installed"], true);
        assert_eq!(ready["v5Installed"], true);
        assert_eq!(
            ready["v5Path"],
            format!("/models/{LITE_V5_LEGACY_MODEL_FILE}")
        );
        assert_eq!(ready["installing"], true);
        assert_eq!(ready["running"], true);
        assert_eq!(ready["liteRunning"], true);
        assert_eq!(ready["diagramRunning"], false);
    }

    #[test]
    fn diagram_v3_constants_match_pinned_release() {
        assert_eq!(
            DIAGRAM_MODEL_FILE,
            "syki-diagram-v3-qwen35-0.8b-Q4_K_M.gguf"
        );
        assert_eq!(
            format!("{DIAGRAM_HF_REPO_BASE}/{DIAGRAM_MODEL_FILE}"),
            "https://huggingface.co/youshinh/syki-diagram/resolve/main/syki-diagram-v3-qwen35-0.8b-Q4_K_M.gguf"
        );
        assert_eq!(
            DIAGRAM_MODEL_SHA256,
            "43eb2e5df91e722ecc9bd6b82159aec9059dbad79a2005ce6fe6c6a8527ef6b7"
        );
        assert_eq!(DIAGRAM_MODEL_SIZE, 534_701_728);
    }
}
