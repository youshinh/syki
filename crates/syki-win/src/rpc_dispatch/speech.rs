use super::*;

impl CoreState {
    pub(super) fn dispatch_speech(&self, req: &RpcRequest) -> Option<RpcResponse> {
        if !matches!(
            req.method.as_str(),
            "getSpeechStatus"
                | "prefetchSpeechModel"
                | "installSpeechPartAsync"
                | "cancelSpeechInstall"
                | "removeSpeechPart"
                | "validateWhisperModelFile"
                | "transcribeAudioAsync"
                | "transcribeVoiceCache"
                | "retryVoiceCacheAsync"
                | "listVoiceCaches"
                | "keepVoiceCache"
                | "discardVoiceCache"
                | "discardAllVoiceCaches"
                | "meetingRecordingSupported"
                | "checkMeetingAudioAsync"
                | "startMeetingRecording"
                | "stopMeetingRecordingAsync"
                | "splitMeetingRecordingAsync"
                | "abortMeetingRecording"
        ) {
            return None;
        }
        Some(self.handle_speech(req))
    }

    fn handle_speech(&self, req: &RpcRequest) -> RpcResponse {
        match req.method.as_str() {
            "getSpeechStatus" => {
                let voice_cfg =
                    param_str(&req.params, 0, "voiceConfigJson").unwrap_or_else(|| "{}".into());
                RpcResponse::ok(
                    &req.id,
                    crate::speech::get_speech_status(&self.env.data_dir, &voice_cfg),
                )
            }
            "prefetchSpeechModel" => {
                crate::speech::prefetch_model_async_with_guard(
                    self.env.data_dir.clone(),
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
            "installSpeechPartAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let part = param_str(&req.params, 1, "part").unwrap_or_else(|| "model".into());
                let voice_cfg =
                    param_str(&req.params, 2, "voiceConfigJson").unwrap_or_else(|| "{}".into());
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                crate::speech::install_speech_part_async_with_guard(
                    self.env.data_dir.clone(),
                    req_id,
                    part,
                    voice_cfg,
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
            "cancelSpeechInstall" => {
                crate::speech::cancel_speech_install();
                RpcResponse::ok(&req.id, json!(true))
            }
            "removeSpeechPart" => {
                let part = param_str(&req.params, 0, "part").unwrap_or_default();
                let voice_cfg =
                    param_str(&req.params, 1, "voiceConfigJson").unwrap_or_else(|| "{}".into());
                match crate::speech::remove_speech_part(&self.env.data_dir, &part, &voice_cfg) {
                    Ok(()) => RpcResponse::ok(&req.id, json!("")),
                    Err(e) => {
                        let mut detail = crate::speech::error_detail(&e, Some(&part));
                        if let Some(obj) = detail.as_object_mut() {
                            obj.insert("code".to_string(), json!("SPEECH_REMOVE_FAILED"));
                        }
                        RpcResponse::err_with_detail(&req.id, e, detail)
                    }
                }
            }
            "validateWhisperModelFile" => {
                let path = param_str(&req.params, 0, "path").unwrap_or_default();
                let p = Path::new(path.trim());
                if let Err(e) = dialogs::validate_local_path(p) {
                    return RpcResponse::err(&req.id, e);
                }
                match crate::speech::validate_whisper_model_file(p) {
                    Ok(v) => RpcResponse::ok(&req.id, v),
                    Err(e) => {
                        let detail = crate::speech::error_detail(&e, None);
                        RpcResponse::err_with_detail(&req.id, e, detail)
                    }
                }
            }
            "transcribeAudioAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let audio_b64 = param_str(&req.params, 1, "audioBase64").unwrap_or_default();
                let mime =
                    param_str(&req.params, 2, "mimeType").unwrap_or_else(|| "audio/webm".into());
                let voice_cfg =
                    param_str(&req.params, 3, "voiceConfigJson").unwrap_or_else(|| "{}".into());
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                crate::speech::transcribe_audio_async_with_guard(
                    self.env.data_dir.clone(),
                    req_id,
                    audio_b64,
                    mime,
                    voice_cfg,
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
            "transcribeVoiceCache" => {
                let cache_path = param_str(&req.params, 0, "cachePath").unwrap_or_default();
                let voice_cfg =
                    param_str(&req.params, 1, "voiceConfigJson").unwrap_or_else(|| "{}".into());
                let p = Path::new(cache_path.trim());
                if let Err(e) = dialogs::validate_local_path(p) {
                    return RpcResponse::err(&req.id, e);
                }
                match crate::speech::transcribe_cached_file_with_config(
                    &self.env.data_dir,
                    p,
                    &voice_cfg,
                    true,
                ) {
                    Ok(t) => RpcResponse::ok(&req.id, json!(t)),
                    Err(e) => {
                        let detail = crate::speech::error_detail(&e, None);
                        RpcResponse::err_with_detail(&req.id, e, detail)
                    }
                }
            }
            "retryVoiceCacheAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let cache_path = param_str(&req.params, 1, "cachePath").unwrap_or_default();
                let voice_cfg =
                    param_str(&req.params, 2, "voiceConfigJson").unwrap_or_else(|| "{}".into());
                let p = Path::new(cache_path.trim());
                if let Err(e) = dialogs::validate_local_path(p) {
                    return RpcResponse::err(&req.id, e);
                }
                if let Err(e) =
                    crate::speech::resolve_confined_voice_cache_path(&self.env.data_dir, p)
                {
                    return RpcResponse::err(&req.id, e);
                }
                let data_dir = self.env.data_dir.clone();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                let task_guard = self.acquire_task_guard();
                std::thread::spawn(move || {
                    let _task_guard = task_guard;
                    let (text, error) = match crate::speech::transcribe_cached_file_with_config(
                        &data_dir,
                        Path::new(cache_path.trim()),
                        &voice_cfg,
                        true,
                    ) {
                        Ok(t) => (t, String::new()),
                        Err(e) => (String::new(), e),
                    };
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
                });
                RpcResponse::ok(&req.id, json!(true))
            }
            "listVoiceCaches" => {
                let list = crate::speech::list_voice_caches(&self.env.data_dir);
                RpcResponse::ok(&req.id, serde_json::to_value(list).unwrap_or(json!([])))
            }
            "keepVoiceCache" => {
                let cache_path = param_str(&req.params, 0, "cachePath").unwrap_or_default();
                let p = Path::new(cache_path.trim());
                if let Err(e) = dialogs::validate_local_path(p) {
                    return RpcResponse::err(&req.id, e);
                }
                match crate::speech::keep_voice_cache(&self.env.data_dir, p) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
            "discardVoiceCache" => {
                let cache_path = param_str(&req.params, 0, "cachePath").unwrap_or_default();
                let p = Path::new(cache_path.trim());
                if let Err(e) = dialogs::validate_local_path(p) {
                    return RpcResponse::err(&req.id, e);
                }
                match crate::speech::discard_voice_cache(&self.env.data_dir, p) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
            "discardAllVoiceCaches" => {
                match crate::speech::discard_all_voice_caches(&self.env.data_dir) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "meetingRecordingSupported" => RpcResponse::ok(&req.id, json!(true)),
            "checkMeetingAudioAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                let task_guard = self.acquire_task_guard();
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
            "startMeetingRecording" => {
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                match self
                    .meeting
                    .start_with_guard_and_sender(sender, self.acquire_task_guard())
                {
                    Ok(info) => RpcResponse::ok(&req.id, info.to_json()),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
            "stopMeetingRecordingAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let voice_cfg = param_str(&req.params, 1, "voiceConfigJson").unwrap_or_default();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                self.meeting.stop_async_with_guard(
                    self.env.data_dir.clone(),
                    req_id,
                    voice_cfg,
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
            "splitMeetingRecordingAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let voice_cfg = param_str(&req.params, 1, "voiceConfigJson").unwrap_or_default();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                self.meeting.split_async_with_guard(
                    self.env.data_dir.clone(),
                    req_id,
                    voice_cfg,
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
            "abortMeetingRecording" => RpcResponse::ok(&req.id, json!(self.meeting.abort())),

            _ => unreachable!(),
        }
    }
}
