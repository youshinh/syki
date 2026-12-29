//! Platform-neutral cloud audio chunking, WAV splitting, and partial-outcome tracking
//! shared by `syki-win` and `syki-mac`.
//!
//! Gated behind `#[cfg(feature = "full")]` via `crate::speech` so `syki-cli`
//! (`default-features = false`) compiles zero speech code.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use serde_json::Value;

use crate::speech::gemini::{is_no_speech_error, NO_SPEECH_ERROR_MSG};
use crate::voice_error;

/// Maximum PCM data size per WAV chunk (~8 MiB raw -> ~10.67 MiB base64, well below
/// Gemini's 20 MiB inline request limit).
pub const CLOUD_WAV_CHUNK_MAX_BYTES: usize = 8 * 1024 * 1024;

/// Compressed non-WAV inputs larger than 1.5 MB are transcoded to 16 kHz mono PCM WAV
/// and split into `CLOUD_WAV_CHUNK_MAX_BYTES` chunks when the transcoded WAV exceeds the cap.
pub const CLOUD_COMPRESSED_CHUNK_TRIGGER_BYTES: usize = 1_500_000;

/// Maximum number of concurrent cloud transcription worker threads per recording.
pub const CLOUD_CHUNK_MAX_CONCURRENCY: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TranscriptionOutcome {
    pub text: String,
    pub error: String,
    pub error_code: Option<&'static str>,
    pub no_speech: bool,
    pub cache_path: String,
    pub failed_chunks: Option<Vec<usize>>,
    pub refine_applied: bool,
    pub refine_err: String,
    pub refine_error_code: Option<&'static str>,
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
            refine_applied: false,
            refine_err: String::new(),
            refine_error_code: None,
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
            refine_applied: false,
            refine_err: String::new(),
            refine_error_code: None,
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
            refine_applied: false,
            refine_err: String::new(),
            refine_error_code: None,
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
            refine_applied: false,
            refine_err: String::new(),
            refine_error_code: None,
        }
    }

    pub fn is_success(&self) -> bool {
        !self.no_speech && self.error.is_empty() && !self.text.trim().is_empty()
    }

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
        let effective_refine_err = if refine_err.is_empty() {
            self.refine_err.as_str()
        } else {
            refine_err
        };
        let effective_refine_code = if refine_err.is_empty() {
            self.refine_error_code
        } else {
            None
        };
        let effective_refine_applied = self.refine_applied && effective_refine_err.is_empty();
        voice_error::build_voice_result_payload(
            req_id,
            &self.text,
            &self.error,
            self.error_code,
            self.no_speech,
            &self.cache_path,
            effective_refine_err,
            effective_refine_code,
            effective_refine_applied,
            self.failed_chunks.as_deref(),
        )
    }

    pub fn to_transcribe_cache_payload(&self) -> Value {
        voice_error::build_voice_cache_outcome_payload(
            &self.text,
            &self.error,
            self.error_code,
            self.no_speech,
            &self.cache_path,
            self.failed_chunks.as_deref(),
        )
    }
}

/// Writes a 44-byte RIFF/WAVE PCM header into `out` using saturating arithmetic.
pub fn write_wav_header(
    out: &mut Vec<u8>,
    sample_rate: u32,
    channels: u16,
    bits_per_sample: u16,
    block_align: u16,
    data_bytes: u32,
) {
    let byte_rate = sample_rate
        .saturating_mul(channels as u32)
        .saturating_mul((bits_per_sample / 8) as u32);
    let riff_len = 36u32.saturating_add(data_bytes);

    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff_len.to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes()); // PCM chunk size
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM format = 1
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&bits_per_sample.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());
}

/// Returns `true` if `bytes` begins with a valid RIFF/WAVE container magic header.
pub fn is_wav_bytes(bytes: &[u8]) -> bool {
    bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE"
}

/// Splits a PCM WAV buffer into valid smaller WAV chunks on `block_align` boundaries.
/// Returns `None` if the input is not PCM WAV or already fits within `max_data_bytes`.
pub fn split_wav_pcm_chunks(bytes: &[u8], max_data_bytes: usize) -> Option<Vec<Vec<u8>>> {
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
    let mut chunks = Vec::with_capacity(data.len().div_ceil(step));
    for slice in data.chunks(step) {
        let data_len = u32::try_from(slice.len()).unwrap_or(u32::MAX);
        let mut out = Vec::with_capacity(44usize.saturating_add(slice.len()));
        write_wav_header(
            &mut out,
            sample_rate,
            channels,
            bits_per_sample,
            block_align,
            data_len,
        );
        out.extend_from_slice(slice);
        chunks.push(out);
    }
    Some(chunks)
}

/// Transcribes `chunks` in parallel with up to `CLOUD_CHUNK_MAX_CONCURRENCY` workers,
/// preserving chunk order and returning `TranscriptionOutcome::partial` with `failed_chunks`
/// whenever one or more chunks fail with non-silence errors.
pub fn transcribe_cloud_chunks_parallel<F>(
    chunks: Vec<Vec<u8>>,
    transcribe_fn: F,
) -> TranscriptionOutcome
where
    F: Fn(&[u8]) -> Result<String, String> + Sync,
{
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

/// Converts a single-shot cloud transcription result into a `TranscriptionOutcome`.
pub fn outcome_from_single_cloud_result(res: Result<String, String>) -> TranscriptionOutcome {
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

/// Orchestrates cloud transcription for raw audio bytes:
/// - Oversized PCM WAV (> 8 MiB) is split into 8 MiB chunks and transcribed in parallel.
/// - Oversized non-WAV audio (> 1.5 MB) is transcoded via `transcode_fn`; if the transcoded
///   WAV exceeds 8 MiB, it is split and transcribed in parallel.
/// - Smaller payloads or unchunkable inputs fall through to a single `single_fn` request.
pub fn transcribe_cloud_bytes_with<FTranscode, FSingle>(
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn make_pcm_wav(
        sample_rate: u32,
        channels: u16,
        bits_per_sample: u16,
        pcm_data: &[u8],
    ) -> Vec<u8> {
        let block_align = channels * (bits_per_sample / 8);
        let data_bytes = u32::try_from(pcm_data.len()).unwrap_or(u32::MAX);
        let mut out = Vec::with_capacity(44 + pcm_data.len());
        write_wav_header(
            &mut out,
            sample_rate,
            channels,
            bits_per_sample,
            block_align,
            data_bytes,
        );
        out.extend_from_slice(pcm_data);
        out
    }

    #[test]
    fn split_wav_pcm_chunks_aligns_blocks_and_passes_through_small_wavs() {
        // Stereo 16-bit PCM: block_align = 4 bytes per frame.
        // 25 frames = 100 bytes. max_data_bytes = 35 -> step = (35 / 4) * 4 = 32 bytes (8 frames).
        let pcm: Vec<u8> = (0..100u8).collect();
        let wav = make_pcm_wav(16_000, 2, 16, &pcm);
        assert!(is_wav_bytes(&wav));

        // Passthrough when data fits within max_data_bytes.
        assert!(split_wav_pcm_chunks(&wav, 100).is_none());
        assert!(split_wav_pcm_chunks(&wav, 200).is_none());

        // Split on block_align=4 boundaries: 32, 32, 32, 4.
        let chunks = split_wav_pcm_chunks(&wav, 35).expect("should split");
        assert_eq!(chunks.len(), 4);
        assert_eq!(chunks[0].len(), 44 + 32);
        assert_eq!(chunks[1].len(), 44 + 32);
        assert_eq!(chunks[2].len(), 44 + 32);
        assert_eq!(chunks[3].len(), 44 + 4);
        for chunk in &chunks {
            assert!(is_wav_bytes(chunk));
            let data_len = u32::from_le_bytes(chunk[40..44].try_into().unwrap()) as usize;
            assert_eq!(data_len, chunk.len() - 44);
            assert_eq!(data_len % 4, 0, "chunk PCM length must be block-aligned");
        }
        let reassembled: Vec<u8> = chunks
            .iter()
            .flat_map(|c| c[44..].iter().copied())
            .collect();
        assert_eq!(reassembled, pcm);

        // Non-WAV input returns None.
        assert!(!is_wav_bytes(b"not-a-wav"));
        assert!(split_wav_pcm_chunks(b"not-a-wav", 16).is_none());
    }

    #[test]
    fn write_wav_header_supports_24bit_and_handles_odd_riff_subchunk_padding() {
        let mut hdr24 = Vec::with_capacity(44);
        write_wav_header(&mut hdr24, 48_000, 2, 24, 6, 600);
        assert_eq!(hdr24.len(), 44);
        assert_eq!(&hdr24[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(hdr24[4..8].try_into().unwrap()), 636);
        assert_eq!(
            u32::from_le_bytes(hdr24[28..32].try_into().unwrap()),
            48_000 * 2 * 3
        );
        assert_eq!(u16::from_le_bytes(hdr24[32..34].try_into().unwrap()), 6);
        assert_eq!(u16::from_le_bytes(hdr24[34..36].try_into().unwrap()), 24);

        // Build a WAV with an odd-length JUNK subchunk before fmt/data.
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&0u32.to_le_bytes()); // placeholder
        wav.extend_from_slice(b"WAVE");
        wav.extend_from_slice(b"JUNK");
        wav.extend_from_slice(&3u32.to_le_bytes()); // odd size -> 1 pad byte
        wav.extend_from_slice(&[1, 2, 3, 0]);
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
        wav.extend_from_slice(&1u16.to_le_bytes()); // mono
        wav.extend_from_slice(&16_000u32.to_le_bytes());
        wav.extend_from_slice(&32_000u32.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&20u32.to_le_bytes());
        wav.extend_from_slice(&[0x11u8; 20]);
        let riff_len = (wav.len() - 8) as u32;
        wav[4..8].copy_from_slice(&riff_len.to_le_bytes());

        let chunks = split_wav_pcm_chunks(&wav, 8).expect("should parse past odd JUNK chunk");
        assert_eq!(chunks.len(), 3);
        assert_eq!(chunks[0].len(), 44 + 8);
        assert_eq!(chunks[1].len(), 44 + 8);
        assert_eq!(chunks[2].len(), 44 + 4);
    }

    #[test]
    fn transcribe_cloud_bytes_with_passes_through_small_wav_and_splits_oversized_wav() {
        let small_wav = make_pcm_wav(16_000, 1, 16, &[0u8; 1024]);
        let transcode_called = AtomicUsize::new(0);
        let single_calls = AtomicUsize::new(0);
        let small_out = transcribe_cloud_bytes_with(
            &small_wav,
            "audio/wav",
            |_, _| {
                transcode_called.fetch_add(1, Ordering::SeqCst);
                None
            },
            |bytes, mime| {
                single_calls.fetch_add(1, Ordering::SeqCst);
                assert_eq!(mime, "audio/wav");
                assert_eq!(bytes.len(), small_wav.len());
                Ok("短いメモ".to_string())
            },
        );
        assert!(small_out.is_success());
        assert_eq!(small_out.text, "短いメモ");
        assert_eq!(transcode_called.load(Ordering::SeqCst), 0);
        assert_eq!(single_calls.load(Ordering::SeqCst), 1);

        // Oversized WAV (> 8 MiB) splits into 2 chunks without invoking transcode_fn.
        let big_pcm = vec![0x22u8; CLOUD_WAV_CHUNK_MAX_BYTES + 4096];
        let big_wav = make_pcm_wav(16_000, 1, 16, &big_pcm);
        let big_calls = AtomicUsize::new(0);
        let big_out = transcribe_cloud_bytes_with(
            &big_wav,
            "audio/wav",
            |_, _| {
                transcode_called.fetch_add(1, Ordering::SeqCst);
                None
            },
            |bytes, mime| {
                assert_eq!(mime, "audio/wav");
                assert!(is_wav_bytes(bytes));
                assert!(bytes.len() <= 44 + CLOUD_WAV_CHUNK_MAX_BYTES);
                let n = big_calls.fetch_add(1, Ordering::SeqCst);
                Ok(format!("チャンク{n}"))
            },
        );
        assert!(big_out.is_success());
        assert_eq!(transcode_called.load(Ordering::SeqCst), 0);
        assert_eq!(big_calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn transcribe_cloud_bytes_with_transcodes_and_splits_large_compressed_audio() {
        let mut big_webm = vec![0x1A, 0x45, 0xDF, 0xA3];
        big_webm.resize(CLOUD_COMPRESSED_CHUNK_TRIGGER_BYTES + 64, 0x55);

        let transcoded_pcm = vec![0x10u8; CLOUD_WAV_CHUNK_MAX_BYTES + 8000];
        let transcoded_wav = make_pcm_wav(16_000, 1, 16, &transcoded_pcm);

        let calls = AtomicUsize::new(0);
        let out = transcribe_cloud_bytes_with(
            &big_webm,
            "audio/webm",
            |_, mime| {
                assert_eq!(mime, "audio/webm");
                Some(transcoded_wav.clone())
            },
            |bytes, mime| {
                assert_eq!(mime, "audio/wav");
                assert!(is_wav_bytes(bytes));
                let idx = calls.fetch_add(1, Ordering::SeqCst);
                Ok(format!("seg-{idx}"))
            },
        );
        assert!(out.is_success());
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // Small compressed audio (<= 1.5 MB) bypasses transcode_fn.
        let small_webm = vec![0x1A, 0x45, 0xDF, 0xA3, 0x01, 0x02];
        let small_transcode_calls = AtomicUsize::new(0);
        let small_out = transcribe_cloud_bytes_with(
            &small_webm,
            "audio/webm",
            |_, _| {
                small_transcode_calls.fetch_add(1, Ordering::SeqCst);
                None
            },
            |bytes, mime| {
                assert_eq!(mime, "audio/webm");
                assert_eq!(bytes, small_webm.as_slice());
                Ok("quick".to_string())
            },
        );
        assert!(small_out.is_success());
        assert_eq!(small_out.text, "quick");
        assert_eq!(small_transcode_calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn transcribe_cloud_chunks_parallel_caps_workers_at_four_and_preserves_order() {
        let chunks: Vec<Vec<u8>> = (0..8).map(|i| vec![i as u8]).collect();
        let active = AtomicUsize::new(0);
        let max_active = AtomicUsize::new(0);

        let out = transcribe_cloud_chunks_parallel(chunks, |chunk| {
            let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
            max_active.fetch_max(cur, Ordering::SeqCst);
            std::thread::sleep(std::time::Duration::from_millis(25));
            let idx = chunk[0];
            active.fetch_sub(1, Ordering::SeqCst);
            if idx == 3 {
                Err(NO_SPEECH_ERROR_MSG.to_string())
            } else {
                Ok(format!("part-{idx}"))
            }
        });

        assert!(out.is_success(), "expected success: {out:?}");
        let peak = max_active.load(Ordering::SeqCst);
        assert!(peak >= 2, "expected parallel execution, peak={peak}");
        assert!(
            peak <= CLOUD_CHUNK_MAX_CONCURRENCY,
            "concurrency must not exceed {CLOUD_CHUNK_MAX_CONCURRENCY}, peak={peak}"
        );
        assert_eq!(
            out.text,
            "part-0\npart-1\npart-2\npart-4\npart-5\npart-6\npart-7"
        );
        assert!(out.failed_chunks.is_none());
    }

    #[test]
    fn transcribe_cloud_chunks_parallel_emits_partial_outcome_and_payloads() {
        let chunks: Vec<Vec<u8>> = (0..4).map(|i| vec![i as u8]).collect();
        let out = transcribe_cloud_chunks_parallel(chunks, |chunk| match chunk[0] {
            1 => Err("Gemini API error (503): unavailable".to_string()),
            3 => Err("Gemini connection error: timeout".to_string()),
            idx => Ok(format!("段落{idx}")),
        })
        .with_cache_path("/tmp/voice-cache/rec.wav");

        assert!(!out.is_success());
        assert!(!out.no_speech);
        assert_eq!(out.text, "段落0\n段落2");
        assert_eq!(out.failed_chunks, Some(vec![1, 3]));
        assert!(out.error.contains("503"));

        let vr = out.to_voice_result_payload("req-42", "");
        assert_eq!(vr["reqId"], json!("req-42"));
        assert_eq!(vr["text"], json!("段落0\n段落2"));
        assert_eq!(vr["failedChunks"], json!([1, 3]));
        assert_eq!(vr["cachePath"], json!("/tmp/voice-cache/rec.wav"));

        let cache_payload = out.to_transcribe_cache_payload();
        assert_eq!(cache_payload["text"], json!("段落0\n段落2"));
        assert_eq!(cache_payload["partial"], json!(true));
        assert_eq!(cache_payload["noSpeech"], json!(false));
        assert_eq!(cache_payload["failedChunks"], json!([1, 3]));
        assert_eq!(
            cache_payload["cachePath"],
            json!("/tmp/voice-cache/rec.wav")
        );
    }
}
