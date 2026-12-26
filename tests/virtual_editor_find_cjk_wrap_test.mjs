// Unit tests for VirtualEditor._renderFindMatches soft-wrap fallback geometry:
// - Pure CJK soft-wrapped matches align with _getLineWrapSlices and selection rects
// - URL + CJK lines (lineEl._hadLinks) skip DOM Range and align with wrap slices
// - Active IME composition lines (lineEl._hadComp) skip DOM Range and align with wrap slices
// - Multi-row and multi-line matches preserve tail width, active class, and maxRowsPerMatch
// - Zero-length matches resolve via _colToWrapRow with 2px minimum width clamped to contentWidth
// - Plain single-text-node lines retain the DOM Range.getClientRects() fast path
// Runs automatically via `node tools/run_js_tests.mjs`.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const VirtualEditor = require('../frontend/js/virtual_editor.js');
const FileAnchor = require('../frontend/js/file_anchor.js');

class FakeEvent {
  constructor(type, init) {
    this.type = type;
    this.bubbles = !!(init && init.bubbles);
    this.cancelable = !!(init && init.cancelable);
    this.defaultPrevented = false;
    this._stopped = false;
    this.target = null;
    if (init) Object.assign(this, init);
  }
  preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
  stopImmediatePropagation() { this._stopped = true; }
  stopPropagation() { this._stopped = true; }
}

class FakeTextNode {
  constructor(value, doc) {
    this.nodeType = 3;
    this.nodeValue = String(value == null ? '' : value);
    this.ownerDocument = doc;
    this.parentNode = null;
  }
  get textContent() { return this.nodeValue; }
  set textContent(v) { this.nodeValue = String(v == null ? '' : v); }
}

class FakeElement {
  constructor(tagName, doc, clientWidth = 200, clientHeight = 448) {
    this.tagName = String(tagName || 'DIV').toUpperCase();
    this.nodeType = 1;
    this.ownerDocument = doc;
    this.id = '';
    this.className = '';
    this.style = {};
    this.attrs = new Map();
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this._textContent = '';
    this.clientWidth = clientWidth;
    this.clientHeight = clientHeight;
    this.clientLeft = 0;
    this.clientTop = 0;
    this.scrollLeft = 0;
    this._veScrollTop = 0;
    this.value = '';
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.selectionDirection = 'none';
    this.disabled = false;
    this.readOnly = false;
    this.classList = {
      _set: new Set(),
      add: (c) => this.classList._set.add(c),
      remove: (c) => this.classList._set.delete(c),
      contains: (c) => this.classList._set.has(c),
    };
  }
  get childNodes() { return this.children; }
  get firstChild() { return this.children[0] || null; }
  get parentElement() { return this.parentNode; }
  get textContent() {
    if (this.children.length > 0) {
      return this.children.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
    }
    return this._textContent;
  }
  set textContent(v) {
    const str = String(v == null ? '' : v);
    this._textContent = str;
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    if (str.length > 0) {
      const tn = new FakeTextNode(str, this.ownerDocument);
      tn.parentNode = this;
      this.children.push(tn);
    }
  }
  setSelectionRange(start, end, dir) {
    const len = String(this.value || '').length;
    const s = Math.max(0, Math.min(len, Math.floor(Number(start) || 0)));
    const e = Math.max(s, Math.min(len, Math.floor(Number(end) || 0)));
    this.selectionStart = s;
    this.selectionEnd = e;
    this.selectionDirection = (dir === 'forward' || dir === 'backward') ? dir : 'none';
  }
  setAttribute(k, v) {
    this.attrs.set(k, String(v));
    if (k === 'id') this.id = String(v);
  }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  removeAttribute(k) { this.attrs.delete(k); }
  _detachFromParent(node) {
    if (node.parentNode && Array.isArray(node.parentNode.children)) {
      const idx = node.parentNode.children.indexOf(node);
      if (idx >= 0) node.parentNode.children.splice(idx, 1);
    }
    node.parentNode = null;
  }
  appendChild(child) {
    if (child && child._isFragment) {
      const items = child.children.slice();
      child.children.length = 0;
      for (const item of items) this.appendChild(item);
      return child;
    }
    this._detachFromParent(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(newChild, refNode) {
    if (refNode == null) return this.appendChild(newChild);
    const refIdx = this.children.indexOf(refNode);
    if (refIdx === -1) throw new Error('refNode not found');
    if (newChild && newChild._isFragment) {
      const items = newChild.children.slice();
      newChild.children.length = 0;
      for (const item of items) this.insertBefore(item, refNode);
      return newChild;
    }
    this._detachFromParent(newChild);
    const idx = this.children.indexOf(refNode);
    newChild.parentNode = this;
    this.children.splice(idx, 0, newChild);
    return newChild;
  }
  replaceChild(newChild, oldChild) {
    const idx = this.children.indexOf(oldChild);
    if (idx === -1) throw new Error('oldChild not found');
    oldChild.parentNode = null;
    newChild.parentNode = this;
    this.children[idx] = newChild;
    return oldChild;
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
  }
  dispatchEvent(ev) {
    if (!ev.target) ev.target = this;
    let cur = this;
    while (cur) {
      const arr = cur.listeners.get(ev.type);
      if (arr) {
        for (const fn of arr.slice()) {
          fn(ev);
          if (ev._stopped) return !ev.defaultPrevented;
        }
      }
      if (!ev.bubbles) break;
      cur = cur.parentNode;
    }
    return !ev.defaultPrevented;
  }
  focus() {
    this.ownerDocument.activeElement = this;
    this.dispatchEvent(new FakeEvent('focus', { bubbles: false }));
  }
  blur() {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
    this.dispatchEvent(new FakeEvent('blur', { bubbles: false }));
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, width: this.clientWidth, height: this.clientHeight };
  }
}

function createEnv(opts = {}) {
  const clientWidth = opts.clientWidth ?? 200;
  const clientHeight = opts.clientHeight ?? 448;
  const padTop = opts.padTop ?? 16;
  const padBottom = opts.padBottom ?? 16;
  const padLeft = opts.padLeft ?? 8;
  const padRight = opts.padRight ?? 8;
  const lineHeight = opts.lineHeight ?? 22.4;
  const rafQueue = [];
  let rafSeq = 1;
  const winListeners = new Map();
  let rangeCalls = 0;

  const win = {
    Event: FakeEvent,
    InputEvent: FakeEvent,
    FocusEvent: FakeEvent,
    requestAnimationFrame(cb) {
      const id = rafSeq++;
      rafQueue.push({ id, cb });
      return id;
    },
    cancelAnimationFrame(id) {
      const i = rafQueue.findIndex((x) => x.id === id);
      if (i >= 0) rafQueue.splice(i, 1);
    },
    getComputedStyle() {
      return {
        fontSize: '14px',
        lineHeight: `${lineHeight}px`,
        paddingTop: `${padTop}px`,
        paddingBottom: `${padBottom}px`,
        paddingLeft: `${padLeft}px`,
        paddingRight: `${padRight}px`,
        padding: `${padTop}px ${padRight}px ${padBottom}px ${padLeft}px`,
        tabSize: '4',
        fontStyle: 'normal',
        fontWeight: '400',
        fontFamily: 'monospace',
        letterSpacing: '0px',
        whiteSpace: 'pre-wrap',
        wordBreak: 'normal',
        overflowWrap: 'break-word',
      };
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(type);
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
  };

  const doc = {
    defaultView: win,
    activeElement: null,
    createElement(tag) { return new FakeElement(tag, doc, clientWidth, clientHeight); },
    createTextNode(text) { return new FakeTextNode(text, doc); },
    createDocumentFragment() {
      const frag = new FakeElement('#document-fragment', doc, clientWidth, clientHeight);
      frag._isFragment = true;
      return frag;
    },
  };

  if (opts.withRange) {
    doc.createRange = () => ({
      _start: 0,
      _end: 0,
      setStart(_node, off) { this._start = off; },
      setEnd(_node, off) { this._end = off; },
      getClientRects() {
        rangeCalls++;
        return opts.rangeRects ? opts.rangeRects(this._start, this._end) : [{ left: 77, top: 88, width: 33, height: lineHeight }];
      },
    });
  }

  const wrapper = doc.createElement('div');
  const ta = doc.createElement('textarea');
  ta.id = 'editor';
  wrapper.appendChild(ta);

  function flushRaf() {
    while (rafQueue.length > 0) {
      const item = rafQueue.shift();
      item.cb(0);
    }
  }

  const ed = VirtualEditor.mount(ta);
  const ve = ed.__sykiVirtualEditor;
  return {
    ed,
    ve,
    doc,
    win,
    flushRaf,
    getRangeCalls: () => rangeCalls,
  };
}

function getVisibleFindRects(ve) {
  return ve._findPool
    .filter((el) => el.style.display !== 'none')
    .map((el) => ({
      left: parseFloat(el.style.left),
      top: parseFloat(el.style.top),
      width: parseFloat(el.style.width),
      height: parseFloat(el.style.height),
      className: el.className,
    }));
}

function getVisibleSelRects(ve) {
  return ve._selPool
    .filter((el) => el.style.display !== 'none')
    .map((el) => {
      const m = /translate3d\(([-\d.]+)px,([-\d.]+)px,0\)/.exec(el.style.transform || '');
      return {
        left: m ? parseFloat(m[1]) : NaN,
        top: m ? parseFloat(m[2]) : NaN,
        width: parseFloat(el.style.width),
        height: parseFloat(el.style.height),
      };
    });
}

// 1. Pure CJK soft-wrapped line: match on a later wrapped row must align with wrap slices and selection rects
{
  // clientWidth=156, padLeft=8, padRight=8 => contentWidth=140.
  // CJK chars at 14px fontSize have width=14px in fallback measurement; with punctuation/kinsoku
  // or width 134px (9 CJK chars = 126px per row, leaving 8px unused per row), unused width accumulates.
  const { ed, ve, flushRaf } = createEnv({ clientWidth: 150, padLeft: 8, padRight: 8, padTop: 16 });
  // contentWidth = 134 => 9 CJK chars (126px) per row, 8px unused at each wrap boundary.
  const line = 'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん';
  ed.value = line;
  flushRaf();

  const contentWidth = ve._getContentWidth();
  assert.equal(contentWidth, 134);
  const slices = ve._getLineWrapSlices(line, contentWidth);
  assert.ok(slices.length >= 4, `Expected >= 4 wrapped rows, got ${slices.length}`);

  // Pick a target entirely within row 3 (slice index 3) where naive rawXA/contentWidth drifts badly.
  const targetSlice = slices[3];
  const matchStart = targetSlice.start + 1;
  const matchEnd = Math.min(targetSlice.end - 1, matchStart + 3);
  assert.ok(matchEnd > matchStart);

  ed.setSelectionRange(matchStart, matchEnd);
  ed.setSearchMatches([{ start: matchStart, end: matchEnd }], 0);
  flushRaf();

  const findRects = getVisibleFindRects(ve);
  const selRects = getVisibleSelRects(ve);
  assert.equal(findRects.length, 1, 'Single-row CJK match must emit exactly 1 rect (no false 2-row split)');
  assert.equal(selRects.length, 1);

  const expectedStart = ve.getCharPixelCoords(matchStart);
  const expectedEnd = ve.getCharPixelCoords(matchEnd);
  assert.equal(findRects[0].left, expectedStart.left, 'CJK find rect left must match getCharPixelCoords');
  assert.equal(findRects[0].top, expectedStart.top, 'CJK find rect top must match getCharPixelCoords');
  assert.equal(findRects[0].width, expectedEnd.left - expectedStart.left, 'CJK find rect width must match char span');
  assert.equal(findRects[0].left, selRects[0].left, 'CJK find rect left must match selection rect');
  assert.equal(findRects[0].top, selRects[0].top, 'CJK find rect top must match selection rect');
  assert.equal(findRects[0].width, selRects[0].width, 'CJK find rect width must match selection rect');
  assert.ok(findRects[0].className.includes('syki-ve-find-rect-active'), 'Active match must carry active class');
}

// 2. URL + CJK line with FileAnchor (lineEl._hadLinks = true) falls back to _getLineWrapSlices when DOM Range returns empty rects
{
  const prevFileAnchor = globalThis.FileAnchor;
  globalThis.FileAnchor = FileAnchor;
  try {
    const { ed, ve, flushRaf, getRangeCalls } = createEnv({
      clientWidth: 216, // contentWidth = 200
      padLeft: 8,
      padRight: 8,
      padTop: 16,
      withRange: true,
      rangeRects: () => [],
    });
    const line = '参考リンク https://example.com/very/long/path/segment/alpha/beta 確認対象キーワードと日本語テキスト';
    ed.value = line;
    flushRaf();

    const lineEl = ve.getRenderedLineEl(0);
    assert.ok(lineEl && lineEl._hadLinks === true, 'URL line must set lineEl._hadLinks = true via FileAnchor');

    const kw = '確認対象';
    const matchStart = line.indexOf(kw);
    const matchEnd = matchStart + kw.length;
    assert.ok(matchStart > 0);

    ed.setSelectionRange(matchStart, matchEnd);
    ed.setSearchMatches([{ start: matchStart, end: matchEnd }], 0);
    flushRaf();

    assert.equal(getRangeCalls(), 1, 'lineEl._hadLinks attempts DOM Range before falling back on empty rects');

    const findRects = getVisibleFindRects(ve);
    const selRects = getVisibleSelRects(ve);
    assert.equal(findRects.length, selRects.length, 'URL+CJK find rect count must match selection rect count');
    assert.ok(findRects.length >= 1);

    const contentWidth = ve._getContentWidth();
    for (let i = 0; i < findRects.length; i++) {
      assert.equal(findRects[i].left, selRects[i].left, `URL+CJK rect[${i}] left must match selection`);
      assert.equal(findRects[i].top, selRects[i].top, `URL+CJK rect[${i}] top must match selection`);
      assert.equal(findRects[i].width, selRects[i].width, `URL+CJK rect[${i}] width must match selection`);
      assert.ok(findRects[i].left - ve._padLeft + findRects[i].width <= contentWidth, `URL+CJK rect[${i}] must not overflow contentWidth`);
    }
  } finally {
    if (prevFileAnchor === undefined) delete globalThis.FileAnchor;
    else globalThis.FileAnchor = prevFileAnchor;
  }
}

// 3. Active IME composition line (lineEl._hadComp = true) skips DOM Range and uses _getLineWrapSlices
{
  const { ed, ve, flushRaf, getRangeCalls } = createEnv({
    clientWidth: 150, // contentWidth = 134
    padLeft: 8,
    padRight: 8,
    padTop: 16,
    withRange: true,
  });
  const line = 'あいうえおかきくけこさしすせそたちつてとなにぬねの変換候補テスト文字列';
  ed.value = line;
  flushRaf();

  const kw = '変換候補';
  const matchStart = line.indexOf(kw);
  const matchEnd = matchStart + kw.length;
  ed.setSelectionRange(matchStart, matchEnd);
  flushRaf();
  const expectedSelRects = getVisibleSelRects(ve);

  // Start IME composition at the start of the line so line 0 renders with _hadComp = true.
  ve._isComposing = true;
  ve._compStart = 0;
  ve._compText = 'かんじ';
  ve._dirty = true;
  ve.renderNow();

  const lineEl = ve.getRenderedLineEl(0);
  assert.ok(lineEl && lineEl._hadComp === true, 'Active IME line must set lineEl._hadComp = true');

  ed.setSearchMatches([{ start: matchStart, end: matchEnd }], 0);
  flushRaf();

  assert.equal(getRangeCalls(), 0, 'lineEl._hadComp must skip DOM Range.getClientRects()');
  assert.equal(getVisibleSelRects(ve).length, 0, 'Active IME composition must hide selection rects');

  const findRects = getVisibleFindRects(ve);
  assert.equal(findRects.length, expectedSelRects.length, 'IME line find rect count must match slice geometry');
  assert.ok(findRects.length >= 1);
  for (let i = 0; i < findRects.length; i++) {
    assert.equal(findRects[i].left, expectedSelRects[i].left, `IME rect[${i}] left must match slice geometry`);
    assert.equal(findRects[i].top, expectedSelRects[i].top, `IME rect[${i}] top must match slice geometry`);
    assert.equal(findRects[i].width, expectedSelRects[i].width, `IME rect[${i}] width must match slice geometry`);
  }
}

// 4. Multi-row match (within one wrapped line) and multi-line match (tail width + active class + maxRowsPerMatch)
{
  const { ed, ve, flushRaf } = createEnv({ clientWidth: 150, padLeft: 8, padRight: 8, padTop: 16 });
  const line0 = 'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほ';
  const line1 = 'まみむめもやゆよらりるれろわをん';
  ed.value = line0 + '\n' + line1;
  flushRaf();

  const contentWidth = ve._getContentWidth();
  const slices0 = ve._getLineWrapSlices(line0, contentWidth);
  assert.ok(slices0.length >= 3, 'line0 must wrap into at least 3 rows');

  // 4a. Multi-row match spanning slice 0 -> slice 2 within line0
  const mStart = slices0[0].start + 4;
  const mEnd = slices0[2].start + 3;
  ed.setSelectionRange(mStart, mEnd);
  ed.setSearchMatches([{ start: mStart, end: mEnd }], 0);
  flushRaf();

  const findRects = getVisibleFindRects(ve);
  const selRects = getVisibleSelRects(ve);
  assert.equal(findRects.length, 3, 'Multi-row match across 3 slices must emit 3 rects');
  assert.equal(selRects.length, 3);
  for (let i = 0; i < 3; i++) {
    assert.equal(findRects[i].left, selRects[i].left, `Multi-row rect[${i}] left`);
    assert.equal(findRects[i].top, selRects[i].top, `Multi-row rect[${i}] top`);
    assert.equal(findRects[i].width, selRects[i].width, `Multi-row rect[${i}] width`);
    assert.ok(findRects[i].left - ve._padLeft + findRects[i].width <= contentWidth, `Multi-row rect[${i}] clamped to contentWidth`);
  }

  // 4b. Multi-line match from last slice of line0 into line1 (verifies l < endLC.line && isLastSlice tail width)
  const mlStart = slices0[slices0.length - 1].start + 1;
  const mlEnd = line0.length + 1 + 4;
  ed.setSelectionRange(mlStart, mlEnd);
  ed.setSearchMatches([{ start: mlStart, end: mlEnd }], -1);
  flushRaf();

  const mlFindRects = getVisibleFindRects(ve);
  const mlSelRects = getVisibleSelRects(ve);
  assert.equal(mlFindRects.length, mlSelRects.length, 'Multi-line find rects must match selection rects');
  assert.equal(mlFindRects.length, 2);
  for (let i = 0; i < mlFindRects.length; i++) {
    assert.equal(mlFindRects[i].left, mlSelRects[i].left, `Multi-line rect[${i}] left`);
    assert.equal(mlFindRects[i].top, mlSelRects[i].top, `Multi-line rect[${i}] top`);
    assert.equal(mlFindRects[i].width, mlSelRects[i].width, `Multi-line rect[${i}] width`);
    assert.ok(!mlFindRects[i].className.includes('syki-ve-find-rect-active'), 'Inactive match must not have active class');
  }
  // Verify tail rect on line0 extends to contentWidth boundary
  assert.equal(mlFindRects[0].left - ve._padLeft + mlFindRects[0].width, contentWidth, 'Multi-line tail rect must fill to contentWidth');

  // 4c. maxRowsPerMatch (60) cap on a very long wrapped match
  const hugeLine = 'あ'.repeat(700); // > 70 wrapped rows at contentWidth=134
  ed.value = hugeLine;
  flushRaf();
  ed.setSearchMatches([{ start: 0, end: hugeLine.length }], 0);
  flushRaf();
  const cappedRects = getVisibleFindRects(ve);
  assert.equal(cappedRects.length, 60, 'maxRowsPerMatch must cap emitted rects at 60');
}

// 5. Zero-length matches on wrapped rows and at wrap boundaries
{
  const { ed, ve, flushRaf } = createEnv({ clientWidth: 150, padLeft: 8, padRight: 8, padTop: 16 });
  const line = 'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほ';
  ed.value = line;
  flushRaf();

  const contentWidth = ve._getContentWidth();
  const slices = ve._getLineWrapSlices(line, contentWidth);
  assert.ok(slices.length >= 3);

  // Zero-length match in middle of row 2 and at exact boundary of row 1 -> row 2
  const midCol = slices[2].start + 2;
  const boundaryCol = slices[1].end; // equals slices[2].start

  ed.setSearchMatches([
    { start: boundaryCol, end: boundaryCol },
    { start: midCol, end: midCol },
  ], 1);
  flushRaf();

  const rects = getVisibleFindRects(ve);
  assert.equal(rects.length, 2, 'Two zero-length matches must emit 2 rects');

  const boundaryCoords = ve.getCharPixelCoords(boundaryCol);
  assert.equal(rects[0].left, boundaryCoords.left, 'Boundary zero-length match left must match _colToWrapRow/getCharPixelCoords');
  assert.equal(rects[0].top, boundaryCoords.top, 'Boundary zero-length match top must match _colToWrapRow/getCharPixelCoords');
  assert.equal(rects[0].width, 2, 'Zero-length match must have 2px minimum width');
  assert.ok(!rects[0].className.includes('syki-ve-find-rect-active'));

  const midCoords = ve.getCharPixelCoords(midCol);
  assert.equal(rects[1].left, midCoords.left, 'Mid-row zero-length match left must match getCharPixelCoords');
  assert.equal(rects[1].top, midCoords.top, 'Mid-row zero-length match top must match getCharPixelCoords');
  assert.equal(rects[1].width, 2, 'Zero-length match must have 2px minimum width');
  assert.ok(rects[1].className.includes('syki-ve-find-rect-active'), 'Active zero-length match must carry active class');
}

// 6. Plain single-text-node line keeps using DOM Range.getClientRects() fast path
{
  const { ed, ve, flushRaf, getRangeCalls } = createEnv({
    clientWidth: 216,
    padLeft: 8,
    padRight: 8,
    padTop: 16,
    withRange: true,
    rangeRects: () => [{ left: 42, top: 64, width: 28, height: 22.4 }],
  });
  ed.value = 'plain text without links or ime';
  flushRaf();

  ed.setSearchMatches([{ start: 6, end: 10 }], 0);
  flushRaf();

  assert.equal(getRangeCalls(), 1, 'Plain single-text-node line must keep using DOM Range.getClientRects()');
  const rects = getVisibleFindRects(ve);
  assert.equal(rects.length, 1);
  assert.equal(rects[0].left, 42);
  assert.equal(rects[0].top, 64);
  assert.equal(rects[0].width, 28);
}

console.log('PASS: virtual_editor_find_cjk_wrap_test (CJK wrap, URL/_hadLinks, IME/_hadComp, multi-row/multi-line, zero-length, DOM Range fast path)');
