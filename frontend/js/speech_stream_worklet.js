// AudioWorkletProcessor for syki::sok speech streaming.
// Accumulates 128-sample render quanta into Int16 PCM chunks off the main thread
// and transfers completed ArrayBuffers to the main thread via MessagePort.
'use strict';

const VALID_STREAM_BUFFERS = [512, 1024, 2048, 4096];
const DEFAULT_STREAM_BUFFER_SIZE = 1024;

class SpeechStreamProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const requested = options && options.processorOptions && options.processorOptions.bufferSize;
    this._bufferSize = VALID_STREAM_BUFFERS.includes(requested)
      ? requested
      : DEFAULT_STREAM_BUFFER_SIZE;
    this._buffer = new Int16Array(this._bufferSize);
    this._offset = 0;
  }

  process(inputs) {
    const input = inputs && inputs[0];
    const channel = input && input[0];
    if (!channel || channel.length === 0) {
      return true;
    }

    for (let i = 0; i < channel.length; i++) {
      const s = Math.max(-1, Math.min(1, channel[i]));
      this._buffer[this._offset++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this._offset >= this._bufferSize) {
        const completed = this._buffer;
        this._buffer = new Int16Array(this._bufferSize);
        this._offset = 0;
        this.port.postMessage(completed.buffer, [completed.buffer]);
      }
    }

    return true;
  }
}

registerProcessor('speech-stream-processor', SpeechStreamProcessor);
