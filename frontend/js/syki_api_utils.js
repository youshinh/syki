// Shared async and error utilities for syki::sok plugin API modules.
// Zero-dependency UMD / CommonJS compatible: exposes window.SykiApiUtils / globalThis.SykiApiUtils and module.exports.
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.SykiApiUtils = api;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  function makeCodedError(code, message, extra) {
    const err = new Error(message || code);
    err.code = code;
    if (extra && typeof extra === 'object') {
      Object.keys(extra).forEach((k) => {
        err[k] = extra[k];
      });
    }
    return err;
  }

  function createAbortError(messageOrReason, cause) {
    let message = 'The operation was aborted.';
    let resolvedCause = cause;
    if (typeof messageOrReason === 'string' && messageOrReason.length > 0) {
      message = messageOrReason;
      if (resolvedCause === undefined) {
        resolvedCause = messageOrReason;
      }
    } else if (messageOrReason !== undefined) {
      if (
        messageOrReason
        && typeof messageOrReason === 'object'
        && typeof messageOrReason.message === 'string'
        && messageOrReason.message.length > 0
      ) {
        message = messageOrReason.message;
      }
      if (resolvedCause === undefined) {
        resolvedCause = messageOrReason;
      }
    }
    const err = new Error(message);
    err.name = 'AbortError';
    err.code = 'ABORT_ERR';
    if (resolvedCause !== undefined) {
      err.cause = resolvedCause;
    }
    return err;
  }

  function isAbortError(err) {
    return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
  }

  function acquireGuard(deps) {
    if (!deps) return null;
    if (typeof deps.acquireDetachGuard === 'function') {
      deps.acquireDetachGuard();
      return () => {
        if (typeof deps.releaseDetachGuard === 'function') {
          deps.releaseDetachGuard();
        }
      };
    }
    if (deps.detachGuard && typeof deps.detachGuard.acquire === 'function') {
      const token = deps.detachGuard.acquire();
      return () => {
        if (typeof token === 'function') {
          token();
        } else if (typeof deps.detachGuard.release === 'function') {
          deps.detachGuard.release(token);
        }
      };
    }
    return null;
  }

  function withDetachGuard(deps, fn) {
    const release = acquireGuard(deps);
    let result;
    try {
      result = fn();
    } catch (err) {
      if (release) release();
      return Promise.reject(err);
    }
    return Promise.resolve(result).finally(() => {
      if (release) release();
    });
  }

  function raceWithSignal(promise, signal) {
    if (!signal || typeof signal !== 'object') {
      return Promise.resolve(promise);
    }
    if (signal.aborted) {
      return Promise.reject(createAbortError(signal.reason));
    }
    if (typeof signal.addEventListener !== 'function') {
      return Promise.resolve(promise);
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(createAbortError(signal.reason));
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(promise).then(
        (val) => {
          if (typeof signal.removeEventListener === 'function') {
            signal.removeEventListener('abort', onAbort);
          }
          resolve(val);
        },
        (err) => {
          if (typeof signal.removeEventListener === 'function') {
            signal.removeEventListener('abort', onAbort);
          }
          reject(err);
        }
      );
    });
  }

  return {
    makeCodedError,
    createAbortError,
    isAbortError,
    withDetachGuard,
    raceWithSignal,
  };
});
