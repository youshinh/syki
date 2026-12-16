// Unit tests for frontend/js/ghost_diff.js:
// Verifies single-line getCoords shortcut, rAF-coalesced input refresh, skipping scrollHeight
// reads for edits strictly after the band's line, synchronous fallback without rAF, and band removal.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const GHOST_DIFF_SRC = fs.readFileSync(path.join(__dirname, 'ghost_diff.js'), 'utf8');

function createDomEnv(opts = {}) {
  const rafQueue = [];
  let nextRafId = 1;
  const cancelledRafs = [];
  const timeouts = new Map();
  let nextTimeoutId = 1;
  const intervals = new Map();
  let nextIntervalId = 1;

  function makeEl(tag) {
    const el = {
      tagName: String(tag || 'DIV').toUpperCase(),
      className: '',
      attrs: {},
      style: {
        props: {},
        setProperty(k, v) { this.props[k] = v; },
      },
      children: [],
      parentNode: null,
      setAttribute(k, v) { this.attrs[k] = String(v); },
      appendChild(child) {
        child.parentNode = el;
        el.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = el.children.indexOf(child);
        if (idx >= 0) el.children.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
    };
    return el;
  }

  const wrap = makeEl('div');
  const listeners = { scroll: [], input: [] };
  let scrollHeightReads = 0;
  let scrollHeightVal = opts.scrollHeight || 400;

  const editor = {
    value: opts.value || 'line 1\nANSWER\nline 3\nline 4',
    selectionStart: 0,
    selectionEnd: 0,
    scrollTop: 0,
    clientWidth: opts.clientWidth !== undefined ? opts.clientWidth : 600,
    parentElement: wrap,
    addEventListener(type, fn) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      if (!listeners[type]) return;
      const i = listeners[type].indexOf(fn);
      if (i >= 0) listeners[type].splice(i, 1);
    },
    dispatch(type) {
      (listeners[type] || []).slice().forEach((fn) => fn());
    },
    get scrollHeight() {
      scrollHeightReads++;
      return scrollHeightVal;
    },
    setScrollHeight(v) { scrollHeightVal = v; },
    getScrollHeightReads() { return scrollHeightReads; },
    resetScrollHeightReads() { scrollHeightReads = 0; },
  };

  const sandbox = {
    Math,
    Number,
    String,
    Array,
    Set,
    WeakMap,
    isFinite,
    isNaN,
    parseFloat,
    document: { createElement: makeEl },
    getComputedStyle: () => ({ position: 'relative', lineHeight: '22px', fontSize: '14px' }),
    setTimeout(fn) {
      const id = nextTimeoutId++;
      timeouts.set(id, fn);
      return id;
    },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval(fn) {
      const id = nextIntervalId++;
      intervals.set(id, fn);
      return id;
    },
    clearInterval(id) { intervals.delete(id); },
  };
  if (opts.withRaf !== false) {
    sandbox.requestAnimationFrame = (fn) => {
      const id = nextRafId++;
      rafQueue.push({ id, fn });
      return id;
    };
    sandbox.cancelAnimationFrame = (id) => {
      cancelledRafs.push(id);
      const i = rafQueue.findIndex((item) => item.id === id);
      if (i >= 0) rafQueue.splice(i, 1);
    };
  }
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(GHOST_DIFF_SRC, sandbox);

  return {
    GhostDiff: sandbox.GhostDiff,
    editor,
    wrap,
    listeners,
    rafQueue,
    cancelledRafs,
    flushRaf() {
      const batch = rafQueue.splice(0, rafQueue.length);
      batch.forEach((item) => item.fn());
      return batch.length;
    },
  };
}

// 1. Single-line shortcut skips second getCoords call when text fits on one row; multi-line calls twice
{
  const env = createDomEnv({ value: 'hello\nshort answer\nworld', clientWidth: 600 });
  const calls = [];
  const getCoords = (pos) => {
    calls.push(pos);
    return { top: 22, left: 10 };
  };

  const start = env.editor.value.indexOf('short answer');
  const ok = env.GhostDiff.flash(env.editor, start, start + 'short answer'.length, { getCoords, lineHeight: 22 });
  assert.strictEqual(ok, true);
  assert.strictEqual(calls.length, 1, 'single-line short text should call getCoords once');
  assert.strictEqual(env.wrap.children.length, 1);
  assert.strictEqual(env.wrap.children[0].style.top, '22px');
  assert.strictEqual(env.wrap.children[0].style.height, '22px');
  env.GhostDiff.clear(env.editor);

  // Multi-line text must still call getCoords for both start and end
  calls.length = 0;
  env.editor.value = 'hello\nline A\nline B\nworld';
  const mStart = env.editor.value.indexOf('line A');
  const mEnd = mStart + 'line A\nline B'.length;
  const okMulti = env.GhostDiff.flash(env.editor, mStart, mEnd, {
    getCoords: (pos) => {
      calls.push(pos);
      return { top: pos === mStart ? 22 : 44, left: 10 };
    },
    lineHeight: 22,
  });
  assert.strictEqual(okMulti, true);
  assert.strictEqual(calls.length, 2, 'multi-line text must measure both start and end');
  assert.strictEqual(env.wrap.children[0].style.height, '44px');
  env.GhostDiff.clear(env.editor);
}

// 2. input events coalesce into one rAF and do not read editor.scrollHeight synchronously
{
  const env = createDomEnv({ value: 'head\nANSWER\ntail line 1\ntail line 2', clientWidth: 600 });
  const start = env.editor.value.indexOf('ANSWER');
  env.GhostDiff.flash(env.editor, start, start + 6, {
    getCoords: () => ({ top: 22, left: 10 }),
    lineHeight: 22,
  });
  env.editor.resetScrollHeightReads();

  // Typing strictly after the band's line across multiple keystrokes in one frame
  env.editor.value = 'head\nANSWER\ntail line 1a\ntail line 2';
  env.editor.selectionStart = env.editor.selectionEnd = env.editor.value.indexOf('1a') + 2;
  env.editor.dispatch('input');
  env.editor.value = 'head\nANSWER\ntail line 1ab\ntail line 2';
  env.editor.selectionStart = env.editor.selectionEnd = env.editor.value.indexOf('1ab') + 3;
  env.editor.dispatch('input');

  assert.strictEqual(env.editor.getScrollHeightReads(), 0, 'input handler must not read scrollHeight synchronously');
  assert.strictEqual(env.rafQueue.length, 1, 'multiple input events coalesce into a single rAF');

  env.flushRaf();
  assert.strictEqual(env.editor.getScrollHeightReads(), 0, 'edit strictly after band line skips scrollHeight read');
  assert.strictEqual(env.wrap.children.length, 1, 'band stays visible');

  // Deleting the marked text removes the band on rAF and releases listeners
  env.editor.value = 'head\nDELETED\ntail line 1ab\ntail line 2';
  env.editor.selectionStart = env.editor.selectionEnd = 5;
  env.editor.dispatch('input');
  env.flushRaf();
  assert.strictEqual(env.wrap.children.length, 0, 'band removed when marked text disappears');
  assert.strictEqual(env.listeners.input.length, 0, 'input listener released when no bands remain');
}

// 3. clear() cancels any pending rAF callback
{
  const env = createDomEnv({ value: 'a\nBAND\nb', clientWidth: 600 });
  const start = env.editor.value.indexOf('BAND');
  env.GhostDiff.flash(env.editor, start, start + 4, {
    getCoords: () => ({ top: 22, left: 10 }),
    lineHeight: 22,
  });
  env.editor.dispatch('input');
  assert.strictEqual(env.rafQueue.length, 1);
  env.GhostDiff.clear(env.editor);
  assert.strictEqual(env.rafQueue.length, 0, 'clear() cancels queued rAF');
  assert.strictEqual(env.cancelledRafs.length, 1);
}

// 4. Non-browser environment without requestAnimationFrame executes refresh synchronously
{
  const env = createDomEnv({ value: 'top\nMARKED\nbottom', clientWidth: 600, withRaf: false });
  const start = env.editor.value.indexOf('MARKED');
  env.GhostDiff.flash(env.editor, start, start + 6, {
    getCoords: () => ({ top: 22, left: 10 }),
    lineHeight: 22,
  });
  assert.strictEqual(env.wrap.children.length, 1);
  env.editor.value = 'top\nGONE\nbottom';
  env.editor.dispatch('input');
  assert.strictEqual(env.wrap.children.length, 0, 'synchronous fallback removes band immediately when rAF is absent');
}

console.log('PASS: ghost_diff_test (all assertions passed)');
