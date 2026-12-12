// syki Plugin RPC & Codec Helpers (UMD / CommonJS compatible).
// Shared between frontend/js/plugin_runtime.js (host) and frontend/js/plugin_worker.js (worker).
(function (global) {
  'use strict';

  function serializeError(err) {
    if (!err) return { message: 'Unknown error', name: 'Error' };
    if (typeof err === 'string') return { message: err, name: 'Error' };
    const out = {
      message: typeof err.message === 'string' ? err.message : String(err),
      name: typeof err.name === 'string' ? err.name : 'Error',
    };
    if (typeof err.code === 'string' || typeof err.code === 'number') {
      out.code = err.code;
    }
    return out;
  }

  function deserializeError(raw, fallbackMessage) {
    const info = raw && typeof raw === 'object' ? raw : { message: String(raw || 'Error') };
    const err = new Error(info.message || fallbackMessage || 'Plugin error');
    if (info.name) err.name = String(info.name);
    if (info.code !== undefined) err.code = info.code;
    return err;
  }

  function sanitizeForClone(val, depth) {
    const d = depth || 0;
    if (d > 12) return undefined;
    if (val === null || val === undefined) return val;
    const t = typeof val;
    if (t === 'string' || t === 'number' || t === 'boolean') return val;
    if (t === 'function' || t === 'symbol') return undefined;
    if (typeof AbortSignal !== 'undefined' && val instanceof AbortSignal) return undefined;
    if (ArrayBuffer.isView(val) || val instanceof ArrayBuffer) return val;
    if (Array.isArray(val)) {
      const arr = [];
      for (let i = 0; i < val.length; i += 1) {
        arr.push(sanitizeForClone(val[i], d + 1));
      }
      return arr;
    }
    if (t === 'object') {
      const out = {};
      const keys = Object.keys(val);
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        const v = sanitizeForClone(val[k], d + 1);
        if (v !== undefined) {
          out[k] = v;
        }
      }
      return out;
    }
    return undefined;
  }

  function listenPort(port, handler) {
    if (typeof port.on === 'function') {
      port.on('message', handler);
    } else if (typeof port.addEventListener === 'function') {
      port.addEventListener('message', function (ev) {
        handler(ev && ev.data !== undefined ? ev.data : ev);
      });
      if (typeof port.start === 'function') {
        port.start();
      }
    } else {
      port.onmessage = function (ev) {
        handler(ev && ev.data !== undefined ? ev.data : ev);
      };
    }
  }

  function resolveInitFn(mod) {
    if (!mod) return null;
    if (typeof mod.init === 'function') return mod.init;
    if (mod.default && typeof mod.default.init === 'function') return mod.default.init;
    if (typeof mod === 'function') return mod;
    if (typeof mod.default === 'function') return mod.default;
    return null;
  }

  const SykiPluginRpcCodec = {
    serializeError,
    deserializeError,
    sanitizeForClone,
    listenPort,
    resolveInitFn,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = SykiPluginRpcCodec;
  }
  if (global) {
    global.SykiPluginRpcCodec = SykiPluginRpcCodec;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
