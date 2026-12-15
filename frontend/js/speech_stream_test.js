// Unit tests for speech_stream_worklet.js and speech_stream.js (AudioWorkletNode migration).
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WORKLET_PATH = path.join(__dirname, 'speech_stream_worklet.js');
const STREAM_PATH = path.join(__dirname, 'speech_stream.js');

function loadWorkletProcessorClass() {
  const registered = new Map();
  class FakeAudioWorkletProcessor {
    constructor() {
      this.posted = [];
      this.port = {
        postMessage: (data, transfer) => {
          this.posted.push({ data, transfer });
        }
      };
    }
  }
  const sandbox = {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    registerProcessor: (name, ctor) => {
      registered.set(name, ctor);
    },
    Int16Array,
    Float32Array,
    Math
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(WORKLET_PATH, 'utf8'), sandbox, { filename: 'speech_stream_worklet.js' });
  return registered;
}

function loadSpeechStreamModule(env) {
  const sandbox = Object.assign({
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Error,
    Int16Array,
    Uint8Array,
    Math,
    JSON,
    String,
    btoa: (str) => Buffer.from(str, 'binary').toString('base64')
  }, env);
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(STREAM_PATH, 'utf8'), sandbox, { filename: 'speech_stream.js' });
  return sandbox.SpeechStream;
}

function createTestHarness(opts = {}) {
  const createdWs = [];
  const createdAudioCtxs = [];
  const createdWorkletNodes = [];

  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.CONNECTING;
      this.sent = [];
      this.closed = false;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      createdWs.push(this);
    }
    open() {
      this.readyState = FakeWebSocket.OPEN;
      if (this.onopen) this.onopen();
    }
    receive(obj) {
      if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) });
    }
    send(payload) {
      this.sent.push(JSON.parse(payload));
    }
    close() {
      this.closed = true;
      this.readyState = FakeWebSocket.CLOSED;
      if (this.onclose) this.onclose();
    }
  }
  FakeWebSocket.CONNECTING = 0;
  FakeWebSocket.OPEN = 1;
  FakeWebSocket.CLOSING = 2;
  FakeWebSocket.CLOSED = 3;

  class FakeAudioContext {
    constructor(cfg) {
      this.cfg = cfg;
      this.destination = { kind: 'destination' };
      this.closed = false;
      this.addedModules = [];
      this.sources = [];
      this.audioWorklet = opts.noAudioWorklet ? undefined : {
        addModule: (url) => {
          this.addedModules.push(url);
          if (opts.addModuleImpl) return opts.addModuleImpl(url, this);
          return Promise.resolve();
        }
      };
      createdAudioCtxs.push(this);
    }
    createMediaStreamSource(stream) {
      const node = {
        stream,
        connectedTo: [],
        disconnected: false,
        connect(target) { this.connectedTo.push(target); },
        disconnect() { this.disconnected = true; }
      };
      this.sources.push(node);
      return node;
    }
    close() {
      this.closed = true;
      return Promise.resolve();
    }
  }

  class FakeAudioWorkletNode {
    constructor(ctx, name, options) {
      this.ctx = ctx;
      this.name = name;
      this.options = options;
      this.connectedTo = [];
      this.disconnected = false;
      this.port = { onmessage: null };
      createdWorkletNodes.push(this);
    }
    connect(target) {
      this.connectedTo.push(target);
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  const SpeechStream = loadSpeechStreamModule({
    WebSocket: FakeWebSocket,
    AudioContext: opts.noAudioContext ? undefined : FakeAudioContext,
    AudioWorkletNode: opts.noAudioWorkletNode ? undefined : FakeAudioWorkletNode,
    __sykiPreload: opts.preload || undefined
  });

  return { SpeechStream, createdWs, createdAudioCtxs, createdWorkletNodes, FakeWebSocket };
}

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

(async () => {
  // 1. Worklet processor: registration, accumulation, PCM16 conversion, clamping, and buffer transfer
  {
    const registered = loadWorkletProcessorClass();
    assert.ok(registered.has('speech-stream-processor'), 'registers speech-stream-processor');
    const Processor = registered.get('speech-stream-processor');

    // Empty / missing input is ignored safely
    const pEmpty = new Processor();
    assert.equal(pEmpty.process([]), true);
    assert.equal(pEmpty.process([[]]), true);
    assert.equal(pEmpty.process([[new Float32Array(0)]]), true);
    assert.equal(pEmpty.posted.length, 0);

    // Accumulates 128-sample render quanta into configured bufferSize (512 = 4 quanta)
    const p512 = new Processor({ processorOptions: { bufferSize: 512 } });
    for (let q = 0; q < 3; q++) {
      const quantum = new Float32Array(128);
      quantum.fill(0.5);
      assert.equal(p512.process([[quantum]]), true);
      assert.equal(p512.posted.length, 0, `no post before 512 samples (quantum ${q + 1})`);
    }
    const q4 = new Float32Array(128);
    q4[0] = -2.0;   // clamp -> -32768
    q4[1] = -1.0;   // -> -32768
    q4[2] = -0.5;   // -> -16384
    q4[3] = 0.0;    // -> 0
    q4[4] = 0.5;    // -> Math.trunc(0.5 * 32767) = 16383
    q4[5] = 1.0;    // -> 32767
    q4[6] = 2.5;    // clamp -> 32767
    assert.equal(p512.process([[q4]]), true);
    assert.equal(p512.posted.length, 1, 'posts once 512 samples are accumulated');

    const { data, transfer } = p512.posted[0];
    assert.ok(data instanceof ArrayBuffer, 'posts an ArrayBuffer');
    assert.equal(transfer.length, 1, 'transfers exactly one buffer');
    assert.equal(transfer[0], data, 'transfers the posted ArrayBuffer');
    assert.equal(data.byteLength, 512 * 2, '512 Int16 samples = 1024 bytes');

    const view = new Int16Array(data);
    assert.equal(view[0], Math.trunc(0.5 * 0x7fff));
    assert.equal(view[384], -32768);
    assert.equal(view[385], -32768);
    assert.equal(view[386], -16384);
    assert.equal(view[387], 0);
    assert.equal(view[388], 16383);
    assert.equal(view[389], 32767);
    assert.equal(view[390], 32767);

    // Invalid bufferSize falls back to 1024 (8 quanta)
    const pDefault = new Processor({ processorOptions: { bufferSize: 999 } });
    for (let q = 0; q < 8; q++) {
      pDefault.process([[new Float32Array(128)]]);
    }
    assert.equal(pDefault.posted.length, 1);
    assert.equal(pDefault.posted[0].data.byteLength, 1024 * 2);

    // Valid 2048 and 4096 buffer sizes
    for (const sz of [2048, 4096]) {
      const p = new Processor({ processorOptions: { bufferSize: sz } });
      const quanta = sz / 128;
      for (let q = 0; q < quanta - 1; q++) {
        p.process([[new Float32Array(128)]]);
        assert.equal(p.posted.length, 0);
      }
      p.process([[new Float32Array(128)]]);
      assert.equal(p.posted.length, 1);
      assert.equal(p.posted[0].data.byteLength, sz * 2);
    }
  }

  // 2. Normal streaming: addModule, AudioWorkletNode creation, PCM16 base64 forwarding, delta/complete, stop cleanup
  {
    const { SpeechStream, createdWs, createdAudioCtxs, createdWorkletNodes } = createTestHarness();
    const deltas = [];
    const completes = [];
    const errors = [];
    const fakeMediaStream = { id: 'mic-1' };

    const handle = SpeechStream.create({
      wsUrl: 'ws://127.0.0.1:9999/v1/realtime',
      mediaStream: fakeMediaStream,
      bufferSize: 2048,
      onDelta: (accum, delta) => deltas.push({ accum, delta }),
      onComplete: (finalText) => completes.push(finalText),
      onError: (err) => errors.push(err)
    });

    assert.ok(handle && typeof handle.stop === 'function' && typeof handle.abort === 'function');
    assert.equal(createdWs.length, 1);
    const ws = createdWs[0];
    ws.open();
    await flushMicrotasks();

    assert.equal(errors.length, 0);
    assert.equal(createdAudioCtxs.length, 1);
    const ctx = createdAudioCtxs[0];
    assert.equal(ctx.cfg.sampleRate, 16000);
    assert.deepEqual(ctx.addedModules, ['js/speech_stream_worklet.js']);
    assert.equal(ctx.sources.length, 1);
    assert.equal(ctx.sources[0].stream, fakeMediaStream);

    assert.equal(createdWorkletNodes.length, 1);
    const node = createdWorkletNodes[0];
    assert.equal(node.name, 'speech-stream-processor');
    assert.deepEqual(JSON.parse(JSON.stringify(node.options)), {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      processorOptions: { bufferSize: 2048 }
    });
    assert.deepEqual(ctx.sources[0].connectedTo, [node]);
    assert.deepEqual(node.connectedTo, [ctx.destination]);
    assert.equal(typeof node.port.onmessage, 'function');

    // Forward PCM16 ArrayBuffer from worklet port
    const samples = new Int16Array([-32768, -100, 0, 100, 32767]);
    node.port.onmessage({ data: samples.buffer });

    assert.equal(ws.sent.length, 1);
    assert.equal(ws.sent[0].type, 'input_audio_buffer.append');
    const decoded = Buffer.from(ws.sent[0].audio, 'base64');
    const expected = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
    assert.deepEqual(decoded, expected, 'base64-encoded PCM16 bytes match worklet output');

    // Delta and completed events still work
    ws.receive({ type: 'conversation.item.input_audio_transcription.delta', delta: 'hello ' });
    ws.receive({ type: 'conversation.item.input_audio_transcription.delta', delta: 'world' });
    assert.deepEqual(deltas, [
      { accum: 'hello ', delta: 'hello ' },
      { accum: 'hello world', delta: 'world' }
    ]);

    // Stop tears down worklet port, disconnects nodes, closes AudioContext, commits audio
    handle.stop();
    assert.equal(node.port.onmessage, null);
    assert.equal(node.disconnected, true);
    assert.equal(ctx.sources[0].disconnected, true);
    assert.equal(ctx.closed, true);
    assert.equal(ws.sent.length, 2);
    assert.deepEqual(ws.sent[1], { type: 'input_audio_buffer.commit' });

    // Completing after stop closes WS immediately
    ws.receive({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'hello world' });
    assert.deepEqual(completes, ['hello world']);
    assert.equal(ws.closed, true);
  }

  // 3. Buffer size validation: invalid opts.bufferSize falls back to preload / default 1024
  {
    const h1 = createTestHarness();
    const s1 = h1.SpeechStream.create({ wsUrl: 'ws://127.0.0.1/rt', mediaStream: {}, bufferSize: 1234 });
    h1.createdWs[0].open();
    await flushMicrotasks();
    assert.equal(h1.createdWorkletNodes[0].options.processorOptions.bufferSize, 1024);
    s1.abort();

    const h2 = createTestHarness({ preload: { perf: { voice: { streamBufferSize: 4096 } } } });
    const s2 = h2.SpeechStream.create({ wsUrl: 'ws://127.0.0.1/rt', mediaStream: {}, bufferSize: 777 });
    h2.createdWs[0].open();
    await flushMicrotasks();
    assert.equal(h2.createdWorkletNodes[0].options.processorOptions.bufferSize, 4096);
    s2.abort();
  }

  // 4. Early stop() while addModule is still pending
  {
    let resolveAddModule;
    const { SpeechStream, createdWs, createdAudioCtxs, createdWorkletNodes } = createTestHarness({
      addModuleImpl: () => new Promise((resolve) => { resolveAddModule = resolve; })
    });
    const errors = [];
    const handle = SpeechStream.create({
      wsUrl: 'ws://127.0.0.1/rt',
      mediaStream: {},
      onError: (err) => errors.push(err)
    });

    const ws = createdWs[0];
    ws.open();
    await flushMicrotasks();
    assert.equal(typeof resolveAddModule, 'function', 'addModule is pending');

    // User stops before addModule settles
    handle.stop();
    assert.equal(createdAudioCtxs[0].closed, true, 'AudioContext closed on stop()');
    assert.deepEqual(ws.sent, [{ type: 'input_audio_buffer.commit' }]);

    // Now addModule resolves
    resolveAddModule();
    await flushMicrotasks();

    assert.equal(createdWorkletNodes.length, 0, 'no AudioWorkletNode created after stop()');
    assert.equal(createdAudioCtxs[0].sources.length, 0, 'no MediaStreamSource created after stop()');
    assert.equal(ws.sent.length, 1, 'no audio frames sent after stop()');
    assert.equal(errors.length, 0);
    handle.abort(); // clear closeTimer so Node exits promptly
  }

  // 5. Early abort() while addModule is pending (both resolve and reject paths)
  {
    let resolveAddModule;
    const hResolve = createTestHarness({
      addModuleImpl: () => new Promise((resolve) => { resolveAddModule = resolve; })
    });
    const errors1 = [];
    const handle1 = hResolve.SpeechStream.create({
      wsUrl: 'ws://127.0.0.1/rt',
      mediaStream: {},
      onError: (err) => errors1.push(err)
    });
    hResolve.createdWs[0].open();
    await flushMicrotasks();

    handle1.abort();
    assert.equal(hResolve.createdWs[0].closed, true);
    assert.equal(hResolve.createdAudioCtxs[0].closed, true);

    resolveAddModule();
    await flushMicrotasks();
    assert.equal(hResolve.createdWorkletNodes.length, 0, 'no AudioWorkletNode created after abort()');
    assert.equal(hResolve.createdWs[0].sent.length, 0, 'no frames sent after abort()');
    assert.equal(errors1.length, 0);

    let rejectAddModule;
    const hReject = createTestHarness({
      addModuleImpl: () => new Promise((_, reject) => { rejectAddModule = reject; })
    });
    const errors2 = [];
    const handle2 = hReject.SpeechStream.create({
      wsUrl: 'ws://127.0.0.1/rt',
      mediaStream: {},
      onError: (err) => errors2.push(err)
    });
    hReject.createdWs[0].open();
    await flushMicrotasks();

    handle2.abort();
    rejectAddModule(new Error('module aborted'));
    await flushMicrotasks();
    assert.equal(errors2.length, 0, 'aborted stream does not surface late addModule rejection');
  }

  // 6. Error handling: addModule failure cleans up audio and calls onError(err)
  {
    const loadErr = new Error('CSP blocked worklet');
    const { SpeechStream, createdWs, createdAudioCtxs, createdWorkletNodes } = createTestHarness({
      addModuleImpl: () => Promise.reject(loadErr)
    });
    const errors = [];
    const handle = SpeechStream.create({
      wsUrl: 'ws://127.0.0.1/rt',
      mediaStream: {},
      onError: (err) => errors.push(err)
    });

    createdWs[0].open();
    await flushMicrotasks();

    assert.equal(createdAudioCtxs[0].closed, true, 'cleanupAudio closed AudioContext on failure');
    assert.equal(createdWorkletNodes.length, 0);
    assert.deepEqual(errors, [loadErr]);
    handle.abort();
  }

  // 7. Error handling: missing AudioContext / AudioWorkletNode / audioWorklet
  {
    const hNoCtx = createTestHarness({ noAudioContext: true });
    const errs1 = [];
    const s1 = hNoCtx.SpeechStream.create({ wsUrl: 'ws://127.0.0.1/rt', mediaStream: {}, onError: (e) => errs1.push(e) });
    hNoCtx.createdWs[0].open();
    assert.equal(errs1.length, 1);
    assert.match(errs1[0].message, /AudioContext not supported/);
    s1.abort();

    const hNoNode = createTestHarness({ noAudioWorkletNode: true });
    const errs2 = [];
    const s2 = hNoNode.SpeechStream.create({ wsUrl: 'ws://127.0.0.1/rt', mediaStream: {}, onError: (e) => errs2.push(e) });
    hNoNode.createdWs[0].open();
    assert.equal(errs2.length, 1);
    assert.match(errs2[0].message, /AudioWorkletNode not supported/);
    s2.abort();

    const hNoWorklet = createTestHarness({ noAudioWorklet: true });
    const errs3 = [];
    const s3 = hNoWorklet.SpeechStream.create({ wsUrl: 'ws://127.0.0.1/rt', mediaStream: {}, onError: (e) => errs3.push(e) });
    hNoWorklet.createdWs[0].open();
    assert.equal(errs3.length, 1);
    assert.match(errs3[0].message, /AudioWorklet not supported/);
    assert.equal(hNoWorklet.createdAudioCtxs[0].closed, true);
    s3.abort();
  }

  console.log('PASS: speech_stream_test (worklet processor, AudioWorkletNode streaming, buffer sizing, early stop/abort, error handling)');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
