const { readAppSources } = require('../../tests/helpers/source_extract');
// Unit & regression tests for incremental delta session IPC, per-tab contentRev tracking,
// compact localStorage caching, LLM anchor stripping, immediate unload/visibility/discard
// flush, synchronous local restore, and clean file-backed tab disk hydration.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DiskSync = require('./disk_sync.js');
const appSrc = readAppSources(__dirname);

function extractSlice(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notStrictEqual(start, -1, `start marker not found: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notStrictEqual(end, -1, `end marker not found: ${endMarker}`);
  return source.slice(start, end);
}

const anchorGapSrc = extractSlice(appSrc, '  function anchorGap(', '  function endOfNoteInsertion(');
const persistedContentSrc = extractSlice(appSrc, '  function persistedContent(', '  function applyAnchorReplacement(');
const sessionBlockSrc = extractSlice(
  appSrc,
  '  // Session Management (Unsaved documents & Tabs Persistence)',
  '  // Intercept window drag and drop'
);
const reconcileSrc = extractSlice(appSrc, '  function reconcileWithDisk(', '  // slot_agent.js');

function createHarness(opts) {
  const options = opts || {};
  const storage = new Map();
  const deltaCalls = [];
  const deltaSyncCalls = [];
  const readCalls = [];
  const winListeners = new Map();
  const docListeners = new Map();
  const timers = new Map();
  let nextTimerId = 1;
  let clearedTimers = 0;

  const localStorageMock = {
    getItem(k) { return storage.has(k) ? storage.get(k) : null; },
    setItem(k, v) { storage.set(k, String(v)); },
    removeItem(k) { storage.delete(k); }
  };

  const backend = {
    async saveSessionDelta(json) {
      deltaCalls.push(json);
      if (options.failNextDelta) {
        options.failNextDelta = false;
        throw new Error('simulated delta failure');
      }
      return true;
    },
    saveSessionDeltaSync(json) {
      deltaSyncCalls.push(json);
      return true;
    },
    async readFileByPath(filePath) {
      readCalls.push(filePath);
      if (options.diskFiles && Object.prototype.hasOwnProperty.call(options.diskFiles, filePath)) {
        return { path: filePath, content: options.diskFiles[filePath], encoding: 'UTF-8' };
      }
      throw new Error('not found: ' + filePath);
    }
  };

  const editorEl = { value: '', selectionStart: 0, selectionEnd: 0 };
  const editorSecondary = { value: '', selectionStart: 0, selectionEnd: 0 };

  const winObj = {
    backend,
    DiskSync,
    TabStrip: null,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    }
  };

  const docObj = {
    visibilityState: 'visible',
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    }
  };

  const ctx = {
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
    window: winObj,
    document: docObj,
    localStorage: localStorageMock,
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      if (timers.delete(id)) clearedTimers++;
    },
    isSecondaryWindow: false,
    config: { general: { restoreSession: true } },
    tabs: [],
    activeTabId: null,
    tabCounter: 1,
    isSplitMode: false,
    secondaryTabId: null,
    secondaryViewMode: 'editor',
    activePane: 'primary',
    isPreviewMode: false,
    closedTabs: [],
    recentFiles: [],
    editorEl,
    editorSecondary,
    pendingLLMRequests: new Map(),
    tabUndoHistory: null,
    cachedLineCount: 0,
    t(key) { return key; },
    genReqId(prefix) { return prefix + String(nextTimerId++); },
    getTab(id) { return ctx.tabs.find((x) => x.id === id) || null; },
    selectTab(id) {
      ctx.activeTabId = id;
      const tab = ctx.getTab(id);
      if (tab) {
        editorEl.value = tab.content;
        editorEl.selectionStart = editorEl.selectionEnd = tab.cursorPos || 0;
        if (tab.needsDiskHydration) ctx.__exports.hydrateTabFromDisk(tab);
      }
    },
    openSplitEditor(id) {
      ctx.isSplitMode = true;
      ctx.secondaryTabId = id;
      ctx.secondaryViewMode = 'editor';
      const tab = ctx.getTab(id);
      if (tab) editorSecondary.value = tab.content;
    },
    openPreviewToSide(id) {
      ctx.isSplitMode = true;
      ctx.secondaryTabId = id;
      ctx.secondaryViewMode = 'preview';
    },
    closeSecondaryPane() {
      ctx.isSplitMode = false;
      ctx.secondaryTabId = null;
    },
    togglePreview() { ctx.isPreviewMode = !ctx.isPreviewMode; },
    updatePaneFocusClasses() {},
    updateSecondaryPane() {
      const tab = ctx.getTab(ctx.secondaryTabId);
      if (tab) editorSecondary.value = tab.content;
    },
    updateLineNumbers() {},
    updateStatusBar() {},
    renderPreview() {},
    renderTabs() {},
    lfText(s) { return DiskSync.lf(s); },
    rememberDiskText(tab, text, rawText) {
      tab.diskSig = DiskSync.sum(text);
      if (DiskSync.detectEol(typeof rawText === 'string' ? rawText : text) === 'crlf') tab.eol = 'crlf';
      else delete tab.eol;
      tab.diskConflict = false;
    },
    adoptDiskText(tab, text, rawText) {
      ctx.rememberDiskText(tab, text, rawText);
      if (tab.content === text) return 'unchanged';
      tab.content = text;
      if (ctx.activeTabId === tab.id) editorEl.value = text;
      return 'refreshed';
    },
    flagDiskConflict(tab) { tab.diskConflict = true; },
    tabHasUnsavedText(tab) {
      if (tab.isDirty) return true;
      if (tab.needsDiskHydration) return false;
      if (tab.id !== ctx.activeTabId) return false;
      return editorEl.value !== tab.content;
    }
  };

  const script = [
    anchorGapSrc,
    persistedContentSrc,
    sessionBlockSrc,
    reconcileSrc,
    `this.__exports = {
      persistedContent,
      buildLocalSessionJson,
      buildSessionDeltaPayload,
      saveSessionDebounced,
      savePersistentSession,
      flushSessionSaveSync,
      normalizeSessionTabs,
      restoreSessionFromData,
      loadLocalSessionSync,
      seedAcknowledgedBuffersFromBackend,
      hydrateTabFromDisk,
      reconcileWithDisk,
      isEquivalentSession
    };`
  ].join('\n');

  vm.runInNewContext(script, ctx);

  return {
    ctx,
    api: ctx.__exports,
    storage,
    deltaCalls,
    deltaSyncCalls,
    readCalls,
    timers,
    getClearedTimers: () => clearedTimers,
    fireBeforeUnload() {
      for (const fn of winListeners.get('beforeunload') || []) fn();
    },
    fireVisibilityHidden() {
      docObj.visibilityState = 'hidden';
      for (const fn of docListeners.get('visibilitychange') || []) fn();
    }
  };
}

async function run() {
  // 1. Regression test: unchanged background tabs are NEVER included in delta IPC or localStorage
  {
    const h = createHarness();
    const bgDirtyBody = 'B'.repeat(20000);
    const bgCleanBody = 'C'.repeat(20000);
    const activeBody = 'hello active note';

    h.ctx.tabs = [
      { id: 'tab-active', title: 'active.md', path: '', content: activeBody, isDirty: true, encoding: 'UTF-8', cursorPos: 5 },
      { id: 'tab-bg-dirty', title: 'bg-dirty.md', path: '', content: bgDirtyBody, isDirty: true, encoding: 'UTF-8', cursorPos: 0 },
      { id: 'tab-bg-clean', title: 'bg-clean.md', path: 'C:\\notes\\clean.md', content: bgCleanBody, isDirty: false, encoding: 'UTF-8', cursorPos: 0, diskSig: DiskSync.sum(bgCleanBody) }
    ];
    h.ctx.activeTabId = 'tab-active';
    h.ctx.editorEl.value = activeBody;

    // First save sends both dirty/untitled tabs (tab-active, tab-bg-dirty) and omits clean file-backed tab.
    await h.api.savePersistentSession();
    assert.strictEqual(h.deltaCalls.length, 1);
    const d1 = JSON.parse(h.deltaCalls[0]);
    assert.strictEqual(d1.manifest.version, 2);
    assert.strictEqual(d1.buffers['tab-active'], activeBody);
    assert.strictEqual(d1.buffers['tab-bg-dirty'], bgDirtyBody);
    assert.strictEqual(d1.buffers['tab-bg-clean'], undefined, 'clean file-backed tab must be omitted from delta buffers');
    assert.strictEqual(d1.manifest.tabs[2].hasBuffer, false);

    // localStorage MUST contain active tab content, MUST NOT contain any background tab content.
    const local1 = JSON.parse(h.storage.get('syki_session_v1'));
    assert.strictEqual(local1.tabs[0].content, activeBody);
    assert.strictEqual(local1.tabs[1].content, undefined, 'background dirty tab content must not be written to localStorage');
    assert.strictEqual(local1.tabs[2].content, undefined, 'background clean tab content must not be written to localStorage');
    assert.ok(!h.storage.get('syki_session_v1').includes(bgDirtyBody));
    assert.ok(!h.storage.get('syki_session_v1').includes(bgCleanBody));

    // Edit ONLY active tab and save again: unchanged background dirty tab MUST NOT be re-sent over IPC!
    h.ctx.editorEl.value = activeBody + ' updated!';
    await h.api.savePersistentSession();
    assert.strictEqual(h.deltaCalls.length, 2);
    const d2 = JSON.parse(h.deltaCalls[1]);
    assert.deepStrictEqual(Object.keys(d2.buffers), ['tab-active']);
    assert.strictEqual(d2.buffers['tab-active'], activeBody + ' updated!');
    assert.strictEqual(d2.buffers['tab-bg-dirty'], undefined, 'unchanged background tab must not be resent in delta IPC');
    assert.ok(!h.deltaCalls[1].includes(bgDirtyBody));
    assert.ok(!h.deltaCalls[1].includes(bgCleanBody));

    // Marking tab-bg-dirty clean (saved to a file) and closing tab-active emits both in removeBuffers.
    h.ctx.tabs[1].path = 'C:\\notes\\saved.md';
    h.ctx.tabs[1].isDirty = false;
    h.ctx.tabs.shift(); // remove tab-active
    h.ctx.activeTabId = 'tab-bg-dirty';
    h.ctx.editorEl.value = bgDirtyBody;
    await h.api.savePersistentSession();
    const d3 = JSON.parse(h.deltaCalls[2]);
    assert.deepStrictEqual(d3.removeBuffers.sort(), ['tab-active', 'tab-bg-dirty']);
  }

  // 2. Split mode includes secondary tab content in localStorage but still omits other background tabs
  {
    const h = createHarness();
    h.ctx.tabs = [
      { id: 't1', title: '1.md', path: '', content: 'primary text', isDirty: true, encoding: 'UTF-8', cursorPos: 0 },
      { id: 't2', title: '2.md', path: '', content: 'secondary text', isDirty: true, encoding: 'UTF-8', cursorPos: 0 },
      { id: 't3', title: '3.md', path: '', content: 'hidden bg text', isDirty: true, encoding: 'UTF-8', cursorPos: 0 }
    ];
    h.ctx.activeTabId = 't1';
    h.ctx.isSplitMode = true;
    h.ctx.secondaryTabId = 't2';
    h.ctx.secondaryViewMode = 'editor';
    h.ctx.editorEl.value = 'primary text';
    h.ctx.editorSecondary.value = 'secondary text';

    await h.api.savePersistentSession();
    const local = JSON.parse(h.storage.get('syki_session_v1'));
    assert.strictEqual(local.tabs[0].content, 'primary text');
    assert.strictEqual(local.tabs[1].content, 'secondary text');
    assert.strictEqual(local.tabs[2].content, undefined);
  }

  // 3. persistedContent strips pending LLM anchors from both delta IPC and localStorage
  {
    const h = createHarness();
    h.ctx.tabs = [
      { id: 't1', title: 'note.md', path: '', content: 'Hello [AI Correcting...] world', isDirty: true, encoding: 'UTF-8', cursorPos: 0 }
    ];
    h.ctx.activeTabId = 't1';
    h.ctx.editorEl.value = 'Hello [AI Correcting...] world';
    h.ctx.pendingLLMRequests.set('req-1', {
      tabId: 't1',
      anchorId: '[AI Correcting...]',
      persistRestore: 'original'
    });

    await h.api.savePersistentSession();
    const d = JSON.parse(h.deltaCalls[0]);
    const local = JSON.parse(h.storage.get('syki_session_v1'));
    assert.strictEqual(d.buffers['t1'], 'Hello original world');
    assert.strictEqual(local.tabs[0].content, 'Hello original world');
    assert.ok(!h.deltaCalls[0].includes('[AI Correcting...]'));
    assert.ok(!h.storage.get('syki_session_v1').includes('[AI Correcting...]'));
  }

  // 4. beforeunload and visibilitychange cancel debounce timer and flush pending delta immediately
  {
    const h = createHarness();
    h.ctx.tabs = [
      { id: 't1', title: 'draft.md', path: '', content: 'v1', isDirty: true, encoding: 'UTF-8', cursorPos: 2 }
    ];
    h.ctx.activeTabId = 't1';
    h.ctx.editorEl.value = 'v1';

    h.api.saveSessionDebounced();
    assert.strictEqual(h.timers.size, 1);

    // visibilitychange(hidden) cancels debounce timer and flushes immediately via saveSessionDelta
    h.fireVisibilityHidden();
    assert.strictEqual(h.timers.size, 0);
    assert.strictEqual(h.deltaCalls.length, 1);
    assert.strictEqual(JSON.parse(h.deltaCalls[0]).buffers['t1'], 'v1');
    // Let the single-flight visibility save settle before beforeunload.
    await new Promise((r) => setImmediate(r));

    // Edit again, arm debounce, then fire beforeunload -> cancels timer and calls saveSessionDeltaSync
    h.ctx.editorEl.value = 'v2-before-close';
    h.api.saveSessionDebounced();
    assert.strictEqual(h.timers.size, 1);
    h.fireBeforeUnload();
    assert.strictEqual(h.timers.size, 0);
    assert.strictEqual(h.deltaSyncCalls.length, 1);
    assert.strictEqual(JSON.parse(h.deltaSyncCalls[0]).buffers['t1'], 'v2-before-close');

    // Discard-on-close path in app.js calls savePersistentSession() immediately after removeTab(..., { discarded: true })
    assert.ok(
      /removeTab\(tab\.id,\s*\{\s*discarded:\s*true\s*\}\);\s*\n\s*await savePersistentSession\(\);/.test(appSrc),
      'discard-on-close must immediately await savePersistentSession()'
    );
  }

  // 5. loadLocalSessionSync restores active tab synchronously & clean file-backed tabs rehydrate from disk
  {
    const diskBody = 'fresh content from disk';
    const externalBody = 'externally edited on disk';
    const h = createHarness({
      diskFiles: {
        'C:\\notes\\unchanged.md': diskBody,
        'C:\\notes\\changed.md': externalBody
      }
    });

    const compactLocal = {
      version: 2,
      activeTabId: 't-active',
      tabCounter: 4,
      tabs: [
        { id: 't-active', title: 'active.md', path: '', content: 'instant paint', isDirty: true, encoding: 'UTF-8', cursorPos: 7, contentRev: 2, hasBuffer: true },
        { id: 't-unchanged', title: 'unchanged.md', path: 'C:\\notes\\unchanged.md', isDirty: false, encoding: 'UTF-8', cursorPos: 5, diskSig: DiskSync.sum(diskBody), contentRev: 0, hasBuffer: false },
        { id: 't-changed', title: 'changed.md', path: 'C:\\notes\\changed.md', isDirty: false, encoding: 'UTF-8', cursorPos: 3, diskSig: DiskSync.sum('old content'), contentRev: 0, hasBuffer: false },
        null,
        'malformed-entry'
      ]
    };
    h.storage.set('syki_session_v1', JSON.stringify(compactLocal));

    // Synchronous restore paints active tab immediately and drops malformed entries
    assert.strictEqual(h.api.loadLocalSessionSync(), true);
    assert.strictEqual(h.ctx.tabs.length, 3);
    assert.strictEqual(h.ctx.editorEl.value, 'instant paint');
    assert.strictEqual(h.ctx.tabs[1].needsDiskHydration, true);
    assert.strictEqual(h.ctx.tabs[1].cursorPos, 5, 'cursorPos must be preserved until disk hydration');

    // Selecting clean tab rehydrates from disk via readFileByPath
    h.ctx.selectTab('t-unchanged');
    await new Promise((r) => setTimeout(r, 0));
    assert.deepStrictEqual(h.readCalls, ['C:\\notes\\unchanged.md']);
    assert.strictEqual(h.ctx.tabs[1].content, diskBody);
    assert.strictEqual(h.ctx.tabs[1].needsDiskHydration, false);
    assert.strictEqual(h.ctx.editorEl.value, diskBody);

    // reconcileWithDisk hydrates externally modified clean tab and reports 'refreshed'
    const outcome = h.api.reconcileWithDisk(h.ctx.tabs[2], { content: externalBody });
    assert.strictEqual(outcome, 'refreshed');
    assert.strictEqual(h.ctx.tabs[2].content, externalBody);
    assert.strictEqual(h.ctx.tabs[2].needsDiskHydration, false);
  }

  // 6. Single-flight queue serializes overlapping savePersistentSession + flushSessionSaveSync
  //    and triggers one follow-up flush with bufferRevs for edits made during an in-flight save.
  {
    const h = createHarness();
    const order = [];
    let releaseFirst;
    let releaseSecond;
    h.ctx.window.backend.saveSessionDelta = (json) => {
      order.push(['async-start', JSON.parse(json)]);
      return new Promise((resolve) => {
        releaseFirst = () => {
          order.push(['async-end']);
          resolve(true);
        };
      });
    };
    h.ctx.window.backend.saveSessionDeltaSync = (json) => {
      order.push(['sync-start', JSON.parse(json)]);
      return new Promise((resolve) => {
        releaseSecond = () => {
          order.push(['sync-end']);
          resolve(true);
        };
      });
    };

    h.ctx.tabs = [
      { id: 't1', title: 'draft.md', path: '', content: 'edit-1', isDirty: true, encoding: 'UTF-8', cursorPos: 6 }
    ];
    h.ctx.activeTabId = 't1';
    h.ctx.editorEl.value = 'edit-1';

    // Start async autosave; while it is in flight, type more and request flushSessionSaveSync twice.
    const p1 = h.api.savePersistentSession();
    assert.strictEqual(order.length, 1);
    assert.strictEqual(order[0][0], 'async-start');
    assert.strictEqual(order[0][1].buffers['t1'], 'edit-1');
    assert.strictEqual(order[0][1].bufferRevs['t1'], 1);

    h.ctx.editorEl.value = 'edit-2-during-inflight';
    const p2 = h.api.flushSessionSaveSync();
    h.ctx.editorEl.value = 'edit-3-before-followup';
    const p3 = h.api.flushSessionSaveSync();

    // No second RPC may start while the first is still in flight.
    assert.strictEqual(order.length, 1);

    // Release first save -> triggers exactly one follow-up sync save with latest content & bumped rev.
    releaseFirst();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(order.length, 3);
    assert.strictEqual(order[1][0], 'async-end');
    assert.strictEqual(order[2][0], 'sync-start');
    assert.strictEqual(order[2][1].buffers['t1'], 'edit-3-before-followup');
    assert.strictEqual(order[2][1].bufferRevs['t1'], 3);

    releaseSecond();
    await Promise.all([p1, p2, p3]);
    assert.strictEqual(order.length, 4);
    assert.strictEqual(order[3][0], 'sync-end');
  }

  // 7. Rejected saveSessionDelta / saveSessionDeltaSync must NOT commit acknowledged revisions.
  {
    const h = createHarness();
    let shouldFailSync = true;
    const seenSync = [];
    h.ctx.window.backend.saveSessionDeltaSync = async (json) => {
      seenSync.push(JSON.parse(json));
      if (shouldFailSync) {
        shouldFailSync = false;
        throw new Error('simulated sync rpc failure');
      }
      return true;
    };

    h.ctx.tabs = [
      { id: 't1', title: 'draft.md', path: '', content: 'must-not-drop', isDirty: true, encoding: 'UTF-8', cursorPos: 4 }
    ];
    h.ctx.activeTabId = 't1';
    h.ctx.editorEl.value = 'must-not-drop';

    // First flush fails -> buffer must NOT be marked acknowledged.
    await h.api.flushSessionSaveSync();
    assert.strictEqual(seenSync.length, 1);
    assert.strictEqual(seenSync[0].buffers['t1'], 'must-not-drop');

    // Second flush without further edits MUST resend the unacknowledged buffer.
    await h.api.flushSessionSaveSync();
    assert.strictEqual(seenSync.length, 2);
    assert.strictEqual(seenSync[1].buffers['t1'], 'must-not-drop');

    // Third flush after success omits unchanged buffer because it was finally acknowledged.
    await h.api.flushSessionSaveSync();
    assert.strictEqual(seenSync.length, 3);
    assert.strictEqual(seenSync[2].buffers['t1'], undefined);
  }

  console.log('PASS: session_delta_test (all delta IPC, localStorage, anchor stripping, flush, single-flight, and hydration checks)');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
