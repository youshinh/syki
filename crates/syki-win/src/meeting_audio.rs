//! Meeting Recording via Windows WASAPI Loopback + Mic capture (#15).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use syki_core::rpc::RpcEvent;
use syki_core::storage::atomic::write_atomic_bytes;
use windows::Win32::Media::Audio::{
    eCapture, eConsole, eRender, IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator,
    MMDeviceEnumerator, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, WAVEFORMATEX,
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

fn capture_wasapi_stream(
    is_loopback: bool,
    stop: Arc<AtomicBool>,
    out_samples: Arc<Mutex<Vec<f32>>>,
    out_rate: Arc<Mutex<u32>>,
    out_channels: Arc<Mutex<u16>>,
) {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let Ok(enumerator): Result<IMMDeviceEnumerator, _> =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
        else {
            return;
        };
        let flow = if is_loopback { eRender } else { eCapture };
        let Ok(device) = enumerator.GetDefaultAudioEndpoint(flow, eConsole) else {
            return;
        };
        let Ok(client): Result<IAudioClient, _> = device.Activate(CLSCTX_ALL, None) else {
            return;
        };
        let Ok(fmt_ptr) = client.GetMixFormat() else {
            return;
        };
        let fmt: WAVEFORMATEX = *fmt_ptr;
        let rate = fmt.nSamplesPerSec;
        let channels = fmt.nChannels;
        let bits = fmt.wBitsPerSample;
        *out_rate.lock().expect("rate mutex") = rate;
        *out_channels.lock().expect("channels mutex") = channels;

        let flags = if is_loopback {
            AUDCLNT_STREAMFLAGS_LOOPBACK
        } else {
            0
        };
        let init_ok = client
            .Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                flags,
                10_000_000,
                0,
                fmt_ptr,
                None,
            )
            .is_ok();
        CoTaskMemFree(Some(fmt_ptr as *const _));
        if !init_ok {
            return;
        }
        let Ok(capture): Result<IAudioCaptureClient, _> = client.GetService() else {
            return;
        };
        if client.Start().is_err() {
            return;
        }

        while !stop.load(Ordering::Acquire) {
            std::thread::sleep(Duration::from_millis(20));
            while let Ok(pkt_frames) = capture.GetNextPacketSize() {
                if pkt_frames == 0 {
                    break;
                }
                let mut data_ptr: *mut u8 = std::ptr::null_mut();
                let mut num_frames = 0u32;
                let mut buf_flags = 0u32;
                if capture
                    .GetBuffer(&mut data_ptr, &mut num_frames, &mut buf_flags, None, None)
                    .is_err()
                {
                    break;
                }
                let total_samples = (num_frames as usize) * (channels as usize);
                if !data_ptr.is_null() && total_samples > 0 {
                    let mut guard = out_samples.lock().expect("samples mutex");
                    if bits == 32 {
                        let slice =
                            std::slice::from_raw_parts(data_ptr as *const f32, total_samples);
                        guard.extend_from_slice(slice);
                    } else if bits == 16 {
                        let slice =
                            std::slice::from_raw_parts(data_ptr as *const i16, total_samples);
                        for &s in slice {
                            guard.push((s as f32) / 32768.0);
                        }
                    }
                }
                let _ = capture.ReleaseBuffer(num_frames);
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
    stop: Arc<AtomicBool>,
    lb_samples: Arc<Mutex<Vec<f32>>>,
    lb_rate: Arc<Mutex<u32>>,
    lb_channels: Arc<Mutex<u16>>,
    mic_samples: Arc<Mutex<Vec<f32>>>,
    mic_rate: Arc<Mutex<u32>>,
    mic_channels: Arc<Mutex<u16>>,
    joins: Vec<std::thread::JoinHandle<()>>,
}

impl ActiveRecording {
    fn stop_and_take_snapshot(self) -> AudioSnapshot {
        self.stop.store(true, Ordering::Release);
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

/// Manages active WASAPI meeting recording session.
#[derive(Default)]
pub struct MeetingRecorder {
    active: Mutex<Option<ActiveRecording>>,
}

impl MeetingRecorder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_recording(&self) -> bool {
        self.active.lock().expect("recorder mutex").is_some()
    }

    pub fn start(&self) -> Result<(), String> {
        let mut guard = self.active.lock().expect("recorder mutex");
        if guard.is_some() {
            return Err("meeting recording already active".to_string());
        }
        let stop = Arc::new(AtomicBool::new(false));
        let lb_samples = Arc::new(Mutex::new(Vec::new()));
        let lb_rate = Arc::new(Mutex::new(48_000u32));
        let lb_channels = Arc::new(Mutex::new(2u16));
        let mic_samples = Arc::new(Mutex::new(Vec::new()));
        let mic_rate = Arc::new(Mutex::new(48_000u32));
        let mic_channels = Arc::new(Mutex::new(1u16));

        let s1 = Arc::clone(&stop);
        let l1 = Arc::clone(&lb_samples);
        let r1 = Arc::clone(&lb_rate);
        let c1 = Arc::clone(&lb_channels);
        let j1 = std::thread::spawn(move || capture_wasapi_stream(true, s1, l1, r1, c1));

        let s2 = Arc::clone(&stop);
        let m2 = Arc::clone(&mic_samples);
        let r2 = Arc::clone(&mic_rate);
        let c2 = Arc::clone(&mic_channels);
        let j2 = std::thread::spawn(move || capture_wasapi_stream(false, s2, m2, r2, c2));

        *guard = Some(ActiveRecording {
            stop,
            lb_samples,
            lb_rate,
            lb_channels,
            mic_samples,
            mic_rate,
            mic_channels,
            joins: vec![j1, j2],
        });
        Ok(())
    }

    pub fn abort(&self) -> bool {
        let rec = self.active.lock().expect("recorder mutex").take();
        if let Some(r) = rec {
            r.stop.store(true, Ordering::Release);
            for j in r.joins {
                let _ = j.join();
            }
            true
        } else {
            false
        }
    }

    pub fn stop_async(
        &self,
        data_dir: PathBuf,
        req_id: String,
        voice_config_json: String,
        sender: Option<EventSender>,
    ) {
        let rec = self.active.lock().expect("recorder mutex").take();
        std::thread::spawn(move || {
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
    pub fn split_async(
        &self,
        data_dir: PathBuf,
        req_id: String,
        voice_config_json: String,
        sender: Option<EventSender>,
    ) {
        let snapshot = {
            let guard = self.active.lock().expect("recorder mutex");
            guard.as_ref().map(|r| AudioSnapshot {
                loopback: std::mem::take(&mut *r.lb_samples.lock().expect("lb mutex")),
                loopback_rate: *r.lb_rate.lock().expect("lb rate"),
                loopback_channels: *r.lb_channels.lock().expect("lb ch"),
                mic: std::mem::take(&mut *r.mic_samples.lock().expect("mic mutex")),
                mic_rate: *r.mic_rate.lock().expect("mic rate"),
                mic_channels: *r.mic_channels.lock().expect("mic ch"),
            })
        };
        std::thread::spawn(move || {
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

        recorder.stop_async(
            PathBuf::from("."),
            "req-stop".to_string(),
            String::new(),
            Some(sender),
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

        recorder.split_async(
            PathBuf::from("."),
            "req-split".to_string(),
            String::new(),
            Some(sender),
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
            stop: Arc::new(AtomicBool::new(false)),
            lb_samples,
            lb_rate: Arc::new(Mutex::new(48_000)),
            lb_channels: Arc::new(Mutex::new(2)),
            mic_samples,
            mic_rate: Arc::new(Mutex::new(48_000)),
            mic_channels: Arc::new(Mutex::new(1)),
            joins: Vec::new(),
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
        *recorder.active.lock().expect("recorder mutex") = Some(ActiveRecording {
            stop,
            lb_samples,
            lb_rate: Arc::new(Mutex::new(48_000)),
            lb_channels: Arc::new(Mutex::new(2)),
            mic_samples,
            mic_rate: Arc::new(Mutex::new(48_000)),
            mic_channels: Arc::new(Mutex::new(1)),
            joins: vec![worker],
        });

        let temp_dir =
            std::env::temp_dir().join(format!("syki-meeting-stop-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&temp_dir);
        std::fs::create_dir_all(&temp_dir).expect("create temp dir");

        let (tx, rx) = mpsc::channel();
        let sender: EventSender = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });

        recorder.stop_async(
            temp_dir.clone(),
            "req-stop-move".to_string(),
            r#"{"engine":"whisper-local","whisper":{"cloudFallback":false}}"#.to_string(),
            Some(sender),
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
}
