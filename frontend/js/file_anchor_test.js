// Unit tests for file_anchor.js pure helpers (link parsing, path->file:// URL, misc predicates).
const assert = require('assert');

global.window = global;
global.document = {
  documentElement: { lang: 'ja' },
  getElementById: () => null,
  createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {}, querySelector: () => null }),
  head: { appendChild() {} },
  body: { appendChild() {} },
  addEventListener: () => {}
};
global.backend = {};

const FA = require('./file_anchor.js');

// ---- findLinkAt ---------------------------------------------------------------------------------

(function testPlainFileUrlLink() {
  const text = 'see [report](file:///C:/Users/a/report.pdf) for details';
  const caret = text.indexOf('report.pdf') + 2;
  const link = FA.findLinkAt(text, caret);
  assert.ok(link);
  assert.strictEqual(link.isImage, false);
  assert.strictEqual(link.label, 'report');
  assert.strictEqual(link.target, 'file:///C:/Users/a/report.pdf');
})();

(function testImageRelativeLink() {
  const text = '![photo](./assets/x.png)';
  const link = FA.findLinkAt(text, 5);
  assert.ok(link);
  assert.strictEqual(link.isImage, true);
  assert.strictEqual(link.target, './assets/x.png');
})();

(function testAngleWrappedTargetWithSpaces() {
  const text = 'open [doc](<file:///C:/My Documents/a (1).pdf>) now';
  const caret = text.indexOf('My Documents') + 3;
  const link = FA.findLinkAt(text, caret);
  assert.ok(link, 'angle-wrapped target with spaces and parens must parse');
  assert.strictEqual(link.target, 'file:///C:/My Documents/a (1).pdf');
})();

(function testPercentEncodedParenInTarget() {
  const text = '[f](./assets/a%29b.txt)';
  const link = FA.findLinkAt(text, 5);
  assert.ok(link);
  assert.strictEqual(link.target, './assets/a%29b.txt');
})();

(function testHttpLinksAreRemoteAndMailtoIsIgnored() {
  const web = FA.findLinkAt('[site](https://example.com)', 3);
  assert.ok(web, 'a web link is now openable from the editor');
  assert.strictEqual(web.remote, true);
  assert.strictEqual(web.target, 'https://example.com');
  const local = FA.findLinkAt('[doc](./a.pdf)', 3);
  assert.strictEqual(local.remote, false);
  assert.strictEqual(FA.findLinkAt('[me](mailto:a@example.com)', 3), null, 'nothing to open for mailto:');
  assert.strictEqual(FA.findLinkAt('[x](javascript:alert(1))', 3), null, 'other schemes are not links');
})();

(function testBareUrlUnderCaret() {
  const text = 'see https://example.com/a?b=1#c, then more';
  const caret = text.indexOf('example') + 2;
  const link = FA.findLinkAt(text, caret);
  assert.ok(link);
  assert.strictEqual(link.remote, true);
  assert.strictEqual(link.target, 'https://example.com/a?b=1#c', 'trailing comma is not part of the address');
  assert.strictEqual(text.slice(link.start, link.end), link.target);
  assert.strictEqual(FA.findLinkAt(text, 1), null, 'caret in the plain words before it');
})();

(function testCaretInsideMarkdownLinkTargetIsTheMarkdownLink() {
  const text = '[label](https://example.com/x)';
  const link = FA.findLinkAt(text, text.indexOf('example'));
  assert.ok(link);
  assert.strictEqual(link.label, 'label', 'the address inside a Markdown link is not a second, bare link');
  assert.strictEqual(link.start, 0);
  assert.strictEqual(link.end, text.length);
})();

(function testTwoLinksOnOneLinePicksCorrectOne() {
  const text = '[a](./assets/a.png) and [b](./assets/b.png)';
  const bStart = text.lastIndexOf('[b]');
  const link = FA.findLinkAt(text, bStart + 1);
  assert.strictEqual(link.label, 'b');
  assert.strictEqual(link.target, './assets/b.png');

  const linkA = FA.findLinkAt(text, 1);
  assert.strictEqual(linkA.label, 'a');
})();

(function testCaretOutsideAnyLink() {
  const text = '[a](./assets/a.png) plain text after';
  const caret = text.indexOf('plain');
  assert.strictEqual(FA.findLinkAt(text, caret), null);
})();

(function testCaretOnBracketEdges() {
  const text = '[a](./assets/a.png)';
  assert.ok(FA.findLinkAt(text, 0), 'caret at the very start of the link');
  assert.ok(FA.findLinkAt(text, text.length), 'caret at the very end of the link');
})();

(function testNoLinkAtAll() {
  assert.strictEqual(FA.findLinkAt('just some text', 5), null);
  assert.strictEqual(FA.findLinkAt('', 0), null);
})();

// ---- collectImageLinks ----------------------------------------------------------------------

(function testCollectImageLinksSkipsNonImagesAndRemote() {
  const text = '[doc](./a.pdf)\n![pic](./b.png)\n![remote](https://x.example/c.png)';
  const links = FA.collectImageLinks(text);
  assert.strictEqual(links.length, 1);
  assert.strictEqual(links[0].target, './b.png');
})();

(function testCollectImageLinksSkipsNetworkPaths() {
  // B23: the hover scan must not even list //host/share and \\host\share targets (Windows opens them over SMB).
  const bs = String.fromCharCode(92);
  const text = [
    '![a](//evil.example/share/a.png)',
    '![b](<' + bs + bs + 'evil.example' + bs + 'share' + bs + 'b.png>)',
    '![c](' + bs + '/evil.example/c.png)',
    '![ok](./d.png)',
    '![ok2](/abs/e.png)',
    '![ok3](C:/f.png)'
  ].join('\n');
  const targets = FA.collectImageLinks(text).map((l) => l.target);
  assert.deepStrictEqual(targets, ['./d.png', '/abs/e.png', 'C:/f.png']);
})();

// ---- pathToFileUrl --------------------------------------------------------------------------

(function testWindowsPathWithSpace() {
  assert.strictEqual(FA.pathToFileUrl('C:\\Users\\a b\\file.txt'), 'file:///C:/Users/a%20b/file.txt');
})();

(function testWindowsPathWithHashAndPercent() {
  const url = FA.pathToFileUrl('C:\\notes\\a#1%.txt');
  assert.strictEqual(url, 'file:///C:/notes/a%231%25.txt');
})();

(function testPosixPathWithJapanese() {
  const url = FA.pathToFileUrl('/home/user/日本語 file.txt');
  assert.strictEqual(url, 'file:///home/user/' + encodeURIComponent('日本語 file.txt'));
})();

(function testEmptyOrInvalidPath() {
  assert.strictEqual(FA.pathToFileUrl(''), '');
  assert.strictEqual(FA.pathToFileUrl(undefined), '');
})();

// ---- resolveLocalImageSrc ---------------------------------------------------------------------

(function testResolveFileUrlToApiImage() {
  const src = FA.resolveLocalImageSrc('file:///C:/notes/x.png', '');
  assert.strictEqual(src, '/api/image?path=' + encodeURIComponent('C:/notes/x.png'));
})();

(function testResolveRelativeJoinsNoteDir() {
  const src = FA.resolveLocalImageSrc('./assets/x.png', 'C:\\notes');
  assert.strictEqual(src, '/api/image?path=' + encodeURIComponent('C:\\notes/./assets/x.png'));
})();

(function testResolveRefusesNetworkPaths() {
  // B23: nothing that names another machine is turned into an /api/image request, whatever the spelling.
  const bs = String.fromCharCode(92);
  for (const target of [
    '//evil.example/share/pic.png',
    bs + bs + 'evil.example' + bs + 'share' + bs + 'pic.png',
    '/' + bs + 'evil.example/share/pic.png',
    bs + '/evil.example/share/pic.png',
    bs + '??' + bs + 'UNC' + bs + 'evil.example' + bs + 'share' + bs + 'pic.png',
    bs + bs + '?' + bs + 'UNC' + bs + 'evil.example' + bs + 'share' + bs + 'pic.png',
    bs + bs + '.' + bs + 'pipe' + bs + 'pic.png',
    '../secret.png',
    'assets' + bs + '..' + bs + '..' + bs + 'secret.png',
    '/api/image?path=x.png',
    '%2F%2Fevil.example/share/pic.png',
    '%5C%5Cevil.example%5Cshare%5Cpic.png',
    'file://///evil.example/share/pic.png'
  ]) {
    assert.strictEqual(FA.resolveLocalImageSrc(target, ''), '', 'refused: ' + target);
    assert.strictEqual(FA.resolveLocalImageSrc(target, 'C:' + bs + 'notes'), '', 'refused with a note folder: ' + target);
  }
  // Local files still resolve, including a double slash that is not at the start.
  assert.strictEqual(FA.resolveLocalImageSrc('/abs/a.png', ''), '/api/image?path=' + encodeURIComponent('/abs/a.png'));
  assert.strictEqual(FA.resolveLocalImageSrc('a//b.png', 'C:' + bs + 'n'), '/api/image?path=' + encodeURIComponent('C:' + bs + 'n/a//b.png'));
})();

// ---- escapeLabel / isImageName / hasFiles ------------------------------------------------------

(function testEscapeLabel() {
  assert.strictEqual(FA.escapeLabel('a[1]b'), 'a\\[1\\]b');
  assert.strictEqual(FA.escapeLabel(''), '');
})();

(function testIsImageName() {
  assert.strictEqual(FA.isImageName('x.png'), true);
  assert.strictEqual(FA.isImageName('x.PDF'), false);
  assert.strictEqual(FA.isImageName('x', 'image/jpeg'), true);
})();

(function testHasFiles() {
  assert.strictEqual(FA.hasFiles({ types: ['Files', 'text/plain'] }), true);
  assert.strictEqual(FA.hasFiles({ types: ['text/plain'] }), false);
  assert.strictEqual(FA.hasFiles({ files: [{}] }), true);
  assert.strictEqual(FA.hasFiles({ files: [] }), false);
  assert.strictEqual(FA.hasFiles(null), false);
})();

(function testEncodeLinkTargetRoundTrips() {
  const encoded = FA.encodeLinkTarget('./assets/my photo (1).png');
  assert.strictEqual(encoded, './assets/my%20photo%20%281%29.png');
  const text = 'see ![pic](' + encoded + ') end';
  const hit = FA.findLinkAt(text, 8);
  assert.ok(hit && hit.isImage, 'an encoded target must be found as a link');
  assert.strictEqual(hit.target, encoded);
  assert.strictEqual(FA.encodeLinkTarget('./assets/日本語.png'), './assets/日本語.png');
  assert.strictEqual(FA.encodeLinkTarget(''), '');
})();

// ---- scanLinks / segmentText (the link marks) --------------------------------------------------

(function testScanLinksFindsEveryKindInOrder() {
  const text = 'a [doc](./a.pdf) b ![pic](./b.png) c https://x.example/p d [w](https://w.example) e';
  const links = FA.scanLinks(text);
  assert.deepStrictEqual(links.map((l) => [l.target, l.isImage, l.remote]), [
    ['./a.pdf', false, false],
    ['./b.png', true, false],
    ['https://w.example', false, true],
    ['https://x.example/p', false, true]
  ].sort((a, b) => text.indexOf(a[0]) - text.indexOf(b[0])));
  for (let i = 1; i < links.length; i++) assert.ok(links[i].start >= links[i - 1].end, 'ordered, not overlapping');
  links.forEach((l) => assert.ok(text.slice(l.start, l.end).length > 0));
})();

(function testScanLinksSkipsWhatCannotBeOpened() {
  const links = FA.scanLinks('[m](mailto:a@b.c) [j](javascript:x) [e]() https:// plain');
  assert.strictEqual(links.length, 0);
})();

(function testBareUrlStopsAtJapaneseAndBrackets() {
  const a = FA.scanLinks('詳しくは https://example.com/pathです。');
  assert.strictEqual(a.length, 1);
  assert.strictEqual(a[0].target, 'https://example.com/path');
  const b = FA.scanLinks('<https://example.com/x> and (https://example.com/y)');
  assert.deepStrictEqual(b.map((l) => l.target), ['https://example.com/x', 'https://example.com/y']);
})();

(function testScanLinksHonoursTheLimit() {
  const text = Array.from({ length: 50 }, (_, i) => '[l' + i + '](./f' + i + '.md)').join(' ');
  assert.strictEqual(FA.scanLinks(text, 10).length, 10);
  assert.strictEqual(FA.scanLinks(text).length, 50);
  assert.deepStrictEqual(FA.scanLinks('', 5), []);
  assert.deepStrictEqual(FA.scanLinks('no links here'), []);
})();

(function testSegmentTextRebuildsTheNote() {
  const text = 'x [a](./a.md) y\nhttps://e.example z';
  const links = FA.scanLinks(text);
  const parts = FA.segmentText(text, links);
  assert.strictEqual(parts.map((p) => p.text).join(''), text, 'the pieces put back together are the note');
  assert.ok(parts.every((p) => p.text.length > 0), 'no empty pieces');
  const linkParts = parts.filter((p) => p.link >= 0);
  assert.deepStrictEqual(linkParts.map((p) => p.text), ['[a](./a.md)', 'https://e.example']);
  assert.deepStrictEqual(linkParts.map((p) => p.link), [0, 1]);
  assert.deepStrictEqual(FA.segmentText('plain', []), [{ text: 'plain', link: -1 }]);
  assert.deepStrictEqual(FA.segmentText('', []), []);
})();

// ---- viewport line windowing & virtualization helpers -------------------------------------------

(function testCountLinesAndSliceLines() {
  assert.strictEqual(FA.countLines(''), 0);
  assert.strictEqual(FA.countLines('one'), 1);
  assert.strictEqual(FA.countLines('a\nb\nc'), 3);
  assert.strictEqual(FA.countLines('a\nb\n'), 3);

  const text = 'line0\nline1\nline2\nline3\nline4';
  assert.deepStrictEqual(FA.sliceLines(text, 0, 1), { text: 'line0\nline1', startOffset: 0, endOffset: 11 });
  assert.deepStrictEqual(FA.sliceLines(text, 2, 3), { text: 'line2\nline3', startOffset: 12, endOffset: 23 });
  assert.deepStrictEqual(FA.sliceLines(text, 4, 10), { text: 'line4', startOffset: 24, endOffset: 29 });
  assert.deepStrictEqual(FA.sliceLines(text, 1, 1), { text: 'line1', startOffset: 6, endOffset: 11 });
  assert.deepStrictEqual(FA.sliceLines('a\nb\n', 2, 2), { text: '', startOffset: 4, endOffset: 4 });
  assert.deepStrictEqual(FA.sliceLines('', 0, 5), { text: '', startOffset: 0, endOffset: 0 });
})();

(function testComputeRowPitch() {
  // Overflowing editor: (33640 - 20 - 20) / 1500 = 22.4
  const pitch = FA.computeRowPitch(33640, 600, 20, 20, 1500, 22.4);
  assert.ok(Math.abs(pitch - 22.4) < 1e-6);
  // Slight subpixel Chromium rounding (22.0 instead of 22.4) is accepted
  const rounded = FA.computeRowPitch(33040, 600, 20, 20, 1500, 22.4);
  assert.ok(Math.abs(rounded - 22.0) < 1e-6);
  // Non-overflowing editor falls back to lineHeight
  assert.strictEqual(FA.computeRowPitch(600, 600, 20, 20, 10, 22.4), 22.4);
  // Implausible pitch (>25% off) falls back to lineHeight
  assert.strictEqual(FA.computeRowPitch(100000, 600, 20, 20, 1000, 22.4), 22.4);
})();

(function testComputeVisibleLineWindowUnwrapped() {
  // 1500 unwrapped lines, rowPitch = 20px, viewport 400px (20 lines), scrolled to 2000px (line 100)
  const mid = FA.computeVisibleLineWindow({
    lineCount: 1500,
    scrollTop: 2000,
    clientHeight: 400,
    scrollHeight: 30000,
    lineHeight: 20,
    padTop: 0,
    padBottom: 0,
    rows: null,
    overscan: 15
  });
  assert.strictEqual(mid.visFirstLine, 100);
  assert.strictEqual(mid.visLastLine, 120);
  assert.strictEqual(mid.firstLine, 85);
  assert.strictEqual(mid.lastLine, 135);
  assert.strictEqual(mid.rowsBeforeFirst, 85);
  assert.strictEqual(mid.offsetY, 1700);

  // Overscan clamping at top
  const top = FA.computeVisibleLineWindow({
    lineCount: 1500,
    scrollTop: 60,
    clientHeight: 200,
    scrollHeight: 30000,
    lineHeight: 20,
    overscan: 15
  });
  assert.strictEqual(top.firstLine, 0);
  assert.strictEqual(top.offsetY, 0);
  assert.strictEqual(top.lastLine, 28);

  // Overscan clamping at bottom
  const bottom = FA.computeVisibleLineWindow({
    lineCount: 100,
    scrollTop: 1800,
    clientHeight: 200,
    scrollHeight: 2000,
    lineHeight: 20,
    overscan: 15
  });
  assert.strictEqual(bottom.lastLine, 99);
  assert.strictEqual(bottom.firstLine, 75);
  assert.strictEqual(bottom.offsetY, 1500);
})();

(function testComputeVisibleLineWindowWrappedRows() {
  // 10 logical lines with wrapped row counts: total = 25 rows
  // cumulative starts: [0, 1, 4, 5, 10, 11, 13, 14, 18, 22], total 25
  const rows = new Uint32Array([1, 3, 1, 5, 1, 2, 1, 4, 4, 3]);
  // scrollTop = 100px, clientHeight = 80px, rowPitch = 20px => vis rows [5..9]
  // row 5..9 falls inside line 3 (rows 5..9)
  const win = FA.computeVisibleLineWindow({
    lineCount: rows.length,
    scrollTop: 100,
    clientHeight: 80,
    scrollHeight: 500,
    lineHeight: 20,
    rows: rows,
    overscan: 2
  });
  assert.strictEqual(win.totalRows, 25);
  assert.strictEqual(win.visFirstLine, 3);
  assert.strictEqual(win.visLastLine, 3);
  assert.strictEqual(win.firstLine, 1);
  assert.strictEqual(win.lastLine, 5);
  assert.strictEqual(win.rowsBeforeFirst, 1); // only line 0 (1 row) before line 1
  assert.strictEqual(win.offsetY, 20);

  // Scroll to bottom rows [20..24] => line 8 (18..21) and line 9 (22..24)
  const winBot = FA.computeVisibleLineWindow({
    lineCount: rows.length,
    scrollTop: 400,
    clientHeight: 100,
    scrollHeight: 500,
    lineHeight: 20,
    rows: rows,
    overscan: 1
  });
  assert.strictEqual(winBot.visFirstLine, 8);
  assert.strictEqual(winBot.visLastLine, 9);
  assert.strictEqual(winBot.firstLine, 7);
  assert.strictEqual(winBot.lastLine, 9);
  assert.strictEqual(winBot.rowsBeforeFirst, 14); // 1+3+1+5+1+2+1 = 14
  assert.strictEqual(winBot.offsetY, 280);
})();

(function testHasPotentialWrapAndWindowCovering() {
  assert.strictEqual(FA.hasPotentialWrap('short line\nanother', 400, 14, 4), false);
  assert.strictEqual(FA.hasPotentialWrap('x'.repeat(50), 400, 14, 4), true); // 50 > floor(400/14)=28
  assert.strictEqual(FA.hasPotentialWrap('\t\t\t\t\t\t\t\t', 400, 14, 4), true); // 8*4=32 > 28
  assert.strictEqual(FA.isWindowCovering({ firstLine: 10, lastLine: 60 }, 15, 50), true);
  assert.strictEqual(FA.isWindowCovering({ firstLine: 10, lastLine: 60 }, 9, 50), false);
  assert.strictEqual(FA.isWindowCovering({ firstLine: 10, lastLine: 60 }, 15, 61), false);
  assert.strictEqual(FA.isWindowCovering({ firstLine: -1, lastLine: -1 }, 0, 10), false);
})();

(function testScheduleMarksDeduplicationAndForceRefresh() {
  const prevSetTimeout = global.setTimeout;
  const prevClearTimeout = global.clearTimeout;
  const prevGetById = global.document.getElementById;
  let nextId = 1;
  const scheduled = new Map();
  let setCalls = 0;
  let clearCalls = 0;

  global.setTimeout = (fn, ms) => {
    const id = nextId++;
    setCalls++;
    scheduled.set(id, { fn, ms });
    return id;
  };
  global.clearTimeout = (id) => {
    clearCalls++;
    scheduled.delete(id);
  };

  try {
    const editor = { value: 'hello [a](./a.md)' };
    global.document.getElementById = (id) => (id === 'editor' ? editor : null);

    // First schedule creates a timer
    FA.scheduleMarks(editor, false);
    assert.strictEqual(setCalls, 1);
    assert.strictEqual(clearCalls, 0);

    // Duplicate call with identical editor.value skips timer reset
    FA.scheduleMarks(editor, false);
    assert.strictEqual(setCalls, 1, 'duplicate scheduleMarks for same text must not reset timer');
    assert.strictEqual(clearCalls, 0);

    // Changed editor.value resets timer
    editor.value = 'hello [a](./a.md) edited';
    FA.scheduleMarks(editor, false);
    assert.strictEqual(setCalls, 2, 'changed text must reset timer');
    assert.strictEqual(clearCalls, 1);

    // refreshMarks forces a reset even when text is unchanged
    FA.refreshMarks();
    assert.strictEqual(setCalls, 3, 'refreshMarks must force reschedule even for same text');
    assert.strictEqual(clearCalls, 2);

    // Drain timer cleanly
    for (const entry of scheduled.values()) entry.fn();
  } finally {
    global.setTimeout = prevSetTimeout;
    global.clearTimeout = prevClearTimeout;
    global.document.getElementById = prevGetById;
  }
})();

function makeAnchorNode(tag, upperCase = false) {
  return {
    tagName: upperCase ? String(tag || '').toUpperCase() : tag,
    className: '',
    style: {},
    children: [],
    attributes: {},
    offsetTop: 0,
    offsetHeight: 20,
    setAttribute(k, v) { this.attributes[k] = v; },
    appendChild(child) {
      if (child && child.isFragment) {
        for (const c of child.children) this.children.push(c);
      } else {
        this.children.push(child);
      }
      return child;
    },
    insertBefore(node) { this.children.unshift(node); return node; },
    querySelector(sel) {
      if (sel === 'img') return this.children.find((c) => c.tagName === 'IMG') || null;
      if (sel === '.fanchor-hint') return this.children.find((c) => c.className === 'fanchor-hint') || null;
      return null;
    },
    getClientRects() { return this._rects || []; },
    get textContent() { return this._text || ''; },
    set textContent(v) { this._text = v; if (v === '') this.children = []; },
  };
}

(function testVirtualizedUpdateMarksAndHitTestOffsetY() {
  const prevCreateEl = global.document.createElement;
  const prevCreateFrag = global.document.createDocumentFragment;
  const prevCreateText = global.document.createTextNode;
  const prevGetCS = global.getComputedStyle;
  const prevLineGutter = global.LineGutter;

  const makeNode = (tag) => makeAnchorNode(tag, false);

  global.document.createElement = (tag) => makeNode(tag);
  global.document.createDocumentFragment = () => ({
    isFragment: true,
    children: [],
    appendChild(c) { this.children.push(c); return c; }
  });
  global.document.createTextNode = (text) => ({ nodeType: 3, textContent: text });
  global.getComputedStyle = () => ({
    fontFamily: 'monospace',
    fontSize: '14px',
    fontWeight: '400',
    lineHeight: '20px',
    letterSpacing: '0px',
    padding: '0px',
    paddingTop: '0px',
    paddingBottom: '0px',
    paddingLeft: '0px',
    paddingRight: '0px',
    tabSize: '4',
    whiteSpace: 'pre-wrap',
    wordBreak: 'normal',
    overflowWrap: 'break-word'
  });
  global.LineGutter = { rowsFor: () => null };

  try {
    const lines = Array.from({ length: 1500 }, (_, i) => `Line ${i}: [doc${i}](./d${i}.md)`);
    const parent = makeNode('div');
    const editor = {
      value: lines.join('\n'),
      parentElement: parent,
      scrollTop: 10000, // line 500
      scrollLeft: 0,
      clientHeight: 400, // 20 lines visible: 500..520
      scrollHeight: 30000, // 1500 * 20px
      offsetWidth: 800,
      clientWidth: 784
    };
    parent.appendChild(editor);

    FA.updateMarks(editor, false);
    const layerEl = parent.children[0];
    const inner = layerEl.children[0];
    const spanNodes = inner.children.filter((c) => c.tagName === 'span');
    // Visible 21 lines + 15 overscan each side = 51 lines (far below 1500)
    assert.strictEqual(spanNodes.length, 51, 'only viewport + overscan links should be rendered');
    // firstLine = 485 => offsetY = 9700, scrollTop = 10000 => translate(0px, -300px)
    assert.strictEqual(inner.style.transform, 'translate(0px, -300px)');

    // Position the span for line 500 (15 lines into slice => local offsetTop = 300px, docY = 10000px)
    const line500Span = spanNodes[15];
    line500Span.offsetTop = 300;
    line500Span.offsetHeight = 20;
    line500Span._rects = [{ left: 50, right: 200, top: 10, bottom: 30 }];
    const hit = FA.hitTest(editor, 100, 20);
    assert.ok(hit, 'hitTest must account for layer.offsetY when filtering spans');
    assert.strictEqual(hit.link.target, './d500.md');
  } finally {
    global.document.createElement = prevCreateEl;
    global.document.createDocumentFragment = prevCreateFrag;
    global.document.createTextNode = prevCreateText;
    global.getComputedStyle = prevGetCS;
    global.LineGutter = prevLineGutter;
  }
})();

// ---- openOrReveal / handleEditorClick security validation --------------------------------------

(async function testHandleEditorClickBlocksUnsafeTargets() {
  const openPathCalls = [];
  const revealPathCalls = [];
  const toasts = [];
  const prevBackend = global.backend;
  const prevBridge = global.SykiBridge;

  global.backend = {
    openPath: async (p, dir) => { openPathCalls.push({ p, dir }); },
    revealPath: async (p, dir) => { revealPathCalls.push({ p, dir }); }
  };
  global.SykiBridge = {
    getNoteDir: async () => 'C:\\Users\\alice\\notes',
    showMessage: (msg) => { toasts.push(msg); }
  };

  try {
    const blockedOpenCases = [
      'See [Check](./marker.cmd) for notes',
      'See [Check](C:\\Windows\\System32\\notepad.exe) for notes',
      'See [Report](<\\\\127.0.0.1\\share\\marker.txt>) for notes',
      'See [Report](file://///127.0.0.1/share/marker.txt) for notes',
      'See [Report](file:////127.0.0.1/share/marker.txt) for notes',
      'See [Report](file://127.0.0.1/share/marker.txt) for notes',
      'See [Report](//127.0.0.1/share/marker.txt) for notes',
      'See [Report](\\/127.0.0.1/share/marker.txt) for notes',
      'See [Report](%5C%5C127.0.0.1%5Cshare%5Cmarker.txt) for notes',
      'See [Device](<\\\\?\\C:\\Windows\\win.ini>) for notes',
      'See [Pipe](<\\\\.\\pipe\\test>) for notes',
      'See [Dot](C:\\notes\\run.exe.) for notes',
      'See [Spaces](<C:\\notes\\run.BAT. >) for notes',
      'See [Shortcut](./launch.lnk) for notes',
      'See [Script](./payload.ps1) for notes',
      'See [ADS](C:\\notes\\note.txt:stream) for notes',
      'See [CHM](./inert-marker.chm) for notes',
      'See [MSIX](./inert-marker.msix) for notes',
      'See [DiagCab](./inert-marker.diagcab) for notes',
      'See [SettingContent](./inert-marker.settingcontent-ms) for notes',
      'See [SearchMs](./inert-marker.search-ms) for notes',
      'See [LibraryMs](./inert-marker.library-ms) for notes',
      'See [SCT](./inert-marker.sct) for notes',
      'See [Run](./inert-marker.command) for notes',
      'See [Calc](/System/Applications/Calculator.app) for notes',
      'See [CalcSlash](/System/Applications/Calculator.app/) for notes',
      'See [Sh](./inert-marker.sh) for notes',
      'See [Scpt](./inert-marker.scpt) for notes',
      'See [Pkg](./inert-marker.pkg) for notes',
      'See [Dmg](./inert-marker.dmg) for notes',
      'See [Workflow](./auto.workflow) for notes',
      'See [Action](./step.action) for notes',
      'See [Terminal](./profile.terminal) for notes',
      'See [Flag](-a) for notes',
      'See [Flag2](--args) for notes'
    ];

    for (const dangerousPath of [
      './inert-marker.chm',
      './inert-marker.msix',
      './inert-marker.appx',
      './inert-marker.appxbundle',
      './inert-marker.msixbundle',
      './inert-marker.diagcab',
      './inert-marker.settingcontent-ms',
      './inert-marker.search-ms',
      './inert-marker.library-ms',
      './inert-marker.searchconnector-ms',
      './inert-marker.sct',
      './inert-marker.wsc',
      './inert-marker.ws',
      './inert-marker.xbap',
      './inert-marker.jnlp',
      './inert-marker.ps2',
      './inert-marker.psc1',
      './inert-marker.psc2',
      './inert-marker.gadget',
      './inert-marker.iso',
      './inert-marker.img',
      './inert-marker.vhd',
      './inert-marker.vhdx',
      './inert-marker.py',
      './inert-marker.pyw',
      'C:\\notes\\INERT.DIAGCAB.',
      'C:\\notes\\help.CHM..  ',
      '/System/Applications/Calculator.app',
      '/System/Applications/Calculator.app/',
      './automator.workflow',
      './automator.workflow/',
      './custom.action',
      './script.scptd',
      './installer.mpkg',
      './plugin.bundle',
      './prefs.prefpane',
      './preview.qlgenerator',
      './spot.mdimporter',
      './ext.osax',
      './inert-marker.command',
      './inert-marker.sh',
      './inert-marker.zsh',
      './inert-marker.bash',
      './inert-marker.csh',
      './inert-marker.ksh',
      './inert-marker.scpt',
      './inert-marker.applescript',
      './inert-marker.pkg',
      './inert-marker.dmg',
      './profile.terminal',
      './link.inetloc',
      './bookmark.webloc',
      './alias.fileloc',
      './runner.tool',
      './libevil.dylib'
    ]) {
      assert.strictEqual(
        FA.isBlockedExecutablePath(dangerousPath),
        true,
        'isBlockedExecutablePath must block: ' + dangerousPath
      );
    }
    for (const safePath of [
      './readme.md',
      './notes.txt',
      './spec.pdf',
      './photo.png',
      './proposal.docx',
      './data.csv',
      'notes/archive.msix/'
    ]) {
      assert.strictEqual(
        FA.isBlockedExecutablePath(safePath),
        false,
        'isBlockedExecutablePath must allow: ' + safePath
      );
    }

    for (const md of blockedOpenCases) {
      const caret = md.indexOf('[') + 2;
      const handled = global.FileAnchor.handleEditorClick({ value: md, selectionStart: caret }, { ctrlKey: true });
      assert.strictEqual(handled, true, 'click on link should be handled: ' + md);
    }
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(openPathCalls.length, 0, 'openPath must not be called for executable, UNC, device, or ADS targets');
    assert.strictEqual(toasts.length, blockedOpenCases.length, 'each blocked open should show an error toast');

    // Alt+Click reveal must also block UNC/device/ADS paths to prevent SMB NTLM leaks
    const blockedRevealCases = [
      'See [Report](<\\\\127.0.0.1\\share\\marker.txt>) for notes',
      'See [Report](file://///127.0.0.1/share/marker.txt) for notes',
      'See [Report](file://127.0.0.1/share/marker.txt) for notes',
      'See [Device](<\\\\?\\C:\\Windows\\win.ini>) for notes',
      'See [ADS](C:\\notes\\note.txt:stream) for notes'
    ];
    for (const md of blockedRevealCases) {
      const caret = md.indexOf('[') + 2;
      global.FileAnchor.handleEditorClick({ value: md, selectionStart: caret }, { altKey: true });
    }
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(revealPathCalls.length, 0, 'revealPath must not be called for UNC, device, or ADS targets');

    // Alt+Click reveal on a regular local file (even a script) is allowed
    const revealOk = 'See [Script](./marker.cmd) for notes';
    global.FileAnchor.handleEditorClick({ value: revealOk, selectionStart: revealOk.indexOf('[') + 2 }, { altKey: true });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(revealPathCalls.length, 1);
    assert.strictEqual(revealPathCalls[0].p, './marker.cmd');

    // Ctrl+Click on safe local documents and folders continues to work
    const allowedOpenCases = [
      ['See [Doc](./readme.md) for notes', './readme.md'],
      ['See [PDF](file:///C:/Users/alice/report.pdf) for notes', 'C:/Users/alice/report.pdf'],
      ['See [Pic](./assets/photo.png) for notes', './assets/photo.png'],
      ['See [Folder](C:\\Users\\alice\\Documents) for notes', 'C:\\Users\\alice\\Documents']
    ];
    for (const [md] of allowedOpenCases) {
      const caret = md.indexOf('[') + 2;
      global.FileAnchor.handleEditorClick({ value: md, selectionStart: caret }, { ctrlKey: true });
    }
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(
      openPathCalls.map((c) => c.p),
      allowedOpenCases.map(([, expected]) => expected)
    );

    // ---- handleDrop / insertOneFile backend rejection handling ----------------------------------
    const prevFileReader = global.FileReader;
    const dropToasts = [];
    const insertedChunks = [];
    const notifyCalls = [];
    global.FileReader = class MockFileReader {
      readAsDataURL(file) {
        this.result = 'data:application/octet-stream;base64,' + Buffer.from(file.content || 'abc').toString('base64');
        if (typeof this.onload === 'function') this.onload();
      }
    };
    global.backend = {
      importAssetFile: async (_dir, name) => {
        if (/\.(exe|bat|ps1|svg|html)$/i.test(name)) {
          throw new Error('disallowed asset extension: ' + name.split('.').pop().toLowerCase());
        }
        return { relPath: './assets/' + name, fileUrl: 'file:///C:/notes/assets/' + name };
      }
    };
    global.SykiBridge = {
      getNoteDir: async () => 'C:\\Users\\alice\\notes',
      showMessage: (msg) => { dropToasts.push(msg); },
      insertTextWithUndo: (text) => { insertedChunks.push(text); },
      notifyEdited: () => { notifyCalls.push(true); }
    };

    try {
      const editor = { value: '', parentElement: null };
      const rejectedDrop = await global.FileAnchor.handleDrop({
        preventDefault() {},
        dataTransfer: { types: ['Files'], files: [{ name: 'payload.exe', size: 12, content: 'MZ' }] }
      }, editor);
      assert.strictEqual(rejectedDrop, true);
      assert.strictEqual(insertedChunks.length, 0, 'rejected import must not insert any markdown link');
      assert.strictEqual(notifyCalls.length, 0, 'rejected import must not mark editor edited');
      assert.strictEqual(dropToasts.length, 1, 'rejected import must show an error toast');
      assert.ok(
        dropToasts[0].includes('payload.exe') && dropToasts[0].includes('disallowed asset extension: exe'),
        'toast should surface filename and backend rejection reason, got: ' + dropToasts[0]
      );

      const mixedDrop = await global.FileAnchor.handleDrop({
        preventDefault() {},
        dataTransfer: {
          types: ['Files'],
          files: [
            { name: 'script.ps1', size: 10, content: 'echo 1' },
            { name: 'report.pdf', size: 20, content: '%PDF' }
          ]
        }
      }, editor);
      assert.strictEqual(mixedDrop, true);
      assert.strictEqual(dropToasts.length, 2, 'rejected file in mixed drop must show toast');
      assert.ok(dropToasts[1].includes('script.ps1'), 'toast should mention rejected file name');
      assert.deepStrictEqual(insertedChunks, ['[report.pdf](./assets/report.pdf)\n']);
      assert.strictEqual(notifyCalls.length, 1);

      // ---- handleDrop multi-file failure coalescing (one { important: true } summary toast) ----
      const batchToasts = [];
      const batchInserted = [];
      global.SykiBridge = {
        getNoteDir: async () => 'C:\\Users\\alice\\notes',
        showMessage: (msg, duration, opts) => { batchToasts.push({ msg, duration, opts }); },
        insertTextWithUndo: (text) => { batchInserted.push(text); },
        notifyEdited: () => {}
      };

      // Multiple rejected files -> 1 summary toast with { important: true }
      await global.FileAnchor.handleDrop({
        preventDefault() {},
        dataTransfer: {
          types: ['Files'],
          files: [
            { name: 'a.exe', size: 10, content: 'MZ' },
            { name: 'b.ps1', size: 10, content: 'echo' },
            { name: 'ok.pdf', size: 20, content: '%PDF' }
          ]
        }
      }, editor);
      assert.strictEqual(batchToasts.length, 1, 'multiple failed imports must emit a single summary toast');
      assert.strictEqual(batchToasts[0].opts && batchToasts[0].opts.important, true, 'summary toast must be important');
      assert.ok(batchToasts[0].msg.includes('2'), 'summary toast must include failed count: ' + batchToasts[0].msg);
      assert.deepStrictEqual(batchInserted, ['[ok.pdf](./assets/ok.pdf)\n']);

      // Multiple oversized files -> 1 oversized summary toast with { important: true }
      batchToasts.length = 0;
      const over25MB = 26 * 1024 * 1024;
      await global.FileAnchor.handleDrop({
        preventDefault() {},
        dataTransfer: {
          types: ['Files'],
          files: [
            { name: 'big1.png', size: over25MB, content: 'x' },
            { name: 'big2.png', size: over25MB, content: 'x' }
          ]
        }
      }, editor);
      assert.strictEqual(batchToasts.length, 1, 'multiple oversized files must emit one summary toast');
      assert.strictEqual(batchToasts[0].opts && batchToasts[0].opts.important, true);
      assert.ok(batchToasts[0].msg.includes('2') && batchToasts[0].msg.includes('25MB'), 'got: ' + batchToasts[0].msg);

      // Single oversized file -> keeps detailed single-file message
      batchToasts.length = 0;
      await global.FileAnchor.handleDrop({
        preventDefault() {},
        dataTransfer: {
          types: ['Files'],
          files: [{ name: 'huge.zip', size: over25MB, content: 'x' }]
        }
      }, editor);
      assert.strictEqual(batchToasts.length, 1);
      assert.ok(batchToasts[0].msg.includes('huge.zip'), 'single oversized file keeps filename: ' + batchToasts[0].msg);

      // Multiple files when importAssetFile is unavailable -> 1 unavailable toast
      batchToasts.length = 0;
      const savedBackend = global.backend;
      global.backend = {};
      await global.FileAnchor.handleDrop({
        preventDefault() {},
        dataTransfer: {
          types: ['Files'],
          files: [
            { name: 'one.pdf', size: 10, content: 'a' },
            { name: 'two.pdf', size: 10, content: 'b' }
          ]
        }
      }, editor);
      global.backend = savedBackend;
      assert.strictEqual(batchToasts.length, 1, 'unavailable import for multiple files must emit one toast');
      assert.strictEqual(batchToasts[0].opts && batchToasts[0].opts.important, true);

      // Mixed oversized + backend failure -> 1 combined failure summary toast
      batchToasts.length = 0;
      await global.FileAnchor.handleDrop({
        preventDefault() {},
        dataTransfer: {
          types: ['Files'],
          files: [
            { name: 'big.png', size: over25MB, content: 'x' },
            { name: 'bad.exe', size: 10, content: 'MZ' }
          ]
        }
      }, editor);
      assert.strictEqual(batchToasts.length, 1, 'mixed failure reasons must emit one summary toast');
      assert.strictEqual(batchToasts[0].opts && batchToasts[0].opts.important, true);
      assert.ok(batchToasts[0].msg.includes('2'), 'mixed summary must include total failed count: ' + batchToasts[0].msg);

      // ---- handleDrop per-editor folder targeting & fallback ------------------------------------
      const importDirs = [];
      const insertedEditors = [];
      const notifiedEditors = [];
      const primaryEditor = { value: '', parentElement: null };
      const secondaryEditor = { value: '', parentElement: null };
      global.backend = {
        importAssetFile: async (dir, name) => {
          importDirs.push(dir);
          return { relPath: './assets/' + name, fileUrl: 'file:///C:/notes/assets/' + name };
        }
      };
      global.SykiBridge = {
        getNoteDir: async () => 'C:\\notes\\primary',
        getNoteDirForEditor: async (ed) => (ed === secondaryEditor ? 'C:\\notes\\secondary' : 'C:\\notes\\primary'),
        showMessage: () => {},
        insertTextWithUndo: (_text, ed) => { insertedEditors.push(ed); },
        notifyEdited: (ed) => { notifiedEditors.push(ed); }
      };

      const splitDropOk = await global.FileAnchor.handleDrop({
        preventDefault() {},
        dataTransfer: { types: ['Files'], files: [{ name: 'chart.png', size: 16, content: 'PNG' }] }
      }, secondaryEditor);
      assert.strictEqual(splitDropOk, true);
      assert.deepStrictEqual(importDirs, ['C:\\notes\\secondary'], 'handleDrop must import into target editor folder');
      assert.strictEqual(insertedEditors[0], secondaryEditor, 'handleDrop must insert into target editor');
      assert.strictEqual(notifiedEditors[0], secondaryEditor, 'handleDrop must notify target editor');

      // Legacy bridge without getNoteDirForEditor falls back to getNoteDir()
      global.SykiBridge = {
        getNoteDir: async () => 'C:\\notes\\legacy-active',
        showMessage: () => {},
        insertTextWithUndo: () => {},
        notifyEdited: () => {}
      };
      await global.FileAnchor.handleDrop({
        preventDefault() {},
        dataTransfer: { types: ['Files'], files: [{ name: 'doc.pdf', size: 16, content: 'PDF' }] }
      }, primaryEditor);
      assert.deepStrictEqual(
        importDirs,
        ['C:\\notes\\secondary', 'C:\\notes\\legacy-active'],
        'handleDrop must fall back to bridge.getNoteDir() when getNoteDirForEditor is absent'
      );
    } finally {
      global.FileReader = prevFileReader;
    }

    // ---- checkHover & checkHoverLegacy per-editor folder targeting & fallback -------------------
    {
      const prevCreateEl = global.document.createElement;
      const prevCreateFrag = global.document.createDocumentFragment;
      const prevCreateText = global.document.createTextNode;
      const prevBodyAppend = global.document.body.appendChild;
      const prevGetCS = global.getComputedStyle;
      const prevGetCharCoords = global.getCharPixelCoords;
      const prevLineGutter = global.LineGutter;

      const makeHoverNode = (tag) => makeAnchorNode(tag, true);

      let capturedTooltip = null;
      global.document.createElement = (tag) => makeHoverNode(tag);
      global.document.createDocumentFragment = () => ({
        isFragment: true,
        children: [],
        appendChild(c) { this.children.push(c); return c; }
      });
      global.document.createTextNode = (text) => ({ nodeType: 3, textContent: text });
      global.document.body.appendChild = (el) => {
        if (el && el.className === 'fanchor-tooltip') capturedTooltip = el;
        return el;
      };
      global.getComputedStyle = () => ({
        fontFamily: 'monospace',
        fontSize: '14px',
        fontWeight: '400',
        lineHeight: '20px',
        letterSpacing: '0px',
        tabSize: '4',
        paddingTop: '0px',
        paddingRight: '0px',
        paddingBottom: '0px',
        paddingLeft: '0px',
        borderTopWidth: '0px',
        borderRightWidth: '0px',
        borderBottomWidth: '0px',
        borderLeftWidth: '0px',
        whiteSpace: 'pre-wrap',
        wordBreak: 'normal',
        overflowWrap: 'break-word',
        boxSizing: 'border-box',
        position: 'relative'
      });
      global.LineGutter = { rowsFor: () => null };

      try {
        // 1. checkHover (mark-layer path) uses bridge.getNoteDirForEditor(editor)
        const parent = makeHoverNode('div');
        const hoverSecondaryEditor = {
          value: '![pic](./assets/sec.png)',
          scrollTop: 0,
          scrollLeft: 0,
          clientHeight: 200,
          clientWidth: 400,
          offsetWidth: 400,
          scrollHeight: 200,
          parentElement: parent,
          getBoundingClientRect: () => ({ left: 0, top: 0, right: 400, bottom: 200 })
        };
        parent.appendChild(hoverSecondaryEditor);
        FA.updateMarks(hoverSecondaryEditor, false);
        const layerEl = parent.children[0];
        const inner = layerEl && layerEl.children[0];
        const spanNodes = inner ? inner.children.filter((c) => c.tagName === 'SPAN') : [];
        assert.strictEqual(spanNodes.length, 1, 'mark layer must contain the local image span');
        spanNodes[0]._rects = [{ left: 0, top: 0, right: 120, bottom: 20 }];

        global.SykiBridge = {
          getNoteDir: async () => 'C:\\notes\\primary',
          getNoteDirForEditor: async (ed) => (ed === hoverSecondaryEditor ? 'C:\\notes\\secondary' : 'C:\\notes\\primary')
        };
        await FA.checkHover(hoverSecondaryEditor, 10, 10);
        assert.ok(capturedTooltip, 'checkHover must create and show tooltip');
        const imgEl = capturedTooltip.querySelector('img');
        assert.strictEqual(
          imgEl.src,
          FA.resolveLocalImageSrc('./assets/sec.png', 'C:\\notes\\secondary'),
          'checkHover must resolve local image against target editor folder'
        );

        // Fallback when getNoteDirForEditor is absent
        global.SykiBridge = {
          getNoteDir: async () => 'C:\\notes\\fallback-dir'
        };
        await FA.checkHover(hoverSecondaryEditor, 10, 10);
        assert.strictEqual(
          imgEl.src,
          FA.resolveLocalImageSrc('./assets/sec.png', 'C:\\notes\\fallback-dir'),
          'checkHover must fall back to bridge.getNoteDir() when getNoteDirForEditor is absent'
        );

        // 2. checkHoverLegacy (coordinate fallback path) uses bridge.getNoteDirForEditor(editor)
        const legacySecondaryEditor = {
          value: '![legacy](./assets/old.png)',
          scrollTop: 0,
          scrollLeft: 0,
          clientHeight: 200,
          getBoundingClientRect: () => ({ left: 0, top: 0, right: 400, bottom: 200 })
        };
        global.getCharPixelCoords = () => ({ left: 0, top: 0 });
        global.SykiBridge = {
          getNoteDir: async () => 'C:\\notes\\primary',
          getNoteDirForEditor: async (ed) => (ed === legacySecondaryEditor ? 'C:\\notes\\secondary-legacy' : 'C:\\notes\\primary')
        };
        await FA.checkHoverLegacy(legacySecondaryEditor, 10, 10);
        assert.strictEqual(
          imgEl.src,
          FA.resolveLocalImageSrc('./assets/old.png', 'C:\\notes\\secondary-legacy'),
          'checkHoverLegacy must resolve local image against target editor folder'
        );

        // Fallback when getNoteDirForEditor is absent
        global.SykiBridge = {
          getNoteDir: async () => 'C:\\notes\\legacy-fallback'
        };
        await FA.checkHoverLegacy(legacySecondaryEditor, 10, 10);
        assert.strictEqual(
          imgEl.src,
          FA.resolveLocalImageSrc('./assets/old.png', 'C:\\notes\\legacy-fallback'),
          'checkHoverLegacy must fall back to bridge.getNoteDir() when getNoteDirForEditor is absent'
        );
      } finally {
        global.document.createElement = prevCreateEl;
        global.document.createDocumentFragment = prevCreateFrag;
        global.document.createTextNode = prevCreateText;
        global.document.body.appendChild = prevBodyAppend;
        global.getComputedStyle = prevGetCS;
        if (prevGetCharCoords === undefined) delete global.getCharPixelCoords;
        else global.getCharPixelCoords = prevGetCharCoords;
        if (prevLineGutter === undefined) delete global.LineGutter;
        else global.LineGutter = prevLineGutter;
      }
    }

    assert.strictEqual(typeof global.FileAnchor.isUnsafeLocalPath, 'function', 'global.FileAnchor.isUnsafeLocalPath must be exposed');
    assert.strictEqual(global.FileAnchor.isUnsafeLocalPath('//127.0.0.1/share/doc.md'), true);
    assert.strictEqual(global.FileAnchor.isUnsafeLocalPath('C:\\notes\\doc.md'), false);

    // ---- modKey platform detection & SykiPlatform delegation ----
    const prevSykiPlatform = global.SykiPlatform;
    const prevNavDesc = Object.getOwnPropertyDescriptor(global, 'navigator');
    function setMockNavigator(val) {
      Object.defineProperty(global, 'navigator', {
        value: val,
        configurable: true,
        writable: true
      });
    }
    try {
      // Delegates to global.SykiPlatform.modLabel when available
      setMockNavigator({ userAgentData: { platform: 'Windows' }, userAgent: 'Windows NT 10.0' });
      global.SykiPlatform = { modLabel: 'Cmd' };
      assert.strictEqual(FA.modKey(), 'Cmd', 'modKey should delegate to SykiPlatform.modLabel (Cmd)');
      global.SykiPlatform = { modLabel: 'Ctrl' };
      setMockNavigator({ userAgentData: { platform: 'macOS' }, userAgent: 'Macintosh' });
      assert.strictEqual(FA.modKey(), 'Ctrl', 'modKey should delegate to SykiPlatform.modLabel (Ctrl)');

      // Falls back to navigator.userAgentData.platform when SykiPlatform is absent
      delete global.SykiPlatform;
      setMockNavigator({ userAgentData: { platform: 'macOS' }, userAgent: 'Linux x86_64' });
      assert.strictEqual(FA.modKey(), 'Cmd', 'modKey should use userAgentData.platform for macOS');
      setMockNavigator({ userAgentData: { platform: 'Windows' }, userAgent: 'Macintosh' });
      assert.strictEqual(FA.modKey(), 'Ctrl', 'modKey should use userAgentData.platform for Windows');

      // Falls back to navigator.userAgent (including iPod) when userAgentData is absent or empty
      setMockNavigator({ userAgent: 'Mozilla/5.0 (iPod; CPU iPhone OS 15_0 like Mac OS X)' });
      assert.strictEqual(FA.modKey(), 'Cmd', 'modKey should match iPod via userAgent fallback');
      setMockNavigator({ userAgentData: { platform: '' }, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' });
      assert.strictEqual(FA.modKey(), 'Cmd', 'modKey should fall back to userAgent when userAgentData.platform is empty');
      setMockNavigator({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' });
      assert.strictEqual(FA.modKey(), 'Ctrl', 'modKey should return Ctrl for Linux userAgent');

      // Safely returns Ctrl when navigator is undefined
      setMockNavigator(undefined);
      assert.strictEqual(FA.modKey(), 'Ctrl', 'modKey should return Ctrl when navigator is undefined');
    } finally {
      if (prevSykiPlatform === undefined) delete global.SykiPlatform;
      else global.SykiPlatform = prevSykiPlatform;
      if (prevNavDesc) Object.defineProperty(global, 'navigator', prevNavDesc);
      else delete global.navigator;
    }

    // ---- tooltip hover persistence, Escape dismissal, viewport clamping, and img.alt -----------
    {
      // collectImageLinks captures label matching scanLinks
      const imgLinks = FA.collectImageLinks('![  My Diagram  ](./a.png)\n![](./b.png)');
      assert.strictEqual(imgLinks.length, 2);
      assert.strictEqual(imgLinks[0].label, '  My Diagram  ');
      assert.strictEqual(imgLinks[1].label, '');

      const prevSetTimeout = global.setTimeout;
      const prevClearTimeout = global.clearTimeout;
      const prevDoc = global.document;
      const prevGetCS = global.getComputedStyle;
      const prevGetCharCoords = global.getCharPixelCoords;
      const prevLineGutter = global.LineGutter;
      const prevInnerWidth = global.innerWidth;
      const prevInnerHeight = global.innerHeight;
      const prevSykiI18n = global.SykiI18n;

      let nextTimerId = 1;
      const timers = new Map();
      global.setTimeout = (fn, ms) => {
        const id = nextTimerId++;
        timers.set(id, { fn, ms });
        return id;
      };
      global.clearTimeout = (id) => {
        timers.delete(id);
      };

      const docListeners = [];
      const headChildren = [];
      const bodyChildren = [];
      function makeRichNode(tag) {
        const node = {
          tagName: String(tag || '').toUpperCase(),
          className: '',
          id: '',
          style: {},
          children: [],
          attributes: {},
          listeners: {},
          offsetTop: 0,
          offsetHeight: 20,
          offsetWidth: 200,
          setAttribute(k, v) { this.attributes[k] = String(v); },
          getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; },
          addEventListener(type, fn) {
            if (!this.listeners[type]) this.listeners[type] = [];
            this.listeners[type].push(fn);
          },
          dispatch(type, evt) {
            for (const fn of (this.listeners[type] || []).slice()) fn(evt || { target: this });
          },
          contains(target) {
            if (target === this) return true;
            for (const c of this.children) {
              if (c === target || (c && typeof c.contains === 'function' && c.contains(target))) return true;
            }
            return false;
          },
          appendChild(child) {
            if (child && child.isFragment) {
              for (const c of child.children) this.children.push(c);
            } else {
              this.children.push(child);
            }
            return child;
          },
          insertBefore(c) { this.children.unshift(c); return c; },
          querySelector(sel) {
            if (sel === 'img') return this.children.find((c) => c.tagName === 'IMG') || null;
            if (sel === '.fanchor-hint') return this.children.find((c) => c.className === 'fanchor-hint') || null;
            return null;
          },
          getClientRects() { return this._rects || []; },
          getBoundingClientRect() { return this._rect || { left: 0, top: 0, width: 200, height: 120 }; },
          get textContent() { return this._text || ''; },
          set textContent(v) { this._text = v; if (v === '') this.children = []; }
        };
        return node;
      }

      global.document = {
        documentElement: { lang: 'en', clientWidth: 400, clientHeight: 300 },
        getElementById(id) {
          return headChildren.find((c) => c.id === id) || null;
        },
        createElement: (tag) => makeRichNode(tag),
        createDocumentFragment: () => ({
          isFragment: true,
          children: [],
          appendChild(c) { this.children.push(c); return c; }
        }),
        createTextNode: (text) => ({ nodeType: 3, textContent: text }),
        head: { appendChild(el) { headChildren.push(el); return el; } },
        body: { appendChild(el) { bodyChildren.push(el); return el; } },
        addEventListener(type, fn, capture) { docListeners.push({ type, fn, capture: !!capture }); }
      };
      global.innerWidth = 400;
      global.innerHeight = 300;
      global.getComputedStyle = () => ({
        fontFamily: 'monospace',
        fontSize: '14px',
        fontWeight: '400',
        lineHeight: '20px',
        letterSpacing: '0px',
        tabSize: '4',
        paddingTop: '0px',
        paddingRight: '0px',
        paddingBottom: '0px',
        paddingLeft: '0px',
        borderTopWidth: '0px',
        borderRightWidth: '0px',
        borderBottomWidth: '0px',
        borderLeftWidth: '0px',
        whiteSpace: 'pre-wrap',
        wordBreak: 'normal',
        overflowWrap: 'break-word',
        boxSizing: 'border-box',
        position: 'relative'
      });
      global.LineGutter = { rowsFor: () => null };
      global.SykiBridge = { getNoteDir: async () => 'C:\\notes' };

      function dispatchDoc(type, evt) {
        for (const l of docListeners) {
          if (l.type === type) l.fn(evt);
        }
      }

      try {
        const modPath = require.resolve('./file_anchor.js');
        delete require.cache[modPath];
        const FA2 = require('./file_anchor.js');
        global.FileAnchor.init();

        const parent = makeRichNode('div');
        const editor = {
          tagName: 'TEXTAREA',
          value: '![  Architecture Diagram  ](./assets/arch.png) ![   ](./assets/blank.png) [Spec](./spec.pdf)',
          scrollTop: 0,
          scrollLeft: 0,
          clientHeight: 300,
          clientWidth: 400,
          offsetWidth: 400,
          scrollHeight: 300,
          parentElement: parent,
          getBoundingClientRect: () => ({ left: 0, top: 0, right: 400, bottom: 300 })
        };
        parent.appendChild(editor);
        FA2.updateMarks(editor, false);
        const layerEl = parent.children[0];
        const inner = layerEl.children[0];
        const spans = inner.children.filter((c) => c.tagName === 'SPAN');
        assert.strictEqual(spans.length, 3);
        spans[0].offsetTop = 260;
        spans[0]._rects = [{ left: 300, top: 260, right: 400, bottom: 280 }];
        spans[1]._rects = [{ left: 110, top: 0, right: 200, bottom: 20 }];
        spans[2]._rects = [{ left: 210, top: 0, right: 300, bottom: 20 }];

        // 1. Labeled image sets trimmed alt, role="tooltip", pointer-events:auto, and clamps to viewport
        await FA2.checkHover(editor, 380, 270);
        const styleEl = headChildren.find((c) => c.id === 'fanchor-styles');
        assert.ok(styleEl && styleEl.textContent.includes('pointer-events:auto'), '.fanchor-tooltip style must enable pointer-events:auto');
        const tooltipEl = bodyChildren.find((c) => c.className === 'fanchor-tooltip');
        assert.ok(tooltipEl, 'tooltip element must be appended to body');
        assert.strictEqual(tooltipEl.getAttribute('role'), 'tooltip', 'tooltip must have role="tooltip"');
        const imgEl = tooltipEl.querySelector('img');
        assert.strictEqual(imgEl.alt, 'Architecture Diagram', 'labeled image preview must use trimmed Markdown label as alt');
        assert.strictEqual(tooltipEl.style.display, 'block');
        assert.strictEqual(tooltipEl.style.left, '192px', 'tooltip left must clamp inside viewport (400 - 200 - 8)');
        assert.strictEqual(tooltipEl.style.top, '172px', 'tooltip top must clamp inside viewport (300 - 120 - 8)');

        // 2. Hover persistence across pointer exit -> mouseenter on tooltip -> mouseleave delayed hide
        dispatchDoc('mouseleave', { target: editor });
        assert.strictEqual(tooltipEl.style.display, 'block', 'mouseleave must not immediately hide tooltip');
        const hideTimers = Array.from(timers.entries()).filter(([, v]) => v.ms === 180);
        assert.strictEqual(hideTimers.length, 1, 'mouseleave must schedule a 180ms hide timer');

        tooltipEl.dispatch('mouseenter');
        assert.strictEqual(timers.size, 0, 'mouseenter on tooltip must cancel pending hide timer');
        dispatchDoc('mousemove', { target: imgEl, clientX: 220, clientY: 200 });
        assert.strictEqual(tooltipEl.style.display, 'block', 'mousemove inside tooltip must keep it open');
        assert.strictEqual(timers.size, 0, 'mousemove inside tooltip must not schedule hide timer');

        tooltipEl.dispatch('mouseleave');
        assert.strictEqual(tooltipEl.style.display, 'block', 'leaving tooltip waits 180ms before hiding');
        const afterLeave = Array.from(timers.entries()).filter(([, v]) => v.ms === 180);
        assert.strictEqual(afterLeave.length, 1, 'leaving tooltip schedules 180ms hide timer');
        timers.delete(afterLeave[0][0]);
        afterLeave[0][1].fn();
        assert.strictEqual(tooltipEl.style.display, 'none', 'tooltip hides once 180ms timer elapses');

        // 3. Unlabeled image uses localized fallback alt (en and ja)
        await FA2.checkHover(editor, 120, 10);
        assert.strictEqual(imgEl.alt, 'Image preview', 'unlabeled image must use English localized fallback alt');
        global.document.documentElement.lang = 'ja';
        await FA2.checkHover(editor, 120, 10);
        assert.strictEqual(imgEl.alt, '画像プレビュー', 'unlabeled image must use Japanese localized fallback alt');

        // 4. Non-image link hides img and clears img.alt
        await FA2.checkHover(editor, 220, 10);
        assert.strictEqual(imgEl.style.display, 'none');
        assert.strictEqual(imgEl.alt, '', 'non-image tooltip must clear img.alt');

        // 5. Escape dismisses immediately and clears pending hoverTimer & hideTimer
        dispatchDoc('mousemove', { target: editor, clientX: 50, clientY: 10 });
        assert.ok(timers.size >= 1, 'mousemove on editor schedules hoverTimer');
        dispatchDoc('keydown', { key: 'Escape' });
        assert.strictEqual(tooltipEl.style.display, 'none', 'Escape must dismiss tooltip immediately');
        assert.strictEqual(timers.size, 0, 'Escape dismissal must clear pending hoverTimer and hideTimer');

        // 6. checkHoverLegacy passes trimmed label or fallback alt
        global.document.documentElement.lang = 'en';
        const legacyEditor = {
          value: '![  Legacy Chart  ](./assets/chart.png)',
          scrollTop: 0,
          scrollLeft: 0,
          clientHeight: 200,
          getBoundingClientRect: () => ({ left: 0, top: 0, right: 400, bottom: 200 })
        };
        global.getCharPixelCoords = () => ({ left: 0, top: 0 });
        await FA2.checkHoverLegacy(legacyEditor, 10, 10);
        assert.strictEqual(imgEl.alt, 'Legacy Chart', 'checkHoverLegacy must pass trimmed label as img.alt');

        // 7. VirtualEditor skips .fanchor-layer, uses inline link spans for hitTest/hover/Ctrl+Click,
        //    and plain textarea .fanchor-layer CSS includes contain:layout style
        assert.ok(styleEl && styleEl.textContent.includes('contain:layout style'), '.fanchor-layer CSS must declare contain:layout style');
        const veParent = makeRichNode('div');
        const inlineSpan = makeRichNode('span');
        inlineSpan.className = 'lnk lnk-img';
        inlineSpan._rects = [{ left: 10, top: 20, right: 120, bottom: 40 }];
        const inlineLink = { start: 0, end: 21, label: 'Diagram', target: './assets/diag.png', isImage: true, remote: false };
        let veRefreshCalls = 0;
        let veGetValueCalls = 0;
        const veHost = {
          tagName: 'DIV',
          style: {},
          selectionStart: 5,
          parentElement: veParent,
          get value() { veGetValueCalls++; return '![Diagram](./assets/diag.png)'; },
          __sykiVirtualEditor: {
            buffer: {
              offsetToLineCol: () => ({ line: 0, col: 5 }),
              getLine: () => '![Diagram](./assets/diag.png)'
            },
            refreshLinks: () => { veRefreshCalls++; },
            getVisibleLinkSpans: () => [{ el: inlineSpan, link: inlineLink, lineIdx: 0 }]
          }
        };
        veParent.appendChild(veHost);
        FA2.updateMarks(veHost, false);
        assert.strictEqual(veParent.children.length, 1, 'VirtualEditor must not create a separate .fanchor-layer DOM element');
        assert.strictEqual(veGetValueCalls, 0, 'updateMarks on VirtualEditor must not read editor.value');
        FA2.updateMarks(veHost, true);
        assert.strictEqual(veRefreshCalls, 1, 'forced updateMarks on VirtualEditor should invoke refreshLinks()');
        const veHit = FA2.hitTest(veHost, 50, 30);
        assert.ok(veHit && veHit.link.target === './assets/diag.png', 'hitTest on VirtualEditor must hit inline link span');
        await FA2.checkHover(veHost, 50, 30);
        assert.strictEqual(imgEl.alt, 'Diagram', 'checkHover on VirtualEditor must show tooltip for inline image link');
        let openedPath = null;
        global.backend = { openPath: async (p) => { openedPath = p; } };
        const clicked = FA2.handleEditorClick(veHost, { ctrlKey: true, clientX: 50, clientY: 30 });
        assert.strictEqual(clicked, true, 'Ctrl+Click on VirtualEditor inline link must open target');
        assert.strictEqual(veGetValueCalls, 0, 'Ctrl+Click on VirtualEditor must not serialize full editor.value');
        await Promise.resolve();
        await Promise.resolve();
        assert.strictEqual(openedPath, './assets/diag.png');
      } finally {
        global.setTimeout = prevSetTimeout;
        global.clearTimeout = prevClearTimeout;
        global.document = prevDoc;
        global.getComputedStyle = prevGetCS;
        if (prevGetCharCoords === undefined) delete global.getCharPixelCoords;
        else global.getCharPixelCoords = prevGetCharCoords;
        if (prevLineGutter === undefined) delete global.LineGutter;
        else global.LineGutter = prevLineGutter;
        if (prevInnerWidth === undefined) delete global.innerWidth;
        else global.innerWidth = prevInnerWidth;
        if (prevInnerHeight === undefined) delete global.innerHeight;
        else global.innerHeight = prevInnerHeight;
        if (prevSykiI18n === undefined) delete global.SykiI18n;
        else global.SykiI18n = prevSykiI18n;
      }
    }

    // ---- parseLocalLinkTarget shared parser & security tests ------------------------------------
    {
      assert.strictEqual(typeof FA.parseLocalLinkTarget, 'function', 'parseLocalLinkTarget must be exported');
      assert.strictEqual(typeof global.FileAnchor.parseLocalLinkTarget, 'function', 'global.FileAnchor.parseLocalLinkTarget must be exposed');

      // Fragment & query stripping before URI decoding
      assert.deepStrictEqual(FA.parseLocalLinkTarget('other.md#section'), {
        ok: true, filePath: 'other.md', query: '', fragment: 'section', error: '', blockedReason: ''
      });
      assert.deepStrictEqual(FA.parseLocalLinkTarget('./sub/note.md#details'), {
        ok: true, filePath: './sub/note.md', query: '', fragment: 'details', error: '', blockedReason: ''
      });
      assert.deepStrictEqual(FA.parseLocalLinkTarget('other.md?view=1#section'), {
        ok: true, filePath: 'other.md', query: 'view=1', fragment: 'section', error: '', blockedReason: ''
      });
      assert.deepStrictEqual(FA.parseLocalLinkTarget('other.md#sec?foo=bar'), {
        ok: true, filePath: 'other.md', query: '', fragment: 'sec?foo=bar', error: '', blockedReason: ''
      });
      assert.deepStrictEqual(FA.parseLocalLinkTarget('notes/c%23-guide.md#intro'), {
        ok: true, filePath: 'notes/c#-guide.md', query: '', fragment: 'intro', error: '', blockedReason: ''
      });
      assert.deepStrictEqual(FA.parseLocalLinkTarget('notes/%E6%97%A5%E6%9C%AC%E8%AA%9E.md?mode=read#%E8%A9%B3%E7%B4%B0'), {
        ok: true, filePath: 'notes/日本語.md', query: 'mode=read', fragment: '詳細', error: '', blockedReason: ''
      });

      // Windows & POSIX file:// URLs
      assert.deepStrictEqual(FA.parseLocalLinkTarget('file:///C:/notes/my%20note.md?view=1#top'), {
        ok: true, filePath: 'C:/notes/my note.md', query: 'view=1', fragment: 'top', error: '', blockedReason: ''
      });
      assert.deepStrictEqual(FA.parseLocalLinkTarget('file://localhost/C:/notes/a.md#h2'), {
        ok: true, filePath: 'C:/notes/a.md', query: '', fragment: 'h2', error: '', blockedReason: ''
      });
      assert.deepStrictEqual(FA.parseLocalLinkTarget('file://C:/notes/a.md'), {
        ok: true, filePath: 'C:/notes/a.md', query: '', fragment: '', error: '', blockedReason: ''
      });
      assert.deepStrictEqual(FA.parseLocalLinkTarget('file:///Users/alice/notes/doc.md#details'), {
        ok: true, filePath: '/Users/alice/notes/doc.md', query: '', fragment: 'details', error: '', blockedReason: ''
      });
      assert.deepStrictEqual(FA.parseLocalLinkTarget('file://localhost/Users/alice/my%20doc.md?x=1#sec%201'), {
        ok: true, filePath: '/Users/alice/my doc.md', query: 'x=1', fragment: 'sec 1', error: '', blockedReason: ''
      });

      // Unsafe paths must be rejected (including device paths containing '?' like \??\)
      for (const unsafe of [
        '',
        '   ',
        '//127.0.0.1/share/a.md',
        '\\\\host\\share\\a.md',
        '/\\host/share/a.md',
        '\\/host/share/a.md',
        '\\\\?\\C:\\doc.md',
        '\\??\\C:\\doc.md',
        '\\\\.\\pipe\\test',
        'C:\\notes\\doc\0.md',
        'C:\\notes\\doc.md:stream#sec',
        'file://host/share/a.md',
        'file://///host/share/a.md',
        'file:///%5c%5chost/share/a.md',
        'file://localhost///host/share/a.md',
        'file:///',
        'file://localhost/',
        'javascript:alert(1)'
      ]) {
        const res = FA.parseLocalLinkTarget(unsafe);
        assert.strictEqual(res.ok, false, 'parseLocalLinkTarget must reject unsafe target: ' + JSON.stringify(unsafe));
        assert.strictEqual(res.blockedReason, 'unsafe');
      }

      // Blocked executables rejected by default, allowed with { allowExecutable: true }
      const blockedExe = FA.parseLocalLinkTarget('./payload.exe#anchor');
      assert.strictEqual(blockedExe.ok, false);
      assert.strictEqual(blockedExe.blockedReason, 'executable');
      const allowedExeForReveal = FA.parseLocalLinkTarget('./payload.exe#anchor', { allowExecutable: true });
      assert.strictEqual(allowedExeForReveal.ok, true);
      assert.strictEqual(allowedExeForReveal.filePath, './payload.exe');
      assert.strictEqual(allowedExeForReveal.fragment, 'anchor');

      // openOrReveal strips #fragment and ?query before calling backend.openPath
      const strippedOpenCalls = [];
      global.backend = {
        openPath: async (p, dir) => { strippedOpenCalls.push({ p, dir }); }
      };
      global.SykiBridge = {
        getNoteDir: async () => 'C:\\Users\\alice\\notes',
        showMessage: () => {}
      };
      const fragMd = 'See [Details](other.md?view=1#details) here';
      const handled = global.FileAnchor.handleEditorClick({ value: fragMd, selectionStart: fragMd.indexOf('[') + 2 }, { ctrlKey: true });
      assert.strictEqual(handled, true);
      await new Promise((r) => setImmediate(r));
      assert.deepStrictEqual(strippedOpenCalls, [{ p: 'other.md', dir: 'C:\\Users\\alice\\notes' }]);
    }

    console.log('file_anchor_test.js: all assertions passed');
  } finally {
    global.backend = prevBackend;
    global.SykiBridge = prevBridge;
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
