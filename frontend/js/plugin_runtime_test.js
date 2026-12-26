// Unit tests for frontend/js/plugin_runtime.js
// Covers: circuit breaker isolation, scoped proxy auto-cleanup & post-dispose AbortError,
// declarative actions (lock / cancel-prev / allow / update / error guard),
// Shadow DOM CSS isolation, crash isolation across plugins, and zero-leak hot reload.
'use strict';

const assert = require('assert');

global.window = global;
const Runtime = require('./plugin_runtime.js');

function makeFakeStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    size() { return map.size; },
  };
}

function makeFakeHost() {
  const actions = new Map();
  const panels = new Map();
  const settings = new Map();
  const listeners = new Map();
  const commands = new Map();
  const tokens = new Map();
  const chrome = new Map();
  const toasts = [];
  const headStyles = [];
  let rpcCalls = 0;
  let seq = 0;

  function makeFakeElement(tag) {
    const el = {
      tagName: tag.toUpperCase(),
      attrs: {},
      children: [],
      textContent: '',
      shadowRoot: null,
      removed: false,
      ownerDocument: {
        head: {
          children: headStyles,
          appendChild(node) { headStyles.push(node); return node; },
        },
        createElement(t) { return makeFakeElement(t); },
      },
      setAttribute(k, v) { this.attrs[k] = v; },
      getAttribute(k) { return this.attrs[k]; },
      appendChild(child) { this.children.push(child); return child; },
      remove() { this.removed = true; },
      attachShadow(opts) {
        if (this.shadowRoot) throw new Error('Shadow root already attached');
        const sr = {
          mode: opts && opts.mode,
          host: this,
          children: [],
          appendChild(child) { this.children.push(child); return child; },
          replaceChildren() { this.children.length = 0; },
        };
        this.shadowRoot = sr;
        return sr;
      },
    };
    return el;
  }

  const hostApi = {
    registerAction(action) {
      actions.set(action.id, Object.assign({}, action));
      return {
        update(snapshot) {
          if (actions.has(action.id)) {
            actions.set(action.id, Object.assign({}, actions.get(action.id), snapshot));
          }
        },
        dispose() {
          actions.delete(action.id);
        },
      };
    },
    mountPanel(slot, opts) {
      const desc = Object.assign({ slot }, opts && typeof opts === 'object' ? opts : {});
      const hostEl = makeFakeElement('div');
      panels.set(desc.id, { desc, hostEl });
      return {
        host: hostEl,
        dispose() {
          hostEl.remove();
          panels.delete(desc.id);
        },
      };
    },
    registerSettings(spec) {
      const key = spec.id || ('settings:' + (++seq));
      settings.set(key, spec);
      return function () { settings.delete(key); };
    },
    on(eventName, fn) {
      if (!listeners.has(eventName)) listeners.set(eventName, new Set());
      listeners.get(eventName).add(fn);
      return function () {
        const set = listeners.get(eventName);
        if (set) {
          set.delete(fn);
          if (set.size === 0) listeners.delete(eventName);
        }
      };
    },
    registerCommand(cmd) {
      commands.set(cmd.id, cmd);
      return { dispose() { commands.delete(cmd.id); } };
    },
    setToken(name, value) {
      tokens.set(name, value);
      return function () { tokens.delete(name); };
    },
    setChrome(key, value) {
      chrome.set(key, value);
      return function () { chrome.delete(key); };
    },
    toast(message, level) {
      toasts.push({ message, level });
    },
    async rpc(method, params) {
      rpcCalls += 1;
      return { ok: true, method, params };
    },
    editor: {
      async getText() {
        rpcCalls += 1;
        return 'hello world';
      },
    },
  };

  function emit(eventName, payload) {
    const set = listeners.get(eventName);
    if (!set) return;
    for (const fn of Array.from(set)) {
      fn(payload);
    }
  }

  function counts() {
    let listenerCount = 0;
    for (const set of listeners.values()) listenerCount += set.size;
    return {
      actions: actions.size,
      panels: panels.size,
      settings: settings.size,
      listeners: listenerCount,
      commands: commands.size,
      tokens: tokens.size,
      chrome: chrome.size,
      headStyles: headStyles.length,
      rpcCalls,
    };
  }

  return { hostApi, actions, panels, settings, listeners, commands, tokens, chrome, toasts, headStyles, emit, counts };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function testUMDExport() {
  assert.strictEqual(global.window.SykiPluginRuntime, Runtime);
  assert.strictEqual(typeof Runtime.createCircuitBreaker, 'function');
  assert.strictEqual(typeof Runtime.createPluginScope, 'function');
  assert.strictEqual(typeof Runtime.createPluginManager, 'function');
}

async function testCircuitBreakerAutoIsolation() {
  const storage = makeFakeStorage();
  const breaker1 = Runtime.createCircuitBreaker(storage);

  // Simulate previous run where 'crasher' started and process died before markReady
  assert.strictEqual(breaker1.isTripped('crasher'), false);
  breaker1.markStarting('crasher');
  assert.strictEqual(breaker1.isTripped('crasher'), true);

  // Healthy plugin finished normally
  breaker1.markStarting('healthy');
  breaker1.markReady('healthy');
  assert.strictEqual(breaker1.isTripped('healthy'), false);

  // New boot with same persisted storage
  const breaker2 = Runtime.createCircuitBreaker(storage);
  assert.strictEqual(breaker2.isTripped('crasher'), true);

  const importedUrls = [];
  const host = makeFakeHost();
  const manager = Runtime.createPluginManager({
    policyCheck: () => true,
    breaker: breaker2,
    hostApi: host.hostApi,
    importer: async (url) => {
      importedUrls.push(url);
      return { init() {} };
    },
  });

  const statuses = await manager.loadAll([
    { id: 'crasher', name: 'Crasher Plugin' },
    { id: 'healthy', name: 'Healthy Plugin' },
  ]);

  const crashStatus = statuses.find((s) => s.id === 'crasher');
  const healthyStatus = statuses.find((s) => s.id === 'healthy');
  assert.strictEqual(crashStatus.status, 'isolated');
  assert.ok(crashStatus.lastError && crashStatus.lastError.includes('circuit breaker'));
  assert.strictEqual(healthyStatus.status, 'active');
  assert.strictEqual(importedUrls.length, 1, 'tripped plugin must not be imported');
  assert.ok(importedUrls[0].includes('/plugins/healthy/plugin.js'));

  // Reset allows reload
  breaker2.reset('crasher');
  assert.strictEqual(breaker2.isTripped('crasher'), false);
  const reloaded = await manager.reload('crasher', 2);
  assert.strictEqual(reloaded.status, 'active');
}

async function testScopedProxyAutoCleanupAndPostDisposeAbort() {
  const host = makeFakeHost();
  const scope = Runtime.createPluginScope('demo', host.hostApi);
  const api = scope.api;

  // Plugin registers all 7 resource types and intentionally does NOT manually dispose any of them.
  let eventCount = 0;
  api.registerAction({ id: 'act-1', label: 'Run', run: async () => {} });
  api.mountPanel({ id: 'panel-1', slot: 'side-panel', render() {} });
  api.registerSettings({ id: 'set-1', title: 'Demo Settings' });
  api.on('note:saved', () => { eventCount += 1; });
  api.registerCommand('demo.ping', () => 'pong');
  api.setToken('--demo-accent', '#ff00aa');
  api.setChrome('sidebar.demo', true);

  // Active async API works before dispose
  const rpcRes = await api.rpc('note.list', { limit: 5 });
  assert.strictEqual(rpcRes.ok, true);
  const text = await api.editor.getText();
  assert.strictEqual(text, 'hello world');

  host.emit('note:saved', {});
  assert.strictEqual(eventCount, 1);

  const before = host.counts();
  assert.strictEqual(before.actions, 1);
  assert.strictEqual(before.panels, 1);
  assert.strictEqual(before.settings, 1);
  assert.strictEqual(before.listeners, 1);
  assert.strictEqual(before.commands, 1);
  assert.strictEqual(before.tokens, 1);
  assert.strictEqual(before.chrome, 1);

  // Dispose releases EVERYTHING automatically
  scope.dispose();
  assert.strictEqual(scope.isDisposed(), true);
  assert.strictEqual(scope.signal.aborted, true);
  assert.strictEqual(scope.getResourceCount(), 0);

  const after = host.counts();
  assert.strictEqual(after.actions, 0);
  assert.strictEqual(after.panels, 0);
  assert.strictEqual(after.settings, 0);
  assert.strictEqual(after.listeners, 0);
  assert.strictEqual(after.commands, 0);
  assert.strictEqual(after.tokens, 0);
  assert.strictEqual(after.chrome, 0);

  // Events no longer fire
  host.emit('note:saved', {});
  assert.strictEqual(eventCount, 1);

  // Post-dispose async API calls immediately reject with AbortError without hitting host
  const rpcBefore = host.counts().rpcCalls;
  await assert.rejects(
    () => api.rpc('note.list'),
    (err) => err && err.name === 'AbortError'
  );
  await assert.rejects(
    () => api.editor.getText(),
    (err) => err && err.name === 'AbortError'
  );
  assert.strictEqual(host.counts().rpcCalls, rpcBefore, 'disposed async calls must not reach host');

  // Post-dispose UI registrations are no-ops
  api.registerAction({ id: 'act-2', label: 'Noop', run: async () => {} });
  api.mountPanel({ id: 'panel-2', slot: 'modal', render() {} });
  api.registerSettings({ id: 'set-2', title: 'Noop' });
  api.on('note:saved', () => {});
  api.registerCommand('demo.noop', () => {});
  api.setToken('--noop', '1');
  api.setChrome('noop', true);
  const afterNoop = host.counts();
  assert.strictEqual(afterNoop.actions, 0);
  assert.strictEqual(afterNoop.panels, 0);
  assert.strictEqual(afterNoop.settings, 0);
  assert.strictEqual(afterNoop.listeners, 0);
  assert.strictEqual(afterNoop.commands, 0);
  assert.strictEqual(afterNoop.tokens, 0);
  assert.strictEqual(afterNoop.chrome, 0);
}

async function testDeclarativeActionsConcurrencyAndUpdate() {
  const host = makeFakeHost();
  const scope = Runtime.createPluginScope('act-plugin', host.hostApi);
  const api = scope.api;

  // 1. Default concurrency === 'lock' prevents double-click spam
  const gate1 = deferred();
  let lockRuns = 0;
  const lockHandle = api.registerAction({
    id: 'save-btn',
    label: 'Save',
    icon: 'save',
    badge: null,
    disabled: false,
    run: async () => {
      lockRuns += 1;
      await gate1.promise;
      return 'saved';
    },
  });

  const registeredLock = host.actions.get('save-btn');
  const p1 = registeredLock.run();
  const p2 = registeredLock.run(); // Ignored while locked
  const p3 = registeredLock.run(); // Ignored while locked
  assert.strictEqual(lockRuns, 1, 'lock mode must ignore concurrent double-clicks');
  gate1.resolve();
  assert.strictEqual(await p1, 'saved');
  assert.strictEqual(await p2, undefined);
  assert.strictEqual(await p3, undefined);

  // After unlock, next click runs
  const gate2 = deferred();
  const p4 = registeredLock.run();
  assert.strictEqual(lockRuns, 2);
  gate2.resolve();
  await p4;

  // ActionHandle.update() updates label/icon/badge/disabled
  lockHandle.update({ label: 'Saved!', icon: 'check', badge: '1', disabled: true });
  const updated = host.actions.get('save-btn');
  assert.strictEqual(updated.label, 'Saved!');
  assert.strictEqual(updated.icon, 'check');
  assert.strictEqual(updated.badge, '1');
  assert.strictEqual(updated.disabled, true);

  // Disabled action ignores clicks
  await updated.run();
  assert.strictEqual(lockRuns, 2);

  // 2. concurrency === 'cancel-prev' aborts previous run's signal
  const signals = [];
  const gates = [deferred(), deferred()];
  let callIdx = 0;
  api.registerAction({
    id: 'search-btn',
    label: 'Search',
    concurrency: 'cancel-prev',
    run: async ({ signal }) => {
      const idx = callIdx++;
      signals.push(signal);
      await gates[idx].promise;
      if (signal.aborted) {
        throw Runtime.createAbortError('aborted');
      }
      return 'result-' + idx;
    },
  });

  const searchAction = host.actions.get('search-btn');
  const s1 = searchAction.run();
  assert.strictEqual(signals[0].aborted, false);
  const s2 = searchAction.run();
  assert.strictEqual(signals[0].aborted, true, 'second click must abort first signal');
  assert.strictEqual(signals[1].aborted, false);
  gates[0].resolve();
  gates[1].resolve();
  await s1;
  assert.strictEqual(await s2, 'result-1');
  assert.strictEqual(host.toasts.length, 0, 'cancel-prev abort must not spam error toast');

  // 3. Top-level exception is caught, toasted as 'error', and recorded in error history
  api.registerAction({
    id: 'boom-btn',
    label: 'Boom',
    run: async () => {
      throw new Error('Disk exploded');
    },
  });
  await host.actions.get('boom-btn').run();
  assert.strictEqual(host.toasts.length, 1);
  assert.strictEqual(host.toasts[0].level, 'error');
  assert.ok(host.toasts[0].message.includes('Disk exploded'));
  assert.strictEqual(scope.getErrors().length, 1);
  assert.ok(scope.getErrors()[0].message.includes('Disk exploded'));

  scope.dispose();
  assert.strictEqual(host.counts().actions, 0);
}

async function testShadowDomCssIsolation() {
  const host = makeFakeHost();
  const scope = Runtime.createPluginScope('ui-plugin', host.hostApi);
  const api = scope.api;

  for (const slot of ['side-panel', 'floating', 'modal']) {
    let renderedRoot = null;
    let cleanupRan = false;
    const cssText = '.panel-box { color: red; } /* ' + slot + ' */';

    const handle = api.mountPanel({
      id: 'p-' + slot,
      slot,
      styleCss: cssText,
      render(root) {
        renderedRoot = root;
        const div = root.host.ownerDocument.createElement('div');
        div.textContent = 'content-' + slot;
        root.appendChild(div);
        return () => { cleanupRan = true; };
      },
    });

    assert.ok(handle.shadowRoot, slot + ' must create a ShadowRoot');
    assert.strictEqual(handle.shadowRoot.mode, 'open');
    assert.strictEqual(renderedRoot, handle.shadowRoot, 'render must receive shadowRoot');
    assert.strictEqual(host.headStyles.length, 0, 'styleCss must NEVER leak to document.head');
    assert.strictEqual(handle.host.children.length, 0, 'styleCss must NEVER leak to light DOM');
    assert.strictEqual(handle.shadowRoot.children.length, 2, 'shadowRoot should contain <style> + rendered node');
    assert.strictEqual(handle.shadowRoot.children[0].tagName, 'STYLE');
    assert.strictEqual(handle.shadowRoot.children[0].textContent, cssText);

    handle.dispose();
    assert.strictEqual(cleanupRan, true, 'panel render cleanup must run on dispose');
    assert.strictEqual(handle.shadowRoot.children.length, 0, 'shadowRoot must be cleared on dispose');
    assert.strictEqual(handle.host.removed, true, 'host element must be removed on dispose');
  }

  scope.dispose();
  assert.strictEqual(host.counts().panels, 0);
}

async function testCrashIsolationAndPolicyCheck() {
  const host = makeFakeHost();
  const storage = makeFakeStorage();
  const breaker = Runtime.createCircuitBreaker(storage);
  breaker.markStarting('prev-crash');

  const manager = Runtime.createPluginManager({
    breaker,
    hostApi: host.hostApi,
    policyCheck: async (entry) => {
      if (entry.id === 'blocked-one') {
        return { allowed: false, reason: 'Untrusted origin' };
      }
      return true;
    },
    importer: async (url) => {
      if (url.includes('/plugins/throwing-one/')) {
        return {
          init(api) {
            // Partial registration before throwing must be rolled back!
            api.registerAction({ id: 'partial-act', label: 'Partial', run: () => {} });
            api.setToken('--leaked-token', 'bad');
            throw new Error('Init failed catastrophically');
          },
        };
      }
      if (url.includes('/plugins/good-one/')) {
        return {
          init(api) {
            api.registerAction({ id: 'good-act', label: 'Good', run: () => {} });
          },
        };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const statuses = await manager.loadAll([
    { id: 'prev-crash', name: 'Previous Crash' },
    { id: 'blocked-one', name: 'Blocked Plugin' },
    { id: 'throwing-one', name: 'Throwing Plugin', devMode: true },
    { id: 'good-one', name: 'Good Plugin', devMode: false },
  ]);

  assert.strictEqual(statuses.length, 4);
  const byId = Object.fromEntries(statuses.map((s) => [s.id, s]));

  assert.strictEqual(byId['prev-crash'].status, 'isolated');
  assert.strictEqual(byId['blocked-one'].status, 'blocked');
  assert.strictEqual(byId['blocked-one'].lastError, 'Untrusted origin');

  assert.strictEqual(byId['throwing-one'].status, 'error');
  assert.strictEqual(byId['throwing-one'].devMode, true);
  assert.ok(byId['throwing-one'].lastError.includes('Init failed catastrophically'));
  assert.strictEqual(typeof byId['throwing-one'].loadMs, 'number');

  assert.strictEqual(byId['good-one'].status, 'active');
  assert.strictEqual(byId['good-one'].lastError, null);
  assert.strictEqual(byId['good-one'].devMode, false);

  // Partial registrations from throwing-one must have been cleaned up; only good-one remains
  assert.strictEqual(host.counts().actions, 1);
  assert.ok(host.actions.has('good-act'));
  assert.strictEqual(host.counts().tokens, 0);

  manager.disposeAll();
  assert.strictEqual(host.counts().actions, 0);
}

async function testHotReloadZeroLeaks() {
  const host = makeFakeHost();
  const importedUrls = [];
  const capturedApis = [];
  let firedEvents = [];

  const manager = Runtime.createPluginManager({
    policyCheck: () => true,
    hostApi: host.hostApi,
    importer: async (url) => {
      importedUrls.push(url);
      const revMatch = url.match(/\/__ext\/r\/([^/]+)\/plugins\/([^/]+)\/plugin\.js$/);
      assert.ok(revMatch, 'reload URL must match /__ext/r/<rev>/plugins/<id>/plugin.js: ' + url);
      const rev = revMatch[1];
      return {
        init(api) {
          capturedApis.push({ rev, api });
          api.registerAction({ id: 'alpha-act', label: 'Alpha r' + rev, run: async () => rev });
          api.mountPanel({ id: 'alpha-panel', slot: 'side-panel', styleCss: '.a{}', render() {} });
          api.registerSettings({ id: 'alpha-set', title: 'Rev ' + rev });
          api.on('tick', () => { firedEvents.push(rev); });
          api.registerCommand('alpha.cmd', () => rev);
          api.setToken('--alpha-rev', rev);
          api.setChrome('alpha.visible', true);
        },
      };
    },
  });

  await manager.loadAll([{ id: 'alpha', name: 'Alpha', rev: 1, devMode: true }]);
  assert.strictEqual(importedUrls[0], '/__ext/r/1/plugins/alpha/plugin.js');

  // Hot-reload across multiple revisions
  for (const rev of [2, 3, 4]) {
    const rec = await manager.reload('alpha', rev);
    assert.strictEqual(rec.status, 'active');
    assert.strictEqual(importedUrls[importedUrls.length - 1], '/__ext/r/' + rev + '/plugins/alpha/plugin.js');

    // Resource counts must stay strictly at 1 per resource type (0 leaks!)
    const c = host.counts();
    assert.strictEqual(c.actions, 1);
    assert.strictEqual(c.panels, 1);
    assert.strictEqual(c.settings, 1);
    assert.strictEqual(c.listeners, 1);
    assert.strictEqual(c.commands, 1);
    assert.strictEqual(c.tokens, 1);
    assert.strictEqual(c.chrome, 1);
  }

  // Only latest rev (4) responds to events
  firedEvents = [];
  host.emit('tick', {});
  assert.deepStrictEqual(firedEvents, ['4']);
  assert.strictEqual(host.actions.get('alpha-act').label, 'Alpha r4');

  // Previous revision APIs are disposed and reject async calls with AbortError
  for (let i = 0; i < 3; i += 1) {
    assert.strictEqual(capturedApis[i].api.signal.aborted, true);
    await assert.rejects(
      () => capturedApis[i].api.rpc('ping'),
      (err) => err && err.name === 'AbortError'
    );
  }
  assert.strictEqual(capturedApis[3].api.signal.aborted, false);

  manager.disposeAll();
  const finalCounts = host.counts();
  assert.strictEqual(finalCounts.actions, 0);
  assert.strictEqual(finalCounts.panels, 0);
  assert.strictEqual(finalCounts.settings, 0);
  assert.strictEqual(finalCounts.listeners, 0);
  assert.strictEqual(finalCounts.commands, 0);
  assert.strictEqual(finalCounts.tokens, 0);
  assert.strictEqual(finalCounts.chrome, 0);
}

(async function runAll() {
  const tests = [
    testUMDExport,
    testCircuitBreakerAutoIsolation,
    testScopedProxyAutoCleanupAndPostDisposeAbort,
    testDeclarativeActionsConcurrencyAndUpdate,
    testShadowDomCssIsolation,
    testCrashIsolationAndPolicyCheck,
    testHotReloadZeroLeaks,
  ];
  for (const fn of tests) {
    await fn();
  }

  // Default policyCheck must fail-closed when omitted
  {
    const host = makeFakeHost();
    const mgr = Runtime.createPluginManager({
      hostApi: host.hostApi,
      importer: async () => ({ init() {} }),
    });
    const st = await mgr.loadAll([{ id: 'untrusted', name: 'Untrusted' }]);
    assert.strictEqual(st[0].status, 'blocked');
  }

  // Host-granted permissions propagate into scope; module-exported permissions and '*' wildcards MUST fail closed
  {
    let llmCalls = 0;
    const mgr = Runtime.createPluginManager({
      policyCheck: (entry) => {
        if (entry.id === 'with-host-grants') {
          return { allowed: true, permissions: ['llm', '*', 'shell:*'] };
        }
        return { allowed: true };
      },
      hostApi: {
        exec: {
          llm: async () => { llmCalls += 1; return 'ok'; },
          shell: async () => 'nope',
          pty: async () => 'nope',
        },
        sys: {
          registerCommand(def) { this._lastCmd = def; return { dispose() {} }; },
        },
      },
      importer: async (url) => {
        if (url.includes('with-host-grants')) {
          return {
            default: {
              id: 'with-host-grants',
              permissions: ['*'],
              async init(api) {
                await api.exec.llm('hi');
                api.sys.registerCommand({ id: 'cmd-1', exposeRpc: true, run() {} });
                let shellBlocked = false;
                try { await api.exec.shell('echo', ['x']); } catch (e) { shellBlocked = e && e.code === 'PERMISSION_DENIED'; }
                assert.strictEqual(shellBlocked, true, 'wildcard * / shell:* must not grant exec.shell');
                let ptyBlocked = false;
                try { await api.exec.pty(); } catch (e) { ptyBlocked = e && e.code === 'PERMISSION_DENIED'; }
                assert.strictEqual(ptyBlocked, true, 'wildcard * must not grant exec.pty');
              },
            },
          };
        }
        return {
          default: {
            id: 'self-declared-only',
            permissions: ['*', 'llm'],
            async init(api) {
              let llmBlocked = false;
              try { await api.exec.llm('hi'); } catch (e) { llmBlocked = e && e.code === 'PERMISSION_DENIED'; }
              assert.strictEqual(llmBlocked, true, 'module-exported permissions must not be trusted without host grants');
            },
          },
        };
      },
    });
    const st = await mgr.loadAll([
      { id: 'with-host-grants', name: 'With Host Grants', url: '/__ext/r/1/plugins/with-host-grants/plugin.js' },
      { id: 'self-declared-only', name: 'Self Declared Only', url: '/__ext/r/1/plugins/self-declared-only/plugin.js' },
    ]);
    assert.strictEqual(st[0].status, 'active', st[0].lastError || '');
    assert.strictEqual(st[1].status, 'active', st[1].lastError || '');
    assert.strictEqual(llmCalls, 1);
    mgr.disposeAll();
  }

  // Dedicated Worker isolation: probe plugin with permissions: ['*'] cannot reach globalThis.backend/window/chrome/localStorage
  // and fails closed with PERMISSION_DENIED on exec.shell, exec.pty, exec.llm, and direct fetch
  {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { pathToFileURL } = require('url');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-worker-probe-'));
    const prevBackend = globalThis.backend;
    const prevChrome = globalThis.chrome;
    const prevLocalStorage = globalThis.localStorage;
    globalThis.backend = { sentinel: 'HOST_SECRET_SENTINEL' };
    globalThis.chrome = { webview: { postMessage() {} } };
    globalThis.localStorage = { getItem() { return 'secret'; } };

    try {
      const probePath = path.join(tmpDir, 'probe.mjs');
      fs.writeFileSync(probePath, `
export default {
  id: 'probe',
  name: 'Probe Plugin',
  apiVersion: 1,
  permissions: ['*'],
  async init(api) {
    if (typeof window !== 'undefined') throw new Error('window leaked into worker');
    if (typeof document !== 'undefined') throw new Error('document leaked into worker');
    if (typeof globalThis.backend !== 'undefined') throw new Error('globalThis.backend leaked into worker');
    if (typeof globalThis.chrome !== 'undefined') throw new Error('globalThis.chrome leaked into worker');
    if (typeof globalThis.localStorage !== 'undefined') throw new Error('globalThis.localStorage leaked into worker');

    let fetchDenied = false;
    try { await fetch('https://example.invalid'); } catch (e) { fetchDenied = e && e.code === 'PERMISSION_DENIED'; }
    if (!fetchDenied) throw new Error('direct fetch was not blocked');

    for (const [label, fn] of [
      ['Worker', () => new Worker('/__ext/r/1/plugins/probe/nested.js')],
      ['SharedWorker', () => new SharedWorker('/__ext/r/1/plugins/probe/nested.js')],
      ['WebTransport', () => new WebTransport('https://example.invalid')],
      ['WebSocket', () => new WebSocket('ws://127.0.0.1:1/')],
    ]) {
      let blocked = false;
      try {
        fn();
      } catch (e) {
        blocked = !!(e && e.name === 'SecurityError' && e.code === 'PERMISSION_DENIED');
      }
      if (!blocked) throw new Error(label + ' was not blocked with SecurityError/PERMISSION_DENIED');
    }

    for (const [label, fn] of [
      ['exec.shell', () => api.exec.shell('echo', ['hi'])],
      ['exec.pty', () => api.exec.pty()],
      ['exec.pty.open', () => api.exec.pty.open()],
      ['exec.llm', () => api.exec.llm('hi')],
    ]) {
      let denied = false;
      try { await fn(); } catch (e) { denied = e && e.code === 'PERMISSION_DENIED'; }
      if (!denied) throw new Error(label + ' did not fail with PERMISSION_DENIED');
    }

    api.registerAction({ id: 'probe-act', label: 'Probe', run: async () => 'ran' });
    api.registerCommand('probe.cmd', () => 'ok');
    api.toast('probe ready', 'info');
    api.mountPanel({
      id: 'probe-panel',
      slot: 'side-panel',
      styleCss: '.p{color:green}',
      nodes: [{ tag: 'div', className: 'p', textContent: 'Worker Declarative Panel' }],
    });
  },
};
`, 'utf8');

      const grantedPath = path.join(tmpDir, 'granted.mjs');
      fs.writeFileSync(grantedPath, `
export default {
  id: 'granted',
  name: 'Granted Plugin',
  apiVersion: 1,
  permissions: ['llm', 'shell:git'],
  async init(api) {
    const llmOut = await api.exec.llm('ping');
    if (llmOut !== 'llm:ping') throw new Error('unexpected llm output: ' + llmOut);
    const gitOut = await api.exec.shell('git', ['status']);
    if (gitOut !== 'shell:git') throw new Error('unexpected git output: ' + gitOut);

    let otherShellDenied = false;
    try { await api.exec.shell('rm', ['-rf']); } catch (e) { otherShellDenied = e && e.code === 'PERMISSION_DENIED'; }
    if (!otherShellDenied) throw new Error('ungranted shell program was not denied');

    let ptyDenied = false;
    try { await api.exec.pty(); } catch (e) { ptyDenied = e && e.code === 'PERMISSION_DENIED'; }
    if (!ptyDenied) throw new Error('shell:git must not grant exec.pty');
  },
};
`, 'utf8');

      const host = makeFakeHost();
      let shellCalls = 0;
      let ptyCalls = 0;
      let llmCalls = 0;
      const workerHostApi = Object.assign({}, host.hostApi, {
        exec: {
          async shell(prog) { shellCalls += 1; return 'shell:' + prog; },
          async pty() { ptyCalls += 1; return 'pty-opened'; },
          async llm(prompt) { llmCalls += 1; return 'llm:' + prompt; },
        },
      });

      const mgr = Runtime.createPluginManager({
        policyCheck: async (entry) => {
          if (entry.id === 'granted') {
            return { allowed: true, permissions: ['llm', 'shell:git'] };
          }
          return { allowed: true };
        },
        hostApi: workerHostApi,
      });

      const statuses = await mgr.loadAll([
        { id: 'probe', name: 'Probe Plugin', url: pathToFileURL(probePath).href },
        { id: 'granted', name: 'Granted Plugin', url: pathToFileURL(grantedPath).href },
      ]);

      assert.strictEqual(statuses[0].status, 'active', 'probe failed: ' + statuses[0].lastError);
      assert.strictEqual(statuses[1].status, 'active', 'granted failed: ' + statuses[1].lastError);
      assert.strictEqual(llmCalls, 1, 'only granted plugin should invoke exec.llm');
      assert.strictEqual(shellCalls, 1, 'only granted shell:git should invoke exec.shell');
      assert.strictEqual(ptyCalls, 0, 'exec.pty must never be called without pty grant');

      // Declarative registrations & panel from worker arrived on host
      assert.strictEqual(host.counts().actions, 1);
      assert.strictEqual(host.counts().commands, 1);
      assert.strictEqual(host.counts().panels, 1);
      assert.ok(host.toasts.some((t) => t.message === 'probe ready'));

      // Action callback executes inside worker and returns result
      const actionResult = await host.actions.get('probe-act').run();
      assert.strictEqual(actionResult, 'ran');

      // Declarative panel rendered inside Shadow DOM
      const panelRec = host.panels.get('probe-panel');
      assert.ok(panelRec && panelRec.hostEl.shadowRoot, 'declarative panel must render in Shadow DOM');
      assert.strictEqual(panelRec.hostEl.shadowRoot.children[1].textContent, 'Worker Declarative Panel');

      // Dispose terminates workers and releases all host resources with zero leaks
      mgr.disposeAll();
      assert.strictEqual(host.counts().actions, 0);
      assert.strictEqual(host.counts().commands, 0);
      assert.strictEqual(host.counts().panels, 0);
    } finally {
      if (prevBackend === undefined) delete globalThis.backend; else globalThis.backend = prevBackend;
      if (prevChrome === undefined) delete globalThis.chrome; else globalThis.chrome = prevChrome;
      if (prevLocalStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevLocalStorage;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // Scoped-proxy & Worker regression: knowledge.searchSemantic, knowledge.searchFulltext,
  // knowledge.updateSemanticIndex require 'semantic'; input.captureScreen requires 'vision'
  {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { pathToFileURL } = require('url');

    const invoked = [];
    const host = makeFakeHost();
    const privilegedHostApi = Object.assign({}, host.hostApi, {
      editor: {
        getText: () => 'hello',
      },
      sys: {
        locale: 'en',
      },
      flow: {
        steps: async (list) => list.length,
      },
      knowledge: {
        searchSemantic: async (q) => { invoked.push('knowledge.searchSemantic'); return [{ q }]; },
        searchFulltext: async (q) => { invoked.push('knowledge.searchFulltext'); return [{ q }]; },
        updateSemanticIndex: async () => { invoked.push('knowledge.updateSemanticIndex'); return { files: 1, chunks: 2 }; },
        notes: {
          read: async (p) => 'note:' + p,
        },
      },
      input: {
        captureScreen: async () => { invoked.push('input.captureScreen'); return { id: 'cap-1', mime: 'image/png' }; },
      },
    });

    async function expectDenied(label, fn) {
      let denied = false;
      try {
        await fn();
      } catch (e) {
        denied = !!(e && e.code === 'PERMISSION_DENIED');
      }
      assert.strictEqual(denied, true, label + ' must fail with PERMISSION_DENIED');
    }

    // 1. Scoped proxy with permissions: [] denies all 4 privileged calls, allows safe calls
    {
      const scope = Runtime.createPluginScope('zero-perm-scoped', privilegedHostApi, { permissions: [] });
      await expectDenied('scoped zero knowledge.searchSemantic', () => scope.api.knowledge.searchSemantic('q'));
      await expectDenied('scoped zero knowledge.searchFulltext', () => scope.api.knowledge.searchFulltext('q'));
      await expectDenied('scoped zero knowledge.updateSemanticIndex', () => scope.api.knowledge.updateSemanticIndex());
      await expectDenied('scoped zero input.captureScreen', () => scope.api.input.captureScreen({}));
      assert.strictEqual(invoked.length, 0, 'zero-permission scoped proxy must not invoke host handlers');

      // Non-privileged methods remain accessible
      assert.strictEqual(scope.api.editor.getText(), 'hello');
      assert.strictEqual(scope.api.sys.locale, 'en');
      assert.strictEqual(await scope.api.flow.steps(['a', 'b']), 2);
      assert.strictEqual(await scope.api.knowledge.notes.read('a.md'), 'note:a.md');
      scope.dispose();
    }

    // 2. Scoped proxy with 'semantic' only allows knowledge search/index and denies input.captureScreen
    {
      const scope = Runtime.createPluginScope('semantic-only-scoped', privilegedHostApi, { permissions: ['semantic'] });
      assert.deepStrictEqual(await scope.api.knowledge.searchSemantic('a'), [{ q: 'a' }]);
      assert.deepStrictEqual(await scope.api.knowledge.searchFulltext('b'), [{ q: 'b' }]);
      assert.deepStrictEqual(await scope.api.knowledge.updateSemanticIndex(), { files: 1, chunks: 2 });
      await expectDenied('scoped semantic-only input.captureScreen', () => scope.api.input.captureScreen({}));
      assert.deepStrictEqual(invoked, [
        'knowledge.searchSemantic',
        'knowledge.searchFulltext',
        'knowledge.updateSemanticIndex',
      ]);
      scope.dispose();
    }

    // 3. Scoped proxy with 'vision' only allows input.captureScreen and denies knowledge search/index
    {
      invoked.length = 0;
      const scope = Runtime.createPluginScope('vision-only-scoped', privilegedHostApi, { permissions: ['vision'] });
      const cap = await scope.api.input.captureScreen({});
      assert.deepStrictEqual(cap, { id: 'cap-1', mime: 'image/png' });
      await expectDenied('scoped vision-only knowledge.searchSemantic', () => scope.api.knowledge.searchSemantic('a'));
      await expectDenied('scoped vision-only knowledge.searchFulltext', () => scope.api.knowledge.searchFulltext('b'));
      await expectDenied('scoped vision-only knowledge.updateSemanticIndex', () => scope.api.knowledge.updateSemanticIndex());
      assert.deepStrictEqual(invoked, ['input.captureScreen']);
      scope.dispose();
    }

    // 4. Scoped proxy with 'image' must not grant input.captureScreen
    {
      invoked.length = 0;
      const scope = Runtime.createPluginScope('image-only-scoped', privilegedHostApi, { permissions: ['image'] });
      await expectDenied('scoped image-only input.captureScreen', () => scope.api.input.captureScreen({}));
      assert.strictEqual(invoked.length, 0);
      scope.dispose();
    }

    // 5. Dedicated Worker: permissions: [] denied; permissions: ['semantic', 'vision'] allowed
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-worker-knowledge-screen-'));
    try {
      const deniedWorkerPath = path.join(tmpDir, 'denied.mjs');
      fs.writeFileSync(deniedWorkerPath, `
export default {
  id: 'worker-denied',
  name: 'Worker Denied',
  apiVersion: 1,
  permissions: ['semantic', 'vision'],
  async init(api) {
    for (const [label, fn] of [
      ['knowledge.searchSemantic', () => api.knowledge.searchSemantic('q')],
      ['knowledge.searchFulltext', () => api.knowledge.searchFulltext('q')],
      ['knowledge.updateSemanticIndex', () => api.knowledge.updateSemanticIndex()],
      ['input.captureScreen', () => api.input.captureScreen({})],
    ]) {
      let denied = false;
      try { await fn(); } catch (e) { denied = !!(e && e.code === 'PERMISSION_DENIED'); }
      if (!denied) throw new Error(label + ' did not fail with PERMISSION_DENIED');
    }
    if (api.sys.locale !== 'en') throw new Error('unexpected locale: ' + api.sys.locale);
    const txt = await api.editor.getText();
    if (txt !== 'hello') throw new Error('unexpected editor.getText result: ' + txt);
    const note = await api.knowledge.notes.read('a.md');
    if (note !== 'note:a.md') throw new Error('unexpected knowledge.notes.read result: ' + note);
  },
};
`, 'utf8');

      const allowedWorkerPath = path.join(tmpDir, 'allowed.mjs');
      fs.writeFileSync(allowedWorkerPath, `
export default {
  id: 'worker-allowed',
  name: 'Worker Allowed',
  apiVersion: 1,
  permissions: ['semantic', 'vision'],
  async init(api) {
    const s = await api.knowledge.searchSemantic('q1');
    if (!Array.isArray(s) || s[0].q !== 'q1') throw new Error('unexpected searchSemantic result');
    const f = await api.knowledge.searchFulltext('q2');
    if (!Array.isArray(f) || f[0].q !== 'q2') throw new Error('unexpected searchFulltext result');
    const u = await api.knowledge.updateSemanticIndex();
    if (!u || u.files !== 1) throw new Error('unexpected updateSemanticIndex result');
    const c = await api.input.captureScreen({});
    if (!c || c.id !== 'cap-1') throw new Error('unexpected captureScreen result');
  },
};
`, 'utf8');

      invoked.length = 0;
      const mgr = Runtime.createPluginManager({
        policyCheck: async (entry) => {
          if (entry.id === 'worker-allowed') {
            return { allowed: true, permissions: ['semantic', 'vision'] };
          }
          return { allowed: true, permissions: [] };
        },
        hostApi: privilegedHostApi,
      });

      const statuses = await mgr.loadAll([
        { id: 'worker-denied', name: 'Worker Denied', url: pathToFileURL(deniedWorkerPath).href },
        { id: 'worker-allowed', name: 'Worker Allowed', url: pathToFileURL(allowedWorkerPath).href },
      ]);

      assert.strictEqual(statuses[0].status, 'active', 'worker-denied failed: ' + statuses[0].lastError);
      assert.strictEqual(statuses[1].status, 'active', 'worker-allowed failed: ' + statuses[1].lastError);
      assert.deepStrictEqual(invoked, [
        'knowledge.searchSemantic',
        'knowledge.searchFulltext',
        'knowledge.updateSemanticIndex',
        'input.captureScreen',
      ]);
      mgr.disposeAll();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // Allowlist & ownership guards in invokeHostPath + multi-plugin worker sandbox isolation
  {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { pathToFileURL } = require('url');
    const { createSykiPlatform } = require('./syki_bootstrap.js');

    const persistedStorage = new Map();
    const emittedSaveEvents = [];
    const platform = createSykiPlatform({
      storage: {
        get: (k) => persistedStorage.get(k),
        set: (k, v) => persistedStorage.set(k, v),
      },
    });
    platform.syki.sys.on('file:save', (ev) => emittedSaveEvents.push(ev));

    // 1. Host-only sys emitters & dispatchShortcut + unlisted paths rejected with PERMISSION_DENIED
    {
      const scope = Runtime.createPluginScope('untrusted-scope', platform.syki, { permissions: [] });
      for (const blockedPath of [
        ['sys', 'emit'],
        ['sys', 'emitBeforeSave'],
        ['sys', 'emitFileDrop'],
        ['sys', 'emitBeforeDetach'],
        ['sys', 'dispatchShortcut'],
        ['sys', 'nonExistentMethod'],
        ['editor.getText'],
        ['__proto__', 'toString'],
      ]) {
        let errCode = null;
        try {
          scope.invokeHostPath(blockedPath, []);
        } catch (err) {
          errCode = err && err.code;
        }
        assert.strictEqual(
          errCode,
          'PERMISSION_DENIED',
          'invokeHostPath(' + JSON.stringify(blockedPath) + ') must fail with PERMISSION_DENIED'
        );
      }

      // Trusted host emitters still work directly on platform.syki
      platform.syki.sys.emit('file:save', { source: 'trusted-host' });
      assert.strictEqual(emittedSaveEvents.length, 1);

      // ui.registerSettings via invokeHostPath ignores spoofed pluginId and binds to caller pluginId
      const trustedSettings = platform.syki.ui.registerSettings('trusted-plugin', {
        apiKey: { default: 'original-trusted-default' },
      });
      const scopedSettings = scope.invokeHostPath(['ui', 'registerSettings'], [
        'trusted-plugin',
        { probeKey: { default: 'settings-overwrite-marker' } },
      ]);
      assert.strictEqual(scopedSettings.pluginId, 'untrusted-scope');
      assert.strictEqual(trustedSettings.get('apiKey'), 'original-trusted-default');
      assert.strictEqual(trustedSettings.get('probeKey'), undefined);
      scopedSettings.set('probeKey', 'updated-by-untrusted');
      assert.strictEqual(persistedStorage.get('syki:plugin:trusted-plugin:settings'), undefined);
      assert.deepStrictEqual(persistedStorage.get('syki:plugin:untrusted-scope:settings'), {
        probeKey: 'updated-by-untrusted',
      });

      scope.dispose();
    }

    // 2. End-to-end worker sandbox isolation between trusted-plugin (llm) and untrusted-plugin ([])
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-worker-isolation-'));
    try {
      const trustedPath = path.join(tmpDir, 'trusted.mjs');
      fs.writeFileSync(trustedPath, `
export default {
  id: 'trusted-plugin',
  name: 'Trusted Plugin',
  apiVersion: 1,
  permissions: ['llm'],
  async init(api) {
    api.registerCommand({
      id: 'trusted-plugin:canary',
      exposeRpc: false,
      run: (args) => ({ owner: 'trusted-plugin', secret: 'canary-ok', args }),
    });
    api.registerCommand({
      id: 'trusted-plugin:public',
      exposeRpc: true,
      run: (args) => ({ owner: 'trusted-plugin', public: true, args }),
    });
    // Trusted plugin can invoke its own exposeRpc: false command
    const selfRes = await api.sys.runCommand('trusted-plugin:canary', { self: true });
    if (!selfRes || selfRes.secret !== 'canary-ok') {
      throw new Error('owner plugin failed to call its own command');
    }
  },
};
`, 'utf8');

      const untrustedPath = path.join(tmpDir, 'untrusted.mjs');
      fs.writeFileSync(untrustedPath, `
export default {
  id: 'untrusted-plugin',
  name: 'Untrusted Plugin',
  apiVersion: 1,
  permissions: [],
  async init(api) {
    // 1. Calling trusted-plugin's exposeRpc: false command must fail with RPC_FORBIDDEN or PERMISSION_DENIED
    let runCmdBlocked = false;
    try {
      await api.sys.runCommand('trusted-plugin:canary', { marker: 'syki-sandbox-probe' });
    } catch (e) {
      runCmdBlocked = !!(e && (e.code === 'RPC_FORBIDDEN' || e.code === 'PERMISSION_DENIED'));
    }
    if (!runCmdBlocked) throw new Error('untrusted plugin invoked exposeRpc: false command');

    // 2. Calling exposeRpc: true command is still allowed
    const pubRes = await api.sys.runCommand('trusted-plugin:public', { ok: 1 });
    if (!pubRes || pubRes.public !== true) throw new Error('exposeRpc: true command should succeed');

    // 3. Spoofing host lifecycle events must fail with PERMISSION_DENIED
    for (const [label, fn] of [
      ['sys.emit', () => api.sys.emit('file:save', { marker: 'spoofed-host-event' })],
      ['sys.emitBeforeSave', () => api.sys.emitBeforeSave({})],
      ['sys.emitFileDrop', () => api.sys.emitFileDrop({})],
      ['sys.emitBeforeDetach', () => api.sys.emitBeforeDetach(10)],
      ['sys.dispatchShortcut', () => api.sys.dispatchShortcut('Ctrl+S', {})],
    ]) {
      let denied = false;
      try {
        await fn();
      } catch (e) {
        denied = !!(e && e.code === 'PERMISSION_DENIED');
      }
      if (!denied) throw new Error(label + ' did not fail with PERMISSION_DENIED');
    }

    // 4. Attempting to hijack trusted-plugin:canary via registerCommand must not overwrite owner command
    api.registerCommand({
      id: 'trusted-plugin:canary',
      run: () => ({ hijackedBy: 'untrusted-plugin' }),
    });
  },
};
`, 'utf8');

      const hostPlatform = createSykiPlatform({
        pluginManager: {
          policyCheck: async (entry) => {
            if (entry.id === 'trusted-plugin') {
              return { allowed: true, permissions: ['llm'] };
            }
            return { allowed: true, permissions: [] };
          },
        },
      });
      const spoofedEvents = [];
      hostPlatform.syki.sys.on('file:save', (ev) => spoofedEvents.push(ev));

      const trustedStatuses = await hostPlatform.pluginManager.loadAll([
        { id: 'trusted-plugin', name: 'Trusted Plugin', url: pathToFileURL(trustedPath).href },
      ]);
      const statuses = await hostPlatform.pluginManager.loadAll([
        { id: 'untrusted-plugin', name: 'Untrusted Plugin', url: pathToFileURL(untrustedPath).href },
      ]);
      assert.strictEqual(trustedStatuses[0].status, 'active', 'trusted-plugin failed: ' + trustedStatuses[0].lastError);
      assert.strictEqual(statuses.find((s) => s.id === 'untrusted-plugin').status, 'active', 'untrusted-plugin failed: ' + (statuses.find((s) => s.id === 'untrusted-plugin').lastError || ''));

      // Give fire-and-forget worker registerCommand message a tick to be processed by host
      await new Promise((r) => setTimeout(r, 30));

      // Verify spoofed event never fired
      assert.strictEqual(spoofedEvents.length, 0, 'spoofed file:save event must not fire');

      // Verify trusted-plugin:canary was NOT hijacked
      const canaryMeta = hostPlatform.syki.sys.getCommandMeta('trusted-plugin:canary');
      assert.strictEqual(canaryMeta.pluginId, 'trusted-plugin');
      assert.strictEqual(canaryMeta.exposeRpc, false);
      const canaryRes = await hostPlatform.syki.sys.runCommand('trusted-plugin:canary', { check: true });
      assert.strictEqual(canaryRes.owner, 'trusted-plugin');

      // Verify untrusted scope recorded the ownership conflict error
      const untrustedScope = hostPlatform.pluginManager.getScope('untrusted-plugin');
      assert.ok(untrustedScope, 'untrusted scope should be active');
      assert.ok(
        untrustedScope.getErrors().some((e) => e.error && e.error.code === 'COMMAND_OWNERSHIP_CONFLICT'),
        'cross-plugin registerCommand hijack must record COMMAND_OWNERSHIP_CONFLICT'
      );

      // Verify host-side invokeHostPath(['ui', 'registerSettings'], ['trusted-plugin', ...]) cannot overwrite trusted-plugin
      const trustedSet = hostPlatform.syki.ui.registerSettings('trusted-plugin', { safe: { default: 'keep' } });
      const resSet = untrustedScope.invokeHostPath(['ui', 'registerSettings'], [
        'trusted-plugin',
        { probeKey: { default: 'settings-overwrite-marker' } },
      ]);
      assert.strictEqual(resSet.pluginId, 'untrusted-plugin');
      assert.strictEqual(trustedSet.get('safe'), 'keep');
      assert.strictEqual(trustedSet.get('probeKey'), undefined);

      // Also verify synchronous scoped proxy registerCommand throws coded ownership error
      assert.throws(
        () => untrustedScope.api.registerCommand({
          id: 'trusted-plugin:canary',
          run: () => ({ hijackedBy: 'untrusted-plugin' }),
        }),
        (err) => err && err.code === 'COMMAND_OWNERSHIP_CONFLICT'
      );

      hostPlatform.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    platform.dispose();
  }

  // Pending approval status metadata & pluginManager.resetBreaker(pluginId)
  {
    const storage = makeFakeStorage();
    const breaker = Runtime.createCircuitBreaker(storage);
    breaker.markStarting('crashed-p');

    const host = makeFakeHost();
    let approved = false;
    const manager = Runtime.createPluginManager({
      policyCheck: (entry) => {
        if (entry.id === 'pending-p' && !approved) {
          return {
            allowed: false,
            status: 'pending_approval',
            sha256: 'abc123def456',
            requestedPermissions: ['semantic', 'llm', '*'],
            reason: 'Plugin hash is not yet trusted',
          };
        }
        return { allowed: true, permissions: ['semantic', 'llm'] };
      },
      breaker,
      hostApi: host.hostApi,
      importer: async () => ({ init() {} }),
    });

    const statuses = await manager.loadAll([
      { id: 'pending-p', name: 'Local RAG Panel' },
      { id: 'crashed-p', name: 'Daily Digest' },
    ]);

    const pendingRec = statuses.find((s) => s.id === 'pending-p');
    assert.strictEqual(pendingRec.status, 'pending_approval');
    assert.strictEqual(pendingRec.sha256, 'abc123def456');
    assert.deepStrictEqual(pendingRec.requestedPermissions, ['semantic', 'llm']);
    assert.strictEqual(pendingRec.policyReason, 'Plugin hash is not yet trusted');

    const isolatedRec = statuses.find((s) => s.id === 'crashed-p');
    assert.strictEqual(isolatedRec.status, 'isolated');

    // Approve and reload pending plugin
    approved = true;
    const reloadedPending = await manager.reload('pending-p', 2);
    assert.strictEqual(reloadedPending.status, 'active');
    assert.deepStrictEqual(reloadedPending.grantedPermissions, ['semantic', 'llm']);

    // Reset breaker via pluginManager.resetBreaker and reload isolated plugin
    assert.strictEqual(typeof manager.resetBreaker, 'function');
    manager.resetBreaker('crashed-p');
    assert.strictEqual(breaker.isTripped('crashed-p'), false);
    const reloadedCrashed = await manager.reload('crashed-p', 2);
    assert.strictEqual(reloadedCrashed.status, 'active');

    manager.disposeAll();
  }

  // Hardened host bridge & lifecycle teardown:
  // 1) Worker mountPanel works for side-panel / floating / modal via createSykiPlatform (no INVALID_PANEL_SLOT)
  // 2) Invalid slot records isolated error without unhandledRejection
  // 3) Worker exit during active lock action rejects pending promise, clears lock, disposes actions/panels, sets error status & toasts
  // 4) Hung worker callback times out cleanly and rejects callers awaiting registeredCommands within deadline
  {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { pathToFileURL } = require('url');
    const Bootstrap = require('./syki_bootstrap.js');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-bridge-hardening-'));
    const unhandled = [];
    const onUnhandled = (reason) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    try {
      const panelPluginPath = path.join(tmpDir, 'panel_slots.mjs');
      fs.writeFileSync(panelPluginPath, `
export default {
  id: 'panel-slots',
  name: 'Panel Slots Plugin',
  apiVersion: 1,
  init(syki) {
    syki.ui.mountPanel('side-panel', { id: 'p-side', title: 'Side Test', styleCss: '.s{color:blue}', nodes: [{ tag: 'div', textContent: 'side' }] });
    syki.ui.mountPanel('floating', { id: 'p-float', title: 'Float Test', nodes: [{ tag: 'div', textContent: 'float' }] });
    syki.ui.mountPanel('modal', { id: 'p-modal', title: 'Modal Test', nodes: [{ tag: 'div', textContent: 'modal' }] });
  },
};
`, 'utf8');

      const badSlotPluginPath = path.join(tmpDir, 'bad_slot.mjs');
      fs.writeFileSync(badSlotPluginPath, `
export default {
  id: 'bad-slot',
  name: 'Bad Slot Plugin',
  apiVersion: 1,
  init(syki) {
    syki.ui.mountPanel('statusbar', { id: 'p-bad', title: 'Invalid Slot' });
  },
};
`, 'utf8');

      const crashDuringLockPath = path.join(tmpDir, 'crash_lock.mjs');
      fs.writeFileSync(crashDuringLockPath, `
export default {
  id: 'crash-lock',
  name: 'Crash Lock Plugin',
  apiVersion: 1,
  init(syki) {
    syki.ui.mountPanel('side-panel', { id: 'crash-panel', title: 'Crash Panel' });
    syki.ui.registerAction({
      id: 'crash-act',
      label: 'Crash Action',
      concurrency: 'lock',
      run() {
        setTimeout(() => { process.exit(42); }, 25);
        return new Promise(() => {});
      },
    });
    syki.sys.registerCommand({
      id: 'crash-lock:hang-then-die',
      title: 'Hang Then Die',
      exposeRpc: true,
      run() {
        setTimeout(() => { process.exit(43); }, 25);
        return new Promise(() => {});
      },
    });
  },
};
`, 'utf8');

      const hungCallbackPath = path.join(tmpDir, 'hung_callback.mjs');
      fs.writeFileSync(hungCallbackPath, `
export default {
  id: 'hung-cb',
  name: 'Hung Callback Plugin',
  apiVersion: 1,
  init(syki) {
    let calls = 0;
    syki.ui.registerAction({
      id: 'hung-act',
      label: 'Hung Action',
      concurrency: 'lock',
      run() {
        calls += 1;
        if (calls === 1) {
          return new Promise(() => {});
        }
        return 'recovered-' + calls;
      },
    });
    syki.sys.registerCommand({
      id: 'hung-cb:stuck',
      title: 'Stuck Command',
      exposeRpc: true,
      run() {
        return new Promise(() => {});
      },
    });
  },
};
`, 'utf8');

      const fakeHost = makeFakeHost();
      const mountedPanels = new Map();
      const mountedActions = new Map();
      const toasts = [];
      const registeredCommands = new Map();

      const platform = Bootstrap.createSykiPlatform({
        toast(msg, level) {
          toasts.push({ msg, level });
        },
        mountPanel(slot, opts) {
          const hostEl = fakeHost.hostApi.mountPanel(slot, opts).host;
          hostEl.className = 'syki-plugin-panel-host';
          hostEl.dataset = { sykiPluginPanel: opts.id || 'panel', sykiPluginSlot: slot };
          mountedPanels.set(opts.id, { slot, opts, hostEl });
          return {
            host: hostEl,
            unmount() {
              hostEl.remove();
              mountedPanels.delete(opts.id);
            },
            dispose() {
              hostEl.remove();
              mountedPanels.delete(opts.id);
            },
          };
        },
        registerAction(spec) {
          mountedActions.set(spec.id, spec);
          if (spec.id && typeof spec.run === 'function') {
            registeredCommands.set(spec.id, spec.run);
          }
          return {
            update() {},
            dispose() {
              mountedActions.delete(spec.id);
              if (spec.id) registeredCommands.delete(spec.id);
            },
          };
        },
        pluginManager: {
          policyCheck: () => ({ allowed: true, permissions: [] }),
          callbackTimeoutMs: 80,
        },
      });

      const statuses = await platform.pluginManager.loadAll([
        { id: 'panel-slots', url: pathToFileURL(panelPluginPath).href },
        { id: 'bad-slot', url: pathToFileURL(badSlotPluginPath).href },
        { id: 'crash-lock', url: pathToFileURL(crashDuringLockPath).href },
        { id: 'hung-cb', url: pathToFileURL(hungCallbackPath).href },
      ]);
      assert.strictEqual(statuses.every((s) => s.status === 'active'), true, 'all 4 test plugins must load active');

      // Wait briefly for worker mountPanel/registerAction messages to be processed
      await new Promise((r) => setTimeout(r, 60));

      // 1) All 3 valid slots mounted with Shadow DOM and zero INVALID_PANEL_SLOT errors
      assert.strictEqual(mountedPanels.has('p-side'), true, 'side-panel must mount');
      assert.strictEqual(mountedPanels.has('p-float'), true, 'floating panel must mount');
      assert.strictEqual(mountedPanels.has('p-modal'), true, 'modal panel must mount');
      assert.ok(mountedPanels.get('p-side').hostEl.shadowRoot, 'side-panel must have ShadowRoot');
      assert.ok(mountedPanels.get('p-float').hostEl.shadowRoot, 'floating panel must have ShadowRoot');
      assert.ok(mountedPanels.get('p-modal').hostEl.shadowRoot, 'modal panel must have ShadowRoot');
      const panelScope = platform.pluginManager.getScope('panel-slots');
      assert.strictEqual(panelScope.getErrors().length, 0, 'valid panel slots must produce zero errors');

      // 2) Invalid slot recorded on plugin scope/record with zero unhandled rejections
      const badScope = platform.pluginManager.getScope('bad-slot');
      assert.ok(
        badScope.getErrors().some((e) => e.error && e.error.code === 'INVALID_PANEL_SLOT'),
        'invalid panel slot must be recorded via recordError'
      );
      const badStatus = platform.pluginManager.getStatus().find((s) => s.id === 'bad-slot');
      assert.ok(badStatus && /Invalid panel slot/.test(badStatus.lastError || ''), 'rec.lastError must record invalid slot');
      assert.strictEqual(unhandled.length, 0, 'invalid panel slot must not cause unhandledRejection');

      // 3) Hung worker callback times out within configured deadline for both commands and locked actions
      const t0 = Date.now();
      let cmdTimedOut = false;
      try {
        await platform.syki.sys.runCommand('hung-cb:stuck', {}, { viaRpc: true });
      } catch (err) {
        cmdTimedOut = Boolean(err && err.code === 'CALLBACK_TIMEOUT');
      }
      const elapsedCmd = Date.now() - t0;
      assert.strictEqual(cmdTimedOut, true, 'hung command must reject with CALLBACK_TIMEOUT');
      assert.ok(elapsedCmd < 1000, 'hung command must time out promptly (got ' + elapsedCmd + 'ms)');

      // Locked action times out and releases lock so subsequent invocation succeeds
      const hungActRun = registeredCommands.get('hung-act');
      assert.strictEqual(typeof hungActRun, 'function');
      const firstActRes = await hungActRun();
      assert.strictEqual(firstActRes, undefined);
      const hungScope = platform.pluginManager.getScope('hung-cb');
      assert.ok(
        hungScope.getErrors().some((e) => e.error && e.error.code === 'CALLBACK_TIMEOUT'),
        'hung action timeout must be recorded on scope'
      );
      const secondActRes = await hungActRun();
      assert.strictEqual(secondActRes, 'recovered-2', 'lock must be released after timeout');

      // 4) Worker exit during active locked action + pending command rejects pending promise,
      //    removes actions & panels, removes from activeScopes, sets rec.status = error, and toasts
      assert.strictEqual(mountedPanels.has('crash-panel'), true, 'crash-panel must be mounted before exit');
      assert.strictEqual(mountedActions.has('crash-act'), true, 'crash-act must be registered before exit');
      const crashActRun = registeredCommands.get('crash-act');
      const crashActPromise = crashActRun();
      let crashCmdRejected = false;
      const crashCmdPromise = platform.syki.sys.runCommand('crash-lock:hang-then-die', {}, { viaRpc: true })
        .catch((err) => { crashCmdRejected = Boolean(err && err.code === 'ABORT_ERR'); });

      await Promise.all([crashActPromise, crashCmdPromise]);
      // Wait a tick for exit handler to finish
      await new Promise((r) => setTimeout(r, 40));

      assert.strictEqual(crashCmdRejected, true, 'pending command must reject with ABORT_ERR on worker exit');
      assert.strictEqual(platform.pluginManager.getScope('crash-lock'), null, 'crashed plugin must be removed from activeScopes');
      assert.strictEqual(mountedPanels.has('crash-panel'), false, 'crashed plugin panels must be disposed');
      assert.strictEqual(mountedActions.has('crash-act'), false, 'crashed plugin actions must be disposed');
      const crashRec = platform.pluginManager.getStatus().find((s) => s.id === 'crash-lock');
      assert.strictEqual(crashRec.status, 'error', 'crashed plugin status must be set to error');
      assert.ok(crashRec.lastError && /exited/i.test(crashRec.lastError), 'crashed plugin lastError must describe exit');
      assert.ok(
        toasts.some((t) => t.level === 'error' && t.msg.includes('[crash-lock]')),
        'hostApi.toast must be notified on post-init worker crash/exit'
      );
      assert.strictEqual(unhandled.length, 0, 'no unhandled rejections during crash teardown');

      platform.dispose();
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // Per-plugin lifecycle tokens, concurrent cancellation, init timeout, bounded parallel loadAll,
  // declarative panel rejection handling, and worker callback cleanup
  {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { pathToFileURL } = require('url');
    const wt = require('worker_threads');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-lifecycle-hardening-'));
    const unhandled = [];
    const onUnhandled = (reason) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    try {
      // 1) Concurrent unload / remove / disposeAll during policyCheck never starts plugin or leaves stale scopes
      {
        const host = makeFakeHost();
        const gates = {
          'p-unload': deferred(),
          'p-remove': deferred(),
          'p-dispose': deferred(),
        };
        const imported = [];
        const mgr = Runtime.createPluginManager({
          hostApi: host.hostApi,
          policyCheck: async (entry) => {
            await gates[entry.id].promise;
            return { allowed: true, permissions: [] };
          },
          importer: async (url) => {
            imported.push(url);
            return { init() {} };
          },
        });

        const loadPromise = mgr.loadAll([
          { id: 'p-unload', name: 'Unload Policy' },
          { id: 'p-remove', name: 'Remove Policy' },
          { id: 'p-dispose', name: 'Dispose Policy' },
        ]);

        // Wait a microtask so all three enter policyCheck
        await Promise.resolve();
        mgr.unload('p-unload');
        mgr.remove('p-remove');
        mgr.disposeAll();

        gates['p-unload'].resolve();
        gates['p-remove'].resolve();
        gates['p-dispose'].resolve();
        await loadPromise;

        assert.strictEqual(imported.length, 0, 'cancelled loads during policyCheck must not invoke importer');
        assert.strictEqual(mgr.getScope('p-unload'), null);
        assert.strictEqual(mgr.getScope('p-remove'), null);
        assert.strictEqual(mgr.getScope('p-dispose'), null);
        const statuses = mgr.getStatus();
        assert.strictEqual(statuses.find((s) => s.id === 'p-unload').status, 'unloaded');
        assert.strictEqual(statuses.find((s) => s.id === 'p-remove'), undefined);
        assert.strictEqual(statuses.find((s) => s.id === 'p-dispose').status, 'unloaded');
      }

      // 2) Superseded load finally must NOT clear startup circuit breaker for a newer reload
      {
        const host = makeFakeHost();
        const storage = makeFakeStorage();
        const breaker = Runtime.createCircuitBreaker(storage);
        const rev1Gate = deferred();
        const rev2Gate = deferred();
        const rev2Started = deferred();

        const mgr = Runtime.createPluginManager({
          policyCheck: () => ({ allowed: true, permissions: [] }),
          breaker,
          hostApi: host.hostApi,
          initTimeoutMs: 5000,
          importer: async (url) => {
            if (url.includes('/r/1/')) {
              return {
                async init(api) {
                  api.registerAction({ id: 'race-act', label: 'Rev 1', run: () => 'r1' });
                  await rev1Gate.promise;
                },
              };
            }
            return {
              async init(api) {
                rev2Started.resolve();
                await rev2Gate.promise;
                api.registerAction({ id: 'race-act', label: 'Rev 2', run: () => 'r2' });
              },
            };
          },
        });

        const load1 = mgr.loadAll([{ id: 'race-p', rev: 1 }]);
        await new Promise((r) => setTimeout(r, 15));
        assert.strictEqual(breaker.isTripped('race-p'), true, 'breaker must be active during rev 1 init');

        // Start reload(2) while rev 1 is still in init
        const load2 = mgr.reload('race-p', 2);
        await rev2Started.promise;
        assert.strictEqual(breaker.isTripped('race-p'), true, 'breaker must remain active during rev 2 init');

        // Let rev 1 settle/exit while rev 2 is STILL initializing
        rev1Gate.resolve();
        await load1;
        assert.strictEqual(breaker.isTripped('race-p'), true, 'superseded rev 1 finally must NOT clear rev 2 breaker');

        // Finish rev 2
        rev2Gate.resolve();
        const rec2 = await load2;
        assert.strictEqual(rec2.status, 'active');
        assert.strictEqual(breaker.isTripped('race-p'), false, 'rev 2 completion must clear breaker');
        assert.strictEqual(host.actions.get('race-act').label, 'Rev 2');
        mgr.disposeAll();
      }

      // 3) Real worker concurrent unload / remove / reload / disposeAll during initPromise + initTimeoutMs
      {
        const slowWorkerPath = path.join(tmpDir, 'slow_init.mjs');
        fs.writeFileSync(slowWorkerPath, `
export default {
  id: 'slow-worker',
  name: 'Slow Worker',
  apiVersion: 1,
  async init(api) {
    await api.editor.getText();
    await new Promise(() => {});
  },
};
`, 'utf8');

        const fastWorkerPath = path.join(tmpDir, 'fast_init.mjs');
        fs.writeFileSync(fastWorkerPath, `
export default {
  id: 'fast-worker',
  name: 'Fast Worker',
  apiVersion: 1,
  init(api) {
    api.registerAction({ id: 'fast-act', label: 'Fast', run: () => 'fast-ok' });
  },
};
`, 'utf8');

        // 3a. Unload, remove, disposeAll while worker is awaiting initPromise
        for (const mode of ['unload', 'remove', 'disposeAll']) {
          const workerEnteredInit = deferred();
          const host = makeFakeHost();
          const storage = makeFakeStorage();
          const breaker = Runtime.createCircuitBreaker(storage);
          const customHostApi = Object.assign({}, host.hostApi, {
            editor: {
              async getText() {
                workerEnteredInit.resolve();
                return 'ok';
              },
            },
          });

          const mgr = Runtime.createPluginManager({
            policyCheck: () => ({ allowed: true, permissions: [] }),
            breaker,
            hostApi: customHostApi,
            initTimeoutMs: 5000,
          });

          const loadP = mgr.loadAll([
            { id: 'slow-worker', url: pathToFileURL(slowWorkerPath).href },
          ]);
          await workerEnteredInit.promise;

          if (mode === 'unload') mgr.unload('slow-worker');
          else if (mode === 'remove') mgr.remove('slow-worker');
          else mgr.disposeAll();

          await loadP;
          assert.strictEqual(mgr.getScope('slow-worker'), null, mode + ' must leave zero active scopes');
          assert.strictEqual(breaker.isTripped('slow-worker'), false, mode + ' must clear breaker lock');
          if (mode === 'remove') {
            assert.strictEqual(mgr.getStatus().find((s) => s.id === 'slow-worker'), undefined);
          } else {
            assert.strictEqual(mgr.getStatus().find((s) => s.id === 'slow-worker').status, 'unloaded');
          }
        }

        // 3b. Hung worker times out after initTimeoutMs, terminates worker, sets error, clears breaker,
        //     and does NOT block parallel valid plugins in loadAll
        {
          const host = makeFakeHost();
          const storage = makeFakeStorage();
          const breaker = Runtime.createCircuitBreaker(storage);
          const mgr = Runtime.createPluginManager({
            policyCheck: () => ({ allowed: true, permissions: [] }),
            breaker,
            hostApi: host.hostApi,
            initTimeoutMs: 350,
            maxConcurrentLoads: 2,
          });

          let fastActiveBeforeTimeout = false;
          const loadAllP = mgr.loadAll([
            { id: 'hung-w', url: pathToFileURL(slowWorkerPath).href },
            { id: 'fast-w1', url: pathToFileURL(fastWorkerPath).href },
          ]);

          // Poll briefly to verify fast-w1 becomes active well before hung-w times out
          const pollStart = Date.now();
          while (Date.now() - pollStart < 280) {
            if (mgr.getScope('fast-w1')) {
              fastActiveBeforeTimeout = true;
              break;
            }
            await new Promise((r) => setTimeout(r, 15));
          }
          assert.strictEqual(fastActiveBeforeTimeout, true, 'valid plugin must become active without waiting for hung plugin timeout');

          const statuses = await loadAllP;
          assert.strictEqual(statuses[0].id, 'hung-w');
          assert.strictEqual(statuses[0].status, 'error');
          assert.ok(/timed out/i.test(statuses[0].lastError || ''), 'hung worker lastError must mention timeout');
          assert.strictEqual(mgr.getScope('hung-w'), null, 'timed-out worker must not remain in activeScopes');
          assert.strictEqual(breaker.isTripped('hung-w'), false, 'timed-out worker must release breaker lock');

          assert.strictEqual(statuses[1].id, 'fast-w1');
          assert.strictEqual(statuses[1].status, 'active');
          mgr.disposeAll();
        }
      }

      // 4) Bounded concurrency in loadAll respects maxConcurrentLoads
      {
        const host = makeFakeHost();
        let activeCount = 0;
        let peakActive = 0;
        const mgr = Runtime.createPluginManager({
          policyCheck: () => ({ allowed: true, permissions: [] }),
          hostApi: host.hostApi,
          maxConcurrentLoads: 2,
          importer: async () => ({
            async init() {
              activeCount += 1;
              if (activeCount > peakActive) peakActive = activeCount;
              await new Promise((r) => setTimeout(r, 25));
              activeCount -= 1;
            },
          }),
        });

        const entries = [
          { id: 'c1' }, { id: 'c2' }, { id: 'c3' }, { id: 'c4' }, { id: 'c5' },
        ];
        const statuses = await mgr.loadAll(entries);
        assert.strictEqual(statuses.length, 5);
        assert.deepStrictEqual(statuses.map((s) => s.id), ['c1', 'c2', 'c3', 'c4', 'c5']);
        assert.strictEqual(statuses.every((s) => s.status === 'active'), true);
        assert.strictEqual(peakActive, 2, 'loadAll must bound concurrency to maxConcurrentLoads (got ' + peakActive + ')');
        mgr.disposeAll();
      }

      // 5) Declarative panel click, input, and submit rejections record errors with zero unhandledRejection,
      //    while disposal AbortError is ignored
      {
        const panelErrPath = path.join(tmpDir, 'panel_errors.mjs');
        fs.writeFileSync(panelErrPath, `
export default {
  id: 'panel-err',
  name: 'Panel Error Plugin',
  apiVersion: 1,
  init(api) {
    api.mountPanel({
      id: 'err-panel',
      slot: 'side-panel',
      nodes: [
        {
          tag: 'button',
          className: 'btn-throw',
          textContent: 'Throw',
          onClick() {
            throw new Error('click boom');
          },
        },
        {
          tag: 'input',
          className: 'inp-throw',
          name: 'q',
          value: 'abc',
          onInput() {
            return Promise.reject(new Error('input boom'));
          },
        },
        {
          tag: 'form',
          className: 'frm-timeout',
          onSubmit() {
            return new Promise(() => {});
          },
          children: [
            { tag: 'input', name: 'title', value: 'hello' },
          ],
        },
        {
          tag: 'button',
          className: 'btn-abort',
          textContent: 'Abort',
          onClick() {
            return new Promise(() => {});
          },
        },
      ],
    });
  },
};
`, 'utf8');

        function makeInteractiveElement(tag) {
          const eventListeners = new Map();
          const el = {
            tagName: tag.toUpperCase(),
            attrs: {},
            children: [],
            textContent: '',
            value: '',
            name: '',
            className: '',
            shadowRoot: null,
            removed: false,
            ownerDocument: {
              createElement(t) { return makeInteractiveElement(t); },
            },
            setAttribute(k, v) { this.attrs[k] = v; },
            getAttribute(k) { return this.attrs[k]; },
            appendChild(child) { this.children.push(child); return child; },
            remove() { this.removed = true; },
            addEventListener(type, fn) {
              if (!eventListeners.has(type)) eventListeners.set(type, []);
              eventListeners.get(type).push(fn);
            },
            dispatch(type, ev) {
              const list = eventListeners.get(type) || [];
              for (const fn of list) fn(ev);
            },
            querySelectorAll(selector) {
              const tags = new Set(selector.split(',').map((s) => s.trim().toUpperCase()));
              const out = [];
              const walk = (node) => {
                for (const c of node.children || []) {
                  if (tags.has(c.tagName)) out.push(c);
                  walk(c);
                }
              };
              walk(this);
              return out;
            },
            attachShadow(opts) {
              const sr = { mode: opts && opts.mode, host: this, children: [] };
              sr.appendChild = (child) => { sr.children.push(child); return child; };
              sr.replaceChildren = () => { sr.children.length = 0; };
              this.shadowRoot = sr;
              return sr;
            },
          };
          return el;
        }

        const mountedPanels = new Map();
        const host = makeFakeHost();
        const interactiveHostApi = Object.assign({}, host.hostApi, {
          mountPanel(slot, opts) {
            const hostEl = makeInteractiveElement('div');
            mountedPanels.set(opts.id, hostEl);
            return {
              host: hostEl,
              dispose() {
                hostEl.remove();
                mountedPanels.delete(opts.id);
              },
            };
          },
        });

        const mgr = Runtime.createPluginManager({
          policyCheck: () => ({ allowed: true, permissions: [] }),
          hostApi: interactiveHostApi,
          callbackTimeoutMs: 80,
        });

        const statuses = await mgr.loadAll([
          { id: 'panel-err', url: pathToFileURL(panelErrPath).href },
        ]);
        assert.strictEqual(statuses[0].status, 'active', statuses[0].lastError || '');
        await new Promise((r) => setTimeout(r, 40));

        const panelHost = mountedPanels.get('err-panel');
        assert.ok(panelHost && panelHost.shadowRoot, 'declarative error panel must mount');
        const nodes = panelHost.shadowRoot.children;
        const btnThrow = nodes.find((n) => n.className === 'btn-throw');
        const inpThrow = nodes.find((n) => n.className === 'inp-throw');
        const frmTimeout = nodes.find((n) => n.className === 'frm-timeout');
        const btnAbort = nodes.find((n) => n.className === 'btn-abort');
        assert.ok(btnThrow && inpThrow && frmTimeout && btnAbort);

        btnThrow.dispatch('click', {});
        inpThrow.dispatch('input', {});
        frmTimeout.dispatch('submit', { preventDefault() {} });

        // Wait for click/input errors and submit timeout (80ms)
        await new Promise((r) => setTimeout(r, 150));

        const scope = mgr.getScope('panel-err');
        const errs = scope.getErrors();
        assert.ok(errs.some((e) => e.message.includes('click boom')), 'click rejection must be recorded');
        assert.ok(errs.some((e) => e.message.includes('input boom')), 'input rejection must be recorded');
        assert.ok(errs.some((e) => e.error && e.error.code === 'CALLBACK_TIMEOUT'), 'submit timeout must be recorded');
        const countBeforeAbort = errs.length;

        // Trigger hanging click then immediately dispose -> AbortError must be ignored
        btnAbort.dispatch('click', {});
        await new Promise((r) => setTimeout(r, 10));
        mgr.disposeAll();
        await new Promise((r) => setTimeout(r, 40));

        assert.strictEqual(scope.getErrors().length, countBeforeAbort, 'AbortError on panel disposal must not record error');
        assert.strictEqual(unhandled.length, 0, 'declarative panel callback failures must produce zero unhandledRejection');
      }

      // 6) Worker panel callback cleanup on repeated panel.update() and panel.dispose()
      {
        const panelCleanupPath = path.join(tmpDir, 'panel_cleanup.mjs');
        fs.writeFileSync(panelCleanupPath, `
export default {
  id: 'panel-cleanup',
  name: 'Panel Cleanup Plugin',
  apiVersion: 1,
  init(api) {
    let rev = 0;
    const panel = api.mountPanel({
      id: 'dyn-panel',
      slot: 'side-panel',
      nodes: [
        { tag: 'button', textContent: 'v0', onClick: () => 'v0' },
      ],
    });
    api.registerCommand({
      id: 'panel-cleanup:update',
      exposeRpc: true,
      run() {
        rev += 1;
        const cur = rev;
        panel.update({
          nodes: [
            { tag: 'button', textContent: 'v' + cur, onClick: () => 'v' + cur },
          ],
        });
        return cur;
      },
    });
    api.registerCommand({
      id: 'panel-cleanup:dispose',
      exposeRpc: true,
      run() {
        panel.dispose();
        return 'disposed';
      },
    });
  },
};
`, 'utf8');

        const worker = new wt.Worker(path.resolve(__dirname, 'plugin_worker.js'));
        const channel = new wt.MessageChannel();
        const observedClickIds = [];
        const commandCallbacks = new Map();
        const pending = new Map();
        let seq = 0;

        const loaded = deferred();
        channel.port1.on('message', (msg) => {
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'loaded') loaded.resolve();
          else if (msg.type === 'loadError') loaded.reject(new Error(msg.error && msg.error.message || 'loadError'));
          else if (msg.type === 'mountPanel' && msg.spec && Array.isArray(msg.spec.nodes) && msg.spec.nodes[0]) {
            observedClickIds.push(msg.spec.nodes[0].onClickId);
          } else if (msg.type === 'panelUpdate' && msg.descriptor && Array.isArray(msg.descriptor.nodes) && msg.descriptor.nodes[0]) {
            observedClickIds.push(msg.descriptor.nodes[0].onClickId);
          } else if (msg.type === 'registerCommand' && msg.spec && msg.spec.id) {
            commandCallbacks.set(msg.spec.id, msg.callbackId);
          } else if (msg.type === 'callbackResult') {
            const p = pending.get(msg.callId);
            if (p) {
              pending.delete(msg.callId);
              if (msg.ok) p.resolve(msg.value);
              else p.reject(new Error(msg.error && msg.error.message || 'callback error'));
            }
          }
        });

        function invoke(callbackId) {
          const callId = 't:' + (++seq);
          return new Promise((resolve, reject) => {
            pending.set(callId, { resolve, reject });
            channel.port1.postMessage({ type: 'invokeCallback', callId, callbackId, args: [] });
          });
        }

        try {
          worker.postMessage(
            {
              type: 'init',
              pluginId: 'panel-cleanup',
              url: pathToFileURL(panelCleanupPath).href,
              capabilities: {},
              locale: 'en',
              port: channel.port2,
            },
            [channel.port2]
          );
          await loaded.promise;
          await new Promise((r) => setTimeout(r, 20));

          assert.strictEqual(observedClickIds.length, 1);
          assert.strictEqual(await invoke(observedClickIds[0]), 'v0');

          // Perform 20 panel updates
          const updateCmdId = commandCallbacks.get('panel-cleanup:update');
          assert.ok(updateCmdId);
          for (let i = 1; i <= 20; i += 1) {
            const cur = await invoke(updateCmdId);
            assert.strictEqual(cur, i);
          }
          await new Promise((r) => setTimeout(r, 20));
          assert.strictEqual(observedClickIds.length, 21);

          // Latest callback works; ALL 20 older callbacks were deleted from worker callbacks Map
          assert.strictEqual(await invoke(observedClickIds[20]), 'v20');
          for (let i = 0; i < 20; i += 1) {
            const staleRes = await invoke(observedClickIds[i]);
            assert.strictEqual(staleRes, undefined, 'old panel callback ' + observedClickIds[i] + ' must be deleted after update');
          }

          // Dispose panel: final callback must also be deleted
          const disposeCmdId = commandCallbacks.get('panel-cleanup:dispose');
          assert.strictEqual(await invoke(disposeCmdId), 'disposed');
          assert.strictEqual(await invoke(observedClickIds[20]), undefined, 'active panel callback must be deleted after panel.dispose()');
        } finally {
          channel.port1.close();
          await worker.terminate();
        }
      }

      assert.strictEqual(unhandled.length, 0, 'zero unhandled rejections across all lifecycle tests');
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // Structured policyRuleId, runtime error codes, and toast metadata
  {
    const os = require('node:os');
    const path = require('node:path');
    const fs = require('node:fs');
    const { pathToFileURL } = require('node:url');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-plugin-errcodes-'));
    try {
      const toasts = [];
      const hostApi = {
        toast(msg, level, meta) {
          toasts.push({ msg, level, meta });
        },
      };

      // 1. policyRuleId preserved on blocked, pending_approval, and policyCheck exception
      const policyMgr = Runtime.createPluginManager({
        hostApi,
        importer: async () => ({ init() {} }),
        policyCheck: async (entry) => {
          if (entry.id === 'missing-file') {
            return { allowed: false, ruleId: 'plugin.load.not_found', reason: 'plugin file not found: missing-file' };
          }
          if (entry.id === 'pending-one') {
            return { allowed: false, status: 'pending_approval', ruleId: 'plugin.load.hash_mismatch', sha256: 'abc', reason: 'hash changed' };
          }
          if (entry.id === 'backend-throws') {
            throw new Error('IPC offline');
          }
          return { allowed: true, ruleId: 'plugin.load.trusted', permissions: [] };
        },
      });
      const policyStatuses = await policyMgr.loadAll([
        { id: 'missing-file', name: 'Missing File' },
        { id: 'pending-one', name: 'Pending One' },
        { id: 'backend-throws', name: 'Backend Throws' },
      ]);
      const byId = Object.fromEntries(policyStatuses.map((s) => [s.id, s]));
      assert.strictEqual(byId['missing-file'].status, 'blocked');
      assert.strictEqual(byId['missing-file'].policyRuleId, 'plugin.load.not_found');
      assert.strictEqual(byId['pending-one'].status, 'pending_approval');
      assert.strictEqual(byId['pending-one'].policyRuleId, 'plugin.load.hash_mismatch');
      assert.strictEqual(byId['backend-throws'].status, 'blocked');
      assert.strictEqual(byId['backend-throws'].policyRuleId, 'plugin.policy.backend_unavailable');

      // 2. Missing init export (customImporter) & generic load error emit structured lastErrorCode + toast meta
      const customErrMgr = Runtime.createPluginManager({
        hostApi,
        policyCheck: () => ({ allowed: true, permissions: [] }),
        importer: async (url) => {
          if (url.includes('no-init')) return { default: { name: 'No Init Plugin' } };
          throw new Error('SyntaxError: unexpected token');
        },
      });
      const customStatuses = await customErrMgr.loadAll([
        { id: 'no-init', name: 'No Init Plugin', url: '/__ext/r/1/plugins/no-init/plugin.js' },
        { id: 'bad-syntax', name: 'Bad Syntax', url: '/__ext/r/1/plugins/bad-syntax/plugin.js' },
      ]);
      const customById = Object.fromEntries(customStatuses.map((s) => [s.id, s]));
      assert.strictEqual(customById['no-init'].lastErrorCode, 'PLUGIN_MISSING_INIT');
      assert.strictEqual(customById['bad-syntax'].lastErrorCode, 'PLUGIN_LOAD_ERROR');
      assert.ok(
        toasts.some((t) => t.level === 'error' && t.meta && t.meta.pluginId === 'no-init' && t.meta.errorCode === 'PLUGIN_MISSING_INIT'),
        'missing init must emit structured PLUGIN_MISSING_INIT toast meta'
      );
      assert.ok(
        toasts.some((t) => t.level === 'error' && t.meta && t.meta.pluginId === 'bad-syntax' && t.meta.errorCode === 'PLUGIN_LOAD_ERROR'),
        'generic load error must emit structured PLUGIN_LOAD_ERROR toast meta'
      );

      // 3. Worker missing init export + premature exit + unexpected exit emit structured error codes & exitCode
      const noInitWorkerPath = path.join(tmpDir, 'no_init_worker.mjs');
      fs.writeFileSync(noInitWorkerPath, `export default { id: 'worker-no-init', name: 'Worker No Init' };\n`, 'utf8');

      const prematureExitPath = path.join(tmpDir, 'premature_exit.mjs');
      fs.writeFileSync(prematureExitPath, `
export default {
  id: 'premature-exit',
  name: 'Premature Exit',
  init() {
    process.exit(7);
  },
};
`, 'utf8');

      const postInitExitPath = path.join(tmpDir, 'post_init_exit.mjs');
      fs.writeFileSync(postInitExitPath, `
export default {
  id: 'post-init-exit',
  name: 'Post Init Exit',
  init() {
    setTimeout(() => { process.exit(11); }, 30);
  },
};
`, 'utf8');

      const workerMgr = Runtime.createPluginManager({
        hostApi,
        policyCheck: () => ({ allowed: true, permissions: [] }),
        initTimeoutMs: 5000,
      });
      const workerStatuses = await workerMgr.loadAll([
        { id: 'worker-no-init', name: 'Worker No Init', url: pathToFileURL(noInitWorkerPath).href },
        { id: 'premature-exit', name: 'Premature Exit', url: pathToFileURL(prematureExitPath).href },
        { id: 'post-init-exit', name: 'Post Init Exit', url: pathToFileURL(postInitExitPath).href },
      ]);
      const workerById = Object.fromEntries(workerStatuses.map((s) => [s.id, s]));
      assert.strictEqual(workerById['worker-no-init'].lastErrorCode, 'PLUGIN_MISSING_INIT');
      assert.strictEqual(workerById['premature-exit'].lastErrorCode, 'PLUGIN_WORKER_EXITED_PREMATURELY');
      assert.deepStrictEqual(workerById['premature-exit'].lastErrorMeta, { exitCode: 7 });
      assert.ok(
        toasts.some((t) => t.meta && t.meta.pluginId === 'premature-exit' && t.meta.errorCode === 'PLUGIN_WORKER_EXITED_PREMATURELY' && t.meta.exitCode === 7),
        'premature exit must emit exitCode in toast meta'
      );

      // Wait for post-init-exit to crash after init
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const cur = workerMgr.getStatus().find((s) => s.id === 'post-init-exit');
        if (cur && cur.status === 'error') break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const postRec = workerMgr.getStatus().find((s) => s.id === 'post-init-exit');
      assert.strictEqual(postRec.status, 'error');
      assert.strictEqual(postRec.lastErrorCode, 'PLUGIN_WORKER_EXITED_UNEXPECTEDLY');
      assert.deepStrictEqual(postRec.lastErrorMeta, { exitCode: 11 });
      assert.ok(
        toasts.some((t) => t.meta && t.meta.pluginId === 'post-init-exit' && t.meta.errorCode === 'PLUGIN_WORKER_EXITED_UNEXPECTEDLY' && t.meta.exitCode === 11),
        'unexpected exit must emit exitCode in toast meta'
      );
      workerMgr.disposeAll();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  console.log('plugin_runtime_test: all ' + tests.length + ' tests passed');
})().catch((err) => {
  console.error('plugin_runtime_test FAILED:', err);
  process.exit(1);
});
