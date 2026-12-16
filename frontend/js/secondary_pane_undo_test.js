// Regression tests for shared beforeinput hint capture across split editors in frontend/js/app.js.
// Verifies secondary pane undo atomicity (paste/cut/drop), exact pre-edit selection restoration,
// O(1) changedSpan fast path (trustedHint: true), hint object reuse, active flag reset, guard
// suppression, and same-tab split mirroring skip.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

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

function extractAddEventListenerStatement(src, marker) {
  const start = src.indexOf(marker);
  assert.ok(start !== -1, `Expected listener not found in app.js: ${marker}`);
  let parenDepth = 0;
  let seenOpen = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (ch === '(') {
      parenDepth++;
      seenOpen = true;
    } else if (ch === ')') {
      parenDepth--;
      if (seenOpen && parenDepth === 0) {
        const semi = src[i + 1] === ';' ? i + 2 : i + 1;
        return src.slice(start, semi);
      }
    }
  }
  throw new Error(`Could not find closing paren for listener: ${marker}`);
}

const FN_SOURCES = [
  'function getCachedScrollTop(',
  'function captureBeforeInputHint(',
  'function recordAutoHistory(',
].map((sig) => extractFunctionSource(APP_SRC, sig)).join('\n\n');

const PRIMARY_BEFOREINPUT_SRC = extractAddEventListenerStatement(
  APP_SRC,
  "editorEl.addEventListener('beforeinput',"
);
const SECONDARY_BEFOREINPUT_SRC = extractAddEventListenerStatement(
  APP_SRC,
  "editorSecondary.addEventListener('beforeinput',"
);
const SECONDARY_INPUT_SRC = extractAddEventListenerStatement(
  APP_SRC,
  "editorSecondary.addEventListener('input',"
);

function makeFakeEditor(value = '', selStart = 0, selEnd = 0) {
  const listeners = new Map();
  return {
    value,
    selectionStart: selStart,
    selectionEnd: selEnd,
    scrollTop: 0,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event) {
      const fns = listeners.get(type) || [];
      for (const fn of fns) fn(event);
    },
  };
}

function createHarness(opts = {}) {
  let clock = opts.startClock !== undefined ? opts.startClock : 1000;
  const realHistory = TabUndoHistory.createManager({
    coalesceMs: opts.coalesceMs !== undefined ? opts.coalesceMs : 600,
    now: () => clock,
  });

  const recordCalls = [];
  const tabUndoHistory = Object.assign({}, realHistory, {
    record(tabId, nextText, recordOpts) {
      recordCalls.push({
        tabId,
        nextText,
        opts: recordOpts ? Object.assign({}, recordOpts) : recordOpts,
      });
      return realHistory.record(tabId, nextText, recordOpts);
    },
  });

  const tabA = Object.assign({
    id: 'tab-a',
    title: 'Primary.md',
    path: '/notes/primary.md',
    content: opts.primaryValue !== undefined ? opts.primaryValue : '',
    isDirty: false,
    isAutoTitle: false,
  }, opts.tabA || {});

  const tabB = Object.assign({
    id: 'tab-b',
    title: 'Secondary.md',
    path: '/notes/secondary.md',
    content: opts.secondaryValue !== undefined ? opts.secondaryValue : '',
    isDirty: false,
    isAutoTitle: false,
  }, opts.tabB || {});

  realHistory.syncBaseline(tabA.id, tabA.content);
  realHistory.syncBaseline(tabB.id, tabB.content);

  const editorEl = makeFakeEditor(tabA.content, opts.primarySelStart || 0, opts.primarySelEnd || 0);
  const editorSecondary = makeFakeEditor(tabB.content, opts.secondarySelStart || 0, opts.secondarySelEnd || 0);
  const pendingBeforeInput = new WeakMap();
  const mirrored = [];

  const tabs = opts.tabs || [tabA, tabB];

  const sandbox = {
    WeakMap,
    Math,
    Date,
    Object,
    String,
    Boolean,
    console,
    editorEl,
    editorSecondary,
    pendingBeforeInput,
    tabUndoHistory,
    isComposing: false,
    isApplyingUndoRedo: false,
    isMirroringEditor: false,
    suppressAutoHistoryDepth: 0,
    cachedPrimaryScrollTop: opts.cachedPrimaryScrollTop || 0,
    cachedSecondaryScrollTop: opts.cachedSecondaryScrollTop || 0,
    activeTabId: opts.activeTabId !== undefined ? opts.activeTabId : tabA.id,
    secondaryTabId: opts.secondaryTabId !== undefined ? opts.secondaryTabId : tabB.id,
    isSplitMode: true,
    isPreviewMode: false,
    cachedLineCount: 1,
    agentBridge: null,
    getTab: (id) => tabs.find((t) => t.id === id) || null,
    patchTabItem() {},
    deriveTitleFromContent: () => '',
    syncSecondaryTitle() {},
    updateHeaderTitle() {},
    mirrorEditorText(dst, src) {
      mirrored.push({ dst, src, value: src.value });
      dst.value = src.value;
    },
    scheduleUpdateLineNumbers() {},
    debouncedLivePreview() {},
    scheduleUpdateSecondaryLineNumbers() {},
    scheduleUpdateStatusBar() {},
    triggerCursorAuraDebounced() {},
    armAutoSave() {},
    saveSessionDebounced() {},
    scheduleMemoryTrim() {},
  };

  vm.createContext(sandbox);
  vm.runInContext(
    `${FN_SOURCES}\n\n${PRIMARY_BEFOREINPUT_SRC}\n\n${SECONDARY_BEFOREINPUT_SRC}\n\n${SECONDARY_INPUT_SRC}`,
    sandbox
  );

  function fireSecondaryEdit(inputType, nextValue, nextSelStart, nextSelEnd, dtMs = 50) {
    clock += dtMs;
    editorSecondary.dispatch('beforeinput', { inputType });
    editorSecondary.value = nextValue;
    editorSecondary.selectionStart = nextSelStart;
    editorSecondary.selectionEnd = nextSelEnd;
    editorSecondary.dispatch('input', {});
  }

  return {
    sandbox,
    tabA,
    tabB,
    editorEl,
    editorSecondary,
    pendingBeforeInput,
    tabUndoHistory,
    realHistory,
    recordCalls,
    mirrored,
    advanceClock(ms) { clock += ms; },
    fireSecondaryEdit,
  };
}

function plain(obj) {
  return obj && typeof obj === 'object' ? Object.assign({}, obj) : obj;
}

// 1. Both editorEl and editorSecondary set hint.active = true and reuse the per-editor hint object
{
  const h = createHarness({ primaryValue: 'abc', secondaryValue: 'xyz' });

  h.editorEl.selectionStart = 1;
  h.editorEl.selectionEnd = 2;
  h.editorEl.dispatch('beforeinput', { inputType: 'insertText' });
  const priHint1 = h.pendingBeforeInput.get(h.editorEl);
  assert.ok(priHint1, 'primary hint must be created');
  assert.deepEqual(plain(priHint1), { start: 1, end: 2, atomic: false, active: true });

  h.editorEl.selectionStart = 2;
  h.editorEl.selectionEnd = 3;
  h.editorEl.dispatch('beforeinput', { inputType: 'insertFromPaste' });
  const priHint2 = h.pendingBeforeInput.get(h.editorEl);
  assert.strictEqual(priHint2, priHint1, 'primary editor must reuse the same hint object');
  assert.deepEqual(plain(priHint2), { start: 2, end: 3, atomic: true, active: true });

  h.editorSecondary.selectionStart = 0;
  h.editorSecondary.selectionEnd = 2;
  h.editorSecondary.dispatch('beforeinput', { inputType: 'insertText' });
  const secHint1 = h.pendingBeforeInput.get(h.editorSecondary);
  assert.ok(secHint1, 'secondary hint must be created');
  assert.deepEqual(plain(secHint1), { start: 0, end: 2, atomic: false, active: true });
  assert.notStrictEqual(secHint1, priHint1, 'primary and secondary panes must keep distinct hint objects');

  h.editorSecondary.selectionStart = 1;
  h.editorSecondary.selectionEnd = 3;
  h.editorSecondary.dispatch('beforeinput', { inputType: 'deleteByCut' });
  const secHint2 = h.pendingBeforeInput.get(h.editorSecondary);
  assert.strictEqual(secHint2, secHint1, 'secondary editor must reuse the same hint object');
  assert.deepEqual(plain(secHint2), { start: 1, end: 3, atomic: true, active: true });
}

// 2. Single-character paste (insertFromPaste) in secondary pane creates an atomic undo boundary
{
  const h = createHarness({ secondaryValue: '' });

  // Type 'a'
  h.fireSecondaryEdit('insertText', 'a', 1, 1, 50);
  // Paste single char 'b' within 50ms -> must NOT coalesce with 'a'
  h.fireSecondaryEdit('insertFromPaste', 'ab', 2, 2, 50);
  // Type 'c' within 50ms -> must NOT coalesce with atomic paste 'b'
  h.fireSecondaryEdit('insertText', 'abc', 3, 3, 50);

  assert.equal(h.recordCalls.length, 3);
  assert.equal(h.recordCalls[0].opts.atomic, false);
  assert.equal(h.recordCalls[0].opts.trustedHint, true);
  assert.equal(h.recordCalls[1].opts.atomic, true);
  assert.equal(h.recordCalls[1].opts.trustedHint, true);
  assert.equal(h.recordCalls[2].opts.atomic, false);
  assert.equal(h.recordCalls[2].opts.trustedHint, true);
  assert.equal(h.realHistory.getStats('tab-b').undoCount, 3);

  let cur = 'abc';
  cur = h.realHistory.undo('tab-b', cur).text;
  assert.equal(cur, 'ab');
  cur = h.realHistory.undo('tab-b', cur).text;
  assert.equal(cur, 'a');
  cur = h.realHistory.undo('tab-b', cur).text;
  assert.equal(cur, '');
}

// 3. Single-character cut (deleteByCut) in secondary pane does not coalesce with adjacent deletion
{
  const h = createHarness({ secondaryValue: 'ab', secondarySelStart: 2, secondarySelEnd: 2 });

  // Backspace 'b' (opens single-char deletion batch)
  h.fireSecondaryEdit('deleteContentBackward', 'a', 1, 1, 50);
  // Select 'a' and cut via deleteByCut within 50ms -> must NOT coalesce with Backspace
  h.editorSecondary.selectionStart = 0;
  h.editorSecondary.selectionEnd = 1;
  h.fireSecondaryEdit('deleteByCut', '', 0, 0, 50);

  assert.equal(h.recordCalls[1].opts.atomic, true);
  assert.equal(h.recordCalls[1].opts.trustedHint, true);
  assert.equal(h.realHistory.getStats('tab-b').undoCount, 2);

  const u1 = h.realHistory.undo('tab-b', '');
  assert.equal(u1.text, 'a');
  assert.equal(u1.selStart, 0, 'cut undo must restore pre-cut selection start');
  assert.equal(u1.selEnd, 1, 'cut undo must restore pre-cut selection end');

  const u2 = h.realHistory.undo('tab-b', u1.text);
  assert.equal(u2.text, 'ab');
  assert.equal(u2.selStart, 2);
  assert.equal(u2.selEnd, 2);
}

// 4. Single-character drop (insertFromDrop) in secondary pane creates an atomic undo boundary
{
  const h = createHarness({ secondaryValue: '' });

  h.fireSecondaryEdit('insertText', 'a', 1, 1, 50);
  h.fireSecondaryEdit('insertFromDrop', 'ax', 2, 2, 50);
  h.fireSecondaryEdit('insertText', 'axy', 3, 3, 50);

  assert.equal(h.recordCalls[1].opts.atomic, true);
  assert.equal(h.recordCalls[1].opts.trustedHint, true);
  assert.equal(h.realHistory.getStats('tab-b').undoCount, 3);
  assert.equal(h.realHistory.undo('tab-b', 'axy').text, 'ax');
  assert.equal(h.realHistory.undo('tab-b', 'ax').text, 'a');
  assert.equal(h.realHistory.undo('tab-b', 'a').text, '');
}

// 5. Exact pre-edit selection restoration on undo (distinct from changedSpan fallback bounds)
{
  const h = createHarness({
    secondaryValue: 'hello world',
    secondarySelStart: 6,
    secondarySelEnd: 11,
    cachedSecondaryScrollTop: 120,
  });

  // Replacing 'world' (6..11) with 'w' makes changedSpan report removed='orld' (7..11).
  // Without selBefore from beforeinput, TabUndoHistory would restore { start: 7, end: 11 }.
  // With the active beforeinput hint, undo must restore the exact original selection { start: 6, end: 11 }.
  h.fireSecondaryEdit('insertText', 'hello w', 7, 7, 50);

  assert.deepEqual(plain(h.recordCalls[0].opts.selBefore), { start: 6, end: 11 });
  assert.equal(h.recordCalls[0].opts.trustedHint, true);
  assert.equal(h.recordCalls[0].opts.scrollTop, 120);

  const u = h.realHistory.undo('tab-b', 'hello w');
  assert.equal(u.text, 'hello world');
  assert.equal(u.selStart, 6, 'must restore exact pre-edit selectionStart (6), not fallback (7)');
  assert.equal(u.selEnd, 11, 'must restore exact pre-edit selectionEnd (11)');
  assert.equal(u.scrollTop, 120);
}

// 6. O(1) changedSpan fast path with trustedHint: true on large document in secondary pane
{
  const prefix = 'line '.repeat(5000); // 25,000 chars
  const suffix = ' tail'.repeat(5000); // 25,000 chars
  const initial = prefix + 'TARGET' + suffix;
  const caret = prefix.length + 6;
  const h = createHarness({
    secondaryValue: initial,
    secondarySelStart: caret,
    secondarySelEnd: caret,
  });

  const next = prefix + 'TARGET!' + suffix;
  h.fireSecondaryEdit('insertText', next, caret + 1, caret + 1, 50);

  assert.equal(h.recordCalls.length, 1);
  assert.deepEqual(plain(h.recordCalls[0].opts.selBefore), { start: caret, end: caret });
  assert.deepEqual(plain(h.recordCalls[0].opts.selAfter), { start: caret + 1, end: caret + 1 });
  assert.equal(h.recordCalls[0].opts.trustedHint, true);

  const u = h.realHistory.undo('tab-b', next);
  assert.equal(u.text, initial);
  assert.equal(u.pos, caret);
  assert.equal(u.oldEnd, caret + 1);
  assert.equal(u.replacement, '');
  assert.equal(u.selStart, caret);
  assert.equal(u.selEnd, caret);
}

// 7. hint.active is reset after consumption so bulk/programmatic edits never inherit a stale hint
{
  const h = createHarness({ secondaryValue: 'hello', secondarySelStart: 5, secondarySelEnd: 5 });

  // Normal paste sets hint.active = true, then input consumes and resets hint.active = false
  h.fireSecondaryEdit('insertFromPaste', 'hello!', 6, 6, 50);
  const hint = h.pendingBeforeInput.get(h.editorSecondary);
  assert.ok(hint);
  assert.equal(hint.active, false, 'recordAutoHistory must reset bi.active = false after consumption');
  assert.equal(hint.atomic, true, 'hint object retains previous atomic field, which must be ignored while active === false');

  // Subsequent programmatic bulk edit (no beforeinput) must use bulkSelBefore, atomic=true, trustedHint=false
  h.editorSecondary.__sykiBulkInsertAtomic = true;
  h.editorSecondary.__sykiBulkInsertSelBefore = { start: 0, end: 5 };
  h.editorSecondary.value = 'WORLD!';
  h.editorSecondary.selectionStart = 5;
  h.editorSecondary.selectionEnd = 5;
  h.editorSecondary.dispatch('input', {});
  delete h.editorSecondary.__sykiBulkInsertAtomic;
  delete h.editorSecondary.__sykiBulkInsertSelBefore;

  assert.equal(h.recordCalls.length, 2);
  assert.deepEqual(plain(h.recordCalls[1].opts.selBefore), { start: 0, end: 5 });
  assert.equal(h.recordCalls[1].opts.atomic, true);
  assert.equal(h.recordCalls[1].opts.trustedHint, false);

  // Subsequent unhinted edit (no beforeinput, no bulk flags) must NOT inherit stale atomic=true or old selBefore
  h.editorSecondary.value = 'WORLD!?';
  h.editorSecondary.selectionStart = 7;
  h.editorSecondary.selectionEnd = 7;
  h.editorSecondary.dispatch('input', {});

  assert.equal(h.recordCalls.length, 3);
  assert.equal(h.recordCalls[2].opts.selBefore, undefined);
  assert.equal(h.recordCalls[2].opts.atomic, false);
  assert.equal(h.recordCalls[2].opts.trustedHint, false);
}

// 8. Guard suppression during IME composition, undo/redo playback, and suppressAutoHistoryDepth > 0
{
  const h = createHarness({ secondaryValue: 'abc', secondarySelStart: 1, secondarySelEnd: 2 });

  h.sandbox.isComposing = true;
  h.editorSecondary.dispatch('beforeinput', { inputType: 'insertFromPaste' });
  assert.equal(h.pendingBeforeInput.get(h.editorSecondary), undefined, 'must ignore beforeinput during composition');
  h.sandbox.isComposing = false;

  h.sandbox.isApplyingUndoRedo = true;
  h.editorSecondary.dispatch('beforeinput', { inputType: 'insertFromPaste' });
  assert.equal(h.pendingBeforeInput.get(h.editorSecondary), undefined, 'must ignore beforeinput during undo/redo playback');
  h.sandbox.isApplyingUndoRedo = false;

  h.sandbox.suppressAutoHistoryDepth = 1;
  h.editorSecondary.dispatch('beforeinput', { inputType: 'insertFromPaste' });
  assert.equal(h.pendingBeforeInput.get(h.editorSecondary), undefined, 'must ignore beforeinput when suppressAutoHistoryDepth > 0');
  h.sandbox.suppressAutoHistoryDepth = 0;

  // Once guards clear, beforeinput captures normally
  h.editorSecondary.dispatch('beforeinput', { inputType: 'insertFromPaste' });
  assert.deepEqual(plain(h.pendingBeforeInput.get(h.editorSecondary)), { start: 1, end: 2, atomic: true, active: true });
}

// 9. Same-tab split mirroring (isMirroringEditor === true) skips recordAutoHistory on secondary input
{
  const h = createHarness({
    secondaryValue: 'shared',
    activeTabId: 'tab-b',
    secondaryTabId: 'tab-b',
  });

  h.editorSecondary.selectionStart = 6;
  h.editorSecondary.selectionEnd = 6;
  h.editorSecondary.dispatch('beforeinput', { inputType: 'insertText' });
  assert.equal(h.pendingBeforeInput.get(h.editorSecondary).active, true);

  h.sandbox.isMirroringEditor = true;
  h.editorSecondary.value = 'shared+mirror';
  h.editorSecondary.selectionStart = 13;
  h.editorSecondary.selectionEnd = 13;
  h.editorSecondary.dispatch('input', {});
  h.sandbox.isMirroringEditor = false;

  assert.equal(h.recordCalls.length, 0, 'mirrored input must not record undo history');
  assert.equal(h.mirrored.length, 0, 'mirrored input must not re-mirror to primary editor');
  assert.equal(h.pendingBeforeInput.get(h.editorSecondary).active, true, 'mirrored input must not consume pending hint');
}

console.log('PASS: secondary_pane_undo_test (all assertions passed)');
