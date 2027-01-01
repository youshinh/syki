//! macOS local STT (`speech.cpp` Metal / GGUF models) + Gemini cloud fallback + Voice Cache.
//!
//! Kept self-contained inside `syki-mac` with zero extra crate dependencies:
//! uses macOS system utilities (`/usr/bin/curl`, `/usr/bin/shasum`, `/usr/bin/afconvert`)
//! and optional `ffmpeg` (e.g. `/opt/homebrew/bin/ffmpeg`) for WebM/OGG -> 16kHz WAV fallback.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime};

const AFCONVERT_BIN: &str = "/usr/bin/afconvert";

use serde_json::{json, Value};
use syki_core::api_host::{is_loopback_api_host, normalize_api_host};
use syki_core::speech::catalog::{
    build_catalog_views, build_speech_status_json, part_file_status_json,
    part_view_json_with_status, resolve_catalog_part,
    resolve_model_part as shared_resolve_model_part, selected_model_id as shared_selected_model_id,
    shared_addons, shared_asr_models, CatalogPart, SpeechStatusParams, DEFAULT_MODEL_MACOS,
};
use syki_core::speech::chunking::transcribe_cloud_bytes_with;
pub use syki_core::speech::chunking::TranscriptionOutcome;
pub use syki_core::speech::gemini::is_no_speech_error;
use syki_core::speech::gemini::{
    build_generate_content_transcription_body, build_generate_content_url,
    build_interactions_transcription_body, build_interactions_url, extract_generate_content_text,
    extract_interactions_text, is_google_gemini_host, read_fallback_gemini_key,
    should_cloud_fallback, should_use_interactions_api, strip_v1beta_suffix,
    DEFAULT_GEMINI_BASE_URL, NO_SPEECH_ERROR_MSG,
};
use syki_core::speech::refine::{
    build_gemini_refine_body, build_openai_chat_completions_url, build_openai_refine_body,
    build_refine_prompt, extract_refine_response_text, is_local_speech_engine,
    parse_voice_refine_request, resolve_refine_protocol, VoiceRefineOutcome, VoiceRefineProtocol,
    VoiceRefineRequest,
};
use syki_core::speech::runner::{
    build_speech_cpp_args, ensure_wav_input_if_needed as shared_ensure_wav_input_if_needed,
    is_chibi_asr_v2_model, is_riff_wav_file, parse_speech_json_output, prefetch_largest_model_file,
    run_command_with_timeout, run_command_with_timeout_and_stdin, transcode_to_isolated_wav,
    SpeechRuntimeLocks, DEFAULT_FFMPEG_TIMEOUT_SECS, DEFAULT_LOCAL_STT_TIMEOUT_SECS,
};
use syki_core::speech::temp_file::TempFileGuard;
use syki_core::speech::validation::{
    validate_model_file_metadata, validate_safe_filename,
    validate_sha256_hex as shared_validate_sha256_hex,
};
pub use syki_core::speech::voice_cache::{
    discard_all_voice_caches, speech_dir, KeepVoiceCacheResult, VoiceCacheEntry,
};
use syki_core::speech::voice_cache::{
    discard_voice_cache as shared_discard_voice_cache,
    keep_voice_cache_to_note_dir as shared_keep_voice_cache_to_note_dir,
    list_voice_caches as shared_list_voice_caches,
    resolve_confined_voice_cache_path as shared_resolve_confined_voice_cache_path,
    save_audio_bytes_to_cache, save_audio_bytes_to_temp, sniff_audio_mime,
};
use syki_core::voice_error::{
    redact_url_secrets, SPEECH_BUSY, SPEECH_DOWNLOAD_FAILED, SPEECH_IO_FAILED,
    SPEECH_PART_UNSUPPORTED, SPEECH_SHA256_MISMATCH,
};

static INSTALL_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static INSTALL_CANCEL: AtomicBool = AtomicBool::new(false);
static RUNTIME_LOCKS: SpeechRuntimeLocks = SpeechRuntimeLocks::new();
static SPEECH_VERSION_CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedSpeechCppVersion>>> =
    OnceLock::new();

#[derive(Clone, Copy)]
struct CachedSpeechCppVersion {
    modified: Option<SystemTime>,
    size: u64,
    version: Option<(u32, u32, u32)>,
}

pub type EmitJs = Arc<dyn Fn(String) + Send + Sync>;

fn emit_rpc_event(emit: &Option<EmitJs>, topic: &str, payload: Value) {
    let Some(cb) = emit else {
        return;
    };
    let msg = json!({
        "topic": topic,
        "payload": payload,
    });
    if let Ok(raw) = serde_json::to_string(&msg) {
        cb(format!(
            "window.__sykiMacReceive && window.__sykiMacReceive({raw});"
        ));
    }
}

struct InstallGuard {
    req_id: String,
}

impl Drop for InstallGuard {
    fn drop(&mut self) {
        let mut active = RUNTIME_LOCKS
            .active_install_req_id()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if active.as_deref() == Some(self.req_id.as_str()) {
            *active = None;
        }
        INSTALL_IN_PROGRESS.store(false, Ordering::Release);
    }
}

fn catalog_runtime_speech() -> CatalogPart {
    CatalogPart {
        id: "speech-runtime-macos-arm64",
        kind: "runtime",
        role: "runtime",
        title: "speech.cpp runtime (macOS arm64 Metal)",
        note:
            "Apple Silicon Metal speech engine; Chibi ASR v2 requires speech.cpp v0.21.0 or later",
        // Installed via the upstream speech.cpp macOS installer or placed in PATH / speech dir.
        url: String::new(),
        sha256: String::new(),
        size: 0,
        entry: "speech".into(),
        is_zip: false,
        extract_patterns: &[],
    }
}

fn catalog_asr_models() -> Vec<CatalogPart> {
    shared_asr_models()
}

fn catalog_addons() -> Vec<CatalogPart> {
    shared_addons()
}

fn find_speech_binary(dir: &Path) -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("SYKI_SPEECH_BIN") {
        let p = PathBuf::from(custom.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    let local = dir.join("speech");
    if local.is_file() {
        return Some(local);
    }
    let mut candidates = vec![
        PathBuf::from("/opt/homebrew/bin/speech"),
        PathBuf::from("/usr/local/bin/speech"),
    ];
    if let Some(h) = std::env::var_os("HOME").map(PathBuf::from) {
        candidates.push(h.join(".local/bin/speech"));
        candidates.push(h.join(".speech/bin/speech"));
        candidates.push(h.join(".speech.cpp/bin/speech"));
    }
    if let Some(found) = candidates.into_iter().find(|p| p.is_file()) {
        return Some(found);
    }
    if let Ok(out) = Command::new("which").arg("speech").output() {
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let pb = PathBuf::from(s);
            if pb.is_file() {
                return Some(pb);
            }
        }
    }
    None
}

fn find_afconvert_binary() -> Option<PathBuf> {
    let pb = PathBuf::from(AFCONVERT_BIN);
    if pb.is_file() {
        Some(pb)
    } else {
        None
    }
}

fn find_ffmpeg_binary() -> Option<PathBuf> {
    for p in [
        "/opt/homebrew/bin/ffmpeg",
        "/usr/local/bin/ffmpeg",
        "/usr/bin/ffmpeg",
    ] {
        let pb = PathBuf::from(p);
        if pb.is_file() {
            return Some(pb);
        }
    }
    if let Ok(out) = Command::new("which").arg("ffmpeg").output() {
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let pb = PathBuf::from(s);
            if pb.is_file() {
                return Some(pb);
            }
        }
    }
    None
}

fn selected_model_id(cfg: &Value) -> String {
    shared_selected_model_id(cfg, DEFAULT_MODEL_MACOS)
}

fn speech_cpp_version(binary: &Path) -> Option<(u32, u32, u32)> {
    let cache_path = std::fs::canonicalize(binary).unwrap_or_else(|_| binary.to_path_buf());
    let metadata = std::fs::metadata(&cache_path).ok();
    let modified = metadata
        .as_ref()
        .and_then(|metadata| metadata.modified().ok());
    let size = metadata
        .as_ref()
        .map(|metadata| metadata.len())
        .unwrap_or(0);
    let mut cache = SPEECH_VERSION_CACHE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if let Some(cached) = cache.get(&cache_path) {
        if cached.modified == modified && cached.size == size {
            return cached.version;
        }
    }

    let version = probe_speech_cpp_version(binary);
    cache.insert(
        cache_path,
        CachedSpeechCppVersion {
            modified,
            size,
            version,
        },
    );
    version
}

fn probe_speech_cpp_version(binary: &Path) -> Option<(u32, u32, u32)> {
    let mut command = Command::new(binary);
    command.arg("--version");
    let output = run_command_with_timeout(
        &mut command,
        Duration::from_secs(2),
        "speech.cpp version check",
    )
    .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let raw = format!("{stdout}\n{stderr}");
    let version_token = raw
        .split_once("speech.cpp ")?
        .1
        .split(|ch: char| ch.is_whitespace() || ch == ',')
        .next()?;
    let version_token = version_token.strip_prefix('v').unwrap_or(version_token);
    let mut parts = version_token.split('.');
    let version = (
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    );
    if parts.next().is_some() {
        return None;
    }
    Some(version)
}

fn validate_sha256_hex(raw: &str) -> Result<String, String> {
    shared_validate_sha256_hex(raw)
        .map(str::to_ascii_lowercase)
        .map_err(|_| "invalid SHA-256 digest (expected 64 hex characters)".to_string())
}

fn resolve_model_part(cfg: &Value) -> Option<CatalogPart> {
    let models = catalog_asr_models();
    shared_resolve_model_part(cfg, &models, DEFAULT_MODEL_MACOS)
}

fn resolve_part_for(which: &str, cfg: &Value) -> Option<CatalogPart> {
    let models = catalog_asr_models();
    let addons = catalog_addons();
    resolve_catalog_part(
        which,
        cfg,
        catalog_runtime_speech(),
        &models,
        &addons,
        DEFAULT_MODEL_MACOS,
    )
}

pub fn get_speech_status(data_dir: &Path, voice_config_json: &str) -> Value {
    let dir = speech_dir(data_dir);
    let cfg: Value = serde_json::from_str(voice_config_json).unwrap_or_else(|_| json!({}));
    let mid = selected_model_id(&cfg);
    let rt = catalog_runtime_speech();
    let rt_bin = find_speech_binary(&dir);
    let selected_model_path = if mid == "custom-path" {
        cfg.pointer("/whisper/modelPath")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|path| !path.is_empty())
            .map(PathBuf::from)
    } else {
        resolve_model_part(&cfg).map(|part| dir.join(part.entry))
    };
    let chibi_selected = selected_model_path.as_deref().map_or_else(
        || mid.starts_with("chibi-asr-v2"),
        |path| is_chibi_asr_v2_model(&mid, path),
    );
    let runtime_version = if chibi_selected {
        rt_bin.as_deref().and_then(speech_cpp_version)
    } else {
        None
    };
    let rt_update_required = chibi_selected
        && rt_bin.is_some()
        && runtime_version.is_none_or(|version| version < (0, 21, 0));
    let rt_installed = rt_bin.is_some() && !rt_update_required;

    let model_installed = if mid == "custom-path" {
        let mp = cfg
            .pointer("/whisper/modelPath")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        !mp.is_empty() && !mp.contains('\0') && Path::new(mp).is_file()
    } else {
        selected_model_path
            .as_ref()
            .is_some_and(|path| path.is_file())
    };

    let (reason_code, reason) = if rt_update_required {
        (
            "runtime_outdated",
            "Chibi ASR v2 requires speech.cpp v0.21.0 or later. Update the manually installed runtime from https://github.com/nyosegawa/speech.cpp/releases/tag/v0.21.0.".to_string(),
        )
    } else if rt_installed && model_installed {
        ("", String::new())
    } else if !model_installed {
        (
            "model_missing",
            "Local speech model is not installed.".to_string(),
        )
    } else {
        (
            "runtime_missing",
            "speech.cpp runtime (speech) is not installed.".to_string(),
        )
    };

    let mut rt_status = part_file_status_json(&rt_bin.unwrap_or_else(|| dir.join(&rt.entry)));
    rt_status["installed"] = json!(rt_installed);
    rt_status["updateRequired"] = json!(rt_update_required);
    if let Some((major, minor, patch)) = runtime_version {
        rt_status["installedVersion"] = json!(format!("speech.cpp {major}.{minor}.{patch}"));
    }
    let models = catalog_asr_models();
    let addons = catalog_addons();
    let views = build_catalog_views(&dir, &cfg, &models, &addons, DEFAULT_MODEL_MACOS);
    build_speech_status_json(SpeechStatusParams {
        storage_dir: &dir,
        default_model: DEFAULT_MODEL_MACOS,
        runtime_view: part_view_json_with_status(&rt, rt_status),
        models: views.models,
        addons: views.addons,
        custom: views.custom,
        runtime_installed: rt_installed,
        runtime_update_required: Some(rt_update_required),
        model_installed,
        reason,
        reason_code,
    })
}

pub fn validate_whisper_model_file(path: &Path) -> Result<Value, String> {
    if path.to_string_lossy().contains('\0') {
        return Err("invalid model path".to_string());
    }
    validate_model_file_metadata(
        path,
        1024,
        "model file is too small to be a valid GGUF/GGML model",
    )
}

pub fn prefetch_model_async(data_dir: PathBuf) {
    std::thread::spawn(move || {
        prefetch_largest_model_file(&[speech_dir(&data_dir)], &["gguf", "bin"]);
    });
}

pub fn cancel_speech_install(req_id: Option<&str>) -> bool {
    let active = RUNTIME_LOCKS
        .active_install_req_id()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let req = req_id.map(str::trim).filter(|s| !s.is_empty());
    let matches = match req {
        None => true,
        Some(id) => active.as_deref() == Some(id),
    };
    if matches && INSTALL_IN_PROGRESS.load(Ordering::Acquire) {
        INSTALL_CANCEL.store(true, Ordering::Release);
        true
    } else {
        false
    }
}

fn compute_sha256_via_shasum(path: &Path) -> Result<String, String> {
    let out = Command::new("/usr/bin/shasum")
        .args(["-a", "256"])
        .arg(path)
        .output()
        .map_err(|e| format!("shasum spawn failed: {e}"))?;
    if !out.status.success() {
        return Err("SHA-256 calculation failed".to_string());
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let hex = text.split_whitespace().next().unwrap_or("");
    validate_sha256_hex(hex)
}

pub fn install_speech_part_async(
    data_dir: PathBuf,
    req_id: String,
    which: String,
    voice_config_json: String,
    emit: Option<EmitJs>,
) {
    if INSTALL_IN_PROGRESS
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        emit_rpc_event(
            &emit,
            "speech:install",
            json!({
                "reqId": req_id,
                "state": "error",
                "done": 0,
                "total": 0,
                "message": "speech model installation already in progress",
                "code": SPEECH_BUSY,
            }),
        );
        return;
    }
    INSTALL_CANCEL.store(false, Ordering::Release);
    *RUNTIME_LOCKS
        .active_install_req_id()
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Some(req_id.clone());

    std::thread::spawn(move || {
        let _guard = InstallGuard {
            req_id: req_id.clone(),
        };
        let send = |state: &str, done: u64, total: u64, msg: &str, code: &str| {
            let mut payload = json!({
                "reqId": req_id,
                "state": state,
                "done": done,
                "total": total,
                "message": msg,
            });
            if !code.is_empty() {
                payload["code"] = json!(code);
            }
            emit_rpc_event(&emit, "speech:install", payload);
        };

        let cfg: Value = serde_json::from_str(&voice_config_json).unwrap_or_else(|_| json!({}));
        let Some(part) = resolve_part_for(&which, &cfg) else {
            send(
                "error",
                0,
                0,
                "speech component is not supported",
                SPEECH_PART_UNSUPPORTED,
            );
            return;
        };
        if part.url.is_empty() {
            send(
                "error",
                0,
                0,
                "Install or update speech.cpp manually for macOS. Chibi ASR v2 requires v0.21.0 or later: https://github.com/nyosegawa/speech.cpp/releases/tag/v0.21.0",
                SPEECH_PART_UNSUPPORTED,
            );
            return;
        }
        if !is_valid_https_download_url(&part.url) {
            send(
                "error",
                0,
                0,
                "download URL must use https://",
                SPEECH_DOWNLOAD_FAILED,
            );
            return;
        }
        let dir = speech_dir(&data_dir);
        if let Err(e) = std::fs::create_dir_all(&dir) {
            send("error", 0, 0, &e.to_string(), SPEECH_IO_FAILED);
            return;
        }

        let expected_sha = match validate_sha256_hex(&part.sha256) {
            Ok(h) => h,
            Err(e) => {
                send("error", 0, part.size, &e, SPEECH_SHA256_MISMATCH);
                return;
            }
        };

        let tmp_path = dir.join(format!(
            ".dl-{}.tmp",
            req_id.replace(['/', '\\', ':', ' '], "_")
        ));
        let mut tmp_guard = TempFileGuard::new(tmp_path.clone());
        send("progress", 0, part.size, "", "");

        let download_args = build_download_curl_args(&tmp_path, &part.url);
        let mut child = match Command::new("/usr/bin/curl")
            .args(&download_args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                send(
                    "error",
                    0,
                    part.size,
                    &format!("curl spawn failed: {e}"),
                    SPEECH_DOWNLOAD_FAILED,
                );
                return;
            }
        };

        let ok = loop {
            if INSTALL_CANCEL.load(Ordering::Acquire) {
                let _ = child.kill();
                let _ = child.wait();
                send("canceled", 0, part.size, "", "");
                return;
            }
            match child.try_wait() {
                Ok(Some(status)) => break status.success(),
                Ok(None) => {
                    let done = std::fs::metadata(&tmp_path).map(|m| m.len()).unwrap_or(0);
                    let total = part.size.max(done);
                    send("progress", done, total, "", "");
                    std::thread::sleep(Duration::from_millis(250));
                }
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    send(
                        "error",
                        0,
                        part.size,
                        &format!("download wait failed: {e}"),
                        SPEECH_DOWNLOAD_FAILED,
                    );
                    return;
                }
            }
        };

        if !ok {
            let mut err_txt = String::new();
            if let Some(mut se) = child.stderr.take() {
                use std::io::Read;
                let _ = se.read_to_string(&mut err_txt);
            }
            send(
                "error",
                0,
                part.size,
                &format!("download failed: {}", redact_url_secrets(err_txt.trim())),
                SPEECH_DOWNLOAD_FAILED,
            );
            return;
        }

        let actual_size = std::fs::metadata(&tmp_path).map(|m| m.len()).unwrap_or(0);
        let actual_sha = match compute_sha256_via_shasum(&tmp_path) {
            Ok(h) => h,
            Err(e) => {
                send(
                    "error",
                    actual_size,
                    actual_size,
                    &e,
                    SPEECH_SHA256_MISMATCH,
                );
                return;
            }
        };
        if actual_sha != expected_sha {
            send(
                "error",
                actual_size,
                actual_size,
                &format!(
                    "SHA-256 verification failed (expected={}, actual={})",
                    &expected_sha[..12],
                    &actual_sha[..12]
                ),
                SPEECH_SHA256_MISMATCH,
            );
            return;
        }

        let dest = dir.join(&part.entry);
        if let Err(e) = std::fs::rename(&tmp_path, &dest) {
            send(
                "error",
                actual_size,
                actual_size,
                &e.to_string(),
                SPEECH_IO_FAILED,
            );
            return;
        }
        tmp_guard.disarm();
        send("done", actual_size, actual_size, "", "");
    });
}

pub fn remove_speech_part(
    data_dir: &Path,
    which: &str,
    voice_config_json: &str,
) -> Result<(), String> {
    let dir = speech_dir(data_dir);
    let cfg: Value = serde_json::from_str(voice_config_json).unwrap_or_else(|_| json!({}));
    if let Some(part) = resolve_part_for(which, &cfg) {
        validate_safe_filename(&part.entry)?;
        let p = dir.join(&part.entry);
        if p.is_file() {
            std::fs::remove_file(&p).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;

    let clean = input
        .rsplit_once(";base64,")
        .map_or(input, |(_, rest)| rest);
    if clean.bytes().any(|b| b.is_ascii_whitespace()) {
        let filtered: Vec<u8> = clean.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
        STANDARD.decode(filtered).map_err(|e| e.to_string())
    } else {
        STANDARD.decode(clean.as_bytes()).map_err(|e| e.to_string())
    }
}

pub fn encode_base64(data: &[u8]) -> String {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;

    STANDARD.encode(data)
}

fn save_audio_to_temp(
    data_dir: &Path,
    audio_b64: &str,
    mime_type: &str,
) -> Result<TempFileGuard, String> {
    let bytes = decode_base64(audio_b64)?;
    save_audio_bytes_to_temp(data_dir, &bytes, mime_type)
}

pub fn save_audio_to_cache(
    data_dir: &Path,
    audio_b64: &str,
    mime_type: &str,
) -> Result<PathBuf, String> {
    let bytes = decode_base64(audio_b64)?;
    save_audio_bytes_to_cache(data_dir, &bytes, mime_type)
}

pub fn list_voice_caches(data_dir: &Path) -> Vec<VoiceCacheEntry> {
    shared_list_voice_caches(data_dir, &[])
}

pub fn resolve_confined_voice_cache_path(
    data_dir: &Path,
    cache_path: &Path,
) -> Result<PathBuf, String> {
    shared_resolve_confined_voice_cache_path(data_dir, cache_path, None)
}

pub fn keep_voice_cache_to_note_dir(
    data_dir: &Path,
    cache_path: &Path,
    note_dir: Option<&Path>,
    allowed_roots: &[PathBuf],
) -> Result<KeepVoiceCacheResult, String> {
    shared_keep_voice_cache_to_note_dir(data_dir, cache_path, note_dir, allowed_roots, None)
}

pub fn discard_voice_cache(data_dir: &Path, cache_path: &Path) -> Result<(), String> {
    shared_discard_voice_cache(data_dir, cache_path, None)
}

fn is_apple_native_audio_container(path: &Path) -> bool {
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        if matches!(
            ext.to_ascii_lowercase().as_str(),
            "mp4" | "m4a" | "aac" | "mp3" | "aiff" | "aif" | "caf"
        ) {
            return true;
        }
    }
    std::fs::File::open(path)
        .ok()
        .and_then(|mut f| {
            use std::io::Read;
            let mut hdr = [0u8; 12];
            let n = f.read(&mut hdr).ok()?;
            if n >= 8 && &hdr[4..8] == b"ftyp" {
                return Some(true);
            }
            if n >= 12
                && &hdr[0..4] == b"FORM"
                && (&hdr[8..12] == b"AIFF" || &hdr[8..12] == b"AIFC")
            {
                return Some(true);
            }
            if n >= 4 && &hdr[0..4] == b"caff" {
                return Some(true);
            }
            Some(false)
        })
        .unwrap_or(false)
}

fn transcode_to_wav_via_afconvert(
    audio_path: &Path,
    afconvert_path: &Path,
    timeout: Duration,
) -> Option<(PathBuf, TempFileGuard)> {
    transcode_to_isolated_wav("syki-afconvert", "afconvert", timeout, |tmp_wav| {
        let mut cmd = Command::new(afconvert_path);
        cmd.args(["-f", "WAVE", "-d", "LEI16@16000", "-c", "1"])
            .arg(audio_path)
            .arg(tmp_wav);
        cmd
    })
}

fn ensure_wav_input_if_needed_with_bins(
    audio_path: &Path,
    afconvert_bin: Option<&Path>,
    ffmpeg_bin: Option<&Path>,
    timeout: Duration,
) -> (PathBuf, Option<TempFileGuard>, bool) {
    if is_riff_wav_file(audio_path) {
        return (audio_path.to_path_buf(), None, true);
    }
    if let Some(afconvert_path) = afconvert_bin {
        if ffmpeg_bin.is_none() || is_apple_native_audio_container(audio_path) {
            if let Some((tmp_wav, tmp_guard)) =
                transcode_to_wav_via_afconvert(audio_path, afconvert_path, timeout)
            {
                return (tmp_wav, Some(tmp_guard), true);
            }
        }
    }
    if ffmpeg_bin.is_some() {
        return shared_ensure_wav_input_if_needed(audio_path, ffmpeg_bin, timeout);
    }
    (audio_path.to_path_buf(), None, false)
}

fn ensure_wav_input_if_needed(
    audio_path: &Path,
    timeout: Duration,
) -> (PathBuf, Option<TempFileGuard>, bool) {
    let afconvert = find_afconvert_binary();
    let ffmpeg = find_ffmpeg_binary();
    ensure_wav_input_if_needed_with_bins(
        audio_path,
        afconvert.as_deref(),
        ffmpeg.as_deref(),
        timeout,
    )
}

pub fn transcribe_local_with_config(
    data_dir: &Path,
    audio_path: &Path,
    cfg: &Value,
) -> Result<String, String> {
    let dir = speech_dir(data_dir);
    let mid = selected_model_id(cfg);
    let Some(engine) = find_speech_binary(&dir) else {
        return Err("local speech engine/model not installed".to_string());
    };
    let model_path = if mid == "custom-path" {
        PathBuf::from(
            cfg.pointer("/whisper/modelPath")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim(),
        )
    } else if let Some(part) = resolve_model_part(cfg) {
        dir.join(&part.entry)
    } else {
        return Err("local speech engine/model not installed".to_string());
    };
    if !model_path.is_file() {
        return Err("local speech engine/model not installed".to_string());
    }

    let (input_path, _cleanup_wav, wav_ready) =
        ensure_wav_input_if_needed(audio_path, Duration::from_secs(DEFAULT_FFMPEG_TIMEOUT_SECS));

    let mut cmd = Command::new(&engine);
    if let Some(parent) = engine.parent() {
        cmd.current_dir(parent);
    }
    cmd.args(build_speech_cpp_args(
        &dir,
        &mid,
        &model_path,
        &input_path,
        cfg,
        None,
    ));

    let out = {
        let _guard = RUNTIME_LOCKS
            .local_stt_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        run_command_with_timeout(
            &mut cmd,
            Duration::from_secs(DEFAULT_LOCAL_STT_TIMEOUT_SECS),
            "local speech",
        )?
    };
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        if !wav_ready {
            return Err(format!(
                "audio transcoder missing (ffmpeg required for non-WAV input): {}",
                stderr.trim()
            ));
        }
        return Err(format!("local speech failed: {}", stderr.trim()));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let text = parse_speech_json_output(&stdout);
    if text.trim().is_empty() {
        return Err(NO_SPEECH_ERROR_MSG.to_string());
    }
    Ok(text)
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn build_voice_result_payload(
    req_id: &str,
    text: &str,
    error: &str,
    cache_path: &str,
    refine_err: &str,
    refine_applied: bool,
) -> Value {
    build_voice_result_payload_with_failed_chunks(
        req_id,
        text,
        error,
        cache_path,
        refine_err,
        refine_applied,
        None,
    )
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn build_voice_result_payload_with_failed_chunks(
    req_id: &str,
    text: &str,
    error: &str,
    cache_path: &str,
    refine_err: &str,
    refine_applied: bool,
    failed_chunks: Option<&[usize]>,
) -> Value {
    syki_core::voice_error::build_voice_result_payload(
        req_id,
        text,
        error,
        None,
        is_no_speech_error(error),
        cache_path,
        refine_err,
        None,
        refine_applied,
        failed_chunks,
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ValidatedCloudBase {
    base_url: String,
    is_http_loopback: bool,
}

fn validate_cloud_base_url(raw: &str) -> Result<ValidatedCloudBase, String> {
    if raw.chars().any(char::is_control) {
        return Err(
            "invalid speech config: baseUrl must not contain control characters".to_string(),
        );
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(ValidatedCloudBase {
            base_url: DEFAULT_GEMINI_BASE_URL.to_string(),
            is_http_loopback: false,
        });
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(
            "invalid speech config: baseUrl must not contain whitespace or control characters"
                .to_string(),
        );
    }
    if trimmed.contains(['?', '#']) {
        return Err(
            "invalid speech config: baseUrl must not contain query or fragment".to_string(),
        );
    }
    let first_delim = trimmed.find(['/', '?', '#']).unwrap_or(trimmed.len());
    let Some(scheme_idx) = trimmed.find("://").filter(|&i| i < first_delim) else {
        return Err(
            "invalid speech config: baseUrl must use https:// or loopback http://".to_string(),
        );
    };
    let scheme = trimmed[..scheme_idx].to_ascii_lowercase();
    let after_scheme = &trimmed[scheme_idx + 3..];
    let authority_end = after_scheme.find('/').unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    if authority.contains('@') || authority.contains('\\') {
        return Err(
            "invalid speech config: baseUrl must not contain userinfo or invalid characters"
                .to_string(),
        );
    }
    let Some(normalized_host) = normalize_api_host(trimmed) else {
        return Err("invalid speech config: baseUrl host is invalid".to_string());
    };
    let is_http_loopback = match scheme.as_str() {
        "https" => false,
        "http" => {
            if !is_loopback_api_host(&normalized_host) {
                return Err(
                    "invalid speech config: http:// is only allowed for loopback hosts (127.0.0.1 / localhost / [::1])"
                        .to_string(),
                );
            }
            true
        }
        _ => {
            return Err(
                "invalid speech config: baseUrl only supports https:// or loopback http://"
                    .to_string(),
            );
        }
    };
    Ok(ValidatedCloudBase {
        base_url: strip_v1beta_suffix(trimmed),
        is_http_loopback,
    })
}

fn resolve_cloud_base_url(cfg: &Value) -> Result<ValidatedCloudBase, String> {
    let raw = cfg.get("baseUrl").and_then(Value::as_str).unwrap_or("");
    validate_cloud_base_url(raw)
}

fn validate_cloud_model(raw_model: &str) -> Result<String, String> {
    let trimmed = raw_model.trim();
    let stripped = trimmed.strip_prefix("models/").unwrap_or(trimmed);
    if stripped.is_empty()
        || stripped == "."
        || stripped.contains("..")
        || !stripped
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err("invalid speech config: invalid model name".to_string());
    }
    Ok(stripped.to_string())
}

fn is_valid_https_download_url(raw_url: &str) -> bool {
    if raw_url.is_empty() || raw_url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    if !raw_url.starts_with("https://") {
        return false;
    }
    normalize_api_host(raw_url).is_some()
}

fn build_download_curl_args(tmp_path: &Path, url: &str) -> Vec<String> {
    vec![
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
        tmp_path.to_string_lossy().into_owned(),
        url.to_string(),
    ]
}

fn format_curl_config_header(name: &str, value: &str) -> Result<String, String> {
    crate::curl_mac::format_curl_config_header(name, value)
        .map_err(|e| format!("invalid speech config: {e}"))
}

fn build_cloud_curl_config(api_key: &str) -> Result<String, String> {
    let mut cfg = format_curl_config_header("Content-Type", "application/json")?;
    if !api_key.is_empty() {
        cfg.push_str(&format_curl_config_header("x-goog-api-key", api_key)?);
    }
    Ok(cfg)
}

fn build_cloud_curl_args(
    validated_base: &ValidatedCloudBase,
    body_path: &Path,
    url: &str,
) -> Vec<String> {
    build_cloud_curl_args_with_timeout(validated_base, body_path, url, 180)
}

fn build_cloud_curl_args_with_timeout(
    validated_base: &ValidatedCloudBase,
    body_path: &Path,
    url: &str,
    max_time_secs: u64,
) -> Vec<String> {
    crate::curl_mac::build_post_curl_args(
        body_path,
        url,
        validated_base.is_http_loopback,
        max_time_secs,
    )
}

fn build_refine_curl_config(
    protocol: VoiceRefineProtocol,
    api_key: &str,
) -> Result<String, String> {
    let mut cfg = format_curl_config_header("Content-Type", "application/json")?;
    if !api_key.is_empty() {
        match protocol {
            VoiceRefineProtocol::Gemini => {
                cfg.push_str(&format_curl_config_header("x-goog-api-key", api_key)?);
            }
            VoiceRefineProtocol::OpenAiCompat => {
                cfg.push_str(&format_curl_config_header(
                    "Authorization",
                    &format!("Bearer {api_key}"),
                )?);
            }
        }
    }
    Ok(cfg)
}

fn write_private_cloud_request_body(data_dir: &Path, body: &[u8]) -> Result<TempFileGuard, String> {
    crate::curl_mac::write_private_request_body(data_dir, "syki-gemini-req", body)
}

fn redact_curl_error(msg: &str, api_key: &str) -> String {
    crate::curl_mac::redact_curl_error(msg, &[api_key])
}

fn resolve_cloud_api_key(data_dir: &Path, base: &str, cfg: &Value) -> Result<String, String> {
    let mut api_key = cfg
        .get("apiKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if api_key.is_empty() {
        api_key = read_fallback_gemini_key(data_dir, base);
    }
    if api_key.is_empty() && is_google_gemini_host(base) {
        return Err("Gemini API key is not set".to_string());
    }
    Ok(api_key)
}

fn transcribe_cloud_via_curl(
    data_dir: &Path,
    audio_b64: &str,
    mime_type: &str,
    cfg: &Value,
) -> Result<String, String> {
    let clean_b64 = audio_b64
        .split(";base64,")
        .last()
        .unwrap_or(audio_b64)
        .trim();
    if clean_b64.is_empty() {
        return Err("empty audio data".to_string());
    }
    let validated_base = resolve_cloud_base_url(cfg)?;
    let base = &validated_base.base_url;
    let raw_model = cfg
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("gemini-transcribe-1");
    let model = validate_cloud_model(raw_model)?;
    let api_key = resolve_cloud_api_key(data_dir, base, cfg)?;

    let api_style = cfg
        .get("apiStyle")
        .and_then(Value::as_str)
        .unwrap_or("auto")
        .trim();
    let mime_clean = mime_type.split(';').next().unwrap_or("audio/webm").trim();
    let use_interactions = should_use_interactions_api(api_style, &model);

    let (url, body) = if use_interactions {
        (
            build_interactions_url(base),
            build_interactions_transcription_body(&model, clean_b64, mime_clean, cfg),
        )
    } else {
        (
            build_generate_content_url(base, &model),
            build_generate_content_transcription_body(&model, clean_b64, mime_clean, cfg),
        )
    };

    let curl_config = build_cloud_curl_config(&api_key)?;
    let body_guard = write_private_cloud_request_body(data_dir, body.to_string().as_bytes())?;
    let curl_args = build_cloud_curl_args(&validated_base, body_guard.path(), &url);

    let mut cmd = Command::new("/usr/bin/curl");
    cmd.args(&curl_args);

    let out = run_command_with_timeout_and_stdin(
        &mut cmd,
        Some(curl_config.as_bytes()),
        Duration::from_secs(190),
        "curl",
    )?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!(
            "Gemini connection error: {}",
            syki_core::voice_error::redact_secrets(&redact_curl_error(stderr.trim(), &api_key))
        ));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let val: Value =
        serde_json::from_str(&text).map_err(|e| format!("Gemini response parse error: {e}"))?;
    if let Some(err_msg) = val.pointer("/error/message").and_then(Value::as_str) {
        let redacted = syki_core::voice_error::redact_secrets(err_msg);
        if let Some(code) = val.pointer("/error/code").and_then(Value::as_u64) {
            return Err(format!("Gemini API error ({code}): {redacted}"));
        }
        return Err(format!("Gemini API error: {redacted}"));
    }

    if use_interactions {
        return extract_interactions_text(&val);
    }

    let text = extract_generate_content_text(&val);
    if text.trim().is_empty() {
        return Err(NO_SPEECH_ERROR_MSG.to_string());
    }
    Ok(text)
}

fn transcode_compressed_to_wav_16k(
    data_dir: &Path,
    audio_bytes: &[u8],
    mime_type: &str,
    timeout: Duration,
) -> Option<Vec<u8>> {
    let src_guard = save_audio_bytes_to_temp(data_dir, audio_bytes, mime_type).ok()?;
    let (wav_path, wav_guard, wav_ready) = ensure_wav_input_if_needed(src_guard.path(), timeout);
    if !wav_ready {
        return None;
    }
    let _wav_guard = wav_guard?;
    std::fs::read(&wav_path).ok()
}

fn transcribe_cloud_bytes(
    data_dir: &Path,
    audio_bytes: &[u8],
    mime_type: &str,
    cfg: &Value,
) -> TranscriptionOutcome {
    let timeout = Duration::from_secs(DEFAULT_FFMPEG_TIMEOUT_SECS);
    transcribe_cloud_bytes_with(
        audio_bytes,
        mime_type,
        |bytes, mime| transcode_compressed_to_wav_16k(data_dir, bytes, mime, timeout),
        |bytes, mime| {
            let b64 = encode_base64(bytes);
            transcribe_cloud_via_curl(data_dir, &b64, mime, cfg)
        },
    )
}

fn transcribe_cloud(
    data_dir: &Path,
    audio_b64: &str,
    mime_type: &str,
    cfg: &Value,
) -> TranscriptionOutcome {
    let clean_b64 = audio_b64
        .rsplit_once(";base64,")
        .map_or(audio_b64, |(_, rest)| rest)
        .trim();
    if clean_b64.is_empty() {
        return TranscriptionOutcome::failure("empty audio data");
    }
    let bytes = match decode_base64(clean_b64) {
        Ok(b) => b,
        Err(e) => {
            return TranscriptionOutcome::failure(format!("failed to decode audio data: {e}"))
        }
    };
    transcribe_cloud_bytes(data_dir, &bytes, mime_type, cfg)
}

fn refine_transcript_via_curl(
    data_dir: &Path,
    transcript: &str,
    cfg: &Value,
    req: &VoiceRefineRequest,
) -> Result<String, String> {
    let validated_base = resolve_cloud_base_url(cfg)?;
    let base = &validated_base.base_url;
    let protocol = resolve_refine_protocol(cfg, base);
    let model = match protocol {
        VoiceRefineProtocol::Gemini => validate_cloud_model(&req.config.model)?,
        VoiceRefineProtocol::OpenAiCompat => {
            let trimmed = req.config.model.trim();
            if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
                return Err("invalid speech config: invalid refine model name".to_string());
            }
            trimmed.to_string()
        }
    };

    let api_key = resolve_cloud_api_key(data_dir, base, cfg)?;

    let prompt = build_refine_prompt(transcript, &req.context);
    let (url, body) = match protocol {
        VoiceRefineProtocol::Gemini => (
            build_generate_content_url(base, &model),
            build_gemini_refine_body(&prompt),
        ),
        VoiceRefineProtocol::OpenAiCompat => (
            build_openai_chat_completions_url(base),
            build_openai_refine_body(&model, &prompt),
        ),
    };

    let curl_config = build_refine_curl_config(protocol, &api_key)?;
    let body_guard = write_private_cloud_request_body(data_dir, body.to_string().as_bytes())?;
    let curl_args = build_cloud_curl_args_with_timeout(
        &validated_base,
        body_guard.path(),
        &url,
        req.config.timeout_secs,
    );

    let mut cmd = Command::new("/usr/bin/curl");
    cmd.args(&curl_args);

    let out = run_command_with_timeout_and_stdin(
        &mut cmd,
        Some(curl_config.as_bytes()),
        Duration::from_secs(req.config.timeout_secs.saturating_add(1)),
        "curl refine",
    )?;
    if !out.status.success() {
        if out.status.code() == Some(28) {
            return Err(format!(
                "Voice refinement timed out after {}s",
                req.config.timeout_secs
            ));
        }
        let stderr = String::from_utf8_lossy(&out.stderr);
        let redacted =
            syki_core::voice_error::redact_secrets(&redact_curl_error(stderr.trim(), &api_key));
        return Err(format!("Refine connection error: {redacted}"));
    }
    let body_text = String::from_utf8_lossy(&out.stdout);
    let val: Value = serde_json::from_str(&body_text)
        .map_err(|e| format!("Refine response parse error: {e}"))?;
    extract_refine_response_text(protocol, &val)
        .map_err(|e| syki_core::voice_error::redact_secrets(&redact_curl_error(&e, &api_key)))
}

pub fn apply_cloud_refinement(
    data_dir: &Path,
    cfg: &Value,
    transcript: String,
) -> VoiceRefineOutcome {
    if transcript.trim().is_empty() {
        return VoiceRefineOutcome::not_requested(transcript);
    }
    let Some(req) = parse_voice_refine_request(cfg) else {
        return VoiceRefineOutcome::not_requested(transcript);
    };
    match refine_transcript_via_curl(data_dir, &transcript, cfg, &req) {
        Ok(refined) => VoiceRefineOutcome::applied(refined),
        Err(err) => VoiceRefineOutcome::failed(transcript, err),
    }
}

pub fn apply_cloud_refinement_json(
    data_dir: &Path,
    voice_config_json: &str,
    transcript: String,
) -> VoiceRefineOutcome {
    let cfg: Value = serde_json::from_str(voice_config_json).unwrap_or_else(|_| json!({}));
    apply_cloud_refinement(data_dir, &cfg, transcript)
}

pub fn transcribe_cached_file_outcome_with_config(
    data_dir: &Path,
    cache_path: &Path,
    voice_config_json: &str,
    delete_on_success: bool,
) -> TranscriptionOutcome {
    let confined = match resolve_confined_voice_cache_path(data_dir, cache_path) {
        Ok(p) => p,
        Err(e) => return TranscriptionOutcome::failure(e),
    };
    if !confined.is_file() {
        return TranscriptionOutcome::failure("voice cache file not found");
    }
    let cfg: Value = serde_json::from_str(voice_config_json).unwrap_or_else(|_| json!({}));
    let is_local = is_local_speech_engine(&cfg);

    let mut outcome = if is_local {
        match transcribe_local_with_config(data_dir, &confined, &cfg) {
            Ok(t) => TranscriptionOutcome::success(t),
            Err(e) if should_cloud_fallback(&cfg, &e) => match std::fs::read(&confined) {
                Ok(bytes) => {
                    let mime = sniff_audio_mime(&bytes, Some(&confined));
                    transcribe_cloud_bytes(data_dir, &bytes, mime, &cfg)
                }
                Err(io) => TranscriptionOutcome::failure(io.to_string()),
            },
            Err(e) if is_no_speech_error(&e) => TranscriptionOutcome::no_speech(e),
            Err(e) => TranscriptionOutcome::failure(e),
        }
    } else {
        match std::fs::read(&confined) {
            Ok(bytes) => {
                let mime = sniff_audio_mime(&bytes, Some(&confined));
                transcribe_cloud_bytes(data_dir, &bytes, mime, &cfg)
            }
            Err(io) => TranscriptionOutcome::failure(io.to_string()),
        }
    };

    if delete_on_success && outcome.is_success() {
        let _ = std::fs::remove_file(&confined);
        let kept = confined.with_extension("kept");
        if kept.exists() {
            let _ = std::fs::remove_file(kept);
        }
        outcome.cache_path.clear();
    } else if confined.is_file() {
        outcome = outcome.with_cache_path(confined.to_string_lossy().into_owned());
    }
    outcome
}

#[allow(dead_code)]
pub fn transcribe_cached_file_with_config(
    data_dir: &Path,
    cache_path: &Path,
    voice_config_json: &str,
    delete_on_success: bool,
) -> Result<String, String> {
    transcribe_cached_file_outcome_with_config(
        data_dir,
        cache_path,
        voice_config_json,
        delete_on_success,
    )
    .into_result()
}

pub fn transcribe_cached_file_outcome_json(
    data_dir: &Path,
    cache_path: &Path,
    voice_config_json: &str,
) -> Result<Value, String> {
    let confined = resolve_confined_voice_cache_path(data_dir, cache_path)?;
    let outcome =
        transcribe_cached_file_outcome_with_config(data_dir, &confined, voice_config_json, false);
    Ok(outcome.to_transcribe_cache_payload())
}

pub fn transcribe_audio_async(
    data_dir: PathBuf,
    req_id: String,
    audio_b64: String,
    mime_type: String,
    voice_config_json: String,
    emit: Option<EmitJs>,
) {
    std::thread::spawn(move || {
        let cfg: Value = serde_json::from_str(&voice_config_json).unwrap_or_else(|_| json!({}));
        let is_local = is_local_speech_engine(&cfg);
        let no_cache = cfg.get("noCache").and_then(Value::as_bool).unwrap_or(false);

        let mut outcome = if is_local {
            if no_cache {
                match save_audio_to_temp(&data_dir, &audio_b64, &mime_type) {
                    Ok(guard) => {
                        match transcribe_local_with_config(&data_dir, guard.path(), &cfg) {
                            Ok(t) => TranscriptionOutcome::success(t),
                            Err(e) if should_cloud_fallback(&cfg, &e) => {
                                transcribe_cloud(&data_dir, &audio_b64, &mime_type, &cfg)
                            }
                            Err(e) if is_no_speech_error(&e) => TranscriptionOutcome::no_speech(e),
                            Err(e) => TranscriptionOutcome::failure(e),
                        }
                    }
                    Err(e) => TranscriptionOutcome::failure(e),
                }
            } else {
                match save_audio_to_cache(&data_dir, &audio_b64, &mime_type) {
                    Ok(p) => {
                        let mut guard = TempFileGuard::new(p.clone());
                        let mut out = match transcribe_local_with_config(&data_dir, &p, &cfg) {
                            Ok(t) => TranscriptionOutcome::success(t),
                            Err(e) if should_cloud_fallback(&cfg, &e) => {
                                transcribe_cloud(&data_dir, &audio_b64, &mime_type, &cfg)
                            }
                            Err(e) if is_no_speech_error(&e) => TranscriptionOutcome::no_speech(e),
                            Err(e) => TranscriptionOutcome::failure(e),
                        };
                        if !out.is_success() {
                            guard.disarm();
                            if p.is_file() {
                                out.cache_path = p.to_string_lossy().into_owned();
                            }
                        }
                        out
                    }
                    Err(e) => TranscriptionOutcome::failure(e),
                }
            }
        } else {
            let mut out = transcribe_cloud(&data_dir, &audio_b64, &mime_type, &cfg);
            if !out.is_success() && !no_cache {
                if let Ok(p) = save_audio_to_cache(&data_dir, &audio_b64, &mime_type) {
                    if p.is_file() {
                        out.cache_path = p.to_string_lossy().into_owned();
                    }
                }
            }
            out
        };

        if outcome.is_success() {
            let refined =
                apply_cloud_refinement(&data_dir, &cfg, std::mem::take(&mut outcome.text));
            outcome.text = refined.text;
            outcome.refine_err = refined.refine_err;
            outcome.refine_applied = refined.refine_applied;
        }
        if no_cache || outcome.is_success() {
            outcome.cache_path.clear();
        }
        emit_rpc_event(
            &emit,
            "voice:result",
            outcome.to_voice_result_payload(&req_id, ""),
        );
    });
}

#[cfg(test)]
pub fn retry_voice_cache_async(
    data_dir: PathBuf,
    req_id: String,
    confined: PathBuf,
    voice_config_json: String,
    emit: Option<EmitJs>,
) {
    std::thread::spawn(move || {
        let (text, error, result_cache_path, refine_err, refine_applied) =
            match transcribe_cached_file_with_config(&data_dir, &confined, &voice_config_json, true)
            {
                Ok(t) => {
                    let refined = apply_cloud_refinement_json(&data_dir, &voice_config_json, t);
                    (
                        refined.text,
                        String::new(),
                        String::new(),
                        refined.refine_err,
                        refined.refine_applied,
                    )
                }
                Err(e) => {
                    let preserved = if confined.is_file() {
                        confined.to_string_lossy().into_owned()
                    } else {
                        String::new()
                    };
                    (String::new(), e, preserved, String::new(), false)
                }
            };
        emit_rpc_event(
            &emit,
            "voice:result",
            build_voice_result_payload(
                &req_id,
                &text,
                &error,
                &result_cache_path,
                &refine_err,
                refine_applied,
            ),
        );
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn tmp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let d = std::env::temp_dir().join(format!("syki-mac-speech-{prefix}-{nanos}"));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn install_fake_speech_binary(data_dir: &Path, version: &str) {
        use std::os::unix::fs::PermissionsExt;

        let dir = speech_dir(data_dir);
        std::fs::create_dir_all(&dir).unwrap();
        let binary = dir.join("speech");
        std::fs::write(
            &binary,
            format!("#!/bin/sh\nprintf '%s\\n' 'speech.cpp {version}, test runtime'\n"),
        )
        .unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    #[test]
    fn base64_roundtrip_and_data_url_prefix() {
        let samples = [b"".as_slice(), b"a", b"ab", b"abc", b"hello syki mac!"];
        for s in samples {
            let enc = encode_base64(s);
            let dec = decode_base64(&enc).unwrap();
            assert_eq!(dec, s);
        }
        let dec = decode_base64("data:audio/webm;base64,aGVsbG8=").unwrap();
        assert_eq!(dec, b"hello");
        let dec_ws = decode_base64("data:audio/webm;base64, aGVs\r\n bG8=\t").unwrap();
        assert_eq!(dec_ws, b"hello");
        assert!(decode_base64("not!valid!base64").is_err());
    }

    #[test]
    fn speech_status_reports_macos_runtime_and_haas_models() {
        let dir = tmp_dir("status");
        let st = get_speech_status(&dir, r#"{"whisper":{"model":"haas-ja-v1.5-q8_0"}}"#);
        assert_eq!(st["supported"], true);
        assert_eq!(st["defaultModel"], "chibi-asr-v2-q8_0");
        assert_eq!(st["runtime"]["part"]["id"], "speech-runtime-macos-arm64");
        let models = st["models"].as_array().unwrap();
        assert!(models
            .iter()
            .any(|m| m["part"]["id"] == "haas-ja-v1.5-q8_0"));
        assert!(models
            .iter()
            .any(|m| m["part"]["id"] == "haas-ja-v1.0-q8_0"));
        assert_eq!(st["local"]["reasonCode"], "model_missing");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn speech_status_defaults_to_chibi_asr_v2_and_lists_it() {
        let dir = tmp_dir("chibi-default-status");
        let st = get_speech_status(&dir, "{}");
        assert_eq!(st["defaultModel"], "chibi-asr-v2-q8_0");
        assert!(st["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|model| model["part"]["id"] == "chibi-asr-v2-q8_0"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn chibi_marks_speech_cpp_v020_outdated_but_keeps_haas_compatible() {
        let data_dir = tmp_dir("chibi-old-runtime");
        let speech_dir = speech_dir(&data_dir);
        std::fs::create_dir_all(&speech_dir).unwrap();
        install_fake_speech_binary(&data_dir, "0.20.0");
        std::fs::write(speech_dir.join("chibi-asr-25M-v2-Q8_0.gguf"), [1u8; 1024]).unwrap();

        let chibi = get_speech_status(&data_dir, "{}");
        assert_eq!(chibi["local"]["reasonCode"], "runtime_outdated");
        assert_eq!(chibi["local"]["runtimeInstalled"], false);
        assert_eq!(chibi["local"]["runtimeUpdateRequired"], true);
        assert_eq!(chibi["runtime"]["status"]["installed"], false);
        assert_eq!(chibi["runtime"]["status"]["updateRequired"], true);
        assert!(chibi["local"]["reason"]
            .as_str()
            .unwrap()
            .contains("v0.21.0 or later"));

        std::fs::write(speech_dir.join("Haas-629M-ja-v1.5-Q8_0.gguf"), [1u8; 1024]).unwrap();
        let haas = get_speech_status(&data_dir, r#"{"whisper":{"model":"haas-ja-v1.5-q8_0"}}"#);
        assert_eq!(haas["local"]["ready"], true);
        assert_eq!(haas["local"]["runtimeUpdateRequired"], false);
        let _ = std::fs::remove_dir_all(data_dir);
    }

    #[test]
    fn chibi_accepts_speech_cpp_v021_and_newer() {
        let data_dir = tmp_dir("chibi-current-runtime");
        let speech_dir = speech_dir(&data_dir);
        std::fs::create_dir_all(&speech_dir).unwrap();
        install_fake_speech_binary(&data_dir, "0.21.0");
        std::fs::write(speech_dir.join("chibi-asr-25M-v2-Q8_0.gguf"), [1u8; 1024]).unwrap();

        let status = get_speech_status(&data_dir, "{}");
        assert_eq!(status["local"]["ready"], true);
        assert_eq!(status["runtime"]["status"]["installed"], true);
        assert_eq!(
            status["runtime"]["status"]["installedVersion"],
            "speech.cpp 0.21.0"
        );
        let _ = std::fs::remove_dir_all(data_dir);
    }

    #[test]
    fn custom_chibi_path_and_url_require_speech_cpp_v021() {
        let data_dir = tmp_dir("custom-chibi-old-runtime");
        let speech_dir = speech_dir(&data_dir);
        std::fs::create_dir_all(&speech_dir).unwrap();
        install_fake_speech_binary(&data_dir, "0.20.0");

        let custom_path = data_dir.join("private-model.gguf");
        std::fs::write(&custom_path, [1u8; 1024]).unwrap();
        let mut sidecar = custom_path.as_os_str().to_os_string();
        sidecar.push(".json");
        std::fs::write(
            PathBuf::from(sidecar),
            r#"{"architecture":"chibi-asr-v2","version":"v2"}"#,
        )
        .unwrap();
        let custom_path_status = get_speech_status(
            &data_dir,
            &json!({
                "whisper": {
                    "model": "custom-path",
                    "modelPath": custom_path.to_string_lossy()
                }
            })
            .to_string(),
        );
        assert_eq!(
            custom_path_status["local"]["reasonCode"],
            "runtime_outdated"
        );
        assert_eq!(custom_path_status["local"]["runtimeUpdateRequired"], true);

        let model_file = "chibi-asr-25M-v2-Q8_0.gguf";
        std::fs::write(speech_dir.join(model_file), [1u8; 1024]).unwrap();
        let custom_url_status = get_speech_status(
            &data_dir,
            &json!({
                "whisper": {
                    "model": "custom-url",
                    "customUrl": format!("https://example.com/{model_file}")
                }
            })
            .to_string(),
        );
        assert_eq!(custom_url_status["local"]["reasonCode"], "runtime_outdated");
        assert_eq!(custom_url_status["local"]["runtimeUpdateRequired"], true);
        let _ = std::fs::remove_dir_all(data_dir);
    }

    #[test]
    fn speech_version_probe_is_cached_until_executable_metadata_changes() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tmp_dir("speech-version-cache");
        let binary = dir.join("speech");
        let counter = dir.join("probes.txt");
        let write_binary = |version: &str, suffix: &str| {
            std::fs::write(
                &binary,
                format!(
                    "#!/bin/sh\necho probe >> '{}'\nprintf 'speech.cpp {version}, test\\n'\n{suffix}",
                    counter.display()
                ),
            )
            .unwrap();
            std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        };

        write_binary("0.21.0", "");
        assert_eq!(speech_cpp_version(&binary), Some((0, 21, 0)));
        assert_eq!(speech_cpp_version(&binary), Some((0, 21, 0)));
        assert_eq!(
            std::fs::read_to_string(&counter).unwrap().lines().count(),
            1
        );

        write_binary("0.22.0", "# changed file stamp and size\n");
        assert_eq!(speech_cpp_version(&binary), Some((0, 22, 0)));
        assert_eq!(
            std::fs::read_to_string(&counter).unwrap().lines().count(),
            2
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn parse_speech_json_output_and_haas_v15_flags() {
        use syki_core::speech::runner::haas_v15_extra_args;
        assert_eq!(
            parse_speech_json_output(r#"{"text":"","stop":"complete"}"#),
            ""
        );
        assert_eq!(
            parse_speech_json_output(r#"{"text":"こんにちは"}"#),
            "こんにちは"
        );
        assert_eq!(
            parse_speech_json_output(r#"{"regions":[{"text":"一行"},{"text":"二行"}]}"#),
            "一行\n二行"
        );
        let v10 = haas_v15_extra_args(
            "haas-ja-v1.0-q8_0",
            Path::new("Haas-616M-ja-v1.0-Q8_0.gguf"),
            &json!({"whisper":{"transcriptMode":"intended"}}),
        );
        assert!(v10.is_empty());
        let v15 = haas_v15_extra_args(
            "haas-ja-v1.5-q8_0",
            Path::new("Haas-629M-ja-v1.5-Q8_0.gguf"),
            &json!({"whisper":{"transcriptMode":"intended"}}),
        );
        assert_eq!(v15, vec!["--transcript-mode", "intended"]);
    }

    #[test]
    fn voice_cache_lifecycle_and_confinement() {
        let dir = tmp_dir("cache");
        let p = save_audio_to_cache(&dir, "aGVsbG8=", "audio/wav").unwrap();
        assert!(p.is_file());
        keep_voice_cache_to_note_dir(&dir, &p, None, &[]).unwrap();
        let list = list_voice_caches(&dir);
        assert_eq!(list.len(), 1);
        assert!(list[0].kept);
        let outside = dir.join("outside.wav");
        std::fs::write(&outside, b"no").unwrap();
        assert!(discard_voice_cache(&dir, &outside).is_err());
        assert!(outside.is_file());
        discard_voice_cache(&dir, &p).unwrap();
        assert!(list_voice_caches(&dir).is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn resolve_cloud_api_key_enforces_google_host_and_allows_empty_custom_host() {
        let dir = tmp_dir("cloud-api-key");

        let explicit = resolve_cloud_api_key(
            &dir,
            DEFAULT_GEMINI_BASE_URL,
            &json!({"apiKey": "  AIza-explicit  "}),
        )
        .unwrap();
        assert_eq!(explicit, "AIza-explicit");

        let err = resolve_cloud_api_key(&dir, DEFAULT_GEMINI_BASE_URL, &json!({})).unwrap_err();
        assert_eq!(err, "Gemini API key is not set");

        let custom = resolve_cloud_api_key(&dir, "http://127.0.0.1:8080/v1", &json!({})).unwrap();
        assert_eq!(custom, "");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn build_voice_result_payload_emits_structured_codes_and_redacts() {
        let ns =
            build_voice_result_payload("mac-1", "", "話し声が検出されませんでした", "", "", false);
        assert_eq!(ns["errorCode"], syki_core::voice_error::SPEECH_NO_SPEECH);
        assert_eq!(ns["noSpeech"], json!(true));
        assert_eq!(ns["refineApplied"], json!(false));

        let auth = build_voice_result_payload(
            "mac-2",
            "",
            "Gemini APIエラー (401): bad key AIzaSyAbCdEfGhIjKlMnOpQrStUv1234\nmore",
            "/tmp/mac.wav",
            "",
            false,
        );
        assert_eq!(auth["errorCode"], syki_core::voice_error::SPEECH_CLOUD_AUTH);
        let err = auth["error"].as_str().unwrap();
        assert!(!err.contains('\n'));
        assert!(!err.contains("AIzaSyAbCdEfGhIjKlMnOpQrStUv1234"));

        let rate = build_voice_result_payload(
            "mac-3",
            "",
            "Gemini APIエラー (429): RESOURCE_EXHAUSTED",
            "",
            "",
            false,
        );
        assert_eq!(
            rate["errorCode"],
            syki_core::voice_error::SPEECH_CLOUD_RATE_LIMIT
        );

        let transport = build_voice_result_payload(
            "mac-4",
            "",
            "Gemini接続エラー: curl failed Bearer tok_1234567890",
            "",
            "",
            false,
        );
        assert_eq!(
            transport["errorCode"],
            syki_core::voice_error::SPEECH_CLOUD_TRANSPORT
        );
        assert!(!transport["error"]
            .as_str()
            .unwrap()
            .contains("tok_1234567890"));
    }

    #[test]
    fn voice_result_payload_sets_no_speech_flag_only_for_no_speech_errors() {
        let empty = build_voice_result_payload(
            "voice_abcd",
            "",
            "話し声が検出されませんでした",
            "",
            "",
            false,
        );
        assert_eq!(empty["reqId"], "voice_abcd");
        assert_eq!(empty["noSpeech"], true);

        let cloud_empty =
            build_voice_result_payload("voice_efgh", "", "文字起こし結果が空でした", "", "", false);
        assert_eq!(cloud_empty["noSpeech"], true);

        let ok = build_voice_result_payload("voice_ok01", "hello", "", "", "", true);
        assert!(ok.get("noSpeech").is_none());
        assert_eq!(ok["refineApplied"], json!(true));

        let hard_err = build_voice_result_payload(
            "voice_err1",
            "",
            "Gemini APIエラー: 500 internal",
            "/tmp/cache.wav",
            "",
            false,
        );
        assert!(hard_err.get("noSpeech").is_none());
    }

    #[test]
    fn validate_cloud_base_url_enforces_scheme_loopback_and_hygiene() {
        let default_base = validate_cloud_base_url("").unwrap();
        assert_eq!(default_base.base_url, DEFAULT_GEMINI_BASE_URL);
        assert!(!default_base.is_http_loopback);

        let gemini =
            validate_cloud_base_url("https://generativelanguage.googleapis.com/v1beta/").unwrap();
        assert_eq!(gemini.base_url, DEFAULT_GEMINI_BASE_URL);
        assert!(!gemini.is_http_loopback);

        for loopback in [
            "http://127.0.0.1:8080/v1beta",
            "http://localhost:3000",
            "http://[::1]:8080/",
            "http://localhost",
        ] {
            let v = validate_cloud_base_url(loopback)
                .unwrap_or_else(|e| panic!("expected loopback {loopback} to succeed: {e}"));
            assert!(v.is_http_loopback, "expected loopback flag for {loopback}");
        }

        for rejected in [
            "file:///etc/passwd",
            "ftp://example.com/v1",
            "http://example.com/v1",
            "http://127.0.0.1.evil.example/v1",
            "http://localhost.evil.example/v1",
            "https://user:pass@generativelanguage.googleapis.com",
            "https://generativelanguage.googleapis.com\nX-Injected: 1",
            "https://generativelanguage.googleapis.com\r/v1",
            "https://example.com/bad path",
            "https://example.com/v1?key=abc",
            "https://example.com/v1#frag",
            "generativelanguage.googleapis.com",
        ] {
            assert!(
                validate_cloud_base_url(rejected).is_err(),
                "expected baseUrl to be rejected: {rejected:?}"
            );
        }
    }

    #[test]
    fn validate_cloud_model_allowlist_and_pre_curl_rejection() {
        assert_eq!(
            validate_cloud_model("gemini-2.5-flash").unwrap(),
            "gemini-2.5-flash"
        );
        assert_eq!(
            validate_cloud_model("models/gemini-3.5-transcribe_v1").unwrap(),
            "gemini-3.5-transcribe_v1"
        );

        for bad_model in [
            "",
            "models/",
            ".",
            "..",
            "../other",
            "foo..bar",
            "a/b",
            "gemini?key=1",
            "gemini#frag",
            "gemini flash",
            "gemini\nflash",
        ] {
            assert!(
                validate_cloud_model(bad_model).is_err(),
                "expected model to be rejected: {bad_model:?}"
            );
        }

        // Verify transcribe_cloud_via_curl rejects invalid URLs and models before spawning curl.
        let dir = tmp_dir("pre-curl-reject");
        for bad_cfg in [
            json!({ "baseUrl": "file:///etc/passwd", "model": "gemini-2.5-flash" }),
            json!({ "baseUrl": "http://example.com", "model": "gemini-2.5-flash" }),
            json!({ "baseUrl": "https://example.com", "model": "../secret" }),
            json!({ "baseUrl": "https://example.com", "model": "a/b" }),
            json!({ "baseUrl": "https://example.com", "model": "a?b" }),
            json!({ "baseUrl": "https://example.com", "model": "a#b" }),
        ] {
            let err = transcribe_cloud_via_curl(&dir, "aGVsbG8=", "audio/webm", &bad_cfg)
                .expect_err("expected invalid config to fail before curl");
            assert!(
                !err.contains("curl spawn failed"),
                "should reject before spawning curl, got: {err}"
            );
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn cloud_curl_args_and_stdin_config_isolate_keys_and_prevent_injection() {
        let https_base = validate_cloud_base_url(DEFAULT_GEMINI_BASE_URL).unwrap();
        let args = build_cloud_curl_args(
            &https_base,
            Path::new("/tmp/req.json"),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
        );
        assert!(!args.iter().any(|a| a.contains("x-goog-api-key")));
        assert!(!args.iter().any(|a| a == "-H" || a == "--header"));
        assert!(args.windows(2).any(|w| w == ["--config", "-"]));
        assert!(args.windows(2).any(|w| w == ["--max-redirs", "0"]));
        assert!(args.windows(2).any(|w| w == ["--proto", "=https"]));
        assert!(args.windows(2).any(|w| w == ["--proto-redir", "=https"]));

        let loopback_base = validate_cloud_base_url("http://127.0.0.1:8080").unwrap();
        let loopback_args = build_cloud_curl_args(
            &loopback_base,
            Path::new("/tmp/req.json"),
            "http://127.0.0.1:8080/v1beta/models/gemini-2.5-flash:generateContent",
        );
        assert!(loopback_args
            .windows(2)
            .any(|w| w == ["--proto", "=http,https"]));
        assert!(loopback_args
            .windows(2)
            .any(|w| w == ["--proto-redir", "=http,https"]));
        assert!(loopback_args.windows(2).any(|w| w == ["--max-redirs", "0"]));

        // Stdin config escapes quotes/backslashes and rejects control characters.
        let cfg = build_cloud_curl_config(r#"key"with\special"#).unwrap();
        assert!(cfg.contains("header = \"Content-Type: application/json\"\n"));
        assert!(cfg.contains("header = \"x-goog-api-key: key\\\"with\\\\special\"\n"));
        assert!(build_cloud_curl_config("bad\nurl = file:///etc/passwd").is_err());
        assert!(build_cloud_curl_config("bad\rkey").is_err());
        assert!(build_cloud_curl_config("bad\0key").is_err());
    }

    #[test]
    fn download_curl_args_enforce_https_only_and_redirects() {
        let args = build_download_curl_args(
            Path::new("/tmp/model.tmp"),
            "https://example.com/model.gguf",
        );
        assert!(args.windows(2).any(|w| w == ["--proto", "=https"]));
        assert!(args.windows(2).any(|w| w == ["--proto-redir", "=https"]));
        assert!(is_valid_https_download_url(
            "https://huggingface.co/model.gguf"
        ));
        assert!(!is_valid_https_download_url(
            "http://huggingface.co/model.gguf"
        ));
        assert!(!is_valid_https_download_url(
            "https://huggingface.co/model.gguf\n--next"
        ));
    }

    #[test]
    fn private_cloud_request_body_uses_0700_dir_and_0600_file_permissions() {
        let dir = tmp_dir("private-req");
        let payload = br#"{"contents":[]}"#;
        let body_path = {
            let guard = write_private_cloud_request_body(&dir, payload).unwrap();
            let p = guard.path().to_path_buf();
            assert!(p.starts_with(speech_dir(&dir).join("tmp")));
            assert_eq!(std::fs::read(&p).unwrap(), payload);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let dir_mode = std::fs::metadata(p.parent().unwrap())
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777;
                let file_mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
                assert_eq!(dir_mode, 0o700, "tmp dir should be 0700");
                assert_eq!(file_mode, 0o600, "request body file should be 0600");
            }
            p
        };
        assert!(!body_path.exists(), "TempFileGuard should delete file");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn private_cloud_request_body_rejects_symlinked_tmp_dir() {
        let dir = tmp_dir("private-req-symlink");
        let outside = tmp_dir("private-req-outside");
        let speech_root = speech_dir(&dir);
        std::fs::create_dir_all(&speech_root).unwrap();
        let symlink_tmp = speech_root.join("tmp");
        std::os::unix::fs::symlink(&outside, &symlink_tmp).unwrap();

        let err = write_private_cloud_request_body(&dir, br#"{"contents":[]}"#)
            .expect_err("symlinked speech/tmp directory must be rejected");
        assert!(
            err.contains("symlink"),
            "error should mention symlink rejection, got: {err}"
        );
        assert!(
            std::fs::read_dir(&outside).unwrap().next().is_none(),
            "no request body file should be written through symlinked tmp dir"
        );

        let _ = std::fs::remove_dir_all(dir);
        let _ = std::fs::remove_dir_all(outside);
    }

    #[test]
    fn redact_curl_error_strips_api_keys_userinfo_and_query_secrets() {
        let raw = "curl: (7) Failed to connect to https://user:pw@proxy.example/v1?key=AIzaQuery1&api_key=ApiKey2&mode=fast\n> x-goog-api-key: AIzaHeader3\nraw AIzaSecret4";
        let redacted = redact_curl_error(raw, "AIzaSecret4");
        for leaked in [
            "user:pw",
            "AIzaQuery1",
            "ApiKey2",
            "AIzaHeader3",
            "AIzaSecret4",
        ] {
            assert!(
                !redacted.contains(leaked),
                "stderr leaked {leaked}: {redacted}"
            );
        }
        assert!(redacted.contains("mode=fast"));
    }

    #[test]
    fn transcribe_cached_file_outcome_json_rejects_outside_and_structures_missing_file() {
        let dir = tmp_dir("outcome-json");
        let outside = dir.join("outside.wav");
        std::fs::write(&outside, b"RIFF").unwrap();
        assert!(
            transcribe_cached_file_outcome_json(&dir, &outside, "{}").is_err(),
            "outside path must be rejected"
        );

        let cache_dir = syki_core::speech::voice_cache::voice_cache_dir(&dir);
        std::fs::create_dir_all(&cache_dir).unwrap();
        let missing = cache_dir.join("missing.wav");
        let payload = transcribe_cached_file_outcome_json(&dir, &missing, "{}")
            .expect("missing confined cache returns structured failure outcome");
        assert_eq!(payload["text"], json!(""));
        assert_eq!(payload["partial"], json!(false));
        assert_eq!(payload["noSpeech"], json!(false));
        assert!(!payload["error"].as_str().unwrap_or("").is_empty());
        assert_eq!(payload["failedChunks"], json!([]));
        assert_eq!(payload["cachePath"], json!(""));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn ensure_wav_input_uses_afconvert_for_mp4_without_ffmpeg_and_cleans_up() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tmp_dir("afconvert-mp4");
        let src = dir.join("dictation.mp4");
        std::fs::write(&src, b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom").unwrap();

        let args_log = dir.join("afconvert-args.txt");
        let stub_afconvert = dir.join("stub-afconvert.sh");
        let script = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"{}\"\nfor last; do true; done\nprintf 'RIFF0000WAVEfmt ' > \"$last\"\n",
            args_log.display()
        );
        std::fs::write(&stub_afconvert, script).unwrap();
        std::fs::set_permissions(&stub_afconvert, std::fs::Permissions::from_mode(0o700)).unwrap();

        let (out_path, out_dir) = {
            let (out_path, guard, ready) = ensure_wav_input_if_needed_with_bins(
                &src,
                Some(&stub_afconvert),
                None,
                Duration::from_secs(5),
            );
            assert!(ready, "afconvert transcode should succeed without ffmpeg");
            let guard = guard.expect("afconvert output should be guarded by TempFileGuard");
            assert_eq!(guard.path(), out_path.as_path());

            let out_dir = out_path.parent().unwrap().to_path_buf();
            let dir_mode = std::fs::symlink_metadata(&out_dir)
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            let file_mode = std::fs::symlink_metadata(&out_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700, "afconvert work dir must be 0700");
            assert_eq!(file_mode, 0o600, "transcoded wav must be 0600");

            let logged: Vec<String> = std::fs::read_to_string(&args_log)
                .unwrap()
                .lines()
                .map(str::to_string)
                .collect();
            assert_eq!(
                logged,
                vec![
                    "-f".to_string(),
                    "WAVE".to_string(),
                    "-d".to_string(),
                    "LEI16@16000".to_string(),
                    "-c".to_string(),
                    "1".to_string(),
                    src.to_string_lossy().into_owned(),
                    out_path.to_string_lossy().into_owned(),
                ]
            );
            (out_path, out_dir)
        };

        assert!(!out_path.exists(), "temp wav must be removed on drop");
        assert!(!out_dir.exists(), "temp work dir must be removed on drop");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn ensure_wav_input_falls_back_to_ffmpeg_for_webm_and_returns_unready_without_transcoder() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tmp_dir("afconvert-fallback");
        let webm = dir.join("clip.webm");
        std::fs::write(&webm, b"\x1a\x45\xdf\xa3").unwrap();

        let failing_afconvert = dir.join("failing-afconvert.sh");
        std::fs::write(&failing_afconvert, "#!/bin/sh\nexit 1\n").unwrap();
        std::fs::set_permissions(&failing_afconvert, std::fs::Permissions::from_mode(0o700))
            .unwrap();

        let stub_ffmpeg = dir.join("stub-ffmpeg.sh");
        std::fs::write(
            &stub_ffmpeg,
            "#!/bin/sh\nfor last; do true; done\nprintf 'RIFF0000WAVEfmt ' > \"$last\"\n",
        )
        .unwrap();
        std::fs::set_permissions(&stub_ffmpeg, std::fs::Permissions::from_mode(0o700)).unwrap();

        // WebM with failing afconvert and working ffmpeg falls back to ffmpeg.
        let (resolved_fb, guard_fb, ready_fb) = ensure_wav_input_if_needed_with_bins(
            &webm,
            Some(&failing_afconvert),
            Some(&stub_ffmpeg),
            Duration::from_secs(5),
        );
        assert!(ready_fb, "ffmpeg fallback should transcode WebM");
        assert_ne!(resolved_fb, webm);
        drop(guard_fb);
        assert!(!resolved_fb.exists());

        // WebM with failing afconvert and no ffmpeg returns wav_ready = false.
        let (resolved_miss, guard_miss, ready_miss) = ensure_wav_input_if_needed_with_bins(
            &webm,
            Some(&failing_afconvert),
            None,
            Duration::from_secs(5),
        );
        assert_eq!(resolved_miss, webm);
        assert!(guard_miss.is_none());
        assert!(!ready_miss);

        // Apple-native container (.m4a) tries afconvert first, then falls back to ffmpeg if afconvert fails.
        let m4a = dir.join("voice.m4a");
        std::fs::write(&m4a, b"\x00\x00\x00\x18ftypM4A ").unwrap();
        let (resolved_m4a, guard_m4a, ready_m4a) = ensure_wav_input_if_needed_with_bins(
            &m4a,
            Some(&failing_afconvert),
            Some(&stub_ffmpeg),
            Duration::from_secs(5),
        );
        assert!(ready_m4a, "ffmpeg fallback should handle failed afconvert");
        assert_ne!(resolved_m4a, m4a);
        drop(guard_m4a);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn speech_mac_errors_classify_to_structured_codes() {
        let missing_tc = build_voice_result_payload(
            "mac-tc",
            "",
            "audio transcoder missing (ffmpeg required for non-WAV input): unsupported format",
            "",
            "",
            false,
        );
        assert_eq!(
            missing_tc["errorCode"],
            syki_core::voice_error::SPEECH_TRANSCODER_MISSING
        );

        let bad_url_err = validate_cloud_base_url("http://example.com").unwrap_err();
        let bad_url_payload =
            build_voice_result_payload("mac-cfg1", "", &bad_url_err, "", "", false);
        assert_eq!(
            bad_url_payload["errorCode"],
            syki_core::voice_error::SPEECH_CONFIG_INVALID
        );

        let bad_model_err = validate_cloud_model("../secret").unwrap_err();
        let bad_model_payload =
            build_voice_result_payload("mac-cfg2", "", &bad_model_err, "", "", false);
        assert_eq!(
            bad_model_payload["errorCode"],
            syki_core::voice_error::SPEECH_CONFIG_INVALID
        );

        let bad_hdr_err = format_curl_config_header("X-Test", "bad\nval").unwrap_err();
        let bad_hdr_payload =
            build_voice_result_payload("mac-cfg3", "", &bad_hdr_err, "", "", false);
        assert_eq!(
            bad_hdr_payload["errorCode"],
            syki_core::voice_error::SPEECH_CONFIG_INVALID
        );

        let cache_payload = build_voice_result_payload(
            "mac-cache",
            "",
            "voice cache file not found",
            "",
            "",
            false,
        );
        assert_eq!(
            cache_payload["errorCode"],
            syki_core::voice_error::SPEECH_CACHE_NOT_FOUND
        );
    }

    #[test]
    fn cloud_refinement_via_curl_handles_success_timeout_failure_and_local_engine() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        fn spawn_one_shot_refine_server(
            status_line: &'static str,
            body: &'static str,
            delay: Duration,
        ) -> (String, std::thread::JoinHandle<String>) {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
            let addr = listener.local_addr().expect("local_addr");
            let handle = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().expect("accept");
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut req_buf = Vec::new();
                let mut tmp = [0u8; 2048];
                let mut expected_len: Option<usize> = None;
                let mut header_end: Option<usize> = None;
                while let Ok(n) = stream.read(&mut tmp) {
                    if n == 0 {
                        break;
                    }
                    req_buf.extend_from_slice(&tmp[..n]);
                    if header_end.is_none() {
                        if let Some(pos) = req_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = Some(pos + 4);
                            let head = String::from_utf8_lossy(&req_buf[..pos]);
                            for line in head.lines() {
                                if let Some((k, v)) = line.split_once(':') {
                                    if k.trim().eq_ignore_ascii_case("content-length") {
                                        expected_len = v.trim().parse::<usize>().ok();
                                    }
                                }
                            }
                        }
                    }
                    if let (Some(h_end), Some(cl)) = (header_end, expected_len) {
                        if req_buf.len() >= h_end + cl {
                            break;
                        }
                    }
                }
                if !delay.is_zero() {
                    std::thread::sleep(delay);
                }
                let resp = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
                String::from_utf8_lossy(&req_buf).into_owned()
            });
            (format!("http://{addr}"), handle)
        }

        let dir = tmp_dir("mac-refine");

        // 1. Success: rewrites Japanese selection and sets refineApplied: true.
        let (ok_base, ok_handle) = spawn_one_shot_refine_server(
            "200 OK",
            r#"{"candidates":[{"content":{"parts":[{"text":"- 議事録の要点をまとめる"}]}}]}"#,
            Duration::ZERO,
        );
        let ok_cfg = json!({
            "baseUrl": ok_base,
            "apiKey": "AIzaSyMacRefineSecret1234567890",
            "refine": { "enabled": true, "model": "gemini-flash-lite-latest", "timeoutSec": 5 },
            "refineContext": { "line": "議事録の要点をまとめる。", "selection": "議事録の要点をまとめる。" }
        });
        let ok_out = apply_cloud_refinement(&dir, &ok_cfg, "ここを箇条書きにして".to_string());
        let ok_payload = build_voice_result_payload(
            "mac-ok",
            &ok_out.text,
            "",
            "",
            &ok_out.refine_err,
            ok_out.refine_applied,
        );
        assert_eq!(ok_payload["text"], "- 議事録の要点をまとめる");
        assert_eq!(ok_payload["refineApplied"], json!(true));
        assert_eq!(ok_payload["refineErr"], "");
        assert!(ok_payload.get("refineErrorCode").is_none());
        let raw_req = ok_handle.join().expect("ok server");
        assert!(raw_req.contains("議事録の要点をまとめる。"));
        assert!(raw_req.contains("ここを箇条書きにして"));

        // 2. Timeout: slow server exceeds timeoutSec=1 -> SPEECH_REFINE_TIMEOUT and refineApplied: false.
        let (slow_base, slow_handle) = spawn_one_shot_refine_server(
            "200 OK",
            r#"{"candidates":[{"content":{"parts":[{"text":"late"}]}}]}"#,
            Duration::from_secs(3),
        );
        let slow_cfg = json!({
            "baseUrl": slow_base,
            "refine": { "enabled": true, "model": "gemini-flash-lite-latest", "timeoutSec": 1 },
            "refineContext": { "line": "議事録の要点をまとめる。", "selection": "議事録の要点をまとめる。" }
        });
        let slow_out = apply_cloud_refinement(&dir, &slow_cfg, "ここを箇条書きにして".to_string());
        let slow_payload = build_voice_result_payload(
            "mac-timeout",
            &slow_out.text,
            "",
            "",
            &slow_out.refine_err,
            slow_out.refine_applied,
        );
        assert_eq!(slow_payload["text"], "ここを箇条書きにして");
        assert_eq!(slow_payload["refineApplied"], json!(false));
        assert_eq!(
            slow_payload["refineErrorCode"],
            syki_core::voice_error::SPEECH_REFINE_TIMEOUT
        );
        let _ = slow_handle.join();

        // 3. API error & empty output: raw transcript preserved, refineApplied: false, SPEECH_REFINE_FAILED, secrets redacted.
        let (err_base, err_handle) = spawn_one_shot_refine_server(
            "500 Internal Server Error",
            r#"{"error":{"code":500,"message":"bad key AIzaSyMacRefineSecret1234567890"}}"#,
            Duration::ZERO,
        );
        let err_cfg = json!({
            "baseUrl": err_base,
            "apiKey": "AIzaSyMacRefineSecret1234567890",
            "refine": { "enabled": true, "model": "gemini-flash-lite-latest", "timeoutSec": 5 },
            "refineContext": { "line": "hello", "selection": "hello" }
        });
        let err_out = apply_cloud_refinement(&dir, &err_cfg, "make uppercase".to_string());
        let err_payload = build_voice_result_payload(
            "mac-err",
            &err_out.text,
            "",
            "",
            &err_out.refine_err,
            err_out.refine_applied,
        );
        assert_eq!(err_payload["text"], "make uppercase");
        assert_eq!(err_payload["refineApplied"], json!(false));
        assert_eq!(
            err_payload["refineErrorCode"],
            syki_core::voice_error::SPEECH_REFINE_FAILED
        );
        assert!(!err_payload["refineErr"]
            .as_str()
            .unwrap()
            .contains("AIzaSyMacRefineSecret1234567890"));
        let _ = err_handle.join();

        // 4. Local engine (whisper-local) never invokes cloud refinement.
        let local_cfg = json!({
            "engine": "whisper-local",
            "baseUrl": "http://127.0.0.1:1",
            "refine": { "enabled": true, "model": "gemini-flash-lite-latest", "timeoutSec": 5 },
            "refineContext": { "line": "議事録の要点をまとめる。", "selection": "議事録の要点をまとめる。" }
        });
        let local_out =
            apply_cloud_refinement(&dir, &local_cfg, "ここを箇条書きにして".to_string());
        assert_eq!(local_out.text, "ここを箇条書きにして");
        assert!(!local_out.refine_applied);
        assert!(local_out.refine_err.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn speech_cpp_args_ignore_custom_vocabulary_and_cloud_refine_includes_it() {
        let dir = std::env::temp_dir().join(format!(
            "syki-mac-speech-args-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let model = dir.join("Haas-629M-ja-v1.5-Q8_0.gguf");
        let input = dir.join("in.wav");
        let base_cfg = json!({
            "whisper": { "threads": 2 }
        });
        let cfg = json!({
            "customVocabulary": ["  syki  ", "山田太郎", "BigQuery\n"],
            "whisper": { "threads": 2 }
        });

        let base_args: Vec<String> =
            build_speech_cpp_args(&dir, "haas-ja-v1.5-q8_0", &model, &input, &base_cfg, None)
                .into_iter()
                .map(|s| s.to_string_lossy().into_owned())
                .collect();
        let args: Vec<String> =
            build_speech_cpp_args(&dir, "haas-ja-v1.5-q8_0", &model, &input, &cfg, None)
                .into_iter()
                .map(|s| s.to_string_lossy().into_owned())
                .collect();
        assert_eq!(args, base_args);
        assert!(!args.iter().any(|a| a == "--prompt"
            || (a.starts_with('-') && a.contains("vocab"))
            || a.contains("山田太郎")
            || a.contains("BigQuery")));

        let refine_req = parse_voice_refine_request(&json!({
            "refine": { "enabled": true },
            "refineContext": { "line": "", "selection": "" },
            "customVocabulary": ["  syki  ", "山田太郎", "BigQuery\n"]
        }))
        .expect("refine request");
        let prompt = build_refine_prompt("しき の テスト", &refine_req.context);
        assert!(prompt.contains("syki, 山田太郎, BigQuery"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cloud_chunking_splits_oversized_wav_handles_partial_and_preserves_cache() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::sync::atomic::AtomicUsize;
        use syki_core::speech::chunking::{write_wav_header, CLOUD_WAV_CHUNK_MAX_BYTES};

        // Build an oversized 16 kHz mono PCM WAV (> 8 MiB) that splits into 2 chunks.
        // Mark chunk 0 with 0x11 and chunk 1 with 0x22 so the loopback server can tell them apart.
        let total_pcm = CLOUD_WAV_CHUNK_MAX_BYTES + 4096;
        let mut big_wav = Vec::with_capacity(44 + total_pcm);
        write_wav_header(&mut big_wav, 16_000, 1, 16, 2, total_pcm as u32);
        big_wav.resize(44 + CLOUD_WAV_CHUNK_MAX_BYTES, 0x11);
        big_wav.resize(44 + total_pcm, 0x22);

        // Helper to spawn a loopback HTTP server handling `expected_reqs` POST requests.
        // Each request's JSON body is parsed to inspect the chunk's first PCM byte (0x11 vs 0x22).
        let spawn_chunk_server = |expected_reqs: usize, fail_second_chunk: bool| {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
            let addr = listener.local_addr().unwrap();
            let req_count = Arc::new(AtomicUsize::new(0));
            let req_count_srv = Arc::clone(&req_count);
            let handle = std::thread::spawn(move || {
                let mut workers = Vec::new();
                for _ in 0..expected_reqs {
                    let Ok((mut stream, _)) = listener.accept() else {
                        break;
                    };
                    let req_count_c = Arc::clone(&req_count_srv);
                    workers.push(std::thread::spawn(move || {
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
                        let mut buf = Vec::new();
                        let mut tmp = [0u8; 65536];
                        let mut header_end = None;
                        let mut content_len = 0usize;
                        loop {
                            match stream.read(&mut tmp) {
                                Ok(0) => break,
                                Ok(n) => {
                                    buf.extend_from_slice(&tmp[..n]);
                                    if header_end.is_none() {
                                        if let Some(pos) =
                                            buf.windows(4).position(|w| w == b"\r\n\r\n")
                                        {
                                            let h_end = pos + 4;
                                            let hdr_str =
                                                String::from_utf8_lossy(&buf[..pos]).to_string();
                                            for line in hdr_str.lines() {
                                                if let Some((k, v)) = line.split_once(':') {
                                                    if k.trim().eq_ignore_ascii_case("content-length")
                                                    {
                                                        content_len =
                                                            v.trim().parse().unwrap_or(0);
                                                    }
                                                }
                                            }
                                            header_end = Some(h_end);
                                        }
                                    }
                                    if let Some(h_end) = header_end {
                                        if buf.len() >= h_end + content_len {
                                            break;
                                        }
                                    }
                                }
                                Err(_) => break,
                            }
                        }
                        req_count_c.fetch_add(1, Ordering::SeqCst);
                        let body_bytes = header_end.map_or(&[][..], |h| &buf[h..]);
                        let body_json: Value =
                            serde_json::from_slice(body_bytes).unwrap_or_else(|_| json!({}));
                        let b64 = body_json
                            .pointer("/contents/0/parts")
                            .and_then(Value::as_array)
                            .and_then(|parts| {
                                parts.iter().find_map(|p| {
                                    p.pointer("/inline_data/data")
                                        .or_else(|| p.pointer("/inlineData/data"))
                                        .and_then(Value::as_str)
                                })
                            })
                            .unwrap_or("");
                        let decoded = decode_base64(b64).unwrap_or_default();
                        let marker = decoded.get(44).copied().unwrap_or(0);

                        let (status, resp_body) = if marker == 0x22 && fail_second_chunk {
                            (
                                "503 Service Unavailable",
                                r#"{"error":{"code":503,"message":"chunk 1 overloaded"}}"#,
                            )
                        } else if marker == 0x11 {
                            (
                                "200 OK",
                                r#"{"candidates":[{"content":{"parts":[{"text":"前半テキスト"}]}}]}"#,
                            )
                        } else {
                            (
                                "200 OK",
                                r#"{"candidates":[{"content":{"parts":[{"text":"後半テキスト"}]}}]}"#,
                            )
                        };
                        let resp = format!(
                            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                            resp_body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes());
                        let _ = stream.flush();
                    }));
                }
                for w in workers {
                    let _ = w.join();
                }
            });
            (
                format!("http://127.0.0.1:{}", addr.port()),
                req_count,
                handle,
            )
        };

        let dir = tmp_dir("cloud-chunking");
        let cached = save_audio_bytes_to_cache(&dir, &big_wav, "audio/wav").unwrap();
        assert!(cached.is_file());

        // 1. Partial failure on cached oversized WAV: preserves cache file, returns partial text & failedChunks.
        let (partial_base, partial_reqs, partial_handle) = spawn_chunk_server(2, true);
        let partial_cfg = json!({
            "engine": "gemini",
            "apiStyle": "generateContent",
            "model": "gemini-2.5-flash",
            "baseUrl": partial_base,
        });
        let partial_outcome = transcribe_cached_file_outcome_with_config(
            &dir,
            &cached,
            &partial_cfg.to_string(),
            true,
        );
        let _ = partial_handle.join();
        assert_eq!(partial_reqs.load(Ordering::SeqCst), 2);
        assert!(!partial_outcome.is_success());
        assert_eq!(partial_outcome.text, "前半テキスト");
        assert_eq!(partial_outcome.failed_chunks, Some(vec![1]));
        assert!(
            cached.is_file(),
            "cached audio file must remain on disk after partial chunk failure"
        );
        let vr = partial_outcome.to_voice_result_payload("mac-partial", "");
        assert_eq!(vr["text"], json!("前半テキスト"));
        assert_eq!(vr["failedChunks"], json!([1]));
        let expected_cache = resolve_confined_voice_cache_path(&dir, &cached).unwrap();
        assert_eq!(
            vr["cachePath"],
            json!(expected_cache.to_string_lossy().as_ref())
        );

        // 2. transcribe_cached_file_outcome_json forwards partial=true and failedChunks=[1].
        let (json_base, json_reqs, json_handle) = spawn_chunk_server(2, true);
        let json_cfg = json!({
            "engine": "gemini",
            "apiStyle": "generateContent",
            "model": "gemini-2.5-flash",
            "baseUrl": json_base,
        });
        let cache_payload =
            transcribe_cached_file_outcome_json(&dir, &cached, &json_cfg.to_string()).unwrap();
        let _ = json_handle.join();
        assert_eq!(json_reqs.load(Ordering::SeqCst), 2);
        assert_eq!(cache_payload["text"], json!("前半テキスト"));
        assert_eq!(cache_payload["partial"], json!(true));
        assert_eq!(cache_payload["failedChunks"], json!([1]));
        assert!(cached.is_file());

        // 3. Full success on retry deletes the cached file when delete_on_success=true.
        let (ok_base, ok_reqs, ok_handle) = spawn_chunk_server(2, false);
        let ok_cfg = json!({
            "engine": "gemini",
            "apiStyle": "generateContent",
            "model": "gemini-2.5-flash",
            "baseUrl": ok_base,
        });
        let ok_outcome =
            transcribe_cached_file_outcome_with_config(&dir, &cached, &ok_cfg.to_string(), true);
        let _ = ok_handle.join();
        assert_eq!(ok_reqs.load(Ordering::SeqCst), 2);
        assert!(ok_outcome.is_success());
        assert_eq!(ok_outcome.text, "前半テキスト\n後半テキスト");
        assert!(ok_outcome.failed_chunks.is_none());
        assert!(
            !cached.exists(),
            "cached audio file must be deleted after full success"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn spawn_one_shot_json_server(
        status_line: &'static str,
        body: &'static str,
    ) -> (String, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local_addr");
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut req_buf = Vec::new();
            let mut tmp = [0u8; 2048];
            let mut expected_len: Option<usize> = None;
            let mut header_end: Option<usize> = None;
            while let Ok(n) = stream.read(&mut tmp) {
                if n == 0 {
                    break;
                }
                req_buf.extend_from_slice(&tmp[..n]);
                if header_end.is_none() {
                    if let Some(pos) = req_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = Some(pos + 4);
                        let head = String::from_utf8_lossy(&req_buf[..pos]);
                        for line in head.lines() {
                            if let Some((k, v)) = line.split_once(':') {
                                if k.trim().eq_ignore_ascii_case("content-length") {
                                    expected_len = v.trim().parse::<usize>().ok();
                                }
                            }
                        }
                    }
                }
                if let (Some(h_end), Some(cl)) = (header_end, expected_len) {
                    if req_buf.len() >= h_end + cl {
                        break;
                    }
                }
            }
            let resp = format!(
                "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
            let _ = stream.flush();
        });
        (format!("http://{addr}"), handle)
    }

    fn minimal_wav_b64() -> String {
        let wav: &[u8] = &[
            b'R', b'I', b'F', b'F', 36, 0, 0, 0, b'W', b'A', b'V', b'E', b'f', b'm', b't', b' ',
            16, 0, 0, 0, 1, 0, 1, 0, 0x80, 0x3e, 0, 0, 0x00, 0x7d, 0, 0, 2, 0, 16, 0, b'd', b'a',
            b't', b'a', 0, 0, 0, 0,
        ];
        encode_base64(wav)
    }

    fn extract_emitted_voice_result(js: &str) -> Value {
        let start = js
            .find("window.__sykiMacReceive(")
            .expect("missing __sykiMacReceive wrapper")
            + "window.__sykiMacReceive(".len();
        let end = js.rfind(");").expect("missing closing );");
        serde_json::from_str(&js[start..end]).expect("valid emitted JSON")
    }

    #[test]
    fn transcribe_cached_file_and_async_preserve_cache_on_no_speech_when_cache_enabled() {
        let dir = tmp_dir("nospeech-cache");
        let audio_b64 = minimal_wav_b64();
        let cached = save_audio_to_cache(&dir, &audio_b64, "audio/wav").unwrap();
        keep_voice_cache_to_note_dir(&dir, &cached, None, &[]).unwrap();
        let kept_sidecar = cached.with_extension("kept");
        assert!(kept_sidecar.is_file());

        // 1. Cached retry with empty/whitespace cloud response must preserve cache and .kept sidecar.
        for empty_body in [
            r#"{"candidates":[{"content":{"parts":[{"text":""}]}}]}"#,
            r#"{"candidates":[{"content":{"parts":[{"text":"   \n\t "}]}}]}"#,
        ] {
            let (base_url, handle) = spawn_one_shot_json_server("200 OK", empty_body);
            let cfg = json!({
                "engine": "gemini",
                "noCache": false,
                "baseUrl": base_url,
                "model": "gemini-2.5-flash",
                "apiKey": "test-key",
                "timeout": 5
            });
            let res = transcribe_cached_file_with_config(&dir, &cached, &cfg.to_string(), true);
            handle.join().unwrap();
            let err = res.expect_err("empty/whitespace transcript must return no_speech error");
            assert!(is_no_speech_error(&err), "unexpected error: {err}");
            assert!(
                cached.is_file(),
                "cached audio must stay on disk for no-speech retry"
            );
            assert!(
                kept_sidecar.is_file(),
                ".kept sidecar must stay on disk for no-speech retry"
            );
        }

        // 2. Cached retry with non-empty success must delete both the cache file and .kept sidecar.
        let (ok_url, ok_handle) = spawn_one_shot_json_server(
            "200 OK",
            r#"{"candidates":[{"content":{"parts":[{"text":"こんにちは"}]}}]}"#,
        );
        let ok_cfg = json!({
            "engine": "gemini",
            "noCache": false,
            "baseUrl": ok_url,
            "model": "gemini-2.5-flash",
            "apiKey": "test-key",
            "timeout": 5
        });
        let ok_text =
            transcribe_cached_file_with_config(&dir, &cached, &ok_cfg.to_string(), true).unwrap();
        ok_handle.join().unwrap();
        assert_eq!(ok_text, "こんにちは");
        assert!(!cached.exists(), "cached audio must be deleted on success");
        assert!(
            !kept_sidecar.exists(),
            ".kept sidecar must be deleted on success"
        );

        // 3. Async cloud transcription with noCache: false creates and emits cachePath on no_speech.
        let (cloud_url, cloud_handle) = spawn_one_shot_json_server(
            "200 OK",
            r#"{"candidates":[{"content":{"parts":[{"text":""}]}}]}"#,
        );
        let cloud_cfg = json!({
            "engine": "gemini",
            "noCache": false,
            "baseUrl": cloud_url,
            "model": "gemini-2.5-flash",
            "apiKey": "test-key",
            "timeout": 5
        });
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        let emit: EmitJs = Arc::new(move |js| {
            let _ = tx.send(js);
        });
        transcribe_audio_async(
            dir.clone(),
            "req-cloud-nospeech".to_string(),
            audio_b64.clone(),
            "audio/wav".to_string(),
            cloud_cfg.to_string(),
            Some(emit),
        );
        let js = rx
            .recv_timeout(Duration::from_secs(10))
            .expect("receive cloud voice:result");
        cloud_handle.join().unwrap();
        let evt = extract_emitted_voice_result(&js);
        assert_eq!(evt["topic"], "voice:result");
        assert_eq!(evt["payload"]["noSpeech"], json!(true));
        let cp = evt["payload"]["cachePath"].as_str().unwrap_or("");
        assert!(!cp.is_empty(), "expected cachePath on cloud no-speech");
        assert!(Path::new(cp).is_file(), "expected cached file on disk");
        let _ = std::fs::remove_file(cp);

        // 4. Async cloud transcription with noCache: true does NOT write cache on no_speech.
        let before_count = list_voice_caches(&dir).len();
        let (nocache_url, nocache_handle) = spawn_one_shot_json_server(
            "200 OK",
            r#"{"candidates":[{"content":{"parts":[{"text":""}]}}]}"#,
        );
        let nocache_cfg = json!({
            "engine": "gemini",
            "noCache": true,
            "baseUrl": nocache_url,
            "model": "gemini-2.5-flash",
            "apiKey": "test-key",
            "timeout": 5
        });
        let (tx2, rx2) = std::sync::mpsc::channel::<String>();
        let emit2: EmitJs = Arc::new(move |js| {
            let _ = tx2.send(js);
        });
        transcribe_audio_async(
            dir.clone(),
            "req-cloud-nocache".to_string(),
            audio_b64,
            "audio/wav".to_string(),
            nocache_cfg.to_string(),
            Some(emit2),
        );
        let js2 = rx2
            .recv_timeout(Duration::from_secs(10))
            .expect("receive noCache voice:result");
        nocache_handle.join().unwrap();
        let evt2 = extract_emitted_voice_result(&js2);
        assert_eq!(evt2["topic"], "voice:result");
        assert_eq!(evt2["payload"]["noSpeech"], json!(true));
        assert_eq!(evt2["payload"]["cachePath"], json!(""));
        assert_eq!(
            list_voice_caches(&dir).len(),
            before_count,
            "noCache: true must not write audio to voice cache"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn transcribe_audio_async_local_disarms_temp_guard_on_no_speech() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tmp_dir("local-nospeech-guard");
        let sdir = speech_dir(&dir);
        std::fs::create_dir_all(&sdir).unwrap();

        let stub_speech = sdir.join("speech");
        std::fs::write(
            &stub_speech,
            "#!/bin/sh\nprintf '{\"text\":\"\",\"stop\":\"complete\"}\\n'\n",
        )
        .unwrap();
        std::fs::set_permissions(&stub_speech, std::fs::Permissions::from_mode(0o700)).unwrap();

        let dummy_model = sdir.join("dummy-model.gguf");
        std::fs::write(&dummy_model, b"GGUF").unwrap();

        let cfg = json!({
            "engine": "whisper-local",
            "noCache": false,
            "whisper": {
                "model": "custom-path",
                "modelPath": dummy_model.to_string_lossy()
            }
        });
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        let emit: EmitJs = Arc::new(move |js| {
            let _ = tx.send(js);
        });
        transcribe_audio_async(
            dir.clone(),
            "req-local-nospeech".to_string(),
            minimal_wav_b64(),
            "audio/wav".to_string(),
            cfg.to_string(),
            Some(emit),
        );
        let js = rx
            .recv_timeout(Duration::from_secs(10))
            .expect("receive local voice:result");
        let evt = extract_emitted_voice_result(&js);
        assert_eq!(evt["topic"], "voice:result");
        assert_eq!(evt["payload"]["noSpeech"], json!(true));
        let cp = evt["payload"]["cachePath"].as_str().unwrap_or("");
        assert!(
            !cp.is_empty(),
            "expected preserved cachePath on local no-speech"
        );
        assert!(
            Path::new(cp).is_file(),
            "TempFileGuard must be disarmed so cached file stays on disk: {cp}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn retry_voice_cache_async_emits_accurate_cache_path_on_nospeech_success_and_missing_file() {
        let dir = tmp_dir("retry-cache-path");
        let cached = save_audio_to_cache(&dir, &minimal_wav_b64(), "audio/wav").unwrap();
        let confined = resolve_confined_voice_cache_path(&dir, &cached).unwrap();

        // 1. no_speech preserves the cache file and emits its confined path.
        let (ns_url, ns_handle) = spawn_one_shot_json_server(
            "200 OK",
            r#"{"candidates":[{"content":{"parts":[{"text":""}]}}]}"#,
        );
        let ns_cfg = json!({
            "engine": "gemini",
            "noCache": false,
            "baseUrl": ns_url,
            "model": "gemini-2.5-flash",
            "apiKey": "test-key",
            "timeout": 5
        });
        let (tx1, rx1) = std::sync::mpsc::channel::<String>();
        let emit1: EmitJs = Arc::new(move |js| {
            let _ = tx1.send(js);
        });
        retry_voice_cache_async(
            dir.clone(),
            "retry-ns".to_string(),
            confined.clone(),
            ns_cfg.to_string(),
            Some(emit1),
        );
        let js1 = rx1
            .recv_timeout(Duration::from_secs(10))
            .expect("receive retry no-speech voice:result");
        ns_handle.join().unwrap();
        let evt1 = extract_emitted_voice_result(&js1);
        assert_eq!(evt1["topic"], "voice:result");
        assert_eq!(evt1["payload"]["noSpeech"], json!(true));
        assert_eq!(
            evt1["payload"]["cachePath"].as_str().unwrap_or(""),
            confined.to_string_lossy()
        );
        assert!(confined.is_file());

        // 2. Non-empty success deletes the cache file and emits an empty cachePath.
        let (ok_url, ok_handle) = spawn_one_shot_json_server(
            "200 OK",
            r#"{"candidates":[{"content":{"parts":[{"text":"テスト"}]}}]}"#,
        );
        let ok_cfg = json!({
            "engine": "gemini",
            "noCache": false,
            "baseUrl": ok_url,
            "model": "gemini-2.5-flash",
            "apiKey": "test-key",
            "timeout": 5
        });
        let (tx2, rx2) = std::sync::mpsc::channel::<String>();
        let emit2: EmitJs = Arc::new(move |js| {
            let _ = tx2.send(js);
        });
        retry_voice_cache_async(
            dir.clone(),
            "retry-ok".to_string(),
            confined.clone(),
            ok_cfg.to_string(),
            Some(emit2),
        );
        let js2 = rx2
            .recv_timeout(Duration::from_secs(10))
            .expect("receive retry success voice:result");
        ok_handle.join().unwrap();
        let evt2 = extract_emitted_voice_result(&js2);
        assert_eq!(evt2["topic"], "voice:result");
        assert_eq!(evt2["payload"]["text"], json!("テスト"));
        assert_eq!(evt2["payload"]["cachePath"], json!(""));
        assert!(!confined.exists());

        // 3. Missing / externally removed file emits an empty cachePath.
        let (tx3, rx3) = std::sync::mpsc::channel::<String>();
        let emit3: EmitJs = Arc::new(move |js| {
            let _ = tx3.send(js);
        });
        retry_voice_cache_async(
            dir.clone(),
            "retry-missing".to_string(),
            confined,
            "{}".to_string(),
            Some(emit3),
        );
        let js3 = rx3
            .recv_timeout(Duration::from_secs(10))
            .expect("receive retry missing voice:result");
        let evt3 = extract_emitted_voice_result(&js3);
        assert_eq!(evt3["topic"], "voice:result");
        assert_eq!(evt3["payload"]["cachePath"], json!(""));
        assert_eq!(
            evt3["payload"]["errorCode"],
            json!(syki_core::voice_error::SPEECH_CACHE_NOT_FOUND)
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
