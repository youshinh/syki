// Unit tests for pre-paint preload hooks (early_key_hook.js, boot_look.js, ext_css_init.js)
// under both WebView2 AddScriptToExecuteOnDocumentCreated timing (head/body initially null)
// and direct browser serving timing (head/body already present).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const earlyKeySrc = fs.readFileSync(path.join(__dirname, 'early_key_hook.js'), 'utf8');
const bootLookSrc = fs.readFileSync(path.join(__dirname, 'boot_look.js'), 'utf8');
const extCssSrc = fs.readFileSync(path.join(__dirname, 'ext_css.js'), 'utf8');
const extCssInitSrc = fs.readFileSync(path.join(__dirname, 'ext_css_init.js'), 'utf8');

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    contains: (c) => set.has(c),
    toArray: () => [...set],
  };
}

// 1. early_key_hook.js captures printable keys, Ctrl+N, Ctrl+Shift+R, and is idempotent
{
  const listeners = new Map();
  const win = {
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    removeEventListener: (ev, fn) => {
      const list = listeners.get(ev) || [];
      listeners.set(ev, list.filter((f) => f !== fn));
    },
  };
  const ctx = vm.createContext({ window: win });
  vm.runInContext(earlyKeySrc, ctx);
  // Second run must be a no-op (idempotent)
  vm.runInContext(earlyKeySrc, ctx);
  assert.equal((listeners.get('keydown') || []).length, 1, 'early_key_hook must install only one keydown listener');

  const dispatch = (e) => {
    const ev = Object.assign({ preventDefault() { this.defaultPrevented = true; } }, e);
    for (const fn of (listeners.get('keydown') || [])) fn(ev);
    return ev;
  };
  dispatch({ key: 'h' });
  dispatch({ key: 'i' });
  const newTabEv = dispatch({ ctrlKey: true, key: 'n', code: 'KeyN' });
  const voiceEv = dispatch({ ctrlKey: true, shiftKey: true, key: 'R', code: 'KeyR' });

  assert.deepEqual([...win.__earlyKeys], ['h', 'i']);
  assert.equal(win.__earlyPendingNewTab, true);
  assert.equal(newTabEv.defaultPrevented, true);
  assert.equal(win.__earlyPendingVoice, true);
  assert.equal(voiceEv.defaultPrevented, true);

  win.__cleanupEarlyKey();
  assert.equal((listeners.get('keydown') || []).length, 0, '__cleanupEarlyKey must remove listener');
}

// 2. boot_look.js under WebView2 document-created preload timing (document.body initially null)
{
  let observerCb = null;
  let disconnected = false;
  class FakeMutationObserver {
    constructor(cb) { observerCb = cb; }
    observe() {}
    disconnect() { disconnected = true; }
  }
  const docEl = { classList: makeClassList() };
  const bodyEl = { classList: makeClassList(['dark-theme', 'theme-olive']) };
  const doc = {
    documentElement: null,
    body: null,
    addEventListener() {},
  };
  const win = {};
  const ctx = vm.createContext({
    window: win,
    document: doc,
    localStorage: { getItem: (k) => (k === 'syki_look' ? 'paper|vermilion|hc' : null) },
    MutationObserver: FakeMutationObserver,
  });
  vm.runInContext(bootLookSrc, ctx);
  assert.equal(win.__sykiBootLookApplied, undefined, 'must wait until document.body exists');
  assert.ok(typeof observerCb === 'function', 'must register MutationObserver when body is null');

  // Simulate <html> parsed, then <body> parsed before first paint
  doc.documentElement = docEl;
  observerCb();
  assert.equal(docEl.classList.contains('look-paper'), true, 'look-paper applied to <html> as soon as available');
  assert.equal(disconnected, false, 'observer stays active until <body> appears');

  doc.body = bodyEl;
  observerCb();
  assert.equal(bodyEl.classList.contains('look-paper'), true);
  assert.equal(bodyEl.classList.contains('theme-olive'), false);
  assert.equal(bodyEl.classList.contains('theme-vermilion'), true);
  assert.equal(bodyEl.classList.contains('high-contrast'), true);
  assert.equal(disconnected, true, 'observer must disconnect immediately after applying look to <body>');
  assert.equal(win.__sykiBootLookApplied, true);
}

// 3. ext_css_init.js under WebView2 document-created preload timing (document.head initially null)
{
  let observerCb = null;
  let disconnected = false;
  class FakeMutationObserver {
    constructor(cb) { observerCb = cb; }
    observe() {}
    disconnect() { disconnected = true; }
  }
  const appended = [];
  const headEl = { appendChild: (el) => appended.push(el) };
  const doc = {
    head: null,
    getElementById: () => null,
    createElement: (tag) => ({ tagName: tag.toUpperCase(), attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } }),
    addEventListener() {},
  };
  const win = { __sykiPreload: { ext: { hasUserCss: true, safeMode: false } } };
  const ctx = vm.createContext({
    window: win,
    document: doc,
    MutationObserver: FakeMutationObserver,
  });
  vm.runInContext(`${extCssSrc}\n${extCssInitSrc}`, ctx);
  assert.equal(appended.length, 0, 'must not append before document.head exists');
  assert.ok(typeof observerCb === 'function', 'must register MutationObserver when head is null');

  doc.head = headEl;
  observerCb();
  assert.equal(appended.length, 1, 'must inject user.css link as soon as document.head appears');
  assert.equal(appended[0].id, 'syki-user-css');
  assert.equal(appended[0].href, '/__ext/r/1/user.css');
  assert.equal(disconnected, true, 'observer must disconnect after initUserCss runs');
}

console.log('PASS: prepaint_preload_hooks_test (early_key_hook, boot_look, ext_css_init preload timing verified)');
