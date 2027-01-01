// syki Plugin Worker Harness (Browser Web Worker & Node.js worker_threads compatible).
// Executes untrusted plugin modules inside an isolated worker realm with no access to
// window, document, window.backend, window.chrome.webview, localStorage, or direct fetch.
(function () {
  'use strict';

  const BLOCKED_GLOBALS = new Set([
    'backend', 'window', 'globalThis', 'self', 'top', 'parent',
    'chrome', 'document', 'localStorage', 'sessionStorage',
  ]);

  let bootstrapPort = null;
  let isNodeWorker = false;

  if (typeof self !== 'undefined' && typeof self.postMessage === 'function' && typeof window === 'undefined') {
    bootstrapPort = self;
  } else if (typeof require === 'function') {
    try {
      const wt = require('worker_threads');
      if (wt && wt.parentPort) {
        bootstrapPort = wt.parentPort;
        isNodeWorker = true;
      }
    } catch (_) {}
  }

  if (!bootstrapPort) {
    return;
  }

  let rpcCodec = null;
  if (isNodeWorker && typeof require === 'function') {
    rpcCodec = require('./plugin_rpc_codec.js');
  } else if (typeof importScripts === 'function') {
    importScripts('plugin_rpc_codec.js');
    rpcCodec = typeof globalThis !== 'undefined'
      ? globalThis.SykiPluginRpcCodec
      : (typeof self !== 'undefined' ? self.SykiPluginRpcCodec : null);
  } else if (typeof globalThis !== 'undefined' && globalThis.SykiPluginRpcCodec) {
    rpcCodec = globalThis.SykiPluginRpcCodec;
  }

  if (
    !rpcCodec ||
    typeof rpcCodec.serializeError !== 'function' ||
    typeof rpcCodec.deserializeError !== 'function' ||
    typeof rpcCodec.sanitizeForClone !== 'function' ||
    typeof rpcCodec.listenPort !== 'function' ||
    typeof rpcCodec.resolveInitFn !== 'function'
  ) {
    throw new Error('SykiPluginRpcCodec module is not available in plugin worker');
  }

  const serializeError = rpcCodec.serializeError;
  const deserializeError = rpcCodec.deserializeError;
  const sanitizeForClone = rpcCodec.sanitizeForClone;
  const listenPort = rpcCodec.listenPort;
  const resolveInitFn = rpcCodec.resolveInitFn;

  try {
    if (typeof globalThis !== 'undefined' && 'SykiPluginRpcCodec' in globalThis) {
      delete globalThis.SykiPluginRpcCodec;
    }
  } catch (_) {}
  try {
    if (typeof self !== 'undefined' && 'SykiPluginRpcCodec' in self) {
      delete self.SykiPluginRpcCodec;
    }
  } catch (_) {}

  function createBlockedNetworkError(apiName) {
    const err = new Error('Direct ' + apiName + ' access is disabled inside syki plugin workers');
    err.name = 'SecurityError';
    err.code = 'PERMISSION_DENIED';
    return err;
  }

  function lockDownGlobals() {
    for (const name of ['localStorage', 'sessionStorage']) {
      try {
        Object.defineProperty(globalThis, name, {
          value: undefined,
          writable: false,
          configurable: false,
        });
      } catch (_) {
        try { delete globalThis[name]; } catch (_) {}
      }
    }

    const blockedFetch = function blockedFetch() {
      return Promise.reject(createBlockedNetworkError('fetch'));
    };
    try {
      Object.defineProperty(globalThis, 'fetch', {
        value: blockedFetch,
        writable: false,
        configurable: false,
      });
    } catch (_) {
      try { globalThis.fetch = blockedFetch; } catch (_) {}
    }

    const blockedApis = [
      'XMLHttpRequest',
      'WebSocket',
      'WebSocketStream',
      'WebTransport',
      'EventSource',
      'Worker',
      'SharedWorker',
      'importScripts',
    ];
    for (let i = 0; i < blockedApis.length; i += 1) {
      const name = blockedApis[i];
      const stub = function () {
        throw createBlockedNetworkError(name);
      };
      try {
        Object.defineProperty(globalThis, name, {
          value: stub,
          writable: false,
          configurable: false,
        });
      } catch (_) {
        try { globalThis[name] = stub; } catch (_) {}
      }
    }

    if (!isNodeWorker && typeof self !== 'undefined') {
      try { self.onmessage = null; } catch (_) {}
    }
  }

  function sanitizeArgs(args) {
    const out = [];
    for (let i = 0; i < args.length; i += 1) {
      out.push(sanitizeForClone(args[i], 0));
    }
    return out;
  }

  function startSession(rpcPort, initMsg) {
    const pluginId = String(initMsg.pluginId || '');
    const url = String(initMsg.url || '');
    const capabilities = Object.freeze(Object.assign({}, initMsg.capabilities || {}));
    const locale = initMsg.locale === 'en' ? 'en' : 'ja';

    const controller = new AbortController();
    const pendingCalls = new Map();
    const callbacks = new Map();
    const localDisposables = [];
    let seq = 0;
    let disposed = false;

    function nextId(prefix) {
      seq += 1;
      return prefix + ':' + seq;
    }

    function send(msg) {
      if (disposed) return;
      try {
        rpcPort.postMessage(msg);
      } catch (_) {}
    }

    function makeAbortError(message) {
      const err = new Error(message || 'Plugin disposed');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      return err;
    }

    function rpcCall(pathParts, args) {
      if (disposed || controller.signal.aborted) {
        return Promise.reject(makeAbortError('Plugin "' + pluginId + '" has been disposed'));
      }
      const callId = nextId('call');
      return new Promise(function (resolve, reject) {
        pendingCalls.set(callId, { resolve, reject });
        send({
          type: 'call',
          callId,
          path: pathParts,
          args: sanitizeArgs(args),
        });
      });
    }

    function registerCallback(fn, collector) {
      if (typeof fn !== 'function') return null;
      const callbackId = nextId('cb');
      callbacks.set(callbackId, fn);
      if (collector) collector.add(callbackId);
      return callbackId;
    }

    function serializeNodeDescriptor(node, depth, collector) {
      const d = depth || 0;
      if (d > 16 || !node || typeof node !== 'object') return null;
      const out = {
        tag: typeof node.tag === 'string' ? node.tag : 'div',
      };
      if (typeof node.className === 'string') out.className = node.className;
      if (typeof node.textContent === 'string') out.textContent = node.textContent;
      if (typeof node.type === 'string') out.type = node.type;
      if (typeof node.name === 'string') out.name = node.name;
      if (typeof node.placeholder === 'string') out.placeholder = node.placeholder;
      if (typeof node.value === 'string') out.value = node.value;
      if (typeof node.hidden === 'boolean') out.hidden = node.hidden;
      if (typeof node.disabled === 'boolean') out.disabled = node.disabled;
      if (node.attrs && typeof node.attrs === 'object') {
        out.attrs = sanitizeForClone(node.attrs, 0);
      }
      if (typeof node.onClick === 'function') out.onClickId = registerCallback(node.onClick, collector);
      if (typeof node.onSubmit === 'function') out.onSubmitId = registerCallback(node.onSubmit, collector);
      if (typeof node.onInput === 'function') out.onInputId = registerCallback(node.onInput, collector);
      if (Array.isArray(node.children)) {
        out.children = [];
        for (let i = 0; i < node.children.length; i += 1) {
          const child = serializeNodeDescriptor(node.children[i], d + 1, collector);
          if (child) out.children.push(child);
        }
      }
      return out;
    }

    function serializePanelDescriptor(desc, collector) {
      if (!desc || typeof desc !== 'object') return {};
      const out = {};
      if (typeof desc.template === 'string') out.template = desc.template;
      if (typeof desc.styleCss === 'string') out.styleCss = desc.styleCss;
      if (typeof desc.css === 'string' && !out.styleCss) out.styleCss = desc.css;
      if (Array.isArray(desc.nodes)) {
        out.nodes = desc.nodes
          .map(function (n) { return serializeNodeDescriptor(n, 0, collector); })
          .filter(Boolean);
      } else if (desc.node && typeof desc.node === 'object') {
        const single = serializeNodeDescriptor(desc.node, 0, collector);
        if (single) out.nodes = [single];
      }
      return out;
    }

    function registerAction(spec) {
      if (disposed) return { id: '', update() {}, dispose() {} };
      const cfg = spec && typeof spec === 'object' ? spec : {};
      const handleId = nextId('act');
      const actionId = cfg.id || (pluginId + ':action:' + seq);
      const handler = typeof cfg.run === 'function'
        ? cfg.run
        : (typeof cfg.handler === 'function' ? cfg.handler : cfg.onClick);
      const callbackId = registerCallback(handler);
      send({
        type: 'registerAction',
        handleId,
        callbackId,
        spec: sanitizeForClone({
          id: actionId,
          label: cfg.label,
          icon: cfg.icon,
          badge: cfg.badge,
          disabled: Boolean(cfg.disabled),
          slot: cfg.slot,
          group: cfg.group,
          priority: cfg.priority,
          shortcut: cfg.shortcut,
          concurrency: cfg.concurrency || 'lock',
        }, 0),
      });
      return {
        id: actionId,
        update(patch) {
          if (disposed || !patch || typeof patch !== 'object') return;
          send({ type: 'actionUpdate', handleId, patch: sanitizeForClone(patch, 0) });
        },
        dispose() {
          if (callbackId) callbacks.delete(callbackId);
          send({ type: 'disposeHandle', handleId });
        },
      };
    }

    function mountPanel(slotOrSpec, maybeOpts) {
      if (disposed) return { id: '', update() {}, dispose() {}, shadowRoot: null, host: null };
      const cfg = (typeof slotOrSpec === 'string')
        ? Object.assign({ slot: slotOrSpec }, maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {})
        : (slotOrSpec && typeof slotOrSpec === 'object' ? slotOrSpec : {});
      const handleId = nextId('panel');
      const panelId = cfg.id || (pluginId + ':panel:' + seq);
      let ownedCallbackIds = new Set();
      let panelDisposed = false;

      function releasePanelCallbacks(ids) {
        for (const cbId of ids) {
          callbacks.delete(cbId);
        }
        ids.clear();
      }

      const descriptor = serializePanelDescriptor(cfg, ownedCallbackIds);
      send({
        type: 'mountPanel',
        handleId,
        spec: Object.assign({
          id: panelId,
          slot: cfg.slot || 'side-panel',
          title: typeof cfg.title === 'string' ? cfg.title : undefined,
        }, descriptor),
      });
      return {
        id: panelId,
        host: null,
        shadowRoot: null,
        update(nextDesc) {
          if (disposed || panelDisposed || !nextDesc || typeof nextDesc !== 'object') return;
          const replacesContent = Array.isArray(nextDesc.nodes) ||
            (nextDesc.node && typeof nextDesc.node === 'object') ||
            typeof nextDesc.template === 'string';
          if (replacesContent) {
            const nextCallbackIds = new Set();
            const nextDescriptor = serializePanelDescriptor(nextDesc, nextCallbackIds);
            releasePanelCallbacks(ownedCallbackIds);
            ownedCallbackIds = nextCallbackIds;
            send({ type: 'panelUpdate', handleId, descriptor: nextDescriptor });
          } else {
            send({ type: 'panelUpdate', handleId, descriptor: serializePanelDescriptor(nextDesc) });
          }
        },
        dispose() {
          if (panelDisposed) return;
          panelDisposed = true;
          releasePanelCallbacks(ownedCallbackIds);
          send({ type: 'disposeHandle', handleId });
        },
      };
    }

    function registerSettings(spec, maybeSchema) {
      if (disposed) return { dispose() {} };
      const resolvedSpec = (typeof spec === 'string' && arguments.length >= 2) ? maybeSchema : spec;
      const handleId = nextId('settings');
      send({ type: 'registerSettings', handleId, spec: sanitizeForClone(resolvedSpec, 0) });
      return {
        dispose() {
          send({ type: 'disposeHandle', handleId });
        },
      };
    }

    function on(eventName, handler) {
      if (disposed || typeof handler !== 'function') return { dispose() {} };
      const handleId = nextId('evt');
      const callbackId = registerCallback(handler);
      send({ type: 'on', handleId, callbackId, eventName: String(eventName) });
      return {
        dispose() {
          if (callbackId) callbacks.delete(callbackId);
          send({ type: 'disposeHandle', handleId });
        },
      };
    }

    function registerCommand(idOrSpec, handler) {
      if (disposed) return { dispose() {} };
      const isObj = idOrSpec && typeof idOrSpec === 'object';
      const cmdId = isObj ? idOrSpec.id : idOrSpec;
      const fn = isObj ? (idOrSpec.run || idOrSpec.handler) : handler;
      const handleId = nextId('cmd');
      const callbackId = registerCallback(fn);
      const spec = isObj ? sanitizeForClone(idOrSpec, 0) : { id: String(cmdId || '') };
      send({ type: 'registerCommand', handleId, callbackId, spec });
      return {
        dispose() {
          if (callbackId) callbacks.delete(callbackId);
          send({ type: 'disposeHandle', handleId });
        },
      };
    }

    function setToken(name, value) {
      if (disposed) return { dispose() {} };
      const handleId = nextId('tok');
      send({ type: 'setToken', handleId, name: String(name), value: String(value) });
      return {
        dispose() {
          send({ type: 'disposeHandle', handleId });
        },
      };
    }

    function setChrome(keyOrPatch, value) {
      if (disposed) return { dispose() {} };
      const handleId = nextId('chr');
      send({
        type: 'setChrome',
        handleId,
        keyOrPatch: sanitizeForClone(keyOrPatch, 0),
        value: sanitizeForClone(value, 0),
      });
      return {
        dispose() {
          send({ type: 'disposeHandle', handleId });
        },
      };
    }

    function toast(message, level) {
      if (disposed) return;
      send({
        type: 'toast',
        message: message === null || message === undefined ? '' : String(message),
        level: level !== undefined ? String(level) : undefined,
      });
    }

    function createNamespaceProxy(pathParts, overrides) {
      const localOverrides = overrides || null;
      return new Proxy(function () {}, {
        get(_target, prop) {
          if (typeof prop === 'symbol') return undefined;
          if (prop === 'then' || prop === 'catch' || prop === 'finally') return undefined;
          if (BLOCKED_GLOBALS.has(prop)) return undefined;
          if (localOverrides && Object.prototype.hasOwnProperty.call(localOverrides, prop)) {
            return localOverrides[prop];
          }
          return createNamespaceProxy(pathParts.concat([String(prop)]), null);
        },
        apply(_target, _thisArg, argList) {
          return rpcCall(pathParts, argList);
        },
      });
    }

    // Pure-JS flow combinators run inside the worker while flow.decide calls host RPC.
    const flowOverrides = {
      async steps(initial, stepList, opts) {
        const list = Array.isArray(stepList) ? stepList : [];
        const sig = opts && opts.signal ? opts.signal : controller.signal;
        const progress = opts && opts.progress ? opts.progress : null;
        let acc = initial;
        for (let i = 0; i < list.length; i += 1) {
          if (sig && sig.aborted) return null;
          const step = list[i];
          if (!step || typeof step.run !== 'function') continue;
          if (progress && step.label) {
            if (typeof progress.update === 'function') progress.update(step.label);
            else if (typeof progress.set === 'function') progress.set(step.label);
          }
          acc = await step.run(acc);
          if (sig && sig.aborted) return null;
        }
        return acc;
      },
      async parallel(tasks, opts) {
        const list = Array.isArray(tasks) ? tasks : [];
        const sig = opts && opts.signal ? opts.signal : controller.signal;
        return Promise.all(list.map(function (t) {
          if (sig && sig.aborted) return Promise.resolve(null);
          return typeof t === 'function' ? t() : (t && typeof t.run === 'function' ? t.run() : null);
        }));
      },
      async loop(opts) {
        const o = opts && typeof opts === 'object' ? opts : {};
        const rawMax = Number(o.maxTurns);
        if (!Number.isFinite(rawMax) || rawMax < 1) {
          throw new RangeError('flow.loop requires maxTurns >= 1');
        }
        const maxTurns = Math.min(10, Math.floor(rawMax));
        let state = o.init;
        let turns = 0;
        let completed = false;
        for (let i = 0; i < maxTurns; i += 1) {
          if (controller.signal.aborted) break;
          turns += 1;
          if (typeof o.step === 'function') {
            state = await o.step(state, turns);
          }
          if (typeof o.until === 'function' && await o.until(state, turns)) {
            completed = true;
            break;
          }
        }
        return { state, turns, completed };
      },
      decide() {
        return rpcCall(['flow', 'decide'], arguments);
      },
    };

    const uiProxy = createNamespaceProxy(['ui'], {
      registerAction,
      mountPanel,
      registerSettings,
      setToken,
      setChrome,
      toast,
    });

    const sysProxy = createNamespaceProxy(['sys'], {
      locale,
      on,
      registerCommand,
    });

    const flowProxy = createNamespaceProxy(['flow'], flowOverrides);

    const baseApi = {
      apiVersion: 1,
      pluginId,
      capabilities,
      signal: controller.signal,
      registerAction,
      mountPanel,
      registerSettings,
      on,
      registerCommand,
      setToken,
      setChrome,
      toast,
      ui: uiProxy,
      sys: sysProxy,
      flow: flowProxy,
    };

    const api = new Proxy(baseApi, {
      get(target, prop) {
        if (typeof prop === 'symbol') return undefined;
        if (BLOCKED_GLOBALS.has(prop)) return undefined;
        if (Object.prototype.hasOwnProperty.call(target, prop)) {
          return target[prop];
        }
        return createNamespaceProxy([String(prop)], null);
      },
    });

    function disposeLocal() {
      if (disposed) return;
      disposed = true;
      try { controller.abort(makeAbortError('Plugin disposed')); } catch (_) {}
      for (const entry of pendingCalls.values()) {
        entry.reject(makeAbortError('Plugin disposed'));
      }
      pendingCalls.clear();
      callbacks.clear();
      const list = localDisposables.splice(0).reverse();
      for (let i = 0; i < list.length; i += 1) {
        try { list[i](); } catch (_) {}
      }
      try {
        if (typeof rpcPort.close === 'function') rpcPort.close();
      } catch (_) {}
    }

    listenPort(rpcPort, async function onHostMessage(msg) {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'dispose') {
        disposeLocal();
        return;
      }
      if (msg.type === 'callResult') {
        const pending = pendingCalls.get(msg.callId);
        if (!pending) return;
        pendingCalls.delete(msg.callId);
        if (msg.ok) {
          pending.resolve(msg.value);
        } else {
          pending.reject(deserializeError(msg.error, 'Plugin RPC error'));
        }
        return;
      }
      if (msg.type === 'event') {
        const fn = callbacks.get(msg.callbackId);
        if (typeof fn === 'function') {
          try {
            fn.apply(null, Array.isArray(msg.args) ? msg.args : []);
          } catch (_) {}
        }
        return;
      }
      if (msg.type === 'invokeCallback') {
        const fn = callbacks.get(msg.callbackId);
        if (typeof fn !== 'function') {
          send({ type: 'callbackResult', callId: msg.callId, ok: true, value: undefined });
          return;
        }
        try {
          const args = Array.isArray(msg.args) ? msg.args.slice() : [];
          if (msg.ctx && typeof msg.ctx === 'object') {
            const ctx = Object.assign({}, msg.ctx, {
              signal: controller.signal,
              progress: {
                set() {},
                update() {},
                done() {},
              },
            });
            args.unshift(ctx);
          }
          const result = await fn.apply(null, args);
          send({
            type: 'callbackResult',
            callId: msg.callId,
            ok: true,
            value: sanitizeForClone(result, 0),
          });
        } catch (err) {
          send({
            type: 'callbackResult',
            callId: msg.callId,
            ok: false,
            error: serializeError(err),
          });
        }
      }
    });

    (async function bootPlugin() {
      try {
        lockDownGlobals();
        const mod = await import(url);
        const modName = (mod && mod.default && typeof mod.default.name === 'string' && mod.default.name.trim())
          ? mod.default.name.trim()
          : ((mod && typeof mod.name === 'string' && mod.name.trim()) ? mod.name.trim() : '');
        const initFn = resolveInitFn(mod);
        if (!initFn) {
          const missingInitErr = new Error('Plugin module does not export an init(api) function');
          missingInitErr.code = 'PLUGIN_MISSING_INIT';
          throw missingInitErr;
        }
        const maybeDisposable = await initFn(api);
        if (typeof maybeDisposable === 'function') {
          localDisposables.push(maybeDisposable);
        } else if (maybeDisposable && typeof maybeDisposable.dispose === 'function') {
          localDisposables.push(function () { maybeDisposable.dispose(); });
        }
        send({ type: 'loaded', name: modName });
      } catch (err) {
        send({ type: 'loadError', error: serializeError(err) });
      }
    })();
  }

  let initialized = false;
  listenPort(bootstrapPort, function onBootstrap(msg) {
    if (initialized || !msg || typeof msg !== 'object' || msg.type !== 'init') {
      return;
    }
    initialized = true;
    const rpcPort = msg.port;
    if (!rpcPort) return;
    startSession(rpcPort, msg);
  });
})();
