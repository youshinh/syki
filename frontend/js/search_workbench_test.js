const assert = require('assert');
const SykiSearchWorkbench = require('./search_workbench.js');
const { createMemoryStorage } = require('../../tests/helpers/vm_harness.js');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function makeDeps() {
  const events = [];
  return {
    events,
    deps: {
      t: (k) => k,
      getConfig: () => ({ semantic: { enabled: false }, general: {} }),
      escapeHtml: (s) => String(s),
      showMessage: (msg, ms, opts) => events.push({ type: 'msg', msg, ms, opts }),
      oneLineFailure: (e) => String(e),
      backendErrorCode: () => '',
      getActiveEditor: () => null,
      getActiveTab: () => null,
      getSearchSeed: () => '',
      insertTextWithUndo: () => {},
      onEditorInput: () => {},
      findTabByPath: () => null,
      createTab: (title, content, path) => ({ id: 't1', title, content, path }),
      selectTab: (id) => events.push({ type: 'select', id }),
      showTab: () => {},
      renderTabs: () => {},
      saveSessionDebounced: () => {},
      gotoLineNumber: () => {},
      flashEditorLine: () => {},
      openAiModelsSettings: () => {},
      rememberCloudConsent: () => {},
      dom: {}
    }
  };
}

test('create returns SearchWorkbench interface without app.js', () => {
  const { deps } = makeDeps();
  const wb = SykiSearchWorkbench.create(deps);
  assert.strictEqual(typeof wb.open, 'function');
  assert.strictEqual(typeof wb.close, 'function');
  assert.strictEqual(typeof wb.setMode, 'function');
  assert.strictEqual(typeof wb.openForRpc, 'function');
  assert.strictEqual(wb.isDeepDialogOpen, undefined);
});

test('open and close are safe when modal DOM is absent', () => {
  const { deps } = makeDeps();
  const wb = SykiSearchWorkbench.create(deps);
  wb.open();
  wb.close();
  assert.strictEqual(wb.openForRpc(), null);
});

test('openForRpc rejects meaning mode when semantic search is off', () => {
  const { deps } = makeDeps();
  const wb = SykiSearchWorkbench.create(deps);
  let called = null;
  const errSentinel = new Error('invalid_params_sentinel');
  assert.throws(() => {
    wb.openForRpc({ mode: 'meaning', query: 'bamboo' }, (kind, msg) => {
      called = { kind, msg };
      throw errSentinel;
    });
  }, errSentinel);
  assert.strictEqual(called.kind, 'invalid_params');
  assert.match(called.msg, /Semantic search/i);
});

const { createMockClassList } = require('../../tests/helpers/mock_dom.js');

function makeSearchUiDom(opts = {}) {
  const inputListeners = {};
  const initialHidden = opts.initialHidden !== false;
  const modal = {
    hidden: initialHidden,
    addEventListener() {},
  };
  modal.classList = createMockClassList(initialHidden ? ['hidden'] : [], {
    onChange(set) { modal.hidden = set.has('hidden'); },
  });
  const input = {
    value: '',
    addEventListener(type, fn) { (inputListeners[type] = inputListeners[type] || []).push(fn); },
    focus() { if (opts.onInputFocus) opts.onInputFocus(input); },
    select() {},
  };
  const results = { innerHTML: '', insertAdjacentHTML() {}, querySelector() { return null; }, querySelectorAll() { return []; } };
  return { modal, input, results, inputListeners };
}

function makeToggleBtn(id, onFocus) {
  const attrs = {};
  const listeners = {};
  const classList = createMockClassList();
  const el = {
    id,
    attrs,
    classes: { has: (c) => classList.contains(c) },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    click() { (listeners.click || []).forEach((fn) => fn()); },
    dispatchClick(detail) { (listeners.click || []).forEach((fn) => fn({ detail })); },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return attrs[k] || null; },
    focus() { if (onFocus) onFocus(el); },
    classList,
  };
  return el;
}

function fireShiftEnter(inputListeners) {
  (inputListeners.keydown || []).forEach((fn) => fn({
    key: 'Enter',
    shiftKey: true,
    isComposing: false,
    keyCode: 13,
    preventDefault() {},
    stopPropagation() {},
  }));
}

test('openForRpc opens panel, fills query, and triggers exact search', () => {
  const { deps } = makeDeps();
  const calls = [];
  const { modal, input, results } = makeSearchUiDom();
  deps.dom = Object.assign({}, deps.dom || {}, {
    scrapsSearchModal: modal,
    scrapsSearchInput: input,
    scrapsSearchResults: results
  });
  const prevWin = global.window;
  const prevDoc = global.document;
  global.document = { getElementById() { return null; } };
  let doneSearch;
  const searchDone = new Promise((r) => { doneSearch = r; });
  global.window = Object.assign({}, prevWin || {}, {
    backend: {
      searchScraps(q, limit, filter) {
        calls.push({ q, limit, filter });
        const p = Promise.resolve([]);
        p.then(() => queueMicrotask(doneSearch));
        return p;
      }
    }
  });
  const wb = SykiSearchWorkbench.create(deps);
  const mode = wb.openForRpc({ query: 'bamboo' });
  assert.strictEqual(mode, 'exact');
  assert.strictEqual(modal.hidden, false);
  assert.strictEqual(input.value, 'bamboo');
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].q, 'bamboo');
  return searchDone.then(() => {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  });
});

test('scraps-search-input releases Tab and keeps Shift+Enter for quoting', async () => {
  const { deps } = makeDeps();
  const inserted = [];
  let editorFocused = 0;

  deps.getActiveEditor = () => ({
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    getClientRects: () => [{ width: 100, height: 100 }],
    focus() { editorFocused++; }
  });
  deps.insertTextWithUndo = (text) => inserted.push(text);

  const { modal, input, results, inputListeners } = makeSearchUiDom({ initialHidden: false });
  deps.dom = { scrapsSearchModal: modal, scrapsSearchInput: input, scrapsSearchResults: results };

  const prevWin = global.window;
  const prevDoc = global.document;
  global.document = { getElementById() { return null; }, activeElement: input };
  global.window = Object.assign({}, prevWin || {}, {
    ScrapQuote: require('./scrap_quote.js'),
    backend: {
      searchScraps: () => Promise.resolve([
        { filePath: '/scraps/2026-10-03.md', fileName: '2026-10-03.md', matches: [{ lineNumber: 1, lineText: 'matched scrap line' }] }
      ])
    }
  });

  try {
    const wb = SykiSearchWorkbench.create(deps);
    wb.openForRpc({ query: 'matched' });
    await new Promise((r) => setTimeout(r, 0));

    let tabPrevented = false;
    inputListeners.keydown.forEach((fn) => fn({
      key: 'Tab',
      shiftKey: false,
      isComposing: false,
      keyCode: 9,
      preventDefault() { tabPrevented = true; },
      stopPropagation() {}
    }));
    assert.strictEqual(tabPrevented, false, 'Tab must not be intercepted in #scraps-search-input');
    assert.strictEqual(inserted.length, 0, 'Tab must not quote the selected line');
    assert.strictEqual(modal.hidden, false, 'Tab must leave the modal open');

    let imePrevented = false;
    inputListeners.keydown.forEach((fn) => fn({
      key: 'Enter',
      shiftKey: true,
      isComposing: true,
      keyCode: 229,
      preventDefault() { imePrevented = true; },
      stopPropagation() {}
    }));
    assert.strictEqual(imePrevented, false, 'IME composing Shift+Enter must be ignored');
    assert.strictEqual(inserted.length, 0);

    let shiftEnterPrevented = false;
    let shiftEnterStopped = false;
    inputListeners.keydown.forEach((fn) => fn({
      key: 'Enter',
      shiftKey: true,
      isComposing: false,
      keyCode: 13,
      preventDefault() { shiftEnterPrevented = true; },
      stopPropagation() { shiftEnterStopped = true; }
    }));
    assert.strictEqual(shiftEnterPrevented, true, 'Shift+Enter must preventDefault');
    assert.strictEqual(shiftEnterStopped, true, 'Shift+Enter must stopPropagation');
    assert.strictEqual(inserted.length, 1, 'Shift+Enter must quote the selected line');
    assert.ok(inserted[0].includes('matched scrap line'));
    assert.strictEqual(modal.hidden, true);
    assert.ok(editorFocused >= 1);
  } finally {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

test('onScrapsFilterClick returns focus to input only on pointer clicks and preserves keyboard chip focus', async () => {
  const ScrapsFilter = require('./scraps_filter.js');
  const { deps } = makeDeps();
  let activeEl = null;
  let filterClickHandler = null;
  let inputFocusCount = 0;

  const input = {
    value: '',
    addEventListener() {},
    focus() { inputFocusCount++; activeEl = input; },
    select() {}
  };
  const filterBtnAttrs = {};
  const filterBtn = {
    id: 'btn-scraps-filter',
    classList: createMockClassList(),
    setAttribute(k, v) { filterBtnAttrs[k] = String(v); },
    getAttribute(k) { return filterBtnAttrs[k] || null; },
    hasAttribute(k) { return k === 'data-filter-toggle'; },
    closest(sel) { return sel.includes('data-filter-toggle') ? filterBtn : null; },
    focus() { activeEl = filterBtn; }
  };

  let chipNodes = [];
  const area = {
    _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(val) {
      this._html = val;
      chipNodes = [];
      const re = /<button\b([^>]*)>/g;
      let m;
      while ((m = re.exec(val))) {
        const raw = m[1];
        const attrs = {};
        const attrRe = /([a-z0-9-]+)(?:="([^"]*)")?/gi;
        let am;
        while ((am = attrRe.exec(raw))) attrs[am[1]] = am[2] === undefined ? '' : am[2];
        const node = {
          disabled: Object.prototype.hasOwnProperty.call(attrs, 'disabled'),
          hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
          getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
          closest: (sel) => (sel.split(',').some((s) => node.hasAttribute(s.replace(/^\[|\]$/g, ''))) ? node : null),
          focus() { activeEl = node; }
        };
        chipNodes.push(node);
      }
    },
    contains: (node) => chipNodes.indexOf(node) >= 0,
    querySelectorAll: (sel) => {
      const attr = sel.replace(/^\[|\]$/g, '');
      return chipNodes.filter((n) => n.hasAttribute(attr));
    },
    classList: createMockClassList()
  };

  const filterBox = {
    classList: createMockClassList(),
    addEventListener(type, fn) { if (type === 'click') filterClickHandler = fn; }
  };
  const modal = {
    addEventListener() {},
    classList: createMockClassList()
  };
  const results = { innerHTML: '', insertAdjacentHTML() {}, querySelectorAll() { return []; } };
  deps.dom = { scrapsSearchModal: modal, scrapsSearchInput: input, scrapsSearchResults: results, scrapsFilterBox: filterBox };

  const prevWin = global.window;
  const prevDoc = global.document;
  global.document = {
    get activeElement() { return activeEl; },
    getElementById(id) {
      if (id === 'scraps-filter') return filterBox;
      if (id === 'btn-scraps-filter') return filterBtn;
      if (id === 'scraps-filter-area') return area;
      return null;
    }
  };
  global.window = Object.assign({}, prevWin || {}, {
    ScrapsFilter: ScrapsFilter,
    backend: {
      scrapFilterOptions: () => Promise.resolve({ tags: [{ tag: 'work', files: 3, entries: 3 }], files: 3, undated: 0 }),
      searchScraps: () => Promise.resolve([])
    }
  });

  try {
    const wb = SykiSearchWorkbench.create(deps);
    wb.open();
    assert.ok(filterClickHandler, 'filter click handler wired');

    // Keyboard activation of #btn-scraps-filter (detail === 0) keeps focus on #btn-scraps-filter
    activeEl = filterBtn;
    const beforeKeyboardToggle = inputFocusCount;
    filterClickHandler({ target: filterBtn, detail: 0 });
    assert.strictEqual(inputFocusCount, beforeKeyboardToggle, 'keyboard toggle must not steal focus back to input');
    assert.strictEqual(activeEl, filterBtn);
    assert.strictEqual(filterBtnAttrs['aria-expanded'], 'true');

    // Keyboard activation of period chip "week" preserves focus on the re-rendered "week" chip
    const weekChip = chipNodes.find((n) => n.getAttribute('data-filter-period') === 'week');
    assert.ok(weekChip, 'week chip rendered');
    activeEl = weekChip;
    filterClickHandler({ target: weekChip, detail: 0 });
    assert.strictEqual(inputFocusCount, beforeKeyboardToggle, 'keyboard chip activation must not steal focus to input');
    assert.strictEqual(activeEl.getAttribute('data-filter-period'), 'week', 'focus must stay on the toggled period chip after re-render');
    assert.strictEqual(activeEl.getAttribute('aria-pressed'), 'true');

    // Keyboard activation of Clear moves focus to #btn-scraps-filter when Clear disappears
    const clearChip = chipNodes.find((n) => n.hasAttribute('data-filter-clear'));
    assert.ok(clearChip, 'clear button rendered');
    activeEl = clearChip;
    filterClickHandler({ target: clearChip, detail: 0 });
    assert.strictEqual(activeEl, filterBtn, 'clearing by keyboard should move focus to #btn-scraps-filter');

    // Pointer click (detail > 0) returns focus to #scraps-search-input
    const todayChip = chipNodes.find((n) => n.getAttribute('data-filter-period') === 'today');
    filterClickHandler({ target: todayChip, detail: 1 });
    assert.strictEqual(inputFocusCount, beforeKeyboardToggle + 1, 'pointer click returns focus to #scraps-search-input');
    assert.strictEqual(activeEl, input);

    await new Promise((r) => setTimeout(r, 0));
  } finally {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

test('workspace folder scope defaults to Folder, passes roots, supports Scraps/All switching, and shows relative paths', async () => {
  const { deps } = makeDeps();
  const searchCalls = [];
  let workspaceRoot = '/vault/notes-vault';
  deps.getWorkspaceRootPath = () => workspaceRoot;

  const scopeBar = makeToggleBtn('scraps-search-scope');
  const btnFolder = makeToggleBtn('scraps-scope-folder');
  const btnScraps = makeToggleBtn('scraps-scope-scraps');
  const btnAll = makeToggleBtn('scraps-scope-all');
  const byId = {
    'scraps-search-scope': scopeBar,
    'scraps-scope-folder': btnFolder,
    'scraps-scope-scraps': btnScraps,
    'scraps-scope-all': btnAll
  };

  const { modal, input, results } = makeSearchUiDom();
  deps.dom = { scrapsSearchModal: modal, scrapsSearchInput: input, scrapsSearchResults: results };

  const prevWin = global.window;
  const prevDoc = global.document;
  global.document = { getElementById(id) { return byId[id] || null; } };
  global.window = Object.assign({}, prevWin || {}, {
    backend: {
      getScrapDir: () => Promise.resolve('/home/user/scraps'),
      searchScraps(q, limit, filter, roots) {
        searchCalls.push({ q, limit, filter, roots });
        return Promise.resolve([
          {
            filePath: '/vault/notes-vault/projects/roadmap.md',
            fileName: 'roadmap.md',
            matches: [{ lineNumber: 3, lineText: 'Ship collapsible vault sidebar' }]
          }
        ]);
      }
    }
  });

  try {
    const wb = SykiSearchWorkbench.create(deps);
    wb.openForRpc({ query: 'sidebar' });
    await new Promise((r) => setTimeout(r, 0));

    assert.strictEqual(wb.getScope(), 'folder');
    assert.strictEqual(scopeBar.classes.has('hidden'), false);
    assert.strictEqual(btnFolder.attrs['aria-pressed'], 'true');
    assert.deepStrictEqual(searchCalls[0].roots, ['/vault/notes-vault']);
    assert.ok(results.innerHTML.includes('projects/roadmap.md'), 'result row should display relative path under workspace root');

    btnScraps.click();
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(wb.getScope(), 'scraps');
    assert.strictEqual(searchCalls[1].roots, undefined);

    btnAll.click();
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(wb.getScope(), 'all');
    assert.deepStrictEqual(searchCalls[2].roots, ['/vault/notes-vault', '/home/user/scraps']);
  } finally {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

test('jumpToScrap aborts tab creation and reports error on readFileByPath rejection', async () => {
  const { deps, events } = makeDeps();
  const created = [];
  deps.t = (k, p) => (p && p.message ? `${k}:${p.message}` : k);
  deps.oneLineFailure = (e) => `formatted:${e && e.message ? e.message : String(e)}`;
  deps.createTab = (title, content, path) => {
    const tab = { id: 't1', title, content, path };
    created.push(tab);
    return tab;
  };

  const prevWin = global.window;
  global.window = Object.assign({}, prevWin || {}, {
    backend: {
      readFileByPath: () => Promise.reject(new Error('ENOENT: missing scrap'))
    }
  });

  try {
    const wb = SykiSearchWorkbench.create(deps);
    await wb.jumpToScrap('/scraps/2026-10-03.md', '2026-10-03.md', 4);
    assert.strictEqual(created.length, 0, 'createTab must not be called when readFileByPath rejects');
    assert.strictEqual(events.filter((e) => e.type === 'select').length, 0, 'selectTab must not be called on read failure');
    const msgs = events.filter((e) => e.type === 'msg');
    assert.strictEqual(msgs.length, 1, 'showMessage must be called once');
    assert.ok(msgs[0].msg.includes('scrapsSearchReadFailed'), 'message should use scrapsSearchReadFailed key');
    assert.ok(msgs[0].msg.includes('formatted:ENOENT: missing scrap'), 'message should use oneLineFailure output');
  } finally {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
  }
});

test('jumpToScrap aborts when readFileByPath is missing or returns non-string content', async () => {
  const { deps, events } = makeDeps();
  const created = [];
  deps.t = (k, p) => (p && p.message ? `${k}:${p.message}` : k);
  deps.createTab = (title, content, path) => {
    const tab = { id: 't1', title, content, path };
    created.push(tab);
    return tab;
  };

  const prevWin = global.window;
  try {
    // Missing readFileByPath
    global.window = Object.assign({}, prevWin || {}, { backend: {} });
    const wb = SykiSearchWorkbench.create(deps);
    await wb.jumpToScrap('/scraps/missing-reader.md', 'missing-reader.md', 1);
    assert.strictEqual(created.length, 0, 'createTab must not be called when readFileByPath is missing');
    assert.strictEqual(events.filter((e) => e.type === 'select').length, 0);
    assert.strictEqual(events.filter((e) => e.type === 'msg').length, 1);

    // Null response
    global.window = Object.assign({}, prevWin || {}, {
      backend: { readFileByPath: () => Promise.resolve(null) }
    });
    await wb.jumpToScrap('/scraps/null-res.md', 'null-res.md', 1);
    assert.strictEqual(created.length, 0, 'createTab must not be called when response is null');
    assert.strictEqual(events.filter((e) => e.type === 'select').length, 0);
    assert.strictEqual(events.filter((e) => e.type === 'msg').length, 2);

    // Non-string content
    global.window = Object.assign({}, prevWin || {}, {
      backend: { readFileByPath: () => Promise.resolve({ content: 123 }) }
    });
    await wb.jumpToScrap('/scraps/bad-content.md', 'bad-content.md', 1);
    assert.strictEqual(created.length, 0, 'createTab must not be called when content is not a string');
    assert.strictEqual(events.filter((e) => e.type === 'select').length, 0);
    assert.strictEqual(events.filter((e) => e.type === 'msg').length, 3);
  } finally {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
  }
});

test('jumpToScrap ignores stale rejection when a newer jump supersedes it', async () => {
  const { deps, events } = makeDeps();
  const created = [];
  deps.createTab = (title, content, path) => {
    const tab = { id: `tab-${created.length + 1}`, title, content, path };
    created.push(tab);
    return tab;
  };

  let rejectFirst;
  let resolveSecond;
  let callCount = 0;
  const prevWin = global.window;
  global.window = Object.assign({}, prevWin || {}, {
    backend: {
      readFileByPath: () => {
        callCount++;
        if (callCount === 1) {
          return new Promise((_, rej) => { rejectFirst = rej; });
        }
        return new Promise((res) => { resolveSecond = res; });
      }
    }
  });

  try {
    const wb = SykiSearchWorkbench.create(deps);
    const p1 = wb.jumpToScrap('/scraps/first.md', 'first.md', 1);
    const p2 = wb.jumpToScrap('/scraps/second.md', 'second.md', 2);
    rejectFirst(new Error('stale failure'));
    resolveSecond({ content: 'hello\nworld' });
    await Promise.all([p1, p2]);
    assert.strictEqual(events.filter((e) => e.type === 'msg').length, 0, 'stale rejection must not show error toast');
    assert.strictEqual(created.length, 1);
    assert.strictEqual(created[0].path, '/scraps/second.md');
    assert.strictEqual(events.filter((e) => e.type === 'select').length, 1);
  } finally {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
  }
});

test('runScrapsSearch clears stale results on failure, syncs combobox, and wires retry button', async () => {
  const { deps, events } = makeDeps();
  let inputFocusCount = 0;
  const comboboxCalls = [];
  let retryBtn = null;
  const searchCalls = [];
  const created = [];

  deps.t = (k, p) => (p && p.message ? `${k}:${p.message}` : k);
  deps.createTab = (title, content, path) => {
    const tab = { id: 't1', title, content, path };
    created.push(tab);
    return tab;
  };

  const { modal, input, inputListeners } = makeSearchUiDom({
    onInputFocus() { inputFocusCount++; }
  });
  const results = {
    _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(val) {
      this._html = val;
      retryBtn = val.includes('id="btn-scraps-search-retry"') ? { onclick: null } : null;
    },
    insertAdjacentHTML() {},
    querySelector(sel) { return sel === '#btn-scraps-search-retry' ? retryBtn : null; },
    querySelectorAll() { return []; }
  };
  deps.dom = { scrapsSearchModal: modal, scrapsSearchInput: input, scrapsSearchResults: results };

  const prevWin = global.window;
  const prevDoc = global.document;
  const prevCombobox = global.ComboboxA11y;
  global.ComboboxA11y = {
    createController() {
      return {
        setExpanded() {},
        syncOptions(idx, opts) { comboboxCalls.push({ idx, opts }); }
      };
    }
  };
  global.document = {
    getElementById(id) {
      if (id === 'btn-scraps-search-retry') return retryBtn;
      return null;
    }
  };

  let mode = 'match';
  global.window = Object.assign({}, prevWin || {}, {
    backend: {
      searchScraps(q) {
        searchCalls.push(q);
        if (mode === 'match') {
          return Promise.resolve([
            { filePath: '/scraps/2026-10-03.md', fileName: '2026-10-03.md', matches: [{ lineNumber: 2, lineText: 'alpha match' }] }
          ]);
        }
        if (mode === 'fail') {
          return Promise.reject(new Error('index read error'));
        }
        return Promise.resolve([
          { filePath: '/scraps/2026-10-04.md', fileName: '2026-10-04.md', matches: [{ lineNumber: 5, lineText: 'recovered match' }] }
        ]);
      },
      readFileByPath: () => Promise.resolve({ content: 'line1\nline2' })
    }
  });

  try {
    const wb = SykiSearchWorkbench.create(deps);
    // 1. First search succeeds and populates stale results
    wb.openForRpc({ query: 'alpha' });
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(results.innerHTML.includes('alpha match'));

    // 2. Second search fails while prior matches exist
    mode = 'fail';
    wb.openForRpc({ query: 'beta' });
    // Populate results again, then trigger a failing search without re-opening modal
    mode = 'match';
    input.value = 'alpha';
    inputListeners.input.forEach((fn) => fn());
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(results.innerHTML.includes('alpha match'));

    mode = 'fail';
    input.value = 'beta';
    inputListeners.input.forEach((fn) => fn());
    await new Promise((r) => setTimeout(r, 80));

    assert.ok(results.innerHTML.includes('class="scraps-search-empty scraps-search-error"'), 'must render .scraps-search-error');
    assert.ok(results.innerHTML.includes('role="alert"'), 'must render role="alert"');
    assert.ok(results.innerHTML.includes('class="btn-secondary"'), 'must render .btn-secondary retry button');
    assert.ok(results.innerHTML.includes('btnRetry'), 'retry button must use t("btnRetry")');
    assert.ok(retryBtn && typeof retryBtn.onclick === 'function', 'retry button onclick must be wired');
    assert.strictEqual(comboboxCalls[comboboxCalls.length - 1].idx, -1, 'scrapsCombobox must sync to -1 on error');

    // Pressing Enter must NOT open stale match
    inputListeners.keydown.forEach((fn) => fn({
      key: 'Enter',
      shiftKey: false,
      isComposing: false,
      keyCode: 13,
      preventDefault() {},
      stopPropagation() {}
    }));
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(created.length, 0, 'Enter after search failure must not open stale result');
    assert.strictEqual(events.filter((e) => e.type === 'select').length, 0);

    // 3. Clicking retry re-runs search with current query and focuses input
    mode = 'recover';
    const focusBeforeRetry = inputFocusCount;
    const callsBeforeRetry = searchCalls.length;
    retryBtn.onclick();
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(inputFocusCount, focusBeforeRetry + 1, 'retry must focus scrapsSearchInput');
    assert.strictEqual(searchCalls.length, callsBeforeRetry + 1, 'retry must re-run searchScraps');
    assert.strictEqual(searchCalls[searchCalls.length - 1], 'beta');
    assert.ok(results.innerHTML.includes('recovered match'), 'retry should render recovered results');

    // 4. Clearing input before clicking retry does not run an empty search
    mode = 'fail';
    input.value = 'gamma';
    inputListeners.input.forEach((fn) => fn());
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(retryBtn && typeof retryBtn.onclick === 'function');
    const savedRetryClick = retryBtn.onclick;
    input.value = '   ';
    const callsBeforeEmptyRetry = searchCalls.length;
    const focusBeforeEmptyRetry = inputFocusCount;
    savedRetryClick();
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(inputFocusCount, focusBeforeEmptyRetry + 1, 'empty retry still focuses input');
    assert.strictEqual(searchCalls.length, callsBeforeEmptyRetry, 'must not run searchScraps for empty query');
  } finally {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
    if (prevCombobox === undefined) delete global.ComboboxA11y;
    else global.ComboboxA11y = prevCombobox;
  }
});

test('runScrapsSearch ignores superseded error when a newer search succeeds', async () => {
  const { deps } = makeDeps();
  const { modal, input, results } = makeSearchUiDom();
  deps.dom = { scrapsSearchModal: modal, scrapsSearchInput: input, scrapsSearchResults: results };

  let rejectFirst;
  let resolveSecond;
  let count = 0;
  const prevWin = global.window;
  const prevDoc = global.document;
  global.document = { getElementById() { return null; } };
  global.window = Object.assign({}, prevWin || {}, {
    backend: {
      searchScraps() {
        count++;
        if (count === 1) return new Promise((_, rej) => { rejectFirst = rej; });
        return new Promise((res) => { resolveSecond = res; });
      }
    }
  });

  try {
    const wb = SykiSearchWorkbench.create(deps);
    wb.openForRpc({ query: 'old' });
    wb.openForRpc({ query: 'new' });
    resolveSecond([
      { filePath: '/scraps/new.md', fileName: 'new.md', matches: [{ lineNumber: 1, lineText: 'fresh result' }] }
    ]);
    await new Promise((r) => setTimeout(r, 0));
    rejectFirst(new Error('stale search error'));
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(results.innerHTML.includes('fresh result'), 'superseded error must not overwrite newer results');
    assert.ok(!results.innerHTML.includes('scraps-search-error'), 'superseded error must not render error alert');
  } finally {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

test('ranked/semantic notes and Show more render outside #scraps-search-results and empty/error states clear role="listbox"', async () => {
  const prevCombo = global.ComboboxA11y;
  const ComboboxA11y = require('./combobox_a11y.js');
  const { deps } = makeDeps();
  deps.getConfig = () => ({ semantic: { enabled: true }, general: {} });

  function mkFakeEl(id) {
    const attrs = {};
    let html = '';
    return {
      id,
      value: '',
      textContent: '',
      ownerDocument: { documentElement: { lang: 'en' } },
      classList: createMockClassList(['hidden']),
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      setAttribute: (k, v) => { attrs[k] = String(v); },
      removeAttribute: (k) => { delete attrs[k]; },
      addEventListener() {},
      focus() {},
      select() {},
      get innerHTML() { return html; },
      set innerHTML(v) { html = String(v); },
      querySelectorAll(sel) {
        if (sel === '.scraps-match-item') {
          const matches = html.match(/class="scraps-match-item\b/g) || [];
          return matches.map(() => mkFakeEl(''));
        }
        return [];
      }
    };
  }

  const modal = mkFakeEl('scraps-search-modal');
  const input = mkFakeEl('scraps-search-input');
  const results = mkFakeEl('scraps-search-results');
  const notes = mkFakeEl('scraps-search-notes');
  const moreWrap = mkFakeEl('scraps-search-more-wrap');
  const live = mkFakeEl('scraps-search-live');
  deps.dom = {
    scrapsSearchModal: modal,
    scrapsSearchInput: input,
    scrapsSearchResults: results,
    scrapsSearchNotes: notes,
    scrapsSearchMoreWrap: moreWrap,
    scrapsSearchLive: live
  };

  const prevWin = global.window;
  const prevDoc = global.document;
  global.ComboboxA11y = ComboboxA11y;
  global.document = {
    documentElement: { lang: 'en' },
    getElementById(id) {
      return ({
        'scraps-search-notes': notes,
        'scraps-search-more-wrap': moreWrap,
        'scraps-search-live': live
      })[id] || null;
    }
  };
  let nextSemantic = () => Promise.resolve({
    results: [{ filePath: '/s/a.md', fileName: 'a.md', matches: [{ lineNumber: 2, lineText: 'hello', snippet: 'hello', score: 1.2 }] }],
    notes: ['2 results left out.'],
    truncated: true,
    semantic: true
  });
  global.window = Object.assign({}, prevWin || {}, {
    ComboboxA11y,
    backend: {
      searchScraps: () => Promise.resolve([]),
      searchScrapsSemantic: (...args) => nextSemantic(...args)
    }
  });

  try {
    const wb = SykiSearchWorkbench.create(deps);
    // Initial empty state must not expose role="listbox"
    assert.strictEqual(results.getAttribute('role'), 'region');
    assert.strictEqual(input.getAttribute('aria-expanded'), 'false');

    // Semantic search with results, note, and Show more
    wb.openForRpc({ mode: 'meaning', query: 'hello' });
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(results.getAttribute('role'), 'listbox');
    assert.strictEqual(input.getAttribute('aria-expanded'), 'true');
    assert.ok(!results.innerHTML.includes('scraps-search-note'), 'notes must not be inside #scraps-search-results');
    assert.ok(!results.innerHTML.includes('btn-scraps-more'), 'Show more must not be inside #scraps-search-results');
    assert.ok(notes.innerHTML.includes('2 results left out.'), 'notes must render inside #scraps-search-notes');
    assert.strictEqual(notes.classList.contains('hidden'), false);
    assert.ok(moreWrap.innerHTML.includes('btn-scraps-more'), 'Show more must render inside #scraps-search-more-wrap');
    assert.strictEqual(moreWrap.classList.contains('hidden'), false);

    // Semantic failure clears role="listbox", aria-activedescendant, notes, and Show more
    nextSemantic = () => Promise.reject(new Error('offline'));
    wb.openForRpc({ mode: 'meaning', query: 'fail' });
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(results.getAttribute('role'), 'region');
    assert.strictEqual(input.getAttribute('aria-expanded'), 'false');
    assert.strictEqual(input.getAttribute('aria-activedescendant'), null);
    assert.strictEqual(notes.classList.contains('hidden'), true);
    assert.strictEqual(moreWrap.classList.contains('hidden'), true);
  } finally {
    if (prevCombo === undefined) delete global.ComboboxA11y;
    else global.ComboboxA11y = prevCombo;
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

test('Meaning search forwards resolveSearchRoots() for Folder, Scraps, and All scopes and reruns on scope switch', async () => {
  const { deps } = makeDeps();
  deps.getConfig = () => ({ semantic: { enabled: true }, general: {} });
  deps.getWorkspaceRootPath = () => '/workspace/project-a';

  const semanticCalls = [];
  const { modal, input, results } = makeSearchUiDom();
  deps.dom = { scrapsSearchModal: modal, scrapsSearchInput: input, scrapsSearchResults: results };

  const prevWin = global.window;
  const prevDoc = global.document;
  global.document = { getElementById() { return null; } };
  global.window = Object.assign({}, prevWin || {}, {
    backend: {
      getScrapDir: () => Promise.resolve('/daily/scraps'),
      searchScraps: () => Promise.resolve([]),
      searchScrapsSemantic: (...args) => {
        semanticCalls.push(args);
        return Promise.resolve({ results: [], semantic: true });
      }
    }
  });

  try {
    const wb = SykiSearchWorkbench.create(deps);
    // Opening with a workspace root defaults scope to 'folder'.
    wb.openForRpc({ mode: 'meaning', query: 'architecture' });
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(semanticCalls.length, 1);
    assert.strictEqual(semanticCalls[0][0], 'architecture');
    assert.strictEqual(semanticCalls[0][1], 10);
    assert.deepStrictEqual(semanticCalls[0][3], ['/workspace/project-a']);

    // Switching to 'all' passes both workspace root and cached scrapDir.
    wb.setScope('all');
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(semanticCalls.length, 2);
    assert.deepStrictEqual(semanticCalls[1][3], ['/workspace/project-a', '/daily/scraps']);

    // Switching to 'scraps' omits roots (default scrap_dir).
    wb.setScope('scraps');
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(semanticCalls.length, 3);
    assert.strictEqual(semanticCalls[2].length, 3);
    assert.strictEqual(semanticCalls[2][3], undefined);
  } finally {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

test('isMac fallback resolves SykiPlatform, userAgentData.platform, userAgent, and missing navigator', () => {
  const prevWin = global.window;
  const prevDoc = global.document;
  const prevNavDesc = Object.getOwnPropertyDescriptor(global, 'navigator');
  function setMockNavigator(val) {
    Object.defineProperty(global, 'navigator', {
      value: val,
      configurable: true,
      writable: true
    });
  }
  function getMeaningModLabel() {
    const hint = { textContent: '' };
    const bar = {
      classList: createMockClassList(),
      setAttribute() {}
    };
    global.document = {
      getElementById(id) {
        if (id === 'scraps-search-mode') return bar;
        if (id === 'scraps-search-hint') return hint;
        return null;
      }
    };
    const { deps } = makeDeps();
    deps.getConfig = () => ({ semantic: { enabled: true }, general: {} });
    deps.t = (k, vars) => (vars && vars.mod ? `${k}:${vars.mod}` : k);
    const wb = SykiSearchWorkbench.create(deps);
    wb.setMode('meaning');
    return hint.textContent;
  }

  try {
    // 1. Delegates to window.SykiPlatform.isMac when deps.isMac is omitted
    global.window = { SykiPlatform: { isMac: true } };
    setMockNavigator({ userAgentData: { platform: 'Windows' }, userAgent: 'Windows NT 10.0' });
    assert.strictEqual(getMeaningModLabel(), 'scrapsSearchHintMeaning:Cmd');

    global.window = { SykiPlatform: { isMac: false } };
    setMockNavigator({ userAgentData: { platform: 'macOS' }, userAgent: 'Macintosh' });
    assert.strictEqual(getMeaningModLabel(), 'scrapsSearchHintMeaning:Ctrl');

    // 2. Falls back to navigator.userAgentData.platform when SykiPlatform is absent
    global.window = {};
    setMockNavigator({ userAgentData: { platform: 'macOS' }, userAgent: 'X11; Linux x86_64' });
    assert.strictEqual(getMeaningModLabel(), 'scrapsSearchHintMeaning:Cmd');

    setMockNavigator({ userAgentData: { platform: 'Windows' }, userAgent: 'Macintosh' });
    assert.strictEqual(getMeaningModLabel(), 'scrapsSearchHintMeaning:Ctrl');

    // 3. Falls back to navigator.userAgent when userAgentData is absent or empty
    setMockNavigator({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' });
    assert.strictEqual(getMeaningModLabel(), 'scrapsSearchHintMeaning:Cmd');

    setMockNavigator({ userAgentData: { platform: '' }, userAgent: 'Mozilla/5.0 (iPod; CPU iPhone OS 15_0 like Mac OS X)' });
    assert.strictEqual(getMeaningModLabel(), 'scrapsSearchHintMeaning:Cmd');

    // 4. Safely defaults to Ctrl when window.SykiPlatform and navigator are undefined
    delete global.window;
    setMockNavigator(undefined);
    assert.strictEqual(getMeaningModLabel(), 'scrapsSearchHintMeaning:Ctrl');
  } finally {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
    if (prevNavDesc) Object.defineProperty(global, 'navigator', prevNavDesc);
    else delete global.navigator;
  }
});

test('Scraps Search arrow/Home/End navigation performs O(1) active-index updates with zero querySelectorAll calls', async () => {
  const ComboboxA11y = require('./combobox_a11y.js');
  const prevWin = global.window;
  const prevDoc = global.document;
  const prevCombo = global.ComboboxA11y;

  const makeMockOption = (idx) => {
    const attrs = { 'data-idx': String(idx) };
    return {
      id: '',
      onclick: null,
      scrollIntoViewCalls: 0,
      classList: createMockClassList(idx === 0 ? ['scraps-match-item', 'active'] : ['scraps-match-item']),
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? String(attrs[k]) : null; },
      setAttribute(k, v) { attrs[k] = String(v); },
      removeAttribute(k) { delete attrs[k]; },
      scrollIntoView() { this.scrollIntoViewCalls++; },
      querySelectorAll() {
        qsaCalls++;
        return [];
      }
    };
  };

  let qsaCalls = 0;
  let renderedOptions = [];
  const inputAttrs = {};
  const inputListeners = {};
  const input = {
    value: '',
    addEventListener(type, fn) { (inputListeners[type] = inputListeners[type] || []).push(fn); },
    focus() {},
    select() {},
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(inputAttrs, k) ? String(inputAttrs[k]) : null; },
    setAttribute(k, v) { inputAttrs[k] = String(v); },
    removeAttribute(k) { delete inputAttrs[k]; }
  };
  const resultsAttrs = {};
  const results = {
    id: 'scraps-search-results',
    _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(val) {
      this._html = String(val || '');
      const matches = this._html.match(/data-idx="(\d+)"/g) || [];
      renderedOptions = matches.map((_, i) => makeMockOption(i));
    },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(resultsAttrs, k) ? String(resultsAttrs[k]) : null; },
    setAttribute(k, v) { resultsAttrs[k] = String(v); },
    removeAttribute(k) { delete resultsAttrs[k]; },
    querySelectorAll(sel) {
      qsaCalls++;
      if (sel === '.scraps-match-item') return renderedOptions.slice();
      return [];
    }
  };
  const { modal } = makeSearchUiDom();

  const { deps } = makeDeps();
  deps.dom = { scrapsSearchModal: modal, scrapsSearchInput: input, scrapsSearchResults: results };
  global.ComboboxA11y = ComboboxA11y;
  global.document = { getElementById() { return null; } };
  global.window = {
    backend: {
      searchScraps() {
        return Promise.resolve([
          {
            filePath: '/scraps/2026-10-03.md',
            fileName: '2026-10-03.md',
            matches: [
              { lineNumber: 1, lineText: 'match 0' },
              { lineNumber: 2, lineText: 'match 1' },
              { lineNumber: 3, lineText: 'match 2' },
              { lineNumber: 4, lineText: 'match 3' }
            ]
          }
        ]);
      }
    }
  };

  try {
    const wb = SykiSearchWorkbench.create(deps);
    wb.openForRpc({ query: 'match' });
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(renderedOptions.length, 4);
    assert.strictEqual(input.getAttribute('aria-activedescendant'), 'scraps-search-option-0');

    const dispatchKey = (key) => {
      inputListeners.keydown.forEach((fn) => fn({
        key,
        isComposing: false,
        keyCode: 0,
        shiftKey: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        preventDefault() {},
        stopPropagation() {}
      }));
    };

    const steps = [
      { key: 'ArrowDown', expected: 1 },
      { key: 'End', expected: 3 },
      { key: 'Home', expected: 0 },
      { key: 'Home', expected: 0 },
      { key: 'ArrowUp', expected: 3 }
    ];

    for (const step of steps) {
      qsaCalls = 0;
      dispatchKey(step.key);
      assert.strictEqual(qsaCalls, 0, `Scraps Search ${step.key} must execute zero querySelectorAll calls`);
      assert.strictEqual(input.getAttribute('aria-activedescendant'), `scraps-search-option-${step.expected}`);
      assert.strictEqual(renderedOptions[step.expected].classList.contains('active'), true);
      assert.strictEqual(renderedOptions[step.expected].getAttribute('aria-selected'), 'true');
    }

    for (let i = 0; i < renderedOptions.length; i++) {
      const isLast = i === 3;
      assert.strictEqual(renderedOptions[i].classList.contains('active'), isLast);
      assert.strictEqual(renderedOptions[i].getAttribute('aria-selected'), isLast ? 'true' : 'false');
    }
  } finally {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
    if (prevCombo === undefined) delete global.ComboboxA11y;
    else global.ComboboxA11y = prevCombo;
  }
});

test('meaning search displays pending note, shows idle progress, and auto-refreshes once on completion', async () => {
  const { deps } = makeDeps();
  deps.getConfig = () => ({ semantic: { enabled: true }, general: {} });
  deps.t = (k, p) => {
    if (!p) return k;
    let out = k;
    Object.keys(p).forEach((key) => { out += `:${key}=${p[key]}`; });
    return out;
  };
  const { modal, input, results } = makeSearchUiDom();
  const notesEl = { innerHTML: '', classList: createMockClassList(['hidden']) };
  const statusBox = { classList: createMockClassList(['hidden']) };
  const statusText = { textContent: '' };
  deps.dom = {
    scrapsSearchModal: modal,
    scrapsSearchInput: input,
    scrapsSearchResults: results,
    scrapsSearchNotes: notesEl
  };

  let callCount = 0;
  const prevWin = global.window;
  const prevDoc = global.document;
  global.document = {
    getElementById(id) {
      if (id === 'scraps-search-status') return statusBox;
      if (id === 'scraps-search-status-text') return statusText;
      return null;
    }
  };
  global.window = Object.assign({}, prevWin || {}, {
    backend: {
      searchScrapsSemantic(q) {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve({
            results: [{ filePath: '/scraps/old.md', fileName: 'old.md', matches: [{ line: 1, text: 'cached ' + q }] }],
            notes: [],
            truncated: false,
            semantic: true,
            pending: 2,
            leftOut: 0
          });
        }
        return Promise.resolve({
          results: [{ filePath: '/scraps/fresh.md', fileName: 'fresh.md', matches: [{ line: 1, text: 'fresh ' + q }] }],
          notes: [],
          truncated: false,
          semantic: true,
          pending: 0,
          leftOut: 0
        });
      }
    }
  });

  try {
    const wb = SykiSearchWorkbench.create(deps);
    wb.openForRpc({ mode: 'meaning', query: 'architecture' });
    await new Promise((r) => setTimeout(r, 0));

    assert.strictEqual(callCount, 1);
    assert.ok(notesEl.innerHTML.includes('scrapsSearchPending:n=2'), 'pending note must render when pending > 0');
    assert.ok(results.innerHTML.includes('cached architecture'));

    // Idle progress running:true updates status text.
    global.__onSemanticIdleProgress({ running: true, filesDone: 2, filesTotal: 5 });
    assert.strictEqual(statusBox.classList.contains('hidden'), false);
    assert.ok(statusText.textContent.includes('files=2'));
    assert.ok(statusText.textContent.includes('filesTotal=5'));

    // Completion with updated:false clears status but does NOT re-query.
    global.__onSemanticIdleProgress({ running: false, filesDone: 5, filesTotal: 5, updated: false });
    assert.strictEqual(statusBox.classList.contains('hidden'), true);
    assert.strictEqual(callCount, 1);

    // Completion with updated:true clears status and refreshes open Meaning search once.
    global.__onSemanticIdleProgress({ running: true, filesDone: 1, filesTotal: 2 });
    global.__onSemanticIdleProgress({ running: false, filesDone: 2, filesTotal: 2, updated: true });
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(callCount, 2);
    assert.strictEqual(statusBox.classList.contains('hidden'), true);
    assert.ok(results.innerHTML.includes('fresh architecture'));
    assert.strictEqual(notesEl.innerHTML, '', 'pending note must clear after refreshed result has pending=0');

    // Guard: closed modal must not trigger auto-refresh.
    wb.close();
    global.__onSemanticIdleProgress({ running: false, filesDone: 2, filesTotal: 2, updated: true });
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(callCount, 2);
  } finally {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

test('meaning search failure renders Retry, Switch to Exact, and Open Settings recovery actions', async () => {
  const { deps } = makeDeps();
  deps.getConfig = () => ({ semantic: { enabled: true }, general: {} });
  let settingsOpened = 0;
  deps.openAiModelsSettings = () => { settingsOpened++; };

  const { modal, input } = makeSearchUiDom();
  const buttons = {
    'btn-scraps-meaning-retry': { onclick: null },
    'btn-scraps-meaning-exact': { onclick: null },
    'btn-scraps-meaning-settings': { onclick: null }
  };
  const results = {
    innerHTML: '',
    querySelector(sel) {
      const id = sel.startsWith('#') ? sel.slice(1) : sel;
      return buttons[id] || null;
    },
    querySelectorAll() { return []; }
  };
  deps.dom = {
    scrapsSearchModal: modal,
    scrapsSearchInput: input,
    scrapsSearchResults: results
  };

  let semanticCalls = 0;
  let exactCalls = 0;
  const prevWin = global.window;
  const prevDoc = global.document;
  global.document = { getElementById(id) { return buttons[id] || null; } };
  global.window = Object.assign({}, prevWin || {}, {
    backend: {
      searchScrapsSemantic() {
        semanticCalls++;
        return Promise.reject(new Error('embedding backend offline'));
      },
      searchScraps() {
        exactCalls++;
        return Promise.resolve([]);
      }
    }
  });

  try {
    const wb = SykiSearchWorkbench.create(deps);
    wb.openForRpc({ mode: 'meaning', query: 'resilience' });
    await new Promise((r) => setTimeout(r, 0));

    assert.strictEqual(semanticCalls, 1);
    assert.ok(results.innerHTML.includes('scraps-search-error'));
    assert.ok(results.innerHTML.includes('btn-scraps-meaning-retry'));
    assert.ok(results.innerHTML.includes('btn-scraps-meaning-exact'));
    assert.ok(results.innerHTML.includes('btn-scraps-meaning-settings'));

    // 1. Clicking Retry re-invokes searchScrapsSemantic.
    assert.strictEqual(typeof buttons['btn-scraps-meaning-retry'].onclick, 'function');
    buttons['btn-scraps-meaning-retry'].onclick();
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(semanticCalls, 2);

    // 2. Clicking Open Settings closes modal and opens AI Models settings.
    assert.strictEqual(typeof buttons['btn-scraps-meaning-settings'].onclick, 'function');
    buttons['btn-scraps-meaning-settings'].onclick();
    assert.strictEqual(modal.hidden, true);
    assert.strictEqual(settingsOpened, 1);

    // 3. Re-open in Meaning mode, fail again, then click Switch to Exact.
    wb.openForRpc({ mode: 'meaning', query: 'resilience' });
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(typeof buttons['btn-scraps-meaning-exact'].onclick, 'function');
    buttons['btn-scraps-meaning-exact'].onclick();
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(exactCalls, 1);
  } finally {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

test('mode and scope toggles preserve keyboard focus (detail === 0), return focus on pointer click (detail > 0), and keep recovery/RPC focus', async () => {
  const { deps } = makeDeps();
  deps.getConfig = () => ({ semantic: { enabled: true }, general: {} });
  deps.getWorkspaceRootPath = () => '/workspace/vault';

  let activeEl = null;
  let inputFocusCount = 0;

  const setActive = (el) => { activeEl = el; };
  const modeBar = makeToggleBtn('scraps-search-mode', setActive);
  const btnExact = makeToggleBtn('scraps-mode-exact', setActive);
  const btnMeaning = makeToggleBtn('scraps-mode-meaning', setActive);
  const scopeBar = makeToggleBtn('scraps-search-scope', setActive);
  const btnFolder = makeToggleBtn('scraps-scope-folder', setActive);
  const btnScraps = makeToggleBtn('scraps-scope-scraps', setActive);
  const btnAll = makeToggleBtn('scraps-scope-all', setActive);
  const hint = { textContent: '' };
  const exactRecoveryBtn = { onclick: null };

  const byId = {
    'scraps-search-mode': modeBar,
    'scraps-mode-exact': btnExact,
    'scraps-mode-meaning': btnMeaning,
    'scraps-search-scope': scopeBar,
    'scraps-scope-folder': btnFolder,
    'scraps-scope-scraps': btnScraps,
    'scraps-scope-all': btnAll,
    'scraps-search-hint': hint,
    'btn-scraps-meaning-exact': exactRecoveryBtn
  };

  const { modal, input } = makeSearchUiDom({
    onInputFocus(el) { inputFocusCount++; activeEl = el; }
  });
  const results = {
    innerHTML: '',
    querySelector(sel) { return sel === '#btn-scraps-meaning-exact' ? exactRecoveryBtn : null; },
    querySelectorAll() { return []; }
  };
  deps.dom = { scrapsSearchModal: modal, scrapsSearchInput: input, scrapsSearchResults: results };

  const prevWin = global.window;
  const prevDoc = global.document;
  global.document = {
    get activeElement() { return activeEl; },
    getElementById(id) { return byId[id] || null; }
  };
  global.window = Object.assign({}, prevWin || {}, {
    backend: {
      getScrapDir: () => Promise.resolve('/daily/scraps'),
      searchScraps: () => Promise.resolve([]),
      searchScrapsSemantic: () => Promise.reject(new Error('offline'))
    }
  });

  try {
    const wb = SykiSearchWorkbench.create(deps);
    wb.open();
    const afterOpenFocus = inputFocusCount;

    // Keyboard activation of Meaning toggle keeps focus on the toggle button
    btnMeaning.focus();
    btnMeaning.dispatchClick(0);
    assert.strictEqual(inputFocusCount, afterOpenFocus, 'keyboard mode toggle must not steal focus to input');
    assert.strictEqual(activeEl, btnMeaning);
    assert.strictEqual(btnMeaning.getAttribute('aria-pressed'), 'true');
    assert.strictEqual(btnExact.getAttribute('aria-pressed'), 'false');

    // Pointer click on Exact toggle returns focus to #scraps-search-input
    btnExact.dispatchClick(1);
    assert.strictEqual(inputFocusCount, afterOpenFocus + 1, 'pointer mode click returns focus to input');
    assert.strictEqual(activeEl, input);
    assert.strictEqual(btnExact.getAttribute('aria-pressed'), 'true');

    // Keyboard activation of Scraps scope toggle keeps focus on the scope button
    btnScraps.focus();
    btnScraps.dispatchClick(0);
    assert.strictEqual(inputFocusCount, afterOpenFocus + 1, 'keyboard scope toggle must not steal focus to input');
    assert.strictEqual(activeEl, btnScraps);
    assert.strictEqual(wb.getScope(), 'scraps');
    assert.strictEqual(btnScraps.getAttribute('aria-pressed'), 'true');

    // Pointer click on All scope toggle returns focus to #scraps-search-input
    btnAll.dispatchClick(1);
    assert.strictEqual(inputFocusCount, afterOpenFocus + 2, 'pointer scope click returns focus to input');
    assert.strictEqual(activeEl, input);
    assert.strictEqual(wb.getScope(), 'all');

    // Programmatic openForRpc and inline recovery button #btn-scraps-meaning-exact still focus #scraps-search-input
    const beforeRpc = inputFocusCount;
    wb.openForRpc({ mode: 'meaning', query: 'notes' });
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(inputFocusCount > beforeRpc, 'openForRpc focuses #scraps-search-input');
    const beforeRecovery = inputFocusCount;
    exactRecoveryBtn.onclick();
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(inputFocusCount, beforeRecovery + 1, '#btn-scraps-meaning-exact focuses #scraps-search-input');
    assert.strictEqual(activeEl, input);
  } finally {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

test('__onSemanticIdleProgress announces start transition politely via A11y.announce and throttles rapid ticks', async () => {
  const { deps } = makeDeps();
  deps.getConfig = () => ({ semantic: { enabled: true }, general: {} });
  deps.t = (k, p) => (p ? `${k}:${p.files}/${p.filesTotal}` : k);

  const { modal, input, results } = makeSearchUiDom();
  const statusBox = {
    classList: createMockClassList(['hidden'])
  };
  const statusText = { textContent: '' };
  deps.dom = { scrapsSearchModal: modal, scrapsSearchInput: input, scrapsSearchResults: results };

  const announcements = [];
  const prevWin = global.window;
  const prevDoc = global.document;
  const prevA11y = global.A11y;
  global.A11y = {
    announce(msg, politeness) {
      announcements.push({ msg, politeness });
      return msg;
    }
  };
  global.document = {
    getElementById(id) {
      if (id === 'scraps-search-status') return statusBox;
      if (id === 'scraps-search-status-text') return statusText;
      return null;
    }
  };
  global.window = Object.assign({}, prevWin || {}, {
    A11y: global.A11y,
    backend: {
      searchScrapsSemantic: () => Promise.resolve({ results: [], semantic: true })
    }
  });

  try {
    const wb = SykiSearchWorkbench.create(deps);
    wb.openForRpc({ mode: 'meaning', query: 'index' });
    await new Promise((r) => setTimeout(r, 0));

    // First progress tick announces politely
    global.__onSemanticIdleProgress({ running: true, filesDone: 1, filesTotal: 5 });
    assert.strictEqual(statusText.textContent, 'semanticIdleProgress:1/5');
    assert.strictEqual(announcements.length, 1);
    assert.deepStrictEqual(announcements[0], { msg: 'semanticIdleProgress:1/5', politeness: 'polite' });

    // Rapid subsequent ticks update visual text without flooding A11y.announce
    global.__onSemanticIdleProgress({ running: true, filesDone: 2, filesTotal: 5 });
    global.__onSemanticIdleProgress({ running: true, filesDone: 3, filesTotal: 5 });
    assert.strictEqual(statusText.textContent, 'semanticIdleProgress:3/5');
    assert.strictEqual(announcements.length, 1, 'rapid progress ticks must not flood A11y.announce');

    // Completion clears visual banner without announcing empty text
    global.__onSemanticIdleProgress({ running: false, filesDone: 5, filesTotal: 5, updated: false });
    assert.strictEqual(statusBox.classList.contains('hidden'), true);
    assert.strictEqual(announcements.length, 1);

    // Next background run announces start again
    global.__onSemanticIdleProgress({ running: true, filesDone: 1, filesTotal: 2 });
    assert.strictEqual(announcements.length, 2);
    assert.deepStrictEqual(announcements[1], { msg: 'semanticIdleProgress:1/2', politeness: 'polite' });

    // Safe when A11y is absent
    delete global.A11y;
    delete global.window.A11y;
    global.__onSemanticIdleProgress({ running: false, filesDone: 2, filesTotal: 2, updated: false });
    global.__onSemanticIdleProgress({ running: true, filesDone: 1, filesTotal: 1 });
    assert.strictEqual(statusText.textContent, 'semanticIdleProgress:1/1');
  } finally {
    if (prevA11y === undefined) delete global.A11y;
    else global.A11y = prevA11y;
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

test('quoteScrapLine resolves owning tab from captured scrapsSearchTarget via getTabIdForEditor', async () => {
  const fs = require('fs');
  const path = require('path');
  const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const createIdx = appSrc.indexOf('window.SykiSearchWorkbench.create({');
  assert.ok(createIdx !== -1, 'app.js must wire SykiSearchWorkbench.create');
  const createBlock = appSrc.slice(createIdx, createIdx + 900);
  assert.ok(createBlock.includes('getTab: getTab'), 'app.js must pass getTab to SykiSearchWorkbench.create');
  assert.ok(createBlock.includes('getTabIdForEditor: getTabIdForEditor'), 'app.js must pass getTabIdForEditor to SykiSearchWorkbench.create');

  const tabA = { id: 'tab-a', title: 'Note A', content: 'Primary A', isDirty: false };
  const tabB = { id: 'tab-b', title: 'Note B', content: 'Secondary B', isDirty: false };
  const editorPrimary = {
    name: 'primary',
    value: 'Primary A',
    selectionStart: 9,
    selectionEnd: 9,
    getClientRects: () => [{ width: 100, height: 100 }],
    focus() {}
  };
  const editorSecondary = {
    name: 'secondary',
    value: 'Secondary B',
    selectionStart: 11,
    selectionEnd: 11,
    getClientRects: () => [{ width: 100, height: 100 }],
    focus() {}
  };

  let activeEditor = editorPrimary;
  let activeTab = tabA;
  const inputCalls = [];
  const inputListeners = {};

  const { deps } = makeDeps();
  deps.getActiveEditor = () => activeEditor;
  deps.getActiveTab = () => activeTab;
  deps.getTab = (id) => (id === tabA.id ? tabA : (id === tabB.id ? tabB : null));
  deps.getTabIdForEditor = (ed) => (ed === editorSecondary ? tabB.id : (ed === editorPrimary ? tabA.id : null));
  deps.insertTextWithUndo = (text, ed) => { ed.value += text; };
  deps.onEditorInput = (ed, tab, immediate) => {
    tab.content = ed.value;
    tab.isDirty = true;
    inputCalls.push({ editor: ed.name, tabId: tab.id, immediate });
  };

  const { modal, input, results, inputListeners: splitInputListeners } = makeSearchUiDom();
  deps.dom = { scrapsSearchModal: modal, scrapsSearchInput: input, scrapsSearchResults: results };

  const prevWin = global.window;
  const prevDoc = global.document;
  global.document = Object.assign({ activeElement: input }, { getElementById: () => null });
  global.window = Object.assign({}, prevWin || {}, {
    ScrapQuote: require('./scrap_quote.js'),
    backend: {
      searchScraps: async () => ([
        { filePath: '/scraps/2026-10-03.md', fileName: '2026-10-03.md', matches: [{ lineNumber: 1, lineText: 'quoted line' }] }
      ])
    }
  });

  try {
    const wb = SykiSearchWorkbench.create(deps);

    // 1. Opened from primary editor; even if getActiveTab() would return tabB, quote updates tabA only
    activeEditor = editorPrimary;
    activeTab = tabB;
    wb.openForRpc({ query: 'quoted' });
    await new Promise((r) => setTimeout(r, 0));

    fireShiftEnter(splitInputListeners);

    assert.strictEqual(inputCalls.length, 1);
    assert.deepStrictEqual(inputCalls[0], { editor: 'primary', tabId: 'tab-a', immediate: true });
    assert.ok(tabA.content.includes('quoted line'), 'primary tab must receive quoted line');
    assert.strictEqual(tabA.isDirty, true);
    assert.strictEqual(tabB.content, 'Secondary B', 'secondary tab must remain untouched');
    assert.strictEqual(tabB.isDirty, false, 'secondary tab dirty state must remain untouched');

    // 2. Opened from secondary editor; even if getActiveTab() returns tabA, quote updates tabB only
    const tabABefore = tabA.content;
    activeEditor = editorSecondary;
    activeTab = tabA;
    wb.openForRpc({ query: 'quoted' });
    await new Promise((r) => setTimeout(r, 0));

    fireShiftEnter(splitInputListeners);

    assert.strictEqual(inputCalls.length, 2);
    assert.deepStrictEqual(inputCalls[1], { editor: 'secondary', tabId: 'tab-b', immediate: true });
    assert.ok(tabB.content.includes('quoted line'), 'secondary tab must receive quoted line');
    assert.strictEqual(tabB.isDirty, true);
    assert.strictEqual(tabA.content, tabABefore, 'primary tab must remain untouched');

    // 3. If getTabIdForEditor returns null (stale/unowned editor), do NOT fall back to getActiveTab
    const tabBBefore = tabB.content;
    const orphanEditor = {
      name: 'orphan',
      value: 'Orphan',
      selectionStart: 6,
      selectionEnd: 6,
      getClientRects: () => [{ width: 100, height: 100 }],
      focus() {}
    };
    activeEditor = orphanEditor;
    activeTab = tabB;
    wb.openForRpc({ query: 'quoted' });
    await new Promise((r) => setTimeout(r, 0));

    fireShiftEnter(splitInputListeners);

    assert.strictEqual(inputCalls.length, 2, 'unowned editor must not call onEditorInput on activeTab');
    assert.strictEqual(tabB.content, tabBBefore, 'activeTab must not be mutated for unowned editor');
  } finally {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

test('close invokes optional deps.onClose hook after hiding #scraps-search-modal', () => {
  const { deps } = makeDeps();
  const modalClassList = createMockClassList(['hidden']);
  const classes = { has: (c) => modalClassList.contains(c) };
  const modal = {
    classList: modalClassList,
    addEventListener: () => {}
  };
  deps.dom.scrapsSearchModal = modal;
  let closeCalls = 0;
  let wasHiddenAtCallback = false;
  deps.onClose = () => {
    closeCalls++;
    wasHiddenAtCallback = classes.has('hidden');
  };
  const prevWin = global.window;
  global.window = {};
  try {
    const wb = SykiSearchWorkbench.create(deps);
    wb.open();
    assert.strictEqual(classes.has('hidden'), false);
    wb.close();
    assert.strictEqual(closeCalls, 1, 'onClose must be called when modal closes');
    assert.strictEqual(wasHiddenAtCallback, true, 'modal must already be hidden when onClose runs');
  } finally {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
  }
});

test('jumpToScrap read failures report showScrapReadError with { important: true }', async () => {
  const { deps, events } = makeDeps();
  deps.t = (k, p) => (p && p.message ? `${k}:${p.message}` : k);

  const prevWin = global.window;
  try {
    global.window = Object.assign({}, prevWin || {}, {
      backend: { readFileByPath: () => Promise.reject(new Error('EACCES: denied')) }
    });
    const wb = SykiSearchWorkbench.create(deps);
    await wb.jumpToScrap('/scraps/locked.md', 'locked.md', 2);

    const msgs = events.filter((e) => e.type === 'msg');
    assert.strictEqual(msgs.length, 1);
    assert.strictEqual(msgs[0].ms, 4000);
    assert.deepStrictEqual(msgs[0].opts, { important: true });
  } finally {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
  }
});

test('search modal copy tracks active scope in exact mode and preserves meaning mode copy', async () => {
  const ScrapsFilter = require('./scraps_filter.js');
  const { deps } = makeDeps();
  let workspaceRoot = '/workspace/notes';
  let semanticEnabled = true;
  const formattedScopes = [];
  deps.getWorkspaceRootPath = () => workspaceRoot;
  deps.getConfig = () => ({ semantic: { enabled: semanticEnabled }, general: {} });
  deps.formatScrapsSearchPlaceholder = (scope) => {
    formattedScopes.push(scope);
    if (scope === 'folder') return 'scrapsSearchPlaceholderFolder';
    if (scope === 'all') return 'scrapsSearchPlaceholderAll';
    return 'scrapsSearchPlaceholder';
  };

  const { modal, input, results } = makeSearchUiDom();
  input.placeholder = '';
  deps.dom = { scrapsSearchModal: modal, scrapsSearchInput: input, scrapsSearchResults: results };

  const scopeBar = { classList: createMockClassList(['hidden']) };
  const btnFolder = makeToggleBtn('scraps-scope-folder');
  const btnScraps = makeToggleBtn('scraps-scope-scraps');
  const btnAll = makeToggleBtn('scraps-scope-all');
  const modeBar = {
    classList: createMockClassList(['hidden']),
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = String(v); }
  };
  const btnExact = makeToggleBtn('scraps-mode-exact');
  const btnMeaning = makeToggleBtn('scraps-mode-meaning');
  const hint = { textContent: '' };

  const byId = {
    'scraps-search-scope': scopeBar,
    'scraps-scope-folder': btnFolder,
    'scraps-scope-scraps': btnScraps,
    'scraps-scope-all': btnAll,
    'scraps-search-mode': modeBar,
    'scraps-mode-exact': btnExact,
    'scraps-mode-meaning': btnMeaning,
    'scraps-search-hint': hint
  };

  let resolveExact = null;
  let resolveSemantic = null;
  const prevWin = global.window;
  const prevDoc = global.document;
  global.document = { getElementById: (id) => byId[id] || null };
  global.window = Object.assign({}, prevWin || {}, {
    ScrapsFilter,
    backend: {
      getScrapDir: () => Promise.resolve('/scraps'),
      searchScraps: () => new Promise((r) => { resolveExact = r; }),
      searchScrapsSemantic: () => new Promise((r) => { resolveSemantic = r; })
    }
  });

  try {
    const wb = SykiSearchWorkbench.create(deps);

    // 1. Opening with a workspace folder defaults to folder scope copy
    wb.open();
    assert.strictEqual(wb.getScope(), 'folder');
    assert.strictEqual(input.placeholder, 'scrapsSearchPlaceholderFolder');
    assert.ok(results.innerHTML.includes('scrapsSearchEmptyFolder'), `expected folder empty copy, got: ${results.innerHTML}`);

    // 2. Switching scopes with empty query updates placeholder and empty copy
    wb.setScope('scraps');
    assert.strictEqual(input.placeholder, 'scrapsSearchPlaceholder');
    assert.ok(results.innerHTML.includes('scrapsSearchEmpty<'));

    wb.setScope('all');
    assert.strictEqual(input.placeholder, 'scrapsSearchPlaceholderAll');
    assert.ok(results.innerHTML.includes('scrapsSearchEmptyAll'));

    // 3. Searching with a query shows scope-specific searching & no-results copy
    input.value = 'missing-term';
    wb.setScope('folder');
    assert.strictEqual(input.placeholder, 'scrapsSearchPlaceholderFolder');
    assert.ok(results.innerHTML.includes('scrapsSearchSearchingFolder'), `expected folder searching copy, got: ${results.innerHTML}`);
    resolveExact([]);
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(results.innerHTML.includes('scrapsSearchNoResultsFolder'), `expected folder no-results copy, got: ${results.innerHTML}`);

    wb.setScope('all');
    assert.strictEqual(input.placeholder, 'scrapsSearchPlaceholderAll');
    assert.ok(results.innerHTML.includes('scrapsSearchSearchingAll'), `expected all searching copy, got: ${results.innerHTML}`);
    resolveExact([]);
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(results.innerHTML.includes('scrapsSearchNoResultsAll'), `expected all no-results copy, got: ${results.innerHTML}`);

    wb.setScope('scraps');
    assert.strictEqual(input.placeholder, 'scrapsSearchPlaceholder');
    assert.ok(results.innerHTML.includes('scrapsSearchSearching<'), `expected scraps searching copy, got: ${results.innerHTML}`);
    resolveExact([]);
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(results.innerHTML.includes('scrapsSearchNoResults<'), `expected scraps no-results copy, got: ${results.innerHTML}`);

    // 4. Meaning mode keeps scrapsSearchPlaceholderMeaning and scrapsSearchBusy across scope switches
    wb.setMode('meaning');
    assert.strictEqual(input.placeholder, 'scrapsSearchPlaceholderMeaning');
    assert.ok(results.innerHTML.includes('scrapsSearchBusy'), `expected meaning busy copy, got: ${results.innerHTML}`);
    wb.setScope('folder');
    assert.strictEqual(input.placeholder, 'scrapsSearchPlaceholderMeaning');
    assert.ok(results.innerHTML.includes('scrapsSearchBusy'), `expected meaning busy copy after folder switch, got: ${results.innerHTML}`);
    wb.setScope('all');
    assert.strictEqual(input.placeholder, 'scrapsSearchPlaceholderMeaning');
    assert.ok(results.innerHTML.includes('scrapsSearchBusy'), `expected meaning busy copy after all switch, got: ${results.innerHTML}`);
    resolveSemantic({ results: [] });
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(results.innerHTML.includes('scrapsSearchNoResultsAll'), `expected scope no-results copy in meaning mode, got: ${results.innerHTML}`);

    // 5. Switching back to exact mode restores active scope's placeholder
    wb.setMode('exact');
    assert.strictEqual(input.placeholder, 'scrapsSearchPlaceholderAll');
    resolveExact([]);
    await new Promise((r) => setTimeout(r, 0));

    // 6. Closing workspace reverts to scraps scope copy on reopen
    workspaceRoot = '';
    wb.open();
    assert.strictEqual(wb.getScope(), 'scraps');
    assert.strictEqual(input.placeholder, 'scrapsSearchPlaceholder');
    assert.ok(results.innerHTML.includes('scrapsSearchEmpty<'));
    assert.ok(formattedScopes.includes('folder') && formattedScopes.includes('all') && formattedScopes.includes('scraps'));
  } finally {
    if (prevWin === undefined) delete global.window;
    else global.window = prevWin;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

(async () => {
  let passed = 0;
  for (const t of tests) {
    const originalSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true
    });
    try {
      await t.fn();
      passed++;
      console.log('PASS:', t.name);
    } finally {
      if (originalSessionStorage) Object.defineProperty(globalThis, 'sessionStorage', originalSessionStorage);
      else delete globalThis.sessionStorage;
    }
  }
  console.log(`${passed} search_workbench unit tests passed.`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
