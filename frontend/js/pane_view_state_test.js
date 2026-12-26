// Unit & regression tests for centralized per-pane view state helpers in frontend/js/app.js.
// Covers primary tab switches, secondary tab switches, secondary preview/agent toggles,
// split close/reopen, same note open in both panes, unhydrated tab guards, clamping,
// first-visit fallbacks, tab-close cleanup, and bootInitializing behavior.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSources, extractSlice } = require('../../tests/helpers/source_extract.js');
const { createMockNode } = require('../../tests/helpers/mock_dom.js');

const APP_SRC = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

const PANE_VIEW_STATE_BLOCK = extractSlice(
  APP_SRC,
  '  // Per-pane view state store:',
  '  function attachTabContentAccessor('
);

const FN_SOURCES = extractFunctionSources(APP_SRC, [
  'function selectTab(',
  'function selectSecondaryTab(',
  'function cleanupClosedTabResources(',
  'async function prepareSecondaryPane(',
  'function closeSecondaryPane(',
  'function updateSecondaryPane(',
  'function syncActiveEditorsIntoTabs('
]);

const BTN_SECONDARY_MODE_SLICE = extractSlice(
  APP_SRC,
  '  if (btnSecondaryMode) {\n    btnSecondaryMode.onclick',
  '  if (btnSecondaryClose) {'
);

function makeVirtualEditorLike(initialValue = '') {
  let val = String(initialValue);
  let selStart = val.length;
  let selEnd = val.length;
  let scrollTop = 0;
  const lineHeight = 20;
  const viewportHeight = 200;
  const ops = [];

  function maxScroll(text) {
    const lines = String(text).split('\n').length;
    return Math.max(0, lines * lineHeight - viewportHeight);
  }

  const host = {
    style: {},
    __sykiVirtualEditor: {
      buffer: {
        get totalLength() { return val.length; }
      }
    },
    get value() { return val; },
    set value(next) {
      val = String(next == null ? '' : next);
      // Mirror VirtualEditor value setter: resets caret to buffer.totalLength
      selStart = val.length;
      selEnd = val.length;
      // Switching to a shorter note clamps native scrollTop
      scrollTop = Math.min(scrollTop, maxScroll(val));
      ops.push(['value', val.length]);
    },
    get selectionStart() { return selStart; },
    set selectionStart(v) {
      const n = Math.min(Math.max(0, Math.floor(Number(v) || 0)), val.length);
      selStart = n;
      if (selEnd < n) selEnd = n;
    },
    get selectionEnd() { return selEnd; },
    set selectionEnd(v) {
      const n = Math.min(Math.max(0, Math.floor(Number(v) || 0)), val.length);
      selEnd = n;
      if (selStart > n) selStart = n;
    },
    get scrollTop() { return scrollTop; },
    set scrollTop(v) {
      const target = Math.max(0, Number(v) || 0);
      scrollTop = Math.min(target, maxScroll(val));
      ops.push(['scrollTop', scrollTop]);
    },
    setSelectionRange(start, end) {
      const s = Math.min(Math.max(0, Math.floor(Number(start) || 0)), val.length);
      const e = Math.min(Math.max(s, Math.floor(Number(end) || 0)), val.length);
      selStart = s;
      selEnd = e;
      ops.push(['setSelectionRange', s, e]);
    },
    focus() { ops.push(['focus']); },
    _ops: ops
  };
  return host;
}

function createPaneNode(classes = []) {
  return createMockNode('div', { className: classes.join(' ') });
}

function makeLongNote(prefix, lineCount) {
  const lines = [];
  for (let i = 1; i <= lineCount; i++) {
    lines.push(`${prefix} line ${i}: some sample markdown text for scrolling`);
  }
  return lines.join('\n');
}

function createHarness(opts = {}) {
  const longA = makeLongNote('NoteA', 120);
  const shortB = 'Short note B';
  const longC = makeLongNote('NoteC', 100);

  const tabs = opts.tabs || [
    { id: 'tab-a', title: 'A.md', content: longA, encoding: 'UTF-8', cursorPos: 0 },
    { id: 'tab-b', title: 'B.md', content: shortB, encoding: 'UTF-8', cursorPos: 0 },
    { id: 'tab-c', title: 'C.md', content: longC, encoding: 'UTF-8', cursorPos: 0 }
  ];

  const editorEl = makeVirtualEditorLike(tabs[0].content);
  const editorSecondary = makeVirtualEditorLike(tabs[2] ? tabs[2].content : '');
  const btnSecondaryMode = createPaneNode();

  const sandbox = {
    Map,
    Set,
    Array,
    Math,
    Number,
    String,
    Promise,
    clearTimeout() {},
    window: {
      PreviewIncremental: { resetPaneState() {} }
    },
    document: { body: createPaneNode() },
    tabs,
    activeTabId: opts.activeTabId !== undefined ? opts.activeTabId : 'tab-a',
    secondaryTabId: opts.secondaryTabId !== undefined ? opts.secondaryTabId : null,
    isSplitMode: !!opts.isSplitMode,
    isPreviewMode: false,
    secondaryViewMode: opts.secondaryViewMode || 'editor',
    activePane: opts.activePane || 'primary',
    bootInitializing: !!opts.bootInitializing,
    syncScrollEnabled: false,
    secondaryPaneSeq: 0,
    cachedLineCount: 0,
    cachedSecondaryLineCount: 0,
    cachedPrimaryScrollTop: 0,
    cachedSecondaryScrollTop: 0,
    lastSyncedPrimaryGutterScrollTop: 0,
    lastSyncedSecondaryGutterScrollTop: 0,
    editorEl,
    editorSecondary,
    lineNumbersEl: null,
    secondaryLineNumbers: null,
    editorPane: createPaneNode(),
    previewPane: createPaneNode(['hidden']),
    workspaceEl: createPaneNode(),
    paneResizer: createPaneNode(['hidden']),
    secondaryPane: createPaneNode(),
    secondaryEditorPane: createPaneNode(),
    secondaryPreviewPane: createPaneNode(['hidden']),
    secondaryAgentPane: createPaneNode(['hidden']),
    btnToggleSplit: createPaneNode(),
    btnAgentSide: createPaneNode(),
    btnSecondaryAgent: createPaneNode(),
    btnSecondaryMode,
    btnSecondaryPrint: createPaneNode(),
    btnSecondarySync: createPaneNode(),
    statEncoding: createPaneNode(),
    findReplaceBar: createPaneNode(['hidden']),
    agentBridge: null,
    tabUndoHistory: {
      syncBaseline() {},
      flush() {},
      deleteTab() {}
    },
    rpcAutoSaveTimers: new Map(),
    getTab(id) { return sandbox.tabs.find((t) => t.id === id) || null; },
    getActiveTab() { return sandbox.getTab(sandbox.activeTabId); },
    t(key) { return key; },
    clearGhostText() {},
    flushActiveImageDrawings() {},
    updatePaneFocusClasses() {},
    renderTabs() {},
    updateLineNumbers() {},
    scheduleUpdateLineNumbers() {},
    updateStatusBar() {},
    scheduleUpdateStatusBar() {},
    updateSecondaryLineNumbers() {},
    renderSecondaryPreview() { return Promise.resolve(); },
    syncSecondaryTitle() {},
    syncSecondaryPrintButton() {},
    applySplitRatio() {},
    applyViewMode() {},
    saveSessionDebounced() {},
    scheduleMemoryTrim() {},
    hideCursorAura() {},
    triggerCursorAuraDebounced() {},
    followAskBarToActiveTab() {},
    settleRequestsOfClosedTab() {},
    closeAgentMermaidOverlay() {},
    ensureSecondaryPaneHydrated() { return Promise.resolve(sandbox.secondaryPane); },
    ensureRendererLibraries() { return Promise.resolve(); },
    ensureAgentBridge() { return null; }
  };

  vm.createContext(sandbox);
  vm.runInContext(
    `${PANE_VIEW_STATE_BLOCK}\n${FN_SOURCES}\n${BTN_SECONDARY_MODE_SLICE}\nObject.assign(this, { paneViewState, capturePaneViewState, restorePaneViewState, clearPaneViewStateForTab, selectTab, selectSecondaryTab, cleanupClosedTabResources, prepareSecondaryPane, closeSecondaryPane, updateSecondaryPane, syncActiveEditorsIntoTabs });`,
    sandbox
  );

  return { sandbox, editorEl, editorSecondary, btnSecondaryMode, tabs };
}

async function runTests() {
  let passed = 0;

  // 1. Primary tab switch: scrolled long note -> short note -> back restores exact scrollTop & selection range
  {
    const { sandbox, editorEl } = createHarness();
    editorEl.setSelectionRange(120, 155);
    editorEl.scrollTop = 940;
    assert.strictEqual(editorEl.scrollTop, 940);

    sandbox.selectTab('tab-b');
    assert.strictEqual(editorEl.scrollTop, 0, 'Short note clamps scrollTop to 0');

    sandbox.selectTab('tab-a');
    assert.strictEqual(editorEl.scrollTop, 940, 'Returning to Note A must restore exact scrollTop');
    assert.strictEqual(editorEl.selectionStart, 120, 'Returning to Note A must restore selectionStart');
    assert.strictEqual(editorEl.selectionEnd, 155, 'Returning to Note A must restore selectionEnd');
    assert.strictEqual(sandbox.cachedPrimaryScrollTop, 940, 'cachedPrimaryScrollTop must sync');
    passed++;
  }

  // 2. Secondary tab switch in editor mode restores saved scrollTop and selection instead of jumping to end
  {
    const { sandbox, editorSecondary } = createHarness({
      isSplitMode: true,
      secondaryTabId: 'tab-c',
      secondaryViewMode: 'editor',
      activePane: 'secondary'
    });
    editorSecondary.setSelectionRange(80, 95);
    editorSecondary.scrollTop = 760;

    sandbox.selectSecondaryTab('tab-b');
    assert.strictEqual(editorSecondary.scrollTop, 0);

    sandbox.selectSecondaryTab('tab-c');
    assert.strictEqual(editorSecondary.scrollTop, 760, 'Secondary tab switch must restore scrollTop');
    assert.strictEqual(editorSecondary.selectionStart, 80, 'Secondary tab switch must restore selectionStart');
    assert.strictEqual(editorSecondary.selectionEnd, 95, 'Secondary tab switch must restore selectionEnd');
    assert.strictEqual(sandbox.cachedSecondaryScrollTop, 760, 'cachedSecondaryScrollTop must sync');
    passed++;
  }

  // 3. Toggling secondary pane editor -> preview -> editor via btnSecondaryMode.onclick restores scrollTop and caret
  {
    const { sandbox, editorSecondary, btnSecondaryMode } = createHarness({
      isSplitMode: true,
      secondaryTabId: 'tab-c',
      secondaryViewMode: 'editor',
      activePane: 'secondary'
    });
    editorSecondary.setSelectionRange(210, 240);
    editorSecondary.scrollTop = 620;

    await btnSecondaryMode.onclick();
    assert.strictEqual(sandbox.secondaryViewMode, 'preview');

    await btnSecondaryMode.onclick();
    assert.strictEqual(sandbox.secondaryViewMode, 'editor');
    assert.strictEqual(editorSecondary.scrollTop, 620, 'Returning from preview must restore scrollTop');
    assert.strictEqual(editorSecondary.selectionStart, 210, 'Returning from preview must restore selectionStart');
    assert.strictEqual(editorSecondary.selectionEnd, 240, 'Returning from preview must restore selectionEnd');
    passed++;
  }

  // 4. Switching secondary editor -> agent (via prepareSecondaryPane) -> editor restores scrollTop and caret
  {
    const { sandbox, editorSecondary } = createHarness({
      isSplitMode: true,
      secondaryTabId: 'tab-c',
      secondaryViewMode: 'editor',
      activePane: 'secondary'
    });
    editorSecondary.setSelectionRange(300, 312);
    editorSecondary.scrollTop = 500;

    const seq = await sandbox.prepareSecondaryPane();
    assert.ok(seq > 0);
    sandbox.secondaryViewMode = 'agent';
    sandbox.updateSecondaryPane();

    sandbox.secondaryViewMode = 'editor';
    sandbox.updateSecondaryPane();
    assert.strictEqual(editorSecondary.scrollTop, 500, 'Returning from agent mode must restore scrollTop');
    assert.strictEqual(editorSecondary.selectionStart, 300);
    assert.strictEqual(editorSecondary.selectionEnd, 312);
    passed++;
  }

  // 5. Closing and reopening split view restores secondary scrollTop and caret
  {
    const { sandbox, editorSecondary } = createHarness({
      isSplitMode: true,
      secondaryTabId: 'tab-c',
      secondaryViewMode: 'editor',
      activePane: 'secondary'
    });
    editorSecondary.setSelectionRange(44, 66);
    editorSecondary.scrollTop = 820;

    sandbox.closeSecondaryPane();
    assert.strictEqual(sandbox.isSplitMode, false);

    // Reopen split view on the same note
    sandbox.isSplitMode = true;
    sandbox.secondaryViewMode = 'editor';
    sandbox.secondaryTabId = 'tab-c';
    sandbox.updateSecondaryPane();
    assert.strictEqual(editorSecondary.scrollTop, 820, 'Reopening split view must restore scrollTop');
    assert.strictEqual(editorSecondary.selectionStart, 44);
    assert.strictEqual(editorSecondary.selectionEnd, 66);
    passed++;
  }

  // 6. Same note open in both primary and secondary panes preserves independent scrollTop and caret positions
  {
    const { sandbox, editorEl, editorSecondary, tabs } = createHarness({
      isSplitMode: true,
      activeTabId: 'tab-a',
      secondaryTabId: 'tab-a',
      secondaryViewMode: 'editor',
      activePane: 'primary'
    });
    editorSecondary.value = tabs[0].content;

    editorEl.setSelectionRange(10, 20);
    editorEl.scrollTop = 100;
    editorSecondary.setSelectionRange(500, 525);
    editorSecondary.scrollTop = 1200;

    // syncActiveEditorsIntoTabs captures both panes without clobbering primary cursorPos
    sandbox.syncActiveEditorsIntoTabs();
    assert.strictEqual(tabs[0].cursorPos, 10, 'Primary active pane cursorPos must not be clobbered by secondary');
    assert.deepStrictEqual(
      { ...sandbox.paneViewState.primary.get('tab-a') },
      { scrollTop: 100, selectionStart: 10, selectionEnd: 20 }
    );
    assert.deepStrictEqual(
      { ...sandbox.paneViewState.secondary.get('tab-a') },
      { scrollTop: 1200, selectionStart: 500, selectionEnd: 525 }
    );

    // Switch primary to tab-b and back, and switch secondary to tab-b and back
    sandbox.selectTab('tab-b');
    sandbox.selectSecondaryTab('tab-b');
    sandbox.selectTab('tab-a');
    sandbox.selectSecondaryTab('tab-a');

    assert.strictEqual(editorEl.scrollTop, 100, 'Primary pane must keep its own scrollTop');
    assert.strictEqual(editorEl.selectionStart, 10);
    assert.strictEqual(editorEl.selectionEnd, 20);
    assert.strictEqual(editorSecondary.scrollTop, 1200, 'Secondary pane must keep its own scrollTop');
    assert.strictEqual(editorSecondary.selectionStart, 500);
    assert.strictEqual(editorSecondary.selectionEnd, 525);
    passed++;
  }

  // 7. Unhydrated tabs (needsDiskHydration / needsBackendHydration) are skipped on capture
  {
    const { sandbox, editorEl, tabs } = createHarness();
    sandbox.paneViewState.primary.set('tab-a', { scrollTop: 400, selectionStart: 90, selectionEnd: 95 });
    tabs[0].needsDiskHydration = true;
    editorEl.scrollTop = 0;
    editorEl.setSelectionRange(0, 0);

    sandbox.capturePaneViewState('primary', 'tab-a', editorEl);
    assert.deepStrictEqual(
      { ...sandbox.paneViewState.primary.get('tab-a') },
      { scrollTop: 400, selectionStart: 90, selectionEnd: 95 },
      'needsDiskHydration must prevent overwriting saved view state'
    );

    tabs[0].needsDiskHydration = false;
    tabs[0].needsBackendHydration = true;
    sandbox.capturePaneViewState('primary', 'tab-a', editorEl);
    assert.deepStrictEqual(
      { ...sandbox.paneViewState.primary.get('tab-a') },
      { scrollTop: 400, selectionStart: 90, selectionEnd: 95 },
      'needsBackendHydration must prevent overwriting saved view state'
    );
    passed++;
  }

  // 8. Clamping selection offsets and scrollTop when content shrinks externally
  {
    const { sandbox, editorEl, tabs } = createHarness();
    sandbox.paneViewState.primary.set('tab-a', { scrollTop: -50, selectionStart: 99999, selectionEnd: 100050 });
    tabs[0].content = 'tiny';
    editorEl.value = 'tiny';

    sandbox.restorePaneViewState('primary', 'tab-a', editorEl);
    assert.strictEqual(editorEl.selectionStart, 4, 'selectionStart must clamp to content.length');
    assert.strictEqual(editorEl.selectionEnd, 4, 'selectionEnd must clamp to content.length');
    assert.strictEqual(editorEl.scrollTop, 0, 'negative scrollTop must clamp to >= 0');
    passed++;
  }

  // 9. First visit falls back to tab.cursorPos and tab.scrollTop (or 0 when unset)
  {
    const { sandbox, editorSecondary, tabs } = createHarness({
      isSplitMode: true,
      secondaryTabId: 'tab-c',
      secondaryViewMode: 'editor'
    });
    tabs[2].cursorPos = 35;
    tabs[2].scrollTop = 240;

    sandbox.updateSecondaryPane();
    assert.strictEqual(editorSecondary.selectionStart, 35, 'First visit must fall back to tab.cursorPos');
    assert.strictEqual(editorSecondary.selectionEnd, 35);
    assert.strictEqual(editorSecondary.scrollTop, 240, 'First visit must fall back to tab.scrollTop');

    delete tabs[2].scrollTop;
    sandbox.paneViewState.secondary.delete('tab-c');
    sandbox.updateSecondaryPane();
    assert.strictEqual(editorSecondary.scrollTop, 0, 'First visit must fall back to 0 when tab.scrollTop is unset');
    passed++;
  }

  // 10. Closing a tab removes its entries from both primary and secondary view state maps
  {
    const { sandbox } = createHarness();
    sandbox.paneViewState.primary.set('tab-a', { scrollTop: 100, selectionStart: 5, selectionEnd: 10 });
    sandbox.paneViewState.secondary.set('tab-a', { scrollTop: 200, selectionStart: 15, selectionEnd: 20 });
    sandbox.paneViewState.primary.set('tab-b', { scrollTop: 10, selectionStart: 1, selectionEnd: 2 });

    sandbox.cleanupClosedTabResources('tab-a');
    assert.strictEqual(sandbox.paneViewState.primary.has('tab-a'), false, 'Closed tab must be removed from primary map');
    assert.strictEqual(sandbox.paneViewState.secondary.has('tab-a'), false, 'Closed tab must be removed from secondary map');
    assert.strictEqual(sandbox.paneViewState.primary.has('tab-b'), true, 'Other tabs must remain in map');
    passed++;
  }

  // 11. bootInitializing skips restorePaneViewState in selectTab
  {
    const { sandbox, editorEl } = createHarness({ bootInitializing: true });
    sandbox.paneViewState.primary.set('tab-b', { scrollTop: 0, selectionStart: 3, selectionEnd: 5 });
    sandbox.selectTab('tab-b');
    // Since bootInitializing is true, restorePaneViewState is skipped and value setter left caret at end
    assert.strictEqual(editorEl.selectionStart, sandbox.tabs[1].content.length);
    assert.strictEqual(editorEl.selectionEnd, sandbox.tabs[1].content.length);
    passed++;
  }

  console.log(`pane_view_state_test.js: ${passed} tests passed`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
