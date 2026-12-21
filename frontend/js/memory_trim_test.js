// Unit tests for active-session scheduleMemoryTrim and triggerMemoryTrimNow in frontend/js/app.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function extractMemoryTrimBlock(src) {
  const start = src.indexOf('// --- Autonomous Memory Reclaimer');
  const end = src.indexOf('// Per-tab undo/redo history manager (js/tab_undo_history.js).');
  assert.ok(start >= 0 && end > start, 'Could not locate Autonomous Memory Reclaimer block in app.js');
  return src.slice(start, end);
}

function makeHarness(opts = {}) {
  let now = 10000;
  let nextTimerId = 1;
  const timers = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
  const calls = {
    imgClear: 0,
    mirrorClear: 0,
    agentTrim: 0,
    undoTrim: [],
    previewClear: [],
    backendTrim: 0,
  };

  const doc = {
    hidden: !!opts.hidden,
    addEventListener(type, fn) {
      docListeners.set(type, fn);
    },
  };

  let recording = !!opts.recording;
  const ctx = {
    Date: { now: () => now },
    document: doc,
    window: null,
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    htmlPreviewImgCache: { clear() { calls.imgClear++; } },
    charMirrors: {},
    clearCharPixelMirrorTexts() { calls.mirrorClear++; },
    agentBridge: { trimIdleMemory() { calls.agentTrim++; } },
    tabUndoHistory: {
      trimIdleMemory(arg) { calls.undoTrim.push(arg); },
    },
    activeTabId: opts.activeTabId || 'tab-1',
    isSplitMode: !!opts.isSplitMode,
    secondaryViewMode: opts.secondaryViewMode || 'editor',
    secondaryTabId: opts.secondaryTabId || 'tab-2',
    isPreviewMode: false,
    previewPane: { childNodes: [{}] },
    secondaryPreviewPane: { childNodes: [] },
    clearHiddenPreviewPane(el) { calls.previewClear.push(el); },
  };
  ctx.window = {
    VoiceInput: { isRecording: () => recording },
    backend: { trimMemory() { calls.backendTrim++; } },
    addEventListener(type, fn) {
      winListeners.set(type, fn);
    },
  };

  const block = extractMemoryTrimBlock(appSrc) +
    '\n;globalThis.__exports = { scheduleMemoryTrim, triggerMemoryTrimNow };';
  vm.runInNewContext(block, ctx);

  return {
    exports: ctx.__exports,
    calls,
    timers,
    setRecording(v) { recording = v; },
    setHidden(v) { doc.hidden = v; },
    advanceClock(ms) { now += ms; },
    flushTimers() {
      const list = Array.from(timers.entries());
      timers.clear();
      for (const [, t] of list) {
        t.fn();
      }
    },
    emitVisibility() {
      const fn = docListeners.get('visibilitychange');
      if (fn) fn();
    },
    emitFocus() {
      const fn = winListeners.get('focus');
      if (fn) fn();
    },
  };
}

// 1. Active-session scheduleMemoryTrim executes triggerMemoryTrimNow while document.hidden === false
{
  const h = makeHarness({ hidden: false, recording: false, activeTabId: 'tab-active', isSplitMode: true, secondaryViewMode: 'editor', secondaryTabId: 'tab-sec' });
  h.exports.scheduleMemoryTrim(1000);
  assert.strictEqual(h.timers.size, 1);
  h.flushTimers();
  assert.strictEqual(h.calls.imgClear, 1);
  assert.strictEqual(h.calls.mirrorClear, 1);
  assert.strictEqual(h.calls.agentTrim, 1);
  assert.strictEqual(h.calls.previewClear.length, 1);
  assert.strictEqual(h.calls.backendTrim, 1);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(h.calls.undoTrim)), [
    { activeTabIds: ['tab-active', 'tab-sec'] }
  ]);
}

// 2. scheduleMemoryTrim skips scheduling and execution when isVoiceRecordingNow() is true
{
  const h = makeHarness({ hidden: false, recording: true });
  h.exports.scheduleMemoryTrim(1000);
  assert.strictEqual(h.timers.size, 0, 'must not arm timer while recording');

  // Also skips if recording starts after timer was armed
  h.setRecording(false);
  h.exports.scheduleMemoryTrim(1000);
  assert.strictEqual(h.timers.size, 1);
  h.setRecording(true);
  h.flushTimers();
  assert.strictEqual(h.calls.backendTrim, 0, 'must skip trim if voice recording started');
}

// 3. triggerMemoryTrimNow({ skipBackend: true }) trims frontend caches without calling backend.trimMemory()
{
  const h = makeHarness({ hidden: false, recording: false });
  h.exports.triggerMemoryTrimNow({ skipBackend: true });
  assert.strictEqual(h.calls.imgClear, 1);
  assert.strictEqual(h.calls.agentTrim, 1);
  assert.strictEqual(h.calls.undoTrim.length, 1);
  assert.strictEqual(h.calls.backendTrim, 0);
}

// 4. app.js registers window.__sykiTrimMemory alongside window.__sykiBeforeQuit
{
  assert.ok(
    appSrc.includes('window.__sykiTrimMemory = () => triggerMemoryTrimNow({ skipBackend: true });'),
    'app.js must register window.__sykiTrimMemory'
  );
}

console.log('PASS: memory_trim_test.js');
