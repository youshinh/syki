//! macOS local STT (`speech.cpp` Metal / `Haas-ja` GGUF) + Gemini cloud fallback + Voice Cache.
//!
//! Kept self-contained inside `syki-mac` with zero extra crate dependencies:
//! uses macOS system utilities (`/usr/bin/curl`, `/usr/bin/shasum`) and optional
//! `ffmpeg` (e.g. `/opt/homebrew/bin/ffmpeg`) for WebM/OGG/M4A -> 16kHz WAV conversion.

use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use chrono::Local;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use syki_core::storage::atomic::write_atomic_bytes;

const DEFAULT_GEMINI_BASE_URL: &str = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_HOST: &str = "generativelanguage.googleapis.com";
const DEFAULT_LOCAL_STT_TIMEOUT_SECS: u64 = 300;
const DEFAULT_FFMPEG_TIMEOUT_SECS: u64 = 30;
const SUBPROCESS_POLL_INTERVAL: Duration = Duration::from_millis(25);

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

struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed && self.path.exists() {
            let _ = std::fs::remove_file(&self.path);
        }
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceCacheEntry {
    pub path: String,
    pub filename: String,
    pub timestamp: String,
    pub size_str: String,
    pub size_bytes: u64,
    pub kind: String,
    pub kept: bool,
}

#[derive(Debug, Clone)]
struct CatalogPart {
    id: &'static str,
    kind: &'static str,
    role: &'static str,
    title: &'static str,
    note: &'static str,
    url: String,
    sha256: String,
    size: u64,
    entry: String,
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
    }
}

fn catalog_asr_models() -> Vec<CatalogPart> {
    let mk = |id: &'static str,
              title: &'static str,
              note: &'static str,
              url: &'static str,
              sha: &'static str,
              size: u64,
              file: &'static str| CatalogPart {
        id,
        kind: "model",
        role: "asr",
        title,
        note,
        url: url.into(),
        sha256: sha.into(),
        size,
        entry: file.into(),
    };
    vec![
        mk(
            "haas-ja-v1.5-q8_0",
            "Haas-ja v1.5 量子化版(q8_0・推奨)",
            "日本語特化の最新ASRモデル。フィラー制御・雑音耐性・フォーカス対応。約652MB",
            "https://huggingface.co/sakasegawa/Haas-ja-v1.5-GGUF/resolve/main/Haas-629M-ja-v1.5-Q8_0.gguf",
            "33e969d6609e7f511b2bdadbbe32630ce86ec68f179c9d8ee51639d07aea294b",
            683_840_800,
            "Haas-629M-ja-v1.5-Q8_0.gguf",
        ),
        mk(
            "haas-ja-v1.5-q5_k",
            "Haas-ja v1.5 バランス版(q5_k)",
            "高精度を維持しつつ軽量化した日本語ASRモデル。約434MB",
            "https://huggingface.co/sakasegawa/Haas-ja-v1.5-GGUF/resolve/main/Haas-629M-ja-v1.5-Q5_K.gguf",
            "dcf8e22a351ea156bb48109c22c36e8f1b8c35c5669c5a3841679286b47e457d",
            455_480_608,
            "Haas-629M-ja-v1.5-Q5_K.gguf",
        ),
        mk(
            "haas-ja-v1.5-q4_k",
            "Haas-ja v1.5 超軽量版(q4_k)",
            "メモリ消費を抑えた高速・軽量日本語ASRモデル。約362MB",
            "https://huggingface.co/sakasegawa/Haas-ja-v1.5-GGUF/resolve/main/Haas-629M-ja-v1.5-Q4_K.gguf",
            "7b3070e07c37450d1d66a9bf90d7edb7d753e653aa2f40038f57bb9fed594daf",
            379_360_544,
            "Haas-629M-ja-v1.5-Q4_K.gguf",
        ),
        mk(
            "haas-ja-v1.0-q8_0",
            "Haas-ja v1.0 量子化版(q8_0・推奨)",
            "日本語特化の超高速・高精度ストリーミング対応ASRモデル。約626MB",
            "https://huggingface.co/sakasegawa/Haas-ja-v1.0-GGUF/resolve/main/Haas-616M-ja-v1.0-Q8_0.gguf",
            "cd5f60b2f1c411404b83fca4a65e3ce30a26d9e951b6a346529e65f22758afeb",
            656_381_472,
            "Haas-616M-ja-v1.0-Q8_0.gguf",
        ),
        mk(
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

fn catalog_addons() -> Vec<CatalogPart> {
    let mk = |id: &'static str,
              role: &'static str,
              title: &'static str,
              note: &'static str,
              url: &'static str,
              sha: &'static str,
              size: u64,
              file: &'static str| CatalogPart {
        id,
        kind: "model",
        role,
        title,
        note,
        url: url.into(),
        sha256: sha.into(),
        size,
        entry: file.into(),
    };
    vec![
        mk(
            "silero-vad",
            "vad",
            "Silero VAD v6.2 (音声区間検出)",
            "リアルタイム無音検知モデル。約1.2MB",
            "https://huggingface.co/sakasegawa/silero-vad-GGUF/resolve/main/silero-vad-309K-v6.2-F32.gguf",
            "2fc312514e5fc4fa4ffd02b25c76a4853fa4130e8fb9777d01502183b01238cb",
            1_238_624,
            "silero-vad-309K-v6.2-F32.gguf",
        ),
        mk(
            "nemotron-3-diarization",
            "diarize",
            "Nemotron-3 Diarization (話者識別)",
            "会議録音で発言者を分離・識別するモデル。約106MB",
            "https://huggingface.co/sakasegawa/Nemotron-3-Diarization-GGUF/resolve/main/Nemotron-3-Diarization-99M-Q8_0.gguf",
            "336df6350dce2ea5ff06aa6e2b249d331a859ced13305fbb45c44bdb3c0abe20",
            106_179_488,
            "Nemotron-3-Diarization-99M-Q8_0.gguf",
        ),
        mk(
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

pub fn speech_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("speech")
}

pub fn voice_cache_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("voice-cache")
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
    cfg.pointer("/whisper/model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("haas-ja-v1.5-q8_0")
        .to_string()
}

fn validate_safe_filename(base: &str) -> Result<(), String> {
    if base.is_empty()
        || base == "."
        || base == ".."
        || base.contains('/')
        || base.contains('\\')
        || base.contains(':')
        || base.contains('\0')
    {
        return Err(format!("unsafe filename: {base}"));
    }
    let mut comps = Path::new(base).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(name)), None) if name == base => Ok(()),
        _ => Err(format!("unsafe filename: {base}")),
    }
}

fn validate_sha256_hex(raw: &str) -> Result<String, String> {
    let s = raw.trim().to_ascii_lowercase();
    if s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(s)
    } else {
        Err("SHA-256 ダイジェスト (64文字の16進数) が不正です".to_string())
    }
}

fn validate_custom_model_url(raw_url: &str) -> Result<(String, String), String> {
    let url = raw_url.trim();
    if url.is_empty() {
        return Err("カスタムモデルの URL が空です".to_string());
    }
    if url.chars().any(char::is_control) {
        return Err("カスタムモデルの URL に不正な文字が含まれています".to_string());
    }
    if !url.starts_with("https://") {
        return Err("カスタムモデルの URL は https:// のみ指定できます".to_string());
    }
    let without_query = url.split(['?', '#']).next().unwrap_or(url);
    let after = &without_query["https://".len()..];
    let Some((host, path)) = after.split_once('/') else {
        return Err("カスタムモデルの URL にファイル名が含まれていません".to_string());
    };
    if host.is_empty() || host.contains(char::is_whitespace) || host.contains('\\') {
        return Err("カスタムモデルの URL のホスト名が不正です".to_string());
    }
    if path.is_empty() || path.contains('\\') || path.split('/').any(|s| s == "..") {
        return Err("カスタムモデルの URL パスが安全ではありません".to_string());
    }
    let base = path
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "カスタムモデルの URL にファイル名が含まれていません".to_string())?;
    validate_safe_filename(base)?;
    Ok((url.to_string(), base.to_string()))
}

fn resolve_model_part(cfg: &Value) -> Option<CatalogPart> {
    let id = selected_model_id(cfg);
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
        });
    }
    catalog_asr_models()
        .into_iter()
        .find(|m| m.id == id)
        .or_else(|| catalog_asr_models().into_iter().next())
}

fn resolve_part_for(which: &str, cfg: &Value) -> Option<CatalogPart> {
    if which == "runtime" {
        return Some(catalog_runtime_speech());
    }
    if which == "model" {
        return resolve_model_part(cfg);
    }
    if let Some(addon_id) = which.strip_prefix("addon:") {
        return catalog_addons().into_iter().find(|a| a.id == addon_id);
    }
    None
}

fn part_status_json(dir: &Path, part: &CatalogPart) -> Value {
    let p = if part.id.starts_with("speech-runtime") {
        find_speech_binary(dir).unwrap_or_else(|| dir.join(&part.entry))
    } else {
        dir.join(&part.entry)
    };
    let meta = std::fs::metadata(&p).ok();
    let installed = meta
        .as_ref()
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false);
    let size = meta.map(|m| m.len()).unwrap_or(0);
    json!({
        "installed": installed,
        "size": size,
        "path": p.to_string_lossy(),
    })
}

fn part_view_json(dir: &Path, part: &CatalogPart) -> Value {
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
        "status": part_status_json(dir, part),
    })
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

    let models: Vec<Value> = catalog_asr_models()
        .iter()
        .map(|m| part_view_json(&dir, m))
        .collect();
    let addons: Vec<Value> = catalog_addons()
        .iter()
        .map(|a| part_view_json(&dir, a))
        .collect();
    let custom = if mid == "custom-url" {
        resolve_model_part(&cfg).map(|c| part_view_json(&dir, &c))
    } else {
        None
    };

    json!({
        "supported": true,
        "available": rt_installed && model_installed,
        "storageDir": dir.to_string_lossy(),
        "defaultModel": "haas-ja-v1.5-q8_0",
        "runtime": part_view_json(&dir, &rt),
        "models": models,
        "addons": addons,
        "custom": custom,
        "local": {
            "ready": rt_installed && model_installed,
            "runtimeInstalled": rt_installed,
            "modelInstalled": model_installed,
            "reason": reason,
            "reasonCode": reason_code,
            "modelWarning": "",
        }
    })
}

pub fn validate_whisper_model_file(path: &Path) -> Result<Value, String> {
    if path.to_string_lossy().contains('\0') {
        return Err("invalid model path".to_string());
    }
    let meta = std::fs::metadata(path).map_err(|e| format!("model file unreadable: {e}"))?;
    if !meta.is_file() {
        return Err("path is not a file".to_string());
    }
    if meta.len() < 1024 {
        return Err("model file is too small to be a valid GGUF/GGML model".to_string());
    }
    Ok(json!({
        "valid": true,
        "path": path.to_string_lossy(),
        "bytes": meta.len()
    }))
}

pub fn prefetch_model_async(data_dir: PathBuf) {
    std::thread::spawn(move || {
        let dir = speech_dir(&data_dir);
        let Ok(rd) = std::fs::read_dir(&dir) else {
            return;
        };
        let mut best: Option<(u64, PathBuf)> = None;
        for entry in rd.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let ext = p
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if matches!(ext.as_str(), "gguf" | "bin") {
                if let Ok(m) = entry.metadata() {
                    if best.as_ref().map(|(sz, _)| m.len() > *sz).unwrap_or(true) {
                        best = Some((m.len(), p));
                    }
                }
            }
        }
        if let Some((_, path)) = best {
            if let Ok(mut f) = std::fs::File::open(path) {
                use std::io::Read;
                let mut buf = vec![0u8; 256 * 1024];
                while let Ok(n) = f.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                }
            }
        }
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
        if !part.url.starts_with("https://") {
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

        let mut child = match Command::new("/usr/bin/curl")
            .args(["-fSL", "--retry", "2", "--connect-timeout", "20", "-o"])
            .arg(&tmp_path)
            .arg(&part.url)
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
                &format!("ダウンロード失敗: {}", err_txt.trim()),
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

fn audio_ext_for_mime(mime_type: &str) -> &'static str {
    if mime_type.contains("wav") {
        "wav"
    } else if mime_type.contains("ogg") {
        "ogg"
    } else if mime_type.contains("m4a") || mime_type.contains("mp4") {
        "m4a"
    } else {
        "webm"
    }
}

fn sniff_audio_mime(bytes: &[u8], path: Option<&Path>) -> &'static str {
    if bytes.len() >= 8 && &bytes[4..8] == b"ftyp" {
        return "audio/mp4";
    }
    if bytes.len() >= 4 && &bytes[0..4] == b"OggS" {
        return "audio/ogg";
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        return "audio/wav";
    }
    if let Some(ext) = path.and_then(|p| p.extension()).and_then(|e| e.to_str()) {
        match ext.to_ascii_lowercase().as_str() {
            "wav" => return "audio/wav",
            "ogg" => return "audio/ogg",
            "m4a" | "mp4" => return "audio/mp4",
            _ => {}
        }
    }
    "audio/webm"
}

fn save_audio_to_temp(audio_b64: &str, mime_type: &str) -> Result<TempFileGuard, String> {
    let bytes = decode_base64(audio_b64)?;
    let ext = audio_ext_for_mime(mime_type);
    let stamp = Local::now().format("%Y%m%d-%H%M%S-%3f").to_string();
    let seq = TEMP_AUDIO_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let path = std::env::temp_dir().join(format!("syki-voice-tmp-{pid}-{stamp}-{seq}.{ext}"));
    write_atomic_bytes(&path, &bytes).map_err(|e| e.to_string())?;
    Ok(TempFileGuard::new(path))
}

pub fn save_audio_to_cache(
    data_dir: &Path,
    audio_b64: &str,
    mime_type: &str,
) -> Result<PathBuf, String> {
    let bytes = decode_base64(audio_b64)?;
    let ext = audio_ext_for_mime(mime_type);
    let dir = voice_cache_dir(data_dir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = Local::now().format("%Y%m%d-%H%M%S-%3f").to_string();
    let path = dir.join(format!("voice-{stamp}.{ext}"));
    write_atomic_bytes(&path, &bytes).map_err(|e| e.to_string())?;
    Ok(path)
}

fn format_byte_size(bytes: u64) -> String {
    if bytes >= 1024 * 1024 {
        format!("{:.1} MB", (bytes as f64) / (1024.0 * 1024.0))
    } else if bytes >= 1024 {
        format!("{} KB", bytes / 1024)
    } else {
        format!("{bytes} B")
    }
}

pub fn list_voice_caches(data_dir: &Path) -> Vec<VoiceCacheEntry> {
    let dir = voice_cache_dir(data_dir);
    let Ok(rd) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in rd.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("");
        if !matches!(
            ext.to_ascii_lowercase().as_str(),
            "wav" | "webm" | "ogg" | "m4a" | "mp4"
        ) {
            continue;
        }
        let meta = entry.metadata().ok();
        let size_bytes = meta.as_ref().map(|m| m.len()).unwrap_or(0);
        if size_bytes == 0 {
            continue;
        }
        let filename = p
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string();
        let timestamp = meta
            .as_ref()
            .and_then(|m| m.modified().ok())
            .map(|t| {
                chrono::DateTime::<Local>::from(t)
                    .format("%Y/%m/%d %H:%M:%S")
                    .to_string()
            })
            .unwrap_or_else(|| Local::now().format("%Y/%m/%d %H:%M:%S").to_string());
        out.push(VoiceCacheEntry {
            path: p.to_string_lossy().into_owned(),
            filename,
            timestamp,
            size_str: format_byte_size(size_bytes),
            size_bytes,
            kind: "voice".to_string(),
            kept: p.with_extension("kept").exists(),
        });
    }
    out.sort_by(|a, b| b.timestamp.cmp(&a.timestamp));
    out
}

pub fn resolve_confined_voice_cache_path(
    data_dir: &Path,
    cache_path: &Path,
) -> Result<PathBuf, String> {
    let cache_dir = voice_cache_dir(data_dir);
    let canon_dir = std::fs::canonicalize(&cache_dir)
        .map_err(|_| "voice cache path is outside the voice cache directory".to_string())?;
    match std::fs::canonicalize(cache_path) {
        Ok(canon) if canon.starts_with(&canon_dir) && canon != canon_dir => Ok(canon),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let Some(Component::Normal(name)) = cache_path.components().next_back() else {
                return Err("voice cache path is outside the voice cache directory".to_string());
            };
            let Some(parent) = cache_path.parent() else {
                return Err("voice cache path is outside the voice cache directory".to_string());
            };
            let canon_parent = std::fs::canonicalize(parent)
                .map_err(|_| "voice cache path is outside the voice cache directory".to_string())?;
            if canon_parent.starts_with(&canon_dir) {
                Ok(canon_parent.join(name))
            } else {
                Err("voice cache path is outside the voice cache directory".to_string())
            }
        }
        _ => Err("voice cache path is outside the voice cache directory".to_string()),
    }
}

pub fn keep_voice_cache(data_dir: &Path, cache_path: &Path) -> Result<(), String> {
    let confined = resolve_confined_voice_cache_path(data_dir, cache_path)?;
    if !confined.is_file() {
        return Err("cache file not found".to_string());
    }
    write_atomic_bytes(&confined.with_extension("kept"), b"1").map_err(|e| e.to_string())
}

pub fn discard_voice_cache(data_dir: &Path, cache_path: &Path) -> Result<(), String> {
    let confined = resolve_confined_voice_cache_path(data_dir, cache_path)?;
    if confined.is_dir() {
        return Err("voice cache path is a directory".to_string());
    }
    if confined.exists() {
        std::fs::remove_file(&confined).map_err(|e| e.to_string())?;
    }
    let kept = confined.with_extension("kept");
    if kept.exists() {
        let _ = std::fs::remove_file(kept);
    }
    Ok(())
}

pub fn discard_all_voice_caches(data_dir: &Path) -> Result<(), String> {
    let dir = voice_cache_dir(data_dir);
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn parse_speech_json_output(raw: &str) -> String {
    if let Ok(val) = serde_json::from_str::<Value>(raw.trim()) {
        if let Some(t) = val.get("text").and_then(Value::as_str) {
            let trimmed = t.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
        if let Some(regions) = val.get("regions").and_then(Value::as_array) {
            let joined: Vec<&str> = regions
                .iter()
                .filter_map(|r| r.get("text").and_then(Value::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect();
            if !joined.is_empty() {
                return joined.join("\n");
            }
        }
        if val.is_object() {
            return String::new();
        }
    }
    raw.trim().to_string()
}

fn haas_v15_extra_args(model_id: &str, model_path: &Path, cfg: &Value) -> Vec<String> {
    let file_lower = model_path
        .file_name()
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let is_haas_v15 = model_id.starts_with("haas-ja-v1.5")
        || (file_lower.contains("haas-") && file_lower.contains("v1.5"));
    if !is_haas_v15 {
        return Vec::new();
    }
    let mut args = Vec::new();
    if let Some(mode) = cfg
        .pointer("/whisper/transcriptMode")
        .and_then(Value::as_str)
        .map(str::trim)
    {
        if matches!(mode, "verbatim" | "intended") {
            args.push("--transcript-mode".to_string());
            args.push(mode.to_string());
        }
    }
    if let Some(voice_path) = cfg
        .pointer("/whisper/focusVoicePath")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if Path::new(voice_path).is_file() {
            args.push("--add-voice".to_string());
            args.push(format!("focus={voice_path}"));
            args.push("--voice".to_string());
            args.push("focus".to_string());
        }
    }
    args
}

fn run_command_with_timeout(
    cmd: &mut Command,
    timeout: Duration,
    label: &str,
) -> Result<std::process::Output, String> {
    use std::io::Read;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("{label} spawn failed: {e}"))?;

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
    let stdout = stdout_h.join().unwrap_or_default();
    let stderr = stderr_h.join().unwrap_or_default();
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

fn ensure_wav_input_if_needed(
    audio_path: &Path,
    timeout: Duration,
) -> (PathBuf, Option<TempFileGuard>, bool) {
    let is_wav = std::fs::File::open(audio_path)
        .ok()
        .and_then(|mut f| {
            use std::io::Read;
            let mut hdr = [0u8; 12];
            f.read_exact(&mut hdr).ok()?;
            Some(&hdr[0..4] == b"RIFF" && &hdr[8..12] == b"WAVE")
        })
        .unwrap_or(false);
    if is_wav {
        return (audio_path.to_path_buf(), None, true);
    }
    let Some(ffmpeg_bin) = find_ffmpeg_binary() else {
        return (audio_path.to_path_buf(), None, false);
    };
    let tmp_wav = audio_path.with_extension("tmp16k.wav");
    let guard = TempFileGuard::new(tmp_wav.clone());
    let mut cmd = Command::new(ffmpeg_bin);
    cmd.args([
        "-loglevel",
        "error",
        "-y",
        "-i",
        &audio_path.to_string_lossy(),
        "-vn",
        "-ar",
        "16000",
        "-ac",
        "1",
        "-c:a",
        "pcm_s16le",
        &tmp_wav.to_string_lossy(),
    ]);
    let ok = run_command_with_timeout(&mut cmd, timeout, "ffmpeg")
        .map(|o| o.status.success())
        .unwrap_or(false);
    if ok && tmp_wav.is_file() {
        (tmp_wav, Some(guard), true)
    } else {
        drop(guard);
        (audio_path.to_path_buf(), None, false)
    }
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

    let threads = cfg
        .pointer("/whisper/threads")
        .and_then(Value::as_u64)
        .unwrap_or(0);

    let mut cmd = Command::new(&engine);
    if let Some(parent) = engine.parent() {
        cmd.current_dir(parent);
    }
    cmd.arg("asr").arg(&model_path);

    let vad = dir.join("silero-vad-309K-v6.2-F32.gguf");
    let has_vad = vad.is_file();
    if has_vad {
        cmd.arg("--vad").arg(&vad);
    }
    if has_vad
        && cfg
            .pointer("/whisper/diarize")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    {
        let dz = dir.join("Nemotron-3-Diarization-99M-Q8_0.gguf");
        if dz.is_file() {
            cmd.arg("--diarize").arg(&dz);
        }
    }
    if cfg
        .pointer("/whisper/enhance")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        let en = dir.join("NVIDIA-NemotronLabs-RE-USE-10M-F32.gguf");
        if en.is_file() {
            cmd.arg("--enhance").arg(&en);
        }
    }
    if cfg
        .pointer("/whisper/timestamps")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        cmd.arg("--timestamps");
    }
    for arg in haas_v15_extra_args(&mid, &model_path, cfg) {
        cmd.arg(arg);
    }
    cmd.args(["--format", "json"]);
    if threads > 0 {
        cmd.arg("--threads").arg(threads.to_string());
    }
    cmd.arg(&input_path);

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
        return Err("話し声が検出されませんでした".to_string());
    }
    Ok(text)
}

pub fn is_no_speech_error(err: &str) -> bool {
    syki_core::voice_error::is_no_speech_error(err)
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

fn strip_v1beta_suffix(base: &str) -> String {
    let s = base.trim().trim_end_matches('/');
    s.strip_suffix("/v1beta").unwrap_or(s).to_string()
}

fn resolve_cloud_base_url(cfg: &Value) -> String {
    let raw = cfg
        .get("baseUrl")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if raw.is_empty() {
        DEFAULT_GEMINI_BASE_URL.to_string()
    } else {
        strip_v1beta_suffix(raw)
    }
}

fn read_fallback_gemini_key(data_dir: &Path) -> String {
    if let Ok(raw) = std::fs::read_to_string(data_dir.join("config.json")) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            for slot in ["voice", "vision"] {
                if let Some(k) = val
                    .get(slot)
                    .and_then(|s| s.get("apiKey"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return k.to_string();
                }
            }
        }
    }
    std::env::var("GEMINI_API_KEY")
        .ok()
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

fn should_use_interactions_api(api_style: &str, model: &str) -> bool {
    api_style.eq_ignore_ascii_case("interactions")
        || (api_style.eq_ignore_ascii_case("auto") && model.contains("3.5-transcribe"))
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
    let base = resolve_cloud_base_url(cfg);
    let model = cfg
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("gemini-transcribe-1");
    let mut api_key = cfg
        .get("apiKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if api_key.is_empty() {
        api_key = read_fallback_gemini_key(data_dir);
    }
    if api_key.is_empty() && base.contains(DEFAULT_GEMINI_HOST) {
        return Err("Gemini APIキーが設定されていません".to_string());
    }

    let api_style = cfg
        .get("apiStyle")
        .and_then(Value::as_str)
        .unwrap_or("auto")
        .trim();
    let mime_clean = mime_type.split(';').next().unwrap_or("audio/webm").trim();
    let use_interactions = should_use_interactions_api(api_style, model);

    let (url, body) = if use_interactions {
        let mode_str = cfg.get("mode").and_then(Value::as_str).unwrap_or("smart");
        let mode_val = if mode_str.eq_ignore_ascii_case("verbatim") {
            json!({ "type": "verbatim" })
        } else {
            json!("smart")
        };
        let mut tc = serde_json::Map::new();
        tc.insert("mode".to_string(), mode_val);
        if let Some(codes) = cfg.get("languageCodes").and_then(Value::as_array) {
            if !codes.is_empty() {
                tc.insert("language_codes".to_string(), Value::Array(codes.clone()));
            }
        }
        (
            format!("{base}/v1beta/interactions"),
            json!({
                "model": model.trim_start_matches("models/"),
                "store": false,
                "input": [{ "type": "audio", "data": clean_b64, "mime_type": mime_clean }],
                "generation_config": { "transcription_config": Value::Object(tc) }
            }),
        )
    } else {
        let custom_prompt = cfg
            .get("prompt")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let is_dedicated = model.contains("transcribe");
        let mut parts = Vec::new();
        if let Some(p) = custom_prompt {
            parts.push(json!({ "text": p }));
        } else if !is_dedicated {
            parts.push(json!({
                "text": "この音声を正確に文字起こししてください。前置きや解説は不要です。句読点を含む自然な日本語テキストのみを出力してください。"
            }));
        }
        parts.push(json!({
            "inline_data": { "mime_type": mime_clean, "data": clean_b64 }
        }));
        let body = if is_dedicated {
            let mut audio_cfg = serde_json::Map::new();
            if let Some(codes) = cfg.get("languageCodes").and_then(Value::as_array) {
                if !codes.is_empty() {
                    audio_cfg.insert("languageCodes".to_string(), Value::Array(codes.clone()));
                }
            }
            json!({
                "contents": [{ "role": "user", "parts": parts }],
                "generationConfig": { "audioTranscriptionConfig": Value::Object(audio_cfg) }
            })
        } else {
            json!({ "contents": [{ "parts": parts }] })
        };
        (
            format!(
                "{base}/v1beta/models/{}:generateContent",
                model.trim_start_matches("models/")
            ),
            body,
        )
    };

    let seq = TEMP_AUDIO_SEQ.fetch_add(1, Ordering::Relaxed);
    let body_path =
        std::env::temp_dir().join(format!("syki-gemini-req-{}-{seq}.json", std::process::id()));
    let _body_guard = TempFileGuard::new(body_path.clone());
    write_atomic_bytes(&body_path, body.to_string().as_bytes()).map_err(|e| e.to_string())?;

    let mut cmd = Command::new("/usr/bin/curl");
    cmd.args([
        "-sS",
        "--connect-timeout",
        "20",
        "--max-time",
        "180",
        "-X",
        "POST",
        "-H",
        "Content-Type: application/json",
    ]);
    if !api_key.is_empty() {
        cmd.arg("-H").arg(format!("x-goog-api-key: {api_key}"));
    }
    cmd.arg("--data-binary")
        .arg(format!("@{}", body_path.to_string_lossy()))
        .arg(&url);

    let out = run_command_with_timeout(&mut cmd, Duration::from_secs(190), "curl")?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!(
            "Gemini接続エラー: {}",
            syki_core::voice_error::redact_secrets(stderr.trim())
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
        if let Some(out_text) = val.get("output_text").and_then(Value::as_str) {
            let trimmed = out_text.trim();
            if !trimmed.is_empty() {
                return Ok(trimmed.to_string());
            }
        }
        let mut combined = String::new();
        if let Some(steps) = val.get("steps").and_then(Value::as_array) {
            for step in steps {
                if step.get("type").and_then(Value::as_str) != Some("model_output") {
                    continue;
                }
                if let Some(contents) = step.get("content").and_then(Value::as_array) {
                    for c in contents {
                        if c.get("type").and_then(Value::as_str) == Some("text") {
                            if let Some(t) = c.get("text").and_then(Value::as_str) {
                                combined.push_str(t);
                            }
                        }
                    }
                }
            }
        }
        let trimmed = combined.trim();
        if trimmed.is_empty() {
            return Err("話し声が検出されませんでした".to_string());
        }
        return Ok(trimmed.to_string());
    }

    let mut combined = String::new();
    if let Some(parts) = val
        .pointer("/candidates/0/content/parts")
        .and_then(Value::as_array)
    {
        for p in parts {
            if p.get("thought").and_then(Value::as_bool) == Some(true) {
                continue;
            }
            if let Some(t) = p.get("text").and_then(Value::as_str) {
                combined.push_str(t);
            }
        }
    }
    let trimmed = combined.trim();
    if trimmed.is_empty() {
        return Err("文字起こし結果が空でした".to_string());
    }
    Ok(trimmed.to_string())
}

fn should_cloud_fallback(cfg: &Value, err: &str) -> bool {
    cfg.pointer("/whisper/cloudFallback")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        && !is_no_speech_error(err)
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
}
