// Unit tests for disk_sync.js: the fingerprint (shared vectors with pkg/textsig), the file's line ending, and the plan for a file seen
// changed on disk. The behaviour in the real page (save refused, flagged tab, CRLF kept) is tests/smoke/66_file_changed_on_disk.mjs.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const DS = require('./disk_sync.js');

// The same vectors as pkg/textsig/textsig_test.go: the page and the Go side must agree on one text, or every save would be refused.
const VECTORS = [
  ['', '0-bdcb81aee8d83'],
  ['a', '1-1c2ba782c97901'],
  ['hello\nworld', 'b-6bfbd9b9e5295'],
  ['hello\r\nworld', 'b-6bfbd9b9e5295'],
  ['hello\rworld', 'b-6bfbd9b9e5295'],
  ['日本語のメモ\n二行目', 'a-16fd479b32b673'],
  ['emoji 😀 x', 'a-a2882ef1032fe'],
  ['mix \u{1F600}\r\n日本', '9-3b4fa21a35574'],
  ['# 2026-10-02\n\n- a\n- b\n', '16-11b4cc9cb86841'],
  ['x'.repeat(5000), '1388-c7e5049271672']
];

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('PASS: ' + name);
}

check('the fingerprint is the one Go computes (shared vectors)', () => {
  for (const [text, want] of VECTORS) assert.strictEqual(DS.sum(text), want, JSON.stringify(text.slice(0, 20)));
});

check('a one-character change changes the fingerprint; line endings do not', () => {
  const base = DS.sum('one line\nsecond');
  assert.notStrictEqual(base, DS.sum('one line\nsecond.'));
  assert.notStrictEqual(base, DS.sum('one line\nSecond'));
  assert.notStrictEqual(base, DS.sum('one line\n second'));
  assert.strictEqual(DS.sum('a\nb'), DS.sum('a\r\nb'));
});

check('detectEol: CRLF when most breaks are CRLF, otherwise LF', () => {
  assert.strictEqual(DS.detectEol('a\r\nb\r\nc'), 'crlf');
  assert.strictEqual(DS.detectEol('a\nb\nc'), 'lf');
  assert.strictEqual(DS.detectEol('no break'), 'lf');
  assert.strictEqual(DS.detectEol(''), 'lf');
  assert.strictEqual(DS.detectEol('a\r\nb\nc\nd'), 'lf', 'mostly LF');
  assert.strictEqual(DS.detectEol('a\r\nb\r\nc\nd'), 'crlf', 'mostly CRLF');
  assert.strictEqual(DS.detectEol(undefined), 'lf');
});

check('applyEol writes the file\'s own line ending and never doubles one', () => {
  assert.strictEqual(DS.applyEol('a\nb\n', 'crlf'), 'a\r\nb\r\n');
  assert.strictEqual(DS.applyEol('a\r\nb\r\n', 'crlf'), 'a\r\nb\r\n');
  assert.strictEqual(DS.applyEol('a\nb\n', 'lf'), 'a\nb\n');
  assert.strictEqual(DS.applyEol('a\nb\n', undefined), 'a\nb\n');
  assert.strictEqual(DS.applyEol('no break', 'crlf'), 'no break');
  assert.strictEqual(DS.applyEol('', 'crlf'), '');
});

check('planExternalChange: ignore the app\'s own save, reload a clean note, flag a note with unsaved text', () => {
  const same = DS.sum('text');
  const other = DS.sum('text changed elsewhere');
  assert.strictEqual(DS.planExternalChange({ tabSig: same, diskSig: same, hasUnsavedText: true }), 'ignore');
  assert.strictEqual(DS.planExternalChange({ tabSig: same, diskSig: same, hasUnsavedText: false }), 'ignore');
  assert.strictEqual(DS.planExternalChange({ tabSig: same, diskSig: other, hasUnsavedText: false }), 'reload');
  assert.strictEqual(DS.planExternalChange({ tabSig: same, diskSig: other, hasUnsavedText: true }), 'conflict');
  // a tab that never learned the file: a clean one shows the file, one with unsaved text has nothing to compare (the old behaviour)
  assert.strictEqual(DS.planExternalChange({ tabSig: '', diskSig: other, hasUnsavedText: false }), 'reload');
  assert.strictEqual(DS.planExternalChange({ tabSig: '', diskSig: other, hasUnsavedText: true }), 'ignore');
  assert.strictEqual(DS.planExternalChange({ tabSig: same, diskSig: '', hasUnsavedText: false }), 'ignore', 'no reading, no decision');
  assert.strictEqual(DS.planExternalChange(null), 'ignore');
});

check('classifySaveError: parses bracketed tags and falls back to OS error messages', () => {
  // Stable bracketed tags from rpc_dispatch.rs
  assert.strictEqual(DS.classifySaveError('[encoding_lossy] saveFileChecked write failed: encoding error').kind, 'encoding_lossy');
  assert.strictEqual(DS.classifySaveError('[ENCODING_LOSSY] uppercase tag').kind, 'encoding_lossy');
  assert.strictEqual(DS.classifySaveError('encoding error: content cannot be represented losslessly in Shift_JIS').kind, 'encoding_lossy');
  assert.strictEqual(DS.classifySaveError('[permission_denied] saveFileChecked write failed: access denied').kind, 'permission_denied');
  assert.strictEqual(DS.classifySaveError('[locked] saveFileChecked write failed: sharing violation').kind, 'locked');
  assert.strictEqual(DS.classifySaveError('[not_found] saveFile failed: no such file').kind, 'not_found');
  assert.strictEqual(DS.classifySaveError('[disk_full] saveFile failed: no space left').kind, 'disk_full');
  assert.strictEqual(DS.classifySaveError('[io] saveFile failed: unexpected error').kind, 'io');
  assert.strictEqual(DS.classifySaveError('[LOCKED] uppercase tag').kind, 'locked');

  // Fallback heuristics without bracketed tags (EN & JA)
  assert.strictEqual(DS.classifySaveError('Access is denied. (os error 5)').kind, 'permission_denied');
  assert.strictEqual(DS.classifySaveError('The file is read-only').kind, 'permission_denied');
  assert.strictEqual(DS.classifySaveError('アクセスが拒否されました').kind, 'permission_denied');
  assert.strictEqual(DS.classifySaveError('The process cannot access the file because it is being used by another process.').kind, 'locked');
  assert.strictEqual(DS.classifySaveError('別のプロセスが使用中です').kind, 'locked');
  assert.strictEqual(DS.classifySaveError('The system cannot find the path specified.').kind, 'not_found');
  assert.strictEqual(DS.classifySaveError('指定されたパスが見つかりません').kind, 'not_found');
  assert.strictEqual(DS.classifySaveError('There is not enough space on the disk.').kind, 'disk_full');
  assert.strictEqual(DS.classifySaveError('disk full').kind, 'disk_full');
  assert.strictEqual(DS.classifySaveError('ディスクの空き容量が不足しています').kind, 'disk_full');
  assert.strictEqual(DS.classifySaveError('unknown write error').kind, 'io');
  assert.strictEqual(DS.classifySaveError('').kind, 'io');
  assert.strictEqual(DS.classifySaveError(null).kind, 'io');
});

check('a 3.7 MB note is fingerprinted in well under half a second', () => {
  const big = ('line of a note, with some text in it\n').repeat(100000); // ~3.7 MB
  const t0 = Date.now();
  DS.sum(big);
  const ms = Date.now() - t0;
  assert.ok(ms < 400, `fingerprinting 3.7 MB took ${ms} ms`);
  console.log(`      (3.7 MB: ${ms} ms)`);
});

check('planExternalChange: clear when disk matches tabSig on a previously conflicted tab', () => {
  const same = DS.sum('text');
  const other = DS.sum('text changed elsewhere');
  assert.strictEqual(DS.planExternalChange({ tabSig: same, diskSig: same, hasUnsavedText: true, diskConflict: true }), 'clear');
  assert.strictEqual(DS.planExternalChange({ tabSig: same, diskSig: same, hasUnsavedText: false, diskConflict: true }), 'clear');
  assert.strictEqual(DS.planExternalChange({ tabSig: same, diskSig: other, hasUnsavedText: true, diskConflict: true }), 'conflict');
  assert.strictEqual(DS.planExternalChange({ tabSig: same, diskSig: other, hasUnsavedText: false, diskConflict: true }), 'reload');
});

check('summarizeDiff: computes line additions, deletions, char delta, and up to 3 preview lines', () => {
  // Identical (including CRLF vs LF)
  assert.deepStrictEqual(DS.summarizeDiff('a\nb', 'a\r\nb'), {
    addedLines: 0,
    removedLines: 0,
    charDelta: 0,
    previewLines: []
  });

  // Replacement + additions
  const local = '# Release\nLine A\nInternal checksum verified. Ready for staging sign-off.';
  const disk = '# Release\nLine A\nInternal checksum verified (SHA-256).\nSigned off by release-bot.\nExtra line 3.\nExtra line 4.';
  const s = DS.summarizeDiff(local, disk);
  assert.strictEqual(s.removedLines, 1);
  assert.strictEqual(s.addedLines, 4);
  assert.strictEqual(s.charDelta, disk.length - local.length);
  assert.strictEqual(s.previewLines.length, 3, 'previewLines must be capped at 3');
  assert.deepStrictEqual(s.previewLines[0], { type: 'remove', text: 'Internal checksum verified. Ready for staging sign-off.' });
  assert.deepStrictEqual(s.previewLines[1], { type: 'add', text: 'Internal checksum verified (SHA-256).' });
  assert.deepStrictEqual(s.previewLines[2], { type: 'add', text: 'Signed off by release-bot.' });

  // Pure deletion
  const del = DS.summarizeDiff('one\ntwo\nthree', 'one');
  assert.strictEqual(del.addedLines, 0);
  assert.strictEqual(del.removedLines, 2);
  assert.strictEqual(del.charDelta, 'one'.length - 'one\ntwo\nthree'.length);
  assert.deepStrictEqual(del.previewLines, [
    { type: 'remove', text: 'two' },
    { type: 'remove', text: 'three' }
  ]);

  // Large diff fallback stays fast and bounded
  const bigA = Array.from({ length: 600 }, (_, i) => `old-${i}`).join('\n');
  const bigB = Array.from({ length: 605 }, (_, i) => `new-${i}`).join('\n');
  const bigDiff = DS.summarizeDiff(bigA, bigB);
  assert.strictEqual(bigDiff.removedLines, 600);
  assert.strictEqual(bigDiff.addedLines, 605);
  assert.strictEqual(bigDiff.previewLines.length, 3);
});

const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
function extractSlice(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notStrictEqual(start, -1, `start marker not found: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notStrictEqual(end, -1, `end marker not found: ${endMarker}`);
  return source.slice(start, end);
}

const windowRestoredSrc = extractSlice(
  appSrc,
  '  let windowRestoreVerifyTimer = null;',
  '  window.__onNewTabRequested = function () {'
);
const reconcileSrc = extractSlice(appSrc, '  function reconcileWithDisk(', '  // slot_agent.js');
const verifySrc = extractSlice(
  appSrc,
  '  let diskVerifyInFlight = false;',
  '  // True when a tab holds text that is not in its file:'
);

function createDiskVerifyHarness(opts) {
  const options = opts || {};
  const tabs = options.tabs || [];
  let sumCalls = 0;
  let renderTabsCalls = 0;
  const flaggedTabs = [];
  const messages = [];
  const adopted = [];
  const timers = new Map();
  let nextTimerId = 1;
  let clearTimeoutCalls = 0;

  const instrumentedDS = Object.assign({}, DS, {
    sum(text) {
      sumCalls++;
      return DS.sum(text);
    }
  });

  const winObj = {
    DiskSync: instrumentedDS,
    backend: options.backend || {},
    refocusActiveEditor() {}
  };

  const ctx = {
    tabs,
    activeTabId: tabs[0] ? tabs[0].id : null,
    secondaryTabId: null,
    isSplitMode: false,
    isPreviewMode: false,
    editorEl: { value: tabs[0] ? tabs[0].content : '', selectionStart: 0, selectionEnd: 0 },
    tabUndoHistory: null,
    cachedLineCount: 0,
    window: winObj,
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      clearTimeoutCalls++;
      timers.delete(id);
    },
    getTab(id) { return tabs.find((t) => t.id === id) || null; },
    tabHasUnsavedText(tab) { return !!tab.isDirty; },
    rememberDiskText(tab, text) {
      tab.diskSig = DS.sum(text);
      tab.diskConflict = false;
    },
    adoptDiskText(tab, text) {
      if (tab.content === text) return 'unchanged';
      tab.content = text;
      tab.diskSig = DS.sum(text);
      tab.diskConflict = false;
      adopted.push({ id: tab.id, text });
      return 'refreshed';
    },
    flagDiskConflict(tab) {
      if (tab.diskConflict) return;
      tab.diskConflict = true;
      renderTabsCalls++;
      flaggedTabs.push(tab.id);
    },
    renderTabs() { renderTabsCalls++; },
    updateLineNumbers() {},
    updateStatusBar() {},
    renderPreview() {},
    updateSecondaryPane() {},
    showMessage(msg) { messages.push(msg); },
    t(key, params) { return `${key}:${JSON.stringify(params || {})}`; }
  };

  vm.runInNewContext(
    `${windowRestoredSrc}\n${reconcileSrc}\n${verifySrc}\nthis.__api = { reconcileWithDisk, verifyRestoredTabsAgainstDisk, onWindowRestored: window.__onWindowRestored };`,
    ctx
  );

  return {
    api: ctx.__api,
    timers,
    flaggedTabs,
    messages,
    adopted,
    getSumCalls: () => sumCalls,
    getRenderTabsCalls: () => renderTabsCalls,
    getClearTimeoutCalls: () => clearTimeoutCalls,
    fireAllTimers() {
      const list = Array.from(timers.entries());
      timers.clear();
      const out = [];
      for (const [, entry] of list) out.push(entry.fn());
      return out;
    }
  };
}

async function checkAsync(name, fn) {
  await fn();
  passed++;
  console.log('PASS: ' + name);
}

(async () => {
  await checkAsync('reconcileWithDisk prefers res.sig (0 DiskSync.sum calls) and falls back when absent', async () => {
    const baseText = 'original note body';
    const baseSig = DS.sum(baseText);
    const otherSig = DS.sum('externally modified');

    // 1. Unchanged with res.sig -> 'ignore', 0 DiskSync.sum calls
    const tab1 = { id: 't1', path: 'C:\\a.md', content: baseText, diskSig: baseSig, isDirty: false, diskConflict: false };
    const h1 = createDiskVerifyHarness({ tabs: [tab1] });
    assert.strictEqual(h1.api.reconcileWithDisk(tab1, { content: baseText, sig: baseSig }), '');
    assert.strictEqual(h1.getSumCalls(), 0, 'must not call DiskSync.sum when res.sig is provided');

    // 2. Conflicted with res.sig -> 'conflict', 0 DiskSync.sum calls
    const tab2 = { id: 't2', path: 'C:\\b.md', content: baseText, diskSig: baseSig, isDirty: true, diskConflict: false };
    const h2 = createDiskVerifyHarness({ tabs: [tab2] });
    assert.strictEqual(h2.api.reconcileWithDisk(tab2, { content: 'externally modified', sig: otherSig }), 'conflict');
    assert.strictEqual(h2.getSumCalls(), 0, 'must not call DiskSync.sum on conflict when res.sig is provided');
    assert.deepStrictEqual(h2.flaggedTabs, ['t2']);

    // 3. Reverted conflict with res.sig -> 'clear', 0 DiskSync.sum calls
    const tab3 = { id: 't3', path: 'C:\\c.md', content: baseText, diskSig: baseSig, isDirty: true, diskConflict: true };
    const h3 = createDiskVerifyHarness({ tabs: [tab3] });
    assert.strictEqual(h3.api.reconcileWithDisk(tab3, { content: baseText, sig: baseSig }), '');
    assert.strictEqual(tab3.diskConflict, false);
    assert.strictEqual(h3.getSumCalls(), 0);
    assert.strictEqual(h3.getRenderTabsCalls(), 1);

    // 4. Absent res.sig falls back to DiskSync.sum(res.content)
    const tab4 = { id: 't4', path: 'C:\\d.md', content: baseText, diskSig: baseSig, isDirty: false, diskConflict: false };
    const h4 = createDiskVerifyHarness({ tabs: [tab4] });
    assert.strictEqual(h4.api.reconcileWithDisk(tab4, { content: 'new text' }), 'refreshed');
    assert.strictEqual(h4.getSumCalls(), 1, 'must fall back to DiskSync.sum when res.sig is missing');
  });

  await checkAsync('verifyRestoredTabsAgainstDisk batches checkFilesDiskSig and fetches only reload tabs', async () => {
    const unchangedText = 'same content';
    const unchangedSig = DS.sum(unchangedText);
    const updatedText = 'updated content on disk';
    const updatedSig = DS.sum(updatedText);
    const conflictSig = DS.sum('external conflict write');

    const tabs = [
      { id: 'scratch', title: 'scratch.md', path: '', content: 'unsaved', isDirty: true },
      { id: 't-same', title: 'same.md', path: 'C:\\same.md', content: unchangedText, diskSig: unchangedSig, isDirty: false, diskConflict: false },
      { id: 't-clear', title: 'clear.md', path: 'C:\\clear.md', content: unchangedText, diskSig: unchangedSig, isDirty: true, diskConflict: true },
      { id: 't-reload', title: 'reload.md', path: 'C:\\reload.md', content: unchangedText, diskSig: unchangedSig, isDirty: false, diskConflict: false },
      { id: 't-conflict', title: 'conflict.md', path: 'C:\\conflict.md', content: unchangedText, diskSig: unchangedSig, isDirty: true, diskConflict: false },
      { id: 't-missing', title: 'missing.md', path: 'C:\\missing.md', content: unchangedText, diskSig: unchangedSig, isDirty: false, diskConflict: false }
    ];

    const batchCalls = [];
    const readCalls = [];
    const h = createDiskVerifyHarness({
      tabs,
      backend: {
        async checkFilesDiskSig(paths) {
          batchCalls.push(paths);
          return [
            { path: 'C:\\same.md', sig: unchangedSig, ok: true },
            { path: 'C:\\clear.md', sig: unchangedSig, ok: true },
            { path: 'C:\\reload.md', sig: updatedSig, ok: true },
            { path: 'C:\\conflict.md', sig: conflictSig, ok: true },
            { path: 'C:\\missing.md', sig: '', ok: false, error: 'not found' }
          ];
        },
        async readFileByPath(p) {
          readCalls.push(p);
          return { path: p, content: updatedText, sig: updatedSig };
        }
      }
    });

    await h.api.verifyRestoredTabsAgainstDisk();
    assert.strictEqual(batchCalls.length, 1, 'must send exactly 1 batch RPC');
    assert.deepStrictEqual(batchCalls[0], ['C:\\same.md', 'C:\\clear.md', 'C:\\reload.md', 'C:\\conflict.md', 'C:\\missing.md']);
    assert.deepStrictEqual(readCalls, ['C:\\reload.md'], 'must call readFileByPath ONLY for reload tabs');
    assert.strictEqual(h.getSumCalls(), 0, '0 DiskSync.sum calls when res.sig is returned');
    assert.strictEqual(tabs[2].diskConflict, false, 'clear plan must clear diskConflict');
    assert.strictEqual(tabs[3].content, updatedText, 'reload plan must adopt disk text');
    assert.deepStrictEqual(h.flaggedTabs, ['t-conflict'], 'conflict plan must flag unsaved tab');
    assert.strictEqual(tabs[5].diskMissing, true, 'missing file must be marked diskMissing');
    assert.strictEqual(h.messages.length, 2);
    assert.ok(h.messages[0].startsWith('diskChangedWhileClosed:'));
    assert.ok(h.messages[1].startsWith('diskMissingWhileClosed:'));
  });

  await checkAsync('verifyRestoredTabsAgainstDisk falls back to readFileByPath when checkFilesDiskSig is absent', async () => {
    const oldText = 'v1';
    const newText = 'v2';
    const tabs = [
      { id: 't1', title: 'one.md', path: 'C:\\one.md', content: oldText, diskSig: DS.sum(oldText), isDirty: false, diskConflict: false }
    ];
    const readCalls = [];
    const h = createDiskVerifyHarness({
      tabs,
      backend: {
        async readFileByPath(p) {
          readCalls.push(p);
          return { path: p, content: newText, sig: DS.sum(newText) };
        }
      }
    });
    await h.api.verifyRestoredTabsAgainstDisk();
    assert.deepStrictEqual(readCalls, ['C:\\one.md']);
    assert.strictEqual(tabs[0].content, newText);
  });

  await checkAsync('__onWindowRestored coalesces rapid timers and verifyRestoredTabsAgainstDisk prevents overlapping runs', async () => {
    const body = 'stable text';
    const sig = DS.sum(body);
    const tabs = [
      { id: 't1', title: 'a.md', path: 'C:\\a.md', content: body, diskSig: sig, isDirty: false, diskConflict: false }
    ];

    let active = 0;
    let maxActive = 0;
    let totalBatchCalls = 0;
    const resolvers = [];

    const h = createDiskVerifyHarness({
      tabs,
      backend: {
        checkFilesDiskSig(paths) {
          totalBatchCalls++;
          active++;
          if (active > maxActive) maxActive = active;
          return new Promise((resolve) => {
            resolvers.push(() => {
              active--;
              resolve(paths.map((p) => ({ path: p, sig, ok: true })));
            });
          });
        }
      }
    });

    // Rapid window activations coalesce to a single pending timer
    h.api.onWindowRestored();
    h.api.onWindowRestored();
    h.api.onWindowRestored();
    assert.strictEqual(h.timers.size, 1, 'rapid __onWindowRestored calls must coalesce to 1 timer');
    assert.strictEqual(h.getClearTimeoutCalls(), 2, 'previous pending timers must be cleared');

    // Fire the coalesced timer -> starts run #1
    const run1Promises = h.fireAllTimers();
    assert.strictEqual(totalBatchCalls, 1);
    assert.strictEqual(maxActive, 1);

    // While run #1 is in-flight, multiple triggers arrive (both via timer and direct call)
    h.api.onWindowRestored();
    h.fireAllTimers();
    await h.api.verifyRestoredTabsAgainstDisk();
    await h.api.verifyRestoredTabsAgainstDisk();
    assert.strictEqual(totalBatchCalls, 1, 'must not start overlapping check while run #1 is in flight');
    assert.strictEqual(maxActive, 1);

    // Finish run #1 -> triggers exactly ONE trailing rerun (run #2)
    resolvers.shift()();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(totalBatchCalls, 2, 'coalesced in-flight triggers must produce exactly 1 trailing rerun');
    assert.strictEqual(maxActive, 1, 'executions must never overlap');

    // Finish run #2 -> no further reruns
    resolvers.shift()();
    await Promise.all(run1Promises);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(totalBatchCalls, 2, 'no extra reruns after trailing check completes');
    assert.strictEqual(maxActive, 1);
  });

  await checkAsync('adoptDiskText and refreshTabFromDisk record atomic undo entries so Ctrl+Z restores prior text', async () => {
    const TabUndoHistory = require('./tab_undo_history.js');
    const adoptSrc = extractSlice(appSrc, '  function adoptDiskText(', '  // The tab now knows what its file holds:');
    const refreshSrc = extractSlice(appSrc, '  async function refreshTabFromDisk(', '  // --- Feature 2: Webview Scrap Appended Listener ---');
    const history = TabUndoHistory.createManager();
    const tab1 = { id: 't1', path: 'C:\\a.md', content: 'local draft before reload', diskSig: DS.sum('base'), isDirty: false };
    const tab2 = { id: 't2', path: 'C:\\b.md', content: 'scrap before append', diskSig: DS.sum('scrap before append'), isDirty: false };
    const tabs = [tab1, tab2];
    const editorEl = { value: tab1.content, selectionStart: 5, selectionEnd: 5 };
    const ctx = {
      tabs,
      activeTabId: 't1',
      secondaryTabId: null,
      isSplitMode: false,
      isPreviewMode: false,
      editorEl,
      tabUndoHistory: history,
      cachedLineCount: 0,
      window: {
        DiskSync: DS,
        backend: {
          async readFileByPath() {
            return { content: 'scrap before append\n+ appended line' };
          }
        }
      },
      lfText: (s) => DS.lf(s),
      getTab: (id) => tabs.find((x) => x.id === id) || null,
      getTabText: (id) => { const x = tabs.find((t) => t.id === id); return x ? x.content : ''; },
      tabHasUnsavedText: (tb) => !!tb.isDirty,
      rememberDiskText(tb, text) { tb.diskSig = DS.sum(text); tb.diskConflict = false; },
      updateLineNumbers() {},
      renderPreview() {},
      updateSecondaryPane() {},
      saveSessionDebounced() {},
      console
    };
    vm.runInNewContext(`${adoptSrc}\n${refreshSrc}\nthis.__api = { adoptDiskText, refreshTabFromDisk };`, ctx);

    // adoptDiskText records atomic undo entry
    assert.strictEqual(ctx.__api.adoptDiskText(tab1, 'disk version after pull', 'disk version after pull'), 'refreshed');
    assert.strictEqual(tab1.content, 'disk version after pull');
    const undone1 = history.undo('t1', tab1.content);
    assert.ok(undone1, 'undo after adoptDiskText must return previous state');
    assert.strictEqual(undone1.text, 'local draft before reload');

    // refreshTabFromDisk records atomic undo entry
    assert.strictEqual(await ctx.__api.refreshTabFromDisk(tab2, tab2.path), 'refreshed');
    assert.strictEqual(tab2.content, 'scrap before append\n+ appended line');
    const undone2 = history.undo('t2', tab2.content);
    assert.ok(undone2, 'undo after refreshTabFromDisk must return previous state');
    assert.strictEqual(undone2.text, 'scrap before append');
  });

  console.log(`\ndisk_sync_test.js: ${passed} passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
