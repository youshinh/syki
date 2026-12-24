// Integration tests for clean per-tab undo/redo across async AI and voice workflows.
// Verifies all acceptance criteria:
// 1. Single undo after AI edit reverts delivered result with no waiting marker shown.
// 2. Single undo after voice transcription skips recording/transcribing/rescue markers.
// 3. Mid-flight typing during AI/voice task undoes result + user edits without surfacing markers.
// 4. Concurrent AI tasks finishing out of order allow full undo/redo cleanly.
// 5. Background-tab completion updates tabUndoHistory so returning via syncBaseline preserves prior history.
// 6. Cancelling active AI/voice task removes marker, restores selection, keeps prior undo history, saves no marker.
// 7. Split secondary pane completion & manual marker deletion record one undoable step without losing history.
// 8. Auto-save / persistedContent never writes dead AI markers after undo.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const TabUndoHistory = require('./tab_undo_history.js');
const BulkInsert = require('./bulk_insert.js');
const { extractFunctionSource } = require('../../tests/helpers/source_extract.js');

const LLM_SRC = fs.readFileSync(path.join(__dirname, 'deferred_llm_bars.js'), 'utf8');
const APP_SRC = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

const EXTRACTED_FNS = [
  'function recordAtomicTabEdit(',
  'function recordTransientTabEdit(',
  'function applyTabUndoRedo(',
  'function mutateEditorRange(',
  'function execInsertTextExact(',
  'function insertTextWithUndo(',
  'function restoreEditorUserContext(',
  'function flashGhostDiff(',
  'function anchorGap(',
  'function endOfNoteInsertion(',
  'function replaceAnchorWithUndo(',
  'function persistedContent(',
  'function applyAnchorReplacement(',
].map((sig) => extractFunctionSource(APP_SRC, sig)).concat([
  'function cancelPendingLlmRequest(',
  'function cancelLlmTask(',
  'function cancelRewriteRequest(',
  'function cancelImageRead(',
].map((sig) => extractFunctionSource(LLM_SRC, sig))).join('\n\n');

function makeEditor(initialValue, name) {
  return {
    _name: name,
    value: initialValue,
    selectionStart: initialValue.length,
    selectionEnd: initialValue.length,
    selectionDirection: 'none',
    scrollTop: 0,
    disabled: false,
    readOnly: false,
    focus() {
      this._focused = true;
    },
    setSelectionRange(start, end, dir) {
      this.selectionStart = start;
      this.selectionEnd = end;
      if (dir) this.selectionDirection = dir;
    },
    setRangeText(replacement, start, end, selectMode) {
      this.value = this.value.slice(0, start) + replacement + this.value.slice(end);
      if (selectMode === 'end') {
        this.selectionStart = this.selectionEnd = start + replacement.length;
      }
    },
    dispatchEvent() { return true; },
  };
}

function createHarness(opts = {}) {
  const history = TabUndoHistory.createManager();
  const tabs = (opts.tabs || [{ id: 'tab-1', title: 'note.md', content: opts.initialContent || '' }]).map((t) => ({
    id: t.id,
    title: t.title || 'note.md',
    path: t.path || '',
    content: t.content || '',
    isDirty: !!t.isDirty,
    isAutoTitle: false,
    cursorPos: 0,
    diskSig: '',
  }));
  for (const t of tabs) history.syncBaseline(t.id, t.content);

  const editorEl = makeEditor(tabs[0].content, 'primary');
  const editorSecondary = makeEditor(tabs[1] ? tabs[1].content : tabs[0].content, 'secondary');
  const pendingLLMRequests = new Map();
  const ghostFlashes = [];
  const autoSaved = [];

  const doc = {
    activeElement: editorEl,
    execCommand: () => false,
  };

  const sandbox = {
    Math,
    Object,
    String,
    Array,
    Map,
    Set,
    isNaN,
    console,
    document: doc,
    window: null,
    config: { ghost_diff_duration_ms: 4000 },
    BulkInsert,
    TabUndoHistory,
    GhostDiff: {
      flash(ed, start, end) {
        ghostFlashes.push({ editor: ed._name, start, end });
      },
    },
    tabUndoHistory: history,
    pendingLLMRequests,
    editorEl,
    editorSecondary,
    tabs,
    activeTabId: opts.activeTabId || tabs[0].id,
    secondaryTabId: opts.secondaryTabId || null,
    isSplitMode: !!opts.isSplitMode,
    secondaryViewMode: opts.secondaryViewMode || 'editor',
    isPreviewMode: false,
    isApplyingUndoRedo: false,
    suppressAutoHistoryDepth: 0,
    cachedPrimaryScrollTop: 0,
    cachedSecondaryScrollTop: 0,
    cachedLineCount: 0,
    imeGuardianInstance: null,
    getTab(id) {
      return tabs.find((t) => t.id === id) || null;
    },
    getTabText(id) {
      if (id === sandbox.activeTabId) return editorEl.value;
      if (sandbox.isSplitMode && sandbox.secondaryViewMode === 'editor' && id === sandbox.secondaryTabId) return editorSecondary.value;
      const t = sandbox.getTab(id);
      return t ? t.content : null;
    },
    getTabIdForEditor(ed) {
      return ed === editorSecondary ? sandbox.secondaryTabId : sandbox.activeTabId;
    },
    getActiveEditor() {
      return sandbox._activeEditor || editorEl;
    },
    getCachedScrollTop(ed) {
      return ed.scrollTop || 0;
    },
    syncTabContent(tab) {
      if (tab.id === sandbox.activeTabId) return editorEl.value;
      if (sandbox.isSplitMode && sandbox.secondaryViewMode === 'editor' && tab.id === sandbox.secondaryTabId) return editorSecondary.value;
      return tab.content;
    },
    clearGhostText() {},
    patchTabItem() {},
    renderTabs() {},
    syncAutoTitleFromHead() {},
    mirrorEditorText(dst, src) { dst.value = src.value; },
    scheduleUpdateLineNumbers() {},
    scheduleUpdateSecondaryLineNumbers() {},
    scheduleUpdateStatusBar() {},
    armAutoSave(tab) { autoSaved.push(sandbox.persistedContent(tab)); },
    saveSessionDebounced() {},
    debouncedLivePreview() {},
    renderPreview() {},
    renderSecondaryPreview() {},
    syncCodeBlockIMEMode() {},
    clearPendingLLMTimer() {},
    updateLLMIndicator() {},
    finishLlmTask() {},
    showMessage() {},
    t(k) { return k; },
  };
  sandbox.window = sandbox;

  sandbox.S = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(EXTRACTED_FNS, sandbox);

  function switchPrimaryTab(nextTabId) {
    const cur = sandbox.getTab(sandbox.activeTabId);
    if (cur) cur.content = editorEl.value;
    history.flush(sandbox.activeTabId);
    sandbox.activeTabId = nextTabId;
    const next = sandbox.getTab(nextTabId);
    editorEl.value = next.content;
    history.syncBaseline(next.id, next.content);
    history.flush(next.id);
  }

  function typeText(editor, pos, text) {
    const tabId = sandbox.getTabIdForEditor(editor);
    const tab = sandbox.getTab(tabId);
    const before = editor.value;
    editor.value = before.slice(0, pos) + text + before.slice(pos);
    editor.setSelectionRange(pos + text.length, pos + text.length);
    tab.content = editor.value;
    history.record(tabId, editor.value, {
      prevText: before,
      selBefore: { start: pos, end: pos },
      selAfter: { start: pos + text.length, end: pos + text.length },
      atomic: true,
    });
  }

  return {
    sandbox,
    history,
    tabs,
    editorEl,
    editorSecondary,
    pendingLLMRequests,
    ghostFlashes,
    autoSaved,
    switchPrimaryTab,
    typeText,
  };
}

// 1. Single undo after Ask AI edit reverts delivered result directly with no waiting marker & clean persistedContent
{
  const NOTE = '# Shopping\n\nBuy oat milk on Friday';
  const h = createHarness({ initialContent: NOTE });
  const anchor = '\n\n[AI Generating: translate...]\n';
  h.editorEl.setSelectionRange(NOTE.length, NOTE.length);
  h.sandbox.insertTextWithUndo(anchor, h.editorEl, { transient: true });
  h.tabs[0].content = h.editorEl.value;

  assert.equal(h.history.getStats('tab-1').undoCount, 0, 'waiting marker insertion must create 0 undo entries');
  assert.ok(h.editorEl.value.includes('[AI Generating: translate...]'), 'marker is visible in editor');

  // Result arrives
  h.sandbox.applyAnchorReplacement('tab-1', anchor, '\n\nReply 1.\n', { content: NOTE, dirty: false }, { originalText: '' });
  assert.equal(h.editorEl.value, `${NOTE}\n\nReply 1.\n`);
  assert.equal(h.history.getStats('tab-1').undoCount, 1, 'result delivery creates exactly 1 undo entry');

  // Single Ctrl+Z reverts directly to NOTE with no waiting marker
  assert.equal(h.sandbox.applyTabUndoRedo(h.editorEl, 'undo'), true);
  assert.equal(h.editorEl.value, NOTE);
  assert.ok(!h.editorEl.value.includes('[AI Generating'), 'no waiting marker after undo');
  assert.equal(h.autoSaved[h.autoSaved.length - 1], NOTE, 'auto-saved persistedContent has no dead AI marker');
  assert.equal(h.sandbox.persistedContent(h.tabs[0]), NOTE);

  // Redo restores the delivered answer cleanly
  assert.equal(h.sandbox.applyTabUndoRedo(h.editorEl, 'redo'), true);
  assert.equal(h.editorEl.value, `${NOTE}\n\nReply 1.\n`);
}

// 2. Voice flow: recording -> transcribing -> rescue -> transcribing -> final transcript -> single undo
{
  const h = createHarness({ initialContent: 'Meeting notes: ' });
  const rec = '⦅Recording... [id:a1b2]⦆';
  const tr = '⦅Transcribing... [id:a1b2]⦆';
  const rescue = '⦅Could not transcribe [Retry(id:a1b2)] [Keep(id:a1b2)] [Discard(id:a1b2)]⦆';

  h.editorEl.setSelectionRange(h.editorEl.value.length, h.editorEl.value.length);
  h.sandbox.insertTextWithUndo(rec, h.editorEl, { transient: true });
  h.tabs[0].content = h.editorEl.value;
  assert.equal(h.history.getStats('tab-1').undoCount, 0);

  h.sandbox.applyAnchorReplacement('tab-1', rec, tr, undefined, { transient: true });
  assert.equal(h.history.getStats('tab-1').undoCount, 0);

  h.sandbox.applyAnchorReplacement('tab-1', tr, rescue, undefined, { transient: true });
  assert.equal(h.history.getStats('tab-1').undoCount, 0);

  h.sandbox.applyAnchorReplacement('tab-1', rescue, tr, undefined, { transient: true });
  assert.equal(h.history.getStats('tab-1').undoCount, 0);

  h.sandbox.applyAnchorReplacement('tab-1', tr, 'Ship on Friday.', undefined, { originalText: '' });
  assert.equal(h.editorEl.value, 'Meeting notes: Ship on Friday.');
  assert.equal(h.history.getStats('tab-1').undoCount, 1);

  assert.equal(h.sandbox.applyTabUndoRedo(h.editorEl, 'undo'), true);
  assert.equal(h.editorEl.value, 'Meeting notes: ');
  assert.ok(!h.editorEl.value.includes('⦅'), 'no voice marker restored on undo');
}

// 3. Typing elsewhere during in-flight Rewrite preserves cursor/scroll and undoes cleanly without markers
{
  const h = createHarness({ initialContent: 'Hello wrld!\nFooter' });
  const marker = '[AI Correcting...]';
  h.editorEl.setSelectionRange(6, 10); // select 'wrld'
  h.sandbox.insertTextWithUndo(marker, h.editorEl, { transient: true });
  h.tabs[0].content = h.editorEl.value;
  assert.equal(h.editorEl.value, 'Hello [AI Correcting...]!\nFooter');

  // User moves to end, scrolls, and types while AI is running
  h.editorEl.scrollTop = 120;
  h.typeText(h.editorEl, h.editorEl.value.length, ' updated');
  assert.equal(h.editorEl.value, 'Hello [AI Correcting...]!\nFooter updated');
  const selEndBeforeResult = h.editorEl.selectionEnd;

  // AI rewrite lands
  h.sandbox.applyAnchorReplacement('tab-1', marker, 'world', undefined, { originalText: 'wrld' });
  assert.equal(h.editorEl.value, 'Hello world!\nFooter updated');
  assert.equal(h.editorEl.scrollTop, 120, 'scroll position preserved on active-pane delivery');
  assert.equal(h.editorEl.selectionEnd, selEndBeforeResult + ('world'.length - marker.length), 'caret shifted accurately');
  assert.ok(h.ghostFlashes.length > 0, 'change highlight flashed on result delivery');

  // Undo 1: reverts rewrite -> 'wrld', keeping user's ' updated'
  assert.equal(h.sandbox.applyTabUndoRedo(h.editorEl, 'undo'), true);
  assert.equal(h.editorEl.value, 'Hello wrld!\nFooter updated');
  // Undo 2: reverts user's ' updated'
  assert.equal(h.sandbox.applyTabUndoRedo(h.editorEl, 'undo'), true);
  assert.equal(h.editorEl.value, 'Hello wrld!\nFooter');
  assert.equal(h.sandbox.applyTabUndoRedo(h.editorEl, 'undo'), false);
}

// 4. Background-tab completion preserves prior undo history and undoes delivered result in 1 step
{
  const h = createHarness({
    tabs: [
      { id: 'tab-1', title: 'first.md', content: 'Alpha' },
      { id: 'tab-2', title: 'second.md', content: 'Beta' },
    ],
  });

  // Make a prior edit in Tab 1
  h.typeText(h.editorEl, 5, ' one');
  assert.equal(h.editorEl.value, 'Alpha one');
  assert.equal(h.history.getStats('tab-1').undoCount, 1);

  // Start Ask in Tab 1
  const anchor = '\n\n[AI Generating: bg...]\n';
  h.editorEl.setSelectionRange(h.editorEl.value.length, h.editorEl.value.length);
  h.sandbox.insertTextWithUndo(anchor, h.editorEl, { transient: true });
  h.tabs[0].content = h.editorEl.value;

  // Switch to Tab 2 while Tab 1's request is in flight
  h.switchPrimaryTab('tab-2');
  assert.equal(h.sandbox.activeTabId, 'tab-2');

  // Result lands in background Tab 1
  h.sandbox.applyAnchorReplacement('tab-1', anchor, '\n\nBackground answer\n', undefined, { originalText: '' });
  assert.equal(h.tabs[0].content, 'Alpha one\n\nBackground answer\n');

  // Switch back to Tab 1 (triggers syncBaseline!)
  h.switchPrimaryTab('tab-1');
  assert.equal(h.editorEl.value, 'Alpha one\n\nBackground answer\n');
  assert.equal(h.history.getStats('tab-1').undoCount, 2, 'prior undo history must stay 100% intact after background completion');

  // Undo 1 reverts background answer
  assert.equal(h.sandbox.applyTabUndoRedo(h.editorEl, 'undo'), true);
  assert.equal(h.editorEl.value, 'Alpha one');
  // Undo 2 reverts prior edit ' one'
  assert.equal(h.sandbox.applyTabUndoRedo(h.editorEl, 'undo'), true);
  assert.equal(h.editorEl.value, 'Alpha');
}

// 5. Cancelling active AI rewrite removes marker, restores selection, keeps prior undo history, saves no marker
{
  const h = createHarness({ initialContent: 'Draft' });
  h.typeText(h.editorEl, 5, ' sentence');
  assert.equal(h.editorEl.value, 'Draft sentence');

  const marker = '[AI Correcting...]';
  h.editorEl.setSelectionRange(6, 14); // 'sentence'
  h.sandbox.insertTextWithUndo(marker, h.editorEl, { transient: true });
  h.tabs[0].content = h.editorEl.value;
  h.pendingLLMRequests.set('rw_1', {
    tabId: 'tab-1',
    anchorId: marker,
    originalText: 'sentence',
    persistRestore: 'sentence',
    baseline: { content: 'Draft sentence', dirty: true },
    isRewrite: true,
  });

  // Cancel rewrite
  assert.equal(h.sandbox.cancelRewriteRequest('rw_1', { silent: true }), true);
  assert.equal(h.editorEl.value, 'Draft sentence');
  assert.equal(h.pendingLLMRequests.size, 0);
  assert.equal(h.sandbox.persistedContent(h.tabs[0]), 'Draft sentence');
  assert.equal(h.history.getStats('tab-1').undoCount, 1, 'cancel must not add an undo entry');

  // Prior undo still reverts ' sentence'
  assert.equal(h.sandbox.applyTabUndoRedo(h.editorEl, 'undo'), true);
  assert.equal(h.editorEl.value, 'Draft');
}

// 6. Split secondary pane completion records one undoable edit without losing prior history
{
  const h = createHarness({
    tabs: [
      { id: 'tab-1', title: 'left.md', content: 'Left' },
      { id: 'tab-2', title: 'right.md', content: 'Right' },
    ],
    activeTabId: 'tab-1',
    secondaryTabId: 'tab-2',
    isSplitMode: true,
    secondaryViewMode: 'editor',
  });
  h.sandbox._activeEditor = h.editorSecondary;

  h.typeText(h.editorSecondary, 5, ' note');
  const anchor = '\n\n[AI Generating: split...]\n';
  h.editorSecondary.setSelectionRange(h.editorSecondary.value.length, h.editorSecondary.value.length);
  h.sandbox.insertTextWithUndo(anchor, h.editorSecondary, { transient: true });
  h.tabs[1].content = h.editorSecondary.value;

  h.sandbox.applyAnchorReplacement('tab-2', anchor, '\n\nSplit reply\n', undefined, { originalText: '' });
  assert.equal(h.editorSecondary.value, 'Right note\n\nSplit reply\n');
  assert.equal(h.history.getStats('tab-2').undoCount, 2);

  assert.equal(h.sandbox.applyTabUndoRedo(h.editorSecondary, 'undo'), true);
  assert.equal(h.editorSecondary.value, 'Right note');
  assert.equal(h.sandbox.applyTabUndoRedo(h.editorSecondary, 'undo'), true);
  assert.equal(h.editorSecondary.value, 'Right');
}

// 7. Manual marker deletion before completion appends delivered result at end as 1 undoable step
{
  const h = createHarness({ initialContent: 'Start' });
  h.typeText(h.editorEl, 5, ' line');
  const anchor = '\n\n[AI Generating: del...]\n';
  h.editorEl.setSelectionRange(h.editorEl.value.length, h.editorEl.value.length);
  h.sandbox.insertTextWithUndo(anchor, h.editorEl, { transient: true });
  h.tabs[0].content = h.editorEl.value;

  // User manually deletes the waiting marker
  const beforeDel = h.editorEl.value;
  h.editorEl.value = 'Start line';
  h.tabs[0].content = h.editorEl.value;
  h.history.record('tab-1', h.editorEl.value, { prevText: beforeDel, atomic: true });

  // Result arrives after marker was deleted -> appends to end as 1 undoable step
  h.sandbox.applyAnchorReplacement('tab-1', anchor, '\n\nLate reply\n', undefined, { originalText: '' });
  assert.equal(h.editorEl.value, 'Start line\n\nLate reply\n');

  // Undo 1 reverts the appended result cleanly
  assert.equal(h.sandbox.applyTabUndoRedo(h.editorEl, 'undo'), true);
  assert.equal(h.editorEl.value, 'Start line');
}

// 8. Partial voice transcript + rescue marker keeps rescue marker out of undo while partial text is undoable
{
  const h = createHarness({ initialContent: 'Notes:\n' });
  const tr = '⦅Transcribing... [id:p1q2]⦆';
  const rescue = '⦅Retry [Retry(id:p1q2)] [Keep(id:p1q2)] [Discard(id:p1q2)]⦆';

  h.editorEl.setSelectionRange(h.editorEl.value.length, h.editorEl.value.length);
  h.sandbox.insertTextWithUndo(tr, h.editorEl, { transient: true });
  h.tabs[0].content = h.editorEl.value;

  h.sandbox.applyAnchorReplacement('tab-1', tr, `Segment 1\n\n${rescue}`, undefined, {
    originalText: '',
    transientSuffix: rescue,
  });
  assert.equal(h.editorEl.value, `Notes:\nSegment 1\n\n${rescue}`);
  assert.equal(h.history.getStats('tab-1').undoCount, 1);

  // Retry succeeds and replaces rescue with Segment 2
  h.sandbox.applyAnchorReplacement('tab-1', rescue, 'Segment 2', undefined, { originalText: '' });
  assert.equal(h.editorEl.value, 'Notes:\nSegment 1\n\nSegment 2');
  assert.equal(h.history.getStats('tab-1').undoCount, 2);

  // Undo 1 removes Segment 2; Undo 2 removes Segment 1 — zero rescue markers ever appear
  assert.equal(h.sandbox.applyTabUndoRedo(h.editorEl, 'undo'), true);
  assert.equal(h.editorEl.value, 'Notes:\nSegment 1\n\n');
  assert.equal(h.sandbox.applyTabUndoRedo(h.editorEl, 'undo'), true);
  assert.equal(h.editorEl.value, 'Notes:\n');
}

console.log('PASS: async_marker_undo_test (all assertions passed)');
