// Unit tests for frontend/js/plugin_rpc_codec.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const Codec = require('./plugin_rpc_codec.js');
const Runtime = require('./plugin_runtime.js');

async function runTests() {
  // 1. Export contract
  assert.strictEqual(typeof Codec.serializeError, 'function');
  assert.strictEqual(typeof Codec.deserializeError, 'function');
  assert.strictEqual(typeof Codec.sanitizeForClone, 'function');
  assert.strictEqual(typeof Codec.listenPort, 'function');
  assert.strictEqual(typeof Codec.resolveInitFn, 'function');

  // 2. serializeError
  assert.deepStrictEqual(Codec.serializeError(null), { message: 'Unknown error', name: 'Error' });
  assert.deepStrictEqual(Codec.serializeError('boom'), { message: 'boom', name: 'Error' });
  const customErr = new TypeError('bad arg');
  customErr.code = 'E_BAD';
  assert.deepStrictEqual(Codec.serializeError(customErr), {
    message: 'bad arg',
    name: 'TypeError',
    code: 'E_BAD',
  });

  // 3. deserializeError with default and custom fallbackMessage
  const errDefault = Codec.deserializeError({});
  assert.strictEqual(errDefault.message, 'Plugin error');

  const errHost = Codec.deserializeError({}, 'Plugin error');
  assert.strictEqual(errHost.message, 'Plugin error');

  const errWorker = Codec.deserializeError({}, 'Plugin RPC error');
  assert.strictEqual(errWorker.message, 'Plugin RPC error');

  const errFull = Codec.deserializeError({ message: 'denied', name: 'SecurityError', code: 'PERMISSION_DENIED' }, 'Plugin RPC error');
  assert.strictEqual(errFull.message, 'denied');
  assert.strictEqual(errFull.name, 'SecurityError');
  assert.strictEqual(errFull.code, 'PERMISSION_DENIED');

  // 4. sanitizeForClone
  const controller = new AbortController();
  const buf = new Uint8Array([1, 2, 3]);
  const sanitized = Codec.sanitizeForClone({
    str: 'ok',
    num: 42,
    bool: true,
    nil: null,
    fn: () => {},
    sym: Symbol('x'),
    sig: controller.signal,
    buf,
    arr: [1, () => {}, { nested: 'yes', drop: () => {} }],
  });
  assert.strictEqual(sanitized.str, 'ok');
  assert.strictEqual(sanitized.num, 42);
  assert.strictEqual(sanitized.bool, true);
  assert.strictEqual(sanitized.nil, null);
  assert.strictEqual('fn' in sanitized, false);
  assert.strictEqual('sym' in sanitized, false);
  assert.strictEqual('sig' in sanitized, false);
  assert.strictEqual(sanitized.buf, buf);
  assert.deepStrictEqual(sanitized.arr, [1, undefined, { nested: 'yes' }]);

  // 5. listenPort across EventEmitter-style, EventTarget-style, and onmessage-style ports
  const received = [];
  let onCb = null;
  Codec.listenPort({ on(ev, fn) { if (ev === 'message') onCb = fn; } }, (m) => received.push(['on', m]));
  onCb({ ok: 1 });

  let addCb = null;
  let started = false;
  Codec.listenPort(
    {
      addEventListener(ev, fn) { if (ev === 'message') addCb = fn; },
      start() { started = true; },
    },
    (m) => received.push(['add', m])
  );
  addCb({ data: { ok: 2 } });
  assert.strictEqual(started, true);

  const rawPort = {};
  Codec.listenPort(rawPort, (m) => received.push(['onmessage', m]));
  rawPort.onmessage({ data: { ok: 3 } });

  assert.deepStrictEqual(received, [
    ['on', { ok: 1 }],
    ['add', { ok: 2 }],
    ['onmessage', { ok: 3 }],
  ]);

  // 6. resolveInitFn
  const fn = () => {};
  assert.strictEqual(Codec.resolveInitFn(null), null);
  assert.strictEqual(Codec.resolveInitFn({ init: fn }), fn);
  assert.strictEqual(Codec.resolveInitFn({ default: { init: fn } }), fn);
  assert.strictEqual(Codec.resolveInitFn(fn), fn);
  assert.strictEqual(Codec.resolveInitFn({ default: fn }), fn);
  assert.strictEqual(Codec.resolveInitFn({}), null);

  // 7. Worker removes temporary globalThis.SykiPluginRpcCodec before running untrusted plugin code
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-codec-worker-'));
  try {
    const probePath = path.join(tmpDir, 'probe_codec_global.mjs');
    fs.writeFileSync(
      probePath,
      [
        'export async function init(api) {',
        '  if ("SykiPluginRpcCodec" in globalThis || typeof globalThis.SykiPluginRpcCodec !== "undefined") {',
        '    throw new Error("globalThis.SykiPluginRpcCodec leaked into plugin scope");',
        '  }',
        '  api.toast("clean-worker-global");',
        '}',
      ].join('\n'),
      'utf8'
    );

    const toasts = [];
    const mgr = Runtime.createPluginManager({
      policyCheck: async () => ({ allowed: true }),
      hostApi: {
        toast(message) { toasts.push(message); },
      },
    });
    const statuses = await mgr.loadAll([
      { id: 'codec-probe', name: 'Codec Probe', url: pathToFileURL(probePath).href },
    ]);
    assert.strictEqual(statuses[0].status, 'active', 'worker probe failed: ' + statuses[0].lastError);
    assert.ok(toasts.includes('clean-worker-global'));
    mgr.disposeAll();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('ALL plugin_rpc_codec tests passed');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
