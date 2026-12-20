//! Local STT (`speech.cpp` / `Haas-ja`), Pure-Rust PCM16 WAV encoder, and Voice Cache (#14).

use std::os::windows::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use chrono::Local;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use syki_core::rpc::RpcEvent;
use syki_core::storage::atomic::write_atomic_bytes;
use syki_core::voice_error;

use crate::llm::normalize_api_host;
use crate::rpc_dispatch::EventSender;
use crate::verified_download::TempFileGuard;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const DEFAULT_LOCAL_STT_TIMEOUT_SECS: u64 = 300;
const DEFAULT_FFMPEG_TIMEOUT_SECS: u64 = 30;
const SUBPROCESS_POLL_INTERVAL: Duration = Duration::from_millis(25);

static INSTALL_STATE: crate::model_installer::InstallState =
    crate::model_installer::InstallState::new();
static ACTIVE_INSTALL_REQ_ID: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static LOCAL_STT_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static TEMP_AUDIO_SEQ: AtomicU64 = AtomicU64::new(0);

fn active_install_req_id() -> &'static Mutex<Option<String>> {
    ACTIVE_INSTALL_REQ_ID.get_or_init(|| Mutex::new(None))
}

fn local_stt_lock() -> &'static Mutex<()> {
    LOCAL_STT_LOCK.get_or_init(|| Mutex::new(()))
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

pub const NO_SPEECH_ERROR_MSG: &str = voice_error::NO_SPEECH_ERROR_MSG;

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TranscriptionOutcome {
    pub text: String,
    pub error: String,
    pub error_code: Option<&'static str>,
    pub no_speech: bool,
    pub cache_path: String,
    pub failed_chunks: Option<Vec<usize>>,
}

impl TranscriptionOutcome {
    pub fn success(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            error: String::new(),
            error_code: None,
            no_speech: false,
            cache_path: String::new(),
            failed_chunks: None,
        }
    }

    pub fn no_speech(message: impl Into<String>) -> Self {
        Self {
            text: String::new(),
            error: message.into(),
            error_code: Some(voice_error::SPEECH_NO_SPEECH),
            no_speech: true,
            cache_path: String::new(),
            failed_chunks: None,
        }
    }

    pub fn failure(error: impl Into<String>) -> Self {
        let error = error.into();
        let error_code = (!error.is_empty()).then(|| voice_error::classify_speech_error(&error));
        Self {
            text: String::new(),
            error,
            error_code,
            no_speech: false,
            cache_path: String::new(),
            failed_chunks: None,
        }
    }

    pub fn partial(
        text: impl Into<String>,
        error: impl Into<String>,
        failed_chunks: Vec<usize>,
    ) -> Self {
        let error = error.into();
        let error_code = (!error.is_empty()).then(|| voice_error::classify_speech_error(&error));
        Self {
            text: text.into(),
            error,
            error_code,
            no_speech: false,
            cache_path: String::new(),
            failed_chunks: Some(failed_chunks),
        }
    }

    pub fn is_success(&self) -> bool {
        !self.no_speech && self.error.is_empty() && !self.text.trim().is_empty()
    }

    #[cfg(test)]
    pub fn with_cache_path(mut self, cache_path: impl Into<String>) -> Self {
        self.cache_path = cache_path.into();
        self
    }

    pub fn into_result(self) -> Result<String, String> {
        if self.is_success() {
            Ok(self.text)
        } else if !self.error.is_empty() {
            Err(self.error)
        } else {
            Err(NO_SPEECH_ERROR_MSG.to_string())
        }
    }

    pub fn to_voice_result_payload(&self, req_id: &str, refine_err: &str) -> Value {
        voice_error::build_voice_result_payload(
            req_id,
            &self.text,
            &self.error,
            self.error_code,
            self.no_speech,
            &self.cache_path,
            refine_err,
            None,
            self.failed_chunks.as_deref(),
        )
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KeepVoiceCacheResult {
    pub rel_path: String,
    pub file_url: String,
}

/// Encodes mono 16kHz `i16` PCM samples into a 44-byte-header RIFF/WAVE file in pure Rust.
pub fn encode_wav_pcm16(samples: &[i16], sample_rate: u32, channels: u16) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let byte_rate = sample_rate * (channels as u32) * 2;
    let block_align = channels * 2;
    let mut out = Vec::with_capacity(44 + data_bytes as usize);

    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes()); // PCM chunk size
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM format = 1
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());
    for &s in samples {
        out.extend_from_slice(&s.to_le_bytes());
    }
    out
}

/// Linearly resamples interleaved `f32` stereo/mono audio down to mono 16kHz `i16` samples.
pub fn resample_f32_to_mono_16k_i16(samples: &[f32], src_rate: u32, src_channels: u16) -> Vec<i16> {
    if samples.is_empty() || src_rate == 0 || src_channels == 0 {
        return Vec::new();
    }
    let ch = src_channels as usize;
    let frames = samples.len() / ch;
    if frames == 0 {
        return Vec::new();
    }
    let dst_frames = ((frames as u64) * 16_000 / (src_rate as u64)).max(1) as usize;
    let mut out = Vec::with_capacity(dst_frames);
    for i in 0..dst_frames {
        let src_pos = (i as f64) * (frames as f64) / (dst_frames as f64);
        let idx = (src_pos as usize).min(frames - 1);
        let mut sum = 0.0f32;
        for c in 0..ch {
            sum += samples[idx * ch + c];
        }
        let mono = (sum / ch as f32).clamp(-1.0, 1.0);
        out.push((mono * 32767.0) as i16);
    }
    out
}

pub fn speech_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("speech")
}

pub fn voice_cache_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("voice-cache")
}

/// Hints the OS to page-cache the largest local ASR model file asynchronously while the user speaks.
pub fn prefetch_model_async(data_dir: PathBuf) {
    prefetch_model_async_with_guard(data_dir, None);
}

pub fn prefetch_model_async_with_guard(
    data_dir: PathBuf,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
) {
    std::thread::spawn(move || {
        let _task_guard = task_guard;
        let base = speech_dir(&data_dir);
        let mut best: Option<(u64, PathBuf)> = None;
        for sub in [base.clone(), base.join("models")] {
            if let Ok(rd) = std::fs::read_dir(&sub) {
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
                    if matches!(ext.as_str(), "bin" | "gguf" | "onnx") {
                        if let Ok(m) = entry.metadata() {
                            if best.as_ref().map(|(sz, _)| m.len() > *sz).unwrap_or(true) {
                                best = Some((m.len(), p));
                            }
                        }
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

pub fn validate_whisper_model_file(path: &Path) -> Result<Value, String> {
    crate::dialogs::validate_local_path(path)?;
    let meta = std::fs::metadata(path).map_err(|e| format!("model file unreadable: {e}"))?;
    if !meta.is_file() {
        return Err("path is not a file".to_string());
    }
    if meta.len() < 1024 {
        return Err("model file is too small to be a valid Whisper GGML/GGUF model".to_string());
    }
    Ok(json!({
        "valid": true,
        "path": path.to_string_lossy(),
        "bytes": meta.len()
    }))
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
    is_zip: bool,
    extract_patterns: &'static [&'static str],
}

fn catalog_runtime_speech() -> CatalogPart {
    CatalogPart {
        id: "speech-runtime-v0.20.0-win-x64",
        kind: "runtime",
        role: "runtime",
        title: "speech.cpp 実行ファイル (v0.20.0 / Windows x64 AVX2/Vulkan)",
        note: "軽量・高速なローカル音声認識エンジン(Haas-ja-v1.5対応、約20MB)",
        url: "https://github.com/nyosegawa/speech.cpp/releases/download/v0.20.0/speech-0.20.0-windows-x64-vulkan.zip".into(),
        sha256: "cf375bfb105aa46ec982c041cd03826d7ff8aff98e31d2cc5cb103bafa3f30c2".into(),
        size: 21_198_547,
        entry: "speech-cpp/speech.exe".into(),
        is_zip: true,
        extract_patterns: &["speech.exe", "speech.dll", "ggml*.dll"],
    }
}

fn catalog_runtime_whisper() -> CatalogPart {
    CatalogPart {
        id: "whisper-runtime-b5130-win-x64",
        kind: "runtime",
        role: "runtime",
        title: "Whisper 実行ファイル (whisper.cpp b5130 / Windows x64 CPU)",
        note: "音声認識を実行する小さなプログラム(約9MB)",
        url: "https://github.com/ggml-org/whisper.cpp/releases/download/b5130/whisper-bin-x64.zip"
            .into(),
        sha256: "f9ec6c52a2e949b62ab51fa21d0d497958f9e41c3010c157c4e42932d5316f3c".into(),
        size: 8_573_270,
        entry: "whisper-cpp/whisper-cli.exe".into(),
        is_zip: true,
        extract_patterns: &["whisper-cli.exe", "whisper.dll", "ggml*.dll"],
    }
}

fn catalog_runtime_sherpa() -> CatalogPart {
    CatalogPart {
        id: "sherpa-onnx-v2.0.3-win-x64",
        kind: "runtime",
        role: "runtime",
        title: "sherpa-onnx 実行ファイル (v2.0.3 / Windows x64 CPU)",
        note: "Nemotron 3.5 ストリーミングASR対応エンジン(約30MB)",
        url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.3/sherpa-onnx-v2.0.3-win-x64-shared-MT-Release-no-tts.tar.bz2".into(),
        sha256: "e1536db1fcd1dde829f3cf26dfdbf60909aee6984983f6cd16b03b1352ac43fc".into(),
        size: 30_850_705,
        entry: "sherpa-onnx/sherpa-onnx.exe".into(),
        is_zip: false,
        extract_patterns: &[
            "sherpa-onnx-v2.0.3-win-x64-shared-MT-Release-no-tts/bin/sherpa-onnx.exe",
            "sherpa-onnx-v2.0.3-win-x64-shared-MT-Release-no-tts/bin/onnxruntime.dll",
            "sherpa-onnx-v2.0.3-win-x64-shared-MT-Release-no-tts/bin/onnxruntime_providers_shared.dll",
        ],
    }
}

fn catalog_asr_models() -> Vec<CatalogPart> {
    let mk = |id: &'static str,
              title: &'static str,
              note: &'static str,
              url: String,
              sha: &'static str,
              size: u64,
              file: &'static str| CatalogPart {
        id,
        kind: "model",
        role: "asr",
        title,
        note,
        url,
        sha256: sha.into(),
        size,
        entry: file.into(),
        is_zip: false,
        extract_patterns: &[],
    };
    vec![
        CatalogPart {
            id: "nemotron-3.5-asr-ja-dialogue",
            kind: "model",
            role: "asr",
            title: "Nemotron 3.5 ASR ja-dialogue (対話・相づち特化)",
            note: "DeNA調整の日本語ストリーミングASR。相づち・雑音耐性に優れる。約438MB",
            url: "https://huggingface.co/youshinh/nemotron-3.5-asr-streaming-0.6b-ja-dialogue-onnx/resolve/main/nemotron-3.5-asr-streaming-0.6b-ja-dialogue-560ms-int8.zip".into(),
            sha256: "8a6e477fb97154ddafeca5e6a43f25d351f783f783d906a832984addfb840c7f".into(),
            size: 459_417_428,
            entry: "nemotron-3.5-asr-ja-dialogue/encoder.int8.onnx".into(),
            is_zip: true,
            extract_patterns: &["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"],
        },
        mk(
            "haas-ja-v1.5-q8_0",
            "Haas-ja v1.5 量子化版(q8_0・推奨)",
            "日本語特化の最新ASRモデル。フィラー制御・雑音耐性・フォーカス対応。約652MB",
            "https://huggingface.co/sakasegawa/Haas-ja-v1.5-GGUF/resolve/main/Haas-629M-ja-v1.5-Q8_0.gguf".into(),
            "33e969d6609e7f511b2bdadbbe32630ce86ec68f179c9d8ee51639d07aea294b",
            683_840_800,
            "Haas-629M-ja-v1.5-Q8_0.gguf",
        ),
        mk(
            "haas-ja-v1.5-q5_k",
            "Haas-ja v1.5 バランス版(q5_k)",
            "高精度を維持しつつ軽量化した日本語ASRモデル。約434MB",
            "https://huggingface.co/sakasegawa/Haas-ja-v1.5-GGUF/resolve/main/Haas-629M-ja-v1.5-Q5_K.gguf".into(),
            "dcf8e22a351ea156bb48109c22c36e8f1b8c35c5669c5a3841679286b47e457d",
            455_480_608,
            "Haas-629M-ja-v1.5-Q5_K.gguf",
        ),
        mk(
            "haas-ja-v1.5-q4_k",
            "Haas-ja v1.5 超軽量版(q4_k)",
            "メモリ消費を抑えた高速・軽量日本語ASRモデル。約362MB",
            "https://huggingface.co/sakasegawa/Haas-ja-v1.5-GGUF/resolve/main/Haas-629M-ja-v1.5-Q4_K.gguf".into(),
            "7b3070e07c37450d1d66a9bf90d7edb7d753e653aa2f40038f57bb9fed594daf",
            379_360_544,
            "Haas-629M-ja-v1.5-Q4_K.gguf",
        ),
        mk("haas-ja-v1.0-q8_0", "Haas-ja v1.0 量子化版(q8_0・推奨)", "日本語特化の超高速・高精度ストリーミング対応ASRモデル。約626MB",
           "https://huggingface.co/sakasegawa/Haas-ja-v1.0-GGUF/resolve/main/Haas-616M-ja-v1.0-Q8_0.gguf".into(),
           "cd5f60b2f1c411404b83fca4a65e3ce30a26d9e951b6a346529e65f22758afeb", 656_381_472, "Haas-616M-ja-v1.0-Q8_0.gguf"),
        mk("haas-ja-v1.0-q4_k", "Haas-ja v1.0 超軽量版(q4_k)", "メモリ消費約350MBの極小・高速ASRモデル",
           "https://huggingface.co/sakasegawa/Haas-ja-v1.0-GGUF/resolve/main/Haas-616M-ja-v1.0-Q4_K.gguf".into(),
           "d24d53f29b75214a933ff482b0de1217e0a800f4118cca39ad6cf03609a89d6f", 351_901_216, "Haas-616M-ja-v1.0-Q4_K.gguf"),
        mk("kotoba-v2.0-q5_0", "kotoba-whisper v2.0 量子化版(日本語特化)", "日本語に特化した高精度モデル。約513MB",
           "https://huggingface.co/kotoba-tech/kotoba-whisper-v2.0-ggml/resolve/main/ggml-kotoba-whisper-v2.0-q5_0.bin".into(),
           "4a3b92192b5d3578ff854a5876213e2e27af0c2d357492c2d14271e82c303658", 537_819_875, "ggml-kotoba-whisper-v2.0-q5_0.bin"),
        mk("kotoba-v2.0", "kotoba-whisper v2.0 フル精度版(日本語特化)", "日本語に特化した最高精度モデル。約1.4GB",
           "https://huggingface.co/kotoba-tech/kotoba-whisper-v2.0-ggml/resolve/main/ggml-kotoba-whisper-v2.0.bin".into(),
           "eff70a8a236e731abba774ba71e1f6d0fce53302137208c32207e694e0bf4546", 1_519_521_155, "ggml-kotoba-whisper-v2.0.bin"),
        mk("large-v3-turbo-q5_0", "Whisper large-v3-turbo 量子化版(多言語)", "多言語モデル。約547MB",
           "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin".into(),
           "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2", 574_041_195, "ggml-large-v3-turbo-q5_0.bin"),
        mk("small-q5_1", "Whisper small 量子化版(軽量)", "約181MB の軽量な多言語モデル",
           "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin".into(),
           "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb", 190_085_487, "ggml-small-q5_1.bin"),
        mk("base", "Whisper base(最軽量・低精度)", "約141MB の最小クラスモデル",
           "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin".into(),
           "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe", 147_951_465, "ggml-base.bin"),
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
        is_zip: false,
        extract_patterns: &[],
    };
    vec![
        mk("silero-vad", "vad", "Silero VAD v6.2 (音声区間検出)", "リアルタイム無音検知モデル。約1.2MB",
           "https://huggingface.co/sakasegawa/silero-vad-GGUF/resolve/main/silero-vad-309K-v6.2-F32.gguf",
           "2fc312514e5fc4fa4ffd02b25c76a4853fa4130e8fb9777d01502183b01238cb", 1_238_624, "silero-vad-309K-v6.2-F32.gguf"),
        mk("nemotron-3-diarization", "diarize", "Nemotron-3 Diarization (話者識別)", "会議録音で発言者を分離・識別するモデル。約106MB",
           "https://huggingface.co/sakasegawa/Nemotron-3-Diarization-GGUF/resolve/main/Nemotron-3-Diarization-99M-Q8_0.gguf",
           "336df6350dce2ea5ff06aa6e2b249d331a859ced13305fbb45c44bdb3c0abe20", 106_179_488, "Nemotron-3-Diarization-99M-Q8_0.gguf"),
        mk("re-use", "enhance", "RE-USE (ノイズ除去・音声強調)", "環境ノイズを除去するモデル。約38MB",
           "https://huggingface.co/sakasegawa/NVIDIA-NemotronLabs-RE-USE-GGUF/resolve/main/NVIDIA-NemotronLabs-RE-USE-10M-F32.gguf",
           "827faf209c6988b9cfd07b08ee7f212a7b2eeb7870a25380df671d55338b3879", 38_519_136, "NVIDIA-NemotronLabs-RE-USE-10M-F32.gguf"),
    ]
}

fn selected_whisper_model_id(cfg: &Value) -> String {
    let raw = cfg
        .pointer("/whisper/model")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("haas-ja-v1.0-q8_0");
    raw.to_string()
}

fn uses_sherpa_onnx(model_id: &str) -> bool {
    model_id == "nemotron-3.5-asr-ja-dialogue"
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
        .and_then(|v| v.as_str())
        .map(str::trim)
    {
        if matches!(mode, "verbatim" | "intended") {
            args.push("--transcript-mode".to_string());
            args.push(mode.to_string());
        }
    }
    if let Some(voice_path) = cfg
        .pointer("/whisper/focusVoicePath")
        .and_then(|v| v.as_str())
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

fn uses_speech_cpp(model_id: &str, cfg: &Value) -> bool {
    if model_id.starts_with("haas-") {
        return true;
    }
    if model_id == "custom-path" {
        let p = cfg
            .pointer("/whisper/modelPath")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        return p.to_ascii_lowercase().ends_with(".gguf");
    }
    if model_id == "custom-url" {
        let u = cfg
            .pointer("/whisper/customUrl")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        return u.to_ascii_lowercase().ends_with(".gguf");
    }
    false
}

fn runtime_for_model(model_id: &str, cfg: &Value) -> CatalogPart {
    if uses_sherpa_onnx(model_id) {
        catalog_runtime_sherpa()
    } else if uses_speech_cpp(model_id, cfg) {
        catalog_runtime_speech()
    } else {
        catalog_runtime_whisper()
    }
}

fn validate_custom_model_url_with_code(
    raw_url: &str,
) -> Result<(String, String), (&'static str, String)> {
    let url = raw_url.trim();
    if url.is_empty() {
        return Err((
            "custom_url_empty",
            "カスタムモデルの URL が空です".to_string(),
        ));
    }
    if url.chars().any(|c| c.is_control()) {
        return Err((
            "custom_url_invalid_chars",
            "カスタムモデルの URL に不正な文字が含まれています".to_string(),
        ));
    }
    if !url.starts_with("https://") {
        return Err((
            "custom_url_https_only",
            "カスタムモデルの URL は https:// のみ指定できます".to_string(),
        ));
    }
    let without_query_or_frag = url.split(['?', '#']).next().unwrap_or(url);
    let after_scheme = &without_query_or_frag["https://".len()..];
    let Some((host, path)) = after_scheme.split_once('/') else {
        return Err((
            "custom_url_missing_filename",
            "カスタムモデルの URL にファイル名が含まれていません".to_string(),
        ));
    };
    if host.is_empty() || host.contains(char::is_whitespace) || host.contains('\\') {
        return Err((
            "custom_url_invalid_host",
            "カスタムモデルの URL のホスト名が不正です".to_string(),
        ));
    }
    if path.is_empty()
        || path.contains('\\')
        || path.contains('\0')
        || path.split('/').any(|seg| seg == "..")
    {
        return Err((
            "custom_url_unsafe_path",
            "カスタムモデルの URL パスが安全ではありません".to_string(),
        ));
    }
    let base = path
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            (
                "custom_url_missing_filename",
                "カスタムモデルの URL にファイル名が含まれていません".to_string(),
            )
        })?;
    validate_safe_filename(base).map_err(|_| {
        (
            "custom_url_unsafe_filename",
            format!("カスタムモデルのファイル名が安全ではありません: {base}"),
        )
    })?;
    if base.to_ascii_lowercase().ends_with(".tar.bz2") {
        return Err((
            "custom_url_unsupported_archive",
            "カスタムモデル URL では .tar.bz2 アーカイブを使用できません".to_string(),
        ));
    }
    Ok((url.to_string(), base.to_string()))
}

fn validate_custom_model_url(raw_url: &str) -> Result<(String, String), String> {
    validate_custom_model_url_with_code(raw_url).map_err(|(_, msg)| msg)
}

fn validate_speech_entry_rel(entry: &str, allow_subdir: bool) -> Result<Vec<&str>, String> {
    if !allow_subdir {
        validate_safe_filename(entry)
            .map_err(|_| format!("unsafe speech entry filename: {entry}"))?;
        return Ok(vec![entry]);
    }
    if entry.is_empty()
        || entry.starts_with('/')
        || entry.ends_with('/')
        || entry.contains('\\')
        || entry.contains(':')
        || entry.contains('\0')
    {
        return Err(format!("unsafe speech entry path: {entry}"));
    }
    let segments: Vec<&str> = entry.split('/').collect();
    if segments.is_empty() {
        return Err(format!("unsafe speech entry path: {entry}"));
    }
    for &seg in &segments {
        validate_safe_filename(seg).map_err(|_| format!("unsafe speech entry path: {entry}"))?;
    }
    Ok(segments)
}

fn resolve_contained_speech_path(
    dir: &Path,
    entry: &str,
    allow_subdir: bool,
) -> Result<(PathBuf, PathBuf), String> {
    let canonical_dir = std::fs::canonicalize(dir)
        .map_err(|e| format!("failed to canonicalize speech directory: {e}"))?;
    let segments = validate_speech_entry_rel(entry, allow_subdir)?;
    let mut dest = canonical_dir.clone();
    for seg in &segments {
        dest.push(seg);
    }
    if dest == canonical_dir || !dest.starts_with(&canonical_dir) {
        return Err(format!("speech path escapes speech directory: {entry}"));
    }
    if !allow_subdir && dest.parent() != Some(canonical_dir.as_path()) {
        return Err(format!("speech file escapes speech directory: {entry}"));
    }
    if dest.exists() {
        let canonical_dest = std::fs::canonicalize(&dest)
            .map_err(|e| format!("failed to canonicalize speech entry: {e}"))?;
        if canonical_dest == canonical_dir || !canonical_dest.starts_with(&canonical_dir) {
            return Err(format!("speech path escapes speech directory: {entry}"));
        }
        if !allow_subdir && canonical_dest.parent() != Some(canonical_dir.as_path()) {
            return Err(format!("speech file escapes speech directory: {entry}"));
        }
        return Ok((canonical_dir, canonical_dest));
    }
    if let Some(parent) = dest.parent() {
        if parent != canonical_dir.as_path() && parent.exists() {
            let canonical_parent = std::fs::canonicalize(parent)
                .map_err(|e| format!("failed to canonicalize speech parent directory: {e}"))?;
            if !canonical_parent.starts_with(&canonical_dir) {
                return Err(format!("speech parent escapes speech directory: {entry}"));
            }
        }
    }
    Ok((canonical_dir, dest))
}

fn validate_install_part(part: &CatalogPart, dir: &Path) -> Result<(String, PathBuf), String> {
    if !part.url.starts_with("https://") {
        return Err("ダウンロード URL は https:// のみ対応しています".to_string());
    }
    let expected_sha256 = crate::verified_download::validate_sha256_hex(&part.sha256)
        .map_err(|e| format!("SHA-256 ダイジェスト (64文字の16進数) が必要です: {e}"))?
        .to_string();
    let allow_subdir = part.id != "custom-url";
    if !allow_subdir {
        let (_, validated_name) = validate_custom_model_url(&part.url)?;
        if validated_name != part.entry {
            return Err("カスタムモデルのファイル名が URL と一致しません".to_string());
        }
    }
    let (_, dest) = resolve_contained_speech_path(dir, &part.entry, allow_subdir)?;
    Ok((expected_sha256, dest))
}

fn resolve_model_part(cfg: &Value) -> Option<CatalogPart> {
    let id = selected_whisper_model_id(cfg);
    if id == "custom-path" {
        return None;
    }
    if id == "custom-url" {
        let raw_url = cfg
            .pointer("/whisper/customUrl")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let (url, file) = validate_custom_model_url(raw_url).ok()?;
        let sha = cfg
            .pointer("/whisper/customSha256")
            .and_then(|v| v.as_str())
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
    catalog_asr_models()
        .into_iter()
        .find(|m| m.id == id)
        .or_else(|| catalog_asr_models().into_iter().next())
}

fn resolve_part_for(which: &str, cfg: &Value) -> Option<CatalogPart> {
    if which == "runtime" {
        let mid = selected_whisper_model_id(cfg);
        return Some(runtime_for_model(&mid, cfg));
    }
    if which == "model" {
        return resolve_model_part(cfg);
    }
    if let Some(addon_id) = which.strip_prefix("addon:") {
        return catalog_addons().into_iter().find(|a| a.id == addon_id);
    }
    None
}

fn part_entry_path(dir: &Path, part: &CatalogPart) -> PathBuf {
    dir.join(&part.entry)
}

fn part_extract_dir(dir: &Path, part: &CatalogPart) -> PathBuf {
    match Path::new(&part.entry).parent() {
        Some(parent) if !parent.as_os_str().is_empty() => dir.join(parent),
        _ => dir.to_path_buf(),
    }
}

const RUNTIME_VERSION_FILE: &str = ".runtime-version.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct RuntimeVersionRecord {
    id: String,
    sha256: String,
    entry: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum RuntimeInstallState {
    UpToDate {
        size: u64,
        path: PathBuf,
        installed_version: String,
    },
    OutdatedOrIncomplete {
        size: u64,
        path: PathBuf,
        installed_version: Option<String>,
    },
    Missing {
        path: PathBuf,
    },
}

fn runtime_version_path(dest_dir: &Path) -> PathBuf {
    dest_dir.join(RUNTIME_VERSION_FILE)
}

fn read_runtime_version_record(dest_dir: &Path) -> Option<RuntimeVersionRecord> {
    let raw = std::fs::read_to_string(runtime_version_path(dest_dir)).ok()?;
    serde_json::from_str::<RuntimeVersionRecord>(&raw).ok()
}

fn write_runtime_version_record(dest_dir: &Path, part: &CatalogPart) -> Result<(), String> {
    let record = RuntimeVersionRecord {
        id: part.id.to_string(),
        sha256: part.sha256.clone(),
        entry: part.entry.clone(),
    };
    let bytes = serde_json::to_vec_pretty(&record)
        .map_err(|e| format!("failed to serialize runtime version record: {e}"))?;
    write_atomic_bytes(&runtime_version_path(dest_dir), &bytes)
        .map_err(|e| format!("failed to write runtime version record: {e}"))
}

fn filename_matches_wildcard_ci(name: &str, pattern: &str) -> bool {
    let name_l = name.to_ascii_lowercase();
    let pat_l = pattern.to_ascii_lowercase();
    if let Some((prefix, suffix)) = pat_l.split_once('*') {
        name_l.len() >= prefix.len() + suffix.len()
            && name_l.starts_with(prefix)
            && name_l.ends_with(suffix)
    } else {
        name_l == pat_l
    }
}

fn verify_runtime_files(dest_dir: &Path, part: &CatalogPart) -> Result<(), String> {
    let entry_base = Path::new(&part.entry)
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| {
            format!(
                "展開に失敗しました: 不正なランタイムエントリ ({})",
                part.entry
            )
        })?;
    let entry_path = dest_dir.join(entry_base);
    let entry_ok = std::fs::metadata(&entry_path)
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false);
    if !entry_ok {
        return Err(format!(
            "展開に失敗しました: 必要なランタイムファイルが見つかりません ({entry_base})"
        ));
    }

    for pat in part.extract_patterns {
        let base = pat.rsplit('/').next().unwrap_or(pat);
        if base.contains('*') {
            let mut matched = false;
            if let Ok(rd) = std::fs::read_dir(dest_dir) {
                for entry in rd.flatten() {
                    let fname = entry.file_name();
                    let Some(fname_str) = fname.to_str() else {
                        continue;
                    };
                    if filename_matches_wildcard_ci(fname_str, base) {
                        if let Ok(m) = entry.metadata() {
                            if m.is_file() && m.len() > 0 {
                                matched = true;
                                break;
                            }
                        }
                    }
                }
            }
            if !matched {
                return Err(format!(
                    "展開に失敗しました: 必要なランタイムライブラリが見つかりません ({base})"
                ));
            }
        } else {
            let p = dest_dir.join(base);
            let ok = std::fs::metadata(&p)
                .map(|m| m.is_file() && m.len() > 0)
                .unwrap_or(false);
            if !ok {
                return Err(format!(
                    "展開に失敗しました: 必要なランタイムファイルが見つかりません ({base})"
                ));
            }
        }
    }
    Ok(())
}

fn dir_files_size(dir: &Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in rd.flatten() {
        if let Ok(m) = entry.metadata() {
            if m.is_file() {
                total = total.saturating_add(m.len());
            }
        }
    }
    total
}

fn dir_has_any_runtime_file(dir: &Path) -> bool {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return false;
    };
    for entry in rd.flatten() {
        if let Ok(m) = entry.metadata() {
            if m.is_file() {
                return true;
            }
        }
    }
    false
}

fn legacy_flat_exe_name(part: &CatalogPart) -> Option<&'static str> {
    if part.id.starts_with("speech-runtime-") {
        Some("speech.exe")
    } else if part.id.starts_with("whisper-runtime-") {
        Some("whisper-cli.exe")
    } else if part.id.starts_with("sherpa-onnx-") {
        Some("sherpa-onnx.exe")
    } else {
        None
    }
}

fn legacy_flat_runtime_files(dir: &Path, part: &CatalogPart) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let push_if_file = |files: &mut Vec<PathBuf>, p: PathBuf| {
        if p.is_file() {
            files.push(p);
        }
    };
    let push_flat_ggml_dlls = |files: &mut Vec<PathBuf>| {
        if let Ok(rd) = std::fs::read_dir(dir) {
            for entry in rd.flatten() {
                let p = entry.path();
                if !p.is_file() {
                    continue;
                }
                if let Some(name) = entry.file_name().to_str() {
                    if filename_matches_wildcard_ci(name, "ggml*.dll") {
                        files.push(p);
                    }
                }
            }
        }
    };

    if part.id.starts_with("speech-runtime-") {
        push_if_file(&mut files, dir.join("speech.exe"));
        push_if_file(&mut files, dir.join("speech.dll"));
        if !dir.join("whisper-cli.exe").is_file() {
            push_flat_ggml_dlls(&mut files);
        }
    } else if part.id.starts_with("whisper-runtime-") {
        push_if_file(&mut files, dir.join("whisper-cli.exe"));
        push_if_file(&mut files, dir.join("whisper.dll"));
        if !dir.join("speech.exe").is_file() {
            push_flat_ggml_dlls(&mut files);
        }
    } else if part.id.starts_with("sherpa-onnx-") {
        push_if_file(&mut files, dir.join("sherpa-onnx.exe"));
        push_if_file(&mut files, dir.join("onnxruntime.dll"));
        push_if_file(&mut files, dir.join("onnxruntime_providers_shared.dll"));
    }
    files
}

fn legacy_flat_runtime_size(dir: &Path, part: &CatalogPart) -> u64 {
    legacy_flat_runtime_files(dir, part)
        .into_iter()
        .filter_map(|p| std::fs::metadata(p).ok())
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .sum()
}

fn cleanup_legacy_flat_runtime(dir: &Path, part: &CatalogPart) -> Result<(), String> {
    if !dir.exists() {
        return Ok(());
    }
    for path in legacy_flat_runtime_files(dir, part) {
        if let Err(e) = std::fs::remove_file(&path) {
            if e.kind() != std::io::ErrorKind::NotFound {
                return Err(format!(
                    "failed to remove legacy runtime file {}: {e}",
                    path.display()
                ));
            }
        }
    }
    Ok(())
}

fn inspect_runtime_state(dir: &Path, part: &CatalogPart) -> RuntimeInstallState {
    let dest_dir = part_extract_dir(dir, part);
    let isolated_entry = part_entry_path(dir, part);
    let record = read_runtime_version_record(&dest_dir);

    if let Some(ref rec) = record {
        if rec.id == part.id
            && rec.sha256 == part.sha256
            && verify_runtime_files(&dest_dir, part).is_ok()
        {
            return RuntimeInstallState::UpToDate {
                size: dir_files_size(&dest_dir),
                path: isolated_entry,
                installed_version: rec.id.clone(),
            };
        }
    }

    if dest_dir.is_dir() && dir_has_any_runtime_file(&dest_dir) {
        return RuntimeInstallState::OutdatedOrIncomplete {
            size: dir_files_size(&dest_dir),
            path: isolated_entry,
            installed_version: record.map(|r| r.id),
        };
    }

    if let Some(legacy_exe) = legacy_flat_exe_name(part) {
        let legacy_path = dir.join(legacy_exe);
        if legacy_path.is_file() {
            return RuntimeInstallState::OutdatedOrIncomplete {
                size: legacy_flat_runtime_size(dir, part),
                path: legacy_path,
                installed_version: Some("legacy".to_string()),
            };
        }
    }

    RuntimeInstallState::Missing {
        path: isolated_entry,
    }
}

fn part_status_json(dir: &Path, part: &CatalogPart) -> Value {
    if part.kind == "runtime" {
        return match inspect_runtime_state(dir, part) {
            RuntimeInstallState::UpToDate {
                size,
                path,
                installed_version,
            } => json!({
                "installed": true,
                "updateRequired": false,
                "installedVersion": installed_version,
                "size": size,
                "path": path.to_string_lossy(),
            }),
            RuntimeInstallState::OutdatedOrIncomplete {
                size,
                path,
                installed_version,
            } => json!({
                "installed": false,
                "updateRequired": true,
                "installedVersion": installed_version,
                "size": size,
                "path": path.to_string_lossy(),
            }),
            RuntimeInstallState::Missing { path } => json!({
                "installed": false,
                "updateRequired": false,
                "installedVersion": null,
                "size": 0,
                "path": path.to_string_lossy(),
            }),
        };
    }
    let p = part_entry_path(dir, part);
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
    let mid = selected_whisper_model_id(&cfg);
    let rt = runtime_for_model(&mid, &cfg);
    let rt_state = inspect_runtime_state(&dir, &rt);
    let rt_installed = matches!(rt_state, RuntimeInstallState::UpToDate { .. });
    let rt_update_required = matches!(rt_state, RuntimeInstallState::OutdatedOrIncomplete { .. });

    let model_installed = if mid == "custom-path" {
        let mp = cfg
            .pointer("/whisper/modelPath")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let path = Path::new(mp);
        !mp.is_empty() && crate::dialogs::validate_local_path(path).is_ok() && path.is_file()
    } else if let Some(mp) = resolve_model_part(&cfg) {
        part_entry_path(&dir, &mp).is_file()
    } else {
        false
    };

    let custom_url_err: Option<(&'static str, String)> = if mid == "custom-url" {
        let raw_url = cfg
            .pointer("/whisper/customUrl")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if raw_url.is_empty() {
            None
        } else {
            validate_custom_model_url_with_code(raw_url).err()
        }
    } else {
        None
    };

    let custom_sha_err: Option<(&'static str, String)> = if mid == "custom-url"
        && !model_installed
        && custom_url_err.is_none()
    {
        let raw_url = cfg
            .pointer("/whisper/customUrl")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let raw_sha = cfg
            .pointer("/whisper/customSha256")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if !raw_url.is_empty() && crate::verified_download::validate_sha256_hex(raw_sha).is_err() {
            Some((
                    "custom_sha256_invalid",
                    "カスタムモデルのダウンロードには 64 文字の 16 進数 SHA-256 ダイジェストが必要です。"
                        .to_string(),
                ))
        } else {
            None
        }
    } else {
        None
    };

    let (reason_code, reason) = if rt_installed && model_installed {
        ("", String::new())
    } else if let Some((code, err)) = custom_url_err {
        (code, err)
    } else if let Some((code, err)) = custom_sha_err {
        (code, err)
    } else if !model_installed {
        (
            "model_missing",
            "ローカル音声認識モデルが未ダウンロードです。下のボタンからダウンロードしてください。"
                .to_string(),
        )
    } else if rt_update_required {
        (
            "runtime_outdated",
            "インストール済みの音声認識エンジンが古いか不完全です。録音前に音声設定から更新してください。"
                .to_string(),
        )
    } else {
        (
            "runtime_missing",
            "音声認識を実行するプログラム（実行ファイル）が未ダウンロードです。".to_string(),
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
        "defaultModel": "haas-ja-v1.0-q8_0",
        "runtime": part_view_json(&dir, &rt),
        "models": models,
        "addons": addons,
        "custom": custom,
        "local": {
            "ready": rt_installed && model_installed,
            "runtimeInstalled": rt_installed,
            "runtimeUpdateRequired": rt_update_required,
            "modelInstalled": model_installed,
            "reason": reason,
            "reasonCode": reason_code,
            "modelWarning": "",
        }
    })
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
        return Err(format!("unsafe zip output filename: {base}"));
    }
    let mut components = Path::new(base).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(name)), None) if name == base => Ok(()),
        _ => Err(format!("unsafe zip output filename: {base}")),
    }
}

fn validate_zip_entry_path(normalized: &str) -> Result<&str, String> {
    if normalized.is_empty()
        || normalized.starts_with('/')
        || normalized.contains(':')
        || normalized.contains('\0')
        || normalized.split('/').any(|seg| seg == "..")
    {
        return Err(format!("unsafe zip entry path: {normalized}"));
    }
    let base = normalized
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("invalid zip entry filename: {normalized}"))?;
    validate_safe_filename(base)?;
    Ok(base)
}

fn zip_matches_pattern(normalized: &str, patterns: &[&str]) -> bool {
    let base = normalized.rsplit('/').next().unwrap_or(normalized);
    if base.is_empty() {
        return false;
    }
    patterns.iter().any(|pat| {
        if pat.contains('/') {
            normalized.eq_ignore_ascii_case(pat)
        } else if let Some((prefix, suffix)) = pat.split_once('*') {
            base.starts_with(prefix) && base.ends_with(suffix)
        } else {
            base.eq_ignore_ascii_case(pat)
        }
    })
}

struct CancellableReader<'a, R> {
    inner: R,
    cancel_flag: Option<&'a AtomicBool>,
}

impl<R: std::io::Read> std::io::Read for CancellableReader<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.cancel_flag.is_some_and(|f| f.load(Ordering::Acquire)) {
            return Err(std::io::Error::other(
                crate::model_installer::CANCELED_SENTINEL,
            ));
        }
        self.inner.read(buf)
    }
}

pub(crate) fn extract_zip_filtered_from_path(
    zip_path: &Path,
    dest_dir: &Path,
    patterns: &[&str],
    cancel_flag: Option<&AtomicBool>,
) -> Result<(), String> {
    let mut file = std::fs::File::open(zip_path)
        .map_err(|e| format!("failed to open zip archive {}: {e}", zip_path.display()))?;
    extract_zip_filtered(&mut file, dest_dir, patterns, cancel_flag)
}

pub(crate) fn extract_zip_filtered<R: std::io::Read + std::io::Seek>(
    reader: &mut R,
    dest_dir: &Path,
    patterns: &[&str],
    cancel_flag: Option<&AtomicBool>,
) -> Result<(), String> {
    use std::io::{BufWriter, Read, SeekFrom, Write};

    if cancel_flag.is_some_and(|f| f.load(Ordering::Acquire)) {
        return Err(crate::model_installer::CANCELED_SENTINEL.to_string());
    }

    let file_len = reader
        .seek(SeekFrom::End(0))
        .map_err(|e| format!("zip seek failed: {e}"))?;
    if file_len < 22 {
        return Err("invalid zip archive (EOCD not found)".to_string());
    }

    // Locate End of Central Directory (0x06054b50) within the trailing 65,557 bytes.
    let search_len = file_len.min(65_557) as usize;
    let search_start = file_len - search_len as u64;
    reader
        .seek(SeekFrom::Start(search_start))
        .map_err(|e| format!("zip seek failed: {e}"))?;
    let mut tail = vec![0u8; search_len];
    reader
        .read_exact(&mut tail)
        .map_err(|e| format!("zip read failed: {e}"))?;
    let eocd_pos = (0..=search_len - 22)
        .rev()
        .find(|&i| tail[i..i + 4] == [0x50, 0x4b, 0x05, 0x06])
        .ok_or_else(|| "invalid zip archive (EOCD not found)".to_string())?;
    let total_entries = u16::from_le_bytes([tail[eocd_pos + 10], tail[eocd_pos + 11]]) as usize;
    let cd_offset = u32::from_le_bytes([
        tail[eocd_pos + 16],
        tail[eocd_pos + 17],
        tail[eocd_pos + 18],
        tail[eocd_pos + 19],
    ]) as u64;

    std::fs::create_dir_all(dest_dir)
        .map_err(|e| format!("failed to create destination directory: {e}"))?;
    let canonical_dest = std::fs::canonicalize(dest_dir)
        .map_err(|e| format!("failed to canonicalize destination directory: {e}"))?;

    let map_extract_err = |e: std::io::Error, prefix: &str| -> String {
        if cancel_flag.is_some_and(|f| f.load(Ordering::Acquire))
            || e.to_string() == crate::model_installer::CANCELED_SENTINEL
        {
            crate::model_installer::CANCELED_SENTINEL.to_string()
        } else {
            format!("{prefix}: {e}")
        }
    };

    let mut cd_pos = cd_offset;
    for _ in 0..total_entries {
        if cancel_flag.is_some_and(|f| f.load(Ordering::Acquire)) {
            return Err(crate::model_installer::CANCELED_SENTINEL.to_string());
        }
        if cd_pos.saturating_add(46) > file_len {
            break;
        }
        reader
            .seek(SeekFrom::Start(cd_pos))
            .map_err(|e| format!("zip seek failed: {e}"))?;
        let mut cd_hdr = [0u8; 46];
        reader
            .read_exact(&mut cd_hdr)
            .map_err(|e| format!("zip read failed: {e}"))?;
        if cd_hdr[0..4] != [0x50, 0x4b, 0x01, 0x02] {
            break;
        }
        let method = u16::from_le_bytes([cd_hdr[10], cd_hdr[11]]);
        let comp_size = u32::from_le_bytes([cd_hdr[20], cd_hdr[21], cd_hdr[22], cd_hdr[23]]) as u64;
        let name_len = u16::from_le_bytes([cd_hdr[28], cd_hdr[29]]) as usize;
        let extra_len = u16::from_le_bytes([cd_hdr[30], cd_hdr[31]]) as u64;
        let comment_len = u16::from_le_bytes([cd_hdr[32], cd_hdr[33]]) as u64;
        let local_off = u32::from_le_bytes([cd_hdr[42], cd_hdr[43], cd_hdr[44], cd_hdr[45]]) as u64;
        if cd_pos.saturating_add(46).saturating_add(name_len as u64) > file_len {
            return Err("truncated zip central directory entry".to_string());
        }
        let mut name_bytes = vec![0u8; name_len];
        reader
            .read_exact(&mut name_bytes)
            .map_err(|_| "truncated zip central directory entry".to_string())?;
        let entry_name = String::from_utf8_lossy(&name_bytes).into_owned();
        cd_pos = cd_pos
            .saturating_add(46)
            .saturating_add(name_len as u64)
            .saturating_add(extra_len)
            .saturating_add(comment_len);

        let normalized = entry_name.replace('\\', "/");
        if normalized.ends_with('/') {
            continue;
        }
        let base = validate_zip_entry_path(&normalized)?;
        if !zip_matches_pattern(&normalized, patterns) {
            continue;
        }
        if local_off.saturating_add(30) > file_len {
            continue;
        }
        reader
            .seek(SeekFrom::Start(local_off))
            .map_err(|e| format!("zip seek failed: {e}"))?;
        let mut local_hdr = [0u8; 30];
        reader
            .read_exact(&mut local_hdr)
            .map_err(|e| format!("zip read failed: {e}"))?;
        if local_hdr[0..4] != [0x50, 0x4b, 0x03, 0x04] {
            continue;
        }
        let l_name_len = u16::from_le_bytes([local_hdr[26], local_hdr[27]]) as u64;
        let l_extra_len = u16::from_le_bytes([local_hdr[28], local_hdr[29]]) as u64;
        let data_start = local_off
            .saturating_add(30)
            .saturating_add(l_name_len)
            .saturating_add(l_extra_len);
        let data_end = data_start.saturating_add(comp_size);
        if data_end > file_len {
            return Err("truncated zip entry".to_string());
        }
        if method != 0 && method != 8 {
            return Err(format!("unsupported zip compression method: {method}"));
        }

        let out_path = canonical_dest.join(base);
        if out_path.parent() != Some(canonical_dest.as_path()) {
            return Err(format!(
                "zip entry escapes destination directory: {normalized}"
            ));
        }

        reader
            .seek(SeekFrom::Start(data_start))
            .map_err(|e| format!("zip seek failed: {e}"))?;

        let tmp_seq = TEMP_AUDIO_SEQ.fetch_add(1, Ordering::Relaxed);
        let entry_tmp_path =
            canonical_dest.join(format!(".{base}.tmp.{}.{}", std::process::id(), tmp_seq));
        let mut entry_tmp_guard = TempFileGuard::new(entry_tmp_path);
        let out_file = std::fs::File::create(entry_tmp_guard.path())
            .map_err(|e| format!("zip temp file create failed: {e}"))?;
        let mut writer = BufWriter::new(out_file);

        let bounded = (&mut *reader).take(comp_size);
        let mut cancellable = CancellableReader {
            inner: bounded,
            cancel_flag,
        };
        match method {
            0 => {
                std::io::copy(&mut cancellable, &mut writer)
                    .map_err(|e| map_extract_err(e, "zip extract error"))?;
            }
            8 => {
                let mut dec = flate2::read::DeflateDecoder::new(cancellable);
                std::io::copy(&mut dec, &mut writer)
                    .map_err(|e| map_extract_err(e, "zip deflate error"))?;
            }
            other => return Err(format!("unsupported zip compression method: {other}")),
        }
        writer
            .flush()
            .map_err(|e| format!("zip flush error: {e}"))?;
        drop(writer);

        if cancel_flag.is_some_and(|f| f.load(Ordering::Acquire)) {
            return Err(crate::model_installer::CANCELED_SENTINEL.to_string());
        }
        crate::model_installer::replace_file_from_temp(entry_tmp_guard.path(), &out_path)?;
        entry_tmp_guard.disarm();
    }
    Ok(())
}

fn cancel_speech_install_with_state(
    state: &'static crate::model_installer::InstallState,
    active_req: &'static Mutex<Option<String>>,
    req_id: Option<&str>,
) -> bool {
    let active = active_req.lock().unwrap_or_else(|e| e.into_inner());
    let req = req_id.map(str::trim).filter(|s| !s.is_empty());
    let matches = match req {
        None => true,
        Some(id) => active.as_deref() == Some(id),
    };
    if matches {
        state.cancel_if_running()
    } else {
        false
    }
}

pub fn cancel_speech_install(req_id: Option<&str>) -> bool {
    cancel_speech_install_with_state(&INSTALL_STATE, active_install_req_id(), req_id)
}

/// Classifies a speech runtime/model/transcription error string into a stable RPC error code.
pub fn error_code(err: &str) -> &'static str {
    voice_error::classify_speech_error(err)
}

fn format_speech_download_error(err: &str) -> String {
    let redacted = crate::llm::redact_url_secrets(err);
    let lower = redacted.to_ascii_lowercase();
    if lower.starts_with("download failed") {
        format!("ダウンロード失敗: {redacted}")
    } else if lower.starts_with("read failed:") {
        format!("受信エラー: {redacted}")
    } else {
        redacted
    }
}

/// Builds a structured JSON detail payload for `RpcResponse::err_with_detail`.
pub fn error_detail(err: &str, part: Option<&str>) -> Value {
    let code = error_code(err);
    let truncated = voice_error::sanitize_error_line(err, 240);
    match part {
        Some(p) if !p.is_empty() => json!({
            "code": code,
            "part": p,
            "detail": truncated,
        }),
        _ => json!({
            "code": code,
            "detail": truncated,
        }),
    }
}

#[allow(clippy::too_many_arguments)]
fn install_speech_part_async_core<R>(
    state: &'static crate::model_installer::InstallState,
    active_req: &'static Mutex<Option<String>>,
    data_dir: PathBuf,
    req_id: String,
    sender: Option<EventSender>,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
    #[cfg(test)] read_timeout_override: Option<std::time::Duration>,
    resolve_part: R,
) -> Option<std::thread::JoinHandle<()>>
where
    R: FnOnce(&Path) -> Result<(CatalogPart, String, PathBuf), String> + Send + 'static,
{
    let dir = speech_dir(&data_dir);
    let mut active = active_req.lock().unwrap_or_else(|e| e.into_inner());
    let req_id_for_worker = req_id.clone();
    let req_id_for_state = req_id.clone();
    let sender_for_worker = sender.clone();

    let handle = crate::model_installer::spawn_install_with_guard(
        state,
        "speech:install",
        "音声モデルのインストールが既に進行中です",
        req_id,
        sender,
        dir,
        task_guard,
        move |ctx| {
            struct ActiveReqGuard {
                active_req: &'static Mutex<Option<String>>,
                req_id: String,
            }
            impl Drop for ActiveReqGuard {
                fn drop(&mut self) {
                    let mut guard = self.active_req.lock().unwrap_or_else(|e| e.into_inner());
                    if guard.as_deref() == Some(self.req_id.as_str()) {
                        *guard = None;
                    }
                }
            }
            let _req_guard = ActiveReqGuard {
                active_req,
                req_id: req_id_for_worker.clone(),
            };

            let emit = |state_str: &str, done: u64, total: u64, msg: &str| {
                if let Some(ref tx) = sender_for_worker {
                    let mut payload = json!({
                        "reqId": req_id_for_worker,
                        "state": state_str,
                        "done": done,
                        "total": total,
                        "message": msg
                    });
                    if state_str == "error" {
                        if let Some(obj) = payload.as_object_mut() {
                            obj.insert("code".to_string(), json!(error_code(msg)));
                        }
                    }
                    tx(RpcEvent {
                        topic: "speech:install".to_string(),
                        payload,
                    });
                }
            };

            let dir = ctx.dir().to_path_buf();
            let (part, expected_sha256, dest_path) = match resolve_part(&dir) {
                Ok(v) => v,
                Err(e) => {
                    emit("error", 0, 0, &e);
                    return;
                }
            };

            let tmp_path = dir.join(format!(
                ".dl-{}.tmp",
                req_id_for_worker.replace(['/', '\\', ':'], "_")
            ));
            let mut tmp_guard = TempFileGuard::new(tmp_path);
            let mut done = 0u64;
            let mut final_total = part.size;
            let download_res = {
                #[cfg(test)]
                {
                    if let Some(read_timeout) = read_timeout_override {
                        crate::verified_download::download_verified_with_read_timeout(
                            &part.url,
                            &expected_sha256,
                            part.size,
                            "syki-app",
                            read_timeout,
                            ctx.cancel_flag(),
                            Some(tmp_guard.path()),
                            |d, t| {
                                done = d;
                                final_total = t;
                                emit("progress", d, t, "");
                            },
                        )
                    } else {
                        crate::verified_download::download_verified(
                            &part.url,
                            &expected_sha256,
                            part.size,
                            "syki-app",
                            ctx.cancel_flag(),
                            Some(tmp_guard.path()),
                            |d, t| {
                                done = d;
                                final_total = t;
                                emit("progress", d, t, "");
                            },
                        )
                    }
                }
                #[cfg(not(test))]
                {
                    crate::verified_download::download_verified(
                        &part.url,
                        &expected_sha256,
                        part.size,
                        "syki-app",
                        ctx.cancel_flag(),
                        Some(tmp_guard.path()),
                        |d, t| {
                            done = d;
                            final_total = t;
                            emit("progress", d, t, "");
                        },
                    )
                }
            };
            if let Err(e) = download_res {
                if e == crate::model_installer::CANCELED_SENTINEL {
                    emit("canceled", done, final_total, "");
                } else {
                    emit(
                        "error",
                        done,
                        final_total,
                        &format_speech_download_error(&e),
                    );
                }
                return;
            }
            let total = final_total;

            let _runtime_stt_guard = if part.kind == "runtime" {
                match local_stt_lock().try_lock() {
                    Ok(g) => Some(g),
                    Err(std::sync::TryLockError::WouldBlock) => {
                        emit(
                            "error",
                            done,
                            total,
                            "ローカル音声認識が実行中のためランタイムを更新できません。文字起こし完了後に再試行してください。",
                        );
                        return;
                    }
                    Err(std::sync::TryLockError::Poisoned(p)) => Some(p.into_inner()),
                }
            } else {
                None
            };

            if part.kind == "runtime" {
                let version_file = runtime_version_path(&part_extract_dir(&dir, &part));
                let _ = std::fs::remove_file(version_file);
            }

            if part.is_zip {
                let dest_dir = part_extract_dir(&dir, &part);
                if let Err(e) = std::fs::create_dir_all(&dest_dir) {
                    emit("error", done, total, &e.to_string());
                    return;
                }
                if let Err(e) = extract_zip_filtered_from_path(
                    tmp_guard.path(),
                    &dest_dir,
                    part.extract_patterns,
                    Some(ctx.cancel_flag()),
                ) {
                    if e == crate::model_installer::CANCELED_SENTINEL {
                        emit("canceled", done, total, "");
                    } else {
                        emit("error", done, total, &e);
                    }
                    return;
                }
                drop(tmp_guard);
            } else if part.id != "custom-url"
                && !part.extract_patterns.is_empty()
                && part.url.ends_with(".tar.bz2")
            {
                let dest_dir = part_extract_dir(&dir, &part);
                if let Err(e) = std::fs::create_dir_all(&dest_dir) {
                    emit("error", done, total, &e.to_string());
                    return;
                }
                let mut tar_cmd = Command::new("tar");
                tar_cmd
                    .arg("-xjf")
                    .arg(tmp_guard.path())
                    .arg("-C")
                    .arg(&dest_dir)
                    .arg("--strip-components=2");
                for pat in part.extract_patterns {
                    tar_cmd.arg(pat);
                }
                let out = tar_cmd.creation_flags(CREATE_NO_WINDOW).output();
                drop(tmp_guard);
                match out {
                    Ok(o) if o.status.success() => {}
                    Ok(o) => {
                        let stderr = String::from_utf8_lossy(&o.stderr);
                        emit(
                            "error",
                            done,
                            total,
                            &format!("展開に失敗しました: {stderr}"),
                        );
                        return;
                    }
                    Err(e) => {
                        emit("error", done, total, &format!("tar 実行失敗: {e}"));
                        return;
                    }
                }
            } else {
                let (_, verified_dest) =
                    match resolve_contained_speech_path(&dir, &part.entry, part.id != "custom-url")
                    {
                        Ok(v) => v,
                        Err(e) => {
                            emit("error", done, total, &e);
                            return;
                        }
                    };
                if verified_dest != dest_path {
                    emit(
                        "error",
                        done,
                        total,
                        "保存先パスが変更されたため中止しました",
                    );
                    return;
                }
                if let Err(e) = std::fs::rename(tmp_guard.path(), &verified_dest) {
                    emit("error", done, total, &e.to_string());
                    return;
                }
                tmp_guard.disarm();
            }

            if part.kind == "runtime" {
                let dest_dir = part_extract_dir(&dir, &part);
                if let Err(e) = verify_runtime_files(&dest_dir, &part) {
                    emit("error", done, total, &e);
                    return;
                }
                if let Err(e) = write_runtime_version_record(&dest_dir, &part) {
                    emit("error", done, total, &e);
                    return;
                }
                if let Err(e) = cleanup_legacy_flat_runtime(&dir, &part) {
                    emit("error", done, total, &e);
                    return;
                }
            }

            emit("done", done, total, "");
        },
    );
    if handle.is_some() {
        *active = Some(req_id_for_state);
    }
    drop(active);
    handle
}

#[allow(clippy::too_many_arguments)]
fn install_speech_part_async_with_state(
    state: &'static crate::model_installer::InstallState,
    active_req: &'static Mutex<Option<String>>,
    data_dir: PathBuf,
    req_id: String,
    which: String,
    voice_config_json: String,
    sender: Option<EventSender>,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
) -> Option<std::thread::JoinHandle<()>> {
    install_speech_part_async_core(
        state,
        active_req,
        data_dir,
        req_id,
        sender,
        task_guard,
        #[cfg(test)]
        None,
        move |dir| {
            let cfg: Value = serde_json::from_str(&voice_config_json).unwrap_or_else(|_| json!({}));
            if which == "model" && selected_whisper_model_id(&cfg) == "custom-url" {
                let raw_url = cfg
                    .pointer("/whisper/customUrl")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                validate_custom_model_url(raw_url)?;
            }
            let Some(part) = resolve_part_for(&which, &cfg) else {
                return Err("この項目はインストールできません".to_string());
            };
            let (expected_sha256, dest_path) = validate_install_part(&part, dir)?;
            Ok((part, expected_sha256, dest_path))
        },
    )
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn install_speech_part_async_with_test_part(
    state: &'static crate::model_installer::InstallState,
    active_req: &'static Mutex<Option<String>>,
    data_dir: PathBuf,
    req_id: String,
    part: CatalogPart,
    read_timeout: std::time::Duration,
    sender: Option<EventSender>,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
) -> Option<std::thread::JoinHandle<()>> {
    install_speech_part_async_core(
        state,
        active_req,
        data_dir,
        req_id,
        sender,
        task_guard,
        Some(read_timeout),
        move |dir| {
            assert!(
                part.url.starts_with("http://127.0.0.1:")
                    || part.url.starts_with("http://localhost:"),
                "test loopback helper only accepts loopback URLs"
            );
            let expected_sha256 = crate::verified_download::validate_sha256_hex(&part.sha256)
                .map_err(|e| format!("SHA-256 ダイジェスト (64文字の16進数) が必要です: {e}"))?
                .to_string();
            let allow_subdir = part.id != "custom-url";
            let (_, dest_path) = resolve_contained_speech_path(dir, &part.entry, allow_subdir)?;
            Ok((part, expected_sha256, dest_path))
        },
    )
}

pub fn install_speech_part_async_with_guard(
    data_dir: PathBuf,
    req_id: String,
    which: String,
    voice_config_json: String,
    sender: Option<EventSender>,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
) {
    let _ = install_speech_part_async_with_state(
        &INSTALL_STATE,
        active_install_req_id(),
        data_dir,
        req_id,
        which,
        voice_config_json,
        sender,
        task_guard,
    );
}

pub fn remove_speech_part(
    data_dir: &Path,
    which: &str,
    voice_config_json: &str,
) -> Result<(), String> {
    let dir = speech_dir(data_dir);
    let cfg: Value = serde_json::from_str(voice_config_json).unwrap_or_else(|_| json!({}));
    if which == "model" && selected_whisper_model_id(&cfg) == "custom-url" {
        let raw_url = cfg
            .pointer("/whisper/customUrl")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if !raw_url.is_empty() {
            validate_custom_model_url(raw_url)?;
        }
    }
    if let Some(part) = resolve_part_for(which, &cfg) {
        let is_custom_url = part.id == "custom-url";
        validate_speech_entry_rel(&part.entry, !is_custom_url)?;
        if !dir.exists() {
            return Ok(());
        }
        let _runtime_stt_guard = if part.kind == "runtime" {
            match local_stt_lock().try_lock() {
                Ok(g) => Some(g),
                Err(std::sync::TryLockError::WouldBlock) => {
                    return Err(
                        "ローカル音声認識が実行中のためランタイムを削除できません。文字起こし完了後に再試行してください (remove locked)"
                            .to_string(),
                    );
                }
                Err(std::sync::TryLockError::Poisoned(p)) => Some(p.into_inner()),
            }
        } else {
            None
        };
        if is_custom_url {
            let (canonical_dir, p) = resolve_contained_speech_path(&dir, &part.entry, false)?;
            if p.exists() {
                if p.parent() != Some(canonical_dir.as_path()) || p.is_dir() {
                    return Err(format!(
                        "refusing to delete unsafe custom speech path: {}",
                        part.entry
                    ));
                }
                std::fs::remove_file(p).map_err(|e| e.to_string())?;
            }
            return Ok(());
        }
        if let Some(parent) = Path::new(&part.entry)
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
        {
            let parent_str = parent
                .to_str()
                .ok_or_else(|| format!("unsafe speech parent path: {}", part.entry))?;
            let (canonical_dir, sub) = resolve_contained_speech_path(&dir, parent_str, true)?;
            if sub.exists() {
                if sub == canonical_dir || !sub.starts_with(&canonical_dir) {
                    return Err(format!("speech directory escapes root: {}", part.entry));
                }
                std::fs::remove_dir_all(sub).map_err(|e| e.to_string())?;
            }
        } else {
            let (canonical_dir, p) = resolve_contained_speech_path(&dir, &part.entry, false)?;
            if p.exists() {
                if p == canonical_dir || !p.starts_with(&canonical_dir) {
                    return Err(format!("speech file escapes root: {}", part.entry));
                }
                std::fs::remove_file(p).map_err(|e| e.to_string())?;
            }
        }
        if part.kind == "runtime" {
            cleanup_legacy_flat_runtime(&dir, &part)?;
        }
        return Ok(());
    }
    Ok(())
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

fn format_cache_timestamp(name: &str, meta: Option<&std::fs::Metadata>) -> String {
    // Parse "voice-YYYYMMDD-HHMMSS..." or "YYYY-MM-DD-HHMMSS..."
    if let Some(rest) = name.strip_prefix("voice-") {
        if rest.len() >= 15 && rest.as_bytes()[8] == b'-' {
            let d = &rest[0..8];
            let t = &rest[9..15];
            if d.bytes().all(|b| b.is_ascii_digit()) && t.bytes().all(|b| b.is_ascii_digit()) {
                return format!(
                    "{}/{}/{} {}:{}:{}",
                    &d[0..4],
                    &d[4..6],
                    &d[6..8],
                    &t[0..2],
                    &t[2..4],
                    &t[4..6]
                );
            }
        }
    }
    if name.len() >= 17
        && name.as_bytes()[4] == b'-'
        && name.as_bytes()[7] == b'-'
        && name.as_bytes()[10] == b'-'
    {
        let y = &name[0..4];
        let m = &name[5..7];
        let d = &name[8..10];
        let t = &name[11..17];
        if [y, m, d, t]
            .iter()
            .all(|s| s.bytes().all(|b| b.is_ascii_digit()))
        {
            return format!("{y}/{m}/{d} {}:{}:{}", &t[0..2], &t[2..4], &t[4..6]);
        }
    }
    if let Some(m) = meta {
        if let Ok(modified) = m.modified() {
            let dt: chrono::DateTime<Local> = modified.into();
            return dt.format("%Y/%m/%d %H:%M:%S").to_string();
        }
    }
    Local::now().format("%Y/%m/%d %H:%M:%S").to_string()
}

pub fn list_voice_caches(data_dir: &Path) -> Vec<VoiceCacheEntry> {
    let dir = voice_cache_dir(data_dir);
    let mut out = Vec::new();
    let scan = |target_dir: &Path, kind: &str, out: &mut Vec<VoiceCacheEntry>| {
        let Ok(rd) = std::fs::read_dir(target_dir) else {
            return;
        };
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
            let timestamp = format_cache_timestamp(&filename, meta.as_ref());
            let size_str = format_byte_size(size_bytes);
            let kept = p.with_extension("kept").exists();
            out.push(VoiceCacheEntry {
                path: p.to_string_lossy().into_owned(),
                filename,
                timestamp,
                size_str,
                size_bytes,
                kind: kind.to_string(),
                kept,
            });
        }
    };
    scan(&dir, "voice", &mut out);
    let meeting_dir = dir.join("meetings");
    if meeting_dir.is_dir() {
        scan(&meeting_dir, "meeting", &mut out);
    }
    out.sort_by(|a, b| b.timestamp.cmp(&a.timestamp));
    out
}

/// Validates that `cache_path` is a safe local path confined inside canonical
/// `voice_cache_dir(data_dir)` (including subdirectories such as `meetings`).
///
/// For missing files, resolves the parent directory canonically and requires a single
/// `Component::Normal` filename inside the canonical cache directory so callers such as
/// `discard_voice_cache` can safely handle already-removed cache files while still rejecting
/// non-existent paths outside `voice-cache`.
pub fn resolve_confined_voice_cache_path(
    data_dir: &Path,
    cache_path: &Path,
) -> Result<PathBuf, String> {
    crate::dialogs::validate_local_path(cache_path)?;
    let cache_dir = voice_cache_dir(data_dir);
    let canon_cache_dir = std::fs::canonicalize(&cache_dir)
        .map_err(|_| "voice cache path is outside the voice cache directory".to_string())?;

    match std::fs::canonicalize(cache_path) {
        Ok(canon_path) => {
            if canon_path.starts_with(&canon_cache_dir) && canon_path != canon_cache_dir {
                Ok(canon_path)
            } else {
                Err("voice cache path is outside the voice cache directory".to_string())
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let Some(Component::Normal(file_name)) = cache_path.components().next_back() else {
                return Err("voice cache path is outside the voice cache directory".to_string());
            };
            let Some(parent) = cache_path.parent() else {
                return Err("voice cache path is outside the voice cache directory".to_string());
            };
            let canon_parent = std::fs::canonicalize(parent)
                .map_err(|_| "voice cache path is outside the voice cache directory".to_string())?;
            if canon_parent.starts_with(&canon_cache_dir) {
                Ok(canon_parent.join(file_name))
            } else {
                Err("voice cache path is outside the voice cache directory".to_string())
            }
        }
        Err(_) => Err("voice cache path is outside the voice cache directory".to_string()),
    }
}

pub fn keep_voice_cache(data_dir: &Path, cache_path: &Path) -> Result<(), String> {
    let confined = resolve_confined_voice_cache_path(data_dir, cache_path)?;
    if !confined.is_file() {
        return Err("cache file not found".to_string());
    }
    write_atomic_bytes(&confined.with_extension("kept"), b"1").map_err(|e| e.to_string())
}

fn unique_saved_audio_path(dir: &Path, file_name: &str) -> (PathBuf, String) {
    let safe_name = crate::assets_store::sanitize_asset_filename(file_name);
    let (stem, ext) = match safe_name.rfind('.') {
        Some(idx) if idx > 0 => (&safe_name[..idx], Some(&safe_name[idx + 1..])),
        _ => (safe_name.as_str(), None),
    };
    let name_for = |s: &str| match ext {
        Some(e) if !e.is_empty() => format!("{s}.{e}"),
        _ => s.to_string(),
    };
    let is_free = |p: &Path| !p.exists() && std::fs::symlink_metadata(p).is_err();
    let first = name_for(stem);
    let first_path = dir.join(&first);
    if is_free(&first_path) {
        return (first_path, first);
    }
    for i in 2..10_000 {
        let candidate = name_for(&format!("{stem}-{i}"));
        let p = dir.join(&candidate);
        if is_free(&p) {
            return (p, candidate);
        }
    }
    let stamp = Local::now().format("%Y%m%d-%H%M%S-%3f").to_string();
    let fallback = name_for(&format!("{stem}-{stamp}"));
    (dir.join(&fallback), fallback)
}

pub fn keep_voice_cache_to_note_dir(
    data_dir: &Path,
    cache_path: &Path,
    note_dir: Option<&Path>,
    allowed_roots: &[PathBuf],
) -> Result<KeepVoiceCacheResult, String> {
    let confined = resolve_confined_voice_cache_path(data_dir, cache_path)?;
    if !confined.is_file() {
        return Err("cache file not found".to_string());
    }
    let Some(raw_note_dir) = note_dir.filter(|p| !p.as_os_str().is_empty()) else {
        write_atomic_bytes(&confined.with_extension("kept"), b"1").map_err(|e| e.to_string())?;
        return Ok(KeepVoiceCacheResult {
            rel_path: String::new(),
            file_url: crate::assets_store::file_url_from_path(&confined),
        });
    };

    crate::dialogs::validate_local_path(raw_note_dir)?;
    if raw_note_dir
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("parent directory traversal is not allowed in noteDir".to_string());
    }
    let canon_note_dir =
        std::fs::canonicalize(raw_note_dir).map_err(|_| "noteDir not found".to_string())?;
    if !canon_note_dir.is_dir() {
        return Err("noteDir is not a directory".to_string());
    }
    let mut canon_roots: Vec<PathBuf> = allowed_roots
        .iter()
        .filter_map(|r| std::fs::canonicalize(r).ok())
        .collect();
    if let Ok(canon_data) = std::fs::canonicalize(data_dir) {
        if !canon_roots.iter().any(|r| r == &canon_data) {
            canon_roots.push(canon_data);
        }
    }
    if !canon_roots
        .iter()
        .any(|root| canon_note_dir.starts_with(root))
    {
        return Err("noteDir outside allowed roots".to_string());
    }

    let assets_dir = canon_note_dir.join("assets");
    if let Ok(meta) = std::fs::symlink_metadata(&assets_dir) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "assets directory must not be a symlink: {}",
                assets_dir.display()
            ));
        }
    }
    std::fs::create_dir_all(&assets_dir)
        .map_err(|e| format!("failed to create assets dir: {e}"))?;
    let canon_assets = std::fs::canonicalize(&assets_dir)
        .map_err(|e| format!("failed to resolve assets dir: {e}"))?;
    if !canon_assets.starts_with(&canon_note_dir) {
        return Err("assets directory resolves outside noteDir".to_string());
    }

    let orig_name = confined
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("voice.wav");
    let (dest_path, dest_name) = unique_saved_audio_path(&canon_assets, orig_name);
    let bytes = std::fs::read(&confined).map_err(|e| e.to_string())?;
    write_atomic_bytes(&dest_path, &bytes).map_err(|e| e.to_string())?;
    Ok(KeepVoiceCacheResult {
        rel_path: format!("./assets/{dest_name}"),
        file_url: crate::assets_store::file_url_from_path(&dest_path),
    })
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

fn audio_ext_for_mime(mime_type: &str) -> &'static str {
    if mime_type.contains("wav") {
        "wav"
    } else if mime_type.contains("ogg") {
        "ogg"
    } else if mime_type.contains("m4a") {
        "m4a"
    } else {
        "webm"
    }
}

fn decode_audio_base64(audio_b64: &str) -> Result<Vec<u8>, String> {
    let clean = audio_b64
        .split(";base64,")
        .last()
        .unwrap_or(audio_b64)
        .trim();
    STANDARD
        .decode(clean.as_bytes())
        .map_err(|e| format!("base64 decode audio failed: {e}"))
}

fn save_audio_to_temp(audio_b64: &str, mime_type: &str) -> Result<TempFileGuard, String> {
    let bytes = decode_audio_base64(audio_b64)?;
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
    let bytes = decode_audio_base64(audio_b64)?;
    let ext = audio_ext_for_mime(mime_type);
    let dir = voice_cache_dir(data_dir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = Local::now().format("%Y%m%d-%H%M%S-%3f").to_string();
    let path = dir.join(format!("voice-{stamp}.{ext}"));
    write_atomic_bytes(&path, &bytes).map_err(|e| e.to_string())?;
    Ok(path)
}

fn parse_speech_json_output(raw: &str) -> TranscriptionOutcome {
    if let Ok(val) = serde_json::from_str::<Value>(raw.trim()) {
        if let Some(t) = val.get("text").and_then(|v| v.as_str()) {
            let trimmed = t.trim();
            if !trimmed.is_empty() {
                return TranscriptionOutcome::success(trimmed);
            }
        }
        if let Some(regions) = val.get("regions").and_then(|v| v.as_array()) {
            let joined: Vec<&str> = regions
                .iter()
                .filter_map(|r| r.get("text").and_then(|v| v.as_str()))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect();
            if !joined.is_empty() {
                return TranscriptionOutcome::success(joined.join("\n"));
            }
        }
        // Valid JSON with empty `text` and no `regions` means no speech was recognized;
        // never leak raw JSON like `{"file":...,"text":"","stop":"complete"}` into the note.
        if val.is_object() {
            return TranscriptionOutcome::no_speech(NO_SPEECH_ERROR_MSG);
        }
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        TranscriptionOutcome::no_speech(NO_SPEECH_ERROR_MSG)
    } else {
        TranscriptionOutcome::success(trimmed)
    }
}

fn sherpa_language_code(lang: &str) -> &str {
    match lang.trim() {
        "" | "auto" => "auto",
        "ja" | "ja-JP" | "ja-JA" => "ja-JP",
        "en" | "en-US" => "en-US",
        other => other,
    }
}

fn parse_sherpa_json_output(stdout: &str, stderr: &str) -> TranscriptionOutcome {
    for stream in [stderr, stdout] {
        for line in stream.lines().rev() {
            let trimmed = line.trim();
            if !trimmed.starts_with('{') {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                if let Some(t) = val.get("text").and_then(|v| v.as_str()) {
                    let text = t.trim();
                    if !text.is_empty() {
                        return TranscriptionOutcome::success(text);
                    }
                    return TranscriptionOutcome::no_speech(NO_SPEECH_ERROR_MSG);
                }
            }
        }
    }
    TranscriptionOutcome::no_speech(NO_SPEECH_ERROR_MSG)
}

fn resolve_subprocess_timeout(cfg: &Value, default_cap_secs: u64) -> Duration {
    let secs = cfg
        .get("timeout")
        .and_then(|v| v.as_u64())
        .filter(|&n| n > 0)
        .map(|n| n.min(default_cap_secs))
        .unwrap_or(default_cap_secs);
    Duration::from_secs(secs)
}

fn format_timeout_duration(timeout: Duration) -> String {
    if timeout.as_secs() > 0 {
        format!("{}s", timeout.as_secs())
    } else {
        format!("{}ms", timeout.as_millis())
    }
}

fn run_command_with_timeout(
    cmd: &mut Command,
    timeout: Duration,
    label: &str,
) -> Result<std::process::Output, String> {
    use std::io::Read;
    use std::process::Stdio;

    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("{label} spawn failed: {e}"))?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let stdout_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut out) = stdout_pipe {
            let _ = out.read_to_end(&mut buf);
        }
        buf
    });
    let stderr_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut err) = stderr_pipe {
            let _ = err.read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) => {
                let now = Instant::now();
                if now >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err(format!(
                        "{label} timed out after {}",
                        format_timeout_duration(timeout)
                    ));
                }
                let remaining = deadline.saturating_duration_since(now);
                std::thread::sleep(remaining.min(SUBPROCESS_POLL_INTERVAL));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                break Err(format!("{label} wait failed: {e}"));
            }
        }
    };

    let status = status?;
    let stdout = stdout_handle.join().unwrap_or_default();
    let stderr = stderr_handle.join().unwrap_or_default();
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

fn execute_local_stt_locked(
    cmd: &mut Command,
    timeout: Duration,
) -> Result<std::process::Output, String> {
    let _stt_guard = local_stt_lock().lock().unwrap_or_else(|e| e.into_inner());
    run_command_with_timeout(cmd, timeout, "local speech")
}

fn ensure_wav_input_if_needed_with_bin(
    audio_path: &Path,
    ffmpeg_bin: &Path,
    timeout: Duration,
) -> (PathBuf, Option<TempFileGuard>) {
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
        return (audio_path.to_path_buf(), None);
    }
    let tmp_wav = audio_path.with_extension("tmp16k.wav");
    let tmp_guard = TempFileGuard::new(tmp_wav.clone());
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
        .map(|out| out.status.success())
        .unwrap_or(false);
    if ok && tmp_wav.is_file() {
        (tmp_wav, Some(tmp_guard))
    } else {
        drop(tmp_guard);
        (audio_path.to_path_buf(), None)
    }
}

fn ensure_wav_input_if_needed(
    audio_path: &Path,
    timeout: Duration,
) -> (PathBuf, Option<TempFileGuard>) {
    ensure_wav_input_if_needed_with_bin(audio_path, Path::new("ffmpeg"), timeout)
}

pub fn transcribe_local_with_config(
    data_dir: &Path,
    audio_path: &Path,
    cfg: &Value,
) -> Result<TranscriptionOutcome, String> {
    let dir = speech_dir(data_dir);
    let mid = selected_whisper_model_id(cfg);
    let use_sherpa = uses_sherpa_onnx(&mid);
    let use_speech = !use_sherpa && uses_speech_cpp(&mid, cfg);
    let model_path = if mid == "custom-path" {
        let p = PathBuf::from(
            cfg.pointer("/whisper/modelPath")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim(),
        );
        crate::dialogs::validate_local_path(&p)?;
        p
    } else if let Some(part) = resolve_model_part(cfg) {
        part_entry_path(&dir, &part)
    } else {
        dir.join("ggml-model.bin")
    };
    let rt = runtime_for_model(&mid, cfg);
    let engine = match inspect_runtime_state(&dir, &rt) {
        RuntimeInstallState::UpToDate { path, .. } => path,
        RuntimeInstallState::OutdatedOrIncomplete { .. } => {
            return Err(
                "local speech runtime is outdated or incomplete; please update it in Speech Settings"
                    .to_string(),
            );
        }
        RuntimeInstallState::Missing { .. } => {
            return Err("local speech engine/model not installed".to_string());
        }
    };
    if !engine.is_file() || !model_path.is_file() {
        return Err("local speech engine/model not installed".to_string());
    }

    let ffmpeg_timeout = resolve_subprocess_timeout(cfg, DEFAULT_FFMPEG_TIMEOUT_SECS);
    let stt_timeout = resolve_subprocess_timeout(cfg, DEFAULT_LOCAL_STT_TIMEOUT_SECS);
    let (input_path, _cleanup_wav) = ensure_wav_input_if_needed(audio_path, ffmpeg_timeout);

    let lang = cfg
        .pointer("/whisper/language")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "auto")
        .unwrap_or("ja");
    let threads = cfg
        .pointer("/whisper/threads")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);

    let mut cmd = Command::new(&engine);
    cmd.current_dir(engine.parent().unwrap_or(&dir));
    if use_sherpa {
        let model_dir = model_path.parent().unwrap_or(&dir);
        let encoder = model_dir.join("encoder.int8.onnx");
        let decoder = model_dir.join("decoder.int8.onnx");
        let joiner = model_dir.join("joiner.int8.onnx");
        let tokens = model_dir.join("tokens.txt");
        if !encoder.is_file() || !decoder.is_file() || !joiner.is_file() || !tokens.is_file() {
            return Err("local speech engine/model not installed".to_string());
        }
        let raw_lang = cfg
            .pointer("/whisper/language")
            .and_then(|v| v.as_str())
            .unwrap_or("ja");
        let sherpa_lang = sherpa_language_code(raw_lang);
        let sherpa_threads = if threads > 0 { threads } else { 4 };
        cmd.arg(format!("--encoder={}", encoder.to_string_lossy()))
            .arg(format!("--decoder={}", decoder.to_string_lossy()))
            .arg(format!("--joiner={}", joiner.to_string_lossy()))
            .arg(format!("--tokens={}", tokens.to_string_lossy()))
            .arg(format!("--language={sherpa_lang}"))
            .arg(format!("--num-threads={sherpa_threads}"))
            .arg(&input_path);
    } else if use_speech {
        cmd.arg("asr").arg(&model_path);
        let vad = dir.join("silero-vad-309K-v6.2-F32.gguf");
        let has_vad = vad.is_file();
        if has_vad {
            cmd.arg("--vad").arg(&vad);
        }
        if has_vad
            && cfg
                .pointer("/whisper/diarize")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
        {
            let dz = dir.join("Nemotron-3-Diarization-99M-Q8_0.gguf");
            if dz.is_file() {
                cmd.arg("--diarize").arg(&dz);
            }
        }
        if cfg
            .pointer("/whisper/enhance")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            let en = dir.join("NVIDIA-NemotronLabs-RE-USE-10M-F32.gguf");
            if en.is_file() {
                cmd.arg("--enhance").arg(&en);
            }
        }
        if cfg
            .pointer("/whisper/timestamps")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            cmd.arg("--timestamps");
        }
        for arg in haas_v15_extra_args(&mid, &model_path, cfg) {
            cmd.arg(arg);
        }
        cmd.args(["--device", "cpu", "--format", "json"]);
        if threads > 0 {
            cmd.arg("--threads").arg(threads.to_string());
        }
        cmd.arg(&input_path);
    } else {
        cmd.args([
            "-m",
            &model_path.to_string_lossy(),
            "-f",
            &input_path.to_string_lossy(),
            "-l",
            lang,
            "--no-timestamps",
        ]);
        if threads > 0 {
            cmd.arg("-t").arg(threads.to_string());
        }
    }

    let out = execute_local_stt_locked(&mut cmd, stt_timeout)?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("local speech failed: {stderr}"));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    if use_sherpa {
        let stderr = String::from_utf8_lossy(&out.stderr);
        Ok(parse_sherpa_json_output(&stdout, &stderr))
    } else if use_speech {
        Ok(parse_speech_json_output(&stdout))
    } else {
        let trimmed = stdout.trim();
        if trimmed.is_empty() {
            Ok(TranscriptionOutcome::no_speech(NO_SPEECH_ERROR_MSG))
        } else {
            Ok(TranscriptionOutcome::success(trimmed))
        }
    }
}

fn normalize_voice_engine(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "whisper-local" | "speech-local" | "local" => "whisper-local",
        _ => "gemini",
    }
}

pub fn resolve_voice_profile_config(data_dir: &Path, profile: &str, language: &str) -> Value {
    let root = std::fs::read_to_string(data_dir.join("config.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .unwrap_or_else(|| json!({}));
    let voice = root.get("voice").and_then(|v| v.as_object());
    let vision = root.get("vision").and_then(|v| v.as_object());
    let is_batch = profile == "batch";
    let prof_key = if is_batch { "batch" } else { "realtime" };
    let prof = voice
        .and_then(|v| v.get(prof_key))
        .and_then(|v| v.as_object());

    let str_field = |obj: Option<&serde_json::Map<String, Value>>, key: &str| -> String {
        obj.and_then(|m| m.get(key))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("")
            .to_string()
    };

    let raw_engine = if is_batch {
        let pe = str_field(prof, "engine");
        if !pe.is_empty() {
            pe
        } else {
            str_field(voice, "engine")
        }
    } else {
        str_field(prof, "engine")
    };
    let engine = normalize_voice_engine(&raw_engine);

    let model = {
        let pm = str_field(prof, "model");
        if !pm.is_empty() {
            pm
        } else {
            str_field(voice, "model")
        }
    };
    let api_style = {
        let ps = str_field(prof, "apiStyle");
        if !ps.is_empty() {
            ps
        } else {
            let vs = str_field(voice, "apiStyle");
            if !vs.is_empty() {
                vs
            } else {
                "auto".to_string()
            }
        }
    };
    let mut whisper_val = prof
        .and_then(|p| p.get("whisper"))
        .filter(|v| v.is_object())
        .cloned()
        .or_else(|| {
            voice
                .and_then(|v| v.get("whisper"))
                .filter(|v| v.is_object())
                .cloned()
        })
        .unwrap_or_else(|| json!({}));
    if let Some(obj) = whisper_val.as_object_mut() {
        let lang_empty = obj
            .get("language")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().is_empty())
            .unwrap_or(true);
        if lang_empty && !language.trim().is_empty() {
            obj.insert("language".to_string(), json!(language.trim()));
        }
    }

    let base_url = {
        let vb = str_field(voice, "baseUrl");
        if !vb.is_empty() {
            vb
        } else {
            str_field(vision, "baseUrl")
        }
    };
    let api_key = str_field(voice, "apiKey");
    let prompt = str_field(voice, "prompt");
    let mode = str_field(voice, "mode");

    let mut out = json!({
        "engine": engine,
        "apiStyle": api_style,
        "whisper": whisper_val,
    });
    if let Some(m) = out.as_object_mut() {
        if !model.is_empty() {
            m.insert("model".to_string(), json!(model));
        }
        if !base_url.is_empty() {
            m.insert("baseUrl".to_string(), json!(base_url));
        }
        if !api_key.is_empty() {
            m.insert("apiKey".to_string(), json!(api_key));
        }
        if !prompt.is_empty() {
            m.insert("prompt".to_string(), json!(prompt));
        }
        if !mode.is_empty() {
            m.insert("mode".to_string(), json!(mode));
        }
        if let Some(lc) = voice.and_then(|v| v.get("languageCodes")) {
            m.insert("languageCodes".to_string(), lc.clone());
        }
        if let Some(cv) = voice.and_then(|v| v.get("customVocabulary")) {
            m.insert("customVocabulary".to_string(), cv.clone());
        }
    }
    out
}

pub fn is_local_profile_configured(data_dir: &Path, profile: &str) -> bool {
    resolve_voice_profile_config(data_dir, profile, "")
        .get("engine")
        .and_then(|v| v.as_str())
        == Some("whisper-local")
}

pub fn transcribe_wav_file(
    data_dir: &Path,
    audio_path: &Path,
    language: &str,
) -> Result<String, String> {
    let cfg = resolve_voice_profile_config(data_dir, "realtime", language);
    transcribe_cached_file_with_config(data_dir, audio_path, &cfg.to_string(), false)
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

const DEFAULT_GEMINI_BASE_URL: &str = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_HOST: &str = "generativelanguage.googleapis.com";

fn strip_v1beta_suffix(base: &str) -> String {
    let s = base.trim().trim_end_matches('/');
    s.strip_suffix("/v1beta").unwrap_or(s).to_string()
}

fn resolve_cloud_base_url(cfg: &Value) -> String {
    let raw_base = cfg
        .get("baseUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if raw_base.is_empty() {
        DEFAULT_GEMINI_BASE_URL.to_string()
    } else {
        strip_v1beta_suffix(raw_base)
    }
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
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("");
                if api_key.is_empty() {
                    continue;
                }
                let raw_slot_base = slot_obj
                    .get("baseUrl")
                    .and_then(|v| v.as_str())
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

fn format_gemini_transport_error(transport_msg: &str) -> String {
    format!(
        "Gemini接続エラー: {}",
        voice_error::redact_secrets(&crate::llm::redact_url_secrets(transport_msg))
    )
}

fn build_generate_content_url(base: &str, model: &str) -> String {
    format!(
        "{base}/v1beta/models/{}:generateContent",
        model.trim_start_matches("models/")
    )
}

fn post_gemini_json(
    agent: &crate::http_client::HttpClient,
    url: &str,
    api_key_header: Option<&str>,
    body: &Value,
    timeout: std::time::Duration,
) -> Result<Value, String> {
    let payload = serde_json::to_string(body).map_err(|e| format!("JSON encode error: {e}"))?;
    let mut last_err = String::new();
    for attempt in 0..2 {
        let mut req = agent
            .post(url)
            .timeout(timeout)
            .set("Content-Type", "application/json");
        if let Some(k) = api_key_header {
            req = req.set("x-goog-api-key", k);
        }
        match req.send_string(&payload) {
            Ok(resp) => {
                let text = resp.into_string().map_err(|e| {
                    format!(
                        "Gemini応答読込エラー: {}",
                        voice_error::redact_secrets(&crate::llm::redact_url_secrets(
                            &e.to_string()
                        ))
                    )
                })?;
                return serde_json::from_str(&text)
                    .map_err(|e| format!("Gemini応答解析エラー: {e}"));
            }
            Err(crate::http_client::HttpError::Status(code, r)) => {
                let msg = voice_error::redact_secrets(&crate::llm::redact_url_secrets(
                    &r.into_string().unwrap_or_default(),
                ));
                last_err = format!("Gemini APIエラー ({code}): {msg}");
                if (code == 429 || code == 503 || code == 504) && attempt == 0 {
                    std::thread::sleep(std::time::Duration::from_secs(2));
                    continue;
                }
                return Err(last_err);
            }
            Err(crate::http_client::HttpError::Transport(t)) => {
                last_err = format_gemini_transport_error(&t.to_string());
                if attempt == 0 {
                    std::thread::sleep(std::time::Duration::from_secs(2));
                    continue;
                }
                return Err(last_err);
            }
        }
    }
    Err(last_err)
}

const CLOUD_WAV_CHUNK_MAX_BYTES: usize = 8 * 1024 * 1024;
const CLOUD_COMPRESSED_CHUNK_TRIGGER_BYTES: usize = 1_500_000;

fn is_wav_bytes(bytes: &[u8]) -> bool {
    bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE"
}

fn transcode_compressed_to_wav_16k(
    audio_bytes: &[u8],
    mime_type: &str,
    timeout: Duration,
) -> Option<Vec<u8>> {
    let ext = audio_ext_for_mime(mime_type);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let src_path = std::env::temp_dir().join(format!(
        "syki_cloud_src_{}_{nanos}.{ext}",
        std::process::id()
    ));
    std::fs::write(&src_path, audio_bytes).ok()?;
    let src_guard = TempFileGuard::new(src_path);
    let (wav_path, wav_guard) = ensure_wav_input_if_needed(src_guard.path(), timeout);
    let _wav_guard = wav_guard?;
    std::fs::read(&wav_path).ok()
}

/// Splits a PCM WAV buffer into valid smaller WAV chunks on `block_align` boundaries.
/// Returns `None` if the input is not PCM WAV or already fits within `max_data_bytes`.
fn split_wav_pcm_chunks(bytes: &[u8], max_data_bytes: usize) -> Option<Vec<Vec<u8>>> {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return None;
    }
    let mut pos = 12usize;
    let mut fmt_info: Option<(u16, u32, u16, u16)> = None;
    let mut data_slice: Option<&[u8]> = None;

    while pos + 8 <= bytes.len() {
        let id = &bytes[pos..pos + 4];
        let size = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().ok()?) as usize;
        let body_start = pos + 8;
        let body_end = body_start.saturating_add(size).min(bytes.len());
        if id == b"fmt " && body_end - body_start >= 16 {
            let b = &bytes[body_start..body_end];
            let audio_format = u16::from_le_bytes([b[0], b[1]]);
            let channels = u16::from_le_bytes([b[2], b[3]]);
            let sample_rate = u32::from_le_bytes([b[4], b[5], b[6], b[7]]);
            let block_align = u16::from_le_bytes([b[12], b[13]]);
            let bits_per_sample = u16::from_le_bytes([b[14], b[15]]);
            if audio_format != 1
                || channels == 0
                || sample_rate == 0
                || block_align == 0
                || bits_per_sample == 0
            {
                return None;
            }
            fmt_info = Some((channels, sample_rate, bits_per_sample, block_align));
        } else if id == b"data" {
            data_slice = Some(&bytes[body_start..body_end]);
        }
        // RIFF chunks are word-aligned (padded to even byte count).
        let padded = size.saturating_add(size & 1);
        pos = body_start.saturating_add(padded);
    }

    let (channels, sample_rate, bits_per_sample, block_align) = fmt_info?;
    let data = data_slice?;
    if data.is_empty() || data.len() <= max_data_bytes {
        return None;
    }

    let align = block_align as usize;
    let step = (max_data_bytes / align).max(1) * align;
    let byte_rate = sample_rate
        .saturating_mul(channels as u32)
        .saturating_mul((bits_per_sample / 8) as u32);
    let mut chunks = Vec::with_capacity(data.len().div_ceil(step));
    for slice in data.chunks(step) {
        let data_len = slice.len() as u32;
        let riff_len = 36u32.saturating_add(data_len);
        let mut out = Vec::with_capacity(44 + slice.len());
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&riff_len.to_le_bytes());
        out.extend_from_slice(b"WAVE");
        out.extend_from_slice(b"fmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&channels.to_le_bytes());
        out.extend_from_slice(&sample_rate.to_le_bytes());
        out.extend_from_slice(&byte_rate.to_le_bytes());
        out.extend_from_slice(&block_align.to_le_bytes());
        out.extend_from_slice(&bits_per_sample.to_le_bytes());
        out.extend_from_slice(b"data");
        out.extend_from_slice(&data_len.to_le_bytes());
        out.extend_from_slice(slice);
        chunks.push(out);
    }
    Some(chunks)
}

fn transcribe_cloud(
    data_dir: &Path,
    audio_b64: &str,
    mime_type: &str,
    cfg: &Value,
) -> TranscriptionOutcome {
    let clean_b64 = audio_b64
        .split(";base64,")
        .last()
        .unwrap_or(audio_b64)
        .trim();
    if clean_b64.is_empty() {
        return TranscriptionOutcome::failure("empty audio data");
    }
    let bytes = match STANDARD.decode(clean_b64.as_bytes()) {
        Ok(b) => b,
        Err(e) => {
            return TranscriptionOutcome::failure(format!(
                "音声データのデコードに失敗しました: {e}"
            ));
        }
    };
    transcribe_cloud_bytes(data_dir, &bytes, mime_type, cfg)
}

const CLOUD_CHUNK_MAX_CONCURRENCY: usize = 4;

fn transcribe_cloud_chunks_parallel<F>(
    chunks: Vec<Vec<u8>>,
    transcribe_fn: F,
) -> TranscriptionOutcome
where
    F: Fn(&[u8]) -> Result<String, String> + Sync,
{
    use std::sync::atomic::{AtomicUsize, Ordering};

    if chunks.is_empty() {
        return TranscriptionOutcome::no_speech(NO_SPEECH_ERROR_MSG);
    }
    if chunks.len() == 1 {
        return match transcribe_fn(&chunks[0]) {
            Ok(t) => {
                let trimmed = t.trim();
                if trimmed.is_empty() {
                    TranscriptionOutcome::no_speech(NO_SPEECH_ERROR_MSG)
                } else {
                    TranscriptionOutcome::success(trimmed)
                }
            }
            Err(e) if is_no_speech_error(&e) => {
                TranscriptionOutcome::no_speech(NO_SPEECH_ERROR_MSG)
            }
            Err(e) => TranscriptionOutcome::partial("", e, vec![0]),
        };
    }

    let workers = CLOUD_CHUNK_MAX_CONCURRENCY.min(chunks.len());
    let next_idx = AtomicUsize::new(0);
    let slots: Vec<Mutex<Option<Result<String, String>>>> =
        (0..chunks.len()).map(|_| Mutex::new(None)).collect();

    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| loop {
                let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                if idx >= chunks.len() {
                    break;
                }
                let res = transcribe_fn(&chunks[idx]);
                *slots[idx].lock().unwrap_or_else(|e| e.into_inner()) = Some(res);
            });
        }
    });

    let mut parts = Vec::with_capacity(chunks.len());
    let mut failed_chunks = Vec::new();
    let mut first_err: Option<String> = None;
    for (idx, slot) in slots.into_iter().enumerate() {
        let Some(res) = slot.into_inner().unwrap_or_else(|e| e.into_inner()) else {
            continue;
        };
        match res {
            Ok(t) => {
                let trimmed = t.trim();
                if !trimmed.is_empty() {
                    parts.push(trimmed.to_string());
                }
            }
            Err(e) if is_no_speech_error(&e) => continue,
            Err(e) => {
                failed_chunks.push(idx);
                if first_err.is_none() {
                    first_err = Some(e);
                }
            }
        }
    }
    if let Some(err) = first_err {
        return TranscriptionOutcome::partial(parts.join("\n"), err, failed_chunks);
    }
    if parts.is_empty() {
        return TranscriptionOutcome::no_speech(NO_SPEECH_ERROR_MSG);
    }
    TranscriptionOutcome::success(parts.join("\n"))
}

fn outcome_from_single_cloud_result(res: Result<String, String>) -> TranscriptionOutcome {
    match res {
        Ok(t) => {
            let trimmed = t.trim();
            if trimmed.is_empty() {
                TranscriptionOutcome::no_speech(NO_SPEECH_ERROR_MSG)
            } else {
                TranscriptionOutcome::success(trimmed)
            }
        }
        Err(e) if is_no_speech_error(&e) => TranscriptionOutcome::no_speech(e),
        Err(e) => TranscriptionOutcome::failure(e),
    }
}

fn transcribe_cloud_bytes_with<FTranscode, FSingle>(
    audio_bytes: &[u8],
    mime_type: &str,
    transcode_fn: FTranscode,
    single_fn: FSingle,
) -> TranscriptionOutcome
where
    FTranscode: FnOnce(&[u8], &str) -> Option<Vec<u8>>,
    FSingle: Fn(&[u8], &str) -> Result<String, String> + Sync,
{
    if audio_bytes.is_empty() {
        return TranscriptionOutcome::failure("empty audio data");
    }
    if audio_bytes.len() > CLOUD_WAV_CHUNK_MAX_BYTES {
        if let Some(chunks) = split_wav_pcm_chunks(audio_bytes, CLOUD_WAV_CHUNK_MAX_BYTES) {
            return transcribe_cloud_chunks_parallel(chunks, |chunk| single_fn(chunk, "audio/wav"));
        }
    }
    if !is_wav_bytes(audio_bytes) && audio_bytes.len() > CLOUD_COMPRESSED_CHUNK_TRIGGER_BYTES {
        if let Some(wav_bytes) = transcode_fn(audio_bytes, mime_type) {
            if wav_bytes.len() > CLOUD_WAV_CHUNK_MAX_BYTES {
                if let Some(chunks) = split_wav_pcm_chunks(&wav_bytes, CLOUD_WAV_CHUNK_MAX_BYTES) {
                    return transcribe_cloud_chunks_parallel(chunks, |chunk| {
                        single_fn(chunk, "audio/wav")
                    });
                }
            }
        }
    }
    outcome_from_single_cloud_result(single_fn(audio_bytes, mime_type))
}

fn transcribe_cloud_bytes(
    data_dir: &Path,
    audio_bytes: &[u8],
    mime_type: &str,
    cfg: &Value,
) -> TranscriptionOutcome {
    let ffmpeg_timeout = resolve_subprocess_timeout(cfg, DEFAULT_FFMPEG_TIMEOUT_SECS);
    transcribe_cloud_bytes_with(
        audio_bytes,
        mime_type,
        |bytes, mime| transcode_compressed_to_wav_16k(bytes, mime, ffmpeg_timeout),
        |bytes, mime| {
            let b64 = STANDARD.encode(bytes);
            transcribe_cloud_single(data_dir, &b64, mime, cfg)
        },
    )
}

fn transcribe_cloud_single(
    data_dir: &Path,
    clean_b64: &str,
    mime_type: &str,
    cfg: &Value,
) -> Result<String, String> {
    let base = resolve_cloud_base_url(cfg);
    let model = cfg
        .get("model")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("gemini-transcribe-1");
    let mut api_key = cfg
        .get("apiKey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if api_key.is_empty() {
        api_key = read_fallback_gemini_key(data_dir, &base);
    }
    if api_key.is_empty() && is_google_gemini_host(&base) {
        return Err("Gemini APIキーが設定されていません".to_string());
    }

    let api_style = cfg
        .get("apiStyle")
        .and_then(|v| v.as_str())
        .unwrap_or("auto")
        .trim();
    let use_interactions = should_use_interactions_api(api_style, model);

    let default_timeout = if clean_b64.len() > 15 * 1024 * 1024 {
        300
    } else {
        180
    };
    let timeout_secs = cfg
        .get("timeout")
        .and_then(|v| v.as_u64())
        .filter(|&n| n > 0)
        .unwrap_or(default_timeout);
    let agent = crate::llm::shared_http_agent();
    let timeout = std::time::Duration::from_secs(timeout_secs);

    if use_interactions {
        let mode_str = cfg.get("mode").and_then(|v| v.as_str()).unwrap_or("smart");
        let mode_val = if mode_str.eq_ignore_ascii_case("verbatim") {
            json!({ "type": "verbatim" })
        } else {
            json!("smart")
        };
        let mut tc = serde_json::Map::new();
        tc.insert("mode".to_string(), mode_val);
        let language_codes = parse_language_codes(cfg);
        if !language_codes.is_empty() {
            tc.insert("language_codes".to_string(), json!(language_codes));
        }
        let mime_clean = mime_type.split(';').next().unwrap_or("audio/webm").trim();
        let body = json!({
            "model": model.trim_start_matches("models/"),
            "store": false,
            "input": [{
                "type": "audio",
                "data": clean_b64,
                "mime_type": mime_clean
            }],
            "generation_config": {
                "transcription_config": Value::Object(tc)
            }
        });
        let url = format!("{base}/v1beta/interactions");
        let api_key_header = (!api_key.is_empty()).then_some(api_key.as_str());
        let val = post_gemini_json(agent, &url, api_key_header, &body, timeout)?;
        if let Some(status) = val.get("status").and_then(|v| v.as_str()) {
            if !status.is_empty() && status != "completed" {
                return Err(format!("Gemini APIエラー (status: {status})"));
            }
        }
        if let Some(out) = val.get("output_text").and_then(|v| v.as_str()) {
            let trimmed = out.trim();
            if !trimmed.is_empty() {
                return Ok(trimmed.to_string());
            }
        }
        let mut combined = String::new();
        if let Some(steps) = val.get("steps").and_then(|v| v.as_array()) {
            for step in steps {
                if step.get("type").and_then(|v| v.as_str()) != Some("model_output") {
                    continue;
                }
                if let Some(contents) = step.get("content").and_then(|v| v.as_array()) {
                    for c in contents {
                        if c.get("type").and_then(|v| v.as_str()) == Some("text") {
                            if let Some(t) = c.get("text").and_then(|v| v.as_str()) {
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

    // generateContent path (gemini-transcribe-1 & general gemini-2.x/3.x models)
    let mime_clean = mime_type.split(';').next().unwrap_or("audio/webm").trim();
    let url = build_generate_content_url(&base, model);
    let body = build_generate_content_transcription_body(model, clean_b64, mime_clean, cfg);
    let api_key_header = (!api_key.is_empty()).then_some(api_key.as_str());
    let val = post_gemini_json(agent, &url, api_key_header, &body, timeout)?;
    let text = extract_generate_content_text(&val);
    if text.is_empty() {
        return Err("文字起こし結果が空でした".to_string());
    }
    Ok(text)
}

fn extract_generate_content_text(val: &Value) -> String {
    let Some(parts) = val
        .pointer("/candidates/0/content/parts")
        .and_then(|v| v.as_array())
    else {
        return String::new();
    };
    let mut combined = String::new();
    for part in parts {
        if part.get("thought").and_then(|v| v.as_bool()) == Some(true) {
            continue;
        }
        if let Some(t) = part.get("text").and_then(|v| v.as_str()) {
            combined.push_str(t);
        }
    }
    combined.trim().to_string()
}

fn should_use_interactions_api(api_style: &str, model: &str) -> bool {
    api_style.eq_ignore_ascii_case("interactions")
        || (api_style.eq_ignore_ascii_case("auto") && model.contains("3.5-transcribe"))
}

fn parse_language_codes(cfg: &Value) -> Vec<String> {
    cfg.get("languageCodes")
        .and_then(|v| v.as_array())
        .map(|codes| {
            codes
                .iter()
                .filter_map(|v| v.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn build_generate_content_transcription_body(
    model: &str,
    clean_b64: &str,
    mime_clean: &str,
    cfg: &Value,
) -> Value {
    let custom_prompt = cfg
        .get("prompt")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let is_dedicated_transcribe = model.contains("transcribe");
    let mut parts = Vec::new();
    if let Some(p) = custom_prompt {
        parts.push(json!({ "text": p }));
    } else if !is_dedicated_transcribe {
        parts.push(json!({
            "text": "この音声を正確に文字起こししてください。前置きや解説は不要です。句読点を含む自然な日本語テキストのみを出力してください。"
        }));
    }
    parts.push(json!({
        "inline_data": { "mime_type": mime_clean, "data": clean_b64 }
    }));

    if is_dedicated_transcribe {
        let mut audio_cfg = serde_json::Map::new();
        let language_codes = parse_language_codes(cfg);
        if !language_codes.is_empty() {
            audio_cfg.insert("languageCodes".to_string(), json!(language_codes));
        }
        if let Some(wt) = cfg.get("wordTimestamp").and_then(|v| v.as_bool()) {
            audio_cfg.insert("wordTimestamp".to_string(), json!(wt));
        }
        json!({
            "contents": [{
                "role": "user",
                "parts": parts
            }],
            "generationConfig": {
                "audioTranscriptionConfig": Value::Object(audio_cfg)
            }
        })
    } else {
        json!({
            "contents": [{
                "parts": parts
            }]
        })
    }
}

fn is_no_speech_error(err: &str) -> bool {
    voice_error::is_no_speech_error(err)
}

fn should_cloud_fallback(cfg: &Value, err: &str) -> bool {
    cfg.pointer("/whisper/cloudFallback")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
        && !is_no_speech_error(err)
}

fn transcribe_local_with_fallback<F>(
    data_dir: &Path,
    audio_path: &Path,
    cfg: &Value,
    cloud_fallback: F,
) -> TranscriptionOutcome
where
    F: FnOnce() -> TranscriptionOutcome,
{
    match transcribe_local_with_config(data_dir, audio_path, cfg) {
        Ok(outcome) => outcome,
        Err(err) if should_cloud_fallback(cfg, &err) => cloud_fallback(),
        Err(err) if is_no_speech_error(&err) => TranscriptionOutcome::no_speech(err),
        Err(err) => TranscriptionOutcome::failure(err),
    }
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
        return TranscriptionOutcome::failure("キャッシュファイルが見つかりません");
    }
    let cfg: Value = serde_json::from_str(voice_config_json).unwrap_or_else(|_| json!({}));
    let engine = cfg
        .get("engine")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();

    let mut outcome = if engine == "whisper-local" {
        transcribe_local_with_fallback(data_dir, &confined, &cfg, || {
            let bytes = match std::fs::read(&confined) {
                Ok(b) => b,
                Err(e) => return TranscriptionOutcome::failure(e.to_string()),
            };
            let mime = sniff_audio_mime(&bytes, Some(&confined));
            transcribe_cloud_bytes(data_dir, &bytes, mime, &cfg)
        })
    } else {
        let bytes = match std::fs::read(&confined) {
            Ok(b) => b,
            Err(e) => return TranscriptionOutcome::failure(e.to_string()),
        };
        let mime = sniff_audio_mime(&bytes, Some(&confined));
        transcribe_cloud_bytes(data_dir, &bytes, mime, &cfg)
    };

    let should_delete = delete_on_success && outcome.is_success();
    if should_delete {
        let _ = std::fs::remove_file(&confined);
        let kept = confined.with_extension("kept");
        if kept.exists() {
            let _ = std::fs::remove_file(kept);
        }
        outcome.cache_path.clear();
    } else if !outcome.is_success() && confined.is_file() {
        outcome.cache_path = confined.to_string_lossy().into_owned();
    }
    outcome
}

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

fn transcribe_temp_local_with_fallback(
    data_dir: &Path,
    audio_b64: &str,
    mime_type: &str,
    cfg: &Value,
) -> TranscriptionOutcome {
    let guard = match save_audio_to_temp(audio_b64, mime_type) {
        Ok(g) => g,
        Err(e) => return TranscriptionOutcome::failure(e),
    };
    transcribe_local_with_fallback(data_dir, guard.path(), cfg, || {
        transcribe_cloud(data_dir, audio_b64, mime_type, cfg)
    })
}

fn spawn_transcription_worker<F>(
    voice_config_json: String,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
    sender: Option<EventSender>,
    work: F,
) where
    F: FnOnce(&Value, &str) -> RpcEvent + Send + 'static,
{
    std::thread::spawn(move || {
        let _task_guard = task_guard;
        let cfg: Value = serde_json::from_str(&voice_config_json).unwrap_or_else(|_| json!({}));
        let engine = cfg
            .get("engine")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let event = work(&cfg, engine);
        if let Some(tx) = sender {
            tx(event);
        }
    });
}

pub fn transcribe_audio_async_with_guard(
    data_dir: PathBuf,
    req_id: String,
    audio_b64: String,
    mime_type: String,
    voice_config_json: String,
    sender: Option<EventSender>,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
) {
    spawn_transcription_worker(voice_config_json, task_guard, sender, move |cfg, engine| {
        let no_cache = cfg
            .get("noCache")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let mut outcome = if engine == "whisper-local" {
            if no_cache {
                transcribe_temp_local_with_fallback(&data_dir, &audio_b64, &mime_type, cfg)
            } else {
                match save_audio_to_cache(&data_dir, &audio_b64, &mime_type) {
                    Ok(p) => {
                        let mut guard = TempFileGuard::new(p.clone());
                        let mut out = transcribe_local_with_fallback(&data_dir, &p, cfg, || {
                            transcribe_cloud(&data_dir, &audio_b64, &mime_type, cfg)
                        });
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
            let mut out = transcribe_cloud(&data_dir, &audio_b64, &mime_type, cfg);
            if !out.is_success() && !no_cache {
                if let Ok(p) = save_audio_to_cache(&data_dir, &audio_b64, &mime_type) {
                    if p.is_file() {
                        out.cache_path = p.to_string_lossy().into_owned();
                    }
                }
            }
            out
        };

        if no_cache || outcome.is_success() {
            outcome.cache_path.clear();
        }
        RpcEvent {
            topic: "voice:result".to_string(),
            payload: outcome.to_voice_result_payload(&req_id, ""),
        }
    });
}

pub fn is_audio_media(file_name: &str, mime: &str) -> bool {
    if mime.trim().to_ascii_lowercase().starts_with("audio/") {
        return true;
    }
    let ext = Path::new(file_name)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    matches!(
        ext.as_str(),
        "wav" | "mp3" | "m4a" | "aac" | "ogg" | "oga" | "opus" | "flac" | "weba" | "webm"
    )
}

pub fn infer_audio_mime(file_name: &str, mime: &str) -> String {
    let trimmed = mime.trim();
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    let ext = Path::new(file_name)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "flac" => "audio/flac",
        "weba" => "audio/webm",
        _ => "audio/wav",
    }
    .to_string()
}

#[allow(clippy::too_many_arguments)]
pub fn transcribe_dropped_audio_async(
    data_dir: PathBuf,
    req_id: String,
    file_name: String,
    audio_b64: String,
    mime_type: String,
    voice_config_json: String,
    sender: Option<EventSender>,
    task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
) {
    spawn_transcription_worker(voice_config_json, task_guard, sender, move |cfg, engine| {
        let effective_mime = infer_audio_mime(&file_name, &mime_type);
        let target_base = resolve_cloud_base_url(cfg);
        let has_cloud_key = cfg
            .get("apiKey")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
            || !read_fallback_gemini_key(&data_dir, &target_base).is_empty();
        let use_local = engine == "whisper-local" || (engine.is_empty() && !has_cloud_key);

        let outcome = if use_local {
            transcribe_temp_local_with_fallback(&data_dir, &audio_b64, &effective_mime, cfg)
        } else {
            transcribe_cloud(&data_dir, &audio_b64, &effective_mime, cfg)
        };

        RpcEvent {
            topic: "media:dropped".to_string(),
            payload: json!({
                "reqId": req_id,
                "text": outcome.text,
                "error": outcome.error
            }),
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    use crate::test_http::{
        spawn_one_shot_http_server, spawn_one_shot_json_server, unused_loopback_port,
        MockHttpResponse, MockHttpServer,
    };
    use crate::test_support::make_stored_zip;

    #[test]
    fn pure_rust_wav_encoder_writes_valid_riff_header_and_pcm16_samples() {
        let wav = encode_wav_pcm16(&[0, 16384, -16384, 32767], 16_000, 1);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(&wav[12..16], b"fmt ");
        assert_eq!(&wav[36..40], b"data");
        assert_eq!(wav.len(), 44 + 8);
    }

    #[test]
    fn resample_f32_to_mono_16k_downsamples_48k_stereo() {
        let stereo_48k = vec![0.5f32; 480 * 2]; // 10ms at 48kHz stereo
        let mono_16k = resample_f32_to_mono_16k_i16(&stereo_48k, 48_000, 2);
        assert_eq!(mono_16k.len(), 160);
        assert!(mono_16k[0] > 16000);
    }

    #[test]
    fn voice_cache_lifecycle_save_list_keep_and_discard() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-speech-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();

        let b64 = STANDARD.encode(encode_wav_pcm16(&[1, 2, 3, 4], 16_000, 1));
        let p = save_audio_to_cache(&dir, &b64, "audio/wav").unwrap();
        assert!(p.is_file());

        keep_voice_cache(&dir, &p).unwrap();
        let list = list_voice_caches(&dir);
        assert_eq!(list.len(), 1);
        assert!(list[0].kept);

        discard_voice_cache(&dir, &p).unwrap();
        assert!(list_voice_caches(&dir).is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn parse_speech_json_output_returns_no_speech_outcome_when_text_empty() {
        let raw = r#"{"file":"C:\\tmp\\meeting-20261123.wav","text":"","stop":"complete"}"#;
        let empty = parse_speech_json_output(raw);
        assert!(empty.no_speech);
        assert_eq!(empty.text, "");
        assert!(!empty.is_success());

        let with_text = r#"{"file":"C:\\tmp\\meeting.wav","text":"こんにちは","stop":"complete"}"#;
        let ok = parse_speech_json_output(with_text);
        assert!(ok.is_success());
        assert_eq!(ok.text, "こんにちは");

        let with_regions = r#"{"text":"","regions":[{"text":"一行目"},{"text":"二行目"}]}"#;
        let regions = parse_speech_json_output(with_regions);
        assert!(regions.is_success());
        assert_eq!(regions.text, "一行目\n二行目");
    }

    #[test]
    fn nemotron_ja_dialogue_uses_sherpa_runtime_and_parses_stderr_json() {
        let cfg = json!({ "whisper": { "model": "nemotron-3.5-asr-ja-dialogue" } });
        let status = get_speech_status(Path::new("."), &cfg.to_string());
        assert_eq!(
            status["runtime"]["part"]["id"],
            "sherpa-onnx-v2.0.3-win-x64"
        );
        let models = status["models"].as_array().unwrap();
        assert!(models
            .iter()
            .any(|m| m["part"]["id"] == "nemotron-3.5-asr-ja-dialogue"));

        assert_eq!(sherpa_language_code("ja"), "ja-JP");
        assert_eq!(sherpa_language_code(""), "auto");
        assert_eq!(sherpa_language_code("en"), "en-US");

        let stderr = "Start to create recognizer\nRecognizer created in 1.4 s\n{ \"text\": \"うん、なるほど。 \", \"tokens\": [] }\n";
        let parsed = parse_sherpa_json_output("", stderr);
        assert!(parsed.is_success());
        assert_eq!(parsed.text, "うん、なるほど。");
        let empty = parse_sherpa_json_output("", "{ \"text\": \"\" }");
        assert!(empty.no_speech);
        assert_eq!(empty.text, "");
        assert!(!empty.is_success());
    }

    #[test]
    fn is_audio_media_and_infer_audio_mime_detect_wav_and_ignore_png() {
        assert!(is_audio_media("meeting.wav", ""));
        assert!(is_audio_media("voice.mp3", "application/octet-stream"));
        assert!(is_audio_media("clip.bin", "audio/wav"));
        assert!(!is_audio_media("photo.png", "image/png"));
        assert_eq!(infer_audio_mime("meeting.wav", ""), "audio/wav");
        assert_eq!(infer_audio_mime("meeting.wav", "audio/wav"), "audio/wav");
    }

    #[test]
    fn resolve_voice_profile_config_respects_cloud_and_local_profiles() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki_speech_prof_{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = json!({
            "voice": {
                "apiKey": "k-test",
                "realtime": { "engine": "gemini", "model": "gemini-3.5-transcribe" },
                "batch": { "engine": "whisper-local", "whisper": { "model": "haas-ja-medium" } }
            }
        });
        std::fs::write(dir.join("config.json"), cfg.to_string()).unwrap();

        let rt = resolve_voice_profile_config(&dir, "realtime", "ja");
        assert_eq!(rt["engine"], "gemini");
        assert_eq!(rt["model"], "gemini-3.5-transcribe");
        assert!(!is_local_profile_configured(&dir, "realtime"));

        let bt = resolve_voice_profile_config(&dir, "batch", "ja");
        assert_eq!(bt["engine"], "whisper-local");
        assert_eq!(bt["whisper"]["model"], "haas-ja-medium");
        assert!(is_local_profile_configured(&dir, "batch"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn gemini_transcribe_1_uses_generate_content_with_audio_transcription_config() {
        assert!(!should_use_interactions_api("auto", "gemini-transcribe-1"));
        assert!(should_use_interactions_api("auto", "gemini-3.5-transcribe"));
        assert!(should_use_interactions_api(
            "interactions",
            "gemini-transcribe-1"
        ));

        let cfg = json!({
            "languageCodes": ["ja"],
            "wordTimestamp": false
        });
        let body = build_generate_content_transcription_body(
            "gemini-transcribe-1",
            "AAAA",
            "audio/wav",
            &cfg,
        );
        assert_eq!(body["contents"][0]["role"], "user");
        assert_eq!(
            body["contents"][0]["parts"][0]["inline_data"]["mime_type"],
            "audio/wav"
        );
        assert_eq!(
            body["generationConfig"]["audioTranscriptionConfig"]["languageCodes"],
            json!(["ja"])
        );
        assert_eq!(
            body["generationConfig"]["audioTranscriptionConfig"]["wordTimestamp"],
            false
        );
    }

    #[test]
    fn transcribe_wav_file_uses_cloud_path_when_gemini_selected() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki_speech_wav_{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = json!({
            "voice": {
                "baseUrl": "http://127.0.0.1:1",
                "apiKey": "dummy-key",
                "realtime": { "engine": "gemini" }
            }
        });
        std::fs::write(dir.join("config.json"), cfg.to_string()).unwrap();
        let wav_path = dir.join("sample.wav");
        std::fs::write(&wav_path, encode_wav_pcm16(&[0i16; 160], 16_000, 1)).unwrap();

        let err = transcribe_wav_file(&dir, &wav_path, "ja").unwrap_err();
        assert_ne!(err, "local speech engine/model not installed");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_stt_lock_serializes_concurrent_callers() {
        let guard = local_stt_lock().lock().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            let _g = local_stt_lock().lock().unwrap();
            tx.send(true).unwrap();
        });
        assert!(rx
            .recv_timeout(std::time::Duration::from_millis(50))
            .is_err());
        drop(guard);
        assert!(rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap());
        handle.join().unwrap();
    }

    #[test]
    fn split_wav_pcm_chunks_splits_large_pcm_on_block_align_boundaries() {
        let samples: Vec<i16> = (0..1000).map(|i| (i as i16).wrapping_mul(17)).collect();
        let wav = encode_wav_pcm16(&samples, 16_000, 1);
        let chunks = split_wav_pcm_chunks(&wav, 601).expect("should split into chunks");
        assert!(chunks.len() >= 4);
        let mut reassembled = Vec::new();
        for c in &chunks {
            assert_eq!(&c[0..4], b"RIFF");
            assert_eq!(&c[8..12], b"WAVE");
            assert_eq!(&c[12..16], b"fmt ");
            assert_eq!(&c[36..40], b"data");
            assert!((c.len() - 44) % 2 == 0);
            reassembled.extend_from_slice(&c[44..]);
        }
        assert_eq!(reassembled, &wav[44..]);
    }

    #[test]
    fn split_wav_pcm_chunks_returns_none_for_small_or_non_wav() {
        let small = encode_wav_pcm16(&[1, 2, 3, 4], 16_000, 1);
        assert!(split_wav_pcm_chunks(&small, 1024).is_none());
        assert!(split_wav_pcm_chunks(b"not a wav file", 4).is_none());
    }

    #[test]
    fn is_no_speech_error_distinguishes_silence_from_network_errors() {
        assert!(is_no_speech_error("話し声が検出されませんでした"));
        assert!(is_no_speech_error("文字起こし結果が空でした"));
        assert!(!is_no_speech_error("Gemini接続エラー: os error 10060"));
        assert!(!is_no_speech_error("Gemini APIエラー (503): unavailable"));
    }

    #[test]
    fn transcribe_cloud_chunks_parallel_runs_concurrently_and_preserves_order() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let chunks: Vec<Vec<u8>> = (0..5).map(|i| vec![i as u8]).collect();
        let active = AtomicUsize::new(0);
        let max_active = AtomicUsize::new(0);

        let out = transcribe_cloud_chunks_parallel(chunks, |chunk| {
            let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
            max_active.fetch_max(cur, Ordering::SeqCst);
            std::thread::sleep(std::time::Duration::from_millis(30));
            let idx = chunk[0];
            active.fetch_sub(1, Ordering::SeqCst);
            if idx == 2 {
                Err("話し声が検出されませんでした".to_string())
            } else {
                Ok(format!("part-{idx}"))
            }
        });

        assert!(out.is_success(), "should succeed: {out:?}");
        assert!(
            max_active.load(Ordering::SeqCst) >= 2,
            "expected parallel execution"
        );
        assert_eq!(out.text, "part-0\npart-1\npart-3\npart-4");
        assert!(out.failed_chunks.is_none());
    }

    #[test]
    fn transcribe_cloud_chunks_parallel_preserves_partial_text_and_failed_chunks() {
        let chunks: Vec<Vec<u8>> = (0..4).map(|i| vec![i as u8]).collect();
        let out = transcribe_cloud_chunks_parallel(chunks, |chunk| {
            if chunk[0] == 1 {
                Err("Gemini APIエラー (500): internal".to_string())
            } else {
                std::thread::sleep(std::time::Duration::from_millis(20));
                Ok(format!("part-{}", chunk[0]))
            }
        });
        assert!(!out.is_success());
        assert!(
            out.error.contains("Gemini APIエラー (500)"),
            "unexpected err: {}",
            out.error
        );
        assert_eq!(out.text, "part-0\npart-2\npart-3");
        assert_eq!(out.failed_chunks, Some(vec![1]));
    }

    #[test]
    fn extract_zip_filtered_matches_exact_subpath_when_pattern_has_slash() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki_zip_subpath_{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();

        let zip = make_stored_zip(&[
            ("runtimes/win-x86/native/onnxruntime.dll", b"x86-bad"),
            ("runtimes/win-x64/native/onnxruntime.dll", b"x64-good"),
            ("runtimes/win-arm64/native/onnxruntime.dll", b"arm64-bad"),
        ]);
        extract_zip_filtered(
            &mut std::io::Cursor::new(&zip),
            &dir,
            &["runtimes/win-x64/native/onnxruntime.dll"],
            None,
        )
        .unwrap();
        let extracted = std::fs::read(dir.join("onnxruntime.dll")).unwrap();
        assert_eq!(extracted, b"x64-good");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn extract_zip_filtered_rejects_traversal_and_absolute_entries() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki_zip_traversal_{nanos}"));
        let dest = root.join("nested").join("dest");
        std::fs::create_dir_all(&dest).unwrap();

        let cases: &[(&str, &[&str], &str)] = &[
            (r"..\..\marker.dll", &["*.dll"], "marker.dll"),
            (
                r"C:\Temp\onnxruntime.dll",
                &["onnxruntime.dll"],
                "onnxruntime.dll",
            ),
            (r"sub\..\..\evil.dll", &["*.dll"], "evil.dll"),
            ("/etc/evil.dll", &["*.dll"], "evil.dll"),
            ("safe\0evil.dll", &["*.dll"], "evil.dll"),
            (r"\\?\C:\Temp\evil.dll", &["*.dll"], "evil.dll"),
        ];

        for (entry_name, patterns, forbidden_name) in cases {
            let zip = make_stored_zip(&[(entry_name, b"evil-payload")]);
            let err = extract_zip_filtered(&mut std::io::Cursor::new(&zip), &dest, patterns, None)
                .expect_err(&format!(
                    "expected error for unsafe zip entry: {entry_name}"
                ));
            assert!(
                err.contains("unsafe zip"),
                "unexpected error for {entry_name}: {err}"
            );
            assert!(
                !root.join(forbidden_name).exists(),
                "file escaped to root for {entry_name}"
            );
            assert!(
                !root.join("nested").join(forbidden_name).exists(),
                "file escaped to parent for {entry_name}"
            );
            assert!(
                !dest.join(forbidden_name).exists(),
                "unsafe file written inside dest for {entry_name}"
            );
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn extract_zip_filtered_extracts_legitimate_backslash_subpath_and_skips_directories() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki_zip_backslash_ok_{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();

        let zip = make_stored_zip(&[
            (r"runtimes\win-x64\native\", b""),
            ("runtimes/win-x64/native/", b""),
            (
                r"runtimes\win-x64\native\onnxruntime.dll",
                b"win-backslash-good",
            ),
        ]);
        extract_zip_filtered(
            &mut std::io::Cursor::new(&zip),
            &dir,
            &["runtimes/win-x64/native/onnxruntime.dll"],
            None,
        )
        .unwrap();
        let extracted = std::fs::read(dir.join("onnxruntime.dll")).unwrap();
        assert_eq!(extracted, b"win-backslash-good");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn custom_url_validation_rejects_traversal_drive_letters_http_and_tar_bz2() {
        let valid_sha = "a".repeat(64);
        let rejected_urls = [
            r"https://example.com/..\..\canary\x.bin",
            r"https://example.com/C:\Temp\x.bin",
            "https://example.com/models/../x.bin",
            "https://example.com/models/..",
            "http://example.com/model.bin",
            "file:///C:/Temp/model.bin",
            "https://example.com/model.tar.bz2",
            "https://example.com/model.tar.bz2?download=1#frag",
            "https://example.com/",
            "https://example.com",
            "https://",
        ];

        for bad_url in rejected_urls {
            assert!(
                validate_custom_model_url(bad_url).is_err(),
                "expected validate_custom_model_url to reject: {bad_url}"
            );
            let cfg = json!({
                "whisper": {
                    "model": "custom-url",
                    "customUrl": bad_url,
                    "customSha256": valid_sha,
                }
            });
            assert!(
                resolve_model_part(&cfg).is_none(),
                "expected resolve_model_part to return None for: {bad_url}"
            );
        }
    }

    #[test]
    fn custom_url_validation_accepts_https_and_strips_query_and_fragment() {
        let valid_sha = "b".repeat(64);
        let cfg = json!({
            "whisper": {
                "model": "custom-url",
                "customUrl": "https://huggingface.co/org/repo/resolve/main/ggml-custom.bin?download=true#top",
                "customSha256": valid_sha,
            }
        });
        let part = resolve_model_part(&cfg).expect("valid https custom url should resolve");
        assert_eq!(part.id, "custom-url");
        assert_eq!(part.entry, "ggml-custom.bin");
        assert_eq!(part.sha256, valid_sha);
    }

    #[test]
    fn install_speech_part_rejects_empty_or_invalid_custom_sha256_and_unsafe_urls() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let data_dir = std::env::temp_dir().join(format!("syki_custom_speech_install_{nanos}"));
        let sdir = speech_dir(&data_dir);
        std::fs::create_dir_all(&sdir).unwrap();

        let cases = [
            json!({
                "whisper": {
                    "model": "custom-url",
                    "customUrl": "https://example.com/model.bin",
                    "customSha256": "",
                }
            }),
            json!({
                "whisper": {
                    "model": "custom-url",
                    "customUrl": "https://example.com/model.bin",
                    "customSha256": "not-a-valid-sha256",
                }
            }),
            json!({
                "whisper": {
                    "model": "custom-url",
                    "customUrl": "http://example.com/model.bin",
                    "customSha256": "c".repeat(64),
                }
            }),
            json!({
                "whisper": {
                    "model": "custom-url",
                    "customUrl": r"https://example.com/..\..\canary\x.bin",
                    "customSha256": "c".repeat(64),
                }
            }),
            json!({
                "whisper": {
                    "model": "custom-url",
                    "customUrl": "https://example.com/model.tar.bz2",
                    "customSha256": "c".repeat(64),
                }
            }),
        ];

        for (idx, cfg) in cases.iter().enumerate() {
            let (tx, rx) = std::sync::mpsc::channel();
            let sender: EventSender = std::sync::Arc::new(move |evt| {
                let _ = tx.send(evt);
            });
            install_speech_part_async_with_guard(
                data_dir.clone(),
                format!("req-{idx}"),
                "model".to_string(),
                cfg.to_string(),
                Some(sender),
                None,
            );
            let evt = rx
                .recv_timeout(std::time::Duration::from_secs(5))
                .expect("should receive error event");
            assert_eq!(evt.topic, "speech:install");
            assert_eq!(
                evt.payload["state"], "error",
                "case {idx} should fail closed"
            );
            assert!(
                !evt.payload["message"].as_str().unwrap_or("").is_empty(),
                "case {idx} should emit non-empty error message"
            );
        }

        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[test]
    fn remove_speech_part_blocks_traversal_and_only_removes_contained_custom_file() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki_custom_speech_remove_{nanos}"));
        let data_dir = root.join("data");
        let sdir = speech_dir(&data_dir);
        let canary_dir = root.join("canary");
        std::fs::create_dir_all(&sdir).unwrap();
        std::fs::create_dir_all(&canary_dir).unwrap();
        let canary_file = canary_dir.join("x.bin");
        std::fs::write(&canary_file, b"keep-me").unwrap();

        let traversal_cfg = json!({
            "whisper": {
                "model": "custom-url",
                "customUrl": r"https://example.com/..\..\canary\x.bin",
                "customSha256": "d".repeat(64),
            }
        });
        assert!(
            remove_speech_part(&data_dir, "model", &traversal_cfg.to_string()).is_err(),
            "traversal customUrl must be rejected by remove_speech_part"
        );
        assert!(
            canary_file.is_file(),
            "canary file outside speech dir must remain intact"
        );

        let valid_file = sdir.join("custom-ok.bin");
        std::fs::write(&valid_file, b"model-bytes").unwrap();
        let valid_cfg = json!({
            "whisper": {
                "model": "custom-url",
                "customUrl": "https://example.com/models/custom-ok.bin?download=1",
                "customSha256": "d".repeat(64),
            }
        });
        remove_speech_part(&data_dir, "model", &valid_cfg.to_string()).unwrap();
        assert!(
            !valid_file.exists(),
            "valid custom-url file inside speech dir should be removed"
        );
        assert!(
            canary_file.is_file(),
            "canary file must still remain intact"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn speech_error_code_and_detail_classification() {
        assert_eq!(
            error_code("展開に失敗しました: tar: damaged archive"),
            "SPEECH_EXTRACT_FAILED"
        );
        assert_eq!(
            error_code("tar 実行失敗: program not found"),
            "SPEECH_TAR_SPAWN_FAILED"
        );
        assert_eq!(
            error_code("local speech spawn failed: os error 2"),
            "SPEECH_PROCESS_SPAWN_FAILED"
        );
        assert_eq!(
            error_code("local speech failed: segfault"),
            "SPEECH_TRANSCRIBE_FAILED"
        );
        assert_eq!(
            error_code("SHA-256 検証に失敗しました"),
            "SPEECH_SHA256_MISMATCH"
        );
        assert_eq!(
            error_code("ダウンロード失敗: timeout"),
            "SPEECH_DOWNLOAD_FAILED"
        );
        assert_eq!(
            error_code("話し声が検出されませんでした"),
            "SPEECH_NO_SPEECH"
        );

        let detail = error_detail("local speech failed: stderr noise", Some("model"));
        assert_eq!(detail["code"], "SPEECH_TRANSCRIBE_FAILED");
        assert_eq!(detail["part"], "model");
    }

    #[test]
    fn generate_content_url_omits_query_key_and_normalizes_model_prefix() {
        let url = build_generate_content_url(
            "https://generativelanguage.googleapis.com",
            "gemini-transcribe-1",
        );
        assert_eq!(
            url,
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-transcribe-1:generateContent"
        );
        assert!(!url.contains("?key="));
        assert!(!url.contains("&key="));

        let prefixed =
            build_generate_content_url("https://proxy.example.com", "models/gemini-2.5-flash");
        assert_eq!(
            prefixed,
            "https://proxy.example.com/v1beta/models/gemini-2.5-flash:generateContent"
        );
    }

    #[test]
    fn redact_url_secrets_and_transport_error_redact_all_query_keys() {
        assert_eq!(
            crate::llm::redact_url_secrets("https://example.com/v1?key=secret123&mode=fast"),
            "https://example.com/v1?key=[REDACTED]&mode=fast"
        );
        assert_eq!(
            crate::llm::redact_url_secrets(
                "https://example.com/v1?mode=fast&key=secret456: failed"
            ),
            "https://example.com/v1?mode=fast&key=[REDACTED]: failed"
        );
        assert_eq!(
            crate::llm::redact_url_secrets(
                "https://a.test?key=first1&foo=1 https://b.test?key=second2"
            ),
            "https://a.test?key=[REDACTED]&foo=1 https://b.test?key=[REDACTED]"
        );
        assert_eq!(
            crate::llm::redact_url_secrets("https://a.test?x=1&key=first1&y=2&key=second2"),
            "https://a.test?x=1&key=[REDACTED]&y=2&key=[REDACTED]"
        );
        assert_eq!(
            crate::llm::redact_url_secrets("https://example.com/v1?mode=fast"),
            "https://example.com/v1?mode=fast"
        );
        // URL userinfo, case-insensitive secret query params, empty values, trailing punctuation,
        // and multi-byte UTF-8 prefixes.
        assert_eq!(
            crate::llm::redact_url_secrets(
                "ダウンロード失敗: (https://user:pass@proxy.example/v1?KEY=u1&api_key=k2&token=t3&secret=s4&auth=a5&password=p6&mode=fast)"
            ),
            "ダウンロード失敗: (https://[REDACTED]@proxy.example/v1?KEY=[REDACTED]&api_key=[REDACTED]&token=[REDACTED]&secret=[REDACTED]&auth=[REDACTED]&password=[REDACTED]&mode=fast)"
        );
        assert_eq!(
            crate::llm::redact_url_secrets(
                "[http://alice:pw@127.0.0.1:8080/m?token=&api_key=k9] <https://host/p?secret=s0>"
            ),
            "[http://[REDACTED]@127.0.0.1:8080/m?token=[REDACTED]&api_key=[REDACTED]] <https://host/p?secret=[REDACTED]>"
        );

        let formatted = format_gemini_transport_error(
            "https://user:pass@generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=AIzaSecret1&alt=json&KEY=AIzaSecret2&api_key=ApiSecret3&token=TokSecret4: Connection Failed",
        );
        assert!(
            formatted.starts_with("Gemini接続エラー: "),
            "got: {formatted}"
        );
        for leaked in [
            "user:pass",
            "AIzaSecret1",
            "AIzaSecret2",
            "ApiSecret3",
            "TokSecret4",
        ] {
            assert!(!formatted.contains(leaked), "leaked {leaked}: {formatted}");
        }
        assert!(
            formatted.contains(
                "https://[REDACTED]@generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=[REDACTED]&alt=json&KEY=[REDACTED]&api_key=[REDACTED]&token=[REDACTED]: Connection Failed"
            ),
            "unexpected format: {formatted}"
        );
    }

    #[test]
    fn transcribe_audio_async_and_install_speech_part_async_redact_url_secrets() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let data_dir = std::env::temp_dir().join(format!("syki_speech_redact_e2e_{nanos}"));
        std::fs::create_dir_all(&data_dir).unwrap();

        // 1) HTTP 400 body from local loopback server echoing URL secrets -> transcribe_audio_async
        let (base_url, server_handle) = spawn_one_shot_http_server(MockHttpResponse::text(
            "400 Bad Request",
            "upstream error for https://user:INERT_PASS_HTTP@proxy.example/v1?api_key=INERT_APIKEY_HTTP&KEY=INERT_UPPER_HTTP&token=INERT_TOKEN_HTTP&secret=INERT_SECRET_HTTP&auth=INERT_AUTH_HTTP&password=INERT_PASSWORD_HTTP",
        ));

        let (tx, rx) = std::sync::mpsc::channel();
        let sender: EventSender = std::sync::Arc::new(move |evt| {
            let _ = tx.send(evt);
        });
        let cfg_http = json!({
            "engine": "gemini-cloud",
            "baseUrl": base_url,
            "model": "gemini-2.5-flash",
            "apiStyle": "generateContent",
            "noCache": true,
            "timeout": 5
        });
        transcribe_audio_async_with_guard(
            data_dir.clone(),
            "req-redact-http".to_string(),
            STANDARD.encode(b"dummy-audio-bytes"),
            "audio/webm".to_string(),
            cfg_http.to_string(),
            Some(sender),
            None,
        );
        let evt_http = rx
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("receive voice:result for HTTP 400");
        server_handle.join().expect("server thread");
        assert_eq!(evt_http.topic, "voice:result");
        let err_http = evt_http.payload["error"].as_str().unwrap_or("");
        assert!(
            err_http.contains("400"),
            "expected HTTP 400 in error: {err_http}"
        );
        for marker in [
            "INERT_PASS_HTTP",
            "INERT_APIKEY_HTTP",
            "INERT_UPPER_HTTP",
            "INERT_TOKEN_HTTP",
            "INERT_SECRET_HTTP",
            "INERT_AUTH_HTTP",
            "INERT_PASSWORD_HTTP",
        ] {
            assert!(
                !err_http.contains(marker),
                "HTTP 400 error leaked {marker}: {err_http}"
            );
        }

        // 2) Transport error on closed local port -> transcribe_audio_async
        let closed_port = unused_loopback_port();

        let (tx2, rx2) = std::sync::mpsc::channel();
        let sender2: EventSender = std::sync::Arc::new(move |evt| {
            let _ = tx2.send(evt);
        });
        let cfg_trans = json!({
            "engine": "gemini-cloud",
            "baseUrl": format!("http://user:INERT_PASS_TRANS@127.0.0.1:{closed_port}"),
            "model": "gemini-2.5-flash",
            "apiStyle": "generateContent",
            "noCache": true,
            "timeout": 5
        });
        transcribe_audio_async_with_guard(
            data_dir.clone(),
            "req-redact-trans".to_string(),
            STANDARD.encode(b"dummy-audio-bytes"),
            "audio/webm".to_string(),
            cfg_trans.to_string(),
            Some(sender2),
            None,
        );
        let evt_trans = rx2
            .recv_timeout(std::time::Duration::from_secs(15))
            .expect("receive voice:result for transport error");
        assert_eq!(evt_trans.topic, "voice:result");
        let err_trans = evt_trans.payload["error"].as_str().unwrap_or("");
        assert!(
            !err_trans.is_empty(),
            "expected non-empty transport error message"
        );
        assert!(
            !err_trans.contains("INERT_PASS_TRANS"),
            "transport error leaked INERT_PASS_TRANS: {err_trans}"
        );

        // 3) Transport error on closed local port -> install_speech_part_async
        let closed_dl_port = unused_loopback_port();

        let (tx3, rx3) = std::sync::mpsc::channel();
        let sender3: EventSender = std::sync::Arc::new(move |evt| {
            let _ = tx3.send(evt);
        });
        let cfg_dl = json!({
            "whisper": {
                "model": "custom-url",
                "customUrl": format!(
                    "https://user:INERT_PASS_DL@127.0.0.1:{closed_dl_port}/model.bin?key=INERT_KEY_DL&KEY=INERT_UPPER_DL&api_key=INERT_APIKEY_DL&token=INERT_TOKEN_DL&secret=INERT_SECRET_DL&auth=INERT_AUTH_DL&password=INERT_PASSWORD_DL"
                ),
                "customSha256": "a".repeat(64)
            }
        });
        install_speech_part_async_with_guard(
            data_dir.clone(),
            "req-redact-dl".to_string(),
            "model".to_string(),
            cfg_dl.to_string(),
            Some(sender3),
            None,
        );
        let evt_dl = rx3
            .recv_timeout(std::time::Duration::from_secs(15))
            .expect("receive speech:install error event");
        assert_eq!(evt_dl.topic, "speech:install");
        assert_eq!(evt_dl.payload["state"], "error");
        let msg_dl = evt_dl.payload["message"].as_str().unwrap_or("");
        assert!(
            msg_dl.contains("ダウンロード失敗:"),
            "expected download failure prefix: {msg_dl}"
        );
        for marker in [
            "INERT_PASS_DL",
            "INERT_KEY_DL",
            "INERT_UPPER_DL",
            "INERT_APIKEY_DL",
            "INERT_TOKEN_DL",
            "INERT_SECRET_DL",
            "INERT_AUTH_DL",
            "INERT_PASSWORD_DL",
        ] {
            assert!(
                !msg_dl.contains(marker),
                "install_speech_part_async leaked {marker}: {msg_dl}"
            );
        }

        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[test]
    fn post_gemini_json_sends_header_conditionally_and_redacts_error_secrets() {
        fn spawn_gemini_mock(
            status_line: &'static str,
            resp_body: &'static str,
        ) -> (String, std::thread::JoinHandle<String>) {
            let (base_url, handle) = spawn_one_shot_json_server(status_line, resp_body);
            (
                format!("{base_url}/v1beta/models/gemini-2.5-flash:generateContent"),
                handle,
            )
        }

        let agent = crate::http_client::HttpClient::builder()
            .timeout_connect(std::time::Duration::from_secs(2))
            .timeout_read(std::time::Duration::from_secs(2))
            .timeout_write(std::time::Duration::from_secs(2))
            .build();
        let timeout = std::time::Duration::from_secs(2);
        let body = json!({"contents": []});

        // 1. With API key: sent in x-goog-api-key header, absent from request target.
        let (url, handle) = spawn_gemini_mock("200 OK", r#"{"ok":true}"#);
        let val = post_gemini_json(&agent, &url, Some("AIzaHeaderSecret"), &body, timeout)
            .expect("200 ok with key");
        assert_eq!(val["ok"], true);
        let raw_req = handle.join().expect("server thread");
        let lower_req = raw_req.to_ascii_lowercase();
        assert!(
            lower_req.contains("x-goog-api-key: aizaheadersecret"),
            "missing x-goog-api-key header: {raw_req}"
        );
        assert!(
            !raw_req.contains("?key="),
            "unexpected query key in request: {raw_req}"
        );

        // 2. Without API key (custom local proxy): x-goog-api-key header omitted.
        let (url, handle) = spawn_gemini_mock("200 OK", r#"{"ok":true}"#);
        let val = post_gemini_json(&agent, &url, None, &body, timeout).expect("200 ok without key");
        assert_eq!(val["ok"], true);
        let raw_req = handle.join().expect("server thread");
        assert!(
            !raw_req.to_ascii_lowercase().contains("x-goog-api-key:"),
            "unexpected x-goog-api-key header when key is empty: {raw_req}"
        );

        // 3. Error response echoing query secrets is redacted.
        let (url, handle) = spawn_gemini_mock(
            "400 Bad Request",
            r#"{"error":"bad url https://proxy.test?key=LeakOne&foo=1&key=LeakTwo"}"#,
        );
        let err = post_gemini_json(&agent, &url, Some("AIzaHeaderSecret"), &body, timeout)
            .expect_err("expected 400 error");
        let _ = handle.join();
        assert!(!err.contains("LeakOne"), "leaked secret 1: {err}");
        assert!(!err.contains("LeakTwo"), "leaked secret 2: {err}");
        assert!(
            err.contains("?key=[REDACTED]&foo=1&key=[REDACTED]"),
            "got: {err}"
        );
    }

    #[test]
    fn shared_agent_reuses_keep_alive_connections_for_sequential_and_parallel_chunks() {
        use std::sync::atomic::Ordering;

        // 1. Sequential post_gemini_json calls reuse 1 keep-alive connection.
        let (base_url, accepted, requests, done, handle) =
            crate::test_http::spawn_keep_alive_json_server(
                r#"{"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}"#,
                std::time::Duration::ZERO,
            );
        let url = format!("{base_url}/v1beta/models/gemini-2.5-flash:generateContent");
        let body = json!({"contents": []});
        let agent = crate::llm::shared_http_agent();
        let timeout = std::time::Duration::from_secs(5);
        for _ in 0..5 {
            let val = post_gemini_json(agent, &url, Some("test-key"), &body, timeout)
                .expect("sequential post_gemini_json");
            assert_eq!(
                val.pointer("/candidates/0/content/parts/0/text")
                    .and_then(|v| v.as_str()),
                Some("ok")
            );
        }
        done.store(true, Ordering::Release);
        handle.join().expect("sequential server thread");
        assert_eq!(requests.load(Ordering::SeqCst), 5);
        assert_eq!(
            accepted.load(Ordering::SeqCst),
            1,
            "sequential cloud speech requests should accept 1 TCP connection"
        );

        // 2. Parallel 8-chunk upload with 4 workers reuses pooled connections (<= 4 sockets).
        let (base_url, accepted, requests, done, handle) =
            crate::test_http::spawn_keep_alive_json_server(
                r#"{"candidates":[{"content":{"parts":[{"text":"chunk"}]}}]}"#,
                std::time::Duration::from_millis(20),
            );
        let cfg = json!({
            "baseUrl": base_url,
            "model": "gemini-2.5-flash",
            "apiKey": "test-key",
            "timeout": 5
        });
        let tmp_dir = std::env::temp_dir();
        let chunks: Vec<Vec<u8>> = (0..8).map(|i| vec![i as u8; 64]).collect();
        let merged = transcribe_cloud_chunks_parallel(chunks, |chunk| {
            let b64 = STANDARD.encode(chunk);
            transcribe_cloud_single(&tmp_dir, &b64, "audio/wav", &cfg)
        })
        .into_result()
        .expect("parallel cloud chunks should succeed");

        done.store(true, Ordering::Release);
        handle.join().expect("parallel server thread");

        assert_eq!(merged.lines().count(), 8);
        assert_eq!(requests.load(Ordering::SeqCst), 8);
        let accepted_count = accepted.load(Ordering::SeqCst);
        assert!(
            accepted_count <= CLOUD_CHUNK_MAX_CONCURRENCY,
            "expected <= {} accepted connections for 8 parallel chunks, got {accepted_count}",
            CLOUD_CHUNK_MAX_CONCURRENCY
        );
    }

    #[test]
    fn post_gemini_json_enforces_short_per_request_timeout() {
        use std::sync::atomic::Ordering;

        let (base_url, _accepted, _requests, done, handle) =
            crate::test_http::spawn_keep_alive_json_server(
                r#"{"candidates":[{"content":{"parts":[{"text":"late"}]}}]}"#,
                std::time::Duration::from_millis(700),
            );
        let url = format!("{base_url}/v1beta/models/gemini-2.5-flash:generateContent");
        let body = json!({"contents": []});
        let agent = crate::llm::shared_http_agent();

        let started = std::time::Instant::now();
        let err = post_gemini_json(
            agent,
            &url,
            None,
            &body,
            std::time::Duration::from_millis(120),
        )
        .expect_err("short per-request timeout should fail");
        let elapsed = started.elapsed();

        done.store(true, Ordering::Release);
        handle.join().expect("timeout server thread");

        let lower = err.to_ascii_lowercase();
        assert!(
            err.contains("Gemini接続エラー")
                && (lower.contains("timed out")
                    || lower.contains("timeout")
                    || lower.contains("deadline")
                    || lower.contains("10060")),
            "expected Gemini transport timeout error, got: {err}"
        );
        assert!(
            elapsed < std::time::Duration::from_secs(5),
            "per-request timeout + single retry took too long: {elapsed:?}"
        );
    }

    #[test]
    fn voice_cache_operations_confine_paths_to_voice_cache_dir() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let work_dir = std::env::temp_dir().join(format!("syki-speech-confine-{nanos}"));
        let data_dir = work_dir.join("data");
        let cache_dir = voice_cache_dir(&data_dir);
        let meetings_dir = cache_dir.join("meetings");
        std::fs::create_dir_all(&meetings_dir).unwrap();

        // Outside files must be rejected without deletion or `.kept` sidecar creation.
        let outside_discard = work_dir.join("outside-discard-canary.txt");
        std::fs::write(&outside_discard, b"inert-discard-canary").unwrap();
        assert!(discard_voice_cache(&data_dir, &outside_discard).is_err());
        assert!(outside_discard.exists());

        let outside_keep = work_dir.join("outside-keep-canary.txt");
        std::fs::write(&outside_keep, b"inert-keep-canary").unwrap();
        assert!(keep_voice_cache(&data_dir, &outside_keep).is_err());
        assert!(!outside_keep.with_extension("kept").exists());

        assert!(transcribe_cached_file_with_config(
            &data_dir,
            &outside_keep,
            r#"{"engine":"whisper-local"}"#,
            false,
        )
        .is_err());

        // Missing files outside voice-cache and traversal paths must also be rejected.
        let missing_outside = work_dir.join("does-not-exist.wav");
        assert!(discard_voice_cache(&data_dir, &missing_outside).is_err());
        let traversal = cache_dir.join("..").join("outside-discard-canary.txt");
        assert!(discard_voice_cache(&data_dir, &traversal).is_err());
        assert!(keep_voice_cache(&data_dir, &traversal).is_err());

        // Valid files in voice-cache and voice-cache/meetings must succeed.
        let in_cache = cache_dir.join("voice-20260101-120000.wav");
        std::fs::write(&in_cache, encode_wav_pcm16(&[1, 2, 3, 4], 16_000, 1)).unwrap();
        keep_voice_cache(&data_dir, &in_cache).unwrap();
        assert!(in_cache.with_extension("kept").is_file());
        discard_voice_cache(&data_dir, &in_cache).unwrap();
        assert!(!in_cache.exists());
        assert!(!in_cache.with_extension("kept").exists());

        // Calling discard_voice_cache on an already-missing valid in-cache file succeeds safely.
        discard_voice_cache(&data_dir, &in_cache).unwrap();

        let meeting_file = meetings_dir.join("meeting-20260101-120000.wav");
        std::fs::write(&meeting_file, encode_wav_pcm16(&[1, 2, 3, 4], 16_000, 1)).unwrap();
        keep_voice_cache(&data_dir, &meeting_file).unwrap();
        assert!(meeting_file.with_extension("kept").is_file());
        // Transcribe passes confinement check and fails only because local engine is not installed.
        let transcribe_err = transcribe_cached_file_with_config(
            &data_dir,
            &meeting_file,
            r#"{"engine":"whisper-local"}"#,
            false,
        )
        .unwrap_err();
        assert_eq!(transcribe_err, "local speech engine/model not installed");
        discard_voice_cache(&data_dir, &meeting_file).unwrap();
        assert!(!meeting_file.exists());

        let _ = std::fs::remove_dir_all(work_dir);
    }

    #[test]
    fn normalize_api_host_handles_urls_and_rejects_unparseable_inputs() {
        assert_eq!(
            normalize_api_host("https://generativelanguage.googleapis.com"),
            Some("generativelanguage.googleapis.com".to_string())
        );
        assert_eq!(
            normalize_api_host("HTTPS://GENERATIVELANGUAGE.GOOGLEAPIS.COM:443/v1beta/openai/"),
            Some("generativelanguage.googleapis.com".to_string())
        );
        assert_eq!(
            normalize_api_host("https://user:p@ss@generativelanguage.googleapis.com:443/v1beta"),
            Some("generativelanguage.googleapis.com".to_string())
        );
        assert_eq!(
            normalize_api_host("https://generativelanguage.googleapis.com@evil.example/v1beta"),
            Some("evil.example".to_string())
        );
        assert_eq!(
            normalize_api_host("https://evil.example/generativelanguage.googleapis.com"),
            Some("evil.example".to_string())
        );
        assert_eq!(
            normalize_api_host("http://LOCALHOST:80/v1"),
            Some("localhost".to_string())
        );
        assert_eq!(
            normalize_api_host("http://127.0.0.1:8080/v1/"),
            Some("127.0.0.1:8080".to_string())
        );
        assert_eq!(
            normalize_api_host("http://[::1]:8080/v1"),
            Some("[::1]:8080".to_string())
        );
        assert_eq!(
            normalize_api_host("https://speech.example.com:8443/v1beta"),
            Some("speech.example.com:8443".to_string())
        );

        // Unparseable or empty URLs must not match anything.
        for bad in [
            "",
            "   ",
            "https://",
            "https:///v1beta",
            "://generativelanguage.googleapis.com",
            "1http://generativelanguage.googleapis.com",
            "http://bad host/v1",
            "http://example.com:notaport/v1",
            "http://example.com:0/v1",
            "http://evil\\@generativelanguage.googleapis.com",
            "http://[::1/v1",
            "mailto:user@example.com",
        ] {
            assert_eq!(normalize_api_host(bad), None, "expected None for {bad:?}");
        }

        assert!(is_google_gemini_host(
            "https://GENERATIVELANGUAGE.GOOGLEAPIS.COM:443/v1beta"
        ));
        assert!(!is_google_gemini_host(
            "https://evil.example/generativelanguage.googleapis.com"
        ));
        assert!(!is_google_gemini_host(
            "https://generativelanguage.googleapis.com@evil.example"
        ));
        assert!(!is_google_gemini_host(
            "https://generativelanguage.googleapis.com.evil.example"
        ));
    }

    #[test]
    fn read_fallback_gemini_key_restricts_borrowing_to_matching_hosts() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let data_dir = std::env::temp_dir().join(format!("syki-speech-fallback-host-{nanos}"));
        std::fs::create_dir_all(&data_dir).unwrap();

        // 1. Custom voice.baseUrl with empty voice.apiKey must never borrow keys from other hosts or GEMINI_API_KEY.
        let cfg = json!({
            "voice": { "baseUrl": "https://custom-speech.example/v1beta", "apiKey": "" },
            "vision": { "baseUrl": "", "apiKey": "vision-gemini-key" },
            "text": { "baseUrl": "https://api.openai.com/v1", "apiKey": "openai-key" },
            "llm": { "baseUrl": "https://openrouter.ai/api/v1", "apiKey": "openrouter-key" }
        });
        std::fs::write(data_dir.join("config.json"), cfg.to_string()).unwrap();

        assert_eq!(
            read_fallback_gemini_key_with_env(
                &data_dir,
                "https://custom-speech.example/v1beta",
                Some("env-gemini-key")
            ),
            ""
        );
        // Spoofed userinfo or path containing googleapis.com must not borrow Gemini keys.
        assert_eq!(
            read_fallback_gemini_key_with_env(
                &data_dir,
                "https://generativelanguage.googleapis.com@evil.example/v1beta",
                Some("env-gemini-key")
            ),
            ""
        );
        assert_eq!(
            read_fallback_gemini_key_with_env(
                &data_dir,
                "https://evil.example/generativelanguage.googleapis.com",
                Some("env-gemini-key")
            ),
            ""
        );
        // Unparseable target_base must never borrow any key.
        assert_eq!(
            read_fallback_gemini_key_with_env(&data_dir, "://invalid", Some("env-gemini-key")),
            ""
        );

        // 2. Default Gemini target (empty or canonical/uppercase/:443) still borrows vision.apiKey with empty baseUrl.
        assert_eq!(
            read_fallback_gemini_key_with_env(&data_dir, "", Some("env-gemini-key")),
            "vision-gemini-key"
        );
        assert_eq!(
            read_fallback_gemini_key_with_env(
                &data_dir,
                "https://GENERATIVELANGUAGE.GOOGLEAPIS.COM:443/v1beta/",
                Some("env-gemini-key")
            ),
            "vision-gemini-key"
        );

        // 3. Matching custom host on text/llm borrows that slot's key.
        assert_eq!(
            read_fallback_gemini_key_with_env(
                &data_dir,
                "https://API.OPENAI.COM:443/v1beta",
                Some("env-gemini-key")
            ),
            "openai-key"
        );
        assert_eq!(
            read_fallback_gemini_key_with_env(
                &data_dir,
                "https://openrouter.ai/api/v1",
                Some("env-gemini-key")
            ),
            "openrouter-key"
        );

        // 4. text/llm slots with empty baseUrl (default local Ollama) must NOT default to Google Gemini.
        let cfg_empty_text_llm = json!({
            "voice": { "baseUrl": "", "apiKey": "" },
            "vision": { "baseUrl": "", "apiKey": "" },
            "text": { "baseUrl": "", "apiKey": "ollama-local-key" },
            "llm": { "apiKey": "legacy-local-key" }
        });
        std::fs::write(data_dir.join("config.json"), cfg_empty_text_llm.to_string()).unwrap();
        assert_eq!(
            read_fallback_gemini_key_with_env(
                &data_dir,
                "https://generativelanguage.googleapis.com",
                None
            ),
            ""
        );
        // GEMINI_API_KEY is still borrowed for Google Gemini when no matching config slot has a key.
        assert_eq!(
            read_fallback_gemini_key_with_env(
                &data_dir,
                "https://generativelanguage.googleapis.com",
                Some("env-gemini-key")
            ),
            "env-gemini-key"
        );

        // 5. Explicit Google Gemini baseUrl on text/llm (including /v1beta/openai) matches Google Gemini target.
        let cfg_text_gemini = json!({
            "text": {
                "baseUrl": "https://generativelanguage.googleapis.com/v1beta/openai",
                "apiKey": "text-gemini-key"
            }
        });
        std::fs::write(data_dir.join("config.json"), cfg_text_gemini.to_string()).unwrap();
        assert_eq!(
            read_fallback_gemini_key_with_env(
                &data_dir,
                "https://generativelanguage.googleapis.com",
                Some("env-gemini-key")
            ),
            "text-gemini-key"
        );

        let _ = std::fs::remove_dir_all(data_dir);
    }

    #[test]
    fn transcribe_cloud_single_omits_foreign_keys_on_generate_content_and_interactions() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let data_dir = std::env::temp_dir().join(format!("syki-speech-no-leak-{nanos}"));
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::write(
            data_dir.join("config.json"),
            json!({
                "vision": { "baseUrl": "", "apiKey": "AIzaForeignVisionSecret" },
                "text": { "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-foreign-text" }
            })
            .to_string(),
        )
        .unwrap();

        let audio_b64 = STANDARD.encode(b"dummy-audio");

        // 1. generateContent path to custom local host must omit x-goog-api-key.
        let server = MockHttpServer::one_shot(MockHttpResponse::json(
            "200 OK",
            r#"{"candidates":[{"content":{"parts":[{"text":"hello"}]}}]}"#,
        ));
        let cfg = json!({
            "baseUrl": server.base_url(),
            "model": "gemini-2.5-flash",
            "apiKey": "",
            "timeout": 5
        });
        let out = transcribe_cloud_single(&data_dir, &audio_b64, "audio/wav", &cfg)
            .expect("generateContent without key should succeed on custom host");
        assert_eq!(out, "hello");
        let captured = server.finish();
        assert_eq!(captured.len(), 1);
        assert!(
            captured[0].header("x-goog-api-key").is_none(),
            "foreign key leaked on generateContent: {}",
            captured[0].raw()
        );

        // 2. interactions path to custom local host must also omit x-goog-api-key when empty.
        let server = MockHttpServer::one_shot(MockHttpResponse::json(
            "200 OK",
            r#"{"status":"completed","output_text":"world"}"#,
        ));
        let cfg = json!({
            "baseUrl": server.base_url(),
            "model": "gemini-3.5-transcribe",
            "apiStyle": "interactions",
            "apiKey": "",
            "timeout": 5
        });
        let out = transcribe_cloud_single(&data_dir, &audio_b64, "audio/wav", &cfg)
            .expect("interactions without key should succeed on custom host");
        assert_eq!(out, "world");
        let captured = server.finish();
        assert_eq!(captured.len(), 1);
        assert!(
            captured[0].header("x-goog-api-key").is_none(),
            "foreign key leaked on interactions: {}",
            captured[0].raw()
        );

        // 3. Matching-host slot in config.json IS borrowed and sent via x-goog-api-key.
        let server = MockHttpServer::one_shot(MockHttpResponse::json(
            "200 OK",
            r#"{"status":"completed","output_text":"matched"}"#,
        ));
        std::fs::write(
            data_dir.join("config.json"),
            json!({
                "vision": { "baseUrl": server.base_url(), "apiKey": "same-host-secret" }
            })
            .to_string(),
        )
        .unwrap();
        let cfg = json!({
            "baseUrl": server.base_url(),
            "model": "gemini-3.5-transcribe",
            "apiStyle": "interactions",
            "apiKey": "",
            "timeout": 5
        });
        let out = transcribe_cloud_single(&data_dir, &audio_b64, "audio/wav", &cfg)
            .expect("interactions with matching-host fallback key should succeed");
        assert_eq!(out, "matched");
        let captured = server.finish();
        assert_eq!(captured.len(), 1);
        assert_eq!(
            captured[0].header("x-goog-api-key"),
            Some("same-host-secret"),
            "expected matching-host key header: {}",
            captured[0].raw()
        );

        let _ = std::fs::remove_dir_all(data_dir);
    }

    #[test]
    fn get_speech_status_validates_custom_model_path_before_filesystem_io() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let work_dir = std::env::temp_dir().join(format!("syki-speech-status-path-{nanos}"));
        let data_dir = work_dir.join("data");
        std::fs::create_dir_all(&data_dir).unwrap();

        let invalid_paths = [
            "",
            "   ",
            r"\\127.0.0.1\share\model.gguf",
            "//127.0.0.1/share/model.gguf",
            r"\\.\pipe\x",
            r"\\?\C:\model.gguf",
            r"\??\C:\x",
            "C:\\m.gguf\0bad",
            r"C:\m.gguf:stream",
        ];

        for bad in invalid_paths {
            let cfg = json!({
                "whisper": {
                    "model": "custom-path",
                    "modelPath": bad,
                }
            });
            let status = get_speech_status(&data_dir, &cfg.to_string());
            assert_eq!(
                status.pointer("/local/modelInstalled"),
                Some(&json!(false)),
                "expected modelInstalled=false for invalid custom model path {bad:?}"
            );
            assert_eq!(
                status["available"],
                json!(false),
                "expected available=false for invalid custom model path {bad:?}"
            );
        }

        // Standard local drive file continues to report modelInstalled=true.
        let local_model = work_dir.join("custom-model.gguf");
        std::fs::write(&local_model, [0u8; 2048]).unwrap();
        let valid_cfg = json!({
            "whisper": {
                "model": "custom-path",
                "modelPath": local_model.to_string_lossy(),
            }
        });
        let valid_status = get_speech_status(&data_dir, &valid_cfg.to_string());
        assert_eq!(
            valid_status.pointer("/local/modelInstalled"),
            Some(&json!(true)),
            "expected modelInstalled=true for existing local model file"
        );

        let _ = std::fs::remove_dir_all(work_dir);
    }

    #[test]
    fn transcribe_local_with_config_rejects_unsafe_custom_model_paths() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let work_dir = std::env::temp_dir().join(format!("syki-speech-transcribe-path-{nanos}"));
        let data_dir = work_dir.join("data");
        let sdir = speech_dir(&data_dir);
        std::fs::create_dir_all(&sdir).unwrap();
        let audio_path = work_dir.join("clip.wav");
        std::fs::write(&audio_path, encode_wav_pcm16(&[1, 2, 3, 4], 16_000, 1)).unwrap();

        let invalid_paths = [
            "",
            "   ",
            r"\\127.0.0.1\share\model.gguf",
            "//127.0.0.1/share/model.gguf",
            r"\\.\pipe\x",
            r"\\?\C:\model.gguf",
            r"\??\C:\x",
            "C:\\m.gguf\0bad",
            r"C:\m.gguf:stream",
        ];

        // Even when no local engine is installed, validation must fail before engine.is_file().
        for bad in invalid_paths {
            let cfg = json!({
                "whisper": {
                    "model": "custom-path",
                    "modelPath": bad,
                }
            });
            let err = transcribe_local_with_config(&data_dir, &audio_path, &cfg)
                .expect_err("expected validation error for unsafe custom model path");
            assert_ne!(
                err, "local speech engine/model not installed",
                "expected validate_local_path error before engine check for {bad:?}, got: {err}"
            );
        }

        // Valid local path passes validation and reaches the engine/model installed check.
        let valid_missing = work_dir.join("missing-local-model.gguf");
        let valid_cfg = json!({
            "whisper": {
                "model": "custom-path",
                "modelPath": valid_missing.to_string_lossy(),
            }
        });
        let err = transcribe_local_with_config(&data_dir, &audio_path, &valid_cfg)
            .expect_err("expected missing engine/model error for valid local path");
        assert_eq!(err, "local speech engine/model not installed");

        let _ = std::fs::remove_dir_all(work_dir);
    }

    #[test]
    fn get_speech_status_emits_structured_reason_codes() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let work_dir = std::env::temp_dir().join(format!("syki-speech-reason-codes-{nanos}"));
        let data_dir = work_dir.join("data");
        let sdir = speech_dir(&data_dir);
        std::fs::create_dir_all(&sdir).unwrap();

        // 1. Missing model -> model_missing
        let default_cfg = json!({ "whisper": { "model": "haas-ja-v1.0-q8_0" } });
        let missing_model = get_speech_status(&data_dir, &default_cfg.to_string());
        assert_eq!(
            missing_model.pointer("/local/reasonCode"),
            Some(&json!("model_missing"))
        );

        // 2. Model installed without runtime -> runtime_missing
        let model_path = sdir.join("Haas-616M-ja-v1.0-Q8_0.gguf");
        std::fs::write(&model_path, [1u8; 16]).unwrap();
        let missing_rt = get_speech_status(&data_dir, &default_cfg.to_string());
        assert_eq!(
            missing_rt.pointer("/local/reasonCode"),
            Some(&json!("runtime_missing"))
        );
        assert_eq!(
            missing_rt.pointer("/local/modelInstalled"),
            Some(&json!(true))
        );
        assert_eq!(
            missing_rt.pointer("/local/runtimeInstalled"),
            Some(&json!(false))
        );

        // 3. Legacy flat runtime without isolated folder/version record -> runtime_outdated
        let legacy_rt_path = sdir.join("speech.exe");
        std::fs::write(&legacy_rt_path, [1u8; 16]).unwrap();
        let outdated = get_speech_status(&data_dir, &default_cfg.to_string());
        assert_eq!(outdated.pointer("/local/ready"), Some(&json!(false)));
        assert_eq!(
            outdated.pointer("/local/reasonCode"),
            Some(&json!("runtime_outdated"))
        );
        assert_eq!(
            outdated.pointer("/local/runtimeUpdateRequired"),
            Some(&json!(true))
        );
        assert_eq!(
            outdated.pointer("/runtime/status/updateRequired"),
            Some(&json!(true))
        );

        // 3b. Valid isolated runtime with all expected files + version record -> ready
        let speech_rt = catalog_runtime_speech();
        let rt_dir = part_extract_dir(&sdir, &speech_rt);
        std::fs::create_dir_all(&rt_dir).unwrap();
        std::fs::write(rt_dir.join("speech.exe"), [1u8; 16]).unwrap();
        std::fs::write(rt_dir.join("speech.dll"), [1u8; 16]).unwrap();
        std::fs::write(rt_dir.join("ggml.dll"), [1u8; 16]).unwrap();
        write_runtime_version_record(&rt_dir, &speech_rt).unwrap();
        let ready = get_speech_status(&data_dir, &default_cfg.to_string());
        assert_eq!(ready.pointer("/local/ready"), Some(&json!(true)));
        assert_eq!(ready.pointer("/local/reasonCode"), Some(&json!("")));
        assert_eq!(
            ready.pointer("/runtime/status/installed"),
            Some(&json!(true))
        );
        assert_eq!(
            ready.pointer("/runtime/status/updateRequired"),
            Some(&json!(false))
        );

        // 4. Custom URL validation error codes
        let url_cases = [
            ("http://example.com/model.bin", "custom_url_https_only"),
            ("https://example.com", "custom_url_missing_filename"),
            ("https://bad host/model.bin", "custom_url_invalid_host"),
            ("https://example.com/../model.bin", "custom_url_unsafe_path"),
            (
                "https://example.com/model.tar.bz2",
                "custom_url_unsupported_archive",
            ),
        ];
        for (url, expected_code) in url_cases {
            let cfg = json!({
                "whisper": {
                    "model": "custom-url",
                    "customUrl": url,
                    "customSha256": ""
                }
            });
            let st = get_speech_status(&data_dir, &cfg.to_string());
            assert_eq!(
                st.pointer("/local/reasonCode"),
                Some(&json!(expected_code)),
                "unexpected reasonCode for url {url}"
            );
        }

        // 5. Valid custom URL with missing/invalid SHA-256 -> custom_sha256_invalid
        let sha_cfg = json!({
            "whisper": {
                "model": "custom-url",
                "customUrl": "https://example.com/custom.bin",
                "customSha256": "not-a-sha"
            }
        });
        let sha_st = get_speech_status(&data_dir, &sha_cfg.to_string());
        assert_eq!(
            sha_st.pointer("/local/reasonCode"),
            Some(&json!("custom_sha256_invalid"))
        );

        let _ = std::fs::remove_dir_all(work_dir);
    }

    #[test]
    fn resolve_subprocess_timeout_respects_config_and_caps() {
        assert_eq!(
            resolve_subprocess_timeout(&json!({}), DEFAULT_LOCAL_STT_TIMEOUT_SECS),
            Duration::from_secs(300)
        );
        assert_eq!(
            resolve_subprocess_timeout(&json!({ "timeout": 0 }), DEFAULT_FFMPEG_TIMEOUT_SECS),
            Duration::from_secs(30)
        );
        assert_eq!(
            resolve_subprocess_timeout(&json!({ "timeout": 12 }), DEFAULT_FFMPEG_TIMEOUT_SECS),
            Duration::from_secs(12)
        );
        assert_eq!(
            resolve_subprocess_timeout(&json!({ "timeout": 120 }), DEFAULT_FFMPEG_TIMEOUT_SECS),
            Duration::from_secs(30)
        );
        assert_eq!(
            resolve_subprocess_timeout(&json!({ "timeout": 900 }), DEFAULT_LOCAL_STT_TIMEOUT_SECS),
            Duration::from_secs(300)
        );
    }

    #[test]
    fn should_cloud_fallback_respects_flag_and_no_speech_errors() {
        let on = json!({ "whisper": { "cloudFallback": true } });
        let off = json!({ "whisper": { "cloudFallback": false } });
        assert!(should_cloud_fallback(
            &on,
            "local speech engine/model not installed"
        ));
        assert!(!should_cloud_fallback(
            &off,
            "local speech engine/model not installed"
        ));
        assert!(!should_cloud_fallback(&on, "話し声が検出されませんでした"));
        assert!(!should_cloud_fallback(&on, "文字起こし結果が空でした"));
    }

    struct CloudFallbackFixture {
        data_dir: PathBuf,
        cfg_json: String,
        audio_b64: String,
        sender: EventSender,
        rx: std::sync::mpsc::Receiver<RpcEvent>,
        server_handle: Option<std::thread::JoinHandle<String>>,
    }

    impl CloudFallbackFixture {
        fn new(dir_prefix: &str, transcript: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let data_dir = std::env::temp_dir().join(format!("{dir_prefix}-{nanos}"));
            std::fs::create_dir_all(&data_dir).unwrap();

            let resp_body =
                json!({"candidates":[{"content":{"parts":[{"text": transcript}]}}]}).to_string();
            let (base_url, server_handle) = spawn_one_shot_json_server("200 OK", resp_body);

            let (tx, rx) = std::sync::mpsc::channel();
            let sender: EventSender = std::sync::Arc::new(move |evt| {
                let _ = tx.send(evt);
            });
            let cfg_json = json!({
                "engine": "whisper-local",
                "baseUrl": base_url,
                "model": "gemini-2.5-flash",
                "apiStyle": "generateContent",
                "apiKey": "test-key",
                "timeout": 5,
                "whisper": {
                    "model": "haas-ja-v1.0-q8_0",
                    "cloudFallback": true
                }
            })
            .to_string();
            let audio_b64 = STANDARD.encode(encode_wav_pcm16(&[1, 2, 3, 4], 16_000, 1));

            Self {
                data_dir,
                cfg_json,
                audio_b64,
                sender,
                rx,
                server_handle: Some(server_handle),
            }
        }

        fn join_server(&mut self) {
            if let Some(handle) = self.server_handle.take() {
                handle.join().expect("mock server thread");
            }
        }
    }

    impl Drop for CloudFallbackFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.data_dir);
        }
    }

    #[test]
    fn transcribe_audio_async_falls_back_to_cloud_when_local_missing_and_enabled() {
        let mut fx = CloudFallbackFixture::new("syki-speech-fallback-ok", "fallback transcript");
        transcribe_audio_async_with_guard(
            fx.data_dir.clone(),
            "req-local-fallback-ok".to_string(),
            fx.audio_b64.clone(),
            "audio/wav".to_string(),
            fx.cfg_json.clone(),
            Some(fx.sender.clone()),
            None,
        );

        let evt = fx
            .rx
            .recv_timeout(Duration::from_secs(10))
            .expect("receive voice:result");
        fx.join_server();
        assert_eq!(evt.topic, "voice:result");
        assert_eq!(evt.payload["text"], json!("fallback transcript"));
        assert_eq!(evt.payload["error"], json!(""));
        assert_eq!(evt.payload["cachePath"], json!(""));
        assert!(
            list_voice_caches(&fx.data_dir).is_empty(),
            "cache file should be removed after successful cloud fallback"
        );
    }

    #[test]
    fn transcribe_audio_async_local_no_cache_and_no_fallback_policies() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let data_dir = std::env::temp_dir().join(format!("syki-speech-nocache-{nanos}"));
        std::fs::create_dir_all(&data_dir).unwrap();

        let guard = MockHttpServer::zero_hit_guard();

        let audio_b64 = STANDARD.encode(encode_wav_pcm16(&[1, 2, 3, 4], 16_000, 1));

        // 1) noCache: true with cloudFallback: false leaves zero files in voice-cache and empty cachePath.
        let (tx1, rx1) = std::sync::mpsc::channel();
        let sender1: EventSender = std::sync::Arc::new(move |evt| {
            let _ = tx1.send(evt);
        });
        let cfg_no_cache = json!({
            "engine": "whisper-local",
            "noCache": true,
            "baseUrl": guard.base_url(),
            "model": "gemini-2.5-flash",
            "apiKey": "test-key",
            "timeout": 5,
            "whisper": {
                "model": "haas-ja-v1.0-q8_0",
                "cloudFallback": false
            }
        });
        transcribe_audio_async_with_guard(
            data_dir.clone(),
            "req-local-nocache".to_string(),
            audio_b64.clone(),
            "audio/wav".to_string(),
            cfg_no_cache.to_string(),
            Some(sender1),
            None,
        );
        let evt1 = rx1
            .recv_timeout(Duration::from_secs(10))
            .expect("receive noCache voice:result");
        assert_eq!(evt1.topic, "voice:result");
        assert_eq!(evt1.payload["text"], json!(""));
        assert_eq!(
            evt1.payload["error"],
            json!("local speech engine/model not installed")
        );
        assert_eq!(evt1.payload["cachePath"], json!(""));
        assert!(
            !voice_cache_dir(&data_dir).exists(),
            "noCache: true must not create files in voice-cache"
        );
        assert_eq!(
            guard.hit_count(),
            0,
            "cloudFallback: false must not contact cloud endpoint"
        );

        // 2) noCache: false with cloudFallback: false preserves rescue cache file.
        let (tx2, rx2) = std::sync::mpsc::channel();
        let sender2: EventSender = std::sync::Arc::new(move |evt| {
            let _ = tx2.send(evt);
        });
        let cfg_rescue = json!({
            "engine": "whisper-local",
            "noCache": false,
            "baseUrl": guard.base_url(),
            "model": "gemini-2.5-flash",
            "apiKey": "test-key",
            "timeout": 5,
            "whisper": {
                "model": "haas-ja-v1.0-q8_0",
                "cloudFallback": false
            }
        });
        transcribe_audio_async_with_guard(
            data_dir.clone(),
            "req-local-rescue".to_string(),
            audio_b64,
            "audio/wav".to_string(),
            cfg_rescue.to_string(),
            Some(sender2),
            None,
        );
        let evt2 = rx2
            .recv_timeout(Duration::from_secs(10))
            .expect("receive rescue voice:result");
        assert_eq!(evt2.topic, "voice:result");
        assert_eq!(
            evt2.payload["error"],
            json!("local speech engine/model not installed")
        );
        let cache_path = evt2.payload["cachePath"].as_str().unwrap_or("");
        assert!(!cache_path.is_empty(), "expected rescue cachePath");
        assert!(
            Path::new(cache_path).is_file(),
            "expected rescue cache file to remain on disk"
        );
        assert_eq!(
            guard.hit_count(),
            0,
            "cloudFallback: false must not contact cloud endpoint"
        );

        drop(guard);
        let _ = std::fs::remove_dir_all(data_dir);
    }

    #[test]
    fn transcribe_dropped_audio_async_falls_back_to_cloud_when_enabled() {
        let mut fx = CloudFallbackFixture::new("syki-speech-dropped-fb", "dropped fallback");
        transcribe_dropped_audio_async(
            fx.data_dir.clone(),
            "req-dropped-fb".to_string(),
            "note.wav".to_string(),
            fx.audio_b64.clone(),
            "audio/wav".to_string(),
            fx.cfg_json.clone(),
            Some(fx.sender.clone()),
            None,
        );

        let evt = fx
            .rx
            .recv_timeout(Duration::from_secs(10))
            .expect("receive media:dropped");
        fx.join_server();
        assert_eq!(evt.topic, "media:dropped");
        assert_eq!(evt.payload["text"], json!("dropped fallback"));
        assert_eq!(evt.payload["error"], json!(""));
        assert!(
            !voice_cache_dir(&fx.data_dir).exists(),
            "dropped audio must not leave files in voice-cache"
        );
    }

    #[test]
    fn bounded_subprocess_timeout_cleans_up_tmp_wav_and_releases_local_stt_lock() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let work_dir = std::env::temp_dir().join(format!("syki-speech-timeout-{nanos}"));
        std::fs::create_dir_all(&work_dir).unwrap();

        // 1) Hanging ffmpeg script writes a partial .tmp16k.wav then stalls; timeout cleans it up.
        let audio_path = work_dir.join("clip.webm");
        std::fs::write(&audio_path, b"not-a-wav-file").unwrap();
        let expected_tmp = audio_path.with_extension("tmp16k.wav");
        let fake_ffmpeg = work_dir.join("fake-ffmpeg.cmd");
        let script = format!(
            "@echo off\r\necho partial > \"{}\"\r\nping -n 30 127.0.0.1 >nul 2>&1\r\n",
            expected_tmp.to_string_lossy()
        );
        std::fs::write(&fake_ffmpeg, script).unwrap();

        let started = Instant::now();
        let (resolved, guard) = ensure_wav_input_if_needed_with_bin(
            &audio_path,
            &fake_ffmpeg,
            Duration::from_millis(400),
        );
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "hanging ffmpeg must terminate promptly at timeout"
        );
        assert_eq!(resolved, audio_path);
        assert!(guard.is_none());
        assert!(
            !expected_tmp.exists(),
            "timed-out ffmpeg must clean up partial .tmp16k.wav"
        );

        // 2) Hanging local STT subprocess terminates at timeout and releases LOCAL_STT_LOCK.
        let mut hanging = Command::new("ping");
        hanging.args(["-n", "30", "127.0.0.1"]);
        let stt_started = Instant::now();
        let err = execute_local_stt_locked(&mut hanging, Duration::from_millis(200))
            .expect_err("hanging local STT must time out");
        assert!(
            stt_started.elapsed() < Duration::from_secs(5),
            "hanging local STT must terminate promptly at timeout"
        );
        assert!(
            err.contains("timed out"),
            "expected timeout error message, got: {err}"
        );

        // Immediate follow-up call acquires LOCAL_STT_LOCK and completes cleanly.
        let mut followup = Command::new("cmd");
        followup.args(["/C", "echo recovered"]);
        let out = execute_local_stt_locked(&mut followup, Duration::from_secs(5))
            .expect("follow-up local STT call must run immediately after timeout");
        assert!(out.status.success());
        assert!(String::from_utf8_lossy(&out.stdout).contains("recovered"));

        let _ = std::fs::remove_dir_all(work_dir);
    }

    #[test]
    fn transcribe_cloud_bytes_splits_large_compressed_audio_via_transcode_and_falls_back() {
        let compressed = vec![0x1A, 0x45, 0xDF, 0xA3];
        let mut big_webm = Vec::with_capacity(CLOUD_COMPRESSED_CHUNK_TRIGGER_BYTES + 128);
        big_webm.extend_from_slice(&compressed);
        big_webm.resize(CLOUD_COMPRESSED_CHUNK_TRIGGER_BYTES + 128, 0x42);

        let large_pcm = vec![100i16; (CLOUD_WAV_CHUNK_MAX_BYTES / 2) + 4000];
        let large_wav = encode_wav_pcm16(&large_pcm, 16_000, 1);

        let chunk_calls = std::sync::atomic::AtomicUsize::new(0);
        let out = transcribe_cloud_bytes_with(
            &big_webm,
            "audio/webm",
            |_, _| Some(large_wav.clone()),
            |bytes, mime| {
                assert_eq!(mime, "audio/wav");
                assert!(is_wav_bytes(bytes));
                let idx = chunk_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(format!("seg-{idx}"))
            },
        )
        .into_result()
        .expect("transcoded oversized webm must chunk and succeed");
        assert_eq!(
            chunk_calls.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "transcoded WAV > 8MB must be split into 2 chunks"
        );
        assert!(out.contains("seg-"));

        // Fallback when ffmpeg/transcode is unavailable
        let fallback_calls = std::sync::atomic::AtomicUsize::new(0);
        let fallback_out = transcribe_cloud_bytes_with(
            &big_webm,
            "audio/webm",
            |_, _| None,
            |bytes, mime| {
                fallback_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                assert_eq!(mime, "audio/webm");
                assert_eq!(bytes.len(), big_webm.len());
                Ok("single-shot".to_string())
            },
        )
        .into_result()
        .expect("fallback without transcoder must still send single shot");
        assert_eq!(fallback_out, "single-shot");
        assert_eq!(fallback_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[test]
    fn extract_generate_content_text_skips_thoughts_and_joins_multiple_parts() {
        let resp = json!({
            "candidates": [{
                "content": {
                    "parts": [
                        { "thought": true, "text": "internal reasoning" },
                        { "text": "前半の文字起こし。" },
                        { "text": "後半の文字起こし。" }
                    ]
                }
            }]
        });
        assert_eq!(
            extract_generate_content_text(&resp),
            "前半の文字起こし。後半の文字起こし。"
        );
    }

    #[test]
    fn haas_v15_extra_args_applies_transcript_mode_and_focus_voice_only_for_v15() {
        let tmp =
            std::env::temp_dir().join(format!("syki_haas_v15_test_{}.gguf", std::process::id()));
        std::fs::write(&tmp, b"voice").expect("create temp voice file");
        let v15_path = Path::new("Haas-629M-ja-v1.5-Q8_0.gguf");
        let v10_path = Path::new("Haas-616M-ja-v1.0-Q8_0.gguf");

        let cfg = json!({
            "whisper": {
                "transcriptMode": "intended",
                "focusVoicePath": tmp.to_string_lossy()
            }
        });

        let v10_args = haas_v15_extra_args("haas-ja-v1.0-q8_0", v10_path, &cfg);
        assert!(v10_args.is_empty(), "v1.0 must not receive v1.5 flags");

        let v15_args = haas_v15_extra_args("custom-path", v15_path, &cfg);
        assert_eq!(
            v15_args,
            vec![
                "--transcript-mode".to_string(),
                "intended".to_string(),
                "--add-voice".to_string(),
                format!("focus={}", tmp.to_string_lossy()),
                "--voice".to_string(),
                "focus".to_string(),
            ]
        );

        let invalid_mode_cfg = json!({ "whisper": { "transcriptMode": "bogus" } });
        assert!(haas_v15_extra_args("haas-ja-v1.5-q8_0", v15_path, &invalid_mode_cfg).is_empty());

        let _ = std::fs::remove_file(&tmp);
    }

    fn make_mixed_zip(entries: &[(&str, &[u8], bool)]) -> Vec<u8> {
        use std::io::Write;
        let mut body = Vec::new();
        let mut cd = Vec::new();
        for (name, data, deflate) in entries {
            let off = body.len() as u32;
            let nb = name.as_bytes();
            let (method, payload): (u16, Vec<u8>) = if *deflate {
                let mut enc =
                    flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
                enc.write_all(data).unwrap();
                (8, enc.finish().unwrap())
            } else {
                (0, data.to_vec())
            };

            body.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
            body.extend_from_slice(&20u16.to_le_bytes());
            body.extend_from_slice(&0u16.to_le_bytes());
            body.extend_from_slice(&method.to_le_bytes());
            body.extend_from_slice(&0u32.to_le_bytes());
            body.extend_from_slice(&0u32.to_le_bytes());
            body.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            body.extend_from_slice(&(data.len() as u32).to_le_bytes());
            body.extend_from_slice(&(nb.len() as u16).to_le_bytes());
            body.extend_from_slice(&0u16.to_le_bytes());
            body.extend_from_slice(nb);
            body.extend_from_slice(&payload);

            cd.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&method.to_le_bytes());
            cd.extend_from_slice(&0u32.to_le_bytes());
            cd.extend_from_slice(&0u32.to_le_bytes());
            cd.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(nb.len() as u16).to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u32.to_le_bytes());
            cd.extend_from_slice(&off.to_le_bytes());
            cd.extend_from_slice(nb);
        }
        let cd_off = body.len() as u32;
        let cd_size = cd.len() as u32;
        body.extend_from_slice(&cd);
        body.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
        body.extend_from_slice(&0u16.to_le_bytes());
        body.extend_from_slice(&0u16.to_le_bytes());
        body.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        body.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        body.extend_from_slice(&cd_size.to_le_bytes());
        body.extend_from_slice(&cd_off.to_le_bytes());
        body.extend_from_slice(&0u16.to_le_bytes());
        body
    }

    #[test]
    fn extract_zip_filtered_from_path_streams_stored_and_deflated_entries_and_honors_cancel() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki_zip_stream_{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();

        let stored_payload = b"stored-speech-runtime-binary".to_vec();
        let deflated_payload = b"deflated-nemotron-onnx-chunk-".repeat(2048);
        let zip_bytes = make_mixed_zip(&[
            ("nested/stored.dll", &stored_payload, false),
            ("nested/model.onnx", &deflated_payload, true),
            ("nested/ignored.txt", b"ignored", true),
        ]);
        let zip_path = dir.join("archive.zip");
        std::fs::write(&zip_path, &zip_bytes).unwrap();

        let out_dir = dir.join("out");
        let cancel = AtomicBool::new(false);
        extract_zip_filtered_from_path(&zip_path, &out_dir, &["*.dll", "*.onnx"], Some(&cancel))
            .expect("streaming extraction should succeed");
        assert_eq!(
            std::fs::read(out_dir.join("stored.dll")).unwrap(),
            stored_payload
        );
        assert_eq!(
            std::fs::read(out_dir.join("model.onnx")).unwrap(),
            deflated_payload
        );
        assert!(!out_dir.join("ignored.txt").exists());
        let leftover_tmp: Vec<_> = std::fs::read_dir(&out_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp."))
            .collect();
        assert!(
            leftover_tmp.is_empty(),
            "leftover tmp files: {leftover_tmp:?}"
        );

        // Pre-set cancel flag aborts immediately without writing output files
        let canceled_dir = dir.join("canceled");
        let canceled_flag = AtomicBool::new(true);
        let err = extract_zip_filtered_from_path(
            &zip_path,
            &canceled_dir,
            &["*.dll", "*.onnx"],
            Some(&canceled_flag),
        )
        .unwrap_err();
        assert_eq!(err, crate::model_installer::CANCELED_SENTINEL);
        assert!(!canceled_dir.join("stored.dll").exists());
        assert!(!canceled_dir.join("model.onnx").exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn speech_install_state_rejects_concurrent_call_and_preserves_cancel_flag() {
        static TEST_STATE: crate::model_installer::InstallState =
            crate::model_installer::InstallState::new();
        static TEST_REQ: OnceLock<Mutex<Option<String>>> = OnceLock::new();
        let active_req = TEST_REQ.get_or_init(|| Mutex::new(None));

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let data_dir = std::env::temp_dir().join(format!("syki_speech_busy_{nanos}"));
        std::fs::create_dir_all(&data_dir).unwrap();

        let barrier_entered = std::sync::Arc::new(std::sync::Barrier::new(2));
        let barrier_release = std::sync::Arc::new(std::sync::Barrier::new(2));
        let b1 = std::sync::Arc::clone(&barrier_entered);
        let b2 = std::sync::Arc::clone(&barrier_release);

        // Acquire TEST_STATE with a simulated active worker
        *active_req.lock().unwrap() = Some("req-first".to_string());
        let first_handle = crate::model_installer::spawn_install_with_guard(
            &TEST_STATE,
            "speech:install",
            "busy",
            "req-first".to_string(),
            None,
            speech_dir(&data_dir),
            None,
            move |ctx| {
                b1.wait();
                b2.wait();
                assert!(
                    ctx.cancel_flag().load(Ordering::Acquire),
                    "second busy install must not clear first worker cancel flag"
                );
            },
        )
        .expect("first install should start");

        barrier_entered.wait();

        // Stale reqId must not cancel active install
        assert!(!cancel_speech_install_with_state(
            &TEST_STATE,
            active_req,
            Some("req-stale")
        ));
        assert!(!TEST_STATE.cancel_flag().load(Ordering::Acquire));

        // Active reqId cancels active install
        assert!(cancel_speech_install_with_state(
            &TEST_STATE,
            active_req,
            Some("req-first")
        ));
        assert!(TEST_STATE.cancel_flag().load(Ordering::Acquire));

        // Second concurrent install must fail fast with error and NOT reset cancel flag
        let (tx, rx) = std::sync::mpsc::channel();
        let sender: EventSender = std::sync::Arc::new(move |evt| {
            let _ = tx.send(evt);
        });
        let second_handle = install_speech_part_async_with_state(
            &TEST_STATE,
            active_req,
            data_dir.clone(),
            "req-second".to_string(),
            "model".to_string(),
            "{}".to_string(),
            Some(sender),
            None,
        );
        assert!(
            second_handle.is_none(),
            "concurrent install must be rejected"
        );
        let evt = rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("busy error event");
        assert_eq!(evt.topic, "speech:install");
        assert_eq!(evt.payload["reqId"], "req-second");
        assert_eq!(evt.payload["state"], "error");
        assert!(
            TEST_STATE.cancel_flag().load(Ordering::Acquire),
            "busy rejection must not clear first worker's cancel flag"
        );
        assert_eq!(active_req.lock().unwrap().as_deref(), Some("req-first"));

        barrier_release.wait();
        first_handle.join().unwrap();
        *active_req.lock().unwrap() = None;
        assert!(!TEST_STATE.is_in_progress());

        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[test]
    fn speech_install_state_drop_guard_recovers_after_worker_panic() {
        static TEST_STATE: crate::model_installer::InstallState =
            crate::model_installer::InstallState::new();
        static TEST_REQ: OnceLock<Mutex<Option<String>>> = OnceLock::new();
        let active_req = TEST_REQ.get_or_init(|| Mutex::new(None));

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let data_dir = std::env::temp_dir().join(format!("syki_speech_panic_{nanos}"));
        std::fs::create_dir_all(&data_dir).unwrap();

        *active_req.lock().unwrap() = Some("req-panic".to_string());
        let panic_handle = crate::model_installer::spawn_install_with_guard(
            &TEST_STATE,
            "speech:install",
            "busy",
            "req-panic".to_string(),
            None,
            speech_dir(&data_dir),
            None,
            move |_ctx| {
                struct ClearOnDrop(&'static Mutex<Option<String>>);
                impl Drop for ClearOnDrop {
                    fn drop(&mut self) {
                        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = None;
                    }
                }
                let _clear = ClearOnDrop(active_req);
                panic!("simulated worker panic");
            },
        )
        .expect("panic worker should spawn");

        assert!(panic_handle.join().is_err(), "worker should have panicked");
        assert!(
            !TEST_STATE.is_in_progress(),
            "Drop guard must reset in_progress after panic"
        );
        assert_eq!(*active_req.lock().unwrap(), None);

        // Subsequent install can proceed cleanly
        let (tx, rx) = std::sync::mpsc::channel();
        let sender: EventSender = std::sync::Arc::new(move |evt| {
            let _ = tx.send(evt);
        });
        let next_handle = install_speech_part_async_with_state(
            &TEST_STATE,
            active_req,
            data_dir.clone(),
            "req-after-panic".to_string(),
            "unsupported-part".to_string(),
            "{}".to_string(),
            Some(sender),
            None,
        )
        .expect("subsequent install should acquire state after panic");
        next_handle.join().unwrap();
        let evt = rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("should emit unsupported error from worker, not busy");
        assert_eq!(evt.payload["reqId"], "req-after-panic");
        assert_eq!(evt.payload["code"], "SPEECH_PART_UNSUPPORTED");
        assert!(!TEST_STATE.is_in_progress());
        assert_eq!(*active_req.lock().unwrap(), None);

        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[test]
    fn speech_cancel_empty_req_id_cancels_active_install_for_backward_compat() {
        static TEST_STATE: crate::model_installer::InstallState =
            crate::model_installer::InstallState::new();
        static TEST_REQ: OnceLock<Mutex<Option<String>>> = OnceLock::new();
        let active_req = TEST_REQ.get_or_init(|| Mutex::new(None));

        // When idle, empty or specific cancel does nothing
        assert!(!cancel_speech_install_with_state(
            &TEST_STATE,
            active_req,
            None
        ));
        assert!(!cancel_speech_install_with_state(
            &TEST_STATE,
            active_req,
            Some("")
        ));
        assert!(!TEST_STATE.cancel_flag().load(Ordering::Acquire));

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let data_dir = std::env::temp_dir().join(format!("syki_speech_cancel_compat_{nanos}"));
        std::fs::create_dir_all(&data_dir).unwrap();

        let b_in = std::sync::Arc::new(std::sync::Barrier::new(2));
        let b_out = std::sync::Arc::new(std::sync::Barrier::new(2));
        let b1 = std::sync::Arc::clone(&b_in);
        let b2 = std::sync::Arc::clone(&b_out);
        *active_req.lock().unwrap() = Some("req-compat".to_string());
        let h = crate::model_installer::spawn_install_with_guard(
            &TEST_STATE,
            "speech:install",
            "busy",
            "req-compat".to_string(),
            None,
            speech_dir(&data_dir),
            None,
            move |ctx| {
                b1.wait();
                b2.wait();
                assert!(ctx.cancel_flag().load(Ordering::Acquire));
            },
        )
        .unwrap();

        b_in.wait();
        assert!(cancel_speech_install_with_state(
            &TEST_STATE,
            active_req,
            Some("")
        ));
        b_out.wait();
        h.join().unwrap();
        *active_req.lock().unwrap() = None;

        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[test]
    fn transcribe_cached_file_and_async_preserve_cache_on_no_speech_when_cache_enabled() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let data_dir = std::env::temp_dir().join(format!("syki_speech_nospeech_cache_{nanos}"));
        std::fs::create_dir_all(&data_dir).unwrap();

        let (base_url, handle) = spawn_one_shot_json_server(
            "200 OK",
            r#"{"candidates":[{"content":{"parts":[{"text":""}]}}]}"#,
        );
        let audio_bytes = encode_wav_pcm16(&[0, 0, 0, 0], 16_000, 1);
        let audio_b64 = STANDARD.encode(&audio_bytes);
        let cached = save_audio_to_cache(&data_dir, &audio_b64, "audio/wav").unwrap();
        let cfg = json!({
            "engine": "gemini",
            "noCache": false,
            "baseUrl": base_url,
            "model": "gemini-2.5-flash",
            "apiKey": "test-key",
            "timeout": 5
        });

        let outcome =
            transcribe_cached_file_outcome_with_config(&data_dir, &cached, &cfg.to_string(), true);
        handle.join().unwrap();

        assert!(outcome.no_speech);
        assert!(!outcome.is_success());
        assert!(
            cached.is_file(),
            "cached audio must stay on disk for no-speech outcome"
        );
        assert_eq!(
            Path::new(&outcome.cache_path).canonicalize().unwrap(),
            cached.canonicalize().unwrap()
        );

        let (base_url2, handle2) = spawn_one_shot_json_server(
            "200 OK",
            r#"{"candidates":[{"content":{"parts":[{"text":""}]}}]}"#,
        );
        let cfg2 = json!({
            "engine": "gemini",
            "noCache": false,
            "baseUrl": base_url2,
            "model": "gemini-2.5-flash",
            "apiKey": "test-key",
            "timeout": 5
        });
        let (tx, rx) = std::sync::mpsc::channel();
        let sender: EventSender = std::sync::Arc::new(move |evt| {
            let _ = tx.send(evt);
        });
        transcribe_audio_async_with_guard(
            data_dir.clone(),
            "req-cloud-nospeech".to_string(),
            audio_b64,
            "audio/wav".to_string(),
            cfg2.to_string(),
            Some(sender),
            None,
        );
        let evt = rx
            .recv_timeout(Duration::from_secs(10))
            .expect("receive voice:result");
        handle2.join().unwrap();
        assert_eq!(evt.topic, "voice:result");
        assert_eq!(evt.payload["noSpeech"], json!(true));
        let cp = evt.payload["cachePath"].as_str().unwrap_or("");
        assert!(!cp.is_empty(), "expected cachePath on no-speech");
        assert!(Path::new(cp).is_file(), "expected cached file on disk");

        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[test]
    fn keep_voice_cache_to_note_dir_copies_file_and_enforces_roots() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki_keep_cache_note_{nanos}"));
        let data_dir = root.join("data");
        let note_dir = root.join("notes");
        let untrusted_dir = root.join("untrusted");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::create_dir_all(&note_dir).unwrap();
        std::fs::create_dir_all(&untrusted_dir).unwrap();

        let wav = encode_wav_pcm16(&[1, 2, 3, 4], 16_000, 1);
        let cached = save_audio_to_cache(&data_dir, &STANDARD.encode(&wav), "audio/wav").unwrap();

        // Without noteDir: writes .kept marker and returns fileUrl.
        let kept_only = keep_voice_cache_to_note_dir(&data_dir, &cached, None, &[]).unwrap();
        assert_eq!(kept_only.rel_path, "");
        assert!(kept_only.file_url.starts_with("file://"));
        assert!(cached.with_extension("kept").is_file());

        // With authorized noteDir: copies into noteDir/assets and returns relPath + fileUrl.
        let copied = keep_voice_cache_to_note_dir(
            &data_dir,
            &cached,
            Some(&note_dir),
            std::slice::from_ref(&note_dir),
        )
        .unwrap();
        assert!(copied.rel_path.starts_with("./assets/"));
        assert!(copied.file_url.starts_with("file://"));
        let copied_file = note_dir.join(copied.rel_path.trim_start_matches("./"));
        assert!(copied_file.is_file());

        // With untrusted noteDir: rejected.
        let err = keep_voice_cache_to_note_dir(
            &data_dir,
            &cached,
            Some(&untrusted_dir),
            std::slice::from_ref(&note_dir),
        )
        .unwrap_err();
        assert!(err.contains("outside allowed roots"), "err={err}");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn speech_error_code_classifies_midstream_read_timeouts_and_zip_download_failures() {
        // Mid-stream read timeout & connection reset must classify as SPEECH_DOWNLOAD_FAILED, not SPEECH_IO_FAILED.
        assert_eq!(
            error_code("read failed: winhttp read timed out (error 12002)"),
            "SPEECH_DOWNLOAD_FAILED"
        );
        assert_eq!(
            error_code("read failed: HTTP response read timed out"),
            "SPEECH_DOWNLOAD_FAILED"
        );
        assert_eq!(
            error_code("read failed: WinHttpReadData: connection reset (winhttp error 12030)"),
            "SPEECH_DOWNLOAD_FAILED"
        );
        assert_eq!(
            error_code(&format_speech_download_error(
                "read failed: winhttp read timed out (error 12002)"
            )),
            "SPEECH_DOWNLOAD_FAILED"
        );

        // Download failures whose URL contains `.zip` must classify as SPEECH_DOWNLOAD_FAILED, not SPEECH_EXTRACT_FAILED.
        let zip_dl_err = format_speech_download_error(
            "download failed (https://example.com/runtime.zip?token=super-secret): WinHttpReceiveResponse: request timed out (winhttp error 12002)",
        );
        assert_eq!(error_code(&zip_dl_err), "SPEECH_DOWNLOAD_FAILED");
        assert!(
            !zip_dl_err.contains("super-secret"),
            "URL secret must be redacted: {zip_dl_err}"
        );

        // Genuine zip extraction errors, SHA-256 mismatches, and local disk I/O errors keep their codes.
        assert_eq!(
            error_code("zip read failed: unexpected end of file"),
            "SPEECH_EXTRACT_FAILED"
        );
        assert_eq!(
            error_code("SHA-256 verification failed (expected aaa, got bbb)"),
            "SPEECH_SHA256_MISMATCH"
        );
        assert_eq!(
            error_code("write failed: no space left on device"),
            "SPEECH_IO_FAILED"
        );
    }

    #[test]
    fn speech_install_midstream_stall_times_out_cleans_tmp_and_releases_lock_and_idle_guard() {
        static TEST_STATE: crate::model_installer::InstallState =
            crate::model_installer::InstallState::new();
        static TEST_REQ: OnceLock<Mutex<Option<String>>> = OnceLock::new();
        let active_req = TEST_REQ.get_or_init(|| Mutex::new(None));

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let data_dir = std::env::temp_dir().join(format!("syki_speech_midstream_stall_{nanos}"));
        std::fs::create_dir_all(&data_dir).unwrap();

        let server =
            crate::test_http::StallingHttpServer::mid_stream(8192, b"partial-speech-model-bytes");
        let part = CatalogPart {
            id: "test-stalled-model",
            kind: "model",
            role: "asr",
            title: "Test Stalled Model",
            note: "",
            url: format!(
                "{}/stalled-model.zip?token=top-secret-token",
                server.base_url()
            ),
            sha256: "a".repeat(64),
            size: 8192,
            entry: "stalled-model.gguf".to_string(),
            is_zip: false,
            extract_patterns: &[],
        };

        // Production HTTPS-only validation must still reject loopback HTTP URLs.
        assert!(validate_custom_model_url(&part.url).is_err());
        assert!(validate_install_part(&part, &speech_dir(&data_dir)).is_err());

        let task_guard_owner = crate::host_lifecycle::ActiveTaskGuard::new();
        let guard_token = task_guard_owner.acquire();
        assert!(task_guard_owner.is_active());

        let (tx, rx) = std::sync::mpsc::channel();
        let sender: EventSender = std::sync::Arc::new(move |evt| {
            let _ = tx.send(evt);
        });

        let started = std::time::Instant::now();
        let handle = install_speech_part_async_with_test_part(
            &TEST_STATE,
            active_req,
            data_dir.clone(),
            "req-midstream-stall".to_string(),
            part,
            std::time::Duration::from_millis(400),
            Some(sender),
            Some(guard_token),
        )
        .expect("stalled install should spawn");

        handle
            .join()
            .expect("worker should exit cleanly on timeout");
        drop(server);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "mid-stream stall should time out promptly, took {:?}",
            started.elapsed()
        );

        let events: Vec<RpcEvent> = rx.try_iter().collect();
        let terminal = events
            .iter()
            .rev()
            .find(|e| e.payload["state"] == "error")
            .expect("expected terminal error event");
        assert_eq!(terminal.topic, "speech:install");
        assert_eq!(terminal.payload["reqId"], "req-midstream-stall");
        assert_eq!(terminal.payload["code"], "SPEECH_DOWNLOAD_FAILED");
        let msg = terminal.payload["message"].as_str().unwrap_or("");
        assert!(
            msg.to_ascii_lowercase().contains("timed out"),
            "expected timeout detail in message, got: {msg}"
        );
        assert!(
            !msg.contains("top-secret-token"),
            "error message must redact URL secrets: {msg}"
        );

        // Partial temp file must be removed.
        let tmp_path = speech_dir(&data_dir).join(".dl-req-midstream-stall.tmp");
        assert!(
            !tmp_path.exists(),
            "partial temp file must be deleted on read timeout"
        );

        // Process-wide install lock, active reqId, and idle memory-reclamation guard must all be released.
        assert!(!TEST_STATE.is_in_progress());
        assert_eq!(*active_req.lock().unwrap(), None);
        assert!(
            !task_guard_owner.is_active(),
            "idle memory-reclamation guard must be released after timeout"
        );

        // Subsequent install must immediately succeed without restarting the app.
        let ok_payload = b"recovered-speech-model-payload".to_vec();
        let ok_sha = {
            use sha2::Digest;
            format!("{:x}", sha2::Sha256::digest(&ok_payload))
        };
        let ok_server = crate::test_http::MockHttpServer::one_shot(
            crate::test_http::MockHttpResponse::binary(ok_payload.clone()),
        );
        let ok_part = CatalogPart {
            id: "test-recovered-model",
            kind: "model",
            role: "asr",
            title: "Recovered Model",
            note: "",
            url: format!("{}/recovered.gguf", ok_server.base_url()),
            sha256: ok_sha,
            size: ok_payload.len() as u64,
            entry: "recovered.gguf".to_string(),
            is_zip: false,
            extract_patterns: &[],
        };
        let (tx2, rx2) = std::sync::mpsc::channel();
        let sender2: EventSender = std::sync::Arc::new(move |evt| {
            let _ = tx2.send(evt);
        });
        let retry_handle = install_speech_part_async_with_test_part(
            &TEST_STATE,
            active_req,
            data_dir.clone(),
            "req-retry-ok".to_string(),
            ok_part,
            std::time::Duration::from_secs(5),
            Some(sender2),
            Some(task_guard_owner.acquire()),
        )
        .expect("subsequent install must acquire lock immediately after timeout");
        retry_handle.join().expect("retry worker should finish");
        let _ = ok_server.finish();

        let retry_events: Vec<RpcEvent> = rx2.try_iter().collect();
        assert!(
            retry_events.iter().any(|e| e.payload["state"] == "done"),
            "retry install should complete with done, got: {retry_events:?}"
        );
        assert_eq!(
            std::fs::read(speech_dir(&data_dir).join("recovered.gguf")).unwrap(),
            ok_payload
        );
        assert!(!TEST_STATE.is_in_progress());
        assert_eq!(*active_req.lock().unwrap(), None);
        assert!(!task_guard_owner.is_active());

        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[test]
    fn speech_install_header_stall_times_out_redacts_secrets_and_releases_guards() {
        static TEST_STATE: crate::model_installer::InstallState =
            crate::model_installer::InstallState::new();
        static TEST_REQ: OnceLock<Mutex<Option<String>>> = OnceLock::new();
        let active_req = TEST_REQ.get_or_init(|| Mutex::new(None));

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let data_dir = std::env::temp_dir().join(format!("syki_speech_header_stall_{nanos}"));
        std::fs::create_dir_all(&data_dir).unwrap();

        let server = crate::test_http::StallingHttpServer::before_headers();
        let part = CatalogPart {
            id: "test-header-stall-runtime",
            kind: "runtime",
            role: "runtime",
            title: "Test Stalled Runtime",
            note: "",
            url: format!(
                "{}/whisper-runtime.zip?api_key=header-stall-secret",
                server.base_url()
            ),
            sha256: "b".repeat(64),
            size: 1024,
            entry: "whisper-cli.exe".to_string(),
            is_zip: true,
            extract_patterns: &["*.exe"],
        };

        let task_guard_owner = crate::host_lifecycle::ActiveTaskGuard::new();
        let (tx, rx) = std::sync::mpsc::channel();
        let sender: EventSender = std::sync::Arc::new(move |evt| {
            let _ = tx.send(evt);
        });

        let started = std::time::Instant::now();
        let handle = install_speech_part_async_with_test_part(
            &TEST_STATE,
            active_req,
            data_dir.clone(),
            "req-header-stall".to_string(),
            part,
            std::time::Duration::from_millis(400),
            Some(sender),
            Some(task_guard_owner.acquire()),
        )
        .expect("header stall install should spawn");

        handle
            .join()
            .expect("worker should exit cleanly on timeout");
        drop(server);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "header stall should time out promptly, took {:?}",
            started.elapsed()
        );

        let events: Vec<RpcEvent> = rx.try_iter().collect();
        let terminal = events
            .iter()
            .rev()
            .find(|e| e.payload["state"] == "error")
            .expect("expected terminal error event");
        assert_eq!(terminal.payload["code"], "SPEECH_DOWNLOAD_FAILED");
        let msg = terminal.payload["message"].as_str().unwrap_or("");
        assert!(
            msg.to_ascii_lowercase().contains("timed out"),
            "expected timeout detail in message, got: {msg}"
        );
        assert!(
            !msg.contains("header-stall-secret"),
            "error message must redact URL secrets: {msg}"
        );
        assert!(!speech_dir(&data_dir)
            .join(".dl-req-header-stall.tmp")
            .exists());
        assert!(!TEST_STATE.is_in_progress());
        assert_eq!(*active_req.lock().unwrap(), None);
        assert!(!task_guard_owner.is_active());

        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[test]
    fn isolated_runtimes_install_without_collisions_and_remove_cleanly() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-speech-isolated-{nanos}"));
        let data_dir = root.join("data");
        let sdir = speech_dir(&data_dir);
        std::fs::create_dir_all(&sdir).unwrap();

        let speech_rt = catalog_runtime_speech();
        let whisper_rt = catalog_runtime_whisper();
        let sherpa_rt = catalog_runtime_sherpa();

        let speech_dir_iso = part_extract_dir(&sdir, &speech_rt);
        let whisper_dir_iso = part_extract_dir(&sdir, &whisper_rt);
        let sherpa_dir_iso = part_extract_dir(&sdir, &sherpa_rt);
        assert_ne!(speech_dir_iso, whisper_dir_iso);
        assert_ne!(speech_dir_iso, sherpa_dir_iso);
        assert_ne!(whisper_dir_iso, sherpa_dir_iso);

        // Install speech.cpp and whisper.cpp with distinct ggml.dll contents
        std::fs::create_dir_all(&speech_dir_iso).unwrap();
        std::fs::write(speech_dir_iso.join("speech.exe"), b"speech-exe").unwrap();
        std::fs::write(speech_dir_iso.join("speech.dll"), b"speech-dll").unwrap();
        std::fs::write(speech_dir_iso.join("ggml.dll"), b"speech-ggml").unwrap();
        verify_runtime_files(&speech_dir_iso, &speech_rt).unwrap();
        write_runtime_version_record(&speech_dir_iso, &speech_rt).unwrap();

        std::fs::create_dir_all(&whisper_dir_iso).unwrap();
        std::fs::write(whisper_dir_iso.join("whisper-cli.exe"), b"whisper-exe").unwrap();
        std::fs::write(whisper_dir_iso.join("whisper.dll"), b"whisper-dll").unwrap();
        std::fs::write(whisper_dir_iso.join("ggml.dll"), b"whisper-ggml").unwrap();
        verify_runtime_files(&whisper_dir_iso, &whisper_rt).unwrap();
        write_runtime_version_record(&whisper_dir_iso, &whisper_rt).unwrap();

        std::fs::create_dir_all(&sherpa_dir_iso).unwrap();
        std::fs::write(sherpa_dir_iso.join("sherpa-onnx.exe"), b"sherpa-exe").unwrap();
        std::fs::write(sherpa_dir_iso.join("onnxruntime.dll"), b"ort-dll").unwrap();
        std::fs::write(
            sherpa_dir_iso.join("onnxruntime_providers_shared.dll"),
            b"ort-prov-dll",
        )
        .unwrap();
        verify_runtime_files(&sherpa_dir_iso, &sherpa_rt).unwrap();
        write_runtime_version_record(&sherpa_dir_iso, &sherpa_rt).unwrap();

        // No cross-engine overwrites
        assert_eq!(
            std::fs::read(speech_dir_iso.join("ggml.dll")).unwrap(),
            b"speech-ggml"
        );
        assert_eq!(
            std::fs::read(whisper_dir_iso.join("ggml.dll")).unwrap(),
            b"whisper-ggml"
        );

        // Remove speech.cpp -> entire isolated folder deleted, whisper.cpp & sherpa-onnx intact
        let speech_cfg = json!({ "whisper": { "model": "haas-ja-v1.5-q8_0" } }).to_string();
        let whisper_cfg = json!({ "whisper": { "model": "base" } }).to_string();
        let sherpa_cfg =
            json!({ "whisper": { "model": "nemotron-3.5-asr-ja-dialogue" } }).to_string();

        remove_speech_part(&data_dir, "runtime", &speech_cfg).unwrap();
        assert!(
            !speech_dir_iso.exists(),
            "speech-cpp folder must be removed"
        );
        assert!(whisper_dir_iso.join("ggml.dll").is_file());
        assert!(sherpa_dir_iso.join("onnxruntime.dll").is_file());

        let whisper_status = get_speech_status(&data_dir, &whisper_cfg);
        assert_eq!(
            whisper_status.pointer("/runtime/status/installed"),
            Some(&json!(true))
        );
        let sherpa_status = get_speech_status(&data_dir, &sherpa_cfg);
        assert_eq!(
            sherpa_status.pointer("/runtime/status/installed"),
            Some(&json!(true))
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn incomplete_runtime_extraction_never_marks_ready_and_rejects_transcription() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-speech-incomplete-{nanos}"));
        let data_dir = root.join("data");
        let sdir = speech_dir(&data_dir);
        std::fs::create_dir_all(&sdir).unwrap();

        let speech_rt = catalog_runtime_speech();
        let rt_dir = part_extract_dir(&sdir, &speech_rt);
        std::fs::create_dir_all(&rt_dir).unwrap();

        // Missing ggml*.dll -> verification fails
        std::fs::write(rt_dir.join("speech.exe"), b"exe").unwrap();
        std::fs::write(rt_dir.join("speech.dll"), b"dll").unwrap();
        let err = verify_runtime_files(&rt_dir, &speech_rt).unwrap_err();
        assert_eq!(error_code(&err), "SPEECH_EXTRACT_FAILED");
        assert!(!runtime_version_path(&rt_dir).exists());

        // Model present, runtime incomplete -> updateRequired = true, ready = false
        std::fs::write(sdir.join("Haas-629M-ja-v1.5-Q8_0.gguf"), [1u8; 32]).unwrap();
        let cfg = json!({ "whisper": { "model": "haas-ja-v1.5-q8_0" } });
        let st = get_speech_status(&data_dir, &cfg.to_string());
        assert_eq!(st.pointer("/local/ready"), Some(&json!(false)));
        assert_eq!(
            st.pointer("/local/reasonCode"),
            Some(&json!("runtime_outdated"))
        );
        assert_eq!(
            st.pointer("/runtime/status/updateRequired"),
            Some(&json!(true))
        );

        let wav = root.join("sample.wav");
        std::fs::write(&wav, encode_wav_pcm16(&[0; 160], 16_000, 1)).unwrap();
        let tx_err = transcribe_local_with_config(&data_dir, &wav, &cfg).unwrap_err();
        assert!(tx_err.contains("outdated or incomplete"), "tx_err={tx_err}");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn legacy_flat_cleanup_sweeps_only_owned_files_and_preserves_shared_ggml_when_needed() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-speech-legacy-sweep-{nanos}"));
        let data_dir = root.join("data");
        let sdir = speech_dir(&data_dir);
        std::fs::create_dir_all(&sdir).unwrap();

        // Both legacy speech.exe and legacy whisper-cli.exe present with shared ggml.dll
        std::fs::write(sdir.join("speech.exe"), b"old-speech").unwrap();
        std::fs::write(sdir.join("speech.dll"), b"old-speech-dll").unwrap();
        std::fs::write(sdir.join("whisper-cli.exe"), b"old-whisper").unwrap();
        std::fs::write(sdir.join("whisper.dll"), b"old-whisper-dll").unwrap();
        std::fs::write(sdir.join("ggml-base.dll"), b"shared-ggml").unwrap();

        let speech_rt = catalog_runtime_speech();
        let whisper_rt = catalog_runtime_whisper();

        // Sweeping speech.cpp removes speech.exe & speech.dll but preserves ggml-base.dll for legacy whisper-cli.exe
        cleanup_legacy_flat_runtime(&sdir, &speech_rt).unwrap();
        assert!(!sdir.join("speech.exe").exists());
        assert!(!sdir.join("speech.dll").exists());
        assert!(sdir.join("whisper-cli.exe").is_file());
        assert!(sdir.join("ggml-base.dll").is_file());

        // Sweeping whisper.cpp now removes whisper-cli.exe, whisper.dll, AND ggml-base.dll
        cleanup_legacy_flat_runtime(&sdir, &whisper_rt).unwrap();
        assert!(!sdir.join("whisper-cli.exe").exists());
        assert!(!sdir.join("whisper.dll").exists());
        assert!(!sdir.join("ggml-base.dll").exists());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn remove_runtime_reports_clear_error_while_local_stt_lock_is_held() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-speech-remove-lock-{nanos}"));
        let data_dir = root.join("data");
        let sdir = speech_dir(&data_dir);
        let speech_rt = catalog_runtime_speech();
        let rt_dir = part_extract_dir(&sdir, &speech_rt);
        std::fs::create_dir_all(&rt_dir).unwrap();
        std::fs::write(rt_dir.join("speech.exe"), b"exe").unwrap();

        let cfg = json!({ "whisper": { "model": "haas-ja-v1.5-q8_0" } }).to_string();
        let _guard = local_stt_lock().lock().unwrap_or_else(|e| e.into_inner());
        let err = remove_speech_part(&data_dir, "runtime", &cfg).unwrap_err();
        assert_eq!(error_code(&err), "SPEECH_REMOVE_FAILED");
        assert!(rt_dir.join("speech.exe").is_file());
        drop(_guard);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn to_voice_result_payload_emits_structured_error_codes_and_redacts_secrets() {
        let no_speech = TranscriptionOutcome::no_speech(NO_SPEECH_ERROR_MSG)
            .to_voice_result_payload("req-ns", "");
        assert_eq!(no_speech["errorCode"], voice_error::SPEECH_NO_SPEECH);
        assert_eq!(no_speech["noSpeech"], json!(true));

        let transport = TranscriptionOutcome::failure(
            "Gemini接続エラー: https://generativelanguage.googleapis.com/v1beta?key=AIzaSyAbCdEfGhIjKlMnOpQrStUv1234\nconnection reset",
        )
        .to_voice_result_payload("req-tr", "");
        assert_eq!(transport["errorCode"], voice_error::SPEECH_CLOUD_TRANSPORT);
        let tr_err = transport["error"].as_str().unwrap();
        assert!(!tr_err.contains('\n'));
        assert!(!tr_err.contains("AIzaSyAbCdEfGhIjKlMnOpQrStUv1234"));

        let auth = TranscriptionOutcome::failure(
            "Gemini APIエラー (401): invalid key sk-proj1234567890abcdef",
        )
        .to_voice_result_payload("req-auth", "");
        assert_eq!(auth["errorCode"], voice_error::SPEECH_CLOUD_AUTH);
        assert!(!auth["error"]
            .as_str()
            .unwrap()
            .contains("sk-proj1234567890abcdef"));

        let rate = TranscriptionOutcome::failure("Gemini APIエラー (429): RESOURCE_EXHAUSTED")
            .to_voice_result_payload("req-429", "");
        assert_eq!(rate["errorCode"], voice_error::SPEECH_CLOUD_RATE_LIMIT);

        let api = TranscriptionOutcome::failure("Gemini APIエラー (500): internal")
            .to_voice_result_payload(
                "req-500",
                "推敲が5秒以内に終わりませんでした (Bearer secret_token_12345)",
            );
        assert_eq!(api["errorCode"], voice_error::SPEECH_CLOUD_API_ERROR);
        assert_eq!(api["refineErrorCode"], voice_error::SPEECH_REFINE_TIMEOUT);
        assert!(!api["refineErr"]
            .as_str()
            .unwrap()
            .contains("secret_token_12345"));
    }
}
