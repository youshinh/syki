// syki::sok speech stream client: talks to speech.cpp local server via OpenAI Realtime WebSocket (/v1/realtime).
(function (global) {
  'use strict';

  const __perfVoice = (typeof window !== 'undefined' && window.__sykiPreload && window.__sykiPreload.perf && window.__sykiPreload.perf.voice) || {};
  const VALID_STREAM_BUFFERS = [512, 1024, 2048, 4096];
  const DEFAULT_STREAM_BUFFER_SIZE = VALID_STREAM_BUFFERS.includes(__perfVoice.streamBufferSize)
    ? __perfVoice.streamBufferSize
    : 1024;

  function floatTo16BitPCM(input) {
    const output = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      output[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return output;
  }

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
    let processorNode = null;
    let active = true;
    let capturing = true;
    let closeTimer = null;
    let transcriptAccum = '';

    function cleanupAudio() {
      capturing = false;
      if (processorNode) {
        try { processorNode.onaudioprocess = null; } catch (e) {}
        try { processorNode.disconnect(); } catch (e) {}
        processorNode = null;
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
      // Initialize audio context and processor
      const AudioContextClass = global.AudioContext || global.webkitAudioContext;
      if (!AudioContextClass) {
        onError(new Error('AudioContext not supported'));
        return;
      }

      audioCtx = new AudioContextClass({ sampleRate: 16000 });
      sourceNode = audioCtx.createMediaStreamSource(stream);
      const bufSize = VALID_STREAM_BUFFERS.includes(opts.bufferSize)
        ? opts.bufferSize
        : DEFAULT_STREAM_BUFFER_SIZE;
      processorNode = audioCtx.createScriptProcessor(bufSize, 1, 1);

      processorNode.onaudioprocess = function (e) {
        if (!capturing || !ws || ws.readyState !== WebSocket.OPEN) return;
        const channelData = e.inputBuffer.getChannelData(0);
        const pcm16 = floatTo16BitPCM(channelData);
        const b64 = base64EncodePCM(pcm16);
        ws.send(JSON.stringify({
          type: 'input_audio_buffer.append',
          audio: b64
        }));
      };

      sourceNode.connect(processorNode);
      processorNode.connect(audioCtx.destination);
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
