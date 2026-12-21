'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DEFAULT_FRONTEND_JS_DIR = path.resolve(__dirname, '..', '..', 'frontend', 'js');

let cachedI18n = null;

function loadI18n(frontendJsDir = DEFAULT_FRONTEND_JS_DIR) {
  if (frontendJsDir === DEFAULT_FRONTEND_JS_DIR && cachedI18n) {
    return cachedI18n;
  }
  const src = ['i18n.js', 'i18n_en.js', 'i18n_ja.js']
    .map((f) => fs.readFileSync(path.join(frontendJsDir, f), 'utf8'))
    .join('\n');
  const loaded = vm.runInNewContext(`${src}\n;I18N;`, {});
  if (frontendJsDir === DEFAULT_FRONTEND_JS_DIR) {
    cachedI18n = loaded;
  }
  return loaded;
}

function createTranslator(I18N, lang = 'en') {
  const dict = (I18N && I18N[lang]) || {};
  return (key, vars) => {
    let s = dict[key] !== undefined ? dict[key] : key;
    if (vars && typeof vars === 'object') {
      for (const [k, v] of Object.entries(vars)) {
        s = s.split(`{${k}}`).join(String(v));
      }
    }
    return s;
  };
}

function createGuardTracker() {
  let active = 0;
  let maxActive = 0;
  let acquireCount = 0;
  let releaseCount = 0;
  return {
    acquireDetachGuard() {
      active += 1;
      acquireCount += 1;
      if (active > maxActive) maxActive = active;
    },
    releaseDetachGuard() {
      active -= 1;
      releaseCount += 1;
      assert.ok(active >= 0, 'detach guard must never underflow');
    },
    snapshot() {
      return { active, maxActive, acquireCount, releaseCount };
    },
  };
}

function createDeferredScheduler() {
  let nextId = 1;
  const rafQueue = new Map();
  const timerQueue = new Map();

  function requestAnimationFrame(cb) {
    const id = nextId++;
    rafQueue.set(id, cb);
    return id;
  }
  function cancelAnimationFrame(id) {
    rafQueue.delete(id);
  }
  function setTimeout(cb) {
    const id = nextId++;
    timerQueue.set(id, cb);
    return id;
  }
  function clearTimeout(id) {
    timerQueue.delete(id);
  }
  function flushDeferred() {
    while (rafQueue.size > 0 || timerQueue.size > 0) {
      const rafs = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of rafs) cb();
      const timers = Array.from(timerQueue.entries());
      timerQueue.clear();
      for (const [, cb] of timers) cb();
    }
  }
  function pendingCount() {
    return rafQueue.size + timerQueue.size;
  }
  return {
    rafQueue,
    timerQueue,
    requestAnimationFrame,
    cancelAnimationFrame,
    setTimeout,
    clearTimeout,
    flushDeferred,
    pendingCount,
  };
}

function installDeferredTimers(target = global) {
  const prev = {
    requestAnimationFrame: target.requestAnimationFrame,
    cancelAnimationFrame: target.cancelAnimationFrame,
    setTimeout: target.setTimeout,
    clearTimeout: target.clearTimeout,
  };
  const scheduler = createDeferredScheduler();
  target.requestAnimationFrame = scheduler.requestAnimationFrame;
  target.cancelAnimationFrame = scheduler.cancelAnimationFrame;
  target.setTimeout = scheduler.setTimeout;
  target.clearTimeout = scheduler.clearTimeout;
  return Object.assign(scheduler, {
    restore() {
      target.requestAnimationFrame = prev.requestAnimationFrame;
      target.cancelAnimationFrame = prev.cancelAnimationFrame;
      target.setTimeout = prev.setTimeout;
      target.clearTimeout = prev.clearTimeout;
    },
  });
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, String(v)]));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    clear: () => { map.clear(); },
    get length() { return map.size; },
    key: (i) => Array.from(map.keys())[i] || null,
    _map: map,
  };
}

function createSandbox(globals = {}, code = null) {
  const ctx = Object.assign({}, globals);
  if (!ctx.window) ctx.window = ctx;
  vm.createContext(ctx);
  if (typeof code === 'string' && code.length > 0) {
    vm.runInContext(code, ctx);
  }
  return ctx;
}

function loadScriptsInSandbox(scriptPaths, globals = {}, tailCode = '') {
  const combined = scriptPaths
    .map((p) => fs.readFileSync(p, 'utf8'))
    .join('\n') + (tailCode ? `\n${tailCode}` : '');
  return createSandbox(globals, combined);
}

function createMockMediaRecorder(opts = {}) {
  const defaultMimeType = opts.mimeType || 'audio/webm';
  const defaultChunkSize = typeof opts.chunkSize === 'number' ? opts.chunkSize : 16;
  const includeChunkType = opts.includeChunkType !== false;

  class MockMediaRecorder {
    constructor(stream, recorderOpts) {
      this.stream = stream;
      this.state = 'inactive';
      this.mimeType = (recorderOpts && recorderOpts.mimeType) || defaultMimeType;
      if (typeof opts.onConstruct === 'function') {
        opts.onConstruct(this, stream, recorderOpts);
      }
    }

    start(timeslice) {
      this.state = 'recording';
      if (typeof opts.onStart === 'function') {
        opts.onStart(this, timeslice);
      }
    }

    stop() {
      this.state = 'inactive';
      if (typeof opts.onStop === 'function') {
        opts.onStop(this);
        return;
      }
      if (opts.chunk !== null) {
        const chunk = opts.chunk !== undefined
          ? opts.chunk
          : (includeChunkType ? { size: defaultChunkSize, type: this.mimeType } : { size: defaultChunkSize });
        if (this.ondataavailable) {
          this.ondataavailable({ data: chunk });
        }
      }
      if (this.onstop) {
        this.onstop();
      }
    }

    static isTypeSupported(mimeType) {
      if (typeof opts.isTypeSupported === 'function') {
        return opts.isTypeSupported(mimeType);
      }
      if (typeof opts.isTypeSupported === 'boolean') {
        return opts.isTypeSupported;
      }
      return true;
    }
  }

  return MockMediaRecorder;
}

module.exports = {
  createDeferredScheduler,
  createGuardTracker,
  createMemoryStorage,
  createMockMediaRecorder,
  createSandbox,
  createTranslator,
  installDeferredTimers,
  loadI18n,
  loadScriptsInSandbox,
};
