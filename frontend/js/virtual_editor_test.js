// Unit tests for frontend/js/virtual_editor.js:
// - LineBuffer O(log N) offset<->line/col mapping, CRLF normalization, O(changed lines) splice
// - Recycled DOM line pool bounded to O(visible lines + 2 * OVERSCAN) on 3,000-line documents
// - Compatibility facade (value, selectionStart/End/Direction, setSelectionRange, setRangeText,
//   scrollTop, scrollHeight, focus, blur, beforeinput, input, composition*)
// - Coalesced single-frame rAF rendering across multiple edits in one tick
// - Integration with BulkInsert.exec and TabUndoHistory
const assert = require('node:assert/strict');
const VirtualEditor = require('./virtual_editor.js');
const BulkInsert = require('./bulk_insert.js');
const TabUndoHistory = require('./tab_undo_history.js');

// ---- Minimal DOM harness for VirtualEditor.mount ----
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

class FakeElement {
  constructor(tagName, doc) {
    this.nodeType = 1;
    this.tagName = String(tagName || 'DIV').toUpperCase();
    this.ownerDocument = doc;
    this.id = '';
    this.className = '';
    this.style = {};
    this.attrs = new Map();
    this.children = [];
    this._textNode = null;
    this.parentNode = null;
    this.listeners = new Map();
    this._textContent = '';
    this.clientWidth = 800;
    this.clientHeight = 448; // 20 lines at 22.4px lineHeight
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
      contains: (c) => this.classList._set.has(c)
    };
  }
  setSelectionRange(start, end, dir) {
    const len = String(this.value || '').length;
    const s = Math.max(0, Math.min(len, Math.floor(Number(start) || 0)));
    const e = Math.max(s, Math.min(len, Math.floor(Number(end) || 0)));
    this.selectionStart = s;
    this.selectionEnd = e;
    this.selectionDirection = (dir === 'forward' || dir === 'backward') ? dir : 'none';
  }
  get parentElement() { return this.parentNode; }
  get nextSibling() {
    if (!this.parentNode || !Array.isArray(this.parentNode.children)) return null;
    const i = this.parentNode.children.indexOf(this);
    return i >= 0 && i + 1 < this.parentNode.children.length ? this.parentNode.children[i + 1] : null;
  }
  get textContent() { return this._textContent; }
  set textContent(v) {
    const el = this;
    this._textContent = String(v == null ? '' : v);
    this.children = [];
    this._textNode = this._textContent.length > 0 ? {
      nodeType: 3,
      get nodeValue() { return el._textContent; },
      set nodeValue(nv) { el._textContent = String(nv == null ? '' : nv); },
      get textContent() { return el._textContent; }
    } : null;
  }
  get childNodes() {
    if (this.children.length > 0) return this.children;
    return this._textNode ? [this._textNode] : [];
  }
  get firstChild() {
    if (this.children.length > 0) return this.children[0];
    return this._textNode || null;
  }
  setAttribute(k, v) {
    this.attrs.set(k, String(v));
    if (k === 'id') this.id = String(v);
  }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  removeAttribute(k) { this.attrs.delete(k); }
  _detachFromParent(node) {
    if (node.parentNode && Array.isArray(node.parentNode.children)) {
      const prevIdx = node.parentNode.children.indexOf(node);
      if (prevIdx >= 0) node.parentNode.children.splice(prevIdx, 1);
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
    this._textNode = null;
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(newChild, refNode) {
    if (refNode == null) return this.appendChild(newChild);
    const refIdx = this.children.indexOf(refNode);
    if (refIdx === -1) {
      const err = new Error("Failed to execute 'insertBefore' on 'Node': The node before which the new node is to be inserted is not a child of this node.");
      err.name = 'NotFoundError';
      throw err;
    }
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
  closest(sel) {
    let cur = this;
    while (cur) {
      if (sel === '.syki-ve' && String(cur.className || '').split(/\s+/).includes('syki-ve')) return cur;
      cur = cur.parentNode;
    }
    return null;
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

function createFakeEnv(opts) {
  const o = opts || {};
  const padTopPx = (typeof o.padTop === 'number' ? o.padTop : 16) + 'px';
  const padBottomPx = (typeof o.padBottom === 'number' ? o.padBottom : 16) + 'px';
  const padLeftPx = (typeof o.padLeft === 'number' ? o.padLeft : 8) + 'px';
  const padRightPx = (typeof o.padRight === 'number' ? o.padRight : 8) + 'px';
  const rafQueue = [];
  let rafSeq = 1;
  const winListeners = new Map();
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
        lineHeight: '22.4px',
        paddingTop: padTopPx,
        paddingBottom: padBottomPx,
        paddingLeft: padLeftPx,
        paddingRight: padRightPx,
        padding: `${padTopPx} ${padRightPx} ${padBottomPx} ${padLeftPx}`,
        tabSize: '4',
        fontStyle: 'normal',
        fontWeight: '400',
        fontFamily: 'monospace',
        letterSpacing: '0px',
        whiteSpace: 'pre-wrap',
        wordBreak: 'normal',
        overflowWrap: 'break-word'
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
    dispatchEvent(ev) {
      const arr = winListeners.get(ev.type);
      if (arr) {
        for (const fn of arr.slice()) fn(ev);
      }
      return !ev.defaultPrevented;
    }
  };
  const doc = {
    defaultView: win,
    activeElement: null,
    createElement(tag) { return new FakeElement(tag, doc); },
    createDocumentFragment() {
      const frag = new FakeElement('#document-fragment', doc);
      frag._isFragment = true;
      return frag;
    },
    createTextNode(txt) {
      const s = String(txt);
      return { nodeType: 3, nodeValue: s, textContent: s };
    },
    querySelector() { return null; }
  };
  const wrapper = new FakeElement('div', doc);
  const ta = new FakeElement('textarea', doc);
  ta.id = 'editor';
  ta.setAttribute('aria-describedby', 'stat-editor-exit-hint');
  ta.setAttribute('placeholder', 'Type markdown here...');
  wrapper.appendChild(ta);

  function flushRaf() {
    let count = 0;
    while (rafQueue.length > 0) {
      const item = rafQueue.shift();
      count++;
      item.cb(16);
    }
    return count;
  }

  return { win, doc, wrapper, ta, flushRaf, rafQueue };
}

// 1. LineBuffer unit tests
{
  const buf = new VirtualEditor.LineBuffer('alpha\r\nbeta\rgamma');
  assert.equal(buf.getLineCount(), 3);
  assert.equal(buf.getValue(), 'alpha\nbeta\ngamma');
  assert.deepEqual(buf.offsetToLineCol(0), { line: 0, col: 0 });
  assert.deepEqual(buf.offsetToLineCol(5), { line: 0, col: 5 });
  assert.deepEqual(buf.offsetToLineCol(6), { line: 1, col: 0 });
  assert.deepEqual(buf.offsetToLineCol(11), { line: 2, col: 0 });
  assert.equal(buf.lineColToOffset(2, 5), 16);

  buf.replaceRange(6, 10, 'BETA\nLINE2');
  assert.equal(buf.getLineCount(), 4);
  assert.equal(buf.getValue(), 'alpha\nBETA\nLINE2\ngamma');
  assert.equal(buf.slice(6, 16), 'BETA\nLINE2');

  // Large 5,000-line document splice
  const big = Array.from({ length: 5000 }, (_, i) => `Line ${i}`).join('\n');
  buf.setValue(big);
  assert.equal(buf.getLineCount(), 5000);
  const midOff = buf.lineColToOffset(2500, 0);
  assert.deepEqual(buf.offsetToLineCol(midOff), { line: 2500, col: 0 });
  buf.replaceRange(midOff, midOff, 'INSERTED\n');
  assert.equal(buf.getLineCount(), 5001);
  assert.equal(buf.getLine(2500), 'INSERTED');
  assert.equal(buf.getLine(2501), 'Line 2500');
}

// 2. Virtualized rendering bounds DOM line nodes to O(visible lines) on 3,000-line note
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  assert.ok(ed && ed.__sykiVirtualEditor, 'VirtualEditor.mount should return mounted host');
  assert.equal(ed.id, 'editor');
  assert.equal(ed.getAttribute('role'), null, 'Host div must not expose duplicate textbox role');
  assert.equal(ed.getAttribute('aria-multiline'), null, 'Host div must not duplicate aria-multiline');
  assert.equal(ed.getAttribute('aria-describedby'), null, 'aria-describedby must live on light-DOM inputEl, not host');
  assert.equal(ed.__sykiVirtualEditor.inputEl.getAttribute('aria-multiline'), 'true');
  assert.equal(ed.__sykiVirtualEditor.inputEl.getAttribute('aria-describedby'), 'stat-editor-exit-hint');
  assert.ok(ed.children.includes(ed.__sykiVirtualEditor.inputEl), 'inputEl must be mounted in light DOM inside host');
  env.flushRaf();

  const note3000 = Array.from({ length: 3000 }, (_, i) => `Row ${i}: markdown content`).join('\n');
  ed.value = note3000;
  env.flushRaf();

  const ve = ed.__sykiVirtualEditor;
  const maxExpectedPool = 20 + 2 * VirtualEditor.OVERSCAN_LINES + 2;
  assert.ok(ve._linePool.length <= maxExpectedPool, `Expected line pool <= ${maxExpectedPool}, got ${ve._linePool.length}`);
  assert.ok(ve._linePool.length >= 20, `Expected at least 20 visible line nodes, got ${ve._linePool.length}`);

  // Scroll to middle (line 1500) and verify recycling keeps pool bounded
  ed.scrollTop = Math.round(1500 * 22.4);
  env.flushRaf();
  assert.ok(ve._linePool.length <= maxExpectedPool, `Pool must stay bounded after scroll: ${ve._linePool.length}`);
  const renderedTexts = ve._linePool.filter((n) => !n._hidden).map((n) => n.textContent);
  assert.ok(renderedTexts.some((t) => t.startsWith('Row 1500:')), 'Middle line 1500 should be rendered after scroll');
}

// 3. Coalesced single-frame render across multiple mutations in one tick
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();

  let renders = 0;
  const ve = ed.__sykiVirtualEditor;
  const origRender = ve.renderNow.bind(ve);
  ve.renderNow = function () {
    renders++;
    return origRender();
  };

  ed.value = 'hello world';
  ed.setSelectionRange(5, 5);
  ed.applyTransaction(5, 5, ' beautiful', { dispatchInput: false });
  ed.applyTransaction(21, 21, '!', { dispatchInput: false });
  assert.equal(ed.value, 'hello beautiful world!');
  assert.equal(env.rafQueue.length, 1, 'Multiple edits in one tick should coalesce into 1 rAF');
  env.flushRaf();
  assert.equal(renders, 1, 'Only 1 render pass should execute');
}

// 4. BulkInsert.exec + TabUndoHistory integration via atomic transaction
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();

  const undo = TabUndoHistory.createManager({ now: () => 1000 });
  const initial = Array.from({ length: 100 }, (_, i) => `Base ${i}`).join('\n');
  ed.value = initial;
  undo.syncBaseline('tab-1', ed.value);

  const inputs = [];
  ed.addEventListener('input', (e) => {
    inputs.push(e);
    undo.record('tab-1', ed.value, {
      selBefore: ed.__sykiBulkInsertSelBefore,
      selAfter: { start: ed.selectionStart, end: ed.selectionEnd },
      atomic: !!ed.__sykiBulkInsertAtomic
    });
  });

  const pos = ed.value.indexOf('Base 50');
  ed.setSelectionRange(pos, pos);
  const payload = Array.from({ length: 1500 }, (_, i) => `Bulk ${i}`).join('\n') + '\n';
  const ok = BulkInsert.exec(ed, payload);
  assert.equal(ok, true);
  assert.equal(inputs.length, 1, 'BulkInsert.exec must emit exactly one input event');
  assert.equal(ed.__sykiVirtualEditor.buffer.getLineCount(), 1600);
  assert.equal(ed.__sykiBulkInsertAtomic, false, 'Atomic flag must be cleaned up');

  // Undo restores exact initial text in one step
  const undone = undo.undo('tab-1', ed.value);
  assert.ok(undone);
  assert.equal(undone.text, initial);
  ed.applyTransaction(undone.pos, undone.oldEnd, undone.replacement, {
    selAfter: { start: undone.selStart, end: undone.selEnd },
    dispatchInput: false
  });
  assert.equal(ed.value, initial);
  assert.equal(ed.selectionStart, pos);
}

// Helper to simulate native browser text insertion into the mirrored light-DOM <textarea>
function insertIntoInputEl(inputEl, text) {
  const s = typeof inputEl.selectionStart === 'number' ? inputEl.selectionStart : inputEl.value.length;
  const e = typeof inputEl.selectionEnd === 'number' ? inputEl.selectionEnd : s;
  inputEl.value = inputEl.value.slice(0, s) + text + inputEl.value.slice(e);
  const pos = s + text.length;
  inputEl.setSelectionRange(pos, pos, 'none');
}

// 5. Japanese IME composition lifecycle
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();

  ed.value = 'Hello ';
  ed.setSelectionRange(6, 6);
  const inputEl = ed.__sykiVirtualEditor.inputEl;

  let compStartSeen = false;
  let compEndData = null;
  ed.addEventListener('compositionstart', () => { compStartSeen = true; });
  ed.addEventListener('compositionend', (e) => { compEndData = e.data; });

  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  assert.equal(compStartSeen, true);

  inputEl.value = 'Hello にほんご';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'にほんご' }));
  env.flushRaf();
  assert.equal(ed.__sykiVirtualEditor._compText, 'にほんご');

  inputEl.value = 'Hello 日本語';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '日本語' }));
  assert.equal(compEndData, '日本語');
  assert.equal(ed.value, 'Hello 日本語');
  assert.equal(ed.selectionStart, 9);
  assert.equal(inputEl.value, 'Hello 日本語', 'Light-DOM inputEl must mirror committed text after compositionend');
  assert.equal(inputEl.selectionStart, 9);

  // 5a. WebView2/Blink: no trailing input after compositionend -> subsequent printable input must not be dropped
  insertIntoInputEl(inputEl, 'a');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'a' }));
  insertIntoInputEl(inputEl, 'b');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'b' }));
  assert.equal(ed.value, 'Hello 日本語ab');
  assert.equal(ed.selectionStart, 11);
  assert.equal(inputEl.value, 'Hello 日本語ab');
}

// Helper for IME composition tests 5b–5e
function mountHelloEditor() {
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();
  ed.value = 'Hello ';
  ed.setSelectionRange(6, 6);
  const ve = ed.__sykiVirtualEditor;
  return { env, ed, ve, inputEl: ve.inputEl };
}

function createCjkMeasureCtx() {
  return {
    font: '',
    measureText(s) {
      let w = 0;
      for (let i = 0; i < s.length; i++) {
        w += s.charCodeAt(i) > 0x2E7F ? 14 : 7;
      }
      return { width: w };
    }
  };
}

function withMeasureCanvas(env, ctx, fn) {
  const prevDoc = global.document;
  const prevHTMLCanvas = global.HTMLCanvasElement;
  const prevSharedCanvas = global.__sykiMeasureCanvas;
  global.document = env.doc;
  global.HTMLCanvasElement = function HTMLCanvasElement() {};
  global.__sykiMeasureCanvas = { doc: env.doc, ctx };
  try {
    return fn();
  } finally {
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
    if (prevHTMLCanvas === undefined) delete global.HTMLCanvasElement;
    else global.HTMLCanvasElement = prevHTMLCanvas;
    if (prevSharedCanvas === undefined) delete global.__sykiMeasureCanvas;
    else global.__sykiMeasureCanvas = prevSharedCanvas;
  }
}

// 5b. Canceled IME composition (empty data) followed by printable input
{
  const { ed, inputEl } = mountHelloEditor();

  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'Hello にほんご';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'にほんご' }));
  inputEl.value = 'Hello ';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '' }));
  assert.equal(ed.__sykiVirtualEditor._compDedupActive, false, 'Empty compositionend must not arm dedup guard');
  assert.equal(ed.value, 'Hello ');
  assert.equal(inputEl.value, 'Hello ');

  insertIntoInputEl(inputEl, 'a');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'a' }));
  assert.equal(ed.value, 'Hello a');
  assert.equal(ed.selectionStart, 7);
}

// 5c. Firefox same-turn trailing insertFromComposition & duplicate payload suppression
{
  const { ed, inputEl } = mountHelloEditor();

  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'Hello 日本語';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '日本語' }));
  assert.equal(ed.value, 'Hello 日本語');

  // Immediate same-turn trailing insertFromComposition must be suppressed
  inputEl.value = 'Hello 日本語';
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertFromComposition', data: '日本語' }));
  assert.equal(ed.value, 'Hello 日本語', 'Trailing insertFromComposition must not duplicate committed text');
  assert.equal(inputEl.value, 'Hello 日本語');

  // Follow-up printable input inserts normally
  insertIntoInputEl(inputEl, 'a');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'a' }));
  assert.equal(ed.value, 'Hello 日本語a');
  assert.equal(ed.selectionStart, 10);

  // Same-turn duplicate input without inputType matching lastCommitted is also suppressed
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'Hello 日本語a仮名';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '仮名' }));
  inputEl.value = 'Hello 日本語a仮名仮名';
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true }));
  assert.equal(ed.value, 'Hello 日本語a仮名', 'Trailing untyped duplicate input must not duplicate committed text');
  insertIntoInputEl(inputEl, 'z');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'z' }));
  assert.equal(ed.value, 'Hello 日本語a仮名z');
}

// 5d. Intermediate Enter / Backspace keydown and blur clear dedup guard
{
  const { ed, ve, inputEl } = mountHelloEditor();

  // Enter between compositionend and printable input
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'Hello 日本語';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '日本語' }));
  assert.equal(ve._compDedupActive, true);
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' }));
  assert.equal(ve._compDedupActive, false, 'Non-composing Enter keydown must clear dedup guard');
  insertIntoInputEl(inputEl, 'a');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'a' }));
  assert.equal(ed.value, 'Hello 日本語\na');

  // Backspace between compositionend and printable input
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'Hello 日本語\naテスト';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: 'テスト' }));
  assert.equal(ve._compDedupActive, true);
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Backspace' }));
  assert.equal(ve._compDedupActive, false, 'Non-composing Backspace keydown must clear dedup guard');
  insertIntoInputEl(inputEl, 'x');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'x' }));
  assert.equal(ed.value, 'Hello 日本語\naテスx');

  // Blur clears dedup guard immediately
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'Hello 日本語\naテスxあ';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: 'あ' }));
  assert.equal(ve._compDedupActive, true);
  inputEl.dispatchEvent(new FakeEvent('blur', { bubbles: false }));
  assert.equal(ve._compDedupActive, false, 'blur must clear dedup guard');
}

// 5e. Microtask clears dedup guard automatically after current event turn
{
  const { ed, ve, inputEl } = mountHelloEditor();

  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'Hello 日本語';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '日本語' }));
  assert.equal(ve._compDedupActive, true, 'Guard is armed synchronously on non-empty compositionend');

  queueMicrotask(() => {
    assert.equal(ve._compDedupActive, false, 'Guard must auto-clear in microtask after current turn');
    assert.equal(ve._compDedupText, '');
    insertIntoInputEl(inputEl, '!');
    inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: '!' }));
    assert.equal(ed.value, 'Hello 日本語!');
  });
}

// 5f. Chromium/WebView2 event ordering: compositionstart -> compositionupdate -> composing input -> compositionend -> direct input
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();

  const ve = ed.__sykiVirtualEditor;
  const inputEl = ve.inputEl;

  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = '日本語';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: '日本語' }));
  inputEl.dispatchEvent(new FakeEvent('input', {
    bubbles: true,
    composed: true,
    isComposing: true,
    inputType: 'insertCompositionText',
    data: '日本語'
  }));
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '日本語' }));
  insertIntoInputEl(inputEl, 'a');
  inputEl.dispatchEvent(new FakeEvent('input', {
    bubbles: true,
    isComposing: false,
    inputType: 'insertText',
    data: 'a'
  }));

  assert.equal(ed.value, '日本語a', 'Direct ASCII input immediately after WebView2 IME commit must not be dropped');
  assert.equal(inputEl.value, '日本語a', 'Light-DOM inputEl must mirror updated text after direct input');
}

// 5g. Escape cancel: hello + compositionstart + empty compositionend + direct '!'
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();

  ed.value = 'hello';
  ed.setSelectionRange(5, 5);
  const inputEl = ed.__sykiVirtualEditor.inputEl;

  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'hello';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '' }));
  insertIntoInputEl(inputEl, '!');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, isComposing: false, data: '!' }));

  assert.equal(ed.value, 'hello!', 'Direct input after empty compositionend cancel must insert cleanly');
  assert.equal(inputEl.value, 'hello!');
}

// 5h. Blur mid-composition (element blur, window blur, and host.value setter) resets state and restores caret
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();

  const ve = ed.__sykiVirtualEditor;
  const inputEl = ve.inputEl;

  ed.focus();
  env.flushRaf();
  assert.equal(ve.caretEl.style.display, '', 'Caret should be visible when focused and not composing');

  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'あ';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'あ' }));
  env.flushRaf();
  assert.equal(ve._isComposing, true);
  assert.equal(ve._compText, 'あ');
  assert.equal(ve.caretEl.style.display, 'none', 'Caret should hide during active composition');

  // Blur without compositionend
  inputEl.dispatchEvent(new FakeEvent('blur', { bubbles: false }));
  assert.equal(ve._isComposing, false, 'blur must reset _isComposing');
  assert.equal(ve._compText, '', 'blur must reset _compText');
  assert.equal(inputEl.value, '', 'blur must resync inputEl.value to empty buffer');

  // Refocus recovers caret visibility and direct typing works
  ed.focus();
  env.flushRaf();
  assert.equal(ve.caretEl.style.display, '', 'Caret visibility must recover on refocus after mid-composition blur');
  insertIntoInputEl(inputEl, 'x');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, isComposing: false, inputType: 'insertText', data: 'x' }));
  assert.equal(ed.value, 'x');

  // Programmatic host.value setter mid-composition resets composition state
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'xい';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'い' }));
  assert.equal(ve._isComposing, true);
  ed.value = 'replaced';
  assert.equal(ve._isComposing, false, 'host.value setter must reset _isComposing');
  assert.equal(ve._compText, '', 'host.value setter must reset _compText');
  assert.equal(inputEl.value, 'replaced', 'host.value setter must resync inputEl.value to new buffer');
  assert.equal(ed.value, 'replaced');

  // Window blur mid-composition also resets composition state
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'replacedう';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'う' }));
  ve._onWindowBlur();
  assert.equal(ve._isComposing, false, 'window blur must reset _isComposing');
  assert.equal(ve._compText, '', 'window blur must reset _compText');
  assert.equal(inputEl.value, 'replaced', 'window blur must resync inputEl.value to buffer');
}

// 5h-2. Stale compositionend after blur, window blur, or host.value assignment is suppressed
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();

  const ve = ed.__sykiVirtualEditor;
  const inputEl = ve.inputEl;

  let bubbledCompEnd = 0;
  let bubbledInput = 0;
  ed.addEventListener('compositionend', () => { bubbledCompEnd++; });
  ed.addEventListener('input', () => { bubbledInput++; });

  // (a) Late non-empty compositionend after element blur
  ed.value = 'hello world';
  ed.setSelectionRange(11, 11);
  ed.focus();
  env.flushRaf();
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'hello worldあ';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'あ' }));
  inputEl.dispatchEvent(new FakeEvent('blur', { bubbles: false }));

  // Simulate WebView2 writing late text right before stale compositionend
  inputEl.value = 'hello worldあ';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: 'あ' }));
  assert.equal(ed.value, 'hello world', 'Stale compositionend after blur must not corrupt offset 0');
  assert.equal(ed.selectionStart, 11, 'Stale compositionend after blur must not jump caret');
  assert.equal(ed.selectionEnd, 11);
  assert.equal(inputEl.value, 'hello world', 'Stale compositionend after blur must resync inputEl.value');
  assert.equal(bubbledCompEnd, 0, 'Stale compositionend after blur must not bubble to host');

  // Trailing input event after suppressed stale compositionend must be a no-op
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, isComposing: false, inputType: 'insertCompositionText', data: 'あ' }));
  assert.equal(ed.value, 'hello world', 'Trailing input after suppressed compositionend must not mutate buffer');
  assert.equal(bubbledInput, 0, 'Trailing input after suppressed compositionend must not emit host input');

  // (b) Late non-empty compositionend after window blur
  ed.focus();
  ed.setSelectionRange(5, 5);
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'helloい world';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'い' }));
  ve._onWindowBlur();

  inputEl.value = 'helloい world';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: 'い' }));
  assert.equal(ed.value, 'hello world', 'Stale compositionend after window blur must not corrupt offset 0');
  assert.equal(ed.selectionStart, 5, 'Stale compositionend after window blur must preserve selection');
  assert.equal(ed.selectionEnd, 5);
  assert.equal(inputEl.value, 'hello world', 'Stale compositionend after window blur must resync inputEl.value');
  assert.equal(bubbledCompEnd, 0, 'Stale compositionend after window blur must not bubble to host');

  // (c) Late non-empty compositionend after programmatic host.value assignment
  ed.focus();
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'helloう world';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'う' }));
  ed.value = 'switched tab';
  assert.equal(ed.selectionStart, 12);

  inputEl.value = 'switched tabう';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: 'う' }));
  assert.equal(ed.value, 'switched tab', 'Stale compositionend after host.value assignment must not corrupt offset 0');
  assert.equal(ed.selectionStart, 12, 'Stale compositionend after host.value assignment must preserve selection');
  assert.equal(ed.selectionEnd, 12);
  assert.equal(inputEl.value, 'switched tab', 'Stale compositionend after host.value assignment must resync inputEl.value');
  assert.equal(bubbledCompEnd, 0, 'Stale compositionend after host.value assignment must not bubble to host');

  // (d) Late empty compositionend after blur must not jump caret to 0
  ed.value = 'abcdef';
  ed.setSelectionRange(4, 4);
  ed.focus();
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'abcdえef';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'え' }));
  inputEl.dispatchEvent(new FakeEvent('blur', { bubbles: false }));

  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '' }));
  assert.equal(ed.value, 'abcdef', 'Stale empty compositionend after blur must not mutate buffer');
  assert.equal(ed.selectionStart, 4, 'Stale empty compositionend after blur must not jump caret to 0');
  assert.equal(ed.selectionEnd, 4);
  assert.equal(bubbledCompEnd, 0, 'Stale empty compositionend after blur must not bubble to host');

  // (e) Normal active composition still commits and bubbles normally
  ed.focus();
  ed.setSelectionRange(6, 6);
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'abcdef漢';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: '漢' }));
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '漢' }));
  assert.equal(ed.value, 'abcdef漢', 'Active compositionend must still commit text normally');
  assert.equal(ed.selectionStart, 7);
  assert.equal(bubbledCompEnd, 1, 'Active compositionend must still bubble to host');
}

// 5h-3. compositionreset event, read-only isComposing, post-reset typing, and app.js state synchronization
{
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const { extractFunctionSource } = require('../../tests/helpers/source_extract.js');

  assert.equal(VirtualEditor.COMPOSITION_RESET_EVENT, 'compositionreset');

  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();
  const ve = ed.__sykiVirtualEditor;
  const inputEl = ve.inputEl;

  // Read-only isComposing getter on both VirtualEditorInstance and host
  assert.equal(ve.isComposing, false);
  assert.equal(ed.isComposing, false);
  const instDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ve), 'isComposing');
  const hostDesc = Object.getOwnPropertyDescriptor(ed, 'isComposing');
  assert.equal(typeof instDesc.get, 'function');
  assert.equal(instDesc.set, undefined, 'VirtualEditorInstance.isComposing must be read-only');
  assert.equal(typeof hostDesc.get, 'function');
  assert.equal(hostDesc.set, undefined, 'host.isComposing must be read-only');

  const resetSnapshots = [];
  let bubbledCompEnd = 0;
  ed.addEventListener('compositionreset', () => {
    resetSnapshots.push({
      veComposing: ve.isComposing,
      hostComposing: ed.isComposing,
      value: ed.value
    });
  });
  ed.addEventListener('compositionend', () => { bubbledCompEnd++; });

  // Assigning host.value when NOT composing must stay silent
  ed.value = 'initial text';
  assert.equal(resetSnapshots.length, 0, 'host.value assignment while not composing must not emit compositionreset');

  // Assigning host.value DURING active IME composition emits compositionreset once
  ed.focus();
  ed.setSelectionRange(12, 12);
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  assert.equal(ve.isComposing, true);
  assert.equal(ed.isComposing, true);
  inputEl.value = 'initial textにほんご';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'にほんご' }));

  ed.value = 'tab 2 content';
  assert.equal(ve.isComposing, false);
  assert.equal(ed.isComposing, false);
  assert.equal(resetSnapshots.length, 1, 'host.value assignment during active composition must emit compositionreset once');
  assert.deepEqual(resetSnapshots[0], {
    veComposing: false,
    hostComposing: false,
    value: 'tab 2 content'
  });

  // Late compositionend after host.value reset remains suppressed and emits no extra reset
  inputEl.value = 'tab 2 content日本語';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '日本語' }));
  assert.equal(ed.value, 'tab 2 content', 'Late compositionend after reset must not commit stale text');
  assert.equal(bubbledCompEnd, 0, 'Late compositionend after reset must not bubble to host');
  assert.equal(resetSnapshots.length, 1, 'Late compositionend must not emit another compositionreset');

  // Post-reset typing works immediately without blur/refocus
  insertIntoInputEl(inputEl, '!');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, isComposing: false, inputType: 'insertText', data: '!' }));
  assert.equal(ed.value, 'tab 2 content!', 'Post-reset typing must update buffer immediately');

  // Verify app.js shared helper and primary/secondary compositionreset wiring end-to-end
  const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const clearFnSrc = extractFunctionSource(appSrc, 'function clearCompositionState(');
  const undoKeydownSrc = extractFunctionSource(appSrc, 'function handleUndoRedoKeydown(');
  assert.ok(
    appSrc.includes("editorEl.addEventListener('compositionreset'"),
    'app.js must bind compositionreset on editorEl'
  );
  assert.ok(
    appSrc.includes("editorSecondary.addEventListener('compositionreset'"),
    'app.js must bind compositionreset on editorSecondary'
  );

  const envPrimary = createFakeEnv();
  const envSecondary = createFakeEnv();
  envSecondary.ta.id = 'editor-secondary';
  const primaryEd = VirtualEditor.mount(envPrimary.ta);
  const secondaryEd = VirtualEditor.mount(envSecondary.ta);
  envPrimary.flushRaf();
  envSecondary.flushRaf();

  const undoMgr = TabUndoHistory.createManager({ now: () => 1000 });
  const tabs = new Map([
    ['tab-1', { id: 'tab-1', content: 'tab 1' }],
    ['tab-2', { id: 'tab-2', content: 'tab 2' }]
  ]);
  let activeTabId = 'tab-1';
  let secondaryTabId = 'tab-2';
  primaryEd.value = 'tab 1';
  secondaryEd.value = 'tab 2';
  undoMgr.syncBaseline('tab-1', 'tab 1');
  undoMgr.syncBaseline('tab-2', 'tab 2');

  const sandbox = {
    editorEl: primaryEd,
    editorSecondary: secondaryEd,
    tabUndoHistory: undoMgr,
    pendingCompositionSnap: new WeakMap(),
    isComposing: false,
    inputHandledPrimary: 0,
    inputHandledSecondary: 0,
    undoCalls: [],
    applyTabUndoRedo(editor, mode) {
      sandbox.undoCalls.push({ editor, mode });
    },
    getTab(id) { return tabs.get(id); },
    getActiveTabId() { return activeTabId; },
    getSecondaryTabId() { return secondaryTabId; }
  };
  vm.createContext(sandbox);
  vm.runInContext(`
    ${clearFnSrc}
    ${undoKeydownSrc}
    editorEl.addEventListener('compositionstart', () => {
      isComposing = true;
      pendingCompositionSnap.set(editorEl, { text: editorEl.value, sel: { start: editorEl.selectionStart, end: editorEl.selectionEnd } });
    });
    editorEl.addEventListener('compositionreset', () => {
      clearCompositionState(editorEl);
    });
    editorEl.addEventListener('input', () => {
      if (isComposing) return;
      inputHandledPrimary++;
      getTab(getActiveTabId()).content = editorEl.value;
    });
    editorSecondary.addEventListener('compositionstart', () => {
      isComposing = true;
      pendingCompositionSnap.set(editorSecondary, { text: editorSecondary.value, sel: { start: editorSecondary.selectionStart, end: editorSecondary.selectionEnd } });
    });
    editorSecondary.addEventListener('compositionreset', () => {
      clearCompositionState(editorSecondary);
    });
    editorSecondary.addEventListener('input', () => {
      if (isComposing) return;
      inputHandledSecondary++;
      getTab(getSecondaryTabId()).content = editorSecondary.value;
    });
    function getIsComposing() { return isComposing; }
  `, sandbox);

  // Primary editor: active IME composition -> programmatic tab switch -> late compositionend -> type + Ctrl+Z
  const pInput = primaryEd.__sykiVirtualEditor.inputEl;
  primaryEd.focus();
  pInput.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  pInput.value = 'tab 1あ';
  pInput.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'あ' }));
  assert.equal(sandbox.getIsComposing(), true);
  assert.equal(sandbox.pendingCompositionSnap.has(primaryEd), true);

  activeTabId = 'tab-2';
  primaryEd.value = 'tab 2';
  assert.equal(sandbox.getIsComposing(), false, 'Primary compositionreset must clear isComposing');
  assert.equal(sandbox.pendingCompositionSnap.has(primaryEd), false, 'Primary compositionreset must clear pendingCompositionSnap');

  pInput.value = 'tab 2あ';
  pInput.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: 'あ' }));
  assert.equal(primaryEd.value, 'tab 2');
  assert.equal(undoMgr.canUndo('tab-2'), false, 'Aborted composition must not record bogus undo entry');

  insertIntoInputEl(pInput, 'X');
  pInput.dispatchEvent(new FakeEvent('input', { bubbles: true, isComposing: false, inputType: 'insertText', data: 'X' }));
  assert.equal(sandbox.inputHandledPrimary, 1, 'Subsequent primary input must not be dropped');
  assert.equal(tabs.get('tab-2').content, 'tab 2X', 'tab.content must sync after compositionreset');

  const ctrlZ = new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'z', ctrlKey: true });
  assert.equal(sandbox.handleUndoRedoKeydown(primaryEd, ctrlZ), true, 'Ctrl+Z must be allowed immediately after compositionreset');
  assert.equal(sandbox.undoCalls.length, 1);

  // Secondary editor: active IME composition -> programmatic refresh -> late compositionend -> type + Ctrl+Z
  const sInput = secondaryEd.__sykiVirtualEditor.inputEl;
  secondaryEd.focus();
  sInput.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  sInput.value = 'tab 2い';
  sInput.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'い' }));
  assert.equal(sandbox.getIsComposing(), true);
  assert.equal(sandbox.pendingCompositionSnap.has(secondaryEd), true);

  secondaryEd.value = 'refreshed secondary';
  assert.equal(sandbox.getIsComposing(), false, 'Secondary compositionreset must clear isComposing');
  assert.equal(sandbox.pendingCompositionSnap.has(secondaryEd), false, 'Secondary compositionreset must clear pendingCompositionSnap');

  sInput.value = 'refreshed secondaryい';
  sInput.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: 'い' }));
  assert.equal(secondaryEd.value, 'refreshed secondary');

  insertIntoInputEl(sInput, 'Y');
  sInput.dispatchEvent(new FakeEvent('input', { bubbles: true, isComposing: false, inputType: 'insertText', data: 'Y' }));
  assert.equal(sandbox.inputHandledSecondary, 1, 'Subsequent secondary input must not be dropped');
  assert.equal(tabs.get('tab-2').content, 'refreshed secondaryY');

  const ctrlZSec = new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'z', ctrlKey: true });
  assert.equal(sandbox.handleUndoRedoKeydown(secondaryEd, ctrlZSec), true, 'Secondary Ctrl+Z must be allowed immediately after compositionreset');
  assert.equal(sandbox.undoCalls.length, 2);
}

// 5h-4. Programmatic applyTransaction / host.setRangeText and host mousedown abort active IME composition
{
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const { extractFunctionSource } = require('../../tests/helpers/source_extract.js');

  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();
  const ve = ed.__sykiVirtualEditor;
  const inputEl = ve.inputEl;

  const resetEvents = [];
  let bubbledCompEnd = 0;
  ed.addEventListener('compositionreset', () => {
    resetEvents.push({
      veComposing: ve.isComposing,
      hostComposing: ed.isComposing,
      value: ed.value,
      inputVal: inputEl.value,
      selStart: ed.selectionStart,
      selEnd: ed.selectionEnd
    });
  });
  ed.addEventListener('compositionend', () => { bubbledCompEnd++; });

  // (a) applyTransaction (e.g., split-view mirrorEditorText with selectMode: 'preserve') during active IME composition
  ed.value = 'alpha beta';
  ed.setSelectionRange(10, 10);
  ed.focus();
  env.flushRaf();

  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'alpha betaにほん';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'にほん' }));
  assert.equal(ve._isComposing, true);
  assert.equal(ve._compStart, 10);
  assert.equal(ve._compEnd, 10);

  // Prefix edit shifts document offsets while composing
  ed.applyTransaction(0, 0, 'PREFIX ', { selectMode: 'preserve', dispatchInput: false });
  assert.equal(ve._isComposing, false, 'applyTransaction must reset _isComposing');
  assert.equal(ed.isComposing, false);
  assert.equal(ve._compStart, 0, 'applyTransaction must clear _compStart');
  assert.equal(ve._compEnd, 0, 'applyTransaction must clear _compEnd');
  assert.equal(ve._compText, '', 'applyTransaction must clear _compText');
  assert.equal(ed.value, 'PREFIX alpha beta');
  assert.equal(ed.selectionStart, 17, 'selectMode preserve must map selection across prefix edit');
  assert.equal(ed.selectionEnd, 17);
  assert.equal(inputEl.value, 'PREFIX alpha beta', 'inputEl.value must resync to updated buffer after applyTransaction');
  assert.equal(resetEvents.length, 1, 'applyTransaction during active composition must emit compositionreset once');
  assert.deepEqual(resetEvents[0], {
    veComposing: false,
    hostComposing: false,
    value: 'PREFIX alpha beta',
    inputVal: 'PREFIX alpha beta',
    selStart: 17,
    selEnd: 17
  });

  // Late compositionend must be ignored instead of splicing at stale offset 10
  inputEl.value = 'PREFIX alpha beta日本';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '日本' }));
  assert.equal(ed.value, 'PREFIX alpha beta', 'Late compositionend after applyTransaction must not corrupt buffer');
  assert.equal(ed.selectionStart, 17);
  assert.equal(inputEl.value, 'PREFIX alpha beta');
  assert.equal(bubbledCompEnd, 0, 'Late compositionend after applyTransaction must not bubble');
  assert.equal(resetEvents.length, 1);

  // Subsequent typing works cleanly after applyTransaction reset
  insertIntoInputEl(inputEl, '!');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, isComposing: false, inputType: 'insertText', data: '!' }));
  assert.equal(ed.value, 'PREFIX alpha beta!');

  // (b) host.setRangeText during active IME composition
  ed.value = 'hello world';
  ed.setSelectionRange(11, 11);
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'hello worldかな';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'かな' }));
  assert.equal(ve._isComposing, true);

  ed.setRangeText('NEW ', 0, 0, 'preserve');
  assert.equal(ve._isComposing, false, 'host.setRangeText must reset _isComposing');
  assert.equal(ed.value, 'NEW hello world');
  assert.equal(ed.selectionStart, 15);
  assert.equal(inputEl.value, 'NEW hello world', 'inputEl.value must resync after host.setRangeText');
  assert.equal(resetEvents.length, 2, 'host.setRangeText during active composition must emit compositionreset');

  inputEl.value = 'NEW hello world仮名';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '仮名' }));
  assert.equal(ed.value, 'NEW hello world', 'Late compositionend after host.setRangeText must not corrupt buffer');
  assert.equal(bubbledCompEnd, 0);

  // (c) host mousedown during active IME composition resets state, moves selection & candidate anchor, ignores trailing compositionend
  ed.value = 'first line\nsecond line';
  ed.setSelectionRange(22, 22);
  ed.focus();
  env.flushRaf();

  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'first line\nsecond lineかんじ';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'かんじ' }));
  env.flushRaf();
  assert.equal(ve._isComposing, true);
  assert.equal(ve.caretEl.style.display, 'none', 'Caret should hide during active composition');
  const transformBeforeClick = inputEl.style.transform;

  // Click near start of line 0 (offset 0)
  const clickCoords = ve.getCharPixelCoords(0);
  const mdEv = new FakeEvent('mousedown', { button: 0, detail: 1, clientX: clickCoords.left, clientY: clickCoords.top, cancelable: true });
  ed.dispatchEvent(mdEv);
  env.win.dispatchEvent(new FakeEvent('mouseup', {}));
  env.flushRaf();

  assert.equal(ve._isComposing, false, 'mousedown must reset _isComposing');
  assert.equal(ve._compStart, 0);
  assert.equal(ve._compEnd, 0);
  assert.equal(ve._compText, '');
  assert.equal(resetEvents.length, 3, 'mousedown during active composition must emit compositionreset');
  assert.equal(ed.selectionStart, 0, 'mousedown must move selectionStart to clicked offset');
  assert.equal(ed.selectionEnd, 0, 'mousedown must move selectionEnd to clicked offset');
  assert.equal(inputEl.value, 'first line\nsecond line', 'mousedown must resync inputEl.value to buffer');
  assert.equal(inputEl.selectionStart, 0, 'mousedown must sync inputEl.selectionStart to clicked offset');
  assert.equal(ve.caretEl.style.display, '', 'Caret visibility must recover after mousedown composition reset');
  const expectedTransform = 'translate3d(' + clickCoords.left + 'px,' + clickCoords.top + 'px,0)';
  assert.equal(inputEl.style.transform, expectedTransform, 'inputEl.style.transform must move to clicked offset');
  assert.notEqual(inputEl.style.transform, transformBeforeClick, 'Candidate anchor must move away from old composition offset');

  // Trailing compositionend after click must be ignored
  inputEl.value = 'first line\nsecond line漢字';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '漢字' }));
  assert.equal(ed.value, 'first line\nsecond line', 'Trailing compositionend after mousedown must not mutate buffer');
  assert.equal(ed.selectionStart, 0);
  assert.equal(inputEl.value, 'first line\nsecond line');
  assert.equal(bubbledCompEnd, 0);

  // Clicking when NOT composing must not emit compositionreset
  ed.dispatchEvent(new FakeEvent('mousedown', { button: 0, detail: 1, clientX: clickCoords.left, clientY: clickCoords.top, cancelable: true }));
  env.win.dispatchEvent(new FakeEvent('mouseup', {}));
  assert.equal(resetEvents.length, 3, 'mousedown while not composing must not emit compositionreset');

  // (d) Normal compositionend commit still succeeds without emitting compositionreset
  ed.setSelectionRange(5, 5);
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'first日本語 line\nsecond line';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: '日本語' }));
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '日本語' }));
  assert.equal(ed.value, 'first日本語 line\nsecond line', 'Normal compositionend must commit cleanly');
  assert.equal(ed.selectionStart, 8);
  assert.equal(resetEvents.length, 3, 'Normal compositionend commit must NOT emit compositionreset');
  assert.equal(bubbledCompEnd, 1, 'Normal compositionend must still bubble to host');

  // (e) app.js pendingCompositionSnap and isComposing stay synchronized on applyTransaction and mousedown
  const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const clearFnSrc = extractFunctionSource(appSrc, 'function clearCompositionState(');
  const envApp = createFakeEnv();
  const appEd = VirtualEditor.mount(envApp.ta);
  envApp.flushRaf();
  const appVe = appEd.__sykiVirtualEditor;
  const appInput = appVe.inputEl;
  appEd.value = 'hello';
  appEd.setSelectionRange(5, 5);
  appEd.focus();
  envApp.flushRaf();

  const appSandbox = {
    editorEl: appEd,
    editorSecondary: null,
    pendingCompositionSnap: new WeakMap(),
    isComposing: false
  };
  vm.createContext(appSandbox);
  vm.runInContext(`
    ${clearFnSrc}
    editorEl.addEventListener('compositionstart', () => {
      isComposing = true;
      pendingCompositionSnap.set(editorEl, { text: editorEl.value, sel: { start: editorEl.selectionStart, end: editorEl.selectionEnd } });
    });
    editorEl.addEventListener('compositionreset', () => {
      clearCompositionState(editorEl);
    });
    function getIsComposing() { return isComposing; }
  `, appSandbox);

  // Abort via applyTransaction
  appInput.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  appInput.value = 'helloあ';
  appInput.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'あ' }));
  assert.equal(appSandbox.getIsComposing(), true);
  assert.equal(appSandbox.pendingCompositionSnap.has(appEd), true);

  appEd.applyTransaction(0, 0, '>> ', { selectMode: 'preserve', dispatchInput: false });
  assert.equal(appSandbox.getIsComposing(), false, 'app.js isComposing must clear on applyTransaction compositionreset');
  assert.equal(appSandbox.pendingCompositionSnap.has(appEd), false, 'app.js pendingCompositionSnap must clear on applyTransaction compositionreset');

  // Abort via mousedown
  appInput.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  appInput.value = '>> helloい';
  appInput.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'い' }));
  assert.equal(appSandbox.getIsComposing(), true);
  assert.equal(appSandbox.pendingCompositionSnap.has(appEd), true);

  const appCoords = appVe.getCharPixelCoords(0);
  appEd.dispatchEvent(new FakeEvent('mousedown', { button: 0, detail: 1, clientX: appCoords.left, clientY: appCoords.top, cancelable: true }));
  envApp.win.dispatchEvent(new FakeEvent('mouseup', {}));
  assert.equal(appSandbox.getIsComposing(), false, 'app.js isComposing must clear on mousedown compositionreset');
  assert.equal(appSandbox.pendingCompositionSnap.has(appEd), false, 'app.js pendingCompositionSnap must clear on mousedown compositionreset');
}

// 5i. Native keydown IME guard (e.isComposing and e.keyCode === 229) when ve._isComposing is false
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();

  ed.value = 'abc';
  ed.setSelectionRange(3, 3);
  const ve = ed.__sykiVirtualEditor;
  const inputEl = ve.inputEl;
  assert.equal(ve._isComposing, false);

  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', isComposing: true }));
  assert.equal(ed.value, 'abc', 'Enter with isComposing: true must be ignored');
  assert.equal(ed.selectionStart, 3);

  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Backspace', isComposing: true }));
  assert.equal(ed.value, 'abc', 'Backspace with isComposing: true must be ignored');
  assert.equal(ed.selectionStart, 3);

  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', keyCode: 229 }));
  assert.equal(ed.value, 'abc', 'Enter with keyCode 229 must be ignored');
  assert.equal(ed.selectionStart, 3);

  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Backspace', keyCode: 229 }));
  assert.equal(ed.value, 'abc', 'Backspace with keyCode 229 must be ignored');
  assert.equal(ed.selectionStart, 3);
}

// 5j. Shadow DOM isolation: composing input events must never bubble to host or document
{
  const env = createFakeEnv();
  const origCreate = env.doc.createElement.bind(env.doc);
  env.doc.listeners = new Map();
  env.doc.addEventListener = function (type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  };
  env.wrapper.parentNode = env.doc;
  env.doc.createElement = function (tag) {
    const el = origCreate(tag);
    if (String(tag).toLowerCase() === 'div') {
      el.attachShadow = function () {
        const sr = origCreate('shadow-root');
        sr.parentNode = el; // Simulate composed: true bubbling across open Shadow DOM boundary
        el.shadowRoot = sr;
        return sr;
      };
    }
    return el;
  };

  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();
  const ve = ed.__sykiVirtualEditor;
  const inputEl = ve.inputEl;

  let hostInputs = 0;
  let docInputs = 0;
  ed.addEventListener('input', () => { hostInputs++; });
  env.doc.addEventListener('input', () => { docInputs++; });

  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'にほんご';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'にほんご' }));
  inputEl.dispatchEvent(new FakeEvent('input', {
    bubbles: true,
    composed: true,
    isComposing: true,
    inputType: 'insertCompositionText',
    data: 'にほんご'
  }));

  assert.equal(hostInputs, 0, 'Composing input event must not leak to Shadow DOM host');
  assert.equal(docInputs, 0, 'Composing input event must not leak to document');

  // Even when ve._isComposing is false, an input event with e.isComposing === true must be stopped and ignored
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '' }));
  inputEl.value = 'か';
  inputEl.dispatchEvent(new FakeEvent('input', {
    bubbles: true,
    composed: true,
    isComposing: true,
    inputType: 'insertCompositionText',
    data: 'か'
  }));
  assert.equal(hostInputs, 0, 'Event with e.isComposing === true must not leak to host');
  assert.equal(docInputs, 0, 'Event with e.isComposing === true must not leak to document');
  assert.equal(ed.value, '', 'Event with e.isComposing === true must not mutate buffer');
}

// 5k. Scrolled-away viewport reveals active IME caret on compositionstart and compositionupdate
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();

  const ve = ed.__sykiVirtualEditor;
  const inputEl = ve.inputEl;
  ed.value = Array.from({ length: 100 }, (_, i) => `Line ${i}`).join('\n');
  ed.setSelectionRange(0, 0);
  env.flushRaf();

  ed.scrollTop = 1000;
  env.flushRaf();
  assert.ok(ed.scrollTop > 0);

  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  assert.equal(ve._pendingEnsureCaret, true, 'compositionstart must request ensureCaretVisible');
  env.flushRaf();
  assert.equal(ed.scrollTop, 0, 'compositionstart must scroll caret into view');

  ed.scrollTop = 1000;
  env.flushRaf();
  assert.ok(ed.scrollTop > 0);

  inputEl.value = 'あ';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'あ' }));
  assert.equal(ve._pendingEnsureCaret, true, 'compositionupdate must request ensureCaretVisible');
  env.flushRaf();
  assert.equal(ed.scrollTop, 0, 'compositionupdate must scroll caret into view');
}

// 6. Focus/blur forwarding and keyboard Backspace/Enter/Arrow navigation
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();

  let focused = false;
  let blurred = false;
  ed.addEventListener('focus', () => { focused = true; });
  ed.addEventListener('blur', () => { blurred = true; });

  ed.focus();
  assert.equal(focused, true);
  assert.equal(env.doc.activeElement, ed.__sykiVirtualEditor.inputEl);

  ed.value = 'abc';
  ed.setSelectionRange(3, 3);
  const inputEl = ed.__sykiVirtualEditor.inputEl;
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Backspace' }));
  assert.equal(ed.value, 'ab');
  assert.equal(ed.selectionStart, 2);

  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' }));
  assert.equal(ed.value, 'ab\n');
  assert.equal(ed.selectionStart, 3);

  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowUp' }));
  assert.equal(ed.selectionStart, 0);

  ed.blur();
  assert.equal(blurred, true);
}

// 7. Light-DOM mounting (no Shadow DOM) & LayoutUnit spacer rounding
{
  const env = createFakeEnv();
  const origCreate = env.doc.createElement.bind(env.doc);
  let attachShadowCalled = false;
  env.doc.createElement = function (tag) {
    const el = origCreate(tag);
    if (String(tag).toLowerCase() === 'div') {
      el.attachShadow = function () {
        attachShadowCalled = true;
        throw new Error('attachShadow must not be called');
      };
    }
    return el;
  };

  let receivedMaxChars = null;
  const prevLineGutter = global.LineGutter;
  global.LineGutter = {
    rowsFor(_host, maxChars) {
      receivedMaxChars = maxChars;
      const lineCount = _host.value.split('\n').length;
      return new Uint32Array(lineCount).fill(1);
    }
  };
  try {
    const ed = VirtualEditor.mount(env.ta);
    env.flushRaf();
    assert.equal(attachShadowCalled, false, 'VirtualEditor must not attach a ShadowRoot');
    assert.equal(ed.__sykiVirtualEditor._shadowRoot, null, '_shadowRoot must be null in light-DOM mode');
    assert.equal(ed.getAttribute('tabindex'), null, 'host omits tabindex so only native textarea is focusable');
    assert.ok(ed.children.includes(ed.__sykiVirtualEditor.inputEl), 'native inputEl is mounted directly in light DOM');
    assert.equal(receivedMaxChars, 150000, 'LineGutter.rowsFor receives 150000 maxChars limit');

    // Verify 200 lines at Blink 1/64px quantized line-height (22.390625px) uses exact float spacer & Math.round scrollHeight
    ed.value = Array.from({ length: 200 }, (_, i) => 'Line ' + i).join('\n');
    env.flushRaf();
    const expectedH = 200 * (Math.floor(22.4 * 64) / 64); // 4478.125
    assert.equal(ed.__sykiVirtualEditor.spacerEl.style.height, expectedH + 'px');
    assert.equal(ed.scrollHeight, Math.round(expectedH + 32)); // + 16px padTop + 16px padBottom
  } finally {
    if (prevLineGutter === undefined) delete global.LineGutter;
    else global.LineGutter = prevLineGutter;
  }
}

// 8. Keyed line recycling preserves DOM identity & onViewportChange + inline links
{
  const env = createFakeEnv();
  const prevFA = global.FileAnchor;
  global.FileAnchor = {
    scanLinks(text) {
      const out = [];
      const re = /(!)?\[([^\]]*)\]\(([^)]+)\)/g;
      let m;
      while ((m = re.exec(text))) {
        out.push({ start: m.index, end: m.index + m[0].length, label: m[2], target: m[3], isImage: !!m[1], remote: /^https?:/i.test(m[3]) });
      }
      return out;
    },
    segmentText: require('./file_anchor.js').segmentText
  };
  try {
    const ed = VirtualEditor.mount(env.ta);
    const ve = ed.__sykiVirtualEditor;
    const vpUpdates = [];
    ve.onViewportChange((vp) => vpUpdates.push(vp));

    const lines = Array.from({ length: 200 }, (_, i) => {
      if (i === 10) return 'Check [spec](./spec.md) and ![pic](./img.png)';
      return `Line ${i}: body`;
    });
    ed.value = lines.join('\n');
    env.flushRaf();

    assert.ok(vpUpdates.length >= 1, 'onViewportChange should fire on render');
    const firstVp = vpUpdates[vpUpdates.length - 1];
    assert.equal(firstVp.firstLine, 0);
    assert.equal(firstVp.lineCount, 200);

    // Inline link spans rendered inside line 10
    const visibleSpans = ve.getVisibleLinkSpans();
    assert.equal(visibleSpans.length, 2, 'Line 10 should render 2 inline link spans');
    assert.equal(visibleSpans[0].el.className, 'lnk');
    assert.equal(visibleSpans[1].el.className, 'lnk lnk-img');

    // Capture DOM node identity for line 15 before scrolling by 3 lines
    const line15Before = ve._activeLines.get(15);
    assert.ok(line15Before, 'Line 15 should be active before scroll');
    let textSetCount = 0;
    const origDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(line15Before), 'textContent');
    Object.defineProperty(line15Before, 'textContent', {
      get() { return origDesc.get.call(this); },
      set(v) { textSetCount++; origDesc.set.call(this, v); }
    });

    ed.scrollTop = Math.round(3 * 22.4);
    env.flushRaf();

    const line15After = ve._activeLines.get(15);
    assert.strictEqual(line15After, line15Before, 'Unchanged visible line 15 must retain identical DOM node after scroll');
    assert.equal(textSetCount, 0, 'Unchanged visible line 15 must not rewrite textContent on scroll');
  } finally {
    if (prevFA === undefined) delete global.FileAnchor;
    else global.FileAnchor = prevFA;
  }
}

// 9. Deferred ensureCaretVisible, cached scrollTop, skipped redundant style writes, and zero-join read/delta helpers
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();

  const ve = ed.__sykiVirtualEditor;
  const note200 = Array.from({ length: 200 }, (_, i) => `Line ${i}: hello 😀`).join('\n');
  ed.value = note200;
  env.flushRaf();

  // Spy on LineBuffer.getValue to verify plain typing + read helpers never trigger lines.join('\n')
  let getValueCalls = 0;
  const origGetValue = ve.buffer.getValue.bind(ve.buffer);
  ve.buffer.getValue = function () {
    getValueCalls++;
    return origGetValue();
  };

  // Spy on ensureCaretVisible to verify applyTransaction defers it to rAF
  let ensureCalls = 0;
  const origEnsure = ve.ensureCaretVisible.bind(ve);
  ve.ensureCaretVisible = function () {
    ensureCalls++;
    return origEnsure();
  };

  // Spy on style.height writes on caretEl and inputEl
  let caretHeightWrites = 0;
  let inputHeightWrites = 0;
  let caretHeightVal = ve.caretEl.style.height;
  let inputHeightVal = ve.inputEl.style.height;
  Object.defineProperty(ve.caretEl.style, 'height', {
    configurable: true,
    get() { return caretHeightVal; },
    set(v) { caretHeightWrites++; caretHeightVal = v; }
  });
  Object.defineProperty(ve.inputEl.style, 'height', {
    configurable: true,
    get() { return inputHeightVal; },
    set(v) { inputHeightWrites++; inputHeightVal = v; }
  });

  // Focus & move caret to line 100 (below initial viewport of 20 lines)
  ed.focus();
  env.flushRaf();
  const off100 = ve.buffer.lineColToOffset(100, 5);
  ed.setSelectionRange(off100, off100);
  env.flushRaf();
  caretHeightWrites = 0;
  inputHeightWrites = 0;

  // Type a character with ensureCaretVisible: true -> must NOT call ensureCaretVisible synchronously
  ve.applyTransaction(off100, off100, 'X', { ensureCaretVisible: true, dispatchInput: false });
  assert.equal(ensureCalls, 0, 'applyTransaction must defer ensureCaretVisible to rAF');
  assert.equal(getValueCalls, 0, 'applyTransaction must not call LineBuffer.getValue()');

  // Inspect lightweight read helpers and last edit delta without triggering getValue()
  const edit = ve.getLastEdit();
  assert.ok(edit);
  assert.equal(edit.pos, off100);
  assert.equal(edit.removed, '');
  assert.equal(edit.inserted, 'X');
  assert.equal(VirtualEditor.getLastEdit(ed), edit);
  assert.equal(VirtualEditor.charAt(ed, off100), 'X');
  assert.equal(VirtualEditor.charCodeAt(ed, off100), 'X'.charCodeAt(0));
  assert.equal(VirtualEditor.slice(ed, off100 - 5, off100 + 2), 'Line X1');
  assert.equal(VirtualEditor.getLineCount(ed), 200);
  assert.deepEqual(VirtualEditor.offsetToLineCol(ed, off100 + 1), { line: 100, col: 6 });
  assert.equal(ve.getCharCount(), note200.length + 1 - 200, 'getCharCount subtracts 200 emoji surrogate pairs');
  assert.equal(getValueCalls, 0, 'Lightweight read helpers must never trigger LineBuffer.getValue()');

  // Flush rAF -> deferred ensureCaretVisible runs and scrolls viewport to line 100
  env.flushRaf();
  assert.equal(ensureCalls, 1, 'Deferred ensureCaretVisible must run in rAF renderNow');
  assert.ok(ed.scrollTop > 1500, `Viewport must scroll to reveal line 100 (got scrollTop=${ed.scrollTop})`);
  assert.ok(String(ve.inputEl.style.transform || '').startsWith('translate3d('), 'inputEl must position via translate3d');
  assert.equal(caretHeightWrites, 0, 'Redundant caretEl.style.height writes must be skipped when lineHeight is unchanged');
  assert.equal(inputHeightWrites, 0, 'Redundant inputEl.style.height writes must be skipped when lineHeight is unchanged');

  // consumeLastEdit returns delta once and then null
  const consumed = ve.consumeLastEdit();
  assert.equal(consumed, edit);
  assert.equal(ve.consumeLastEdit(), null);

  // Cached scrollTop avoids native getter calls during renderNow
  let nativeGetCount = 0;
  let mockNativeScrollTop = ed.scrollTop;
  ve._nativeScrollTopDesc = {
    get() { nativeGetCount++; return mockNativeScrollTop; },
    set(v) { mockNativeScrollTop = v; }
  };
  ve._cachedScrollTop = mockNativeScrollTop;
  ve._scrollTopSynced = true;
  ve.applyTransaction(off100 + 1, off100 + 1, 'Y', { ensureCaretVisible: true, dispatchInput: false });
  env.flushRaf();
  assert.equal(nativeGetCount, 0, 'Typing inside viewport must not read native scrollTop');

  // Regression: clamped native scrollTop (no scroll event) must not leave top lines blank
  let clampedNativeTop = 0;
  ve._nativeScrollTopDesc = {
    get() { return clampedNativeTop; },
    set(v) { clampedNativeTop = 0; } // browser clamps scrollTop to 0 for short note
  };
  ed.value = Array.from({ length: 17 }, (_, i) => `Log line ${i + 1}`).join('\n');
  ed.scrollTop = 400; // stale/restored scrollTop exceeding maxScroll=0
  env.flushRaf();
  assert.equal(
    ve.linesEl.children.filter((n) => !n._hidden)[0].textContent,
    'Log line 1',
    'Clamped native scrollTop must not leave lines 1..8 unrendered'
  );

  // Regression: shrinking document via value setter invalidates cached scrollTop
  ve._cachedScrollTop = 400;
  ve._scrollTopSynced = true;
  clampedNativeTop = 0;
  ed.value = 'Line A\nLine B';
  env.flushRaf();
  assert.equal(
    ve.linesEl.children.filter((n) => !n._hidden)[0].textContent,
    'Line A',
    'value setter must invalidate cached scrollTop so shrunk docs render from line 1'
  );
}

// ---- 11. Regression: shrink-then-grow reuses free-pool nodes without stale insertBefore anchor ----
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  const ve = ed.__sykiVirtualEditor;

  // Render 10 lines
  ed.value = Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n');
  env.flushRaf();

  // Shrink to 3 lines -> lines 3..9 move to _freeLines while staying in linesEl.children after line 2
  ed.value = 'a\nb\nc';
  env.flushRaf();

  // Grow back to 10 lines -> acquiring _freeLines detaches tailEl.nextSibling into botFrag;
  // renderNow must resolve the anchor after populating botFrag and keep ascending line order.
  ed.value = Array.from({ length: 10 }, (_, i) => `new ${i}`).join('\n');
  env.flushRaf();

  const visibleOrder = ve.linesEl.children
    .filter((n) => !n._hidden)
    .map((n) => n._lineIdx);
  assert.deepEqual(
    visibleOrder,
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    'Visible line elements must remain in ascending logical line order after shrink-then-grow'
  );
}

function parseTranslate3d(transformStr) {
  const m = /translate3d\(([-\d.]+)px,([-\d.]+)px,0\)/.exec(String(transformStr || ''));
  assert.ok(m, `Expected translate3d transform, got: ${transformStr}`);
  return { left: Number(m[1]), top: Number(m[2]) };
}

// 12. Multi-row wrapped selection rectangles (row 0 only + spanning rows 0..2 bounded inside contentWidth)
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  const ve = ed.__sykiVirtualEditor;
  // contentWidth = 116 - 8 - 8 = 100px; charWidth = 14 * 0.6 = 8.4px (~11 chars per row)
  ed.clientWidth = 116;
  ve.invalidateMetrics();
  env.flushRaf();

  // Ragged right margins:
  // Row 0: "alpha " (6 * 8.4 = 50.4px; next word "bravoooooo" is 10 * 8.4 = 84px -> wraps)
  // Row 1: "bravoooooo " (11 * 8.4 = 92.4px; next word "charlie" wraps)
  // Row 2: "charlie" (7 * 8.4 = 58.8px)
  const para = 'alpha bravoooooo charlie';
  ed.value = para;
  env.flushRaf();

  const contentWidth = ve._getContentWidth();
  assert.equal(contentWidth, 100);
  const slices = ve._getLineWrapSlices(para, contentWidth);
  assert.equal(slices.length, 3, `Expected 3 wrapped rows, got ${slices.length}`);
  assert.equal(para.slice(slices[0].start, slices[0].end), 'alpha ');
  assert.equal(para.slice(slices[1].start, slices[1].end), 'bravoooooo ');
  assert.equal(para.slice(slices[2].start, slices[2].end), 'charlie');

  // 12a. Selecting text on row 0 only paints a single rectangle of height _lineHeight on row 0
  ed.setSelectionRange(0, 5); // "alpha"
  env.flushRaf();
  const visibleRow0Rects = ve._selPool.filter((el) => el.style.display !== 'none');
  assert.equal(visibleRow0Rects.length, 1, 'Row-0 selection must emit exactly 1 rect');
  const r0Pos = parseTranslate3d(visibleRow0Rects[0].style.transform);
  assert.equal(r0Pos.top, Math.round(ve._padTop), 'Row-0 rect top must align with row 0');
  assert.equal(r0Pos.left, ve._padLeft, 'Row-0 rect left must align with padLeft');
  assert.equal(parseFloat(visibleRow0Rects[0].style.height), ve._lineHeight, 'Row-0 rect height must equal _lineHeight');
  assert.ok(parseFloat(visibleRow0Rects[0].style.width) <= contentWidth, 'Row-0 rect width must stay inside contentWidth');

  // 12b. Selecting across rows 0..2 emits 3 separate visual-row rectangles, each bounded inside contentWidth
  ed.setSelectionRange(2, para.length - 2); // "pha bravoooooo charl"
  env.flushRaf();
  const visibleMultiRects = ve._selPool.filter((el) => el.style.display !== 'none');
  assert.equal(visibleMultiRects.length, 3, 'Selection spanning 3 visual rows must emit 3 rects');
  for (let r = 0; r < 3; r++) {
    const pos = parseTranslate3d(visibleMultiRects[r].style.transform);
    const w = parseFloat(visibleMultiRects[r].style.width);
    const h = parseFloat(visibleMultiRects[r].style.height);
    assert.equal(pos.top, Math.round(ve._padTop + r * ve._lineHeight), `Rect ${r} top must match visual row ${r}`);
    assert.equal(h, ve._lineHeight, `Rect ${r} height must equal _lineHeight`);
    assert.ok(pos.left >= ve._padLeft, `Rect ${r} left must be >= padLeft`);
    assert.ok((pos.left - ve._padLeft) + w <= contentWidth + 1, `Rect ${r} must not overflow contentWidth`);
  }
  assert.equal(parseTranslate3d(visibleMultiRects[1].style.transform).left, ve._padLeft, 'Row 1 rect must start at padLeft');
  assert.equal(parseTranslate3d(visibleMultiRects[2].style.transform).left, ve._padLeft, 'Row 2 rect must start at padLeft');

  // 12c. Selecting on row 2 only paints 1 rect on row 2, not overflowing contentWidth
  const charlieStart = para.indexOf('charlie');
  ed.setSelectionRange(charlieStart + 1, charlieStart + 5); // "harl"
  env.flushRaf();
  const row2Rects = ve._selPool.filter((el) => el.style.display !== 'none');
  assert.equal(row2Rects.length, 1, 'Row-2-only selection must emit 1 rect');
  const r2Pos = parseTranslate3d(row2Rects[0].style.transform);
  assert.equal(r2Pos.top, Math.round(ve._padTop + 2 * ve._lineHeight), 'Row-2 rect top must align with row 2');
  assert.equal(r2Pos.left, Math.round(ve._padLeft + ve._charWidth), 'Row-2 rect left must be slice-relative');
  assert.ok((r2Pos.left - ve._padLeft) + parseFloat(row2Rects[0].style.width) <= contentWidth + 1);
}

// 13. Row 2+ caret placement (caretEl + inputEl) and _hitTestClient accuracy with ragged margins
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  const ve = ed.__sykiVirtualEditor;
  ed.clientWidth = 116; // contentWidth = 100px
  ve.invalidateMetrics();
  env.flushRaf();

  const para = 'alpha bravoooooo charlie';
  ed.value = para;
  ed.focus();
  env.flushRaf();

  // Check caret & IME inputEl on row 1 ('v' in "bravoooooo", col 9 -> 3 chars into row 1)
  const idxRow1 = para.indexOf('v');
  const c1 = ve.getCharPixelCoords(idxRow1);
  assert.equal(c1.top, Math.round(ve._padTop + 1 * ve._lineHeight), 'Row 1 caret top must match row 1');
  assert.equal(c1.left, Math.round(ve._padLeft + 3 * ve._charWidth), 'Row 1 caret left must be slice-relative');
  ed.setSelectionRange(idxRow1, idxRow1);
  env.flushRaf();
  assert.deepEqual(parseTranslate3d(ve.caretEl.style.transform), c1, 'caretEl must match getCharPixelCoords on row 1');
  assert.deepEqual(parseTranslate3d(ve.inputEl.style.transform), c1, 'inputEl must match getCharPixelCoords on row 1');

  // Check caret & IME inputEl on row 2 ('r' in "charlie", 3 chars into row 2)
  const idxRow2 = para.indexOf('charlie') + 3;
  const c2 = ve.getCharPixelCoords(idxRow2);
  assert.equal(c2.top, Math.round(ve._padTop + 2 * ve._lineHeight), 'Row 2 caret top must match row 2');
  assert.equal(c2.left, Math.round(ve._padLeft + 3 * ve._charWidth), 'Row 2 caret left must be slice-relative');
  ed.setSelectionRange(idxRow2, idxRow2);
  env.flushRaf();
  assert.deepEqual(parseTranslate3d(ve.caretEl.style.transform), c2, 'caretEl must match getCharPixelCoords on row 2');
  assert.deepEqual(parseTranslate3d(ve.inputEl.style.transform), c2, 'inputEl must match getCharPixelCoords on row 2');

  // Round-trip _hitTestClient on rows 1 and 2 must resolve back to exact character offsets
  const hit1 = ve._hitTestClient(c1.left, c1.top + 4);
  assert.equal(hit1, idxRow1, 'Clicking row 1 target coords must resolve to exact char offset');
  const hit2 = ve._hitTestClient(c2.left, c2.top + 4);
  assert.equal(hit2, idxRow2, 'Clicking row 2 target coords must resolve to exact char offset');

  // Clicking in the ragged right margin of row 0 keeps caret on row 0 instead of jumping to row 1
  const hitRagged0 = ve._hitTestClient(ve._padLeft + 95, ve._padTop + 4);
  assert.ok(hitRagged0 < para.indexOf('bravoooooo'), 'Ragged margin click on row 0 must stay on row 0');

  // Verify cache invalidation when contentWidth changes
  const prevKey = ve._wrapSliceKey;
  ed.clientWidth = 400;
  ve.invalidateMetrics();
  env.flushRaf();
  assert.notEqual(ve._wrapSliceKey, prevKey, 'Wrap slice cache key must change on width change');
  assert.equal(ve._getLineWrapSlices(para, ve._getContentWidth()).length, 1, 'Wide viewport unwraps paragraph to 1 row');
}

// 14. Visual-row ArrowUp, ArrowDown, PageUp, PageDown navigation preserving horizontal pixel X
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  const ve = ed.__sykiVirtualEditor;
  ed.clientWidth = 116; // contentWidth = 100px
  ed.clientHeight = Math.round(ve._lineHeight * 5); // ~5 visual rows viewport -> pageRows = 4
  ve.invalidateMetrics();
  env.flushRaf();

  // 3 wrapped rows on line 0, followed by 6 single-row lines
  const para = 'alpha bravoooooo charlie';
  const tail = Array.from({ length: 6 }, (_, i) => `row${i}`).join('\n');
  ed.value = para + '\n' + tail;
  env.flushRaf();

  const inputEl = ve.inputEl;
  // Place caret at col 3 of row 0 ("alp|ha ")
  ed.setSelectionRange(3, 3);
  env.flushRaf();

  // ArrowDown -> row 1 of same logical line 0, ~col 3 ("bra|voooooo ")
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowDown' }));
  assert.equal(ed.selectionStart, para.indexOf('bravoooooo') + 3, 'ArrowDown must step to visual row 1 inside paragraph');

  // ArrowDown -> row 2 of same logical line 0, ~col 3 ("cha|rlie")
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowDown' }));
  assert.equal(ed.selectionStart, para.indexOf('charlie') + 3, 'ArrowDown must step to visual row 2 inside paragraph');

  // ArrowDown -> line 1 ("row|0"), preserving horizontal column 3
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowDown' }));
  assert.deepEqual(ve.buffer.offsetToLineCol(ed.selectionStart), { line: 1, col: 3 }, 'ArrowDown from last wrap row moves to next logical line');

  // ArrowUp -> back to visual row 2 of line 0 ("cha|rlie")
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowUp' }));
  assert.equal(ed.selectionStart, para.indexOf('charlie') + 3, 'ArrowUp must step to last visual row of previous wrapped paragraph');

  // ArrowUp -> back to visual row 1 ("bra|voooooo")
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowUp' }));
  assert.equal(ed.selectionStart, para.indexOf('bravoooooo') + 3, 'ArrowUp must step to visual row 1 inside paragraph');

  // PageDown from visual row 1 by 4 visual rows -> visual row 5 (line 3: "row2")
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'PageDown' }));
  assert.deepEqual(ve.buffer.offsetToLineCol(ed.selectionStart), { line: 3, col: 3 }, 'PageDown must move by viewport visual rows');

  // PageUp by 4 visual rows -> back to visual row 1 ("bra|voooooo")
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'PageUp' }));
  assert.equal(ed.selectionStart, para.indexOf('bravoooooo') + 3, 'PageUp must move back by viewport visual rows');
}

// 15. Drag auto-scroll past viewport edges via rAF and cleanup on mouseup / blur / destroy
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  const ve = ed.__sykiVirtualEditor;
  ed.value = Array.from({ length: 120 }, (_, i) => `Paragraph line ${i} with text`).join('\n');
  env.flushRaf();

  // Start drag near top of viewport
  ed.dispatchEvent(new FakeEvent('mousedown', { button: 0, detail: 1, clientX: 20, clientY: 24, cancelable: true }));
  assert.equal(ve._dragging, true);
  const startAnchor = ve._dragAnchor;

  // Move pointer below bottom edge of viewport (clientHeight = 448)
  env.win.dispatchEvent(new FakeEvent('mousemove', { clientX: 40, clientY: 500 }));
  assert.ok(ve._dragScrollRafId !== 0, 'Dragging below bottom edge must schedule auto-scroll rAF');

  // Step 3 animation frames manually (since auto-scroll re-schedules itself each frame)
  for (let frame = 0; frame < 3; frame++) {
    const batch = env.rafQueue.splice(0, env.rafQueue.length);
    for (const item of batch) item.cb(16);
  }
  assert.ok(ed.scrollTop > 0, `Auto-scroll must advance scrollTop (got ${ed.scrollTop})`);
  const selAfterDown = ed.selectionEnd;
  assert.ok(selAfterDown > startAnchor, 'Auto-scroll must extend selection while scrolling');

  // mouseup stops dragging and cancels pending auto-scroll frame
  env.win.dispatchEvent(new FakeEvent('mouseup', {}));
  assert.equal(ve._dragging, false);
  assert.equal(ve._dragScrollRafId, 0, 'mouseup must cancel drag auto-scroll timer');

  // Dragging above top edge scrolls back up and stops cleanly on blur
  const scrollBeforeUp = ed.scrollTop;
  ed.dispatchEvent(new FakeEvent('mousedown', { button: 0, detail: 1, clientX: 20, clientY: 100, cancelable: true }));
  env.win.dispatchEvent(new FakeEvent('mousemove', { clientX: 20, clientY: -40 }));
  assert.ok(ve._dragScrollRafId !== 0, 'Dragging above top edge must schedule upward auto-scroll');
  const upBatch = env.rafQueue.splice(0, env.rafQueue.length);
  for (const item of upBatch) item.cb(16);
  assert.ok(ed.scrollTop < scrollBeforeUp, 'Dragging above top edge must decrease scrollTop');

  // blur cancels auto-scroll loop
  env.win.dispatchEvent(new FakeEvent('blur', {}));
  assert.equal(ve._dragging, false);
  assert.equal(ve._dragScrollRafId, 0, 'blur must cancel drag auto-scroll timer');

  // destroy cancels auto-scroll loop as well
  ed.dispatchEvent(new FakeEvent('mousedown', { button: 0, detail: 1, clientX: 20, clientY: 100, cancelable: true }));
  env.win.dispatchEvent(new FakeEvent('mousemove', { clientX: 20, clientY: 520 }));
  assert.ok(ve._dragScrollRafId !== 0);
  ve.destroy();
  assert.equal(ve._dragging, false);
  assert.equal(ve._dragScrollRafId, 0, 'destroy must cancel drag auto-scroll timer');
}

// 16. 150,000+ character wrapped note preserves full wrapped scroll height when LineGutter.rowsFor returns null
{
  const env = createFakeEnv();
  const prevLineGutter = global.LineGutter;
  let rowsForCalls = 0;
  global.LineGutter = {
    rowsFor(host, maxChars) {
      rowsForCalls++;
      if (host.value.length > (maxChars || 150000)) return null;
      return new Uint32Array(host.value.split('\n').length).fill(1);
    }
  };
  try {
    const ed = VirtualEditor.mount(env.ta);
    const ve = ed.__sykiVirtualEditor;
    ed.clientWidth = 316; // contentWidth = 300px (~35 chars/row)
    ve.invalidateMetrics();
    env.flushRaf();

    // 1,800 wrapped lines * ~94 chars = ~170,000 chars (> 150,000 limit)
    const lineCount = 1800;
    const longLines = Array.from(
      { length: lineCount },
      (_, i) => `Line ${String(i).padStart(4, '0')}: soft wrapped prose paragraph repeating words to exceed viewport width cleanly.`
    );
    ed.value = longLines.join('\n');
    env.flushRaf();

    assert.ok(ed.value.length > 150000, 'Test document must exceed 150,000 characters');
    assert.ok(rowsForCalls >= 1, 'LineGutter.rowsFor should be queried');
    assert.ok(ve._totalRows > lineCount, `Expected _totalRows (${ve._totalRows}) > lineCount (${lineCount})`);
    const spacerPx = parseFloat(ve.spacerEl.style.height);
    assert.ok(spacerPx > lineCount * ve._lineHeight, `spacerEl height (${spacerPx}) must exceed flat lineCount * _lineHeight`);

    // Scrolling to the bottom must render the final line
    ed.scrollTop = Math.max(0, ed.scrollHeight - ed.clientHeight);
    env.flushRaf();
    const visibleTexts = ve.linesEl.children.filter((n) => !n._hidden).map((n) => n.textContent);
    assert.ok(visibleTexts.some((t) => t.startsWith('Line 1799:')), 'Final line 1799 must be reachable at bottom scroll');
  } finally {
    if (prevLineGutter === undefined) delete global.LineGutter;
    else global.LineGutter = prevLineGutter;
  }
}

// 17. 60-Kanji wrapped caret coords, per-row selection rects, and row-1 left-edge hit-testing (209px)
{
  const env = createFakeEnv({ padTop: 0, padLeft: 0, padRight: 0, clientWidth: 209 });
  withMeasureCanvas(env, createCjkMeasureCtx(), () => {
    const ed = VirtualEditor.mount(env.ta);
    const ve = ed.__sykiVirtualEditor;
    ed.clientWidth = 209;
    ve.invalidateMetrics();
    env.flushRaf();

    const kanji60 = '漢'.repeat(60);
    ed.value = kanji60;
    ed.focus();
    env.flushRaf();

    // 14 Kanji per row (14 * 14 = 196px <= 209px); offset 56 is start of row 4 -> top = round(4 * 22.390625) = 90, left = 0
    const c56 = ve.getCharPixelCoords(56);
    assert.deepEqual(c56, { top: 90, left: 0 }, 'getCharPixelCoords(56) on 60 Kanji in 209px must return row 4 at left=0');

    // Caret and IME sink stay anchored at (top=90, left=0)
    ed.setSelectionRange(56, 56);
    env.flushRaf();
    assert.deepEqual(parseTranslate3d(ve.caretEl.style.transform), { left: 0, top: 90 });
    assert.deepEqual(parseTranslate3d(ve.inputEl.style.transform), { left: 0, top: 90 });

    // setSelectionRange(20, 25): 1 rect on row 1 inside [0, 209px] with height = _lineHeight
    ed.setSelectionRange(20, 25);
    env.flushRaf();
    const selRow1 = ve._selPool.filter((el) => el.style.display !== 'none');
    assert.equal(selRow1.length, 1, 'setSelectionRange(20, 25) must render 1 selection rect on row 1');
    const selRow1Pos = parseTranslate3d(selRow1[0].style.transform);
    const selRow1W = parseFloat(selRow1[0].style.width);
    assert.equal(selRow1Pos.top, Math.round(ve._lineHeight), 'Selection rect must sit on visual row 1');
    assert.equal(selRow1Pos.left, 6 * 14, 'Row 1 selection starts at col 20 - 14 = 6 chars (84px)');
    assert.equal(selRow1W, 5 * 14, 'Row 1 selection spans 5 Kanji (70px)');
    assert.ok(selRow1Pos.left >= 0 && selRow1Pos.left + selRow1W <= 209, 'Row 1 selection must stay inside [0, 209px]');
    assert.equal(parseFloat(selRow1[0].style.height), ve._lineHeight, 'Selection rect height must equal one visual row');

    // setSelectionRange(0, 25): 2 rects for rows 0 and 1
    ed.setSelectionRange(0, 25);
    env.flushRaf();
    const selTwoRows = ve._selPool.filter((el) => el.style.display !== 'none');
    assert.equal(selTwoRows.length, 2, 'setSelectionRange(0, 25) must render 2 selection rects for rows 0 and 1');
    assert.equal(parseTranslate3d(selTwoRows[0].style.transform).top, 0);
    assert.equal(parseTranslate3d(selTwoRows[1].style.transform).top, Math.round(ve._lineHeight));

    // _hitTestClient at row 1 left edge (localX = 0) returns offset 14 instead of 15
    const hitRow1Start = ve._hitTestClient(0, ve._lineHeight + 4);
    assert.equal(hitRow1Start, 14, '_hitTestClient at row 1 left edge must return offset 14');
  });
}

// 18. Emoji UTF-16 surrogate pair navigation (ArrowRight/ArrowLeft) and _xToCol snapping
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  const ve = ed.__sykiVirtualEditor;
  ed.value = '😀a';
  ed.setSelectionRange(0, 0);
  env.flushRaf();

  const inputEl = ve.inputEl;
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight' }));
  assert.equal(ed.selectionStart, 2, 'ArrowRight over emoji surrogate pair must move selectionStart from 0 to 2');

  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowLeft' }));
  assert.equal(ed.selectionStart, 0, 'ArrowLeft over emoji surrogate pair must return selectionStart from 2 to 0');

  // _xToCol must never return index 1 (low surrogate) for any targetX
  for (let x = 0; x <= 40; x += 1) {
    const col = ve._xToCol('😀a', x);
    assert.notEqual(col, 1, `_xToCol("😀a", ${x}) must never land on low-surrogate index 1`);
  }

  // Non-canvas fallback: half-width katakana uses _charWidth, surrogate pair counts as 1 glyph (_fontSize)
  assert.equal(ve._measurePrefixWidth('😀', 2), ve._fontSize, 'Surrogate pair fallback width must be 1em, not 2em');
  assert.equal(ve._measurePrefixWidth('ｱｲｳ', 3), 3 * ve._charWidth, 'Half-width katakana fallback must use _charWidth');
}

// 19. staysSingleRow fast path for tabs and >1em Hiragana, plus space-based tab stops
{
  // 19a. "\t".repeat(7) + applyTransaction(7, 7, "x") in 209px width -> 2 rows in both VE and getCachedRows()
  const envTab = createFakeEnv({ padTop: 0, padLeft: 0, padRight: 0, clientWidth: 209 });
  const edTab = VirtualEditor.mount(envTab.ta);
  const veTab = edTab.__sykiVirtualEditor;
  edTab.clientWidth = 209;
  veTab.invalidateMetrics();
  envTab.flushRaf();

  edTab.value = '\t'.repeat(7);
  envTab.flushRaf();
  veTab.applyTransaction(7, 7, 'x', { dispatchInput: false });
  assert.equal(veTab.getCachedRows(), null, 'Tab edit must not leave stale 1-row cachedRows before render');
  envTab.flushRaf();
  assert.equal(veTab._lineRowCount(0), 2, 'VirtualEditor must report 2 rows for 7 tabs + x in 209px');
  const tabCached = veTab.getCachedRows();
  assert.ok(tabCached && tabCached.rows && tabCached.rows[0] === 2, 've.getCachedRows() must report 2 rows');

  // 19b. "あ".repeat(13) + applyTransaction(13, 13, "あ") at 14.328125px width in 197px -> 2 rows
  const envHira = createFakeEnv({ padTop: 0, padLeft: 0, padRight: 0, clientWidth: 197 });
  const hiraCtx = {
    font: '',
    measureText(s) {
      let w = 0;
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c === 32) w += 5; // proportional space width !== 'M' width
        else if (c === 77) w += 12; // 'M'
        else if (c >= 0x3040 && c <= 0x309F) w += 14.328125;
        else w += 7;
      }
      return { width: w };
    }
  };
  withMeasureCanvas(envHira, hiraCtx, () => {
    const edHira = VirtualEditor.mount(envHira.ta);
    const veHira = edHira.__sykiVirtualEditor;
    edHira.clientWidth = 197;
    veHira.invalidateMetrics();
    envHira.flushRaf();

    // Verify _readMetrics aligns tab-stop width to space (' ') width = 5, not 'M' = 12
    assert.equal(veHira._charWidth, 5, '_readMetrics must use space width (5) instead of M width (12)');

    edHira.value = 'あ'.repeat(13);
    envHira.flushRaf();
    assert.equal(veHira._lineRowCount(0), 1);

    veHira.applyTransaction(13, 13, 'あ', { dispatchInput: false });
    assert.equal(veHira.getCachedRows(), null, '>1em Hiragana edit must invalidate cachedRows');
    envHira.flushRaf();
    assert.equal(veHira._lineRowCount(0), 2, 'VirtualEditor must report 2 rows for 14 Hiragana at 14.328125px in 197px');
    const hiraCached = veHira.getCachedRows();
    assert.ok(hiraCached && hiraCached.rows && hiraCached.rows[0] === 2, 've.getCachedRows() must report 2 rows');
  });
}

// 20. Bounded 128-line LRU wrap-slice cache & clearing on text edits and metric invalidation
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  const ve = ed.__sykiVirtualEditor;
  env.flushRaf();

  for (let i = 0; i < 150; i++) {
    ve._getLineWrapSlices(`unique line ${i} with enough text`, 200);
  }
  assert.ok(ve._wrapSliceCache.size <= 128, `Wrap-slice cache must stay <= 128 entries (got ${ve._wrapSliceCache.size})`);

  // Touching an older entry refreshes its LRU position so it survives eviction
  const hotKey = 'unique line 25 with enough text';
  assert.ok(ve._wrapSliceCache.has(hotKey));
  ve._getLineWrapSlices(hotKey, 200);
  ve._getLineWrapSlices('eviction trigger line', 200);
  assert.ok(ve._wrapSliceCache.has(hotKey), 'Recently queried line must be retained by LRU');

  // Single-line edit evicts only the edited line from wrap-slice cache while preserving other cached lines
  const editedLineText = 'unique line 26 with enough text';
  ve.buffer.setValue(editedLineText);
  assert.ok(ve._wrapSliceCache.has(editedLineText));
  ve.applyTransaction(0, 0, 'x', { dispatchInput: false });
  assert.equal(ve._wrapSliceCache.has(editedLineText), false, 'single-line edit must evict the edited line from wrap-slice cache');
  assert.ok(ve._wrapSliceCache.has(hotKey), 'single-line edit must preserve unrelated cached lines');

  // Multi-line edit clears wrap-slice cache
  ve.applyTransaction(0, 0, 'a\nb', { dispatchInput: false });
  assert.equal(ve._wrapSliceCache.size, 0, 'multi-line applyTransaction must clear wrap-slice cache');

  // Metric invalidation clears wrap-slice cache
  ve._getLineWrapSlices('repopulated line', 200);
  assert.equal(ve._wrapSliceCache.size, 1);
  ve.invalidateMetrics();
  assert.equal(ve._wrapSliceCache.size, 0, 'invalidateMetrics must clear wrap-slice cache');
}

// 21. Integration: 135,000-character note receives LineGutter.onReconcile updates in VirtualEditor
{
  const LineGutterReal = require('./line_gutter.js');
  const env = createFakeEnv({ padTop: 0, padLeft: 0, padRight: 0, clientWidth: 200, clientHeight: 200 });
  const prevLineGutter = global.LineGutter;
  const prevDoc = global.document;
  const prevGcs = global.getComputedStyle;
  const prevRaf = global.requestAnimationFrame;
  const prevCaf = global.cancelAnimationFrame;
  const prevSetTimeout = global.setTimeout;
  const prevClearTimeout = global.clearTimeout;
  const prevHTMLCanvas = global.HTMLCanvasElement;
  const prevSharedCanvas = global.__sykiMeasureCanvas;

  const timerQueue = [];
  let nextTimerId = 1;
  const fakeCtx = createCjkMeasureCtx();

  global.document = env.doc;
  global.getComputedStyle = env.win.getComputedStyle;
  global.requestAnimationFrame = env.win.requestAnimationFrame;
  global.cancelAnimationFrame = env.win.cancelAnimationFrame;
  global.setTimeout = (fn) => {
    const id = nextTimerId++;
    timerQueue.push({ id, fn });
    return id;
  };
  global.clearTimeout = (id) => {
    const idx = timerQueue.findIndex((t) => t.id === id);
    if (idx >= 0) timerQueue.splice(idx, 1);
  };
  global.HTMLCanvasElement = function HTMLCanvasElement() {};
  global.__sykiMeasureCanvas = { doc: env.doc, ctx: fakeCtx };
  global.LineGutter = LineGutterReal;

  try {
    const ed = VirtualEditor.mount(env.ta);
    const ve = ed.__sykiVirtualEditor;
    ed.clientWidth = 200;
    ed.clientHeight = 200;
    ve.invalidateMetrics();
    env.flushRaf();

    // ~135,000 chars: 2,950 lines of 45 ASCII chars (7px each -> 2 rows actual, 4 rows off-screen estimate)
    const lines = Array.from({ length: 2950 }, (_, i) => `k_${String(i).padStart(4, '0')}_` + 'a'.repeat(38));
    ed.value = lines.join('\n');
    env.flushRaf();
    assert.ok(ed.value.length > 130000 && ed.value.length < 150000);
    assert.equal(ve._lineRowCount(0), 2, 'visible line 0 measured synchronously');
    assert.equal(ve._lineRowCount(2949), 4, 'off-screen line starts with estimate');

    // Drain background chunk rAF + setTimeout cycles
    let guard = 0;
    while ((env.rafQueue.length > 0 || timerQueue.length > 0) && guard++ < 500) {
      env.flushRaf();
      const batch = timerQueue.splice(0, timerQueue.length);
      for (const item of batch) item.fn();
    }
    env.flushRaf();

    assert.equal(ve._lineRowCount(2949), 2, 'VirtualEditor receives exact 2-row update via LineGutter.onReconcile on 135k note');
    const cached = ve.getCachedRows();
    assert.ok(cached && cached.rows && cached.rows[2949] === 2, 'getCachedRows reflects reconciled 135k row counts');
  } finally {
    if (prevLineGutter === undefined) delete global.LineGutter;
    else global.LineGutter = prevLineGutter;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
    if (prevGcs === undefined) delete global.getComputedStyle;
    else global.getComputedStyle = prevGcs;
    if (prevRaf === undefined) delete global.requestAnimationFrame;
    else global.requestAnimationFrame = prevRaf;
    if (prevCaf === undefined) delete global.cancelAnimationFrame;
    else global.cancelAnimationFrame = prevCaf;
    if (prevSetTimeout === undefined) delete global.setTimeout;
    else global.setTimeout = prevSetTimeout;
    if (prevClearTimeout === undefined) delete global.clearTimeout;
    else global.clearTimeout = prevClearTimeout;
    if (prevHTMLCanvas === undefined) delete global.HTMLCanvasElement;
    else global.HTMLCanvasElement = prevHTMLCanvas;
    if (prevSharedCanvas === undefined) delete global.__sykiMeasureCanvas;
    else global.__sykiMeasureCanvas = prevSharedCanvas;
  }
}

// 22. Virtualized find-match highlight layer (bounded DOM pool, active match distinction, huge note, clear on edit/close)
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();

  // Build a >200k-char note (exceeding CHAR_MIRROR_FULL_LIMIT) with 3,000 matches
  const lines = Array.from({ length: 3000 }, (_, i) => `Line ${String(i).padStart(4, '0')}: target phrase ` + 'x'.repeat(55));
  const hugeNote = lines.join('\n');
  assert.ok(hugeNote.length > 200000, 'test note should exceed CHAR_MIRROR_FULL_LIMIT');
  ed.value = hugeNote;
  env.flushRaf();

  const ve = ed.__sykiVirtualEditor;
  assert.ok(ve.findLayerEl && ve.findLayerEl.className === 'syki-ve-find-matches', 'findLayerEl should be mounted');
  assert.ok(ed.children.indexOf(ve.findLayerEl) < ed.children.indexOf(ve.linesEl), 'findLayerEl must sit behind linesEl');

  // Collect all 3,000 match ranges
  const matches = [];
  for (let i = 0; i < 3000; i++) {
    const start = ve.buffer.lineColToOffset(i, 11);
    matches.push({ start, end: start + 6 });
  }

  ed.setSearchMatches(matches, 2);
  const visibleRectsTop = ve._findPool.filter((el) => el.style.display !== 'none');
  const maxExpectedVisible = 20 + 2 * VirtualEditor.OVERSCAN_LINES + 4;
  assert.ok(visibleRectsTop.length >= 20 && visibleRectsTop.length <= maxExpectedVisible,
    `Expected visible find rects in [20, ${maxExpectedVisible}], got ${visibleRectsTop.length}`);
  assert.ok(ve._findPool.length <= maxExpectedVisible, `Find pool must stay bounded: ${ve._findPool.length}`);

  const activeRectsTop = visibleRectsTop.filter((el) => el.className.includes('syki-ve-find-rect-active'));
  assert.equal(activeRectsTop.length, 1, 'Exactly one active match rect should be highlighted');
  assert.ok(activeRectsTop[0].className.includes('find-match-rect'), 'Active match rect preserves .find-match-rect');

  // Scroll to middle (line 1500) and update active index -> pool recycles without growing unboundedly
  ed.scrollTop = Math.round(1500 * 22.4);
  ed.setSearchMatches(matches, 1505);
  const visibleRectsMid = ve._findPool.filter((el) => el.style.display !== 'none');
  assert.ok(visibleRectsMid.length >= 20 && visibleRectsMid.length <= maxExpectedVisible);
  assert.ok(ve._findPool.length <= maxExpectedVisible, `Find pool must stay bounded after scroll: ${ve._findPool.length}`);
  assert.equal(visibleRectsMid.filter((el) => el.className.includes('syki-ve-find-rect-active')).length, 1);

  // Buffer mutation shifts unaffected find highlights by edit delta and drops only overlapping ranges
  const match0Before = Object.assign({}, matches[0]);
  const match1505Before = Object.assign({}, matches[1505]);
  ve.applyTransaction(0, 0, '!', { dispatchInput: false });
  env.flushRaf();
  assert.equal(ve._findMatches.length, 3000, 'Non-overlapping prefix insert preserves all 3,000 matches');
  assert.equal(ve._findMatches[0].start, match0Before.start + 1, 'Match 0 start shifts by +1');
  assert.equal(ve._findMatches[0].end, match0Before.end + 1, 'Match 0 end shifts by +1');
  assert.equal(ve._findMatches[1505].start, match1505Before.start + 1, 'Active match start shifts by +1');
  assert.equal(ve._findActiveIndex, 1505, 'Active match index preserved when active match is unaffected');
  assert.ok(ve._findPool.filter((el) => el.style.display !== 'none').length >= 20, 'Unaffected highlights stay rendered without blank flash');

  // Overlapping edit on active match drops only that match, preserves earlier matches, and shifts later matches
  const activeStart = ve._findMatches[1505].start;
  const nextMatchBefore = Object.assign({}, ve._findMatches[1506]);
  ve.applyTransaction(activeStart + 1, activeStart + 3, 'ZZZ', { dispatchInput: false }); // delta = +1
  env.flushRaf();
  assert.equal(ve._findMatches.length, 2999, 'Overlapping edit drops only the edited match');
  assert.equal(ve._findActiveIndex, -1, 'Dropping active match resets _findActiveIndex to -1');
  assert.equal(ve._findMatches[0].start, match0Before.start + 1, 'Earlier match before edited span is unchanged');
  assert.equal(ve._findMatches[1505].start, nextMatchBefore.start + 1, 'Subsequent match shifts by edit delta (+1)');
  assert.equal(ve._findMatches[1505].end, nextMatchBefore.end + 1, 'Subsequent match end shifts by edit delta (+1)');

  // Re-apply and clear via setSearchMatches([], -1)
  ed.setSearchMatches(matches, 1505);
  assert.ok(ve._findPool.filter((el) => el.style.display !== 'none').length > 0);
  ed.setSearchMatches([], -1);
  assert.equal(ve._findPool.filter((el) => el.style.display !== 'none').length, 0, 'setSearchMatches([], -1) clears all match highlights');
  assert.equal(ve._findPool.filter((el) => el.className.includes('find-match-rect')).length, 0, 'Hidden pooled nodes do not retain .find-match-rect');
}

// 22b. Find-match rendering batches all Range.getClientRects() reads before any findLayerEl/_findPool DOM writes
{
  const env = createFakeEnv();
  const events = [];
  let appendCalls = 0;

  // Instrument createElement so newly created find rects log style/class mutations and line elements expose firstChild
  const origCreateElement = env.doc.createElement.bind(env.doc);
  env.doc.createElement = (tag) => {
    const el = origCreateElement(tag);
    Object.defineProperty(el, 'firstChild', {
      configurable: true,
      get() {
        return el._textContent.length > 0 ? { nodeType: 3, nodeValue: el._textContent, _lineEl: el } : null;
      }
    });
    const rawStyle = el.style;
    el.style = new Proxy(rawStyle, {
      set(target, prop, value) {
        if (el._isFindRect) events.push(`write:style.${String(prop)}`);
        target[prop] = value;
        return true;
      }
    });
    let cls = '';
    Object.defineProperty(el, 'className', {
      configurable: true,
      get() { return cls; },
      set(v) {
        if (String(v).includes('syki-ve-find-rect')) el._isFindRect = true;
        if (el._isFindRect && cls !== '') events.push('write:className');
        cls = String(v);
      }
    });
    return el;
  };

  let curNode = null;
  let curStart = 0;
  let curEnd = 0;
  env.doc.createRange = () => ({
    setStart(node, off) { curNode = node; curStart = off; },
    setEnd(node, off) { curNode = node; curEnd = off; },
    getClientRects() {
      events.push('read:getClientRects');
      const lineIdx = curNode && curNode._lineEl ? curNode._lineEl._lineIdx : 0;
      return [{
        left: 8 + curStart * 8,
        top: 16 + lineIdx * 22.4,
        width: Math.max(2, (curEnd - curStart) * 8),
        height: 22.4
      }];
    }
  });

  const ed = VirtualEditor.mount(env.ta);
  const ve = ed.__sykiVirtualEditor;
  env.flushRaf();

  const origGetBCR = ed.getBoundingClientRect.bind(ed);
  ed.getBoundingClientRect = () => {
    events.push('read:getBoundingClientRect');
    return origGetBCR();
  };
  let appendDepth = 0;
  const origAppend = ve.findLayerEl.appendChild.bind(ve.findLayerEl);
  ve.findLayerEl.appendChild = (child) => {
    if (appendDepth === 0) {
      appendCalls++;
      events.push(child && child._isFragment ? 'write:appendFragment' : 'write:appendChild');
    }
    appendDepth++;
    try {
      return origAppend(child);
    } finally {
      appendDepth--;
    }
  };

  const lines = Array.from({ length: 60 }, (_, i) => `Line ${String(i).padStart(2, '0')}: alpha target beta`);
  ed.value = lines.join('\n');
  env.flushRaf();

  const matches = [];
  for (let i = 0; i < 60; i++) {
    const start = ve.buffer.lineColToOffset(i, 15);
    matches.push({ start, end: start + 6 });
  }

  // Initial render: all reads must precede all writes, and new nodes batch into a single DocumentFragment append
  events.length = 0;
  appendCalls = 0;
  ed.setSearchMatches(matches, 3);

  const firstWriteIdx = events.findIndex((e) => e.startsWith('write:'));
  const lastReadIdx = events.reduce((acc, e, idx) => (e.startsWith('read:') ? idx : acc), -1);
  assert.ok(lastReadIdx >= 0, 'Must perform Range.getClientRects() reads');
  assert.ok(firstWriteIdx > lastReadIdx, `All geometry reads (last=${lastReadIdx}) must finish before first DOM write (first=${firstWriteIdx})`);
  assert.equal(appendCalls, 1, 'Newly created find rects must be appended in one DocumentFragment batch');
  assert.equal(events.filter((e) => e === 'write:appendFragment').length, 1, 'findLayerEl append must use DocumentFragment');

  const visibleInitial = ve._findPool.filter((el) => el.style.display !== 'none');
  assert.ok(visibleInitial.length >= 20, 'Visible matches rendered via getClientRects()');
  const activeInitial = visibleInitial.filter((el) => el.className.includes('syki-ve-find-rect-active'));
  assert.equal(activeInitial.length, 1, 'Exactly one active match highlighted');
  assert.ok(activeInitial[0].className.includes('find-match-rect'), 'Active match retains .find-match-rect');

  // Re-render with identical matches & activeIndex: cached style values skip redundant style writes
  events.length = 0;
  appendCalls = 0;
  ve.renderNow();
  assert.equal(appendCalls, 0, 'Steady-state re-render must not append new nodes');
  assert.equal(events.filter((e) => e.startsWith('write:')).length, 0, 'Unchanged geometry must skip redundant style/class writes');

  // Update activeIndex only: all reads still precede writes, and only the 2 toggled rects mutate className
  events.length = 0;
  ed.setSearchMatches(matches, 5);
  const firstWriteIdx2 = events.findIndex((e) => e.startsWith('write:'));
  const lastReadIdx2 = events.reduce((acc, e, idx) => (e.startsWith('read:') ? idx : acc), -1);
  assert.ok(firstWriteIdx2 > lastReadIdx2, 'Pool reuse render must also finish all reads before any DOM write');
  assert.equal(events.filter((e) => e.startsWith('write:style.')).length, 0, 'Changing only activeIndex must not rewrite unchanged style geometry');
  assert.equal(events.filter((e) => e === 'write:className').length, 2, 'Changing activeIndex updates only old and new active className');

  // Verify bounded pool reuse when scrolling and maxRowsPerMatch (60) cap on a multi-line match
  const poolSizeBefore = ve._findPool.length;
  ed.setSearchMatches([{ start: 0, end: ed.value.length }], 0);
  const visibleHugeMatch = ve._findPool.filter((el) => el.style.display !== 'none');
  assert.ok(visibleHugeMatch.length <= 60, `Single match must respect maxRowsPerMatch=60 cap (got ${visibleHugeMatch.length})`);
  assert.ok(ve._findPool.length <= Math.max(poolSizeBefore, 60), 'Find pool stays bounded');
}

// 22c. Wrapped link find-match alignment (DOM Range across span.lnk & _getLineWrapSlices fallback)
{
  const FileAnchorReal = require('./file_anchor.js');
  const prevFA = global.FileAnchor;
  global.FileAnchor = FileAnchorReal;
  const monoCtx = {
    font: '',
    measureText(s) { return { width: String(s).length * 10 }; }
  };
  try {
    const env = createFakeEnv({ padTop: 10, padLeft: 8, padRight: 8, clientWidth: 196 });
    withMeasureCanvas(env, monoCtx, () => {
      const ed = VirtualEditor.mount(env.ta);
      const ve = ed.__sykiVirtualEditor;
      ed.clientWidth = 196; // contentWidth = 196 - 8 - 8 = 180px (18 chars/row at 10px/char)
      ve.invalidateMetrics();
      env.flushRaf();

      const linkLine = 'See [guide](https://example.com/docs) target word';
      ed.value = linkLine + '\nsecond line here';
      env.flushRaf();

      const lineEl0 = ve.getRenderedLineEl(0);
      assert.ok(lineEl0 && lineEl0._hadLinks, 'Line 0 with markdown link must render with _hadLinks = true');
      assert.equal(lineEl0.childNodes.length, 3, 'Link line must contain [text, span.lnk, text]');
      const prefixNode = lineEl0.childNodes[0];
      const linkSpan = lineEl0.childNodes[1];
      const linkTextNode = linkSpan.firstChild;
      const suffixNode = lineEl0.childNodes[2];
      assert.equal(prefixNode.nodeType, 3);
      assert.equal(linkSpan.className, 'lnk');
      assert.equal(linkTextNode.nodeType, 3);
      assert.equal(suffixNode.nodeType, 3);

      // 1) DOM Range fast path on _hadLinks line: inside link, crossing plain->link, crossing link->plain
      let rangeLog = [];
      let nextClientRects = [];
      env.doc.createRange = () => ({
        _startNode: null,
        _startOffset: 0,
        _endNode: null,
        _endOffset: 0,
        setStart(node, offset) { this._startNode = node; this._startOffset = offset; },
        setEnd(node, offset) { this._endNode = node; this._endOffset = offset; },
        getClientRects() {
          rangeLog.push({
            startNode: this._startNode,
            startOffset: this._startOffset,
            endNode: this._endNode,
            endOffset: this._endOffset
          });
          return nextClientRects;
        }
      });

      // 1a. Match inside <span class="lnk">: "guide" (cols 5..10)
      nextClientRects = [{ left: 18, top: 32.4, width: 50, height: 22.4 }];
      ed.setSearchMatches([{ start: 5, end: 10 }], 0);
      assert.equal(rangeLog.length, 1, 'Range.getClientRects must be used for _hadLinks line');
      assert.equal(rangeLog[0].startNode, linkTextNode, 'startNode must resolve inside span.lnk');
      assert.equal(rangeLog[0].startOffset, 1);
      assert.equal(rangeLog[0].endNode, linkTextNode, 'endNode must resolve inside span.lnk');
      assert.equal(rangeLog[0].endOffset, 6);
      let vis = ve._findPool.filter((el) => el.style.display !== 'none');
      assert.equal(vis.length, 1);
      assert.equal(vis[0].style.left, '18px');
      assert.equal(vis[0].style.top, '32px');
      assert.equal(vis[0].style.width, '50px');

      // 1b. Match crossing plain text into <span class="lnk">: "ee [guide" (cols 1..10)
      rangeLog = [];
      nextClientRects = [
        { left: 18, top: 10, width: 30, height: 22.4 },
        { left: 8, top: 32.4, width: 60, height: 22.4 }
      ];
      ed.setSearchMatches([{ start: 1, end: 10 }], 0);
      assert.equal(rangeLog.length, 1);
      assert.equal(rangeLog[0].startNode, prefixNode, 'Cross-boundary match startNode resolves to prefix text node');
      assert.equal(rangeLog[0].startOffset, 1);
      assert.equal(rangeLog[0].endNode, linkTextNode, 'Cross-boundary match endNode resolves to span.lnk text node');
      assert.equal(rangeLog[0].endOffset, 6);
      vis = ve._findPool.filter((el) => el.style.display !== 'none');
      assert.equal(vis.length, 2, 'Cross-boundary wrapped match emits both DOM client rects');
      assert.equal(vis[0].style.top, '10px');
      assert.equal(vis[1].style.top, '32px');

      // 1c. Match crossing <span class="lnk"> into trailing plain text: "docs) tar" (cols 32..41)
      rangeLog = [];
      nextClientRects = [
        { left: 108, top: 54.8, width: 50, height: 22.4 },
        { left: 8, top: 77.2, width: 30, height: 22.4 }
      ];
      ed.setSearchMatches([{ start: 32, end: 41 }], 0);
      assert.equal(rangeLog.length, 1);
      assert.equal(rangeLog[0].startNode, linkTextNode);
      assert.equal(rangeLog[0].startOffset, 28);
      assert.equal(rangeLog[0].endNode, suffixNode);
      assert.equal(rangeLog[0].endOffset, 4);

      // 1d. IME composition lines (_hadComp = true) remain excluded from DOM Range measurement
      rangeLog = [];
      ed.setSelectionRange(0, 0);
      ve.inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
      ve.inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'あ' }));
      env.flushRaf();
      assert.equal(ve.getRenderedLineEl(0)._hadComp, true, 'Active IME composition must mark line _hadComp = true');
      ed.setSearchMatches([{ start: 38, end: 44 }], 0);
      assert.equal(rangeLog.length, 0, '_hadComp line must remain excluded from DOM Range measurement');
      ve.inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '' }));
      env.flushRaf();
      assert.equal(ve.getRenderedLineEl(0)._hadLinks, true, 'Ending empty IME composition restores link rendering');

      // 2) Fallback to _getLineWrapSlices when getClientRects() returns empty
      // Slices at 180px (10px/char):
      //   row 0: "See " (0..4)
      //   row 1: "[guide](https://ex" (4..22)
      //   row 2: "ample.com/docs) " (22..38)
      //   row 3: "target word" (38..49)
      const expectedSlices = ve._getLineWrapSlices(linkLine, 180);
      assert.equal(expectedSlices.length, 4, 'Wrapped link line should have 4 word-wrapped slices');
      assert.equal(expectedSlices[3].start, 38, '"target" must start on slice 3 (col 38)');

      rangeLog = [];
      nextClientRects = [];
      const targetStart = linkLine.indexOf('target');
      const targetEnd = targetStart + 'target'.length;
      ed.setSearchMatches([{ start: targetStart, end: targetEnd }], 0);
      assert.equal(rangeLog.length, 1, 'Range was attempted before falling back on empty rects');
      vis = ve._findPool.filter((el) => el.style.display !== 'none');
      assert.equal(vis.length, 1, 'Single-row wrapped match emits 1 rect via _getLineWrapSlices');
      assert.equal(vis[0].style.left, '8px', 'Fallback rect left aligns to start of wrapped row 3 (not modulo drift)');
      assert.equal(vis[0].style.top, Math.round(10 + 3 * 22.4) + 'px', 'Fallback rect top aligns to row 3');
      assert.equal(vis[0].style.width, '60px', 'Fallback rect width matches "target" (6 * 10px)');

      // 3) Fallback to _getLineWrapSlices when hostRect has zero size
      const origGetRect = ed.getBoundingClientRect;
      ed.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 });
      nextClientRects = [{ left: 999, top: 999, width: 99, height: 22.4 }];
      rangeLog = [];
      ed.setSearchMatches([{ start: targetStart, end: targetEnd }], 0);
      assert.equal(rangeLog.length, 0, 'Zero-sized hostRect must skip getClientRects and fall back');
      vis = ve._findPool.filter((el) => el.style.display !== 'none');
      assert.equal(vis.length, 1);
      assert.equal(vis[0].style.left, '8px');
      assert.equal(vis[0].style.top, Math.round(10 + 3 * 22.4) + 'px');
      assert.equal(vis[0].style.width, '60px');
      ed.getBoundingClientRect = origGetRect;

      // 4) Multi-row wrapped match & multi-line continuation in fallback mode
      nextClientRects = [];
      const spanStart = linkLine.indexOf('example');
      const spanEnd = linkLine.length + 1 + 'second'.length; // crosses into line 1
      ed.setSearchMatches([{ start: spanStart, end: spanEnd }], 0);
      vis = ve._findPool.filter((el) => el.style.display !== 'none');
      // Row 1 (cols 20..22: "ex"), Row 2 (cols 22..38), Row 3 (cols 38..49 + continuation to contentWidth), Line 1 row 0 ("second")
      assert.equal(vis.length, 4, 'Multi-row + multi-line match emits rects for each covered slice and continuation');
      assert.equal(vis[0].style.left, (8 + (20 - 4) * 10) + 'px', 'Row 1 starts at "ex" offset inside slice 1');
      assert.equal(vis[0].style.width, '20px', 'Row 1 width covers "ex" (20px)');
      assert.equal(vis[1].style.left, '8px', 'Row 2 starts at left edge');
      assert.equal(vis[1].style.width, '160px', 'Row 2 width covers "ample.com/docs) " (160px)');
      assert.equal(vis[2].style.left, '8px', 'Row 3 starts at left edge');
      assert.equal(vis[2].style.width, '180px', 'Last slice of multi-line match extends to contentWidth');
      assert.equal(vis[3].style.top, Math.round(10 + 4 * 22.4) + 'px', 'Line 1 match starts immediately after 4 wrapped rows of line 0');
      assert.equal(vis[3].style.width, '60px', 'Line 1 match covers "second" (60px)');

      // 5) maxRowsPerMatch (60) limit preserved on extremely long wrapped match
      ed.value = 'a'.repeat(18 * 80); // 80 wrapped rows
      env.flushRaf();
      ed.setSearchMatches([{ start: 0, end: ed.value.length }], 0);
      vis = ve._findPool.filter((el) => el.style.display !== 'none');
      assert.equal(vis.length, 60, 'Single match must stay capped at maxRowsPerMatch (60)');
    });
  } finally {
    if (prevFA === undefined) delete global.FileAnchor;
    else global.FileAnchor = prevFA;
  }
}

// 23. Light-DOM ARIA links: label[for] -> aria-labelledby, host.setAttribute/removeAttribute forwarding, and A11y.ensureEditorDescribedBy
{
  const env = createFakeEnv();
  const label = env.doc.createElement('label');
  label.setAttribute('for', 'editor');
  label.textContent = 'Markdown editor';
  env.wrapper.appendChild(label);
  env.doc.querySelector = (sel) => (sel === 'label[for="editor"]' ? label : null);
  env.doc.getElementById = (id) => (id === 'editor' ? ed : null);

  const ed = VirtualEditor.mount(env.ta);
  const inputEl = ed.__sykiVirtualEditor.inputEl;

  assert.equal(ed.getAttribute('role'), null, 'Host must not have role="textbox"');
  assert.equal(ed.getAttribute('aria-multiline'), null, 'Host must not have aria-multiline');
  assert.equal(label.id, 'editor-label', 'Label without ID receives stable <id>-label');
  assert.equal(inputEl.getAttribute('aria-labelledby'), 'editor-label', 'inputEl links to label via aria-labelledby');
  assert.equal(inputEl.getAttribute('aria-label'), null, 'inputEl does not freeze a static aria-label snapshot when linked via aria-labelledby');
  assert.equal(inputEl.getAttribute('aria-describedby'), 'stat-editor-exit-hint');

  // Dynamic i18n label update stays live via aria-labelledby without remounting
  label.textContent = 'Markdown エディタ';
  assert.equal(inputEl.getAttribute('aria-labelledby'), 'editor-label');
  assert.equal(label.textContent, 'Markdown エディタ');

  // host.setAttribute / removeAttribute forward ARIA attributes directly to inputEl
  ed.setAttribute('aria-describedby', 'stat-editor-exit-hint extra-hint');
  assert.equal(inputEl.getAttribute('aria-describedby'), 'stat-editor-exit-hint extra-hint');
  assert.equal(ed.getAttribute('aria-describedby'), null, 'host.setAttribute must not duplicate aria-describedby on host');
  ed.removeAttribute('aria-describedby');
  assert.equal(inputEl.getAttribute('aria-describedby'), null);

  // A11y.syncEditorExitHint (via ensureEditorDescribedBy) targets light-DOM inputEl
  const A11y = require('./a11y.js');
  A11y.syncEditorExitHint(env.doc, 'F6');
  assert.equal(inputEl.getAttribute('aria-describedby'), 'stat-editor-exit-hint');
  assert.equal(ed.getAttribute('aria-describedby'), null);
}

// 24. Initial disabled & readOnly state propagation at mount and dynamic facade setters without host ARIA duplication
{
  const env = createFakeEnv();
  env.ta.disabled = true;
  env.ta.readOnly = true;
  const ed = VirtualEditor.mount(env.ta);
  const inputEl = ed.__sykiVirtualEditor.inputEl;

  assert.equal(ed.disabled, true);
  assert.equal(ed.readOnly, true);
  assert.equal(inputEl.disabled, true, 'Initial disabled must propagate to inputEl at mount');
  assert.equal(inputEl.readOnly, true, 'Initial readOnly must propagate to inputEl at mount');
  assert.equal(ed.getAttribute('aria-disabled'), null, 'Non-textbox host must not duplicate aria-disabled');
  assert.equal(ed.getAttribute('aria-readonly'), null, 'Non-textbox host must not duplicate aria-readonly');

  ed.disabled = false;
  ed.readOnly = false;
  assert.equal(inputEl.disabled, false);
  assert.equal(inputEl.readOnly, false);
  assert.equal(ed.getAttribute('aria-disabled'), null);
  assert.equal(ed.getAttribute('aria-readonly'), null);

  ed.disabled = true;
  assert.equal(inputEl.disabled, true);
  assert.equal(ed.getAttribute('aria-disabled'), null);
}

// 25. Windowed text & selection mirroring (<=32KB full buffer, >32KB caret-centered 40-line window, diffing edits)
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  const ve = ed.__sykiVirtualEditor;
  const inputEl = ve.inputEl;

  // Small document (<= 32KB): full buffer & selection synced across setters, focus, applyTransaction
  ed.value = 'alpha\nbeta\ngamma';
  assert.equal(inputEl.value, 'alpha\nbeta\ngamma');
  assert.equal(inputEl.selectionStart, 16);
  assert.equal(inputEl.selectionEnd, 16);

  ed.setSelectionRange(6, 10, 'backward');
  assert.equal(inputEl.selectionStart, 6);
  assert.equal(inputEl.selectionEnd, 10);
  assert.equal(inputEl.selectionDirection, 'backward');

  ed.selectionStart = 2;
  assert.equal(inputEl.selectionStart, 2);
  ed.selectionEnd = 5;
  assert.equal(inputEl.selectionEnd, 5);
  ed.selectionDirection = 'forward';
  assert.equal(inputEl.selectionDirection, 'forward');

  // Diff edit on repeated characters respects caret position
  ed.value = 'aaa';
  ed.setSelectionRange(1, 1);
  insertIntoInputEl(inputEl, 'a');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'a' }));
  assert.equal(ed.value, 'aaaa');
  assert.equal(ed.selectionStart, 2);
  assert.equal(inputEl.selectionStart, 2);

  // Backspace via native input event diffs accurately
  inputEl.value = 'aaa';
  inputEl.setSelectionRange(1, 1);
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
  assert.equal(ed.value, 'aaa');
  assert.equal(ed.selectionStart, 1);

  // Large document (> 32KB): mirrors bounded caret-centered line window
  const lines = Array.from({ length: 3000 }, (_, i) => `Line ${String(i).padStart(4, '0')}: payload text here`);
  const bigDoc = lines.join('\n');
  assert.ok(bigDoc.length > VirtualEditor.MIRROR_FULL_MAX_CHARS, 'Document must exceed full-mirror threshold');
  ed.value = bigDoc;

  const midOffset = ve.buffer.lineColToOffset(1500, 5);
  ed.setSelectionRange(midOffset, midOffset + 4, 'forward');
  ed.focus();
  assert.ok(inputEl.value.length < bigDoc.length, 'Large doc must mirror a bounded window instead of full buffer');
  assert.ok(inputEl.value.includes('Line 1500:'), 'Window must include active caret line');
  assert.ok(!inputEl.value.includes('Line 0000:'), 'Window must exclude distant lines');
  assert.equal(inputEl.value.slice(inputEl.selectionStart, inputEl.selectionEnd), '1500', 'Local selection must align with active document selection');
  assert.equal(inputEl.selectionDirection, 'forward');

  // Editing inside the windowed mirror updates the exact document offset
  insertIntoInputEl(inputEl, 'XXXX');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'XXXX' }));
  assert.equal(ve.buffer.getLine(1500), 'Line XXXX: payload text here', 'Windowed input diff must apply at exact global document offset');

  // Cross-window selection: Select All + ASCII insertion on a 44,000-char Japanese note
  const jpLines = Array.from({ length: 1000 }, (_, i) => `見出し${String(i).padStart(4, '0')}：これは長文日本語ノートのテスト本文です。あいうえお`);
  const bigJpDoc = jpLines.join('\n');
  assert.ok(bigJpDoc.length > VirtualEditor.MIRROR_FULL_MAX_CHARS, 'Japanese test doc must exceed full-mirror threshold');
  ed.value = bigJpDoc;
  ed.focus();
  ed.select();
  assert.ok(inputEl.value.length < bigJpDoc.length, 'Select All must keep mirror window bounded');
  insertIntoInputEl(inputEl, 'replaced');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'replaced' }));
  assert.equal(ed.value, 'replaced', 'Select All + ASCII input must replace entire large document');
  assert.equal(ed.selectionStart, 8);
  assert.equal(ed.selectionEnd, 8);

  // Cross-window selection: Select All + Japanese insertion (sharing prefix chars with mirror)
  ed.value = bigJpDoc;
  ed.select();
  const sharedJp = '見出し置換テスト';
  insertIntoInputEl(inputEl, sharedJp);
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: sharedJp }));
  assert.equal(ed.value, sharedJp, 'Select All + Japanese input must replace entire large document without prefix trimming');
  assert.equal(ed.selectionStart, sharedJp.length);
  assert.equal(ed.selectionEnd, sharedJp.length);

  // Cross-window selection: Select All + native deleteContentBackward
  ed.value = bigJpDoc;
  ed.select();
  insertIntoInputEl(inputEl, '');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
  assert.equal(ed.value, '', 'Select All + native deleteContentBackward must clear entire large document');
  assert.equal(ed.selectionStart, 0);
  assert.equal(ed.selectionEnd, 0);

  // Cross-window selection: Forward partial selection spanning outside mirrorStart
  ed.value = bigDoc;
  const fwdStart = ve.buffer.lineColToOffset(10, 5);
  const fwdEnd = ve.buffer.lineColToOffset(2500, 9);
  ed.setSelectionRange(fwdStart, fwdEnd, 'forward');
  assert.ok(ve._selStart < ve._mirrorStart && ve._selEnd <= ve._mirrorEnd, 'Forward selection must start before mirror window');
  insertIntoInputEl(inputEl, 'FWD_OK');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'FWD_OK' }));
  assert.equal(
    ed.value,
    bigDoc.slice(0, fwdStart) + 'FWD_OK' + bigDoc.slice(fwdEnd),
    'Forward cross-window selection replacement must replace full [fwdStart, fwdEnd] range'
  );
  assert.equal(ed.selectionStart, fwdStart + 6);
  assert.equal(ed.selectionEnd, fwdStart + 6);

  // Cross-window selection: Backward partial selection spanning outside mirrorEnd
  ed.value = bigDoc;
  const bwdStart = ve.buffer.lineColToOffset(10, 5);
  const bwdEnd = ve.buffer.lineColToOffset(2500, 9);
  ed.setSelectionRange(bwdStart, bwdEnd, 'backward');
  assert.ok(ve._selStart >= ve._mirrorStart && ve._selEnd > ve._mirrorEnd, 'Backward selection must end after mirror window');
  insertIntoInputEl(inputEl, 'BWD_OK');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'BWD_OK' }));
  assert.equal(
    ed.value,
    bigDoc.slice(0, bwdStart) + 'BWD_OK' + bigDoc.slice(bwdEnd),
    'Backward cross-window selection replacement must replace full [bwdStart, bwdEnd] range'
  );
  assert.equal(ed.selectionStart, bwdStart + 6);
  assert.equal(ed.selectionEnd, bwdStart + 6);

  // Cross-window selection: Backward partial selection + native deleteContentBackward
  ed.value = bigDoc;
  ed.setSelectionRange(bwdStart, bwdEnd, 'backward');
  insertIntoInputEl(inputEl, '');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
  assert.equal(
    ed.value,
    bigDoc.slice(0, bwdStart) + bigDoc.slice(bwdEnd),
    'Native deleteContentBackward over backward cross-window selection must delete full range'
  );
  assert.equal(ed.selectionStart, bwdStart);
  assert.equal(ed.selectionEnd, bwdStart);

  // Cross-window selection: Fallback diff path (edit extending past selE with shared prefix chars)
  ed.value = bigDoc;
  ed.setSelectionRange(fwdStart, fwdEnd, 'forward');
  const mirrorPrefix = inputEl.value.slice(0, 4);
  const localEndBefore = inputEl.selectionEnd;
  inputEl.value = mirrorPrefix + inputEl.value.slice(localEndBefore + 2);
  inputEl.setSelectionRange(mirrorPrefix.length, mirrorPrefix.length, 'none');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: mirrorPrefix }));
  assert.equal(
    ed.value,
    bigDoc.slice(0, fwdStart) + mirrorPrefix + bigDoc.slice(fwdEnd + 2),
    'Fallback diff path must expand cross-window start without dropping shared prefix text'
  );

  // Unchanged in-window typing on a large document keeps bounded mirror and exact local edit
  ed.value = bigDoc;
  const inWinPos = ve.buffer.lineColToOffset(1200, 11);
  ed.setSelectionRange(inWinPos, inWinPos, 'none');
  assert.ok(inputEl.value.length < bigDoc.length, 'In-window caret must keep mirror bounded');
  insertIntoInputEl(inputEl, 'ABC');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'ABC' }));
  assert.equal(
    ve.buffer.getLine(1200),
    'Line 1200: ABCpayload text here',
    'In-window typing on large document must remain unaffected'
  );
}

// 26. Focus-identity resolution via VirtualEditor.resolveEditorElement
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  const inputEl = ed.__sykiVirtualEditor.inputEl;

  ed.focus();
  assert.equal(env.doc.activeElement, inputEl, 'Light-DOM inputEl holds document.activeElement');
  assert.equal(VirtualEditor.resolveEditorElement(env.doc.activeElement), ed, 'resolveEditorElement maps inputEl to host');
  assert.equal(VirtualEditor.resolveEditorElement(ed), ed, 'resolveEditorElement maps host to itself');
  assert.equal(VirtualEditor.resolveEditorElement(env.wrapper), null, 'resolveEditorElement returns null for non-editor elements');
}

// 27. Decoupled subsystems (LineBuffer, ViewportRenderer, SelectionOverlay, FindOverlay, InputSink) & post-scroll logical-line lookup
{
  assert.equal(typeof VirtualEditor.LineBuffer, 'function', 'VirtualEditor.LineBuffer must be exported');
  assert.equal(typeof VirtualEditor.ViewportRenderer, 'function', 'VirtualEditor.ViewportRenderer must be exported');
  assert.equal(typeof VirtualEditor.SelectionOverlay, 'function', 'VirtualEditor.SelectionOverlay must be exported');
  assert.equal(typeof VirtualEditor.FindOverlay, 'function', 'VirtualEditor.FindOverlay must be exported');
  assert.equal(typeof VirtualEditor.InputSink, 'function', 'VirtualEditor.InputSink must be exported');

  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  const ve = ed.__sykiVirtualEditor;
  assert.ok(ve.viewport instanceof VirtualEditor.ViewportRenderer);
  assert.ok(ve.selectionOverlay instanceof VirtualEditor.SelectionOverlay);
  assert.ok(ve.findOverlay instanceof VirtualEditor.FindOverlay);
  assert.ok(ve.inputSink instanceof VirtualEditor.InputSink);

  const lines = Array.from({ length: 120 }, (_, i) => `Row ${i} target token`);
  ed.value = lines.join('\n');
  env.flushRaf();
  assert.ok(ve.getRenderedLineEl(0), 'line 0 must be rendered initially');
  assert.equal(ve.getRenderedLineEl(90), null, 'line 90 must not be rendered before scroll');

  // Scroll down to trigger pool recycling (logical line indices diverge from _linePool positions)
  ed.scrollTop = 70 * ve._lineHeight;
  ve.renderNow();
  const el70 = ve.getRenderedLineEl(70);
  assert.ok(el70, 'getRenderedLineEl(70) must return rendered DOM node after scroll');
  assert.equal(el70.textContent, 'Row 70 target token', 'getRenderedLineEl(70) must match logical line 70 after recycling');
  assert.equal(ve.findOverlay.resolveLineEl(ve.viewport, 70), el70, 'FindOverlay must resolve line via logical-line lookup');

  // Render find highlights on recycled post-scroll line 70
  const start70 = ve.buffer.lineColToOffset(70, 7);
  ve.setSearchMatches([{ start: start70, end: start70 + 6 }], 0);
  const visibleFindRects = ve._findPool.filter((el) => el.style.display !== 'none');
  assert.ok(visibleFindRects.length >= 1, 'FindOverlay must render highlight rect on post-scroll recycled line');
  assert.ok(visibleFindRects[0].className.includes('syki-ve-find-rect-active'), 'Active match rect must have active class');

  ve.destroy();
  assert.equal(ve.getRenderedLineEl(70), null, 'destroy() must clear ViewportRenderer active lines');
  assert.equal(ve.findOverlay.matches.length, 0, 'destroy() must clear FindOverlay matches');
  assert.equal(ve.inputSink.inputEl, null, 'destroy() must release InputSink reference');
}

// 28. Input proxy wrap="off", zero redundant mirror writes on native typing, and coalesced selection-only mirror sync
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  const ve = ed.__sykiVirtualEditor;
  const inputEl = ve.inputEl;

  // wrap="off" attribute is set on mounted inputEl
  assert.equal(inputEl.getAttribute('wrap'), 'off', 'Mounted inputEl must set wrap="off"');

  // Instrument inputEl.value setter and setSelectionRange to count redundant writes
  let valueWrites = 0;
  let selWrites = 0;
  let internalVal = inputEl.value;
  Object.defineProperty(inputEl, 'value', {
    configurable: true,
    enumerable: true,
    get() { return internalVal; },
    set(v) {
      valueWrites++;
      internalVal = String(v == null ? '' : v);
    }
  });
  const origSetSel = inputEl.setSelectionRange.bind(inputEl);
  inputEl.setSelectionRange = function (s, e, dir) {
    selWrites++;
    return origSetSel(s, e, dir);
  };

  // Medium document (<= 32KB): native typing inside active mirror window must not rewrite inputEl.value or selection
  ed.value = 'Hello world\nSecond line';
  ed.setSelectionRange(5, 5, 'none');
  env.flushRaf();

  valueWrites = 0;
  selWrites = 0;
  // Simulate native browser insertion into inputEl before firing input event
  internalVal = internalVal.slice(0, 5) + '!' + internalVal.slice(5);
  origSetSel(6, 6, 'forward');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: '!' }));
  assert.equal(ed.value, 'Hello! world\nSecond line');
  assert.equal(ed.selectionStart, 6);
  assert.equal(valueWrites, 0, 'Native insertText inside mirror window must not redundantly rewrite inputEl.value');
  assert.equal(selWrites, 0, 'Native insertText with matching collapsed caret must not redundantly call setSelectionRange');

  // Native backspace inside mirror window must not rewrite inputEl.value or selection
  internalVal = internalVal.slice(0, 5) + internalVal.slice(6);
  origSetSel(5, 5, 'forward');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
  assert.equal(ed.value, 'Hello world\nSecond line');
  assert.equal(ed.selectionStart, 5);
  assert.equal(valueWrites, 0, 'Native deleteContentBackward inside mirror window must not redundantly rewrite inputEl.value');
  assert.equal(selWrites, 0, 'Native deleteContentBackward must not redundantly call setSelectionRange');

  // Large document (> 32KB): native typing inside active mirror window skips redundant rewrites
  const bigLines = Array.from({ length: 2000 }, (_, i) => `Line ${String(i).padStart(4, '0')}: payload text here`);
  ed.value = bigLines.join('\n');
  const midPos = ve.buffer.lineColToOffset(1000, 11);
  ed.setSelectionRange(midPos, midPos, 'none');
  env.flushRaf();

  valueWrites = 0;
  selWrites = 0;
  const localPos = inputEl.selectionStart;
  internalVal = internalVal.slice(0, localPos) + 'Z' + internalVal.slice(localPos);
  origSetSel(localPos + 1, localPos + 1, 'forward');
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'Z' }));
  assert.equal(ve.buffer.getLine(1000), 'Line 1000: Zpayload text here');
  assert.equal(valueWrites, 0, 'Windowed native typing on >32KB note must not redundantly rewrite inputEl.value');
  assert.equal(selWrites, 0, 'Windowed native typing on >32KB note must not redundantly call setSelectionRange');

  // Selection-only updates via arrow keys coalesce onto the scheduled render frame
  ed.value = 'abcdef';
  ed.setSelectionRange(0, 0, 'none');
  env.flushRaf();
  selWrites = 0;
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight' }));
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight' }));
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight' }));
  assert.equal(ed.selectionStart, 3, 'Host selectionStart updates synchronously on ArrowRight');
  assert.equal(selWrites, 0, 'Repeated ArrowRight selection-only updates coalesce onto rAF instead of syncing synchronously');
  env.flushRaf();
  assert.equal(selWrites, 1, 'Scheduled render frame performs exactly one coalesced mirror sync');
  assert.equal(inputEl.selectionStart, 3);

  // Typing immediately after ArrowLeft (before rAF) flushes pending mirror sync via beforeinput
  selWrites = 0;
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowLeft' }));
  assert.equal(ed.selectionStart, 2);
  assert.equal(selWrites, 0);
  inputEl.dispatchEvent(new FakeEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: 'X' }));
  assert.equal(selWrites, 1, 'beforeinput flushes pending mirror sync before browser mutates inputEl');
  assert.equal(inputEl.selectionStart, 2);

  // Immediate synchronous mirror sync on focus, compositionstart, copy, and setSelectionRange
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight' }));
  assert.equal(ve._mirrorDirty, true);
  inputEl.dispatchEvent(new FakeEvent('focus', { bubbles: false }));
  assert.equal(ve._mirrorDirty, false, 'focus must flush mirror sync synchronously');
  assert.equal(inputEl.selectionStart, 3);

  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight' }));
  assert.equal(ve._mirrorDirty, true);
  inputEl.dispatchEvent(new FakeEvent('copy', { bubbles: true, cancelable: true }));
  assert.equal(ve._mirrorDirty, false, 'copy must flush mirror sync synchronously');
  assert.equal(inputEl.selectionStart, 4);

  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight' }));
  assert.equal(ve._mirrorDirty, true);
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  assert.equal(ve._mirrorDirty, false, 'compositionstart must flush mirror sync synchronously');
  assert.equal(inputEl.selectionStart, 5);
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '' }));

  ed.setSelectionRange(1, 3, 'forward');
  assert.equal(ve._mirrorDirty, false, 'setSelectionRange must sync synchronously');
  assert.equal(inputEl.selectionStart, 1);
  assert.equal(inputEl.selectionEnd, 3);
}

// 29. _lineStructureVersion increments on setValue and line-structure edits, not single-line edits
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  const ve = ed.__sykiVirtualEditor;

  const v0 = ve._lineStructureVersion;
  ed.value = 'line1\nline2';
  const v1 = ve._lineStructureVersion;
  assert.ok(v1 > v0, 'setValue must increment _lineStructureVersion');

  // Single-line edit does not increment _lineStructureVersion
  ve.applyTransaction(5, 5, ' abc', { dispatchInput: false });
  assert.equal(ve._lineStructureVersion, v1, 'single-line insertion must not increment _lineStructureVersion');

  // No-op edit does not increment _lineStructureVersion
  ve.applyTransaction(5, 5, '', { dispatchInput: false });
  assert.equal(ve._lineStructureVersion, v1, 'no-op edit must not increment _lineStructureVersion');

  // Newline insertion increments _lineStructureVersion
  ve.applyTransaction(5, 5, '\n', { dispatchInput: false });
  const v2 = ve._lineStructureVersion;
  assert.equal(v2, v1 + 1, 'newline insertion must increment _lineStructureVersion');

  // Removing a newline increments _lineStructureVersion
  ve.applyTransaction(5, 6, '', { dispatchInput: false });
  assert.equal(ve._lineStructureVersion, v2 + 1, 'newline deletion must increment _lineStructureVersion');
}

// 30. Word-boundary shortcuts and double-click scan LineBuffer directly without calling getValue()
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  const ve = ed.__sykiVirtualEditor;
  const inputEl = ve.inputEl;

  ed.value = 'alpha beta\n\n  gamma...delta\n日本語 テスト';
  env.flushRaf();
  // Invalidate _cachedValue with a single-line edit so getValue() would have to join lines
  ve.applyTransaction(5, 5, '', { dispatchInput: false });
  ve.buffer._cachedValue = null;

  let getValueCalls = 0;
  const origGetValue = ve.buffer.getValue.bind(ve.buffer);
  ve.buffer.getValue = function () {
    getValueCalls++;
    throw new Error('word-boundary operations must not call LineBuffer.getValue()');
  };

  // Ctrl+ArrowRight across words, newlines, whitespace, punctuation, and Japanese
  ed.setSelectionRange(0, 0);
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight', ctrlKey: true }));
  assert.equal(ed.selectionStart, 5, 'Ctrl+ArrowRight stops at end of alpha');
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight', ctrlKey: true }));
  assert.equal(ed.selectionStart, 10, 'Ctrl+ArrowRight skips space to end of beta');
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight', ctrlKey: true }));
  assert.equal(ed.selectionStart, 19, 'Ctrl+ArrowRight crosses blank lines and spaces to end of gamma');
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight', ctrlKey: true }));
  assert.equal(ed.selectionStart, 22, 'Ctrl+ArrowRight stops after punctuation run ...');
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight', ctrlKey: true }));
  assert.equal(ed.selectionStart, 27, 'Ctrl+ArrowRight stops at end of delta');
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight', ctrlKey: true }));
  assert.equal(ed.selectionStart, 31, 'Ctrl+ArrowRight crosses newline to end of 日本語');

  // Ctrl+ArrowLeft back across newline and words
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowLeft', ctrlKey: true }));
  assert.equal(ed.selectionStart, 28, 'Ctrl+ArrowLeft moves to start of 日本語');
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowLeft', ctrlKey: true }));
  assert.equal(ed.selectionStart, 22, 'Ctrl+ArrowLeft crosses newline to start of delta');
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowLeft', ctrlKey: true }));
  assert.equal(ed.selectionStart, 19, 'Ctrl+ArrowLeft crosses punctuation run ...');
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowLeft', ctrlKey: true }));
  assert.equal(ed.selectionStart, 14, 'Ctrl+ArrowLeft moves to start of gamma');
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowLeft', ctrlKey: true }));
  assert.equal(ed.selectionStart, 6, 'Ctrl+ArrowLeft crosses blank lines to start of beta');

  // Double-click word selection on 'gamma' (offset 16)
  ve._hitTestClient = () => 16;
  ed.dispatchEvent(new FakeEvent('mousedown', { bubbles: true, cancelable: true, button: 0, detail: 2, clientX: 20, clientY: 20 }));
  assert.equal(ed.selectionStart, 14, 'double-click selects start of gamma');
  assert.equal(ed.selectionEnd, 19, 'double-click selects end of gamma');

  // Ctrl+Backspace and Ctrl+Delete
  ed.setSelectionRange(10, 10);
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Backspace', ctrlKey: true }));
  assert.equal(ve.buffer.getLine(0), 'alpha ', 'Ctrl+Backspace deletes beta without getValue()');

  ed.setSelectionRange(0, 0);
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Delete', ctrlKey: true }));
  assert.equal(ve.buffer.getLine(0), ' ', 'Ctrl+Delete deletes alpha without getValue()');

  assert.equal(getValueCalls, 0, 'Zero LineBuffer.getValue() calls during word-boundary navigation, double-click, and deletion');
  ve.buffer.getValue = origGetValue;
}

// 31. updateResultAccent caches parsed blocks and gutter metrics for VirtualEditor
{
  const fs = require('fs');
  const path = require('path');
  const vm = require('vm');
  const ResultBlocks = require('./result_blocks.js');
  const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

  function extractFn(src, sig) {
    const start = src.indexOf(sig);
    assert.ok(start !== -1, `Could not find ${sig} in app.js`);
    let i = src.indexOf('{', start);
    let depth = 0;
    for (; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') {
        depth--;
        if (depth === 0) return src.slice(start, i + 1);
      }
    }
    throw new Error(`Unterminated ${sig}`);
  }

  const updateResultAccentSrc = extractFn(appSrc, 'function updateResultAccent(el, editor, rows)');

  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  const ve = ed.__sykiVirtualEditor;
  ve._lineHeight = 22.4;

  const gutterEl = env.doc.createElement('div');
  gutterEl.clientWidth = 40;
  gutterEl.style.fontSize = '14px';

  let findCalls = 0;
  let getComputedStyleCalls = 0;
  let getValueCalls = 0;

  const wrappedRB = {
    findResultBlocks(text) {
      findCalls++;
      return ResultBlocks.findResultBlocks(text);
    },
    accentBars: ResultBlocks.accentBars,
  };

  const sandbox = vm.createContext({
    window: {
      ResultBlocks: wrappedRB,
      getComputedStyle() {
        getComputedStyleCalls++;
        return { fontSize: '14px', lineHeight: '22.4px', paddingTop: '8px' };
      },
    },
    document: env.doc,
    resultAccents: new WeakMap(),
    lineGutters: new WeakMap(),
    gutterRowPitch: () => ve._lineHeight,
  });
  vm.runInContext(updateResultAccentSrc, sandbox);

  ed.value = 'header\n<!-- syki:res r1 -->\nbody line\n<!-- /syki:res -->\ntail';
  env.flushRaf();
  sandbox.updateResultAccent(gutterEl, ed, null);
  assert.equal(findCalls, 1, 'initial render scans result blocks once');
  assert.equal(getComputedStyleCalls, 1, 'initial render reads computed style once');
  assert.ok(gutterEl.children.length === 1, 'overlay created for result block');

  // Spy on LineBuffer.getValue()
  const origGetValue = ve.buffer.getValue.bind(ve.buffer);
  ve.buffer.getValue = function () {
    getValueCalls++;
    return origGetValue();
  };

  // Single-line edit inside result body: neither _syntaxVersion nor _lineStructureVersion changes
  ve.applyTransaction(30, 30, ' more', { dispatchInput: false });
  sandbox.updateResultAccent(gutterEl, ed, null);
  assert.equal(getValueCalls, 0, 'single-line edit reuses cached blocks without LineBuffer.getValue()');
  assert.equal(findCalls, 1, 'single-line edit does not re-run RB.findResultBlocks');
  assert.equal(getComputedStyleCalls, 1, 'single-line edit does not call window.getComputedStyle');

  // Enter above result block: _lineStructureVersion increments -> recomputes blocks, shifts bars, NO getComputedStyle
  const beforeTop = gutterEl.children[0].children[0].style.top;
  ve.applyTransaction(0, 0, '\n', { dispatchInput: false });
  sandbox.updateResultAccent(gutterEl, ed, new Uint32Array(ve.buffer.getLineCount()).fill(1));
  const afterTop = gutterEl.children[0].children[0].style.top;
  assert.equal(findCalls, 2, 'newline edit increments _lineStructureVersion and recomputes blocks');
  assert.notEqual(afterTop, beforeTop, 'accent bar shifts down when newline is inserted above block');
  assert.equal(getComputedStyleCalls, 1, 'newline edit must not trigger window.getComputedStyle for VirtualEditor');

  // Changing _lineHeight invalidates fontKey and re-reads computed style
  ve._lineHeight = 25.6;
  sandbox.updateResultAccent(gutterEl, ed, null);
  assert.equal(getComputedStyleCalls, 2, 'changing ve._lineHeight re-reads computed style');
}

// 32. Buffer-aware incremental row layout contract: 0 LineBuffer.getValue() joins across wrapped/newline/tab/CJK/over-150k edits
{
  const LineGutterReal = require('./line_gutter.js');
  const env = createFakeEnv({ padTop: 0, padLeft: 0, padRight: 0, clientWidth: 240, clientHeight: 224 });
  const prevLineGutter = global.LineGutter;
  const prevDoc = global.document;
  const prevGcs = global.getComputedStyle;
  const prevHTMLCanvas = global.HTMLCanvasElement;
  const prevSharedCanvas = global.__sykiMeasureCanvas;

  const monoCtx = {
    font: '',
    measureText(s) {
      let w = 0;
      for (let i = 0; i < s.length; i++) w += s.charCodeAt(i) >= 0x3000 ? 14 : 8.4;
      return { width: w };
    }
  };
  global.LineGutter = LineGutterReal;
  global.document = env.doc;
  global.getComputedStyle = env.win.getComputedStyle;
  global.HTMLCanvasElement = function FakeCanvas() {};
  global.__sykiMeasureCanvas = { doc: env.doc, ctx: monoCtx };

  try {
    const ed = VirtualEditor.mount(env.ta);
    const ve = ed.__sykiVirtualEditor;
    ed.clientWidth = 240;
    ed.clientHeight = 224;
    ve.invalidateMetrics();

    const baseLines = [
      'short header',
      'wrapped line: ' + 'word '.repeat(14),
      '\t\tindented_call(arg1, arg2, arg3);',
      '日本語の折り返し確認テスト文章です。'.repeat(2),
      'tail line'
    ];
    ed.value = baseLines.join('\n');
    env.flushRaf();

    let getValueCalls = 0;
    const origGetValue = ve.buffer.getValue.bind(ve.buffer);
    ve.buffer.getValue = function () {
      getValueCalls++;
      return origGetValue();
    };

    function assertOffsetsMatchRows(label) {
      assert.ok(ve._rows && ve._rowOffsets, `${label}: _rows and _rowOffsets must exist`);
      let acc = 0;
      for (let i = 0; i < ve._rows.length; i++) {
        assert.equal(ve._rowOffsets[i], acc, `${label}: _rowOffsets[${i}] mismatch`);
        acc += ve._rows[i] || 1;
      }
      assert.equal(ve._totalRows, acc, `${label}: _totalRows mismatch`);
    }

    assertOffsetsMatchRows('initial');

    // Wrapped ASCII edit
    const posWrap = ve.buffer.lineColToOffset(1, 20);
    ve.applyTransaction(posWrap, posWrap, 'extra text here ', { dispatchInput: false });
    env.flushRaf();
    assertOffsetsMatchRows('wrapped edit');

    // Newline insert & delete
    const posNl = ve.buffer.lineColToOffset(2, 5);
    ve.applyTransaction(posNl, posNl, '\n', { dispatchInput: false });
    env.flushRaf();
    assertOffsetsMatchRows('newline insert');
    ve.applyTransaction(posNl, posNl + 1, '', { dispatchInput: false });
    env.flushRaf();
    assertOffsetsMatchRows('newline delete');

    // Tab-indented edit
    const posTab = ve.buffer.lineColToOffset(2, 10);
    ve.applyTransaction(posTab, posTab, 'more_args, ', { dispatchInput: false });
    env.flushRaf();
    assertOffsetsMatchRows('tab edit');

    // Wrapped CJK edit
    const posCjk = ve.buffer.lineColToOffset(3, 10);
    ve.applyTransaction(posCjk, posCjk, '漢字追加', { dispatchInput: false });
    env.flushRaf();
    assertOffsetsMatchRows('cjk edit');

    // Coalesced multi-edits in one frame fall back to full buffer scan without getValue()
    const p1 = ve.buffer.lineColToOffset(1, 5);
    const p2 = ve.buffer.lineColToOffset(3, 5);
    ve.applyTransaction(p1, p1, 'A', { dispatchInput: false });
    ve.applyTransaction(p2 + 1, p2 + 1, 'あ', { dispatchInput: false });
    env.flushRaf();
    assertOffsetsMatchRows('coalesced edits');

    assert.equal(getValueCalls, 0, 'All <=150k incremental and coalesced edits must make 0 LineBuffer.getValue() calls');

    // Transition above 150,000 characters resets LineGutter without calling getValue()
    const bigChunk = '\n' + 'x'.repeat(160000);
    const endOff = ve.buffer.totalLength;
    ve.applyTransaction(endOff, endOff, bigChunk, { dispatchInput: false });
    env.flushRaf();
    assert.ok(ve.buffer.totalLength > 150000);
    assert.equal(LineGutterReal.rowsFor(ed, 150000), null, 'Over-cap note must return null from LineGutter.rowsFor');

    // Subsequent edits above 150k stay on incremental fast estimator with 0 getValue() calls
    const midOff = ve.buffer.lineColToOffset(1, 5);
    ve.applyTransaction(midOff, midOff, 'Z', { dispatchInput: false });
    env.flushRaf();
    assert.equal(getValueCalls, 0, 'Over-150k transition and edits must make 0 LineBuffer.getValue() calls');

    ve.destroy();
  } finally {
    global.LineGutter = prevLineGutter;
    global.document = prevDoc;
    global.getComputedStyle = prevGcs;
    global.HTMLCanvasElement = prevHTMLCanvas;
    global.__sykiMeasureCanvas = prevSharedCanvas;
  }
}

// 29. Read-only getLineTopPx and getLayoutRevision for wrapped-line scroll anchors
{
  const env = createFakeEnv();
  const origGetComputedStyle = env.win.getComputedStyle;
  let mockFontSize = '14px';
  let mockLineHeight = '20px';
  env.win.getComputedStyle = () => ({
    ...origGetComputedStyle(),
    fontSize: mockFontSize,
    lineHeight: mockLineHeight,
    paddingTop: '10px',
    paddingBottom: '10px',
    paddingLeft: '0px',
    paddingRight: '0px'
  });

  const ed = VirtualEditor.mount(env.ta);
  ed.clientWidth = 200;
  ed.value = [
    '# Heading 1',
    'A'.repeat(120), // wraps across multiple visual rows at 200px width
    '## Heading 2',
    'Short line'
  ].join('\n');
  env.flushRaf();

  const ve = ed.__sykiVirtualEditor;
  const revInitial = ve.getLayoutRevision();
  assert.equal(typeof revInitial, 'string');
  assert.equal(VirtualEditor.getLayoutRevision(ed), revInitial);
  assert.equal(VirtualEditor.getLayoutRevision(null), null);

  assert.equal(ve.getLineTopPx(0), 0, 'line 0 starts at 0px');
  assert.equal(ve.getLineTopPx(1), 20, 'line 1 starts after 1-row heading');
  const wrappedTop2 = ve.getLineTopPx(2);
  assert.ok(wrappedTop2 > 40, `line 2 must reflect wrapped rows of line 1 (got ${wrappedTop2}px)`);
  assert.equal(VirtualEditor.getLineTopPx(ed, 2), wrappedTop2);
  assert.ok(Number.isNaN(VirtualEditor.getLineTopPx(null, 2)));

  // Narrowing width increases wrapped row count and changes layout revision
  ed.clientWidth = 100;
  ve.invalidateMetrics();
  const revAfterResizeInvalidation = ve.getLayoutRevision();
  assert.notEqual(revAfterResizeInvalidation, revInitial, 'invalidateMetrics must advance layout revision');
  const narrowerTop2 = ve.getLineTopPx(2);
  assert.ok(narrowerTop2 > wrappedTop2, `narrower width must push line 2 further down (${narrowerTop2} > ${wrappedTop2})`);
  const revAfterResizeSync = ve.getLayoutRevision();
  assert.notEqual(revAfterResizeSync, revInitial);

  // Changing font metrics changes layout revision and line top offsets
  mockFontSize = '20px';
  mockLineHeight = '32px';
  ve.invalidateMetrics();
  const revAfterFontChange = ve.getLayoutRevision();
  assert.notEqual(revAfterFontChange, revAfterResizeSync, 'font metric change must advance layout revision');
  assert.equal(ve.getLineTopPx(1), 32, 'line 1 must reflect updated 32px lineHeight');
  assert.ok(ve.getLineTopPx(2) > narrowerTop2, 'larger font/lineHeight must increase wrapped line 2 offset');
}

// 30. Wrapped IME preedit row layout, scroll, gutter metadata, IME anchor, and reversion
{
  const env = createFakeEnv({ padTop: 16, padBottom: 16, padLeft: 8, padRight: 8 });
  const ed = VirtualEditor.mount(env.ta);
  const ve = ed.__sykiVirtualEditor;
  const inputEl = ve.inputEl;

  // Narrow viewport (~140px contentWidth => ~10 full-width CJK chars per row, ~6 visible rows)
  ed.clientWidth = 156;
  ed.clientHeight = Math.round(ve._lineHeight * 6);
  ve.invalidateMetrics();
  env.flushRaf();

  const baseLines = Array.from({ length: 12 }, (_, i) => `L${i}`);
  ed.value = baseLines.join('\n');
  ed.focus();
  // Caret at end of line 10 (near bottom, with line 11 below so gutter shift is observable)
  const line10End = ve.buffer.lineColToOffset(10, baseLines[10].length);
  ed.setSelectionRange(line10End, line10End);
  ve.ensureCaretVisible();
  env.flushRaf();

  let lastVp = null;
  ve.onViewportChange((vp) => { lastVp = vp; });

  // Capture baseline before composition (all lines 1 row => vp.rows is null)
  ve.scheduleRender();
  env.flushRaf();
  assert.equal(lastVp.totalRows, 12, 'Baseline totalRows must equal lineCount');
  assert.equal(lastVp.rows, null, 'Baseline rows must be null when no line wraps');
  const baseRowsRev = lastVp.rowsRevision;
  const baseSpacerH = ve.spacerEl.style.height;
  const baseScrollTop = ed.scrollTop;
  const baseInputPos = parseTranslate3d(inputEl.style.transform);
  assert.ok(ve.getCachedRows() !== null, 'getCachedRows must return cached metrics when idle');

  // Start composition and enter a 42-char Japanese preedit that wraps into multiple visual rows
  const preedit42 = '日本語の変換前テキストが画面幅を超えて複数行に折り返されるときのレイアウト確認文字列';
  assert.equal(preedit42.length, 42);
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: preedit42 }));
  env.flushRaf();

  const expectedCompText = baseLines[10] + preedit42;
  const expectedSlices = ve._getLineWrapSlices(expectedCompText, ve._getContentWidth());
  const expectedCompRows = expectedSlices.length;
  assert.ok(expectedCompRows >= 3, '42-char Japanese preedit must wrap into at least 3 rows');

  assert.equal(ve.getCachedRows(), null, 'getCachedRows must return null during active composition');
  assert.equal(lastVp.totalRows, 12 - 1 + expectedCompRows, 'vp.totalRows must include wrapped preedit rows');
  assert.ok(lastVp.rows && lastVp.rows[10] === expectedCompRows, 'vp.rows[compLine] must reflect wrapped preedit row count');
  assert.equal(lastVp.rows[11], 1, 'Trailing line row count must remain 1');
  assert.equal(lastVp.rowOffsets[11], lastVp.rowOffsets[10] + expectedCompRows, 'rowOffsets below composing line must shift by wrapped preedit rows');
  assert.ok(lastVp.rowsRevision > baseRowsRev, 'vp.rowsRevision must increment when preedit row count grows');
  assert.equal(
    ve.spacerEl.style.height,
    (lastVp.totalRows * ve._lineHeight) + 'px',
    'spacerEl.style.height must expand for wrapped preedit rows'
  );
  assert.ok(ed.scrollTop > baseScrollTop, 'ensureCaretVisible must scroll wrapped preedit rows into view');

  const compInputPos = parseTranslate3d(inputEl.style.transform);
  const expectedLastSlice = expectedSlices[expectedCompRows - 1];
  const expectedTailPrefix = expectedCompText.slice(expectedLastSlice.start);
  const expectedTop = Math.round(ve._padTop + ve._lineTopPx(10) + (expectedCompRows - 1) * ve._lineHeight);
  const expectedLeft = Math.round(ve._padLeft + Math.min(ve._getContentWidth(), ve._measurePrefixWidth(expectedTailPrefix, expectedTailPrefix.length)));
  assert.deepEqual(
    compInputPos,
    { top: expectedTop, left: expectedLeft },
    'inputEl.style.transform must track trailing wrapped preedit row and column'
  );
  assert.ok(compInputPos.top > baseInputPos.top, 'IME anchor top must advance onto trailing wrapped preedit row');

  // Shrinking preedit back to 1 row during composition reverts row override cleanly
  const revDuringWrap = lastVp.rowsRevision;
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'あ' }));
  env.flushRaf();
  assert.equal(lastVp.totalRows, 12, 'Shrinking preedit to 1 row must restore totalRows');
  assert.equal(lastVp.rows, null, 'Shrinking preedit to 1 row when base rows is null must restore null rows');
  assert.ok(lastVp.rowsRevision > revDuringWrap, 'rowsRevision must increment when preedit shrinks back to 1 row');

  // Re-expand preedit, then cancel with empty compositionend (buffer.version unchanged)
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: preedit42 }));
  env.flushRaf();
  assert.equal(lastVp.totalRows, 12 - 1 + expectedCompRows);
  const revBeforeEmptyEnd = lastVp.rowsRevision;
  const versionBeforeEmptyEnd = ve.buffer.version;
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '' }));
  env.flushRaf();
  assert.equal(ve.buffer.version, versionBeforeEmptyEnd, 'Empty commit must not bump buffer.version');
  assert.equal(lastVp.totalRows, 12, 'Empty compositionend must restore totalRows');
  assert.equal(lastVp.rows, null, 'Empty compositionend must clear composition row override');
  assert.equal(ve.spacerEl.style.height, baseSpacerH, 'Empty compositionend must restore spacerEl.style.height');
  assert.ok(lastVp.rowsRevision > revBeforeEmptyEnd, 'Empty compositionend must bump rowsRevision');
  assert.deepEqual(parseTranslate3d(inputEl.style.transform), baseInputPos, 'Empty compositionend must restore inputEl anchor');
  assert.ok(ve.getCachedRows() !== null, 'getCachedRows must resume after compositionend');

  // Reversion on compositioncancel
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: preedit42 }));
  env.flushRaf();
  assert.equal(lastVp.totalRows, 12 - 1 + expectedCompRows);
  const revBeforeCancel = lastVp.rowsRevision;
  inputEl.dispatchEvent(new FakeEvent('compositioncancel', { bubbles: true }));
  env.flushRaf();
  assert.equal(ve.isComposing, false, 'compositioncancel must end composition');
  assert.equal(lastVp.totalRows, 12, 'compositioncancel must restore totalRows');
  assert.equal(ve.spacerEl.style.height, baseSpacerH, 'compositioncancel must restore spacerEl.style.height');
  assert.ok(lastVp.rowsRevision > revBeforeCancel, 'compositioncancel must bump rowsRevision');

  // Reversion on direct _resetCompositionState()
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: preedit42 }));
  env.flushRaf();
  assert.equal(lastVp.totalRows, 12 - 1 + expectedCompRows);
  const revBeforeReset = lastVp.rowsRevision;
  ve._resetCompositionState();
  env.flushRaf();
  assert.equal(lastVp.totalRows, 12, '_resetCompositionState must restore totalRows');
  assert.equal(ve.spacerEl.style.height, baseSpacerH, '_resetCompositionState must restore spacerEl.style.height');
  assert.ok(lastVp.rowsRevision > revBeforeReset, '_resetCompositionState must bump rowsRevision');

  // Reversion on readOnly compositionend exit (buffer.version unchanged)
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: preedit42 }));
  env.flushRaf();
  assert.equal(lastVp.totalRows, 12 - 1 + expectedCompRows);
  const revBeforeRoEnd = lastVp.rowsRevision;
  ed.readOnly = true;
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: preedit42 }));
  env.flushRaf();
  ed.readOnly = false;
  assert.equal(lastVp.totalRows, 12, 'readOnly compositionend must restore totalRows');
  assert.equal(ve.spacerEl.style.height, baseSpacerH, 'readOnly compositionend must restore spacerEl.style.height');
  assert.ok(lastVp.rowsRevision > revBeforeRoEnd, 'readOnly compositionend must bump rowsRevision');

  // Reversion on disabled compositionend exit (buffer.version unchanged)
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: preedit42 }));
  env.flushRaf();
  assert.equal(lastVp.totalRows, 12 - 1 + expectedCompRows);
  const revBeforeDisEnd = lastVp.rowsRevision;
  ed.disabled = true;
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: preedit42 }));
  env.flushRaf();
  ed.disabled = false;
  assert.equal(lastVp.totalRows, 12, 'disabled compositionend must restore totalRows');
  assert.equal(ve.spacerEl.style.height, baseSpacerH, 'disabled compositionend must restore spacerEl.style.height');
  assert.ok(lastVp.rowsRevision > revBeforeDisEnd, 'disabled compositionend must bump rowsRevision');

  // Reversion on blur during active wrapped composition
  ed.focus();
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: preedit42 }));
  env.flushRaf();
  assert.equal(lastVp.totalRows, 12 - 1 + expectedCompRows);
  const revBeforeBlur = lastVp.rowsRevision;
  inputEl.blur();
  env.flushRaf();
  assert.equal(lastVp.totalRows, 12, 'blur must restore totalRows');
  assert.equal(ve.spacerEl.style.height, baseSpacerH, 'blur must restore spacerEl.style.height');
  assert.ok(lastVp.rowsRevision > revBeforeBlur, 'blur must bump rowsRevision');
  ed.focus();

  // Normal non-empty compositionend commits wrapped text and keeps accurate row layout
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: preedit42 }));
  env.flushRaf();
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: preedit42 }));
  env.flushRaf();
  assert.equal(ve.buffer.getLine(10), expectedCompText, 'compositionend must commit preedit text');
  assert.equal(lastVp.totalRows, 12 - 1 + expectedCompRows, 'Committed wrapped line must keep wrapped totalRows');
  assert.ok(ve.getCachedRows() !== null, 'getCachedRows must be available after commit');

  // Non-mutation of LineGutter.rowsFor array and multi-line selection replacement during composition
  const prevLineGutter = global.LineGutter;
  try {
    const sharedGutterRows = new Uint32Array(12);
    sharedGutterRows.fill(1);
    sharedGutterRows[10] = expectedCompRows;
    global.LineGutter = {
      rowsFor: () => sharedGutterRows
    };
    ve._dirtyRows = true;
    ve.scheduleRender();
    env.flushRaf();

    // Multi-line selection spanning lines 10..11: preserves end-line suffix and collapses covered tail line 11
    const selStart = ve.buffer.lineColToOffset(10, 2);
    const selEnd = ve.buffer.lineColToOffset(11, 1);
    const expectedMergedLine10 = ve.buffer.getLine(10).slice(0, 2) + 'あ' + ve.buffer.getLine(11).slice(1);
    ed.setSelectionRange(selStart, selEnd);
    inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
    inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'あ' }));
    env.flushRaf();

    assert.equal(sharedGutterRows[10], expectedCompRows, 'LineGutter.rowsFor array must never be mutated in place');
    assert.equal(sharedGutterRows[11], 1, 'LineGutter.rowsFor tail line must never be mutated in place');
    assert.equal(lastVp.rows[10], 1, 'Multi-line selection replacement must measure before + compText + end-line suffix');
    assert.equal(lastVp.rows[11], 0, 'Covered tail line must collapse to 0 rows during multi-line composition');
    assert.equal(lastVp.totalRows, 11, 'totalRows must shrink by collapsed tail lines during multi-line composition');
    const renderedLine10 = ve.getRenderedLineEl(10).childNodes.map((n) => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join('');
    assert.equal(renderedLine10, expectedMergedLine10, 'Start line must keep end-line trailing suffix during multi-line preedit');
    assert.equal(ve.getRenderedLineEl(11).style.display, 'none', 'Covered tail line element must be hidden during multi-line composition');
    assert.equal(ve.getRenderedLineEl(11)._hidden, true, 'Covered tail line element must mark _hidden = true');

    // Programmatic host.value reset clears composition override cleanly
    ed.value = baseLines.join('\n');
    env.flushRaf();
    assert.equal(ve.isComposing, false, 'host.value reset must end composition');
    assert.equal(ve._crl, -1, 'host.value reset must clear composition row override');
    assert.equal(ve._cre, -1, 'host.value reset must clear collapsed composition end line');
    assert.equal(ve.getRenderedLineEl(11).style.display, '', 'host.value reset must unhide previously collapsed line');
  } finally {
    if (prevLineGutter === undefined) delete global.LineGutter;
    else global.LineGutter = prevLineGutter;
  }

  ve.destroy();
}

// 25. Code-point wrap segmentation, zero-width combining/IVS sizing, and caret alignment (Canvas + fallback)
{
  const env = createFakeEnv();
  env.ta.clientWidth = 72; // padLeft=8, padRight=8 => contentWidth = 56px
  const ed = VirtualEditor.mount(env.ta);
  const ve = ed.__sykiVirtualEditor;
  // Set deterministic metrics: fontSize=14, charWidth=7, padLeft=8, padRight=8, contentWidth=56
  ve._fontSize = 14;
  ve._charWidth = 7;
  ve._padLeft = 8;
  ve._padRight = 8;
  ve._padTop = 10;
  ve._lineHeight = 22.4;
  ve._clientWidth = 72;
  ve._isMonospace = true;

  const prevLineGutter = global.LineGutter;
  try {
    // Part A: Fallback path (no LineGutter.wrapLine, no Canvas ctx)
    delete global.LineGutter;
    ve._wrapSliceCache.clear();

    const astralLatin = 'hello𠮷野家';
    const fbAstralLatin = ve._getLineWrapSlices(astralLatin, 56);
    assert.deepEqual(
      fbAstralLatin.map((s) => astralLatin.slice(s.start, s.end)),
      ['hello𠮷', '野家'],
      'Fallback _getLineWrapSlices breaks astral CJK after Latin word'
    );

    const astralPair = 'あああ𠮷𠮟';
    const fbAstralPair = ve._getLineWrapSlices(astralPair, 56);
    assert.deepEqual(
      fbAstralPair.map((s) => astralPair.slice(s.start, s.end)),
      ['あああ𠮷', '𠮟'],
      'Fallback _getLineWrapSlices breaks consecutive astral CJK individually'
    );

    const nfdAttach = 'あああか\u3099い';
    const fbNfdAttach = ve._getLineWrapSlices(nfdAttach, 56);
    assert.deepEqual(
      fbNfdAttach.map((s) => nfdAttach.slice(s.start, s.end)),
      ['あああか\u3099', 'い'],
      'Fallback _getLineWrapSlices keeps NFD dakuten attached with 0px width'
    );

    const nfdRow = 'か\u3099き\u3099く\u3099け\u3099';
    const fbNfdRow = ve._getLineWrapSlices(nfdRow, 56);
    assert.equal(fbNfdRow.length, 1, '4 NFD voiced kana fit on 1 row in fallback _getLineWrapSlices');
    assert.equal(ve._measurePrefixWidth(nfdRow, nfdRow.length), 56, '_measurePrefixWidth sizes NFD combining dakuten at 0px');
    assert.equal(ve._estimateSingleLineRows(nfdRow, 56, 7, 1, true, 28, 52.64), 1, '_estimateSingleLineRows fast estimate sizes NFD dakuten at 0px');

    const ivsKana = 'あああ葛\u{E0100}い';
    const fbIvsKana = ve._getLineWrapSlices(ivsKana, 56);
    assert.deepEqual(
      fbIvsKana.map((s) => ivsKana.slice(s.start, s.end)),
      ['あああ葛\u{E0100}', 'い'],
      'Fallback _getLineWrapSlices keeps IVS attached to preceding kanji'
    );

    const ivsLatin = 'あああ葛\u{E0100}abc';
    const fbIvsLatin = ve._getLineWrapSlices(ivsLatin, 56);
    assert.deepEqual(
      fbIvsLatin.map((s) => ivsLatin.slice(s.start, s.end)),
      ['あああ葛\u{E0100}', 'abc'],
      'Fallback _getLineWrapSlices separates Latin word after IVS kanji'
    );
    assert.equal(ve._measurePrefixWidth('葛\u{E0100}', 3), 14, '_measurePrefixWidth sizes IVS at 0px');
    assert.equal(ve._estimateSingleLineRows('葛\u{E0100}葛\u{E0100}葛\u{E0100}葛\u{E0100}', 56, 7, 1, true, 28, 52.64), 1, '_estimateSingleLineRows fast estimate sizes IVS at 0px');

    // Caret coordinate alignment in fallback mode on wrapped IVS and NFD lines
    ed.value = ivsLatin;
    env.flushRaf();
    // Keep custom metrics active after value render
    ve._fontSize = 14;
    ve._charWidth = 7;
    ve._padLeft = 8;
    ve._padRight = 8;
    ve._padTop = 10;
    ve._clientWidth = 72;
    ve._wrapSliceCache.clear();
    // Col 6 is start of 'abc' on row 1 (after 'あああ葛\u{E0100}' = 3 + 1 + 2 = 6 UTF-16 units)
    ed.setSelectionRange(6, 6);
    const fbCaretStartRow1 = ve._caretCoords();
    assert.equal(fbCaretStartRow1.top, Math.round(10 + 1 * 22.4), 'Fallback caret at start of "abc" sits on wrapped row 1');
    assert.equal(fbCaretStartRow1.left, 8, 'Fallback caret at start of "abc" sits at padLeft');
    // Col 7 is after 'a' on row 1 -> left = padLeft + 7
    ed.setSelectionRange(7, 7);
    const fbCaretAfterA = ve._caretCoords();
    assert.equal(fbCaretAfterA.top, Math.round(10 + 1 * 22.4));
    assert.equal(fbCaretAfterA.left, 8 + 7);

    // Part B: Canvas / LineGutter.wrapLine delegation matches fallback slices and caret coords identically
    const LineGutter = require('./line_gutter.js');
    global.LineGutter = {
      wrapLine(_host, line, cw) {
        return LineGutter.measureLineSegments(line, null, null, { fontSizeNum: 14, tabSizeNum: 4 }, cw).segments;
      }
    };
    ve._wrapSliceCache.clear();

    for (const sample of [astralLatin, astralPair, nfdAttach, nfdRow, ivsKana, ivsLatin]) {
      const delegated = ve._getLineWrapSlices(sample, 56);
      const expected = LineGutter.measureLineSegments(sample, null, null, { fontSizeNum: 14, tabSizeNum: 4 }, 56).segments;
      assert.deepEqual(
        delegated.map((s) => sample.slice(s.start, s.end)),
        expected.map((s) => sample.slice(s.startCol, s.endCol)),
        `Delegated LineGutter.wrapLine and fallback slices must agree on ${sample}`
      );
    }

    ed.setSelectionRange(6, 6);
    const lgCaretStartRow1 = ve._caretCoords();
    assert.deepEqual(lgCaretStartRow1, fbCaretStartRow1, 'Caret coords on row 1 match between LineGutter and fallback paths');
    ed.setSelectionRange(7, 7);
    const lgCaretAfterA = ve._caretCoords();
    assert.deepEqual(lgCaretAfterA, fbCaretAfterA, 'Caret coords after "a" match between LineGutter and fallback paths');
  } finally {
    if (prevLineGutter === undefined) delete global.LineGutter;
    else global.LineGutter = prevLineGutter;
  }

  ve.destroy();
}

// 31. IME selection overlay hiding & multi-line preedit collapse / restoration
{
  const env = createFakeEnv({ padTop: 8, padBottom: 8, padLeft: 10, padRight: 10 });
  const ed = VirtualEditor.mount(env.ta);
  const ve = ed.__sykiVirtualEditor;
  const inputEl = ve.inputEl;
  ed.clientWidth = 260;
  ed.clientHeight = 240;
  ve.invalidateMetrics();
  env.flushRaf();

  const lines = [
    'AAA_prefix_drop',
    'BBB_middle_line',
    'CCC_drop_SUFFIX',
    'DDD_visible_next',
    'EEE_final_line'
  ];
  ed.value = lines.join('\n');
  ed.focus();

  let lastVp = null;
  ve.onViewportChange((vp) => { lastVp = vp; });
  ve.scheduleRender();
  env.flushRaf();

  const visibleSelRectCount = () => ve._selPool.filter((el) => el.style.display !== 'none').length;
  const renderedLineText = (el) => el.childNodes.map((n) => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join('');
  const baseSpacerH = ve.spacerEl.style.height;
  assert.equal(lastVp.totalRows, 5);

  // 19a. Single-line selection: hide .syki-ve-sel-rect during composition, restore on compositioncancel & blur
  ed.setSelectionRange(ve.buffer.lineColToOffset(0, 4), ve.buffer.lineColToOffset(0, 10));
  env.flushRaf();
  assert.ok(visibleSelRectCount() >= 1, 'Single-line selection must show selection rect before composition');

  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'かな' }));
  env.flushRaf();
  assert.equal(visibleSelRectCount(), 0, 'Single-line composition must hide all .syki-ve-sel-rect overlays');
  assert.equal(renderedLineText(ve.getRenderedLineEl(0)), 'AAA_かな_drop', 'Single-line preedit must keep prefix and suffix');

  inputEl.dispatchEvent(new FakeEvent('compositioncancel', { bubbles: true }));
  env.flushRaf();
  assert.ok(visibleSelRectCount() >= 1, 'compositioncancel must restore single-line selection rect');

  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'かな' }));
  env.flushRaf();
  assert.equal(visibleSelRectCount(), 0, 'Composition must hide selection rect before blur');
  inputEl.blur();
  env.flushRaf();
  assert.ok(visibleSelRectCount() >= 1, 'blur must restore single-line selection rect');
  ed.focus();

  // 19b. Multi-line selection spanning lines 0..2: hide selection rects, merge end suffix, collapse tail lines
  const mlStart = ve.buffer.lineColToOffset(0, 4);
  const mlEnd = ve.buffer.lineColToOffset(2, 8);
  ed.setSelectionRange(mlStart, mlEnd);
  env.flushRaf();
  assert.ok(visibleSelRectCount() >= 3, 'Multi-line selection must show selection rects before composition');

  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: '変換' }));
  env.flushRaf();

  assert.equal(visibleSelRectCount(), 0, 'Multi-line composition must hide all .syki-ve-sel-rect overlays');
  assert.equal(renderedLineText(ve.getRenderedLineEl(0)), 'AAA_変換_SUFFIX', 'Start line must render prefix + preedit + end-line suffix');
  assert.equal(ve.getRenderedLineEl(0).childNodes[1].className, 'syki-ve-comp', 'Preedit span must have syki-ve-comp class');
  assert.equal(ve.getRenderedLineEl(1).style.display, 'none', 'Middle covered line 1 must be hidden');
  assert.equal(ve.getRenderedLineEl(1)._hidden, true);
  assert.equal(ve.getRenderedLineEl(2).style.display, 'none', 'End covered line 2 must be hidden');
  assert.equal(ve.getRenderedLineEl(2)._hidden, true);
  assert.notEqual(ve.getRenderedLineEl(3).style.display, 'none', 'Line 3 after collapsed range must stay visible');
  assert.equal(ve.getRenderedLineEl(3)._hidden, false, 'Line 3 after collapsed range must have _hidden = false');
  assert.equal(lastVp.rows[0], 1);
  assert.equal(lastVp.rows[1], 0);
  assert.equal(lastVp.rows[2], 0);
  assert.equal(ve._lineRowCount(1), 0, '_lineRowCount must return 0 for collapsed line');
  assert.equal(ve._lineRowCount(2), 0, '_lineRowCount must return 0 for collapsed end line');
  assert.equal(lastVp.totalRows, 3, 'totalRows must subtract 2 collapsed tail lines');
  assert.equal(ve.spacerEl.style.height, (3 * ve._lineHeight) + 'px', 'spacerEl.style.height must shrink during multi-line collapse');
  assert.equal(ve._visualRowToLine(0), 0, 'Visual row 0 maps to line 0');
  assert.equal(ve._visualRowToLine(1), 3, 'Visual row 1 must skip zero-height collapsed lines 1..2 and map to line 3');
  assert.equal(ve._visualRowToLine(2), 4, 'Visual row 2 maps to line 4');

  // 19c. Wrapped multi-line preedit: long preedit + end-line suffix wraps while tail lines remain collapsed
  const longPreedit = '日本語の変換中テキストが折り返されても末尾サフィックスが保持される確認用文字列';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: longPreedit }));
  env.flushRaf();
  const wrappedMerged = 'AAA_' + longPreedit + '_SUFFIX';
  const expectedWrapRows = ve._getLineWrapSlices(wrappedMerged, ve._getContentWidth()).length;
  assert.ok(expectedWrapRows >= 3, 'Wrapped multi-line preedit must span multiple visual rows');
  assert.equal(renderedLineText(ve.getRenderedLineEl(0)), wrappedMerged);
  assert.equal(lastVp.rows[0], expectedWrapRows, 'Start line row count must include wrapped preedit + end-line suffix');
  assert.equal(lastVp.rows[1], 0, 'Collapsed line 1 must stay 0 rows during wrapped preedit');
  assert.equal(lastVp.rows[2], 0, 'Collapsed line 2 must stay 0 rows during wrapped preedit');
  assert.equal(lastVp.totalRows, expectedWrapRows + 2, 'totalRows must reflect wrapped start line + remaining visible lines');
  assert.equal(ve._visualRowToLine(expectedWrapRows - 1), 0, 'Last wrapped row of line 0 must map to line 0');
  assert.equal(ve._visualRowToLine(expectedWrapRows), 3, 'First row after wrapped line 0 must skip collapsed lines and map to line 3');

  // 19d. Restoration on compositioncancel
  inputEl.dispatchEvent(new FakeEvent('compositioncancel', { bubbles: true }));
  env.flushRaf();
  assert.equal(ve.isComposing, false);
  assert.equal(ve._crl, -1);
  assert.equal(ve._cre, -1);
  assert.equal(lastVp.totalRows, 5, 'compositioncancel must restore totalRows');
  assert.equal(ve.spacerEl.style.height, baseSpacerH, 'compositioncancel must restore spacerEl.style.height');
  assert.equal(ve.getRenderedLineEl(1).style.display, '', 'compositioncancel must unhide line 1');
  assert.equal(ve.getRenderedLineEl(2).style.display, '', 'compositioncancel must unhide line 2');
  assert.ok(visibleSelRectCount() >= 3, 'compositioncancel must restore multi-line selection rects');

  // 19e. Restoration on blur during multi-line composition
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: '確定前' }));
  env.flushRaf();
  assert.equal(lastVp.totalRows, 3);
  assert.equal(visibleSelRectCount(), 0);
  inputEl.blur();
  env.flushRaf();
  assert.equal(ve.isComposing, false);
  assert.equal(ve._crl, -1);
  assert.equal(ve._cre, -1);
  assert.equal(lastVp.totalRows, 5, 'blur must restore totalRows');
  assert.equal(ve.spacerEl.style.height, baseSpacerH, 'blur must restore spacerEl.style.height');
  assert.equal(ve.getRenderedLineEl(1).style.display, '', 'blur must unhide line 1');
  assert.equal(ve.getRenderedLineEl(2).style.display, '', 'blur must unhide line 2');
  assert.ok(visibleSelRectCount() >= 3, 'blur must restore multi-line selection rects');
  ed.focus();

  // 19f. Multi-line selection reaching the final line of the buffer: _visualRowToLine never lands on collapsed tail
  ed.setSelectionRange(ve.buffer.lineColToOffset(2, 4), ve.buffer.lineColToOffset(4, 10));
  env.flushRaf();
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: '末尾' }));
  env.flushRaf();
  assert.equal(renderedLineText(ve.getRenderedLineEl(2)), 'CCC_末尾line', 'Final-line selection must preserve final line suffix');
  assert.equal(ve.getRenderedLineEl(3).style.display, 'none', 'Covered line 3 must be hidden');
  assert.equal(ve.getRenderedLineEl(4).style.display, 'none', 'Covered final line 4 must be hidden');
  assert.equal(lastVp.totalRows, 3);
  assert.equal(ve._visualRowToLine(2), 2, 'Last visual row must map to composition start line 2');
  assert.equal(ve._visualRowToLine(10), 2, 'Out-of-bounds visual row must clamp to visible line 2, not collapsed final line 4');

  // 19g. Normal compositionend commits merged replacement and cleans up collapsed state
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '末尾' }));
  env.flushRaf();
  assert.equal(ve.isComposing, false);
  assert.equal(ve._crl, -1);
  assert.equal(ve._cre, -1);
  assert.equal(ve.buffer.getLineCount(), 3, 'Committed multi-line replacement must reduce buffer line count to 3');
  assert.equal(ve.buffer.getLine(2), 'CCC_末尾line', 'Committed line 2 must match merged preedit + end-line suffix');
  assert.equal(lastVp.totalRows, 3);
  assert.equal(visibleSelRectCount(), 0, 'Committed composition must leave no selection rects');

  ve.destroy();
}

console.log('PASS: virtual_editor_test (LineBuffer, recycled viewport, coalesced rAF, BulkInsert/Undo, Japanese IME, keyboard/focus facade, soft-wrap layout/selection/navigation/drag-scroll/150k+, find highlight layer, light-DOM proxy/ARIA/windowed mirror)');
