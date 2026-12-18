//! Meeting Recording via Windows WASAPI Loopback + Mic capture (#15).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use syki_core::rpc::RpcEvent;
use syki_core::storage::atomic::write_atomic_bytes;
use windows::core::{GUID, HRESULT};
use windows::Win32::Media::Audio::{
    eCapture, eConsole, eRender, IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator,
    MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_E_DEVICE_INVALIDATED,
    AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, AUDCLNT_S_BUFFER_EMPTY, WAVEFORMATEX,
    WAVEFORMATEXTENSIBLE, WAVE_FORMAT_PCM,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED,
};

use crate::rpc_dispatch::EventSender;
use crate::speech;

/// Mixes loopback + microphone `f32` streams into a 16kHz mono PCM16 WAV byte vector.
pub fn mix_streams_to_wav_16k(
    loopback: &[f32],
    loopback_rate: u32,
    loopback_channels: u16,
    mic: &[f32],
    mic_rate: u32,
    mic_channels: u16,
) -> Vec<u8> {
    let lb_16k = speech::resample_f32_to_mono_16k_i16(loopback, loopback_rate, loopback_channels);
    let mic_16k = speech::resample_f32_to_mono_16k_i16(mic, mic_rate, mic_channels);
    let len = lb_16k.len().max(mic_16k.len());
    let mut mixed = Vec::with_capacity(len);
    for i in 0..len {
        let a = lb_16k.get(i).copied().unwrap_or(0) as i32;
        let b = mic_16k.get(i).copied().unwrap_or(0) as i32;
        let sum = ((a + b) / if a != 0 && b != 0 { 2 } else { 1 }).clamp(-32768, 32767) as i16;
        mixed.push(sum);
    }
    speech::encode_wav_pcm16(&mixed, 16_000, 1)
}

/// Probes Windows WASAPI default render (loopback) and capture (mic) endpoints.
pub fn probe_wasapi_endpoints() -> Value {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let enumerator: Result<IMMDeviceEnumerator, _> =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL);
        let Ok(enum_iface) = enumerator else {
            return json!({
                "microphone": { "ok": false, "error": "MMDeviceEnumerator unavailable" },
                "system": { "ok": false, "error": "MMDeviceEnumerator unavailable" },
                "loopbackReady": false,
                "micReady": false,
                "error": "MMDeviceEnumerator unavailable"
            });
        };
        let loopback_res = enum_iface.GetDefaultAudioEndpoint(eRender, eConsole);
        let mic_res = enum_iface.GetDefaultAudioEndpoint(eCapture, eConsole);
        let loopback_ready = loopback_res.is_ok();
        let mic_ready = mic_res.is_ok();
        let mic_err = mic_res.err().map(|e| e.to_string()).unwrap_or_default();
        let sys_err = loopback_res
            .err()
            .map(|e| e.to_string())
            .unwrap_or_default();
        json!({
            "microphone": { "ok": mic_ready, "error": mic_err },
            "system": { "ok": loopback_ready, "error": sys_err },
            "loopbackReady": loopback_ready,
            "micReady": mic_ready,
            "error": ""
        })
    }
}

/// Startup readiness status for the loopback and microphone WASAPI capture streams.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MeetingStartInfo {
    pub loopback: bool,
    pub microphone: bool,
    pub loopback_error: String,
    pub microphone_error: String,
}

impl MeetingStartInfo {
    pub fn to_json(&self) -> Value {
        json!({
            "loopback": self.loopback,
            "microphone": self.microphone,
            "loopbackError": self.loopback_error,
            "microphoneError": self.microphone_error,
        })
    }
}

const STREAM_INIT_TIMEOUT: Duration = Duration::from_secs(5);
const WAVE_FORMAT_PCM_TAG: u16 = WAVE_FORMAT_PCM as u16;
const WAVE_FORMAT_IEEE_FLOAT_TAG: u16 = 0x0003;
const WAVE_FORMAT_EXTENSIBLE_TAG: u16 = 0xFFFE;
const KSDATAFORMAT_SUBTYPE_PCM: GUID = GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);
const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: GUID =
    GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WasapiSampleFormat {
    Float32,
    Pcm16,
    Pcm24,
    Pcm32,
}

impl WasapiSampleFormat {
    fn bytes_per_sample(self) -> usize {
        match self {
            Self::Float32 | Self::Pcm32 => 4,
            Self::Pcm24 => 3,
            Self::Pcm16 => 2,
        }
    }
}

fn parse_wasapi_sample_format(
    format_tag: u16,
    bits_per_sample: u16,
    subformat: Option<GUID>,
) -> Result<WasapiSampleFormat, String> {
    match format_tag {
        WAVE_FORMAT_IEEE_FLOAT_TAG => match bits_per_sample {
            32 => Ok(WasapiSampleFormat::Float32),
            _ => Err(format!(
                "unsupported WASAPI IEEE float bit depth: {bits_per_sample}"
            )),
        },
        WAVE_FORMAT_PCM_TAG => match bits_per_sample {
            16 => Ok(WasapiSampleFormat::Pcm16),
            24 => Ok(WasapiSampleFormat::Pcm24),
            32 => Ok(WasapiSampleFormat::Pcm32),
            _ => Err(format!(
                "unsupported WASAPI PCM bit depth: {bits_per_sample}"
            )),
        },
        WAVE_FORMAT_EXTENSIBLE_TAG => match subformat {
            Some(sub) if sub == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT => match bits_per_sample {
                32 => Ok(WasapiSampleFormat::Float32),
                _ => Err(format!(
                    "unsupported WASAPI extensible IEEE float bit depth: {bits_per_sample}"
                )),
            },
            Some(sub) if sub == KSDATAFORMAT_SUBTYPE_PCM => match bits_per_sample {
                16 => Ok(WasapiSampleFormat::Pcm16),
                24 => Ok(WasapiSampleFormat::Pcm24),
                32 => Ok(WasapiSampleFormat::Pcm32),
                _ => Err(format!(
                    "unsupported WASAPI extensible PCM bit depth: {bits_per_sample}"
                )),
            },
            Some(sub) => Err(format!(
                "unsupported WAVEFORMATEXTENSIBLE subformat: {sub:?} ({bits_per_sample}-bit)"
            )),
            None => Err("WAVEFORMATEXTENSIBLE missing subformat extension".to_string()),
        },
        other => Err(format!(
            "unsupported WASAPI wave format tag: 0x{other:04x} ({bits_per_sample}-bit)"
        )),
    }
}

fn decode_wasapi_packet(
    format: WasapiSampleFormat,
    data: Option<&[u8]>,
    total_samples: usize,
    buf_flags: u32,
    out: &mut Vec<f32>,
) {
    if total_samples == 0 {
        return;
    }
    if (buf_flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)) != 0 {
        out.resize(out.len() + total_samples, 0.0);
        return;
    }
    let Some(bytes) = data else {
        return;
    };
    let stride = format.bytes_per_sample();
    let count = total_samples.min(bytes.len() / stride);
    out.reserve(count);
    match format {
        WasapiSampleFormat::Float32 => {
            for &chunk in bytes.as_chunks::<4>().0.iter().take(count) {
                out.push(f32::from_le_bytes(chunk));
            }
        }
        WasapiSampleFormat::Pcm16 => {
            for &chunk in bytes.as_chunks::<2>().0.iter().take(count) {
                let s = i16::from_le_bytes(chunk);
                out.push((s as f32) / 32768.0);
            }
        }
        WasapiSampleFormat::Pcm24 => {
            for &chunk in bytes.as_chunks::<3>().0.iter().take(count) {
                let raw = i32::from_le_bytes([0, chunk[0], chunk[1], chunk[2]]) >> 8;
                out.push((raw as f32) / 8_388_608.0);
            }
        }
        WasapiSampleFormat::Pcm32 => {
            for &chunk in bytes.as_chunks::<4>().0.iter().take(count) {
                let s = i32::from_le_bytes(chunk);
                out.push((s as f64 / 2_147_483_648.0) as f32);
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CaptureLoopAction {
    Continue,
    Exit,
}

fn is_fatal_capture_error(hr: HRESULT) -> bool {
    if hr == AUDCLNT_S_BUFFER_EMPTY {
        return false;
    }
    hr == AUDCLNT_E_DEVICE_INVALIDATED || hr.is_err()
}

const LOOPBACK_SILENCE_GAP_MS: u128 = 250;
const LOOPBACK_JITTER_MARGIN_MS: u128 = 50;

/// Appends zero-filled silence when WASAPI loopback pauses packet delivery during playback silence,
/// keeping the loopback timeline aligned with real elapsed time across silent gaps.
fn pad_loopback_silence_gap(samples: &mut Vec<f32>, rate: u32, channels: u16, gap: Duration) {
    if rate == 0 || channels == 0 {
        return;
    }
    let gap_ms = gap.as_millis();
    if gap_ms <= LOOPBACK_SILENCE_GAP_MS {
        return;
    }
    let pad_ms = gap_ms.saturating_sub(LOOPBACK_JITTER_MARGIN_MS);
    let pad_frames = ((pad_ms * (rate as u128)) / 1000) as usize;
    let pad_samples = pad_frames.saturating_mul(channels as usize);
    if pad_samples > 0 {
        samples.resize(samples.len().saturating_add(pad_samples), 0.0);
    }
}

fn drain_capture_packets<FNext, FRead>(
    mut next_packet_size: FNext,
    mut read_packet: FRead,
) -> CaptureLoopAction
where
    FNext: FnMut() -> windows::core::Result<u32>,
    FRead: FnMut() -> windows::core::Result<()>,
{
    loop {
        match next_packet_size() {
            Ok(0) => return CaptureLoopAction::Continue,
            Ok(_) => {}
            Err(e) => {
                return if is_fatal_capture_error(e.code()) {
                    CaptureLoopAction::Exit
                } else {
                    CaptureLoopAction::Continue
                };
            }
        }
        if let Err(e) = read_packet() {
            return if is_fatal_capture_error(e.code()) {
                CaptureLoopAction::Exit
            } else {
                CaptureLoopAction::Continue
            };
        }
    }
}

pub(crate) fn capture_wasapi_stream(
    is_loopback: bool,
    stop: Arc<AtomicBool>,
    out_samples: Arc<Mutex<Vec<f32>>>,
    out_rate: Arc<Mutex<u32>>,
    out_channels: Arc<Mutex<u16>>,
    ready_tx: Option<mpsc::SyncSender<Result<(), String>>>,
) {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let enumerator: IMMDeviceEnumerator =
            match CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) {
                Ok(e) => e,
                Err(e) => {
                    if let Some(tx) = ready_tx {
                        let _ = tx.send(Err(format!("MMDeviceEnumerator unavailable: {e}")));
                    }
                    return;
                }
            };
        let flow = if is_loopback { eRender } else { eCapture };
        let device = match enumerator.GetDefaultAudioEndpoint(flow, eConsole) {
            Ok(d) => d,
            Err(e) => {
                if let Some(tx) = ready_tx {
                    let _ = tx.send(Err(format!("GetDefaultAudioEndpoint failed: {e}")));
                }
                return;
            }
        };
        let client: IAudioClient = match device.Activate(CLSCTX_ALL, None) {
            Ok(c) => c,
            Err(e) => {
                if let Some(tx) = ready_tx {
                    let _ = tx.send(Err(format!("IAudioClient activate failed: {e}")));
                }
                return;
            }
        };
        let fmt_ptr = match client.GetMixFormat() {
            Ok(p) => p,
            Err(e) => {
                if let Some(tx) = ready_tx {
                    let _ = tx.send(Err(format!("GetMixFormat failed: {e}")));
                }
                return;
            }
        };
        let fmt: WAVEFORMATEX = std::ptr::read_unaligned(fmt_ptr);
        let format_tag = fmt.wFormatTag;
        let rate = fmt.nSamplesPerSec;
        let channels = fmt.nChannels;
        let bits = fmt.wBitsPerSample;
        let cb_size = fmt.cbSize;
        let ext_extra_size = std::mem::size_of::<WAVEFORMATEXTENSIBLE>()
            .saturating_sub(std::mem::size_of::<WAVEFORMATEX>());
        let subformat =
            if format_tag == WAVE_FORMAT_EXTENSIBLE_TAG && (cb_size as usize) >= ext_extra_size {
                let ext = std::ptr::read_unaligned(fmt_ptr as *const WAVEFORMATEXTENSIBLE);
                Some(ext.SubFormat)
            } else {
                None
            };
        let sample_format = match parse_wasapi_sample_format(format_tag, bits, subformat) {
            Ok(sf) => sf,
            Err(e) => {
                CoTaskMemFree(Some(fmt_ptr as *const _));
                if let Some(tx) = ready_tx {
                    let _ = tx.send(Err(e));
                }
                return;
            }
        };
        *out_rate.lock().expect("rate mutex") = rate;
        *out_channels.lock().expect("channels mutex") = channels;

        let flags = if is_loopback {
            AUDCLNT_STREAMFLAGS_LOOPBACK
        } else {
            0
        };
        let init_res = client.Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            flags,
            10_000_000,
            0,
            fmt_ptr,
            None,
        );
        CoTaskMemFree(Some(fmt_ptr as *const _));
        if let Err(e) = init_res {
            if let Some(tx) = ready_tx {
                let _ = tx.send(Err(format!("IAudioClient initialize failed: {e}")));
            }
            return;
        }
        let capture: IAudioCaptureClient = match client.GetService() {
            Ok(c) => c,
            Err(e) => {
                if let Some(tx) = ready_tx {
                    let _ = tx.send(Err(format!("IAudioCaptureClient unavailable: {e}")));
                }
                return;
            }
        };
        if stop.load(Ordering::Acquire) {
            return;
        }
        if let Err(e) = client.Start() {
            if let Some(tx) = ready_tx {
                let _ = tx.send(Err(format!("IAudioClient start failed: {e}")));
            }
            return;
        }
        if stop.load(Ordering::Acquire) {
            let _ = client.Stop();
            return;
        }

        if let Some(tx) = ready_tx {
            let _ = tx.send(Ok(()));
        }

        let mut last_packet_at = Instant::now();
        while !stop.load(Ordering::Acquire) {
            std::thread::sleep(Duration::from_millis(20));
            if stop.load(Ordering::Acquire) {
                break;
            }
            let action = drain_capture_packets(
                || capture.GetNextPacketSize(),
                || {
                    let mut data_ptr: *mut u8 = std::ptr::null_mut();
                    let mut num_frames = 0u32;
                    let mut buf_flags = 0u32;
                    capture.GetBuffer(
                        &mut data_ptr,
                        &mut num_frames,
                        &mut buf_flags,
                        None,
                        None,
                    )?;
                    let total_samples = (num_frames as usize) * (channels as usize);
                    if total_samples > 0 {
                        let is_silent = (buf_flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)) != 0;
                        let data_slice = if !is_silent && !data_ptr.is_null() {
                            let byte_len = total_samples * sample_format.bytes_per_sample();
                            Some(std::slice::from_raw_parts(data_ptr, byte_len))
                        } else {
                            None
                        };
                        let mut guard = out_samples.lock().expect("samples mutex");
                        if is_loopback {
                            pad_loopback_silence_gap(
                                &mut guard,
                                rate,
                                channels,
                                last_packet_at.elapsed(),
                            );
                        }
                        decode_wasapi_packet(
                            sample_format,
                            data_slice,
                            total_samples,
                            buf_flags,
                            &mut guard,
                        );
                        last_packet_at = Instant::now();
                    }
                    let _ = capture.ReleaseBuffer(num_frames);
                    Ok(())
                },
            );
            if action == CaptureLoopAction::Exit {
                break;
            }
        }
        let _ = client.Stop();
    }
}

struct AudioSnapshot {
    loopback: Vec<f32>,
    loopback_rate: u32,
    loopback_channels: u16,
    mic: Vec<f32>,
    mic_rate: u32,
    mic_channels: u16,
}

fn emit_voice_result(
    sender: Option<EventSender>,
    req_id: &str,
    text: &str,
    error: &str,
    cache_path: &str,
) {
    if let Some(tx) = sender {
        tx(RpcEvent {
            topic: "voice:result".to_string(),
            payload: json!({
                "reqId": req_id,
                "text": text,
                "error": error,
                "cachePath": cache_path,
                "refineErr": ""
            }),
        });
    }
}

fn transcribe_and_emit_snapshot(
    snapshot: AudioSnapshot,
    data_dir: &Path,
    req_id: &str,
    voice_config_json: &str,
    sender: Option<EventSender>,
    filename_prefix: &str,
    timestamp_fmt: &str,
) {
    let wav = mix_streams_to_wav_16k(
        &snapshot.loopback,
        snapshot.loopback_rate,
        snapshot.loopback_channels,
        &snapshot.mic,
        snapshot.mic_rate,
        snapshot.mic_channels,
    );
    let cache_dir = speech::voice_cache_dir(data_dir);
    let _ = std::fs::create_dir_all(&cache_dir);
    let stamp = chrono::Local::now().format(timestamp_fmt).to_string();
    let wav_path = cache_dir.join(format!("{filename_prefix}-{stamp}.wav"));
    let _ = write_atomic_bytes(&wav_path, &wav);

    let trimmed_cfg = voice_config_json.trim();
    let effective_cfg_json = if trimmed_cfg.is_empty() || trimmed_cfg == "{}" {
        speech::resolve_voice_profile_config(data_dir, "batch", "ja").to_string()
    } else {
        trimmed_cfg.to_string()
    };
    let (text, error, cache_out) = match speech::transcribe_cached_file_with_config(
        data_dir,
        &wav_path,
        &effective_cfg_json,
        true,
    ) {
        Ok(t) => (t, String::new(), String::new()),
        Err(e) => (String::new(), e, wav_path.to_string_lossy().into_owned()),
    };
    emit_voice_result(sender, req_id, &text, &error, &cache_out);
}

struct ActiveRecording {
    lb_stop: Arc<AtomicBool>,
    mic_stop: Arc<AtomicBool>,
    lb_samples: Arc<Mutex<Vec<f32>>>,
    lb_rate: Arc<Mutex<u32>>,
    lb_channels: Arc<Mutex<u16>>,
    mic_samples: Arc<Mutex<Vec<f32>>>,
    mic_rate: Arc<Mutex<u32>>,
    mic_channels: Arc<Mutex<u16>>,
    joins: Vec<std::thread::JoinHandle<()>>,
    _task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
}

impl ActiveRecording {
    fn stop_and_take_snapshot(self) -> AudioSnapshot {
        self.lb_stop.store(true, Ordering::Release);
        self.mic_stop.store(true, Ordering::Release);
        for j in self.joins {
            let _ = j.join();
        }

        AudioSnapshot {
            loopback: std::mem::take(&mut *self.lb_samples.lock().expect("lb mutex")),
            loopback_rate: *self.lb_rate.lock().expect("lb rate"),
            loopback_channels: *self.lb_channels.lock().expect("lb ch"),
            mic: std::mem::take(&mut *self.mic_samples.lock().expect("mic mutex")),
            mic_rate: *self.mic_rate.lock().expect("mic rate"),
            mic_channels: *self.mic_channels.lock().expect("mic ch"),
        }
    }
}

#[derive(Default)]
enum RecorderState {
    #[default]
    Idle,
    Starting {
        lb_stop: Arc<AtomicBool>,
        mic_stop: Arc<AtomicBool>,
    },
    Active(ActiveRecording),
}

enum StreamInitOutcome {
    Ready,
    Failed(String),
    TimedOut(String),
}

impl StreamInitOutcome {
    fn wait(rx: &mpsc::Receiver<Result<(), String>>, deadline: Instant, stream_name: &str) -> Self {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(remaining) {
            Ok(Ok(())) => Self::Ready,
            Ok(Err(e)) => Self::Failed(e),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                Self::TimedOut(format!("{stream_name} init timed out"))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Self::Failed(format!("{stream_name} stream exited before ready"))
            }
        }
    }

    fn is_ready(&self) -> bool {
        matches!(self, Self::Ready)
    }

    fn is_timed_out(&self) -> bool {
        matches!(self, Self::TimedOut(_))
    }

    fn error_message(&self) -> String {
        match self {
            Self::Ready => String::new(),
            Self::Failed(msg) | Self::TimedOut(msg) => msg.clone(),
        }
    }
}

struct StartingResetGuard<'a> {
    state: &'a Mutex<RecorderState>,
    lb_stop: Arc<AtomicBool>,
    mic_stop: Arc<AtomicBool>,
    armed: bool,
}

impl Drop for StartingResetGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.lb_stop.store(true, Ordering::Release);
            self.mic_stop.store(true, Ordering::Release);
            if let Ok(mut guard) = self.state.lock() {
                if matches!(
                    &*guard,
                    RecorderState::Starting { lb_stop, .. } if Arc::ptr_eq(lb_stop, &self.lb_stop)
                ) {
                    *guard = RecorderState::Idle;
                }
            }
        }
    }
}

/// Manages active WASAPI meeting recording session.
#[derive(Default)]
pub struct MeetingRecorder {
    active: Mutex<RecorderState>,
}

impl MeetingRecorder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_recording(&self) -> bool {
        matches!(
            *self.active.lock().expect("recorder mutex"),
            RecorderState::Active(_)
        )
    }

    pub fn start_with_guard(
        &self,
        task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
    ) -> Result<MeetingStartInfo, String> {
        self.start_with_spawner_timeout_and_guard(
            STREAM_INIT_TIMEOUT,
            task_guard,
            |is_loopback, stop, samples, rate, channels, ready_tx| {
                std::thread::spawn(move || {
                    capture_wasapi_stream(
                        is_loopback,
                        stop,
                        samples,
                        rate,
                        channels,
                        Some(ready_tx),
                    );
                })
            },
        )
    }

    #[cfg(test)]
    fn start_with_spawner<F>(
        &self,
        timeout: Duration,
        spawn_stream: F,
    ) -> Result<MeetingStartInfo, String>
    where
        F: FnMut(
            bool,
            Arc<AtomicBool>,
            Arc<Mutex<Vec<f32>>>,
            Arc<Mutex<u32>>,
            Arc<Mutex<u16>>,
            mpsc::SyncSender<Result<(), String>>,
        ) -> std::thread::JoinHandle<()>,
    {
        self.start_with_spawner_timeout_and_guard(timeout, None, spawn_stream)
    }

    #[cfg(test)]
    fn start_with_spawner_and_guard<F>(
        &self,
        task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
        spawn_stream: F,
    ) -> Result<MeetingStartInfo, String>
    where
        F: FnMut(
            bool,
            Arc<AtomicBool>,
            Arc<Mutex<Vec<f32>>>,
            Arc<Mutex<u32>>,
            Arc<Mutex<u16>>,
            mpsc::SyncSender<Result<(), String>>,
        ) -> std::thread::JoinHandle<()>,
    {
        self.start_with_spawner_timeout_and_guard(STREAM_INIT_TIMEOUT, task_guard, spawn_stream)
    }

    fn start_with_spawner_timeout_and_guard<F>(
        &self,
        timeout: Duration,
        task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
        mut spawn_stream: F,
    ) -> Result<MeetingStartInfo, String>
    where
        F: FnMut(
            bool,
            Arc<AtomicBool>,
            Arc<Mutex<Vec<f32>>>,
            Arc<Mutex<u32>>,
            Arc<Mutex<u16>>,
            mpsc::SyncSender<Result<(), String>>,
        ) -> std::thread::JoinHandle<()>,
    {
        let lb_stop = Arc::new(AtomicBool::new(false));
        let mic_stop = Arc::new(AtomicBool::new(false));
        {
            let mut guard = self.active.lock().expect("recorder mutex");
            if !matches!(*guard, RecorderState::Idle) {
                return Err("meeting recording already active".to_string());
            }
            *guard = RecorderState::Starting {
                lb_stop: Arc::clone(&lb_stop),
                mic_stop: Arc::clone(&mic_stop),
            };
        }
        let mut reset_guard = StartingResetGuard {
            state: &self.active,
            lb_stop: Arc::clone(&lb_stop),
            mic_stop: Arc::clone(&mic_stop),
            armed: true,
        };

        let lb_samples = Arc::new(Mutex::new(Vec::new()));
        let lb_rate = Arc::new(Mutex::new(48_000u32));
        let lb_channels = Arc::new(Mutex::new(2u16));
        let mic_samples = Arc::new(Mutex::new(Vec::new()));
        let mic_rate = Arc::new(Mutex::new(48_000u32));
        let mic_channels = Arc::new(Mutex::new(1u16));

        let (lb_tx, lb_rx) = mpsc::sync_channel(1);
        let j1 = spawn_stream(
            true,
            Arc::clone(&lb_stop),
            Arc::clone(&lb_samples),
            Arc::clone(&lb_rate),
            Arc::clone(&lb_channels),
            lb_tx,
        );

        let (mic_tx, mic_rx) = mpsc::sync_channel(1);
        let j2 = spawn_stream(
            false,
            Arc::clone(&mic_stop),
            Arc::clone(&mic_samples),
            Arc::clone(&mic_rate),
            Arc::clone(&mic_channels),
            mic_tx,
        );

        let deadline = Instant::now() + timeout;
        let lb_outcome = StreamInitOutcome::wait(&lb_rx, deadline, "loopback");
        let mic_outcome = StreamInitOutcome::wait(&mic_rx, deadline, "microphone");

        let loopback_ok = lb_outcome.is_ready();
        let mic_ok = mic_outcome.is_ready();
        let loopback_error = lb_outcome.error_message();
        let microphone_error = mic_outcome.error_message();

        if !loopback_ok {
            lb_stop.store(true, Ordering::Release);
        }
        if !mic_ok {
            mic_stop.store(true, Ordering::Release);
        }

        if !loopback_ok && !mic_ok {
            {
                let mut guard = self.active.lock().expect("recorder mutex");
                if matches!(
                    &*guard,
                    RecorderState::Starting { lb_stop: s, .. } if Arc::ptr_eq(s, &lb_stop)
                ) {
                    *guard = RecorderState::Idle;
                }
            }
            reset_guard.armed = false;
            if !lb_outcome.is_timed_out() {
                let _ = j1.join();
            }
            if !mic_outcome.is_timed_out() {
                let _ = j2.join();
            }
            return Err(format!(
                "WASAPI audio capture failed (loopback: {loopback_error}; microphone: {microphone_error})"
            ));
        }

        let mut joins = Vec::with_capacity(2);
        let mut failed_joins = Vec::with_capacity(1);
        if loopback_ok {
            joins.push(j1);
        } else if !lb_outcome.is_timed_out() {
            failed_joins.push(j1);
        }
        if mic_ok {
            joins.push(j2);
        } else if !mic_outcome.is_timed_out() {
            failed_joins.push(j2);
        }

        {
            let mut guard = self.active.lock().expect("recorder mutex");
            let still_starting = matches!(
                &*guard,
                RecorderState::Starting { lb_stop: s, .. } if Arc::ptr_eq(s, &lb_stop)
            );
            if !still_starting {
                drop(guard);
                lb_stop.store(true, Ordering::Release);
                mic_stop.store(true, Ordering::Release);
                reset_guard.armed = false;
                for j in joins.into_iter().chain(failed_joins) {
                    let _ = j.join();
                }
                return Err("meeting recording aborted during startup".to_string());
            }
            *guard = RecorderState::Active(ActiveRecording {
                lb_stop,
                mic_stop,
                lb_samples,
                lb_rate,
                lb_channels,
                mic_samples,
                mic_rate,
                mic_channels,
                joins,
                _task_guard: task_guard,
            });
        }
        reset_guard.armed = false;
        for j in failed_joins {
            let _ = j.join();
        }
        Ok(MeetingStartInfo {
            loopback: loopback_ok,
            microphone: mic_ok,
            loopback_error,
            microphone_error,
        })
    }

    pub fn abort(&self) -> bool {
        let rec = {
            let mut guard = self.active.lock().expect("recorder mutex");
            match std::mem::replace(&mut *guard, RecorderState::Idle) {
                RecorderState::Idle => return false,
                RecorderState::Starting { lb_stop, mic_stop } => {
                    lb_stop.store(true, Ordering::Release);
                    mic_stop.store(true, Ordering::Release);
                    return true;
                }
                RecorderState::Active(r) => r,
            }
        };
        rec.lb_stop.store(true, Ordering::Release);
        rec.mic_stop.store(true, Ordering::Release);
        for j in rec.joins {
            let _ = j.join();
        }
        true
    }

    pub fn stop_async_with_guard(
        &self,
        data_dir: PathBuf,
        req_id: String,
        voice_config_json: String,
        sender: Option<EventSender>,
        task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
    ) {
        let rec = {
            let mut guard = self.active.lock().expect("recorder mutex");
            match &*guard {
                RecorderState::Active(_) => {
                    match std::mem::replace(&mut *guard, RecorderState::Idle) {
                        RecorderState::Active(r) => Some(r),
                        _ => None,
                    }
                }
                RecorderState::Idle | RecorderState::Starting { .. } => None,
            }
        };
        std::thread::spawn(move || {
            let _task_guard = task_guard;
            let Some(r) = rec else {
                emit_voice_result(sender, &req_id, "", "no active meeting recording", "");
                return;
            };

            let snapshot = r.stop_and_take_snapshot();

            transcribe_and_emit_snapshot(
                snapshot,
                &data_dir,
                &req_id,
                &voice_config_json,
                sender,
                "meeting",
                "%Y%m%d-%H%M%S",
            );
        });
    }

    /// Snapshots and clears the accumulated audio buffers without stopping the active recording,
    /// transcribing the completed segment asynchronously via `voice:result`.
    pub fn split_async_with_guard(
        &self,
        data_dir: PathBuf,
        req_id: String,
        voice_config_json: String,
        sender: Option<EventSender>,
        task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
    ) {
        let snapshot = {
            let guard = self.active.lock().expect("recorder mutex");
            match &*guard {
                RecorderState::Active(r) => Some(AudioSnapshot {
                    loopback: std::mem::take(&mut *r.lb_samples.lock().expect("lb mutex")),
                    loopback_rate: *r.lb_rate.lock().expect("lb rate"),
                    loopback_channels: *r.lb_channels.lock().expect("lb ch"),
                    mic: std::mem::take(&mut *r.mic_samples.lock().expect("mic mutex")),
                    mic_rate: *r.mic_rate.lock().expect("mic rate"),
                    mic_channels: *r.mic_channels.lock().expect("mic ch"),
                }),
                RecorderState::Idle | RecorderState::Starting { .. } => None,
            }
        };
        std::thread::spawn(move || {
            let _task_guard = task_guard;
            let Some(snapshot) = snapshot else {
                emit_voice_result(sender, &req_id, "", "no active meeting recording", "");
                return;
            };

            transcribe_and_emit_snapshot(
                snapshot,
                &data_dir,
                &req_id,
                &voice_config_json,
                sender,
                "meeting-seg",
                "%Y%m%d-%H%M%S-%3f",
            );
        });
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;

    use super::*;

    #[test]
    fn mix_streams_produces_valid_16k_mono_wav() {
        let lb = vec![0.25f32; 960]; // 10ms @ 48k stereo
        let mic = vec![0.25f32; 480]; // 10ms @ 48k mono
        let wav = mix_streams_to_wav_16k(&lb, 48_000, 2, &mic, 48_000, 1);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(wav.len(), 44 + 160 * 2);
    }

    #[test]
    fn probe_wasapi_endpoints_returns_structured_json() {
        let val = probe_wasapi_endpoints();
        assert!(val.get("loopbackReady").is_some());
        assert!(val.get("micReady").is_some());
    }

    #[test]
    fn emit_voice_result_sends_expected_payload_and_ignores_none_sender() {
        emit_voice_result(None, "req-none", "ignored", "", "");

        let (tx, rx) = mpsc::channel();
        let sender: EventSender = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });

        emit_voice_result(
            Some(sender),
            "req-42",
            "hello world",
            "some error",
            "/tmp/meeting.wav",
        );

        let ev = rx.recv_timeout(Duration::from_secs(5)).expect("event");
        assert_eq!(ev.topic, "voice:result");
        assert_eq!(
            ev.payload,
            json!({
                "reqId": "req-42",
                "text": "hello world",
                "error": "some error",
                "cachePath": "/tmp/meeting.wav",
                "refineErr": ""
            })
        );
    }

    #[test]
    fn stop_async_emits_error_when_no_recording_active() {
        let recorder = MeetingRecorder::new();
        let (tx, rx) = mpsc::channel();
        let sender: EventSender = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });

        recorder.stop_async_with_guard(
            PathBuf::from("."),
            "req-stop".to_string(),
            String::new(),
            Some(sender),
            None,
        );

        let ev = rx.recv_timeout(Duration::from_secs(5)).expect("event");
        assert_eq!(ev.topic, "voice:result");
        assert_eq!(
            ev.payload,
            json!({
                "reqId": "req-stop",
                "text": "",
                "error": "no active meeting recording",
                "cachePath": "",
                "refineErr": ""
            })
        );
    }

    #[test]
    fn split_async_emits_error_when_no_recording_active() {
        let recorder = MeetingRecorder::new();
        let (tx, rx) = mpsc::channel();
        let sender: EventSender = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });

        recorder.split_async_with_guard(
            PathBuf::from("."),
            "req-split".to_string(),
            String::new(),
            Some(sender),
            None,
        );

        let ev = rx.recv_timeout(Duration::from_secs(5)).expect("event");
        assert_eq!(ev.topic, "voice:result");
        assert_eq!(
            ev.payload,
            json!({
                "reqId": "req-split",
                "text": "",
                "error": "no active meeting recording",
                "cachePath": "",
                "refineErr": ""
            })
        );
    }

    #[test]
    fn stop_and_take_snapshot_moves_buffers_without_cloning_and_drops_recording() {
        let lb_vec = vec![0.25f32; 960];
        let mic_vec = vec![-0.5f32; 480];
        let lb_ptr = lb_vec.as_ptr();
        let mic_ptr = mic_vec.as_ptr();

        let lb_samples = Arc::new(Mutex::new(lb_vec));
        let mic_samples = Arc::new(Mutex::new(mic_vec));
        let lb_weak = Arc::downgrade(&lb_samples);
        let mic_weak = Arc::downgrade(&mic_samples);

        let recording = ActiveRecording {
            lb_stop: Arc::new(AtomicBool::new(false)),
            mic_stop: Arc::new(AtomicBool::new(false)),
            lb_samples,
            lb_rate: Arc::new(Mutex::new(48_000)),
            lb_channels: Arc::new(Mutex::new(2)),
            mic_samples,
            mic_rate: Arc::new(Mutex::new(48_000)),
            mic_channels: Arc::new(Mutex::new(1)),
            joins: Vec::new(),
            _task_guard: None,
        };

        let snapshot = recording.stop_and_take_snapshot();

        assert_eq!(snapshot.loopback.as_ptr(), lb_ptr);
        assert_eq!(snapshot.mic.as_ptr(), mic_ptr);
        assert_eq!(snapshot.loopback.len(), 960);
        assert_eq!(snapshot.mic.len(), 480);
        assert_eq!(snapshot.loopback_rate, 48_000);
        assert_eq!(snapshot.loopback_channels, 2);
        assert_eq!(snapshot.mic_rate, 48_000);
        assert_eq!(snapshot.mic_channels, 1);
        assert!(lb_weak.upgrade().is_none());
        assert!(mic_weak.upgrade().is_none());
    }

    #[test]
    fn stop_async_moves_buffers_drops_recording_and_writes_expected_wav() {
        let expected_lb = vec![0.25f32; 960]; // 10ms @ 48k stereo
        let expected_mic = vec![0.125f32; 480]; // 10ms @ 48k mono
        let expected_wav =
            mix_streams_to_wav_16k(&expected_lb, 48_000, 2, &expected_mic, 48_000, 1);

        let lb_vec = expected_lb.clone();
        let mic_vec = expected_mic.clone();
        let orig_lb_ptr = lb_vec.as_ptr();
        let orig_mic_ptr = mic_vec.as_ptr();

        let stop = Arc::new(AtomicBool::new(false));
        let worker_stop = Arc::clone(&stop);
        let worker = std::thread::spawn(move || {
            while !worker_stop.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_millis(5));
            }
        });

        let lb_samples = Arc::new(Mutex::new(lb_vec));
        let mic_samples = Arc::new(Mutex::new(mic_vec));
        let lb_handle = Arc::clone(&lb_samples);
        let mic_handle = Arc::clone(&mic_samples);

        let recorder = MeetingRecorder::new();
        *recorder.active.lock().expect("recorder mutex") = RecorderState::Active(ActiveRecording {
            lb_stop: Arc::clone(&stop),
            mic_stop: stop,
            lb_samples,
            lb_rate: Arc::new(Mutex::new(48_000)),
            lb_channels: Arc::new(Mutex::new(2)),
            mic_samples,
            mic_rate: Arc::new(Mutex::new(48_000)),
            mic_channels: Arc::new(Mutex::new(1)),
            joins: vec![worker],
            _task_guard: None,
        });

        let temp_dir =
            std::env::temp_dir().join(format!("syki-meeting-stop-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&temp_dir);
        std::fs::create_dir_all(&temp_dir).expect("create temp dir");

        let (tx, rx) = mpsc::channel();
        let sender: EventSender = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });

        recorder.stop_async_with_guard(
            temp_dir.clone(),
            "req-stop-move".to_string(),
            r#"{"engine":"whisper-local","whisper":{"cloudFallback":false}}"#.to_string(),
            Some(sender),
            None,
        );

        let ev = rx.recv_timeout(Duration::from_secs(10)).expect("event");
        assert_eq!(ev.topic, "voice:result");
        assert_eq!(ev.payload["reqId"], "req-stop-move");

        assert_eq!(Arc::strong_count(&lb_handle), 1);
        assert_eq!(Arc::strong_count(&mic_handle), 1);
        {
            let lb_guard = lb_handle.lock().expect("lb mutex");
            assert!(lb_guard.is_empty());
            assert_eq!(lb_guard.capacity(), 0);
            assert_ne!(lb_guard.as_ptr(), orig_lb_ptr);
        }
        {
            let mic_guard = mic_handle.lock().expect("mic mutex");
            assert!(mic_guard.is_empty());
            assert_eq!(mic_guard.capacity(), 0);
            assert_ne!(mic_guard.as_ptr(), orig_mic_ptr);
        }

        let cache_path = ev.payload["cachePath"].as_str().expect("cachePath string");
        assert!(!cache_path.is_empty());
        let written_wav = std::fs::read(cache_path).expect("read written wav");
        assert_eq!(written_wav, expected_wav);

        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn start_with_spawner_reports_both_ready_and_serializes_json() {
        let recorder = MeetingRecorder::new();
        let info = recorder
            .start_with_spawner(
                STREAM_INIT_TIMEOUT,
                |_is_lb, stop, _samples, _rate, _ch, tx| {
                    std::thread::spawn(move || {
                        let _ = tx.send(Ok(()));
                        while !stop.load(Ordering::Acquire) {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                    })
                },
            )
            .expect("both streams ready");
        assert!(recorder.is_recording());
        assert_eq!(
            info.to_json(),
            json!({
                "loopback": true,
                "microphone": true,
                "loopbackError": "",
                "microphoneError": ""
            })
        );
        assert!(recorder.abort());
        assert!(!recorder.is_recording());
    }

    #[test]
    fn start_with_spawner_allows_loopback_only_when_mic_fails() {
        let recorder = MeetingRecorder::new();
        let info = recorder
            .start_with_spawner(
                STREAM_INIT_TIMEOUT,
                |is_lb, stop, _samples, _rate, _ch, tx| {
                    std::thread::spawn(move || {
                        if is_lb {
                            let _ = tx.send(Ok(()));
                            while !stop.load(Ordering::Acquire) {
                                std::thread::sleep(Duration::from_millis(5));
                            }
                        } else {
                            let _ = tx.send(Err("no capture device".to_string()));
                        }
                    })
                },
            )
            .expect("loopback alone should start");
        assert!(recorder.is_recording());
        assert_eq!(
            info.to_json(),
            json!({
                "loopback": true,
                "microphone": false,
                "loopbackError": "",
                "microphoneError": "no capture device"
            })
        );
        assert!(recorder.abort());
    }

    #[test]
    fn start_with_spawner_returns_err_and_stays_idle_when_both_streams_fail() {
        let recorder = MeetingRecorder::new();
        let err = recorder
            .start_with_spawner(
                STREAM_INIT_TIMEOUT,
                |is_lb, _stop, _samples, _rate, _ch, tx| {
                    std::thread::spawn(move || {
                        let msg = if is_lb {
                            "no render device"
                        } else {
                            "no capture device"
                        };
                        let _ = tx.send(Err(msg.to_string()));
                    })
                },
            )
            .expect_err("both failing must abort start");
        assert!(!recorder.is_recording());
        assert!(err.contains("no render device"), "err={err}");
        assert!(err.contains("no capture device"), "err={err}");
    }

    #[test]
    fn meeting_recorder_holds_task_guard_while_active_and_releases_on_abort_or_stop() {
        let guard = crate::host_lifecycle::ActiveTaskGuard::new();
        let recorder = MeetingRecorder::new();

        // Failed start must drop token immediately without leaking active_count.
        let fail_res = recorder.start_with_spawner_and_guard(
            Some(guard.acquire()),
            |_is_lb, _stop, _samples, _rate, _ch, ready_tx| {
                std::thread::spawn(move || {
                    let _ = ready_tx.send(Err("no audio device".to_string()));
                })
            },
        );
        assert!(fail_res.is_err());
        assert_eq!(guard.active_count(), 0);
        assert!(!guard.is_active());

        // Successful start keeps guard active until abort().
        let ok_res = recorder.start_with_spawner_and_guard(
            Some(guard.acquire()),
            |_is_lb, stop, _samples, _rate, _ch, ready_tx| {
                std::thread::spawn(move || {
                    let _ = ready_tx.send(Ok(()));
                    while !stop.load(Ordering::Acquire) {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                })
            },
        );
        assert!(ok_res.is_ok());
        assert!(guard.is_active());
        assert_eq!(guard.active_count(), 1);

        assert!(recorder.abort());
        assert!(!guard.is_active());
        assert_eq!(guard.active_count(), 0);

        // stop_async_with_guard and split_async_with_guard release their guard upon completion.
        let temp_dir =
            std::env::temp_dir().join(format!("syki-meeting-guard-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&temp_dir);
        std::fs::create_dir_all(&temp_dir).expect("create temp dir");
        let (tx, rx) = mpsc::channel();
        let sender: EventSender = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });
        recorder.stop_async_with_guard(
            temp_dir.clone(),
            "req-stop-guard".to_string(),
            "{}".to_string(),
            Some(Arc::clone(&sender)),
            Some(guard.acquire()),
        );
        let _ = rx.recv_timeout(Duration::from_secs(5)).expect("stop event");
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while guard.is_active() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(guard.active_count(), 0);

        recorder.split_async_with_guard(
            temp_dir.clone(),
            "req-split-guard".to_string(),
            "{}".to_string(),
            Some(sender),
            Some(guard.acquire()),
        );
        let _ = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("split event");
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while guard.is_active() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(guard.active_count(), 0);

        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn start_with_spawner_full_timeout_detaches_hung_workers_and_recovers() {
        let recorder = MeetingRecorder::new();
        let (unblock_tx1, unblock_rx1) = mpsc::channel::<()>();
        let (unblock_tx2, unblock_rx2) = mpsc::channel::<()>();
        let rx_slot1 = Mutex::new(Some(unblock_rx1));
        let rx_slot2 = Mutex::new(Some(unblock_rx2));
        let stops = Arc::new(Mutex::new(Vec::new()));
        let stops_clone = Arc::clone(&stops);

        let started = Instant::now();
        let err = recorder
            .start_with_spawner(
                Duration::from_millis(50),
                |is_lb, stop, _samples, _rate, _ch, tx| {
                    stops_clone.lock().expect("stops").push(Arc::clone(&stop));
                    let gate = if is_lb {
                        rx_slot1.lock().expect("rx1").take().expect("gate1")
                    } else {
                        rx_slot2.lock().expect("rx2").take().expect("gate2")
                    };
                    std::thread::spawn(move || {
                        // Simulate a WASAPI COM call hung before checking stop or sending ready.
                        let _hold_tx = tx;
                        let _ = gate.recv();
                    })
                },
            )
            .expect_err("both timed out must return Err");

        assert!(
            started.elapsed() < Duration::from_secs(2),
            "timed-out start must not block joining hung workers"
        );
        assert!(err.contains("loopback init timed out"), "err={err}");
        assert!(err.contains("microphone init timed out"), "err={err}");
        assert!(!recorder.is_recording());
        assert!(!recorder.abort());
        for s in stops.lock().expect("stops").iter() {
            assert!(s.load(Ordering::Acquire));
        }

        // Subsequent start must succeed cleanly without deadlocking.
        let info = recorder
            .start_with_spawner(
                Duration::from_millis(200),
                |_is_lb, stop, _samples, _rate, _ch, tx| {
                    std::thread::spawn(move || {
                        let _ = tx.send(Ok(()));
                        while !stop.load(Ordering::Acquire) {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                    })
                },
            )
            .expect("subsequent start after timeout must succeed");
        assert!(info.loopback && info.microphone);
        assert!(recorder.abort());
        assert!(!recorder.is_recording());

        // Release detached test threads so they exit cleanly.
        let _ = unblock_tx1.send(());
        let _ = unblock_tx2.send(());
    }

    #[test]
    fn start_with_spawner_partial_timeout_keeps_healthy_stream_and_stops_hung_one() {
        let recorder = MeetingRecorder::new();
        let (unblock_tx, unblock_rx) = mpsc::channel::<()>();
        let rx_slot = Mutex::new(Some(unblock_rx));
        let lb_stop_handle = Arc::new(Mutex::new(None));
        let mic_stop_handle = Arc::new(Mutex::new(None));
        let lb_stop_ref = Arc::clone(&lb_stop_handle);
        let mic_stop_ref = Arc::clone(&mic_stop_handle);

        let started = Instant::now();
        let info = recorder
            .start_with_spawner(
                Duration::from_millis(50),
                |is_lb, stop, _samples, _rate, _ch, tx| {
                    if is_lb {
                        *lb_stop_ref.lock().expect("lb_stop") = Some(Arc::clone(&stop));
                        let gate = rx_slot.lock().expect("rx").take().expect("gate");
                        std::thread::spawn(move || {
                            let _hold_tx = tx;
                            let _ = gate.recv();
                        })
                    } else {
                        *mic_stop_ref.lock().expect("mic_stop") = Some(Arc::clone(&stop));
                        std::thread::spawn(move || {
                            let _ = tx.send(Ok(()));
                            while !stop.load(Ordering::Acquire) {
                                std::thread::sleep(Duration::from_millis(5));
                            }
                        })
                    }
                },
            )
            .expect("mic alone should succeed when loopback times out");

        assert!(
            started.elapsed() < Duration::from_secs(2),
            "partial timeout must not block joining hung worker"
        );
        assert!(!info.loopback);
        assert!(info.microphone);
        assert_eq!(info.loopback_error, "loopback init timed out");
        assert_eq!(info.microphone_error, "");
        assert!(recorder.is_recording());
        assert!(lb_stop_handle
            .lock()
            .expect("lb_stop")
            .as_ref()
            .expect("some")
            .load(Ordering::Acquire));
        assert!(!mic_stop_handle
            .lock()
            .expect("mic_stop")
            .as_ref()
            .expect("some")
            .load(Ordering::Acquire));

        assert!(recorder.abort());
        assert!(!recorder.is_recording());

        let _ = unblock_tx.send(());
    }

    struct GatedStartupHarness {
        recorder: Arc<MeetingRecorder>,
        release_tx: mpsc::Sender<()>,
        bg: std::thread::JoinHandle<Result<MeetingStartInfo, String>>,
    }

    fn spawn_gated_startup() -> GatedStartupHarness {
        let recorder = Arc::new(MeetingRecorder::new());
        let (entered_tx, entered_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let release_slot = Arc::new(Mutex::new(Some(release_rx)));

        let rec_bg = Arc::clone(&recorder);
        let release_bg = Arc::clone(&release_slot);
        let bg = std::thread::spawn(move || {
            rec_bg.start_with_spawner(
                Duration::from_secs(2),
                |is_lb, stop, _samples, _rate, _ch, tx| {
                    if is_lb {
                        let _ = entered_tx.send(());
                        let gate = release_bg.lock().expect("gate").take().expect("rx");
                        std::thread::spawn(move || {
                            let _ = gate.recv();
                            let _ = tx.send(Ok(()));
                            while !stop.load(Ordering::Acquire) {
                                std::thread::sleep(Duration::from_millis(5));
                            }
                        })
                    } else {
                        std::thread::spawn(move || {
                            let _ = tx.send(Ok(()));
                            while !stop.load(Ordering::Acquire) {
                                std::thread::sleep(Duration::from_millis(5));
                            }
                        })
                    }
                },
            )
        });

        entered_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("first start entered Starting");

        GatedStartupHarness {
            recorder,
            release_tx,
            bg,
        }
    }

    #[test]
    fn start_while_starting_returns_already_active_without_blocking() {
        let h = spawn_gated_startup();

        let t0 = Instant::now();
        let err = h
            .recorder
            .start_with_spawner(
                Duration::from_millis(50),
                |_is_lb, _stop, _samples, _rate, _ch, _tx| std::thread::spawn(|| {}),
            )
            .expect_err("concurrent start must fail immediately");
        assert_eq!(err, "meeting recording already active");
        assert!(
            t0.elapsed() < Duration::from_millis(200),
            "concurrent start must not block on startup mutex"
        );

        let _ = h.release_tx.send(());
        let info =
            h.bg.join()
                .expect("bg thread")
                .expect("first start should succeed");
        assert!(info.loopback && info.microphone);
        assert!(h.recorder.abort());
    }

    #[test]
    fn abort_while_starting_cancels_startup_without_deadlock() {
        let h = spawn_gated_startup();

        assert!(h.recorder.abort());
        assert!(!h.recorder.is_recording());

        let _ = h.release_tx.send(());
        let err =
            h.bg.join()
                .expect("bg thread")
                .expect_err("aborted start must return Err");
        assert!(err.contains("aborted during startup"), "err={err}");
        assert!(!h.recorder.is_recording());
    }

    #[test]
    fn parse_wasapi_sample_format_supports_pcm_float_and_extensible() {
        assert_eq!(
            parse_wasapi_sample_format(WAVE_FORMAT_IEEE_FLOAT_TAG, 32, None),
            Ok(WasapiSampleFormat::Float32)
        );
        assert_eq!(
            parse_wasapi_sample_format(WAVE_FORMAT_PCM_TAG, 16, None),
            Ok(WasapiSampleFormat::Pcm16)
        );
        assert_eq!(
            parse_wasapi_sample_format(WAVE_FORMAT_PCM_TAG, 24, None),
            Ok(WasapiSampleFormat::Pcm24)
        );
        assert_eq!(
            parse_wasapi_sample_format(WAVE_FORMAT_PCM_TAG, 32, None),
            Ok(WasapiSampleFormat::Pcm32)
        );
        assert_eq!(
            parse_wasapi_sample_format(
                WAVE_FORMAT_EXTENSIBLE_TAG,
                32,
                Some(KSDATAFORMAT_SUBTYPE_IEEE_FLOAT),
            ),
            Ok(WasapiSampleFormat::Float32)
        );
        assert_eq!(
            parse_wasapi_sample_format(
                WAVE_FORMAT_EXTENSIBLE_TAG,
                16,
                Some(KSDATAFORMAT_SUBTYPE_PCM),
            ),
            Ok(WasapiSampleFormat::Pcm16)
        );
        assert_eq!(
            parse_wasapi_sample_format(
                WAVE_FORMAT_EXTENSIBLE_TAG,
                24,
                Some(KSDATAFORMAT_SUBTYPE_PCM),
            ),
            Ok(WasapiSampleFormat::Pcm24)
        );
        assert_eq!(
            parse_wasapi_sample_format(
                WAVE_FORMAT_EXTENSIBLE_TAG,
                32,
                Some(KSDATAFORMAT_SUBTYPE_PCM),
            ),
            Ok(WasapiSampleFormat::Pcm32)
        );

        assert!(parse_wasapi_sample_format(WAVE_FORMAT_PCM_TAG, 8, None).is_err());
        assert!(parse_wasapi_sample_format(WAVE_FORMAT_IEEE_FLOAT_TAG, 64, None).is_err());
        assert!(parse_wasapi_sample_format(WAVE_FORMAT_EXTENSIBLE_TAG, 32, None).is_err());
        assert!(parse_wasapi_sample_format(
            WAVE_FORMAT_EXTENSIBLE_TAG,
            32,
            Some(GUID::from_u128(0xdeadbeef)),
        )
        .is_err());
        assert!(parse_wasapi_sample_format(0x0006, 8, None).is_err());
    }

    #[test]
    fn decode_wasapi_packet_decodes_all_formats_and_respects_silent_flag() {
        // Float32
        let mut out = Vec::new();
        let mut f32_bytes = Vec::new();
        f32_bytes.extend_from_slice(&0.5f32.to_le_bytes());
        f32_bytes.extend_from_slice(&(-0.25f32).to_le_bytes());
        decode_wasapi_packet(
            WasapiSampleFormat::Float32,
            Some(&f32_bytes),
            2,
            0,
            &mut out,
        );
        assert_eq!(out, vec![0.5, -0.25]);

        // Pcm16
        out.clear();
        let mut i16_bytes = Vec::new();
        i16_bytes.extend_from_slice(&16384i16.to_le_bytes());
        i16_bytes.extend_from_slice(&i16::MIN.to_le_bytes());
        decode_wasapi_packet(WasapiSampleFormat::Pcm16, Some(&i16_bytes), 2, 0, &mut out);
        assert!((out[0] - 0.5).abs() < 1e-6);
        assert!((out[1] + 1.0).abs() < 1e-6);

        // Packed Pcm24: +0.5 (0x400000), -1.0 (0x800000), -1 (0xFFFFFF)
        out.clear();
        let i24_bytes: [u8; 9] = [0x00, 0x00, 0x40, 0x00, 0x00, 0x80, 0xFF, 0xFF, 0xFF];
        decode_wasapi_packet(WasapiSampleFormat::Pcm24, Some(&i24_bytes), 3, 0, &mut out);
        assert!((out[0] - 0.5).abs() < 1e-6);
        assert!((out[1] + 1.0).abs() < 1e-6);
        assert!((out[2] + (1.0 / 8_388_608.0)).abs() < 1e-7);

        // Pcm32
        out.clear();
        let mut i32_bytes = Vec::new();
        i32_bytes.extend_from_slice(&1_073_741_824i32.to_le_bytes()); // +0.5
        i32_bytes.extend_from_slice(&i32::MIN.to_le_bytes()); // -1.0
        decode_wasapi_packet(WasapiSampleFormat::Pcm32, Some(&i32_bytes), 2, 0, &mut out);
        assert!((out[0] - 0.5).abs() < 1e-6);
        assert!((out[1] + 1.0).abs() < 1e-6);

        // AUDCLNT_BUFFERFLAGS_SILENT with non-null garbage bytes must emit zeros
        out.clear();
        let garbage = [0xFFu8; 16];
        let silent = AUDCLNT_BUFFERFLAGS_SILENT.0 as u32;
        decode_wasapi_packet(
            WasapiSampleFormat::Float32,
            Some(&garbage),
            4,
            silent,
            &mut out,
        );
        assert_eq!(out, vec![0.0, 0.0, 0.0, 0.0]);

        // AUDCLNT_BUFFERFLAGS_SILENT with None pointer must also emit zeros
        out.clear();
        decode_wasapi_packet(WasapiSampleFormat::Pcm16, None, 3, silent, &mut out);
        assert_eq!(out, vec![0.0, 0.0, 0.0]);
    }

    #[test]
    fn drain_capture_packets_exits_on_device_invalidated_and_continues_on_empty() {
        assert!(is_fatal_capture_error(AUDCLNT_E_DEVICE_INVALIDATED));
        assert!(!is_fatal_capture_error(AUDCLNT_S_BUFFER_EMPTY));

        // Fatal error from GetNextPacketSize -> Exit
        let action = drain_capture_packets(
            || {
                Err(windows::core::Error::from_hresult(
                    AUDCLNT_E_DEVICE_INVALIDATED,
                ))
            },
            || Ok(()),
        );
        assert_eq!(action, CaptureLoopAction::Exit);

        // Fatal error from GetBuffer -> Exit
        let mut called = 0usize;
        let action = drain_capture_packets(
            || {
                called += 1;
                Ok(128)
            },
            || {
                Err(windows::core::Error::from_hresult(
                    AUDCLNT_E_DEVICE_INVALIDATED,
                ))
            },
        );
        assert_eq!(action, CaptureLoopAction::Exit);
        assert_eq!(called, 1);

        // Normal packet followed by empty -> Continue
        let mut sizes = vec![0u32, 64u32];
        let mut read_count = 0usize;
        let action = drain_capture_packets(
            || Ok(sizes.pop().unwrap_or(0)),
            || {
                read_count += 1;
                Ok(())
            },
        );
        assert_eq!(action, CaptureLoopAction::Continue);
        assert_eq!(read_count, 1);
    }

    #[test]
    fn pad_loopback_silence_gap_ignores_short_jitter_and_pads_long_gaps() {
        let mut samples = vec![0.25f32; 4];
        pad_loopback_silence_gap(&mut samples, 16_000, 2, Duration::from_millis(120));
        assert_eq!(samples.len(), 4, "short polling jitter must not pad");

        pad_loopback_silence_gap(&mut samples, 16_000, 2, Duration::from_millis(1050));
        // (1050 - 50) ms = 1000 ms @ 16kHz stereo = 32,000 samples
        assert_eq!(samples.len(), 4 + 32_000);
        assert!(samples[4..].iter().all(|&s| s == 0.0));
    }
}
