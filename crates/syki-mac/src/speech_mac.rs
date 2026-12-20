//! macOS local STT (`speech.cpp` Metal / `Haas-ja` GGUF) + Gemini cloud fallback + Voice Cache.
//!
//! Kept self-contained inside `syki-mac` with zero extra crate dependencies:
//! uses macOS system utilities (`/usr/bin/curl`, `/usr/bin/shasum`) and optional
//! `ffmpeg` (e.g. `/opt/homebrew/bin/ffmpeg`) for WebM/OGG/M4A -> 16kHz WAV conversion.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};
use syki_core::speech::catalog::{
    build_speech_status_json, haas_asr_models, part_file_status_json,
    part_status_json as shared_part_status_json, part_view_json_with_status, resolve_catalog_part,
    resolve_model_part as shared_resolve_model_part, selected_model_id as shared_selected_model_id,
    shared_addons, CatalogPart, SpeechStatusParams, DEFAULT_MODEL_MACOS,
};
pub use syki_core::speech::gemini::is_no_speech_error;
use syki_core::speech::gemini::{
    build_generate_content_transcription_body, build_generate_content_url,
    build_interactions_transcription_body, build_interactions_url, extract_generate_content_text,
    extract_interactions_text, resolve_cloud_base_url, should_cloud_fallback,
    should_use_interactions_api, DEFAULT_GEMINI_HOST, NO_SPEECH_ERROR_MSG,
};
use syki_core::speech::runner::{
    build_speech_cpp_args, ensure_wav_input_if_needed as shared_ensure_wav_input_if_needed,
    parse_speech_json_output, prefetch_largest_model_file, run_command_with_timeout,
    DEFAULT_FFMPEG_TIMEOUT_SECS, DEFAULT_LOCAL_STT_TIMEOUT_SECS,
};
use syki_core::speech::temp_file::TempFileGuard;
use syki_core::speech::validation::{
    validate_model_file_metadata, validate_safe_filename,
    validate_sha256_hex as shared_validate_sha256_hex,
};
pub use syki_core::speech::voice_cache::{discard_all_voice_caches, speech_dir, VoiceCacheEntry};
use syki_core::speech::voice_cache::{
    discard_voice_cache as shared_discard_voice_cache, keep_voice_cache as shared_keep_voice_cache,
    list_voice_caches as shared_list_voice_caches,
    resolve_confined_voice_cache_path as shared_resolve_confined_voice_cache_path,
    save_audio_bytes_to_cache, save_audio_bytes_to_temp, sniff_audio_mime,
};
use syki_core::storage::atomic::write_atomic_bytes;

static INSTALL_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static INSTALL_CANCEL: AtomicBool = AtomicBool::new(false);
static ACTIVE_INSTALL_REQ_ID: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static LOCAL_STT_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static TEMP_AUDIO_SEQ: AtomicU64 = AtomicU64::new(0);

fn active_install_req_id() -> &'static Mutex<Option<String>> {
    ACTIVE_INSTALL_REQ_ID.get_or_init(|| Mutex::new(None))
}

fn local_stt_lock() -> &'static Mutex<()> {
    LOCAL_STT_LOCK.get_or_init(|| Mutex::new(()))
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
        let mut active = active_install_req_id()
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
        title: "speech.cpp 実行ファイル (macOS arm64 Metal)",
        note: "Apple Silicon Metal 対応の軽量ローカル音声認識エンジン（Haas-ja v1.5 対応）",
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
    haas_asr_models()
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

fn validate_sha256_hex(raw: &str) -> Result<String, String> {
    shared_validate_sha256_hex(raw)
        .map(str::to_ascii_lowercase)
        .map_err(|_| "SHA-256 ダイジェスト (64文字の16進数) が不正です".to_string())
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

fn part_status_json(dir: &Path, part: &CatalogPart) -> Value {
    if part.id.starts_with("speech-runtime") {
        let p = find_speech_binary(dir).unwrap_or_else(|| dir.join(&part.entry));
        part_file_status_json(&p)
    } else {
        shared_part_status_json(dir, part)
    }
}

fn part_view_json(dir: &Path, part: &CatalogPart) -> Value {
    part_view_json_with_status(part, part_status_json(dir, part))
}

pub fn get_speech_status(data_dir: &Path, voice_config_json: &str) -> Value {
    let dir = speech_dir(data_dir);
    let cfg: Value = serde_json::from_str(voice_config_json).unwrap_or_else(|_| json!({}));
    let mid = selected_model_id(&cfg);
    let rt = catalog_runtime_speech();
    let rt_installed = find_speech_binary(&dir).is_some();

    let model_installed = if mid == "custom-path" {
        let mp = cfg
            .pointer("/whisper/modelPath")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        !mp.is_empty() && !mp.contains('\0') && Path::new(mp).is_file()
    } else if let Some(mp) = resolve_model_part(&cfg) {
        dir.join(&mp.entry).is_file()
    } else {
        false
    };

    let (reason_code, reason) = if rt_installed && model_installed {
        ("", String::new())
    } else if !model_installed {
        (
            "model_missing",
            "ローカル音声認識モデル (Haas-ja) が未ダウンロードです。下のボタンからダウンロードしてください。"
                .to_string(),
        )
    } else {
        (
            "runtime_missing",
            "speech.cpp 実行ファイル (`speech`) が未インストールです。macOS 用インストーラを実行するか、PATH / speech フォルダに `speech` を配置してください。"
                .to_string(),
        )
    };

    build_speech_status_json(SpeechStatusParams {
        storage_dir: &dir,
        default_model: DEFAULT_MODEL_MACOS,
        runtime_view: part_view_json(&dir, &rt),
        models: catalog_asr_models()
            .iter()
            .map(|m| part_view_json(&dir, m))
            .collect(),
        addons: catalog_addons()
            .iter()
            .map(|a| part_view_json(&dir, a))
            .collect(),
        custom: if mid == "custom-url" {
            resolve_model_part(&cfg).map(|c| part_view_json(&dir, &c))
        } else {
            None
        },
        runtime_installed: rt_installed,
        runtime_update_required: None,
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
    let active = active_install_req_id()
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
        .map_err(|e| format!("shasum 実行失敗: {e}"))?;
    if !out.status.success() {
        return Err("SHA-256 計算に失敗しました".to_string());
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
                "message": "音声モデルのインストールが既に進行中です",
                "code": "SPEECH_BUSY",
            }),
        );
        return;
    }
    INSTALL_CANCEL.store(false, Ordering::Release);
    *active_install_req_id()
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
                "この項目はインストールできません",
                "SPEECH_PART_UNSUPPORTED",
            );
            return;
        };
        if part.url.is_empty() {
            send(
                "error",
                0,
                0,
                "speech.cpp 実行ファイル (`speech`) はターミナルで公式インストーラを実行するか、PATH / speech フォルダに配置してください。",
                "SPEECH_PART_UNSUPPORTED",
            );
            return;
        }
        if !is_valid_https_download_url(&part.url) {
            send(
                "error",
                0,
                0,
                "ダウンロード URL は https:// のみ対応しています",
                "SPEECH_DOWNLOAD_FAILED",
            );
            return;
        }
        let dir = speech_dir(&data_dir);
        if let Err(e) = std::fs::create_dir_all(&dir) {
            send("error", 0, 0, &e.to_string(), "SPEECH_IO_FAILED");
            return;
        }

        let expected_sha = match validate_sha256_hex(&part.sha256) {
            Ok(h) => h,
            Err(e) => {
                send("error", 0, part.size, &e, "SPEECH_SHA256_MISMATCH");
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
                    &format!("curl 起動失敗: {e}"),
                    "SPEECH_DOWNLOAD_FAILED",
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
                        &format!("ダウンロード監視エラー: {e}"),
                        "SPEECH_DOWNLOAD_FAILED",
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
                &format!("ダウンロード失敗: {}", redact_url_secrets(err_txt.trim())),
                "SPEECH_DOWNLOAD_FAILED",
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
                    "SPEECH_SHA256_MISMATCH",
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
                    "SHA-256 検証に失敗しました (expected={}, actual={})",
                    &expected_sha[..12],
                    &actual_sha[..12]
                ),
                "SPEECH_SHA256_MISMATCH",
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
                "SPEECH_IO_FAILED",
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

// --- Pure-Rust Base64 codec (avoids extra crate dependency in offline builds) ---

fn b64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let clean = input.split(";base64,").last().unwrap_or(input);
    let mut out = Vec::with_capacity(clean.len() * 3 / 4);
    let mut buf = [0u8; 4];
    let mut len = 0usize;
    let mut pad = 0usize;

    for b in clean.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            buf[len] = 0;
            len += 1;
            pad += 1;
        } else if let Some(v) = b64_val(b) {
            if pad > 0 {
                return Err("invalid base64 padding".to_string());
            }
            buf[len] = v;
            len += 1;
        } else {
            return Err(format!("invalid base64 byte: 0x{b:02x}"));
        }
        if len == 4 {
            out.push((buf[0] << 2) | (buf[1] >> 4));
            if pad < 2 {
                out.push((buf[1] << 4) | (buf[2] >> 2));
            }
            if pad < 1 {
                out.push((buf[2] << 6) | buf[3]);
            }
            len = 0;
            pad = 0;
        }
    }
    if len != 0 {
        return Err("truncated base64 input".to_string());
    }
    Ok(out)
}

pub fn encode_base64(data: &[u8]) -> String {
    const LUT: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(LUT[((n >> 18) & 63) as usize] as char);
        out.push(LUT[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(LUT[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(LUT[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn save_audio_to_temp(audio_b64: &str, mime_type: &str) -> Result<TempFileGuard, String> {
    let bytes = decode_base64(audio_b64)?;
    save_audio_bytes_to_temp(&bytes, mime_type)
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

pub fn keep_voice_cache(data_dir: &Path, cache_path: &Path) -> Result<(), String> {
    shared_keep_voice_cache(data_dir, cache_path, None)
}

pub fn discard_voice_cache(data_dir: &Path, cache_path: &Path) -> Result<(), String> {
    shared_discard_voice_cache(data_dir, cache_path, None)
}

fn run_command_with_timeout_and_stdin(
    cmd: &mut Command,
    stdin_bytes: Option<&[u8]>,
    timeout: Duration,
    label: &str,
) -> Result<std::process::Output, String> {
    use std::io::{Read, Write};
    if stdin_bytes.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("{label} spawn failed: {e}"))?;

    let stdin_h = if let Some(bytes) = stdin_bytes {
        let payload = bytes.to_vec();
        let stdin_pipe = child.stdin.take();
        Some(std::thread::spawn(move || {
            if let Some(mut w) = stdin_pipe {
                let _ = w.write_all(&payload);
            }
        }))
    } else {
        None
    };

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_h = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut r) = stdout_pipe {
            let _ = r.read_to_end(&mut buf);
        }
        buf
    });
    let stderr_h = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut r) = stderr_pipe {
            let _ = r.read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Ok(st),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err(format!("{label} timed out after {}s", timeout.as_secs()));
                }
                std::thread::sleep(SUBPROCESS_POLL_INTERVAL);
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                break Err(format!("{label} wait failed: {e}"));
            }
        }
    }?;
    if let Some(h) = stdin_h {
        let _ = h.join();
    }
    let stdout = stdout_h.join().unwrap_or_default();
    let stderr = stderr_h.join().unwrap_or_default();
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

fn run_command_with_timeout(
    cmd: &mut Command,
    timeout: Duration,
    label: &str,
) -> Result<std::process::Output, String> {
    run_command_with_timeout_and_stdin(cmd, None, timeout, label)
}

fn ensure_wav_input_if_needed(
    audio_path: &Path,
    timeout: Duration,
) -> (PathBuf, Option<TempFileGuard>, bool) {
    let ffmpeg = find_ffmpeg_binary();
    shared_ensure_wav_input_if_needed(audio_path, ffmpeg.as_deref(), timeout)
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
        let _guard = local_stt_lock().lock().unwrap_or_else(|e| e.into_inner());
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
                "local speech failed (WebM/M4A→WAV変換に ffmpeg が必要です。`brew install ffmpeg` を実行してください): {}",
                stderr.trim()
            ));
        }
        return Err(format!("local speech failed: {}", stderr.trim()));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let text = parse_speech_json_output(&stdout);
    if text.is_empty() {
        return Err(NO_SPEECH_ERROR_MSG.to_string());
    }
    Ok(text)
}

pub fn build_voice_result_payload(
    req_id: &str,
    text: &str,
    error: &str,
    cache_path: &str,
    refine_err: &str,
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
        None,
    )
}

/// Extracts a canonical lowercase host (preserving non-default ports) from a `base_url`,
/// strictly parsing the URL authority and returning `None` for empty or malformed inputs.
/// Matches `crates/syki-win/src/llm.rs::normalize_api_host`.
fn normalize_api_host(base_url: &str) -> Option<String> {
    let trimmed = base_url.trim();
    if trimmed.is_empty() {
        return None;
    }

    let first_delim = trimmed.find(['/', '?', '#']).unwrap_or(trimmed.len());
    let (scheme_lower, after_scheme) = match trimmed.find("://") {
        Some(idx) if idx < first_delim => {
            let scheme = &trimmed[..idx];
            let mut chars = scheme.chars();
            let first = chars.next()?;
            if !first.is_ascii_alphabetic()
                || !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
            {
                return None;
            }
            (Some(scheme.to_ascii_lowercase()), &trimmed[idx + 3..])
        }
        _ => (None, trimmed),
    };

    let authority_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    if authority.is_empty()
        || authority
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
    {
        return None;
    }

    let host_port = match authority.rsplit_once('@') {
        Some((_, hp)) => {
            scheme_lower.as_ref()?;
            hp
        }
        None => authority,
    };
    if host_port.is_empty() {
        return None;
    }

    let (host, port) = if host_port.starts_with('[') {
        let close = host_port.find(']')?;
        let bracketed = &host_port[..=close];
        let inner = &host_port[1..close];
        if inner.is_empty()
            || !inner.contains(':')
            || !inner
                .chars()
                .all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.')
        {
            return None;
        }
        let after = &host_port[close + 1..];
        let port = if after.is_empty() {
            None
        } else {
            let port_str = after.strip_prefix(':')?;
            if port_str.is_empty() {
                None
            } else if !port_str.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            } else {
                Some(port_str.parse::<u16>().ok().filter(|&p| p > 0)?)
            }
        };
        (bracketed, port)
    } else if let Some((h, port_str)) = host_port.split_once(':') {
        if port_str.contains(':') {
            return None;
        }
        let port = if port_str.is_empty() {
            None
        } else if !port_str.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        } else {
            Some(port_str.parse::<u16>().ok().filter(|&p| p > 0)?)
        };
        (h, port)
    } else {
        (host_port, None)
    };

    if !host.starts_with('[')
        && (host.is_empty()
            || host.starts_with('.')
            || host.contains("..")
            || host.contains(['[', ']', ':', '\\', '@']))
    {
        return None;
    }

    let host_lower = host.to_ascii_lowercase();
    let effective_port = match (scheme_lower.as_deref(), port) {
        (Some("https"), Some(443)) => None,
        (Some("http"), Some(80)) => None,
        (_, p) => p,
    };

    match effective_port {
        Some(p) => Some(format!("{host_lower}:{p}")),
        None => Some(host_lower),
    }
}

/// Returns `true` if `normalized_host` (as produced by [`normalize_api_host`]) refers to
/// an exact loopback address (`localhost`, `127.0.0.1`, or `[::1]`) with an optional port.
fn is_loopback_api_host(normalized_host: &str) -> bool {
    let bare_host = if let Some(rest) = normalized_host.strip_prefix("[::1]") {
        if rest.is_empty() {
            "[::1]"
        } else if let Some(port) = rest.strip_prefix(':') {
            if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) {
                "[::1]"
            } else {
                return false;
            }
        } else {
            return false;
        }
    } else {
        match normalized_host.split_once(':') {
            Some((h, port)) => {
                if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
                    return false;
                }
                h
            }
            None => normalized_host,
        }
    };
    matches!(bare_host, "localhost" | "127.0.0.1" | "[::1]")
}

fn resolve_slot_host(raw_base: &str, default_to_gemini: bool) -> Option<String> {
    if raw_base.trim().is_empty() {
        if default_to_gemini {
            Some(DEFAULT_GEMINI_HOST.to_string())
        } else {
            None
        }
    } else {
        normalize_api_host(raw_base)
    }
}

fn is_google_gemini_host(base_url: &str) -> bool {
    normalize_api_host(base_url).as_deref() == Some(DEFAULT_GEMINI_HOST)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ValidatedCloudBase {
    base_url: String,
    is_http_loopback: bool,
}

fn strip_v1beta_suffix(base: &str) -> String {
    let s = base.trim().trim_end_matches('/');
    s.strip_suffix("/v1beta").unwrap_or(s).to_string()
}

fn validate_cloud_base_url(raw: &str) -> Result<ValidatedCloudBase, String> {
    if raw.chars().any(char::is_control) {
        return Err("baseUrl に制御文字を含めることはできません".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(ValidatedCloudBase {
            base_url: DEFAULT_GEMINI_BASE_URL.to_string(),
            is_http_loopback: false,
        });
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("baseUrl に空白または制御文字を含めることはできません".to_string());
    }
    if trimmed.contains(['?', '#']) {
        return Err("baseUrl にクエリやフラグメントを含めることはできません".to_string());
    }
    let first_delim = trimmed.find(['/', '?', '#']).unwrap_or(trimmed.len());
    let Some(scheme_idx) = trimmed.find("://").filter(|&i| i < first_delim) else {
        return Err(
            "baseUrl は https:// またはループバック http:// で指定してください".to_string(),
        );
    };
    let scheme = trimmed[..scheme_idx].to_ascii_lowercase();
    let after_scheme = &trimmed[scheme_idx + 3..];
    let authority_end = after_scheme.find('/').unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    if authority.contains('@') || authority.contains('\\') {
        return Err("baseUrl にユーザー情報や不正な文字を含めることはできません".to_string());
    }
    let Some(normalized_host) = normalize_api_host(trimmed) else {
        return Err("baseUrl のホスト形式が不正です".to_string());
    };
    let is_http_loopback = match scheme.as_str() {
        "https" => false,
        "http" => {
            if !is_loopback_api_host(&normalized_host) {
                return Err(
                    "http:// はループバック (127.0.0.1 / localhost / [::1]) のみ許可されています"
                        .to_string(),
                );
            }
            true
        }
        _ => {
            return Err(
                "baseUrl は https:// またはループバック http:// のみ対応しています".to_string(),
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
        return Err("無効なモデル名が指定されました".to_string());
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
    if name.is_empty()
        || name.chars().any(|c| c.is_control() || c == ':')
        || value.chars().any(char::is_control)
    {
        return Err("HTTP ヘッダーに不正な制御文字が含まれています".to_string());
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
    let proto_val = if validated_base.is_http_loopback {
        "=http,https"
    } else {
        "=https"
    };
    vec![
        "-sS".to_string(),
        "--proto".to_string(),
        proto_val.to_string(),
        "--proto-redir".to_string(),
        proto_val.to_string(),
        "--max-redirs".to_string(),
        "0".to_string(),
        "--connect-timeout".to_string(),
        "20".to_string(),
        "--max-time".to_string(),
        "180".to_string(),
        "-X".to_string(),
        "POST".to_string(),
        "--config".to_string(),
        "-".to_string(),
        "--data-binary".to_string(),
        format!("@{}", body_path.to_string_lossy()),
        url.to_string(),
    ]
}

fn write_private_cloud_request_body(data_dir: &Path, body: &[u8]) -> Result<TempFileGuard, String> {
    use std::io::Write;
    use std::time::{SystemTime, UNIX_EPOCH};

    let tmp_dir = speech_dir(data_dir).join("tmp");
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&tmp_dir)
            .map_err(|e| e.to_string())?;
        std::fs::set_permissions(&tmp_dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(&tmp_dir).map_err(|e| e.to_string())?;
    }

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = TEMP_AUDIO_SEQ.fetch_add(1, Ordering::Relaxed);
    let body_path = tmp_dir.join(format!(
        "syki-gemini-req-{}-{nanos}-{seq}.json",
        std::process::id()
    ));

    let mut open_opts = std::fs::OpenOptions::new();
    open_opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.mode(0o600);
    }

    let mut file = open_opts.open(&body_path).map_err(|e| e.to_string())?;
    let guard = TempFileGuard::new(body_path);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
    }
    file.write_all(body).map_err(|e| e.to_string())?;
    Ok(guard)
}

fn is_secret_query_param(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    matches!(
        n.as_str(),
        "key" | "sig" | "signature" | "auth" | "authorization"
    ) || [
        "apikey", "api_key", "api-key", "token", "secret", "password", "passwd",
    ]
    .iter()
    .any(|w| n.contains(w))
}

fn redact_url_userinfo(msg: &str) -> String {
    let mut out = msg.to_string();
    let mut search_from = 0usize;
    while search_from < out.len() {
        let bytes = out.as_bytes();
        let mut found = None;
        let mut i = search_from;
        while i < bytes.len() {
            if (bytes[i] == b'h' || bytes[i] == b'H')
                && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric())
            {
                let rest = &bytes[i..];
                if rest.len() >= 8 && rest[..8].eq_ignore_ascii_case(b"https://") {
                    found = Some((i, 8usize));
                    break;
                }
                if rest.len() >= 7 && rest[..7].eq_ignore_ascii_case(b"http://") {
                    found = Some((i, 7usize));
                    break;
                }
            }
            i += 1;
        }
        let Some((scheme_start, scheme_len)) = found else {
            break;
        };
        let scheme_end = scheme_start + scheme_len;
        let auth_end = out[scheme_end..]
            .find(|c: char| {
                c.is_whitespace()
                    || matches!(c, '/' | '?' | '#' | '"' | '\'' | ')' | ']' | '>' | '<')
            })
            .map(|rel| scheme_end + rel)
            .unwrap_or(out.len());
        if let Some(at_rel) = out[scheme_end..auth_end].rfind('@') {
            let at_pos = scheme_end + at_rel;
            out.replace_range(scheme_end..at_pos, "[REDACTED]");
            search_from = scheme_end + "[REDACTED]".len() + 1;
        } else {
            search_from = auth_end;
        }
    }
    out
}

fn redact_url_secrets(msg: &str) -> String {
    let mut out = redact_url_userinfo(msg);
    let mut search_from = 0usize;
    while let Some(rel_sep) = out[search_from..].find(['?', '&']) {
        let sep_pos = search_from + rel_sep;
        let name_start = sep_pos + 1;
        let name_end_rel = out[name_start..].find(|c: char| {
            c.is_whitespace()
                || matches!(
                    c,
                    '=' | '&' | '?' | '#' | '"' | '\'' | ')' | ']' | '>' | '<' | ':' | '/'
                )
        });
        let Some(rel_end) = name_end_rel else {
            break;
        };
        let eq_pos = name_start + rel_end;
        if out.as_bytes().get(eq_pos) == Some(&b'=') {
            let param_name = &out[name_start..eq_pos];
            if !param_name.is_empty() && is_secret_query_param(param_name) {
                let val_start = eq_pos + 1;
                let val_end = out[val_start..]
                    .find(|c: char| {
                        c.is_whitespace()
                            || matches!(c, '&' | '#' | '"' | '\'' | ')' | ']' | '>' | ':')
                    })
                    .map(|i| val_start + i)
                    .unwrap_or(out.len());
                out.replace_range(val_start..val_end, "[REDACTED]");
                search_from = val_start + "[REDACTED]".len();
                continue;
            }
        }
        search_from = name_start;
    }
    out
}

fn redact_header_secret_lines(msg: &str) -> String {
    let mut out = String::with_capacity(msg.len());
    for (idx, line) in msg.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        let lower = line.to_ascii_lowercase();
        let redacted = if let Some(pos) = lower.find("x-goog-api-key:") {
            let prefix_end = pos + "x-goog-api-key:".len();
            format!("{} [REDACTED]", &line[..prefix_end])
        } else if let Some(pos) = lower.find("authorization:") {
            let prefix_end = pos + "authorization:".len();
            format!("{} [REDACTED]", &line[..prefix_end])
        } else if let Some(pos) = lower.find("bearer ") {
            let prefix_end = pos + "bearer ".len();
            format!("{}[REDACTED]", &line[..prefix_end])
        } else {
            line.to_string()
        };
        out.push_str(&redacted);
    }
    out
}

fn redact_curl_error(msg: &str, api_key: &str) -> String {
    let mut out = redact_url_secrets(msg);
    out = redact_header_secret_lines(&out);
    if !api_key.is_empty() {
        out = out.replace(api_key, "[REDACTED]");
    }
    out
}

fn read_fallback_gemini_key_with_env(
    data_dir: &Path,
    target_base: &str,
    env_gemini_key: Option<&str>,
) -> String {
    let Some(target_host) = resolve_slot_host(target_base, true) else {
        return String::new();
    };
    if let Ok(raw) = std::fs::read_to_string(data_dir.join("config.json")) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            for (slot, default_to_gemini) in [
                ("voice", true),
                ("vision", true),
                ("text", false),
                ("llm", false),
            ] {
                let Some(slot_obj) = val.get(slot) else {
                    continue;
                };
                let api_key = slot_obj
                    .get("apiKey")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                if api_key.is_empty() {
                    continue;
                }
                let raw_slot_base = slot_obj
                    .get("baseUrl")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let slot_host = resolve_slot_host(raw_slot_base, default_to_gemini);
                if slot_host.as_deref() == Some(target_host.as_str()) {
                    return api_key.to_string();
                }
            }
        }
    }
    if target_host == DEFAULT_GEMINI_HOST {
        if let Some(env_key) = env_gemini_key.map(str::trim).filter(|s| !s.is_empty()) {
            return env_key.to_string();
        }
    }
    String::new()
}

fn read_fallback_gemini_key(data_dir: &Path, target_base: &str) -> String {
    let env_key = std::env::var("GEMINI_API_KEY").ok();
    read_fallback_gemini_key_with_env(data_dir, target_base, env_key.as_deref())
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
        return Err("Gemini APIキーが設定されていません".to_string());
    }

    let api_style = cfg
        .get("apiStyle")
        .and_then(Value::as_str)
        .unwrap_or("auto")
        .trim();
    let mime_clean = mime_type.split(';').next().unwrap_or("audio/webm").trim();
    let use_interactions = should_use_interactions_api(api_style, &model);

    let (url, body) = if use_interactions {
        (
            build_interactions_url(&base),
            build_interactions_transcription_body(model, clean_b64, mime_clean, cfg),
        )
    } else {
        (
            build_generate_content_url(&base, model),
            build_generate_content_transcription_body(model, clean_b64, mime_clean, cfg),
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
            "Gemini接続エラー: {}",
            syki_core::voice_error::redact_secrets(&redact_curl_error(stderr.trim(), &api_key))
        ));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let val: Value =
        serde_json::from_str(&text).map_err(|e| format!("Gemini応答解析エラー: {e}"))?;
    if let Some(err_msg) = val.pointer("/error/message").and_then(Value::as_str) {
        let redacted = syki_core::voice_error::redact_secrets(err_msg);
        if let Some(code) = val.pointer("/error/code").and_then(Value::as_u64) {
            return Err(format!("Gemini APIエラー ({code}): {redacted}"));
        }
        return Err(format!("Gemini APIエラー: {redacted}"));
    }

    if use_interactions {
        return extract_interactions_text(&val);
    }

    let text = extract_generate_content_text(&val);
    if text.is_empty() {
        return Err("文字起こし結果が空でした".to_string());
    }
    Ok(text)
}

pub fn transcribe_cached_file_with_config(
    data_dir: &Path,
    cache_path: &Path,
    voice_config_json: &str,
    delete_on_success: bool,
) -> Result<String, String> {
    let confined = resolve_confined_voice_cache_path(data_dir, cache_path)?;
    if !confined.is_file() {
        return Err("キャッシュファイルが見つかりません".to_string());
    }
    let cfg: Value = serde_json::from_str(voice_config_json).unwrap_or_else(|_| json!({}));
    let engine = cfg
        .get("engine")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let is_local = matches!(engine.as_str(), "whisper-local" | "speech-local" | "local");

    let res = if is_local {
        match transcribe_local_with_config(data_dir, &confined, &cfg) {
            Ok(t) => Ok(t),
            Err(e) if should_cloud_fallback(&cfg, &e) => {
                let bytes = std::fs::read(&confined).map_err(|io| io.to_string())?;
                let mime = sniff_audio_mime(&bytes, Some(&confined));
                transcribe_cloud_via_curl(data_dir, &encode_base64(&bytes), mime, &cfg)
            }
            Err(e) => Err(e),
        }
    } else {
        let bytes = std::fs::read(&confined).map_err(|io| io.to_string())?;
        let mime = sniff_audio_mime(&bytes, Some(&confined));
        transcribe_cloud_via_curl(data_dir, &encode_base64(&bytes), mime, &cfg)
    };

    if delete_on_success
        && (res.is_ok() || res.as_ref().err().is_some_and(|e| is_no_speech_error(e)))
    {
        let _ = std::fs::remove_file(&confined);
        let kept = confined.with_extension("kept");
        if kept.exists() {
            let _ = std::fs::remove_file(kept);
        }
    }
    res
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
        let engine = cfg
            .get("engine")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let is_local = matches!(engine.as_str(), "whisper-local" | "speech-local" | "local");
        let no_cache = cfg.get("noCache").and_then(Value::as_bool).unwrap_or(false);

        let res: Result<String, (String, String)> = if is_local {
            if no_cache {
                save_audio_to_temp(&audio_b64, &mime_type)
                    .and_then(|guard| {
                        match transcribe_local_with_config(&data_dir, guard.path(), &cfg) {
                            Ok(t) => Ok(t),
                            Err(e) if should_cloud_fallback(&cfg, &e) => {
                                transcribe_cloud_via_curl(&data_dir, &audio_b64, &mime_type, &cfg)
                            }
                            Err(e) => Err(e),
                        }
                    })
                    .map_err(|e| (e, String::new()))
            } else {
                match save_audio_to_cache(&data_dir, &audio_b64, &mime_type) {
                    Ok(p) => {
                        let mut guard = TempFileGuard::new(p.clone());
                        let r = match transcribe_local_with_config(&data_dir, &p, &cfg) {
                            Ok(t) => Ok(t),
                            Err(e) if should_cloud_fallback(&cfg, &e) => {
                                transcribe_cloud_via_curl(&data_dir, &audio_b64, &mime_type, &cfg)
                            }
                            Err(e) => Err(e),
                        };
                        match r {
                            Ok(t) => Ok(t),
                            Err(e) if is_no_speech_error(&e) => Err((e, String::new())),
                            Err(e) => {
                                guard.disarm();
                                Err((e, p.to_string_lossy().into_owned()))
                            }
                        }
                    }
                    Err(e) => Err((e, String::new())),
                }
            }
        } else {
            transcribe_cloud_via_curl(&data_dir, &audio_b64, &mime_type, &cfg).map_err(|e| {
                let cp = if no_cache || is_no_speech_error(&e) {
                    String::new()
                } else {
                    save_audio_to_cache(&data_dir, &audio_b64, &mime_type)
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_default()
                };
                (e, cp)
            })
        };

        let (text, error, cache_path) = match res {
            Ok(t) => (t, String::new(), String::new()),
            Err((e, cp)) => (String::new(), e, cp),
        };
        emit_rpc_event(
            &emit,
            "voice:result",
            build_voice_result_payload(&req_id, &text, &error, &cache_path, ""),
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
    }

    #[test]
    fn speech_status_reports_macos_runtime_and_haas_models() {
        let dir = tmp_dir("status");
        let st = get_speech_status(&dir, r#"{"whisper":{"model":"haas-ja-v1.5-q8_0"}}"#);
        assert_eq!(st["supported"], true);
        assert_eq!(st["defaultModel"], "haas-ja-v1.5-q8_0");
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
        keep_voice_cache(&dir, &p).unwrap();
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
    fn build_voice_result_payload_emits_structured_codes_and_redacts() {
        let ns = build_voice_result_payload("mac-1", "", "話し声が検出されませんでした", "", "");
        assert_eq!(ns["errorCode"], syki_core::voice_error::SPEECH_NO_SPEECH);
        assert_eq!(ns["noSpeech"], json!(true));

        let auth = build_voice_result_payload(
            "mac-2",
            "",
            "Gemini APIエラー (401): bad key AIzaSyAbCdEfGhIjKlMnOpQrStUv1234\nmore",
            "/tmp/mac.wav",
            "",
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
        let empty =
            build_voice_result_payload("voice_abcd", "", "話し声が検出されませんでした", "", "");
        assert_eq!(empty["reqId"], "voice_abcd");
        assert_eq!(empty["noSpeech"], true);

        let cloud_empty =
            build_voice_result_payload("voice_efgh", "", "文字起こし結果が空でした", "", "");
        assert_eq!(cloud_empty["noSpeech"], true);

        let ok = build_voice_result_payload("voice_ok01", "hello", "", "", "");
        assert!(ok.get("noSpeech").is_none());

        let hard_err = build_voice_result_payload(
            "voice_err1",
            "",
            "Gemini APIエラー: 500 internal",
            "/tmp/cache.wav",
            "",
        );
        assert!(hard_err.get("noSpeech").is_none());
    }

    #[test]
    fn host_normalization_and_google_gemini_host_reject_spoofs() {
        assert_eq!(
            normalize_api_host("https://GENERATIVELANGUAGE.GOOGLEAPIS.COM:443/v1beta"),
            Some("generativelanguage.googleapis.com".to_string())
        );
        assert_eq!(
            normalize_api_host("http://127.0.0.1:80/v1"),
            Some("127.0.0.1".to_string())
        );
        assert_eq!(
            normalize_api_host("http://[::1]:8080/v1"),
            Some("[::1]:8080".to_string())
        );
        for bad in [
            "",
            "://invalid",
            "http://bad host/v1",
            "http://example.com:notaport/v1",
            "http://example.com:0/v1",
            "http://evil\\@generativelanguage.googleapis.com",
            "http://[::1/v1",
        ] {
            assert_eq!(normalize_api_host(bad), None, "expected None for {bad:?}");
        }

        assert!(is_google_gemini_host(
            "https://GENERATIVELANGUAGE.GOOGLEAPIS.COM:443/v1beta"
        ));
        assert!(!is_google_gemini_host(
            "https://generativelanguage.googleapis.com.example/v1beta"
        ));
        assert!(!is_google_gemini_host(
            "https://generativelanguage.googleapis.com@evil.example"
        ));
        assert!(!is_google_gemini_host(
            "https://evil.example/generativelanguage.googleapis.com"
        ));
    }

    #[test]
    fn read_fallback_gemini_key_enforces_exact_host_parity() {
        let dir = tmp_dir("fallback-host");
        let cfg = json!({
            "voice": { "baseUrl": "https://custom-speech.example/v1beta", "apiKey": "" },
            "vision": { "baseUrl": "", "apiKey": "vision-gemini-key" },
            "text": { "baseUrl": "https://api.openai.com/v1", "apiKey": "openai-key" },
            "llm": { "baseUrl": "https://openrouter.ai/api/v1", "apiKey": "openrouter-key" }
        });
        std::fs::write(dir.join("config.json"), cfg.to_string()).unwrap();

        // Non-matching host, substring lookalike, userinfo spoof, path spoof, and invalid URLs must return "".
        for target in [
            "https://custom-speech.example/v1beta",
            "https://generativelanguage.googleapis.com.example/v1beta",
            "https://generativelanguage.googleapis.com@evil.example/v1beta",
            "https://evil.example/generativelanguage.googleapis.com",
            "://invalid",
        ] {
            assert_eq!(
                read_fallback_gemini_key_with_env(&dir, target, Some("env-gemini-key")),
                "",
                "must not borrow key for {target}"
            );
        }

        // Canonical/default Gemini targets borrow vision.apiKey.
        assert_eq!(
            read_fallback_gemini_key_with_env(&dir, "", Some("env-gemini-key")),
            "vision-gemini-key"
        );
        assert_eq!(
            read_fallback_gemini_key_with_env(
                &dir,
                "https://GENERATIVELANGUAGE.GOOGLEAPIS.COM:443/v1beta/",
                Some("env-gemini-key")
            ),
            "vision-gemini-key"
        );

        // Matching custom host borrows that slot's key.
        assert_eq!(
            read_fallback_gemini_key_with_env(
                &dir,
                "https://API.OPENAI.COM:443/v1beta",
                Some("env-gemini-key")
            ),
            "openai-key"
        );

        // text/llm with empty baseUrl do NOT default to Gemini; env key is used for Gemini only.
        let cfg_empty_local = json!({
            "voice": { "baseUrl": "", "apiKey": "" },
            "vision": { "baseUrl": "", "apiKey": "" },
            "text": { "baseUrl": "", "apiKey": "ollama-local-key" },
            "llm": { "apiKey": "legacy-local-key" }
        });
        std::fs::write(dir.join("config.json"), cfg_empty_local.to_string()).unwrap();
        assert_eq!(
            read_fallback_gemini_key_with_env(&dir, DEFAULT_GEMINI_BASE_URL, None),
            ""
        );
        assert_eq!(
            read_fallback_gemini_key_with_env(
                &dir,
                DEFAULT_GEMINI_BASE_URL,
                Some("env-gemini-key")
            ),
            "env-gemini-key"
        );

        let _ = std::fs::remove_dir_all(dir);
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
}
