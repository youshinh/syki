use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use syki_core::rpc::{RpcEvent, RpcRequest, RpcResponse};
use syki_core::rpc_router::param_str;

use crate::host_lifecycle::TaskGuardToken;
use crate::{dialogs, meeting_audio, speech};

use super::{CoreState, EventSender, RpcLane, RpcRoute};

fn dispatch_meeting_recording_async(
    state: &CoreState,
    req: &RpcRequest,
    action: fn(
        &meeting_audio::MeetingRecorder,
        PathBuf,
        String,
        String,
        Option<EventSender>,
        Option<TaskGuardToken>,
    ),
) -> RpcResponse {
    let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
    let voice_cfg = param_str(&req.params, 1, "voiceConfigJson").unwrap_or_default();
    action(
        &state.media_pty.meeting,
        state.workspace.env.data_dir.clone(),
        req_id,
        voice_cfg,
        state.clone_event_sender(),
        state.acquire_task_guard(),
    );
    RpcResponse::ok(&req.id, json!(true))
}

fn handle_get_speech_status(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let voice_cfg = param_str(&req.params, 0, "voiceConfigJson").unwrap_or_else(|| "{}".into());
    RpcResponse::ok(
        &req.id,
        speech::get_speech_status(&state.workspace.env.data_dir, &voice_cfg),
    )
}

fn handle_prefetch_speech_model(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    speech::prefetch_model_async_with_guard(
        state.workspace.env.data_dir.clone(),
        state.acquire_task_guard(),
    );
    RpcResponse::ok(&req.id, json!(true))
}

fn handle_install_speech_part_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
    let part = param_str(&req.params, 1, "part").unwrap_or_else(|| "model".into());
    let voice_cfg = param_str(&req.params, 2, "voiceConfigJson").unwrap_or_else(|| "{}".into());
    let sender = state.clone_event_sender();
    speech::install_speech_part_async_with_guard(
        state.workspace.env.data_dir.clone(),
        req_id,
        part,
        voice_cfg,
        sender,
        state.acquire_task_guard(),
    );
    RpcResponse::ok(&req.id, json!(true))
}

fn handle_cancel_speech_install(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let req_id = param_str(&req.params, 0, "reqId");
    speech::cancel_speech_install(req_id.as_deref());
    RpcResponse::ok(&req.id, json!(true))
}

fn handle_remove_speech_part(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let part = param_str(&req.params, 0, "part").unwrap_or_default();
    let voice_cfg = param_str(&req.params, 1, "voiceConfigJson").unwrap_or_else(|| "{}".into());
    match speech::remove_speech_part(&state.workspace.env.data_dir, &part, &voice_cfg) {
        Ok(()) => RpcResponse::ok(&req.id, json!("")),
        Err(e) => {
            let mut detail = speech::error_detail(&e, Some(&part));
            if let Some(obj) = detail.as_object_mut() {
                obj.insert("code".to_string(), json!("SPEECH_REMOVE_FAILED"));
            }
            RpcResponse::err_with_detail(&req.id, e, detail)
        }
    }
}

fn handle_validate_whisper_model_file(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let path = param_str(&req.params, 0, "path").unwrap_or_default();
    let p = Path::new(path.trim());
    if let Err(e) = dialogs::validate_local_path(p) {
        return RpcResponse::err(&req.id, e);
    }
    match speech::validate_whisper_model_file(p) {
        Ok(v) => RpcResponse::ok(&req.id, v),
        Err(e) => {
            let detail = speech::error_detail(&e, None);
            RpcResponse::err_with_detail(&req.id, e, detail)
        }
    }
}

fn handle_transcribe_audio_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
    let audio_b64 = param_str(&req.params, 1, "audioBase64").unwrap_or_default();
    let mime = param_str(&req.params, 2, "mimeType").unwrap_or_else(|| "audio/webm".into());
    let voice_cfg = param_str(&req.params, 3, "voiceConfigJson").unwrap_or_else(|| "{}".into());
    let sender = state.clone_event_sender();
    speech::transcribe_audio_async_with_guard(
        state.workspace.env.data_dir.clone(),
        req_id,
        audio_b64,
        mime,
        voice_cfg,
        sender,
        state.acquire_task_guard(),
    );
    RpcResponse::ok(&req.id, json!(true))
}

fn handle_transcribe_voice_cache(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let cache_path = param_str(&req.params, 0, "cachePath").unwrap_or_default();
    let voice_cfg = param_str(&req.params, 1, "voiceConfigJson").unwrap_or_else(|| "{}".into());
    let p = Path::new(cache_path.trim());
    if let Err(e) = dialogs::validate_local_path(p) {
        return RpcResponse::err(&req.id, e);
    }
    if let Err(e) = speech::resolve_confined_voice_cache_path(&state.workspace.env.data_dir, p) {
        return RpcResponse::err(&req.id, e);
    }
    let outcome = speech::transcribe_cached_file_outcome_with_config(
        &state.workspace.env.data_dir,
        p,
        &voice_cfg,
        false,
    );
    RpcResponse::ok(&req.id, outcome.to_transcribe_cache_payload())
}

fn handle_retry_voice_cache_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
    let cache_path = param_str(&req.params, 1, "cachePath").unwrap_or_default();
    let voice_cfg = param_str(&req.params, 2, "voiceConfigJson").unwrap_or_else(|| "{}".into());
    let p = Path::new(cache_path.trim());
    if let Err(e) = dialogs::validate_local_path(p) {
        return RpcResponse::err(&req.id, e);
    }
    if let Err(e) = speech::resolve_confined_voice_cache_path(&state.workspace.env.data_dir, p) {
        return RpcResponse::err(&req.id, e);
    }
    let data_dir = state.workspace.env.data_dir.clone();
    let sender = state.clone_event_sender();
    let task_guard = state.acquire_task_guard();
    std::thread::spawn(move || {
        let _task_guard = task_guard;
        let mut outcome = speech::transcribe_cached_file_outcome_with_config(
            &data_dir,
            Path::new(cache_path.trim()),
            &voice_cfg,
            true,
        );
        speech::apply_cloud_refinement_for_config_json(&data_dir, &voice_cfg, &mut outcome);
        if let Some(tx) = sender {
            tx(RpcEvent {
                topic: "voice:result".to_string(),
                payload: outcome.to_voice_result_payload(&req_id, ""),
            });
        }
    });
    RpcResponse::ok(&req.id, json!(true))
}

fn handle_list_voice_caches(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let list = speech::list_voice_caches(&state.workspace.env.data_dir);
    RpcResponse::ok(&req.id, serde_json::to_value(list).unwrap_or(json!([])))
}

fn handle_keep_voice_cache(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let cache_path = param_str(&req.params, 0, "cachePath").unwrap_or_default();
    let note_dir = param_str(&req.params, 1, "noteDir").unwrap_or_default();
    let p = Path::new(cache_path.trim());
    if let Err(e) = dialogs::validate_local_path(p) {
        return RpcResponse::err(&req.id, e);
    }
    let note_dir_trimmed = note_dir.trim();
    let note_dir_opt = (!note_dir_trimmed.is_empty()).then(|| Path::new(note_dir_trimmed));
    let allowed_roots = state.authorized_drawing_roots();
    match speech::keep_voice_cache_to_note_dir(
        &state.workspace.env.data_dir,
        p,
        note_dir_opt,
        &allowed_roots,
    ) {
        Ok(res) => RpcResponse::ok(&req.id, serde_json::to_value(res).unwrap_or(Value::Null)),
        Err(e) => RpcResponse::err(&req.id, e),
    }
}

fn handle_discard_voice_cache(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let cache_path = param_str(&req.params, 0, "cachePath").unwrap_or_default();
    let p = Path::new(cache_path.trim());
    if let Err(e) = dialogs::validate_local_path(p) {
        return RpcResponse::err(&req.id, e);
    }
    match speech::discard_voice_cache(&state.workspace.env.data_dir, p) {
        Ok(()) => RpcResponse::ok(&req.id, json!(true)),
        Err(e) => RpcResponse::err(&req.id, e),
    }
}

fn handle_discard_all_voice_caches(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    match speech::discard_all_voice_caches(&state.workspace.env.data_dir) {
        Ok(()) => RpcResponse::ok(&req.id, json!(true)),
        Err(e) => RpcResponse::err(&req.id, e),
    }
}

fn handle_meeting_recording_supported(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    RpcResponse::ok(&req.id, json!(true))
}

fn handle_check_meeting_audio_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
    let sender = state.clone_event_sender();
    let task_guard = state.acquire_task_guard();
    std::thread::spawn(move || {
        let _task_guard = task_guard;
        let probe = meeting_audio::probe_wasapi_endpoints();
        if let Some(tx) = sender {
            tx(RpcEvent {
                topic: "meeting:check".to_string(),
                payload: json!({
                    "reqId": req_id,
                    "json": probe.to_string()
                }),
            });
        }
    });
    RpcResponse::ok(&req.id, json!(true))
}

fn handle_start_meeting_recording(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let sender = state.clone_event_sender();
    match state
        .media_pty
        .meeting
        .start_with_guard_and_sender(sender, state.acquire_task_guard())
    {
        Ok(info) => RpcResponse::ok(&req.id, info.to_json()),
        Err(e) => RpcResponse::err(&req.id, e),
    }
}

fn handle_stop_meeting_recording_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    dispatch_meeting_recording_async(
        state,
        req,
        meeting_audio::MeetingRecorder::stop_async_with_guard,
    )
}

fn handle_split_meeting_recording_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    dispatch_meeting_recording_async(
        state,
        req,
        meeting_audio::MeetingRecorder::split_async_with_guard,
    )
}

fn handle_abort_meeting_recording(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    RpcResponse::ok(&req.id, json!(state.media_pty.meeting.abort()))
}

pub(super) const ROUTES: &[RpcRoute] = &[
    RpcRoute::new("getSpeechStatus", RpcLane::Search, handle_get_speech_status),
    RpcRoute::new("prefetchSpeechModel", RpcLane::Fast, handle_prefetch_speech_model),
    RpcRoute::new("installSpeechPartAsync", RpcLane::Fast, handle_install_speech_part_async),
    RpcRoute::new("cancelSpeechInstall", RpcLane::Fast, handle_cancel_speech_install),
    RpcRoute::new("removeSpeechPart", RpcLane::Blocking, handle_remove_speech_part),
    RpcRoute::new("validateWhisperModelFile", RpcLane::Search, handle_validate_whisper_model_file),
    RpcRoute::new("transcribeAudioAsync", RpcLane::Fast, handle_transcribe_audio_async),
    RpcRoute::new("transcribeVoiceCache", RpcLane::Blocking, handle_transcribe_voice_cache),
    RpcRoute::new("retryVoiceCacheAsync", RpcLane::Fast, handle_retry_voice_cache_async),
    RpcRoute::new("listVoiceCaches", RpcLane::Search, handle_list_voice_caches),
    RpcRoute::new("keepVoiceCache", RpcLane::Io, handle_keep_voice_cache),
    RpcRoute::new("discardVoiceCache", RpcLane::Io, handle_discard_voice_cache),
    RpcRoute::new("discardAllVoiceCaches", RpcLane::Blocking, handle_discard_all_voice_caches),
    RpcRoute::new("meetingRecordingSupported", RpcLane::Fast, handle_meeting_recording_supported),
    RpcRoute::new("checkMeetingAudioAsync", RpcLane::Fast, handle_check_meeting_audio_async),
    RpcRoute::new("startMeetingRecording", RpcLane::Blocking, handle_start_meeting_recording),
    RpcRoute::new("stopMeetingRecordingAsync", RpcLane::Fast, handle_stop_meeting_recording_async),
    RpcRoute::new("splitMeetingRecordingAsync", RpcLane::Fast, handle_split_meeting_recording_async),
    RpcRoute::new("abortMeetingRecording", RpcLane::Blocking, handle_abort_meeting_recording),
];
