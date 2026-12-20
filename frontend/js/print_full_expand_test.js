// Unit tests for full preview expansion and restore during print / PDF export
// across print.css, expandPreviewForPrint, printWithSystemDialog, startPrint, and printPdfForRpc.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource, extractSlice } = require('../../tests/helpers/source_extract.js');

const repoRoot = path.resolve(__dirname, '../..');
const appSrc = fs.readFileSync(path.join(repoRoot, 'frontend/js/app.js'), 'utf8') + '\n' + fs.readFileSync(path.join(repoRoot, 'frontend/js/deferred_rpc.js'), 'utf8');
const printCss = fs.readFileSync(path.join(repoRoot, 'frontend/css/print.css'), 'utf8');

function makePane(id) {
  const classes = new Set();
  return {
    id,
    scrollTop: 0,
    scrollLeft: 0,
    hasLargeNotice: false,
    lastRender: null,
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      contains(c) { return classes.has(c); }
    },
    querySelector(sel) {
      if (sel === '.preview-large-notice') return this.hasLargeNotice ? { className: 'preview-large-notice' } : null;
      return null;
    }
  };
}

function loadPrintHarness(opts = {}) {
  const events = [];
  const listeners = new Map();
  const primaryPane = makePane('preview-pane');
  const secondaryPane = makePane('secondary-preview-pane');
  const primaryTab = opts.primaryTab || { id: 't1', title: 'large.md', path: '/tmp/large.md', content: 'A'.repeat(260000) };
  const secondaryTab = opts.secondaryTab || { id: 't2', title: 'side.md', path: '/tmp/side.md', content: 'B'.repeat(260000) };
  const tabsById = new Map([[primaryTab.id, primaryTab], [secondaryTab.id, secondaryTab]]);
  if (opts.extraTabs) {
    for (const t of opts.extraTabs) tabsById.set(t.id, t);
  }

  let activeTabId = primaryTab.id;
  let secondaryTabId = secondaryTab.id;
  let currentPreviewState = opts.initialPreviewState || 'full';
  let tableExpandedCount = 0;
  let tableRestoredCount = 0;
  let prepareShouldThrow = !!opts.prepareShouldThrow;
  let printPanelCallbacks = null;
  let btnPreviewPrint = {
    disabled: false,
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; }
  };
  let btnSecondaryPrint = {
    disabled: false,
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; }
  };

  const sandbox = {
    console,
    setTimeout: (fn) => { sandbox._timers.push(fn); return sandbox._timers.length; },
    _timers: [],
    PREVIEW_RESPONSIVE_CHAR_LIMIT: 250000,
    previewPane: primaryPane,
    secondaryPreviewPane: secondaryPane,
    editorEl: { get value() { return tabsById.get(activeTabId).content; } },
    isMac: !!opts.isMac,
    btnSecondaryPrint,
    startSecondaryPrint: null,
    mermaidAppliedTone: 'dark',
    get activeTabId() { return activeTabId; },
    set activeTabId(v) { activeTabId = v; },
    get secondaryTabId() { return secondaryTabId; },
    set secondaryTabId(v) { secondaryTabId = v; },
    getTab: (id) => tabsById.get(id) || null,
    getActiveTab: () => tabsById.get(activeTabId) || null,
    resolveTab: (id) => tabsById.get(id) || tabsById.get(activeTabId),
    getTabText: (id) => {
      const t = tabsById.get(id);
      return t ? t.content : null;
    },
    selectTab: (id) => { activeTabId = id; events.push('selectTab:' + id); },
    rpcUiState: () => ({ activeTabId, preview: currentPreviewState }),
    rpcPreviewState: () => currentPreviewState,
    setUiStateForRpc: async (s) => { currentPreviewState = s.preview; events.push('setUiState:' + s.preview); },
    renderPreview: async () => {
      const t = tabsById.get(activeTabId);
      events.push('renderPreview:' + t.id);
      if (t.path && /\.(csv|tsv)$/i.test(t.path)) {
        primaryPane.classList.add('table-mode');
      } else {
        primaryPane.classList.remove('table-mode');
        primaryPane.hasLargeNotice = !t._fullPreviewAllowed && t.content.length > 250000;
      }
    },
    renderMarkdownContentTo: (text, pane, tab, renderOpts) => {
      const full = !!(renderOpts && renderOpts.full);
      const sync = !!(renderOpts && renderOpts.sync);
      pane.lastRender = { len: text.length, full, sync, tabId: tab ? tab.id : null };
      pane.hasLargeNotice = !full && !(tab && tab._fullPreviewAllowed) && text.length > 250000;
      events.push(`renderMd:${pane.id}:full=${full}:sync=${sync}`);
    },
    flushPreviewMountIfPending: (pane) => { events.push('flush:' + pane.id); },
    applyMermaidTone: () => { events.push('applyMermaidTone'); },
    getMermaidStyleOpts: () => ({ textStyle: 'default' }),
    loadScript: async () => {},
    ensureModalHydrated: async () => {},
    withNativeDialog: async (fn) => fn(),
    showMessage: (msg) => { events.push('showMessage:' + msg); },
    t: (k) => k,
    oneLineFailure: (e) => String((e && e.message) || e),
    rpcFail: (code, msg) => { throw new Error(code + ':' + msg); },
    document: {
      body: { dataset: {} },
      getElementById: (id) => (id === 'btn-preview-print' ? btnPreviewPrint : null)
    },
    window: {
      addEventListener: (type, fn) => { listeners.set(type, fn); },
      removeEventListener: (type, fn) => { if (listeners.get(type) === fn) listeners.delete(type); },
      dispatchAfterPrint: () => { const fn = listeners.get('afterprint'); if (fn) fn(); },
      print: () => {
        events.push('window.print');
        if (opts.printShouldThrow) throw new Error('print failed');
      },
      TablePreview: {
        expandAllRowsForPrint: (pane) => {
          tableExpandedCount++;
          events.push('tableExpand:' + pane.id);
          let done = false;
          return () => {
            if (done) return;
            done = true;
            tableRestoredCount++;
            events.push('tableRestore:' + pane.id);
          };
        }
      },
      PrintPreview: {
        prepare: async (pane) => {
          events.push('PrintPreview.prepare:' + pane.id);
          if (prepareShouldThrow) throw new Error('prepare boom');
          return () => { events.push('PrintPreview.restore:' + pane.id); };
        }
      },
      PrintPanel: {
        requestOf: (_s, note) => ({ title: note.title, location: note.path }),
        open: async (host) => {
          printPanelCallbacks = host;
          events.push('PrintPanel.open');
          let restore = null;
          try {
            restore = await host.prepare();
          } catch (e) {
            events.push('PrintPanel.prepareCaught');
            restore = null;
          }
          host._close = () => {
            if (restore) restore();
            if (host.onClose) host.onClose();
          };
        }
      },
      backend: opts.backend || {
        printPreview: async () => ({ pages: 1, url: '/pdf' }),
        printSavePdf: async () => {
          events.push('backend.printSavePdf');
          if (opts.savePdfShouldThrow) throw new Error('pdf save failed');
          return { path: '/tmp/out.pdf', bytes: 1024, pages: 3 };
        }
      }
    }
  };

  const expandSrc = extractFunctionSource(appSrc, 'function expandPreviewForPrint(');
  const printBlock = extractSlice(
    appSrc,
    '  let printPanelOpen = false;',
    '  // Smart Section-Anchor Scroll Synchronization'
  );
  const rpcSrc = extractFunctionSource(appSrc, 'async function printPdfForRpc(');

  const code = `
    ${expandSrc}
    ${printBlock}
    ${rpcSrc}
    globalThis.__exported = {
      expandPreviewForPrint,
      printPdfForRpc,
      clickPrimaryPrint: () => btnPreviewPrint.listeners.click(),
      clickSecondaryPrint: () => btnSecondaryPrint.listeners.click()
    };
  `;

  sandbox.S = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);

  return {
    api: sandbox.__exported,
    events,
    primaryPane,
    secondaryPane,
    primaryTab,
    secondaryTab,
    window: sandbox.window,
    getPrintPanelHost: () => printPanelCallbacks,
    getTableStats: () => ({ expanded: tableExpandedCount, restored: tableRestoredCount }),
    setPrepareShouldThrow: (v) => { prepareShouldThrow = v; }
  };
}

// 1. print.css hides .preview-large-notice
(function testPrintCssHidesLargeNotice() {
  assert.match(
    printCss,
    /:is\(#preview-pane,\s*#secondary-preview-pane\)\s*\.preview-large-notice[\s\S]*?display:\s*none\s*!important/,
    'print.css must hide .preview-large-notice under print media'
  );
})();

// 2. System print (window.print + afterprint) expands truncated Markdown and restores slice + scroll without setting _fullPreviewAllowed
async function testSystemPrintMarkdownAndRestore() {
  const h = loadPrintHarness({ backend: {} });
  h.primaryPane.hasLargeNotice = true;
  h.primaryPane.scrollTop = 480;
  h.primaryPane.scrollLeft = 15;

  await h.api.clickPrimaryPrint();
  assert.strictEqual(h.primaryPane.hasLargeNotice, false, 'notice removed during full expansion');
  assert.deepStrictEqual(h.primaryPane.lastRender, { len: 260000, full: true, sync: true, tabId: 't1' });
  assert.strictEqual(h.primaryTab._fullPreviewAllowed, undefined, '_fullPreviewAllowed must not be mutated');

  // Ordering: expand -> flush -> PrintPreview.prepare -> window.print
  const iExpand = h.events.indexOf('renderMd:preview-pane:full=true:sync=true');
  const iFlush = h.events.indexOf('flush:preview-pane');
  const iPrepare = h.events.indexOf('PrintPreview.prepare:preview-pane');
  const iPrint = h.events.indexOf('window.print');
  assert.ok(iExpand >= 0 && iExpand < iFlush && iFlush < iPrepare && iPrepare < iPrint);

  // Trigger afterprint -> restores sliced preview & scroll position
  h.window.dispatchAfterPrint();
  assert.strictEqual(h.primaryPane.hasLargeNotice, true, 'sliced preview with notice restored after afterprint');
  assert.strictEqual(h.primaryPane.lastRender.full, false);
  assert.strictEqual(h.primaryPane.scrollTop, 480);
  assert.strictEqual(h.primaryPane.scrollLeft, 15);
  assert.strictEqual(h.primaryTab._fullPreviewAllowed, undefined);
}

// 3. macOS native printSystem expands and restores on completion and on error
async function testMacNativePrintSystem() {
  let called = 0;
  const h = loadPrintHarness({
    isMac: true,
    backend: {
      printSystem: async () => { called++; }
    }
  });
  h.primaryPane.hasLargeNotice = true;
  h.primaryPane.scrollTop = 210;

  await h.api.clickPrimaryPrint();
  assert.strictEqual(called, 1);
  assert.strictEqual(h.primaryPane.hasLargeNotice, true, 'restored after printSystem resolves');
  assert.strictEqual(h.primaryPane.scrollTop, 210);
  assert.strictEqual(h.primaryTab._fullPreviewAllowed, undefined);
}

// 4. Print Panel expands secondary pane without altering primary pane, and restores on close
async function testPrintPanelSecondaryPaneIsolation() {
  const h = loadPrintHarness();
  h.primaryPane.hasLargeNotice = true;
  h.secondaryPane.hasLargeNotice = true;
  h.secondaryPane.scrollTop = 333;

  await h.api.clickSecondaryPrint();
  assert.strictEqual(h.secondaryPane.hasLargeNotice, false, 'secondary pane expanded');
  assert.strictEqual(h.primaryPane.hasLargeNotice, true, 'primary pane untouched');
  assert.strictEqual(h.primaryPane.lastRender, null, 'primary pane not re-rendered');
  assert.strictEqual(h.secondaryTab._fullPreviewAllowed, undefined);

  h.getPrintPanelHost()._close();
  assert.strictEqual(h.secondaryPane.hasLargeNotice, true, 'secondary pane restored on close');
  assert.strictEqual(h.secondaryPane.scrollTop, 333);
  assert.strictEqual(h.primaryPane.lastRender, null, 'primary pane still untouched');
}

// 5. Print Panel cleans up expansion if PrintPreview.prepare throws
async function testPrintPanelPrepareFailureRestores() {
  const h = loadPrintHarness({ prepareShouldThrow: true });
  h.primaryPane.hasLargeNotice = true;
  h.primaryPane.scrollTop = 99;

  await h.api.clickPrimaryPrint();
  assert.strictEqual(h.primaryPane.hasLargeNotice, true, 'restored immediately when prepare throws');
  assert.strictEqual(h.primaryPane.scrollTop, 99);
  h.getPrintPanelHost()._close();
}

// 6. Print Panel & RPC PDF export expand and restore table-mode CSV/TSV previews
async function testTableModeExpansionAcrossEntryPoints() {
  const csvTab = { id: 't1', title: 'data.csv', path: '/tmp/data.csv', content: 'a,b\n1,2' };
  const h = loadPrintHarness({ primaryTab: csvTab });
  h.primaryPane.classList.add('table-mode');

  await h.api.clickPrimaryPrint();
  assert.deepStrictEqual(h.getTableStats(), { expanded: 1, restored: 0 });
  h.getPrintPanelHost()._close();
  assert.deepStrictEqual(h.getTableStats(), { expanded: 1, restored: 1 });

  // RPC print.pdf for table tab
  await h.api.printPdfForRpc('t1', { paper: 'a4', margin: 'normal', scale: 100 }, '/tmp/out.pdf');
  assert.deepStrictEqual(h.getTableStats(), { expanded: 2, restored: 2 });
}

// 7. RPC print.pdf expands truncated Markdown and restores even when printSavePdf throws
async function testRpcPdfMarkdownSuccessAndFailure() {
  const h1 = loadPrintHarness();
  h1.primaryPane.scrollTop = 175;
  await h1.api.printPdfForRpc('t1', { paper: 'a4', margin: 'normal', scale: 100 }, '/tmp/out.pdf');
  assert.ok(h1.events.includes('renderMd:preview-pane:full=true:sync=true'));
  assert.strictEqual(h1.primaryPane.hasLargeNotice, true, 'restored after RPC success');
  assert.strictEqual(h1.primaryPane.scrollTop, 175);
  assert.strictEqual(h1.primaryTab._fullPreviewAllowed, undefined);

  const h2 = loadPrintHarness({ savePdfShouldThrow: true });
  h2.primaryPane.scrollTop = 88;
  await assert.rejects(
    () => h2.api.printPdfForRpc('t1', { paper: 'a4', margin: 'normal', scale: 100 }, '/tmp/out.pdf'),
    /pdf save failed/
  );
  assert.strictEqual(h2.primaryPane.hasLargeNotice, true, 'restored in finally when printSavePdf throws');
  assert.strictEqual(h2.primaryPane.scrollTop, 88);
}

// 8. If user manually enabled _fullPreviewAllowed beforehand, do not re-render or re-truncate
async function testAlreadyFullPreviewIsNotRetruncated() {
  const h = loadPrintHarness({
    primaryTab: { id: 't1', title: 'large.md', path: '/tmp/large.md', content: 'A'.repeat(260000), _fullPreviewAllowed: true }
  });
  await h.api.clickPrimaryPrint();
  assert.strictEqual(h.primaryPane.lastRender, null, 'no redundant full re-render');
  h.getPrintPanelHost()._close();
  assert.strictEqual(h.primaryPane.lastRender, null, 'not re-truncated on restore');
  assert.strictEqual(h.primaryTab._fullPreviewAllowed, true);
}

(async () => {
  await testSystemPrintMarkdownAndRestore();
  await testMacNativePrintSystem();
  await testPrintPanelSecondaryPaneIsolation();
  await testPrintPanelPrepareFailureRestores();
  await testTableModeExpansionAcrossEntryPoints();
  await testRpcPdfMarkdownSuccessAndFailure();
  await testAlreadyFullPreviewIsNotRetruncated();
  console.log('print_full_expand_test.js: all tests passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
