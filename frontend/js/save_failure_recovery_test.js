// Regression tests for save failure recovery, autosave pause, and status-bar routing in frontend/js/app.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_SRC = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const DiskSync = require('./disk_sync.js');

function extractSlice(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start !== -1, `Could not find start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  assert.ok(end !== -1, `Could not find end marker: ${endMarker}`);
  return src.slice(start, end);
}

const MARK_SAVED_SRC = extractSlice(
  APP_SRC,
  'function markSavedUpTo(tab, sent) {',
  '// The tab\'s text written to its file'
);

const HANDLE_AUTOSAVE_CLICK_SRC = extractSlice(
  APP_SRC,
  '// Opens recovery for the first failed dirty tab',
  '// The name a new note is saved under:'
);

const SAVE_TAB_NOW_AND_SCHEDULE_SRC = extractSlice(
  APP_SRC,
  'async function saveTabNow(tab, forceSaveAs, opts) {',
  '// Explicit Plain Text Export'
);

const RENDER_AUTOSAVE_STATUS_SRC = extractSlice(
  APP_SRC,
  'function renderAutosaveStatus() {',
  '// The IME Guardian toggle:'
);

const ASK_TO_SAVE_BEFORE_CLOSING_SRC = extractSlice(
  APP_SRC,
  'async function askToSaveBeforeClosing(tab) {',
  'function isEmptyDefaultScratchTab('
);

function createSaveHarness(opts = {}) {
  const tabs = (opts.tabs || []).map((tb) => ({ ...tb }));
  let activeTabId = opts.activeTabId != null ? opts.activeTabId : (tabs[0] ? tabs[0].id : null);
  const messages = [];
  const selectedTabs = [];
  const saveTabCalls = [];
  let toggleAutoSaveCalls = 0;
  let renderTabsCalls = 0;
  let confirmCalls = [];
  let confirmTaken = !!opts.confirmTaken;
  let confirmDecisionQueue = Array.isArray(opts.confirmDecisions) ? opts.confirmDecisions.slice() : ['cancel'];
  let timers = [];
  let nextTimerId = 1;

  const backend = {
    saveFile: opts.saveFile || (async (p) => ({ path: p, title: path.basename(p), sig: 'sig-ok' })),
    saveFileChecked: opts.saveFileChecked || null,
    saveFileCheckedAsync: opts.saveFileCheckedAsync || null,
    saveFileAs: opts.saveFileAs || (async () => null),
    createNoteInFolder: opts.createNoteInFolder || null,
  };

  const sandbox = {
    tabs,
    get activeTabId() { return activeTabId; },
    set activeTabId(v) { activeTabId = v; },
    editorEl: null,
    isSplitMode: false,
    secondaryTabId: null,
    editorSecondary: null,
    secondaryViewMode: 'preview',
    rpcAutoSaveTimers: new Map(),
    config: { general: { autoSave: opts.autoSave !== false, defaultNoteDir: '' } },
    window: { backend, DiskSync },
    Date,
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const entry = timers.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
    t(key, vars) {
      return vars ? `${key}:${JSON.stringify(vars)}` : key;
    },
    goErr(s) {
      return String(s || '');
    },
    getTab(id) {
      return tabs.find((tb) => tb.id === id) || null;
    },
    getActiveTab() {
      return tabs.find((tb) => tb.id === activeTabId) || null;
    },
    getTabText(id) {
      const tb = tabs.find((x) => x.id === id);
      return tb ? tb.content : null;
    },
    selectTab(id) {
      activeTabId = id;
      selectedTabs.push(id);
    },
    toggleAutoSave() {
      toggleAutoSaveCalls++;
    },
    renderTabs() {
      renderTabsCalls++;
    },
    showMessage(text, duration, msgOpts) {
      messages.push({ text, duration, opts: msgOpts || {} });
    },
    confirmModalTaken() {
      return confirmTaken;
    },
    async confirmSaveFailure(tab) {
      confirmCalls.push({ tabId: tab.id, saveError: tab.saveError });
      return confirmDecisionQueue.length ? confirmDecisionQueue.shift() : 'cancel';
    },
    persistedContent(tab) {
      return tab.content;
    },
    suggestedNoteName(tab) {
      return tab.title || 'untitled.md';
    },
    joinDefaultNoteDir(name) {
      return name;
    },
    canAutoCreate() {
      return false;
    },
    async withNativeDialog(fn) {
      return fn();
    },
    releasePathFromOtherTabs() {
      return null;
    },
    trackRecentFile() {},
    saveSessionDebounced() {},
    rememberWritten(tab, res) {
      tab.diskSig = (res && res.sig) || DiskSync.sum(tab.content);
      tab.diskConflict = false;
    },
    writeTabToItsFile(tab) {
      return backend.saveFile(tab.path, tab.content, tab.encoding);
    },
    async saveTab(tab, forceSaveAs, saveOpts) {
      saveTabCalls.push({ tabId: tab.id, forceSaveAs: !!forceSaveAs, auto: !!(saveOpts && saveOpts.auto) });
      return exportsObj.saveTabNow(tab, forceSaveAs, saveOpts);
    },
  };

  if (opts.statEncoding !== undefined) {
    sandbox.statEncoding = opts.statEncoding;
  }
  if (opts.lastStatEncStr !== undefined) {
    sandbox.lastStatEncStr = opts.lastStatEncStr;
  }

  vm.createContext(sandbox);
  const exportsObj = vm.runInContext(
    `(function () {\n${MARK_SAVED_SRC}\n${HANDLE_AUTOSAVE_CLICK_SRC}\n${SAVE_TAB_NOW_AND_SCHEDULE_SRC}\nreturn {\n` +
      `  markSavedUpTo,\n` +
      `  syncEncodingStatus,\n` +
      `  handleAutosaveStatusClick,\n` +
      `  saveTabNow,\n` +
      `  scheduleAutoSave,\n` +
      `  armAutoSave\n` +
      `};\n})()`,
    sandbox
  );

  return {
    ...exportsObj,
    tabs,
    messages,
    selectedTabs,
    saveTabCalls,
    confirmCalls,
    getToggleAutoSaveCalls: () => toggleAutoSaveCalls,
    getRenderTabsCalls: () => renderTabsCalls,
    getLastStatEncStr: () => sandbox.lastStatEncStr,
    setConfirmTaken: (v) => { confirmTaken = v; },
    setConfirmDecisions: (arr) => { confirmDecisionQueue = arr.slice(); },
    setSaveFile: (fn) => { backend.saveFile = fn; },
    setSaveFileAs: (fn) => { backend.saveFileAs = fn; },
    runPendingTimers() {
      const due = timers.filter((t) => !t.cleared);
      timers = [];
      due.forEach((t) => t.fn());
    },
  };
}

let queue = Promise.resolve();
let passed = 0;
function test(name, fn) {
  queue = queue.then(async () => {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  });
}

test('background autosave failure keeps important toast and pauses repeating retries while tab.saveFailed is true', async () => {
  let writeAttempts = 0;
  const h = createSaveHarness({
    tabs: [{ id: 1, title: 'a.md', path: 'C:\\notes\\a.md', content: 'unsaved', encoding: 'UTF-8', isDirty: true }],
    saveFile: async () => {
      writeAttempts++;
      throw new Error('[permission_denied] saveFile failed: read-only');
    },
  });

  const ok = await h.saveTabNow(h.tabs[0], false, { auto: true });
  assert.equal(ok, false);
  assert.equal(writeAttempts, 1);
  assert.equal(h.tabs[0].saveFailed, true);
  assert.equal(h.tabs[0].saveError, '[permission_denied] saveFile failed: read-only');
  assert.equal(h.confirmCalls.length, 0, 'background autosave must not interrupt typing with modal');
  assert.equal(h.messages.length, 1);
  assert.equal(h.messages[0].opts.important, true);

  // Subsequent background autosave timer or direct auto saveTabNow must be skipped
  h.armAutoSave(h.tabs[0]);
  h.runPendingTimers();
  assert.equal(h.saveTabCalls.length, 0, 'scheduleAutoSave skips firing while tab.saveFailed is true');
  const skipped = await h.saveTabNow(h.tabs[0], false, { auto: true });
  assert.equal(skipped, false);
  assert.equal(writeAttempts, 1, 'saveTabNow skips auto retries while tab.saveFailed is true');
});

test('manual save failure opens confirmSaveFailure and supports Save as, Retry, and Cancel', async () => {
  let failWrites = true;
  let saveAsCalls = 0;
  const h = createSaveHarness({
    tabs: [{ id: 1, title: 'doc.md', path: 'C:\\notes\\doc.md', content: 'important edits', encoding: 'UTF-8', isDirty: true }],
    saveFile: async (p) => {
      if (failWrites) throw new Error('[locked] saveFile failed: sharing violation');
      return { path: p, title: 'doc.md', sig: 'sig-2' };
    },
    saveFileAs: async () => {
      saveAsCalls++;
      return null; // user cancels Save As dialog
    },
    confirmDecisions: ['saveas'],
  });

  // Choose Save As, then cancel the native Save As dialog -> tab.saveFailed stays true and text is preserved
  const res1 = await h.saveTabNow(h.tabs[0], false);
  assert.equal(res1, false);
  assert.equal(saveAsCalls, 1);
  assert.equal(h.tabs[0].saveFailed, true);
  assert.equal(h.tabs[0].isDirty, true);
  assert.equal(h.tabs[0].content, 'important edits');

  // Choose Retry after file is unlocked -> save succeeds and clears saveFailed & saveError
  failWrites = false;
  h.setConfirmDecisions(['retry']);
  const res2 = await h.saveTabNow(h.tabs[0], false);
  assert.equal(res2, true);
  assert.equal(h.tabs[0].saveFailed, false);
  assert.equal(h.tabs[0].saveError, '');
  assert.equal(h.tabs[0].isDirty, false);
});

test('encoding_lossy pauses background autosave and Save as UTF-8 upgrades tab.encoding and clears saveFailed & diskConflict', async () => {
  const seenEncodings = [];
  const h = createSaveHarness({
    tabs: [{
      id: 1,
      title: 'sjis.md',
      path: 'C:\\notes\\sjis.md',
      content: '日本語 😀 テスト',
      encoding: 'Shift_JIS',
      isDirty: true,
      diskConflict: true,
    }],
    saveFile: async (p, content, encoding) => {
      seenEncodings.push(encoding);
      if (encoding === 'Shift_JIS') {
        throw new Error('[encoding_lossy] saveFileChecked write failed: encoding error: content cannot be represented losslessly in Shift_JIS');
      }
      return { path: p, title: 'sjis.md', sig: DiskSync.sum(content) };
    },
    confirmDecisions: ['save_utf8'],
  });

  // 1. Background autosave pauses on encoding_lossy without opening a modal
  h.tabs[0].diskConflict = false;
  const autoOk = await h.saveTabNow(h.tabs[0], false, { auto: true });
  assert.equal(autoOk, false);
  assert.equal(h.tabs[0].encoding, 'Shift_JIS');
  assert.equal(h.tabs[0].saveFailed, true);
  assert.equal(h.confirmCalls.length, 0);
  const autoSkipped = await h.saveTabNow(h.tabs[0], false, { auto: true });
  assert.equal(autoSkipped, false);
  assert.deepEqual(seenEncodings, ['Shift_JIS']);

  // 2. Manual save choosing 'save_utf8' upgrades tab.encoding to 'UTF-8', writes losslessly, and clears saveFailed & diskConflict
  h.tabs[0].diskConflict = true;
  const manualOk = await h.saveTabNow(h.tabs[0], false);
  assert.equal(manualOk, true);
  assert.deepEqual(seenEncodings, ['Shift_JIS', 'Shift_JIS', 'UTF-8']);
  assert.equal(h.tabs[0].encoding, 'UTF-8');
  assert.equal(h.tabs[0].saveFailed, false);
  assert.equal(h.tabs[0].saveError, '');
  assert.equal(h.tabs[0].diskConflict, false);
  assert.equal(h.tabs[0].isDirty, false);
  assert.equal(h.tabs[0].diskSig, DiskSync.sum('日本語 😀 テスト'));
});

test('handleAutosaveStatusClick supports Save as UTF-8 upgrade and restores encoding if upgrade fails', async () => {
  let failUtf8 = true;
  const seenEncodings = [];
  const h = createSaveHarness({
    tabs: [{
      id: 1,
      title: 'euc.md',
      path: 'C:\\notes\\euc.md',
      content: '日本語 😀',
      encoding: 'EUC-JP',
      isDirty: true,
      saveFailed: true,
      saveError: '[encoding_lossy] saveFileChecked write failed: encoding error',
    }],
    activeTabId: 1,
    saveFile: async (p, content, encoding) => {
      seenEncodings.push(encoding);
      if (failUtf8) throw new Error('[locked] file locked');
      return { path: p, title: 'euc.md', sig: DiskSync.sum(content) };
    },
    confirmDecisions: ['save_utf8', 'cancel'],
  });

  await h.handleAutosaveStatusClick();
  assert.deepEqual(seenEncodings, ['UTF-8']);
  assert.equal(h.tabs[0].encoding, 'EUC-JP', 'encoding must revert when UTF-8 upgrade save fails');

  failUtf8 = false;
  h.tabs[0].saveError = '[encoding_lossy] saveFileChecked write failed: encoding error';
  h.setConfirmDecisions(['save_utf8']);
  await h.handleAutosaveStatusClick();
  assert.equal(h.tabs[0].encoding, 'UTF-8');
  assert.equal(h.tabs[0].saveFailed, false);
  assert.equal(h.tabs[0].diskConflict, false);
  assert.equal(h.tabs[0].isDirty, false);
});

test('manual save failure falls back to important toast when confirm modal is already taken', async () => {
  const h = createSaveHarness({
    tabs: [{ id: 1, title: 'doc.md', path: 'C:\\notes\\doc.md', content: 'draft', encoding: 'UTF-8', isDirty: true }],
    confirmTaken: true,
    saveFile: async () => {
      throw new Error('[disk_full] saveFile failed: no space left');
    },
  });

  const ok = await h.saveTabNow(h.tabs[0], false);
  assert.equal(ok, false);
  assert.equal(h.confirmCalls.length, 0, 'must not stack dialogs when confirmModalTaken() is true');
  assert.equal(h.messages.length, 1);
  assert.equal(h.messages[0].opts.important, true);
  assert.match(h.messages[0].text, /disk_full/);
});

test('handleAutosaveStatusClick routes to recovery and focuses failed tab when save failed, or toggles autosave when healthy', async () => {
  const h = createSaveHarness({
    tabs: [
      { id: 1, title: 'clean.md', path: 'C:\\notes\\clean.md', content: 'ok', encoding: 'UTF-8', isDirty: false, saveFailed: false },
      { id: 2, title: 'broken.md', path: 'C:\\notes\\broken.md', content: 'unsaved text', encoding: 'UTF-8', isDirty: true, saveFailed: true, saveError: '[permission_denied] ro' },
    ],
    activeTabId: 1,
    saveFileAs: async () => ({ path: 'C:\\notes\\broken-copy.md', title: 'broken-copy.md', sig: 'sig-new' }),
    confirmDecisions: ['saveas'],
  });

  // With a failed dirty tab, clicking Autosave: FAILED focuses tab 2 and opens recovery (never toggles autosave)
  await h.handleAutosaveStatusClick();
  assert.equal(h.getToggleAutoSaveCalls(), 0);
  assert.deepEqual(h.selectedTabs, [2]);
  assert.equal(h.confirmCalls.length, 1);
  assert.equal(h.tabs[1].path, 'C:\\notes\\broken-copy.md');
  assert.equal(h.tabs[1].saveFailed, false);
  assert.equal(h.tabs[1].saveError, '');
  assert.equal(h.tabs[1].isDirty, false);

  // Now no tab has a save failure -> clicking status bar toggles autosave normally
  await h.handleAutosaveStatusClick();
  assert.equal(h.getToggleAutoSaveCalls(), 1);
});

test('handleAutosaveStatusClick routes conflicted tab to saveTab without toggling autosave and prioritizes failed dirty tabs', async () => {
  const h = createSaveHarness({
    tabs: [
      { id: 1, title: 'clean.md', path: 'C:\\notes\\clean.md', content: 'ok', encoding: 'UTF-8', isDirty: false, diskConflict: false },
      { id: 2, title: 'conflict.md', path: 'C:\\notes\\conflict.md', content: 'mine', encoding: 'UTF-8', isDirty: true, diskConflict: true },
    ],
    activeTabId: 1,
  });

  await h.handleAutosaveStatusClick();
  assert.equal(h.getToggleAutoSaveCalls(), 0, 'must not toggle global autosave while conflict exists');
  assert.deepEqual(h.selectedTabs, [2], 'must focus the conflicted tab');
  assert.equal(h.saveTabCalls.length, 1);
  assert.deepEqual(h.saveTabCalls[0], { tabId: 2, forceSaveAs: false, auto: false });

  // When both failed dirty tab and conflicted tab exist, failed dirty tab takes precedence
  const hBoth = createSaveHarness({
    tabs: [
      { id: 1, title: 'conflict.md', path: 'C:\\notes\\conflict.md', content: 'mine', encoding: 'UTF-8', isDirty: true, diskConflict: true },
      { id: 2, title: 'failed.md', path: 'C:\\notes\\failed.md', content: 'err', encoding: 'UTF-8', isDirty: true, saveFailed: true, saveError: '[io] err' },
    ],
    activeTabId: 1,
    confirmDecisions: ['cancel'],
  });
  await hBoth.handleAutosaveStatusClick();
  assert.equal(hBoth.getToggleAutoSaveCalls(), 0);
  assert.deepEqual(hBoth.selectedTabs, [2], 'failed dirty tab takes precedence over conflicted tab');
  assert.equal(hBoth.confirmCalls.length, 1);
  assert.equal(hBoth.saveTabCalls.length, 0);
});

test('renderAutosaveStatus displays paused conflict label and class, with saveFailed taking precedence', async () => {
  function makeBadge() {
    const classes = new Set();
    const attrs = {};
    return {
      textContent: '',
      title: '',
      style: {},
      classList: {
        toggle(name, force) {
          if (force) classes.add(name);
          else classes.delete(name);
        },
        contains(name) { return classes.has(name); }
      },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k]; }
    };
  }
  const statAutosave = makeBadge();
  const statOverflowBtn = makeBadge();
  const state = {
    tabs: [{ id: 1, isDirty: true, diskConflict: true, saveFailed: false }],
    config: { general: { autoSave: true } },
    statAutosave,
    statOverflowBtn,
    statusOverflowMenu: null,
    t: (k) => k
  };
  vm.createContext(state);
  const render = vm.runInContext(`(function () {\n${RENDER_AUTOSAVE_STATUS_SRC}\nreturn renderAutosaveStatus;\n})()`, state);

  render();
  assert.equal(statAutosave.textContent, 'statAutosaveConflict');
  assert.equal(statAutosave.title, 'statAutosaveConflictTooltip');
  assert.equal(statAutosave.classList.contains('status-autosave-conflict'), true);
  assert.equal(statAutosave.classList.contains('status-autosave-failed'), false);
  assert.equal(statOverflowBtn.classList.contains('status-autosave-conflict'), true);

  // saveFailed takes precedence over diskConflict
  state.tabs.push({ id: 2, isDirty: true, saveFailed: true, diskConflict: false });
  render();
  assert.equal(statAutosave.textContent, 'statAutosaveFailed');
  assert.equal(statAutosave.classList.contains('status-autosave-failed'), true);
  assert.equal(statAutosave.classList.contains('status-autosave-conflict'), false);
  assert.equal(statOverflowBtn.classList.contains('status-autosave-failed'), true);
  assert.equal(statOverflowBtn.classList.contains('status-autosave-conflict'), false);
});

test('askToSaveBeforeClosing routes conflicted dirty tab directly to saveTab without chaining confirmSaveDialog', async () => {
  let confirmSaveCalls = 0;
  let saveCalls = 0;
  let lastSaveOpts = null;
  let saveResult = true;
  const tab = { id: 1, title: 'c.md', path: 'C:\\notes\\c.md', isDirty: true, diskConflict: true };
  const ctx = {
    confirmSaveDialog: async () => { confirmSaveCalls++; return 'save'; },
    saveTab: async (_t, _as, opts) => { saveCalls++; lastSaveOpts = opts; return saveResult; },
    getTab: (id) => (id === 1 ? tab : null),
    armAutoSave: () => {}
  };
  vm.createContext(ctx);
  const askToSaveBeforeClosing = vm.runInContext(`(function () {\n${ASK_TO_SAVE_BEFORE_CLOSING_SRC}\nreturn askToSaveBeforeClosing;\n})()`, ctx);

  assert.equal(await askToSaveBeforeClosing(tab), 'saved');
  assert.equal(confirmSaveCalls, 0, 'must not open confirmSaveDialog for conflicted tab');
  assert.equal(saveCalls, 1);
  assert.equal(lastSaveOpts && lastSaveOpts.closing, true);

  saveResult = 'discard';
  assert.equal(await askToSaveBeforeClosing(tab), 'discard');
  assert.equal(confirmSaveCalls, 0);
  assert.equal(saveCalls, 2);

  saveResult = false;
  assert.equal(await askToSaveBeforeClosing(tab), 'cancel');
  assert.equal(confirmSaveCalls, 0);
  assert.equal(saveCalls, 3);
});

test('Save As encoding_lossy recovery with save_utf8 preserves Save As mode, leaves original path untouched, and refreshes #stat-encoding', async () => {
  let saveFileCalls = 0;
  const saveAsCalls = [];
  const statEncoding = { textContent: 'Shift_JIS' };
  const h = createSaveHarness({
    tabs: [{
      id: 1,
      title: 'orig.md',
      path: 'C:\\notes\\orig.md',
      content: '日本語 😀',
      encoding: 'Shift_JIS',
      isDirty: true,
    }],
    activeTabId: 1,
    statEncoding,
    lastStatEncStr: 'Shift_JIS',
    saveFile: async () => {
      saveFileCalls++;
      throw new Error('saveFile must not be called during Save As recovery');
    },
    saveFileAs: async (body, encoding, startAt) => {
      saveAsCalls.push({ encoding, startAt });
      if (encoding === 'Shift_JIS') {
        throw new Error('[encoding_lossy] saveFileAs write failed: encoding error: content cannot be represented losslessly in Shift_JIS');
      }
      return { path: 'C:\\notes\\copy.md', title: 'copy.md', sig: DiskSync.sum(body) };
    },
    confirmDecisions: ['save_utf8'],
  });

  const ok = await h.saveTabNow(h.tabs[0], true);
  assert.equal(ok, true);
  assert.equal(saveFileCalls, 0, 'original file must never be overwritten via saveFile');
  assert.deepEqual(saveAsCalls, [
    { encoding: 'Shift_JIS', startAt: 'C:\\notes\\orig.md' },
    { encoding: 'UTF-8', startAt: 'C:\\notes\\orig.md' },
  ]);
  assert.equal(h.tabs[0].path, 'C:\\notes\\copy.md');
  assert.equal(h.tabs[0].encoding, 'UTF-8');
  assert.equal(h.tabs[0].saveFailed, false);
  assert.equal(h.tabs[0].saveFailedAsSaveAs, false);
  assert.equal(h.tabs[0].saveError, '');
  assert.equal(h.tabs[0].isDirty, false);
  assert.equal(statEncoding.textContent, 'UTF-8');
  assert.equal(h.getLastStatEncStr(), 'UTF-8');
});

test('Save As encoding_lossy recovery reverts tab.encoding and keeps original path when Save As dialog is cancelled', async () => {
  let saveFileCalls = 0;
  const saveAsEncodings = [];
  const statEncoding = { textContent: 'Shift_JIS' };
  const h = createSaveHarness({
    tabs: [{
      id: 1,
      title: 'orig.md',
      path: 'C:\\notes\\orig.md',
      content: '日本語 😀',
      encoding: 'Shift_JIS',
      isDirty: true,
    }],
    activeTabId: 1,
    statEncoding,
    lastStatEncStr: 'Shift_JIS',
    saveFile: async () => {
      saveFileCalls++;
      throw new Error('saveFile must not be called');
    },
    saveFileAs: async (_body, encoding) => {
      saveAsEncodings.push(encoding);
      if (encoding === 'Shift_JIS') {
        throw new Error('[encoding_lossy] saveFileAs write failed: encoding error');
      }
      return null; // user cancels Save As dialog
    },
    confirmDecisions: ['save_utf8'],
  });

  const ok = await h.saveTabNow(h.tabs[0], true);
  assert.equal(ok, false);
  assert.equal(saveFileCalls, 0);
  assert.deepEqual(saveAsEncodings, ['Shift_JIS', 'UTF-8']);
  assert.equal(h.tabs[0].path, 'C:\\notes\\orig.md');
  assert.equal(h.tabs[0].encoding, 'Shift_JIS', 'cancelling Save As dialog must restore previous encoding');
  assert.equal(h.tabs[0].saveFailed, true);
  assert.equal(h.tabs[0].saveFailedAsSaveAs, true);
  assert.equal(statEncoding.textContent, 'Shift_JIS');
  assert.equal(h.getLastStatEncStr(), 'Shift_JIS');
});

test('Save As I/O error recovery with retry stays in Save As mode and does not overwrite original path', async () => {
  let saveFileCalls = 0;
  let saveAsAttempts = 0;
  const h = createSaveHarness({
    tabs: [{
      id: 1,
      title: 'orig.md',
      path: 'C:\\notes\\orig.md',
      content: 'updated',
      encoding: 'UTF-8',
      isDirty: true,
    }],
    activeTabId: 1,
    saveFile: async () => {
      saveFileCalls++;
      throw new Error('saveFile must not be called on Save As retry');
    },
    saveFileAs: async (body) => {
      saveAsAttempts++;
      if (saveAsAttempts === 1) {
        throw new Error('[locked] saveFileAs write failed: sharing violation');
      }
      return { path: 'C:\\notes\\retried.md', title: 'retried.md', sig: DiskSync.sum(body) };
    },
    confirmDecisions: ['retry'],
  });

  const ok = await h.saveTabNow(h.tabs[0], true);
  assert.equal(ok, true);
  assert.equal(saveFileCalls, 0);
  assert.equal(saveAsAttempts, 2);
  assert.equal(h.tabs[0].path, 'C:\\notes\\retried.md');
  assert.equal(h.tabs[0].saveFailed, false);
  assert.equal(h.tabs[0].saveFailedAsSaveAs, false);
  assert.equal(h.tabs[0].isDirty, false);
});

test('handleAutosaveStatusClick preserves Save As mode for deferred save_utf8 and retry recovery and refreshes #stat-encoding', async () => {
  let saveFileCalls = 0;
  let cancelNextSaveAs = true;
  const statEncoding = { textContent: 'Shift_JIS' };
  const h = createSaveHarness({
    tabs: [{
      id: 1,
      title: 'orig.md',
      path: 'C:\\notes\\orig.md',
      content: '日本語 😀',
      encoding: 'Shift_JIS',
      isDirty: true,
    }],
    activeTabId: 1,
    statEncoding,
    lastStatEncStr: 'Shift_JIS',
    saveFile: async () => {
      saveFileCalls++;
      throw new Error('saveFile must not be called during deferred Save As recovery');
    },
    saveFileAs: async (body, encoding) => {
      if (encoding === 'Shift_JIS') {
        throw new Error('[encoding_lossy] saveFileAs write failed: encoding error');
      }
      if (cancelNextSaveAs) return null;
      return { path: 'C:\\notes\\deferred-utf8.md', title: 'deferred-utf8.md', sig: DiskSync.sum(body) };
    },
    confirmDecisions: ['cancel'],
  });

  // Initial Save As fails and user cancels the recovery modal -> deferred recovery state recorded
  const initialOk = await h.saveTabNow(h.tabs[0], true);
  assert.equal(initialOk, false);
  assert.equal(h.tabs[0].saveFailed, true);
  assert.equal(h.tabs[0].saveFailedAsSaveAs, true);

  // Deferred save_utf8 where user cancels Save As dialog -> encoding reverts, forceSaveAs was true
  h.setConfirmDecisions(['save_utf8']);
  await h.handleAutosaveStatusClick();
  assert.equal(saveFileCalls, 0);
  assert.deepEqual(h.saveTabCalls[0], { tabId: 1, forceSaveAs: true, auto: false });
  assert.equal(h.tabs[0].encoding, 'Shift_JIS');
  assert.equal(h.tabs[0].path, 'C:\\notes\\orig.md');
  assert.equal(statEncoding.textContent, 'Shift_JIS');

  // Deferred save_utf8 succeeds -> writes to new path as UTF-8 and refreshes #stat-encoding
  cancelNextSaveAs = false;
  h.setConfirmDecisions(['save_utf8']);
  await h.handleAutosaveStatusClick();
  assert.equal(saveFileCalls, 0);
  assert.deepEqual(h.saveTabCalls[1], { tabId: 1, forceSaveAs: true, auto: false });
  assert.equal(h.tabs[0].path, 'C:\\notes\\deferred-utf8.md');
  assert.equal(h.tabs[0].encoding, 'UTF-8');
  assert.equal(h.tabs[0].saveFailed, false);
  assert.equal(h.tabs[0].saveFailedAsSaveAs, false);
  assert.equal(statEncoding.textContent, 'UTF-8');
  assert.equal(h.getLastStatEncStr(), 'UTF-8');

  // Deferred retry after a Save As I/O failure also preserves forceSaveAs = true
  let retrySaveFileCalls = 0;
  let retrySaveAsCalls = 0;
  const hRetry = createSaveHarness({
    tabs: [{
      id: 1,
      title: 'orig.md',
      path: 'C:\\notes\\orig.md',
      content: 'draft',
      encoding: 'UTF-8',
      isDirty: true,
    }],
    activeTabId: 1,
    saveFile: async () => {
      retrySaveFileCalls++;
      throw new Error('saveFile must not be called on deferred Save As retry');
    },
    saveFileAs: async (body) => {
      retrySaveAsCalls++;
      if (retrySaveAsCalls === 1) throw new Error('[permission_denied] saveFileAs failed');
      return { path: 'C:\\notes\\retry-copy.md', title: 'retry-copy.md', sig: DiskSync.sum(body) };
    },
    confirmDecisions: ['cancel'],
  });
  await hRetry.saveTabNow(hRetry.tabs[0], true);
  assert.equal(hRetry.tabs[0].saveFailedAsSaveAs, true);
  hRetry.setConfirmDecisions(['retry']);
  await hRetry.handleAutosaveStatusClick();
  assert.equal(retrySaveFileCalls, 0);
  assert.deepEqual(hRetry.saveTabCalls[0], { tabId: 1, forceSaveAs: true, auto: false });
  assert.equal(hRetry.tabs[0].path, 'C:\\notes\\retry-copy.md');
  assert.equal(hRetry.tabs[0].saveFailed, false);
  assert.equal(hRetry.tabs[0].saveFailedAsSaveAs, false);
});

test('in-place UTF-8 upgrade refreshes #stat-encoding for the active tab without clobbering inactive tabs', async () => {
  const statEncoding = { textContent: 'Shift_JIS' };
  const h = createSaveHarness({
    tabs: [
      { id: 1, title: 'active.md', path: 'C:\\notes\\active.md', content: '日本語 😀', encoding: 'Shift_JIS', isDirty: true },
      { id: 2, title: 'bg.md', path: 'C:\\notes\\bg.md', content: 'bg', encoding: 'UTF-8', isDirty: true },
    ],
    activeTabId: 1,
    statEncoding,
    lastStatEncStr: 'Shift_JIS',
    saveFile: async (p, content, encoding) => {
      if (encoding === 'Shift_JIS') {
        throw new Error('[encoding_lossy] saveFileChecked write failed: encoding error');
      }
      return { path: p, title: path.basename(p), sig: DiskSync.sum(content) };
    },
    confirmDecisions: ['save_utf8'],
  });

  // Saving an inactive UTF-8 tab must not clobber the active Shift_JIS tab's status label
  const bgOk = await h.saveTabNow(h.tabs[1], false);
  assert.equal(bgOk, true);
  assert.equal(statEncoding.textContent, 'Shift_JIS');
  assert.equal(h.getLastStatEncStr(), 'Shift_JIS');

  // Upgrading the active tab in-place to UTF-8 refreshes #stat-encoding and lastStatEncStr immediately
  const activeOk = await h.saveTabNow(h.tabs[0], false);
  assert.equal(activeOk, true);
  assert.equal(h.tabs[0].encoding, 'UTF-8');
  assert.equal(statEncoding.textContent, 'UTF-8');
  assert.equal(h.getLastStatEncStr(), 'UTF-8');
});

queue.then(() => {
  console.log(`PASS: save_failure_recovery_test (${passed} tests)`);
}).catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
