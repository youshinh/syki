// Unit tests for mutateEditorRange and migrated editor mutation callers in frontend/js/app.js.
// Mirrors frontend/js/bulk_insert_test.js and verifies setRangeText, .value fallback,
// custom selBefore/selAfter hints, finally cleanup, TabUndoHistory atomicity, and zero
// document.execCommand calls on editor panes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const BulkInsert = require('./bulk_insert.js');
const LineOperations = require('./line_operations.js');
const TabUndoHistory = require('./tab_undo_history.js');

const APP_SRC = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function extractFunctionSource(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start !== -1, `Expected function not found in app.js: ${signature}`);
  let parenDepth = 0;
  let seenParams = false;
  let braceDepth = 0;
  let inFunc = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (!inFunc) {
      if (ch === '(') {
        parenDepth++;
        seenParams = true;
      } else if (ch === ')') {
        parenDepth--;
      } else if (ch === '{' && seenParams && parenDepth === 0) {
        braceDepth = 1;
        inFunc = true;
      }
      continue;
    }
    if (ch === '{') {
      braceDepth++;
    } else if (ch === '}') {
      braceDepth--;
      if (braceDepth === 0) {
        return src.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Could not find closing brace for ${signature}`);
}

class FakeEvent {
  constructor(type, init) {
    this.type = type;
    Object.assign(this, init || {});
  }
}

class FakeInputEvent extends FakeEvent {}

function fakeEditor(opts) {
  const cfg = opts || {};
  const seen = [];
  const handlers = [];
  const rangeCalls = [];
  const ed = {
    value: typeof cfg.value === 'string' ? cfg.value : '',
    selectionStart: typeof cfg.selectionStart === 'number' ? cfg.selectionStart : 0,
    selectionEnd: typeof cfg.selectionEnd === 'number' ? cfg.selectionEnd : 0,
    selectionDirection: 'none',
    scrollTop: 0,
    disabled: !!cfg.disabled,
    readOnly: !!cfg.readOnly,
    seen,
    handlers,
    rangeCalls,
    focus() {},
    blur() {},
    addEventListener(type, fn, capture) {
      if (type === 'input') handlers.push({ fn, capture });
    },
    removeEventListener(type, fn) {
      const i = handlers.findIndex((h) => h.fn === fn);
      if (i >= 0) handlers.splice(i, 1);
    },
    dispatchEvent(ev) {
      seen.push(ev);
      handlers.slice().forEach((h) => h.fn(ev));
      return true;
    },
  };
  if (cfg.withSetRangeText !== false) {
    ed.setRangeText = function (replacement, start, end, selectMode) {
      rangeCalls.push({ replacement, start, end, selectMode });
      if (typeof cfg.onSetRangeText === 'function') cfg.onSetRangeText(replacement, start, end, selectMode);
      ed.value = ed.value.slice(0, start) + replacement + ed.value.slice(end);
      const caret = start + replacement.length;
      ed.selectionStart = caret;
      ed.selectionEnd = caret;
    };
  }
  if (cfg.withSetSelectionRange !== false) {
    ed.setSelectionRange = function (start, end) {
      ed.selectionStart = start;
      ed.selectionEnd = end;
    };
  }
  return ed;
}

const FN_SOURCES = [
  'function recordAutoHistory(',
  'function recordAtomicTabEdit(',
  'function mutateEditorRange(',
  'function execInsertTextExact(',
  'function insertTextWithUndo(',
  'function restoreEditorUserContext(',
  'function anchorGap(',
  'function endOfNoteInsertion(',
  'function replaceAnchorWithUndo(',
  'function executeMoveLine(',
  'function executeDuplicateLine(',
  'function executeDeleteLine(',
  'function replaceEditorRange(',
  'function startImeRetype(',
  'function editThroughEditor(',
].map((sig) => extractFunctionSource(APP_SRC, sig)).join('\n\n');

function createHarness(opts) {
  const cfg = opts || {};
  const commands = [];
  const editorEl = cfg.editor || fakeEditor({ value: cfg.value || '', selectionStart: cfg.selectionStart || 0, selectionEnd: cfg.selectionEnd || 0 });
  const tab = { id: 'tab-1', content: editorEl.value };
  const tabUndoHistory = TabUndoHistory.createManager({ now: () => 1000 });
  tabUndoHistory.syncBaseline(tab.id, editorEl.value);

  const retypeCalls = [];
  const sandbox = {
    Math,
    Object,
    Promise,
    WeakMap,
    isNaN,
    setTimeout: () => 1,
    clearTimeout: () => {},
    Event: FakeEvent,
    InputEvent: cfg.noInputEvent ? undefined : FakeInputEvent,
    document: {
      activeElement: cfg.activeElement !== undefined ? cfg.activeElement : null,
      body: {},
      execCommand(name, showUi, value) {
        commands.push({ name, showUi, value });
        return true;
      },
    },
    window: {
      BulkInsert: BulkInsert,
      LineOperations: LineOperations,
      backend: {
        retypeWithImeAsync(id, romaji) {
          retypeCalls.push({ id, romaji });
          return Promise.resolve();
        },
      },
    },
    editorEl,
    editorSecondary: null,
    activePane: 'primary',
    suppressAutoHistoryDepth: 0,
    isComposing: false,
    isApplyingUndoRedo: false,
    pendingBeforeInput: new WeakMap(),
    tabUndoHistory,
    imeRetypeSeq: 0,
    IME_RETYPE_WAIT_MS: 500,
    pendingImeRetype: null,
    getCachedScrollTop: () => 0,
    getTabIdForEditor: () => tab.id,
    getActiveEditor: () => editorEl,
    flashGhostDiff: () => {},
    hideCursorAura: () => {},
    triggerCursorAuraDebounced: () => {},
    updatePaneFocusClasses: () => {},
    finishImeRetype: () => {},
    ensureFeature: () => Promise.resolve(),
    onEditorInput(ed) {
      const target = ed || editorEl;
      tab.content = target.value;
      sandbox.recordAutoHistory(target, tab);
    },
  };

  if (cfg.attachInputListener !== false) {
    editorEl.addEventListener('input', () => {
      sandbox.onEditorInput(editorEl);
    });
  }

  vm.createContext(sandbox);
  vm.runInContext(FN_SOURCES, sandbox);

  return { sandbox, editorEl, tab, tabUndoHistory, commands, retypeCalls };
}

// 1. mutateEditorRange uses setRangeText, sets atomic/selBefore hints, and dispatches InputEvent('insertText')
(function mutateUsesSetRangeTextAndPassesSelectionHint() {
  const { sandbox, commands } = createHarness({ attachInputListener: false });
  const ed = fakeEditor({ value: 'hello [replace] world', selectionStart: 6, selectionEnd: 15 });
  let observedAtomic = null;
  let observedSelBefore = null;
  ed.addEventListener('input', () => {
    observedAtomic = ed.__sykiBulkInsertAtomic;
    observedSelBefore = ed.__sykiBulkInsertSelBefore
      ? { start: ed.__sykiBulkInsertSelBefore.start, end: ed.__sykiBulkInsertSelBefore.end }
      : ed.__sykiBulkInsertSelBefore;
  });

  assert.strictEqual(sandbox.mutateEditorRange(ed, 6, 15, 'a < b\n&\nc'), true);
  assert.strictEqual(commands.length, 0, 'does not call document.execCommand');
  assert.strictEqual(ed.rangeCalls.length, 1);
  assert.deepStrictEqual(ed.rangeCalls[0], { replacement: 'a < b\n&\nc', start: 6, end: 15, selectMode: 'end' });
  assert.strictEqual(ed.value, 'hello a < b\n&\nc world');
  assert.strictEqual(ed.selectionStart, 15);
  assert.strictEqual(ed.selectionEnd, 15);
  assert.strictEqual(ed.seen.length, 1);
  assert.ok(ed.seen[0] instanceof FakeInputEvent, 'prefers InputEvent when available');
  assert.strictEqual(ed.seen[0].type, 'input');
  assert.strictEqual(ed.seen[0].bubbles, true);
  assert.strictEqual(ed.seen[0].inputType, 'insertText');
  assert.strictEqual(observedAtomic, true, 'atomic flag is set during input event');
  assert.deepStrictEqual(observedSelBefore, { start: 6, end: 15 }, 'selBefore hint is set during input event');
  assert.strictEqual(ed.__sykiBulkInsertAtomic, false, 'atomic flag is cleared after mutate');
  assert.strictEqual(ed.__sykiBulkInsertSelBefore, null, 'selBefore hint is cleared after mutate');
})();

// 2. Empty-string deletion dispatches deleteContentBackward and falls back to Event when InputEvent is absent
(function mutateEmptyStringDeletionAndEventFallback() {
  const { sandbox, commands } = createHarness({ noInputEvent: true, attachInputListener: false });
  const ed = fakeEditor({ value: 'hello world', selectionStart: 5, selectionEnd: 11 });
  assert.strictEqual(sandbox.mutateEditorRange(ed, 5, 11, ''), true);
  assert.strictEqual(commands.length, 0);
  assert.strictEqual(ed.value, 'hello');
  assert.strictEqual(ed.selectionStart, 5);
  assert.strictEqual(ed.selectionEnd, 5);
  assert.strictEqual(ed.seen.length, 1);
  assert.ok(ed.seen[0] instanceof FakeEvent, 'falls back to Event when InputEvent is unavailable');
  assert.strictEqual(ed.seen[0].inputType, 'deleteContentBackward');
  assert.strictEqual(ed.seen[0].bubbles, true);
})();

// 3. Falls back to .value slicing when setRangeText (and setSelectionRange) is unavailable
(function mutateFallsBackToValueSlicing() {
  const { sandbox } = createHarness({ attachInputListener: false });
  const ed = fakeEditor({
    value: 'start middle end',
    selectionStart: 6,
    selectionEnd: 12,
    withSetRangeText: false,
  });
  let observedSelBefore = null;
  ed.addEventListener('input', () => {
    observedSelBefore = ed.__sykiBulkInsertSelBefore
      ? { start: ed.__sykiBulkInsertSelBefore.start, end: ed.__sykiBulkInsertSelBefore.end }
      : ed.__sykiBulkInsertSelBefore;
  });
  assert.strictEqual(sandbox.mutateEditorRange(ed, 6, 12, 'INSERTED\nLINE'), true);
  assert.strictEqual(ed.value, 'start INSERTED\nLINE end');
  assert.strictEqual(ed.selectionStart, 19);
  assert.strictEqual(ed.selectionEnd, 19);
  assert.strictEqual(ed.seen.length, 1);
  assert.deepStrictEqual(observedSelBefore, { start: 6, end: 12 });
  assert.strictEqual(ed.__sykiBulkInsertAtomic, false);
  assert.strictEqual(ed.__sykiBulkInsertSelBefore, null);

  const minimalEd = fakeEditor({
    value: 'ab',
    selectionStart: 1,
    selectionEnd: 1,
    withSetRangeText: false,
    withSetSelectionRange: false,
  });
  assert.strictEqual(sandbox.mutateEditorRange(minimalEd, 1, 1, 'XYZ'), true);
  assert.strictEqual(minimalEd.value, 'aXYZb');
  assert.strictEqual(minimalEd.selectionStart, 4);
  assert.strictEqual(minimalEd.selectionEnd, 4);
})();

// 4. Custom selBefore and selAfter hints and out-of-bounds clamping
(function mutateRespectsCustomSelectionHintsAndClampsRange() {
  const { sandbox } = createHarness({ attachInputListener: false });
  const ed = fakeEditor({ value: 'alpha\nbeta', selectionStart: 2, selectionEnd: 4 });
  let observedSelBefore = null;
  let observedSelAfter = null;
  ed.addEventListener('input', () => {
    observedSelBefore = ed.__sykiBulkInsertSelBefore
      ? { start: ed.__sykiBulkInsertSelBefore.start, end: ed.__sykiBulkInsertSelBefore.end }
      : ed.__sykiBulkInsertSelBefore;
    observedSelAfter = { start: ed.selectionStart, end: ed.selectionEnd };
  });

  assert.strictEqual(
    sandbox.mutateEditorRange(ed, -5, 999, 'beta\nalpha', {
      selBefore: { start: 2, end: 4 },
      selAfter: { start: 7, end: 9 },
    }),
    true
  );
  assert.strictEqual(ed.value, 'beta\nalpha');
  assert.deepStrictEqual(ed.rangeCalls[0], { replacement: 'beta\nalpha', start: 0, end: 10, selectMode: 'end' });
  assert.deepStrictEqual(observedSelBefore, { start: 2, end: 4 });
  assert.deepStrictEqual(observedSelAfter, { start: 7, end: 9 });
  assert.strictEqual(ed.selectionStart, 7);
  assert.strictEqual(ed.selectionEnd, 9);
})();

// 5. Refuses missing, disabled, readOnly, or uneditable targets
(function mutateRefusesInvalidOrReadOnlyTargets() {
  const { sandbox } = createHarness({ attachInputListener: false });
  assert.strictEqual(sandbox.mutateEditorRange(null, 0, 0, 'x'), false);
  assert.strictEqual(sandbox.mutateEditorRange(undefined, 0, 0, 'x'), false);
  assert.strictEqual(sandbox.mutateEditorRange(fakeEditor(), 0, 0, null), false);

  const disabledEd = fakeEditor({ value: 'keep', selectionStart: 0, selectionEnd: 4, disabled: true });
  assert.strictEqual(sandbox.mutateEditorRange(disabledEd, 0, 4, 'nope'), false);
  assert.strictEqual(disabledEd.value, 'keep');
  assert.strictEqual(disabledEd.rangeCalls.length, 0);
  assert.strictEqual(disabledEd.seen.length, 0);

  const readOnlyEd = fakeEditor({ value: 'keep', selectionStart: 0, selectionEnd: 4, readOnly: true });
  assert.strictEqual(sandbox.mutateEditorRange(readOnlyEd, 0, 4, 'nope'), false);
  assert.strictEqual(readOnlyEd.value, 'keep');
  assert.strictEqual(readOnlyEd.rangeCalls.length, 0);
  assert.strictEqual(readOnlyEd.seen.length, 0);

  const nonEditable = { disabled: false, readOnly: false };
  assert.strictEqual(sandbox.mutateEditorRange(nonEditable, 0, 0, 'nope'), false);
})();

// 6. Cleans up atomic and selBefore flags in finally when setRangeText or input listener throws
(function mutateCleansUpFlagsOnThrow() {
  const { sandbox } = createHarness({ attachInputListener: false });
  const listenerBoom = fakeEditor({ value: 'abc', selectionStart: 1, selectionEnd: 2 });
  listenerBoom.addEventListener('input', () => {
    throw new Error('listener failure');
  });
  assert.throws(() => sandbox.mutateEditorRange(listenerBoom, 1, 2, 'XYZ'), /listener failure/);
  assert.strictEqual(listenerBoom.__sykiBulkInsertAtomic, false, 'atomic flag cleared after listener error');
  assert.strictEqual(listenerBoom.__sykiBulkInsertSelBefore, null, 'selBefore cleared after listener error');

  const rangeBoom = fakeEditor({
    value: 'abc',
    selectionStart: 1,
    selectionEnd: 2,
    onSetRangeText: () => { throw new Error('range failure'); },
  });
  assert.throws(() => sandbox.mutateEditorRange(rangeBoom, 1, 2, 'XYZ'), /range failure/);
  assert.strictEqual(rangeBoom.__sykiBulkInsertAtomic, false, 'atomic flag cleared after setRangeText error');
  assert.strictEqual(rangeBoom.__sykiBulkInsertSelBefore, null, 'selBefore cleared after setRangeText error');
  assert.strictEqual(rangeBoom.seen.length, 0, 'no input event dispatched when setRangeText throws');
})();

// 7. insertTextWithUndo and replaceAnchorWithUndo work unfocused and record one atomic undo entry
(function insertAndAnchorReplacementRecordSingleAtomicUndo() {
  const { sandbox, editorEl, tab, tabUndoHistory, commands } = createHarness({
    value: 'hello  world',
    selectionStart: 5,
    selectionEnd: 5,
    activeElement: { id: 'other-input' },
  });

  sandbox.insertTextWithUndo(' there', editorEl);
  assert.strictEqual(commands.length, 0);
  assert.strictEqual(editorEl.value, 'hello there  world');
  assert.strictEqual(editorEl.selectionStart, 11);
  assert.strictEqual(tabUndoHistory.getStats(tab.id).undoCount, 1, 'single atomic undo entry for insertTextWithUndo');

  editorEl.value = 'before [ANCHOR] after';
  editorEl.setSelectionRange(0, 0);
  tabUndoHistory.reset(tab.id, editorEl.value);
  assert.strictEqual(sandbox.replaceAnchorWithUndo('[ANCHOR]', 'DONE', editorEl), true);
  assert.strictEqual(commands.length, 0);
  assert.strictEqual(editorEl.value, 'before DONE after');
  assert.strictEqual(tabUndoHistory.getStats(tab.id).undoCount, 1, 'single atomic undo entry for replaceAnchorWithUndo');
})();

// 8. Line operations record one atomic undo entry with original selBefore and computed selAfter
(function lineOperationsPreserveSelectionAndUndoAtomically() {
  const { sandbox, editorEl, tab, tabUndoHistory, commands } = createHarness({
    value: 'first\nsecond\nthird',
    selectionStart: 8,
    selectionEnd: 10,
  });

  sandbox.executeMoveLine(editorEl, 'up');
  assert.strictEqual(commands.length, 0);
  assert.strictEqual(editorEl.value, 'second\nfirst\nthird');
  assert.strictEqual(tabUndoHistory.getStats(tab.id).undoCount, 1);
  const undoneMove = tabUndoHistory.undo(tab.id, editorEl.value);
  assert.strictEqual(undoneMove.text, 'first\nsecond\nthird');
  assert.strictEqual(undoneMove.selStart, 8);
  assert.strictEqual(undoneMove.selEnd, 10);

  // Restore state and test duplicate + delete line
  editorEl.value = 'first\nsecond\nthird';
  editorEl.setSelectionRange(6, 6);
  tabUndoHistory.reset(tab.id, editorEl.value);

  sandbox.executeDuplicateLine(editorEl, 'down');
  assert.strictEqual(commands.length, 0);
  assert.strictEqual(editorEl.value, 'first\nsecond\nsecond\nthird');
  assert.strictEqual(tabUndoHistory.getStats(tab.id).undoCount, 1);

  sandbox.executeDeleteLine(editorEl);
  assert.strictEqual(commands.length, 0);
  assert.strictEqual(editorEl.value, 'first\nsecond\nthird');
  assert.strictEqual(tabUndoHistory.getStats(tab.id).undoCount, 2);
})();

// 9. replaceEditorRange, startImeRetype, and editThroughEditor avoid execCommand and keep guards
(function resultImeAndRpcMutationsWorkWithoutExecCommand() {
  const { sandbox, editorEl, tab, tabUndoHistory, commands, retypeCalls } = createHarness({
    value: 'aaa[block]bbb',
    selectionStart: 3,
    selectionEnd: 10,
  });

  // replaceEditorRange deletion
  sandbox.replaceEditorRange(editorEl, 3, 10, '');
  assert.strictEqual(commands.length, 0);
  assert.strictEqual(editorEl.value, 'aaabbb');
  assert.strictEqual(editorEl.selectionStart, 3);
  assert.strictEqual(tabUndoHistory.getStats(tab.id).undoCount, 1);

  // startImeRetype deletion
  sandbox.startImeRetype(0, 3, 'aaa', 'あああ');
  assert.strictEqual(commands.length, 0);
  assert.strictEqual(editorEl.value, 'bbb');
  assert.strictEqual(editorEl.selectionStart, 0);
  assert.strictEqual(retypeCalls.length, 1);

  // editThroughEditor no-op guard (!text && start === end)
  editorEl.value = 'hello';
  editorEl.setSelectionRange(2, 2);
  tabUndoHistory.reset(tab.id, 'hello');
  const rangeCountBefore = editorEl.rangeCalls.length;
  sandbox.editThroughEditor(editorEl, 2, 2, '', 'hello', (o) => o);
  assert.strictEqual(commands.length, 0);
  assert.strictEqual(editorEl.value, 'hello');
  assert.strictEqual(editorEl.rangeCalls.length, rangeCountBefore, 'no-op guard avoids mutating when !text && start === end');
  assert.strictEqual(tabUndoHistory.getStats(tab.id).undoCount, 0);

  // editThroughEditor deletion
  sandbox.editThroughEditor(editorEl, 1, 4, '', 'ho', (o) => (o > 4 ? o - 3 : Math.min(o, 1)));
  assert.strictEqual(commands.length, 0);
  assert.strictEqual(editorEl.value, 'ho');
  assert.strictEqual(tabUndoHistory.getStats(tab.id).undoCount, 1);
})();

// 10. Static contract: only ctxUndo and ctxRedo retain document.execCommand in app.js
(function staticCheckOnlyCtxUndoRedoKeepExecCommand() {
  assert.ok(!/\bfunction\s+takesInsertCommand\b/.test(APP_SRC), 'takesInsertCommand should be removed');
  const matches = [...APP_SRC.matchAll(/document\.execCommand\s*\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepStrictEqual(matches, ['undo', 'redo'], 'only ctxUndo and ctxRedo may call document.execCommand');
})();

console.log('editor_range_mutation_test.js: all tests passed');
