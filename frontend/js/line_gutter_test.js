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

function withMockDom(fn) {
  const prevDoc = global.document;
  const prevGcs = global.getComputedStyle;
  const prevRo = global.ResizeObserver;
  const mirrorNodes = [];
  function makeEl() {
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
      getBoundingClientRect() {
        // Wrap at ~20 chars per line based on mirror width (or 40 chars when wider)
        const w = parseFloat(el._mirrorWidth) || 200;
        const charsPerRow = Math.max(1, Math.floor(w / 10));
        const rows = Math.max(1, Math.ceil(el._text.length / charsPerRow));
        return { height: rows * 20 };
      }
    };
    return el;
  }
  let activeMirror = null;
  global.document = {
    body: {
      appendChild(node) { mirrorNodes.push(node); }
    },
    createElement() {
      const el = makeEl();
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
  const prevRaf = global.requestAnimationFrame;
  const prevCancelRaf = global.cancelAnimationFrame;
  const prevSetTimeout = global.setTimeout;
  const prevClearTimeout = global.clearTimeout;

  let bcrCalls = 0;
  let rafId = 0;
  let timerId = 0;
  const rafQueue = new Map();
  const timerQueue = new Map();

  function makeEl() {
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
      getBoundingClientRect() {
        bcrCalls++;
        if (opts && typeof opts.measureDomRows === 'function') {
          return { height: opts.measureDomRows(el._text) * 20 };
        }
        const charsPerRow = 20;
        const rows = Math.max(1, Math.ceil(el._text.length / charsPerRow));
        return { height: rows * 20 };
      }
    };
    return el;
  }

  // Monospace mock: ASCII = 8px, CJK/fullwidth (> 0x2E7F) = 16px
  const mockCtx = {
    font: '',
    measureText(s) {
      let w = 0;
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        w += c > 0x2E7F ? 16 : 8;
      }
      return { width: w };
    }
  };

  global.HTMLCanvasElement = function () {};
  global.ResizeObserver = function () {};
  global.requestAnimationFrame = (cb) => { const id = ++rafId; rafQueue.set(id, cb); return id; };
  global.cancelAnimationFrame = (id) => { rafQueue.delete(id); };
  global.setTimeout = (cb) => { const id = ++timerId; timerQueue.set(id, cb); return id; };
  global.clearTimeout = (id) => { timerQueue.delete(id); };

  global.document = {
    body: { appendChild() {} },
    createElement(tag) {
      if (tag === 'canvas') {
        return { getContext(kind) { return kind === '2d' ? mockCtx : null; } };
      }
      return makeEl();
    },
    createDocumentFragment() {
      return { _isFragment: true, children: [], appendChild(c) { this.children.push(c); } };
    }
  };
  global.getComputedStyle = () => ({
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
    overflowWrap: 'break-word'
  });

  function flushDeferred() {
    while (rafQueue.size > 0 || timerQueue.size > 0) {
      const rafs = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of rafs) cb();
      const timers = Array.from(timerQueue.entries());
      timerQueue.clear();
      for (const [, cb] of timers) cb();
    }
  }

  try {
    fn({
      getBcrCalls: () => bcrCalls,
      resetBcrCalls: () => { bcrCalls = 0; },
      flushDeferred: flushDeferred,
      pendingCount: () => rafQueue.size + timerQueue.size
    });
  } finally {
    global.document = prevDoc;
    global.getComputedStyle = prevGcs;
    global.ResizeObserver = prevRo;
    global.HTMLCanvasElement = prevCanvas;
    global.requestAnimationFrame = prevRaf;
    global.cancelAnimationFrame = prevCancelRaf;
    global.setTimeout = prevSetTimeout;
    global.clearTimeout = prevClearTimeout;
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

    // exactRowsFor with 150k limit measures and returns exact rows without firing gutter onReconcile.
    const r1 = LG.exactRowsFor(editor, 150000);
    assert.ok(r1 && r1.length === 3902);
    assert.strictEqual(r1[1], 6, 'wide line reconciled synchronously in 135k note');
    assert.strictEqual(env.getBcrCalls(), 1);
    assert.strictEqual(reconciled.length, 0, 'gutter onReconcile is not fired above MAX_CHARS');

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

console.log('line_gutter_test.js: all assertions passed');
