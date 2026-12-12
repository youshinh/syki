// Unit tests for bounded parallel disk verification, backend res.sig reuse,
// single-flight coalescing, and window.__onWindowRestored timer coalescing in frontend/js/app.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DiskSync = require('./disk_sync.js');
const APP_SRC = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function extractSlice(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.notStrictEqual(start, -1, `start marker not found: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  assert.notStrictEqual(end, -1, `end marker not found: ${endMarker}`);
  return src.slice(start, end);
}

const WINDOW_RESTORED_SRC = extractSlice(
  APP_SRC,
  '  let windowRestoreVerifyTimer = null;',
  '  window.__onNewTabRequested = function () {'
);

const DISK_VERIFY_SRC = extractSlice(
  APP_SRC,
  '  function adoptDiskText(',
  '  // True when a tab holds text that is not in its file'
);

function createHarness(opts = {}) {
  const tabs = (opts.tabs || []).map((tb) => ({ ...tb }));
  let activeTabId = opts.activeTabId !== undefined ? opts.activeTabId : (tabs[0] ? tabs[0].id : null);
  let sumCalls = 0;
  let renderTabsCalls = 0;
  let refocusCalls = 0;
  const messages = [];
  const conflicts = [];
  const timers = [];
  let nextTimerId = 1;

  const instrumentedDiskSync = {
    ...DiskSync,
    sum(text) {
      sumCalls++;
      return DiskSync.sum(text);
    }
  };

  const backend = {
    readFileByPath: opts.readFileByPath || (async (p) => ({
      path: p,
      content: '',
      sig: DiskSync.sum(''),
      encoding: 'UTF-8'
    }))
  };

  const winObj = {
    DiskSync: instrumentedDiskSync,
    backend,
    refocusActiveEditor() {
      refocusCalls++;
    }
  };

  const useFakeTimers = !!opts.fakeTimers;

  const sandbox = {
    console,
    Date,
    Math,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    setTimeout: useFakeTimers
      ? (fn, ms) => {
          const id = nextTimerId++;
          timers.push({ id, fn, ms, cleared: false, fired: false });
          return id;
        }
      : setTimeout,
    clearTimeout: useFakeTimers
      ? (id) => {
          const entry = timers.find((x) => x.id === id);
          if (entry) entry.cleared = true;
        }
      : clearTimeout,
    window: winObj,
    tabs,
    get activeTabId() { return activeTabId; },
    set activeTabId(v) { activeTabId = v; },
    editorEl: opts.editorEl || null,
    isSplitMode: false,
    secondaryTabId: null,
    tabUndoHistory: null,
    isPreviewMode: false,
    cachedLineCount: 0,
    lfText: (s) => DiskSync.lf(s),
    tabHasUnsavedText: (tab) => !!tab.isDirty,
    getTab: (id) => tabs.find((x) => x.id === id) || null,
    getTabText: (id) => {
      const tb = tabs.find((x) => x.id === id);
      return tb ? tb.content : '';
    },
    findTabByPath: (p) => tabs.find((x) => x.path === p) || null,
    updateLineNumbers() {},
    updateStatusBar() {},
    renderPreview() {},
    updateSecondaryPane() {},
    saveSessionDebounced() {},
    renderTabs() {
      renderTabsCalls++;
    },
    flagDiskConflict(tab) {
      if (tab.diskConflict) return;
      tab.diskConflict = true;
      conflicts.push(tab.id);
      renderTabsCalls++;
    },
    showMessage(text, duration) {
      messages.push({ text, duration });
    },
    t(key, vars) {
      return vars ? `${key}:${JSON.stringify(vars)}` : key;
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(
    `${WINDOW_RESTORED_SRC}\n${DISK_VERIFY_SRC}\nthis.reconcileWithDisk = reconcileWithDisk;\nthis.verifyRestoredTabsAgainstDisk = verifyRestoredTabsAgainstDisk;`,
    sandbox
  );

  return {
    tabs,
    window: winObj,
    reconcileWithDisk: sandbox.reconcileWithDisk,
    verifyRestoredTabsAgainstDisk: sandbox.verifyRestoredTabsAgainstDisk,
    getSumCalls: () => sumCalls,
    resetSumCalls: () => { sumCalls = 0; },
    getRenderTabsCalls: () => renderTabsCalls,
    getRefocusCalls: () => refocusCalls,
    messages,
    conflicts,
    timers,
    flushFakeTimers() {
      const runnable = timers.filter((entry) => !entry.cleared && !entry.fired);
      const promises = [];
      for (const entry of runnable) {
        entry.fired = true;
        promises.push(entry.fn());
      }
      return Promise.all(promises);
    }
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function runTests() {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed++;
    console.log('PASS: ' + name);
  }

  await test('reconcileWithDisk uses res.sig without calling DiskSync.sum (unchanged, reload, conflict, clear, hydration)', async () => {
    const oldText = 'original text\n';
    const newText = 'updated text\n';
    const oldSig = DiskSync.sum(oldText);
    const newSig = DiskSync.sum(newText);

    const h = createHarness({
      tabs: [
        { id: 't-same', path: 'C:\\a.md', title: 'a.md', content: oldText, diskSig: oldSig, isDirty: false, diskConflict: false },
        { id: 't-reload', path: 'C:\\b.md', title: 'b.md', content: oldText, diskSig: oldSig, isDirty: false, diskConflict: false },
        { id: 't-dirty', path: 'C:\\c.md', title: 'c.md', content: 'unsaved edit', diskSig: oldSig, isDirty: true, diskConflict: false },
        { id: 't-hydrate', path: 'C:\\d.md', title: 'd.md', content: '', diskSig: oldSig, isDirty: false, needsDiskHydration: true, cursorPos: 2 }
      ]
    });

    assert.strictEqual(h.reconcileWithDisk(h.tabs[0], { content: oldText, sig: oldSig }), '');
    assert.strictEqual(h.reconcileWithDisk(h.tabs[1], { content: newText, sig: newSig }), 'refreshed');
    assert.strictEqual(h.tabs[1].content, newText);
    assert.strictEqual(h.tabs[1].diskSig, newSig);

    assert.strictEqual(h.reconcileWithDisk(h.tabs[2], { content: newText, sig: newSig }), 'conflict');
    assert.strictEqual(h.tabs[2].diskConflict, true);
    assert.deepStrictEqual(h.conflicts, ['t-dirty']);

    // Returning disk content to original signature clears conflict without hashing
    assert.strictEqual(h.reconcileWithDisk(h.tabs[2], { content: oldText, sig: oldSig }), '');
    assert.strictEqual(h.tabs[2].diskConflict, false);

    // Hydration path uses res.sig directly
    assert.strictEqual(h.reconcileWithDisk(h.tabs[3], { content: newText, sig: newSig }), 'refreshed');
    assert.strictEqual(h.tabs[3].needsDiskHydration, false);
    assert.strictEqual(h.tabs[3].diskSig, newSig);

    assert.strictEqual(h.getSumCalls(), 0, 'DiskSync.sum should never be called when res.sig is provided');
  });

  await test('reconcileWithDisk falls back to DiskSync.sum(res.content) when res.sig is missing or empty', async () => {
    const oldText = 'old\n';
    const newText = 'new\n';
    const oldSig = DiskSync.sum(oldText);
    const newSig = DiskSync.sum(newText);

    const h = createHarness({
      tabs: [
        { id: 't-1', path: 'C:\\a.md', title: 'a.md', content: oldText, diskSig: oldSig, isDirty: false },
        { id: 't-2', path: 'C:\\b.md', title: 'b.md', content: oldText, diskSig: oldSig, isDirty: false }
      ]
    });

    assert.strictEqual(h.reconcileWithDisk(h.tabs[0], { content: newText }), 'refreshed');
    assert.strictEqual(h.tabs[0].diskSig, newSig);
    assert.strictEqual(h.getSumCalls(), 1, 'should hash once on missing res.sig');

    h.resetSumCalls();
    assert.strictEqual(h.reconcileWithDisk(h.tabs[1], { content: newText, sig: '' }), 'refreshed');
    assert.strictEqual(h.tabs[1].diskSig, newSig);
    assert.strictEqual(h.getSumCalls(), 1, 'should hash once on empty res.sig');
  });

  await test('verifyRestoredTabsAgainstDisk enforces max concurrency of 4, caps at 30 tabs, isolates errors, and skips closed tabs', async () => {
    const baseText = 'same\n';
    const changedText = 'changed\n';
    const baseSig = DiskSync.sum(baseText);
    const changedSig = DiskSync.sum(changedText);

    // Create 35 file-backed tabs + 2 scratch tabs (no path)
    const tabs = [
      { id: 'scratch-1', path: '', title: 'Untitled 1', content: 'x', isDirty: false },
      ...Array.from({ length: 35 }, (_, i) => ({
        id: `tab-${i + 1}`,
        path: `C:\\notes\\n${i + 1}.md`,
        title: `n${i + 1}.md`,
        content: baseText,
        diskSig: baseSig,
        isDirty: false
      })),
      { id: 'scratch-2', path: '', title: 'Untitled 2', content: 'y', isDirty: false }
    ];

    let inFlight = 0;
    let maxConcurrency = 0;
    const readPaths = [];

    const h = createHarness({
      tabs,
      readFileByPath(p) {
        readPaths.push(p);
        inFlight++;
        if (inFlight > maxConcurrency) maxConcurrency = inFlight;

        return new Promise((resolve, reject) => {
          setTimeout(() => {
            inFlight--;
            // Close tab-3 while its read is in flight
            if (p === 'C:\\notes\\n3.md') {
              const idx = h.tabs.findIndex((tb) => tb.id === 'tab-3');
              if (idx !== -1) h.tabs.splice(idx, 1);
              resolve({ path: p, content: changedText, sig: changedSig });
              return;
            }
            // Reject tab-5 to verify error isolation
            if (p === 'C:\\notes\\n5.md') {
              reject(new Error('ENOENT'));
              return;
            }
            // Modify tab-2 and tab-10 on disk
            if (p === 'C:\\notes\\n2.md' || p === 'C:\\notes\\n10.md') {
              resolve({ path: p, content: changedText, sig: changedSig });
              return;
            }
            resolve({ path: p, content: baseText, sig: baseSig });
          }, 5);
        });
      }
    });

    await h.verifyRestoredTabsAgainstDisk();

    assert.strictEqual(readPaths.length, 30, 'should read at most 30 file-backed tabs');
    assert.strictEqual(maxConcurrency, 4, 'concurrency must reach and never exceed 4');
    assert.strictEqual(h.getSumCalls(), 0, '0 DiskSync.sum calls when backend returns res.sig');

    // tab-2 and tab-10 refreshed; tab-3 was closed while in flight so skipped; tab-5 errored and stayed unchanged
    assert.strictEqual(h.tabs.find((tb) => tb.id === 'tab-2').content, changedText);
    assert.strictEqual(h.tabs.find((tb) => tb.id === 'tab-10').content, changedText);
    assert.strictEqual(h.tabs.find((tb) => tb.id === 'tab-3'), undefined);
    assert.strictEqual(h.tabs.find((tb) => tb.id === 'tab-5').content, baseText);

    assert.strictEqual(h.getRenderTabsCalls(), 1, 'renderTabs called once when tabs refreshed');
    assert.strictEqual(h.messages.length, 1);
    assert.strictEqual(h.messages[0].text, 'diskChangedWhileClosedMany:{"count":2}');
  });

  await test('verifyRestoredTabsAgainstDisk shows diskChangedWhileClosed for 1 refreshed tab and nothing for 0', async () => {
    const baseText = 'a\n';
    const nextText = 'b\n';
    const h1 = createHarness({
      tabs: [
        { id: 't1', path: 'C:\\one.md', title: 'one.md', content: baseText, diskSig: DiskSync.sum(baseText), isDirty: false }
      ],
      readFileByPath: async (p) => ({ path: p, content: nextText, sig: DiskSync.sum(nextText) })
    });
    await h1.verifyRestoredTabsAgainstDisk();
    assert.strictEqual(h1.messages.length, 1);
    assert.strictEqual(h1.messages[0].text, 'diskChangedWhileClosed:{"title":"one.md"}');
    assert.strictEqual(h1.getRenderTabsCalls(), 1);

    const h0 = createHarness({
      tabs: [
        { id: 't1', path: 'C:\\one.md', title: 'one.md', content: baseText, diskSig: DiskSync.sum(baseText), isDirty: false }
      ],
      readFileByPath: async (p) => ({ path: p, content: baseText, sig: DiskSync.sum(baseText) })
    });
    await h0.verifyRestoredTabsAgainstDisk();
    assert.strictEqual(h0.messages.length, 0);
    assert.strictEqual(h0.getRenderTabsCalls(), 0);
  });

  await test('single-flight guard prevents overlapping runs and coalesces multiple triggers into one trailing pass', async () => {
    const baseText = 'same\n';
    const baseSig = DiskSync.sum(baseText);
    const pendingReads = [];
    let activeReads = 0;
    let maxActiveReads = 0;
    let totalReads = 0;

    const h = createHarness({
      tabs: [
        { id: 't1', path: 'C:\\one.md', title: 'one.md', content: baseText, diskSig: baseSig, isDirty: false }
      ],
      readFileByPath(p) {
        totalReads++;
        activeReads++;
        if (activeReads > maxActiveReads) maxActiveReads = activeReads;
        const d = deferred();
        pendingReads.push({ path: p, deferred: d });
        return d.promise.finally(() => { activeReads--; });
      }
    });

    const firstPass = h.verifyRestoredTabsAgainstDisk();
    assert.strictEqual(totalReads, 1);

    // Trigger 3 overlapping calls while first pass is still in flight
    await h.verifyRestoredTabsAgainstDisk();
    await h.verifyRestoredTabsAgainstDisk();
    await h.verifyRestoredTabsAgainstDisk();

    // Still only 1 read in flight (no second loop started)
    assert.strictEqual(totalReads, 1);
    assert.strictEqual(maxActiveReads, 1);

    // Resolve first pass -> exactly one trailing pass should start
    pendingReads.shift().deferred.resolve({ path: 'C:\\one.md', content: baseText, sig: baseSig });
    // Yield microtasks so trailing pass starts its read
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(totalReads, 2, 'coalesced into exactly one trailing pass');
    assert.strictEqual(maxActiveReads, 1, 'never overlapped passes');

    pendingReads.shift().deferred.resolve({ path: 'C:\\one.md', content: baseText, sig: baseSig });
    await firstPass;

    assert.strictEqual(totalReads, 2, 'no extra third pass');
  });

  await test('window.__onWindowRestored clears prior timers and never overlaps verification passes', async () => {
    const baseText = 'same\n';
    const baseSig = DiskSync.sum(baseText);
    const pendingReads = [];
    let totalReads = 0;

    const h = createHarness({
      fakeTimers: true,
      tabs: [
        { id: 't1', path: 'C:\\one.md', title: 'one.md', content: baseText, diskSig: baseSig, isDirty: false }
      ],
      readFileByPath(p) {
        totalReads++;
        const d = deferred();
        pendingReads.push(d);
        return d.promise;
      }
    });

    // Rapid focus toggles before 500ms elapses
    h.window.__onWindowRestored();
    h.window.__onWindowRestored();
    h.window.__onWindowRestored();

    assert.strictEqual(h.getRefocusCalls(), 3);
    assert.strictEqual(h.timers.length, 3);
    assert.strictEqual(h.timers[0].cleared, true, 'first timer cleared');
    assert.strictEqual(h.timers[1].cleared, true, 'second timer cleared');
    assert.strictEqual(h.timers[2].cleared, false, 'latest timer active');
    assert.strictEqual(h.timers[2].ms, 500);

    // Fire the single remaining timer -> starts pass 1
    const runPromise = h.flushFakeTimers();
    assert.strictEqual(totalReads, 1);

    // While pass 1 is in flight, another window restore arrives and its timer fires
    h.window.__onWindowRestored();
    h.window.__onWindowRestored();
    assert.strictEqual(h.timers[3].cleared, true);
    assert.strictEqual(h.timers[4].cleared, false);
    await h.flushFakeTimers();

    // Still only 1 read in flight because single-flight guard deferred rerun
    assert.strictEqual(totalReads, 1);

    // Finish pass 1 -> trailing pass 2 runs once
    pendingReads.shift().resolve({ path: 'C:\\one.md', content: baseText, sig: baseSig });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(totalReads, 2);

    pendingReads.shift().resolve({ path: 'C:\\one.md', content: baseText, sig: baseSig });
    await runPromise;
    assert.strictEqual(totalReads, 2);
  });

  console.log(`\ndisk_verify_test.js: ${passed} passed`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
