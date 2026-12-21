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

(async () => {
  await testRpcProxyStubOnDemandLoad();
  await testLazyUiEntryStubsOnDemandLoad();
  testBuildRsAndIndexHtmlAlignment();
  console.log('deferred_boot_stubs_test: all assertions passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
