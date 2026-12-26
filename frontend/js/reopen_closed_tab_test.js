// Regression tests for reopenClosedTab, restoreFileTabFromDisk, and openRecentFileEntry in frontend/js/app.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractSlice } = require('../../tests/helpers/source_extract.js');
const { loadI18n, createTranslator } = require('../../tests/helpers/vm_harness.js');
const TabStrip = require('./tab_strip.js');

const APP_SRC = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const I18N = loadI18n(__dirname);
const tEn = createTranslator(I18N, 'en');
const tJa = createTranslator(I18N, 'ja');

const REOPEN_SLICE = extractSlice(
  APP_SRC,
  '  function dropRecentFileByPath(filePath) {',
  "  // The user's way to close a tab:"
);

function createHarness(opts = {}) {
  const lang = opts.lang || 'en';
  const translate = lang === 'ja' ? tJa : tEn;
  const tabs = (opts.tabs || []).map((t) => ({ ...t }));
  let closedTabs = Array.isArray(opts.closedTabs) ? opts.closedTabs.map((e) => ({ ...e })) : [];
  let recentFiles = Array.isArray(opts.recentFiles) ? opts.recentFiles.map((e) => ({ ...e })) : [];
  const filesOnDisk = new Map(Object.entries(opts.filesOnDisk || {}));
  const throwPaths = new Set(opts.throwPaths || []);

  const events = {
    createdTabs: [],
    readPaths: [],
    messages: [],
    saveSessionCount: 0,
  };

  function pathKey(p) {
    return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }

  const sandbox = {
    Math,
    Number,
    String,
    Array,
    Object,
    Promise,
    get closedTabs() { return closedTabs; },
    set closedTabs(v) { closedTabs = v; },
    get recentFiles() { return recentFiles; },
    set recentFiles(v) { recentFiles = v; },
    activeTabId: null,
    secondaryTabId: null,
    isSplitMode: false,
    secondaryViewMode: 'editor',
    editorEl: null,
    editorSecondary: null,
    pathKey,
    updateStatusBar() {},
    findTabByPath(p) {
      const k = pathKey(p);
      return tabs.find((t) => t.path && pathKey(t.path) === k) || null;
    },
    createTab(title, content, filePath, encoding) {
      const existing = filePath ? tabs.find((t) => t.path && pathKey(t.path) === pathKey(filePath)) : null;
      if (existing) {
        events.createdTabs.push({ reused: true, title, path: filePath, encoding });
        return existing;
      }
      const tab = {
        id: `tab_${tabs.length + 1}`,
        title: title || 'untitled.md',
        content: content || '',
        path: filePath || '',
        encoding: encoding || 'UTF-8',
        cursorPos: 0,
      };
      tabs.push(tab);
      events.createdTabs.push({ reused: false, title: tab.title, content: tab.content, path: tab.path, encoding: tab.encoding });
      return tab;
    },
    saveSessionDebounced() {
      events.saveSessionCount++;
    },
    showMessage(text, duration, msgOpts) {
      events.messages.push({ text, duration, opts: msgOpts ? { ...msgOpts } : null });
    },
    t(key, params) {
      return translate(key, params);
    },
    window: {
      TabStrip,
      backend: {
        async readFileByPath(p) {
          events.readPaths.push(p);
          if (throwPaths.has(p)) {
            throw new Error(`ENOENT: ${p}`);
          }
          if (filesOnDisk.has(p)) {
            return filesOnDisk.get(p);
          }
          return null;
        },
      },
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(
    `${REOPEN_SLICE}\nthis.__exports = { restoreFileTabFromDisk, openRecentFileEntry, reopenClosedTab };`,
    sandbox
  );

  return {
    ...sandbox.__exports,
    events,
    tabs,
    getClosedTabs: () => closedTabs.slice(),
    getRecentFiles: () => recentFiles.slice(),
  };
}

async function runTests() {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  }

  await test('multiple missing tabs with no valid fallback emit one summarized toast and one session save', async () => {
    const h = createHarness({
      closedTabs: [
        { title: 'a.md', path: '/notes/a.md', encoding: 'UTF-8' },
        { title: 'b.md', path: '/notes/b.md', encoding: 'UTF-8' },
        { title: 'c.md', path: '/notes/c.md', encoding: 'UTF-8' },
      ],
      recentFiles: [
        { title: 'a.md', path: '/notes/a.md' },
        { title: 'b.md', path: '/notes/b.md' },
        { title: 'c.md', path: '/notes/c.md' },
        { title: 'keep.md', path: '/notes/keep.md' },
      ],
      throwPaths: ['/notes/b.md'],
    });

    const ok = await h.reopenClosedTab();

    assert.equal(ok, false);
    assert.deepEqual(h.getClosedTabs(), []);
    assert.deepEqual(h.getRecentFiles().map((r) => r.path), ['/notes/keep.md']);
    assert.equal(h.events.saveSessionCount, 1, 'must schedule saveSessionDebounced once after loop');
    assert.equal(h.events.messages.length, 1, 'must emit only one summarized error toast');
    assert.equal(h.events.messages[0].text, tEn('reopenClosedTabMissingMany', { count: 3 }));
    assert.equal(h.events.messages[0].duration, 4000);
    assert.deepEqual(h.events.messages[0].opts, { important: true });
    assert.ok(!h.events.messages[0].text.includes('{count}'), 'must interpolate {count}');
  });

  await test('multiple missing tabs format Japanese plural summary cleanly', async () => {
    const h = createHarness({
      lang: 'ja',
      closedTabs: [
        { title: 'one.md', path: '/notes/one.md' },
        { title: 'two.md', path: '/notes/two.md' },
      ],
    });

    const ok = await h.reopenClosedTab();

    assert.equal(ok, false);
    assert.equal(h.events.saveSessionCount, 1);
    assert.equal(h.events.messages.length, 1);
    assert.equal(h.events.messages[0].text, tJa('reopenClosedTabMissingMany', { count: 2 }));
    assert.ok(h.events.messages[0].text.includes('2'));
    assert.ok(!h.events.messages[0].text.includes('{count}'));
  });

  await test('single missing tab with no valid fallback emits single-file missing toast with title or path fallback', async () => {
    const hWithTitle = createHarness({
      closedTabs: [{ title: 'gone.md', path: '/notes/gone.md' }],
      recentFiles: [{ title: 'gone.md', path: '/notes/gone.md' }],
    });

    assert.equal(await hWithTitle.reopenClosedTab(), false);
    assert.deepEqual(hWithTitle.getRecentFiles(), []);
    assert.equal(hWithTitle.events.saveSessionCount, 1);
    assert.equal(hWithTitle.events.messages.length, 1);
    assert.equal(hWithTitle.events.messages[0].text, tEn('reopenClosedTabMissing', { title: 'gone.md' }));
    assert.equal(hWithTitle.events.messages[0].duration, 4000);
    assert.deepEqual(hWithTitle.events.messages[0].opts, { important: true });

    const hWithoutTitle = createHarness({
      closedTabs: [{ title: '', path: '/notes/no-title.md' }],
    });

    assert.equal(await hWithoutTitle.reopenClosedTab(), false);
    assert.equal(hWithoutTitle.events.saveSessionCount, 1);
    assert.equal(hWithoutTitle.events.messages.length, 1);
    assert.equal(hWithoutTitle.events.messages[0].text, tEn('reopenClosedTabMissing', { title: '/notes/no-title.md' }));
  });

  await test('missing tabs followed by a valid disk tab restore silently with one session save and zero toasts', async () => {
    // closedTabs is a stack: popClosedTab pops from the end.
    const h = createHarness({
      closedTabs: [
        { title: 'valid.md', path: '/notes/valid.md', encoding: 'UTF-8', cursorPos: 5 },
        { title: 'missing-1.md', path: '/notes/missing-1.md' },
        { title: 'missing-2.md', path: '/notes/missing-2.md' },
      ],
      recentFiles: [
        { title: 'valid.md', path: '/notes/valid.md' },
        { title: 'missing-1.md', path: '/notes/missing-1.md' },
        { title: 'missing-2.md', path: '/notes/missing-2.md' },
      ],
      filesOnDisk: {
        '/notes/valid.md': { title: 'valid.md', path: '/notes/valid.md', content: 'hello world', encoding: 'UTF-8' },
      },
    });

    const ok = await h.reopenClosedTab();

    assert.equal(ok, true);
    assert.equal(h.events.messages.length, 0, 'must not show missing-file toast when a valid tab is restored');
    assert.equal(h.events.saveSessionCount, 1, 'must schedule saveSessionDebounced once');
    assert.deepEqual(h.getRecentFiles().map((r) => r.path), ['/notes/valid.md']);
    assert.equal(h.tabs.length, 1);
    assert.equal(h.tabs[0].path, '/notes/valid.md');
    assert.equal(h.tabs[0].cursorPos, 5);
  });

  await test('missing tabs followed by an already-open tab or untitled tab restore silently with one session save', async () => {
    const hExisting = createHarness({
      tabs: [{ id: 'open_1', title: 'open.md', path: '/notes/open.md', content: 'open', encoding: 'UTF-8' }],
      closedTabs: [
        { title: 'open.md', path: '/notes/open.md' },
        { title: 'missing.md', path: '/notes/missing.md' },
      ],
      recentFiles: [{ title: 'missing.md', path: '/notes/missing.md' }],
    });

    assert.equal(await hExisting.reopenClosedTab(), true);
    assert.equal(hExisting.events.messages.length, 0);
    assert.equal(hExisting.events.saveSessionCount, 1);
    assert.deepEqual(hExisting.getRecentFiles(), []);

    const hUntitled = createHarness({
      closedTabs: [
        { title: 'draft.md', path: '', content: 'scratch text', encoding: 'UTF-8', cursorPos: 3 },
        { title: 'missing.md', path: '/notes/missing.md' },
      ],
      recentFiles: [{ title: 'missing.md', path: '/notes/missing.md' }],
    });

    assert.equal(await hUntitled.reopenClosedTab(), true);
    assert.equal(hUntitled.events.messages.length, 0);
    assert.equal(hUntitled.events.saveSessionCount, 1);
    assert.deepEqual(hUntitled.getRecentFiles(), []);
    assert.equal(hUntitled.tabs.length, 1);
    assert.equal(hUntitled.tabs[0].content, 'scratch text');
    assert.equal(hUntitled.tabs[0].cursorPos, 3);
  });

  await test('empty closed-tab stack emits reopenClosedTabEmpty once and saves session once', async () => {
    const h = createHarness({ closedTabs: [] });

    const ok = await h.reopenClosedTab();

    assert.equal(ok, false);
    assert.equal(h.events.saveSessionCount, 1);
    assert.equal(h.events.messages.length, 1);
    assert.equal(h.events.messages[0].text, tEn('reopenClosedTabEmpty'));
    assert.equal(h.events.messages[0].duration, 2500);
    assert.equal(h.events.messages[0].opts, null);
  });

  await test('openRecentFileEntry keeps immediate missing-file toast, recent pruning, and session save', async () => {
    const h = createHarness({
      recentFiles: [
        { title: 'stale.md', path: '/notes/stale.md' },
        { title: 'other.md', path: '/notes/other.md' },
      ],
    });

    const ok = await h.openRecentFileEntry({ title: 'stale.md', path: '/notes/stale.md' });

    assert.equal(ok, false);
    assert.deepEqual(h.getRecentFiles().map((r) => r.path), ['/notes/other.md']);
    assert.equal(h.events.saveSessionCount, 1);
    assert.equal(h.events.messages.length, 1);
    assert.equal(h.events.messages[0].text, tEn('reopenClosedTabMissing', { title: 'stale.md' }));
    assert.equal(h.events.messages[0].duration, 4000);
    assert.deepEqual(h.events.messages[0].opts, { important: true });
  });

  console.log(`\nPASS: reopen_closed_tab_test (${passed} test(s) passed)`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
