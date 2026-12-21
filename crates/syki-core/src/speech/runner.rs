//! Local `speech.cpp` runner helpers: JSON output parsing, CLI argument assembly,
//! subprocess timeout execution, and WAV input normalization via `ffmpeg`.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::speech::temp_file::TempFileGuard;

pub const DEFAULT_LOCAL_STT_TIMEOUT_SECS: u64 = 300;
pub const DEFAULT_FFMPEG_TIMEOUT_SECS: u64 = 30;
const SUBPROCESS_POLL_INTERVAL: Duration = Duration::from_millis(25);

/// Reusable process-wide locks and sequence counter shared by platform speech runtimes.
pub struct SpeechRuntimeLocks {
    active_install_req_id: OnceLock<Mutex<Option<String>>>,
    local_stt_lock: OnceLock<Mutex<()>>,
    temp_audio_seq: AtomicU64,
}

impl SpeechRuntimeLocks {
    pub const fn new() -> Self {
        Self {
            active_install_req_id: OnceLock::new(),
            local_stt_lock: OnceLock::new(),
            temp_audio_seq: AtomicU64::new(0),
        }
    }

    pub fn active_install_req_id(&self) -> &Mutex<Option<String>> {
        self.active_install_req_id.get_or_init(|| Mutex::new(None))
    }

    pub fn local_stt_lock(&self) -> &Mutex<()> {
        self.local_stt_lock.get_or_init(|| Mutex::new(()))
    }

    pub fn next_temp_audio_seq(&self) -> u64 {
        self.temp_audio_seq.fetch_add(1, Ordering::Relaxed)
    }
}

impl Default for SpeechRuntimeLocks {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Extracts transcript text from `speech.cpp --format json` stdout.
///
/// Returns `""` when stdout is a valid JSON object with empty `text` and no non-empty `regions`
/// so callers never leak raw JSON like `{"text":"","stop":"complete"}` into notes.
pub fn parse_speech_json_output(raw: &str) -> String {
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

/// Returns Haas-ja v1.5-specific `speech.cpp` CLI flags (`--transcript-mode`, `--add-voice`, `--voice`).
pub fn haas_v15_extra_args(model_id: &str, model_path: &Path, cfg: &Value) -> Vec<String> {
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

/// Builds the full `speech.cpp asr ...` CLI argument vector.
///
/// Pass `device = Some("cpu")` on Windows or `device = None` on macOS (default Metal).
pub fn build_speech_cpp_args(
    speech_dir: &Path,
    model_id: &str,
    model_path: &Path,
    input_path: &Path,
    cfg: &Value,
    device: Option<&str>,
) -> Vec<OsString> {
    let mut args: Vec<OsString> = Vec::new();
    args.push(OsString::from("asr"));
    args.push(model_path.as_os_str().to_os_string());

    let vad = speech_dir.join("silero-vad-309K-v6.2-F32.gguf");
    let has_vad = vad.is_file();
    if has_vad {
        args.push(OsString::from("--vad"));
        args.push(vad.into_os_string());
    }
    if has_vad
        && cfg
            .pointer("/whisper/diarize")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    {
        let dz = speech_dir.join("Nemotron-3-Diarization-99M-Q8_0.gguf");
        if dz.is_file() {
            args.push(OsString::from("--diarize"));
            args.push(dz.into_os_string());
        }
    }
    if cfg
        .pointer("/whisper/enhance")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        let en = speech_dir.join("NVIDIA-NemotronLabs-RE-USE-10M-F32.gguf");
        if en.is_file() {
            args.push(OsString::from("--enhance"));
            args.push(en.into_os_string());
        }
    }
    if cfg
        .pointer("/whisper/timestamps")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        args.push(OsString::from("--timestamps"));
    }
    for arg in haas_v15_extra_args(model_id, model_path, cfg) {
        args.push(OsString::from(arg));
    }
    if let Some(dev) = device {
        args.push(OsString::from("--device"));
        args.push(OsString::from(dev));
    }
    args.push(OsString::from("--format"));
    args.push(OsString::from("json"));

    let threads = cfg
        .pointer("/whisper/threads")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if threads > 0 {
        args.push(OsString::from("--threads"));
        args.push(OsString::from(threads.to_string()));
    }
    args.push(input_path.as_os_str().to_os_string());
    args
}

fn format_timeout_duration(timeout: Duration) -> String {
    if timeout.as_secs() > 0 {
        format!("{}s", timeout.as_secs())
    } else {
        format!("{}ms", timeout.as_millis())
    }
}

/// Runs `cmd` with piped stdout/stderr drained on background threads and kills the process
/// if it does not finish within `timeout`.
pub fn run_command_with_timeout(
    cmd: &mut Command,
    timeout: Duration,
    label: &str,
) -> Result<std::process::Output, String> {
    use std::io::Read;

    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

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

/// Ensures `audio_path` is a RIFF/WAVE file, transcoding via `ffmpeg_bin` to 16kHz mono PCM16
/// if needed. Returns `(effective_path, optional_temp_guard, wav_ready)`.
pub fn ensure_wav_input_if_needed(
    audio_path: &Path,
    ffmpeg_bin: Option<&Path>,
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
    let Some(ffmpeg_path) = ffmpeg_bin else {
        return (audio_path.to_path_buf(), None, false);
    };
    let tmp_wav = audio_path.with_extension("tmp16k.wav");
    let tmp_guard = TempFileGuard::new(tmp_wav.clone());
    let mut cmd = Command::new(ffmpeg_path);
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
        (tmp_wav, Some(tmp_guard), true)
    } else {
        drop(tmp_guard);
        (audio_path.to_path_buf(), None, false)
    }
}

/// Finds the largest file matching one of `exts` (case-insensitive) across `dirs` and reads it
/// sequentially into the OS page cache to warm up local model loading.
pub fn prefetch_largest_model_file(dirs: &[PathBuf], exts: &[&str]) {
    let mut best: Option<(u64, PathBuf)> = None;
    for dir in dirs {
        let Ok(rd) = std::fs::read_dir(dir) else {
            continue;
        };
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
            if exts.contains(&ext.as_str()) {
                if let Ok(m) = entry.metadata() {
                    if best.as_ref().map(|(sz, _)| m.len() > *sz).unwrap_or(true) {
                        best = Some((m.len(), p));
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
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_speech_json_output_handles_text_regions_empty_and_plain() {
        assert_eq!(
            parse_speech_json_output(r#"{"text":"","stop":"complete"}"#),
            ""
        );
        assert_eq!(
            parse_speech_json_output(r#"{"text":"  こんにちは  "}"#),
            "こんにちは"
        );
        assert_eq!(
            parse_speech_json_output(r#"{"text":"","regions":[{"text":"一行"},{"text":"二行"}]}"#),
            "一行\n二行"
        );
        assert_eq!(
            parse_speech_json_output("plain text output"),
            "plain text output"
        );
    }

    #[test]
    fn haas_v15_extra_args_applies_only_to_v15_models() {
        let dir = tempfile::tempdir().unwrap();
        let focus = dir.path().join("focus.wav");
        std::fs::write(&focus, b"RIFF0000WAVE").unwrap();

        let cfg = json!({
            "whisper": {
                "transcriptMode": "intended",
                "focusVoicePath": focus.to_string_lossy()
            }
        });

        let v10 = haas_v15_extra_args(
            "haas-ja-v1.0-q8_0",
            Path::new("Haas-616M-ja-v1.0-Q8_0.gguf"),
            &cfg,
        );
        assert!(v10.is_empty());

        let v15 = haas_v15_extra_args(
            "haas-ja-v1.5-q8_0",
            Path::new("Haas-629M-ja-v1.5-Q8_0.gguf"),
            &cfg,
        );
        assert_eq!(
            v15,
            vec![
                "--transcript-mode".to_string(),
                "intended".to_string(),
                "--add-voice".to_string(),
                format!("focus={}", focus.to_string_lossy()),
                "--voice".to_string(),
                "focus".to_string(),
            ]
        );
    }

    #[test]
    fn build_speech_cpp_args_respects_device_addons_and_threads() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("silero-vad-309K-v6.2-F32.gguf"), b"vad").unwrap();
        std::fs::write(
            dir.path().join("Nemotron-3-Diarization-99M-Q8_0.gguf"),
            b"dz",
        )
        .unwrap();
        let model = dir.path().join("Haas-629M-ja-v1.5-Q8_0.gguf");
        let input = dir.path().join("in.wav");
        let cfg = json!({
            "whisper": {
                "diarize": true,
                "timestamps": true,
                "threads": 4,
                "transcriptMode": "verbatim"
            }
        });

        let win_args: Vec<String> = build_speech_cpp_args(
            dir.path(),
            "haas-ja-v1.5-q8_0",
            &model,
            &input,
            &cfg,
            Some("cpu"),
        )
        .into_iter()
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
        assert_eq!(win_args[0], "asr");
        assert!(win_args.contains(&"--vad".to_string()));
        assert!(win_args.contains(&"--diarize".to_string()));
        assert!(win_args.contains(&"--timestamps".to_string()));
        assert!(win_args.contains(&"--device".to_string()));
        assert!(win_args.contains(&"cpu".to_string()));
        assert!(win_args.contains(&"--threads".to_string()));
        assert!(win_args.contains(&"4".to_string()));
        assert_eq!(win_args.last().unwrap(), &input.to_string_lossy());

        let mac_args: Vec<String> =
            build_speech_cpp_args(dir.path(), "haas-ja-v1.5-q8_0", &model, &input, &cfg, None)
                .into_iter()
                .map(|s| s.to_string_lossy().into_owned())
                .collect();
        assert!(!mac_args.contains(&"--device".to_string()));
    }

    #[test]
    fn ensure_wav_input_detects_existing_wav_without_ffmpeg() {
        let dir = tempfile::tempdir().unwrap();
        let wav = dir.path().join("ok.wav");
        std::fs::write(&wav, b"RIFF\x24\x00\x00\x00WAVEfmt ").unwrap();

        let (out_path, guard, ready) =
            ensure_wav_input_if_needed(&wav, None, Duration::from_secs(5));
        assert_eq!(out_path, wav);
        assert!(guard.is_none());
        assert!(ready);

        let webm = dir.path().join("clip.webm");
        std::fs::write(&webm, b"\x1a\x45\xdf\xa3").unwrap();
        let (out_path2, guard2, ready2) =
            ensure_wav_input_if_needed(&webm, None, Duration::from_secs(5));
        assert_eq!(out_path2, webm);
        assert!(guard2.is_none());
        assert!(!ready2);
    }

    #[test]
    fn speech_runtime_locks_provides_independent_locks_and_monotonic_seq() {
        let locks = SpeechRuntimeLocks::new();
        {
            let mut active = locks.active_install_req_id().lock().unwrap();
            assert!(active.is_none());
            *active = Some("req-1".to_string());
        }
        assert_eq!(
            locks.active_install_req_id().lock().unwrap().as_deref(),
            Some("req-1")
        );
        let _stt_guard = locks.local_stt_lock().lock().unwrap();
        assert!(locks.local_stt_lock().try_lock().is_err());
        assert_eq!(locks.next_temp_audio_seq(), 0);
        assert_eq!(locks.next_temp_audio_seq(), 1);
    }
}
