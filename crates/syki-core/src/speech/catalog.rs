//! Shared speech model and addon catalog definitions and status/view JSON builders.

use std::path::Path;

use serde_json::{json, Value};

use crate::speech::validation::validate_custom_model_url;

/// Default local ASR model ID on macOS.
pub const DEFAULT_MODEL_MACOS: &str = "chibi-asr-v2-q8_0";

/// Default local ASR model ID on Windows.
pub const DEFAULT_MODEL_WINDOWS: &str = "chibi-asr-v2-q8_0";

/// Metadata for an installable speech runtime, ASR model, or addon.
#[derive(Debug, Clone)]
pub struct CatalogPart {
    pub id: &'static str,
    pub kind: &'static str,
    pub role: &'static str,
    pub title: &'static str,
    pub note: &'static str,
    pub url: String,
    pub sha256: String,
    pub size: u64,
    pub entry: String,
    pub is_zip: bool,
    pub extract_patterns: &'static [&'static str],
}

impl CatalogPart {
    /// Creates a single-file ASR model catalog entry (non-archive).
    pub fn file_model(
        id: &'static str,
        title: &'static str,
        note: &'static str,
        url: &'static str,
        sha256: &'static str,
        size: u64,
        entry: &'static str,
    ) -> Self {
        Self {
            id,
            kind: "model",
            role: "asr",
            title,
            note,
            url: url.into(),
            sha256: sha256.into(),
            size,
            entry: entry.into(),
            is_zip: false,
            extract_patterns: &[],
        }
    }

    /// Creates a single-file addon catalog entry (non-archive).
    #[allow(clippy::too_many_arguments)]
    pub fn addon(
        id: &'static str,
        role: &'static str,
        title: &'static str,
        note: &'static str,
        url: &'static str,
        sha256: &'static str,
        size: u64,
        entry: &'static str,
    ) -> Self {
        Self {
            id,
            kind: "model",
            role,
            title,
            note,
            url: url.into(),
            sha256: sha256.into(),
            size,
            entry: entry.into(),
            is_zip: false,
            extract_patterns: &[],
        }
    }
}

/// Chibi ASR v2 Q8_0 GGUF model. Requires speech.cpp v0.21.0 or later.
pub fn chibi_asr_model() -> CatalogPart {
    CatalogPart::file_model(
        "chibi-asr-v2-q8_0",
        "Chibi ASR v2 Q8_0 (日本語・推奨)",
        "日本語向け25Mパラメータ音声認識モデル。約28.8MB。speech.cpp v0.21.0以上が必要です。",
        "https://huggingface.co/simulacra-inc/chibi-asr-v2-GGUF/resolve/main/chibi-asr-25M-v2-Q8_0.gguf",
        "6fa004b60a84901d8131e50e2159e1c1a0aa335e0bada7bc09d41fb02335d18c",
        28_837_984,
        "chibi-asr-25M-v2-Q8_0.gguf",
    )
}

/// Shared speech.cpp GGUF ASR models supported by both macOS and Windows.
pub fn shared_asr_models() -> Vec<CatalogPart> {
    let mut models = vec![chibi_asr_model()];
    models.extend(haas_asr_models());
    models
}

/// Shared Haas-ja v1.5 and v1.0 GGUF ASR models supported by both macOS and Windows.
pub fn haas_asr_models() -> Vec<CatalogPart> {
    vec![
        CatalogPart::file_model(
            "haas-ja-v1.5-q8_0",
            "Haas-ja v1.5 量子化版(q8_0・推奨)",
            "日本語特化の最新ASRモデル。フィラー制御・雑音耐性・フォーカス対応。約652MB",
            "https://huggingface.co/sakasegawa/Haas-ja-v1.5-GGUF/resolve/main/Haas-629M-ja-v1.5-Q8_0.gguf",
            "33e969d6609e7f511b2bdadbbe32630ce86ec68f179c9d8ee51639d07aea294b",
            683_840_800,
            "Haas-629M-ja-v1.5-Q8_0.gguf",
        ),
        CatalogPart::file_model(
            "haas-ja-v1.5-q5_k",
            "Haas-ja v1.5 バランス版(q5_k)",
            "高精度を維持しつつ軽量化した日本語ASRモデル。約434MB",
            "https://huggingface.co/sakasegawa/Haas-ja-v1.5-GGUF/resolve/main/Haas-629M-ja-v1.5-Q5_K.gguf",
            "dcf8e22a351ea156bb48109c22c36e8f1b8c35c5669c5a3841679286b47e457d",
            455_480_608,
            "Haas-629M-ja-v1.5-Q5_K.gguf",
        ),
        CatalogPart::file_model(
            "haas-ja-v1.5-q4_k",
            "Haas-ja v1.5 超軽量版(q4_k)",
            "メモリ消費を抑えた高速・軽量日本語ASRモデル。約362MB",
            "https://huggingface.co/sakasegawa/Haas-ja-v1.5-GGUF/resolve/main/Haas-629M-ja-v1.5-Q4_K.gguf",
            "7b3070e07c37450d1d66a9bf90d7edb7d753e653aa2f40038f57bb9fed594daf",
            379_360_544,
            "Haas-629M-ja-v1.5-Q4_K.gguf",
        ),
        CatalogPart::file_model(
            "haas-ja-v1.0-q8_0",
            "Haas-ja v1.0 量子化版(q8_0・推奨)",
            "日本語特化の超高速・高精度ストリーミング対応ASRモデル。約626MB",
            "https://huggingface.co/sakasegawa/Haas-ja-v1.0-GGUF/resolve/main/Haas-616M-ja-v1.0-Q8_0.gguf",
            "cd5f60b2f1c411404b83fca4a65e3ce30a26d9e951b6a346529e65f22758afeb",
            656_381_472,
            "Haas-616M-ja-v1.0-Q8_0.gguf",
        ),
        CatalogPart::file_model(
            "haas-ja-v1.0-q4_k",
            "Haas-ja v1.0 超軽量版(q4_k)",
            "メモリ消費約350MBの極小・高速ASRモデル",
            "https://huggingface.co/sakasegawa/Haas-ja-v1.0-GGUF/resolve/main/Haas-616M-ja-v1.0-Q4_K.gguf",
            "d24d53f29b75214a933ff482b0de1217e0a800f4118cca39ad6cf03609a89d6f",
            351_901_216,
            "Haas-616M-ja-v1.0-Q4_K.gguf",
        ),
    ]
}

/// Shared speech.cpp addon GGUF models (`silero-vad`, `nemotron-3-diarization`, `re-use`).
pub fn shared_addons() -> Vec<CatalogPart> {
    vec![
        CatalogPart::addon(
            "silero-vad",
            "vad",
            "Silero VAD v6.2 (音声区間検出)",
            "リアルタイム無音検知モデル。約1.2MB",
            "https://huggingface.co/sakasegawa/silero-vad-GGUF/resolve/main/silero-vad-309K-v6.2-F32.gguf",
            "2fc312514e5fc4fa4ffd02b25c76a4853fa4130e8fb9777d01502183b01238cb",
            1_238_624,
            "silero-vad-309K-v6.2-F32.gguf",
        ),
        CatalogPart::addon(
            "nemotron-3-diarization",
            "diarize",
            "Nemotron-3 Diarization (話者識別)",
            "会議録音で発言者を分離・識別するモデル。約106MB",
            "https://huggingface.co/sakasegawa/Nemotron-3-Diarization-GGUF/resolve/main/Nemotron-3-Diarization-99M-Q8_0.gguf",
            "336df6350dce2ea5ff06aa6e2b249d331a859ced13305fbb45c44bdb3c0abe20",
            106_179_488,
            "Nemotron-3-Diarization-99M-Q8_0.gguf",
        ),
        CatalogPart::addon(
            "re-use",
            "enhance",
            "RE-USE (ノイズ除去・音声強調)",
            "環境ノイズを除去するモデル。約38MB",
            "https://huggingface.co/sakasegawa/NVIDIA-NemotronLabs-RE-USE-GGUF/resolve/main/NVIDIA-NemotronLabs-RE-USE-10M-F32.gguf",
            "827faf209c6988b9cfd07b08ee7f212a7b2eeb7870a25380df671d55338b3879",
            38_519_136,
            "NVIDIA-NemotronLabs-RE-USE-10M-F32.gguf",
        ),
    ]
}

/// Returns the configured `/whisper/model` ID, or `default_model` if unset/empty.
pub fn selected_model_id(cfg: &Value, default_model: &str) -> String {
    cfg.pointer("/whisper/model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_model)
        .to_string()
}

/// Resolves the active ASR model `CatalogPart` from `cfg` and the platform's `models` catalog.
///
/// - Returns `None` for `"custom-path"` or an invalid `"custom-url"`.
/// - Falls back to the first model in `models` if the configured ID is unknown.
pub fn resolve_model_part(
    cfg: &Value,
    models: &[CatalogPart],
    default_model: &str,
) -> Option<CatalogPart> {
    let id = selected_model_id(cfg, default_model);
    if id == "custom-path" {
        return None;
    }
    if id == "custom-url" {
        let raw_url = cfg
            .pointer("/whisper/customUrl")
            .and_then(Value::as_str)
            .unwrap_or("");
        let (url, file) = validate_custom_model_url(raw_url).ok()?;
        let sha = cfg
            .pointer("/whisper/customSha256")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        return Some(CatalogPart {
            id: "custom-url",
            kind: "model",
            role: "asr",
            title: "カスタムモデル (URL)",
            note: "",
            url,
            sha256: sha,
            size: 0,
            entry: file,
            is_zip: false,
            extract_patterns: &[],
        });
    }
    models
        .iter()
        .find(|m| m.id == id)
        .or_else(|| models.first())
        .cloned()
}

/// Builds the standard file-presence status JSON for a single file path.
pub fn part_file_status_json(path: &Path) -> Value {
    let meta = std::fs::metadata(path).ok();
    let installed = meta
        .as_ref()
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false);
    let size = meta.map(|m| m.len()).unwrap_or(0);
    json!({
        "installed": installed,
        "size": size,
        "path": path.to_string_lossy(),
    })
}

/// Builds the status JSON for a catalog part stored at `dir.join(&part.entry)`.
pub fn part_status_json(dir: &Path, part: &CatalogPart) -> Value {
    part_file_status_json(&dir.join(&part.entry))
}

/// Builds the full RPC view JSON for a catalog part with a caller-supplied `status` object.
pub fn part_view_json_with_status(part: &CatalogPart, status: Value) -> Value {
    json!({
        "part": {
            "id": part.id,
            "kind": part.kind,
            "title": part.title,
            "note": part.note,
            "size": part.size,
            "entry": part.entry,
        },
        "role": part.role,
        "status": status,
    })
}

/// Builds the full RPC view JSON for a catalog part stored at `dir.join(&part.entry)`.
pub fn part_view_json(dir: &Path, part: &CatalogPart) -> Value {
    part_view_json_with_status(part, part_status_json(dir, part))
}

/// Maps a slice of catalog parts into their RPC view JSON representations.
pub fn part_views_json(dir: &Path, parts: &[CatalogPart]) -> Vec<Value> {
    parts.iter().map(|part| part_view_json(dir, part)).collect()
}

/// Pre-rendered RPC view collections for models, addons, and an optional custom URL model.
pub struct CatalogViews {
    pub models: Vec<Value>,
    pub addons: Vec<Value>,
    pub custom: Option<Value>,
}

/// Renders RPC views for `models`, `addons`, and (when `"custom-url"` is selected) the custom model.
pub fn build_catalog_views(
    dir: &Path,
    cfg: &Value,
    models: &[CatalogPart],
    addons: &[CatalogPart],
    default_model: &str,
) -> CatalogViews {
    let custom = if selected_model_id(cfg, default_model) == "custom-url" {
        resolve_model_part(cfg, models, default_model).map(|part| part_view_json(dir, &part))
    } else {
        None
    };
    CatalogViews {
        models: part_views_json(dir, models),
        addons: part_views_json(dir, addons),
        custom,
    }
}

/// Resolves a catalog part by request kind (`"runtime"`, `"model"`, or `"addon:<id>"`).
pub fn resolve_catalog_part(
    which: &str,
    cfg: &Value,
    runtime: CatalogPart,
    models: &[CatalogPart],
    addons: &[CatalogPart],
    default_model: &str,
) -> Option<CatalogPart> {
    if which == "runtime" {
        return Some(runtime);
    }
    if which == "model" {
        return resolve_model_part(cfg, models, default_model);
    }
    if let Some(addon_id) = which.strip_prefix("addon:") {
        return addons.iter().find(|a| a.id == addon_id).cloned();
    }
    None
}

/// Platform-assembled inputs for building the `get_speech_status` JSON payload.
pub struct SpeechStatusParams<'a> {
    pub storage_dir: &'a Path,
    pub default_model: &'a str,
    pub runtime_view: Value,
    pub models: Vec<Value>,
    pub addons: Vec<Value>,
    pub custom: Option<Value>,
    pub runtime_installed: bool,
    pub runtime_update_required: Option<bool>,
    pub model_installed: bool,
    pub reason: String,
    pub reason_code: &'a str,
}

/// Builds the standard `get_speech_status` JSON payload shared across platforms.
pub fn build_speech_status_json(params: SpeechStatusParams<'_>) -> Value {
    let ready = params.runtime_installed && params.model_installed;
    let mut local = serde_json::Map::new();
    local.insert("ready".to_string(), json!(ready));
    local.insert(
        "runtimeInstalled".to_string(),
        json!(params.runtime_installed),
    );
    if let Some(update_req) = params.runtime_update_required {
        local.insert("runtimeUpdateRequired".to_string(), json!(update_req));
    }
    local.insert("modelInstalled".to_string(), json!(params.model_installed));
    local.insert("reason".to_string(), json!(params.reason));
    local.insert("reasonCode".to_string(), json!(params.reason_code));
    local.insert("modelWarning".to_string(), json!(""));

    json!({
        "supported": true,
        "available": ready,
        "storageDir": params.storage_dir.to_string_lossy(),
        "defaultModel": params.default_model,
        "runtime": params.runtime_view,
        "models": params.models,
        "addons": params.addons,
        "custom": params.custom,
        "local": Value::Object(local),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::speech::validation::validate_sha256_hex;

    #[test]
    fn chibi_asr_v2_is_the_default_local_model_on_both_platforms() {
        assert_eq!(DEFAULT_MODEL_MACOS, "chibi-asr-v2-q8_0");
        assert_eq!(DEFAULT_MODEL_WINDOWS, "chibi-asr-v2-q8_0");
        let models = shared_asr_models();
        let chibi = models
            .iter()
            .find(|model| model.id == DEFAULT_MODEL_MACOS)
            .expect("default Chibi model must be in the shared catalog");
        assert_eq!(chibi.size, 28_837_984);
        assert_eq!(
            chibi.sha256,
            "6fa004b60a84901d8131e50e2159e1c1a0aa335e0bada7bc09d41fb02335d18c"
        );
    }

    #[test]
    fn shared_asr_and_addon_catalogs_have_valid_sha256_pins_and_https_urls() {
        let models = shared_asr_models();
        assert_eq!(models.len(), 6);
        assert!(models.iter().any(|m| m.id == DEFAULT_MODEL_MACOS));
        assert!(models.iter().any(|m| m.id == DEFAULT_MODEL_WINDOWS));

        let addons = shared_addons();
        assert_eq!(addons.len(), 3);
        assert!(addons.iter().any(|a| a.id == "silero-vad"));
        assert!(addons.iter().any(|a| a.id == "nemotron-3-diarization"));
        assert!(addons.iter().any(|a| a.id == "re-use"));

        for part in models.iter().chain(addons.iter()) {
            assert!(
                part.url.starts_with("https://"),
                "non-https url for {}",
                part.id
            );
            assert!(
                validate_sha256_hex(&part.sha256).is_ok(),
                "invalid sha256 for {}",
                part.id
            );
            assert!(part.size > 0, "zero size for {}", part.id);
        }
    }

    #[test]
    fn resolve_model_part_handles_default_custom_url_and_custom_path() {
        let models = shared_asr_models();
        let mac_default = resolve_model_part(&json!({}), &models, DEFAULT_MODEL_MACOS).unwrap();
        assert_eq!(mac_default.id, DEFAULT_MODEL_MACOS);

        let win_default = resolve_model_part(&json!({}), &models, DEFAULT_MODEL_WINDOWS).unwrap();
        assert_eq!(win_default.id, DEFAULT_MODEL_WINDOWS);

        assert!(resolve_model_part(
            &json!({"whisper": {"model": "custom-path"}}),
            &models,
            DEFAULT_MODEL_MACOS
        )
        .is_none());

        let custom = resolve_model_part(
            &json!({
                "whisper": {
                    "model": "custom-url",
                    "customUrl": "https://example.com/models/custom.gguf",
                    "customSha256": "a".repeat(64)
                }
            }),
            &models,
            DEFAULT_MODEL_MACOS,
        )
        .unwrap();
        assert_eq!(custom.id, "custom-url");
        assert_eq!(custom.entry, "custom.gguf");
        assert_eq!(custom.sha256, "a".repeat(64));
    }

    #[test]
    fn part_status_and_view_json_reflect_disk_presence() {
        let dir = tempfile::tempdir().unwrap();
        let part = &haas_asr_models()[0];

        let missing = part_view_json(dir.path(), part);
        assert_eq!(missing["part"]["id"], part.id);
        assert_eq!(missing["role"], "asr");
        assert_eq!(missing["status"]["installed"], false);
        assert_eq!(missing["status"]["size"], 0);

        std::fs::write(dir.path().join(&part.entry), b"gguf-bytes").unwrap();
        let present = part_status_json(dir.path(), part);
        assert_eq!(present["installed"], true);
        assert_eq!(present["size"], 10);
    }

    #[test]
    fn build_catalog_views_maps_models_addons_and_optional_custom_url() {
        let dir = tempfile::tempdir().unwrap();
        let models = shared_asr_models();
        let addons = shared_addons();

        let standard = build_catalog_views(
            dir.path(),
            &json!({}),
            &models,
            &addons,
            DEFAULT_MODEL_MACOS,
        );
        assert_eq!(standard.models.len(), models.len());
        assert_eq!(standard.addons.len(), addons.len());
        assert!(standard.custom.is_none());

        let custom_cfg = json!({
            "whisper": {
                "model": "custom-url",
                "customUrl": "https://example.com/models/custom.gguf"
            }
        });
        let with_custom = build_catalog_views(
            dir.path(),
            &custom_cfg,
            &models,
            &addons,
            DEFAULT_MODEL_WINDOWS,
        );
        assert_eq!(
            with_custom.custom.as_ref().unwrap()["part"]["id"],
            "custom-url"
        );
    }
}
