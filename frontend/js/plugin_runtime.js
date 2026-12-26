// syki Frontend Plugin Runtime (UMD / CommonJS compatible Deep Module).
// Provides startup circuit breaker, scoped plugin proxy with automatic resource cleanup,
// declarative concurrency-guarded actions, Shadow DOM panel isolation, and lazy/hot-reload manager.
(function (global) {
  'use strict';

  const hasRequire = typeof module !== 'undefined' && module.exports && typeof require === 'function';
  const rpcCodec = hasRequire ? require('./plugin_rpc_codec.js') : (global && global.SykiPluginRpcCodec);
  if (
    !rpcCodec ||
    typeof rpcCodec.serializeError !== 'function' ||
    typeof rpcCodec.deserializeError !== 'function' ||
    typeof rpcCodec.sanitizeForClone !== 'function' ||
    typeof rpcCodec.listenPort !== 'function' ||
    typeof rpcCodec.resolveInitFn !== 'function'
  ) {
    throw new Error('SykiPluginRpcCodec module is not available');
  }
  const {
    serializeError,
    deserializeError,
    sanitizeForClone,
    listenPort,
    resolveInitFn,
  } = rpcCodec;

  const BREAKER_PREFIX = 'syki:plugin:boot:';
  const DEFAULT_CALLBACK_TIMEOUT_MS = 30000;
  const DEFAULT_INIT_TIMEOUT_MS = 15000;
  const DEFAULT_MAX_CONCURRENT_LOADS = 4;
  const SHADOW_SLOTS = new Set(['side-panel', 'floating', 'modal']);
  const ALLOWED_EXACT_PERMISSIONS = new Set([
    'llm', 'decision', 'voice', 'meeting', 'vision', 'image', 'semantic', 'pty',
  ]);
  const SAFE_PANEL_TAGS = new Set([
    'div', 'span', 'p', 'pre', 'code', 'ul', 'ol', 'li', 'section',
    'header', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'form', 'input', 'textarea', 'select', 'option', 'button', 'label',
    'strong', 'em', 'br', 'hr',
  ]);
  const SAFE_PANEL_ATTRS = new Set([
    'role', 'aria-label', 'aria-live', 'aria-hidden', 'title', 'for',
    'data-id', 'data-action', 'data-state',
  ]);
  const BLOCKED_PATH_SEGMENTS = new Set([
    '__proto__', 'prototype', 'constructor',
    'backend', 'window', 'globalThis', 'self', 'top', 'parent',
    'chrome', 'document', 'localStorage', 'sessionStorage',
  ]);
  const ALLOWED_HOST_PATHS = new Set([
    // Editor API
    'editor.getText',
    'editor.setText',
    'editor.getSelection',
    'editor.getSelectionRange',
    'editor.getSelectionRect',
    'editor.insert',
    'editor.replaceSelection',
    'editor.replaceRange',
    'editor.openTab',
    'editor.getActiveTab',
    'editor.listTabs',
    'editor.getTabText',
    // Knowledge API (search/index paths are permission-gated in assertPathAllowed)
    'knowledge.searchSemantic',
    'knowledge.searchFulltext',
    'knowledge.updateSemanticIndex',
    'knowledge.notes.read',
    'knowledge.notes.list',
    'knowledge.notes.create',
    'knowledge.notes.append',
    'knowledge.notes.update',
    'knowledge.assets.save',
    // Execution API (permission-gated in assertPathAllowed)
    'exec.llm',
    'exec.shell',
    'exec.pty',
    'exec.pty.open',
    'exec.vision',
    'exec.generateImage',
    'exec.render.mermaidToPng',
    'exec.render.htmlToPng',
    'exec.render.htmlToPdf',
    // UI API
    'ui.registerAction',
    'ui.mountPanel',
    'ui.registerSettings',
    'ui.form',
    'ui.review',
    'ui.diffConfirm',
    'ui.decide',
    'ui.toast',
    'ui.getTheme',
    'ui.setToken',
    'ui.setChrome',
    // Flow API (flow.decide is permission-gated in assertPathAllowed)
    'flow.steps',
    'flow.parallel',
    'flow.decide',
    'flow.loop',
    // Multimodal Input API (permission-gated in assertPathAllowed)
    'input.voice',
    'input.meeting',
    'input.captureScreen',
    // System API (host-only emitters & dispatchShortcut are intentionally excluded)
    'sys.on',
    'sys.onPipeIn',
    'sys.registerCommand',
    'sys.getCommandMeta',
    'sys.runCommand',
    'sys.stripSecrets',
    'sys.clipboard.read',
    'sys.clipboard.writeText',
    'sys.clipboard.writeImage',
    'sys.pickFile',
    'sys.storage.get',
    'sys.storage.set',
    // Top-level scoped host hooks
    'registerAction',
    'mountPanel',
    'registerSettings',
    'on',
    'registerCommand',
    'setToken',
    'setChrome',
    'toast',
    'rpc',
  ]);
  const UI_METHODS = new Set([
    'registerAction',
    'mountPanel',
    'registerSettings',
    'on',
    'registerCommand',
    'setToken',
    'setChrome',
  ]);

  function isAllowedPermission(perm) {
    if (typeof perm !== 'string') return false;
    const trimmed = perm.trim();
    if (ALLOWED_EXACT_PERMISSIONS.has(trimmed)) return true;
    if (trimmed.startsWith('shell:')) {
      const prog = trimmed.slice('shell:'.length);
      return prog.length > 0 && /^[A-Za-z0-9._-]+$/.test(prog);
    }
    return false;
  }

  function filterAllowedPermissions(perms) {
    if (!Array.isArray(perms)) return [];
    const seen = new Set();
    const out = [];
    for (let i = 0; i < perms.length; i += 1) {
      const p = typeof perms[i] === 'string' ? perms[i].trim() : '';
      if (isAllowedPermission(p) && !seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
    return out;
  }

  function createAbortError(message) {
    const err = new Error(message || 'The operation was aborted.');
    err.name = 'AbortError';
    err.code = 'ABORT_ERR';
    return err;
  }

  function isAbortError(err) {
    return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
  }

  function createTimeoutError(message) {
    const err = new Error(message || 'Plugin callback timed out');
    err.name = 'TimeoutError';
    err.code = 'CALLBACK_TIMEOUT';
    return err;
  }

  function createInitTimeoutError(pluginId, timeoutMs) {
    const err = new Error('Plugin "' + pluginId + '" initialization timed out after ' + timeoutMs + 'ms');
    err.name = 'TimeoutError';
    err.code = 'INIT_TIMEOUT';
    err.timeoutMs = timeoutMs;
    return err;
  }

  function createRuntimeError(code, message, meta) {
    const err = new Error(message);
    err.code = code;
    if (meta && typeof meta === 'object') {
      if (meta.exitCode !== undefined) err.exitCode = meta.exitCode;
      if (meta.timeoutMs !== undefined) err.timeoutMs = meta.timeoutMs;
    }
    return err;
  }

  const KNOWN_RUNTIME_ERROR_CODES = new Set([
    'PLUGIN_WORKER_ERROR',
    'PLUGIN_WORKER_EXITED_PREMATURELY',
    'PLUGIN_WORKER_EXITED_UNEXPECTEDLY',
    'PLUGIN_MISSING_INIT',
    'INIT_TIMEOUT',
    'PLUGIN_LOAD_ERROR',
  ]);

  function extractRuntimeErrorInfo(err, fallbackCode) {
    const rawCode = (err && typeof err === 'object' && typeof err.code === 'string') ? err.code.trim() : '';
    const code = KNOWN_RUNTIME_ERROR_CODES.has(rawCode) ? rawCode : (fallbackCode || null);
    let meta = null;
    if (err && typeof err === 'object') {
      if (err.exitCode !== undefined && err.exitCode !== null) {
        meta = Object.assign(meta || {}, { exitCode: err.exitCode });
      }
      if (err.timeoutMs !== undefined && err.timeoutMs !== null) {
        meta = Object.assign(meta || {}, { timeoutMs: err.timeoutMs });
      }
    }
    return { code, meta };
  }

  function resolveTimeoutMs(val, fallback) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      return val;
    }
    return fallback;
  }

  function formatError(err) {
    if (!err) return 'Unknown error';
    if (typeof err === 'string') return err;
    if (err instanceof Error) return err.message || err.name || 'Error';
    if (typeof err.message === 'string') return err.message;
    try {
      return String(err);
    } catch (_) {
      return 'Unknown error';
    }
  }

  function pluginModuleUrl(pluginId, rev) {
    const token = (rev !== undefined && rev !== null && String(rev).trim() !== '')
      ? encodeURIComponent(String(rev))
      : '1';
    return '/__ext/r/' + token + '/plugins/' + encodeURIComponent(String(pluginId)) + '/plugin.js';
  }

  function toCleanupFn(disposable) {
    if (typeof disposable === 'function') {
      return disposable;
    }
    if (disposable && typeof disposable.dispose === 'function') {
      return function () { disposable.dispose(); };
    }
    if (disposable && typeof disposable.unmount === 'function') {
      return function () { disposable.unmount(); };
    }
    return null;
  }

  function createMemoryStorage() {
    const map = new Map();
    return {
      getItem(key) { return map.has(key) ? map.get(key) : null; },
      setItem(key, val) { map.set(key, String(val)); },
      removeItem(key) { map.delete(key); },
    };
  }

  // 1. Startup Circuit Breaker
  function createCircuitBreaker(storage, options) {
    const store = (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function')
      ? storage
      : createMemoryStorage();
    const prefix = (options && options.prefix) ? String(options.prefix) : BREAKER_PREFIX;

    function keyFor(pluginId) {
      return prefix + String(pluginId);
    }

    function safeGet(key) {
      try {
        return store.getItem(key);
      } catch (_) {
        return null;
      }
    }

    function safeSet(key, val) {
      try {
        store.setItem(key, val);
      } catch (_) {
        // Ignore storage quota / privacy mode errors so host never crashes.
      }
    }

    function safeRemove(key) {
      try {
        if (typeof store.removeItem === 'function') {
          store.removeItem(key);
        } else {
          store.setItem(key, '');
        }
      } catch (_) {
        // Ignore storage errors.
      }
    }

    return {
      markStarting(pluginId) {
        safeSet(keyFor(pluginId), 'starting:' + Date.now());
      },
      markReady(pluginId) {
        safeRemove(keyFor(pluginId));
      },
      isTripped(pluginId) {
        const val = safeGet(keyFor(pluginId));
        return typeof val === 'string' && val.startsWith('starting:');
      },
      reset(pluginId) {
        safeRemove(keyFor(pluginId));
      },
    };
  }

  function linkAbortSignal(parentSignal, childController) {
    if (!parentSignal) return function () {};
    if (parentSignal.aborted) {
      childController.abort(parentSignal.reason || createAbortError('Parent scope disposed'));
      return function () {};
    }
    const onAbort = function () {
      childController.abort(parentSignal.reason || createAbortError('Parent scope disposed'));
    };
    parentSignal.addEventListener('abort', onAbort, { once: true });
    return function unlink() {
      parentSignal.removeEventListener('abort', onAbort);
    };
  }

  function createStyleElement(host, hostApi) {
    if (host && host.ownerDocument && typeof host.ownerDocument.createElement === 'function') {
      return host.ownerDocument.createElement('style');
    }
    if (hostApi && typeof hostApi.createElement === 'function') {
      return hostApi.createElement('style');
    }
    if (typeof document !== 'undefined' && document && typeof document.createElement === 'function') {
      return document.createElement('style');
    }
    return null;
  }

  function createElementForPanel(host, hostApi, tag) {
    const safeTag = SAFE_PANEL_TAGS.has(String(tag || '').toLowerCase())
      ? String(tag).toLowerCase()
      : 'div';
    if (host && host.ownerDocument && typeof host.ownerDocument.createElement === 'function') {
      return host.ownerDocument.createElement(safeTag);
    }
    if (hostApi && typeof hostApi.createElement === 'function') {
      return hostApi.createElement(safeTag);
    }
    if (typeof document !== 'undefined' && document && typeof document.createElement === 'function') {
      return document.createElement(safeTag);
    }
    return null;
  }

  function renderDeclarativeNode(desc, hostEl, hostApi, invokeCallback, depth, onCallbackError) {
    const d = depth || 0;
    if (d > 16 || !desc || typeof desc !== 'object') return null;
    const el = createElementForPanel(hostEl, hostApi, desc.tag);
    if (!el) return null;
    if (typeof desc.className === 'string') el.className = desc.className;
    if (typeof desc.textContent === 'string') el.textContent = desc.textContent;
    if (typeof desc.type === 'string') el.type = desc.type;
    if (typeof desc.name === 'string') el.name = desc.name;
    if (typeof desc.placeholder === 'string') el.placeholder = desc.placeholder;
    if (typeof desc.value === 'string') el.value = desc.value;
    if (typeof desc.hidden === 'boolean') el.hidden = desc.hidden;
    if (typeof desc.disabled === 'boolean') el.disabled = desc.disabled;
    if (desc.attrs && typeof desc.attrs === 'object' && typeof el.setAttribute === 'function') {
      const keys = Object.keys(desc.attrs);
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        if (SAFE_PANEL_ATTRS.has(k) && typeof desc.attrs[k] === 'string') {
          el.setAttribute(k, desc.attrs[k]);
        }
      }
    }
    if (typeof invokeCallback === 'function' && typeof el.addEventListener === 'function') {
      const safeInvoke = function (callbackId, args) {
        try {
          const res = invokeCallback(callbackId, args);
          if (res && typeof res.catch === 'function') {
            res.catch(function (err) {
              if (typeof onCallbackError === 'function') {
                onCallbackError(err);
              }
            });
          }
        } catch (err) {
          if (typeof onCallbackError === 'function') {
            onCallbackError(err);
          }
        }
      };
      if (desc.onClickId) {
        el.addEventListener('click', function () {
          safeInvoke(desc.onClickId, [{ type: 'click', value: el.value }]);
        });
      }
      if (desc.onInputId) {
        el.addEventListener('input', function () {
          safeInvoke(desc.onInputId, [{ type: 'input', value: el.value }]);
        });
      }
      if (desc.onSubmitId) {
        el.addEventListener('submit', function (ev) {
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          const values = {};
          if (typeof el.querySelectorAll === 'function') {
            const inputs = el.querySelectorAll('input, textarea, select');
            for (let i = 0; i < inputs.length; i += 1) {
              const inp = inputs[i];
              const key = inp.name || inp.className || ('field_' + i);
              values[key] = inp.value;
            }
          }
          safeInvoke(desc.onSubmitId, [{ type: 'submit', values }]);
        });
      }
    }
    if (Array.isArray(desc.children) && typeof el.appendChild === 'function') {
      for (let i = 0; i < desc.children.length; i += 1) {
        const childEl = renderDeclarativeNode(desc.children[i], hostEl, hostApi, invokeCallback, d + 1, onCallbackError);
        if (childEl) el.appendChild(childEl);
      }
    }
    return el;
  }

  // 2, 3, 4. Scoped Plugin Context with Action Concurrency Guard & Shadow DOM Isolation
  function createPluginScope(pluginId, hostApi, options) {
    const host = hostApi || {};
    const onErrorCallback = options && typeof options.onError === 'function' ? options.onError : null;
    const scopeCallbackTimeoutMs = resolveTimeoutMs(
      options && options.callbackTimeoutMs,
      DEFAULT_CALLBACK_TIMEOUT_MS
    );
    const controller = new AbortController();
    const cleanups = new Set();
    const errors = [];
    let disposed = false;
    let autoSeq = 0;

    function nextId(prefix) {
      autoSeq += 1;
      return pluginId + ':' + prefix + ':' + autoSeq;
    }

    function track(disposable) {
      const fn = toCleanupFn(disposable);
      if (!fn) return function () {};
      if (disposed) {
        try { fn(); } catch (_) {}
        return function () {};
      }
      cleanups.add(fn);
      return function untrackAndRun() {
        if (cleanups.delete(fn)) {
          try { fn(); } catch (_) {}
        }
      };
    }

    function recordError(source, err) {
      const entry = {
        pluginId,
        source,
        message: formatError(err),
        error: err,
        timestamp: Date.now(),
      };
      errors.push(entry);
      if (onErrorCallback) {
        try { onErrorCallback(err, entry); } catch (_) {}
      }
      if (!disposed && typeof host.toast === 'function') {
        try {
          const errInfo = extractRuntimeErrorInfo(err, null);
          const toastMeta = {
            pluginId,
            errorCode: errInfo.code,
            detail: entry.message,
          };
          if (errInfo.meta && errInfo.meta.exitCode !== undefined) {
            toastMeta.exitCode = errInfo.meta.exitCode;
          }
          host.toast('[' + pluginId + '] ' + entry.message, 'error', toastMeta);
        } catch (_) {}
      }
      return entry;
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      try {
        controller.abort(createAbortError('Plugin "' + pluginId + '" disposed'));
      } catch (_) {}
      const list = Array.from(cleanups).reverse();
      cleanups.clear();
      for (let i = 0; i < list.length; i += 1) {
        try {
          list[i]();
        } catch (_) {
          // Never let one failing cleanup block releasing remaining resources.
        }
      }
    }

    // 3. Declarative Action Management
    function registerAction(spec) {
      const noopHandle = { dispose() {}, update() {} };
      if (disposed) return noopHandle;

      const cfg = spec || {};
      const actionId = cfg.id || nextId('action');
      const concurrency = cfg.concurrency || 'lock';
      const handler = typeof cfg.run === 'function'
        ? cfg.run
        : (typeof cfg.handler === 'function' ? cfg.handler : cfg.onClick);

      const state = {
        id: actionId,
        pluginId,
        label: cfg.label,
        icon: cfg.icon,
        badge: cfg.badge,
        disabled: Boolean(cfg.disabled),
        slot: cfg.slot,
        group: cfg.group,
        shortcut: cfg.shortcut,
        concurrency,
      };

      let actionDisposed = false;
      let locked = false;
      let prevController = null;
      const activeControllers = new Set();

      async function invokeAction(extraCtx) {
        if (disposed || actionDisposed || state.disabled) {
          return undefined;
        }
        if (typeof handler !== 'function') {
          return undefined;
        }
        if (concurrency === 'lock' && locked) {
          return undefined;
        }
        if (concurrency === 'cancel-prev' && prevController) {
          prevController.abort(createAbortError('Cancelled by newer invocation'));
          prevController = null;
        }

        const runController = new AbortController();
        const unlink = linkAbortSignal(controller.signal, runController);
        activeControllers.add(runController);
        if (concurrency === 'lock') {
          locked = true;
        } else if (concurrency === 'cancel-prev') {
          prevController = runController;
        }

        const ctx = Object.assign({}, extraCtx && typeof extraCtx === 'object' ? extraCtx : {}, {
          pluginId,
          actionId,
          signal: runController.signal,
        });

        try {
          return await handler(ctx);
        } catch (err) {
          const cancelledByPrev = runController.signal.aborted && isAbortError(err);
          const disposedAbort = disposed && isAbortError(err);
          if (!cancelledByPrev && !disposedAbort) {
            recordError('action:' + actionId, err);
          }
          return undefined;
        } finally {
          unlink();
          activeControllers.delete(runController);
          if (concurrency === 'lock') {
            locked = false;
          }
          if (prevController === runController) {
            prevController = null;
          }
        }
      }

      const registration = typeof host.registerAction === 'function'
        ? host.registerAction(Object.assign({}, state, { run: invokeAction }))
        : null;
      const hostDispose = toCleanupFn(registration);

      function disposeAction() {
        if (actionDisposed) return;
        actionDisposed = true;
        for (const c of activeControllers) {
          try { c.abort(createAbortError('Action disposed')); } catch (_) {}
        }
        activeControllers.clear();
        prevController = null;
        locked = false;
        if (hostDispose) {
          try { hostDispose(); } catch (_) {}
        }
      }

      const release = track(disposeAction);

      return {
        id: actionId,
        dispose: release,
        update(patch) {
          if (disposed || actionDisposed || !patch || typeof patch !== 'object') {
            return;
          }
          if (Object.prototype.hasOwnProperty.call(patch, 'label')) state.label = patch.label;
          if (Object.prototype.hasOwnProperty.call(patch, 'icon')) state.icon = patch.icon;
          if (Object.prototype.hasOwnProperty.call(patch, 'badge')) state.badge = patch.badge;
          if (Object.prototype.hasOwnProperty.call(patch, 'disabled')) state.disabled = Boolean(patch.disabled);

          const snapshot = {
            id: state.id,
            pluginId: state.pluginId,
            label: state.label,
            icon: state.icon,
            badge: state.badge,
            disabled: state.disabled,
          };
          if (registration && typeof registration.update === 'function') {
            registration.update(snapshot);
          } else if (typeof host.updateAction === 'function') {
            host.updateAction(actionId, snapshot, { pluginId });
          }
        },
      };
    }

    // 4. Shadow DOM Auto-Isolation for Panels
    function mountPanel(spec, panelBridgeOpts) {
      const noopHandle = { dispose() {}, update() {}, shadowRoot: null, host: null };
      if (disposed) return noopHandle;

      const isSlotArg = typeof spec === 'string';
      const cfg = isSlotArg
        ? Object.assign({ slot: spec }, panelBridgeOpts && typeof panelBridgeOpts === 'object' ? panelBridgeOpts : {})
        : (spec && typeof spec === 'object' ? spec : {});
      const panelId = cfg.id || nextId('panel');
      const slot = cfg.slot !== undefined ? cfg.slot : 'side-panel';
      const invokeCallback = !isSlotArg && panelBridgeOpts && typeof panelBridgeOpts.invokeCallback === 'function'
        ? panelBridgeOpts.invokeCallback
        : null;
      const styleCss = typeof cfg.styleCss === 'string'
        ? cfg.styleCss
        : (typeof cfg.css === 'string' ? cfg.css : '');

      const mountResult = typeof host.mountPanel === 'function'
        ? host.mountPanel(slot, { id: panelId, pluginId, title: cfg.title })
        : (cfg.host || cfg.container || null);

      let hostEl = null;
      let hostDispose = null;
      if (mountResult) {
        if (mountResult.host || mountResult.element || mountResult.container) {
          hostEl = mountResult.host || mountResult.element || mountResult.container;
          hostDispose = toCleanupFn(mountResult);
        } else {
          hostEl = mountResult;
          hostDispose = typeof hostEl.remove === 'function' ? function () { hostEl.remove(); } : null;
        }
      }

      let targetRoot = hostEl;
      let shadowRoot = null;
      let styleElRef = null;
      if (hostEl && SHADOW_SLOTS.has(slot)) {
        if (hostEl.shadowRoot) {
          shadowRoot = hostEl.shadowRoot;
        } else if (typeof hostEl.attachShadow === 'function') {
          shadowRoot = hostEl.attachShadow({ mode: 'open' });
        }
        if (shadowRoot) {
          targetRoot = shadowRoot;
          if (styleCss) {
            const styleEl = createStyleElement(hostEl, host);
            if (styleEl) {
              styleEl.textContent = styleCss;
              if (typeof styleEl.setAttribute === 'function') {
                styleEl.setAttribute('data-syki-plugin', pluginId);
              }
              if (typeof shadowRoot.appendChild === 'function') {
                shadowRoot.appendChild(styleEl);
              }
              styleElRef = styleEl;
            }
          }
        }
      }

      function onPanelCallbackError(err) {
        if (isAbortError(err)) return;
        recordError('panel:' + panelId, err);
      }

      function applyDeclarativeDescriptor(desc) {
        if (!targetRoot || !desc || typeof desc !== 'object') return;
        const nodes = Array.isArray(desc.nodes) ? desc.nodes : null;
        const templateText = typeof desc.template === 'string' ? desc.template : null;
        if (!nodes && templateText === null) return;

        if (typeof targetRoot.replaceChildren === 'function') {
          targetRoot.replaceChildren();
          if (styleElRef && typeof targetRoot.appendChild === 'function') {
            targetRoot.appendChild(styleElRef);
          }
        } else if (Array.isArray(targetRoot.children)) {
          targetRoot.children.length = 0;
          if (styleElRef) targetRoot.children.push(styleElRef);
        }

        if (nodes && typeof targetRoot.appendChild === 'function') {
          for (let i = 0; i < nodes.length; i += 1) {
            const rendered = renderDeclarativeNode(nodes[i], hostEl, host, invokeCallback, 0, onPanelCallbackError);
            if (rendered) targetRoot.appendChild(rendered);
          }
        } else if (templateText !== null && typeof targetRoot.appendChild === 'function') {
          const textBox = createElementForPanel(hostEl, host, 'div');
          if (textBox) {
            textBox.className = 'syki-panel-template';
            textBox.textContent = templateText;
            targetRoot.appendChild(textBox);
          }
        }
      }

      let renderCleanup = null;
      if (typeof cfg.render === 'function' && targetRoot) {
        try {
          const maybeCleanup = cfg.render(targetRoot, {
            pluginId,
            panelId,
            slot,
            signal: controller.signal,
          });
          renderCleanup = toCleanupFn(maybeCleanup);
        } catch (err) {
          recordError('panel:' + panelId, err);
        }
      } else if (targetRoot && (Array.isArray(cfg.nodes) || typeof cfg.template === 'string')) {
        applyDeclarativeDescriptor(cfg);
      }

      let panelDisposed = false;
      function disposePanel() {
        if (panelDisposed) return;
        panelDisposed = true;
        if (renderCleanup) {
          try { renderCleanup(); } catch (_) {}
        }
        if (shadowRoot) {
          if (typeof shadowRoot.replaceChildren === 'function') {
            try { shadowRoot.replaceChildren(); } catch (_) {}
          } else if (Array.isArray(shadowRoot.children)) {
            shadowRoot.children.length = 0;
          } else if ('innerHTML' in shadowRoot) {
            try { shadowRoot.innerHTML = ''; } catch (_) {}
          }
        }
        if (hostDispose) {
          try { hostDispose(); } catch (_) {}
        }
      }

      const release = track(disposePanel);
      return {
        id: panelId,
        host: hostEl,
        shadowRoot,
        update(nextDesc) {
          if (disposed || panelDisposed) return;
          applyDeclarativeDescriptor(nextDesc);
        },
        dispose: release,
      };
    }

    function registerSettings(spec, maybeSchema) {
      if (disposed) return { dispose() {} };
      const resolvedSpec = (typeof spec === 'string' && arguments.length >= 2) ? maybeSchema : spec;
      const res = typeof host.registerSettings === 'function'
        ? (Array.isArray(resolvedSpec)
            ? host.registerSettings(pluginId, resolvedSpec)
            : (host.registerSettings.length >= 2
                ? host.registerSettings(pluginId, resolvedSpec || {})
                : host.registerSettings(Object.assign({}, resolvedSpec || {}, { pluginId }))))
        : null;
      const release = track(res);
      return { dispose: release };
    }

    function on(eventName, handler) {
      if (disposed || typeof handler !== 'function') return { dispose() {} };
      const wrapped = function () {
        if (disposed) return undefined;
        try {
          return handler.apply(this, arguments);
        } catch (err) {
          recordError('event:' + String(eventName), err);
          return undefined;
        }
      };
      const res = typeof host.on === 'function'
        ? host.on(eventName, wrapped, { pluginId, signal: controller.signal })
        : null;
      const cleanup = toCleanupFn(res) || (typeof host.off === 'function'
        ? function () { host.off(eventName, wrapped); }
        : null);
      const release = track(cleanup);
      return { dispose: release };
    }

    function registerCommand(idOrSpec, handler) {
      if (disposed) return { dispose() {} };
      const isObj = idOrSpec && typeof idOrSpec === 'object';
      const cmdId = isObj ? idOrSpec.id : idOrSpec;
      const fn = isObj ? (idOrSpec.run || idOrSpec.handler) : handler;
      const wrapped = typeof fn === 'function'
        ? function () {
            if (disposed) return undefined;
            return fn.apply(this, arguments);
          }
        : fn;
      const payload = isObj
        ? Object.assign({}, idOrSpec, { pluginId, run: wrapped, handler: wrapped })
        : { id: cmdId, pluginId, run: wrapped, handler: wrapped };
      const res = typeof host.registerCommand === 'function'
        ? host.registerCommand(payload)
        : null;
      const release = track(res);
      return { dispose: release };
    }

    function setToken(name, value) {
      if (disposed) return { dispose() {} };
      const res = typeof host.setToken === 'function'
        ? host.setToken(name, value, { pluginId })
        : null;
      const cleanup = toCleanupFn(res) || (typeof host.unsetToken === 'function'
        ? function () { host.unsetToken(name, { pluginId }); }
        : (typeof host.removeToken === 'function'
          ? function () { host.removeToken(name, { pluginId }); }
          : null));
      const release = track(cleanup);
      return { dispose: release };
    }

    function setChrome(keyOrPatch, value) {
      if (disposed) return { dispose() {} };
      const res = typeof host.setChrome === 'function'
        ? host.setChrome(keyOrPatch, value, { pluginId })
        : null;
      const cleanup = toCleanupFn(res) || (typeof host.resetChrome === 'function'
        ? function () { host.resetChrome(keyOrPatch, { pluginId }); }
        : null);
      const release = track(cleanup);
      return { dispose: release };
    }

    function toast(message, level) {
      if (disposed) return;
      if (typeof host.toast === 'function') {
        host.toast(message, level);
      }
    }

    const baseApi = {
      pluginId,
      signal: controller.signal,
      registerAction,
      mountPanel,
      registerSettings,
      on,
      registerCommand,
      setToken,
      setChrome,
      toast,
    };

    // Host-enforced permission set (allowlist-filtered, NO wildcards).
    const permList = filterAllowedPermissions(options && options.permissions);
    const permSet = new Set(permList);

    function hasPermission(req) {
      return typeof req === 'string' && permSet.has(req);
    }

    function requiredPermissionForPath(pathParts) {
      if (!pathParts || pathParts.length === 0) return null;
      const root = pathParts[0];
      const sub = pathParts[1] || '';
      if (root === 'exec') {
        if (sub === 'llm') return 'llm';
        if (sub === 'shell') return 'shell';
        if (sub === 'pty') return 'pty';
        if (sub === 'vision') return 'vision';
        if (sub === 'generateImage') return 'image';
        if (sub === 'render') return 'media';
      }
      if (root === 'flow' && sub === 'decide') return 'decision';
      if (
        root === 'knowledge' &&
        (sub === 'searchSemantic' ||
          sub === 'searchFulltext' ||
          sub === 'updateSemanticIndex' ||
          sub === 'semantic' ||
          sub === 'search' ||
          sub === 'semanticSearch')
      ) {
        return 'semantic';
      }
      if (root === 'input') {
        if (sub === 'voice') return 'voice';
        if (sub === 'meeting') return 'meeting';
        if (sub === 'captureScreen') return 'vision';
      }
      return null;
    }

    function assertPathAllowed(pathParts, callArgs) {
      const req = requiredPermissionForPath(pathParts);
      if (!req) return;
      if (req === 'shell') {
        const rawProg = callArgs && typeof callArgs[0] === 'string' ? callArgs[0].trim() : '';
        if (rawProg && hasPermission('shell:' + rawProg)) return;
        const hasPathSep = rawProg.includes('/') || rawProg.includes('\\');
        if (!hasPathSep && rawProg && hasPermission('shell:' + rawProg.toLowerCase())) return;
      } else if (req === 'media') {
        if (hasPermission('vision') || hasPermission('image')) return;
      } else if (req === 'meeting') {
        if (hasPermission('meeting') || hasPermission('voice')) return;
      } else if (hasPermission(req)) {
        return;
      }
      const err = new Error('Plugin "' + pluginId + '" lacks permission "' + req + '" for ' + pathParts.join('.'));
      err.code = 'PERMISSION_DENIED';
      throw err;
    }

    function invokeHostPath(pathParts, rawArgs) {
      if (disposed || controller.signal.aborted) {
        return Promise.reject(createAbortError('Plugin "' + pluginId + '" has been disposed'));
      }
      const parts = Array.isArray(pathParts) ? pathParts.map(String) : [];
      if (parts.length === 0) {
        const err = new Error('Empty RPC path');
        err.code = 'PERMISSION_DENIED';
        throw err;
      }
      for (let i = 0; i < parts.length; i += 1) {
        if (!parts[i] || parts[i].includes('.') || BLOCKED_PATH_SEGMENTS.has(parts[i])) {
          const err = new Error('Blocked host path segment "' + parts[i] + '"');
          err.code = 'PERMISSION_DENIED';
          throw err;
        }
      }
      const pathKey = parts.join('.');
      if (!ALLOWED_HOST_PATHS.has(pathKey)) {
        const err = new Error('Plugin "' + pluginId + '" is not permitted to call "' + pathKey + '"');
        err.code = 'PERMISSION_DENIED';
        throw err;
      }
      const callArgs = Array.isArray(rawArgs) ? rawArgs.slice() : [];
      assertPathAllowed(parts, callArgs);

      let parent = host;
      for (let i = 0; i < parts.length - 1; i += 1) {
        if (!parent || typeof parent !== 'object') {
          parent = null;
          break;
        }
        parent = parent[parts[i]];
      }
      const methodName = parts[parts.length - 1];
      const fn = parent && typeof parent === 'object' ? parent[methodName] : undefined;
      if (typeof fn !== 'function') {
        throw new TypeError('Host API method "' + pathKey + '" is not available');
      }

      if (pathKey === 'sys.storage.get' || pathKey === 'sys.storage.set') {
        const storageArgs = callArgs.slice(0, 2);
        while (storageArgs.length < 2) storageArgs.push(undefined);
        storageArgs[2] = { pluginId };
        return fn.apply(parent, storageArgs);
      }
      if (pathKey === 'sys.registerCommand' || pathKey === 'registerCommand') {
        if (callArgs[0] && typeof callArgs[0] === 'object') {
          callArgs[0] = Object.assign({}, callArgs[0], { pluginId });
          return fn.apply(parent, callArgs);
        }
        if (typeof callArgs[0] === 'string') {
          return fn.call(parent, { id: callArgs[0], pluginId, run: callArgs[1], handler: callArgs[1] });
        }
        return fn.apply(parent, callArgs);
      }
      if (pathKey === 'sys.runCommand') {
        const cmdId = callArgs[0];
        const cmdArgs = callArgs[1];
        const rawOpts = (callArgs[2] && typeof callArgs[2] === 'object') ? callArgs[2] : {};
        if (typeof parent.getCommandMeta === 'function') {
          const meta = parent.getCommandMeta(cmdId);
          if (meta && meta.exposeRpc !== true && meta.pluginId !== pluginId) {
            const err = new Error('RPC_FORBIDDEN: command "' + String(cmdId) + '" is not exposed over RPC');
            err.code = 'RPC_FORBIDDEN';
            throw err;
          }
        }
        const gatedOpts = Object.assign({}, rawOpts, { viaRpc: true, callerPluginId: pluginId });
        return fn.call(parent, cmdId, cmdArgs, gatedOpts);
      }
      if (pathKey === 'ui.registerSettings' || pathKey === 'registerSettings') {
        const schema = (typeof callArgs[0] === 'string' && callArgs.length >= 2)
          ? callArgs[1]
          : callArgs[0];
        const res = Array.isArray(schema)
          ? fn.call(parent, pluginId, schema)
          : (fn.length >= 2
              ? fn.call(parent, pluginId, schema !== undefined ? schema : {})
              : fn.call(parent, Object.assign({}, schema && typeof schema === 'object' ? schema : {}, { pluginId })));
        track(res);
        return res;
      }
      return fn.apply(parent, callArgs);
    }

    function connectPort(port, bridgeOpts) {
      const bOpts = bridgeOpts || {};
      const onActivityChange = typeof bOpts.onActivityChange === 'function' ? bOpts.onActivityChange : null;
      const bridgeCallbackTimeoutMs = resolveTimeoutMs(bOpts.callbackTimeoutMs, scopeCallbackTimeoutMs);
      const handles = new Map();
      const pendingCallbacks = new Map();
      let cbSeq = 0;
      let portClosed = false;

      function notifyActivity() {
        if (onActivityChange) {
          try { onActivityChange(pendingCallbacks.size > 0); } catch (_) {}
        }
      }

      function sendToWorker(msg) {
        if (portClosed || disposed) return;
        try {
          port.postMessage(msg);
        } catch (_) {}
      }

      function invokeWorkerCallback(callbackId, args, ctx, callOpts) {
        if (!callbackId || portClosed || disposed) return Promise.resolve(undefined);
        const opts = callOpts && typeof callOpts === 'object' ? callOpts : {};
        const signal = opts.signal || (ctx && ctx.signal && typeof ctx.signal.aborted === 'boolean' ? ctx.signal : null);
        if (signal && signal.aborted) {
          return Promise.reject(createAbortError('Plugin "' + pluginId + '" callback aborted'));
        }
        const timeoutMs = resolveTimeoutMs(opts.timeoutMs, bridgeCallbackTimeoutMs);
        cbSeq += 1;
        const callId = 'wcb:' + cbSeq;
        return new Promise(function (resolve, reject) {
          let settled = false;
          let timer = null;
          let onAbort = null;

          function cleanup() {
            if (timer !== null) {
              clearTimeout(timer);
              timer = null;
            }
            if (signal && onAbort) {
              try { signal.removeEventListener('abort', onAbort); } catch (_) {}
              onAbort = null;
            }
          }

          function finish(ok, val) {
            if (settled) return;
            settled = true;
            pendingCallbacks.delete(callId);
            cleanup();
            notifyActivity();
            if (ok) {
              resolve(val);
            } else {
              reject(val);
            }
          }

          if (signal && typeof signal.addEventListener === 'function') {
            onAbort = function () {
              finish(false, createAbortError('Plugin "' + pluginId + '" callback aborted'));
            };
            signal.addEventListener('abort', onAbort, { once: true });
          }

          if (timeoutMs > 0) {
            timer = setTimeout(function () {
              finish(false, createTimeoutError('Plugin "' + pluginId + '" callback timed out after ' + timeoutMs + 'ms'));
            }, timeoutMs);
            if (timer && typeof timer.unref === 'function') {
              timer.unref();
            }
          }

          pendingCallbacks.set(callId, {
            resolve: function (v) { finish(true, v); },
            reject: function (e) { finish(false, e); },
          });
          notifyActivity();
          sendToWorker({
            type: 'invokeCallback',
            callId,
            callbackId,
            args: sanitizeForClone(args || [], 0),
            ctx: ctx ? sanitizeForClone(ctx, 0) : undefined,
          });
        });
      }

      listenPort(port, async function onWorkerMessage(msg) {
        if (!msg || typeof msg !== 'object' || disposed || portClosed) return;

        try {
          if (msg.type === 'callbackResult') {
            const pending = pendingCallbacks.get(msg.callId);
            if (!pending) return;
            if (msg.ok) {
              pending.resolve(msg.value);
            } else {
              pending.reject(deserializeError(msg.error, 'Plugin error'));
            }
            return;
          }

          if (msg.type === 'call') {
            try {
              const result = await invokeHostPath(msg.path, msg.args);
              sendToWorker({
                type: 'callResult',
                callId: msg.callId,
                ok: true,
                value: sanitizeForClone(result, 0),
              });
            } catch (err) {
              sendToWorker({
                type: 'callResult',
                callId: msg.callId,
                ok: false,
                error: serializeError(err),
              });
            }
            return;
          }

          if (msg.type === 'registerAction') {
            const spec = Object.assign({}, msg.spec || {}, {
              run: msg.callbackId
                ? function (ctx) {
                    return invokeWorkerCallback(
                      msg.callbackId,
                      [],
                      {
                        pluginId: ctx && ctx.pluginId ? ctx.pluginId : pluginId,
                        actionId: ctx && ctx.actionId ? ctx.actionId : (msg.spec && msg.spec.id),
                      },
                      { signal: ctx && ctx.signal ? ctx.signal : undefined }
                    );
                  }
                : undefined,
            });
            try {
              const handle = registerAction(spec);
              if (msg.handleId) handles.set(msg.handleId, handle);
            } catch (err) {
              recordError('action:' + String((spec && spec.id) || ''), err);
            }
            return;
          }

          if (msg.type === 'actionUpdate') {
            try {
              const handle = msg.handleId ? handles.get(msg.handleId) : null;
              if (handle && typeof handle.update === 'function') {
                handle.update(msg.patch);
              }
            } catch (err) {
              recordError('actionUpdate', err);
            }
            return;
          }

          if (msg.type === 'mountPanel') {
            try {
              const handle = mountPanel(msg.spec || {}, { invokeCallback: invokeWorkerCallback });
              if (msg.handleId) handles.set(msg.handleId, handle);
            } catch (err) {
              recordError('mountPanel', err);
            }
            return;
          }

          if (msg.type === 'panelUpdate') {
            try {
              const handle = msg.handleId ? handles.get(msg.handleId) : null;
              if (handle && typeof handle.update === 'function') {
                handle.update(msg.descriptor);
              }
            } catch (err) {
              recordError('panelUpdate', err);
            }
            return;
          }

          if (msg.type === 'registerSettings') {
            try {
              const handle = registerSettings(msg.spec);
              if (msg.handleId) handles.set(msg.handleId, handle);
            } catch (err) {
              recordError('registerSettings', err);
            }
            return;
          }

          if (msg.type === 'on') {
            try {
              const handle = on(msg.eventName, function () {
                if (!msg.callbackId || portClosed || disposed) return;
                const args = Array.prototype.slice.call(arguments);
                sendToWorker({
                  type: 'event',
                  callbackId: msg.callbackId,
                  args: sanitizeForClone(args, 0),
                });
              });
              if (msg.handleId) handles.set(msg.handleId, handle);
            } catch (err) {
              recordError('on:' + String(msg.eventName || ''), err);
            }
            return;
          }

          if (msg.type === 'registerCommand') {
            const spec = Object.assign({}, msg.spec || {}, {
              run: msg.callbackId
                ? function () {
                    const args = Array.prototype.slice.call(arguments);
                    return invokeWorkerCallback(msg.callbackId, args);
                  }
                : undefined,
            });
            try {
              const handle = registerCommand(spec);
              if (msg.handleId) handles.set(msg.handleId, handle);
            } catch (err) {
              recordError('command:' + String((spec && spec.id) || ''), err);
            }
            return;
          }

          if (msg.type === 'setToken') {
            try {
              const handle = setToken(msg.name, msg.value);
              if (msg.handleId) handles.set(msg.handleId, handle);
            } catch (err) {
              recordError('setToken', err);
            }
            return;
          }

          if (msg.type === 'setChrome') {
            try {
              const handle = setChrome(msg.keyOrPatch, msg.value);
              if (msg.handleId) handles.set(msg.handleId, handle);
            } catch (err) {
              recordError('setChrome', err);
            }
            return;
          }

          if (msg.type === 'toast') {
            try {
              toast(msg.message, msg.level);
            } catch (err) {
              recordError('toast', err);
            }
            return;
          }

          if (msg.type === 'disposeHandle') {
            const handle = msg.handleId ? handles.get(msg.handleId) : null;
            if (handle) {
              handles.delete(msg.handleId);
              if (typeof handle.dispose === 'function') {
                try { handle.dispose(); } catch (_) {}
              }
            }
          }
        } catch (err) {
          recordError('worker:' + String(msg.type || 'message'), err);
        }
      });

      function closeBridge() {
        if (portClosed) return;
        portClosed = true;
        try { port.postMessage({ type: 'dispose' }); } catch (_) {}
        const pendingList = Array.from(pendingCallbacks.values());
        pendingCallbacks.clear();
        for (let i = 0; i < pendingList.length; i += 1) {
          pendingList[i].reject(createAbortError('Plugin "' + pluginId + '" disposed'));
        }
        handles.clear();
        notifyActivity();
        try {
          if (typeof port.close === 'function') port.close();
        } catch (_) {}
      }

      track(closeBridge);
      return { close: closeBridge, invokeWorkerCallback };
    }

    function wrapHostNamespace(targetObj, pathParts) {
      const prefix = pathParts || [];
      return new Proxy(targetObj, {
        get(target, prop, receiver) {
          if (typeof prop === 'symbol') {
            return Reflect.get(target, prop, receiver);
          }
          if (BLOCKED_PATH_SEGMENTS.has(prop)) {
            return undefined;
          }
          const nextPath = prefix.concat([String(prop)]);
          const val = target[prop];
          if (typeof val === 'function') {
            return function () {
              return invokeHostPath(nextPath, Array.prototype.slice.call(arguments));
            };
          }
          if (val && typeof val === 'object') {
            return wrapHostNamespace(val, nextPath);
          }
          return val;
        },
      });
    }

    const scopedApi = new Proxy(baseApi, {
      get(target, prop, receiver) {
        if (Object.prototype.hasOwnProperty.call(target, prop)) {
          return Reflect.get(target, prop, receiver);
        }
        if (typeof prop === 'symbol') {
          return Reflect.get(target, prop, receiver);
        }
        if (BLOCKED_PATH_SEGMENTS.has(prop)) {
          return undefined;
        }
        if (UI_METHODS.has(prop)) {
          return target[prop];
        }
        const hostVal = host[prop];
        if (typeof hostVal === 'function') {
          return function () {
            return invokeHostPath([String(prop)], Array.prototype.slice.call(arguments));
          };
        }
        if (hostVal && typeof hostVal === 'object') {
          return wrapHostNamespace(hostVal, [String(prop)]);
        }
        return undefined;
      },
    });

    return {
      pluginId,
      signal: controller.signal,
      api: scopedApi,
      permissions: permList.slice(),
      invokeHostPath,
      connectPort,
      track,
      dispose,
      isDisposed() { return disposed; },
      getErrors() { return errors.slice(); },
      getResourceCount() { return cleanups.size; },
    };
  }

  function spawnPluginWorker(workerUrl) {
    if (typeof Worker === 'function') {
      const resolvedUrl = workerUrl || 'js/plugin_worker.js';
      const worker = new Worker(resolvedUrl);
      const channel = new MessageChannel();
      return {
        kind: 'web',
        worker,
        hostPort: channel.port1,
        workerPort: channel.port2,
        terminate() {
          try { worker.terminate(); } catch (_) {}
        },
        setIdle() {},
      };
    }
    if (typeof require === 'function') {
      const pathMod = require('path');
      const wt = require('worker_threads');
      const scriptPath = workerUrl || pathMod.resolve(__dirname, 'plugin_worker.js');
      const worker = new wt.Worker(scriptPath);
      const channel = new wt.MessageChannel();
      return {
        kind: 'node',
        worker,
        hostPort: channel.port1,
        workerPort: channel.port2,
        terminate() {
          try { worker.terminate(); } catch (_) {}
        },
        setIdle(idle) {
          try {
            if (idle) {
              if (typeof worker.unref === 'function') worker.unref();
              if (typeof channel.port1.unref === 'function') channel.port1.unref();
            } else {
              if (typeof worker.ref === 'function') worker.ref();
              if (typeof channel.port1.ref === 'function') channel.port1.ref();
            }
          } catch (_) {}
        },
      };
    }
    throw new Error('Isolated Web Worker runtime is unavailable in this environment');
  }

  // 5. Lazy Loader & Lifecycle Manager
  function createPluginManager(options) {
    const opts = options || {};
    const customImporter = typeof opts.importer === 'function' ? opts.importer : null;
    const workerUrl = typeof opts.workerUrl === 'string' && opts.workerUrl.trim() ? opts.workerUrl.trim() : null;
    const callbackTimeoutMs = resolveTimeoutMs(opts.callbackTimeoutMs, DEFAULT_CALLBACK_TIMEOUT_MS);
    const initTimeoutMs = resolveTimeoutMs(opts.initTimeoutMs, DEFAULT_INIT_TIMEOUT_MS);
    const maxConcurrentLoads = (
      typeof opts.maxConcurrentLoads === 'number' &&
      Number.isFinite(opts.maxConcurrentLoads) &&
      opts.maxConcurrentLoads >= 1
    ) ? Math.floor(opts.maxConcurrentLoads) : DEFAULT_MAX_CONCURRENT_LOADS;
    const policyCheck = typeof opts.policyCheck === 'function'
      ? opts.policyCheck
      : function denyByDefault() { return false; };
    const breaker = opts.breaker || createCircuitBreaker();
    const hostApi = opts.hostApi || {};
    const now = typeof opts.now === 'function'
      ? opts.now
      : function defaultNow() {
          return (typeof performance !== 'undefined' && typeof performance.now === 'function')
            ? performance.now()
            : Date.now();
        };

    const records = new Map();
    const entriesById = new Map();
    const activeScopes = new Map();
    const loadGenerations = new Map();
    const inFlightLoads = new Map();
    const breakerTokens = new Map();

    function nextGeneration(id) {
      const next = (loadGenerations.get(id) || 0) + 1;
      loadGenerations.set(id, next);
      return next;
    }

    function isCurrentGeneration(id, token) {
      return loadGenerations.get(id) === token;
    }

    function releaseBreakerForToken(id, token) {
      if (breakerTokens.get(id) === token) {
        breakerTokens.delete(id);
        if (breaker && typeof breaker.markReady === 'function') {
          breaker.markReady(id);
        }
      }
    }

    function cancelInFlight(id) {
      const inflight = inFlightLoads.get(id);
      if (inflight) {
        inFlightLoads.delete(id);
        try { inflight.abort(); } catch (_) {}
      }
    }

    function disposePluginResources(id) {
      cancelInFlight(id);
      const scope = activeScopes.get(id);
      if (scope) {
        activeScopes.delete(id);
        try { scope.dispose(); } catch (_) {}
      }
    }

    function ensureRecord(entry) {
      const id = String(entry.id);
      const existing = records.get(id);
      const rec = existing || {
        id,
        name: entry.name || id,
        status: 'pending',
        loadMs: 0,
        lastError: null,
        lastErrorCode: null,
        lastErrorMeta: null,
        devMode: Boolean(entry.devMode),
        sha256: entry.sha256 ? String(entry.sha256) : null,
        requestedPermissions: filterAllowedPermissions(entry.requestedPermissions),
        grantedPermissions: filterAllowedPermissions(entry.grantedPermissions),
        policyRuleId: null,
        policyReason: null,
      };
      if (entry.name) rec.name = entry.name;
      if (Object.prototype.hasOwnProperty.call(entry, 'devMode')) {
        rec.devMode = Boolean(entry.devMode);
      }
      if (entry.sha256) rec.sha256 = String(entry.sha256);
      if (Array.isArray(entry.requestedPermissions)) {
        rec.requestedPermissions = filterAllowedPermissions(entry.requestedPermissions);
      }
      records.set(id, rec);
      entriesById.set(id, Object.assign({}, entriesById.get(id) || {}, entry, { id }));
      return rec;
    }

    async function loadOne(entry, overrideUrl) {
      const rec = ensureRecord(entry);
      const id = rec.id;

      if (entry.enabled === false) {
        nextGeneration(id);
        disposePluginResources(id);
        rec.status = 'disabled';
        rec.lastError = null;
        rec.lastErrorCode = null;
        rec.lastErrorMeta = null;
        return Object.assign({}, rec);
      }

      if (breaker && typeof breaker.isTripped === 'function' && breaker.isTripped(id)) {
        rec.status = 'isolated';
        rec.loadMs = 0;
        rec.lastError = 'Isolated by startup circuit breaker after previous crash';
        return Object.assign({}, rec);
      }

      const token = nextGeneration(id);
      cancelInFlight(id);

      let aborted = false;
      let scope = null;
      let onCancel = null;
      const inflightEntry = {
        token,
        get scope() { return scope; },
        abort() {
          if (aborted) return;
          aborted = true;
          if (onCancel) {
            const fn = onCancel;
            onCancel = null;
            try { fn(); } catch (_) {}
          }
          if (scope) {
            try { scope.dispose(); } catch (_) {}
          }
          releaseBreakerForToken(id, token);
        },
      };
      inFlightLoads.set(id, inflightEntry);

      function isSuperseded() {
        return aborted || !isCurrentGeneration(id, token) || Boolean(scope && scope.isDisposed());
      }

      function clearInFlight() {
        if (inFlightLoads.get(id) === inflightEntry) {
          inFlightLoads.delete(id);
        }
      }

      function awaitWithInitGuard(promise, onAbortOrTimeout) {
        return new Promise(function (resolve, reject) {
          let settled = false;
          let timer = null;

          function cleanup() {
            if (timer !== null) {
              clearTimeout(timer);
              timer = null;
            }
            if (onCancel === cancelHandler) {
              onCancel = null;
            }
          }

          function finish(ok, val) {
            if (settled) return;
            settled = true;
            cleanup();
            if (ok) {
              resolve(val);
            } else {
              reject(val);
            }
          }

          function cancelHandler() {
            if (typeof onAbortOrTimeout === 'function') {
              try { onAbortOrTimeout(); } catch (_) {}
            }
            finish(false, createAbortError('Plugin "' + id + '" load cancelled'));
          }

          if (isSuperseded()) {
            cancelHandler();
            return;
          }

          onCancel = cancelHandler;

          if (initTimeoutMs > 0) {
            timer = setTimeout(function () {
              if (typeof onAbortOrTimeout === 'function') {
                try { onAbortOrTimeout(); } catch (_) {}
              }
              finish(false, createInitTimeoutError(id, initTimeoutMs));
            }, initTimeoutMs);
            if (timer && typeof timer.unref === 'function') {
              timer.unref();
            }
          }

          Promise.resolve(promise).then(
            function (val) { finish(true, val); },
            function (err) { finish(false, err); }
          );
        });
      }

      try {
        let grantedPermissions = [];
        try {
          const decision = await policyCheck(entry);
          if (isSuperseded()) {
            return Object.assign({}, records.get(id) || rec);
          }
          const allowed = (typeof decision === 'object' && decision !== null)
            ? Boolean(decision.allowed)
            : Boolean(decision);
          if (!allowed) {
            const isPendingApproval = Boolean(
              decision && typeof decision === 'object' && decision.status === 'pending_approval'
            );
            rec.status = isPendingApproval ? 'pending_approval' : 'blocked';
            rec.loadMs = 0;
            if (decision && typeof decision === 'object' && decision.sha256) {
              rec.sha256 = String(decision.sha256);
            }
            if (decision && typeof decision === 'object' && Array.isArray(decision.requestedPermissions)) {
              rec.requestedPermissions = filterAllowedPermissions(decision.requestedPermissions);
            }
            rec.grantedPermissions = [];
            rec.policyRuleId = (decision && typeof decision === 'object' && typeof decision.ruleId === 'string' && decision.ruleId.trim())
              ? decision.ruleId.trim()
              : null;
            rec.policyReason = (decision && decision.reason)
              ? String(decision.reason)
              : (isPendingApproval ? 'Approval required' : 'Blocked by policy');
            rec.lastError = rec.policyReason;
            rec.lastErrorCode = null;
            rec.lastErrorMeta = null;
            return Object.assign({}, rec);
          }
          if (decision && typeof decision === 'object' && decision.sha256) {
            rec.sha256 = String(decision.sha256);
          }
          if (decision && typeof decision === 'object' && Array.isArray(decision.permissions)) {
            grantedPermissions = filterAllowedPermissions(decision.permissions);
          } else if (Array.isArray(entry.grantedPermissions)) {
            grantedPermissions = filterAllowedPermissions(entry.grantedPermissions);
          }
          rec.grantedPermissions = grantedPermissions.slice();
          rec.policyRuleId = (decision && typeof decision === 'object' && typeof decision.ruleId === 'string' && decision.ruleId.trim())
            ? decision.ruleId.trim()
            : null;
          rec.policyReason = null;
        } catch (err) {
          if (isSuperseded()) {
            return Object.assign({}, records.get(id) || rec);
          }
          rec.status = 'blocked';
          rec.loadMs = 0;
          rec.grantedPermissions = [];
          rec.policyRuleId = (err && typeof err === 'object' && typeof err.ruleId === 'string' && err.ruleId.trim())
            ? err.ruleId.trim()
            : 'plugin.policy.backend_unavailable';
          rec.policyReason = formatError(err);
          rec.lastError = rec.policyReason;
          rec.lastErrorCode = null;
          rec.lastErrorMeta = null;
          return Object.assign({}, rec);
        }

        if (isSuperseded()) {
          return Object.assign({}, records.get(id) || rec);
        }

        // Dispose any stale scope (and terminate any existing worker) before starting fresh.
        if (activeScopes.has(id)) {
          try { activeScopes.get(id).dispose(); } catch (_) {}
          activeScopes.delete(id);
        }

        const url = overrideUrl || entry.url || pluginModuleUrl(id, entry.rev !== undefined ? entry.rev : 1);
        const startedAt = now();
        if (breaker && typeof breaker.markStarting === 'function') {
          breaker.markStarting(id);
          breakerTokens.set(id, token);
        }

        rec.lastError = null;
        rec.lastErrorCode = null;
        rec.lastErrorMeta = null;
        try {
          scope = createPluginScope(id, hostApi, {
            permissions: grantedPermissions,
            callbackTimeoutMs,
            onError(err) {
              if (isCurrentGeneration(id, token) && records.get(id) === rec) {
                const errInfo = extractRuntimeErrorInfo(err, null);
                rec.lastError = formatError(err);
                rec.lastErrorCode = errInfo.code;
                rec.lastErrorMeta = errInfo.meta;
              }
            },
          });

          if (isSuperseded()) {
            scope.dispose();
            return Object.assign({}, records.get(id) || rec);
          }

          if (customImporter) {
            await awaitWithInitGuard((async function runCustomImporter() {
              const mod = await customImporter(url);
              if (isSuperseded()) return;
              const modName = (mod && mod.default && typeof mod.default.name === 'string' && mod.default.name.trim())
                ? mod.default.name.trim()
                : ((mod && typeof mod.name === 'string' && mod.name.trim()) ? mod.name.trim() : '');
              if (modName) rec.name = modName;
              const initFn = resolveInitFn(mod);
              if (!initFn) {
                throw createRuntimeError('PLUGIN_MISSING_INIT', 'Plugin module does not export an init(api) function');
              }
              const maybeDisposable = await initFn(scope.api);
              if (maybeDisposable) {
                scope.track(maybeDisposable);
              }
            })());
            if (isSuperseded()) {
              scope.dispose();
              return Object.assign({}, records.get(id) || rec);
            }
          } else {
            const spawned = spawnPluginWorker(workerUrl);
            scope.track(function terminateWorker() {
              spawned.terminate();
            });

            let initSettled = false;
            let initResolve = null;
            let initReject = null;
            const initPromise = new Promise(function (resolve, reject) {
              initResolve = resolve;
              initReject = reject;
            });

            let activeCallbacks = false;
            scope.connectPort(spawned.hostPort, {
              callbackTimeoutMs,
              onActivityChange(busy) {
                activeCallbacks = Boolean(busy);
                if (initSettled) {
                  spawned.setIdle(!activeCallbacks);
                }
              },
            });

            listenPort(spawned.hostPort, function onLoadLifecycle(msg) {
              if (initSettled || !msg || typeof msg !== 'object') return;
              if (msg.type === 'loaded') {
                initSettled = true;
                if (!isSuperseded() && typeof msg.name === 'string' && msg.name.trim()) {
                  rec.name = msg.name.trim();
                }
                initResolve();
              } else if (msg.type === 'loadError') {
                initSettled = true;
                initReject(deserializeError(msg.error, 'Plugin error'));
              }
            });

            function handlePostInitFailure(err) {
              if (!scope || scope.isDisposed() || !isCurrentGeneration(id, token)) return;
              scope.dispose();
              if (activeScopes.get(id) === scope) {
                activeScopes.delete(id);
              }
              if (records.get(id) !== rec) return;
              const errInfo = extractRuntimeErrorInfo(err, 'PLUGIN_WORKER_ERROR');
              rec.status = 'error';
              rec.lastError = formatError(err);
              rec.lastErrorCode = errInfo.code;
              rec.lastErrorMeta = errInfo.meta;
              if (typeof hostApi.toast === 'function') {
                const toastMeta = {
                  pluginId: id,
                  pluginName: rec.name || id,
                  errorCode: rec.lastErrorCode,
                  detail: rec.lastError,
                };
                if (rec.lastErrorMeta && rec.lastErrorMeta.exitCode !== undefined) {
                  toastMeta.exitCode = rec.lastErrorMeta.exitCode;
                }
                try { hostApi.toast('[' + id + '] ' + rec.lastError, 'error', toastMeta); } catch (_) {}
              }
            }

            const onWorkerError = function (ev) {
              const err = ev instanceof Error ? ev : new Error((ev && ev.message) || 'Plugin worker error');
              if (!err.code) err.code = 'PLUGIN_WORKER_ERROR';
              if (!initSettled) {
                initSettled = true;
                initReject(err);
              } else {
                handlePostInitFailure(err);
              }
            };

            if (typeof spawned.worker.on === 'function') {
              spawned.worker.on('error', onWorkerError);
              spawned.worker.on('exit', function (code) {
                if (!initSettled) {
                  initSettled = true;
                  initReject(createRuntimeError(
                    'PLUGIN_WORKER_EXITED_PREMATURELY',
                    'Plugin worker exited prematurely (code ' + code + ')',
                    { exitCode: code }
                  ));
                } else {
                  handlePostInitFailure(createRuntimeError(
                    'PLUGIN_WORKER_EXITED_UNEXPECTEDLY',
                    'Plugin worker exited unexpectedly (code ' + code + ')',
                    { exitCode: code }
                  ));
                }
              });
            } else if (typeof spawned.worker.addEventListener === 'function') {
              spawned.worker.addEventListener('error', onWorkerError);
            } else {
              spawned.worker.onerror = onWorkerError;
            }

            let resolvedModuleUrl = url;
            if (spawned.kind === 'web' && typeof location !== 'undefined' && location && location.href) {
              try {
                resolvedModuleUrl = new URL(url, location.href).href;
              } catch (_) {}
            }

            spawned.worker.postMessage(
              {
                type: 'init',
                pluginId: id,
                url: resolvedModuleUrl,
                capabilities: sanitizeForClone(hostApi.capabilities || {}, 0),
                locale: (hostApi.sys && hostApi.sys.locale) || 'ja',
                port: spawned.workerPort,
              },
              [spawned.workerPort]
            );

            await awaitWithInitGuard(initPromise, function markInitSettled() {
              initSettled = true;
            });
            if (isSuperseded()) {
              scope.dispose();
              return Object.assign({}, records.get(id) || rec);
            }
            spawned.setIdle(!activeCallbacks);
          }

          if (isSuperseded()) {
            scope.dispose();
            return Object.assign({}, records.get(id) || rec);
          }

          activeScopes.set(id, scope);
          rec.status = 'active';
          rec.loadMs = Math.max(0, Math.round((now() - startedAt) * 1000) / 1000);
        } catch (err) {
          const superseded = isSuperseded();
          if (scope) {
            try { scope.dispose(); } catch (_) {}
          }
          if (superseded) {
            return Object.assign({}, records.get(id) || rec);
          }
          const errInfo = extractRuntimeErrorInfo(err, 'PLUGIN_LOAD_ERROR');
          rec.status = 'error';
          rec.loadMs = Math.max(0, Math.round((now() - startedAt) * 1000) / 1000);
          rec.lastError = formatError(err);
          rec.lastErrorCode = errInfo.code;
          rec.lastErrorMeta = errInfo.meta;
          if (typeof hostApi.toast === 'function') {
            const toastMeta = {
              pluginId: id,
              pluginName: rec.name || id,
              errorCode: rec.lastErrorCode,
              detail: rec.lastError,
            };
            if (rec.lastErrorMeta && rec.lastErrorMeta.exitCode !== undefined) {
              toastMeta.exitCode = rec.lastErrorMeta.exitCode;
            }
            if (rec.lastErrorMeta && rec.lastErrorMeta.timeoutMs !== undefined) {
              toastMeta.timeoutMs = rec.lastErrorMeta.timeoutMs;
            }
            try { hostApi.toast('[' + id + '] ' + rec.lastError, 'error', toastMeta); } catch (_) {}
          }
        }
      } finally {
        clearInFlight();
        releaseBreakerForToken(id, token);
      }

      return Object.assign({}, rec);
    }

    async function loadAll(entries) {
      const list = (Array.isArray(entries) ? entries : []).filter(function (entry) {
        return Boolean(entry && entry.id);
      });
      if (list.length === 0) {
        return getStatus();
      }
      for (let i = 0; i < list.length; i += 1) {
        ensureRecord(list[i]);
      }
      const concurrency = Math.min(maxConcurrentLoads, list.length);
      let nextIndex = 0;
      async function workerLoop() {
        while (nextIndex < list.length) {
          const idx = nextIndex;
          nextIndex += 1;
          await loadOne(list[idx]);
        }
      }
      const workers = [];
      for (let i = 0; i < concurrency; i += 1) {
        workers.push(workerLoop());
      }
      await Promise.all(workers);
      return getStatus();
    }

    async function reload(pluginId, rev) {
      const id = String(pluginId);
      nextGeneration(id);
      disposePluginResources(id);
      const prevEntry = entriesById.get(id) || { id, name: id };
      const nextEntry = Object.assign({}, prevEntry, { rev });
      const url = pluginModuleUrl(id, rev);
      return loadOne(nextEntry, url);
    }

    function unload(pluginId) {
      const id = String(pluginId);
      nextGeneration(id);
      disposePluginResources(id);
      const rec = records.get(id);
      if (rec) {
        rec.status = 'unloaded';
      }
    }

    function remove(pluginId) {
      const id = String(pluginId);
      nextGeneration(id);
      disposePluginResources(id);
      records.delete(id);
      entriesById.delete(id);
    }

    function prune(validIds) {
      const keep = new Set(Array.isArray(validIds) ? validIds.map(String) : []);
      const allIds = new Set();
      for (const id of records.keys()) allIds.add(id);
      for (const id of inFlightLoads.keys()) allIds.add(id);
      for (const id of activeScopes.keys()) allIds.add(id);
      for (const id of allIds) {
        if (!keep.has(id)) {
          remove(id);
        }
      }
    }

    function disposeAll() {
      const allIds = new Set();
      for (const id of records.keys()) allIds.add(id);
      for (const id of inFlightLoads.keys()) allIds.add(id);
      for (const id of activeScopes.keys()) allIds.add(id);
      for (const id of allIds) {
        nextGeneration(id);
      }
      for (const id of Array.from(inFlightLoads.keys())) {
        cancelInFlight(id);
      }
      for (const scope of activeScopes.values()) {
        try { scope.dispose(); } catch (_) {}
      }
      activeScopes.clear();
      for (const rec of records.values()) {
        if (rec.status === 'active' || rec.status === 'pending') {
          rec.status = 'unloaded';
        }
      }
    }

    function resetBreaker(pluginId) {
      const id = String(pluginId);
      if (breaker && typeof breaker.reset === 'function') {
        breaker.reset(id);
      }
      const rec = records.get(id);
      if (rec && rec.status === 'isolated') {
        rec.status = 'pending';
        rec.lastError = null;
        rec.lastErrorCode = null;
        rec.lastErrorMeta = null;
      }
    }

    function setDevMode(pluginId, enabled) {
      const id = String(pluginId);
      const val = Boolean(enabled);
      const rec = records.get(id);
      if (rec) {
        rec.devMode = val;
      }
      const prevEntry = entriesById.get(id);
      if (prevEntry) {
        prevEntry.devMode = val;
      }
    }

    function getStatus() {
      const out = [];
      for (const rec of records.values()) {
        out.push({
          id: rec.id,
          name: rec.name,
          status: rec.status,
          loadMs: rec.loadMs,
          lastError: rec.lastError,
          lastErrorCode: rec.lastErrorCode || null,
          lastErrorMeta: rec.lastErrorMeta ? Object.assign({}, rec.lastErrorMeta) : null,
          devMode: rec.devMode,
          sha256: rec.sha256 || null,
          requestedPermissions: Array.isArray(rec.requestedPermissions) ? rec.requestedPermissions.slice() : [],
          grantedPermissions: Array.isArray(rec.grantedPermissions) ? rec.grantedPermissions.slice() : [],
          policyRuleId: rec.policyRuleId || null,
          policyReason: rec.policyReason || null,
        });
      }
      return out;
    }

    function getScope(pluginId) {
      return activeScopes.get(String(pluginId)) || null;
    }

    return {
      loadAll,
      reload,
      unload,
      remove,
      prune,
      disposeAll,
      resetBreaker,
      setDevMode,
      getStatus,
      getScope,
    };
  }

  const SykiPluginRuntime = {
    createCircuitBreaker,
    createPluginScope,
    createPluginManager,
    pluginModuleUrl,
    createAbortError,
    isAllowedPermission,
    filterAllowedPermissions,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = SykiPluginRuntime;
  }
  if (global) {
    global.SykiPluginRuntime = SykiPluginRuntime;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
