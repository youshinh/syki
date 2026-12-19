const { readAppSources } = require('../../tests/helpers/source_extract');
// Regression tests for batched bulk tab closure (closeTabsBatch) and bulk tab close menu handlers in frontend/js/app.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_SRC = readAppSources(__dirname);
const TabStrip = require('./tab_strip.js');

function extractSlice(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start !== -1, `Could not find start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  assert.ok(end !== -1, `Could not find end marker: ${endMarker}`);
  return src.slice(start, end);
}

const CLOSE_LIFECYCLE_SRC = extractSlice(
  APP_SRC,
  '  // The user\'s way to close a tab:',
  '  function getTab(tabId) {'
);

const BULK_HANDLERS_SRC = extractSlice(
  APP_SRC,
  "    const btnTabCloseOthers = document.getElementById('tab-ctx-close-others');",
  "    const btnTabOpenSide = document.getElementById('tab-ctx-open-to-side');"
);

function createFakeListEl() {
  const el = {
    children: [],
    clearCount: 0,
    appendCount: 0,
    appendChild(child) {
      this.appendCount++;
      this.children.push(child);
      return child;
    },
  };
  Object.defineProperty(el, 'innerHTML', {
    get() { return ''; },
    set(v) {
      if (v === '') {
        this.clearCount++;
        this.children = [];
      }
    },
  });
  return el;
}

function createHarness(opts = {}) {
  const tabs = (opts.tabs || []).map((t) => ({ ...t }));
  let activeTabId = opts.activeTabId !== undefined ? opts.activeTabId : (tabs[0] ? tabs[0].id : null);
  let secondaryTabId = opts.secondaryTabId !== undefined ? opts.secondaryTabId : null;
  let isSplitMode = !!opts.isSplitMode;
  let secondaryViewMode = opts.secondaryViewMode || 'editor';
  let closedTabs = Array.isArray(opts.closedTabs) ? opts.closedTabs.slice() : [];
  let recentFiles = [];
  let contextMenuTargetTabId = opts.contextMenuTargetTabId || null;

  const listEl = createFakeListEl();
  const stripCache = new Map();
  let nextNewTabId = 1;

  const counts = {
    renderTabs: 0,
    reconcileCalls: 0,
    reconcileStructural: 0,
    selectTab: 0,
    createTab: 0,
    saveSessionDebounced: 0,
    scheduleMemoryTrim: [],
    watchActiveFile: [],
    unwatchActiveFile: 0,
    hydrateTabFromDisk: [],
    updateSecondaryPane: 0,
    closeSecondaryPane: 0,
    editorFocus: 0,
    trackRecentFile: [],
    undoDeleteTab: [],
    settledLlmTabs: [],
    clearedAutoSaveTimers: [],
    askPrompts: [],
    hideAllContextMenus: 0,
  };

  const editorEl = {
    value: opts.editorValue !== undefined ? opts.editorValue : (tabs.find((t) => t.id === activeTabId)?.content || ''),
    selectionStart: opts.editorCursor !== undefined ? opts.editorCursor : 0,
    focus() { counts.editorFocus++; },
  };
  const editorSecondary = {
    value: opts.secondaryEditorValue !== undefined ? opts.secondaryEditorValue : '',
    selectionStart: opts.secondaryEditorCursor !== undefined ? opts.secondaryEditorCursor : 0,
  };

  const pendingLLMRequests = new Map(opts.pendingLLMRequests || []);
  const rpcAutoSaveTimers = new Map(opts.rpcAutoSaveTimers || []);
  const buttons = {
    'tab-ctx-close-others': {},
    'tab-ctx-close-below': {},
    'tab-ctx-close-saved': {},
    'tab-ctx-close-all': {},
  };

  function renderTabs() {
    counts.renderTabs++;
    const res = TabStrip.reconcile(listEl, tabs, stripCache, {
      keyOf: (x) => x.id,
      make: (x) => ({ id: x.id }),
      update: () => {},
    });
    counts.reconcileCalls++;
    if (res.structural) counts.reconcileStructural++;
  }

  // Prime the strip DOM with initial tabs just like the running app.
  TabStrip.reconcile(listEl, tabs, stripCache, {
    keyOf: (x) => x.id,
    make: (x) => ({ id: x.id }),
    update: () => {},
  });
  listEl.clearCount = 0;
  listEl.appendCount = 0;

  function selectTab(tabId) {
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return;
    counts.selectTab++;
    activeTabId = tabId;
    editorEl.value = tab.content;
    renderTabs();
    if (isSplitMode && secondaryViewMode === 'preview') {
      secondaryTabId = tabId;
      counts.updateSecondaryPane++;
    }
    counts.saveSessionDebounced++;
    if (tab.path) {
      counts.watchActiveFile.push(tab.path);
    } else {
      counts.unwatchActiveFile++;
    }
    if (tab.needsDiskHydration) {
      counts.hydrateTabFromDisk.push(tab.id);
    }
    editorEl.focus();
  }

  function createTab() {
    counts.createTab++;
    const newTab = {
      id: `new_tab_${nextNewTabId++}`,
      title: 'untitled-1.md',
      path: '',
      content: '# 2026-12-14 03:45',
      isDirty: false,
      encoding: 'UTF-8',
      cursorPos: 18,
    };
    tabs.push(newTab);
    selectTab(newTab.id);
    return newTab;
  }

  const sandbox = {
    tabs,
    get activeTabId() { return activeTabId; },
    set activeTabId(v) { activeTabId = v; },
    get secondaryTabId() { return secondaryTabId; },
    set secondaryTabId(v) { secondaryTabId = v; },
    get isSplitMode() { return isSplitMode; },
    set isSplitMode(v) { isSplitMode = v; },
    get secondaryViewMode() { return secondaryViewMode; },
    set secondaryViewMode(v) { secondaryViewMode = v; },
    get closedTabs() { return closedTabs; },
    set closedTabs(v) { closedTabs = v; },
    get contextMenuTargetTabId() { return contextMenuTargetTabId; },
    set contextMenuTargetTabId(v) { contextMenuTargetTabId = v; },
    editorEl,
    editorSecondary,
    previewPane: null,
    secondaryPreviewPane: null,
    flushActiveImageDrawings() {},
    pendingLLMRequests,
    rpcAutoSaveTimers,
    tabUndoHistory: {
      deleteTab(id) { counts.undoDeleteTab.push(id); },
    },
    window: { TabStrip },
    document: {
      getElementById(id) { return buttons[id] || null; },
    },
    Date,
    Math,
    Array,
    Set,
    Map,
    clearTimeout(id) {
      if (id !== undefined) counts.clearedAutoSaveTimers.push(id);
    },
    getTab(id) {
      return tabs.find((t) => t.id === id);
    },
    isEmptyDefaultScratchTab(tab) {
      if (!tab || tab.path) return false;
      const text = String(tab.content || '').trim();
      if (!text) return true;
      return /^#\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}$/.test(text);
    },
    persistedContent(tab) {
      return tab.content;
    },
    trackRecentFile(tab) {
      counts.trackRecentFile.push(tab.path);
      recentFiles.push(tab.path);
    },
    clearPendingLLMTimer() {},
    finishLlmTask(reqId, info) {
      counts.settledLlmTabs.push(info.tabId);
    },
    updateLLMIndicator() {},
    updateSecondaryPane() {
      counts.updateSecondaryPane++;
    },
    closeSecondaryPane() {
      counts.closeSecondaryPane++;
      isSplitMode = false;
    },
    createTab,
    selectTab,
    renderTabs,
    saveSessionDebounced() {
      counts.saveSessionDebounced++;
    },
    scheduleMemoryTrim(delay) {
      counts.scheduleMemoryTrim.push(delay);
    },
    hideAllContextMenus() {
      counts.hideAllContextMenus++;
    },
    async askToSaveBeforeClosing(tab) {
      counts.askPrompts.push(tab.id);
      if (typeof opts.onAskToSave === 'function') {
        return opts.onAskToSave(tab, { tabs, getActiveTabId: () => activeTabId });
      }
      return 'discard';
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(
    `${CLOSE_LIFECYCLE_SRC}\n${BULK_HANDLERS_SRC}\nthis.__exports = { closeTab, removeTab, closeTabsBatch };`,
    sandbox
  );

  return {
    ...sandbox.__exports,
    tabs,
    listEl,
    counts,
    buttons,
    getState() {
      return {
        tabIds: tabs.map((t) => t.id),
        activeTabId,
        secondaryTabId,
        isSplitMode,
        closedTabs: closedTabs.slice(),
        recentFiles: recentFiles.slice(),
      };
    },
    setContextMenuTarget(id) {
      contextMenuTargetTabId = id;
    },
  };
}

function makeSavedTabs(count, opts = {}) {
  return Array.from({ length: count }, (_, i) => ({
    id: `t${i}`,
    title: `note-${i}.md`,
    path: `/notes/note-${i}.md`,
    content: `content ${i}`,
    isDirty: false,
    encoding: 'UTF-8',
    cursorPos: i,
    needsDiskHydration: !!opts.needsDiskHydration,
  }));
}

async function runTests() {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  }

  await test('all four bulk close handlers route through closeTabsBatch and do not loop over closeTab', async () => {
    const batchCalls = BULK_HANDLERS_SRC.match(/await\s+closeTabsBatch\(/g) || [];
    assert.strictEqual(batchCalls.length, 4, 'Expected all 4 bulk close handlers to await closeTabsBatch');
    assert.strictEqual(
      /await\s+closeTab\(/.test(BULK_HANDLERS_SRC),
      false,
      'Bulk close handlers must not await closeTab in a loop'
    );
  });

  await test('closing 50 saved tabs runs 1 renderTabs, 1 TabStrip.reconcile structural update, <=1 selectTab, <=1 watchActiveFile, and 0 hydrateTabFromDisk on removed tabs', async () => {
    const h = createHarness({
      tabs: makeSavedTabs(50, { needsDiskHydration: true }),
      activeTabId: 't0',
    });

    await h.buttons['tab-ctx-close-saved'].onclick();

    const st = h.getState();
    assert.strictEqual(st.tabIds.length, 1, 'Should create 1 default empty tab when all 50 saved tabs close');
    assert.strictEqual(st.activeTabId, st.tabIds[0]);
    assert.strictEqual(h.counts.createTab, 1);
    assert.strictEqual(h.counts.selectTab, 1);
    assert.strictEqual(h.counts.renderTabs, 1);
    assert.strictEqual(h.counts.reconcileStructural, 1);
    assert.strictEqual(h.listEl.clearCount, 1);
    assert.strictEqual(h.listEl.appendCount, 1);
    assert.strictEqual(h.counts.watchActiveFile.length, 0);
    assert.strictEqual(h.counts.unwatchActiveFile, 1);
    assert.strictEqual(h.counts.hydrateTabFromDisk.length, 0);
    assert.deepStrictEqual(h.counts.scheduleMemoryTrim, [1000]);
    assert.strictEqual(h.counts.editorFocus, 1);
  });

  await test('closing 50 saved tabs while 1 unsaved active tab survives triggers 0 selectTab, 0 watchActiveFile, and 1 renderTabs', async () => {
    const tabs = [
      ...makeSavedTabs(50, { needsDiskHydration: true }),
      {
        id: 'unsaved',
        title: 'draft.md',
        path: '',
        content: 'work in progress',
        isDirty: true,
        encoding: 'UTF-8',
        cursorPos: 4,
      },
    ];
    const h = createHarness({ tabs, activeTabId: 'unsaved' });

    await h.buttons['tab-ctx-close-saved'].onclick();

    const st = h.getState();
    assert.deepStrictEqual(st.tabIds, ['unsaved']);
    assert.strictEqual(st.activeTabId, 'unsaved');
    assert.strictEqual(h.counts.selectTab, 0);
    assert.strictEqual(h.counts.renderTabs, 1);
    assert.strictEqual(h.counts.reconcileStructural, 1);
    assert.strictEqual(h.counts.saveSessionDebounced, 1);
    assert.strictEqual(h.counts.watchActiveFile.length, 0);
    assert.strictEqual(h.counts.hydrateTabFromDisk.length, 0);
    assert.deepStrictEqual(h.counts.scheduleMemoryTrim, [1000]);
  });

  await test('Close Others on a non-active saved tab switches once and runs <=1 watchActiveFile IPC call', async () => {
    const h = createHarness({
      tabs: makeSavedTabs(51, { needsDiskHydration: true }),
      activeTabId: 't0',
    });
    h.setContextMenuTarget('t25');

    await h.buttons['tab-ctx-close-others'].onclick();

    const st = h.getState();
    assert.deepStrictEqual(st.tabIds, ['t25']);
    assert.strictEqual(st.activeTabId, 't25');
    assert.strictEqual(h.counts.selectTab, 1);
    assert.strictEqual(h.counts.renderTabs, 1);
    assert.strictEqual(h.counts.reconcileStructural, 1);
    assert.deepStrictEqual(h.counts.watchActiveFile, ['/notes/note-25.md']);
    assert.deepStrictEqual(h.counts.hydrateTabFromDisk, ['t25'], 'Only the surviving active tab may hydrate');
  });

  await test('Close Tabs Below removes only tabs after target in one batch without switching active tab', async () => {
    const h = createHarness({
      tabs: makeSavedTabs(20),
      activeTabId: 't3',
    });
    h.setContextMenuTarget('t5');

    await h.buttons['tab-ctx-close-below'].onclick();

    const st = h.getState();
    assert.deepStrictEqual(st.tabIds, ['t0', 't1', 't2', 't3', 't4', 't5']);
    assert.strictEqual(st.activeTabId, 't3');
    assert.strictEqual(h.counts.selectTab, 0);
    assert.strictEqual(h.counts.renderTabs, 1);
    assert.strictEqual(h.counts.reconcileStructural, 1);
    assert.deepStrictEqual(h.counts.scheduleMemoryTrim, [1000]);
  });

  await test('Close All with mixed dirty tabs prompts sequentially, keeps canceled tabs open, and tracks discarded flag', async () => {
    const tabs = [
      { id: 'cleanFile', title: 'a.md', path: '/a.md', content: 'A', isDirty: false, encoding: 'UTF-8', cursorPos: 1 },
      { id: 'dirtyCancel', title: 'b.md', path: '/b.md', content: 'B', isDirty: true, encoding: 'UTF-8', cursorPos: 2 },
      { id: 'dirtyDiscardUntitled', title: 'u.md', path: '', content: 'unsaved draft', isDirty: true, encoding: 'UTF-8', cursorPos: 3 },
      { id: 'dirtySaveFile', title: 'c.md', path: '/c.md', content: 'C', isDirty: true, encoding: 'UTF-8', cursorPos: 4 },
      { id: 'emptyScratch', title: 'untitled-1.md', path: '', content: '# 2026-12-14 03:45', isDirty: false, encoding: 'UTF-8', cursorPos: 0 },
    ];
    const h = createHarness({
      tabs,
      activeTabId: 'cleanFile',
      onAskToSave: async (tab) => {
        if (tab.id === 'dirtyCancel') return 'cancel';
        if (tab.id === 'dirtyDiscardUntitled') return 'discard';
        if (tab.id === 'dirtySaveFile') {
          tab.isDirty = false;
          return 'saved';
        }
        return 'cancel';
      },
    });

    await h.buttons['tab-ctx-close-all'].onclick();

    const st = h.getState();
    assert.deepStrictEqual(h.counts.askPrompts, ['dirtyCancel', 'dirtyDiscardUntitled', 'dirtySaveFile']);
    assert.deepStrictEqual(st.tabIds, ['dirtyCancel']);
    assert.strictEqual(st.activeTabId, 'dirtyCancel');
    assert.strictEqual(h.counts.selectTab, 1);
    assert.strictEqual(h.counts.renderTabs, 1);
    assert.strictEqual(h.counts.createTab, 0);
    // Reopen stack: cleanFile pushed first, dirtyDiscardUntitled skipped (discarded untitled),
    // dirtySaveFile pushed second, emptyScratch skipped (default scratch tab).
    assert.deepStrictEqual(
      st.closedTabs.map((x) => x.path),
      ['/a.md', '/c.md']
    );
    assert.deepStrictEqual(st.recentFiles, ['/a.md', '/c.md']);
  });

  await test('re-validates tab IDs after async prompts when tabs are closed or opened mid-dialog', async () => {
    const tabs = makeSavedTabs(4);
    tabs[1].isDirty = true;
    const h = createHarness({
      tabs,
      activeTabId: 't0',
      onAskToSave: async (tab, ctx) => {
        // Simulate t2 closing and a brand-new tab opening while the dirty prompt is open.
        const idx = ctx.tabs.findIndex((x) => x.id === 't2');
        if (idx !== -1) ctx.tabs.splice(idx, 1);
        ctx.tabs.push({
          id: 'openedDuringDialog',
          title: 'new.md',
          path: '/new.md',
          content: 'fresh',
          isDirty: false,
          encoding: 'UTF-8',
          cursorPos: 0,
        });
        return 'discard';
      },
    });

    const removed = await h.closeTabsBatch(['t0', 't1', 't2', 't3']);
    const st = h.getState();
    assert.strictEqual(removed, 3, 't2 was already removed during dialog, so only t0, t1, t3 are removed');
    assert.deepStrictEqual(st.tabIds, ['openedDuringDialog']);
    assert.strictEqual(st.activeTabId, 'openedDuringDialog');
  });

  await test('snapshots active primary and secondary editor text/cursor and cleans up per-tab resources', async () => {
    const tabs = [
      { id: 'p1', title: 'p1.md', path: '', content: 'old primary', isDirty: false, encoding: 'UTF-8', cursorPos: 0 },
      { id: 's1', title: 's1.md', path: '', content: 'old secondary', isDirty: false, encoding: 'UTF-8', cursorPos: 0 },
      { id: 'keep', title: 'keep.md', path: '/keep.md', content: 'keep', isDirty: false, encoding: 'UTF-8', cursorPos: 0 },
    ];
    const h = createHarness({
      tabs,
      activeTabId: 'p1',
      secondaryTabId: 's1',
      isSplitMode: true,
      secondaryViewMode: 'editor',
      editorValue: 'live primary text',
      editorCursor: 11,
      secondaryEditorValue: 'live secondary text',
      secondaryEditorCursor: 7,
      pendingLLMRequests: [
        ['req1', { tabId: 'p1' }],
        ['req2', { tabId: 's1' }],
      ],
      rpcAutoSaveTimers: [
        ['p1', 101],
        ['s1', 102],
      ],
    });

    await h.closeTabsBatch(['p1', 's1']);

    const st = h.getState();
    assert.deepStrictEqual(st.tabIds, ['keep']);
    assert.strictEqual(st.activeTabId, 'keep');
    assert.strictEqual(st.secondaryTabId, 'keep');
    assert.strictEqual(h.counts.updateSecondaryPane, 1);
    assert.strictEqual(h.counts.closeSecondaryPane, 0);
    assert.deepStrictEqual(h.counts.undoDeleteTab, ['p1', 's1']);
    assert.deepStrictEqual(h.counts.settledLlmTabs, ['p1', 's1']);
    assert.deepStrictEqual(h.counts.clearedAutoSaveTimers, [101, 102]);
    assert.strictEqual(st.closedTabs.length, 2);
    assert.strictEqual(st.closedTabs[0].content, 'live primary text');
    assert.strictEqual(st.closedTabs[0].cursorPos, 11);
    assert.strictEqual(st.closedTabs[1].content, 'live secondary text');
    assert.strictEqual(st.closedTabs[1].cursorPos, 7);
  });

  await test('split preview mode updates secondaryTabId and secondary pane at most once when active tab is removed', async () => {
    const h = createHarness({
      tabs: makeSavedTabs(5),
      activeTabId: 't1',
      secondaryTabId: 't1',
      isSplitMode: true,
      secondaryViewMode: 'preview',
    });

    await h.closeTabsBatch(['t0', 't1', 't2']);

    const st = h.getState();
    assert.deepStrictEqual(st.tabIds, ['t3', 't4']);
    assert.strictEqual(st.activeTabId, 't3');
    assert.strictEqual(st.secondaryTabId, 't3');
    assert.strictEqual(h.counts.selectTab, 1);
    assert.strictEqual(h.counts.updateSecondaryPane, 1, 'Split preview must update secondary pane only once');
  });

  await test('split mode closes secondary pane once with no dangling secondaryTabId when all tabs close', async () => {
    const h = createHarness({
      tabs: makeSavedTabs(5),
      activeTabId: 't0',
      secondaryTabId: 't2',
      isSplitMode: true,
      secondaryViewMode: 'editor',
    });

    await h.buttons['tab-ctx-close-all'].onclick();

    const st = h.getState();
    assert.strictEqual(st.isSplitMode, false);
    assert.strictEqual(st.secondaryTabId, null);
    assert.strictEqual(h.counts.closeSecondaryPane, 1);
    assert.strictEqual(h.counts.updateSecondaryPane, 0);
    assert.strictEqual(h.counts.createTab, 1);
    assert.strictEqual(st.tabIds.length, 1);
  });

  await test('single-tab removeTab remains synchronous and preserves behavior', async () => {
    const h = createHarness({
      tabs: makeSavedTabs(3),
      activeTabId: 't1',
    });

    const ret = h.removeTab('t1');
    assert.strictEqual(ret, undefined);
    const st = h.getState();
    assert.deepStrictEqual(st.tabIds, ['t0', 't2']);
    assert.strictEqual(st.activeTabId, 't0');
    assert.strictEqual(h.counts.selectTab, 1);
    assert.strictEqual(h.counts.renderTabs, 1);
    assert.deepStrictEqual(h.counts.scheduleMemoryTrim, [1000]);
  });

  // --- Disk conflict close-context discard flows (single-tab, batch, last-tab, unflagged dirty, explicit save) ---
  const ASK_TO_SAVE_SRC = extractSlice(
    APP_SRC,
    '  async function askToSaveBeforeClosing(tab) {',
    '  function isEmptyDefaultScratchTab('
  );
  const SAVE_TAB_SRC = extractSlice(
    APP_SRC,
    '  const saveInFlight = new WeakMap();',
    '  // Marks a tab saved up to `sent`'
  );
  const SAVE_TAB_NOW_SRC = extractSlice(
    APP_SRC,
    '  async function saveTabNow(tab, forceSaveAs, opts) {',
    '  async function saveActiveFile('
  );
  const LAST_TAB_CLOSE_SRC = extractSlice(
    APP_SRC,
    '      if (tabs.length === 1) {',
    '      } else if (activeTabId) {'
  );

  function createConflictCloseHarness(opts = {}) {
    const tabs = (opts.tabs || []).map((t) => ({ ...t }));
    let activeTabId = opts.activeTabId !== undefined ? opts.activeTabId : (tabs[0] ? tabs[0].id : null);
    let closedTabs = [];
    const events = {
      confirmSaveCalls: [],
      confirmConflictCalls: [],
      reloadCalls: [],
      saveFileCalls: [],
      saveFileCheckedCalls: [],
      savePersistentSessionCalls: 0,
      closeWindowCalls: 0,
      armAutoSaveCalls: [],
      autosaveBlockedDuringPrompt: false,
    };

    const backend = {
      async saveFile(p, body) {
        events.saveFileCalls.push({ p, body });
        return { path: p, title: path.basename(p), sig: 'written-sig' };
      },
      async saveFileChecked(p, body, enc, sig) {
        events.saveFileCheckedCalls.push({ p, body, enc, sig });
        return { conflict: true };
      },
      async readFileByPath(p) {
        return { content: `disk content for ${p}`, encoding: 'UTF-8' };
      },
      closeWindow() {
        events.closeWindowCalls++;
      },
    };

    const sandbox = {
      tabs,
      get activeTabId() { return activeTabId; },
      set activeTabId(v) { activeTabId = v; },
      secondaryTabId: null,
      isSplitMode: false,
      secondaryViewMode: 'editor',
      get closedTabs() { return closedTabs; },
      set closedTabs(v) { closedTabs = v; },
      editorEl: null,
      editorSecondary: null,
      previewPane: null,
      secondaryPreviewPane: null,
      flushActiveImageDrawings() {},
      pendingLLMRequests: new Map(),
      rpcAutoSaveTimers: new Map(),
      tabUndoHistory: { deleteTab() {} },
      config: { general: { autoSave: true, defaultNoteDir: '' } },
      window: { TabStrip, backend, DiskSync: require('./disk_sync.js') },
      Date,
      Math,
      Array,
      Set,
      Map,
      WeakMap,
      clearTimeout() {},
      getTab(id) { return tabs.find((t) => t.id === id) || null; },
      getTabText(id) {
        const tb = tabs.find((t) => t.id === id);
        return tb ? tb.content : null;
      },
      isEmptyDefaultScratchTab(tab) {
        if (!tab || tab.path) return false;
        const text = String(tab.content || '').trim();
        return !text || /^#\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}$/.test(text);
      },
      persistedContent(tab) { return tab.content; },
      trackRecentFile() {},
      clearPendingLLMTimer() {},
      finishLlmTask() {},
      updateLLMIndicator() {},
      updateSecondaryPane() {},
      closeSecondaryPane() {},
      createTab() {
        const nt = { id: `fresh_${tabs.length + 1}`, title: 'untitled.md', path: '', content: '', isDirty: false, encoding: 'UTF-8', cursorPos: 0 };
        tabs.push(nt);
        activeTabId = nt.id;
        return nt;
      },
      selectTab(id) { activeTabId = id; },
      renderTabs() {},
      saveSessionDebounced() {},
      async savePersistentSession() { events.savePersistentSessionCalls++; },
      scheduleMemoryTrim() {},
      showMessage() {},
      t(k) { return k; },
      goErr(e) { return String(e || ''); },
      armAutoSave(tab) { events.armAutoSaveCalls.push(tab.id); },
      flagDiskConflict(tab) { tab.diskConflict = true; },
      rememberWritten(tab, res) { tab.diskSig = (res && res.sig) || 'sig'; tab.diskConflict = false; },
      markSavedUpTo(tab) { tab.isDirty = false; },
      confirmModalTaken() { return false; },
      async confirmSaveFailure() { return 'cancel'; },
      writeTabToItsFile(tab, force) {
        if (!force && tab.diskSig) return backend.saveFileChecked(tab.path, tab.content, tab.encoding, tab.diskSig);
        return backend.saveFile(tab.path, tab.content);
      },
      async reloadTabFromDisk(tab, mine) {
        events.reloadCalls.push({ id: tab.id, mine });
        return true;
      },
      async confirmSaveDialog(title) {
        events.confirmSaveCalls.push(title);
        return typeof opts.onConfirmSave === 'function' ? opts.onConfirmSave(title) : 'save';
      },
      async confirmDiskConflict(title, diffSummary, conflictOpts) {
        const targetTab = tabs.find((tb) => tb.title === title);
        if (targetTab && targetTab.closePrompt) {
          const autoRes = await sandbox.__exports.saveTabNow(targetTab, false, { auto: true });
          if (autoRes === false) events.autosaveBlockedDuringPrompt = true;
        }
        events.confirmConflictCalls.push({ title, diffSummary, opts: conflictOpts });
        return typeof opts.onConfirmConflict === 'function' ? opts.onConfirmConflict(title, conflictOpts) : 'discard';
      },
    };

    vm.createContext(sandbox);
    vm.runInContext(
      `${ASK_TO_SAVE_SRC}\n${CLOSE_LIFECYCLE_SRC}\n${SAVE_TAB_SRC}\n${SAVE_TAB_NOW_SRC}\n` +
      `function triggerLastTabClose() {\n${LAST_TAB_CLOSE_SRC}\n      }\n}\n` +
      `this.__exports = { askToSaveBeforeClosing, closeTab, removeTab, closeTabsBatch, saveTab, saveTabNow, triggerLastTabClose };`,
      sandbox
    );

    return { ...sandbox.__exports, tabs, events };
  }

  await test('closeTab on conflicted tab with Discard and close removes tab, skips reload/write, and guards closePrompt', async () => {
    const h = createConflictCloseHarness({
      tabs: [
        { id: 'c1', title: 'conflict.md', path: '/notes/conflict.md', content: 'local edit', isDirty: true, diskConflict: true, diskSig: 'old-sig', encoding: 'UTF-8', cursorPos: 0 },
        { id: 'keep', title: 'keep.md', path: '/notes/keep.md', content: 'ok', isDirty: false, encoding: 'UTF-8', cursorPos: 0 },
      ],
      activeTabId: 'c1',
      onConfirmConflict: () => 'discard',
    });

    await h.closeTab('c1');

    assert.deepStrictEqual(h.tabs.map((t) => t.id), ['keep']);
    assert.strictEqual(h.events.confirmSaveCalls.length, 0, 'should bypass confirmSaveDialog for flagged conflict');
    assert.strictEqual(h.events.confirmConflictCalls.length, 1);
    assert.strictEqual(h.events.confirmConflictCalls[0].opts.closing, true);
    assert.strictEqual(h.events.autosaveBlockedDuringPrompt, true, 'closePrompt must block background autosave while modal is open');
    assert.strictEqual(h.events.reloadCalls.length, 0, 'must not call reloadTabFromDisk');
    assert.strictEqual(h.events.saveFileCalls.length, 0, 'must not overwrite disk file');
  });

  await test('closeTabsBatch over conflicted tabs closes discarded tabs and keeps canceled tabs', async () => {
    const h = createConflictCloseHarness({
      tabs: [
        { id: 'c1', title: 'one.md', path: '/notes/one.md', content: 'edit 1', isDirty: true, diskConflict: true, diskSig: 's1', encoding: 'UTF-8', cursorPos: 0 },
        { id: 'c2', title: 'two.md', path: '/notes/two.md', content: 'edit 2', isDirty: true, diskConflict: true, diskSig: 's2', encoding: 'UTF-8', cursorPos: 0 },
        { id: 'c3', title: 'three.md', path: '/notes/three.md', content: 'edit 3', isDirty: true, diskConflict: true, diskSig: 's3', encoding: 'UTF-8', cursorPos: 0 },
      ],
      activeTabId: 'c1',
      onConfirmConflict: (title) => (title === 'two.md' ? 'cancel' : 'discard'),
    });

    const closedCount = await h.closeTabsBatch(['c1', 'c2', 'c3']);

    assert.strictEqual(closedCount, 2);
    assert.deepStrictEqual(h.tabs.map((t) => t.id), ['c2']);
    assert.strictEqual(h.tabs[0].closePrompt, false);
    assert.deepStrictEqual(h.events.armAutoSaveCalls, ['c2']);
    assert.strictEqual(h.events.reloadCalls.length, 0);
    assert.strictEqual(h.events.saveFileCalls.length, 0);
    assert.deepStrictEqual(
      h.events.confirmConflictCalls.map((c) => [c.title, c.opts.closing]),
      [['one.md', true], ['two.md', true], ['three.md', true]]
    );
  });

  await test('last-tab close on sole conflicted tab with Discard and close removes tab, saves session, and closes window', async () => {
    const h = createConflictCloseHarness({
      tabs: [
        { id: 'sole', title: 'sole.md', path: '/notes/sole.md', content: 'local edit', isDirty: true, diskConflict: true, diskSig: 's0', encoding: 'UTF-8', cursorPos: 0 },
      ],
      activeTabId: 'sole',
      onConfirmConflict: () => 'discard',
    });

    h.triggerLastTabClose();
    await new Promise((r) => setImmediate(r));

    assert.strictEqual(h.tabs.some((t) => t.id === 'sole'), false, 'sole conflicted tab must be removed');
    assert.strictEqual(h.events.savePersistentSessionCalls, 1, 'must persist session before closing window');
    assert.strictEqual(h.events.closeWindowCalls, 1, 'must close window after discarding sole tab');
    assert.strictEqual(h.events.reloadCalls.length, 0);
    assert.strictEqual(h.events.saveFileCalls.length, 0);
  });

  await test('unflagged dirty tab hitting disk conflict on close offers Discard and close and closes cleanly', async () => {
    const h = createConflictCloseHarness({
      tabs: [
        { id: 'u1', title: 'unflagged.md', path: '/notes/unflagged.md', content: 'edit', isDirty: true, diskConflict: false, diskSig: 's1', encoding: 'UTF-8', cursorPos: 0 },
        { id: 'keep', title: 'keep.md', path: '/notes/keep.md', content: 'ok', isDirty: false, encoding: 'UTF-8', cursorPos: 0 },
      ],
      activeTabId: 'u1',
      onConfirmSave: () => 'save',
      onConfirmConflict: () => 'discard',
    });

    await h.closeTab('u1');

    assert.deepStrictEqual(h.events.confirmSaveCalls, ['unflagged.md']);
    assert.strictEqual(h.events.confirmConflictCalls.length, 1);
    assert.strictEqual(h.events.confirmConflictCalls[0].opts.closing, true);
    assert.deepStrictEqual(h.tabs.map((t) => t.id), ['keep']);
    assert.strictEqual(h.events.reloadCalls.length, 0);
    assert.strictEqual(h.events.saveFileCalls.length, 0);
  });

  await test('explicit save (Ctrl+S) on conflicted tab preserves closing=false and reloadTabFromDisk behavior', async () => {
    const h = createConflictCloseHarness({
      tabs: [
        { id: 'c1', title: 'conflict.md', path: '/notes/conflict.md', content: 'local edit', isDirty: true, diskConflict: true, diskSig: 'old-sig', encoding: 'UTF-8', cursorPos: 0 },
      ],
      activeTabId: 'c1',
      onConfirmConflict: () => 'reload',
    });

    const ok = await h.saveTab(h.tabs[0], false);

    assert.strictEqual(ok, false);
    assert.strictEqual(h.events.confirmConflictCalls.length, 1);
    assert.strictEqual(h.events.confirmConflictCalls[0].opts.closing, false);
    assert.strictEqual(h.events.reloadCalls.length, 1);
    assert.strictEqual(h.events.reloadCalls[0].id, 'c1');
  });

  console.log(`\n${passed} bulk tab close test(s) passed.`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
