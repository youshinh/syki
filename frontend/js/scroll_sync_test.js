// Unit tests for section-anchor scroll sync, linear fallback, cache reuse,
// and HTML previewScroll toggle/source guard in frontend/js/app.js.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const PI = require('./preview_incremental.js');

const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const startMarker = '// Smart Section-Anchor Scroll Synchronization';
const endMarker = 'function escapeHtml(str)';
const startIdx = appSrc.indexOf(startMarker);
const endIdx = appSrc.indexOf(endMarker, startIdx);
assert.ok(startIdx !== -1 && endIdx !== -1, 'Could not locate scroll sync block in app.js');
const scrollSyncCode = appSrc.slice(startIdx, endIdx);

function makeClassList(initial) {
  const set = new Set(initial || []);
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    contains: (c) => set.has(c),
    toggle: (c, force) => (force === undefined ? (set.has(c) ? (set.delete(c), false) : (set.add(c), true)) : (force ? (set.add(c), true) : (set.delete(c), false))),
  };
}

function makeEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event) {
      const list = listeners.get(type) || [];
      for (const fn of list) fn(event);
    },
  };
}

function createHarness(opts) {
  const options = opts || {};
  const rafQueue = [];
  const timerQueue = [];
  let nextTimerId = 1;
  let rectMeasureCalls = 0;
  let chromeScrolledCount = 0;

  const editorEvents = makeEventTarget();
  const previewEvents = makeEventTarget();
  const windowEvents = makeEventTarget();
  const documentEvents = makeEventTarget();

  const editorEl = Object.assign(editorEvents, {
    value: options.editorValue || Array.from({ length: 60 }, (_, i) => `Line ${i}`).join('\n'),
    scrollTop: 0,
    scrollHeight: 1300, // 60 lines * 20px + 100px padY
    clientHeight: 400,  // maxEditorScroll = 900
    clientWidth: 500,
    _padTop: 60,
    _padBottom: 40,
    _lineHeight: 20,
  });

  const sections = (options.sections || []).map((s) => ({
    classList: makeClassList(['md-section']),
    getAttribute: (name) => (name === 'data-source-line' ? String(s.startLine) : null),
    getBoundingClientRect: () => {
      rectMeasureCalls++;
      return { top: 60 + s.previewY - secondaryPreviewPane.scrollTop };
    },
  }));

  let htmlFrame = options.htmlFrame || null;

  const secondaryPreviewPane = Object.assign(previewEvents, {
    classList: makeClassList(options.previewClasses || []),
    scrollTop: 0,
    scrollHeight: 1600, // maxPreviewScroll = 1200
    clientHeight: 400,
    clientWidth: 500,
    _padTop: 60,
    children: sections,
    querySelector: (sel) => (sel === '.html-preview-frame' ? htmlFrame : null),
    getBoundingClientRect: () => ({ top: 0 }),
  });

  const sandbox = {
    isSplitMode: options.isSplitMode !== undefined ? options.isSplitMode : true,
    secondaryViewMode: options.secondaryViewMode || 'preview',
    syncScrollEnabled: options.syncScrollEnabled !== undefined ? options.syncScrollEnabled : true,
    activeTabId: options.activeTabId || 'tab-1',
    secondaryTabId: options.secondaryTabId || 'tab-1',
    editorEl,
    secondaryPreviewPane,
    chromeOverlay: {
      scrolled: () => { chromeScrolledCount++; },
    },
    openExternalFromHtmlPreview: () => {},
    window: Object.assign(windowEvents, {
      PreviewIncremental: PI,
    }),
    document: documentEvents,
    getComputedStyle: (el) => {
      if (el === editorEl) {
        return { paddingTop: `${editorEl._padTop}px`, paddingBottom: `${editorEl._padBottom}px`, lineHeight: `${editorEl._lineHeight}px`, fontSize: '14px' };
      }
      return { paddingTop: `${secondaryPreviewPane._padTop}px`, paddingBottom: '40px', lineHeight: '24px', fontSize: '14px' };
    },
    requestAnimationFrame: (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    setTimeout: (cb) => {
      const id = nextTimerId++;
      timerQueue.push({ id, cb, active: true });
      return id;
    },
    clearTimeout: (id) => {
      const item = timerQueue.find((t) => t.id === id);
      if (item) item.active = false;
    },
    Number,
    Math,
    parseInt,
    parseFloat,
  };

  vm.createContext(sandbox);
  vm.runInContext(scrollSyncCode, sandbox);

  return {
    sandbox,
    editorEl,
    secondaryPreviewPane,
    setHtmlFrame: (f) => { htmlFrame = f; },
    flushRaf: () => {
      while (rafQueue.length > 0) rafQueue.shift()();
    },
    flushTimers: () => {
      while (timerQueue.length > 0) {
        const t = timerQueue.shift();
        if (t.active) t.cb();
      }
    },
    getRectMeasureCalls: () => rectMeasureCalls,
    getChromeScrolledCount: () => chromeScrolledCount,
  };
}

// 1. Bidirectional piecewise-linear anchor sync & anchor cache reuse
(function testBidirectionalAnchorSyncAndCache() {
  const h = createHarness({
    sections: [
      { startLine: 0, previewY: 0 },
      { startLine: 2, previewY: 40 },
      { startLine: 8, previewY: 560 },   // after 500px Mermaid diagram
      { startLine: 20, previewY: 800 },
    ],
  });

  // Editor scrolls to line 8 (scrollTop = 160) -> preview should align to 560 (not linear 213!)
  h.editorEl.scrollTop = 160;
  h.editorEl.dispatch('scroll', {});
  h.flushRaf();
  assert.strictEqual(h.secondaryPreviewPane.scrollTop, 560, 'Editor scroll to line 8 must align preview to section at 560px');
  const firstMeasureCount = h.getRectMeasureCalls();
  assert.strictEqual(firstMeasureCount, 4, 'Should measure 4 sections once on cache miss');

  // Clear echo-suppression timer and scroll again without layout changes -> cache hit (0 new measurements)
  h.flushTimers();
  h.editorEl.scrollTop = 100; // halfway between line 2 (40) and line 8 (160)
  h.editorEl.dispatch('scroll', {});
  h.flushRaf();
  assert.strictEqual(h.secondaryPreviewPane.scrollTop, 300, 'Mid-section interpolation should map 100 -> 300');
  assert.strictEqual(h.getRectMeasureCalls(), firstMeasureCount, 'Anchor cache must avoid re-measuring section rects on unchanged layout');

  // Preview user scroll back from 560 -> editor should align back to 160 (line 8)
  h.flushTimers();
  h.secondaryPreviewPane.dispatch('wheel', {});
  h.secondaryPreviewPane.scrollTop = 560;
  h.secondaryPreviewPane.dispatch('scroll', {});
  h.flushRaf();
  assert.strictEqual(h.editorEl.scrollTop, 160, 'Preview scroll to 560px must align editor back to line 8 (160px)');

  // Preview scroll without user gesture (e.g. async diagram resize) must NOT move editor
  h.flushTimers(); // clears previewUserActive (300ms) & isSyncingEditorScroll (40ms)
  h.secondaryPreviewPane.scrollTop = 900;
  h.secondaryPreviewPane.dispatch('scroll', {});
  h.flushRaf();
  assert.strictEqual(h.editorEl.scrollTop, 160, 'Non-user preview scroll must not move editor');
})();

// 2. Linear fallback when no .md-section[data-source-line] anchors exist (e.g. table mode)
(function testLinearFallbackWithoutAnchors() {
  const h = createHarness({
    sections: [],
    previewClasses: ['table-mode'],
  });

  h.editorEl.scrollTop = 450; // ratio 0.5 of maxEditorScroll (900)
  h.editorEl.dispatch('scroll', {});
  h.flushRaf();
  assert.strictEqual(h.secondaryPreviewPane.scrollTop, 600, 'Should fall back to linear ratio 0.5 * 1200 = 600');

  h.flushTimers();
  h.secondaryPreviewPane.dispatch('wheel', {});
  h.secondaryPreviewPane.scrollTop = 300; // ratio 0.25 of maxPreviewScroll (1200)
  h.secondaryPreviewPane.dispatch('scroll', {});
  h.flushRaf();
  assert.strictEqual(h.editorEl.scrollTop, 225, 'Preview scroll should fall back to linear ratio 0.25 * 900 = 225');
})();

// 3. HTML previewScroll guard: sync toggle, tab mismatch, view mode, source frame, and chromeOverlay
(function testHtmlPreviewScrollGuards() {
  const secondaryWin = { name: 'secondary-iframe' };
  const primaryWin = { name: 'primary-iframe' };
  const h = createHarness({
    previewClasses: ['html-mode'],
    htmlFrame: { contentWindow: secondaryWin, postMessage: () => {} },
  });

  // 3a. Sync enabled, same tab, preview mode, message from active secondary frame -> syncs editor & notifies chromeOverlay
  h.sandbox.window.dispatch('message', {
    data: { type: 'previewScroll', ratio: 0.5 },
    source: secondaryWin,
  });
  assert.strictEqual(h.editorEl.scrollTop, 450, 'Valid HTML previewScroll must sync editor');
  assert.strictEqual(h.getChromeScrolledCount(), 1, 'Direct iframe scroll must notify chromeOverlay.scrolled()');
  h.flushTimers();

  // 3b. syncScrollEnabled toggled off -> editor stays stationary, chromeOverlay still notified
  h.sandbox.syncScrollEnabled = false;
  h.sandbox.window.dispatch('message', {
    data: { type: 'previewScroll', ratio: 0.9 },
    source: secondaryWin,
  });
  assert.strictEqual(h.editorEl.scrollTop, 450, 'Editor must not move when syncScrollEnabled is false');
  assert.strictEqual(h.getChromeScrolledCount(), 2, 'chromeOverlay.scrolled() must still fire when sync is off');

  // 3c. secondaryTabId differs from activeTabId -> editor stays stationary
  h.sandbox.syncScrollEnabled = true;
  h.sandbox.secondaryTabId = 'tab-2';
  h.sandbox.window.dispatch('message', {
    data: { type: 'previewScroll', ratio: 0.1 },
    source: secondaryWin,
  });
  assert.strictEqual(h.editorEl.scrollTop, 450, 'Editor must not move when secondaryTabId !== activeTabId');
  assert.strictEqual(h.getChromeScrolledCount(), 3);

  // 3d. secondaryViewMode is not 'preview' -> editor stays stationary
  h.sandbox.secondaryTabId = 'tab-1';
  h.sandbox.secondaryViewMode = 'editor';
  h.sandbox.window.dispatch('message', {
    data: { type: 'previewScroll', ratio: 0.1 },
    source: secondaryWin,
  });
  assert.strictEqual(h.editorEl.scrollTop, 450, 'Editor must not move when secondaryViewMode !== preview');
  assert.strictEqual(h.getChromeScrolledCount(), 4);

  // 3e. Message from primary iframe (not active secondary iframe) -> editor stays stationary
  h.sandbox.secondaryViewMode = 'preview';
  h.sandbox.window.dispatch('message', {
    data: { type: 'previewScroll', ratio: 0.8 },
    source: primaryWin,
  });
  assert.strictEqual(h.editorEl.scrollTop, 450, 'Message from non-secondary iframe must not move editor');
  assert.strictEqual(h.getChromeScrolledCount(), 5);

  // 3f. Ratio clamping on valid message
  h.sandbox.window.dispatch('message', {
    data: { type: 'previewScroll', ratio: 1.5 },
    source: secondaryWin,
  });
  assert.strictEqual(h.editorEl.scrollTop, 900, 'Ratio > 1 should clamp to maxEditorScroll');
})();

// 4. VirtualEditor wrapped line offsets & layout revision cache invalidation
(function testVirtualEditorWrappedOffsetsAndLayoutRevisionCache() {
  const h = createHarness({
    sections: [
      { startLine: 0, previewY: 0 },
      { startLine: 2, previewY: 40 },
      { startLine: 4, previewY: 500 },
      { startLine: 10, previewY: 1250 }, // tail-viewport anchor past maxPreviewScroll (1200)
    ],
  });

  // Simulate soft-wrapped editor where lines 2..3 wrap heavily so line 4 is at 360px (not 4 * 20 = 80px)
  let layoutRev = '0:1:1:20:500';
  let lineTopMap = { 0: 0, 2: 40, 4: 360, 10: 760 };
  let lineTopCalls = 0;
  h.editorEl.__sykiVirtualEditor = {
    getLineTopPx(lineIndex) {
      lineTopCalls++;
      return lineTopMap[lineIndex] !== undefined ? lineTopMap[lineIndex] : lineIndex * 20;
    },
    getLayoutRevision() {
      return layoutRev;
    },
  };

  // Editor scrolls to wrapped line 4 (360px) -> preview aligns to 500px
  h.editorEl.scrollTop = 360;
  h.editorEl.dispatch('scroll', {});
  h.flushRaf();
  assert.strictEqual(h.secondaryPreviewPane.scrollTop, 500, 'Wrapped line 4 (360px) must align preview to 500px');
  const initialMeasureCount = h.getRectMeasureCalls();
  const initialLineTopCalls = lineTopCalls;
  assert.strictEqual(initialMeasureCount, 4);
  assert.strictEqual(initialLineTopCalls, 4);

  // Scrolling to tail-viewport anchor (editorY = 760) clamps preview to maxPreviewScroll (1200) with cache hit
  h.flushTimers();
  h.editorEl.scrollTop = 760;
  h.editorEl.dispatch('scroll', {});
  h.flushRaf();
  assert.strictEqual(h.secondaryPreviewPane.scrollTop, 1200, 'Tail-viewport anchor at 760px must map to 1200px');
  assert.strictEqual(h.getRectMeasureCalls(), initialMeasureCount, 'Unchanged layout revision must hit cache');
  assert.strictEqual(lineTopCalls, initialLineTopCalls, 'Unchanged layout revision must not re-query VirtualEditor');

  // Simulate font-size or wrap-width change (eClientW unchanged, only VirtualEditor layout revision changes)
  layoutRev = '1:2:1:24:500';
  lineTopMap = { 0: 0, 2: 48, 4: 480, 10: 840 };
  h.flushTimers();
  h.editorEl.scrollTop = 480;
  h.editorEl.dispatch('scroll', {});
  h.flushRaf();
  assert.strictEqual(h.secondaryPreviewPane.scrollTop, 500, 'Updated layout revision must recompute wrapped anchor for line 4 -> 500px');
  assert.strictEqual(h.getRectMeasureCalls(), initialMeasureCount + 4, 'Layout revision change must invalidate anchor cache');
  assert.strictEqual(lineTopCalls, initialLineTopCalls + 4, 'Layout revision change must re-query VirtualEditor line tops');
})();

console.log('scroll_sync tests passed');
