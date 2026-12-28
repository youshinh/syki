const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const proxyMod = require('./backend_proxy.js');
const { createPostMessageBackendProxy, KEPT_METHODS, DEFAULT_METHOD_TIMEOUTS } = proxyMod;

function makeMockWebView() {
  const sent = [];
  const handlers = new Set();
  return {
    sent,
    postMessage(msg) {
      sent.push(msg);
    },
    addEventListener(type, fn) {
      if (type === 'message') handlers.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'message') handlers.delete(fn);
    },
    emit(data) {
      for (const fn of Array.from(handlers)) {
        fn({ data });
      }
    },
    listenerCount() {
      return handlers.size;
    }
  };
}

async function run() {
  // 1. 0-arg RPC request sends {} params and resolves result
  {
    const wv = makeMockWebView();
    const backend = createPostMessageBackendProxy({ webview: wv, targetWindow: {} });
    const p = backend.getAppVersion();
    assert.deepStrictEqual(wv.sent, [{ id: '1', method: 'getAppVersion', params: {} }]);
    wv.emit({ id: '1', ok: true, result: '2.0.0-lite' });
    assert.strictEqual(await p, '2.0.0-lite');
  }

  // 2. Positional arguments serialize as array and handle JSON string responses
  {
    const wv = makeMockWebView();
    const backend = createPostMessageBackendProxy({ webview: wv, targetWindow: {} });
    const p = backend.saveFileChecked('C:\\notes\\a.md', 'hello', 'UTF-8', 'sig-1');
    assert.deepStrictEqual(wv.sent, [{
      id: '1',
      method: 'saveFileChecked',
      params: ['C:\\notes\\a.md', 'hello', 'UTF-8', 'sig-1']
    }]);
    wv.emit(JSON.stringify({ id: '1', ok: true, result: { saved: true, newSig: 'sig-2' } }));
    assert.deepStrictEqual(await p, { saved: true, newSig: 'sig-2' });
  }

  // 3. Structured conflict error preserves err.code and err.detail; malformed JSON is ignored
  {
    const wv = makeMockWebView();
    const backend = createPostMessageBackendProxy({ webview: wv, targetWindow: {} });
    const p = backend.saveFileChecked('C:\\notes\\a.md', 'x', 'UTF-8', 'old');
    wv.emit('{not valid json');
    wv.emit({ id: '1', ok: false, error: 'conflict', result: { code: 'conflict', currentSig: 'sig-9' } });
    await assert.rejects(p, (err) => {
      assert.strictEqual(err.message, 'conflict');
      assert.strictEqual(err.code, 'conflict');
      assert.deepStrictEqual(err.detail, { code: 'conflict', currentSig: 'sig-9' });
      return true;
    });
  }

  // 4. Timeout rejects stalled requests and __dispose cleans listeners + pending promises
  {
    const wv = makeMockWebView();
    const timed = createPostMessageBackendProxy({ webview: wv, targetWindow: {}, timeoutMs: 20 });
    await assert.rejects(timed.getConfig(), /RPC timeout after 20ms: getConfig/);
    timed.__dispose();
    assert.strictEqual(wv.listenerCount(), 0);

    const wv2 = makeMockWebView();
    const disposable = createPostMessageBackendProxy({ webview: wv2, targetWindow: {} });
    assert.strictEqual(wv2.listenerCount(), 1);
    const inflight = disposable.getSession();
    disposable.__dispose();
    assert.strictEqual(wv2.listenerCount(), 0);
    await assert.rejects(inflight, /backend proxy disposed/);
    await assert.rejects(disposable.getAppVersion(), /backend proxy disposed/);
  }

  // 5. RpcEvent routing to global callbacks and onEvent subscribe/unsubscribe
  {
    const wv = makeMockWebView();
    const calls = [];
    const targetWindow = {
      __onDiskTextSeen(p, res) { calls.push(['disk', p, res]); },
      __sykiBeforeQuit() { calls.push(['flush']); },
      __onLLMResult(reqId, result, err) { calls.push(['llm', reqId, result, err]); },
      __semanticProgress(fd, ft, cd, ct) { calls.push(['sem', fd, ft, cd, ct]); },
      __onPtyData(id, b64) { calls.push(['pty', id, b64]); },
      __onVoiceResult(reqId, text, err, cachePath, refineErr) { calls.push(['voice', reqId, text, err, cachePath, refineErr]); },
      __onMeetingFault(payload) { calls.push(['meetingFault', payload]); },
      __onPiiInstall(reqId, stage, state, done, total, message) { calls.push(['pii', reqId, stage, state, done, total, message]); }
    };
    const backend = createPostMessageBackendProxy({ webview: wv, targetWindow });
    const customEvents = [];
    const unsub = backend.onEvent('file:changed', (payload) => customEvents.push(payload));

    wv.emit({ topic: 'file:changed', payload: { path: 'a.md', sig: 's2' } });
    wv.emit({ topic: 'host:flushSession', payload: {} });
    wv.emit({ topic: 'llm:result', payload: { reqId: 'r1', result: 'ok', error: '' } });
    wv.emit({ topic: 'semantic:progress', payload: { filesDone: 2, filesTotal: 5, chunksDone: 8, chunksTotal: 20 } });
    wv.emit({ topic: 'pty:data', payload: { id: 'p1', b64: 'YWJj' } });
    wv.emit({ topic: 'voice:result', payload: { reqId: 'v1', text: 'hi', error: '', cachePath: 'c.wav', refineErr: '' } });
    wv.emit({ topic: 'meeting:fault', payload: { stream: 'microphone', degraded: true, stopped: false, hasBufferedAudio: true } });
    wv.emit({ topic: 'pii:install', payload: { reqId: 'pii1', stage: 'model', state: 'progress', done: 50, total: 100, message: 'model.onnx' } });

    unsub();
    wv.emit({ topic: 'file:changed', payload: { path: 'b.md', sig: 's3' } });

    assert.deepStrictEqual(calls, [
      ['disk', 'a.md', { path: 'a.md', sig: 's2' }],
      ['flush'],
      ['llm', 'r1', 'ok', ''],
      ['sem', 2, 5, 8, 20],
      ['pty', 'p1', 'YWJj'],
      ['voice', 'v1', 'hi', '', 'c.wav', ''],
      ['meetingFault', { stream: 'microphone', degraded: true, stopped: false, hasBufferedAudio: true }],
      ['pii', 'pii1', 'model', 'progress', 50, 100, 'model.onnx'],
      ['disk', 'b.md', { path: 'b.md', sig: 's3' }]
    ]);
    assert.deepStrictEqual(customEvents, [{ path: 'a.md', sig: 's2' }]);
  }

  // 6. Pruned methods are strictly excluded from KEPT_METHODS and proxy object
  {
    const pruned = [
      'startMobileDrop', 'jevPredict', 'jevExecuteAsync', 'runSlotAgentAsync',
      'lessonPlan', 'tagEdit', 'deepSearchPlan', 'packExport', 'triggerGitSync',
      'testDiscordBridgeConnection', 'setupOllamaGemma4Async', 'startOllamaService',
      'stopGhostServer', 'stopDecisionServer', 'ptyLaunchElevated'
    ];
    for (const name of pruned) {
      assert.ok(!KEPT_METHODS.includes(name), `pruned method present in KEPT_METHODS: ${name}`);
    }
    const wv = makeMockWebView();
    const backend = createPostMessageBackendProxy({ webview: wv, targetWindow: {} });
    for (const name of pruned) {
      assert.strictEqual(backend[name], undefined, `pruned method exposed on proxy: ${name}`);
    }
  }

  // 7. Existing window.backend (e.g. mock_backend.js) is never overwritten on load; live WebView2 attaches cleanly
  {
    const code = fs.readFileSync(path.join(__dirname, 'backend_proxy.js'), 'utf8');
    const sentinel = { existingMock: true };
    const ctxWithMock = {
      window: null,
      chrome: { webview: makeMockWebView() },
      backend: sentinel
    };
    ctxWithMock.window = ctxWithMock;
    vm.runInNewContext(code, ctxWithMock);
    assert.strictEqual(ctxWithMock.backend, sentinel);

    const wv = makeMockWebView();
    const ctxWebView = {
      window: null,
      chrome: { webview: wv }
    };
    ctxWebView.window = ctxWebView;
    vm.runInNewContext(code, ctxWebView);
    assert.ok(ctxWebView.backend && typeof ctxWebView.backend.getAppVersion === 'function');
    assert.strictEqual(wv.listenerCount(), 1);
  }

  // 8. Backend proxy exposes kept session/decision/disk-sig methods and routes llm:decisionResult events
  {
    const wv = makeMockWebView();
    const decisionHookCalls = [];
    const targetWindow = {
      __onLLMDecisionResult(reqId, choiceId, reason, by, ok) {
        decisionHookCalls.push({ reqId, choiceId, reason, by, ok });
      }
    };
    const backend = createPostMessageBackendProxy({ webview: wv, targetWindow });
    assert.strictEqual(typeof backend.queryDecisionAsync, 'function');
    assert.strictEqual(typeof backend.cancelLLMRequest, 'function');
    assert.strictEqual(typeof backend.saveSessionDelta, 'function');
    assert.strictEqual(typeof backend.saveSessionDeltaSync, 'function');
    assert.strictEqual(typeof backend.checkFilesDiskSig, 'function');
    assert.ok(KEPT_METHODS.includes('saveSessionDelta'));
    assert.ok(KEPT_METHODS.includes('saveSessionDeltaSync'));
    assert.ok(KEPT_METHODS.includes('checkFilesDiskSig'));

    // Structured delta objects are forwarded verbatim over WebView2 postMessage without stringifying
    const structuredDelta = {
      manifest: { version: 2, activeTabId: 't1', tabs: [{ id: 't1', hasBuffer: true, contentRev: 1 }] },
      buffers: { t1: 'structured body' },
      bufferRevs: { t1: 1 },
      removeBuffers: []
    };
    const deltaPromise = backend.saveSessionDelta(structuredDelta);
    assert.strictEqual(wv.sent.length, 1);
    assert.strictEqual(wv.sent[0].method, 'saveSessionDelta');
    assert.strictEqual(wv.sent[0].params[0], structuredDelta);
    wv.emit({ id: wv.sent[0].id, ok: true, result: true });
    assert.strictEqual(await deltaPromise, true);

    const deltaSyncPromise = backend.saveSessionDeltaSync(structuredDelta);
    assert.strictEqual(wv.sent.length, 2);
    assert.strictEqual(wv.sent[1].method, 'saveSessionDeltaSync');
    assert.strictEqual(wv.sent[1].params[0], structuredDelta);
    wv.emit({ id: wv.sent[1].id, ok: true, result: true });
    assert.strictEqual(await deltaSyncPromise, true);

    wv.sent.length = 0;

    // Batch checkFilesDiskSig serializes paths array as positional param
    const batchPromise = backend.checkFilesDiskSig(['C:\\notes\\a.md', 'C:\\notes\\b.md']);
    assert.deepStrictEqual(wv.sent, [{
      id: '3',
      method: 'checkFilesDiskSig',
      params: [['C:\\notes\\a.md', 'C:\\notes\\b.md']]
    }]);
    wv.emit({
      id: '3',
      ok: true,
      result: [
        { path: 'C:\\notes\\a.md', sig: '1-1c2ba782c97901', ok: true },
        { path: 'C:\\notes\\b.md', sig: '', ok: false, error: 'not found' }
      ]
    });
    assert.deepStrictEqual(await batchPromise, [
      { path: 'C:\\notes\\a.md', sig: '1-1c2ba782c97901', ok: true },
      { path: 'C:\\notes\\b.md', sig: '', ok: false, error: 'not found' }
    ]);

    // Emit out-of-order events over WebView2 bridge
    wv.emit({ topic: 'llm:decisionResult', payload: { reqId: 'd-2', choiceId: 'memo', reason: 'plain note', by: 'model', ok: true } });
    wv.emit({ topic: 'llm:result', payload: { reqId: 'l-1', result: 'generated text', error: '' } });
    wv.emit({ topic: 'llm:decisionResult', payload: { reqId: 'd-1', choiceId: 'task', reason: 'has due date', by: 'model', ok: true } });
    wv.emit({ topic: 'llm:decisionResult', payload: { reqId: 'd-3', choiceId: 'bug', reason: 'late', by: 'model', ok: true } });

    assert.strictEqual(decisionHookCalls.length, 3);
    assert.strictEqual(decisionHookCalls[0].reqId, 'd-2');
    assert.strictEqual(decisionHookCalls[1].reqId, 'd-1');

    backend.__dispose();
  }

  // 9. resolveDroppedFilePaths uses postMessageWithAdditionalObjects when supported, or falls back to []
  {
    const additionalCalls = [];
    const wvWithAdd = makeMockWebView();
    wvWithAdd.postMessageWithAdditionalObjects = (msg, objs) => {
      additionalCalls.push({ msg, objs });
    };
    const backendWithAdd = createPostMessageBackendProxy({ webview: wvWithAdd, targetWindow: {} });
    const fakeFile = { name: 'external.txt' };
    const p = backendWithAdd.resolveDroppedFilePaths([fakeFile]);
    assert.strictEqual(additionalCalls.length, 1);
    assert.strictEqual(additionalCalls[0].msg.method, 'resolveDroppedFilePaths');
    assert.strictEqual(additionalCalls[0].objs[0], fakeFile);
    wvWithAdd.emit({ id: additionalCalls[0].msg.id, ok: true, result: ['C:\\outside\\external.txt'] });
    assert.deepStrictEqual(await p, ['C:\\outside\\external.txt']);
    backendWithAdd.__dispose();

    const wvWithoutAdd = makeMockWebView();
    const backendWithoutAdd = createPostMessageBackendProxy({ webview: wvWithoutAdd, targetWindow: {} });
    assert.deepStrictEqual(await backendWithoutAdd.resolveDroppedFilePaths([fakeFile]), []);
    backendWithoutAdd.__dispose();
  }

  // 10. host:flushSession with close:true awaits __sykiBeforeQuit and posts __host_close_ack
  {
    const wv = makeMockWebView();
    let resolveFlush;
    const events = [];
    const targetWindow = {
      __sykiBeforeQuit(payload) {
        events.push(['beforeQuit', payload]);
        return new Promise((resolve) => {
          resolveFlush = resolve;
        });
      }
    };
    const backend = createPostMessageBackendProxy({ webview: wv, targetWindow });

    // Non-close flush must NOT emit __host_close_ack.
    wv.emit({ topic: 'host:flushSession', payload: {} });
    resolveFlush();
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(wv.sent, []);

    // Close flush waits for async __sykiBeforeQuit before posting __host_close_ack.
    wv.emit({ topic: 'host:flushSession', payload: { close: true } });
    assert.deepStrictEqual(wv.sent, [], 'close ack must not be sent before flush resolves');
    resolveFlush();
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(wv.sent, [{ __host_close_ack: true }]);
    backend.__dispose();

    // Rejection or missing __sykiBeforeQuit still posts __host_close_ack so host never hangs.
    const wvErr = makeMockWebView();
    const backendErr = createPostMessageBackendProxy({
      webview: wvErr,
      targetWindow: {
        __sykiBeforeQuit() {
          return Promise.reject(new Error('flush failed'));
        }
      }
    });
    wvErr.emit({ topic: 'host:flushSession', payload: { close: true } });
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(wvErr.sent, [{ __host_close_ack: true }]);
    backendErr.__dispose();

    const wvNoHook = makeMockWebView();
    const backendNoHook = createPostMessageBackendProxy({ webview: wvNoHook, targetWindow: {} });
    wvNoHook.emit({ topic: 'host:flushSession', payload: { close: true } });
    assert.deepStrictEqual(wvNoHook.sent, [{ __host_close_ack: true }]);
    backendNoHook.__dispose();
  }

  // 10b. host:flushSession with hide:true and valid token awaits __sykiBeforeQuit and posts __host_hide_ack
  {
    const wv = makeMockWebView();
    let resolveFlush;
    const targetWindow = {
      __sykiBeforeQuit() {
        return new Promise((resolve) => {
          resolveFlush = resolve;
        });
      }
    };
    const backend = createPostMessageBackendProxy({ webview: wv, targetWindow });

    // Hide flush with valid positive integer token waits for async flush before posting __host_hide_ack.
    wv.emit({ topic: 'host:flushSession', payload: { hide: true, token: 42 } });
    assert.deepStrictEqual(wv.sent, [], 'hide ack must not be sent before flush resolves');
    resolveFlush();
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(wv.sent, [{ __host_hide_ack: true, token: 42 }]);

    // Malformed hide payload (missing or non-positive token) must not emit __host_hide_ack.
    wv.sent.length = 0;
    wv.emit({ topic: 'host:flushSession', payload: { hide: true } });
    resolveFlush();
    await new Promise((r) => setImmediate(r));
    wv.emit({ topic: 'host:flushSession', payload: { hide: true, token: 0 } });
    resolveFlush();
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(wv.sent, []);
    backend.__dispose();

    // Rejection, synchronous throw, or missing __sykiBeforeQuit still posts __host_hide_ack.
    const wvErr = makeMockWebView();
    const backendErr = createPostMessageBackendProxy({
      webview: wvErr,
      targetWindow: {
        __sykiBeforeQuit() {
          return Promise.reject(new Error('hide flush failed'));
        }
      }
    });
    wvErr.emit({ topic: 'host:flushSession', payload: { hide: true, token: 7 } });
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(wvErr.sent, [{ __host_hide_ack: true, token: 7 }]);
    backendErr.__dispose();

    const wvThrow = makeMockWebView();
    const backendThrow = createPostMessageBackendProxy({
      webview: wvThrow,
      targetWindow: {
        __sykiBeforeQuit() {
          throw new Error('sync boom');
        }
      }
    });
    wvThrow.emit({ topic: 'host:flushSession', payload: { hide: true, token: 8 } });
    assert.deepStrictEqual(wvThrow.sent, [{ __host_hide_ack: true, token: 8 }]);
    backendThrow.__dispose();

    const wvNoHook = makeMockWebView();
    const backendNoHook = createPostMessageBackendProxy({ webview: wvNoHook, targetWindow: {} });
    wvNoHook.emit({ topic: 'host:flushSession', payload: { hide: true, token: 9 } });
    assert.deepStrictEqual(wvNoHook.sent, [{ __host_hide_ack: true, token: 9 }]);
    backendNoHook.__dispose();
  }

  // 10. semantic:idleProgress and semantic:idleComplete route to targetWindow.__onSemanticIdleProgress
  {
    const wv = makeMockWebView();
    const idleEvents = [];
    const backend = createPostMessageBackendProxy({
      webview: wv,
      targetWindow: {
        __onSemanticIdleProgress(p) {
          idleEvents.push(p);
        }
      }
    });

    wv.emit({ topic: 'semantic:idleProgress', payload: { running: true, filesDone: 3, filesTotal: 10 } });
    wv.emit({ topic: 'semantic:idleComplete', payload: { running: false, filesDone: 10, filesTotal: 10, updated: true, cancelled: false } });
    assert.deepStrictEqual(idleEvents, [
      { running: true, filesDone: 3, filesTotal: 10, updated: false, cancelled: false, completed: false },
      { running: false, filesDone: 10, filesTotal: 10, updated: true, cancelled: false, completed: true }
    ]);
    backend.__dispose();
  }

  // 11. Host-declared supported RPC manifest filters bound methods to intersection with KEPT_METHODS
  {
    const wv = makeMockWebView();
    const declared = ['getAppVersion', 'getConfig', 'unknownNotInKept', 'openQuickCapture'];
    const filtered = createPostMessageBackendProxy({
      webview: wv,
      targetWindow: {},
      supportedMethods: declared
    });
    const keys = Object.keys(filtered).sort();
    assert.deepStrictEqual(keys, ['__dispose', 'getAppVersion', 'getConfig', 'onEvent', 'openQuickCapture']);
    assert.strictEqual(filtered.unknownNotInKept, undefined, 'method outside KEPT_METHODS must not be bound');
    assert.strictEqual(filtered.printSystem, undefined, 'unlisted method printSystem must not be bound');
    assert.strictEqual(filtered.copyPNGToClipboard, undefined, 'unlisted method copyPNGToClipboard must not be bound');
    assert.strictEqual(filtered.checkAppUpdate, undefined, 'unlisted method checkAppUpdate must not be bound');
    assert.strictEqual(filtered.queryLLMAsync, undefined, 'unlisted method queryLLMAsync must not be bound');
    assert.strictEqual(filtered.saveAsset, undefined, 'unlisted method saveAsset must not be bound');
    assert.strictEqual(filtered.openPluginsFolder, undefined, 'unlisted method openPluginsFolder must not be bound');
    assert.strictEqual(filtered.resolveDroppedFilePaths, undefined, 'resolveDroppedFilePaths must not be bound unless declared');
    filtered.__dispose();

    // Auto-attach in VM reads synchronous window.__sykiSupportedRpcMethods
    const code = fs.readFileSync(path.join(__dirname, 'backend_proxy.js'), 'utf8');
    const wvMac = makeMockWebView();
    const ctxMac = {
      window: null,
      chrome: { webview: wvMac }
    };
    ctxMac.window = ctxMac;
    Object.defineProperty(ctxMac, '__sykiSupportedRpcMethods', {
      value: Object.freeze(['getAppInfo', 'getPlatformCapabilities', 'resolveDroppedFilePaths', 'nonExistentMethod']),
      writable: false,
      configurable: false
    });
    vm.runInNewContext(code, ctxMac);
    assert.deepStrictEqual(
      Object.keys(ctxMac.backend).sort(),
      ['__dispose', 'getAppInfo', 'getPlatformCapabilities', 'onEvent', 'resolveDroppedFilePaths']
    );
    assert.strictEqual(ctxMac.backend.openQuickCapture, undefined);
    assert.strictEqual(ctxMac.backend.printSystem, undefined);
    ctxMac.backend.__dispose();

    // Without __sykiSupportedRpcMethods, all KEPT_METHODS remain bound (Windows WebView2)
    const wvWin = makeMockWebView();
    const ctxWin = {
      window: null,
      chrome: { webview: wvWin }
    };
    ctxWin.window = ctxWin;
    vm.runInNewContext(code, ctxWin);
    for (const m of KEPT_METHODS) {
      assert.strictEqual(typeof ctxWin.backend[m], 'function', `Windows default must expose ${m}`);
    }
    ctxWin.backend.__dispose();
  }

  // 12. voice:result forwards noSpeech, errorCode, and refineErrorCode via structured meta argument
  {
    const wv = makeMockWebView();
    const voiceCalls = [];
    const backend = createPostMessageBackendProxy({
      webview: wv,
      targetWindow: {
        __onVoiceResult(reqId, text, err, cachePath, refineErr, meta) {
          voiceCalls.push({ reqId, text, err, cachePath, refineErr, meta });
        }
      }
    });

    wv.emit({
      topic: 'voice:result',
      payload: {
        reqId: 'voice_ns',
        text: '',
        error: '話し声が検出されませんでした',
        errorCode: 'SPEECH_NO_SPEECH',
        noSpeech: true,
        cachePath: '',
        refineErr: ''
      }
    });
    wv.emit({
      topic: 'voice:result',
      payload: {
        reqId: 'voice_ref',
        text: 'hello',
        error: '',
        cachePath: '',
        refineErr: 'timed out',
        refineErrorCode: 'SPEECH_REFINE_TIMEOUT'
      }
    });
    wv.emit({
      topic: 'voice:result',
      payload: {
        reqId: 'voice_ok02',
        text: 'hello',
        error: '',
        cachePath: '',
        refineErr: ''
      }
    });
    wv.emit({
      topic: 'voice:result',
      payload: {
        reqId: 'voice_ok03',
        text: '- 議事録の要点をまとめる',
        error: '',
        cachePath: '',
        refineErr: '',
        refineApplied: true
      }
    });
    wv.emit({
      topic: 'voice:result',
      payload: {
        reqId: 'voice_truthy',
        text: 'raw',
        error: '',
        cachePath: '',
        refineErr: '',
        refineApplied: 'true'
      }
    });

    assert.deepStrictEqual(voiceCalls, [
      {
        reqId: 'voice_ns',
        text: '',
        err: '話し声が検出されませんでした',
        cachePath: '',
        refineErr: '',
        meta: { noSpeech: true, errorCode: 'SPEECH_NO_SPEECH', refineErrorCode: '', refineApplied: false }
      },
      {
        reqId: 'voice_ref',
        text: 'hello',
        err: '',
        cachePath: '',
        refineErr: 'timed out',
        meta: { noSpeech: false, errorCode: '', refineErrorCode: 'SPEECH_REFINE_TIMEOUT', refineApplied: false }
      },
      {
        reqId: 'voice_ok02',
        text: 'hello',
        err: '',
        cachePath: '',
        refineErr: '',
        meta: { noSpeech: false, errorCode: '', refineErrorCode: '', refineApplied: false }
      },
      {
        reqId: 'voice_ok03',
        text: '- 議事録の要点をまとめる',
        err: '',
        cachePath: '',
        refineErr: '',
        meta: { noSpeech: false, errorCode: '', refineErrorCode: '', refineApplied: true }
      },
      {
        reqId: 'voice_truthy',
        text: 'raw',
        err: '',
        cachePath: '',
        refineErr: '',
        meta: { noSpeech: false, errorCode: '', refineErrorCode: '', refineApplied: false }
      }
    ]);
    backend.__dispose();
  }

  // 13. host:trimMemory runs __sykiTrimMemory, awaits backend.trimMemory(), and always posts __host_trim_ack
  {
    const wv = makeMockWebView();
    let resolveHook;
    let resolveBackend;
    const order = [];
    const targetWindow = {
      __sykiTrimMemory(payload) {
        order.push(['hook', payload]);
        return new Promise((resolve) => {
          resolveHook = resolve;
        });
      },
      backend: {
        trimMemory() {
          order.push(['backend']);
          return new Promise((resolve) => {
            resolveBackend = resolve;
          });
        }
      }
    };
    const backend = createPostMessageBackendProxy({ webview: wv, targetWindow });

    wv.emit({ topic: 'host:trimMemory', payload: {} });
    assert.deepStrictEqual(order, [['hook', {}]]);
    assert.deepStrictEqual(wv.sent, [], 'trim ack must not be sent before hook and backend trim complete');
    resolveHook();
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(order, [['hook', {}], ['backend']]);
    assert.deepStrictEqual(wv.sent, [], 'trim ack must wait for backend.trimMemory()');
    resolveBackend();
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(wv.sent, [{ __host_trim_ack: true }]);
    backend.__dispose();

    // Sync throw in __sykiTrimMemory still runs backend.trimMemory() and posts __host_trim_ack.
    const wvThrow = makeMockWebView();
    let backendCalledAfterThrow = false;
    const backendThrow = createPostMessageBackendProxy({
      webview: wvThrow,
      targetWindow: {
        __sykiTrimMemory() {
          throw new Error('trim hook boom');
        },
        backend: {
          trimMemory() {
            backendCalledAfterThrow = true;
            return Promise.reject(new Error('backend trim failed'));
          }
        }
      }
    });
    wvThrow.emit({ topic: 'host:trimMemory', payload: {} });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(backendCalledAfterThrow, true);
    assert.deepStrictEqual(wvThrow.sent, [{ __host_trim_ack: true }]);
    backendThrow.__dispose();

    // Missing __sykiTrimMemory and missing backend still posts __host_trim_ack immediately.
    const wvNoHook = makeMockWebView();
    const backendNoHook = createPostMessageBackendProxy({ webview: wvNoHook, targetWindow: {} });
    wvNoHook.emit({ topic: 'host:trimMemory', payload: {} });
    assert.deepStrictEqual(wvNoHook.sent, [{ __host_trim_ack: true }]);
    backendNoHook.__dispose();
  }

  // 14. Pruned unemitted topics do not dispatch built-in handlers; host/CLI/E2E contract methods remain in KEPT_METHODS
  {
    const wv = makeMockWebView();
    const calls = [];
    const targetWindow = {
      __onDiskTextWritten(p, text) { calls.push(['file:written', p, text]); },
      __sykiBeforeQuit(p) { calls.push(['beforeQuit', p]); },
      __onNewTabRequested() { calls.push(['window:newTab']); },
      __sykiRequestCloseWindow() { calls.push(['window:requestClose']); }
    };
    const backend = createPostMessageBackendProxy({ webview: wv, targetWindow });

    wv.emit({ topic: 'file:written', payload: { path: 'a.md', text: 'legacy' } });
    wv.emit({ topic: 'host:flush', payload: { close: true } });
    wv.emit({ topic: 'host:flush', payload: { hide: true, token: 11 } });
    wv.emit({ topic: 'window:newTab', payload: {} });
    wv.emit({ topic: 'window:requestClose', payload: {} });
    await new Promise((r) => setImmediate(r));

    assert.deepStrictEqual(calls, [], 'pruned unemitted topics must not invoke built-in window handlers');
    assert.deepStrictEqual(wv.sent, [], 'pruned host:flush alias must not emit host close/hide acks');

    for (const method of ['uiReady', 'ptyHistory', 'runProgramAsync', 'getPolicyAuditLog']) {
      assert.ok(KEPT_METHODS.includes(method), `host/CLI/E2E contract method must remain in KEPT_METHODS: ${method}`);
      assert.strictEqual(typeof backend[method], 'function', `host/CLI/E2E contract method must be exposed on proxy: ${method}`);
    }
    backend.__dispose();
  }

  // 15. getSession consumes object or string __sykiPreload.session once and falls back to RPC when null
  {
    const sessionObj = {
      version: 2,
      activeTabId: 't1',
      tabs: [{ id: 't1', title: 'draft.md', content: 'native json object' }]
    };
    const wvObj = makeMockWebView();
    const winObj = { __sykiPreload: { session: sessionObj } };
    const backendObj = createPostMessageBackendProxy({ webview: wvObj, targetWindow: winObj });
    const first = await backendObj.getSession();
    assert.strictEqual(first, sessionObj);
    assert.strictEqual(winObj.__sykiPreload.session, null);
    assert.deepStrictEqual(wvObj.sent, [], 'first getSession must be served from preload without RPC');

    // Second call after preload is cleared falls back to RPC.
    const secondPromise = backendObj.getSession();
    assert.deepStrictEqual(wvObj.sent, [{ id: '1', method: 'getSession', params: {} }]);
    wvObj.emit({ id: '1', ok: true, result: '{"tabs":[]}' });
    assert.strictEqual(await secondPromise, '{"tabs":[]}');
    backendObj.__dispose();

    // Legacy string preload.session continues to work and clears after reading.
    const wvStr = makeMockWebView();
    const winStr = { __sykiPreload: { session: '{"activeTabId":"t2","tabs":[]}' } };
    const backendStr = createPostMessageBackendProxy({ webview: wvStr, targetWindow: winStr });
    assert.strictEqual(await backendStr.getSession(), '{"activeTabId":"t2","tabs":[]}');
    assert.strictEqual(winStr.__sykiPreload.session, null);
    assert.deepStrictEqual(wvStr.sent, []);
    backendStr.__dispose();

    // Deferred reattach (preload.session === null) goes straight to RPC.
    const wvNull = makeMockWebView();
    const winNull = { __sykiPreload: { session: null } };
    const backendNull = createPostMessageBackendProxy({ webview: wvNull, targetWindow: winNull });
    const deferredPromise = backendNull.getSession();
    assert.deepStrictEqual(wvNull.sent, [{ id: '1', method: 'getSession', params: {} }]);
    wvNull.emit({ id: '1', ok: true, result: '{"activeTabId":"t3","tabs":[]}' });
    assert.strictEqual(await deferredPromise, '{"activeTabId":"t3","tabs":[]}');
    backendNull.__dispose();
  }

  // 16. Per-method timeout policy: untimed native OS dialogs, extended blocking methods, default timeout, and __dispose cleanup
  {
    const untimedDialogMethods = [
      'saveFileAs',
      'exportPlainTextAs',
      'openFile',
      'openFolder',
      'pickFilePath',
      'ptyPickFolder',
      'printPickPdfPath',
      'printSystem'
    ];
    const extendedBlockingMethods = [
      'printPreview',
      'printSavePdf',
      'semanticUpdate',
      'transcribeVoiceCache'
    ];

    // Policy map matches expected tiers and only references KEPT_METHODS.
    for (const m of untimedDialogMethods) {
      assert.ok(KEPT_METHODS.includes(m), `untimed dialog method must be in KEPT_METHODS: ${m}`);
      assert.strictEqual(DEFAULT_METHOD_TIMEOUTS[m], 0, `${m} must have timeout disabled (0)`);
    }
    for (const m of extendedBlockingMethods) {
      assert.ok(KEPT_METHODS.includes(m), `extended blocking method must be in KEPT_METHODS: ${m}`);
      assert.strictEqual(DEFAULT_METHOD_TIMEOUTS[m], 300000, `${m} must have 300000ms extended timeout`);
    }
    for (const m of Object.keys(DEFAULT_METHOD_TIMEOUTS)) {
      assert.ok(KEPT_METHODS.includes(m), `DEFAULT_METHOD_TIMEOUTS key must be in KEPT_METHODS: ${m}`);
    }

    // Native dialog RPCs do not time out when proxy default timeoutMs elapses, and resolve on late replies.
    const wvDialog = makeMockWebView();
    const dialogProxy = createPostMessageBackendProxy({
      webview: wvDialog,
      targetWindow: {},
      timeoutMs: 20
    });
    const saveAsPromise = dialogProxy.saveFileAs('hello', 'note.md');
    const openFilePromise = dialogProxy.openFile();
    let saveAsSettled = false;
    let openFileSettled = false;
    saveAsPromise.then(() => { saveAsSettled = true; }, () => { saveAsSettled = true; });
    openFilePromise.then(() => { openFileSettled = true; }, () => { openFileSettled = true; });

    // Wait well past default timeoutMs (20ms).
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(saveAsSettled, false, 'saveFileAs must remain pending past default timeoutMs');
    assert.strictEqual(openFileSettled, false, 'openFile must remain pending past default timeoutMs');

    wvDialog.emit({ id: wvDialog.sent[0].id, ok: true, result: { path: 'C:\\notes\\saved.md' } });
    wvDialog.emit({ id: wvDialog.sent[1].id, ok: true, result: { path: 'C:\\notes\\opened.md' } });
    assert.deepStrictEqual(await saveAsPromise, { path: 'C:\\notes\\saved.md' });
    assert.deepStrictEqual(await openFilePromise, { path: 'C:\\notes\\opened.md' });
    dialogProxy.__dispose();

    // Extended blocking RPCs wait past default timeoutMs and reject only if they exceed their extended budget.
    const wvExtended = makeMockWebView();
    const extendedProxy = createPostMessageBackendProxy({
      webview: wvExtended,
      targetWindow: {},
      timeoutMs: 20,
      methodTimeouts: {
        printSavePdf: 70,
        semanticUpdate: 70
      }
    });
    const pdfPromise = extendedProxy.printSavePdf('C:\\notes\\out.pdf');
    let pdfSettled = false;
    pdfPromise.then(() => { pdfSettled = true; }, () => { pdfSettled = true; });

    await new Promise((r) => setTimeout(r, 40));
    assert.strictEqual(pdfSettled, false, 'printSavePdf must remain pending past default timeoutMs');
    wvExtended.emit({ id: wvExtended.sent[0].id, ok: true, result: { saved: true } });
    assert.deepStrictEqual(await pdfPromise, { saved: true });

    // When no reply arrives before the extended budget, it rejects with the extended timeout message.
    const semPromise = extendedProxy.semanticUpdate();
    await assert.rejects(semPromise, /RPC timeout after 70ms: semanticUpdate/);

    // Standard RPCs still reject at the default timeoutMs.
    await assert.rejects(extendedProxy.getConfig(), /RPC timeout after 20ms: getConfig/);
    await assert.rejects(
      extendedProxy.saveFileChecked('C:\\notes\\a.md', 'x', 'UTF-8', 'sig'),
      /RPC timeout after 20ms: saveFileChecked/
    );
    extendedProxy.__dispose();

    // methodTimeouts: null also disables timeout cleanly.
    const wvNullTimeout = makeMockWebView();
    const nullTimeoutProxy = createPostMessageBackendProxy({
      webview: wvNullTimeout,
      targetWindow: {},
      timeoutMs: 20,
      methodTimeouts: { getConfig: null }
    });
    const cfgPromise = nullTimeoutProxy.getConfig();
    let cfgSettled = false;
    cfgPromise.then(() => { cfgSettled = true; }, () => { cfgSettled = true; });
    await new Promise((r) => setTimeout(r, 45));
    assert.strictEqual(cfgSettled, false, 'methodTimeouts: null must disable timeout');
    wvNullTimeout.emit({ id: wvNullTimeout.sent[0].id, ok: true, result: '{}' });
    assert.strictEqual(await cfgPromise, '{}');
    nullTimeoutProxy.__dispose();

    // __dispose() rejects in-flight untimed dialog promises and cancels extended-timeout timers cleanly.
    const wvDispose = makeMockWebView();
    const disposeProxy = createPostMessageBackendProxy({
      webview: wvDispose,
      targetWindow: {},
      timeoutMs: 20
    });
    const inflightDialog = disposeProxy.saveFileAs('unsaved', 'draft.md');
    const inflightExtended = disposeProxy.printSavePdf('C:\\notes\\draft.pdf');
    disposeProxy.__dispose();
    assert.strictEqual(wvDispose.listenerCount(), 0);
    await assert.rejects(inflightDialog, /backend proxy disposed/);
    await assert.rejects(inflightExtended, /backend proxy disposed/);
  }

  // 17. Per-call RPC timeout override: transcribeVoiceCache honors configured timeout + margin while other RPCs keep default
  {
    const { resolveCallTimeoutMs } = proxyMod;
    assert.strictEqual(resolveCallTimeoutMs('getConfig', [], 30000), 30000);
    assert.strictEqual(
      resolveCallTimeoutMs('transcribeVoiceCache', ['meeting.wav', JSON.stringify({ timeout: 300 })], 30000),
      330000
    );
    assert.strictEqual(
      resolveCallTimeoutMs('transcribeVoiceCache', ['meeting.wav', JSON.stringify({ timeout: 600 })], 30000),
      630000
    );
    assert.strictEqual(
      resolveCallTimeoutMs('transcribeVoiceCache', ['voice.wav', JSON.stringify({ timeout: 0 })], 30000),
      330000
    );
    assert.strictEqual(
      resolveCallTimeoutMs('transcribeVoiceCache', ['voice.wav', '{invalid'], 30000),
      330000
    );

    // With a short default timeout (20ms), normal RPCs time out at 20ms,
    // while transcribeVoiceCache waits beyond 20ms and resolves a delayed response.
    const wv = makeMockWebView();
    const backend = createPostMessageBackendProxy({ webview: wv, targetWindow: {}, timeoutMs: 20 });
    await assert.rejects(backend.getConfig(), /RPC timeout after 20ms: getConfig/);

    const transcribePromise = backend.transcribeVoiceCache(
      'meeting.wav',
      JSON.stringify({ timeout: 300, engine: 'whisper-local' })
    );
    const sentReq = wv.sent[wv.sent.length - 1];
    assert.strictEqual(sentReq.method, 'transcribeVoiceCache');
    await new Promise((r) => setTimeout(r, 45));
    wv.emit({
      id: sentReq.id,
      ok: true,
      result: {
        text: 'recovered meeting transcript',
        partial: false,
        noSpeech: false,
        error: '',
        errorCode: '',
        failedChunks: [],
        cachePath: 'meeting.wav'
      }
    });
    const outcome = await transcribePromise;
    assert.strictEqual(outcome.text, 'recovered meeting transcript');
    assert.strictEqual(outcome.partial, false);
    assert.strictEqual(outcome.noSpeech, false);
    backend.__dispose();

    // Custom resolveTimeoutMs override rejects at the overridden per-call timeout.
    const wvCustom = makeMockWebView();
    const backendCustom = createPostMessageBackendProxy({
      webview: wvCustom,
      targetWindow: {},
      timeoutMs: 200,
      resolveTimeoutMs: (method) => (method === 'transcribeVoiceCache' ? 25 : null)
    });
    await assert.rejects(
      backendCustom.transcribeVoiceCache('short.wav', '{}'),
      /RPC timeout after 25ms: transcribeVoiceCache/
    );
    backendCustom.__dispose();
  }

}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
