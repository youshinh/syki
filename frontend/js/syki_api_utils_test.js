'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Expose global.window to verify UMD registration alongside CommonJS module.exports.
global.window = global;
const SykiApiUtils = require('./syki_api_utils.js');
const SykiApiCore = require('./syki_api_core.js');
const SykiApiFlow = require('./syki_api_flow.js');
const SykiApiExt = require('./syki_api_ext.js');
const SykiApiMedia = require('./syki_api_media.js');

const {
  makeCodedError,
  createAbortError,
  isAbortError,
  withDetachGuard,
  raceWithSignal,
} = SykiApiUtils;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function runTests() {
  // 1. UMD / CommonJS export surface
  {
    assert.strictEqual(global.window.SykiApiUtils, SykiApiUtils, 'UMD attaches window.SykiApiUtils');
    assert.strictEqual(typeof makeCodedError, 'function');
    assert.strictEqual(typeof createAbortError, 'function');
    assert.strictEqual(typeof isAbortError, 'function');
    assert.strictEqual(typeof withDetachGuard, 'function');
    assert.strictEqual(typeof raceWithSignal, 'function');
  }

  // 2. makeCodedError
  {
    const e1 = makeCodedError('E_TEST', 'something failed');
    assert.ok(e1 instanceof Error);
    assert.strictEqual(e1.code, 'E_TEST');
    assert.strictEqual(e1.message, 'something failed');

    const e2 = makeCodedError('E_DEFAULT');
    assert.strictEqual(e2.code, 'E_DEFAULT');
    assert.strictEqual(e2.message, 'E_DEFAULT');

    const e3 = makeCodedError('E_EXTRA', 'busy', { activeMode: 'voice', retryable: true });
    assert.strictEqual(e3.code, 'E_EXTRA');
    assert.strictEqual(e3.activeMode, 'voice');
    assert.strictEqual(e3.retryable, true);
  }

  // 3. createAbortError & isAbortError
  {
    const defErr = createAbortError();
    assert.ok(defErr instanceof Error);
    assert.strictEqual(defErr.name, 'AbortError');
    assert.strictEqual(defErr.code, 'ABORT_ERR');
    assert.strictEqual(defErr.message, 'The operation was aborted.');
    assert.strictEqual('cause' in defErr, false, 'cause should not be attached when undefined');
    assert.strictEqual(isAbortError(defErr), true);

    const strReasonErr = createAbortError('cancelled-by-user');
    assert.strictEqual(strReasonErr.name, 'AbortError');
    assert.strictEqual(strReasonErr.code, 'ABORT_ERR');
    assert.strictEqual(strReasonErr.message, 'cancelled-by-user');
    assert.strictEqual(strReasonErr.cause, 'cancelled-by-user');
    assert.strictEqual(isAbortError(strReasonErr), true);

    const inner = new Error('upstream timeout');
    const objReasonErr = createAbortError(inner);
    assert.strictEqual(objReasonErr.name, 'AbortError');
    assert.strictEqual(objReasonErr.code, 'ABORT_ERR');
    assert.strictEqual(objReasonErr.message, 'upstream timeout');
    assert.strictEqual(objReasonErr.cause, inner);
    assert.strictEqual(isAbortError(objReasonErr), true);

    const explicitCauseErr = createAbortError('custom message', { step: 2 });
    assert.strictEqual(explicitCauseErr.name, 'AbortError');
    assert.strictEqual(explicitCauseErr.code, 'ABORT_ERR');
    assert.strictEqual(explicitCauseErr.message, 'custom message');
    assert.deepStrictEqual(explicitCauseErr.cause, { step: 2 });

    assert.strictEqual(isAbortError({ name: 'AbortError' }), true);
    assert.strictEqual(isAbortError({ code: 'ABORT_ERR' }), true);
    assert.strictEqual(isAbortError(new Error('ordinary')), false);
    assert.strictEqual(isAbortError(null), false);
    assert.strictEqual(isAbortError(undefined), false);
  }

  // 4. withDetachGuard (both callback pair and token patterns, sync throw + async reject)
  {
    // 4a. acquireDetachGuard / releaseDetachGuard
    let active = 0;
    let releases = 0;
    const pairDeps = {
      acquireDetachGuard() { active += 1; },
      releaseDetachGuard() { active -= 1; releases += 1; },
    };

    const val = await withDetachGuard(pairDeps, () => {
      assert.strictEqual(active, 1);
      return 'sync-value';
    });
    assert.strictEqual(val, 'sync-value');
    assert.strictEqual(active, 0);
    assert.strictEqual(releases, 1);

    await assert.rejects(
      () => withDetachGuard(pairDeps, () => {
        assert.strictEqual(active, 1);
        throw new Error('sync-boom');
      }),
      /sync-boom/
    );
    assert.strictEqual(active, 0);
    assert.strictEqual(releases, 2, 'sync throw releases guard exactly once');

    await assert.rejects(
      () => withDetachGuard(pairDeps, async () => {
        assert.strictEqual(active, 1);
        throw new Error('async-boom');
      }),
      /async-boom/
    );
    assert.strictEqual(active, 0);
    assert.strictEqual(releases, 3, 'async rejection releases guard exactly once');

    // 4b. detachGuard.acquire returning a release function token
    let fnTokenActive = 0;
    let fnTokenReleases = 0;
    const fnTokenDeps = {
      detachGuard: {
        acquire() {
          fnTokenActive += 1;
          return () => {
            fnTokenActive -= 1;
            fnTokenReleases += 1;
          };
        },
      },
    };
    const rFn = await withDetachGuard(fnTokenDeps, async () => {
      assert.strictEqual(fnTokenActive, 1);
      return 123;
    });
    assert.strictEqual(rFn, 123);
    assert.strictEqual(fnTokenActive, 0);
    assert.strictEqual(fnTokenReleases, 1);

    await assert.rejects(
      () => withDetachGuard(fnTokenDeps, () => { throw new Error('token-sync-boom'); }),
      /token-sync-boom/
    );
    assert.strictEqual(fnTokenActive, 0);
    assert.strictEqual(fnTokenReleases, 2);

    // 4c. detachGuard.acquire / detachGuard.release with opaque token
    const releasedTokens = [];
    const opaqueToken = { id: 'tok-1' };
    const opaqueDeps = {
      detachGuard: {
        acquire() { return opaqueToken; },
        release(tok) { releasedTokens.push(tok); },
      },
    };
    assert.strictEqual(await withDetachGuard(opaqueDeps, async () => 'ok'), 'ok');
    assert.deepStrictEqual(releasedTokens, [opaqueToken]);

    await assert.rejects(
      () => withDetachGuard(opaqueDeps, async () => { throw new Error('opaque-fail'); }),
      /opaque-fail/
    );
    assert.strictEqual(releasedTokens.length, 2);

    // 4d. missing deps
    assert.strictEqual(await withDetachGuard(null, () => 'no-deps'), 'no-deps');
  }

  // 5. raceWithSignal (missing/invalid signal, non-Promise wrap, pre-aborted, in-flight abort, listener cleanup)
  {
    // Non-Promise value with missing signal
    const pPlain = raceWithSignal(42, null);
    assert.ok(pPlain instanceof Promise, 'raceWithSignal wraps non-Promise inputs');
    assert.strictEqual(await pPlain, 42);

    // Signal object without addEventListener
    assert.strictEqual(await raceWithSignal('non-promise', { aborted: false }), 'non-promise');
    await assert.rejects(
      () => raceWithSignal(Promise.resolve('never'), { aborted: true, reason: 'already-stopped' }),
      (err) => isAbortError(err) && err.code === 'ABORT_ERR' && err.cause === 'already-stopped'
    );

    // Pre-aborted AbortController
    const pre = new AbortController();
    pre.abort('pre-reason');
    await assert.rejects(
      () => raceWithSignal(Promise.resolve('nope'), pre.signal),
      (err) => isAbortError(err) && err.name === 'AbortError' && err.code === 'ABORT_ERR' && err.cause === 'pre-reason'
    );

    // In-flight abort preserves cause
    const inflight = new AbortController();
    const pending = deferred();
    const raced = raceWithSignal(pending.promise, inflight.signal);
    inflight.abort('mid-reason');
    await assert.rejects(
      () => raced,
      (err) => isAbortError(err) && err.code === 'ABORT_ERR' && err.cause === 'mid-reason'
    );

    // Listener cleanup on resolve and reject
    const listeners = new Set();
    const spySignal = {
      aborted: false,
      addEventListener(type, fn) {
        if (type === 'abort') listeners.add(fn);
      },
      removeEventListener(type, fn) {
        if (type === 'abort') listeners.delete(fn);
      },
    };
    const d1 = deferred();
    const r1 = raceWithSignal(d1.promise, spySignal);
    assert.strictEqual(listeners.size, 1, 'abort listener attached while pending');
    d1.resolve('done');
    assert.strictEqual(await r1, 'done');
    assert.strictEqual(listeners.size, 0, 'abort listener removed after resolve');

    const d2 = deferred();
    const r2 = raceWithSignal(d2.promise, spySignal);
    assert.strictEqual(listeners.size, 1);
    d2.reject(new Error('inner-fail'));
    await assert.rejects(() => r2, /inner-fail/);
    assert.strictEqual(listeners.size, 0, 'abort listener removed after reject');
  }

  // 6. Cross-module re-exports & unified behavior across core, flow, ext, media
  {
    // Re-export identity checks
    assert.strictEqual(SykiApiFlow.createAbortError, SykiApiUtils.createAbortError);
    assert.strictEqual(SykiApiFlow.isAbortError, SykiApiUtils.isAbortError);
    assert.strictEqual(SykiApiMedia.createAbortError, SykiApiUtils.createAbortError);
    assert.strictEqual(SykiApiMedia.isAbortError, SykiApiUtils.isAbortError);
    assert.strictEqual(SykiApiMedia.makeCodedError, SykiApiUtils.makeCodedError);

    // SykiApiExt flow.loop: AbortError recognized by isAbortError, preserves cause, supports detachGuard token
    let extReleased = 0;
    const extApi = SykiApiExt.createSykiExtApi({
      detachGuard: {
        acquire() {
          return () => { extReleased += 1; };
        },
      },
    });
    const ac = new AbortController();
    ac.abort('loop-cancelled');
    await assert.rejects(
      () => extApi.flow.loop({
        init: 0,
        maxTurns: 3,
        signal: ac.signal,
        step: (s) => s + 1,
      }),
      (err) => isAbortError(err) && err.name === 'AbortError' && err.code === 'ABORT_ERR' && err.cause === 'loop-cancelled'
    );
    assert.strictEqual(extReleased, 0, 'pre-aborted loop does not acquire detachGuard');

    const midAc = new AbortController();
    await assert.rejects(
      () => extApi.flow.loop({
        init: 0,
        maxTurns: 3,
        signal: midAc.signal,
        step: async (s) => {
          midAc.abort('mid-loop-reason');
          return s + 1;
        },
      }),
      (err) => isAbortError(err) && err.code === 'ABORT_ERR' && err.cause === 'mid-loop-reason'
    );
    assert.strictEqual(extReleased, 1, 'mid-loop abort releases detachGuard token');

    // SykiApiMedia safely handles signal objects without addEventListener
    const mediaApi = SykiApiMedia.createSykiMediaApi({
      recordVoice: async () => 'transcript',
    });
    assert.strictEqual(await mediaApi.input.voice({ signal: { aborted: false } }), 'transcript');

    // SykiApiFlow unified decide call preserves invalid_decision_choice, invalid_llm_choice, reqId_mismatch
    const flowInvalidDecision = SykiApiFlow.createSykiFlowApi({
      queryDecision: async ({ reqId }) => ({ reqId, choiceId: 'bogus' }),
    });
    const rDec = await flowInvalidDecision.flow.decide({
      input: 'x',
      choices: ['a', 'b'],
      fallback: 'b',
    });
    assert.deepStrictEqual(rDec, { choiceId: 'b', reason: 'invalid_decision_choice', by: 'fallback' });

    const flowInvalidLlm = SykiApiFlow.createSykiFlowApi({
      queryLlm: async ({ reqId }) => ({ reqId, text: 'bogus' }),
    });
    const rLlm = await flowInvalidLlm.flow.decide({
      input: 'x',
      choices: ['a', 'b'],
      fallback: 'b',
      engine: 'llm',
    });
    assert.deepStrictEqual(rLlm, { choiceId: 'b', reason: 'invalid_llm_choice', by: 'fallback' });

    const flowMismatchLlm = SykiApiFlow.createSykiFlowApi({
      queryLlm: async () => ({ reqId: 'other-req', text: 'a' }),
    });
    const rMis = await flowMismatchLlm.flow.decide({
      input: 'x',
      choices: ['a', 'b'],
      fallback: 'b',
      engine: 'llm',
    });
    assert.strictEqual(rMis.choiceId, 'b');
    assert.strictEqual(rMis.by, 'fallback');
    assert.strictEqual(rMis.reason, 'reqId_mismatch:other-req');

    // SykiApiCore uses shared makeCodedError
    const coreApi = SykiApiCore.createSykiCoreApi();
    assert.throws(
      () => coreApi.ui.setToken('bad', '1'),
      (err) => err && err.code === 'INVALID_TOKEN_NAME'
    );
  }

  // 7. Sequential browser <script> loading simulation (no module / no require)
  {
    const sandbox = {
      AbortController,
      Error,
      TypeError,
      RangeError,
      Promise,
      Set,
      Map,
      Object,
      Array,
      Number,
      String,
      Boolean,
      Math,
      Date,
      JSON,
      RegExp,
      setTimeout,
      clearTimeout,
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    const ctx = vm.createContext(sandbox);

    const orderedScripts = [
      'syki_api_utils.js',
      'syki_api_core.js',
      'syki_api_flow.js',
      'syki_api_ext.js',
      'syki_api_media.js',
    ];
    for (const file of orderedScripts) {
      const code = fs.readFileSync(path.join(__dirname, file), 'utf8');
      vm.runInContext(code, ctx, { filename: file });
    }

    assert.ok(sandbox.SykiApiUtils, 'window.SykiApiUtils loaded');
    assert.ok(sandbox.SykiApiCore, 'window.SykiApiCore loaded');
    assert.ok(sandbox.SykiApiFlow, 'window.SykiApiFlow loaded');
    assert.ok(sandbox.SykiApiExt, 'window.SykiApiExt loaded');
    assert.ok(sandbox.SykiApiMedia, 'window.SykiApiMedia loaded');
    assert.strictEqual(sandbox.SykiApiFlow.createAbortError, sandbox.SykiApiUtils.createAbortError);
    assert.strictEqual(sandbox.SykiApiMedia.makeCodedError, sandbox.SykiApiUtils.makeCodedError);
  }

  console.log('PASS: all syki_api_utils tests passed');
}

runTests().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
