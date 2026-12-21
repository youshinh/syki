// Unit and regression tests for lazy tab.content accessor in frontend/js/app.js.
// Verifies dirty-read flushing, write-clears-dirty semantics across all direct writers,
// enumerability/serialization, split-pane undo/redo preservation in selectSecondaryTab,
// scrap-append preservation in onScrapAppended, normalizeSessionTabs restoration,
// and zero VirtualEditor buffer.getValue() calls during typing.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const TabUndoHistory = require('./tab_undo_history.js');
const DiskSync = require('./disk_sync.js');
const { extractFunctionSource, extractFunctionSources } = require('../../tests/helpers/source_extract.js');

const RPC_SRC = fs.readFileSync(path.join(__dirname, 'deferred_rpc.js'), 'utf8');
const APP_SRC = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

const CORE_FN_SOURCES = extractFunctionSources(APP_SRC, [
  'function getCachedScrollTop(',
  'function attachTabContentAccessor(',
  'function syncTabContent(',
  'function captureBeforeInputHint(',
  'function recordAutoHistory(',
  'function createTab(',
  'function selectSecondaryTab(',
  'async function togglePreview(',
  'async function openSplitEditor(',
  'function getTabText(',
  'function onEditorInput(',
  'window.onScrapAppended = async function(',
  'function normalizeSessionTabs(',
  'function applyHydratedDiskContent(',
  'function reconcileWithDisk(',
]) + '\n\n' + extractFunctionSources(RPC_SRC, [
  'function afterRpcTabEdit(',
  'function writeTabText(',
]);

const ON_TAB_TEXT_REPLACED_PROP = extractFunctionSource(APP_SRC, 'onTabTextReplaced: (');
const ON_TAB_TEXT_REPLACED_FN = 'const onTabTextReplaced = ' + ON_TAB_TEXT_REPLACED_PROP.replace(/^onTabTextReplaced:\s*/, '') + ';';

function makeVirtualEditorHost(initialText = '') {
  let lines = String(initialText).split('\n');
  let getValueCalls = 0;
  let lastEdit = null;
  let selStart = initialText.length;
  let selEnd = initialText.length;

  const buffer = {
    getValue() {
      getValueCalls++;
      return lines.join('\n');
    },
    setValue(text) {
      lines = String(text).split('\n');
    },
  };

  const ve = {
    buffer,
    getLastEdit() {
      return lastEdit;
    },
    consumeLastEdit() {
      const d = lastEdit;
      lastEdit = null;
      return d;
    },
    slice(start, end) {
      // Head slice without calling buffer.getValue()
      let out = '';
      let pos = 0;
      for (let i = 0; i < lines.length && pos < end; i++) {
        const piece = i === 0 ? lines[i] : '\n' + lines[i];
        if (pos + piece.length > start) {
          const from = Math.max(0, start - pos);
          const to = Math.min(piece.length, end - pos);
          out += piece.slice(from, to);
        }
        pos += piece.length;
      }
      return out;
    },
    applyInsertAtEnd(text) {
      const fullLen = lines.reduce((acc, l, idx) => acc + l.length + (idx > 0 ? 1 : 0), 0);
      const prevStart = fullLen;
      const inserted = String(text);
      const parts = inserted.split('\n');
      lines[lines.length - 1] += parts[0];
      for (let i = 1; i < parts.length; i++) lines.push(parts[i]);
      const nextPos = prevStart + inserted.length;
      selStart = nextPos;
      selEnd = nextPos;
      lastEdit = {
        pos: prevStart,
        removed: '',
        inserted,
        selBefore: { start: prevStart, end: prevStart },
      };
    },
    getValueCallCount() {
      return getValueCalls;
    },
    resetValueCallCount() {
      getValueCalls = 0;
    },
  };

  const host = {
    __sykiVirtualEditor: ve,
    scrollTop: 0,
    focus() {},
    get selectionStart() { return selStart; },
    set selectionStart(v) { selStart = v; },
    get selectionEnd() { return selEnd; },
    set selectionEnd(v) { selEnd = v; },
    get value() {
      return buffer.getValue();
    },
    set value(v) {
      buffer.setValue(v);
    },
  };

  return { host, ve, buffer };
}

function makeClassList() {
  const set = new Set();
  return {
    add(...cls) { cls.forEach((c) => set.add(c)); },
    remove(...cls) { cls.forEach((c) => set.delete(c)); },
    contains(c) { return set.has(c); },
    toggle(c, force) {
      if (force === undefined) {
        if (set.has(c)) { set.delete(c); return false; }
        set.add(c); return true;
      }
      if (force) set.add(c); else set.delete(c);
      return !!force;
    },
  };
}

function createHarness(opts = {}) {
  let clock = 1000;
  let idSeq = 1;
  const tabUndoHistory = TabUndoHistory.createManager({
    coalesceMs: opts.coalesceMs !== undefined ? opts.coalesceMs : 600,
    now: () => clock,
  });

  const primary = makeVirtualEditorHost(opts.primaryText || '');
  const secondary = makeVirtualEditorHost(opts.secondaryText || '');
  const editorEl = primary.host;
  const editorSecondary = secondary.host;

  const previewPane = { classList: makeClassList(), childNodes: [], innerHTML: '' };
  const editorPane = { classList: makeClassList() };
  const secondaryPane = { classList: makeClassList() };
  const workspaceEl = { classList: makeClassList() };
  const secondaryPreviewPane = {};

  const winObj = {
    DiskSync,
    EditLedger: null,
    FileAnchor: null,
    PreviewIncremental: null,
  };

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    WeakMap,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    isFinite,
    setTimeout: () => 0,
    window: winObj,
    editorEl,
    editorSecondary,
    editorPane,
    previewPane,
    secondaryPane,
    secondaryPreviewPane,
    workspaceEl,
    paneResizer: { classList: makeClassList() },
    btnToggleSplit: null,
    btnTogglePreview: null,
    findReplaceBar: null,
    pendingBeforeInput: new WeakMap(),
    tabUndoHistory,
    tabs: [],
    activeTabId: null,
    secondaryTabId: null,
    secondaryPaneSeq: 0,
    tabCounter: 1,
    isSplitMode: false,
    secondaryViewMode: 'editor',
    activePane: 'primary',
    isPreviewMode: false,
    previewPaneTabId: null,
    mdInstance: {},
    bootInitializing: false,
    isComposing: false,
    isApplyingUndoRedo: false,
    isMirroringEditor: false,
    suppressAutoHistoryDepth: 0,
    cachedPrimaryScrollTop: 0,
    cachedSecondaryScrollTop: 0,
    cachedLineCount: 0,
    lastLineCountText: null,
    lastPipedCwd: '',
    t(key) { return key; },
    genReqId(prefix) { return prefix + String(idSeq++); },
    getFormattedDateTime() { return ''; },
    deriveTitleFromContent(text) {
      const line = String(text || '').split('\n')[0].trim();
      return line ? line.slice(0, 24) : '';
    },
    getTab(id) { return sandbox.tabs.find((x) => x.id === id) || null; },
    getActiveTab() { return sandbox.getTab(sandbox.activeTabId); },
    getActiveEditor() { return sandbox.activePane === 'secondary' ? editorSecondary : editorEl; },
    findTabByPath(p) { return sandbox.tabs.find((x) => x.path === p) || null; },
    rememberDiskText(tab, text, rawText) {
      tab.diskSig = DiskSync.sum(text);
      if (DiskSync.detectEol(typeof rawText === 'string' ? rawText : text) === 'crlf') tab.eol = 'crlf';
      else delete tab.eol;
      tab.diskConflict = false;
    },
    trackRecentFile() {},
    showTab(tabId) {
      sandbox.activeTabId = tabId;
      const tab = sandbox.getTab(tabId);
      if (tab) editorEl.value = tab.content;
    },
    selectTab(tabId) {
      sandbox.activeTabId = tabId;
      const tab = sandbox.getTab(tabId);
      if (tab) {
        if (typeof sandbox.syncTabContent === 'function') sandbox.syncTabContent(tab);
        editorEl.value = tab.content;
      }
    },
    renderTabs() {},
    saveSessionDebounced() {},
    clearGhostText() {},
    clearPreviewFindHighlights() {},
    syncFindScopeIndicator() {},
    clearHiddenPreviewPane() {},
    closeSecondaryPane() { sandbox.isSplitMode = false; },
    flushActiveImageDrawings() {},
    updateSecondaryPane() {
      const tab = sandbox.getTab(sandbox.secondaryTabId);
      if (tab && sandbox.secondaryViewMode === 'editor') {
        editorSecondary.value = tab.content;
      }
    },
    updatePaneFocusClasses() {},
    updateStatusBar() {},
    updateLineNumbers() {},
    updateSecondaryLineNumbers() {},
    hydrateTabFromDisk() {},
    followAskBarToActiveTab() {},
    showMessage() {},
    isTableDocument() { return false; },
    syncStripMode() {},
    applyViewMode() {},
    hideCursorAura() {},
    async ensureRendererLibraries() {},
    async renderPreview() {},
    async ensureSecondaryPaneHydrated() {},
    updateHeaderTitle() {},
    syncSecondaryTitle() {},
    patchTabItem() {},
    noteStatusLineEdit() {},
    syncAutoTitleFromHead(tab, head) {
      tab._lastTitleHead = head;
      const derived = sandbox.deriveTitleFromContent(head);
      if (derived) tab.title = `${derived}.md`;
    },
    mirrorEditorText(dst, src) { dst.value = src.value; },
    scheduleUpdateLineNumbers() {},
    scheduleUpdateSecondaryLineNumbers() {},
    scheduleUpdateStatusBar() {},
    debouncedLivePreview() {},
    triggerAmbientContextDebounced() {},
    triggerAutocompleteDebounced() {},
    syncCodeBlockIMEMode() {},
    triggerCursorAuraDebounced() {},
    armAutoSave() {},
    scheduleMemoryTrim() {},
    lfText(s) { return DiskSync.lf(s); },
    rangeOffsets(before) { return { start: 0, end: before.length }; },
    editThroughEditor(ed, start, end, text, after) { ed.value = after; },
    renderSecondaryPreview() {},
    tabHasUnsavedText(tab) { return !!tab.isDirty; },
    flagDiskConflict(tab) { tab.diskConflict = true; },
    adoptDiskText(tab, content) { tab.content = content; return 'refreshed'; },
    async refreshTabFromDisk() { return opts.refreshResult || 'kept'; },
  };

  sandbox.S = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${CORE_FN_SOURCES}\n\n${ON_TAB_TEXT_REPLACED_FN}\nthis.__onTabTextReplaced = onTabTextReplaced;`,
    sandbox
  );

  return {
    sandbox,
    winObj,
    tabUndoHistory,
    primary,
    secondary,
    editorEl,
    editorSecondary,
    advanceClock(ms) { clock += ms; },
  };
}

async function run() {
  // 1. Dirty-read flushing, caching, non-recursive syncTabContent, enumerability & JSON serialization
  {
    const h = createHarness();
    const tab = h.sandbox.createTab('note.md', 'initial', '/notes/note.md');
    h.primary.ve.resetValueCallCount();

    // Enumerability: content is enumerable, _content is non-enumerable
    assert.ok(Object.keys(tab).includes('content'), 'content must be enumerable');
    assert.ok(!Object.keys(tab).includes('_content'), '_content backing field must be non-enumerable');
    assert.strictEqual(tab.content, 'initial');
    assert.strictEqual(h.primary.ve.getValueCallCount(), 0, 'clean read must not touch editor.value');

    // Simulate VirtualEditor keystroke marking tab dirty without syncing
    h.primary.ve.applyInsertAtEnd(' + typed');
    h.sandbox.onEditorInput(h.editorEl, tab);
    assert.strictEqual(tab._contentDirty, true);
    assert.strictEqual(tab._contentDirtyEditor, h.editorEl);
    assert.strictEqual(h.primary.ve.getValueCallCount(), 0, 'keystroke must not call buffer.getValue()');

    // Reading tab.content flushes once, caches in _content, clears dirty flags
    assert.strictEqual(tab.content, 'initial + typed');
    assert.strictEqual(h.primary.ve.getValueCallCount(), 1, 'first dirty read must flush editor.value once');
    assert.strictEqual(tab._contentDirty, false);
    assert.strictEqual(tab._contentDirtyEditor, null);
    assert.strictEqual(tab._content, 'initial + typed');

    // Subsequent reads return cached _content without calling buffer.getValue()
    assert.strictEqual(tab.content, 'initial + typed');
    assert.strictEqual(h.sandbox.syncTabContent(tab), 'initial + typed');
    assert.strictEqual(h.primary.ve.getValueCallCount(), 1, 'cached reads must not re-read editor.value');

    // JSON.stringify sees fresh flushed text and omits _content
    h.primary.ve.applyInsertAtEnd('!');
    h.sandbox.onEditorInput(h.editorEl, tab);
    const serialized = JSON.parse(JSON.stringify(tab));
    assert.strictEqual(serialized.content, 'initial + typed!');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(serialized, '_content'), false);
    assert.strictEqual(tab._contentDirty, false);
  }

  // 2. Write-clears-dirty across direct setter, writeTabText, togglePreview, openSplitEditor, onTabTextReplaced, reconcileWithDisk
  {
    const h = createHarness();

    // 2a. Direct assignment clears _contentDirty without touching editor.value
    const tDirect = h.sandbox.createTab('direct.md', 'old', '/notes/direct.md');
    h.primary.ve.applyInsertAtEnd(' dirty');
    h.sandbox.onEditorInput(h.editorEl, tDirect);
    h.primary.ve.resetValueCallCount();
    assert.strictEqual(tDirect._contentDirty, true);

    tDirect.content = 'replaced';
    assert.strictEqual(tDirect._contentDirty, false);
    assert.strictEqual(tDirect._contentDirtyEditor, null);
    assert.strictEqual(h.primary.ve.getValueCallCount(), 0, 'setter must not read editor.value');
    assert.strictEqual(h.sandbox.syncTabContent(tDirect), 'replaced', 'subsequent syncTabContent must not overwrite setter value');

    // 2b. writeTabText (background untitled auto-title tab where afterRpcTabEdit calls syncTabContent)
    const tRpc = h.sandbox.createTab('', 'old title', '', 'UTF-8', true);
    const staleEditor = makeVirtualEditorHost('stale editor text').host;
    tRpc._contentDirty = true;
    tRpc._contentDirtyEditor = staleEditor;
    h.sandbox.writeTabText(tRpc, 'Fresh Heading\nbody', 'set');
    assert.strictEqual(tRpc._contentDirty, false, 'writeTabText must clear _contentDirty');
    assert.strictEqual(tRpc._contentDirtyEditor, null, 'writeTabText must clear _contentDirtyEditor');
    assert.strictEqual(tRpc.content, 'Fresh Heading\nbody');
    assert.strictEqual(tRpc.title, 'Fresh Heading.md', 'afterRpcTabEdit must derive title from new text, not stale editor');

    // 2c. togglePreview
    const tPrev = h.sandbox.createTab('prev.md', 'before', '/notes/prev.md');
    h.primary.ve.applyInsertAtEnd(' edited');
    h.sandbox.onEditorInput(h.editorEl, tPrev);
    assert.strictEqual(tPrev._contentDirty, true);
    await h.sandbox.togglePreview();
    assert.strictEqual(tPrev._contentDirty, false, 'togglePreview must clear _contentDirty');
    assert.strictEqual(tPrev._contentDirtyEditor, null, 'togglePreview must clear _contentDirtyEditor');
    assert.strictEqual(tPrev.content, 'before edited');
    await h.sandbox.togglePreview(); // restore editor mode

    // 2d. openSplitEditor
    const tSec = h.sandbox.createTab('sec.md', 'sec-init', '/notes/sec.md', 'UTF-8', true);
    h.sandbox.isSplitMode = true;
    h.sandbox.secondaryTabId = tSec.id;
    h.sandbox.secondaryViewMode = 'editor';
    h.editorSecondary.value = 'sec-init';
    h.secondary.ve.applyInsertAtEnd(' + sec-edit');
    h.sandbox.onEditorInput(h.editorSecondary, tSec);
    assert.strictEqual(tSec._contentDirty, true);
    await h.sandbox.openSplitEditor(tPrev.id);
    assert.strictEqual(tSec._contentDirty, false, 'openSplitEditor must clear _contentDirty on previous secondary tab');
    assert.strictEqual(tSec._contentDirtyEditor, null);
    assert.strictEqual(tSec.content, 'sec-init + sec-edit');

    // 2e. onTabTextReplaced
    const tRep = h.sandbox.createTab('rep.md', 'alpha', '/notes/rep.md');
    h.primary.ve.applyInsertAtEnd(' beta');
    h.sandbox.onEditorInput(h.editorEl, tRep);
    assert.strictEqual(tRep._contentDirty, true);
    h.sandbox.__onTabTextReplaced(tRep, { text: 'gamma' }, true, false);
    assert.strictEqual(tRep._contentDirty, false, 'onTabTextReplaced must clear _contentDirty');
    assert.strictEqual(tRep._contentDirtyEditor, null);
    assert.strictEqual(tRep.content, 'gamma');

    // 2f. reconcileWithDisk (hydration path)
    const tDisk = h.sandbox.createTab('disk.md', '', '/notes/disk.md');
    tDisk.needsDiskHydration = true;
    tDisk.isDirty = false;
    tDisk._contentDirty = true;
    tDisk._contentDirtyEditor = staleEditor;
    h.sandbox.reconcileWithDisk(tDisk, { content: 'from disk' });
    assert.strictEqual(tDisk._contentDirty, false, 'reconcileWithDisk must clear _contentDirty');
    assert.strictEqual(tDisk._contentDirtyEditor, null);
    assert.strictEqual(tDisk.content, 'from disk');
  }

  // 3. Split-pane undo & redo preservation in selectSecondaryTab
  {
    const h = createHarness({ coalesceMs: 100 });
    const tab = h.sandbox.createTab('note.md', 'Hello', '/notes/note.md');
    h.primary.ve.resetValueCallCount();

    // Type two distinct undo steps in primary VirtualEditor
    h.advanceClock(200);
    h.primary.ve.applyInsertAtEnd(' world');
    h.sandbox.onEditorInput(h.editorEl, tab);

    h.advanceClock(200);
    h.primary.ve.applyInsertAtEnd('!');
    h.sandbox.onEditorInput(h.editorEl, tab);

    assert.strictEqual(tab._contentDirty, true, 'tab must remain dirty during VirtualEditor typing');
    assert.strictEqual(h.primary.ve.getValueCallCount(), 0, 'typing must not call buffer.getValue()');
    assert.strictEqual(h.tabUndoHistory.getStats(tab.id).undoCount, 2);

    // Undo once so both undoStack and redoStack are non-empty, then re-edit or keep redoStack
    const undone = h.tabUndoHistory.undo(tab.id, 'Hello world!');
    assert.strictEqual(undone.text, 'Hello world');
    h.editorEl.value = 'Hello world';
    // Simulate a dirty VirtualEditor state matching 'Hello world' (with stale _content = 'Hello')
    tab._content = 'Hello';
    tab._contentDirty = true;
    tab._contentDirtyEditor = h.editorEl;

    const beforeStats = h.tabUndoHistory.getStats(tab.id);
    assert.strictEqual(beforeStats.undoCount, 1);
    assert.strictEqual(beforeStats.redoCount, 1);

    // Opening the same edited note in the secondary pane must flush tab.content before syncBaseline
    h.sandbox.isSplitMode = true;
    h.sandbox.secondaryViewMode = 'editor';
    h.sandbox.selectSecondaryTab(tab.id);

    const afterStats = h.tabUndoHistory.getStats(tab.id);
    assert.strictEqual(afterStats.undoCount, 1, 'selectSecondaryTab must preserve undoStack');
    assert.strictEqual(afterStats.redoCount, 1, 'selectSecondaryTab must preserve redoStack');
    assert.strictEqual(tab.content, 'Hello world');
    assert.strictEqual(h.editorSecondary.value, 'Hello world');

    // Verify undo and redo actually work from the secondary pane state
    const u = h.tabUndoHistory.undo(tab.id, 'Hello world');
    assert.strictEqual(u.text, 'Hello');
    const r = h.tabUndoHistory.redo(tab.id, 'Hello');
    assert.strictEqual(r.text, 'Hello world');
    const r2 = h.tabUndoHistory.redo(tab.id, 'Hello world');
    assert.strictEqual(r2.text, 'Hello world!');
  }

  // 4. Scrap-append preservation in onScrapAppended when refreshTabFromDisk returns 'kept'
  {
    const h = createHarness({ refreshResult: 'kept' });
    const tab = h.sandbox.createTab('2026-12-19.md', 'saved line', '/scraps/2026-12-19.md');
    h.primary.ve.resetValueCallCount();

    // Unsaved VirtualEditor edits
    h.primary.ve.applyInsertAtEnd('\nunsaved thought');
    h.sandbox.onEditorInput(h.editorEl, tab);
    assert.strictEqual(tab._contentDirty, true);
    assert.strictEqual(h.primary.ve.getValueCallCount(), 0);

    await h.winObj.onScrapAppended({
      filePath: '/scraps/2026-12-19.md',
      appendedEntry: '## Captured\nnew item',
    });

    const expected = 'saved line\nunsaved thought\n\n## Captured\nnew item';
    assert.strictEqual(tab.content, expected, 'onScrapAppended must preserve unsaved VirtualEditor edits');
    assert.strictEqual(h.editorEl.value, expected, 'editorEl must receive combined unsaved + appended text');
    assert.strictEqual(tab._contentDirty, false);
  }

  // 5. Large-note VirtualEditor typing must not call buffer.getValue() until a consumer reads tab.content
  {
    const largeText = Array.from({ length: 5000 }, (_, i) => `Line ${i}: some markdown note text`).join('\n');
    const h = createHarness();
    const tab = h.sandbox.createTab('large.md', largeText, '/notes/large.md');
    h.primary.ve.resetValueCallCount();

    for (let i = 0; i < 25; i++) {
      h.advanceClock(30);
      h.primary.ve.applyInsertAtEnd(String.fromCharCode(97 + (i % 26)));
      h.sandbox.onEditorInput(h.editorEl, tab);
    }

    assert.strictEqual(
      h.primary.ve.getValueCallCount(),
      0,
      '25 VirtualEditor keystrokes on a 5000-line note must not invoke buffer.getValue()'
    );
    assert.strictEqual(tab._contentDirty, true);

    // Consumer read materializes once
    const finalContent = tab.content;
    assert.strictEqual(h.primary.ve.getValueCallCount(), 1);
    assert.ok(finalContent.endsWith('abcdefghijklmnopqrstuvwxy'));
  }

  // 6. normalizeSessionTabs attaches the lazy content accessor to restored tabs
  {
    const h = createHarness();
    const restored = h.sandbox.normalizeSessionTabs([
      { id: 'restored-1', title: 'Restored.md', path: '/notes/r.md', content: 'saved', isDirty: true, cursorPos: 2 },
    ]);
    assert.strictEqual(restored.length, 1);
    const tab = restored[0];
    assert.ok(Object.keys(tab).includes('content'), 'restored tab content must be enumerable');
    assert.ok(!Object.keys(tab).includes('_content'), 'restored tab _content must be non-enumerable');

    h.editorEl.value = 'saved + live';
    h.primary.ve.resetValueCallCount();
    tab._contentDirty = true;
    tab._contentDirtyEditor = h.editorEl;

    assert.strictEqual(tab.content, 'saved + live', 'restored tab getter must flush dirty editor');
    assert.strictEqual(h.primary.ve.getValueCallCount(), 1);
    assert.strictEqual(tab._contentDirty, false);

    tab._contentDirty = true;
    tab._contentDirtyEditor = h.editorEl;
    tab.content = 'overwritten';
    assert.strictEqual(tab._contentDirty, false, 'restored tab setter must clear _contentDirty');
    assert.strictEqual(tab._contentDirtyEditor, null);
    assert.strictEqual(tab.content, 'overwritten');
  }

  console.log('PASS: tab_content_accessor_test (all assertions passed)');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
