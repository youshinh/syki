// syki::sok speech stream client: talks to speech.cpp local server via OpenAI Realtime WebSocket (/v1/realtime).
(function (global) {
  'use strict';

  const __perfVoice = (typeof window !== 'undefined' && window.__sykiPreload && window.__sykiPreload.perf && window.__sykiPreload.perf.voice) || {};
  const VALID_STREAM_BUFFERS = [512, 1024, 2048, 4096];
  const DEFAULT_STREAM_BUFFER_SIZE = VALID_STREAM_BUFFERS.includes(__perfVoice.streamBufferSize)
    ? __perfVoice.streamBufferSize
    : 1024;
  const WORKLET_MODULE_URL = 'js/speech_stream_worklet.js';
  const WORKLET_PROCESSOR_NAME = 'speech-stream-processor';

  function base64EncodePCM(pcm16) {
    const bytes = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
    const chunkSize = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
      parts.push(String.fromCharCode.apply(null, slice));
    }
    return btoa(parts.join(''));
  }

  function createSpeechStream(opts) {
    const wsUrl = opts.wsUrl;
    const stream = opts.mediaStream;
    const onDelta = opts.onDelta || function () {};
    const onComplete = opts.onComplete || function () {};
    const onError = opts.onError || function () {};

    let ws = null;
    let audioCtx = null;
    let sourceNode = null;
    let workletNode = null;
    let active = true;
    let capturing = true;
    let closeTimer = null;
    let transcriptAccum = '';

    function cleanupAudio() {
      capturing = false;
      if (workletNode) {
        try {
          if (workletNode.port) {
            workletNode.port.onmessage = null;
          }
        } catch (e) {}
        try { workletNode.disconnect(); } catch (e) {}
        workletNode = null;
      }
      if (sourceNode) {
        try { sourceNode.disconnect(); } catch (e) {}
        sourceNode = null;
      }
      if (audioCtx) {
        try { audioCtx.close(); } catch (e) {}
        audioCtx = null;
      }
    }

    function clearCloseTimer() {
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
    }

    try {
      ws = new WebSocket(wsUrl);
    } catch (e) {
      onError(e);
      return null;
    }

    ws.onopen = function () {
      if (!active || !capturing) {
        try { ws.close(); } catch (e) {}
        return;
      }
      // Initialize audio context and AudioWorkletNode
      const AudioContextClass = global.AudioContext;
      const AudioWorkletNodeClass = global.AudioWorkletNode;
      if (!AudioContextClass) {
        onError(new Error('AudioContext not supported'));
        return;
      }
      if (!AudioWorkletNodeClass) {
        onError(new Error('AudioWorkletNode not supported'));
        return;
      }

      let localAudioCtx;
      try {
        localAudioCtx = new AudioContextClass({ sampleRate: 16000 });
      } catch (err) {
        cleanupAudio();
        onError(err);
        return;
      }
      audioCtx = localAudioCtx;

      if (!localAudioCtx.audioWorklet || typeof localAudioCtx.audioWorklet.addModule !== 'function') {
        cleanupAudio();
        onError(new Error('AudioWorklet not supported'));
        return;
      }

      const bufSize = VALID_STREAM_BUFFERS.includes(opts.bufferSize)
        ? opts.bufferSize
        : DEFAULT_STREAM_BUFFER_SIZE;

      Promise.resolve()
        .then(function () {
          return localAudioCtx.audioWorklet.addModule(WORKLET_MODULE_URL);
        })
        .then(function () {
          if (!active || !capturing || !ws || ws.readyState !== WebSocket.OPEN || audioCtx !== localAudioCtx) {
            if (audioCtx === localAudioCtx) {
              cleanupAudio();
            } else {
              try { localAudioCtx.close(); } catch (e) {}
            }
            return;
          }

          sourceNode = localAudioCtx.createMediaStreamSource(stream);
          workletNode = new AudioWorkletNodeClass(localAudioCtx, WORKLET_PROCESSOR_NAME, {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            channelCount: 1,
            processorOptions: { bufferSize: bufSize }
          });

          workletNode.port.onmessage = function (e) {
            if (!active || !capturing || !ws || ws.readyState !== WebSocket.OPEN) return;
            if (!e || !e.data) return;
            const pcm16 = e.data instanceof Int16Array ? e.data : new Int16Array(e.data);
            if (pcm16.length === 0) return;
            const b64 = base64EncodePCM(pcm16);
            ws.send(JSON.stringify({
              type: 'input_audio_buffer.append',
              audio: b64
            }));
          };

          sourceNode.connect(workletNode);
          if (localAudioCtx.destination) {
            workletNode.connect(localAudioCtx.destination);
          }
        })
        .catch(function (err) {
          const shouldReport = active && capturing;
          cleanupAudio();
          if (shouldReport) onError(err);
        });
    };

    ws.onmessage = function (ev) {
      if (!active) return;
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'conversation.item.input_audio_transcription.delta' && msg.delta) {
          transcriptAccum += msg.delta;
          onDelta(transcriptAccum, msg.delta);
        } else if (msg.type === 'conversation.item.input_audio_transcription.completed') {
          const final = msg.transcript || transcriptAccum;
          onComplete(final);
          if (!capturing) {
            active = false;
            clearCloseTimer();
            if (ws) { try { ws.close(); } catch (e) {} }
          }
        }
      } catch (err) {
        // ignore parse error
      }
    };

    ws.onerror = function (ev) {
      cleanupAudio();
      clearCloseTimer();
      if (active) onError(ev);
    };

    ws.onclose = function () {
      cleanupAudio();
      clearCloseTimer();
    };

    return {
      stop: function () {
        cleanupAudio();
        if (ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
          } catch (e) {}
          clearCloseTimer();
          closeTimer = setTimeout(function () {
            closeTimer = null;
            active = false;
            if (ws) { try { ws.close(); } catch (e) {} }
          }, 300);
        } else {
          active = false;
          if (ws) { try { ws.close(); } catch (e) {} }
        }
      },
      abort: function () {
        active = false;
        clearCloseTimer();
        cleanupAudio();
        if (ws) {
          try { ws.close(); } catch (e) {}
        }
      }
    };
  }

  global.SpeechStream = {
    create: createSpeechStream
  };
})(typeof window !== 'undefined' ? window : this);
