//! Local Layer 2 PII span extraction engine using the ONNX Runtime C API + minimal Unigram tokenizer.
//! Implements SPEC_SYKI_PII.md v0.3: UTF-8 canonical offsets, UTF-16 JS boundary conversion,
//! sliding-window center-weighted logit merge, BIO repair, honorific trimming, and Fail-Closed errors.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use crate::model_installer::{self, InstallState, StepError, VerifiedFileStep, VerifiedZipStep};
use crate::pii_ort::{OrtEnvironment, OrtSession};
use crate::pii_tokenizer::Tokenizer;
use crate::verified_download::{self, FileVerifyError, VerifiedFileCache};

pub const PII_MODEL_ID: &str = "youshinh/syki-filter";

/// Classifies a Layer 2 PII error message into a stable machine-readable error code.
pub fn error_code(err: &str) -> &'static str {
    let lower = err.to_ascii_lowercase();
    if lower.contains("not installed") {
        "PII_MODEL_NOT_INSTALLED"
    } else if lower.contains("sha-256 mismatch") || lower.contains("sha256 mismatch") {
        "PII_MODEL_SHA256_MISMATCH"
    } else if lower.contains("manifest") {
        "PII_MANIFEST_INVALID"
    } else if lower.contains("onnxruntime.dll not found") {
        "PII_ORT_NOT_FOUND"
    } else if lower.contains("onnx runtime") || lower.contains("ort ") {
        "PII_ORT_LOAD_FAILED"
    } else if lower.contains("tokenizer") {
        "PII_TOKENIZER_LOAD_FAILED"
    } else if lower.contains("onnx model") {
        "PII_MODEL_LOAD_FAILED"
    } else if lower.contains("failed to remove")
        || lower.contains("cannot remove")
        || lower.contains("installation is in progress")
    {
        "PII_REMOVE_FAILED"
    } else {
        "PII_INFERENCE_FAILED"
    }
}

/// Builds a structured JSON detail payload for `RpcResponse::err_with_detail`.
pub fn error_detail(err: &str) -> serde_json::Value {
    let code = error_code(err);
    let compact: String = err.split_whitespace().collect::<Vec<_>>().join(" ");
    let truncated: String = compact.chars().take(240).collect();
    serde_json::json!({
        "code": code,
        "model": PII_MODEL_ID,
        "detail": truncated,
    })
}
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

pub const PII_MANIFEST_FILE: &str = "manifest.json";
pub const PII_MANIFEST_URL: &str =
    "https://huggingface.co/youshinh/syki-filter/resolve/main/manifest.json";
pub const PII_MANIFEST_SHA256: &str =
    "fd035bf134478296e18dd85c09da7dcdadf15423e20b0e74f87637d27d4b0db1";

pub const ORT_RUNTIME_NUGET_URL: &str =
    "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/1.23.2/microsoft.ml.onnxruntime.1.23.2.nupkg";
pub const ORT_RUNTIME_NUGET_SHA256: &str =
    "25fe172f7fcdf34f2b5b02c8b997f6b88abc282956849d4af4335af23d0c4e4a";

pub const ORT_RUNTIME_URL: &str =
    "https://github.com/microsoft/onnxruntime/releases/download/v1.23.2/onnxruntime-win-x64-1.23.2.zip";
pub const ORT_RUNTIME_SHA256: &str =
    "0b38df9af21834e41e73d602d90db5cb06dbd1ca618948b8f1d66d607ac9f3cd";

const DEFAULT_TAU: f32 = 0.50;
const MIN_TAU: f32 = 0.05;
const MAX_TAU: f32 = 0.95;
const MAX_SEQ_LEN: usize = 512;
const STRIDE: usize = 128;
const NER_WINDOW_BATCH_SIZE: usize = 8;
const B17_PROBE_CTX: &str = "出席者: ";
const B17_BATCH_SIZE: usize = 32;

const ID2LABEL: [&str; 9] = [
    "O", "B-ORG", "I-ORG", "B-PER", "I-PER", "B-LOC", "I-LOC", "B-ID", "I-ID",
];

const PER_HONORIFICS: [&str; 10] = [
    "様",
    "さん",
    "氏",
    "殿",
    "先生",
    "部長",
    "課長",
    "社長",
    "くん",
    "ちゃん",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PiiSpan {
    pub start: usize,
    pub end: usize,
    pub text: String,
    pub label: String,
    pub score: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PiiModelStatus {
    pub available: bool,
    pub installed: bool,
    pub downloading: bool,
    pub onnxruntime_ready: bool,
    pub size_bytes: u64,
    pub model_path: Option<String>,
    pub tokenizer_path: Option<String>,
    pub sha256: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct PiiManifest {
    sha256: Option<String>,
    tau: Option<f32>,
}

struct LoadedPiiEngine {
    session: OrtSession,
    tokenizer: Tokenizer,
    _model_path: PathBuf,
    _tokenizer_path: PathBuf,
    _sha256: String,
    tau: f32,
    #[cfg(test)]
    b17_max_seq_len_override: Option<usize>,
    #[cfg(test)]
    b17_encode_error_override: Option<String>,
}

static ENGINE_STATE: OnceLock<Mutex<Option<LoadedPiiEngine>>> = OnceLock::new();
static ORT_ENV: OnceLock<Mutex<Option<OrtEnvironment>>> = OnceLock::new();
static INSTALL_STATE: InstallState = InstallState::new();
#[cfg(test)]
static VERIFIED_HASH_COMPUTATIONS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);
#[cfg(test)]
static VALIDATED_MANIFEST_COMPUTATIONS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

#[derive(Debug, Clone)]
struct CachedValidatedManifest {
    size: u64,
    modified: std::time::SystemTime,
    expected_manifest_sha256: String,
    validated: ValidatedManifest,
}

fn verified_artifact_cache() -> &'static VerifiedFileCache {
    static CACHE: OnceLock<VerifiedFileCache> = OnceLock::new();
    CACHE.get_or_init(VerifiedFileCache::new)
}

fn validated_manifest_cache() -> &'static Mutex<HashMap<PathBuf, CachedValidatedManifest>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedValidatedManifest>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn clear_verified_artifact_cache() {
    verified_artifact_cache().clear();
    if let Ok(mut cache) = validated_manifest_cache().lock() {
        cache.clear();
    }
}

fn resolve_ort_dll_path(data_dir: &Path) -> Option<PathBuf> {
    if let Ok(env_path) = std::env::var("SYKI_ORT_DLL_PATH") {
        let trimmed = env_path.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_absolute() && p.is_file() {
                return Some(fs::canonicalize(&p).unwrap_or(p));
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let candidate = dir.join("onnxruntime.dll");
            if candidate.is_file() {
                return Some(fs::canonicalize(&candidate).unwrap_or(candidate));
            }
        }
    }
    let data_candidate = data_dir.join("pii").join("onnxruntime.dll");
    if data_candidate.is_file() {
        return Some(fs::canonicalize(&data_candidate).unwrap_or(data_candidate));
    }
    None
}

fn ensure_ort_env(data_dir: &Path) -> Result<OrtEnvironment, String> {
    let lock = ORT_ENV.get_or_init(|| Mutex::new(None));
    let mut guard = lock
        .lock()
        .map_err(|_| "ONNX Runtime environment mutex poisoned".to_string())?;
    if let Some(ref env) = *guard {
        return Ok(env.clone());
    }

    let dll_path = resolve_ort_dll_path(data_dir).ok_or_else(|| {
        "onnxruntime.dll not found in trusted directories (<data_dir>/pii, <exe_dir>, or absolute SYKI_ORT_DLL_PATH)"
            .to_string()
    })?;

    let env = OrtEnvironment::from_dll(&dll_path)?;
    *guard = Some(env.clone());
    Ok(env)
}

fn validate_manifest_tau(tau: f32) -> Result<f32, String> {
    if !tau.is_finite() || !(MIN_TAU..=MAX_TAU).contains(&tau) {
        return Err(format!(
            "Invalid PII manifest tau={tau}: must be finite and within {MIN_TAU}..={MAX_TAU} (Fail-Closed)"
        ));
    }
    Ok(tau)
}

struct ResolvedModelPaths {
    model_path: PathBuf,
    tokenizer_path: PathBuf,
    manifest_path: Option<PathBuf>,
    is_dev_fallback: bool,
}

fn resolve_model_paths(data_dir: &Path) -> Option<ResolvedModelPaths> {
    let prod_dir = data_dir.join("pii");
    let prod_model = prod_dir.join(PII_MODEL_FILE);
    let prod_tok = prod_dir.join(PII_TOKENIZER_FILE);
    if prod_model.is_file() && prod_tok.is_file() {
        let manifest = prod_dir.join(PII_MANIFEST_FILE);
        return Some(ResolvedModelPaths {
            model_path: prod_model,
            tokenizer_path: prod_tok,
            manifest_path: manifest.is_file().then_some(manifest),
            is_dev_fallback: false,
        });
    }

    #[cfg(debug_assertions)]
    {
        // Dev workspace fallback (bilingual v1.1 preferred, stage2 fallback; debug builds only)
        for (m, t) in [
            (
                "tools/pii/artifacts/bilingual_modernbert/onnx/model_int8_full.onnx",
                "tools/pii/artifacts/bilingual_modernbert/best/tokenizer.json",
            ),
            (
                "tools/pii/artifacts/stage2_modernbert/onnx/model_int8_full.onnx",
                "tools/pii/artifacts/stage2_modernbert/best/tokenizer.json",
            ),
        ] {
            let dev_model = PathBuf::from(m);
            let dev_tok = PathBuf::from(t);
            if dev_model.is_file() && dev_tok.is_file() {
                return Some(ResolvedModelPaths {
                    model_path: dev_model,
                    tokenizer_path: dev_tok,
                    manifest_path: None,
                    is_dev_fallback: true,
                });
            }
        }
    }

    None
}

fn map_pii_verify_error(path: &Path, err: FileVerifyError) -> String {
    match err {
        FileVerifyError::Stat(e) | FileVerifyError::Open(e) | FileVerifyError::Read(e) => {
            format!("Failed to read {}: {e}", path.display())
        }
        FileVerifyError::Mismatch { .. } => "PII model SHA-256 mismatch (Fail-Closed)".to_string(),
    }
}

fn sha256_file(path: &Path) -> Result<String, String> {
    verified_download::sha256_file(path).map_err(|e| map_pii_verify_error(path, e))
}

#[derive(Debug, Clone)]
struct ValidatedManifest {
    model_sha256: String,
    tau: f32,
}

fn evict_validated_manifest(path: &Path) {
    if let Ok(mut cache) = validated_manifest_cache().lock() {
        cache.remove(path);
    }
}

fn validate_manifest(
    manifest_path: Option<&Path>,
    expected_manifest_sha256: &str,
) -> Result<ValidatedManifest, String> {
    let mpath = manifest_path.ok_or_else(|| {
        "Invalid PII manifest: manifest.json missing in trusted directory (Fail-Closed)".to_string()
    })?;
    let meta = fs::metadata(mpath).map_err(|e| {
        evict_validated_manifest(mpath);
        format!("Failed to read manifest {}: {e}", mpath.display())
    })?;
    let cache_key = meta.modified().ok().map(|modified| (meta.len(), modified));

    if let Some((size, modified)) = cache_key {
        if let Ok(cache) = validated_manifest_cache().lock() {
            if let Some(entry) = cache.get(mpath) {
                if entry.size == size
                    && entry.modified == modified
                    && entry
                        .expected_manifest_sha256
                        .eq_ignore_ascii_case(expected_manifest_sha256)
                {
                    return Ok(entry.validated.clone());
                }
            }
        }
    }

    #[cfg(test)]
    VALIDATED_MANIFEST_COMPUTATIONS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);

    let manifest_bytes = fs::read(mpath).map_err(|e| {
        evict_validated_manifest(mpath);
        format!("Failed to read manifest {}: {e}", mpath.display())
    })?;
    let actual_manifest_sha = format!("{:x}", Sha256::digest(&manifest_bytes));
    if !expected_manifest_sha256.eq_ignore_ascii_case(&actual_manifest_sha) {
        evict_validated_manifest(mpath);
        return Err("PII model SHA-256 mismatch (Fail-Closed)".to_string());
    }

    let manifest: PiiManifest = serde_json::from_slice(&manifest_bytes).map_err(|e| {
        evict_validated_manifest(mpath);
        format!("Invalid PII manifest: {e}")
    })?;
    let model_sha256 = manifest
        .sha256
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            evict_validated_manifest(mpath);
            "Invalid PII manifest: missing sha256 field (Fail-Closed)".to_string()
        })?;

    let tau = match manifest.tau {
        Some(t) => match validate_manifest_tau(t) {
            Ok(v) => v,
            Err(err) => {
                evict_validated_manifest(mpath);
                return Err(err);
            }
        },
        None => DEFAULT_TAU,
    };
    let validated = ValidatedManifest { model_sha256, tau };
    if let Some((size, modified)) = cache_key {
        if let Ok(mut cache) = validated_manifest_cache().lock() {
            cache.insert(
                mpath.to_path_buf(),
                CachedValidatedManifest {
                    size,
                    modified,
                    expected_manifest_sha256: actual_manifest_sha,
                    validated: validated.clone(),
                },
            );
        }
    }
    Ok(validated)
}

fn verify_artifact_sha256_cached(
    path: &Path,
    expected_sha256: &str,
    return_bytes: bool,
) -> Result<(String, Option<Vec<u8>>), String> {
    verified_artifact_cache()
        .verify_file_sha256(path, expected_sha256, return_bytes, || {
            #[cfg(test)]
            VERIFIED_HASH_COMPUTATIONS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        })
        .map_err(|e| map_pii_verify_error(path, e))
}

fn verify_file_sha256_cached(path: &Path, expected_sha256: &str) -> Result<String, String> {
    let (sha, _) = verify_artifact_sha256_cached(path, expected_sha256, false)?;
    Ok(sha)
}

fn verify_tokenizer_sha256_cached(
    path: &Path,
    expected_sha256: &str,
) -> Result<(String, Option<Vec<u8>>), String> {
    verify_artifact_sha256_cached(path, expected_sha256, true)
}

fn verify_installed_artifacts_with_tokenizer_bytes(
    model_path: &Path,
    tokenizer_path: &Path,
    manifest_path: Option<&Path>,
    expected_model_sha256: &str,
    expected_tokenizer_sha256: &str,
    expected_manifest_sha256: &str,
) -> Result<(String, f32, Option<Vec<u8>>), String> {
    let actual_model_sha = verify_file_sha256_cached(model_path, expected_model_sha256)?;
    let (_actual_tokenizer_sha, tokenizer_bytes) =
        verify_tokenizer_sha256_cached(tokenizer_path, expected_tokenizer_sha256)?;

    let validated = validate_manifest(manifest_path, expected_manifest_sha256)?;
    if !validated
        .model_sha256
        .eq_ignore_ascii_case(&actual_model_sha)
    {
        return Err("PII model SHA-256 mismatch (Fail-Closed)".to_string());
    }

    Ok((actual_model_sha, validated.tau, tokenizer_bytes))
}

#[cfg(test)]
fn verify_installed_artifacts(
    model_path: &Path,
    tokenizer_path: &Path,
    manifest_path: Option<&Path>,
    expected_model_sha256: &str,
    expected_tokenizer_sha256: &str,
    expected_manifest_sha256: &str,
) -> Result<(String, f32), String> {
    let (sha, tau, _) = verify_installed_artifacts_with_tokenizer_bytes(
        model_path,
        tokenizer_path,
        manifest_path,
        expected_model_sha256,
        expected_tokenizer_sha256,
        expected_manifest_sha256,
    )?;
    Ok((sha, tau))
}

fn load_engine(data_dir: &Path) -> Result<LoadedPiiEngine, String> {
    let resolved = resolve_model_paths(data_dir)
        .ok_or_else(|| "Layer 2 PII model not installed".to_string())?;

    let (actual_sha, tau, tokenizer_bytes) = if resolved.is_dev_fallback {
        (sha256_file(&resolved.model_path)?, DEFAULT_TAU, None)
    } else {
        verify_installed_artifacts_with_tokenizer_bytes(
            &resolved.model_path,
            &resolved.tokenizer_path,
            resolved.manifest_path.as_deref(),
            PII_MODEL_SHA256,
            PII_TOKENIZER_SHA256,
            PII_MANIFEST_SHA256,
        )?
    };

    let mut tokenizer = match tokenizer_bytes {
        Some(bytes) => {
            let raw = String::from_utf8(bytes)
                .map_err(|e| format!("Failed to load tokenizer: invalid UTF-8: {e}"))?;
            <Tokenizer as std::str::FromStr>::from_str(&raw)
                .map_err(|e| format!("Failed to load tokenizer: {e}"))?
        }
        None => Tokenizer::from_file(&resolved.tokenizer_path)
            .map_err(|e| format!("Failed to load tokenizer: {e}"))?,
    };
    // B25: Disable tokenizer-level truncation (e.g. max_length=512) so full text enters sliding window.
    let _ = tokenizer.with_truncation(None);

    let env = ensure_ort_env(data_dir)?;

    let threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(1, 8))
        .unwrap_or(4);

    let session = OrtSession::from_file(&env, &resolved.model_path, threads)?;

    Ok(LoadedPiiEngine {
        session,
        tokenizer,
        _model_path: resolved.model_path,
        _tokenizer_path: resolved.tokenizer_path,
        _sha256: actual_sha,
        tau,
        #[cfg(test)]
        b17_max_seq_len_override: None,
        #[cfg(test)]
        b17_encode_error_override: None,
    })
}

fn is_ort_dll_available(data_dir: &Path) -> bool {
    resolve_ort_dll_path(data_dir).is_some()
}

fn get_status_with_expected_manifest_sha(
    data_dir: &Path,
    expected_manifest_sha256: &str,
) -> PiiModelStatus {
    let prod_dir = data_dir.join("pii");
    let prod_installed = prod_dir.join(PII_MODEL_FILE).is_file()
        && prod_dir.join(PII_TOKENIZER_FILE).is_file()
        && prod_dir.join(PII_MANIFEST_FILE).is_file();
    let downloading = INSTALL_STATE.is_in_progress();
    let ort_ready = is_ort_dll_available(data_dir);

    match resolve_model_paths(data_dir) {
        Some(resolved) => {
            if !resolved.is_dev_fallback {
                if let Err(err) =
                    validate_manifest(resolved.manifest_path.as_deref(), expected_manifest_sha256)
                {
                    return PiiModelStatus {
                        available: false,
                        installed: false,
                        downloading,
                        onnxruntime_ready: ort_ready,
                        size_bytes: 0,
                        model_path: None,
                        tokenizer_path: None,
                        sha256: None,
                        error: Some(err),
                    };
                }
            }
            let size_bytes = fs::metadata(&resolved.model_path)
                .map(|md| md.len())
                .unwrap_or(0);
            PiiModelStatus {
                available: true,
                installed: prod_installed,
                downloading,
                onnxruntime_ready: ort_ready,
                size_bytes,
                model_path: Some(resolved.model_path.to_string_lossy().into_owned()),
                tokenizer_path: Some(resolved.tokenizer_path.to_string_lossy().into_owned()),
                sha256: None,
                error: None,
            }
        }
        None => PiiModelStatus {
            available: false,
            installed: false,
            downloading,
            onnxruntime_ready: ort_ready,
            size_bytes: 0,
            model_path: None,
            tokenizer_path: None,
            sha256: None,
            error: Some("Layer 2 PII model not installed".to_string()),
        },
    }
}

pub fn get_status(data_dir: &Path) -> PiiModelStatus {
    get_status_with_expected_manifest_sha(data_dir, PII_MANIFEST_SHA256)
}

pub fn cancel_install() -> bool {
    INSTALL_STATE.cancel_if_running()
}

/// Drops the cached ONNX session, tokenizer, and ONNX Runtime environment if
/// initialized and not actively in use.
///
/// Uses `try_lock()` on `ENGINE_STATE` (and then `ORT_ENV` while holding
/// `ENGINE_STATE` when initialized) so an in-flight PII inference is never
/// interrupted or blocked; on the next PII request both transparently reload
/// on demand.
pub fn evict_engine_state() -> bool {
    let mut evicted = false;
    let engine_guard = if let Some(mutex) = ENGINE_STATE.get() {
        match mutex.try_lock() {
            Ok(mut guard) => {
                evicted |= guard.take().is_some();
                Some(guard)
            }
            Err(_) => return false,
        }
    } else {
        None
    };

    if let Some(env_mutex) = ORT_ENV.get() {
        if let Ok(mut env_guard) = env_mutex.try_lock() {
            evicted |= env_guard.take().is_some();
        }
    }

    drop(engine_guard);
    evicted
}

pub fn remove_pii_filter(data_dir: &Path) -> Result<(), String> {
    if INSTALL_STATE.is_in_progress() {
        return Err(
            "Cannot remove PII filter while installation is in progress; cancel the download first"
                .to_string(),
        );
    }
    if let Some(mutex) = ENGINE_STATE.get() {
        if let Ok(mut guard) = mutex.lock() {
            *guard = None;
        }
    }
    clear_verified_artifact_cache();
    let dir = data_dir.join("pii");
    for fname in [PII_MODEL_FILE, PII_TOKENIZER_FILE, PII_MANIFEST_FILE] {
        let p = dir.join(fname);
        if p.is_file() {
            fs::remove_file(&p).map_err(|e| format!("Failed to remove {}: {e}", p.display()))?;
        }
    }
    Ok(())
}

pub fn install_pii_filter_async(
    req_id: String,
    data_dir: PathBuf,
    sender: Option<crate::rpc_dispatch::EventSender>,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
) {
    let dir = data_dir.join("pii");
    model_installer::spawn_install_with_guard(
        &INSTALL_STATE,
        "pii:install",
        "Already installing syki-filter",
        req_id,
        sender,
        dir,
        task_guard,
        move |ctx| {
            let dir = ctx.dir();

            if !is_ort_dll_available(&data_dir) {
                ctx.emit("runtime", "progress", 0, PII_MODEL_SIZE, "onnxruntime.dll");
                let runtime_sources: [(&str, &str, [&str; 2]); 2] = [
                    (
                        ORT_RUNTIME_NUGET_URL,
                        ORT_RUNTIME_NUGET_SHA256,
                        [
                            "runtimes/win-x64/native/onnxruntime.dll",
                            "runtimes/win-x64/native/onnxruntime_providers_shared.dll",
                        ],
                    ),
                    (
                        ORT_RUNTIME_URL,
                        ORT_RUNTIME_SHA256,
                        ["onnxruntime.dll", "onnxruntime_providers_shared.dll"],
                    ),
                ];
                let mut runtime_ok = false;
                let mut last_err = String::new();
                for (url, expected_sha256, patterns) in runtime_sources {
                    match ctx.download_verified_zip(
                        &VerifiedZipStep {
                            url,
                            expected_sha256,
                            expected_size: 123_371_574,
                            user_agent: "syki-filter-installer/1.0",
                            patterns: &patterns,
                        },
                        |done, total| {
                            let tot = if total > 0 { total } else { 123_371_574 };
                            ctx.emit("runtime", "progress", done, tot, "onnxruntime.dll");
                        },
                    ) {
                        Ok(()) => {
                            runtime_ok = true;
                            break;
                        }
                        Err(StepError::Canceled) => {
                            ctx.emit("runtime", "canceled", 0, PII_MODEL_SIZE, "");
                            return;
                        }
                        Err(StepError::Failed(e)) => {
                            last_err = e;
                        }
                    }
                }
                if !runtime_ok {
                    ctx.emit("runtime", "error", 0, PII_MODEL_SIZE, &last_err);
                    return;
                }
            }

            for (fname, url, expected_sha256) in [
                (PII_MANIFEST_FILE, PII_MANIFEST_URL, PII_MANIFEST_SHA256),
                (PII_TOKENIZER_FILE, PII_TOKENIZER_URL, PII_TOKENIZER_SHA256),
            ] {
                let tmp = dir.join(format!(".{fname}.tmp"));
                let dest = dir.join(fname);
                if !ctx.run_verified_file_step(
                    &VerifiedFileStep {
                        stage: "metadata",
                        done: 0,
                        total: PII_MODEL_SIZE,
                        label: fname,
                        url,
                        expected_sha256,
                        expected_size: 0,
                        user_agent: "syki-filter-installer/1.0",
                        tmp_path: &tmp,
                        dest_path: &dest,
                    },
                    |_, _| {},
                ) {
                    return;
                }
            }

            let model_tmp = dir.join(".syki-filter.onnx.tmp");
            let dest = dir.join(PII_MODEL_FILE);
            if !ctx.run_verified_file_step(
                &VerifiedFileStep {
                    stage: "model",
                    done: 0,
                    total: PII_MODEL_SIZE,
                    label: PII_MODEL_FILE,
                    url: PII_MODEL_URL,
                    expected_sha256: PII_MODEL_SHA256,
                    expected_size: PII_MODEL_SIZE,
                    user_agent: "syki-filter-installer/1.0",
                    tmp_path: &model_tmp,
                    dest_path: &dest,
                },
                |done, total| {
                    let tot = if total > 0 { total } else { PII_MODEL_SIZE };
                    ctx.emit("model", "progress", done, tot, PII_MODEL_FILE);
                },
            ) {
                return;
            }

            if let Some(mutex) = ENGINE_STATE.get() {
                if let Ok(mut guard) = mutex.lock() {
                    *guard = None;
                }
            }
            clear_verified_artifact_cache();
            ctx.emit("done", "done", PII_MODEL_SIZE, PII_MODEL_SIZE, "");
        },
    );
}

fn softmax_slice(logits: &LabelScores) -> LabelScores {
    let max_v = logits.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let mut exps = [0.0f32; ID2LABEL.len()];
    let mut sum = 0.0f32;
    for (dst, &v) in exps.iter_mut().zip(logits.iter()) {
        let e = (v - max_v).exp();
        *dst = e;
        sum += e;
    }
    if sum > 0.0 {
        for v in &mut exps {
            *v /= sum;
        }
    }
    exps
}

fn promote_i_tag_to_b(tag: &'static str) -> &'static str {
    match tag {
        "I-ORG" => "B-ORG",
        "I-PER" => "B-PER",
        "I-LOC" => "B-LOC",
        "I-ID" => "B-ID",
        _ => tag,
    }
}

fn repair_bio_tag_refs(tags: &[&'static str]) -> Vec<&'static str> {
    let mut repaired = Vec::with_capacity(tags.len());
    let mut prev_label: Option<&str> = None;
    for &tag in tags {
        if tag == "O" {
            repaired.push("O");
            prev_label = None;
            continue;
        }
        if let Some((prefix, label)) = tag.split_once('-') {
            if prefix == "I" && prev_label != Some(label) {
                repaired.push(promote_i_tag_to_b(tag));
            } else {
                repaired.push(tag);
            }
            prev_label = Some(label);
        } else {
            repaired.push("O");
            prev_label = None;
        }
    }
    repaired
}

pub fn trim_span_edges_and_honorifics(
    text: &str,
    mut byte_start: usize,
    mut byte_end: usize,
    label: &str,
) -> (usize, usize) {
    if byte_end <= byte_start || byte_end > text.len() {
        return (byte_start, byte_end);
    }
    if let Some(sub) = text.get(byte_start..byte_end) {
        let is_trim_ws = |c: char| matches!(c, ' ' | '\t' | '\r' | '\n' | '\u{3000}');
        let ltrimmed = sub.trim_start_matches(is_trim_ws);
        byte_start += sub.len() - ltrimmed.len();
        let rtrimmed = ltrimmed.trim_end_matches(is_trim_ws);
        byte_end = byte_start + rtrimmed.len();
    }
    if label == "PER" && byte_end > byte_start {
        if let Some(mut sub) = text.get(byte_start..byte_end) {
            loop {
                let mut trimmed = false;
                for h in PER_HONORIFICS {
                    if sub.ends_with(h) && sub.len() > h.len() {
                        byte_end -= h.len();
                        sub = &sub[..sub.len() - h.len()];
                        trimmed = true;
                        break;
                    }
                }
                if !trimmed {
                    break;
                }
            }
        }
    }
    (byte_start, byte_end)
}

type ByteSpan = (usize, usize, String, f32);
type LabelScores = [f32; ID2LABEL.len()];
type WindowLogits = Vec<LabelScores>;

#[derive(Debug, Clone, PartialEq, Eq)]
struct B17CandidateGroup<'a> {
    text: &'a str,
    offsets: Vec<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PaddedBatch {
    batch_size: usize,
    max_len: usize,
    input_ids: Vec<i64>,
    attention_mask: Vec<i64>,
    seq_lens: Vec<usize>,
}

fn resolve_pad_token_id(tokenizer: &Tokenizer) -> u32 {
    tokenizer
        .get_padding()
        .map(|p| p.pad_id)
        .or_else(|| tokenizer.token_to_id("[PAD]"))
        .or_else(|| tokenizer.token_to_id("<pad>"))
        .unwrap_or(0)
}

fn build_padded_batch(items: &[(&[u32], &[u32])], pad_token_id: u32) -> PaddedBatch {
    let batch_size = items.len();
    let seq_lens: Vec<usize> = items
        .iter()
        .map(|(ids, mask)| ids.len().min(mask.len()))
        .collect();
    let max_len = seq_lens.iter().copied().max().unwrap_or(0);
    let total = batch_size * max_len;
    let mut input_ids = vec![pad_token_id as i64; total];
    let mut attention_mask = vec![0i64; total];

    for (b, ((ids, mask), &seq_len)) in items.iter().zip(seq_lens.iter()).enumerate() {
        let row_base = b * max_len;
        for t in 0..seq_len {
            input_ids[row_base + t] = ids[t] as i64;
            attention_mask[row_base + t] = mask[t] as i64;
        }
    }

    PaddedBatch {
        batch_size,
        max_len,
        input_ids,
        attention_mask,
        seq_lens,
    }
}

fn extract_window_logits_rows(
    shape: &[i64],
    data: &[f32],
    seq_len: usize,
) -> Result<WindowLogits, String> {
    let num_labels = ID2LABEL.len();
    if shape.len() != 3
        || shape[0] != 1
        || shape[1] != seq_len as i64
        || shape[2] != num_labels as i64
        || data.len() < seq_len * num_labels
    {
        return Err(format!("Unexpected logits shape: {:?}", shape));
    }
    let mut rows = Vec::with_capacity(seq_len);
    for t in 0..seq_len {
        let base = t * num_labels;
        let mut row = [0.0f32; ID2LABEL.len()];
        row.copy_from_slice(&data[base..base + num_labels]);
        rows.push(row);
    }
    Ok(rows)
}

fn run_window_logits(
    session: &mut OrtSession,
    ids: &[u32],
    mask: &[u32],
) -> Result<WindowLogits, String> {
    let seq_len = ids.len();
    let ids_i64: Vec<i64> = ids.iter().map(|&x| x as i64).collect();
    let mask_i64: Vec<i64> = mask.iter().map(|&x| x as i64).collect();

    let (shape, data) = session.run_logits(1, seq_len, &ids_i64, &mask_i64)?;
    extract_window_logits_rows(&shape, &data, seq_len)
}

fn extract_batched_logits_rows(
    shape: &[i64],
    data: &[f32],
    batch_size: usize,
    max_len: usize,
    seq_lens: &[usize],
) -> Result<Vec<WindowLogits>, String> {
    let num_labels = ID2LABEL.len();
    if shape.len() != 3
        || shape[0] != batch_size as i64
        || shape[1] != max_len as i64
        || shape[2] != num_labels as i64
        || data.len() < batch_size * max_len * num_labels
    {
        return Err(format!(
            "Unexpected batched logits shape: {:?} (expected [{}, {}, {}])",
            shape, batch_size, max_len, num_labels
        ));
    }

    let mut out = Vec::with_capacity(batch_size);
    for (b, &seq_len) in seq_lens.iter().enumerate() {
        let mut rows = Vec::with_capacity(seq_len);
        let batch_base = b * max_len * num_labels;
        for t in 0..seq_len {
            let base = batch_base + t * num_labels;
            let mut row = [0.0f32; ID2LABEL.len()];
            row.copy_from_slice(&data[base..base + num_labels]);
            rows.push(row);
        }
        out.push(rows);
    }
    Ok(out)
}

fn run_batched_window_logits(
    session: &mut OrtSession,
    items: &[(&[u32], &[u32])],
    pad_token_id: u32,
) -> Result<Vec<WindowLogits>, String> {
    if items.is_empty() {
        return Ok(Vec::new());
    }

    let batch = build_padded_batch(items, pad_token_id);
    if batch.max_len == 0 {
        return Ok(vec![Vec::new(); batch.batch_size]);
    }

    let (shape, data) = session
        .run_logits(
            batch.batch_size,
            batch.max_len,
            &batch.input_ids,
            &batch.attention_mask,
        )
        .map_err(|e| e.replace("ORT inference failed:", "ORT batched inference failed:"))?;

    extract_batched_logits_rows(
        &shape,
        &data,
        batch.batch_size,
        batch.max_len,
        &batch.seq_lens,
    )
}

fn merge_sorted_intervals(spans: &[ByteSpan]) -> Vec<(usize, usize)> {
    let mut intervals: Vec<(usize, usize)> = spans
        .iter()
        .filter_map(|&(rs, re, _, _)| (re > rs).then_some((rs, re)))
        .collect();
    if intervals.is_empty() {
        return intervals;
    }
    intervals.sort_unstable();
    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(intervals.len());
    for (s, e) in intervals {
        if let Some(last) = merged.last_mut() {
            if s <= last.1 {
                last.1 = last.1.max(e);
                continue;
            }
        }
        merged.push((s, e));
    }
    merged
}

fn intervals_overlap(merged: &[(usize, usize)], start: usize, end: usize) -> bool {
    if end <= start || merged.is_empty() {
        return false;
    }
    let idx = merged.partition_point(|&(_, re)| re <= start);
    merged.get(idx).is_some_and(|&(rs, _)| rs < end)
}

fn build_disjoint_span_index(spans: &[ByteSpan]) -> BTreeMap<usize, usize> {
    merge_sorted_intervals(spans).into_iter().collect()
}

fn collect_b17_candidates<'a>(
    norm_text: &'a str,
    existing_spans: &[ByteSpan],
) -> Vec<B17CandidateGroup<'a>> {
    let merged_existing = merge_sorted_intervals(existing_spans);
    let mut groups: Vec<B17CandidateGroup<'a>> = Vec::new();
    let mut index_by_text: HashMap<&'a str, usize> = HashMap::new();
    let mut line_off = 0usize;

    for raw_line in norm_text.split_inclusive('\n') {
        let line = raw_line.trim_end_matches(['\r', '\n']);
        if line.matches(['、', ',', '，']).count() >= 4 && line.chars().count() <= 2000 {
            let mut seg_start = 0usize;
            let mut segments: Vec<(usize, &str)> = Vec::new();
            for (idx, ch) in line.char_indices() {
                if ch == '、' || ch == ',' || ch == '，' {
                    segments.push((seg_start, &line[seg_start..idx]));
                    seg_start = idx + ch.len_utf8();
                }
            }
            if seg_start <= line.len() {
                segments.push((seg_start, &line[seg_start..]));
            }
            for (rel_s, raw_seg) in segments {
                let (prefix_skip, body_seg) = if rel_s == 0 {
                    if let Some(colon) = raw_seg.find([':', '：']) {
                        let after = colon + raw_seg[colon..].chars().next().unwrap().len_utf8();
                        (after, &raw_seg[after..])
                    } else {
                        (0, raw_seg)
                    }
                } else {
                    (0, raw_seg)
                };
                let ltrim = body_seg.trim_start();
                let lead = body_seg.len() - ltrim.len();
                let rtrim = ltrim.trim_end_matches(|c: char| {
                    c.is_whitespace() || c == '。' || c == '.' || c == '；' || c == ';'
                });
                let char_count = rtrim.chars().count();
                if !(2..=40).contains(&char_count) {
                    continue;
                }
                if !rtrim.chars().any(char::is_alphabetic) {
                    continue;
                }
                let abs_s = line_off + rel_s + prefix_skip + lead;
                let abs_e = abs_s + rtrim.len();
                if intervals_overlap(&merged_existing, abs_s, abs_e) {
                    continue;
                }
                if let Some(&group_idx) = index_by_text.get(rtrim) {
                    groups[group_idx].offsets.push(abs_s);
                } else {
                    let group_idx = groups.len();
                    index_by_text.insert(rtrim, group_idx);
                    groups.push(B17CandidateGroup {
                        text: rtrim,
                        offsets: vec![abs_s],
                    });
                }
            }
        }
        line_off += raw_line.len();
    }

    groups
}

fn replay_b17_spans_indexed(
    norm_text: &str,
    seg_len: usize,
    offsets: &[usize],
    probe_spans: &[ByteSpan],
    raw_byte_spans: &mut Vec<ByteSpan>,
    active_spans: &mut BTreeMap<usize, usize>,
) {
    let ctx_len = B17_PROBE_CTX.len();
    for (ss, se, lbl, sc) in probe_spans {
        if *ss >= ctx_len && *se <= ctx_len + seg_len && (lbl == "PER" || lbl == "ORG") {
            let rel_s = *ss - ctx_len;
            let rel_e = *se - ctx_len;
            if rel_e <= rel_s {
                continue;
            }
            for &abs_s in offsets {
                let ms = abs_s + rel_s;
                let me = abs_s + rel_e;
                if me > ms
                    && norm_text.is_char_boundary(ms)
                    && norm_text.is_char_boundary(me)
                    && !active_spans
                        .range(..me)
                        .next_back()
                        .is_some_and(|(_, &re)| ms < re)
                {
                    active_spans.insert(ms, me);
                    raw_byte_spans.push((ms, me, lbl.clone(), *sc));
                }
            }
        }
    }
}

#[cfg(test)]
fn replay_b17_spans(
    norm_text: &str,
    seg_len: usize,
    offsets: &[usize],
    probe_spans: &[ByteSpan],
    raw_byte_spans: &mut Vec<ByteSpan>,
) {
    let mut active_spans = build_disjoint_span_index(raw_byte_spans);
    replay_b17_spans_indexed(
        norm_text,
        seg_len,
        offsets,
        probe_spans,
        raw_byte_spans,
        &mut active_spans,
    );
}

fn encode_b17_probe(
    engine: &LoadedPiiEngine,
    probe_text: &str,
) -> Result<crate::pii_tokenizer::Encoding, String> {
    #[cfg(test)]
    if let Some(ref forced_err) = engine.b17_encode_error_override {
        return Err(forced_err.clone());
    }
    engine.tokenizer.encode(probe_text, true)
}

fn run_b17_enumeration_fallback(
    engine: &mut LoadedPiiEngine,
    norm_text: &str,
    raw_byte_spans: &mut Vec<ByteSpan>,
) -> Result<(), String> {
    let candidates = collect_b17_candidates(norm_text, raw_byte_spans);
    if candidates.is_empty() {
        return Ok(());
    }

    let mut active_spans = build_disjoint_span_index(raw_byte_spans);

    struct EncodedProbe<'a> {
        probe_text: String,
        seg_len: usize,
        doc_offsets: &'a [usize],
        ids: Vec<u32>,
        mask: Vec<u32>,
        token_offsets: Vec<(usize, usize)>,
    }

    #[cfg(test)]
    let max_seq_len = engine.b17_max_seq_len_override.unwrap_or(MAX_SEQ_LEN);
    #[cfg(not(test))]
    let max_seq_len = MAX_SEQ_LEN;

    let mut batchable: Vec<EncodedProbe<'_>> = Vec::with_capacity(candidates.len());

    for group in &candidates {
        let probe_text = format!("{B17_PROBE_CTX}{}", group.text);
        let enc = encode_b17_probe(engine, probe_text.as_str())
            .map_err(|e| format!("B17 tokenizer encode failed: {e}"))?;
        let ids = enc.get_ids();
        if ids.is_empty() {
            continue;
        }
        if ids.len() > max_seq_len {
            let sub_spans = run_ner_on_text(engine, &probe_text)?;
            replay_b17_spans_indexed(
                norm_text,
                group.text.len(),
                &group.offsets,
                &sub_spans,
                raw_byte_spans,
                &mut active_spans,
            );
            continue;
        }
        batchable.push(EncodedProbe {
            probe_text,
            seg_len: group.text.len(),
            doc_offsets: &group.offsets,
            ids: ids.to_vec(),
            mask: enc.get_attention_mask().to_vec(),
            token_offsets: enc.get_offsets().to_vec(),
        });
    }

    if batchable.is_empty() {
        return Ok(());
    }

    batchable.sort_by_key(|p| p.ids.len());
    let pad_token_id = resolve_pad_token_id(&engine.tokenizer);

    for chunk in batchable.chunks(B17_BATCH_SIZE) {
        let items: Vec<(&[u32], &[u32])> = chunk
            .iter()
            .map(|p| (p.ids.as_slice(), p.mask.as_slice()))
            .collect();
        let batch_logits = run_batched_window_logits(&mut engine.session, &items, pad_token_id)?;
        if batch_logits.len() != chunk.len() {
            return Err(format!(
                "Unexpected B17 batched logits count: got {}, expected {}",
                batch_logits.len(),
                chunk.len()
            ));
        }
        for (probe, item_logits) in chunk.iter().zip(batch_logits.iter()) {
            let mut token_probs: Vec<(usize, usize, LabelScores)> =
                Vec::with_capacity(probe.token_offsets.len());
            for (i, &(s, e)) in probe.token_offsets.iter().enumerate() {
                if e > s && i < item_logits.len() {
                    token_probs.push((s, e, softmax_slice(&item_logits[i])));
                }
            }
            let sub_spans =
                decode_token_probs_to_spans(&probe.probe_text, &token_probs, engine.tau);
            replay_b17_spans_indexed(
                norm_text,
                probe.seg_len,
                probe.doc_offsets,
                &sub_spans,
                raw_byte_spans,
                &mut active_spans,
            );
        }
    }

    Ok(())
}

fn map_orig_byte_spans_to_pii_spans(
    text: &str,
    capacity: usize,
    spans: impl IntoIterator<Item = ByteSpan>,
) -> Result<Vec<PiiSpan>, String> {
    let mut out = Vec::with_capacity(capacity);
    let mut cursor_byte = 0usize;
    let mut cursor_u16 = 0usize;

    for (orig_start, orig_end, label, score) in spans {
        if !text.is_char_boundary(orig_start) {
            return Err(format!("Invalid UTF-8 boundary at start={}", orig_start));
        }
        if !text.is_char_boundary(orig_end) {
            return Err(format!("Invalid UTF-8 boundary at end={}", orig_end));
        }
        // Advance cursor only to orig_start (never past orig_end) so overlapping/nested spans stay accurate.
        if orig_start >= cursor_byte {
            cursor_u16 += text[cursor_byte..orig_start]
                .chars()
                .map(char::len_utf16)
                .sum::<usize>();
        } else {
            cursor_u16 = text[..orig_start].chars().map(char::len_utf16).sum();
        }
        cursor_byte = orig_start;

        let span_slice = text
            .get(orig_start..orig_end)
            .ok_or_else(|| format!("Invalid UTF-8 slice {}..{}", orig_start, orig_end))?;
        let u16_start = cursor_u16;
        let u16_end = u16_start + span_slice.chars().map(char::len_utf16).sum::<usize>();
        out.push(PiiSpan {
            start: u16_start,
            end: u16_end,
            text: span_slice.to_string(),
            label,
            score,
        });
    }

    Ok(out)
}

fn map_normalized_spans_to_pii_spans(
    text: &str,
    norm: &NormalizedTextLite,
    mut raw_byte_spans: Vec<ByteSpan>,
) -> Result<Vec<PiiSpan>, String> {
    if raw_byte_spans.is_empty() {
        return Ok(Vec::new());
    }

    raw_byte_spans.sort_by_key(|(s, e, _, _)| (*s, *e));
    let cap = raw_byte_spans.len();
    map_orig_byte_spans_to_pii_spans(
        text,
        cap,
        raw_byte_spans
            .into_iter()
            .filter_map(|(ns, ne, label, score)| {
                norm.map_range(ns, ne)
                    .map(|(orig_start, orig_end)| (orig_start, orig_end, label, score))
            }),
    )
}

pub fn extract_pii_spans(data_dir: &Path, text: &str) -> Result<Vec<PiiSpan>, String> {
    if text.is_empty() {
        return Ok(Vec::new());
    }

    // B4: Normalize CRLF/CR -> LF and trailing whitespace before locking ENGINE_STATE.
    let norm = NormalizedTextLite::new(text);
    if norm.text.is_empty() {
        return Ok(Vec::new());
    }

    let raw_byte_spans = {
        let mutex = ENGINE_STATE.get_or_init(|| Mutex::new(None));
        let mut guard = mutex
            .lock()
            .map_err(|_| "PII engine mutex poisoned".to_string())?;
        if guard.is_none() {
            *guard = Some(load_engine(data_dir)?);
        }
        let engine = guard.as_mut().expect("engine initialized");

        let mut spans = run_ner_on_text(engine, &norm.text)?;
        // B17: Enumeration fallback for lines with >=4 list separators (、 / , / ，)
        run_b17_enumeration_fallback(engine, &norm.text, &mut spans)?;
        spans
    };

    map_normalized_spans_to_pii_spans(text, &norm, raw_byte_spans)
}

type SlidingWindow = (Vec<u32>, Vec<u32>, Vec<(usize, usize)>);

fn build_sliding_windows(
    all_ids: &[u32],
    all_mask: &[u32],
    all_offsets: &[(usize, usize)],
    max_seq_len: usize,
    stride: usize,
) -> Vec<SlidingWindow> {
    let total_len = all_ids.len();
    if total_len == 0 || max_seq_len < 3 {
        return Vec::new();
    }
    let has_cls = all_offsets
        .first()
        .map(|&(s, e)| s == 0 && e == 0)
        .unwrap_or(false);
    let has_sep = total_len > 1
        && all_offsets
            .last()
            .map(|&(s, e)| s == 0 && e == 0)
            .unwrap_or(false);
    let cls_id = if has_cls { Some(all_ids[0]) } else { None };
    let sep_id = if has_sep {
        Some(all_ids[total_len - 1])
    } else {
        None
    };

    let content_start = if has_cls { 1 } else { 0 };
    let content_end = if has_sep { total_len - 1 } else { total_len };
    let special_count = usize::from(has_cls) + usize::from(has_sep);
    let chunk_max = max_seq_len.saturating_sub(special_count).max(1);
    let step = chunk_max.saturating_sub(stride).max(1);

    let mut windows = Vec::new();
    let mut pos = content_start;
    while pos < content_end {
        let end = (pos + chunk_max).min(content_end);
        let mut ids = Vec::with_capacity((end - pos) + special_count);
        let mut mask = Vec::with_capacity((end - pos) + special_count);
        let mut offsets = Vec::with_capacity((end - pos) + special_count);
        if let Some(cid) = cls_id {
            ids.push(cid);
            mask.push(1);
            offsets.push((0, 0));
        }
        ids.extend_from_slice(&all_ids[pos..end]);
        mask.extend_from_slice(&all_mask[pos..end]);
        offsets.extend_from_slice(&all_offsets[pos..end]);
        if let Some(sid) = sep_id {
            ids.push(sid);
            mask.push(1);
            offsets.push((0, 0));
        }
        windows.push((ids, mask, offsets));
        if end == content_end {
            break;
        }
        pos += step;
    }
    windows
}

fn partition_sliding_windows(
    windows: &[SlidingWindow],
    max_seq_len: usize,
) -> (&[SlidingWindow], Option<&SlidingWindow>) {
    if let Some((last, leading)) = windows.split_last() {
        if last.0.len() < max_seq_len {
            return (leading, Some(last));
        }
    }
    (windows, None)
}

fn accumulate_window_logits(
    win_len: usize,
    win_offsets: &[(usize, usize)],
    logits: &[LabelScores],
    span_acc: &mut HashMap<(usize, usize), (LabelScores, f32)>,
    ordered_keys: &mut Vec<(usize, usize)>,
) {
    let center = win_len as f32 / 2.0;

    for (i, &(s, e)) in win_offsets.iter().enumerate() {
        if e <= s || i >= logits.len() {
            continue;
        }
        let dist = (i as f32 - center).abs();
        let weight = (1.0 - dist / center.max(1.0)).max(0.1);
        let key = (s, e);
        if let Some((acc_l, acc_w)) = span_acc.get_mut(&key) {
            for (a, &b) in acc_l.iter_mut().zip(logits[i].iter()) {
                *a += b * weight;
            }
            *acc_w += weight;
        } else {
            ordered_keys.push(key);
            let mut weighted = [0.0f32; ID2LABEL.len()];
            for (dst, &v) in weighted.iter_mut().zip(logits[i].iter()) {
                *dst = v * weight;
            }
            span_acc.insert(key, (weighted, weight));
        }
    }
}

fn finalize_merged_token_probs(
    mut span_acc: HashMap<(usize, usize), (LabelScores, f32)>,
    mut ordered_keys: Vec<(usize, usize)>,
) -> Vec<(usize, usize, LabelScores)> {
    ordered_keys.sort_unstable();
    let mut token_probs = Vec::with_capacity(ordered_keys.len());
    for key in ordered_keys {
        if let Some((acc_l, acc_w)) = span_acc.remove(&key) {
            let mut avg = [0.0f32; ID2LABEL.len()];
            for (dst, v) in avg.iter_mut().zip(acc_l) {
                *dst = v / acc_w;
            }
            token_probs.push((key.0, key.1, softmax_slice(&avg)));
        }
    }
    token_probs
}

fn run_ner_on_text(
    engine: &mut LoadedPiiEngine,
    text: &str,
) -> Result<Vec<(usize, usize, String, f32)>, String> {
    let enc = engine
        .tokenizer
        .encode(text, true)
        .map_err(|e| format!("Tokenizer encode failed: {e}"))?;

    let all_ids = enc.get_ids();
    let all_mask = enc.get_attention_mask();
    let all_offsets = enc.get_offsets();
    let total_len = all_ids.len();

    let token_probs: Vec<(usize, usize, LabelScores)> = if total_len <= MAX_SEQ_LEN {
        let logits = run_window_logits(&mut engine.session, all_ids, all_mask)?;
        let mut probs = Vec::with_capacity(all_offsets.len());
        for (i, &(s, e)) in all_offsets.iter().enumerate() {
            if e > s {
                probs.push((s, e, softmax_slice(&logits[i])));
            }
        }
        probs
    } else {
        // Sliding window with [CLS]/[SEP] re-insertion per chunk (aligned with Python tokenizer stride)
        let windows = build_sliding_windows(all_ids, all_mask, all_offsets, MAX_SEQ_LEN, STRIDE);
        let (full_windows, tail_window) = partition_sliding_windows(&windows, MAX_SEQ_LEN);
        let mut span_acc: HashMap<(usize, usize), (LabelScores, f32)> = HashMap::new();
        let mut ordered_keys: Vec<(usize, usize)> = Vec::new();

        if !full_windows.is_empty() {
            let pad_token_id = resolve_pad_token_id(&engine.tokenizer);
            for chunk in full_windows.chunks(NER_WINDOW_BATCH_SIZE) {
                let items: Vec<(&[u32], &[u32])> = chunk
                    .iter()
                    .map(|(ids, mask, _)| (ids.as_slice(), mask.as_slice()))
                    .collect();
                let batch_logits =
                    run_batched_window_logits(&mut engine.session, &items, pad_token_id)?;
                if batch_logits.len() != chunk.len() {
                    return Err(format!(
                        "Unexpected batched window count: got {}, expected {}",
                        batch_logits.len(),
                        chunk.len()
                    ));
                }
                for ((win_ids, _, win_offsets), logits) in chunk.iter().zip(batch_logits.iter()) {
                    accumulate_window_logits(
                        win_ids.len(),
                        win_offsets,
                        logits,
                        &mut span_acc,
                        &mut ordered_keys,
                    );
                }
            }
        }

        if let Some((win_ids, win_mask, win_offsets)) = tail_window {
            let logits = run_window_logits(&mut engine.session, win_ids, win_mask)?;
            accumulate_window_logits(
                win_ids.len(),
                win_offsets,
                &logits,
                &mut span_acc,
                &mut ordered_keys,
            );
        }

        finalize_merged_token_probs(span_acc, ordered_keys)
    };

    Ok(decode_token_probs_to_spans(text, &token_probs, engine.tau))
}

fn decode_token_probs_to_spans(
    text: &str,
    token_probs: &[(usize, usize, LabelScores)],
    tau: f32,
) -> Vec<ByteSpan> {
    // Decode probabilities -> static BIO tags (zero per-token String allocations)
    let mut raw_tags: Vec<&'static str> = Vec::with_capacity(token_probs.len());
    let mut non_o_scores = Vec::with_capacity(token_probs.len());
    for (_, _, probs) in token_probs {
        let s_non_o = 1.0 - probs[0];
        non_o_scores.push(s_non_o);
        if s_non_o < tau {
            raw_tags.push("O");
        } else {
            let best_id = (1..ID2LABEL.len())
                .max_by(|&a, &b| {
                    probs[a]
                        .partial_cmp(&probs[b])
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .unwrap_or(0);
            raw_tags.push(ID2LABEL[best_id]);
        }
    }

    let tags = repair_bio_tag_refs(&raw_tags);

    struct RawSpan {
        b_start: usize,
        b_end: usize,
        label: &'static str,
        min_score: f32,
    }

    let mut raw_spans: Vec<RawSpan> = Vec::new();
    let mut cur: Option<RawSpan> = None;

    for (idx, &tag) in tags.iter().enumerate() {
        let (s, e, _) = &token_probs[idx];
        let score = non_o_scores[idx];
        if tag == "O" {
            if let Some(c) = cur.take() {
                raw_spans.push(c);
            }
            continue;
        }
        if let Some((prefix, label)) = tag.split_once('-') {
            let start_new = prefix == "B" || cur.as_ref().map(|c| c.label != label).unwrap_or(true);
            if start_new {
                if let Some(c) = cur.take() {
                    raw_spans.push(c);
                }
                cur = Some(RawSpan {
                    b_start: *s,
                    b_end: *e,
                    label,
                    min_score: score,
                });
            } else if let Some(c) = cur.as_mut() {
                c.b_end = c.b_end.max(*e);
                c.min_score = c.min_score.min(score);
            }
        }
    }
    if let Some(c) = cur.take() {
        raw_spans.push(c);
    }

    let mut out: Vec<ByteSpan> = Vec::with_capacity(raw_spans.len());
    for sp in raw_spans {
        let (mut ts, mut te) = trim_span_edges_and_honorifics(text, sp.b_start, sp.b_end, sp.label);
        if te <= ts {
            continue;
        }
        if sp.label == "ID" {
            (ts, te) = extend_id_token_boundaries_lite(text, ts, te);
        }
        if !text.is_char_boundary(ts) || !text.is_char_boundary(te) {
            continue;
        }
        out.push((
            ts,
            te,
            sp.label.to_string(),
            (sp.min_score * 10000.0).round() / 10000.0,
        ));
    }

    // Coalesce adjacent same-label spans
    out.sort_by_key(|(s, e, _, _)| (*s, *e));
    let mut coalesced: Vec<ByteSpan> = Vec::with_capacity(out.len());
    for item in out {
        if let Some(last) = coalesced.last_mut() {
            if last.2 == item.2 && item.0 <= last.1 {
                last.1 = last.1.max(item.1);
                last.3 = last.3.min(item.3);
                continue;
            }
        }
        coalesced.push(item);
    }
    coalesced
}

fn is_id_cont_byte_lite(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-' || b == b'_'
}

fn extend_id_token_boundaries_lite(text: &str, mut s: usize, mut e: usize) -> (usize, usize) {
    let bytes = text.as_bytes();
    if bytes[s..e].iter().any(|b| !b.is_ascii()) {
        return (s, e);
    }
    while s > 0 && is_id_cont_byte_lite(bytes[s - 1]) {
        s -= 1;
    }
    while e < bytes.len() && is_id_cont_byte_lite(bytes[e]) {
        e += 1;
    }
    while s < e && (bytes[s] == b'-' || bytes[s] == b'_') {
        s += 1;
    }
    while e > s && (bytes[e - 1] == b'-' || bytes[e - 1] == b'_') {
        e -= 1;
    }
    (s, e)
}

struct NormalizedTextLite {
    text: String,
    start_map: Vec<usize>,
    end_map: Vec<usize>,
}

impl NormalizedTextLite {
    fn new(orig: &str) -> Self {
        let trimmed = orig.trim_end_matches(|c: char| c.is_whitespace());
        if trimmed.is_empty() {
            return Self {
                text: String::new(),
                start_map: vec![0],
                end_map: vec![0],
            };
        }
        let mut text = String::with_capacity(trimmed.len());
        let mut start_map = Vec::with_capacity(trimmed.len() + 1);
        let mut end_map = Vec::with_capacity(trimmed.len() + 1);
        end_map.push(0);
        let bytes = trimmed.as_bytes();
        let mut idx = 0;
        while idx < trimmed.len() {
            let ch = trimmed[idx..].chars().next().unwrap();
            let ch_len = ch.len_utf8();
            if ch == '\r' {
                let is_crlf = idx + 1 < trimmed.len() && bytes[idx + 1] == b'\n';
                let orig_s = if is_crlf { idx + 1 } else { idx };
                let orig_e = if is_crlf { idx + 2 } else { idx + 1 };
                text.push('\n');
                start_map.push(orig_s);
                end_map.push(orig_e);
                idx = orig_e;
            } else {
                let orig_s = idx;
                let orig_e = idx + ch_len;
                text.push(ch);
                for _ in 0..ch_len {
                    start_map.push(orig_s);
                    end_map.push(orig_e);
                }
                idx = orig_e;
            }
        }
        start_map.push(trimmed.len());
        Self {
            text,
            start_map,
            end_map,
        }
    }

    fn map_range(&self, start: usize, end: usize) -> Option<(usize, usize)> {
        if start >= end || end > self.text.len() {
            return None;
        }
        let os = *self.start_map.get(start)?;
        let oe = *self.end_map.get(end)?;
        (oe > os).then_some((os, oe))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_utf8_to_utf16_emoji_and_japanese() {
        let text = "🚀株式会社テスト\r\n田中様";
        let norm = NormalizedTextLite::new(text);
        let b_start = norm.text.find("田中").unwrap();
        let b_end = b_start + "田中".len();
        let spans = map_normalized_spans_to_pii_spans(
            text,
            &norm,
            vec![(b_start, b_end, "PER".to_string(), 0.99)],
        )
        .unwrap();
        assert_eq!(spans.len(), 1);
        let u16: Vec<u16> = text.encode_utf16().collect();
        assert_eq!(
            String::from_utf16(&u16[spans[0].start..spans[0].end]).unwrap(),
            "田中"
        );
        assert_eq!(spans[0].text, "田中");
    }

    #[test]
    fn test_repair_bio_and_trim_honorifics() {
        let repaired = repair_bio_tag_refs(&["O", "I-PER", "I-PER", "I-ORG"]);
        assert_eq!(repaired, vec!["O", "B-PER", "I-PER", "B-ORG"]);

        let text = "担当者:  山田太郎様 ";
        let s = text.find("  山田太郎様 ").unwrap();
        let e = s + "  山田太郎様 ".len();
        let (ts, te) = trim_span_edges_and_honorifics(text, s, e, "PER");
        assert_eq!(&text[ts..te], "山田太郎");

        let text_fw = "　\u{3000}鈴木一郎部長\u{3000}\t";
        let (ts2, te2) = trim_span_edges_and_honorifics(text_fw, 0, text_fw.len(), "PER");
        assert_eq!(&text_fw[ts2..te2], "鈴木一郎");
    }

    #[test]
    fn test_build_sliding_windows_reinserts_cls_sep() {
        // Simulate 1024-token sequence with [CLS]=101 at start and [SEP]=102 at end
        let mut ids = vec![101u32];
        let mut mask = vec![1u32];
        let mut offsets = vec![(0usize, 0usize)];
        for i in 1..=1022u32 {
            ids.push(1000 + i);
            mask.push(1);
            offsets.push(((i as usize - 1) * 3, (i as usize) * 3));
        }
        ids.push(102);
        mask.push(1);
        offsets.push((0, 0));

        let windows = build_sliding_windows(&ids, &mask, &offsets, MAX_SEQ_LEN, STRIDE);
        assert!(windows.len() >= 2, "expected multiple sliding windows");
        for (w_ids, w_mask, w_offsets) in &windows {
            assert!(w_ids.len() <= MAX_SEQ_LEN);
            assert_eq!(w_ids.len(), w_mask.len());
            assert_eq!(w_ids.len(), w_offsets.len());
            assert_eq!(
                w_ids.first().copied(),
                Some(101),
                "each chunk must start with [CLS]"
            );
            assert_eq!(
                w_ids.last().copied(),
                Some(102),
                "each chunk must end with [SEP]"
            );
            assert_eq!(w_offsets.first().copied(), Some((0, 0)));
            assert_eq!(w_offsets.last().copied(), Some((0, 0)));
        }
    }

    #[test]
    fn test_golden_tokenizer_contract_if_present() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let tok_path = root.join("tools/pii/artifacts/smoke/tokenizer/tokenizer.json");
        let golden_path = root.join("tools/pii/golden_tokenizer.jsonl");
        if !tok_path.is_file() || !golden_path.is_file() {
            return;
        }
        let tokenizer = Tokenizer::from_file(&tok_path).expect("load tokenizer.json");
        let raw = std::fs::read_to_string(&golden_path).expect("read golden_tokenizer.jsonl");
        let mut count = 0usize;
        for line in raw.lines().filter(|l| !l.trim().is_empty()) {
            let v: serde_json::Value = serde_json::from_str(line).expect("parse golden jsonl");
            let text = v["text"].as_str().expect("text");
            let expected_ids: Vec<u32> = v["input_ids"]
                .as_array()
                .expect("input_ids")
                .iter()
                .map(|x| x.as_u64().unwrap() as u32)
                .collect();
            let expected_offsets: Vec<(usize, usize)> = v["utf8_byte_offsets"]
                .as_array()
                .expect("utf8_byte_offsets")
                .iter()
                .map(|pair| {
                    let arr = pair.as_array().expect("offset pair");
                    (
                        arr[0].as_u64().unwrap() as usize,
                        arr[1].as_u64().unwrap() as usize,
                    )
                })
                .collect();
            let enc = tokenizer.encode(text, false).expect("encode");
            assert_eq!(
                enc.get_ids(),
                expected_ids.as_slice(),
                "id mismatch for {text}"
            );
            assert_eq!(
                enc.get_offsets(),
                expected_offsets.as_slice(),
                "utf8 offset mismatch for {text}"
            );
            let enc_special = tokenizer.encode(text, true).expect("encode special");
            assert_eq!(enc_special.get_ids().len(), expected_ids.len() + 2);
            assert_eq!(enc_special.get_offsets().first().copied(), Some((0, 0)));
            assert_eq!(enc_special.get_offsets().last().copied(), Some((0, 0)));
            assert_eq!(
                &enc_special.get_ids()[1..expected_ids.len() + 1],
                expected_ids.as_slice()
            );
            assert_eq!(
                &enc_special.get_offsets()[1..expected_ids.len() + 1],
                expected_offsets.as_slice()
            );
            count += 1;
        }
        assert!(
            count >= 20,
            "expected >= 20 golden tokenizer cases, got {count}"
        );
    }

    #[test]
    fn test_live_onnx_inference_if_present() {
        let model =
            Path::new("../../tools/pii/artifacts/stage2_modernbert/onnx/model_int8_full.onnx");
        let tok = Path::new("../../tools/pii/artifacts/stage2_modernbert/best/tokenizer.json");
        if !model.is_file() || !tok.is_file() {
            return;
        }
        // Point ORT to venv onnxruntime.dll if present
        let dll = Path::new(
            r"C:\Users\yoush\.venv-train\Lib\site-packages\onnxruntime\capi\onnxruntime.dll",
        );
        if dll.is_file() {
            std::env::set_var("SYKI_ORT_DLL_PATH", dll);
        }
        // Run from workspace root assumption
        let orig_dir = std::env::current_dir().unwrap();
        if orig_dir.ends_with("syki-win") {
            std::env::set_current_dir("../..").unwrap();
        }
        let spans = extract_pii_spans(
            Path::new("target/test_pii_data"),
            "株式会社銀河ソフトの山田太郎様へ連絡",
        )
        .unwrap();
        std::env::set_current_dir(orig_dir).unwrap();
        assert!(spans
            .iter()
            .any(|s| s.label == "ORG" && s.text.contains("銀河ソフト")));
        assert!(spans
            .iter()
            .any(|s| s.label == "PER" && s.text == "山田太郎"));
    }

    #[test]
    fn test_live_onnx_multi_window_batched_parity_and_timing_if_present() {
        use std::time::Instant;

        let model =
            Path::new("../../tools/pii/artifacts/stage2_modernbert/onnx/model_int8_full.onnx");
        let tok = Path::new("../../tools/pii/artifacts/stage2_modernbert/best/tokenizer.json");
        if !model.is_file() || !tok.is_file() {
            return;
        }
        let _cwd_lock = CWD_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dll = Path::new(
            r"C:\Users\yoush\.venv-train\Lib\site-packages\onnxruntime\capi\onnxruntime.dll",
        );
        if dll.is_file() {
            std::env::set_var("SYKI_ORT_DLL_PATH", dll);
        }
        let orig_dir = std::env::current_dir().unwrap();
        if orig_dir.ends_with("syki-win") {
            std::env::set_current_dir("../..").unwrap();
        }

        let unit = "株式会社銀河ソフトの山田太郎様と佐藤花子様が東京本社で会議を行い、社員ID EMP-99812 を確認しました。\n";
        let long_text = unit.repeat(90);

        let result = (|| -> Result<(), String> {
            let mut engine = load_engine(Path::new("target/test_pii_data"))?;
            let enc = engine
                .tokenizer
                .encode(long_text.as_str(), true)
                .map_err(|e| format!("encode failed: {e}"))?;
            assert!(
                enc.get_ids().len() > MAX_SEQ_LEN * 2,
                "expected multi-window input, got {} tokens",
                enc.get_ids().len()
            );

            // Serial reference pass via batch-1 run_window_logits
            let t_serial = Instant::now();
            let windows = build_sliding_windows(
                enc.get_ids(),
                enc.get_attention_mask(),
                enc.get_offsets(),
                MAX_SEQ_LEN,
                STRIDE,
            );
            let mut span_acc: HashMap<(usize, usize), (LabelScores, f32)> = HashMap::new();
            let mut ordered_keys: Vec<(usize, usize)> = Vec::new();
            for (win_ids, win_mask, win_offsets) in &windows {
                let logits = run_window_logits(&mut engine.session, win_ids, win_mask)?;
                accumulate_window_logits(
                    win_ids.len(),
                    win_offsets,
                    &logits,
                    &mut span_acc,
                    &mut ordered_keys,
                );
            }
            let serial_probs = finalize_merged_token_probs(span_acc, ordered_keys);
            let serial_spans = decode_token_probs_to_spans(&long_text, &serial_probs, engine.tau);
            let serial_ms = t_serial.elapsed().as_secs_f64() * 1000.0;

            // Batched pass via run_ner_on_text
            let t_batched = Instant::now();
            let batched_spans = run_ner_on_text(&mut engine, &long_text)?;
            let batched_ms = t_batched.elapsed().as_secs_f64() * 1000.0;

            assert_eq!(batched_spans, serial_spans);
            let speedup = if batched_ms > 0.0 {
                serial_ms / batched_ms
            } else {
                1.0
            };
            eprintln!(
                "[pii multi-window timing] windows={} serial={:.2}ms batched={:.2}ms speedup={:.2}x spans={}",
                windows.len(),
                serial_ms,
                batched_ms,
                speedup,
                batched_spans.len()
            );
            Ok(())
        })();

        std::env::set_current_dir(orig_dir).unwrap();
        result.unwrap();
    }

    static CWD_TEST_LOCK: Mutex<()> = Mutex::new(());
    static GLOBAL_STATE_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn test_cwd_onnxruntime_dll_ignored_and_absolute_override_required() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let _cwd_lock = CWD_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());

        struct EnvCwdGuard {
            orig_cwd: PathBuf,
            orig_env: Option<String>,
        }
        impl Drop for EnvCwdGuard {
            fn drop(&mut self) {
                let _ = std::env::set_current_dir(&self.orig_cwd);
                match &self.orig_env {
                    Some(v) => std::env::set_var("SYKI_ORT_DLL_PATH", v),
                    None => std::env::remove_var("SYKI_ORT_DLL_PATH"),
                }
            }
        }

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp_root = std::env::temp_dir().join(format!("syki-pii-cwd-test-{nanos}"));
        let untrusted_cwd = temp_root.join("untrusted_cwd");
        let empty_data_dir = temp_root.join("empty_data");
        fs::create_dir_all(&untrusted_cwd).unwrap();
        fs::create_dir_all(&empty_data_dir).unwrap();
        let inert_dll = untrusted_cwd.join("onnxruntime.dll");
        fs::write(&inert_dll, b"inert-untrusted-dll").unwrap();

        let _guard = EnvCwdGuard {
            orig_cwd: std::env::current_dir().unwrap(),
            orig_env: std::env::var("SYKI_ORT_DLL_PATH").ok(),
        };
        std::env::remove_var("SYKI_ORT_DLL_PATH");
        std::env::set_current_dir(&untrusted_cwd).unwrap();

        // Inert DLL in CWD must be completely ignored.
        assert!(
            !is_ort_dll_available(&empty_data_dir),
            "is_ort_dll_available must ignore onnxruntime.dll in CWD"
        );
        let env_err = ensure_ort_env(&empty_data_dir).unwrap_err();
        assert!(
            env_err.contains("trusted directories"),
            "ensure_ort_env must fail when only CWD has onnxruntime.dll, got: {env_err}"
        );

        // Relative SYKI_ORT_DLL_PATH must also be rejected.
        std::env::set_var("SYKI_ORT_DLL_PATH", "onnxruntime.dll");
        assert!(
            !is_ort_dll_available(&empty_data_dir),
            "relative SYKI_ORT_DLL_PATH must be ignored"
        );

        // Absolute SYKI_ORT_DLL_PATH pointing to an existing file is accepted.
        std::env::set_var("SYKI_ORT_DLL_PATH", &inert_dll);
        assert!(
            is_ort_dll_available(&empty_data_dir),
            "absolute SYKI_ORT_DLL_PATH should be recognized"
        );

        drop(_guard);
        let _ = fs::remove_dir_all(&temp_root);
    }

    #[test]
    fn test_manifest_tau_validation_bounds() {
        assert!(validate_manifest_tau(0.05).is_ok());
        assert!(validate_manifest_tau(0.50).is_ok());
        assert!(validate_manifest_tau(0.95).is_ok());

        for bad in [
            -1.0_f32,
            0.0,
            0.04,
            0.96,
            1.0,
            99.0,
            f32::NAN,
            f32::INFINITY,
            f32::NEG_INFINITY,
        ] {
            let err = validate_manifest_tau(bad).unwrap_err();
            assert!(
                err.contains("Invalid PII manifest tau"),
                "bad={bad}, err={err}"
            );
        }
    }

    #[test]
    fn test_pii_runtime_downloader_rejects_corrupted_bytes_without_extracting() {
        use std::io::Cursor;
        use std::sync::atomic::AtomicBool;
        use std::time::{SystemTime, UNIX_EPOCH};

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-pii-corrupt-zip-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        let cancel = AtomicBool::new(false);

        let corrupted_bytes = b"PK\x03\x04corrupted-onnxruntime-archive-bytes";
        let mut cursor = Cursor::new(corrupted_bytes.as_slice());
        let err = crate::verified_download::verify_and_extract_zip_from_reader(
            &mut cursor,
            ORT_RUNTIME_SHA256,
            corrupted_bytes.len() as u64,
            &cancel,
            &dir,
            &["onnxruntime.dll", "onnxruntime_providers_shared.dll"],
            |_, _| {},
        )
        .unwrap_err();
        assert!(
            err.contains("SHA-256 verification failed"),
            "expected SHA-256 mismatch error, got: {err}"
        );
        assert!(
            !dir.join("onnxruntime.dll").exists(),
            "onnxruntime.dll must not be written when archive SHA-256 mismatches"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    fn make_temp_test_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "syki-pii-unit-{tag}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_sha256_file_empty_small_and_multichunk() {
        let dir = make_temp_test_dir("sha256");

        // Empty file
        let empty_path = dir.join("empty.bin");
        fs::write(&empty_path, b"").unwrap();
        assert_eq!(
            sha256_file(&empty_path).unwrap(),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );

        // Small file (< 64 KiB)
        let small_bytes = b"syki-filter streaming sha256 test payload";
        let small_path = dir.join("small.bin");
        fs::write(&small_path, small_bytes).unwrap();
        let expected_small = format!("{:x}", Sha256::digest(small_bytes));
        assert_eq!(sha256_file(&small_path).unwrap(), expected_small);

        // Multi-chunk file (> 64 KiB, non-aligned length)
        let multi_bytes: Vec<u8> = (0..(65536 * 3 + 12345))
            .map(|i| ((i * 31 + 17) % 256) as u8)
            .collect();
        let multi_path = dir.join("multi.bin");
        fs::write(&multi_path, &multi_bytes).unwrap();
        let expected_multi = format!("{:x}", Sha256::digest(&multi_bytes));
        assert_eq!(sha256_file(&multi_path).unwrap(), expected_multi);

        // Missing file preserves exact error prefix for Fail-Closed callers
        let missing_path = dir.join("does-not-exist.onnx");
        let err = sha256_file(&missing_path).unwrap_err();
        assert!(
            err.starts_with(&format!("Failed to read {}:", missing_path.display())),
            "unexpected error format: {err}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_get_status_metadata_only_skips_hashing() {
        let dir = make_temp_test_dir("status");
        let pii_dir = dir.join("pii");
        fs::create_dir_all(&pii_dir).unwrap();

        let model_bytes = vec![0xABu8; 4096];
        let model_path = pii_dir.join(PII_MODEL_FILE);
        let tok_path = pii_dir.join(PII_TOKENIZER_FILE);
        let manifest_path = pii_dir.join(PII_MANIFEST_FILE);
        // Intentionally use a sha256 value in manifest.json that does NOT match model_bytes
        // to prove get_status validates manifest metadata without hashing the 133 MB model file.
        let manifest_json = r#"{"sha256":"a5aa9e8254a8e570bd85ad684ec7f76ee55258bfdc326e1ed9a9c975426926b0","tau":0.5}"#;
        let manifest_sha = format!("{:x}", Sha256::digest(manifest_json.as_bytes()));
        fs::write(&model_path, &model_bytes).unwrap();
        fs::write(&tok_path, b"{}").unwrap();
        fs::write(&manifest_path, manifest_json).unwrap();

        let status = get_status_with_expected_manifest_sha(&dir, &manifest_sha);
        assert!(status.available);
        assert!(status.installed);
        assert_eq!(status.size_bytes, model_bytes.len() as u64);
        assert_eq!(status.sha256, None);
        assert_eq!(
            status.model_path.as_deref(),
            Some(model_path.to_string_lossy().as_ref())
        );
        assert_eq!(
            status.tokenizer_path.as_deref(),
            Some(tok_path.to_string_lossy().as_ref())
        );
        assert_eq!(status.error, None);

        // JSON schema must retain the `sha256` field as null
        let serialized = serde_json::to_value(&status).unwrap();
        assert!(serialized.get("sha256").is_some());
        assert!(serialized["sha256"].is_null());

        // When model files are absent (and no dev fallback exists), status reports unavailable
        let _cwd_lock = CWD_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let empty_dir = make_temp_test_dir("status-empty");
        let dev_fallback_present =
            Path::new("tools/pii/artifacts/bilingual_modernbert/onnx/model_int8_full.onnx")
                .is_file()
                || Path::new("tools/pii/artifacts/stage2_modernbert/onnx/model_int8_full.onnx")
                    .is_file();
        if !dev_fallback_present {
            let missing = get_status(&empty_dir);
            assert!(!missing.available);
            assert!(!missing.installed);
            assert_eq!(missing.size_bytes, 0);
            assert_eq!(missing.sha256, None);
            assert!(missing.error.is_some());
        }

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&empty_dir);
    }

    #[test]
    fn test_pii_error_code_classification() {
        assert_eq!(
            error_code("Layer 2 PII model not installed"),
            "PII_MODEL_NOT_INSTALLED"
        );
        assert_eq!(
            error_code("PII model SHA-256 mismatch (Fail-Closed)"),
            "PII_MODEL_SHA256_MISMATCH"
        );
        assert_eq!(
            error_code("Invalid PII manifest: expected value"),
            "PII_MANIFEST_INVALID"
        );
        assert_eq!(
            error_code("onnxruntime.dll not found in trusted directories"),
            "PII_ORT_NOT_FOUND"
        );
        assert_eq!(
            error_code("Failed to load ONNX Runtime from dll: err"),
            "PII_ORT_LOAD_FAILED"
        );
        assert_eq!(
            error_code("Failed to load tokenizer: invalid json"),
            "PII_TOKENIZER_LOAD_FAILED"
        );
        assert_eq!(
            error_code("Failed to load ONNX model: corrupt"),
            "PII_MODEL_LOAD_FAILED"
        );
        assert_eq!(
            error_code("Failed to remove model_int8_full.onnx: permission denied"),
            "PII_REMOVE_FAILED"
        );
        assert_eq!(
            error_code(
                "Cannot remove PII filter while installation is in progress; cancel the download first"
            ),
            "PII_REMOVE_FAILED"
        );
        assert_eq!(
            error_code("unexpected inference failure"),
            "PII_INFERENCE_FAILED"
        );

        let detail = error_detail("PII model SHA-256 mismatch (Fail-Closed)");
        assert_eq!(detail["code"], "PII_MODEL_SHA256_MISMATCH");
        assert_eq!(detail["model"], PII_MODEL_ID);
    }

    #[test]
    fn test_b17_candidates_skip_non_alphabetic_and_keep_names() {
        let text = "2026-04-01, 12345, ¥98000, 03-1234-5678, ---, 山田太郎, Acme Corp, 3M, A\n";
        let groups = collect_b17_candidates(text, &[]);
        let texts: Vec<&str> = groups.iter().map(|g| g.text).collect();
        assert_eq!(texts, vec!["山田太郎", "Acme Corp", "3M"]);
        for g in &groups {
            for &off in &g.offsets {
                assert_eq!(&text[off..off + g.text.len()], g.text);
            }
        }
    }

    #[test]
    fn test_b17_candidates_deduplicate_and_respect_existing_spans() {
        let text = concat!(
            "担当者: 山田太郎、佐藤花子、株式会社銀河、山田太郎、鈴木一郎。\n",
            "メンバー: 佐藤花子, 1000, 株式会社銀河, 2000, Alice Smith\n",
        );
        // Mark the first occurrence of 佐藤花子 as already covered by main NER pass.
        let covered_start = text.find("佐藤花子").unwrap();
        let covered_end = covered_start + "佐藤花子".len();
        let existing = vec![(covered_start, covered_end, "PER".to_string(), 0.98)];

        let groups = collect_b17_candidates(text, &existing);
        let by_text: HashMap<&str, &Vec<usize>> =
            groups.iter().map(|g| (g.text, &g.offsets)).collect();

        // 山田太郎 appears twice on line 1 (with colon prefix stripped on first segment).
        assert_eq!(by_text["山田太郎"].len(), 2);
        for &off in by_text["山田太郎"] {
            assert_eq!(&text[off..off + "山田太郎".len()], "山田太郎");
        }

        // 佐藤花子 first occurrence was already covered; second occurrence on line 2 is kept.
        assert_eq!(by_text["佐藤花子"].len(), 1);
        let sato_second = by_text["佐藤花子"][0];
        assert!(sato_second > covered_end);
        assert_eq!(
            &text[sato_second..sato_second + "佐藤花子".len()],
            "佐藤花子"
        );

        // 株式会社銀河 appears on both lines -> grouped into one candidate with 2 offsets.
        assert_eq!(by_text["株式会社銀河"].len(), 2);
        assert_eq!(by_text["鈴木一郎"].len(), 1);
        assert_eq!(by_text["Alice Smith"].len(), 1);
        assert!(!by_text.contains_key("1000"));
        assert!(!by_text.contains_key("2000"));
    }

    #[test]
    fn test_b17_replay_spans_applies_to_all_offsets_with_overlap_check() {
        let text = "山田太郎, 100, 山田太郎, 200, 山田太郎\n";
        let groups = collect_b17_candidates(text, &[]);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].offsets.len(), 3);

        let ctx_len = B17_PROBE_CTX.len();
        let seg_len = "山田太郎".len();
        let probe_spans = vec![
            (ctx_len, ctx_len + seg_len, "PER".to_string(), 0.95),
            // Non-PER/ORG labels must be ignored by B17 replay
            (ctx_len, ctx_len + seg_len, "LOC".to_string(), 0.99),
            (ctx_len, ctx_len + seg_len, "ID".to_string(), 0.99),
            // Out-of-range span overlapping the CTX prefix must be ignored
            (0, ctx_len, "PER".to_string(), 0.99),
        ];

        // Pre-populate an overlapping span on the middle occurrence.
        let mid_off = groups[0].offsets[1];
        let mut raw_spans = vec![(mid_off, mid_off + seg_len, "PER".to_string(), 0.99)];

        replay_b17_spans(
            text,
            seg_len,
            &groups[0].offsets,
            &probe_spans,
            &mut raw_spans,
        );

        assert_eq!(raw_spans.len(), 3);
        let mut starts: Vec<usize> = raw_spans.iter().map(|s| s.0).collect();
        starts.sort_unstable();
        assert_eq!(starts, groups[0].offsets);
        for (s, e, lbl, _) in &raw_spans {
            assert_eq!(lbl, "PER");
            assert_eq!(&text[*s..*e], "山田太郎");
        }
    }

    #[test]
    fn test_build_padded_batch_padding_and_attention_mask() {
        let ids_a = [101u32, 10, 20, 102];
        let mask_a = [1u32, 1, 1, 1];
        let ids_b = [101u32, 30, 40, 50, 60, 102];
        let mask_b = [1u32, 1, 1, 1, 1, 1];
        let ids_c = [101u32, 70, 102];
        let mask_c = [1u32, 1, 1];

        let pad_id = 50283u32;
        let batch = build_padded_batch(
            &[(&ids_a, &mask_a), (&ids_b, &mask_b), (&ids_c, &mask_c)],
            pad_id,
        );

        assert_eq!(batch.batch_size, 3);
        assert_eq!(batch.max_len, 6);
        assert_eq!(batch.seq_lens, vec![4, 6, 3]);
        assert_eq!(batch.input_ids.len(), 18);
        assert_eq!(batch.attention_mask.len(), 18);

        // Row 0: 4 real tokens + 2 pad tokens
        assert_eq!(&batch.input_ids[0..6], &[101, 10, 20, 102, 50283, 50283]);
        assert_eq!(&batch.attention_mask[0..6], &[1, 1, 1, 1, 0, 0]);
        // Row 1: 6 real tokens, no padding
        assert_eq!(&batch.input_ids[6..12], &[101, 30, 40, 50, 60, 102]);
        assert_eq!(&batch.attention_mask[6..12], &[1, 1, 1, 1, 1, 1]);
        // Row 2: 3 real tokens + 3 pad tokens
        assert_eq!(
            &batch.input_ids[12..18],
            &[101, 70, 102, 50283, 50283, 50283]
        );
        assert_eq!(&batch.attention_mask[12..18], &[1, 1, 1, 0, 0, 0]);
    }

    #[test]
    fn test_decode_token_probs_to_spans_shared_behavior() {
        let text = "出席者: 山田太郎様";
        let name_start = text.find("山田").unwrap();
        let mid = name_start + "山田".len();
        let name_end = text.len();

        // Simulate probs with I-PER -> I-PER (BIO repair) and honorific trimming of 様
        let mut p_i_per: LabelScores = [0.02f32; ID2LABEL.len()];
        p_i_per[4] = 0.98; // I-PER
        let mut p_o: LabelScores = [0.01f32; ID2LABEL.len()];
        p_o[0] = 0.92; // O

        let token_probs = vec![
            (0, name_start, p_o),
            (name_start, mid, p_i_per),
            (mid, name_end, p_i_per),
        ];

        let spans = decode_token_probs_to_spans(text, &token_probs, DEFAULT_TAU);
        assert_eq!(spans.len(), 1);
        assert_eq!(&text[spans[0].0..spans[0].1], "山田太郎");
        assert_eq!(spans[0].2, "PER");
        assert!((spans[0].3 - 0.98).abs() < 1e-4);
    }

    #[test]
    fn test_partition_sliding_windows_full_and_tail_cases() {
        let make_seq = |content_tokens: usize| {
            let mut ids = vec![101u32];
            let mut mask = vec![1u32];
            let mut offsets = vec![(0usize, 0usize)];
            for i in 0..content_tokens {
                ids.push(1000 + i as u32);
                mask.push(1);
                offsets.push((i * 2, i * 2 + 2));
            }
            ids.push(102u32);
            mask.push(1);
            offsets.push((0, 0));
            (ids, mask, offsets)
        };

        // 1. Exact stride multiple (510 + 382 = 892 content tokens -> 2 full 512-token windows, no tail)
        let chunk_max = MAX_SEQ_LEN - 2; // 510
        let step = chunk_max - STRIDE; // 382
        let (ids_exact, mask_exact, off_exact) = make_seq(chunk_max + step);
        let win_exact =
            build_sliding_windows(&ids_exact, &mask_exact, &off_exact, MAX_SEQ_LEN, STRIDE);
        let (full_exact, tail_exact) = partition_sliding_windows(&win_exact, MAX_SEQ_LEN);
        assert_eq!(full_exact.len(), 2);
        assert!(tail_exact.is_none());
        assert!(full_exact.iter().all(|w| w.0.len() == MAX_SEQ_LEN));

        // 2. One full-length window + one shorter tail window
        let (ids_one_plus_tail, mask_one_plus_tail, off_one_plus_tail) = make_seq(chunk_max + 50);
        let win_one_plus_tail = build_sliding_windows(
            &ids_one_plus_tail,
            &mask_one_plus_tail,
            &off_one_plus_tail,
            MAX_SEQ_LEN,
            STRIDE,
        );
        let (full_one, tail_one) = partition_sliding_windows(&win_one_plus_tail, MAX_SEQ_LEN);
        assert_eq!(full_one.len(), 1);
        assert_eq!(full_one[0].0.len(), MAX_SEQ_LEN);
        let tail = tail_one.expect("expected shorter tail window");
        assert!(tail.0.len() < MAX_SEQ_LEN);
        assert_eq!(tail.0.len(), STRIDE + 50 + 2);

        // 3. Multiple full-length windows + one shorter tail window
        let (ids_multi, mask_multi, off_multi) = make_seq(chunk_max + step * 3 + 17);
        let win_multi =
            build_sliding_windows(&ids_multi, &mask_multi, &off_multi, MAX_SEQ_LEN, STRIDE);
        let (full_multi, tail_multi) = partition_sliding_windows(&win_multi, MAX_SEQ_LEN);
        assert_eq!(full_multi.len(), 4);
        assert!(full_multi.iter().all(|w| w.0.len() == MAX_SEQ_LEN));
        assert!(tail_multi.expect("expected tail").0.len() < MAX_SEQ_LEN);

        // 4. Empty windows slice
        let (full_empty, tail_empty) = partition_sliding_windows(&[], MAX_SEQ_LEN);
        assert!(full_empty.is_empty());
        assert!(tail_empty.is_none());
    }

    #[test]
    fn test_ner_window_micro_batch_chunk_bounds_and_zero_padding() {
        let chunk_max = MAX_SEQ_LEN - 2;
        let step = chunk_max - STRIDE;
        // Build 11 full-length windows + 1 shorter tail window (12 total)
        let content_tokens = chunk_max + step * 10 + 25;
        let mut ids = vec![101u32];
        let mut mask = vec![1u32];
        let mut offsets = vec![(0usize, 0usize)];
        for i in 0..content_tokens {
            ids.push(1000 + (i % 5000) as u32);
            mask.push(1);
            offsets.push((i * 2, i * 2 + 2));
        }
        ids.push(102u32);
        mask.push(1);
        offsets.push((0, 0));

        let windows = build_sliding_windows(&ids, &mask, &offsets, MAX_SEQ_LEN, STRIDE);
        let (full_windows, tail_window) = partition_sliding_windows(&windows, MAX_SEQ_LEN);
        assert_eq!(full_windows.len(), 11);
        assert!(tail_window.is_some());

        let chunks: Vec<&[SlidingWindow]> = full_windows.chunks(NER_WINDOW_BATCH_SIZE).collect();
        assert_eq!(chunks.len(), 11usize.div_ceil(NER_WINDOW_BATCH_SIZE));
        assert_eq!(chunks[0].len(), NER_WINDOW_BATCH_SIZE);
        assert_eq!(chunks[1].len(), 11 - NER_WINDOW_BATCH_SIZE);

        for chunk in chunks {
            assert!(chunk.len() <= NER_WINDOW_BATCH_SIZE);
            let items: Vec<(&[u32], &[u32])> = chunk
                .iter()
                .map(|(w_ids, w_mask, _)| (w_ids.as_slice(), w_mask.as_slice()))
                .collect();
            let batch = build_padded_batch(&items, 0);
            assert_eq!(batch.batch_size, chunk.len());
            assert_eq!(batch.max_len, MAX_SEQ_LEN);
            assert!(batch.seq_lens.iter().all(|&l| l == MAX_SEQ_LEN));
            // Zero padding: every attention mask element is 1
            assert!(batch.attention_mask.iter().all(|&m| m == 1));
        }
    }

    #[test]
    fn test_center_weighted_logit_merge_exact_equivalence() {
        let win_max = 10usize;
        let stride = 4usize;
        // 19 content tokens + CLS + SEP -> 4 windows: 3 full (len 10) + 1 shorter tail (len 9)
        let mut ids = vec![101u32];
        let mut mask = vec![1u32];
        let mut offsets = vec![(0usize, 0usize)];
        for i in 0..19usize {
            ids.push(200 + i as u32);
            mask.push(1);
            offsets.push((i * 3, i * 3 + 3));
        }
        ids.push(102u32);
        mask.push(1);
        offsets.push((0, 0));

        let windows = build_sliding_windows(&ids, &mask, &offsets, win_max, stride);
        assert_eq!(windows.len(), 4);
        let (full_windows, tail_window) = partition_sliding_windows(&windows, win_max);
        assert_eq!(full_windows.len(), 3);
        assert!(tail_window.is_some());

        // Deterministic synthetic logits per window & position
        let synthetic_logits: Vec<WindowLogits> = windows
            .iter()
            .enumerate()
            .map(|(w_idx, (w_ids, _, _))| {
                (0..w_ids.len())
                    .map(|pos| {
                        let mut row = [0.0f32; ID2LABEL.len()];
                        for (c, slot) in row.iter_mut().enumerate() {
                            *slot = ((w_idx * 31 + pos * 7 + c * 3) as f32) * 0.13 - 1.5;
                        }
                        row
                    })
                    .collect()
            })
            .collect();

        // Reference serial Vec<f32> merge
        let mut ref_acc: HashMap<(usize, usize), (Vec<f32>, f32)> = HashMap::new();
        let mut ref_keys: Vec<(usize, usize)> = Vec::new();
        for ((w_ids, _, w_off), w_logits) in windows.iter().zip(synthetic_logits.iter()) {
            let center = w_ids.len() as f32 / 2.0;
            for (i, &(s, e)) in w_off.iter().enumerate() {
                if e <= s {
                    continue;
                }
                let dist = (i as f32 - center).abs();
                let weight = (1.0 - dist / center.max(1.0)).max(0.1);
                let key = (s, e);
                if let Some((acc_l, acc_w)) = ref_acc.get_mut(&key) {
                    for (a, &b) in acc_l.iter_mut().zip(w_logits[i].iter()) {
                        *a += b * weight;
                    }
                    *acc_w += weight;
                } else {
                    ref_keys.push(key);
                    let weighted: Vec<f32> = w_logits[i].iter().map(|&v| v * weight).collect();
                    ref_acc.insert(key, (weighted, weight));
                }
            }
        }
        ref_keys.sort_unstable();
        let mut ref_probs: Vec<(usize, usize, Vec<f32>)> = Vec::with_capacity(ref_keys.len());
        for key in ref_keys {
            if let Some((acc_l, acc_w)) = ref_acc.remove(&key) {
                let avg: Vec<f32> = acc_l.into_iter().map(|v| v / acc_w).collect();
                let max_v = avg.iter().copied().fold(f32::NEG_INFINITY, f32::max);
                let mut exps: Vec<f32> = avg.iter().map(|&v| (v - max_v).exp()).collect();
                let sum: f32 = exps.iter().sum();
                if sum > 0.0 {
                    for v in &mut exps {
                        *v /= sum;
                    }
                }
                ref_probs.push((key.0, key.1, exps));
            }
        }

        // Fixed-array partitioned merge
        let mut fixed_acc: HashMap<(usize, usize), (LabelScores, f32)> = HashMap::new();
        let mut fixed_keys: Vec<(usize, usize)> = Vec::new();
        for (idx, (w_ids, _, w_off)) in full_windows.iter().enumerate() {
            accumulate_window_logits(
                w_ids.len(),
                w_off,
                &synthetic_logits[idx],
                &mut fixed_acc,
                &mut fixed_keys,
            );
        }
        if let Some((w_ids, _, w_off)) = tail_window {
            accumulate_window_logits(
                w_ids.len(),
                w_off,
                &synthetic_logits[full_windows.len()],
                &mut fixed_acc,
                &mut fixed_keys,
            );
        }
        let fixed_probs = finalize_merged_token_probs(fixed_acc, fixed_keys);

        assert_eq!(fixed_probs.len(), ref_probs.len());
        for ((fs, fe, fp), (rs, re, rp)) in fixed_probs.iter().zip(ref_probs.iter()) {
            assert_eq!((fs, fe), (rs, re));
            assert_eq!(fp.as_slice(), rp.as_slice());
        }
    }

    #[test]
    fn test_b17_200_line_csv_fixture_bounded_batches() {
        // 200-line CSV with 6 columns (5 commas/line = 1200 raw cells):
        // id, date, amount, department/org, assignee, status
        let orgs = ["株式会社銀河", "株式会社青空", "Acme Corp", "Globex Inc"];
        let people = [
            "山田太郎",
            "佐藤花子",
            "鈴木一郎",
            "高橋美咲",
            "Alice Smith",
            "Bob Jones",
        ];
        let statuses = ["OPEN", "CLOSED", "PENDING"];

        let mut csv = String::with_capacity(16 * 1024);
        for i in 0..200usize {
            let org = orgs[i % orgs.len()];
            let person = people[i % people.len()];
            let status = statuses[i % statuses.len()];
            csv.push_str(&format!(
                "{:04},2026-04-{:02},{}.00,{},{},{}\n",
                i + 1,
                (i % 28) + 1,
                (i + 1) * 1500,
                org,
                person,
                status
            ));
        }

        let groups = collect_b17_candidates(&csv, &[]);
        let unique_probes = groups.len();
        let total_offsets: usize = groups.iter().map(|g| g.offsets.len()).sum();
        let batch_count = unique_probes.div_ceil(B17_BATCH_SIZE);

        // 3 numeric/date columns (600 cells) are skipped; 3 text columns (600 cells) deduplicate to 13 unique probes.
        assert_eq!(unique_probes, orgs.len() + people.len() + statuses.len());
        assert_eq!(total_offsets, 600);
        // All 13 unique probes fit into a single ONNX batch (vs 1,200 batch-1 calls previously).
        assert_eq!(batch_count, 1);
    }

    #[test]
    fn test_resolve_pad_token_id_from_tokenizer_metadata_and_fallback() {
        use std::str::FromStr;

        // 1. Explicit padding metadata takes precedence.
        let tok_with_padding = Tokenizer::from_str(
            r#"{
                "version": "1.0",
                "truncation": null,
                "padding": {
                    "strategy": "BatchLongest",
                    "direction": "Right",
                    "pad_to_multiple_of": null,
                    "pad_id": 50283,
                    "pad_type_id": 0,
                    "pad_token": "[PAD]"
                },
                "added_tokens": [],
                "normalizer": null,
                "pre_tokenizer": null,
                "post_processor": null,
                "decoder": null,
                "model": {
                    "type": "WordLevel",
                    "vocab": {"[UNK]": 0, "[PAD]": 50283},
                    "unk_token": "[UNK]"
                }
            }"#,
        )
        .unwrap();
        assert_eq!(resolve_pad_token_id(&tok_with_padding), 50283);

        // 2. Without padding metadata, falls back to "[PAD]" token ID in vocab.
        let tok_with_pad_vocab = Tokenizer::from_str(
            r#"{
                "version": "1.0",
                "truncation": null,
                "padding": null,
                "added_tokens": [],
                "normalizer": null,
                "pre_tokenizer": null,
                "post_processor": null,
                "decoder": null,
                "model": {
                    "type": "WordLevel",
                    "vocab": {"[UNK]": 0, "[PAD]": 42},
                    "unk_token": "[UNK]"
                }
            }"#,
        )
        .unwrap();
        assert_eq!(resolve_pad_token_id(&tok_with_pad_vocab), 42);

        // 3. Without padding metadata or pad token in vocab, falls back to 0.
        let tok_no_pad = Tokenizer::from_str(
            r#"{
                "version": "1.0",
                "truncation": null,
                "padding": null,
                "added_tokens": [],
                "normalizer": null,
                "pre_tokenizer": null,
                "post_processor": null,
                "decoder": null,
                "model": {
                    "type": "WordLevel",
                    "vocab": {"[UNK]": 1},
                    "unk_token": "[UNK]"
                }
            }"#,
        )
        .unwrap();
        assert_eq!(resolve_pad_token_id(&tok_no_pad), 0);
    }

    #[test]
    fn test_cwd_model_fallback_disabled_in_release_builds() {
        struct CwdGuard {
            orig_cwd: PathBuf,
        }
        impl Drop for CwdGuard {
            fn drop(&mut self) {
                let _ = std::env::set_current_dir(&self.orig_cwd);
            }
        }

        let _cwd_lock = CWD_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let root = make_temp_test_dir("cwd-model-fallback");
        let untrusted_cwd = root.join("untrusted_cwd");
        let empty_data_dir = root.join("empty_data");
        let onnx_dir = untrusted_cwd.join("tools/pii/artifacts/bilingual_modernbert/onnx");
        let tok_dir = untrusted_cwd.join("tools/pii/artifacts/bilingual_modernbert/best");
        fs::create_dir_all(&onnx_dir).unwrap();
        fs::create_dir_all(&tok_dir).unwrap();
        fs::create_dir_all(&empty_data_dir).unwrap();
        fs::write(
            onnx_dir.join(PII_MODEL_FILE),
            b"INERT_UNVERIFIED_ONNX_MARKER",
        )
        .unwrap();
        fs::write(
            tok_dir.join(PII_TOKENIZER_FILE),
            b"{invalid-tokenizer-marker}",
        )
        .unwrap();

        let _guard = CwdGuard {
            orig_cwd: std::env::current_dir().unwrap(),
        };
        std::env::set_current_dir(&untrusted_cwd).unwrap();

        let status = get_status(&empty_data_dir);
        if cfg!(debug_assertions) {
            // Debug builds preserve the workspace dev fallback.
            assert!(status.available);
            assert!(!status.installed);
            let resolved = resolve_model_paths(&empty_data_dir).unwrap();
            assert!(resolved.is_dev_fallback);
        } else {
            // Release builds must never probe CWD-relative artifact paths.
            assert!(!status.available);
            assert!(!status.installed);
            let err = extract_pii_spans(&empty_data_dir, "Test User").unwrap_err();
            assert_eq!(error_code(&err), "PII_MODEL_NOT_INSTALLED");
        }

        drop(_guard);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_load_engine_rejects_tampered_artifacts_without_manifest() {
        let _global_lock = GLOBAL_STATE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let root = make_temp_test_dir("tampered-no-manifest");
        let pii_dir = root.join("pii");
        fs::create_dir_all(&pii_dir).unwrap();

        // Tampered model and tokenizer in <data_dir>/pii with no manifest.json
        fs::write(pii_dir.join(PII_MODEL_FILE), b"tampered-onnx-bytes").unwrap();
        fs::write(pii_dir.join(PII_TOKENIZER_FILE), b"{invalid-tokenizer}").unwrap();

        let err = match load_engine(&root) {
            Ok(_) => panic!("load_engine must fail closed on tampered model without manifest"),
            Err(e) => e,
        };
        assert_eq!(err, "PII model SHA-256 mismatch (Fail-Closed)");
        assert_eq!(error_code(&err), "PII_MODEL_SHA256_MISMATCH");

        // Even if a manifest.json is present without a sha256 field, fail closed on pinned hash.
        fs::write(pii_dir.join(PII_MANIFEST_FILE), r#"{"tau": 0.5}"#).unwrap();
        let err = match load_engine(&root) {
            Ok(_) => {
                panic!("load_engine must fail closed on tampered model with sha256-less manifest")
            }
            Err(e) => e,
        };
        assert_eq!(err, "PII model SHA-256 mismatch (Fail-Closed)");
        assert_eq!(error_code(&err), "PII_MODEL_SHA256_MISMATCH");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_verify_installed_artifacts_enforces_pinning_and_manifest() {
        let _global_lock = GLOBAL_STATE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let root = make_temp_test_dir("verify-artifacts");
        let pii_dir = root.join("pii");
        fs::create_dir_all(&pii_dir).unwrap();

        let model_bytes = b"valid-model-fixture-bytes";
        let tok_bytes = b"{\"version\":\"1.0\"}";
        let model_sha = format!("{:x}", Sha256::digest(model_bytes));
        let tok_sha = format!("{:x}", Sha256::digest(tok_bytes));
        let manifest_json = format!(r#"{{"sha256":"{model_sha}","tau":0.6}}"#);
        let manifest_sha = format!("{:x}", Sha256::digest(manifest_json.as_bytes()));

        let model_path = pii_dir.join(PII_MODEL_FILE);
        let tok_path = pii_dir.join(PII_TOKENIZER_FILE);
        let manifest_path = pii_dir.join(PII_MANIFEST_FILE);

        fs::write(&model_path, model_bytes).unwrap();
        fs::write(&tok_path, tok_bytes).unwrap();
        fs::write(&manifest_path, &manifest_json).unwrap();

        // 1. All hashes and manifest valid -> Ok
        let (sha, tau) = verify_installed_artifacts(
            &model_path,
            &tok_path,
            Some(&manifest_path),
            &model_sha,
            &tok_sha,
            &manifest_sha,
        )
        .unwrap();
        assert_eq!(sha, model_sha);
        assert!((tau - 0.6).abs() < 1e-6);

        // 2. Tampered tokenizer without manifest -> PII_MODEL_SHA256_MISMATCH
        fs::write(&tok_path, b"{tampered-tokenizer}").unwrap();
        let err = verify_installed_artifacts(
            &model_path,
            &tok_path,
            None,
            &model_sha,
            &tok_sha,
            &manifest_sha,
        )
        .unwrap_err();
        assert_eq!(err, "PII model SHA-256 mismatch (Fail-Closed)");
        assert_eq!(error_code(&err), "PII_MODEL_SHA256_MISMATCH");
        fs::write(&tok_path, tok_bytes).unwrap();

        // 3. Missing manifest.json -> PII_MANIFEST_INVALID
        let err = verify_installed_artifacts(
            &model_path,
            &tok_path,
            None,
            &model_sha,
            &tok_sha,
            &manifest_sha,
        )
        .unwrap_err();
        assert_eq!(error_code(&err), "PII_MANIFEST_INVALID");

        // 4. Tampered manifest.json -> PII_MODEL_SHA256_MISMATCH
        fs::write(&manifest_path, r#"{"sha256":"deadbeef","tau":0.5}"#).unwrap();
        let err = verify_installed_artifacts(
            &model_path,
            &tok_path,
            Some(&manifest_path),
            &model_sha,
            &tok_sha,
            &manifest_sha,
        )
        .unwrap_err();
        assert_eq!(err, "PII model SHA-256 mismatch (Fail-Closed)");
        assert_eq!(error_code(&err), "PII_MODEL_SHA256_MISMATCH");

        // 5. Manifest omitting sha256 (even if its own hash matches) -> PII_MANIFEST_INVALID
        let no_sha_manifest = r#"{"tau":0.5}"#;
        let no_sha_manifest_hash = format!("{:x}", Sha256::digest(no_sha_manifest.as_bytes()));
        fs::write(&manifest_path, no_sha_manifest).unwrap();
        let err = verify_installed_artifacts(
            &model_path,
            &tok_path,
            Some(&manifest_path),
            &model_sha,
            &tok_sha,
            &no_sha_manifest_hash,
        )
        .unwrap_err();
        assert_eq!(error_code(&err), "PII_MANIFEST_INVALID");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_linear_utf16_sweep_surrogate_pairs_overlapping_adjacent_and_empty() {
        let text = "🚀株式会社テスト𠮟\r\n田中太郎・佐藤花子🎉Acme Corp";
        let norm = NormalizedTextLite::new(text);
        let u16_units: Vec<u16> = text.encode_utf16().collect();

        // 1. Empty raw_byte_spans returns empty Vec early
        let empty = map_normalized_spans_to_pii_spans(text, &norm, Vec::new()).unwrap();
        assert!(empty.is_empty());

        // 2. Surrogate pairs, nested/overlapping spans of different labels, identical-start spans, and adjacent spans
        let org_s = norm.text.find("株式会社テスト").unwrap();
        let org_e = org_s + "株式会社テスト".len();
        let nested_s = norm.text.find("テスト").unwrap();
        let nested_e = nested_s + "テスト".len();
        let p1_s = norm.text.find("田中太郎").unwrap();
        let p1_e = p1_s + "田中太郎".len();
        let p2_s = norm.text.find("佐藤花子").unwrap();
        let p2_e = p2_s + "佐藤花子".len();
        let acme_s = norm.text.find("Acme Corp").unwrap();
        let acme_e = acme_s + "Acme Corp".len();
        // Adjacent span touching p1_e ("・")
        let sep_s = p1_e;
        let sep_e = p2_s;

        // Intentionally pass unsorted raw spans + an empty span (p1_s..p1_s) that norm.map_range skips
        let raw_spans: Vec<ByteSpan> = vec![
            (acme_s, acme_e, "ORG".to_string(), 0.91),
            (nested_s, nested_e, "ID".to_string(), 0.85),
            (p1_s, p1_s, "PER".to_string(), 0.50),
            (org_s, org_e, "ORG".to_string(), 0.99),
            (org_s, nested_s, "LOC".to_string(), 0.77),
            (p2_s, p2_e, "PER".to_string(), 0.95),
            (sep_s, sep_e, "ID".to_string(), 0.60),
            (p1_s, p1_e, "PER".to_string(), 0.97),
        ];

        // Compute reference output via inline UTF-16 offset calculation
        let mut sorted_ref = raw_spans.clone();
        sorted_ref.sort_by_key(|(s, e, _, _)| (*s, *e));
        let mut expected = Vec::new();
        for (ns, ne, label, score) in sorted_ref {
            let Some((os, oe)) = norm.map_range(ns, ne) else {
                continue;
            };
            expected.push(PiiSpan {
                start: text[..os].encode_utf16().count(),
                end: text[..oe].encode_utf16().count(),
                text: text[os..oe].to_string(),
                label,
                score,
            });
        }

        let actual = map_normalized_spans_to_pii_spans(text, &norm, raw_spans).unwrap();
        assert_eq!(actual, expected);
        for span in &actual {
            assert_eq!(
                String::from_utf16(&u16_units[span.start..span.end]).unwrap(),
                span.text
            );
        }
    }

    #[test]
    fn test_linear_utf16_sweep_rejects_invalid_utf8_boundaries() {
        let text = "🚀田中太郎";
        // Byte 1 is inside the 4-byte emoji '🚀'
        let err_start = map_orig_byte_spans_to_pii_spans(
            text,
            1,
            vec![(1, text.len(), "PER".to_string(), 0.9)],
        )
        .unwrap_err();
        assert_eq!(err_start, "Invalid UTF-8 boundary at start=1");

        // Byte 5 is inside the 3-byte kanji '田' (bytes 4..7)
        let err_end =
            map_orig_byte_spans_to_pii_spans(text, 1, vec![(4, 5, "PER".to_string(), 0.9)])
                .unwrap_err();
        assert_eq!(err_end, "Invalid UTF-8 boundary at end=5");

        // Out-of-bounds offset past text.len()
        let oob = text.len() + 1;
        let err_oob =
            map_orig_byte_spans_to_pii_spans(text, 1, vec![(4, oob, "PER".to_string(), 0.9)])
                .unwrap_err();
        assert_eq!(err_oob, format!("Invalid UTF-8 boundary at end={oob}"));

        // Inverted valid boundaries (orig_end < orig_start)
        let err_slice =
            map_orig_byte_spans_to_pii_spans(text, 1, vec![(7, 4, "PER".to_string(), 0.9)])
                .unwrap_err();
        assert_eq!(err_slice, "Invalid UTF-8 slice 7..4");
    }

    #[test]
    fn test_repair_bio_tag_refs_repairs_sequences() {
        let cases: &[(&[&'static str], &[&'static str])] = &[
            (&[], &[]),
            (&["O", "O"], &["O", "O"]),
            (
                &["I-PER", "I-PER", "I-ORG", "I-ORG", "I-LOC", "I-ID"],
                &["B-PER", "I-PER", "B-ORG", "I-ORG", "B-LOC", "B-ID"],
            ),
            (
                &[
                    "O", "I-ORG", "I-PER", "B-PER", "I-PER", "I-LOC", "O", "I-ID",
                ],
                &[
                    "O", "B-ORG", "B-PER", "B-PER", "I-PER", "B-LOC", "O", "B-ID",
                ],
            ),
            (
                &["B-ORG", "I-ORG", "I-ORG", "B-ORG", "I-ORG"],
                &["B-ORG", "I-ORG", "I-ORG", "B-ORG", "I-ORG"],
            ),
            (
                &["INVALID", "I-PER", "O", "NO_DASH", "I-LOC"],
                &["O", "B-PER", "O", "O", "B-LOC"],
            ),
            (&ID2LABEL, &ID2LABEL),
        ];

        for &(input, expected) in cases {
            let actual = repair_bio_tag_refs(input);
            assert_eq!(actual, expected, "mismatch for case={input:?}");
        }
    }

    #[test]
    fn test_b17_indexed_overlap_checks_with_overlapping_touching_and_empty_spans() {
        let text = "山田太郎, 佐藤花子, 鈴木一郎, 高橋美咲, 伊藤健太\n";
        let s1 = text.find("山田太郎").unwrap();
        let e1 = s1 + "山田太郎".len();
        let s2 = text.find("佐藤花子").unwrap();
        let e2 = s2 + "佐藤花子".len();
        let s3 = text.find("鈴木一郎").unwrap();
        let e3 = s3 + "鈴木一郎".len();

        // Unsorted, overlapping, nested, touching, and empty existing spans
        let existing: Vec<ByteSpan> = vec![
            (s2, e2, "PER".to_string(), 0.9),
            (s1, e1 + 2, "ORG".to_string(), 0.8), // overlaps s1..e1 and touches s2
            (s1 + 3, e1, "PER".to_string(), 0.95), // nested inside s1..e1+2
            (e2, s3, "LOC".to_string(), 0.7),     // touches e2 and s3
            (s3, s3, "ID".to_string(), 0.6),      // empty span (must be ignored)
        ];

        let groups = collect_b17_candidates(text, &existing);
        let texts: Vec<&str> = groups.iter().map(|g| g.text).collect();
        // 山田太郎 and 佐藤花子 are covered; 鈴木一郎 touches (e2, s3) at s3 so it is NOT overlapped
        assert_eq!(texts, vec!["鈴木一郎", "高橋美咲", "伊藤健太"]);

        // Test replay_b17_spans_indexed with pre-existing nested/touching spans and empty probe spans
        let ctx_len = B17_PROBE_CTX.len();
        let seg_len = "山田太郎".len();
        let mut raw_spans = existing.clone();
        let mut active = build_disjoint_span_index(&raw_spans);

        let probe_spans = vec![
            (ctx_len, ctx_len, "PER".to_string(), 0.99), // empty probe span -> ignored
            (ctx_len, ctx_len + seg_len, "PER".to_string(), 0.95),
        ];
        // Replay at s1 (overlaps existing), s3 (non-overlapping), and s3 again (must be rejected after insert)
        replay_b17_spans_indexed(
            text,
            seg_len,
            &[s1, s3, s3],
            &probe_spans,
            &mut raw_spans,
            &mut active,
        );

        let added: Vec<&ByteSpan> = raw_spans[existing.len()..].iter().collect();
        assert_eq!(added.len(), 1);
        assert_eq!(added[0].0, s3);
        assert_eq!(added[0].1, e3);
        assert_eq!(added[0].2, "PER");
    }

    #[test]
    fn evict_engine_state_is_noop_when_empty_and_nonblocking_when_locked() {
        let _global_lock = GLOBAL_STATE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        // When uninitialized or empty, eviction returns false cleanly.
        assert!(!evict_engine_state());

        // Simulate an in-flight PII inference holding ENGINE_STATE's mutex:
        // evict_engine_state() must return false immediately without blocking.
        let mutex = ENGINE_STATE.get_or_init(|| Mutex::new(None));
        {
            let _active_guard = mutex.lock().expect("lock ENGINE_STATE");
            assert!(
                !evict_engine_state(),
                "evict_engine_state must skip without blocking while inference holds the lock"
            );
        }

        // Simulate ORT_ENV being locked concurrently:
        // evict_engine_state() must also return false immediately without blocking.
        let env_mutex = ORT_ENV.get_or_init(|| Mutex::new(None));
        let _active_env_guard = env_mutex.lock().expect("lock ORT_ENV");
        assert!(
            !evict_engine_state(),
            "evict_engine_state must skip ORT_ENV without blocking while locked"
        );
    }

    #[test]
    fn test_mismatched_logits_shape_returns_inference_failed_code() {
        let data = vec![0.0f32; 2 * 9];
        let err_single = extract_window_logits_rows(&[1, 3, 9], &data, 2).unwrap_err();
        assert!(err_single.contains("Unexpected logits shape"));
        assert_eq!(error_code(&err_single), "PII_INFERENCE_FAILED");

        let err_labels = extract_window_logits_rows(&[1, 2, 7], &data, 2).unwrap_err();
        assert_eq!(error_code(&err_labels), "PII_INFERENCE_FAILED");

        let err_batched =
            extract_batched_logits_rows(&[2, 2, 8], &data, 2, 2, &[2, 2]).unwrap_err();
        assert!(err_batched.contains("Unexpected batched logits shape"));
        assert_eq!(error_code(&err_batched), "PII_INFERENCE_FAILED");
    }

    #[test]
    fn test_get_status_rejects_missing_tampered_or_invalid_manifest() {
        let dir = make_temp_test_dir("status-manifest-validation");
        let pii_dir = dir.join("pii");
        fs::create_dir_all(&pii_dir).unwrap();

        fs::write(pii_dir.join(PII_MODEL_FILE), b"dummy-model-bytes").unwrap();
        fs::write(pii_dir.join(PII_TOKENIZER_FILE), b"{}").unwrap();

        // 1. Missing manifest.json -> available: false, installed: false, PII_MANIFEST_INVALID
        let missing_manifest = get_status(&dir);
        assert!(!missing_manifest.available);
        assert!(!missing_manifest.installed);
        assert_eq!(missing_manifest.sha256, None);
        let err = missing_manifest
            .error
            .as_deref()
            .expect("expected missing manifest error");
        assert!(err.contains("manifest.json missing"), "got: {err}");
        assert_eq!(error_code(err), "PII_MANIFEST_INVALID");

        // 2. Tampered manifest.json (digest mismatch against PII_MANIFEST_SHA256)
        let manifest_path = pii_dir.join(PII_MANIFEST_FILE);
        fs::write(&manifest_path, r#"{"sha256":"deadbeef","tau":0.5}"#).unwrap();
        let tampered = get_status(&dir);
        assert!(!tampered.available);
        assert!(!tampered.installed);
        let err = tampered
            .error
            .as_deref()
            .expect("expected tampered manifest error");
        assert!(err.contains("SHA-256 mismatch"), "got: {err}");
        assert_eq!(error_code(err), "PII_MODEL_SHA256_MISMATCH");

        // 3. Invalid JSON schema (even when digest matches expected)
        let bad_json = b"{not-valid-json";
        let bad_json_sha = format!("{:x}", Sha256::digest(bad_json));
        fs::write(&manifest_path, bad_json).unwrap();
        let invalid_json = get_status_with_expected_manifest_sha(&dir, &bad_json_sha);
        assert!(!invalid_json.available);
        assert!(!invalid_json.installed);
        let err = invalid_json
            .error
            .as_deref()
            .expect("expected invalid json error");
        assert_eq!(error_code(err), "PII_MANIFEST_INVALID");

        // 4. Missing sha256 field (even when digest matches expected)
        let no_sha = br#"{"tau":0.5}"#;
        let no_sha_digest = format!("{:x}", Sha256::digest(no_sha));
        fs::write(&manifest_path, no_sha).unwrap();
        let missing_sha = get_status_with_expected_manifest_sha(&dir, &no_sha_digest);
        assert!(!missing_sha.available);
        assert!(!missing_sha.installed);
        let err = missing_sha
            .error
            .as_deref()
            .expect("expected missing sha256 error");
        assert!(err.contains("missing sha256"), "got: {err}");
        assert_eq!(error_code(err), "PII_MANIFEST_INVALID");

        // 5. Out-of-range tau (even when digest matches expected)
        for bad_tau in [0.01_f32, 0.99_f32] {
            let bad_tau_json = format!(r#"{{"sha256":"abc123","tau":{bad_tau}}}"#);
            let bad_tau_sha = format!("{:x}", Sha256::digest(bad_tau_json.as_bytes()));
            fs::write(&manifest_path, &bad_tau_json).unwrap();
            let bad_tau_status = get_status_with_expected_manifest_sha(&dir, &bad_tau_sha);
            assert!(!bad_tau_status.available);
            assert!(!bad_tau_status.installed);
            let err = bad_tau_status
                .error
                .as_deref()
                .expect("expected out-of-range tau error");
            assert!(err.contains("Invalid PII manifest tau"), "got: {err}");
            assert_eq!(error_code(err), "PII_MANIFEST_INVALID");
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_remove_pii_filter_guards_active_install_and_succeeds_after_finish_or_cancel() {
        use std::sync::atomic::Ordering;
        use std::sync::{Arc, Barrier};
        use std::time::Duration;

        let _global_lock = GLOBAL_STATE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = make_temp_test_dir("remove-guard");
        let pii_dir = dir.join("pii");
        fs::create_dir_all(&pii_dir).unwrap();

        let write_all_files = || {
            fs::write(pii_dir.join(PII_MODEL_FILE), b"model").unwrap();
            fs::write(pii_dir.join(PII_TOKENIZER_FILE), b"{}").unwrap();
            fs::write(pii_dir.join(PII_MANIFEST_FILE), r#"{"sha256":"x"}"#).unwrap();
        };

        // Part A: Active install blocks removal without deleting files or disturbing install;
        // once the install finishes, removal succeeds.
        write_all_files();
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let entered_w = Arc::clone(&entered);
        let release_w = Arc::clone(&release);
        let handle = model_installer::spawn_install(
            &INSTALL_STATE,
            "pii:install",
            "Already installing syki-filter",
            "test-finish".to_string(),
            None,
            pii_dir.clone(),
            move |_ctx| {
                entered_w.wait();
                release_w.wait();
            },
        )
        .expect("spawn active install");
        entered.wait();

        assert!(INSTALL_STATE.is_in_progress());
        let err = remove_pii_filter(&dir).unwrap_err();
        assert_eq!(error_code(&err), "PII_REMOVE_FAILED");
        assert!(err.contains("installation is in progress"), "got: {err}");
        assert!(pii_dir.join(PII_MODEL_FILE).is_file());
        assert!(pii_dir.join(PII_TOKENIZER_FILE).is_file());
        assert!(pii_dir.join(PII_MANIFEST_FILE).is_file());
        assert!(INSTALL_STATE.is_in_progress());
        assert!(!INSTALL_STATE.cancel_flag().load(Ordering::Acquire));

        release.wait();
        handle.join().unwrap();
        assert!(!INSTALL_STATE.is_in_progress());

        remove_pii_filter(&dir).unwrap();
        assert!(!pii_dir.join(PII_MODEL_FILE).exists());
        assert!(!pii_dir.join(PII_TOKENIZER_FILE).exists());
        assert!(!pii_dir.join(PII_MANIFEST_FILE).exists());

        // Part B: Active install canceled via cancel_install() then allows removal.
        write_all_files();
        let entered2 = Arc::new(Barrier::new(2));
        let entered2_w = Arc::clone(&entered2);
        let handle2 = model_installer::spawn_install(
            &INSTALL_STATE,
            "pii:install",
            "Already installing syki-filter",
            "test-cancel".to_string(),
            None,
            pii_dir.clone(),
            move |ctx| {
                entered2_w.wait();
                while !ctx.cancel_flag().load(Ordering::Acquire) {
                    std::thread::sleep(Duration::from_millis(5));
                }
            },
        )
        .expect("spawn cancellable install");
        entered2.wait();

        let err = remove_pii_filter(&dir).unwrap_err();
        assert_eq!(error_code(&err), "PII_REMOVE_FAILED");
        assert!(pii_dir.join(PII_MODEL_FILE).is_file());

        assert!(cancel_install());
        handle2.join().unwrap();
        assert!(!INSTALL_STATE.is_in_progress());

        remove_pii_filter(&dir).unwrap();
        assert!(!pii_dir.join(PII_MODEL_FILE).exists());
        assert!(!pii_dir.join(PII_TOKENIZER_FILE).exists());
        assert!(!pii_dir.join(PII_MANIFEST_FILE).exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_b17_fallback_errors_fail_closed_in_extract_pii_spans() {
        use std::str::FromStr;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let _global_lock = GLOBAL_STATE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());

        struct EngineResetGuard;
        impl Drop for EngineResetGuard {
            fn drop(&mut self) {
                if let Some(mutex) = ENGINE_STATE.get() {
                    if let Ok(mut guard) = mutex.lock() {
                        *guard = None;
                    }
                }
            }
        }
        let _reset = EngineResetGuard;

        let make_tokenizer = || {
            Tokenizer::from_str(
                r#"{
                    "version": "1.0",
                    "truncation": null,
                    "padding": null,
                    "added_tokens": [],
                    "normalizer": null,
                    "pre_tokenizer": null,
                    "post_processor": null,
                    "decoder": null,
                    "model": {
                        "type": "WordLevel",
                        "vocab": { "[UNK]": 0, "Alice": 1, "Bob": 2, "Carol": 3, "Dave": 4, "Eve": 5 },
                        "unk_token": "[UNK]"
                    }
                }"#,
            )
            .unwrap()
        };

        // Helper logits generator returning all-"O" predictions for any [batch, seq_len].
        let all_o_logits = |batch_size: usize, seq_len: usize| -> (Vec<i64>, Vec<f32>) {
            let num_labels = ID2LABEL.len();
            let mut data = vec![0.0f32; batch_size * seq_len * num_labels];
            for pos in 0..(batch_size * seq_len) {
                data[pos * num_labels] = 10.0; // high logit for "O"
            }
            (
                vec![batch_size as i64, seq_len as i64, num_labels as i64],
                data,
            )
        };

        // >=4 list separators trigger B17 enumeration fallback on uncovered alphabetic segments.
        let enum_text = "Alice, Bob, Carol, Dave, Eve";
        let dummy_dir = Path::new(".");

        // 1. Tokenizer encoding failure inside run_b17_enumeration_fallback fails closed
        {
            let session = OrtSession::from_mock_handler(move |b, s, _, _| Ok(all_o_logits(b, s)));
            let engine = LoadedPiiEngine {
                session,
                tokenizer: make_tokenizer(),
                _model_path: PathBuf::new(),
                _tokenizer_path: PathBuf::new(),
                _sha256: String::new(),
                tau: DEFAULT_TAU,
                b17_max_seq_len_override: None,
                b17_encode_error_override: Some("simulated viterbi error".to_string()),
            };
            let mutex = ENGINE_STATE.get_or_init(|| Mutex::new(None));
            *mutex.lock().unwrap() = Some(engine);

            let err = extract_pii_spans(dummy_dir, enum_text).unwrap_err();
            assert!(
                err.contains("B17 tokenizer encode failed: simulated viterbi error"),
                "unexpected error: {err}"
            );
            assert_eq!(error_code(&err), "PII_TOKENIZER_LOAD_FAILED");
        }

        // 2. Long-sequence run_ner_on_text failure inside run_b17_enumeration_fallback fails closed
        {
            let calls = Arc::new(AtomicUsize::new(0));
            let calls_clone = Arc::clone(&calls);
            let session = OrtSession::from_mock_handler(move |b, s, _, _| {
                let n = calls_clone.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    Ok(all_o_logits(b, s))
                } else {
                    Err("ORT inference failed: simulated long-seq B17 failure".to_string())
                }
            });
            let engine = LoadedPiiEngine {
                session,
                tokenizer: make_tokenizer(),
                _model_path: PathBuf::new(),
                _tokenizer_path: PathBuf::new(),
                _sha256: String::new(),
                tau: DEFAULT_TAU,
                b17_max_seq_len_override: Some(1),
                b17_encode_error_override: None,
            };
            let mutex = ENGINE_STATE.get_or_init(|| Mutex::new(None));
            *mutex.lock().unwrap() = Some(engine);

            let err = extract_pii_spans(dummy_dir, enum_text).unwrap_err();
            assert!(
                err.contains("simulated long-seq B17 failure"),
                "unexpected error: {err}"
            );
            assert!(
                calls.load(Ordering::SeqCst) >= 2,
                "expected main NER pass + long-seq B17 pass"
            );
        }

        // 3. Batched ORT failure inside run_b17_enumeration_fallback fails closed
        {
            let calls = Arc::new(AtomicUsize::new(0));
            let calls_clone = Arc::clone(&calls);
            let session = OrtSession::from_mock_handler(move |b, s, _, _| {
                let n = calls_clone.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    Ok(all_o_logits(b, s))
                } else {
                    Err("ORT inference failed: simulated batched B17 failure".to_string())
                }
            });
            let engine = LoadedPiiEngine {
                session,
                tokenizer: make_tokenizer(),
                _model_path: PathBuf::new(),
                _tokenizer_path: PathBuf::new(),
                _sha256: String::new(),
                tau: DEFAULT_TAU,
                b17_max_seq_len_override: None,
                b17_encode_error_override: None,
            };
            let mutex = ENGINE_STATE.get_or_init(|| Mutex::new(None));
            *mutex.lock().unwrap() = Some(engine);

            let err = extract_pii_spans(dummy_dir, enum_text).unwrap_err();
            assert!(
                err.contains("ORT batched inference failed: simulated batched B17 failure"),
                "unexpected error: {err}"
            );
            assert!(
                calls.load(Ordering::SeqCst) >= 2,
                "expected main NER pass + batched B17 pass"
            );
        }
    }

    #[test]
    fn test_verified_artifact_cache_hits_invalidates_rejects_tamper_and_resets_on_remove() {
        use std::sync::atomic::Ordering;
        use std::time::Duration;

        let _global_lock = GLOBAL_STATE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        clear_verified_artifact_cache();

        let root = make_temp_test_dir("verify-artifact-cache");
        let pii_dir = root.join("pii");
        fs::create_dir_all(&pii_dir).unwrap();

        let model_bytes = b"cached-model-fixture-bytes-0123456789";
        let tok_bytes = b"{\"version\":\"1.0\",\"model\":{\"type\":\"WordLevel\",\"vocab\":{}}}";
        let model_sha = format!("{:x}", Sha256::digest(model_bytes));
        let tok_sha = format!("{:x}", Sha256::digest(tok_bytes));
        let manifest_json = format!(r#"{{"sha256":"{model_sha}","tau":0.55}}"#);
        let manifest_sha = format!("{:x}", Sha256::digest(manifest_json.as_bytes()));

        let model_path = pii_dir.join(PII_MODEL_FILE);
        let tok_path = pii_dir.join(PII_TOKENIZER_FILE);
        let manifest_path = pii_dir.join(PII_MANIFEST_FILE);

        fs::write(&model_path, model_bytes).unwrap();
        fs::write(&tok_path, tok_bytes).unwrap();
        fs::write(&manifest_path, &manifest_json).unwrap();

        // 1. Cold verification hashes both model and tokenizer and returns tokenizer bytes once
        let before_cold = VERIFIED_HASH_COMPUTATIONS.load(Ordering::SeqCst);
        let (sha, tau, tok_opt) = verify_installed_artifacts_with_tokenizer_bytes(
            &model_path,
            &tok_path,
            Some(&manifest_path),
            &model_sha,
            &tok_sha,
            &manifest_sha,
        )
        .unwrap();
        assert_eq!(sha, model_sha);
        assert!((tau - 0.55).abs() < 1e-6);
        assert_eq!(tok_opt.as_deref(), Some(tok_bytes.as_slice()));
        assert_eq!(
            VERIFIED_HASH_COMPUTATIONS.load(Ordering::SeqCst) - before_cold,
            2
        );

        // 2. Warm reload hits cache for both files (0 hash computations, None tokenizer bytes)
        let before_warm = VERIFIED_HASH_COMPUTATIONS.load(Ordering::SeqCst);
        let (sha2, tau2, tok_opt2) = verify_installed_artifacts_with_tokenizer_bytes(
            &model_path,
            &tok_path,
            Some(&manifest_path),
            &model_sha,
            &tok_sha,
            &manifest_sha,
        )
        .unwrap();
        assert_eq!(sha2, model_sha);
        assert!((tau2 - 0.55).abs() < 1e-6);
        assert!(tok_opt2.is_none());
        assert_eq!(
            VERIFIED_HASH_COMPUTATIONS.load(Ordering::SeqCst) - before_warm,
            0
        );

        // 3. mtime change invalidates cached model entry and triggers re-hash
        let orig_mtime = fs::metadata(&model_path).unwrap().modified().unwrap();
        let bumped_mtime = orig_mtime + Duration::from_secs(10);
        fs::OpenOptions::new()
            .write(true)
            .open(&model_path)
            .unwrap()
            .set_modified(bumped_mtime)
            .unwrap();
        let before_mtime = VERIFIED_HASH_COMPUTATIONS.load(Ordering::SeqCst);
        let (_, _, tok_opt3) = verify_installed_artifacts_with_tokenizer_bytes(
            &model_path,
            &tok_path,
            Some(&manifest_path),
            &model_sha,
            &tok_sha,
            &manifest_sha,
        )
        .unwrap();
        assert_eq!(
            VERIFIED_HASH_COMPUTATIONS.load(Ordering::SeqCst) - before_mtime,
            1
        );
        assert!(
            tok_opt3.is_none(),
            "unchanged tokenizer should remain cached"
        );

        // 4. Tampered file with different size invalidates cache and fails closed
        fs::write(&model_path, b"tampered-shorter").unwrap();
        let before_size_tamper = VERIFIED_HASH_COMPUTATIONS.load(Ordering::SeqCst);
        let err = verify_installed_artifacts_with_tokenizer_bytes(
            &model_path,
            &tok_path,
            Some(&manifest_path),
            &model_sha,
            &tok_sha,
            &manifest_sha,
        )
        .unwrap_err();
        assert_eq!(err, "PII model SHA-256 mismatch (Fail-Closed)");
        assert_eq!(error_code(&err), "PII_MODEL_SHA256_MISMATCH");
        assert_eq!(
            VERIFIED_HASH_COMPUTATIONS.load(Ordering::SeqCst) - before_size_tamper,
            1
        );

        // Restore valid model and re-populate cache
        fs::write(&model_path, model_bytes).unwrap();
        verify_installed_artifacts_with_tokenizer_bytes(
            &model_path,
            &tok_path,
            Some(&manifest_path),
            &model_sha,
            &tok_sha,
            &manifest_sha,
        )
        .unwrap();

        // 5. Same-size tamper with updated mtime invalidates cache and fails closed
        let mut same_size_tamper = model_bytes.to_vec();
        same_size_tamper[0] ^= 0xFF;
        fs::write(&model_path, &same_size_tamper).unwrap();
        let cur_mtime = fs::metadata(&model_path).unwrap().modified().unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&model_path)
            .unwrap()
            .set_modified(cur_mtime + Duration::from_secs(20))
            .unwrap();
        let err = verify_installed_artifacts_with_tokenizer_bytes(
            &model_path,
            &tok_path,
            Some(&manifest_path),
            &model_sha,
            &tok_sha,
            &manifest_sha,
        )
        .unwrap_err();
        assert_eq!(error_code(&err), "PII_MODEL_SHA256_MISMATCH");

        // Restore valid model and warm cache before testing remove_pii_filter()
        fs::write(&model_path, model_bytes).unwrap();
        verify_installed_artifacts_with_tokenizer_bytes(
            &model_path,
            &tok_path,
            Some(&manifest_path),
            &model_sha,
            &tok_sha,
            &manifest_sha,
        )
        .unwrap();
        assert!(
            !verified_artifact_cache().lock().unwrap().is_empty(),
            "cache should be populated before removal"
        );

        // 6. remove_pii_filter() clears verified artifact cache
        remove_pii_filter(&root).unwrap();
        assert!(
            verified_artifact_cache().lock().unwrap().is_empty(),
            "remove_pii_filter must clear verified artifact cache"
        );
        assert!(
            validated_manifest_cache().lock().unwrap().is_empty(),
            "remove_pii_filter must clear validated manifest cache"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_validate_manifest_cache_hits_invalidates_on_tamper_and_clears() {
        use std::sync::atomic::Ordering;
        use std::time::Duration;

        let _global_lock = GLOBAL_STATE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        clear_verified_artifact_cache();

        let root = make_temp_test_dir("validate-manifest-cache");
        let pii_dir = root.join("pii");
        fs::create_dir_all(&pii_dir).unwrap();

        let model_sha = "a".repeat(64);
        let manifest_json = format!(r#"{{"sha256":"{model_sha}","tau":0.60}}"#);
        let manifest_sha = format!("{:x}", Sha256::digest(manifest_json.as_bytes()));
        let manifest_path = pii_dir.join(PII_MANIFEST_FILE);
        fs::write(&manifest_path, &manifest_json).unwrap();

        // 1. Cold validation reads, hashes, and parses manifest once
        let before_cold = VALIDATED_MANIFEST_COMPUTATIONS.load(Ordering::SeqCst);
        let first = validate_manifest(Some(&manifest_path), &manifest_sha).unwrap();
        assert_eq!(first.model_sha256, model_sha);
        assert!((first.tau - 0.60).abs() < 1e-6);
        assert_eq!(
            VALIDATED_MANIFEST_COMPUTATIONS.load(Ordering::SeqCst) - before_cold,
            1
        );

        // 2. Repeated validation with unchanged metadata hits cache (0 re-reads/hashes)
        let before_warm = VALIDATED_MANIFEST_COMPUTATIONS.load(Ordering::SeqCst);
        let second = validate_manifest(Some(&manifest_path), &manifest_sha).unwrap();
        assert_eq!(second.model_sha256, model_sha);
        assert!((second.tau - 0.60).abs() < 1e-6);
        assert_eq!(
            VALIDATED_MANIFEST_COMPUTATIONS.load(Ordering::SeqCst) - before_warm,
            0
        );

        // 3. Same-size tamper with updated mtime invalidates cache and fails closed
        let tampered_json = format!(r#"{{"sha256":"{model_sha}","tau":0.61}}"#);
        assert_eq!(tampered_json.len(), manifest_json.len());
        fs::write(&manifest_path, &tampered_json).unwrap();
        let cur_mtime = fs::metadata(&manifest_path).unwrap().modified().unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&manifest_path)
            .unwrap()
            .set_modified(cur_mtime + Duration::from_secs(15))
            .unwrap();
        let before_tamper = VALIDATED_MANIFEST_COMPUTATIONS.load(Ordering::SeqCst);
        let err = validate_manifest(Some(&manifest_path), &manifest_sha).unwrap_err();
        assert_eq!(err, "PII model SHA-256 mismatch (Fail-Closed)");
        assert_eq!(error_code(&err), "PII_MODEL_SHA256_MISMATCH");
        assert_eq!(
            VALIDATED_MANIFEST_COMPUTATIONS.load(Ordering::SeqCst) - before_tamper,
            1
        );
        assert!(
            !validated_manifest_cache()
                .lock()
                .unwrap()
                .contains_key(&manifest_path),
            "tampered manifest must be evicted from validated manifest cache"
        );

        // 4. Restore valid manifest, warm cache, and confirm clear_verified_artifact_cache clears it
        fs::write(&manifest_path, &manifest_json).unwrap();
        validate_manifest(Some(&manifest_path), &manifest_sha).unwrap();
        assert!(
            validated_manifest_cache()
                .lock()
                .unwrap()
                .contains_key(&manifest_path),
            "valid manifest should be cached"
        );
        clear_verified_artifact_cache();
        assert!(
            validated_manifest_cache().lock().unwrap().is_empty(),
            "clear_verified_artifact_cache must clear validated manifest cache"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
