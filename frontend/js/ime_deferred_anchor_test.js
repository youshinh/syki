// Integration tests for deferring asynchronous anchor replacements during active IME composition.
// Covers:
// 1. Disjoint voice anchor replacement during active Japanese IME composition preserves both
//    committed CJK text ("日本語") and the voice transcript without mutating inputEl mid-composition.
// 2. Undo after flush reverts the voice replacement and the Japanese IME commit as two distinct
//    atomic undo steps without corrupting selection offsets.
// 3. compositioncancel, compositionreset, and blur each flush queued anchor replacements cleanly.
// 4. Sequential partial and final voice updates arriving during one composition apply in FIFO order
//    and leave no orphan waiting anchor.
// 5. Rapid follow-up compositionstart during flush pauses remaining queued items safely.
// 6. Anchor replacements targeting a non-composing background tab apply immediately.
// 7. Split mode: when the same note is open in both panes and the secondary pane is composing,
//    mirrorEditorText is deferred until the secondary pane finishes composing.
// 8. Tab switch (selectTab) and tab close (removeTab) flush queued anchor replacements before leaving.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const VirtualEditor = require('./virtual_editor.js');
const TabUndoHistory = require('./tab_undo_history.js');
const BulkInsert = require('./bulk_insert.js');
const { FakeEvent } = require('../../tests/helpers/mock_dom.js');
const { extractFunctionSource } = require('../../tests/helpers/source_extract.js');

const APP_SRC = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

const EXTRACTED_FNS = [
  'function recordAtomicTabEdit(',
  'function recordTransientTabEdit(',
  'function applyTabUndoRedo(',
  'function mutateEditorRange(',
  'function execInsertTextExact(',
  'function insertTextWithUndo(',
  'function restoreEditorUserContext(',
  'function flashGhostDiff(',
  'function anchorGap(',
  'function endOfNoteInsertion(',
  'function replaceAnchorWithUndo(',
  'function isEditorComposing(',
  'function enqueueDeferredAnchorReplacement(',
  'function flushDeferredAnchorReplacements(',
  'function flushDeferredAnchorReplacementsBeforeTabLeave(',
  'function applyAnchorReplacement(',
  'function clearCompositionState(',
  'function commitImeComposition(',
  'function changedSpan(',
  'function mirrorEditorText(',
].map((sig) => extractFunctionSource(APP_SRC, sig)).join('\n\n');

// Minimal DOM node compatible with VirtualEditor.mount
class VeNode {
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
    this.clientHeight = 448;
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
      get textContent() { return el._textContent; },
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
  _detach(node) {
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
    this._detach(child);
    this._textNode = null;
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(newChild, refNode) {
    if (refNode == null) return this.appendChild(newChild);
    const idx = this.children.indexOf(refNode);
    if (idx === -1) throw new Error('refNode not found');
    this._detach(newChild);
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

function createVeDomEnv() {
  const win = {
    Event: FakeEvent,
    InputEvent: FakeEvent,
    FocusEvent: FakeEvent,
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    getComputedStyle() {
      return {
        fontSize: '14px',
        lineHeight: '22.4px',
        paddingTop: '16px',
        paddingBottom: '16px',
        paddingLeft: '8px',
        paddingRight: '8px',
        padding: '16px 8px 16px 8px',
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
    addEventListener() {},
    removeEventListener() {},
  };
  const doc = {
    defaultView: win,
    activeElement: null,
    createElement(tag) { return new VeNode(tag, doc); },
    createDocumentFragment() { return { _isFragment: true, children: [], appendChild(c) { this.children.push(c); return c; } }; },
    execCommand() { return false; },
  };
  const root = doc.createElement('div');
  function mountEditor(id, initialValue) {
    const ta = doc.createElement('textarea');
    ta.id = id;
    ta.value = initialValue;
    root.appendChild(ta);
    const host = VirtualEditor.mount(ta, { win, doc });
    const ve = host.__sykiVirtualEditor;
    return { host, ve, inputEl: ve.inputEl };
  }
  return { win, doc, root, mountEditor };
}

function createHarness(opts = {}) {
  const env = createVeDomEnv();
  const history = TabUndoHistory.createManager();
  const tabs = (opts.tabs || [{ id: 'tab-1', title: 'note.md', content: opts.initialContent || '' }]).map((t) => ({
    id: t.id,
    title: t.title || 'note.md',
    path: t.path || '',
    content: t.content || '',
    isDirty: !!t.isDirty,
    cursorPos: 0,
  }));
  for (const t of tabs) history.syncBaseline(t.id, t.content);

  const primary = env.mountEditor('editor', tabs[0].content);
  const secondaryInitial = opts.secondaryTabId
    ? (tabs.find((t) => t.id === opts.secondaryTabId) || tabs[0]).content
    : tabs[0].content;
  const secondary = env.mountEditor('editor-secondary', secondaryInitial);

  const mirrorCalls = [];
  const sandbox = {
    Math,
    Object,
    String,
    Array,
    Map,
    Set,
    WeakMap,
    WeakSet,
    isNaN,
    console,
    document: env.doc,
    window: env.win,
    config: { ghost_diff_duration_ms: 4000 },
    BulkInsert,
    TabUndoHistory,
    GhostDiff: null,
    tabUndoHistory: history,
    pendingCompositionSnap: new WeakMap(),
    pendingAnchorReplacements: new WeakMap(),
    flushingAnchorEditors: new WeakSet(),
    bypassAnchorCompositionDefer: false,
    isComposing: false,
    isMirroringEditor: false,
    isApplyingUndoRedo: false,
    suppressAutoHistoryDepth: 0,
    editorEl: primary.host,
    editorSecondary: secondary.host,
    tabs,
    activeTabId: opts.activeTabId || tabs[0].id,
    secondaryTabId: opts.secondaryTabId || null,
    isSplitMode: !!opts.isSplitMode,
    secondaryViewMode: opts.secondaryViewMode || 'editor',
    isPreviewMode: false,
    cachedPrimaryScrollTop: 0,
    cachedSecondaryScrollTop: 0,
    cachedLineCount: 0,
    agentBridge: null,
    imeGuardianInstance: null,
    getTab(id) { return tabs.find((t) => t.id === id) || null; },
    getTabIdForEditor(ed) { return ed === secondary.host ? sandbox.secondaryTabId : sandbox.activeTabId; },
    getActiveEditor() { return sandbox._activeEditor || primary.host; },
    getCachedScrollTop(ed) { return ed.scrollTop || 0; },
    handleZenkakuGuardOnCompositionEnd() { return false; },
    onEditorInput(ed, tab) {
      if (tab) {
        tab.content = ed.value;
        tab.isDirty = true;
      }
    },
    triggerCursorAuraDebounced() {},
    scheduleUpdateLineNumbers() {},
    scheduleUpdateSecondaryLineNumbers() {},
    scheduleUpdateStatusBar() {},
    renderTabs() {},
    renderPreview() {},
    renderSecondaryPreview() {},
    syncTabContent(tab) { return tab ? tab.content : ''; },
    clearGhostText() {},
    hideCursorAura() {},
    armAutoSave() {},
    saveSessionDebounced() {},
    debouncedLivePreview() {},
    triggerAmbientContextDebounced() {},
    patchTabItem() {},
    syncAutoTitleFromHead() {},
    syncCodeBlockIMEMode() {},
    updateStatusBar() {},
    updateLineNumbers() {},
    updateSecondaryLineNumbers() {},
  };

  vm.createContext(sandbox);
  vm.runInContext(
    EXTRACTED_FNS +
      '\nthis.applyAnchorReplacement = applyAnchorReplacement;' +
      '\nthis.replaceAnchorWithUndo = replaceAnchorWithUndo;' +
      '\nthis.isEditorComposing = isEditorComposing;' +
      '\nthis.enqueueDeferredAnchorReplacement = enqueueDeferredAnchorReplacement;' +
      '\nthis.flushDeferredAnchorReplacements = flushDeferredAnchorReplacements;' +
      '\nthis.flushDeferredAnchorReplacementsBeforeTabLeave = flushDeferredAnchorReplacementsBeforeTabLeave;' +
      '\nthis.clearCompositionState = clearCompositionState;' +
      '\nthis.commitImeComposition = commitImeComposition;' +
      '\nthis.applyTabUndoRedo = applyTabUndoRedo;' +
      '\nthis.mirrorEditorText = mirrorEditorText;',
    sandbox
  );

  // Wrap mirrorEditorText to observe calls while preserving real behavior
  const realMirror = sandbox.mirrorEditorText;
  sandbox.mirrorEditorText = (dst, src) => {
    mirrorCalls.push({ dst: dst === secondary.host ? 'secondary' : 'primary', src: src === secondary.host ? 'secondary' : 'primary' });
    return realMirror(dst, src);
  };

  function wireEditorListeners(editor, getTabId, getScrollTop) {
    editor.addEventListener('compositionstart', () => {
      sandbox.isComposing = true;
      const tid = getTabId();
      if (sandbox.tabUndoHistory && tid) sandbox.tabUndoHistory.flush(tid);
      const ve = editor.__sykiVirtualEditor;
      sandbox.pendingCompositionSnap.set(editor, {
        text: ve ? null : editor.value,
        sel: { start: editor.selectionStart, end: editor.selectionEnd },
        scrollTop: getScrollTop(),
      });
    });
    editor.addEventListener('compositionend', (e) => {
      sandbox.commitImeComposition(editor, getTabId(), getScrollTop(), e, null);
    });
    editor.addEventListener('compositioncancel', () => {
      sandbox.clearCompositionState(editor);
      sandbox.flushDeferredAnchorReplacements(editor);
    });
    editor.addEventListener('compositionreset', () => {
      sandbox.clearCompositionState(editor);
      sandbox.flushDeferredAnchorReplacements(editor);
    });
    editor.addEventListener('blur', () => {
      sandbox.clearCompositionState(editor);
      sandbox.flushDeferredAnchorReplacements(editor);
    });
  }

  wireEditorListeners(primary.host, () => sandbox.activeTabId, () => sandbox.cachedPrimaryScrollTop);
  wireEditorListeners(secondary.host, () => sandbox.secondaryTabId, () => sandbox.cachedSecondaryScrollTop);

  return {
    sandbox,
    primary,
    secondary,
    tabs,
    history,
    mirrorCalls,
    startComposition(edObj) {
      edObj.inputEl.dispatchEvent(new FakeEvent('compositionstart', { bubbles: true }));
    },
    updateComposition(edObj, data) {
      edObj.inputEl.dispatchEvent(new FakeEvent('compositionupdate', { bubbles: true, data }));
    },
    endComposition(edObj, data) {
      edObj.inputEl.dispatchEvent(new FakeEvent('compositionend', { bubbles: true, data }));
    },
    cancelComposition(edObj) {
      edObj.inputEl.dispatchEvent(new FakeEvent('compositioncancel', { bubbles: true }));
    },
  };
}

// 1. Disjoint voice anchor replacement during active Japanese IME composition preserves both
//    "日本語" and the voice transcript, and does not mutate VirtualEditor/inputEl mid-composition.
{
  const h = createHarness({ initialContent: 'Hello \n[VOICE]' });
  h.primary.host.setSelectionRange(6, 6);
  h.startComposition(h.primary);
  h.updateComposition(h.primary, 'にほんご');

  assert.strictEqual(h.primary.host.isComposing, true, 'VirtualEditor host reports isComposing=true');
  assert.strictEqual(h.sandbox.isComposing, true, 'shell isComposing=true');

  const ok = h.sandbox.applyAnchorReplacement('tab-1', '[VOICE]', 'Voice transcript', undefined, { originalText: '' });
  assert.strictEqual(ok, true, 'applyAnchorReplacement returns true when deferring');
  assert.strictEqual(h.primary.host.value, 'Hello \n[VOICE]', 'buffer untouched while composing');
  assert.strictEqual(h.primary.host.isComposing, true, 'composition state preserved while deferred');

  h.endComposition(h.primary, '日本語');
  assert.strictEqual(h.primary.host.isComposing, false, 'composition ended');
  assert.strictEqual(h.primary.host.value, 'Hello 日本語\nVoice transcript', 'both Japanese commit and voice transcript preserved');
  assert.strictEqual(h.tabs[0].content, 'Hello 日本語\nVoice transcript', 'tab content synced');
  assert.strictEqual(h.primary.host.selectionStart, 9, 'caret preserved after Japanese commit');
  assert.strictEqual(h.primary.host.selectionEnd, 9, 'selection end preserved after Japanese commit');
}

// 2. Undo after flush reverts the voice replacement and the Japanese IME commit as two distinct
//    atomic undo steps without corrupting selection offsets.
{
  const h = createHarness({ initialContent: 'Hello \n[VOICE]' });
  // Simulate the waiting anchor having been inserted transiently before typing
  h.history.syncBaseline('tab-1', 'Hello \n');
  h.history.applyTransientEdit('tab-1', 7, 0, '[VOICE]');

  h.primary.host.setSelectionRange(6, 6);
  h.startComposition(h.primary);
  h.updateComposition(h.primary, 'にほんご');
  h.sandbox.applyAnchorReplacement('tab-1', '[VOICE]', 'Voice transcript', undefined, { originalText: '' });
  h.endComposition(h.primary, '日本語');

  assert.strictEqual(h.primary.host.value, 'Hello 日本語\nVoice transcript');
  assert.strictEqual(h.primary.host.selectionStart, 9);

  // 1st undo: reverts voice replacement only
  assert.strictEqual(h.sandbox.applyTabUndoRedo(h.primary.host, 'undo'), true);
  assert.strictEqual(h.primary.host.value, 'Hello 日本語\n', 'first undo reverts voice transcript only');
  assert.strictEqual(h.primary.host.selectionStart, 9, 'selection offset intact after 1st undo');

  // 2nd undo: reverts Japanese IME commit
  assert.strictEqual(h.sandbox.applyTabUndoRedo(h.primary.host, 'undo'), true);
  assert.strictEqual(h.primary.host.value, 'Hello \n', 'second undo reverts Japanese IME commit');
  assert.strictEqual(h.primary.host.selectionStart, 6, 'selection offset restored to pre-IME position');
}

// 3a. compositioncancel flushes queued anchor replacements cleanly
{
  const h = createHarness({ initialContent: 'Note\n[VOICE]' });
  h.primary.host.setSelectionRange(4, 4);
  h.startComposition(h.primary);
  h.updateComposition(h.primary, 'てすと');
  h.sandbox.applyAnchorReplacement('tab-1', '[VOICE]', 'Recovered transcript');
  assert.strictEqual(h.primary.host.value, 'Note\n[VOICE]', 'deferred during composition');

  h.cancelComposition(h.primary);
  assert.strictEqual(h.primary.host.isComposing, false);
  assert.strictEqual(h.primary.host.value, 'Note\nRecovered transcript', 'flushed on compositioncancel');
}

// 3b. compositionreset flushes queued anchor replacements cleanly
{
  const h = createHarness({ initialContent: 'Note\n[VOICE]' });
  h.primary.host.setSelectionRange(4, 4);
  h.startComposition(h.primary);
  h.sandbox.applyAnchorReplacement('tab-1', '[VOICE]', 'Reset flushed');
  assert.strictEqual(h.primary.host.value, 'Note\n[VOICE]');

  h.primary.ve._resetCompositionState();
  assert.strictEqual(h.primary.host.value, 'Note\nReset flushed', 'flushed on compositionreset');
}

// 3c. blur flushes queued anchor replacements cleanly
{
  const h = createHarness({ initialContent: 'Note\n[VOICE]' });
  h.primary.host.setSelectionRange(4, 4);
  h.startComposition(h.primary);
  h.sandbox.applyAnchorReplacement('tab-1', '[VOICE]', 'Blur flushed');
  assert.strictEqual(h.primary.host.value, 'Note\n[VOICE]');

  h.primary.inputEl.blur();
  assert.strictEqual(h.primary.host.value, 'Note\nBlur flushed', 'flushed on blur');
}

// 4. Sequential partial and final voice updates during one composition apply in FIFO order
//    and leave no orphan waiting anchor.
{
  const h = createHarness({ initialContent: 'Memo: \n[🎤 Recording...]' });
  h.primary.host.setSelectionRange(6, 6);
  h.startComposition(h.primary);
  h.updateComposition(h.primary, 'かいぎめも');

  h.sandbox.applyAnchorReplacement('tab-1', '[🎤 Recording...]', '[🎤 Transcribing...]', undefined, { transient: true });
  h.sandbox.applyAnchorReplacement('tab-1', '[🎤 Transcribing...]', 'Partial text\n\n[🎤 Transcribing...]', undefined, { transient: true });
  h.sandbox.applyAnchorReplacement('tab-1', 'Partial text\n\n[🎤 Transcribing...]', 'Final meeting transcript', undefined, { originalText: '' });

  assert.strictEqual(h.primary.host.value, 'Memo: \n[🎤 Recording...]', 'all three updates queued while composing');

  h.endComposition(h.primary, '会議メモ');
  assert.strictEqual(h.primary.host.value, 'Memo: 会議メモ\nFinal meeting transcript', 'FIFO replay resolves cleanly with no orphan anchor');
  assert.strictEqual(h.primary.host.value.includes('[🎤'), false, 'no stale waiting anchor remains');
}

// 5. Rapid follow-up compositionstart during flush pauses remaining queued items safely.
{
  const h = createHarness({ initialContent: 'Line\n[A1]\n[A2]' });
  h.primary.host.setSelectionRange(4, 4);
  h.startComposition(h.primary);
  h.sandbox.applyAnchorReplacement('tab-1', '[A1]', 'First');
  h.sandbox.applyAnchorReplacement('tab-1', '[A2]', 'Second');

  // Intercept replaceAnchorWithUndo to simulate a rapid compositionstart right after Item 1 runs
  const origReplace = h.sandbox.replaceAnchorWithUndo;
  let injectedSecondComp = false;
  h.sandbox.replaceAnchorWithUndo = function (anchorId, replacement, targetEditor, opts) {
    const res = origReplace.call(this, anchorId, replacement, targetEditor, opts);
    if (!injectedSecondComp && anchorId === '[A1]') {
      injectedSecondComp = true;
      h.startComposition(h.primary);
    }
    return res;
  };

  h.endComposition(h.primary, '一');
  assert.strictEqual(h.primary.host.value, 'Line一\nFirst\n[A2]', 'Item 1 applied, Item 2 paused by rapid compositionstart');
  assert.strictEqual(h.primary.host.isComposing, true, 'second composition remains active');

  h.endComposition(h.primary, '二');
  assert.strictEqual(h.primary.host.value, 'Line一二\nFirst\nSecond', 'Item 2 flushed after second composition ends');
}

// 6. Background tab anchor replacements apply immediately while active editor is composing.
{
  const h = createHarness({
    tabs: [
      { id: 'tab-1', title: 'active.md', content: 'Active ' },
      { id: 'tab-2', title: 'bg.md', content: 'Background [BG_VOICE]' },
    ],
    activeTabId: 'tab-1',
  });
  h.primary.host.setSelectionRange(7, 7);
  h.startComposition(h.primary);
  h.updateComposition(h.primary, 'にゅうりょく');

  const ok = h.sandbox.applyAnchorReplacement('tab-2', '[BG_VOICE]', 'Immediate BG text');
  assert.strictEqual(ok, true);
  assert.strictEqual(h.tabs[1].content, 'Background Immediate BG text', 'background tab updated immediately');
  assert.strictEqual(h.primary.host.isComposing, true, 'active editor composition undisturbed');

  h.endComposition(h.primary, '入力');
  assert.strictEqual(h.primary.host.value, 'Active 入力');
}

// 7. Split mode: when the same note is open in both panes and the secondary pane is composing,
//    mirrorEditorText is deferred until the secondary pane finishes composing.
{
  const h = createHarness({
    tabs: [{ id: 'tab-1', title: 'shared.md', content: 'Top\n[VOICE]' }],
    activeTabId: 'tab-1',
    secondaryTabId: 'tab-1',
    isSplitMode: true,
    secondaryViewMode: 'editor',
  });
  h.sandbox._activeEditor = h.primary.host;
  h.secondary.host.setSelectionRange(3, 3);
  h.startComposition(h.secondary);
  h.updateComposition(h.secondary, 'にほん');

  assert.strictEqual(h.sandbox.isEditorComposing(h.secondary.host), true, 'secondary pane is composing');
  assert.strictEqual(h.sandbox.isEditorComposing(h.primary.host), false, 'primary pane is not composing');

  h.sandbox.applyAnchorReplacement('tab-1', '[VOICE]', 'Split transcript');
  assert.strictEqual(h.primary.host.value, 'Top\nSplit transcript', 'primary pane updated immediately');
  assert.strictEqual(h.secondary.host.value, 'Top\n[VOICE]', 'secondary pane not mirrored while composing');
  assert.strictEqual(h.mirrorCalls.length, 0, 'mirrorEditorText not called while secondary pane composes');
  assert.strictEqual(h.secondary.host.isComposing, true, 'secondary pane composition preserved');

  // Cancel composition in secondary pane -> deferred mirror flushes
  h.cancelComposition(h.secondary);
  assert.strictEqual(h.mirrorCalls.length, 1, 'mirrorEditorText runs after secondary composition ends');
  assert.strictEqual(h.secondary.host.value, 'Top\nSplit transcript', 'secondary pane synced to primary text');
}

// 8. Flushing before tab switch / tab close drains queued replacements into the leaving tab.
{
  const h = createHarness({
    tabs: [
      { id: 'tab-1', title: 'a.md', content: 'Draft\n[VOICE]' },
      { id: 'tab-2', title: 'b.md', content: 'Other' },
    ],
    activeTabId: 'tab-1',
  });
  h.primary.host.setSelectionRange(5, 5);
  h.startComposition(h.primary);
  h.sandbox.applyAnchorReplacement('tab-1', '[VOICE]', 'Saved before switch');
  assert.strictEqual(h.primary.host.value, 'Draft\n[VOICE]');

  h.sandbox.flushDeferredAnchorReplacementsBeforeTabLeave(h.primary.host);
  assert.strictEqual(h.primary.host.value, 'Draft\nSaved before switch', 'flushed before leaving tab');
  assert.strictEqual(h.tabs[0].content, 'Draft\nSaved before switch', 'leaving tab content includes flushed transcript');
  assert.strictEqual(h.primary.host.isComposing, false, 'composition cleared before leaving tab');
}

console.log('All ime_deferred_anchor_test assertions passed.');
