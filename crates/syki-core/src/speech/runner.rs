//! Local `speech.cpp` runner helpers: JSON output parsing, CLI argument assembly,
//! subprocess timeout execution, and WAV input normalization via `ffmpeg`.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::Value;

use crate::speech::temp_file::TempFileGuard;
use crate::speech::vocabulary::{format_custom_vocabulary_csv, parse_custom_vocabulary};

static TRANSCODE_WORK_DIR_SEQ: AtomicU64 = AtomicU64::new(0);
const MAX_WORK_DIR_ATTEMPTS: usize = 32;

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

/// Identifies Chibi ASR v2 from its catalog ID, standard GGUF filename, or `speech info` JSON sidecar.
pub fn is_chibi_asr_v2_model(model_id: &str, model_path: &Path) -> bool {
    if model_id.starts_with("chibi-asr-v2") {
        return true;
    }
    let filename = model_path
        .file_name()
        .map(|name| name.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if filename.contains("chibi-asr") && filename.contains("v2") {
        return true;
    }

    let mut sidecar = model_path.as_os_str().to_os_string();
    sidecar.push(".json");
    let sidecar = PathBuf::from(sidecar);
    const MAX_MODEL_INFO_BYTES: u64 = 64 * 1024;
    let Ok(metadata) = std::fs::metadata(&sidecar) else {
        return false;
    };
    if metadata.len() == 0 || metadata.len() > MAX_MODEL_INFO_BYTES {
        return false;
    }
    let Ok(raw) = std::fs::read_to_string(sidecar) else {
        return false;
    };
    let Ok(info) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    let has_chibi = ["architecture", "name", "basename"].iter().any(|key| {
        info.get(key)
            .and_then(Value::as_str)
            .is_some_and(|value| value.to_ascii_lowercase().contains("chibi-asr"))
    });
    let has_v2 = ["architecture", "name", "version"].iter().any(|key| {
        info.get(key)
            .and_then(Value::as_str)
            .is_some_and(|value| value.to_ascii_lowercase().contains("v2"))
    });
    has_chibi && has_v2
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
    let is_chibi = is_chibi_asr_v2_model(model_id, model_path);
    if has_vad {
        args.push(OsString::from("--vad"));
        args.push(vad.into_os_string());
    }
    if is_chibi && !has_vad {
        args.push(OsString::from("--decoding"));
        args.push(OsString::from("greedy"));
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

/// Builds the CLI argument vector for `whisper-cli.exe` (whisper.cpp).
///
/// Appends `--prompt <csv>` when `customVocabulary` contains sanitized terms,
/// and omits `--prompt` when empty.
pub fn build_whisper_cli_args(
    model_path: &Path,
    input_path: &Path,
    lang: &str,
    threads: u64,
    cfg: &Value,
) -> Vec<OsString> {
    let mut args: Vec<OsString> = vec![
        OsString::from("-m"),
        model_path.as_os_str().to_os_string(),
        OsString::from("-f"),
        input_path.as_os_str().to_os_string(),
        OsString::from("-l"),
        OsString::from(lang),
        OsString::from("--no-timestamps"),
    ];
    if threads > 0 {
        args.push(OsString::from("-t"));
        args.push(OsString::from(threads.to_string()));
    }
    let vocab = parse_custom_vocabulary(cfg);
    if !vocab.is_empty() {
        args.push(OsString::from("--prompt"));
        args.push(OsString::from(format_custom_vocabulary_csv(&vocab)));
    }
    args
}

fn format_timeout_duration(timeout: Duration) -> String {
    if timeout.as_secs() > 0 {
        format!("{}s", timeout.as_secs())
    } else {
        format!("{}ms", timeout.as_millis())
    }
}

/// Runs `cmd` with optional stdin bytes written on a background thread and piped
/// stdout/stderr drained on background threads, killing the process if it does not
/// finish within `timeout`.
pub fn run_command_with_timeout_and_stdin(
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

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("{label} spawn failed: {e}"))?;

    let stdin_handle = stdin_bytes.map(|bytes| {
        let payload = bytes.to_vec();
        let stdin_pipe = child.stdin.take();
        std::thread::spawn(move || {
            if let Some(mut w) = stdin_pipe {
                let _ = w.write_all(&payload);
            }
        })
    });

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
    if let Some(handle) = stdin_handle {
        let _ = handle.join();
    }
    let stdout = stdout_handle.join().unwrap_or_default();
    let stderr = stderr_handle.join().unwrap_or_default();
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

/// Runs `cmd` with piped stdout/stderr drained on background threads and kills the process
/// if it does not finish within `timeout`.
pub fn run_command_with_timeout(
    cmd: &mut Command,
    timeout: Duration,
    label: &str,
) -> Result<std::process::Output, String> {
    run_command_with_timeout_and_stdin(cmd, None, timeout, label)
}

/// Returns `true` if `path` starts with a 12-byte `RIFF....WAVE` header.
pub fn is_riff_wav_file(path: &Path) -> bool {
    std::fs::File::open(path)
        .ok()
        .and_then(|mut f| {
            use std::io::Read;
            let mut hdr = [0u8; 12];
            f.read_exact(&mut hdr).ok()?;
            Some(&hdr[0..4] == b"RIFF" && &hdr[8..12] == b"WAVE")
        })
        .unwrap_or(false)
}

/// Creates a process-unique, owner-only (`0o700` on Unix) temporary working directory
/// under `std::env::temp_dir()` with the given `prefix` (e.g. `"syki-ffmpeg"` or
/// `"syki-afconvert"`), retrying on `AlreadyExists` and verifying `symlink_metadata`.
pub fn create_isolated_work_dir(prefix: &str) -> Result<PathBuf, String> {
    let base = std::env::temp_dir();
    let pid = std::process::id();
    for _ in 0..MAX_WORK_DIR_ATTEMPTS {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seq = TRANSCODE_WORK_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = base.join(format!("{prefix}-{pid}-{nanos}-{seq}"));

        let create_res = {
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                std::fs::DirBuilder::new().mode(0o700).create(&dir)
            }
            #[cfg(not(unix))]
            {
                std::fs::create_dir(&dir)
            }
        };

        match create_res {
            Ok(()) => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::{MetadataExt, PermissionsExt};
                    if let Err(err) =
                        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
                    {
                        let _ = std::fs::remove_dir_all(&dir);
                        return Err(err.to_string());
                    }
                    let current_uid = unsafe { libc::geteuid() };
                    match std::fs::symlink_metadata(&dir) {
                        Ok(meta)
                            if !meta.file_type().is_symlink()
                                && meta.is_dir()
                                && meta.uid() == current_uid
                                && (meta.permissions().mode() & 0o077) == 0 => {}
                        _ => {
                            let _ = std::fs::remove_dir_all(&dir);
                            return Err(format!(
                                "failed to verify private {prefix} temp directory"
                            ));
                        }
                    }
                }
                return Ok(dir);
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err.to_string()),
        }
    }
    Err(format!(
        "failed to create isolated {prefix} temporary directory"
    ))
}

/// Runs a caller-supplied transcoder command targeting an isolated `input16k.wav` file
/// inside a private working directory, returning `(wav_path, TempFileGuard)` on success.
///
/// Verifies that the output exists as a non-symlink regular file with a valid RIFF/WAVE
/// header and enforces `0o600` permissions on Unix. Any failure drops the guard and
/// cleans up the temporary directory.
pub fn transcode_to_isolated_wav<F>(
    work_dir_prefix: &str,
    label: &str,
    timeout: Duration,
    build_cmd: F,
) -> Option<(PathBuf, TempFileGuard)>
where
    F: FnOnce(&Path) -> Command,
{
    let work_dir = create_isolated_work_dir(work_dir_prefix).ok()?;
    let tmp_wav = work_dir.join("input16k.wav");
    let tmp_guard = TempFileGuard::with_cleanup_dir(tmp_wav.clone(), work_dir);
    let mut cmd = build_cmd(&tmp_wav);
    let ok = run_command_with_timeout(&mut cmd, timeout, label)
        .map(|out| out.status.success())
        .unwrap_or(false);
    let output_valid = ok
        && std::fs::symlink_metadata(&tmp_wav)
            .map(|m| !m.file_type().is_symlink() && m.is_file())
            .unwrap_or(false)
        && is_riff_wav_file(&tmp_wav);
    if output_valid {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if std::fs::set_permissions(&tmp_wav, std::fs::Permissions::from_mode(0o600)).is_err() {
                drop(tmp_guard);
                return None;
            }
        }
        Some((tmp_wav, tmp_guard))
    } else {
        drop(tmp_guard);
        None
    }
}

/// Ensures `audio_path` is a RIFF/WAVE file, transcoding via `ffmpeg_bin` to 16kHz mono PCM16
/// if needed. Returns `(effective_path, optional_temp_guard, wav_ready)`.
pub fn ensure_wav_input_if_needed(
    audio_path: &Path,
    ffmpeg_bin: Option<&Path>,
    timeout: Duration,
) -> (PathBuf, Option<TempFileGuard>, bool) {
    if is_riff_wav_file(audio_path) {
        return (audio_path.to_path_buf(), None, true);
    }
    let Some(ffmpeg_path) = ffmpeg_bin else {
        return (audio_path.to_path_buf(), None, false);
    };
    if let Some((tmp_wav, tmp_guard)) =
        transcode_to_isolated_wav("syki-ffmpeg", "ffmpeg", timeout, |tmp_wav| {
            let mut cmd = Command::new(ffmpeg_path);
            cmd.arg("-loglevel")
                .arg("error")
                .arg("-i")
                .arg(audio_path)
                .arg("-vn")
                .arg("-ar")
                .arg("16000")
                .arg("-ac")
                .arg("1")
                .arg("-c:a")
                .arg("pcm_s16le")
                .arg(tmp_wav);
            cmd
        })
    {
        (tmp_wav, Some(tmp_guard), true)
    } else {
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
    fn chibi_model_detection_handles_custom_paths_and_info_sidecars() {
        let dir = tempfile::tempdir().unwrap();
        let filename_model = dir.path().join("chibi-asr-25M-v2-Q8_0.gguf");
        assert!(is_chibi_asr_v2_model("custom-path", &filename_model));

        let metadata_model = dir.path().join("custom-local-model.gguf");
        let mut sidecar = metadata_model.as_os_str().to_os_string();
        sidecar.push(".json");
        std::fs::write(
            PathBuf::from(sidecar),
            r#"{"architecture":"chibi-asr-v2","version":"v2"}"#,
        )
        .unwrap();
        assert!(is_chibi_asr_v2_model("custom-url", &metadata_model));
        assert!(!is_chibi_asr_v2_model(
            "custom-path",
            Path::new("custom-haas.gguf")
        ));
    }

    #[test]
    fn chibi_asr_uses_greedy_decoding_without_vad_and_default_with_vad() {
        let dir = tempfile::tempdir().unwrap();
        let model = dir.path().join("chibi-asr-25M-v2-Q8_0.gguf");
        let input = dir.path().join("in.wav");

        let without_vad: Vec<String> = build_speech_cpp_args(
            dir.path(),
            "chibi-asr-v2-q8_0",
            &model,
            &input,
            &json!({}),
            Some("cpu"),
        )
        .into_iter()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
        let decoding_index = without_vad
            .iter()
            .position(|arg| arg == "--decoding")
            .expect("Chibi without VAD must use greedy decoding to avoid silence interjections");
        assert_eq!(without_vad[decoding_index + 1], "greedy");
        assert!(!without_vad.contains(&"--vad".to_string()));

        let vad = dir.path().join("silero-vad-309K-v6.2-F32.gguf");
        std::fs::write(&vad, b"vad").unwrap();
        let with_vad: Vec<String> = build_speech_cpp_args(
            dir.path(),
            "chibi-asr-v2-q8_0",
            &model,
            &input,
            &json!({}),
            Some("cpu"),
        )
        .into_iter()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
        assert!(with_vad.contains(&"--vad".to_string()));
        assert!(!with_vad.contains(&"--decoding".to_string()));
        std::fs::remove_file(&vad).unwrap();

        let custom_path_args: Vec<String> = build_speech_cpp_args(
            dir.path(),
            "custom-path",
            &model,
            &input,
            &json!({}),
            Some("cpu"),
        )
        .into_iter()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
        assert!(custom_path_args.contains(&"greedy".to_string()));

        let custom_url_model = dir.path().join("opaque-model.gguf");
        let mut sidecar = custom_url_model.as_os_str().to_os_string();
        sidecar.push(".json");
        std::fs::write(PathBuf::from(sidecar), r#"{"architecture":"chibi-asr-v2"}"#).unwrap();
        let custom_url_args: Vec<String> = build_speech_cpp_args(
            dir.path(),
            "custom-url",
            &custom_url_model,
            &input,
            &json!({}),
            Some("cpu"),
        )
        .into_iter()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
        assert!(custom_url_args.contains(&"greedy".to_string()));
    }

    #[test]
    fn build_speech_cpp_args_does_not_emit_unsupported_vocabulary_flags() {
        let dir = tempfile::tempdir().unwrap();
        let model = dir.path().join("Haas-629M-ja-v1.5-Q8_0.gguf");
        let input = dir.path().join("in.wav");
        let cfg = json!({
            "customVocabulary": ["syki", "山田太郎", "BigQuery"],
            "whisper": { "threads": 2 }
        });

        for device in [Some("cpu"), None] {
            let args: Vec<String> = build_speech_cpp_args(
                dir.path(),
                "haas-ja-v1.5-q8_0",
                &model,
                &input,
                &cfg,
                device,
            )
            .into_iter()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
            assert!(!args.iter().any(|a| a == "--prompt" || a.contains("vocab")));
        }
    }

    #[test]
    fn build_whisper_cli_args_passes_prompt_only_when_vocabulary_is_non_empty() {
        let model = Path::new("ggml-model.bin");
        let input = Path::new("clip.wav");

        let empty_args: Vec<String> = build_whisper_cli_args(
            model,
            input,
            "ja",
            4,
            &json!({"customVocabulary": ["", "   ", "\r\n"]}),
        )
        .into_iter()
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
        assert!(!empty_args.contains(&"--prompt".to_string()));
        assert_eq!(
            empty_args,
            vec![
                "-m",
                "ggml-model.bin",
                "-f",
                "clip.wav",
                "-l",
                "ja",
                "--no-timestamps",
                "-t",
                "4"
            ]
        );

        let vocab_args: Vec<String> = build_whisper_cli_args(
            model,
            input,
            "ja",
            0,
            &json!({"customVocabulary": ["  syki ", "syki", "山田太郎\n", "BigQuery\x00"]}),
        )
        .into_iter()
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
        assert_eq!(
            vocab_args,
            vec![
                "-m",
                "ggml-model.bin",
                "-f",
                "clip.wav",
                "-l",
                "ja",
                "--no-timestamps",
                "--prompt",
                "syki, 山田太郎, BigQuery"
            ]
        );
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

    #[cfg(unix)]
    #[test]
    fn ensure_wav_input_isolates_output_from_predictable_sibling_symlink_and_enforces_permissions()
    {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let src_guard = crate::speech::voice_cache::save_audio_bytes_to_temp(
            dir.path(),
            b"OggS_MARKER_AUDIO_BYTES",
            "audio/ogg",
        )
        .unwrap();

        let canary_path = dir.path().join("canary.txt");
        std::fs::write(&canary_path, "ORIGINAL_CANARY_CONTENT").unwrap();
        let predictable_wav = src_guard.path().with_extension("tmp16k.wav");
        std::os::unix::fs::symlink(&canary_path, &predictable_wav).unwrap();

        let args_log = dir.path().join("ffmpeg-args.txt");
        let stub_ffmpeg = dir.path().join("stub-ffmpeg.sh");
        let script = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"{}\"\nfor last; do true; done\nprintf 'RIFF0000WAVEfmt ' > \"$last\"\n",
            args_log.display()
        );
        std::fs::write(&stub_ffmpeg, script).unwrap();
        std::fs::set_permissions(&stub_ffmpeg, std::fs::Permissions::from_mode(0o700)).unwrap();

        let (out_path, out_dir) = {
            let (out_path, guard, ready) = ensure_wav_input_if_needed(
                src_guard.path(),
                Some(&stub_ffmpeg),
                Duration::from_secs(5),
            );
            assert!(ready, "stub ffmpeg transcode should succeed");
            let guard = guard.expect("transcoded wav must return TempFileGuard");
            assert_eq!(guard.path(), out_path.as_path());
            assert_ne!(out_path, predictable_wav);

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
            assert_eq!(dir_mode, 0o700, "ffmpeg work dir must be 0700");
            assert_eq!(file_mode, 0o600, "transcoded wav must be 0600");

            let logged_args = std::fs::read_to_string(&args_log).unwrap();
            assert!(
                !logged_args.lines().any(|line| line == "-y"),
                "ffmpeg must not be invoked with -y"
            );

            (out_path, out_dir)
        };

        assert_eq!(
            std::fs::read_to_string(&canary_path).unwrap(),
            "ORIGINAL_CANARY_CONTENT",
            "pre-existing sibling symlink target must not be overwritten"
        );
        assert!(!out_path.exists(), "transcoded wav must be deleted on drop");
        assert!(
            !out_dir.exists(),
            "isolated ffmpeg work dir must be deleted on drop"
        );
    }

    #[cfg(unix)]
    #[test]
    fn ensure_wav_input_cleans_up_isolated_dir_on_ffmpeg_failure() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("clip.ogg");
        std::fs::write(&src, b"OggS_FAIL_CASE").unwrap();

        let recorded_out = dir.path().join("recorded-out.txt");
        let failing_ffmpeg = dir.path().join("failing-ffmpeg.sh");
        let script = format!(
            "#!/bin/sh\nfor last; do true; done\nprintf '%s' \"$last\" > \"{}\"\nprintf 'partial' > \"$last\"\nexit 1\n",
            recorded_out.display()
        );
        std::fs::write(&failing_ffmpeg, script).unwrap();
        std::fs::set_permissions(&failing_ffmpeg, std::fs::Permissions::from_mode(0o700)).unwrap();

        let (resolved, guard, ready) =
            ensure_wav_input_if_needed(&src, Some(&failing_ffmpeg), Duration::from_secs(5));
        assert_eq!(resolved, src);
        assert!(guard.is_none());
        assert!(!ready);

        let out_path = PathBuf::from(std::fs::read_to_string(&recorded_out).unwrap());
        assert!(
            !out_path.exists(),
            "partial transcoded file must be removed on failure"
        );
        assert!(
            !out_path.parent().unwrap().exists(),
            "isolated ffmpeg work dir must be removed on failure"
        );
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

    #[test]
    fn format_timeout_duration_formats_seconds_and_subsecond_millis() {
        assert_eq!(format_timeout_duration(Duration::from_secs(30)), "30s");
        assert_eq!(format_timeout_duration(Duration::from_secs(1)), "1s");
        assert_eq!(format_timeout_duration(Duration::from_millis(250)), "250ms");
        assert_eq!(format_timeout_duration(Duration::from_millis(5)), "5ms");
    }

    #[test]
    fn is_riff_wav_file_validates_12_byte_header() {
        let dir = tempfile::tempdir().unwrap();

        let valid = dir.path().join("valid.wav");
        std::fs::write(&valid, b"RIFF\x24\x00\x00\x00WAVEfmt ").unwrap();
        assert!(is_riff_wav_file(&valid));

        let short = dir.path().join("short.wav");
        std::fs::write(&short, b"RIFF0000WAV").unwrap();
        assert!(!is_riff_wav_file(&short));

        let wrong_magic = dir.path().join("wrong.wav");
        std::fs::write(&wrong_magic, b"RIFF0000AVI ").unwrap();
        assert!(!is_riff_wav_file(&wrong_magic));

        let missing = dir.path().join("missing.wav");
        assert!(!is_riff_wav_file(&missing));
    }

    #[test]
    fn create_isolated_work_dir_creates_unique_private_directories() {
        let d1 = create_isolated_work_dir("syki-test-dir").unwrap();
        let d2 = create_isolated_work_dir("syki-test-dir").unwrap();
        assert_ne!(d1, d2);
        assert!(d1
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("syki-test-dir-"));
        assert!(d1.is_dir());
        assert!(d2.is_dir());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let meta = std::fs::symlink_metadata(&d1).unwrap();
            assert!(!meta.file_type().is_symlink());
            assert_eq!(meta.permissions().mode() & 0o777, 0o700);
        }

        let _ = std::fs::remove_dir_all(&d1);
        let _ = std::fs::remove_dir_all(&d2);
    }

    #[cfg(unix)]
    #[test]
    fn run_command_with_timeout_and_stdin_pipes_bytes_and_handles_subsecond_timeout() {
        let mut cat_cmd = Command::new("/bin/cat");
        let out = run_command_with_timeout_and_stdin(
            &mut cat_cmd,
            Some(b"header = \"x-goog-api-key: secret\"\n"),
            Duration::from_secs(5),
            "cat",
        )
        .unwrap();
        assert!(out.status.success());
        assert_eq!(out.stdout, b"header = \"x-goog-api-key: secret\"\n");

        // Passing None attaches /dev/null so cat exits immediately with empty stdout.
        let mut null_cmd = Command::new("/bin/cat");
        let null_out =
            run_command_with_timeout(&mut null_cmd, Duration::from_secs(5), "cat").unwrap();
        assert!(null_out.status.success());
        assert!(null_out.stdout.is_empty());

        // Sub-second timeout clamps poll sleep to remaining duration and formats in ms.
        let mut sleep_cmd = Command::new("/bin/sh");
        sleep_cmd.args(["-c", "sleep 5"]);
        let started = Instant::now();
        let err = run_command_with_timeout_and_stdin(
            &mut sleep_cmd,
            None,
            Duration::from_millis(10),
            "sleeper",
        )
        .expect_err("sleeping subprocess should time out");
        let elapsed = started.elapsed();
        assert_eq!(err, "sleeper timed out after 10ms");
        assert!(
            elapsed < Duration::from_secs(1),
            "sub-second timeout should clamp polling and return promptly, took {elapsed:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn ensure_wav_input_rejects_and_cleans_up_non_riff_transcoder_output() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("clip.webm");
        std::fs::write(&src, b"\x1a\x45\xdf\xa3").unwrap();

        let recorded_out = dir.path().join("recorded-out.txt");
        let bogus_ffmpeg = dir.path().join("bogus-ffmpeg.sh");
        let script = format!(
            "#!/bin/sh\nfor last; do true; done\nprintf '%s' \"$last\" > \"{}\"\nprintf 'NOT_A_WAV_FILE_CONTENT' > \"$last\"\nexit 0\n",
            recorded_out.display()
        );
        std::fs::write(&bogus_ffmpeg, script).unwrap();
        std::fs::set_permissions(&bogus_ffmpeg, std::fs::Permissions::from_mode(0o700)).unwrap();

        let (resolved, guard, ready) =
            ensure_wav_input_if_needed(&src, Some(&bogus_ffmpeg), Duration::from_secs(5));
        assert_eq!(resolved, src);
        assert!(guard.is_none());
        assert!(!ready, "non-RIFF transcoder output must be rejected");

        let out_path = PathBuf::from(std::fs::read_to_string(&recorded_out).unwrap());
        assert!(
            !out_path.exists(),
            "non-RIFF output file must be removed when rejected"
        );
        assert!(
            !out_path.parent().unwrap().exists(),
            "isolated work dir must be removed when non-RIFF output is rejected"
        );
    }
}
