// Unit tests for print_panel.js: the parts that are plain functions (what is remembered, the folder and name of a file, and what the backend
// is asked for). The panel itself is checked in a browser (tests/smoke/98_print_panel.mjs).
const assert = require('assert');

global.window = global;
const PP = require('./print_panel.js');

(function testNormalizeKeepsOnlyWhatIsValidAndHeaderIsOffByDefault() {
  assert.deepStrictEqual(PP.normalize(undefined), { paper: 'a4', landscape: false, margin: 'normal', scale: 100, pages: '', headerFooter: false });
  assert.deepStrictEqual(PP.normalize('x'), PP.normalize(null));
  assert.strictEqual(PP.normalize({}).headerFooter, false, 'the header and footer are off unless they were switched on');
  assert.strictEqual(PP.normalize({ headerFooter: 'yes' }).headerFooter, false, 'only a real true switches it on');
  assert.strictEqual(PP.normalize({ headerFooter: true }).headerFooter, true);
  assert.deepStrictEqual(PP.normalize({ paper: 'b5', landscape: true, margin: 'narrow', scale: 125, pages: ' 1-3, 5 ' }),
    { paper: 'b5', landscape: true, margin: 'narrow', scale: 125, pages: '1-3, 5', headerFooter: false });
  for (const paper of PP.PAPERS) assert.strictEqual(PP.normalize({ paper }).paper, paper);
  assert.strictEqual(PP.normalize({ paper: 'a0' }).paper, 'a4', 'an unknown paper falls back');
  assert.strictEqual(PP.normalize({ margin: 'huge' }).margin, 'normal');
  assert.strictEqual(PP.normalize({ scale: 33 }).scale, 100, 'only the scales of the list');
  assert.strictEqual(PP.normalize({ scale: '150' }).scale, 150);
  assert.strictEqual(PP.normalize({ pages: '1; drop' }).pages, '', 'a range is digits, commas, spaces and dashes only');
  assert.strictEqual(PP.normalize({ pages: '1,'.repeat(80) }).pages, '', 'and not too long');
  assert.strictEqual(PP.normalize({ landscape: 'true' }).landscape, false);
})();

(function testFolderAndNameOfAFile() {
  assert.strictEqual(PP.dirname('C:\\Users\\me\\notes\\a.md'), 'C:\\Users\\me\\notes');
  assert.strictEqual(PP.dirname('/home/me/notes/a.md'), '/home/me/notes');
  assert.strictEqual(PP.dirname('C:\\a.md'), 'C:\\', 'the root of a drive keeps its backslash');
  assert.strictEqual(PP.dirname('/a.md'), '/');
  assert.strictEqual(PP.dirname('a.md'), '');
  assert.strictEqual(PP.dirname(''), '');
  assert.strictEqual(PP.dirname(undefined), '');
  assert.strictEqual(PP.basename('C:\\Users\\me\\a b.md'), 'a b.md');
  assert.strictEqual(PP.basename('/x/y.md'), 'y.md');
  assert.strictEqual(PP.basename('y.md'), 'y.md');
  assert.strictEqual(PP.basename(''), '');
})();

(function testWhatTheBackendIsAsked() {
  const saved = PP.requestOf({ paper: 'a3', landscape: true, headerFooter: true }, { title: 'a.md', path: 'C:\\n\\sub\\a.md' }, '(not saved yet)');
  assert.deepStrictEqual(saved, { paper: 'a3', landscape: true, margin: 'normal', scale: 100, pages: '', headerFooter: true, title: 'a.md', location: 'C:\\n\\sub' },
    'the file\'s name above and its folder below');
  const unsaved = PP.requestOf(null, { title: 'Deep search x.md', path: '' }, '(not saved yet)');
  assert.strictEqual(unsaved.title, 'Deep search x.md');
  assert.strictEqual(unsaved.location, '(not saved yet)', 'a note that is not a file says so');
  assert.strictEqual(unsaved.headerFooter, false);
  const noTitle = PP.requestOf(null, { path: 'C:\\n\\b.md' }, 'u');
  assert.strictEqual(noTitle.title, 'b.md', 'the name comes from the path when the tab has no title');
  assert.strictEqual(PP.requestOf(null, null, 'u').title, '');
  const bare = PP.requestOf(null, { title: 'c.md', path: 'c.md' }, 'u');
  assert.strictEqual(bare.location, 'c.md', 'a path with no folder is shown as it is');
})();

(function testTheSheetIsShownWithAGreyMarginAroundIt() {
  // pane 705 px: less the scroll bar (16) and a margin of 20 on each side = 649 px for an A4 sheet of 794 px -> 81 %
  assert.strictEqual(PP.viewHash('a4', false, 705), '#zoom=81');
  assert.strictEqual(PP.viewHash('a4', true, 705), '#zoom=57', 'landscape: the sheet is as wide as the paper is long');
  assert.strictEqual(PP.viewHash('a3', false, 705), '#zoom=57');
  assert.strictEqual(PP.viewHash('nope', false, 705), '#zoom=81', 'an unknown paper is shown as A4');
  assert.strictEqual(PP.viewHash('a4', false, 0), '#view=FitH', 'no width yet: fitted to the width, as before');
  assert.strictEqual(PP.viewHash('a4', false, 50), '#view=FitH', 'a pane too narrow for any margin');
  assert.strictEqual(PP.viewHash('b5', false, 4000), '#zoom=200', 'never above 200 %');
  assert.strictEqual(PP.viewHash('a3', true, 100), '#zoom=25', 'never below 25 %');
})();

(function testTheDefaultsAreFrozenAndOff() {
  assert.ok(Object.isFrozen(PP.DEFAULTS));
  assert.strictEqual(PP.DEFAULTS.headerFooter, false);
  assert.strictEqual(typeof PP.open, 'function');
})();

// Regression: PDF preview must use <iframe> rather than <embed> so strict CSP `object-src 'none'`
// does not block `/api/print/preview.pdf` in WebView2.
{
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, 'print_panel.js'), 'utf8');
  assert.ok(src.includes("createElement('iframe')"), 'print_panel.js must mount PDF preview in an <iframe>');
  assert.ok(!src.includes("createElement('embed')"), 'print_panel.js must not use <embed> (blocked by object-src none)');

  const modalHtml = fs.readFileSync(path.join(__dirname, '..', 'partials', 'print-modal.html'), 'utf8');
  assert.ok(/<button[^>]*id="print-system"[^>]*\bdisabled\b/.test(modalHtml), 'print-modal.html must mark #print-system as disabled by default');
}

(function testFullWidthNormalizationAndPageRangeParsing() {
  assert.strictEqual(PP.normalizePagesInput('１－３、５'), '1-3,5');
  assert.strictEqual(PP.normalizePagesInput('１ー３，　５'), '1-3, 5');
  assert.strictEqual(PP.normalizePagesInput('1〜3, 5–7'), '1-3, 5-7');
  assert.deepStrictEqual(PP.parsePages(''), { valid: true, value: '' });
  assert.deepStrictEqual(PP.parsePages('   '), { valid: true, value: '' });
  assert.deepStrictEqual(PP.parsePages('1-3, 5'), { valid: true, value: '1-3, 5' });
  assert.deepStrictEqual(PP.parsePages('１－３、５'), { valid: true, value: '1-3, 5' });
  assert.deepStrictEqual(PP.parsePages('1ー3, 5〜7, 9–10'), { valid: true, value: '1-3, 5-7, 9-10' });
  assert.deepStrictEqual(PP.parsePages('2-2'), { valid: true, value: '2-2' });
  assert.deepStrictEqual(PP.parsePages('1-'), { valid: false, value: '' });
  assert.deepStrictEqual(PP.parsePages('1-3, '), { valid: false, value: '' });
  assert.deepStrictEqual(PP.parsePages('5-3'), { valid: false, value: '' });
  assert.deepStrictEqual(PP.parsePages('0'), { valid: false, value: '' });
  assert.deepStrictEqual(PP.parsePages('0-2'), { valid: false, value: '' });
  assert.deepStrictEqual(PP.parsePages('abc'), { valid: false, value: '' });
  assert.deepStrictEqual(PP.parsePages('1 2'), { valid: false, value: '' });
  assert.strictEqual(PP.normalize({ pages: '１－３、５' }).pages, '1-3, 5');
  assert.strictEqual(PP.normalize({ pages: '5-3' }).pages, '');
})();

(function testDynamicPrintCssGeneration() {
  const portrait = PP.buildDynamicPrintCss({ paper: 'a4', landscape: false, margin: 'normal', scale: 100 });
  assert.ok(portrait.includes('@page { size: A4 portrait; margin: 20mm; }'), portrait);
  assert.ok(portrait.includes('zoom: 1;'), portrait);

  const landscapeNarrow = PP.buildDynamicPrintCss({ paper: 'letter', landscape: true, margin: 'narrow', scale: 125 });
  assert.ok(landscapeNarrow.includes('@page { size: letter landscape; margin: 10mm; }'), landscapeNarrow);
  assert.ok(landscapeNarrow.includes('zoom: 1.25;'), landscapeNarrow);

  const b5Small = PP.buildDynamicPrintCss({ paper: 'b5', landscape: false, margin: 'narrow', scale: 75 });
  assert.ok(b5Small.includes('@page { size: B5 portrait; margin: 10mm; }'), b5Small);
  assert.ok(b5Small.includes('zoom: 0.75;'), b5Small);
})();

(async function testPanelValidationRetryAndDynamicCssLifecycle() {
  const { createMockDocument } = require('../../tests/helpers/mock_dom.js');
  const { createMemoryStorage } = require('../../tests/helpers/vm_harness.js');

  const doc = createMockDocument({
    nodeOpts: () => ({ props: { clientWidth: 705, open: false, onclick: null, onchange: null, oninput: null } }),
  });
  const byIdMap = {
    get: (id) => doc.els[id],
    set: (id, el) => doc.registerElement(id, el),
    delete: (id) => { delete doc.els[id]; },
    has: (id) => id in doc.els,
  };
  function addNode(id, tag, classes) {
    const el = doc.createElement(tag || 'div');
    el.id = id || '';
    if (classes) classes.forEach((c) => el.classList.add(c));
    if (id) doc.registerElement(id, el);
    return el;
  }

  const head = addNode('__head__', 'head');
  doc.head = head;
  const origAppend = head.appendChild.bind(head);
  head.appendChild = (child) => {
    origAppend(child);
    if (child.id) doc.registerElement(child.id, child);
    return child;
  };
  const origRemove = head.removeChild.bind(head);
  head.removeChild = (child) => {
    origRemove(child);
    if (child.id && byIdMap.get(child.id) === child) byIdMap.delete(child.id);
    return child;
  };

  const ids = [
    ['print-modal', 'div', ['hidden']],
    ['print-stage', 'div'],
    ['print-status', 'div', ['hidden']],
    ['print-error', 'div', ['hidden']],
    ['print-error-heading', 'div'],
    ['print-error-hint', 'p'],
    ['print-error-details', 'details', ['hidden']],
    ['print-error-detail', 'code'],
    ['print-retry', 'button'],
    ['print-paper', 'select'],
    ['print-scale', 'select'],
    ['print-pages', 'input'],
    ['print-pages-error', 'small', ['hidden']],
    ['print-header-footer', 'input'],
    ['print-orientation', 'div'],
    ['print-margin', 'div'],
    ['print-summary', 'div'],
    ['print-save', 'button'],
    ['print-system', 'button'],
    ['print-cancel', 'button']
  ];
  for (const [id, tag, cls] of ids) addNode(id, tag, cls);

  const listeners = new Map();
  const prevDoc = global.document;
  const prevAdd = global.addEventListener;
  const prevRemove = global.removeEventListener;
  const prevStorage = global.localStorage;

  global.localStorage = createMemoryStorage();
  global.document = doc;
  global.addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
  };
  global.removeEventListener = (type, fn) => {
    if (listeners.has(type)) listeners.get(type).delete(fn);
  };
  function dispatchGlobal(type) {
    if (!listeners.has(type)) return;
    for (const fn of Array.from(listeners.get(type))) fn();
  }

  let previewCalls = [];
  let shouldReject = false;
  let sawStyleDuringSystemPrint = '';

  const host = {
    t: (k, params) => {
      if (k === 'printFailed') return 'Failed: ' + (params && params.message);
      if (k === 'printPageCount') return (params && params.n) + ' pages';
      return k;
    },
    backend: {
      printPreview: async (asked) => {
        previewCalls.push(asked);
        if (shouldReject) throw new Error('webview2 timeout');
        return { url: 'data:application/pdf;base64,AA==', pages: 3 };
      },
      printPreviewClose: () => {}
    },
    note: () => ({ title: 'doc.md', path: '/tmp/doc.md' }),
    prepare: async () => () => {},
    systemPrint: () => {
      const styleEl = byIdMap.get(PP.DYNAMIC_STYLE_ID);
      sawStyleDuringSystemPrint = styleEl ? styleEl.textContent : '';
    },
    withNativeDialog: async (fn) => fn(),
    showMessage: () => {},
    onClose: () => {}
  };

  try {
    await PP.open(host);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(previewCalls.length, 1, 'initial preview requested once');
    assert.strictEqual(byIdMap.get('print-save').disabled, false);

    // 1. Invalid range input preserves raw text, sets aria-invalid, pauses preview, disables Save
    const pagesInput = byIdMap.get('print-pages');
    pagesInput.value = '1-3, ';
    pagesInput.oninput();
    assert.strictEqual(pagesInput.value, '1-3, ', 'raw text must not be overwritten');
    assert.strictEqual(pagesInput.getAttribute('aria-invalid'), 'true');
    assert.strictEqual(byIdMap.get('print-pages-error').classList.contains('hidden'), false);
    assert.strictEqual(byIdMap.get('print-save').disabled, true);
    await new Promise((r) => setTimeout(r, 360));
    assert.strictEqual(previewCalls.length, 1, 'invalid range must not trigger printPreview');

    // 2. Full-width valid range preserves raw text in input and sends normalized ASCII to backend
    pagesInput.value = '１－３、５';
    pagesInput.oninput();
    assert.strictEqual(pagesInput.value, '１－３、５', 'raw full-width input stays intact while typing');
    assert.strictEqual(pagesInput.getAttribute('aria-invalid'), 'false');
    assert.strictEqual(byIdMap.get('print-pages-error').classList.contains('hidden'), true);
    await new Promise((r) => setTimeout(r, 360));
    assert.strictEqual(previewCalls.length, 2);
    assert.strictEqual(previewCalls[1].pages, '1-3, 5');
    assert.strictEqual(byIdMap.get('print-save').disabled, false);

    // 3. Preview rejection shows structured error panel and Retry re-runs refresh()
    shouldReject = true;
    byIdMap.get('print-error').scrollTop = 42;
    byIdMap.get('print-scale').value = '125';
    byIdMap.get('print-scale').onchange();
    await new Promise((r) => setTimeout(r, 360));
    assert.strictEqual(previewCalls.length, 3);
    assert.strictEqual(byIdMap.get('print-error').classList.contains('hidden'), false);
    assert.strictEqual(byIdMap.get('print-error').scrollTop, 0, 'showError resets scrollTop to 0');
    assert.strictEqual(byIdMap.get('print-error-detail').textContent, 'Failed: webview2 timeout');
    assert.strictEqual(byIdMap.get('print-save').disabled, true);

    shouldReject = false;
    byIdMap.get('print-retry').onclick();
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(previewCalls.length, 4, 'clicking Retry re-runs refresh()');
    assert.strictEqual(byIdMap.get('print-error').classList.contains('hidden'), true);
    assert.strictEqual(byIdMap.get('print-save').disabled, false);

    // 4. Dynamic print CSS injected before systemPrint and removed on afterprint
    byIdMap.get('print-system').onclick();
    assert.ok(sawStyleDuringSystemPrint.includes('@page { size: A4 portrait; margin: 20mm; }'));
    assert.ok(sawStyleDuringSystemPrint.includes('zoom: 1.25;'));
    assert.ok(byIdMap.get(PP.DYNAMIC_STYLE_ID), 'dynamic style remains until afterprint or close');
    dispatchGlobal('afterprint');
    assert.strictEqual(byIdMap.get(PP.DYNAMIC_STYLE_ID), undefined, 'afterprint removes dynamic style');

    // 5. Closing modal also cleans up dynamic style if afterprint never fired
    byIdMap.get('print-system').onclick();
    assert.ok(byIdMap.get(PP.DYNAMIC_STYLE_ID));
    byIdMap.get('print-cancel').onclick();
    assert.strictEqual(byIdMap.get(PP.DYNAMIC_STYLE_ID), undefined, 'modal close removes dynamic style');

    // 6. #print-system stays disabled and ignores clicks while host.prepare() is pending, then enables once prepare() settles even if printPreview fails
    let resolvePrepare;
    let systemPrintCalls = 0;
    shouldReject = true;
    const gatedHost = {
      ...host,
      prepare: () => new Promise((resolve) => { resolvePrepare = resolve; }),
      systemPrint: () => { systemPrintCalls++; }
    };
    const openPromise = PP.open(gatedHost);
    assert.strictEqual(byIdMap.get('print-system').disabled, true, '#print-system must be disabled while host.prepare() is pending');
    byIdMap.get('print-system').onclick();
    assert.strictEqual(systemPrintCalls, 0, 'clicking #print-system while disabled must not invoke systemPrint');
    assert.strictEqual(byIdMap.get(PP.DYNAMIC_STYLE_ID), undefined, 'disabled #print-system click must not inject dynamic print style');

    resolvePrepare(() => {});
    await openPromise;
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(byIdMap.get('print-system').disabled, false, '#print-system must be enabled after host.prepare() settles even if printPreview rejects');
    assert.strictEqual(byIdMap.get('print-save').disabled, true, '#print-save stays disabled when printPreview fails');
    byIdMap.get('print-system').onclick();
    assert.strictEqual(systemPrintCalls, 1, 'clicking #print-system after prepare() settles invokes systemPrint');
    byIdMap.get('print-cancel').onclick();

    // 7. save() closes #print-modal before calling host.showMessage() so desktop confirmations route to #status-bar
    shouldReject = false;
    const saveOrder = [];
    let modalHiddenDuringShowMessage = null;
    const saveHost = {
      ...host,
      backend: {
        ...host.backend,
        printPickPdfPath: async () => '/tmp/out.pdf',
        printSavePdf: async (asked, path) => ({ path })
      },
      onClose: () => { saveOrder.push('onClose'); },
      showMessage: (msg, ms) => {
        modalHiddenDuringShowMessage = byIdMap.get('print-modal').classList.contains('hidden');
        saveOrder.push({ type: 'showMessage', msg, ms });
      }
    };
    await PP.open(saveHost);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(byIdMap.get('print-modal').classList.contains('hidden'), false, 'print-modal is open before save');
    assert.strictEqual(byIdMap.get('print-save').disabled, false, 'print-save is enabled after preview');
    await byIdMap.get('print-save').onclick();
    assert.strictEqual(modalHiddenDuringShowMessage, true, '#print-modal must be hidden before host.showMessage is called');
    assert.strictEqual(saveOrder.length, 2);
    assert.strictEqual(saveOrder[0], 'onClose', 'close() must complete before host.showMessage()');
    assert.strictEqual(saveOrder[1].type, 'showMessage');
    assert.strictEqual(saveOrder[1].msg, 'printSaved');
    assert.strictEqual(saveOrder[1].ms, 6000);

    console.log('print_panel tests passed');
  } finally {
    global.document = prevDoc;
    global.addEventListener = prevAdd;
    global.removeEventListener = prevRemove;
    global.localStorage = prevStorage;
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
