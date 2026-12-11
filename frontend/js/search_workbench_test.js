const assert = require('assert');
const SykiSearchWorkbench = require('./search_workbench.js');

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
      showMessage: (msg) => events.push({ type: 'msg', msg }),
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
      onDeepDialogChange: (open) => events.push({ type: 'deep', open }),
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

test('openForRpc opens panel, fills query, and triggers exact search', () => {
  const { deps } = makeDeps();
  const calls = [];
  const modal = {
    hidden: true,
    addEventListener() {},
    classList: {
      remove(c) { if (c === 'hidden') modal.hidden = false; },
      add(c) { if (c === 'hidden') modal.hidden = true; },
      contains(c) { return c === 'hidden' ? modal.hidden : false; }
    }
  };
  const input = { value: '', addEventListener() {}, focus() {}, select() {} };
  const results = { innerHTML: '', insertAdjacentHTML() {}, querySelectorAll() { return []; } };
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
  const inputListeners = {};
  let modalHidden = false;
  let editorFocused = 0;

  deps.getActiveEditor = () => ({
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    getClientRects: () => [{ width: 100, height: 100 }],
    focus() { editorFocused++; }
  });
  deps.insertTextWithUndo = (text) => inserted.push(text);

  const modal = {
    addEventListener() {},
    classList: {
      remove(c) { if (c === 'hidden') modalHidden = false; },
      add(c) { if (c === 'hidden') modalHidden = true; },
      contains(c) { return c === 'hidden' ? modalHidden : false; }
    }
  };
  const input = {
    value: '',
    addEventListener(type, fn) { (inputListeners[type] = inputListeners[type] || []).push(fn); },
    focus() {},
    select() {}
  };
  const results = { innerHTML: '', insertAdjacentHTML() {}, querySelectorAll() { return []; } };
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
    assert.strictEqual(modalHidden, false, 'Tab must leave the modal open');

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
    assert.strictEqual(modalHidden, true);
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
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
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
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } }
  };

  const filterBox = {
    classList: { add() {}, remove() {}, contains() { return false; } },
    addEventListener(type, fn) { if (type === 'click') filterClickHandler = fn; }
  };
  const modal = {
    addEventListener() {},
    classList: { remove() {}, add() {}, contains() { return false; } }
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

  function makeToggleBtn(id) {
    const attrs = {};
    const listeners = {};
    const classes = new Set();
    return {
      id,
      attrs,
      classes,
      addEventListener(type, fn) { listeners[type] = fn; },
      click() { if (listeners.click) listeners.click(); },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k] || null; },
      classList: {
        toggle(c, force) { if (force) classes.add(c); else classes.delete(c); },
        contains(c) { return classes.has(c); }
      }
    };
  }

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

  const modal = {
    hidden: true,
    addEventListener() {},
    classList: {
      remove(c) { if (c === 'hidden') modal.hidden = false; },
      add(c) { if (c === 'hidden') modal.hidden = true; },
      contains(c) { return c === 'hidden' ? modal.hidden : false; }
    }
  };
  const input = { value: '', addEventListener() {}, focus() {}, select() {} };
  const results = { innerHTML: '', insertAdjacentHTML() {}, querySelectorAll() { return []; } };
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

(async () => {
  let passed = 0;
  for (const t of tests) {
    await t.fn();
    passed++;
    console.log('PASS:', t.name);
  }
  console.log(`${passed} search_workbench unit tests passed.`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
