'use strict';

// Regression tests for the deferred non-boot subsystem extraction:
//   - window.__sykiRPC / window.__sykiPtyLoopRPC async Proxy stubs load
//     /__boot_deferred.js on demand via ensureDeferredBootScripts() and forward
//     awaited calls once rpc_bridge.js + deferred_rpc.js initialize.
//   - Lazy entry stubs (openInlinePromptBar, openCommandBar/openCliFilterBar,
//     startLlmTask, cancelLlmTask, openSettings, openAboutDialog/openAboutModal,
//     openHelpMenu/toggleHelpMenu) load deferred modules on demand on first call.
//   - crates/syki-win/build.rs DEFERRED_BOOT_JS and frontend/index.html stay aligned.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createMockClassList } = require('../../tests/helpers/mock_dom.js');

const ROOT = path.resolve(__dirname, '..', '..');
const appSrc = fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'app.js'), 'utf8');
const rpcBridgeSrc = fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'rpc_bridge.js'), 'utf8');
const deferredRpcSrc = fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'deferred_rpc.js'), 'utf8');
const buildRs = fs.readFileSync(path.join(ROOT, 'crates', 'syki-win', 'build.rs'), 'utf8');
const indexHtml = fs.readFileSync(path.join(ROOT, 'frontend', 'index.html'), 'utf8');

function extractFunc(src, sig) {
  const start = src.indexOf(sig);
  assert.ok(start !== -1, `Expected to find "${sig}"`);
  let depth = 0;
  let inBrace = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') { depth++; inBrace = true; }
    else if (ch === '}') {
      depth--;
      if (inBrace && depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function for "${sig}"`);
}

async function testRpcProxyStubOnDemandLoad() {
  let deferredLoadCalls = 0;
  const tabs = [
    { id: 't1', title: 'Welcome', path: '/notes/welcome.md', text: 'hello syki', dirty: false },
    { id: 't2', title: 'Scratch', path: '', text: 'second', dirty: true }
  ];

  const sandbox = {
    console,
    Promise,
    Proxy,
    Error,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    JSON,
    Date,
    setTimeout,
    clearTimeout,
    document: { body: { classList: createMockClassList() } },
    window: {},
    ensureDeferredBootScripts: async () => {
      deferredLoadCalls++;
      if (!sandbox.window.SykiRpcBridge) {
        vm.runInNewContext(rpcBridgeSrc, sandbox);
      }
      if (!sandbox.deferredHost.m.rpc) {
        vm.runInNewContext(deferredRpcSrc, sandbox);
      }
    },
    deferredHost: null,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const host = {
    m: {},
    state: {
      tabs,
      activeTabId: 't1',
      secondaryTabId: null,
      splitActive: false,
      activePane: 'primary',
      config: { language: 'en' },
      isPreviewMode: false,
      isSidebarOpen: true,
      isScrapsOpen: false,
      isAgentOpen: false,
      isTerminalOpen: false,
      editor: { value: 'hello syki', selectionStart: 0, selectionEnd: 0, focus: () => {} },
      editorSecondary: null,
      __sykiRpcBridgeReady: false,
    },
    register(name, factory) {
      const api = factory(host);
      host.m[name] = api || {};
      return host.m[name];
    },
    getTab: (id) => tabs.find((t) => t.id === id) || null,
    getTabText: (tabOrId) => {
      const t = typeof tabOrId === 'string' ? tabs.find((x) => x.id === tabOrId) : tabOrId;
      return t ? t.text : '';
    },
    getActiveTab: () => tabs[0],
    editorForTab: () => host.state.editor,
    lfText: (s) => String(s || ''),
    selectTab: () => {},
    createNewTab: () => tabs[0],
    closeTab: () => {},
    openFindBar: () => {},
    closeFindBar: () => {},
    openSettings: () => {},
    openAboutDialog: () => {},
    openHelpMenu: () => {},
    openInlinePromptBar: () => {},
    openCommandBar: () => {},
    showMessage: () => {},
    updateStats: () => {},
    renderTabs: () => {},
    schedulePreviewRender: () => {},
    saveSessionDebounced: () => {},
    syncTabText: () => {},
    insertTextWithUndo: () => {},
    replaceRangeWithUndo: () => {},
  };
  sandbox.deferredHost = host;
  sandbox.window.__sykiDeferredHost = host;

  const installStubSrc = extractFunc(appSrc, 'function installSykiRpcStub()');
  vm.runInNewContext(installStubSrc + '\ninstallSykiRpcStub();', sandbox);

  // Stub must be installed and non-thenable before deferred scripts load
  assert.strictEqual(sandbox.window.__sykiRPC.__isSykiRpcStub, true, '__sykiRPC stub flag must be true before deferred load');
  assert.strictEqual(sandbox.window.__sykiRPC.then, undefined, '__sykiRPC proxy must not look like a Promise/thenable');
  assert.strictEqual(sandbox.window.__sykiPtyLoopRPC.__isSykiPtyLoopStub, true, '__sykiPtyLoopRPC stub flag must be true before deferred load');
  assert.strictEqual(deferredLoadCalls, 0, 'installing stubs must not eagerly trigger deferred load');

  // Calling an awaited RPC method before the 3s idle timer must load rpc_bridge.js + deferred_rpc.js on demand
  const rpcTabs = await sandbox.window.__sykiRPC.getTabs();
  assert.strictEqual(deferredLoadCalls, 1, 'first __sykiRPC call must trigger ensureDeferredBootScripts()');
  assert.ok(!sandbox.window.__sykiRPC.__isSykiRpcStub, 'real __sykiRPC bridge must replace stub after deferred load');
  assert.ok(Array.isArray(rpcTabs) && rpcTabs.length === 2, 'getTabs() must resolve with live tabs from real bridge');
  assert.strictEqual(rpcTabs[0].title, 'Welcome');

  const buf = await sandbox.window.__sykiRPC.getBuffer();
  assert.strictEqual(deferredLoadCalls, 1, 'subsequent __sykiRPC calls must hit real bridge directly');
  assert.strictEqual(buf.content, 'hello syki', 'getBuffer() must return active tab content');

  console.log('PASS: window.__sykiRPC async Proxy stub loads deferred RPC bridge on demand and forwards calls.');
}

async function testLazyUiEntryStubsOnDemandLoad() {
  let deferredLoadCalls = 0;
  const calls = [];

  const host = {
    m: {},
    register(name, factory) {
      host.m[name] = factory(host) || {};
      return host.m[name];
    }
  };

  const sandbox = {
    deferredHost: host,
    ensureDeferredBootScripts: async () => {
      deferredLoadCalls++;
      if (!host.m.llm) {
        host.register('llm', () => ({
          startLlmTask: async (opts) => { calls.push(['startLlmTask', opts]); return { ok: true, id: 'req_1' }; },
          cancelLlmTask: (reqId, opts) => { calls.push(['cancelLlmTask', reqId, opts]); return true; },
          openInlinePromptBar: (opts) => { calls.push(['openInlinePromptBar', opts]); return 'ask-opened'; },
          openCommandBar: (mode) => { calls.push(['openCommandBar', mode]); return 'cmd-' + (mode || 'default'); },
        }));
      }
      if (!host.m.settings) {
        host.register('settings', () => ({
          openSettings: (tab, opts) => { calls.push(['openSettings', tab, opts]); return 'settings-' + (tab || 'general'); },
          openAboutDialog: () => { calls.push(['openAboutDialog']); return 'about-opened'; },
          openHelpMenu: () => { calls.push(['openHelpMenu']); return 'help-opened'; },
        }));
      }
    }
  };

  const stubCode = [
    extractFunc(appSrc, 'function _llmMod()'),
    extractFunc(appSrc, 'function _callLlmAsync(fn, args)'),
    extractFunc(appSrc, 'async function startLlmTask(opts)'),
    extractFunc(appSrc, 'function cancelLlmTask(reqId, opts)'),
    extractFunc(appSrc, 'function openInlinePromptBar(opts)'),
    extractFunc(appSrc, 'function openCommandBar(mode)'),
    'const openCliFilterBar = openCommandBar;',
    extractFunc(appSrc, 'async function openSettings(initialTab, options)'),
    extractFunc(appSrc, 'async function openAboutDialog()'),
    'const openAboutModal = openAboutDialog;',
    extractFunc(appSrc, 'async function openHelpMenu()'),
    'const toggleHelpMenu = openHelpMenu;',
    'this.startLlmTask = startLlmTask;',
    'this.cancelLlmTask = cancelLlmTask;',
    'this.openInlinePromptBar = openInlinePromptBar;',
    'this.openCommandBar = openCommandBar;',
    'this.openCliFilterBar = openCliFilterBar;',
    'this.openSettings = openSettings;',
    'this.openAboutDialog = openAboutDialog;',
    'this.openAboutModal = openAboutModal;',
    'this.openHelpMenu = openHelpMenu;',
    'this.toggleHelpMenu = toggleHelpMenu;',
  ].join('\n');

  vm.runInNewContext(stubCode, sandbox);

  // cancelLlmTask before load is a safe no-op returning false
  assert.strictEqual(sandbox.cancelLlmTask('req_0'), false);
  assert.strictEqual(deferredLoadCalls, 0);

  // First invocation of openInlinePromptBar loads deferred modules on demand
  assert.strictEqual(await sandbox.openInlinePromptBar({ mode: 'rewrite' }), 'ask-opened');
  assert.strictEqual(deferredLoadCalls, 1);

  // Subsequent LLM/Ask/Command calls invoke the registered module directly
  assert.strictEqual(sandbox.openCommandBar('cli'), 'cmd-cli');
  assert.strictEqual(sandbox.openCliFilterBar('ai'), 'cmd-ai');
  assert.deepStrictEqual(await sandbox.startLlmTask({ kind: 'ask' }), { ok: true, id: 'req_1' });
  assert.strictEqual(sandbox.cancelLlmTask('req_1', { reason: 'user' }), true);

  // Settings / About / Help stubs forward cleanly
  assert.strictEqual(await sandbox.openSettings('model', { scrollTo: 'cfg-pii-mask-box' }), 'settings-model');
  assert.strictEqual(await sandbox.openAboutDialog(), 'about-opened');
  assert.strictEqual(await sandbox.openAboutModal(), 'about-opened');
  assert.strictEqual(await sandbox.openHelpMenu(), 'help-opened');
  assert.strictEqual(await sandbox.toggleHelpMenu(), 'help-opened');

  assert.strictEqual(calls.length, 10, `expected 10 forwarded stub calls, got ${calls.length}`);
  console.log('PASS: Lazy UI entry stubs (Ask/Command/LLM/Settings/About/Help) load deferred modules and forward calls.');
}

function testBuildRsAndIndexHtmlAlignment() {
  const deferredBlockMatch = buildRs.match(/const DEFERRED_BOOT_JS:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/);
  assert.ok(deferredBlockMatch, 'build.rs must declare DEFERRED_BOOT_JS');
  const deferredList = deferredBlockMatch[1];

  for (const script of [
    'js/a11y.js',
    'js/task_manager.js',
    'js/rpc_bridge.js',
    'js/deferred_llm_bars.js',
    'js/deferred_settings_help.js',
    'js/deferred_rpc.js',
  ]) {
    assert.ok(deferredList.includes(`"${script}"`), `DEFERRED_BOOT_JS in build.rs must include ${script}`);
  }

  for (const script of [
    'js/deferred_llm_bars.js',
    'js/deferred_settings_help.js',
    'js/deferred_rpc.js',
  ]) {
    assert.match(
      indexHtml,
      new RegExp(`<script\\s+defer\\s+src="${script.replace(/\./g, '\\.')}(\\?[^"]*)?"></script>`),
      `index.html must include <script defer src="${script}"> for browser dev serving`
    );
  }
  console.log('PASS: build.rs DEFERRED_BOOT_JS and frontend/index.html deferred script tags are aligned.');
}

function createMinimalDomNode(id, doc, opts = {}) {
  const attrs = Object.assign({}, opts.attrs || {});
  const listeners = new Map();
  const children = [];
  const node = {
    id,
    tagName: (opts.tagName || 'DIV').toUpperCase(),
    nodeType: 1,
    dataset: {},
    style: {},
    textContent: opts.textContent || '',
    innerHTML: '',
    title: '',
    offsetWidth: opts.offsetWidth || 0,
    disabled: false,
    ownerDocument: doc,
    parentNode: null,
    children,
    classList: createMockClassList(opts.classes || []),
    getAttribute: (k) => (k in attrs ? String(attrs[k]) : null),
    setAttribute: (k, v) => { attrs[k] = String(v); },
    hasAttribute: (k) => k in attrs,
    removeAttribute: (k) => { delete attrs[k]; },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      if (listeners.has(type)) listeners.get(type).delete(fn);
    },
    dispatchEvent: (type, ev = {}) => {
      const e = Object.assign({ type, target: node, preventDefault() {}, stopPropagation() {} }, ev);
      if (type === 'click' && typeof node.onclick === 'function') {
        node.onclick(e);
      }
      if (listeners.has(type)) {
        for (const fn of Array.from(listeners.get(type))) fn(e);
      }
      return e;
    },
    listenerCount: (type) => (listeners.has(type) ? listeners.get(type).size : 0),
    getBoundingClientRect: () => opts.rect || { left: 10, right: 110, top: 560, bottom: 584, width: 100, height: 24 },
    focus: () => { doc.activeElement = node; },
    contains: (other) => other === node || children.some((c) => c === other || (c.contains && c.contains(other))),
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (sel && sel.includes('button')) return children.filter((c) => c.tagName === 'BUTTON');
      return [];
    },
    appendChild: (child) => {
      child.parentNode = node;
      children.push(child);
      return child;
    },
  };
  return node;
}

function createBundledDeferredDom() {
  const byId = new Map();
  const docListeners = new Map();
  const doc = {
    readyState: 'complete',
    activeElement: null,
    head: {},
    body: null,
    documentElement: null,
    getElementById: (id) => byId.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      if (docListeners.has(type)) docListeners.get(type).delete(fn);
    },
    dispatchEvent: (type, ev = {}) => {
      const e = Object.assign({ type, target: doc.activeElement || doc.body, preventDefault() {}, stopPropagation() {} }, ev);
      if (docListeners.has(type)) {
        for (const fn of Array.from(docListeners.get(type))) fn(e);
      }
      return e;
    },
    register: (el) => {
      if (el && el.id) byId.set(el.id, el);
      return el;
    },
  };
  doc.body = createMinimalDomNode('body', doc, { tagName: 'BODY' });
  doc.documentElement = createMinimalDomNode('html', doc, { tagName: 'HTML' });
  doc.activeElement = doc.body;
  return doc;
}

async function testDeferredTaskManagerHydratorAndBottomLayout() {
  const taskManagerSrc = fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'task_manager.js'), 'utf8');
  const a11ySrc = fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'a11y.js'), 'utf8');

  const deferredBootStart = appSrc.indexOf('  let deferredBootJsPromise = null;');
  const deferredBootEnd = appSrc.indexOf('\n  // 35 on-demand idle feature scripts', deferredBootStart);
  assert.ok(deferredBootStart > 0 && deferredBootEnd > deferredBootStart, 'must locate deferred boot init block in app.js');
  const deferredBootBlock = appSrc.slice(deferredBootStart, deferredBootEnd);

  const hydratorStart = appSrc.indexOf('  let boundTaskManagerInstance = null;');
  const hydratorEnd = appSrc.indexOf('\n  const modalHydrationPromises = new Map();', hydratorStart);
  assert.ok(hydratorStart > 0 && hydratorEnd > hydratorStart, 'must locate bindTaskManagerPanelHydrator block in app.js');
  const hydratorBlock = appSrc.slice(hydratorStart, hydratorEnd) + '\nbindTaskManagerPanelHydrator();';

  const scheduleFnSrc = extractFunc(appSrc, 'function scheduleDeferredBootScripts()');

  async function runScenario(triggerKind) {
    const doc = createBundledDeferredDom();
    const statTasks = doc.register(createMinimalDomNode('stat-tasks', doc, {
      tagName: 'BUTTON',
      attrs: { 'aria-expanded': 'false' }
    }));
    doc.register(createMinimalDomNode('stat-tasks-count', doc, { tagName: 'SPAN' }));

    const bottomRegistrations = new Map();
    const bottomNotifyOpens = [];
    const bottomLayout = {
      register: (id, spec) => bottomRegistrations.set(id, spec),
      notifyOpen: (id) => bottomNotifyOpens.push(id),
      notifyClose: () => {},
      getBottomInset: () => 28,
      recalculate: () => {},
    };

    const hydrateCalls = [];
    let loadScriptCalls = 0;
    const winListeners = new Map();

    const sandbox = {
      console,
      Promise,
      Set,
      Map,
      Array,
      Object,
      String,
      Number,
      Boolean,
      Math,
      Date,
      RegExp,
      Error,
      setTimeout: () => 0,
      clearTimeout: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      requestAnimationFrame: () => 0,
      document: doc,
      BOOT_POLICY: { deferredScriptDelayMs: 3000 },
      deferredMenusHydrated: false,
      config: { shortcuts: { focusChrome: 'F6' } },
      formatShortcutForDisplay: (s) => s,
      initChromeOverlay: () => {},
      initBottomLayout: () => {},
      initImmersiveExit: () => {},
      notifyTabOverflow: () => {},
      makeAskBarFade: () => {},
      makeCliBarFade: () => {},
      ensureDeferredBootCss: () => Promise.resolve(),
      ensureDeferredBoot: () => Promise.all([sandbox.ensureDeferredBootCss(), sandbox.ensureDeferredBootScripts()]),
      ensureModalHydrated: async (modalId, partialPath) => {
        hydrateCalls.push({ modalId, partialPath });
        if (!doc.getElementById(modalId)) {
          const panel = doc.register(createMinimalDomNode(modalId, doc, { classes: ['hidden'] }));
          const closeBtn = doc.register(createMinimalDomNode('btn-tasks-close', doc, { tagName: 'BUTTON' }));
          const clearBtn = doc.register(createMinimalDomNode('btn-tasks-clear-history', doc, { tagName: 'BUTTON' }));
          const listEl = doc.register(createMinimalDomNode('tasks-panel-list', doc));
          doc.register(createMinimalDomNode('tasks-active-count', doc, { tagName: 'SPAN' }));
          panel.appendChild(closeBtn);
          panel.appendChild(clearBtn);
          panel.appendChild(listEl);
        }
        return doc.getElementById(modalId);
      },
      loadScript: async (url) => {
        loadScriptCalls++;
        assert.strictEqual(url, '/__boot_deferred.js');
        sandbox.window.ChromeOverlay = { bottomLayout };
        vm.runInContext(a11ySrc, ctx);
        vm.runInContext(taskManagerSrc, ctx);
      },
      innerWidth: 1024,
      innerHeight: 600,
      addEventListener: (type, fn) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
      },
      removeEventListener: (type, fn) => {
        if (winListeners.has(type)) winListeners.get(type).delete(fn);
      },
      __bootDeferredURL: '/__boot_deferred.js',
      __bootDeferredJSLoaded: false,
      __bootDeferredCSS: '',
      __bootDeferredCSSLoaded: true,
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    const ctx = vm.createContext(sandbox);

    vm.runInContext([
      deferredBootBlock,
      hydratorBlock,
      scheduleFnSrc,
      'this.ensureDeferredBootScripts = ensureDeferredBootScripts;',
      'this.onDeferredBootScriptsLoaded = onDeferredBootScriptsLoaded;',
      'this.bindTaskManagerPanelHydrator = bindTaskManagerPanelHydrator;',
      'this.scheduleDeferredBootScripts = scheduleDeferredBootScripts;',
    ].join('\n'), ctx);

    // Bundled startup: TaskManager is not loaded yet, so top-level bind returned false
    assert.strictEqual(sandbox.window.TaskManager, undefined, 'TaskManager must be undefined before deferred boot');
    assert.strictEqual(doc.getElementById('running-tasks-panel'), null, '#running-tasks-panel must not exist before hydration');

    sandbox.scheduleDeferredBootScripts();

    if (triggerKind === 'click') {
      statTasks.dispatchEvent('click');
    } else {
      doc.dispatchEvent('keydown', { altKey: true, ctrlKey: false, metaKey: false, key: 't', code: 'KeyT' });
    }

    // Flush microtasks for loadScript -> onDeferredBootScriptsLoaded -> togglePanel -> ensureModalHydrated -> showPanel
    for (let i = 0; i < 10; i++) await Promise.resolve();

    assert.strictEqual(loadScriptCalls, 1, `${triggerKind}: deferred bundle must load on first trigger`);
    assert.strictEqual(hydrateCalls.length, 1, `${triggerKind}: running-tasks-panel must hydrate on first trigger`);
    assert.deepStrictEqual(hydrateCalls[0], {
      modalId: 'running-tasks-panel',
      partialPath: 'partials/running-tasks-panel.html',
    });

    const panel = doc.getElementById('running-tasks-panel');
    assert.ok(panel, `${triggerKind}: #running-tasks-panel must exist after hydration`);
    assert.strictEqual(panel.classList.contains('hidden'), false, `${triggerKind}: #running-tasks-panel must open on first attempt`);
    assert.strictEqual(statTasks.getAttribute('aria-expanded'), 'true', `${triggerKind}: #stat-tasks aria-expanded must be true`);

    const reg = bottomRegistrations.get('running-tasks-panel');
    assert.ok(reg, `${triggerKind}: running-tasks-panel must register with ChromeOverlay.bottomLayout`);
    assert.strictEqual(reg.group, 'right-popover', `${triggerKind}: running-tasks-panel must register in right-popover group`);
    assert.ok(bottomNotifyOpens.includes('running-tasks-panel'), `${triggerKind}: bottomLayout.notifyOpen must be called`);

    // Second Alt+T closes the panel cleanly
    if (triggerKind === 'alt-t') {
      doc.dispatchEvent('keydown', { altKey: true, ctrlKey: false, metaKey: false, key: 't', code: 'KeyT' });
      assert.strictEqual(panel.classList.contains('hidden'), true, 'second Alt+T must close #running-tasks-panel');
    }

    // Idempotency: re-running bindTaskManagerPanelHydrator must not call setPanelHydrator again
    let extraSetCalls = 0;
    const origSet = sandbox.window.TaskManager.setPanelHydrator;
    sandbox.window.TaskManager.setPanelHydrator = (fn) => { extraSetCalls++; return origSet(fn); };
    assert.strictEqual(sandbox.bindTaskManagerPanelHydrator(), true);
    assert.strictEqual(extraSetCalls, 0, 'bindTaskManagerPanelHydrator must be idempotent for the same TaskManager instance');
  }

  await runScenario('click');
  await runScenario('alt-t');
  console.log('PASS: Deferred TaskManager hydrator wires in onDeferredBootScriptsLoaded() and opens #running-tasks-panel on first click/Alt+T.');
}

async function testDeferredStatusOverflowA11yUpgrade() {
  const a11ySrc = fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'a11y.js'), 'utf8');

  const deferredBootStart = appSrc.indexOf('  let deferredBootJsPromise = null;');
  const deferredBootEnd = appSrc.indexOf('\n  // 35 on-demand idle feature scripts', deferredBootStart);
  const deferredBootBlock = appSrc.slice(deferredBootStart, deferredBootEnd);

  const overflowStart = appSrc.indexOf('  let statusOverflowController = null;');
  const overflowEnd = appSrc.indexOf('\n  // External Agent / Slot config management', overflowStart);
  assert.ok(overflowStart > 0 && overflowEnd > overflowStart, 'must locate statusOverflowController block in app.js');
  const overflowBlock = appSrc.slice(overflowStart, overflowEnd);

  function createOverflowSandbox() {
    const doc = createBundledDeferredDom();
    const statOverflowBtn = doc.register(createMinimalDomNode('stat-overflow-btn', doc, {
      tagName: 'BUTTON',
      attrs: { 'aria-expanded': 'false' },
      rect: { left: 320, right: 360, top: 572, bottom: 596, width: 40, height: 24 }
    }));
    const statusOverflowMenu = doc.register(createMinimalDomNode('status-overflow-menu', doc, {
      classes: ['hidden'],
      offsetWidth: 180,
      rect: { left: 180, right: 360, top: 440, bottom: 560, width: 180, height: 120 }
    }));
    const menuActionBtn = doc.register(createMinimalDomNode('overflow-action-1', doc, {
      tagName: 'BUTTON',
      rect: { left: 190, right: 260, top: 450, bottom: 474, width: 70, height: 24 }
    }));
    statusOverflowMenu.appendChild(menuActionBtn);

    const winListeners = new Map();
    const notifyOpenCalls = [];
    const notifyCloseCalls = [];
    let renderCalls = 0;

    const sandbox = {
      console,
      Promise,
      Set,
      Map,
      Array,
      Object,
      String,
      Number,
      Boolean,
      Math,
      Date,
      RegExp,
      Error,
      setTimeout: () => 0,
      clearTimeout: () => {},
      requestAnimationFrame: () => 0,
      document: doc,
      statOverflowBtn,
      statusOverflowMenu,
      NARROW_CHROME_BREAKPOINT: 760,
      deferredMenusHydrated: false,
      config: { shortcuts: { focusChrome: 'F6' } },
      formatShortcutForDisplay: (s) => s,
      initChromeOverlay: () => {},
      initBottomLayout: () => {},
      initImmersiveExit: () => {},
      notifyTabOverflow: () => {},
      makeAskBarFade: () => {},
      makeCliBarFade: () => {},
      syncFloatingToastOffset: () => {},
      renderStatusOverflowMenu: () => { renderCalls++; },
      getBottomLayout: () => (sandbox.window.__bootDeferredJSLoaded ? {
        getBottomInset: () => 28,
        notifyOpen: (id) => notifyOpenCalls.push(id),
        notifyClose: (id) => notifyCloseCalls.push(id),
      } : null),
      loadScript: async () => {
        vm.runInContext(a11ySrc, ctx);
      },
      innerWidth: 520,
      innerHeight: 600,
      addEventListener: (type, fn) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
      },
      removeEventListener: (type, fn) => {
        if (winListeners.has(type)) winListeners.get(type).delete(fn);
      },
      __bootDeferredURL: '/__boot_deferred.js',
      __bootDeferredJSLoaded: false,
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    const ctx = vm.createContext(sandbox);

    vm.runInContext([
      deferredBootBlock,
      overflowBlock,
      'this.ensureDeferredBootScripts = ensureDeferredBootScripts;',
      'this.onDeferredBootScriptsLoaded = onDeferredBootScriptsLoaded;',
      'this.bindStatusOverflowPopover = bindStatusOverflowPopover;',
      'this.getController = () => statusOverflowController;',
      'this.getFallbackResize = () => onFallbackStatusOverflowResize;',
    ].join('\n'), ctx);

    return {
      doc,
      sandbox,
      statOverflowBtn,
      statusOverflowMenu,
      menuActionBtn,
      winListeners,
      notifyOpenCalls,
      notifyCloseCalls,
      getRenderCalls: () => renderCalls,
    };
  }

  // Case 1: Deferred boot finishes before user opens #status-overflow-menu
  {
    const h = createOverflowSandbox();
    assert.strictEqual(typeof h.statOverflowBtn.onclick, 'function', 'fallback onclick must be attached before A11y loads');
    assert.strictEqual(h.sandbox.getController(), null, 'statusOverflowController must be null before A11y loads');

    await h.sandbox.ensureDeferredBootScripts();

    assert.strictEqual(h.statOverflowBtn.onclick, null, 'fallback onclick must be cleared once A11y.bindPopover binds');
    assert.ok(h.sandbox.getController(), 'statusOverflowController must be bound after deferred boot');
    assert.strictEqual(h.statOverflowBtn.listenerCount('click'), 1, 'exactly one A11y click listener must be attached');

    // Re-running bindStatusOverflowPopover must be idempotent
    assert.strictEqual(h.sandbox.bindStatusOverflowPopover(), true);
    assert.strictEqual(h.statOverflowBtn.listenerCount('click'), 1, 'idempotent re-bind must not attach duplicate click listeners');

    // Clicking trigger opens once via A11y.bindPopover and moves focus inside popover
    h.statOverflowBtn.dispatchEvent('click');
    assert.strictEqual(h.statusOverflowMenu.classList.contains('hidden'), false, 'clicking trigger must open status overflow menu');
    assert.strictEqual(h.statOverflowBtn.getAttribute('aria-expanded'), 'true');
    assert.strictEqual(h.doc.activeElement, h.menuActionBtn, 'A11y popover must focus first control on open');

    // Pressing Escape closes the popover and restores focus to trigger
    h.doc.dispatchEvent('keydown', { key: 'Escape' });
    assert.strictEqual(h.statusOverflowMenu.classList.contains('hidden'), true, 'Escape must close status overflow menu');
    assert.strictEqual(h.statOverflowBtn.getAttribute('aria-expanded'), 'false');
    assert.strictEqual(h.doc.activeElement, h.statOverflowBtn, 'Escape must restore focus to #stat-overflow-btn');
    assert.ok(h.notifyCloseCalls.includes('status-overflow-menu'), 'onClose must notify bottomLayout');
  }

  // Case 2: User opens #status-overflow-menu via fallback BEFORE deferred boot completes
  {
    const h = createOverflowSandbox();
    h.statOverflowBtn.dispatchEvent('click');
    assert.strictEqual(h.statusOverflowMenu.classList.contains('hidden'), false, 'fallback click opens menu immediately');
    assert.ok(h.sandbox.getFallbackResize(), 'fallback resize listener attached while open before A11y loads');

    // Flush deferred boot triggered by notifyStatusOverflowOpen()
    for (let i = 0; i < 10; i++) await Promise.resolve();

    assert.strictEqual(h.statOverflowBtn.onclick, null, 'fallback onclick must be cleared after upgrade');
    assert.strictEqual(h.sandbox.getFallbackResize(), null, 'fallback resize listener must be detached after upgrade');
    assert.strictEqual(h.sandbox.getController().isOpen(), true, 'upgraded controller must sync open state');

    h.doc.dispatchEvent('keydown', { key: 'Escape' });
    assert.strictEqual(h.statusOverflowMenu.classList.contains('hidden'), true, 'Escape must close already-open upgraded menu');
    assert.strictEqual(h.doc.activeElement, h.statOverflowBtn, 'Escape must return focus to trigger');
  }

  console.log('PASS: #status-overflow-menu upgrades cleanly from onclick fallback to window.A11y.bindPopover after deferred boot.');
}

async function testPreLoadAiStatusBootstrapAndFallback() {
  const deferredLlmSrc = fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'deferred_llm_bars.js'), 'utf8');

  // Verify single source of truth: deferredHost exposes the helpers and deferred_llm_bars.js does not duplicate them.
  assert.ok(!/function\s+isLlmConfigured\s*\(/.test(deferredLlmSrc), 'deferred_llm_bars.js must not duplicate isLlmConfigured');
  assert.ok(!/function\s+isCloudEndpoint\s*\(/.test(deferredLlmSrc), 'deferred_llm_bars.js must not duplicate isCloudEndpoint');
  assert.ok(!/function\s+getActivePiiMaskConfig\s*\(/.test(deferredLlmSrc), 'deferred_llm_bars.js must not duplicate getActivePiiMaskConfig');
  assert.ok(!/const\s+LLM_KEY_HOSTS\s*=/.test(deferredLlmSrc), 'deferred_llm_bars.js must not duplicate LLM_KEY_HOSTS');
  const deferredHostStart = appSrc.indexOf('  var deferredHost = {');
  const deferredHostEnd = appSrc.indexOf('  if (typeof window !== \'undefined\') {', deferredHostStart);
  assert.ok(deferredHostStart > 0 && deferredHostEnd > deferredHostStart, 'must locate deferredHost object in app.js');
  const deferredHostBlock = appSrc.slice(deferredHostStart, deferredHostEnd);
  for (const name of ['isLlmConfigured', 'isCloudEndpoint', 'getActivePiiMaskConfig']) {
    assert.ok(deferredHostBlock.includes(name), `deferredHost in app.js must expose ${name}`);
  }

  const llmKeyHostsMatch = appSrc.match(/const LLM_KEY_HOSTS = \[[^\]]+\];/);
  assert.ok(llmKeyHostsMatch, 'app.js must define LLM_KEY_HOSTS');
  const deferredBootStart = appSrc.indexOf('  let deferredBootJsPromise = null;');
  const deferredBootEnd = appSrc.indexOf('\n  // 35 on-demand idle feature scripts', deferredBootStart);
  const deferredBootBlock = appSrc.slice(deferredBootStart, deferredBootEnd);

  const preLoadCode = [
    llmKeyHostsMatch[0],
    extractFunc(appSrc, 'function isLlmConfigured(showToast)'),
    extractFunc(appSrc, 'function isCloudEndpoint(cfg)'),
    extractFunc(appSrc, 'function getActivePiiMaskConfig()'),
    extractFunc(appSrc, 'function _llmMod()'),
    extractFunc(appSrc, 'function describeLlmFailure(e, c)'),
    extractFunc(appSrc, 'function refreshStatusAI()'),
    'let statusAiInitialized = false;',
    'let statusAiBootstrapHandler = null;',
    extractFunc(appSrc, 'function attachStatusAiBootstrap()'),
    deferredBootBlock,
    'this.isLlmConfigured = isLlmConfigured;',
    'this.isCloudEndpoint = isCloudEndpoint;',
    'this.getActivePiiMaskConfig = getActivePiiMaskConfig;',
    'this.describeLlmFailure = describeLlmFailure;',
    'this.refreshStatusAI = refreshStatusAI;',
    'this.attachStatusAiBootstrap = attachStatusAiBootstrap;',
    'this.ensureDeferredBootScripts = ensureDeferredBootScripts;',
    'this.onDeferredBootScriptsLoaded = onDeferredBootScriptsLoaded;',
  ].join('\n\n');

  const doc = createBundledDeferredDom();
  const statAi = doc.register(createMinimalDomNode('stat-ai', doc, { tagName: 'BUTTON', classes: ['status-ai-unset'] }));
  statAi.style = { setProperty() {}, removeProperty() {} };

  const openSettingsCalls = [];
  const ensureFeatureCalls = [];
  let statusAiOpenCalls = 0;
  let statusAiRefreshCalls = 0;

  const sandbox = {
    console,
    Promise,
    URL,
    String,
    Boolean,
    Array,
    Object,
    Math,
    Error,
    document: doc,
    deferredHost: { m: Object.create(null) },
    deferredMenusHydrated: false,
    config: {
      shortcuts: { focusChrome: 'F6' },
      text: { provider: 'syki-lite', baseUrl: 'syki-lite://local', model: 'syki-lite-v7', apiKey: '' },
    },
    formatShortcutForDisplay: (s) => s,
    t: (k) => k,
    showMessage: () => {},
    getActiveModelDownload: () => null,
    isPiiMaskActive: () => true,
    reopenAskBarForDownload: () => {},
    openSettings: (tab) => { openSettingsCalls.push(tab); },
    ensureFeature: async (feat) => {
      ensureFeatureCalls.push(feat);
      sandbox.window.StatusAI = {
        open: () => { statusAiOpenCalls++; },
        refresh: () => { statusAiRefreshCalls++; },
      };
    },
    initChromeOverlay: () => {},
    initBottomLayout: () => {},
    initImmersiveExit: () => {},
    notifyTabOverflow: () => {},
    makeAskBarFade: () => {},
    makeCliBarFade: () => {},
    loadScript: async () => {},
    __bootDeferredURL: '/__boot_deferred.js',
    __bootDeferredJSLoaded: false,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(preLoadCode, ctx);

  // 1. Pre-load local AI config paints local badge immediately (never stuck on status-ai-unset)
  sandbox.refreshStatusAI();
  assert.strictEqual(statAi.textContent, 'statAiLocal', 'pre-load refreshStatusAI must paint local badge for configured local model');
  assert.strictEqual(statAi.classList.contains('status-ai-unset'), false, 'status-ai-unset must be cleared for configured local model');
  assert.strictEqual(statAi.getAttribute('aria-haspopup'), 'dialog');
  assert.strictEqual(statAi.getAttribute('data-pii'), null);

  // 2. Pre-load cloud AI config paints cloud badge and data-pii="on"
  sandbox.config.text = { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-test' };
  sandbox.refreshStatusAI();
  assert.strictEqual(statAi.textContent, 'statAiCloud', 'pre-load refreshStatusAI must paint cloud badge for configured cloud model');
  assert.strictEqual(statAi.classList.contains('status-ai-unset'), false);
  assert.strictEqual(statAi.getAttribute('data-pii'), 'on');

  // 3. Pre-load click on #stat-ai with configured AI loads feature 'ai' and opens StatusAI instead of Settings
  sandbox.attachStatusAiBootstrap();
  statAi.dispatchEvent('click');
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.deepStrictEqual(ensureFeatureCalls, ['ai'], 'clicking #stat-ai with configured AI pre-load must call ensureFeature("ai")');
  assert.strictEqual(statusAiOpenCalls, 1, 'clicking #stat-ai with configured AI pre-load must open window.StatusAI');
  assert.strictEqual(openSettingsCalls.length, 0, 'clicking #stat-ai with configured AI pre-load must NOT open Settings');

  // 4. Pre-load click on #stat-ai with unconfigured AI still opens Settings('model')
  sandbox.window.StatusAI = undefined;
  sandbox.config.text = { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: '' };
  sandbox.refreshStatusAI();
  assert.strictEqual(statAi.textContent, 'statAiNotSet');
  assert.strictEqual(statAi.classList.contains('status-ai-unset'), true);
  statAi.dispatchEvent('click');
  for (let i = 0; i < 4; i++) await Promise.resolve();
  assert.deepStrictEqual(openSettingsCalls, ['model'], 'clicking #stat-ai when unconfigured must open Settings("model")');

  // 5. describeLlmFailure pre-load fallback returns { headline, detail, summary } with string summary
  const failure = sandbox.describeLlmFailure('connection refused', { baseUrl: 'https://api.openai.com/v1' });
  assert.strictEqual(failure.headline, 'connection refused');
  assert.strictEqual(failure.detail, '');
  assert.strictEqual(failure.summary, 'connection refused', 'describeLlmFailure pre-load fallback must include summary');

  // 6. onDeferredBootScriptsLoaded() calls refreshStatusAI() after /__boot_deferred.js loads
  const origRefresh = sandbox.refreshStatusAI;
  vm.runInContext('refreshStatusAI = () => { __refreshCalls++; };', ctx);
  sandbox.__refreshCalls = 0;
  sandbox.onDeferredBootScriptsLoaded();
  assert.strictEqual(sandbox.__refreshCalls, 1, 'onDeferredBootScriptsLoaded() must invoke refreshStatusAI()');
  assert.strictEqual(typeof origRefresh, 'function');
  assert.strictEqual(statusAiRefreshCalls, 0);

  console.log('PASS: Pre-load AI status, #stat-ai bootstrap click, describeLlmFailure fallback, and post-load refreshStatusAI work from app.js alone.');
}

(async () => {
  await testRpcProxyStubOnDemandLoad();
  await testLazyUiEntryStubsOnDemandLoad();
  await testDeferredTaskManagerHydratorAndBottomLayout();
  await testDeferredStatusOverflowA11yUpgrade();
  await testPreLoadAiStatusBootstrapAndFallback();
  testBuildRsAndIndexHtmlAlignment();
  console.log('deferred_boot_stubs_test: all assertions passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
