// Unit tests for line_gutter.js pure helpers (which lines can wrap, and the gutter text for them).
const assert = require('assert');

global.window = global;
global.document = undefined; // the DOM part is checked in a real browser; rowsFor must not need it here

const LG = require('./line_gutter.js');

// ---- wrapUnits ---------------------------------------------------------------------------------

(function testWrapUnits() {
  assert.strictEqual(LG.wrapUnits(1113, 14), 79, 'a 1113 px row holds 79 one-em units at 14 px');
  assert.strictEqual(LG.wrapUnits(100, 16), 6);
  assert.strictEqual(LG.wrapUnits(0, 14), 0);
  assert.strictEqual(LG.wrapUnits(500, 0), 0);
  assert.strictEqual(LG.wrapUnits(NaN, 14), 0);
})();

// ---- findLongLines -----------------------------------------------------------------------------

(function testCountsEveryLogicalLine() {
  assert.strictEqual(LG.findLongLines('', 10, 4).lines, 1, 'an empty note is one line');
  assert.strictEqual(LG.findLongLines('a', 10, 4).lines, 1);
  assert.strictEqual(LG.findLongLines('a\nb', 10, 4).lines, 2);
  assert.strictEqual(LG.findLongLines('a\nb\n', 10, 4).lines, 3, 'a trailing newline starts one more (empty) line');
  assert.strictEqual(LG.findLongLines('\n\n\n', 10, 4).lines, 4);
})();

(function testOnlyLongLinesAreListedWithTheirIndex() {
  const text = 'short\n' + 'x'.repeat(30) + '\nmid ' + 'y'.repeat(6) + '\n' + 'z'.repeat(11);
  const r = LG.findLongLines(text, 10, 4);
  assert.strictEqual(r.lines, 4);
  assert.deepStrictEqual(r.long, [
    { i: 1, s: 'x'.repeat(30) },
    { i: 3, s: 'z'.repeat(11) }
  ]);
  // exactly `units` long still fits on one row
  assert.deepStrictEqual(LG.findLongLines('a'.repeat(10), 10, 4).long, []);
  assert.strictEqual(LG.findLongLines('a'.repeat(11), 10, 4).long.length, 1);
})();

(function testWideCharactersAreNotOneEmEach() {
  // 40 x U+FDFD (about 7 em each) wraps into several rows although 40 units fit a 60-unit row; so do 40 x U+2E3B (3 em)
  const bismillah = String.fromCharCode(0xFDFD);
  const threeEm = String.fromCharCode(0x2E3B);
  const wide = bismillah.repeat(40) + '\nnext line\nthird';
  assert.deepStrictEqual(LG.findLongLines(wide, 60, 4).long.map((l) => l.i), [0], 'only the line of wide characters is measured');
  assert.strictEqual(LG.findLongLines(threeEm.repeat(40), 60, 4).long.length, 1);
  assert.strictEqual(LG.findLongLines(threeEm.repeat(40) + '\n', 60, 4).lines, 2, 'the lines are still counted');
  // an ordinary note, and a short line with a couple of such characters, are left alone
  assert.deepStrictEqual(LG.findLongLines('plain\n' + 'a'.repeat(40), 60, 4).long, []);
  assert.deepStrictEqual(LG.findLongLines('x ' + bismillah + ' y', 60, 4).long, []);
  // the scan can run again with the same results (the pattern is shared)
  assert.strictEqual(LG.findLongLines(wide, 60, 4).long.length, 1);
})();

(function testTabsCountAsTabSizeUnits() {
  // 6 characters, two of them tabs: 6 + 2*(4-1) = 12 units
  assert.strictEqual(LG.findLongLines('a\tb\tcd', 11, 4).long.length, 1, 'tabs widen the line');
  assert.strictEqual(LG.findLongLines('a\tb\tcd', 12, 4).long.length, 0);
  // a tab on an earlier line must not be charged to a later line
  const text = '\tx\n' + 'k'.repeat(8);
  assert.deepStrictEqual(LG.findLongLines(text, 9, 4).long, [], 'the second line is 8 units, no tab in it');
  assert.deepStrictEqual(LG.findLongLines(text, 4, 4).long.map((l) => l.i), [0, 1], 'the tab line is 5 units, the other 8');
})();

(function testCrLfFreeAndUnicode() {
  const jp = 'あ'.repeat(40);
  assert.strictEqual(LG.findLongLines(jp, 39, 4).long.length, 1, 'full-width characters count one unit each');
  assert.strictEqual(LG.findLongLines(jp, 40, 4).long.length, 0);
})();

// ---- gutterBlockText ---------------------------------------------------------------------------

(function testGutterBlockTextPutsTheNumberOnTheFirstRow() {
  const rows = Uint32Array.from([1, 3, 1, 2]);
  assert.strictEqual(LG.gutterBlockText(0, 4, rows), '1\n2\n\n\n3\n4\n\n');
  // one number per line, and as many text rows as the lines take together
  const s = LG.gutterBlockText(0, 4, rows);
  assert.strictEqual(s.split('\n').length - 1, 1 + 3 + 1 + 2, 'rows of gutter = rows of text');
  assert.strictEqual(s.split('\n').filter((x) => x !== '').length, 4, 'four numbers');
})();

(function testGutterBlockTextForARange() {
  const rows = Uint32Array.from([1, 1, 2, 1]);
  assert.strictEqual(LG.gutterBlockText(2, 4, rows), '3\n\n4\n', 'numbers keep their own line number, not the position in the block');
  assert.strictEqual(LG.gutterBlockText(0, 0, rows), '');
})();

(function testPlainRowsGiveThePlainGutter() {
  const rows = new Uint32Array(5).fill(1);
  assert.strictEqual(LG.gutterBlockText(0, 5, rows), '1\n2\n3\n4\n5\n');
})();

// ---- rowsFor ---------------------------------------------------------------------------------

(function testRowsForNeedsNoDomWhenThereIsNothingToMeasure() {
  assert.strictEqual(LG.rowsFor(null), null);
  assert.strictEqual(LG.rowsFor({ value: 'text', clientWidth: 800 }), null, 'no document: plain numbering');
})();

const { installDeferredTimers } = require('../../tests/helpers/vm_harness.js');

const DEFAULT_GUTTER_COMPUTED_STYLE = {
  fontFamily: 'monospace',
  fontSize: '14px',
  fontWeight: '400',
  fontStyle: 'normal',
  lineHeight: '20px',
  letterSpacing: '0px',
  padding: '0px',
  paddingLeft: '0px',
  paddingRight: '0px',
  tabSize: '4',
  whiteSpace: 'pre-wrap',
  wordBreak: 'normal',
  overflowWrap: 'break-word',
};

function makeGutterEl(getRect) {
  const el = {
    style: {},
    children: [],
    _text: '',
    setAttribute() {},
    appendChild(node) {
      if (node && node._isFragment) {
        for (const c of node.children) el.children.push(c);
        node.children = [];
      } else {
        el.children.push(node);
      }
    },
    get textContent() { return el._text; },
    set textContent(v) { el._text = String(v); if (v === '') el.children = []; },
    getBoundingClientRect() { return getRect(el); },
  };
  return el;
}

function withMockDom(fn) {
  const prevDoc = global.document;
  const prevGcs = global.getComputedStyle;
  const prevRo = global.ResizeObserver;
  const mirrorNodes = [];
  let activeMirror = null;
  global.document = {
    body: {
      appendChild(node) { mirrorNodes.push(node); }
    },
    createElement() {
      const el = makeGutterEl((node) => {
        const w = parseFloat(node._mirrorWidth) || 200;
        const charsPerRow = Math.max(1, Math.floor(w / 10));
        const rows = Math.max(1, Math.ceil(node._text.length / charsPerRow));
        return { height: rows * 20 };
      });
      if (!activeMirror) {
        activeMirror = el;
      } else {
        Object.defineProperty(el, '_mirrorWidth', {
          get() { return activeMirror.style.width; }
        });
      }
      return el;
    },
    createDocumentFragment() {
      return { _isFragment: true, children: [], appendChild(c) { this.children.push(c); } };
    }
  };
  try {
    fn();
  } finally {
    global.document = prevDoc;
    global.getComputedStyle = prevGcs;
    global.ResizeObserver = prevRo;
  }
}

(function testRowsForCachesWidthAndStylesWithResizeObserver() {
  withMockDom(() => {
    global.ResizeObserver = function () {};
    let gcsCalls = 0;
    let currentFontSize = '14px';
    global.getComputedStyle = () => {
      gcsCalls++;
      return {
        fontFamily: 'monospace',
        fontSize: currentFontSize,
        fontWeight: '400',
        lineHeight: '20px',
        letterSpacing: '0px',
        padding: '0px',
        paddingLeft: '0px',
        paddingRight: '0px',
        tabSize: '4',
        whiteSpace: 'pre-wrap',
        wordBreak: 'normal',
        overflowWrap: 'break-word'
      };
    };

    let widthReads = 0;
    let widthValue = 200;
    const editor = {
      value: 'a'.repeat(40) + '\nshort',
      style: { fontSize: '14px' },
      get clientWidth() {
        widthReads++;
        return widthValue;
      }
    };

    // First call reads width and computed styles once.
    const r1 = LG.rowsFor(editor);
    assert.deepStrictEqual(Array.from(r1), [2, 1]);
    assert.strictEqual(widthReads, 1, 'initial call reads clientWidth once');
    assert.strictEqual(gcsCalls, 1, 'initial call reads getComputedStyle once');

    // Subsequent typing reuses cached width and styles without reflow reads.
    editor.value = 'a'.repeat(60) + '\nshort';
    const r2 = LG.rowsFor(editor);
    assert.deepStrictEqual(Array.from(r2), [3, 1]);
    assert.strictEqual(widthReads, 1, 'cached clientWidth is reused during typing');
    assert.strictEqual(gcsCalls, 1, 'cached getComputedStyle is reused during typing');

    // Calling invalidate forces fresh clientWidth and getComputedStyle reads.
    widthValue = 400;
    LG.invalidate(editor);
    const r3 = LG.rowsFor(editor);
    assert.deepStrictEqual(Array.from(r3), [2, 1], 'wider editor wraps 60 chars into 2 rows');
    assert.strictEqual(widthReads, 2, 'invalidate forces clientWidth re-read');
    assert.strictEqual(gcsCalls, 2, 'invalidate forces getComputedStyle re-read');

    // Changing inline editor.style.fontSize without calling invalidate still refreshes styles.
    currentFontSize = '18px';
    editor.style.fontSize = '18px';
    LG.rowsFor(editor);
    assert.strictEqual(gcsCalls, 3, 'inline fontSize change refreshes computed styles automatically');
    assert.strictEqual(widthReads, 2, 'width stays cached when only inline fontSize changes');
  });
})();

(function testRowsForRereadsZeroWidthAndFallsBackWithoutResizeObserver() {
  withMockDom(() => {
    global.ResizeObserver = function () {};
    global.getComputedStyle = () => ({
      fontFamily: 'monospace',
      fontSize: '14px',
      fontWeight: '400',
      lineHeight: '20px',
      letterSpacing: '0px',
      padding: '0px',
      paddingLeft: '0px',
      paddingRight: '0px',
      tabSize: '4',
      whiteSpace: 'pre-wrap',
      wordBreak: 'normal',
      overflowWrap: 'break-word'
    });

    let widthReads = 0;
    let widthValue = 0;
    const editor = {
      value: 'b'.repeat(40),
      style: { fontSize: '14px' },
      get clientWidth() {
        widthReads++;
        return widthValue;
      }
    };

    // Hidden/detached editor (width 0) returns null and does not lock in 0.
    assert.strictEqual(LG.rowsFor(editor), null);
    assert.strictEqual(widthReads, 1);
    widthValue = 200;
    const rVisible = LG.rowsFor(editor);
    assert.deepStrictEqual(Array.from(rVisible), [2]);
    assert.strictEqual(widthReads, 2, 'width is re-read once editor becomes visible');

    // Without ResizeObserver, clientWidth is read directly on every call.
    global.ResizeObserver = undefined;
    editor.value = 'b'.repeat(60);
    const rFallback1 = LG.rowsFor(editor);
    assert.deepStrictEqual(Array.from(rFallback1), [3]);
    assert.strictEqual(widthReads, 3, 'without ResizeObserver, clientWidth is read directly');

    widthValue = 400;
    const rFallback2 = LG.rowsFor(editor);
    assert.deepStrictEqual(Array.from(rFallback2), [2]);
    assert.strictEqual(widthReads, 4, 'without ResizeObserver, width change is detected immediately');
  });
})();

// ---- diffChangedRange & isComplexLine ----------------------------------------------------------

(function testDiffChangedRangeEditsAndNewlines() {
  // Middle single-line edit
  const d1 = LG.diffChangedRange('a\nb\nc', 'a\nbbb\nc', 3);
  assert.strictEqual(d1.startLine, 1);
  assert.strictEqual(d1.prevChangedLines, 1);
  assert.strictEqual(d1.suffixStartPrev, 2);
  assert.strictEqual(d1.suffixLineCount, 1);
  assert.strictEqual('a\nbbb\nc'.slice(d1.editStart, d1.nextEditEnd), 'bbb');

  // Prefix edit on first line
  const d2 = LG.diffChangedRange('hello\nworld', 'Xhello\nworld', 2);
  assert.strictEqual(d2.startLine, 0);
  assert.strictEqual(d2.prevChangedLines, 1);
  assert.strictEqual(d2.suffixLineCount, 1);
  assert.strictEqual('Xhello\nworld'.slice(d2.editStart, d2.nextEditEnd), 'Xhello');

  // Suffix edit on last line
  const d3 = LG.diffChangedRange('hello\nworld', 'hello\nworld!', 2);
  assert.strictEqual(d3.startLine, 1);
  assert.strictEqual(d3.prevChangedLines, 1);
  assert.strictEqual(d3.suffixLineCount, 0);
  assert.strictEqual('hello\nworld!'.slice(d3.editStart, d3.nextEditEnd), 'world!');

  // Newline insertion in middle of a line
  const d4 = LG.diffChangedRange('a\nhello world\nc', 'a\nhello\n world\nc', 3);
  assert.strictEqual(d4.startLine, 1);
  assert.strictEqual(d4.prevChangedLines, 1);
  assert.strictEqual(d4.suffixLineCount, 1);
  assert.strictEqual('a\nhello\n world\nc'.slice(d4.editStart, d4.nextEditEnd), 'hello\n world');

  // Newline deletion (joining two lines)
  const d5 = LG.diffChangedRange('a\nb\nc\nd', 'a\nbc\nd', 4);
  assert.strictEqual(d5.startLine, 1);
  assert.strictEqual(d5.prevChangedLines, 2);
  assert.strictEqual(d5.suffixStartPrev, 3);
  assert.strictEqual(d5.suffixLineCount, 1);
  assert.strictEqual('a\nbc\nd'.slice(d5.editStart, d5.nextEditEnd), 'bc');

  // Leading newline insertion
  const d6 = LG.diffChangedRange('a\nb', '\na\nb', 2);
  assert.strictEqual(d6.startLine, 0);
  assert.strictEqual(d6.prevChangedLines, 1);
  assert.strictEqual(d6.suffixLineCount, 1);
  assert.strictEqual('\na\nb'.slice(d6.editStart, d6.nextEditEnd), '\na');

  // Trailing newline insertion
  const d7 = LG.diffChangedRange('a\nb', 'a\nb\n', 2);
  assert.strictEqual(d7.startLine, 1);
  assert.strictEqual(d7.prevChangedLines, 1);
  assert.strictEqual(d7.suffixLineCount, 0);
  assert.strictEqual('a\nb\n'.slice(d7.editStart, d7.nextEditEnd), 'b\n');
})();

(function testIsComplexLineDetection() {
  const stdStyle = { letterSpacing: '0px', whiteSpace: 'pre-wrap', wordBreak: 'normal', overflowWrap: 'break-word' };
  assert.strictEqual(LG.isComplexLine('plain english words with tabs\tand numbers 12345', stdStyle), false);
  assert.strictEqual(LG.isComplexLine('日本語の文章でもCanvasで計測できる。', stdStyle), false);
  assert.strictEqual(LG.isComplexLine('wide ' + String.fromCharCode(0xFDFD) + ' char', stdStyle), true, 'WIDE_CHARS');
  assert.strictEqual(LG.isComplexLine('wide ' + String.fromCharCode(0x2E3B) + ' dash', stdStyle), true, 'three-em dash');
  assert.strictEqual(LG.isComplexLine('e\u0301 combining mark', stdStyle), true, 'combining mark');
  assert.strictEqual(LG.isComplexLine('مرحبا بالعالم', stdStyle), true, 'RTL Arabic');
  assert.strictEqual(LG.isComplexLine('שלום עולם', stdStyle), true, 'RTL Hebrew');
  assert.strictEqual(LG.isComplexLine('emoji 🚀 rocket', stdStyle), true, 'surrogate pair / emoji');
  assert.strictEqual(LG.isComplexLine('plain text', { ...stdStyle, letterSpacing: '1px' }), true, 'non-zero letterSpacing');
  assert.strictEqual(LG.isComplexLine('plain text', { ...stdStyle, wordBreak: 'break-all' }), true, 'non-normal wordBreak');
})();

// ---- Canvas 2D + incremental edits + deferred DOM reconciliation -------------------------------

function withMockCanvasDom(opts, fn) {
  const prevDoc = global.document;
  const prevGcs = global.getComputedStyle;
  const prevRo = global.ResizeObserver;
  const prevCanvas = global.HTMLCanvasElement;
  const timers = installDeferredTimers(global);

  let bcrCalls = 0;
  const measured = [];
  const defaultMeasureWidth = (s) => {
    let w = 0;
    for (let i = 0; i < s.length; i++) w += s.charCodeAt(i) > 0x2E7F ? 16 : 8;
    return w;
  };
  const mockCtx = {
    font: '',
    measureText(s) {
      measured.push(s);
      const width = opts && typeof opts.measureWidth === 'function'
        ? opts.measureWidth(s)
        : defaultMeasureWidth(s);
      return { width };
    },
  };

  global.HTMLCanvasElement = function () {};
  global.ResizeObserver = function () {};

  global.document = {
    body: { appendChild() {} },
    createElement(tag) {
      if (tag === 'canvas') {
        return { getContext(kind) { return kind === '2d' ? mockCtx : null; } };
      }
      return makeGutterEl((el) => {
        bcrCalls++;
        if (opts && typeof opts.measureDomRows === 'function') {
          return { height: opts.measureDomRows(el._text) * 20 };
        }
        const rows = opts && opts.defaultRowsOne ? 1 : Math.max(1, Math.ceil(el._text.length / 20));
        return { height: rows * 20 };
      });
    },
    createDocumentFragment() {
      return { _isFragment: true, children: [], appendChild(c) { this.children.push(c); } };
    },
  };
  global.getComputedStyle = () => Object.assign({}, DEFAULT_GUTTER_COMPUTED_STYLE, opts && opts.fontFamily ? { fontFamily: opts.fontFamily } : {});

  try {
    fn({
      measured,
      getBcrCalls: () => bcrCalls,
      resetBcrCalls: () => { bcrCalls = 0; },
      flushDeferred: timers.flushDeferred,
      pendingCount: timers.pendingCount,
    });
  } finally {
    global.document = prevDoc;
    global.getComputedStyle = prevGcs;
    global.ResizeObserver = prevRo;
    global.HTMLCanvasElement = prevCanvas;
    timers.restore();
  }
}

(function testCanvasIncrementalEditsZeroDomReads() {
  withMockCanvasDom({}, (env) => {
    // width = 200px, padX = 0 => 25 ASCII chars (8px each) or 12 CJK chars (16px each) per row.
    const line0 = 'short header';
    const line1 = 'hello world '.repeat(4).trim(); // 47 chars -> wraps at word boundary into 3 rows
    const line2 = '日本語のテキストが折り返されることを確認するテスト文字列'; // 28 CJK chars (448px) -> 3 rows
    const line3 = '\t\t' + 'x'.repeat(24); // 2 tabs (64px) + 24*8 (192px) = 256px -> 2 rows
    const editor = {
      value: [line0, line1, line2, line3].join('\n'),
      style: { fontSize: '14px' },
      clientWidth: 200
    };

    const r1 = LG.rowsFor(editor);
    assert.strictEqual(env.getBcrCalls(), 0, 'Canvas-measured lines must not call getBoundingClientRect synchronously');
    assert.strictEqual(r1.length, 4);
    assert.strictEqual(r1[0], 1);
    assert.ok(r1[1] >= 2, 'wrapped English line takes >= 2 rows');
    assert.strictEqual(r1[2], 3, '28 CJK chars at 16px in 200px width take 3 rows');
    assert.strictEqual(r1[3], 2, 'tab-indented line wraps into 2 rows');

    // Edit line 0 without changing its row count -> reuses same Uint32Array reference, 0 DOM reads.
    editor.value = ['short header!', line1, line2, line3].join('\n');
    const r2 = LG.rowsFor(editor);
    assert.strictEqual(env.getBcrCalls(), 0, 'incremental edit performs 0 DOM reads');
    assert.strictEqual(r2, r1, 'unchanged row counts reuse the previous Uint32Array reference');

    // Insert a newline inside line 0 -> shifts suffix rows by +1 with 0 DOM reads.
    editor.value = ['short\nheader!', line1, line2, line3].join('\n');
    const r3 = LG.rowsFor(editor);
    assert.strictEqual(env.getBcrCalls(), 0, 'newline insertion performs 0 DOM reads');
    assert.strictEqual(r3.length, 5);
    assert.strictEqual(r3[0], 1);
    assert.strictEqual(r3[1], 1);
    assert.strictEqual(r3[2], r1[1]);
    assert.strictEqual(r3[3], r1[2]);
    assert.strictEqual(r3[4], r1[3]);

    // Delete that newline -> shifts suffix rows back by -1 with 0 DOM reads.
    editor.value = ['short header!', line1, line2, line3].join('\n');
    const r4 = LG.rowsFor(editor);
    assert.strictEqual(env.getBcrCalls(), 0, 'newline deletion performs 0 DOM reads');
    assert.deepStrictEqual(Array.from(r4), Array.from(r1));
  });
})();

(function testWideCharsDeferredReconciliationAndCancellation() {
  const bismillah = String.fromCharCode(0xFDFD);
  const wideLine = bismillah.repeat(20); // triggers WIDE_CHARS and complex-line deferred DOM fallback
  withMockCanvasDom({
    measureDomRows(text) {
      return text === wideLine ? 7 : 1;
    }
  }, (env) => {
    const editor = {
      value: 'first\n' + wideLine + '\nlast',
      style: { fontSize: '14px' },
      clientWidth: 200
    };

    const reconciled = [];
    LG.onReconcile(editor, (_ed, rows) => {
      reconciled.push(Array.from(rows));
    });

    // Synchronous call returns immediate estimate with ZERO getBoundingClientRect calls.
    const rSync = LG.rowsFor(editor);
    assert.strictEqual(env.getBcrCalls(), 0, 'complex WIDE_CHARS line must not flush DOM synchronously');
    assert.strictEqual(rSync.length, 3);
    assert.ok(env.pendingCount() > 0, 'deferred reconciliation is scheduled');

    // Flush rAF + setTimeout(0) -> DOM mirror runs and updates row count to 7, notifying listener.
    env.flushDeferred();
    assert.strictEqual(env.getBcrCalls(), 1, 'deferred reconciliation measured the complex line once');
    assert.strictEqual(reconciled.length, 1, 'onReconcile listener notified with updated rows');
    assert.deepStrictEqual(reconciled[0], [1, 7, 1]);
    assert.deepStrictEqual(Array.from(LG.rowsFor(editor)), [1, 7, 1]);

    // Editing to a new complex line and calling invalidate cancels pending stale reconciliation.
    const wideLine2 = bismillah.repeat(25);
    editor.value = 'first\n' + wideLine2 + '\nlast';
    env.resetBcrCalls();
    LG.rowsFor(editor);
    assert.strictEqual(env.getBcrCalls(), 0);
    assert.ok(env.pendingCount() > 0);
    LG.invalidate(editor);
    env.flushDeferred();
    assert.strictEqual(env.getBcrCalls(), 0, 'invalidate cancels pending deferred DOM reconciliation');
  });
})();

(function testExactRowsForReconcilesDeferredAndRespectsBeforeLine() {
  const bismillah = String.fromCharCode(0xFDFD);
  const wideLine1 = bismillah.repeat(20);
  const emojiLine3 = '🚀'.repeat(25);
  withMockCanvasDom({
    measureDomRows(text) {
      if (text === wideLine1) return 7;
      if (text === emojiLine3) return 4;
      return 1;
    }
  }, (env) => {
    const editor = {
      value: ['line0', wideLine1, 'line2', emojiLine3, 'line4'].join('\n'),
      style: { fontSize: '14px' },
      clientWidth: 200
    };
    const reconciled = [];
    LG.onReconcile(editor, (_ed, rows) => reconciled.push(Array.from(rows)));

    // Initial rowsFor schedules deferred reconciliation with 0 DOM reads.
    const r0 = LG.rowsFor(editor);
    assert.strictEqual(env.getBcrCalls(), 0);
    assert.ok(env.pendingCount() > 0);

    // exactRowsFor with beforeLine=2 reconciles ONLY line 1 (< 2) and leaves line 3 pending.
    const rPartial = LG.exactRowsFor(editor, undefined, 2);
    assert.strictEqual(env.getBcrCalls(), 1, 'only deferred line before target is measured');
    assert.strictEqual(rPartial[1], 7, 'line 1 updated to exact DOM row count');
    assert.strictEqual(reconciled.length, 1, 'onReconcile fired for <= MAX_CHARS note');
    assert.ok(env.pendingCount() > 0, 'later deferred line remains scheduled');

    // exactRowsFor without beforeLine reconciles remaining deferred line 3 and clears pending timer.
    const rFull = LG.exactRowsFor(editor);
    assert.strictEqual(env.getBcrCalls(), 2, 'remaining deferred line measured synchronously');
    assert.deepStrictEqual(Array.from(rFull), [1, 7, 1, 4, 1]);
    assert.strictEqual(env.pendingCount(), 0, 'pending reconcile timer cancelled once all deferred items are resolved');
  });
})();

(function testExactRowsForMaxCharsPreservesCacheAcrossDefaultRowsFor() {
  const bismillah = String.fromCharCode(0xFDFD);
  const wideLine = bismillah.repeat(20);
  const fillerLine = 'plain ascii filler line 0123456789';
  // ~135,000 chars: above MAX_CHARS (120,000) and below CHAR_MIRROR_FULL_LIMIT (150,000).
  const fillerLines = Array.from({ length: 3900 }, () => fillerLine);
  const note135k = ['header', wideLine, ...fillerLines].join('\n');
  assert.ok(note135k.length > 120000 && note135k.length < 150000, 'fixture is between 120k and 150k chars');

  withMockCanvasDom({
    measureDomRows(text) {
      return text === wideLine ? 6 : 1;
    }
  }, (env) => {
    const editor = {
      value: note135k,
      style: { fontSize: '14px' },
      clientWidth: 200
    };
    const reconciled = [];
    LG.onReconcile(editor, (_ed, rows) => reconciled.push(rows));

    // Default rowsFor returns null above 120k.
    assert.strictEqual(LG.rowsFor(editor), null);

    // exactRowsFor with 150k limit measures and returns exact rows and fires onReconcile up to requested 150k limit.
    const r1 = LG.exactRowsFor(editor, 150000);
    assert.ok(r1 && r1.length === 3902);
    assert.strictEqual(r1[1], 6, 'wide line reconciled synchronously in 135k note');
    assert.strictEqual(env.getBcrCalls(), 1);
    assert.strictEqual(reconciled.length, 1, 'onReconcile fires for 135k note when 150k limit was requested');
    assert.strictEqual(reconciled[0][1], 6);

    // Interleaved default rowsFor returns null without wiping the 150k incremental cache.
    assert.strictEqual(LG.rowsFor(editor), null);

    // Editing a short line uses incremental cache with 0 new DOM reads.
    editor.value = ['header!', wideLine, ...fillerLines].join('\n');
    const r2 = LG.exactRowsFor(editor, 150000);
    assert.strictEqual(env.getBcrCalls(), 1, 'incremental cache preserved across default rowsFor calls');
    assert.strictEqual(r2, r1, 'unchanged row counts reuse previous Uint32Array');

    // Notes above maxChars return null.
    editor.value = note135k + '\n' + 'x'.repeat(20000);
    assert.strictEqual(LG.exactRowsFor(editor, 150000), null);
  });
})();

// ---- binary-searched diffChangedRange, sparse checkpoints & monospace asciiUnits ---------------

(function testDiffChangedRangeLargeTextAndSignature() {
  assert.strictEqual(LG.diffChangedRange.length, 3, 'diffChangedRange keeps its 3-argument signature');

  // Build a large (~20KB, 400 lines) note so binary search exercises multiple halvings.
  const lines = Array.from({ length: 400 }, (_, i) => `line-${String(i).padStart(4, '0')}: ` + 'x'.repeat(35));
  const base = lines.join('\n');

  // Identical text
  const same = LG.diffChangedRange(base, base, lines.length);
  assert.strictEqual(same.startLine, lines.length - 1);
  assert.strictEqual(same.prevChangedLines, 1);
  assert.strictEqual(same.suffixLineCount, 0);

  // Edit at very start (char 0)
  const editStartText = 'Z' + base.slice(1);
  const dStart = LG.diffChangedRange(base, editStartText, lines.length);
  assert.strictEqual(dStart.startLine, 0);
  assert.strictEqual(dStart.prevChangedLines, 1);
  assert.strictEqual(dStart.suffixLineCount, lines.length - 1);
  assert.strictEqual(editStartText.slice(dStart.editStart, dStart.nextEditEnd), 'Z' + lines[0].slice(1));

  // Edit in the middle (line 200)
  const midLines = lines.slice();
  midLines[200] = midLines[200] + '!';
  const midText = midLines.join('\n');
  const dMid = LG.diffChangedRange(base, midText, lines.length);
  assert.strictEqual(dMid.startLine, 200);
  assert.strictEqual(dMid.prevChangedLines, 1);
  assert.strictEqual(dMid.suffixStartPrev, 201);
  assert.strictEqual(dMid.suffixLineCount, lines.length - 201);
  assert.strictEqual(midText.slice(dMid.editStart, dMid.nextEditEnd), midLines[200]);

  // Edit at the very end (last char)
  const endText = base + '?';
  const dEnd = LG.diffChangedRange(base, endText, lines.length);
  assert.strictEqual(dEnd.startLine, lines.length - 1);
  assert.strictEqual(dEnd.prevChangedLines, 1);
  assert.strictEqual(dEnd.suffixLineCount, 0);
  assert.strictEqual(endText.slice(dEnd.editStart, dEnd.nextEditEnd), lines[lines.length - 1] + '?');

  // Newline insertion at line 256 (checkpoint boundary)
  const insLines = lines.slice();
  insLines[256] = 'partA\npartB';
  const insText = insLines.join('\n');
  const dIns = LG.diffChangedRange(base, insText, lines.length);
  assert.strictEqual(dIns.startLine, 256);
  assert.strictEqual(dIns.prevChangedLines, 1);
  assert.strictEqual(dIns.suffixLineCount, lines.length - 257);
  assert.strictEqual(insText.slice(dIns.editStart, dIns.nextEditEnd), 'partA\npartB');
})();

(function testFindLongLinesAsciiUnitsThresholdAndFallbacks() {
  // units = 14, asciiUnits = 24
  const ascii14 = 'a'.repeat(14);
  const ascii20 = 'b'.repeat(20); // between units and asciiUnits -> skipped
  const ascii24 = 'c'.repeat(24); // exact asciiUnits boundary -> skipped
  const ascii25 = 'd'.repeat(25); // asciiUnits + 1 -> flagged
  const cjk16 = 'あ'.repeat(16);  // non-ASCII between units and asciiUnits -> falls back to units -> flagged
  const latin18 = 'a'.repeat(17) + 'é'; // charCode >= 128 -> falls back to units -> flagged
  const tab15 = '\t' + 'e'.repeat(12);  // tab + 12 = 16 units > 14, <= 24 -> falls back to units -> flagged
  const bismillah = String.fromCharCode(0xFDFD);
  const wideLine = bismillah.repeat(3); // 3 + 3*7 = 24 units > 14 -> non-ASCII + WIDE_CHARS -> flagged

  const text = [ascii14, ascii20, ascii24, ascii25, cjk16, latin18, tab15, wideLine].join('\n');
  const r = LG.findLongLines(text, 14, 4, 24);
  assert.strictEqual(r.lines, 8);
  assert.deepStrictEqual(
    r.long.map((l) => l.i),
    [3, 4, 5, 6, 7],
    'skips pure-ASCII tab-free lines <= asciiUnits, flags asciiUnits+1, CJK, non-ASCII, tabs, and WIDE_CHARS'
  );

  // Omitting asciiUnits (or passing <= units) preserves original 1-em behavior
  const rDefault = LG.findLongLines(text, 14, 4);
  assert.deepStrictEqual(rDefault.long.map((l) => l.i), [1, 2, 3, 4, 5, 6, 7]);
  const rEqual = LG.findLongLines(text, 14, 4, 14);
  assert.deepStrictEqual(rEqual.long.map((l) => l.i), [1, 2, 3, 4, 5, 6, 7]);
})();

(function testRowsForMonospaceAsciiSkipAndProportionalFallback() {
  // width = 200px, fontSize = 14px -> units = 14.
  // Monospace mock: spaceWidth = 8px -> asciiUnits = floor((200 - 2) / 8) = 24.
  withMockCanvasDom({}, (env) => {
    // All lines are pure-ASCII <= 24 chars (between 14 and 24) -> rowsFor returns null (no wrap).
    const edUnwrapped = {
      value: ['a'.repeat(20), 'b'.repeat(24)].join('\n'),
      style: { fontSize: '14px' },
      clientWidth: 200
    };
    assert.strictEqual(LG.rowsFor(edUnwrapped), null, 'pure-ASCII lines <= asciiUnits do not trigger wrap measurement');
    assert.strictEqual(env.getBcrCalls(), 0);

    // Boundary: 25 chars (asciiUnits + 1) wraps into 2 rows (25 * 8 = 200px; 26 * 8 = 208px > 200px).
    const edBoundary = {
      value: ['a'.repeat(24), 'b'.repeat(26), 'あ'.repeat(16)].join('\n'),
      style: { fontSize: '14px' },
      clientWidth: 200
    };
    const r = LG.rowsFor(edBoundary);
    assert.deepStrictEqual(Array.from(r), [1, 2, 2], 'boundary ASCII line (26 chars) and CJK line (16 chars) both wrap accurately');
    assert.strictEqual(env.getBcrCalls(), 0);

    // Non-zero letterSpacing disables asciiUnits fast-path and falls back to units (14).
    const prevGcs = global.getComputedStyle;
    global.getComputedStyle = () => ({
      ...prevGcs(),
      letterSpacing: '2px'
    });
    const edSpaced = {
      value: 'a'.repeat(20),
      style: { fontSize: '14px' },
      clientWidth: 200
    };
    const rSpaced = LG.rowsFor(edSpaced);
    assert.ok(rSpaced !== null, 'non-zero letterSpacing falls back to 1-em units and measures 20-char ASCII line');
  });

  // Proportional font (isMonospace === false) falls back to 1-em units.
  const prevDoc = global.document;
  const prevGcs = global.getComputedStyle;
  const prevRo = global.ResizeObserver;
  const prevCanvas = global.HTMLCanvasElement;
  try {
    let measuredStrings = [];
    const propCtx = {
      font: '',
      measureText(s) {
        measuredStrings.push(s);
        let w = 0;
        for (let i = 0; i < s.length; i++) {
          const ch = s.charAt(i);
          if (ch === 'i') w += 4;
          else if (ch === ' ') w += 5;
          else w += 12; // wide 'm' / 'W'
        }
        return { width: w };
      }
    };
    global.HTMLCanvasElement = function () {};
    global.ResizeObserver = function () {};
    global.document = {
      body: { appendChild() {} },
      createElement(tag) {
        if (tag === 'canvas') return { getContext: (k) => (k === '2d' ? propCtx : null) };
        return { style: {}, children: [], setAttribute() {}, appendChild() {}, getBoundingClientRect: () => ({ height: 40 }) };
      },
      createDocumentFragment: () => ({ children: [], appendChild() {} })
    };
    global.getComputedStyle = () => ({
      fontFamily: 'sans-serif',
      fontSize: '14px',
      fontWeight: '400',
      fontStyle: 'normal',
      lineHeight: '20px',
      letterSpacing: '0px',
      padding: '0px',
      paddingLeft: '0px',
      paddingRight: '0px',
      tabSize: '4',
      whiteSpace: 'pre-wrap',
      wordBreak: 'normal',
      overflowWrap: 'break-word'
    });
    // 20 x 'W' = 240px > 200px -> wraps to 2 rows in proportional font (must NOT be skipped!)
    const edProp = {
      value: 'W'.repeat(20),
      style: { fontSize: '14px' },
      clientWidth: 200
    };
    const rProp = LG.rowsFor(edProp);
    assert.deepStrictEqual(Array.from(rProp), [2], 'proportional font falls back to units and detects wrapped wide-ASCII line');
  } finally {
    global.document = prevDoc;
    global.getComputedStyle = prevGcs;
    global.ResizeObserver = prevRo;
    global.HTMLCanvasElement = prevCanvas;
  }
})();

(function testSparseLineCheckpointsAcrossEdits() {
  withMockCanvasDom({}, (env) => {
    // 260 lines (> 4 checkpoints at stride 64) with wrapped lines at indices 10, 64, 150, 255
    const makeLines = () => Array.from({ length: 260 }, (_, i) => {
      if (i === 10 || i === 64 || i === 150 || i === 255) return 'w'.repeat(40); // 40 * 8 = 320px -> 2 rows
      return `row ${i}`;
    });
    const lines = makeLines();
    const editor = {
      value: lines.join('\n'),
      style: { fontSize: '14px' },
      clientWidth: 200
    };

    const r1 = LG.rowsFor(editor);
    assert.strictEqual(r1.length, 260);
    assert.strictEqual(r1[10], 2);
    assert.strictEqual(r1[64], 2);
    assert.strictEqual(r1[150], 2);
    assert.strictEqual(r1[255], 2);

    // 1) Single-line edit at line 70 (shifts checkpoints after 64)
    lines[70] = 'row 70 edited with extra text';
    editor.value = lines.join('\n');
    const r2 = LG.rowsFor(editor);
    assert.strictEqual(r2.length, 260);
    assert.strictEqual(r2[70], 2, 'line 70 now wraps to 2 rows');
    assert.strictEqual(r2[150], 2);
    assert.strictEqual(r2[255], 2);

    // 2) Single-line edit at line 200 (uses shifted checkpoints!)
    lines[200] = 'w'.repeat(60); // 60 * 8 = 480px -> 3 rows
    editor.value = lines.join('\n');
    const r3 = LG.rowsFor(editor);
    assert.strictEqual(r3.length, 260);
    assert.strictEqual(r3[200], 3, 'line 200 resolves accurately via shifted checkpoints');
    assert.strictEqual(r3[255], 2);

    // 3) Insert newlines at line 63 (crosses checkpoint boundary 64)
    lines[63] = 'a\nb\nc';
    editor.value = lines.join('\n');
    const r4 = LG.rowsFor(editor);
    assert.strictEqual(r4.length, 262);
    assert.strictEqual(r4[66], 2, 'former line 64 shifted to 66');
    assert.strictEqual(r4[152], 2, 'former line 150 shifted to 152');
    assert.strictEqual(r4[202], 3, 'former line 200 shifted to 202');
    assert.strictEqual(r4[257], 2, 'former line 255 shifted to 257');

    // 4) Edit after newline insertion (line 257 -> unwrap it)
    const flatLines = editor.value.split('\n');
    flatLines[257] = 'short';
    editor.value = flatLines.join('\n');
    const r5 = LG.rowsFor(editor);
    assert.strictEqual(r5.length, 262);
    assert.strictEqual(r5[257], 1, 'rebuilt checkpoints resolve line 257 accurately');
    assert.strictEqual(r5[202], 3);
    assert.strictEqual(env.getBcrCalls(), 0);

    // Verify exact match against a fresh full scan on a new editor instance
    const freshEditor = { value: editor.value, style: { fontSize: '14px' }, clientWidth: 200 };
    const rFresh = LG.rowsFor(freshEditor);
    assert.deepStrictEqual(Array.from(r5), Array.from(rFresh), 'incremental checkpoint rows match fresh full scan');
  });
})();

// ---- Monospace ASCII & CJK fullwidth fast path -------------------------------------------------

(function testIsFullwidthCjkCodeRangesAndHalfwidthExclusions() {
  // Included fullwidth ranges
  assert.strictEqual(LG.isFullwidthCjkCode(0x3000), true, 'ideographic space');
  assert.strictEqual(LG.isFullwidthCjkCode('。'.charCodeAt(0)), true, 'CJK punctuation');
  assert.strictEqual(LG.isFullwidthCjkCode('あ'.charCodeAt(0)), true, 'Hiragana');
  assert.strictEqual(LG.isFullwidthCjkCode('ア'.charCodeAt(0)), true, 'Fullwidth Katakana');
  assert.strictEqual(LG.isFullwidthCjkCode('漢'.charCodeAt(0)), true, 'CJK Unified Ideograph');
  assert.strictEqual(LG.isFullwidthCjkCode(0x3400), true, 'CJK Ext A start');
  assert.strictEqual(LG.isFullwidthCjkCode('한'.charCodeAt(0)), true, 'Hangul syllable');
  assert.strictEqual(LG.isFullwidthCjkCode(0xF900), true, 'CJK Compatibility Ideograph');
  assert.strictEqual(LG.isFullwidthCjkCode(0xFF01), true, 'Fullwidth exclamation (0xFF01)');
  assert.strictEqual(LG.isFullwidthCjkCode('Ａ'.charCodeAt(0)), true, 'Fullwidth Latin A');
  assert.strictEqual(LG.isFullwidthCjkCode(0xFF60), true, 'Fullwidth right white paren (0xFF60)');
  assert.strictEqual(LG.isFullwidthCjkCode(0xFFE0), true, 'Fullwidth cent sign (0xFFE0)');
  assert.strictEqual(LG.isFullwidthCjkCode(0xFFE6), true, 'Fullwidth won sign (0xFFE6)');

  // Excluded halfwidth and unassigned forms in 0xFF00..0xFFEF
  assert.strictEqual(LG.isFullwidthCjkCode(0xFF00), false, 'unassigned 0xFF00');
  assert.strictEqual(LG.isFullwidthCjkCode(0xFF61), false, 'halfwidth ideographic full stop (0xFF61)');
  assert.strictEqual(LG.isFullwidthCjkCode('ｱ'.charCodeAt(0)), false, 'halfwidth katakana A (0xFF71)');
  assert.strictEqual(LG.isFullwidthCjkCode(0xFF9F), false, 'halfwidth katakana semi-voiced mark (0xFF9F)');
  assert.strictEqual(LG.isFullwidthCjkCode(0xFFA0), false, 'halfwidth Hangul filler (0xFFA0)');
  assert.strictEqual(LG.isFullwidthCjkCode(0xFFDC), false, 'halfwidth Hangul end (0xFFDC)');
  assert.strictEqual(LG.isFullwidthCjkCode(0xFFDD), false, 'unassigned 0xFFDD');
  assert.strictEqual(LG.isFullwidthCjkCode(0xFFE7), false, 'unassigned 0xFFE7');
  assert.strictEqual(LG.isFullwidthCjkCode(0xFFE8), false, 'halfwidth forms light vertical (0xFFE8)');
  assert.strictEqual(LG.isFullwidthCjkCode(0xFFEE), false, 'halfwidth white circle (0xFFEE)');
  assert.strictEqual(LG.isFullwidthCjkCode(0xFFEF), false, 'unassigned 0xFFEF');

  // Non-CJK characters
  assert.strictEqual(LG.isFullwidthCjkCode('A'.charCodeAt(0)), false, 'ASCII A');
  assert.strictEqual(LG.isFullwidthCjkCode('é'.charCodeAt(0)), false, 'Latin-1 accented');
})();

function withCustomCanvasDom(opts, fn) {
  return withMockCanvasDom(
    Object.assign({ fontFamily: 'Consolas, monospace', defaultRowsOne: true }, opts || {}),
    fn
  );
}

(function testMonospaceAsciiAndCjkUniformFastPathSkipsPerGlyphMeasureText() {
  const expectedProbes = [' ', 'i', 'm', '。', '、', 'あ', 'ん', 'ア', 'ン', '漢', '字', '한', '글', 'Ａ', '０'];
  withCustomCanvasDom({
    measureWidth(s) {
      let w = 0;
      for (let i = 0; i < s.length; i++) {
        w += s.charCodeAt(i) > 0x2E7F ? 14 : 7;
      }
      return w;
    }
  }, (env) => {
    const asciiLine = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*()_+-=';
    const cjkLine = '日本語の文章を高速に計測するためのテスト文字列です漢字仮名交じりカタカナ한글ＡＢＣ￥';
    const editor = {
      value: asciiLine + '\n' + cjkLine,
      style: { fontSize: '14px' },
      clientWidth: 200
    };

    const rows = LG.rowsFor(editor);
    assert.deepStrictEqual(
      env.measured,
      expectedProbes,
      'only the 3 ASCII and 12 per-script CJK probe glyphs are passed to ctx.measureText'
    );
    // asciiLine: 76 chars * 7px = 532px in 200px (28 chars/row = 196px) -> 3 rows
    // cjkLine: 41 fullwidth chars * 14px = 574px in 200px (14 chars/row = 196px) -> 3 rows
    assert.deepStrictEqual(Array.from(rows), [3, 3]);
    assert.strictEqual(env.getBcrCalls(), 0);
    assert.strictEqual(env.pendingCount(), 0, 'rows at 196px in 200px width do not schedule reconciliation');

    // Invalidate resets canvas cache and re-probes once on next rowsFor call.
    LG.invalidate(editor);
    env.measured.length = 0;
    const rowsAfter = LG.rowsFor(editor);
    assert.deepStrictEqual(env.measured, expectedProbes);
    assert.deepStrictEqual(Array.from(rowsAfter), [3, 3]);
  });
})();

(function testHalfwidthKatakanaExcludedFromFullwidthFastPath() {
  withCustomCanvasDom({
    measureWidth(s) {
      let w = 0;
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        // Halfwidth katakana (0xFF61..0xFF9F) is 7px (half-em), fullwidth CJK is 14px.
        if (c >= 0xFF61 && c <= 0xFF9F) w += 7;
        else if (c > 0x2E7F) w += 14;
        else w += 7;
      }
      return w;
    },
    measureDomRows() { return 2; }
  }, (env) => {
    // 28 halfwidth katakana chars * 7px = 196px -> fits in 1 row at 200px!
    // If mistakenly treated as 14px fullwidth, it would be 392px -> 2 rows.
    const hwLine = 'ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌ';
    // 29 halfwidth katakana chars * 7px = 203px -> wraps to 2 rows, and row 1 ends at 196px;
    // with width = 196.25px, row 1 ends at 196px (0.25px from contentWidth -> triggers stdEps 0.5px!).
    const hwEdgeLine = 'ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍ';
    const editor = {
      value: hwLine + '\n' + hwEdgeLine,
      style: { fontSize: '14px' },
      clientWidth: 196.25
    };

    const rows = LG.rowsFor(editor);
    assert.strictEqual(rows[0], 1, '28 halfwidth katakana chars (196px) fit on 1 row in 196.25px');
    assert.strictEqual(rows[1], 2, '29 halfwidth katakana chars (203px) wrap to 2 rows');
    assert.ok(env.measured.includes('ｱ'), 'halfwidth katakana bypasses fullwidth fast path and calls measureText');
    assert.ok(env.pendingCount() > 0, 'halfwidth katakana near 0.25px edge retains standard 0.5px reconciliation');
  });
})();

function measureMixedCjk(s) {
  let w = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 128) w += 7.7;
    else if (c >= 0x3040 && c <= 0x309F) w += 14.328125; // Hiragana
    else w += 14; // Kanji, Katakana, CJK punct, etc.
  }
  return w;
}

function measureUniformMono(s) {
  let w = 0;
  for (let i = 0; i < s.length; i++) {
    w += s.charCodeAt(i) > 0x2E7F ? 14 : 7;
  }
  return w;
}

(function testPerScriptCjkBucketsAndProportionalWithinScriptFallback() {
  // 1) Mixed fallback fonts (like Chrome default stack): Hiragana = 14.328125px, Kanji & punct = 14px.
  //    Each script block gets its own uniform bucket -> zero per-glyph measureText calls after probing,
  //    and uniformEps (0.01px) applies so 0.25px-from-edge lines do NOT trigger DOM mirror reflows.
  withCustomCanvasDom({
    measureWidth: measureMixedCjk,
    measureDomRows() { return 2; }
  }, (env) => {
    // 14 Kanji * 14px = 196px (0.25px from 196.25px), plus mixed Hiragana + Kanji + punct line.
    const kanjiLine = '漢字表記確認検証計測結果一覧表';
    const mixedLine = 'あいうえおかきくけこ漢字表記。、カタカナ確認用テスト文字列';
    const editor = {
      value: kanjiLine + '\n' + mixedLine,
      style: { fontSize: '14px' },
      clientWidth: 196.25
    };
    const rows = LG.rowsFor(editor);
    assert.strictEqual(env.measured.length, 15, 'only 15 font probe calls (3 ASCII + 12 per-script CJK)');
    assert.strictEqual(rows[0], 2, '15 Kanji at 14px in 196.25px wrap to 2 rows');
    assert.ok(rows[1] >= 2, 'mixed Hiragana (14.328125px) + Kanji (14px) wraps accurately');
    assert.strictEqual(env.pendingCount(), 0, 'uniform per-script buckets use uniformEps (0.01px) and skip DOM mirror at 0.25px');
    env.flushDeferred();
    assert.strictEqual(env.getBcrCalls(), 0, 'zero getBoundingClientRect calls for uniform per-script CJK lines');
  });

  // 2) Proportional within a script block (Kanji '漢' = 14px vs '字' = 15px -> diff >= 0.05px):
  //    that bucket falls back to per-glyph ctx.measureText and stdEps (0.5px).
  withCustomCanvasDom({
    measureWidth(s) {
      let w = 0;
      for (let i = 0; i < s.length; i++) {
        const ch = s.charAt(i);
        const c = s.charCodeAt(i);
        if (c < 128) w += 7;
        else if (ch === '漢') w += 14;
        else if (c >= 0x4E00 && c <= 0x9FFF) w += 15; // Other Kanji (including '字') are 15px
        else w += 14;
      }
      return w;
    },
    measureDomRows() { return 2; }
  }, (env) => {
    // 13 non-'漢' Kanji * 15px = 195px; in 195.25px width, 14 Kanji wraps and row 1 is 0.25px from edge.
    const kanjiLine = '表記確認検証計測結果一覧表題';
    const editor = {
      value: kanjiLine,
      style: { fontSize: '14px' },
      clientWidth: 195.25
    };
    const rows = LG.rowsFor(editor);
    assert.strictEqual(rows[0], 2, 'proportional Kanji bucket wraps accurately');
    assert.ok(env.measured.includes('表'), 'proportional-within-script CJK falls back to per-glyph ctx.measureText');
    assert.ok(env.pendingCount() > 0, 'proportional-within-script CJK near 0.25px edge schedules DOM reconciliation');
  });

  // 3) Proportional font (isMonospace === false) falls back to per-glyph ctx.measureText
  withCustomCanvasDom({
    fontFamily: 'Segoe UI, sans-serif',
    measureWidth(s) {
      let w = 0;
      for (let i = 0; i < s.length; i++) {
        const ch = s.charAt(i);
        if (ch === 'i') w += 4;
        else if (ch === ' ') w += 5;
        else if (s.charCodeAt(i) > 0x2E7F) w += 14;
        else w += 10;
      }
      return w;
    },
    measureDomRows() { return 2; }
  }, (env) => {
    const editor = {
      value: 'proportional text ' + '日本語文章確認テスト文字列一覧',
      style: { fontSize: '14px' },
      clientWidth: 200
    };
    const rows = LG.rowsFor(editor);
    assert.ok(rows[0] >= 2);
    assert.ok(env.measured.includes('p'), 'proportional font measures ASCII glyphs via ctx.measureText');
    assert.ok(env.measured.includes('日'), 'proportional font measures CJK glyphs via ctx.measureText');
  });
})();

(function testUniformMonospaceTightensUncertainReconciliation() {
  withCustomCanvasDom({
    measureWidth: measureUniformMono,
    measureDomRows() { return 2; }
  }, (env) => {
    // 14 CJK chars * 14px = 196px. At clientWidth = 196.25px, row 1 is 0.25px from contentWidth:
    // previously flagged uncertain (<= 0.5px), now skipped on verified uniform monospace lines (> 0.01px).
    const cjkNearEdge = '日本語のテキスト折り返し確認用文章'; // 17 chars -> row 1 = 196px (dist 0.25px)
    const edNear = {
      value: cjkNearEdge,
      style: { fontSize: '14px' },
      clientWidth: 196.25
    };
    const rNear = LG.rowsFor(edNear);
    assert.deepStrictEqual(Array.from(rNear), [2]);
    assert.strictEqual(env.pendingCount(), 0, 'verified uniform monospace CJK line 0.25px from edge skips DOM reconciliation');
    env.flushDeferred();
    assert.strictEqual(env.getBcrCalls(), 0, 'zero getBoundingClientRect calls for verified uniform monospace CJK line');

    // Exact boundary (dist === 0px <= 0.01px): still schedules deferred reconciliation.
    const edExact = {
      value: cjkNearEdge,
      style: { fontSize: '14px' },
      clientWidth: 196
    };
    const rExact = LG.rowsFor(edExact);
    assert.deepStrictEqual(Array.from(rExact), [2]);
    assert.ok(env.pendingCount() > 0, 'exact floating-point boundary (0px) still schedules deferred reconciliation');
    env.flushDeferred();
    assert.strictEqual(env.getBcrCalls(), 1);
  });
})();

// ---- Viewport-first chunked wrapping, cancellation & exactRowsFor flushing ---------------------

(function testViewportWindowedScanningAndBackgroundChunkReconcile() {
  withCustomCanvasDom({
    measureWidth: measureUniformMono
  }, (env) => {
    // 400 lines: each line is 40 ASCII chars + unique suffix so none hit cache.
    // width=200px, fontSize=14px -> units = 14, spaceW = 7px -> 28 ASCII chars/row -> actual = 2 rows.
    // Fast length-based estimate: ceil(44 / 14) = 4 rows (differs from actual 2 rows so we can observe
    // exact synchronous measurement in viewport vs estimated off-screen lines!).
    const lines = Array.from({ length: 400 }, (_, i) => `line_${String(i).padStart(4, '0')}_` + 'a'.repeat(34));
    const editor = {
      value: lines.join('\n'),
      style: { fontSize: '14px' },
      clientWidth: 200,
      clientHeight: 200, // 10 visible rows at lineHeight 20px (+ overscan 30 => ~40 lines sync)
      scrollTop: 0
    };

    const reconciledSnapshots = [];
    LG.onReconcile(editor, (_ed, rows) => reconciledSnapshots.push(Array.from(rows)));

    const rSync = LG.rowsFor(editor);
    assert.strictEqual(rSync.length, 400);
    assert.strictEqual(rSync[0], 2, 'visible viewport line 0 is measured accurately synchronously');
    assert.strictEqual(rSync[5], 2, 'visible viewport line 5 is measured accurately synchronously');
    assert.strictEqual(rSync[399], 4, 'off-screen line 399 starts with fast length-based estimate');
    assert.ok(env.pendingCount() > 0, 'off-screen chunked measurement is scheduled');

    // Flush background chunks -> all 400 lines converge to exact 2 rows and onReconcile fires.
    env.flushDeferred();
    assert.ok(reconciledSnapshots.length > 0, 'onReconcile notified as background chunks update estimates');
    const rFinal = LG.rowsFor(editor);
    assert.strictEqual(rFinal[0], 2);
    assert.strictEqual(rFinal[200], 2);
    assert.strictEqual(rFinal[399], 2, 'off-screen line 399 updated to exact row count after chunk completion');
    assert.strictEqual(env.getBcrCalls(), 0, 'uniform lines require zero DOM mirror reflows');
  });
})();

(function testChunkCancellationAndScrollReprioritization() {
  withCustomCanvasDom({
    measureWidth: measureUniformMono
  }, (env) => {
    const lines = Array.from({ length: 400 }, (_, i) => `item_${String(i).padStart(4, '0')}_` + 'b'.repeat(34));
    const listeners = new Map();
    const editor = {
      value: lines.join('\n'),
      style: { fontSize: '14px' },
      clientWidth: 200,
      clientHeight: 200,
      scrollTop: 0,
      addEventListener(type, fn) { listeners.set(type, fn); },
      removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); }
    };

    const r0 = LG.rowsFor(editor);
    assert.strictEqual(r0[0], 2);
    assert.strictEqual(r0[390], 4, 'far off-screen line 390 initially estimated');
    assert.ok(listeners.has('scroll'), 'passive scroll listener attached while chunks are pending');

    // Scroll to bottom before chunks complete -> re-prioritizes bottom viewport window.
    editor.scrollTop = 29500;
    listeners.get('scroll')();
    assert.ok(env.pendingCount() > 0, 're-prioritized chunk is scheduled after scroll');

    // Triggering rowsFor after scrolling also works and measures new viewport synchronously.
    editor.scrollTop = 29800;
    const rScrolled = LG.rowsFor(editor);
    assert.strictEqual(rScrolled[390], 2, 'scrolled viewport line 390 measured synchronously');

    // Text edit while chunks are pending cancels stale generation and preserves accuracy.
    lines[1] = 'short';
    editor.value = lines.join('\n');
    const rEdited = LG.rowsFor(editor);
    assert.strictEqual(rEdited[1], 1, 'edited line updated immediately');
    assert.ok(env.pendingCount() > 0, 'remaining off-screen chunks rescheduled after edit');

    // Invalidate cancels in-flight chunks and detaches temporary scroll listener.
    LG.invalidate(editor);
    assert.strictEqual(listeners.has('scroll'), false, 'invalidate detaches temporary scroll listener');
    const reconciledAfterInvalidate = [];
    LG.onReconcile(editor, (_ed, rows) => reconciledAfterInvalidate.push(rows));
    env.flushDeferred();
    assert.strictEqual(reconciledAfterInvalidate.length, 0, 'invalidated chunks do not fire stale callbacks');

    // Calling rowsFor + flushing after invalidate (even at the same width) re-scans cleanly
    // instead of leaving orphaned off-screen estimates.
    const rAfterInv = LG.rowsFor(editor);
    assert.ok(env.pendingCount() > 0, 'post-invalidate rowsFor schedules fresh background chunks');
    env.flushDeferred();
    const rConverged = LG.rowsFor(editor);
    assert.strictEqual(rConverged[390], 2, 'off-screen line 390 converges to exact row count after post-invalidate re-scan');
  });
})();

(function testOverOneEmCjkBucketAdjustsScanUnits() {
  // contentWidth = 196px, fontSize = 14px -> wrapUnits = floor(196 / 14) = 14.
  // Hiragana is 14.328125px (> 1em), so 14 Hiragana chars = 200.59px > 196px -> wraps to 2 rows!
  withCustomCanvasDom({
    measureWidth: measureMixedCjk
  }, (env) => {
    const editor = {
      value: 'あいうえおかきくけこさしすせ', // 14 Hiragana chars (len === wrapUnits === 14)
      style: { fontSize: '14px' },
      clientWidth: 196
    };
    const rows = LG.rowsFor(editor);
    assert.ok(rows !== null, '14 Hiragana chars at 14.328125px must not be skipped by 1-em wrapUnits');
    assert.strictEqual(rows[0], 2, '14 Hiragana chars (200.59px) wrap to 2 rows in 196px');
    assert.strictEqual(env.measured.length, 15, 'only 15 font probe calls used');
  });
})();

(function testExactRowsForFlushesOffscreenChunksSynchronously() {
  withCustomCanvasDom({
    measureWidth: measureUniformMono
  }, (env) => {
    const lines = Array.from({ length: 300 }, (_, i) => `para_${String(i).padStart(4, '0')}_` + 'c'.repeat(34));
    const editor = {
      value: lines.join('\n'),
      style: { fontSize: '14px' },
      clientWidth: 200,
      clientHeight: 200,
      scrollTop: 0
    };

    // Initial rowsFor leaves off-screen lines 150 and 290 as estimates (4).
    const rSync = LG.rowsFor(editor);
    assert.strictEqual(rSync[150], 4);
    assert.strictEqual(rSync[290], 4);
    assert.ok(env.pendingCount() > 0);

    // exactRowsFor with beforeLine=200 flushes lines < 200 synchronously, leaving >= 200 pending.
    const rPartial = LG.exactRowsFor(editor, undefined, 200);
    assert.strictEqual(rPartial[150], 2, 'exactRowsFor(beforeLine=200) flushes line 150 synchronously');
    assert.strictEqual(rPartial[199], 2, 'exactRowsFor(beforeLine=200) flushes line 199 synchronously');
    assert.strictEqual(rPartial[290], 4, 'line 290 (>= beforeLine) remains unmeasured until needed');
    assert.ok(env.pendingCount() > 0, 'remaining lines >= 200 stay scheduled');

    // exactRowsFor without beforeLine flushes all remaining lines and clears pending work.
    const rFull = LG.exactRowsFor(editor);
    assert.strictEqual(rFull[290], 2, 'exactRowsFor() flushes all remaining off-screen lines');
    assert.strictEqual(env.pendingCount(), 0, 'all pending timers cancelled once fully flushed');
  });
})();

// ---- Shared measureLineSegments, NO_BREAK_AFTER Latin word, half-width Kinsoku & 135k reconcile --

(function testMeasureLineSegmentsAndOpeningBracketLatinWord() {
  withCustomCanvasDom({
    measureWidth: measureUniformMono
  }, () => {
    const line = '漢'.repeat(12) + '「' + 'a'.repeat(25) + '」';
    const editor = {
      value: line,
      style: { fontSize: '14px' },
      clientWidth: 200
    };
    const rows = LG.rowsFor(editor);
    assert.strictEqual(rows[0], 3, '12 Kanji + 「 + 25 a + 」 in 200px wraps before 「 as one unit into 3 rows');

    const segs = LG.wrapLine(editor, line, 200);
    assert.strictEqual(segs.length, 3, 'wrapLine returns 3 segments matching rowsFor');
    assert.deepStrictEqual(
      segs.map((s) => line.slice(s.startCol, s.endCol)),
      ['漢'.repeat(12), '「' + 'a'.repeat(25), '」'],
      'row 0 ends before 「, row 1 holds 「 + 25 a, row 2 holds 」'
    );
    assert.strictEqual(segs[0].startCol, 0);
    assert.strictEqual(segs[0].endCol, 12);
    assert.strictEqual(segs[0].width, 168);
    assert.strictEqual(segs[1].startCol, 12);
    assert.strictEqual(segs[1].endCol, 38);
    assert.strictEqual(segs[2].startCol, 38);
    assert.strictEqual(segs[2].endCol, 39);

    // Pure helper measureLineSegments works standalone and matches wrapLine.
    const ctx = global.document.createElement('canvas').getContext('2d');
    const style = { fontSizeNum: 14, tabSizeNum: 4 };
    const pureRes = LG.measureLineSegments(line, ctx, null, style, 200);
    assert.strictEqual(pureRes.rows, 3);
    assert.deepStrictEqual(pureRes.segments, segs);
  });
})();

(function testHalfwidthKinsokuPunctuation() {
  withCustomCanvasDom({
    measureWidth(s) {
      let w = 0;
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0xFF61 && c <= 0xFF9F) w += 7;
        else if (c > 0x2E7F) w += 14;
        else w += 7;
      }
      return w;
    }
  }, () => {
    // Half-width opening bracket ｢ (U+FF62) attaches to following Latin word.
    // 13 Kanji (182px) + ｢ (7px) + "hello" (35px) = 224px in 200px -> wraps before ｢ as one unit.
    const lineOpen = '漢'.repeat(13) + '｢hello｣';
    const editor = {
      value: lineOpen,
      style: { fontSize: '14px' },
      clientWidth: 200
    };
    const segsOpen = LG.wrapLine(editor, lineOpen, 200);
    assert.strictEqual(segsOpen.length, 2);
    assert.strictEqual(lineOpen.slice(segsOpen[0].startCol, segsOpen[0].endCol), '漢'.repeat(13));
    assert.strictEqual(lineOpen.slice(segsOpen[1].startCol, segsOpen[1].endCol), '｢hello｣');

    // Half-width closing period ｡ (U+FF61) must not start a new wrapped row on its own.
    // 14 Kanji = 196px; adding ｡ (7px) -> 203px > 200px -> last Kanji + ｡ move together to row 1.
    const lineClose = '漢'.repeat(14) + '｡';
    const segsClose = LG.wrapLine(editor, lineClose, 200);
    assert.strictEqual(segsClose.length, 2);
    assert.strictEqual(lineClose.slice(segsClose[0].startCol, segsClose[0].endCol), '漢'.repeat(13));
    assert.strictEqual(lineClose.slice(segsClose[1].startCol, segsClose[1].endCol), '漢｡');
  });
})();

(function testBackgroundChunkReconcileFiresFor135kNote() {
  withCustomCanvasDom({
    measureWidth: measureUniformMono
  }, (env) => {
    // ~135,000 chars (> 120,000 default MAX_CHARS, <= 150,000 VirtualEditor limit)
    // Each line is 45 ASCII chars (7px each = 315px -> 2 rows in 200px; off-screen estimate = ceil(45/14) = 4 rows).
    const lines = Array.from({ length: 2950 }, (_, i) => `r_${String(i).padStart(4, '0')}_` + 'a'.repeat(38));
    const text135k = lines.join('\n');
    assert.ok(text135k.length > 130000 && text135k.length < 150000, `Expected ~135k chars, got ${text135k.length}`);

    const editor = {
      value: text135k,
      style: { fontSize: '14px' },
      clientWidth: 200,
      clientHeight: 200,
      scrollTop: 0
    };
    const reconciled = [];
    LG.onReconcile(editor, (_ed, rows) => reconciled.push(rows));

    const rSync = LG.rowsFor(editor, 150000);
    assert.ok(rSync && rSync.length === 2950);
    assert.strictEqual(rSync[0], 2, 'visible line 0 measured synchronously');
    assert.strictEqual(rSync[2949], 4, 'off-screen line starts with estimate');
    assert.ok(env.pendingCount() > 0, 'background chunking scheduled for 135k note');

    env.flushDeferred();
    assert.ok(reconciled.length > 0, 'onReconcile fires for 135k note after background chunk reconciliation');
    const lastRows = reconciled[reconciled.length - 1];
    assert.strictEqual(lastRows[2949], 2, 'off-screen line updated to exact 2 rows in reconciled snapshot');
  });
})();

(function testVirtualEditorBufferAwareIncrementalZeroValueRead() {
  withCustomCanvasDom({
    measureWidth: measureUniformMono
  }, () => {
    const lines = ['short 0', 'a'.repeat(45), 'short 2', '\t\tconst x = 1;'];
    let version = 1;
    let pendingPatch = null;
    const buffer = {
      lines,
      get totalLength() {
        let n = Math.max(0, this.lines.length - 1);
        for (let i = 0; i < this.lines.length; i++) n += this.lines[i].length;
        return n;
      },
      get version() { return version; }
    };
    const ve = {
      buffer,
      consumeGutterPatch(expectedBaseVersion) {
        const p = pendingPatch;
        pendingPatch = null;
        return (p && p.baseVersion === expectedBaseVersion) ? p : null;
      }
    };
    let valueReads = 0;
    const editor = {
      get value() {
        valueReads++;
        throw new Error('editor.value must not be read for VirtualEditor hosts');
      },
      style: { fontSize: '14px' },
      clientWidth: 200,
      clientHeight: 200,
      scrollTop: 0,
      __sykiVirtualEditor: ve
    };

    // Initial full buffer scan (0 editor.value reads)
    const r0 = LG.rowsFor(editor, 150000);
    assert.deepStrictEqual(Array.from(r0), [1, 2, 1, 1]);
    assert.strictEqual(valueReads, 0);

    // Cache hit by buffer.version (0 editor.value reads)
    const r0Cached = LG.rowsFor(editor, 150000);
    assert.strictEqual(r0Cached, r0);
    assert.strictEqual(valueReads, 0);

    // Incremental single-line wrapped edit
    const prevVer1 = version;
    lines[1] = 'a'.repeat(70);
    version++;
    pendingPatch = { baseVersion: prevVer1, startLine: 1, removedLineCount: 1, insertedLineCount: 1 };
    const r1 = LG.rowsFor(editor, 150000);
    assert.deepStrictEqual(Array.from(r1), [1, 3, 1, 1]);
    assert.strictEqual(valueReads, 0);

    // Incremental newline insertion
    const prevVer2 = version;
    lines.splice(2, 1, 'short 2a', 'b'.repeat(45));
    version++;
    pendingPatch = { baseVersion: prevVer2, startLine: 2, removedLineCount: 1, insertedLineCount: 2 };
    const r2 = LG.rowsFor(editor, 150000);
    assert.deepStrictEqual(Array.from(r2), [1, 3, 1, 2, 1]);
    assert.strictEqual(valueReads, 0);

    // Coalesced edits (no valid patch) fall back to full buffer scan without reading editor.value
    lines[1] = 'short 1';
    lines[3] = 'short 3';
    lines[4] = 'short 4';
    version += 2;
    pendingPatch = null;
    const rUnwrapped = LG.rowsFor(editor, 150000);
    assert.strictEqual(rUnwrapped, null, 'all lines short -> unwrapped null');
    assert.strictEqual(LG.unwrappedLineCount(editor), 5, 'unwrappedLineCount matches buffer.version');
    version++;
    assert.strictEqual(LG.unwrappedLineCount(editor), 0, 'unwrappedLineCount returns 0 when buffer.version advances');
    assert.strictEqual(valueReads, 0);
  });
})();

(function testVirtualEditorOverCapAnd135kReconcileZeroValueRead() {
  withCustomCanvasDom({
    measureWidth: measureUniformMono
  }, (env) => {
    const lines = Array.from({ length: 2950 }, (_, i) => `v_${String(i).padStart(4, '0')}_` + 'a'.repeat(38));
    let version = 1;
    let totalLength = lines.join('\n').length;
    assert.ok(totalLength > 130000 && totalLength < 150000);

    const ve = {
      buffer: {
        get lines() { return lines; },
        get totalLength() { return totalLength; },
        get version() { return version; }
      },
      consumeGutterPatch() { return null; }
    };
    const scrollListeners = [];
    let valueReads = 0;
    const editor = {
      get value() {
        valueReads++;
        throw new Error('editor.value must not be read for VirtualEditor hosts');
      },
      style: { fontSize: '14px' },
      clientWidth: 200,
      clientHeight: 200,
      scrollTop: 0,
      addEventListener(type, fn) { if (type === 'scroll') scrollListeners.push(fn); },
      removeEventListener(type, fn) {
        if (type === 'scroll') {
          const i = scrollListeners.indexOf(fn);
          if (i >= 0) scrollListeners.splice(i, 1);
        }
      },
      __sykiVirtualEditor: ve
    };

    const reconciled = [];
    LG.onReconcile(editor, (_ed, rows) => reconciled.push(rows));

    // 135k note schedules background chunking without reading editor.value
    const rSync = LG.rowsFor(editor, 150000);
    assert.ok(rSync && rSync.length === 2950);
    assert.strictEqual(rSync[0], 2);
    assert.strictEqual(rSync[2949], 4);
    assert.ok(env.pendingCount() > 0);
    assert.strictEqual(valueReads, 0);

    // Passive scroll re-prioritization validates buffer.version without reading editor.value
    editor.scrollTop = 1000;
    for (const fn of scrollListeners.slice()) fn();
    assert.strictEqual(valueReads, 0);

    // Background flush delivers onReconcile without reading editor.value
    env.flushDeferred();
    assert.ok(reconciled.length > 0, 'onReconcile fires for 135k VirtualEditor note');
    assert.strictEqual(reconciled[reconciled.length - 1][2949], 2);
    assert.strictEqual(valueReads, 0);

    // exactRowsFor works without reading editor.value
    const rExact = LG.exactRowsFor(editor, 150000);
    assert.strictEqual(rExact[2949], 2);
    assert.strictEqual(valueReads, 0);

    // Crossing above 150k cap resets state cleanly without reading editor.value
    totalLength = 200000;
    version++;
    assert.strictEqual(LG.rowsFor(editor, 150000), null);
    assert.strictEqual(LG.unwrappedLineCount(editor), 0);
    assert.strictEqual(valueReads, 0);
  });
})();

(function testCodePointWrapAndZeroWidthMarkSizing() {
  // 1. cjkScriptBucket excludes combining dakuten / handakuten (U+3099 / U+309A) from Hiragana bucket 1
  assert.strictEqual(LG.cjkScriptBucket('あ'.charCodeAt(0)), 1);
  assert.strictEqual(LG.cjkScriptBucket(0x3099), -1, 'U+3099 must not map to Hiragana bucket 1');
  assert.strictEqual(LG.cjkScriptBucket(0x309A), -1, 'U+309A must not map to Hiragana bucket 1');

  // 2. Canvas path (with uniform monospace CJK buckets enabled)
  withCustomCanvasDom({
    measureWidth(s) {
      let w = 0;
      for (let i = 0; i < s.length; ) {
        const cp = s.codePointAt(i);
        const step = cp > 0xFFFF ? 2 : 1;
        if (cp === 0x3099 || cp === 0x309A || (cp >= 0xE0100 && cp <= 0xE01EF)) {
          // Even if a host Canvas returns non-zero for isolated combining marks, measureGlyph must clamp to 0.
          w += 14;
        } else if (cp > 0x2E7F) {
          w += 14;
        } else {
          w += 7;
        }
        i += step;
      }
      return w;
    }
  }, () => {
    const editor = {
      value: '',
      style: { fontSize: '14px' },
      clientWidth: 56
    };

    // Astral CJK: "hello𠮷野家" at 56px (hello=35px, 𠮷=14px -> 49px fits; 野=14px wraps)
    const astralLatin = 'hello𠮷野家';
    const segsAstralLatin = LG.wrapLine(editor, astralLatin, 56);
    assert.deepStrictEqual(
      segsAstralLatin.map((s) => astralLatin.slice(s.startCol, s.endCol)),
      ['hello𠮷', '野家'],
      'astral CJK breaks cleanly after Latin word instead of gluing into one unbreakable run'
    );

    // Astral CJK: "あああ𠮷𠮟" at 56px (3*14 + 14 = 56px fits on row 0; 𠮟 wraps to row 1)
    const astralPair = 'あああ𠮷𠮟';
    const segsAstralPair = LG.wrapLine(editor, astralPair, 56);
    assert.deepStrictEqual(
      segsAstralPair.map((s) => astralPair.slice(s.startCol, s.endCol)),
      ['あああ𠮷', '𠮟'],
      'consecutive astral CJK ideographs break individually instead of gluing'
    );

    // NFD voiced kana: "あああか\u3099い" at 56px (4 fullwidth glyphs = 56px on row 0; い wraps to row 1)
    const nfdAttach = 'あああか\u3099い';
    const segsNfdAttach = LG.wrapLine(editor, nfdAttach, 56);
    assert.deepStrictEqual(
      segsNfdAttach.map((s) => nfdAttach.slice(s.startCol, s.endCol)),
      ['あああか\u3099', 'い'],
      'combining dakuten stays attached to base kana with 0px width'
    );
    assert.strictEqual(segsNfdAttach[0].width, 56);

    // NFD voiced kana row count: "か\u3099き\u3099く\u3099け\u3099" is 4 glyphs = 56px -> 1 row (not 2)
    const nfdRow = 'か\u3099き\u3099く\u3099け\u3099';
    const segsNfdRow = LG.wrapLine(editor, nfdRow, 56);
    assert.strictEqual(segsNfdRow.length, 1, '4 NFD voiced kana fit in 56px on 1 row without width doubling');
    assert.strictEqual(segsNfdRow[0].width, 56);

    // IVS attachment: "あああ葛\u{E0100}い" at 56px -> 4 glyphs = 56px on row 0; い wraps to row 1
    const ivsKana = 'あああ葛\u{E0100}い';
    const segsIvsKana = LG.wrapLine(editor, ivsKana, 56);
    assert.deepStrictEqual(
      segsIvsKana.map((s) => ivsKana.slice(s.startCol, s.endCol)),
      ['あああ葛\u{E0100}', 'い'],
      'IVS stays attached to preceding kanji with 0px width'
    );
    assert.strictEqual(segsIvsKana[0].width, 56);

    // IVS followed by Latin word: "あああ葛\u{E0100}abc" at 56px -> "あああ葛\u{E0100}" on row 0, "abc" on row 1
    const ivsLatin = 'あああ葛\u{E0100}abc';
    const segsIvsLatin = LG.wrapLine(editor, ivsLatin, 56);
    assert.deepStrictEqual(
      segsIvsLatin.map((s) => ivsLatin.slice(s.startCol, s.endCol)),
      ['あああ葛\u{E0100}', 'abc'],
      'IVS attaches to preceding kanji without gluing following Latin word'
    );

    // Narrow overflow fallback: base glyph wider than contentWidth must still keep combining/IVS attached
    const narrowNfd = 'か\u3099き\u3099';
    const segsNarrowNfd = LG.wrapLine(editor, narrowNfd, 10);
    assert.deepStrictEqual(
      segsNarrowNfd.map((s) => narrowNfd.slice(s.startCol, s.endCol)),
      ['か\u3099', 'き\u3099'],
      'overflow fallback keeps combining dakuten attached to base glyph'
    );
    const narrowIvs = '葛\u{E0100}い';
    const segsNarrowIvs = LG.wrapLine(editor, narrowIvs, 10);
    assert.deepStrictEqual(
      segsNarrowIvs.map((s) => narrowIvs.slice(s.startCol, s.endCol)),
      ['葛\u{E0100}', 'い'],
      'overflow fallback keeps IVS attached to base kanji'
    );
  });

  // 3. Fallback path (ctx = null) matches Canvas segmentation and 0-width mark sizing
  const style = { fontSizeNum: 14, tabSizeNum: 4 };
  const fbNfd = LG.measureLineSegments('か\u3099き\u3099く\u3099け\u3099', null, null, style, 56);
  assert.strictEqual(fbNfd.rows, 1);
  assert.strictEqual(fbNfd.segments[0].width, 56);

  const fbIvs = LG.measureLineSegments('あああ葛\u{E0100}abc', null, null, style, 56);
  assert.deepStrictEqual(
    fbIvs.segments.map((s) => 'あああ葛\u{E0100}abc'.slice(s.startCol, s.endCol)),
    ['あああ葛\u{E0100}', 'abc']
  );

  const fbAstral = LG.measureLineSegments('あああ𠮷𠮟', null, null, style, 56);
  assert.deepStrictEqual(
    fbAstral.segments.map((s) => 'あああ𠮷𠮟'.slice(s.startCol, s.endCol)),
    ['あああ𠮷', '𠮟']
  );
})();

console.log('line_gutter_test.js: all assertions passed');
