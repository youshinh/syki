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

console.log('line_gutter_test.js: all assertions passed');
