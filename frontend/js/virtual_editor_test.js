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
    this.tagName = String(tagName || 'DIV').toUpperCase();
    this.ownerDocument = doc;
    this.id = '';
    this.className = '';
    this.style = {};
    this.attrs = new Map();
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this._textContent = '';
    this.clientWidth = 800;
    this.clientHeight = 448; // 20 lines at 22.4px lineHeight
    this._veScrollTop = 0;
    this.value = '';
    this.disabled = false;
    this.readOnly = false;
    this.classList = {
      _set: new Set(),
      add: (c) => this.classList._set.add(c),
      remove: (c) => this.classList._set.delete(c),
      contains: (c) => this.classList._set.has(c)
    };
  }
  get parentElement() { return this.parentNode; }
  get nextSibling() {
    if (!this.parentNode || !Array.isArray(this.parentNode.children)) return null;
    const i = this.parentNode.children.indexOf(this);
    return i >= 0 && i + 1 < this.parentNode.children.length ? this.parentNode.children[i + 1] : null;
  }
  get textContent() { return this._textContent; }
  set textContent(v) {
    this._textContent = String(v == null ? '' : v);
    this.children = [];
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
      if (sel === '.syki-ve' && cur.className.includes('syki-ve')) return cur;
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

function createFakeEnv() {
  const rafQueue = [];
  let rafSeq = 1;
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
        paddingTop: '16px',
        paddingBottom: '16px',
        paddingLeft: '8px',
        paddingRight: '8px',
        tabSize: '4',
        fontStyle: 'normal',
        fontWeight: '400',
        fontFamily: 'monospace'
      };
    },
    addEventListener() {},
    removeEventListener() {}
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
    createTextNode(txt) { return { nodeType: 3, textContent: String(txt) }; },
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
  assert.equal(ed.getAttribute('role'), 'textbox');
  assert.equal(ed.getAttribute('aria-multiline'), 'true');
  assert.equal(ed.getAttribute('aria-describedby'), 'stat-editor-exit-hint');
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

  inputEl.value = 'にほんご';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'にほんご' }));
  env.flushRaf();
  assert.equal(ed.__sykiVirtualEditor._compText, 'にほんご');

  inputEl.value = '日本語';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '日本語' }));
  assert.equal(compEndData, '日本語');
  assert.equal(ed.value, 'Hello 日本語');
  assert.equal(ed.selectionStart, 9);
  assert.equal(inputEl.value, '', 'Hidden input sink must stay empty after compositionend');

  // 5a. WebView2/Blink: no trailing input after compositionend -> subsequent printable input must not be dropped
  inputEl.value = 'a';
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'a' }));
  inputEl.value = 'b';
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'b' }));
  assert.equal(ed.value, 'Hello 日本語ab');
  assert.equal(ed.selectionStart, 11);
}

// 5b. Canceled IME composition (empty data) followed by printable input
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();

  ed.value = 'Hello ';
  ed.setSelectionRange(6, 6);
  const inputEl = ed.__sykiVirtualEditor.inputEl;

  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'にほんご';
  inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data: 'にほんご' }));
  inputEl.value = '';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '' }));
  assert.equal(ed.__sykiVirtualEditor._compDedupActive, false, 'Empty compositionend must not arm dedup guard');
  assert.equal(ed.value, 'Hello ');

  inputEl.value = 'a';
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'a' }));
  assert.equal(ed.value, 'Hello a');
  assert.equal(ed.selectionStart, 7);
}

// 5c. Firefox same-turn trailing insertFromComposition & duplicate payload suppression
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();

  ed.value = 'Hello ';
  ed.setSelectionRange(6, 6);
  const inputEl = ed.__sykiVirtualEditor.inputEl;

  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = '日本語';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '日本語' }));
  assert.equal(ed.value, 'Hello 日本語');

  // Immediate same-turn trailing insertFromComposition must be suppressed
  inputEl.value = '日本語';
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertFromComposition', data: '日本語' }));
  assert.equal(ed.value, 'Hello 日本語', 'Trailing insertFromComposition must not duplicate committed text');
  assert.equal(inputEl.value, '');

  // Follow-up printable input inserts normally
  inputEl.value = 'a';
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'a' }));
  assert.equal(ed.value, 'Hello 日本語a');
  assert.equal(ed.selectionStart, 10);

  // Same-turn duplicate input without inputType matching lastCommitted is also suppressed
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = '仮名';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '仮名' }));
  inputEl.value = '仮名';
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true }));
  assert.equal(ed.value, 'Hello 日本語a仮名', 'Trailing untyped duplicate input must not duplicate committed text');
  inputEl.value = 'z';
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'z' }));
  assert.equal(ed.value, 'Hello 日本語a仮名z');
}

// 5d. Intermediate Enter / Backspace keydown and blur clear dedup guard
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();

  ed.value = 'Hello ';
  ed.setSelectionRange(6, 6);
  const ve = ed.__sykiVirtualEditor;
  const inputEl = ve.inputEl;

  // Enter between compositionend and printable input
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = '日本語';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '日本語' }));
  assert.equal(ve._compDedupActive, true);
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' }));
  assert.equal(ve._compDedupActive, false, 'Non-composing Enter keydown must clear dedup guard');
  inputEl.value = 'a';
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'a' }));
  assert.equal(ed.value, 'Hello 日本語\na');

  // Backspace between compositionend and printable input
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'テスト';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: 'テスト' }));
  assert.equal(ve._compDedupActive, true);
  inputEl.dispatchEvent(new FakeEvent('keydown', { bubbles: true, cancelable: true, key: 'Backspace' }));
  assert.equal(ve._compDedupActive, false, 'Non-composing Backspace keydown must clear dedup guard');
  inputEl.value = 'x';
  inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: 'x' }));
  assert.equal(ed.value, 'Hello 日本語\naテスx');

  // Blur clears dedup guard immediately
  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = 'あ';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: 'あ' }));
  assert.equal(ve._compDedupActive, true);
  inputEl.dispatchEvent(new FakeEvent('blur', { bubbles: false }));
  assert.equal(ve._compDedupActive, false, 'blur must clear dedup guard');
}

// 5e. Microtask clears dedup guard automatically after current event turn
{
  const env = createFakeEnv();
  const ed = VirtualEditor.mount(env.ta);
  env.flushRaf();

  ed.value = 'Hello ';
  ed.setSelectionRange(6, 6);
  const ve = ed.__sykiVirtualEditor;
  const inputEl = ve.inputEl;

  inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
  inputEl.value = '日本語';
  inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data: '日本語' }));
  assert.equal(ve._compDedupActive, true, 'Guard is armed synchronously on non-empty compositionend');

  queueMicrotask(() => {
    assert.equal(ve._compDedupActive, false, 'Guard must auto-clear in microtask after current turn');
    assert.equal(ve._compDedupText, '');
    inputEl.value = '!';
    inputEl.dispatchEvent(new FakeEvent('input', { bubbles: true, inputType: 'insertText', data: '!' }));
    assert.equal(ed.value, 'Hello 日本語!');
  });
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

// 7. Shadow DOM delegatesFocus + slot mounting & LayoutUnit spacer rounding
{
  const env = createFakeEnv();
  const origCreate = env.doc.createElement.bind(env.doc);
  let shadowOpts = null;
  let shadowRoot = null;
  env.doc.createElement = function (tag) {
    const el = origCreate(tag);
    if (String(tag).toLowerCase() === 'div') {
      el.attachShadow = function (opts) {
        shadowOpts = opts;
        shadowRoot = origCreate('shadow-root');
        el.shadowRoot = shadowRoot;
        return shadowRoot;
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
    assert.deepEqual(shadowOpts, { mode: 'open', delegatesFocus: true });
    assert.equal(ed.getAttribute('tabindex'), null, 'host omits tabindex=-1 when delegatesFocus Shadow DOM is active');
    assert.ok(shadowRoot.children.includes(ed.__sykiVirtualEditor.inputEl), 'hidden inputEl is mounted inside shadowRoot');
    assert.ok(shadowRoot.children.some((c) => c.tagName === 'SLOT'), 'shadowRoot projects light DOM children via <slot>');
    assert.equal(receivedMaxChars, 150000, 'LineGutter.rowsFor receives 150000 maxChars limit');

    // Verify 200 lines at Blink 1/64px quantized line-height (22.390625px) uses exact float spacer & Math.round scrollHeight
    ed.value = Array.from({ length: 200 }, (_, i) => 'Line ' + i).join('\n');
    env.flushRaf();
    const expectedH = 200 * (Math.floor(22.4 * 64) / 64); // 4478.125
    assert.equal(ed.__sykiVirtualEditor.spacerEl.style.height, expectedH + 'px');
    assert.equal(ed.scrollHeight, Math.round(expectedH + 32)); // + 16px padTop + 16px padBottom
    const shadowStyle = shadowRoot.children.find((c) => c.tagName === 'STYLE');
    assert.ok(shadowStyle && shadowStyle.textContent.includes('contain:layout style size'), 'Shadow input style must include CSS layout containment');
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
    segmentText(text, links) {
      const out = [];
      let pos = 0;
      for (let i = 0; i < links.length; i++) {
        const l = links[i];
        if (l.start > pos) out.push({ text: text.slice(pos, l.start), link: -1 });
        out.push({ text: text.slice(l.start, l.end), link: i });
        pos = l.end;
      }
      if (pos < text.length) out.push({ text: text.slice(pos), link: -1 });
      return out;
    }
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

// 9. Virtualized find-match highlight layer (bounded DOM pool, active match distinction, huge note, clear on edit/close)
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

  // Buffer mutation clears stale find highlights
  ve.applyTransaction(0, 0, '!', { dispatchInput: false });
  env.flushRaf();
  assert.equal(ve._findPool.filter((el) => el.style.display !== 'none').length, 0, 'Buffer edit clears stale find highlights');
  assert.equal(ve._findPool.filter((el) => el.className.includes('find-match-rect')).length, 0, 'Hidden pooled nodes do not retain .find-match-rect');

  // Re-apply and clear via setSearchMatches([], -1)
  ed.setSearchMatches(matches, 1505);
  assert.ok(ve._findPool.filter((el) => el.style.display !== 'none').length > 0);
  ed.setSearchMatches([], -1);
  assert.equal(ve._findPool.filter((el) => el.style.display !== 'none').length, 0, 'setSearchMatches([], -1) clears all match highlights');
}

console.log('PASS: virtual_editor_test (LineBuffer, recycled viewport, coalesced rAF, BulkInsert/Undo, Japanese IME, keyboard/focus facade, find highlight layer)');
