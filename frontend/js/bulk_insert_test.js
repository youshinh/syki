// Unit tests for bulk_insert.js: when a many-line insertion skips the browser's line-by-line 'insertText' command, what it sends
// instead, and the single input event. The real cost (Chromium's 'insertText' is (new lines) x (lines in the note)) is measured in
// the browser by tests/smoke/41_large_insert.mjs; here the pieces are checked with stubs, no DOM.
const assert = require('assert');

let commands = [];
let listeners = [];
let execImpl = () => true;
class FakeEvent {
  constructor(type, init) { this.type = type; Object.assign(this, init || {}); }
}
global.window = global;
global.Event = FakeEvent;
global.document = {
  execCommand(name, showUi, value) {
    commands.push({ name, showUi, value });
    return execImpl(name, value);
  }
};
const BI = require('./bulk_insert.js');

const lines = (n) => Array.from({ length: n }, (_, i) => 'Line ' + (i + 1)).join('\n');

function fakeEditor(opts) {
  const cfg = opts || {};
  const seen = [];
  const handlers = [];
  const rangeCalls = [];
  const ed = {
    value: typeof cfg.value === 'string' ? cfg.value : '',
    selectionStart: typeof cfg.selectionStart === 'number' ? cfg.selectionStart : 0,
    selectionEnd: typeof cfg.selectionEnd === 'number' ? cfg.selectionEnd : 0,
    disabled: !!cfg.disabled,
    readOnly: !!cfg.readOnly,
    seen,
    handlers,
    rangeCalls,
    addEventListener(type, fn, capture) { if (type === 'input') handlers.push({ fn, capture }); },
    removeEventListener(type, fn) { const i = handlers.findIndex((h) => h.fn === fn); if (i >= 0) handlers.splice(i, 1); },
    dispatchEvent(ev) { seen.push(ev); handlers.slice().forEach((h) => h.fn(ev)); return true; }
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

(function wantedOnlyForLongTextsThatAreSlowToInsert() {
  assert.strictEqual(BI.wanted('', ''), false);
  assert.strictEqual(BI.wanted('one line', 'x'.repeat(1e6)), false);
  assert.strictEqual(BI.wanted(lines(BI.MIN_NEWLINES), ''), false, 'a short text into a short note is instant the plain way');
  // 141 new lines into an empty note is still under the ~20 ms budget of the plain command, 142 is over it
  assert.strictEqual(BI.wanted(lines(141), ''), false);
  assert.strictEqual(BI.wanted(lines(143), ''), true);
  assert.strictEqual(BI.wanted(lines(2000), ''), true);
  // the same few lines cost more in a big note: 20 lines into 20,000 lines (~0.4 s the plain way) is bulk, into 100 lines it is not
  assert.strictEqual(BI.wanted(lines(20), lines(20000)), true);
  assert.strictEqual(BI.wanted(lines(20), lines(100)), false);
  // never for a text with fewer new lines than MIN_NEWLINES, however large the note (an Enter, a Tab, a pasted sentence)
  assert.strictEqual(BI.wanted(lines(BI.MIN_NEWLINES - 1), lines(200000)), false);
  assert.strictEqual(BI.wanted('a\nb\n', lines(200000)), false);
  assert.strictEqual(BI.wanted(lines(BI.MIN_NEWLINES + 1), lines(200000)), true);
  // one very long line has no new lines to pay for
  assert.strictEqual(BI.wanted('x'.repeat(1e6), lines(20000)), false);
  // not a string, no note text: no crash
  assert.strictEqual(BI.wanted(null, ''), false);
  assert.strictEqual(BI.wanted(lines(2000), undefined), true);
})();

(function escapeKeepsTheTextExactly() {
  assert.strictEqual(BI.escapeHtml('a < b && c > d'), 'a &lt; b &amp;&amp; c &gt; d');
  assert.strictEqual(BI.escapeHtml('&amp; <script>x</script>\n\ttab  two'), '&amp;amp; &lt;script&gt;x&lt;/script&gt;\n\ttab  two');
  assert.strictEqual(BI.escapeHtml('plain\n\nlines'), 'plain\n\nlines', 'line breaks stay as they are');
  assert.strictEqual(BI.escapeHtml('日本語 \u{1F600}'), '日本語 \u{1F600}');
})();

(function execUsesSetRangeTextAndPassesSelectionHint() {
  commands = [];
  const ed = fakeEditor({ value: 'hello [replace] world', selectionStart: 6, selectionEnd: 15 });
  let observedAtomic = null;
  let observedSelBefore = null;
  ed.addEventListener('input', () => {
    observedAtomic = ed.__sykiBulkInsertAtomic;
    observedSelBefore = ed.__sykiBulkInsertSelBefore;
  });
  assert.strictEqual(BI.exec(ed, 'a < b\n&\nc'), true);
  assert.strictEqual(commands.length, 0, 'does not call document.execCommand');
  assert.strictEqual(ed.rangeCalls.length, 1);
  assert.deepStrictEqual(ed.rangeCalls[0], { replacement: 'a < b\n&\nc', start: 6, end: 15, selectMode: 'end' });
  assert.strictEqual(ed.value, 'hello a < b\n&\nc world');
  assert.strictEqual(ed.selectionStart, 15);
  assert.strictEqual(ed.selectionEnd, 15);
  assert.strictEqual(observedAtomic, true, 'atomic flag is set during input event');
  assert.deepStrictEqual(observedSelBefore, { start: 6, end: 15 }, 'selBefore hint is set during input event');
  assert.strictEqual(ed.__sykiBulkInsertAtomic, false, 'atomic flag is cleared after exec');
  assert.strictEqual(ed.__sykiBulkInsertSelBefore, null, 'selBefore hint is cleared after exec');
})();

(function execDispatchesSingleInputEventWithInputEventOrEventFallback() {
  class FakeInputEvent extends FakeEvent {}
  global.InputEvent = FakeInputEvent;
  try {
    const ed = fakeEditor({ value: 'abc', selectionStart: 1, selectionEnd: 2 });
    assert.strictEqual(BI.exec(ed, lines(20)), true);
    assert.strictEqual(ed.seen.length, 1);
    assert.ok(ed.seen[0] instanceof FakeInputEvent, 'prefers InputEvent when available');
    assert.strictEqual(ed.seen[0].type, 'input');
    assert.strictEqual(ed.seen[0].bubbles, true);
    assert.strictEqual(ed.seen[0].inputType, 'insertText');
  } finally {
    delete global.InputEvent;
  }

  const fallbackEd = fakeEditor({ value: 'abc', selectionStart: 1, selectionEnd: 2 });
  assert.strictEqual(BI.exec(fallbackEd, lines(20)), true);
  assert.strictEqual(fallbackEd.seen.length, 1);
  assert.ok(fallbackEd.seen[0] instanceof FakeEvent, 'falls back to Event when InputEvent is unavailable');
  assert.strictEqual(fallbackEd.seen[0].type, 'input');
  assert.strictEqual(fallbackEd.seen[0].bubbles, true);
  assert.strictEqual(fallbackEd.seen[0].inputType, 'insertText');
})();

(function execFallsBackToValueSlicingWhenSetRangeTextIsUnavailable() {
  const ed = fakeEditor({
    value: 'start middle end',
    selectionStart: 6,
    selectionEnd: 12,
    withSetRangeText: false
  });
  let observedSelBefore = null;
  ed.addEventListener('input', () => {
    observedSelBefore = ed.__sykiBulkInsertSelBefore;
  });
  assert.strictEqual(BI.exec(ed, 'INSERTED\nLINE'), true);
  assert.strictEqual(ed.value, 'start INSERTED\nLINE end');
  assert.strictEqual(ed.selectionStart, 19);
  assert.strictEqual(ed.selectionEnd, 19);
  assert.strictEqual(ed.seen.length, 1);
  assert.deepStrictEqual(observedSelBefore, { start: 6, end: 12 });
  assert.strictEqual(ed.__sykiBulkInsertAtomic, false);
  assert.strictEqual(ed.__sykiBulkInsertSelBefore, null);

  // Also works when setSelectionRange is unavailable
  const minimalEd = fakeEditor({
    value: 'ab',
    selectionStart: 1,
    selectionEnd: 1,
    withSetRangeText: false,
    withSetSelectionRange: false
  });
  assert.strictEqual(BI.exec(minimalEd, 'XYZ'), true);
  assert.strictEqual(minimalEd.value, 'aXYZb');
  assert.strictEqual(minimalEd.selectionStart, 4);
  assert.strictEqual(minimalEd.selectionEnd, 4);
})();

(function execRefusesMissingDisabledReadOnlyOrUneditableEditors() {
  assert.strictEqual(BI.exec(null, 'x\ny'), false);
  assert.strictEqual(BI.exec(undefined, 'x\ny'), false);
  assert.strictEqual(BI.exec(fakeEditor(), null), false);

  const disabledEd = fakeEditor({ value: 'keep', selectionStart: 0, selectionEnd: 4, disabled: true });
  assert.strictEqual(BI.exec(disabledEd, 'nope'), false);
  assert.strictEqual(disabledEd.value, 'keep');
  assert.strictEqual(disabledEd.rangeCalls.length, 0);
  assert.strictEqual(disabledEd.seen.length, 0);

  const readOnlyEd = fakeEditor({ value: 'keep', selectionStart: 0, selectionEnd: 4, readOnly: true });
  assert.strictEqual(BI.exec(readOnlyEd, 'nope'), false);
  assert.strictEqual(readOnlyEd.value, 'keep');
  assert.strictEqual(readOnlyEd.rangeCalls.length, 0);
  assert.strictEqual(readOnlyEd.seen.length, 0);

  const nonEditable = { disabled: false, readOnly: false };
  assert.strictEqual(BI.exec(nonEditable, 'nope'), false);
})();

(function execCleansUpFlagsWhenListenerOrSetRangeTextThrows() {
  const listenerBoom = fakeEditor({ value: 'abc', selectionStart: 1, selectionEnd: 2 });
  listenerBoom.addEventListener('input', () => {
    throw new Error('listener failure');
  });
  assert.throws(() => BI.exec(listenerBoom, 'XYZ'), /listener failure/);
  assert.strictEqual(listenerBoom.__sykiBulkInsertAtomic, false, 'atomic flag cleared after listener error');
  assert.strictEqual(listenerBoom.__sykiBulkInsertSelBefore, null, 'selBefore cleared after listener error');

  const rangeBoom = fakeEditor({
    value: 'abc',
    selectionStart: 1,
    selectionEnd: 2,
    onSetRangeText: () => { throw new Error('range failure'); }
  });
  assert.throws(() => BI.exec(rangeBoom, 'XYZ'), /range failure/);
  assert.strictEqual(rangeBoom.__sykiBulkInsertAtomic, false, 'atomic flag cleared after setRangeText error');
  assert.strictEqual(rangeBoom.__sykiBulkInsertSelBefore, null, 'selBefore cleared after setRangeText error');
  assert.strictEqual(rangeBoom.seen.length, 0, 'no input event dispatched when setRangeText throws');
})();

console.log('bulk_insert_test.js: all tests passed');
