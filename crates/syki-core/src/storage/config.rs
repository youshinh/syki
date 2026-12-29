//! Backward-compatible `config.json` access with `(exists, mtime, size)` cache.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use crate::storage::{atomic, scrap::ScrapStore, StorageError};

/// Persistence contract for application configuration (`config.json`).
pub trait ConfigStore: Send + Sync {
    fn load_raw(&self) -> Result<String, StorageError>;
    fn save_raw(&self, json: &str) -> Result<(), StorageError>;
    fn scrap_dir(&self) -> PathBuf;
}

#[derive(Debug, Clone)]
struct ConfigCacheEntry {
    exists: bool,
    modified: Option<SystemTime>,
    len: u64,
    content: String,
    configured_scrap_dir: Option<PathBuf>,
}

/// Thread-safe JSON configuration store with metadata cache.
pub struct JsonConfigStore {
    path: PathBuf,
    cache: Mutex<Option<ConfigCacheEntry>>,
    #[cfg(test)]
    scrap_dir_parses: std::sync::atomic::AtomicUsize,
}

impl JsonConfigStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            cache: Mutex::new(None),
            #[cfg(test)]
            scrap_dir_parses: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn stat_meta_result(&self) -> Result<(bool, Option<SystemTime>, u64), StorageError> {
        match std::fs::metadata(&self.path) {
            Ok(meta) if meta.is_dir() => Err(StorageError::Io(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                format!("config path is a directory: {}", self.path.display()),
            ))),
            Ok(meta) => Ok((true, meta.modified().ok(), meta.len())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok((false, None, 0)),
            Err(e) => Err(StorageError::Io(e)),
        }
    }

    fn stat_meta(&self) -> (bool, Option<SystemTime>, u64) {
        match std::fs::metadata(&self.path) {
            Ok(meta) if !meta.is_dir() => (true, meta.modified().ok(), meta.len()),
            _ => (false, None, 0),
        }
    }

    fn parse_configured_scrap_dir_from_str(&self, raw: &str) -> Option<PathBuf> {
        #[cfg(test)]
        self.scrap_dir_parses
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let parsed: serde_json::Value = serde_json::from_str(raw).ok()?;
        parse_configured_scrap_dir_value(&parsed)
    }

    fn load_raw_locked(
        &self,
        guard: &mut Option<ConfigCacheEntry>,
    ) -> Result<String, StorageError> {
        let (exists, modified, len) = self.stat_meta_result()?;
        if let Some(cached) = guard.as_ref() {
            if cached.exists == exists && cached.modified == modified && cached.len == len {
                return Ok(cached.content.clone());
            }
        }

        let (content, configured_scrap_dir) = if !exists {
            ("{}".to_string(), None)
        } else {
            let content = std::fs::read_to_string(&self.path)?;
            let configured_scrap_dir = self.parse_configured_scrap_dir_from_str(&content);
            (content, configured_scrap_dir)
        };

        *guard = Some(ConfigCacheEntry {
            exists,
            modified,
            len,
            content: content.clone(),
            configured_scrap_dir,
        });
        Ok(content)
    }

    fn save_raw_locked(
        &self,
        guard: &mut Option<ConfigCacheEntry>,
        json: &str,
    ) -> Result<(), StorageError> {
        let parsed: serde_json::Value = serde_json::from_str(json)?;
        let configured_scrap_dir = parse_configured_scrap_dir_value(&parsed);
        #[cfg(unix)]
        atomic::write_atomic_bytes_mode(&self.path, json.as_bytes(), 0o600)?;
        #[cfg(not(unix))]
        atomic::write_atomic_bytes(&self.path, json.as_bytes())?;

        let (exists, modified, len) = self.stat_meta();
        *guard = Some(ConfigCacheEntry {
            exists,
            modified,
            len,
            content: json.to_string(),
            configured_scrap_dir,
        });
        Ok(())
    }

    /// Atomically reads, validates, updates a single dot-delimited key, and writes `config.json`.
    ///
    /// Fails closed on I/O errors, malformed JSON, or non-object JSON roots without modifying the
    /// existing file on disk.
    pub fn update_key(&self, key: &str, value: serde_json::Value) -> Result<String, String> {
        validate_config_value(key, &value)?;
        let mut guard = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        let raw = self
            .load_raw_locked(&mut guard)
            .map_err(|e| format!("failed to read config: {e}"))?;
        let mut obj: serde_json::Value =
            serde_json::from_str(&raw).map_err(|e| format!("failed to parse config JSON: {e}"))?;
        if !obj.is_object() {
            return Err("failed to parse config JSON: root must be a JSON object".to_string());
        }
        set_config_value(&mut obj, key, value)?;
        let next = serde_json::to_string_pretty(&obj)
            .map_err(|e| format!("failed to serialize config JSON: {e}"))?;
        self.save_raw_locked(&mut guard, &next)
            .map_err(|e| format!("failed to save config: {e}"))?;
        Ok(next)
    }
}

fn parse_configured_scrap_dir_value(parsed: &serde_json::Value) -> Option<PathBuf> {
    non_empty_str(parsed.pointer("/scraps/scrapDir"))
        .or_else(|| non_empty_str(parsed.get("scrap_dir")))
        .or_else(|| non_empty_str(parsed.pointer("/general/scrapDir")))
        .map(|configured| ScrapStore::resolve_scrap_dir(Path::new(configured)))
}

impl ConfigStore for JsonConfigStore {
    fn load_raw(&self) -> Result<String, StorageError> {
        let mut guard = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        self.load_raw_locked(&mut guard)
    }

    fn save_raw(&self, json: &str) -> Result<(), StorageError> {
        let mut guard = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        self.save_raw_locked(&mut guard, json)
    }

    fn scrap_dir(&self) -> PathBuf {
        let mut guard = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        let (exists, modified, len) = self.stat_meta();
        if let Some(cached) = guard.as_ref() {
            if cached.exists == exists && cached.modified == modified && cached.len == len {
                return cached.configured_scrap_dir.clone().unwrap_or_else(|| {
                    resolve_default_scrap_dir(std::env::var_os("SYKI_DATA_DIR").as_deref())
                });
            }
        }

        let (content, configured_scrap_dir) = if !exists {
            ("{}".to_string(), None)
        } else {
            match std::fs::read_to_string(&self.path) {
                Ok(content) => {
                    let configured_scrap_dir = self.parse_configured_scrap_dir_from_str(&content);
                    (content, configured_scrap_dir)
                }
                Err(_) => {
                    return resolve_default_scrap_dir(std::env::var_os("SYKI_DATA_DIR").as_deref());
                }
            }
        };

        *guard = Some(ConfigCacheEntry {
            exists,
            modified,
            len,
            content,
            configured_scrap_dir: configured_scrap_dir.clone(),
        });
        configured_scrap_dir.unwrap_or_else(|| {
            resolve_default_scrap_dir(std::env::var_os("SYKI_DATA_DIR").as_deref())
        })
    }
}

pub fn resolve_default_scrap_dir(env_data_dir: Option<&std::ffi::OsStr>) -> PathBuf {
    if let Some(val) = env_data_dir {
        let s = val.to_string_lossy();
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("scraps");
        }
    }
    ScrapStore::resolve_scrap_dir(Path::new("~/Documents/syki-sok/scraps"))
}

fn non_empty_str(val: Option<&serde_json::Value>) -> Option<&str> {
    val.and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

#[derive(Debug, Clone, Default)]
pub struct AutoDetectHints {
    pub default_scrap_dir: Option<String>,
    pub llm_base_url: Option<String>,
    pub llm_model: Option<String>,
}

impl AutoDetectHints {
    pub fn from_system() -> Self {
        let (llm_base_url, llm_model) = if std::env::var("GEMINI_API_KEY")
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
        {
            (
                Some("https://generativelanguage.googleapis.com".to_string()),
                Some("gemini-3.8-flash".to_string()),
            )
        } else if std::env::var("OPENAI_API_KEY")
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
        {
            (
                Some("https://api.openai.com/v1".to_string()),
                Some("gpt-6.1-sol".to_string()),
            )
        } else {
            (None, None)
        };
        let default_scrap_dir = std::env::var_os("SYKI_DATA_DIR")
            .filter(|v| !v.to_string_lossy().trim().is_empty())
            .map(|v| {
                PathBuf::from(v)
                    .join("scraps")
                    .to_string_lossy()
                    .into_owned()
            })
            .or_else(|| Some("~/Documents/syki-sok/scraps".to_string()));
        Self {
            default_scrap_dir,
            llm_base_url,
            llm_model,
        }
    }
}

fn ensure_object<'a>(
    parent: &'a mut serde_json::Map<String, serde_json::Value>,
    key: &str,
) -> &'a mut serde_json::Map<String, serde_json::Value> {
    if !parent.get(key).map(|v| v.is_object()).unwrap_or(false) {
        parent.insert(
            key.to_string(),
            serde_json::Value::Object(Default::default()),
        );
    }
    parent
        .get_mut(key)
        .and_then(|v| v.as_object_mut())
        .expect("object inserted")
}

fn set_default_if_missing(
    obj: &mut serde_json::Map<String, serde_json::Value>,
    key: &str,
    default: serde_json::Value,
) {
    let missing = match obj.get(key) {
        None | Some(serde_json::Value::Null) => true,
        Some(serde_json::Value::String(s)) => s.trim().is_empty(),
        _ => false,
    };
    if missing {
        obj.insert(key.to_string(), default);
    }
}

pub fn resolve_config_with_defaults(raw_json: &str, hints: &AutoDetectHints) -> serde_json::Value {
    let mut root = match serde_json::from_str::<serde_json::Value>(raw_json) {
        Ok(serde_json::Value::Object(map)) => map,
        _ => serde_json::Map::new(),
    };

    let legacy_scrap_dir = root
        .get("scrap_dir")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let legacy_pipe_mb = root.get("max_pipe_size_mb").cloned();

    {
        let general = ensure_object(&mut root, "general");
        set_default_if_missing(general, "trimWebViewWhenHidden", serde_json::json!(true));
        set_default_if_missing(general, "webViewInProcessGpu", serde_json::json!(false));
        set_default_if_missing(general, "tabDockFollowOs", serde_json::json!(true));
        set_default_if_missing(general, "tabDockStrength", serde_json::json!(100));
        set_default_if_missing(general, "tabStripWidth", serde_json::json!(24));
        set_default_if_missing(general, "tabHideDelayMs", serde_json::json!(300));
        set_default_if_missing(general, "tabHideDurationMs", serde_json::json!(250));
        set_default_if_missing(general, "rewriteHistoryDir", serde_json::json!("history"));
        set_default_if_missing(general, "editLedger", serde_json::json!(false));
    }

    {
        let scraps = ensure_object(&mut root, "scraps");
        let default_scrap = legacy_scrap_dir
            .or_else(|| hints.default_scrap_dir.clone())
            .unwrap_or_else(|| "~/Documents/syki-sok/scraps".to_string());
        set_default_if_missing(scraps, "scrapDir", serde_json::json!(default_scrap));
        set_default_if_missing(
            scraps,
            "maxPipeSizeMB",
            legacy_pipe_mb.unwrap_or_else(|| serde_json::json!(10)),
        );
    }

    {
        let autocomplete = ensure_object(&mut root, "autocomplete");
        set_default_if_missing(autocomplete, "delayMs", serde_json::json!(500));
        set_default_if_missing(autocomplete, "maxTokens", serde_json::json!(30));
    }

    {
        let voice = ensure_object(&mut root, "voice");
        set_default_if_missing(voice, "silence_timeout_sec", serde_json::json!(5));
        set_default_if_missing(voice, "barSilenceSec", serde_json::json!(1.5));
        let refine = ensure_object(voice, "refine");
        set_default_if_missing(refine, "timeoutSec", serde_json::json!(5));
        let rt = ensure_object(voice, "realtime");
        set_default_if_missing(rt, "apiStyle", serde_json::json!("auto"));
        let bt = ensure_object(voice, "batch");
        set_default_if_missing(bt, "apiStyle", serde_json::json!("auto"));
    }

    {
        let whisper = ensure_object(&mut root, "whisper");
        set_default_if_missing(whisper, "threads", serde_json::json!(0));
    }

    {
        let cascade = ensure_object(&mut root, "cascade");
        set_default_if_missing(cascade, "enabled", serde_json::json!(false));
        set_default_if_missing(cascade, "fastEndpoint", serde_json::json!(""));
        set_default_if_missing(cascade, "strongEndpoint", serde_json::json!(""));
        set_default_if_missing(cascade, "strongModel", serde_json::json!("syki-lite-v8.4"));
    }

    if hints.llm_base_url.is_some() || hints.llm_model.is_some() {
        let text = ensure_object(&mut root, "text");
        if let Some(url) = &hints.llm_base_url {
            set_default_if_missing(text, "baseUrl", serde_json::json!(url));
        }
        if let Some(model) = &hints.llm_model {
            set_default_if_missing(text, "model", serde_json::json!(model));
        }
    }

    serde_json::Value::Object(root)
}

/// Applies an RFC 7396 JSON Merge Patch to `target` in place.
///
/// - Object keys mapped to `null` are deleted from `target`.
/// - Nested JSON objects are merged recursively so omitted unmanaged/backend-only keys survive.
/// - Arrays and primitives replace the existing value.
pub fn merge_json_patch(target: &mut serde_json::Value, patch: serde_json::Value) {
    match patch {
        serde_json::Value::Object(patch_map) => {
            if !target.is_object() {
                *target = serde_json::Value::Object(serde_json::Map::new());
            }
            let target_map = target.as_object_mut().expect("target is object");
            for (k, v) in patch_map {
                if v.is_null() {
                    target_map.remove(&k);
                } else {
                    match target_map.get_mut(&k) {
                        Some(existing) if existing.is_object() && v.is_object() => {
                            merge_json_patch(existing, v);
                        }
                        _ => {
                            if v.is_object() {
                                let mut cleaned = serde_json::Value::Object(serde_json::Map::new());
                                merge_json_patch(&mut cleaned, v);
                                target_map.insert(k, cleaned);
                            } else {
                                target_map.insert(k, v);
                            }
                        }
                    }
                }
            }
        }
        other => {
            *target = other;
        }
    }
}

impl JsonConfigStore {
    /// Merges a JSON object patch into the stored `config.json` atomically while preserving
    /// unmanaged sections and nested keys not present in the patch. Explicit `null` values in
    /// the patch remove those keys from disk. Returns the persisted merged JSON string.
    pub fn merge_save_raw(&self, patch_json: &str) -> Result<String, StorageError> {
        let patch: serde_json::Value = serde_json::from_str(patch_json)?;
        if !patch.is_object() {
            return Err(StorageError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "config patch must be a JSON object",
            )));
        }

        let mut guard = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        let raw = self.load_raw_locked(&mut guard)?;
        let mut existing = if raw.trim().is_empty() {
            serde_json::Value::Object(serde_json::Map::new())
        } else {
            let parsed: serde_json::Value = serde_json::from_str(&raw)?;
            if !parsed.is_object() {
                return Err(StorageError::Io(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "existing config root must be a JSON object",
                )));
            }
            parsed
        };

        merge_json_patch(&mut existing, patch);
        let merged = serde_json::to_string(&existing)?;
        self.save_raw_locked(&mut guard, &merged)?;
        Ok(merged)
    }

    pub fn load_resolved_json(&self) -> Result<String, StorageError> {
        let raw = self.load_raw()?;
        let resolved = resolve_config_with_defaults(&raw, &AutoDetectHints::from_system());
        Ok(serde_json::to_string(&resolved)?)
    }

    /// Returns the configured pipe input cap in bytes (`scraps.maxPipeSizeMB` or legacy
    /// `max_pipe_size_mb`, clamped to `1..=100` MiB, defaulting to `10` MiB).
    pub fn max_pipe_size_bytes(&self) -> usize {
        let raw = self.load_raw().ok().unwrap_or_else(|| "{}".to_string());
        let parsed: serde_json::Value =
            serde_json::from_str(&raw).unwrap_or(serde_json::Value::Null);
        let mb = parsed
            .pointer("/scraps/maxPipeSizeMB")
            .and_then(|v| v.as_u64())
            .or_else(|| parsed.get("max_pipe_size_mb").and_then(|v| v.as_u64()))
            .unwrap_or(10)
            .clamp(1, 100);
        (mb as usize) * 1024 * 1024
    }
}

/// Expected JSON value type for a `config.json` key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigValueKind {
    Bool,
    Int,
    Number,
    String,
    StringArray,
    Object,
}

impl ConfigValueKind {
    fn label(self) -> &'static str {
        match self {
            Self::Bool => "boolean",
            Self::Int => "integer",
            Self::Number => "number",
            Self::String => "string",
            Self::StringArray => "array of strings",
            Self::Object => "object",
        }
    }

    fn matches(self, val: &serde_json::Value) -> bool {
        match self {
            Self::Bool => val.is_boolean(),
            Self::Int => val.as_i64().is_some() || val.as_u64().is_some(),
            Self::Number => val.is_number(),
            Self::String => val.is_string(),
            Self::StringArray => val
                .as_array()
                .map(|arr| arr.iter().all(|item| item.is_string()))
                .unwrap_or(false),
            Self::Object => val.is_object(),
        }
    }
}

/// Looks up the expected [`ConfigValueKind`] for a dot-delimited config key.
pub fn config_key_kind(key: &str) -> Option<ConfigValueKind> {
    use ConfigValueKind::*;
    match key {
        "text"
        | "textFast"
        | "textThinking"
        | "autocomplete"
        | "vision"
        | "voice"
        | "whisper"
        | "cli"
        | "action"
        | "image"
        | "general"
        | "scraps"
        | "shortcuts"
        | "ocr"
        | "cfBridge"
        | "gitSync"
        | "semantic"
        | "cascade"
        | "appearance"
        | "general.cloudConsent"
        | "general.toolbarLayout"
        | "general.contextMenuLayout"
        | "voice.refine"
        | "voice.whisper"
        | "voice.realtime"
        | "voice.realtime.whisper"
        | "voice.batch"
        | "voice.batch.whisper" => Some(Object),

        "semantic.enabled" => Some(Bool),
        "semantic.model" | "semantic.baseUrl" | "semantic.apiKey" => Some(String),

        "cascade.enabled" => Some(Bool),
        "cascade.fastEndpoint" | "cascade.strongEndpoint" | "cascade.strongModel" => Some(String),

        "appearance.look" | "appearance.accent" | "appearance.font" => Some(String),
        "appearance.fontSize" => Some(Number),

        "text.provider" | "text.baseUrl" | "text.model" | "text.apiKey" | "text.systemPrompt" => {
            Some(String)
        }
        "text.maxOutputChars" | "text.fastMaxInputChars" | "text.forceThinkingInputChars" => {
            Some(Int)
        }

        "textFast.provider" | "textFast.baseUrl" | "textFast.model" | "textFast.apiKey" => {
            Some(String)
        }
        "textFast.maxOutputChars" => Some(Int),

        "textThinking.provider"
        | "textThinking.baseUrl"
        | "textThinking.model"
        | "textThinking.apiKey" => Some(String),
        "textThinking.maxOutputChars" => Some(Int),

        "autocomplete.enabled" => Some(Bool),
        "autocomplete.baseUrl" | "autocomplete.model" | "autocomplete.apiKey" => Some(String),
        "autocomplete.delayMs" | "autocomplete.maxTokens" => Some(Int),

        "vision.baseUrl" | "vision.model" | "vision.apiKey" | "vision.prompt" => Some(String),

        "voice.engine" | "voice.model" | "voice.apiStyle" | "voice.baseUrl" | "voice.apiKey"
        | "voice.mode" | "voice.prompt" => Some(String),
        "voice.languageCodes" | "voice.customVocabulary" => Some(StringArray),
        "voice.silence_timeout_sec" | "voice.barSilenceSec" => Some(Number),
        "voice.includeSystemAudio" => Some(Bool),
        "voice.refine.enabled" => Some(Bool),
        "voice.refine.model" => Some(String),
        "voice.refine.timeoutSec" => Some(Number),
        "voice.realtime.engine"
        | "voice.realtime.apiStyle"
        | "voice.realtime.baseUrl"
        | "voice.realtime.model"
        | "voice.realtime.apiKey" => Some(String),
        "voice.batch.engine"
        | "voice.batch.apiStyle"
        | "voice.batch.baseUrl"
        | "voice.batch.model"
        | "voice.batch.apiKey" => Some(String),

        "cli.model" | "cli.baseUrl" | "cli.apiKey" | "cli.systemPrompt" | "cli.resultPlacement" => {
            Some(String)
        }
        "cli.openResultInNewTab" | "cli.openErrorInNewTab" => Some(Bool),

        "action.enabled" | "action.intentRouter" => Some(Bool),
        "action.baseUrl" | "action.model" | "action.apiKey" => Some(String),

        "image.model" | "image.apiKey" | "image.aspectRatio" | "image.resolution" => Some(String),

        "general.language"
        | "general.theme"
        | "general.mermaidTone"
        | "general.diagramDetail"
        | "general.diagramStyle"
        | "general.defaultNoteDir"
        | "general.rewriteHistoryDir"
        | "general.commentStyle" => Some(String),
        "general.autoSave"
        | "general.barVoice"
        | "general.pasteImageOcr"
        | "general.pasteHtmlAsMarkdown"
        | "general.restoreSession"
        | "general.trayResident"
        | "general.trimWebViewWhenHidden"
        | "general.webViewInProcessGpu"
        | "general.splitViewOnStartup"
        | "general.activityApps"
        | "general.activityEdits"
        | "general.telemetry"
        | "general.checkUpdates"
        | "general.imeGuardian"
        | "general.imeGuardianRetype"
        | "general.imeGuardianReverse"
        | "general.aiCorrection"
        | "general.cursorAura"
        | "general.tabBarTop"
        | "general.tabDock"
        | "general.tabDockFollowOs"
        | "general.rewriteHistoryLink"
        | "general.editLedger"
        | "general.inheritTextConnection"
        | "general.welcomeShown"
        | "general.aiChoiceMade" => Some(Bool),
        "general.tabStripWidth"
        | "general.tabDockStrength"
        | "general.tabHideDelayMs"
        | "general.tabHideDurationMs" => Some(Int),
        "general.toolbarLayout.order"
        | "general.toolbarLayout.hidden"
        | "general.contextMenuLayout.order"
        | "general.contextMenuLayout.hidden" => Some(StringArray),

        "scraps.scrapDir" | "scrap_dir" => Some(String),
        "scraps.maxPipeSizeMB" | "max_pipe_size_mb" => Some(Int),

        _ => {
            for prefix in [
                "whisper.",
                "voice.whisper.",
                "voice.realtime.whisper.",
                "voice.batch.whisper.",
            ] {
                if let Some(sub) = key.strip_prefix(prefix) {
                    return match sub {
                        "threads" => Some(Int),
                        "model" | "modelPath" | "customUrl" | "customSha256" | "language"
                        | "binaryPath" | "prompt" | "transcriptMode" | "focusVoicePath" => {
                            Some(String)
                        }
                        "cloudFallback" | "diarize" | "enhance" | "timestamps" => Some(Bool),
                        _ => None,
                    };
                }
            }
            if let Some(rest) = key.strip_prefix("general.cloudConsent.") {
                if !rest.is_empty() && !rest.contains('.') {
                    return Some(String);
                }
            }
            if let Some(rest) = key.strip_prefix("shortcuts.") {
                if !rest.is_empty() && !rest.contains('.') {
                    return Some(String);
                }
            }
            None
        }
    }
}

fn split_config_key(key: &str) -> Result<Vec<&str>, String> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return Err("invalid config key: empty key".to_string());
    }
    let parts: Vec<&str> = trimmed.split('.').collect();
    if parts.iter().any(|s| s.is_empty()) {
        return Err(format!("invalid config key: {key}"));
    }
    Ok(parts)
}

/// Retrieves a nested value from `root` by dot-delimited `key`.
pub fn get_config_value(root: &serde_json::Value, key: &str) -> Result<serde_json::Value, String> {
    let parts = split_config_key(key)?;
    let mut cur = root;
    for part in parts {
        match cur.get(part) {
            Some(next) => cur = next,
            None => return Ok(serde_json::Value::Null),
        }
    }
    Ok(cur.clone())
}

/// Validates that an explicit cascade endpoint is empty (managed local sidecar) or an
/// `http://` / `https://` URL targeting an exact loopback host (`localhost`, `127.0.0.1`, `[::1]`).
pub fn validate_cascade_endpoint(key: &str, endpoint: &str) -> Result<(), String> {
    let trimmed = endpoint.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let scheme_sep = trimmed.find("://").ok_or_else(|| {
        format!(
            "invalid value for {key}: cascade endpoint must be an http:// or https:// loopback URL"
        )
    })?;
    let scheme = &trimmed[..scheme_sep];
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return Err(format!(
            "invalid value for {key}: unsupported scheme '{scheme}' (only http:// and https:// loopback URLs are allowed)"
        ));
    }
    let normalized = crate::api_host::normalize_api_host(trimmed)
        .ok_or_else(|| format!("invalid value for {key}: malformed cascade endpoint URL"))?;
    if !crate::api_host::is_loopback_api_host(&normalized) {
        return Err(format!(
            "invalid value for {key}: cascade endpoint host '{normalized}' must be a loopback address (localhost, 127.0.0.1, or [::1])"
        ));
    }
    Ok(())
}

/// Validates that `cascade.strongModel` is empty (default `syki-lite-v8.4`) or a supported
/// managed cascade strong model ID (`syki-lite-v8.4`, legacy `syki-lite-v8.2`, or `syki-small`).
pub fn validate_cascade_strong_model(key: &str, model: &str) -> Result<(), String> {
    let trimmed = model.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("syki-lite-v8.4")
        || trimmed.eq_ignore_ascii_case("syki-lite-v8.2")
        || trimmed.eq_ignore_ascii_case("syki-small")
    {
        return Ok(());
    }
    Err(format!(
        "invalid value for {key}: unsupported cascade strong model '{trimmed}' (expected 'syki-lite-v8.4', 'syki-lite-v8.2', or 'syki-small')"
    ))
}

/// Validates `key` and `value` against the config schema without loading `config.json`.
pub fn validate_config_value(key: &str, value: &serde_json::Value) -> Result<(), String> {
    let _ = split_config_key(key)?;
    let trimmed_key = key.trim();
    let kind = config_key_kind(trimmed_key).ok_or_else(|| format!("unknown config key: {key}"))?;
    if !kind.matches(value) {
        return Err(format!(
            "invalid value type for {key}: expected {}",
            kind.label()
        ));
    }
    match trimmed_key {
        "cascade.fastEndpoint" | "cascade.strongEndpoint" => {
            if let Some(endpoint) = value.as_str() {
                validate_cascade_endpoint(trimmed_key, endpoint)?;
            }
        }
        "cascade.strongModel" => {
            if let Some(model) = value.as_str() {
                validate_cascade_strong_model(trimmed_key, model)?;
            }
        }
        "cascade" => {
            if let Some(obj) = value.as_object() {
                for field in ["fastEndpoint", "strongEndpoint"] {
                    if let Some(v) = obj.get(field) {
                        if v.is_null() {
                            continue;
                        }
                        let endpoint = v.as_str().ok_or_else(|| {
                            format!("invalid value type for cascade.{field}: expected string")
                        })?;
                        validate_cascade_endpoint(&format!("cascade.{field}"), endpoint)?;
                    }
                }
                if let Some(v) = obj.get("strongModel") {
                    if !v.is_null() {
                        let model = v.as_str().ok_or_else(|| {
                            "invalid value type for cascade.strongModel: expected string"
                                .to_string()
                        })?;
                        validate_cascade_strong_model("cascade.strongModel", model)?;
                    }
                }
            }
        }
        _ => {}
    }
    Ok(())
}

/// Validates `key` and `value` against the config schema and updates `root` at the nested path.
pub fn set_config_value(
    root: &mut serde_json::Value,
    key: &str,
    value: serde_json::Value,
) -> Result<(), String> {
    validate_config_value(key, &value)?;
    let parts = split_config_key(key)?;
    if !root.is_object() {
        *root = serde_json::Value::Object(serde_json::Map::new());
    }
    let mut cur = root.as_object_mut().expect("root is object");
    for part in &parts[..parts.len() - 1] {
        cur = ensure_object(cur, part);
    }
    cur.insert((*parts.last().expect("non-empty parts")).to_string(), value);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::fixture_path;
    use tempfile::tempdir;

    #[test]
    fn missing_config_returns_empty_object_and_default_scrap_dir() {
        let dir = tempdir().expect("tempdir");
        let store = JsonConfigStore::new(dir.path().join("config.json"));
        assert_eq!(store.load_raw().expect("load missing"), "{}");
        let resolved = store.scrap_dir();
        assert!(resolved.ends_with(Path::new("Documents").join("syki-sok").join("scraps")));
    }

    #[test]
    fn legacy_v1_config_round_trips_with_unknown_keys_intact() {
        let dir = tempdir().expect("tempdir");
        let dst = dir.path().join("config.json");
        let fixture = std::fs::read_to_string(fixture_path("config_v1_legacy.json"))
            .expect("read v1 fixture");

        let store = JsonConfigStore::new(&dst);
        store.save_raw(&fixture).expect("save v1 fixture");

        let reloaded = store.load_raw().expect("reload");
        let before: serde_json::Value = serde_json::from_str(&fixture).expect("json");
        let after: serde_json::Value = serde_json::from_str(&reloaded).expect("json");
        assert_eq!(before, after);
        assert!(after.get("cfBridge").is_some());
        assert!(after.get("gitSync").is_some());
        assert!(after.get("ocr").is_some());
        assert!(store
            .scrap_dir()
            .ends_with(Path::new("Documents").join("syki-sok").join("scraps")));
    }

    #[test]
    fn invalid_json_is_rejected_and_cache_updates_on_save() {
        let dir = tempdir().expect("tempdir");
        let store = JsonConfigStore::new(dir.path().join("config.json"));
        assert!(store.save_raw("{broken").is_err());

        store
            .save_raw(r#"{"scraps":{"scrapDir":"C:\\notes\\daily"}}"#)
            .expect("save valid");
        assert_eq!(store.scrap_dir(), PathBuf::from(r"C:\notes\daily"));

        store
            .save_raw(r#"{"scraps":{"scrapDir":"D:\\other"}}"#)
            .expect("overwrite valid");
        assert_eq!(store.scrap_dir(), PathBuf::from(r"D:\other"));
    }

    #[test]
    fn scrap_dir_uses_cached_parsed_value_and_updates_on_save_and_external_edit() {
        let dir = tempdir().expect("tempdir");
        let cfg_path = dir.path().join("config.json");
        let store = JsonConfigStore::new(&cfg_path);

        // Saving via save_raw populates the cached configured scrap_dir without reparsing on scrap_dir().
        store
            .save_raw(r#"{"scraps":{"scrapDir":"C:\\cached\\scraps"}}"#)
            .expect("save initial");
        assert_eq!(
            store
                .scrap_dir_parses
                .load(std::sync::atomic::Ordering::Relaxed),
            0
        );
        for _ in 0..5 {
            assert_eq!(store.scrap_dir(), PathBuf::from(r"C:\cached\scraps"));
        }
        assert_eq!(
            store
                .scrap_dir_parses
                .load(std::sync::atomic::Ordering::Relaxed),
            0,
            "repeated scrap_dir() calls after save_raw must not re-parse JSON"
        );

        // External edit on disk (different byte length) invalidates metadata cache and re-parses once.
        std::fs::write(
            &cfg_path,
            r#"{"scrap_dir":"D:\\external\\scraps\\updated"}"#,
        )
        .expect("external write");
        assert_eq!(
            store.scrap_dir(),
            PathBuf::from(r"D:\external\scraps\updated")
        );
        assert_eq!(
            store
                .scrap_dir_parses
                .load(std::sync::atomic::Ordering::Relaxed),
            1
        );
        // Subsequent calls hit cache with zero additional parses.
        for _ in 0..5 {
            assert_eq!(
                store.scrap_dir(),
                PathBuf::from(r"D:\external\scraps\updated")
            );
        }
        assert_eq!(
            store
                .scrap_dir_parses
                .load(std::sync::atomic::Ordering::Relaxed),
            1
        );

        // Saving config without custom scrapDir clears cached configured path and falls back to default.
        store
            .save_raw(r#"{"general":{"language":"ja"}}"#)
            .expect("save without scrapDir");
        assert_eq!(
            store
                .scrap_dir_parses
                .load(std::sync::atomic::Ordering::Relaxed),
            1
        );
        let fallback = store.scrap_dir();
        assert_eq!(
            fallback,
            resolve_default_scrap_dir(std::env::var_os("SYKI_DATA_DIR").as_deref())
        );
        assert_eq!(
            store
                .scrap_dir_parses
                .load(std::sync::atomic::Ordering::Relaxed),
            1
        );
    }

    #[test]
    fn resolve_config_with_defaults_populates_zero_config_fields() {
        let hints = AutoDetectHints {
            default_scrap_dir: Some("~/Documents/syki-sok/scraps".to_string()),
            llm_base_url: Some("http://127.0.0.1:11434".to_string()),
            llm_model: Some("qwen3:latest".to_string()),
        };
        let resolved = resolve_config_with_defaults("{}", &hints);

        assert_eq!(resolved["general"]["trimWebViewWhenHidden"], true);
        assert_eq!(resolved["general"]["webViewInProcessGpu"], false);
        assert_eq!(resolved["general"]["tabDockFollowOs"], true);
        assert_eq!(resolved["general"]["tabDockStrength"], 100);
        assert_eq!(resolved["general"]["tabStripWidth"], 24);
        assert_eq!(resolved["general"]["tabHideDelayMs"], 300);
        assert_eq!(resolved["general"]["tabHideDurationMs"], 250);
        assert_eq!(resolved["general"]["rewriteHistoryDir"], "history");

        assert_eq!(
            resolved["scraps"]["scrapDir"],
            "~/Documents/syki-sok/scraps"
        );
        assert_eq!(resolved["scraps"]["maxPipeSizeMB"], 10);

        assert_eq!(resolved["autocomplete"]["delayMs"], 500);
        assert_eq!(resolved["autocomplete"]["maxTokens"], 30);

        assert_eq!(resolved["voice"]["silence_timeout_sec"], 5);
        assert_eq!(resolved["voice"]["barSilenceSec"], 1.5);
        assert_eq!(resolved["voice"]["refine"]["timeoutSec"], 5);
        assert_eq!(resolved["voice"]["realtime"]["apiStyle"], "auto");
        assert_eq!(resolved["voice"]["batch"]["apiStyle"], "auto");
        assert_eq!(resolved["whisper"]["threads"], 0);

        assert_eq!(resolved["cascade"]["enabled"], false);
        assert_eq!(resolved["cascade"]["fastEndpoint"], "");
        assert_eq!(resolved["cascade"]["strongEndpoint"], "");

        assert_eq!(resolved["text"]["baseUrl"], "http://127.0.0.1:11434");
        assert_eq!(resolved["text"]["model"], "qwen3:latest");
    }

    #[test]
    fn resolve_config_with_defaults_preserves_existing_user_and_legacy_values() {
        let legacy = r#"{
            "scrap_dir": "E:\\custom_scraps",
            "max_pipe_size_mb": 25,
            "cfBridge": {"enabled": true},
            "general": {"tabStripWidth": 36, "trimWebViewWhenHidden": false},
            "autocomplete": {"delayMs": 900},
            "whisper": {"threads": 4},
            "text": {"baseUrl": "https://api.example.com", "model": "custom-model"}
        }"#;
        let hints = AutoDetectHints {
            default_scrap_dir: Some("~/Documents/syki-sok/scraps".to_string()),
            llm_base_url: Some("http://127.0.0.1:11434".to_string()),
            llm_model: Some("qwen3:latest".to_string()),
        };
        let resolved = resolve_config_with_defaults(legacy, &hints);

        assert_eq!(resolved["cfBridge"]["enabled"], true);
        assert_eq!(resolved["scraps"]["scrapDir"], "E:\\custom_scraps");
        assert_eq!(resolved["scraps"]["maxPipeSizeMB"], 25);
        assert_eq!(resolved["general"]["tabStripWidth"], 36);
        assert_eq!(resolved["general"]["trimWebViewWhenHidden"], false);
        assert_eq!(resolved["general"]["rewriteHistoryDir"], "history");
        assert_eq!(resolved["autocomplete"]["delayMs"], 900);
        assert_eq!(resolved["autocomplete"]["maxTokens"], 30);
        assert_eq!(resolved["whisper"]["threads"], 4);
        assert_eq!(resolved["text"]["baseUrl"], "https://api.example.com");
        assert_eq!(resolved["text"]["model"], "custom-model");
    }

    #[test]
    fn load_resolved_json_fills_defaults_without_mutating_disk() {
        let dir = tempdir().expect("tempdir");
        let store = JsonConfigStore::new(dir.path().join("config.json"));
        store
            .save_raw(r#"{"general":{"language":"ja"}}"#)
            .expect("save");

        let resolved_raw = store.load_resolved_json().expect("load resolved");
        let resolved: serde_json::Value = serde_json::from_str(&resolved_raw).expect("parse");
        assert_eq!(resolved["general"]["language"], "ja");
        assert_eq!(resolved["scraps"]["maxPipeSizeMB"], 10);
        assert_eq!(
            store.load_raw().expect("raw unchanged"),
            r#"{"general":{"language":"ja"}}"#
        );
    }

    #[test]
    fn nested_config_get_and_set_validates_schema_and_updates_in_place() {
        let mut root = serde_json::json!({
            "general": { "language": "ja", "cursorAura": true },
            "voice": { "refine": { "timeoutSec": 5 } }
        });

        assert_eq!(
            get_config_value(&root, "general.language").unwrap(),
            serde_json::json!("ja")
        );
        assert_eq!(
            get_config_value(&root, "voice.refine.timeoutSec").unwrap(),
            serde_json::json!(5)
        );
        assert_eq!(
            get_config_value(&root, "general.nonexistent").unwrap(),
            serde_json::Value::Null
        );

        set_config_value(&mut root, "general.cursorAura", serde_json::json!(false)).unwrap();
        assert_eq!(root["general"]["cursorAura"], serde_json::json!(false));
        assert!(root.get("general.cursorAura").is_none());

        set_config_value(
            &mut root,
            "voice.customVocabulary",
            serde_json::json!(["syki", "WebView2"]),
        )
        .unwrap();
        assert_eq!(
            root["voice"]["customVocabulary"],
            serde_json::json!(["syki", "WebView2"])
        );

        assert!(set_config_value(&mut root, "nosuch.key", serde_json::json!(1)).is_err());
        assert!(
            set_config_value(&mut root, "scraps.maxPipeSizeMB", serde_json::json!("abc")).is_err()
        );
        assert!(
            set_config_value(&mut root, "general.cursorAura", serde_json::json!("false")).is_err()
        );
    }

    #[test]
    fn max_pipe_size_bytes_respects_config_and_clamps() {
        let dir = tempdir().expect("tempdir");
        let store = JsonConfigStore::new(dir.path().join("config.json"));
        assert_eq!(store.max_pipe_size_bytes(), 10 * 1024 * 1024);

        store
            .save_raw(r#"{"scraps":{"maxPipeSizeMB":25}}"#)
            .expect("save");
        assert_eq!(store.max_pipe_size_bytes(), 25 * 1024 * 1024);
    }

    #[test]
    fn validate_config_value_accepts_valid_and_rejects_invalid_without_disk_io() {
        assert!(validate_config_value("general.cursorAura", &serde_json::json!(true)).is_ok());
        assert!(validate_config_value("scraps.maxPipeSizeMB", &serde_json::json!(16)).is_ok());
        assert!(
            validate_config_value("voice.customVocabulary", &serde_json::json!(["syki"])).is_ok()
        );
        assert!(validate_config_value("shortcuts.toggle", &serde_json::json!("Alt+Space")).is_ok());

        let err_empty = validate_config_value("   ", &serde_json::json!(true))
            .expect_err("empty key must fail");
        assert!(err_empty.contains("empty key"));

        let err_malformed = validate_config_value("general..cursorAura", &serde_json::json!(true))
            .expect_err("malformed key must fail");
        assert!(err_malformed.contains("invalid config key"));

        let err_unknown = validate_config_value("nosuch.key", &serde_json::json!(1))
            .expect_err("unknown key must fail");
        assert!(err_unknown.contains("unknown config key"));

        let err_type = validate_config_value("scraps.maxPipeSizeMB", &serde_json::json!("abc"))
            .expect_err("wrong type must fail");
        assert!(err_type.contains("invalid value type"));
    }

    #[test]
    fn merge_save_raw_preserves_unmanaged_sections_and_honors_null_deletions() {
        let dir = tempdir().expect("tempdir");
        let store = JsonConfigStore::new(dir.path().join("config.json"));
        let initial = serde_json::json!({
            "ocr": { "engine": "ai", "lang": "ja" },
            "gitSync": { "enabled": true, "remote": "origin" },
            "cfBridge": { "token": "secret-token" },
            "whisper": { "threads": 6, "transcriptMode": "intended", "focusVoicePath": "C:\\v.wav" },
            "hostView": { "zoom": 1.25 },
            "customPlugin": { "nested": { "flag": true } },
            "scrap_dir": "C:\\legacy\\scraps",
            "max_pipe_size_mb": 12,
            "text": { "model": "gpt-5", "apiKey": "sk-secret" },
            "general": {
                "language": "en",
                "cloudConsent": { "api.openai.com": "2026-01-01", "keep.example": "2026-01-02" }
            },
            "shortcuts": { "inlinePrompt": "Ctrl+K", "llmModal": "Ctrl+L", "toggle": "Alt+Space" },
            "voice": {
                "engine": "whisper-local",
                "whisper": { "model": "kotoba-v2.0" },
                "refine": { "enabled": true, "model": "gemini-flash", "timeoutSec": 15 },
                "realtime": {
                    "engine": "whisper-local",
                    "apiKey": "sk-rt",
                    "whisper": {
                        "model": "haas-ja-v1.5-q8_0",
                        "threads": 2,
                        "transcriptMode": "verbatim",
                        "focusVoicePath": "C:\\voice\\rt.wav"
                    }
                },
                "batch": {
                    "engine": "whisper-local",
                    "apiKey": "sk-bt",
                    "whisper": { "model": "haas-ja-v1.5-q5_k", "threads": 8 }
                }
            }
        });
        store
            .save_raw(&serde_json::to_string(&initial).unwrap())
            .expect("seed initial config");

        let patch = serde_json::json!({
            "general": {
                "language": "ja",
                "cloudConsent": { "api.openai.com": null }
            },
            "text": { "apiKey": null },
            "shortcuts": { "inlinePrompt": "Ctrl+L", "llmModal": null },
            "scrap_dir": null,
            "max_pipe_size_mb": null,
            "voice": {
                "engine": null,
                "whisper": null,
                "realtime": {
                    "whisper": { "model": "haas-ja-v1.5-q8_0", "language": "ja" }
                }
            }
        });

        let merged_raw = store
            .merge_save_raw(&serde_json::to_string(&patch).unwrap())
            .expect("merge_save_raw");
        let after: serde_json::Value = serde_json::from_str(&merged_raw).unwrap();

        // Unmanaged & custom sections preserved verbatim.
        assert_eq!(after["ocr"], initial["ocr"]);
        assert_eq!(after["gitSync"], initial["gitSync"]);
        assert_eq!(after["cfBridge"], initial["cfBridge"]);
        assert_eq!(after["whisper"], initial["whisper"]);
        assert_eq!(after["hostView"], initial["hostView"]);
        assert_eq!(after["customPlugin"], initial["customPlugin"]);

        // Backend-only nested speech fields preserved.
        assert_eq!(after["voice"]["refine"]["timeoutSec"], 15);
        assert_eq!(after["voice"]["realtime"]["apiKey"], "sk-rt");
        assert_eq!(
            after["voice"]["realtime"]["whisper"]["transcriptMode"],
            "verbatim"
        );
        assert_eq!(
            after["voice"]["realtime"]["whisper"]["focusVoicePath"],
            "C:\\voice\\rt.wav"
        );
        assert_eq!(after["voice"]["realtime"]["whisper"]["threads"], 2);
        assert_eq!(after["voice"]["batch"]["apiKey"], "sk-bt");
        assert_eq!(after["voice"]["batch"]["whisper"]["threads"], 8);

        // Explicit deletion markers removed keys from disk.
        assert!(after["text"].get("apiKey").is_none());
        assert_eq!(after["text"]["model"], "gpt-5");
        assert!(after["general"]["cloudConsent"]
            .get("api.openai.com")
            .is_none());
        assert_eq!(
            after["general"]["cloudConsent"]["keep.example"],
            "2026-01-02"
        );
        assert_eq!(after["shortcuts"]["inlinePrompt"], "Ctrl+L");
        assert!(after["shortcuts"].get("llmModal").is_none());
        assert_eq!(after["shortcuts"]["toggle"], "Alt+Space");
        assert!(after.get("scrap_dir").is_none());
        assert!(after.get("max_pipe_size_mb").is_none());
        assert!(after["voice"].get("engine").is_none());
        assert!(after["voice"].get("whisper").is_none());
    }

    #[test]
    fn merge_save_raw_first_run_writes_only_minimal_keys_and_strips_nulls() {
        let dir = tempdir().expect("tempdir");
        let store = JsonConfigStore::new(dir.path().join("config.json"));
        let merged = store
            .merge_save_raw(r#"{"general":{"welcomeShown":true,"obsolete":null}}"#)
            .expect("first-run merge save");
        let parsed: serde_json::Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(
            parsed,
            serde_json::json!({ "general": { "welcomeShown": true } })
        );
    }

    #[test]
    fn validate_config_value_accepts_haas_v15_options_across_whisper_paths() {
        for key in [
            "whisper.transcriptMode",
            "whisper.focusVoicePath",
            "voice.whisper.transcriptMode",
            "voice.whisper.focusVoicePath",
            "voice.realtime.whisper.transcriptMode",
            "voice.realtime.whisper.focusVoicePath",
            "voice.batch.whisper.transcriptMode",
            "voice.batch.whisper.focusVoicePath",
        ] {
            assert!(
                validate_config_value(key, &serde_json::json!("intended")).is_ok(),
                "key should be accepted: {key}"
            );
            assert!(
                validate_config_value(key, &serde_json::json!(123)).is_err(),
                "non-string should be rejected: {key}"
            );
        }

        let mut root = serde_json::json!({});
        set_config_value(
            &mut root,
            "voice.realtime.whisper.transcriptMode",
            serde_json::json!("intended"),
        )
        .unwrap();
        set_config_value(
            &mut root,
            "voice.realtime.whisper.focusVoicePath",
            serde_json::json!("C:\\voice\\focus.wav"),
        )
        .unwrap();
        assert_eq!(
            root["voice"]["realtime"]["whisper"]["transcriptMode"],
            "intended"
        );
        assert_eq!(
            root["voice"]["realtime"]["whisper"]["focusVoicePath"],
            "C:\\voice\\focus.wav"
        );
    }

    #[test]
    fn update_key_fails_closed_on_malformed_non_object_and_unreadable_config() {
        let dir = tempdir().expect("tempdir");

        // 1. Malformed JSON leaves file untouched.
        let malformed_path = dir.path().join("malformed.json");
        let broken = "{not valid json";
        std::fs::write(&malformed_path, broken).expect("write malformed");
        let malformed_store = JsonConfigStore::new(&malformed_path);
        let err = malformed_store
            .update_key("general.language", serde_json::json!("en"))
            .expect_err("malformed config.json must fail closed");
        assert!(err.contains("parse"), "unexpected error: {err}");
        assert_eq!(
            std::fs::read_to_string(&malformed_path).expect("read unchanged"),
            broken
        );

        // 2. Non-object JSON root leaves file untouched.
        let array_path = dir.path().join("array.json");
        let array_raw = "[1, 2, 3]";
        std::fs::write(&array_path, array_raw).expect("write array");
        let array_store = JsonConfigStore::new(&array_path);
        let err = array_store
            .update_key("general.language", serde_json::json!("en"))
            .expect_err("non-object config.json must fail closed");
        assert!(err.contains("object"), "unexpected error: {err}");
        assert_eq!(
            std::fs::read_to_string(&array_path).expect("read unchanged"),
            array_raw
        );

        // 3. Unreadable path (directory at config.json) fails closed instead of defaulting to {}.
        let dir_path = dir.path().join("dir_as_config.json");
        std::fs::create_dir_all(&dir_path).expect("create dir");
        let dir_store = JsonConfigStore::new(&dir_path);
        assert!(
            dir_store.load_raw().is_err(),
            "directory at config path must fail load_raw"
        );
        assert!(
            dir_store
                .update_key("general.language", serde_json::json!("en"))
                .is_err(),
            "directory at config path must fail update_key"
        );
        assert!(dir_path.is_dir());
    }

    #[test]
    fn concurrent_update_key_and_save_raw_keep_cache_and_disk_in_sync() {
        let dir = tempdir().expect("tempdir");
        let cfg_path = dir.path().join("config.json");
        let store = std::sync::Arc::new(JsonConfigStore::new(&cfg_path));
        store
            .save_raw(r#"{"general":{"language":"en"}}"#)
            .expect("seed config");

        let barrier = std::sync::Arc::new(std::sync::Barrier::new(4));
        let updates: Vec<(&str, serde_json::Value)> = vec![
            ("general.cursorAura", serde_json::json!(true)),
            ("general.autoSave", serde_json::json!(true)),
            ("general.editLedger", serde_json::json!(true)),
            ("scraps.maxPipeSizeMB", serde_json::json!(42)),
        ];
        std::thread::scope(|s| {
            for (key, val) in updates {
                let st = std::sync::Arc::clone(&store);
                let b = std::sync::Arc::clone(&barrier);
                s.spawn(move || {
                    b.wait();
                    st.update_key(key, val).expect("concurrent update_key");
                });
            }
        });

        let disk_raw = std::fs::read_to_string(&cfg_path).expect("read disk");
        let cached_raw = store.load_raw().expect("load cached");
        assert_eq!(cached_raw, disk_raw);
        let parsed: serde_json::Value = serde_json::from_str(&disk_raw).expect("parse final");
        assert_eq!(parsed["general"]["language"], "en");
        assert_eq!(parsed["general"]["cursorAura"], true);
        assert_eq!(parsed["general"]["autoSave"], true);
        assert_eq!(parsed["general"]["editLedger"], true);
        assert_eq!(parsed["scraps"]["maxPipeSizeMB"], 42);

        // Concurrent save_raw + load_raw + scrap_dir must never leave cache desynced from disk.
        let save_barrier = std::sync::Arc::new(std::sync::Barrier::new(3));
        std::thread::scope(|s| {
            for worker in 0..2 {
                let st = std::sync::Arc::clone(&store);
                let b = std::sync::Arc::clone(&save_barrier);
                s.spawn(move || {
                    b.wait();
                    for i in 0..15 {
                        let payload = format!(
                            r#"{{"scraps":{{"scrapDir":"C:\\scraps\\w{worker}_{i}"}},"general":{{"tabStripWidth":{}}}}}"#,
                            20 + i
                        );
                        st.save_raw(&payload).expect("concurrent save_raw");
                    }
                });
            }
            let st = std::sync::Arc::clone(&store);
            let b = std::sync::Arc::clone(&save_barrier);
            s.spawn(move || {
                b.wait();
                for _ in 0..30 {
                    let raw = st.load_raw().expect("concurrent load_raw");
                    assert!(serde_json::from_str::<serde_json::Value>(&raw).is_ok());
                    let _ = st.scrap_dir();
                }
            });
        });

        let final_disk = std::fs::read_to_string(&cfg_path).expect("read final disk");
        let final_cached = store.load_raw().expect("load final cached");
        assert_eq!(
            final_cached, final_disk,
            "cache must match final on-disk config after concurrent saves"
        );
    }

    #[cfg(unix)]
    #[test]
    fn config_writes_enforce_0600_unix_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempdir().expect("tempdir");
        let cfg_path = dir.path().join("config.json");
        let store = JsonConfigStore::new(&cfg_path);

        // 1. save_raw creates config.json with mode 0600.
        store
            .save_raw(r#"{"text":{"apiKey":"secret-1"}}"#)
            .expect("save_raw");
        assert_eq!(
            std::fs::symlink_metadata(&cfg_path)
                .expect("stat after save_raw")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );

        // 2. merge_save_raw tightens a pre-existing 0644 config.json back to 0600.
        std::fs::set_permissions(&cfg_path, std::fs::Permissions::from_mode(0o644))
            .expect("loosen config.json");
        store
            .merge_save_raw(r#"{"voice":{"apiKey":"secret-2"}}"#)
            .expect("merge_save_raw");
        assert_eq!(
            std::fs::symlink_metadata(&cfg_path)
                .expect("stat after merge_save_raw")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );

        // 3. update_key tightens a pre-existing 0644 config.json back to 0600.
        std::fs::set_permissions(&cfg_path, std::fs::Permissions::from_mode(0o644))
            .expect("loosen config.json");
        store
            .update_key("text.apiKey", serde_json::json!("secret-3"))
            .expect("update_key");
        assert_eq!(
            std::fs::symlink_metadata(&cfg_path)
                .expect("stat after update_key")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }

    #[test]
    fn cascade_config_defaults_and_key_validation_preserve_backward_compat() {
        let legacy = r#"{"general":{"language":"ja"},"text":{"model":"syki-lite-v8.2"}}"#;
        let resolved = resolve_config_with_defaults(legacy, &AutoDetectHints::default());
        assert_eq!(resolved["general"]["language"], "ja");
        assert_eq!(resolved["text"]["model"], "syki-lite-v8.2");
        assert_eq!(resolved["cascade"]["enabled"], false);
        assert_eq!(resolved["cascade"]["fastEndpoint"], "");
        assert_eq!(resolved["cascade"]["strongEndpoint"], "");
        assert_eq!(resolved["cascade"]["strongModel"], "syki-lite-v8.4");

        let mut root = resolved;
        set_config_value(&mut root, "cascade.enabled", serde_json::json!(true)).unwrap();
        set_config_value(
            &mut root,
            "cascade.fastEndpoint",
            serde_json::json!("http://127.0.0.1:8081/v1"),
        )
        .unwrap();
        set_config_value(
            &mut root,
            "cascade.strongModel",
            serde_json::json!("syki-small"),
        )
        .unwrap();
        assert_eq!(
            get_config_value(&root, "cascade.enabled").unwrap(),
            serde_json::json!(true)
        );
        assert_eq!(
            get_config_value(&root, "cascade.fastEndpoint").unwrap(),
            serde_json::json!("http://127.0.0.1:8081/v1")
        );
        assert_eq!(
            get_config_value(&root, "cascade.strongModel").unwrap(),
            serde_json::json!("syki-small")
        );
        assert!(set_config_value(&mut root, "cascade.enabled", serde_json::json!("yes")).is_err());
        assert!(set_config_value(
            &mut root,
            "cascade.strongModel",
            serde_json::json!("unknown-model")
        )
        .is_err());
    }

    #[test]
    fn cascade_endpoints_require_http_or_https_loopback_hosts_or_empty() {
        for key in ["cascade.fastEndpoint", "cascade.strongEndpoint"] {
            for valid in [
                "",
                "   ",
                "http://127.0.0.1:8081/v1",
                "http://localhost:8082/v1",
                "http://[::1]:8081/v1",
                "https://127.0.0.1:8443/v1",
                "HTTP://LOCALHOST/v1",
            ] {
                assert!(
                    validate_config_value(key, &serde_json::json!(valid)).is_ok(),
                    "expected {key}={valid:?} to be accepted"
                );
            }

            for invalid in [
                "https://192.0.2.1/v1",
                "https://192.0.2.2/v1",
                "https://api.openai.com/v1",
                "http://localhost.evil.example/v1",
                "http://127.0.0.1@evil.example/v1",
                "http://127.0.0.2:8081/v1",
                "ftp://127.0.0.1:8081/v1",
                "file:///etc/passwd",
                "localhost:8081",
                "http://",
                "http://[::1/v1",
                "http://bad host/v1",
                "http://127.0.0.1:0/v1",
            ] {
                let err = validate_config_value(key, &serde_json::json!(invalid))
                    .expect_err(&format!("expected {key}={invalid:?} to be rejected"));
                assert!(
                    err.contains(key),
                    "error message should mention {key}, got: {err}"
                );
            }
        }

        // Setting the entire cascade object also validates fastEndpoint/strongEndpoint.
        assert!(validate_config_value(
            "cascade",
            &serde_json::json!({
                "enabled": true,
                "fastEndpoint": "http://127.0.0.1:8081/v1",
                "strongEndpoint": "http://[::1]:8082/v1"
            })
        )
        .is_ok());
        assert!(validate_config_value(
            "cascade",
            &serde_json::json!({
                "enabled": true,
                "fastEndpoint": "https://192.0.2.1/v1",
                "strongEndpoint": "http://127.0.0.1:8082/v1"
            })
        )
        .is_err());
    }
}
