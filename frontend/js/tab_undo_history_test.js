// Unit tests for frontend/js/tab_undo_history.js
const assert = require('node:assert/strict');
const TabUndoHistory = require('./tab_undo_history.js');

// 1. changedSpan handles normal edits and surrogate pairs (emojis) safely
{
  const s1 = TabUndoHistory.changedSpan('hello world', 'hello syki world');
  assert.deepEqual(s1, { from: 6, oldEnd: 6, newEnd: 11 });

  // Emoji surrogate pair change: 😀 (\uD83D\uDE00) -> 😁 (\uD83D\uDE01)
  const a = 'a\uD83D\uDE00b';
  const b = 'a\uD83D\uDE01b';
  const s2 = TabUndoHistory.changedSpan(a, b);
  assert.equal(a.substring(s2.from, s2.oldEnd), '\uD83D\uDE00');
  assert.equal(b.substring(s2.from, s2.newEnd), '\uD83D\uDE01');
}

// 2. Independent per-tab undo/redo stacks across tab switches
{
  let clock = 1000;
  const mgr = TabUndoHistory.createManager({ now: () => clock });
  mgr.syncBaseline('tabA', '');
  mgr.syncBaseline('tabB', 'initB');

  // Edit Tab A
  mgr.record('tabA', 'A', { selBefore: { start: 0, end: 0 }, selAfter: { start: 1, end: 1 }, scrollTop: 10 });
  clock += 50;
  mgr.record('tabA', 'AB', { selBefore: { start: 1, end: 1 }, selAfter: { start: 2, end: 2 }, scrollTop: 10 });

  // Switch away from Tab A -> flush batch
  mgr.flush('tabA');

  // Edit Tab B
  mgr.record('tabB', 'initB!', { selBefore: { start: 5, end: 5 }, selAfter: { start: 6, end: 6 }, scrollTop: 25 });
  mgr.flush('tabB');

  // Switch back to Tab A: undo should revert 'AB' -> ''
  assert.equal(mgr.canUndo('tabA'), true);
  const uA = mgr.undo('tabA', 'AB');
  assert.equal(uA.text, '');
  assert.equal(uA.selStart, 0);
  assert.equal(uA.selEnd, 0);
  assert.equal(uA.scrollTop, 10);
  assert.equal(mgr.canRedo('tabA'), true);

  // Tab B's history is completely unaffected
  assert.equal(mgr.canUndo('tabB'), true);
  assert.equal(mgr.canRedo('tabB'), false);
  const uB = mgr.undo('tabB', 'initB!');
  assert.equal(uB.text, 'initB');
  assert.equal(uB.selStart, 5);
  assert.equal(uB.scrollTop, 25);

  // Redo on Tab A
  const rA = mgr.redo('tabA', '');
  assert.equal(rA.text, 'AB');
  assert.equal(rA.selStart, 2);
  assert.equal(rA.selEnd, 2);
}

// 3. Coalescing rules: time window, whitespace boundaries, newlines, atomic edits, flush
{
  let clock = 1000;
  const mgr = TabUndoHistory.createManager({ coalesceMs: 600, now: () => clock });
  mgr.syncBaseline('t1', '');

  // Type "foo" within 600ms -> 1 coalesced step
  mgr.record('t1', 'f', { selBefore: { start: 0, end: 0 }, selAfter: { start: 1, end: 1 } });
  clock += 100;
  mgr.record('t1', 'fo', { selBefore: { start: 1, end: 1 }, selAfter: { start: 2, end: 2 } });
  clock += 100;
  mgr.record('t1', 'foo', { selBefore: { start: 2, end: 2 }, selAfter: { start: 3, end: 3 } });
  assert.equal(mgr.getStats('t1').undoCount, 1);

  // Space breaks coalescing
  clock += 50;
  mgr.record('t1', 'foo ', { selBefore: { start: 3, end: 3 }, selAfter: { start: 4, end: 4 } });
  assert.equal(mgr.getStats('t1').undoCount, 2);

  // Next word "bar" starts a new coalesced step
  clock += 50;
  mgr.record('t1', 'foo b', { selBefore: { start: 4, end: 4 }, selAfter: { start: 5, end: 5 } });
  clock += 50;
  mgr.record('t1', 'foo ba', { selBefore: { start: 5, end: 5 }, selAfter: { start: 6, end: 6 } });
  clock += 50;
  mgr.record('t1', 'foo bar', { selBefore: { start: 6, end: 6 }, selAfter: { start: 7, end: 7 } });
  assert.equal(mgr.getStats('t1').undoCount, 3);

  // Exceeding time window (> 600ms) breaks coalescing
  clock += 700;
  mgr.record('t1', 'foo bar!', { selBefore: { start: 7, end: 7 }, selAfter: { start: 8, end: 8 } });
  assert.equal(mgr.getStats('t1').undoCount, 4);

  // Atomic edit (e.g. paste / programmatic replace) never coalesces and closes batch
  clock += 10;
  mgr.record('t1', 'foo bar!PASTE', { atomic: true, selBefore: { start: 8, end: 8 }, selAfter: { start: 13, end: 13 } });
  assert.equal(mgr.getStats('t1').undoCount, 5);
  clock += 10;
  mgr.record('t1', 'foo bar!PASTEx', { selBefore: { start: 13, end: 13 }, selAfter: { start: 14, end: 14 } });
  assert.equal(mgr.getStats('t1').undoCount, 6);

  // Step-by-step undo
  let cur = 'foo bar!PASTEx';
  cur = mgr.undo('t1', cur).text; assert.equal(cur, 'foo bar!PASTE');
  cur = mgr.undo('t1', cur).text; assert.equal(cur, 'foo bar!');
  cur = mgr.undo('t1', cur).text; assert.equal(cur, 'foo bar');
  cur = mgr.undo('t1', cur).text; assert.equal(cur, 'foo ');
  cur = mgr.undo('t1', cur).text; assert.equal(cur, 'foo');
  cur = mgr.undo('t1', cur).text; assert.equal(cur, '');
  assert.equal(mgr.undo('t1', cur), null);
}

// 4. Consecutive Backspace and forward Delete coalescing
{
  let clock = 5000;
  const mgr = TabUndoHistory.createManager({ coalesceMs: 600, now: () => clock });
  mgr.syncBaseline('t2', 'abcdef');

  // Backspace 'f', 'e', 'd'
  mgr.record('t2', 'abcde', { selBefore: { start: 6, end: 6 }, selAfter: { start: 5, end: 5 } });
  clock += 80;
  mgr.record('t2', 'abcd', { selBefore: { start: 5, end: 5 }, selAfter: { start: 4, end: 4 } });
  clock += 80;
  mgr.record('t2', 'abc', { selBefore: { start: 4, end: 4 }, selAfter: { start: 3, end: 3 } });
  assert.equal(mgr.getStats('t2').undoCount, 1);

  const u = mgr.undo('t2', 'abc');
  assert.equal(u.text, 'abcdef');
  assert.equal(u.selStart, 6);

  const r = mgr.redo('t2', 'abcdef');
  assert.equal(r.text, 'abc');
  assert.equal(r.selStart, 3);

  // Forward delete 'a', 'b' at pos 0
  clock += 80;
  mgr.record('t2', 'bc', { selBefore: { start: 0, end: 0 }, selAfter: { start: 0, end: 0 } });
  clock += 80;
  mgr.record('t2', 'c', { selBefore: { start: 0, end: 0 }, selAfter: { start: 0, end: 0 } });
  assert.equal(mgr.getStats('t2').undoCount, 2);
  assert.equal(mgr.undo('t2', 'c').text, 'abc');
}

// 5. New edit clears redo stack
{
  const mgr = TabUndoHistory.createManager();
  mgr.syncBaseline('t3', 'a');
  mgr.record('t3', 'ab', { atomic: true });
  mgr.record('t3', 'abc', { atomic: true });
  assert.equal(mgr.undo('t3', 'abc').text, 'ab');
  assert.equal(mgr.canRedo('t3'), true);
  mgr.record('t3', 'abZ', { atomic: true });
  assert.equal(mgr.canRedo('t3'), false);
  assert.equal(mgr.redo('t3', 'abZ'), null);
}

// 6. Bounded eviction by maxEntries and maxBytes + deleteTab cleanup
{
  const mgrEntries = TabUndoHistory.createManager({ maxEntries: 5 });
  mgrEntries.syncBaseline('tCap', '');
  let cur = '';
  for (let i = 0; i < 12; i++) {
    const next = cur + String(i);
    mgrEntries.record('tCap', next, { atomic: true });
    cur = next;
  }
  assert.equal(mgrEntries.getStats('tCap').undoCount, 5);

  const mgrBytes = TabUndoHistory.createManager({ maxEntries: 100, maxBytes: 500 });
  mgrBytes.syncBaseline('tMem', '');
  let txt = '';
  for (let i = 0; i < 10; i++) {
    const chunk = 'x'.repeat(60); // 120 bytes + 64 overhead = 184 bytes each
    const next = txt + chunk;
    mgrBytes.record('tMem', next, { atomic: true });
    txt = next;
  }
  const stats = mgrBytes.getStats('tMem');
  assert.ok(stats.totalBytes <= 500, `Expected totalBytes <= 500, got ${stats.totalBytes}`);
  assert.ok(stats.undoCount >= 1 && stats.undoCount <= 3, `Expected bounded undoCount, got ${stats.undoCount}`);

  // deleteTab releases all memory for the tab
  assert.equal(mgrBytes.deleteTab('tMem'), true);
  assert.equal(mgrBytes.getStats('tMem').hasTab, false);
  assert.equal(mgrBytes.getStats('tMem').totalBytes, 0);
  assert.equal(mgrBytes.canUndo('tMem'), false);
}

// 7. Split-pane same-tab shared timeline & IME atomic commit
{
  const mgr = TabUndoHistory.createManager();
  mgr.syncBaseline('shared', 'hello');

  // Primary pane edits
  mgr.record('shared', 'hello primary', { atomic: true, selBefore: { start: 5, end: 5 }, selAfter: { start: 13, end: 13 } });
  // Secondary pane edits same tab
  mgr.record('shared', 'hello primary secondary', { atomic: true, selBefore: { start: 13, end: 13 }, selAfter: { start: 23, end: 23 } });
  // IME commit with Zenkaku normalization in one atomic step
  mgr.record('shared', 'hello primary secondary\n## 日本語', { atomic: true, selBefore: { start: 23, end: 23 }, selAfter: { start: 32, end: 32 } });

  let cur = 'hello primary secondary\n## 日本語';
  cur = mgr.undo('shared', cur).text;
  assert.equal(cur, 'hello primary secondary');
  cur = mgr.undo('shared', cur).text;
  assert.equal(cur, 'hello primary');
  cur = mgr.undo('shared', cur).text;
  assert.equal(cur, 'hello');
}

// 8. syncBaseline preserves history when text matches and clears stale stacks on divergence
{
  let clock = 1000;
  const mgr = TabUndoHistory.createManager({ coalesceMs: 600, now: () => clock });
  mgr.syncBaseline('reloadTab', 'initial text');

  // Make edits and create both undo and redo entries, leaving a batch open
  mgr.record('reloadTab', 'initial text!', { atomic: true });
  mgr.record('reloadTab', 'initial text!?', { atomic: true });
  assert.equal(mgr.undo('reloadTab', 'initial text!?').text, 'initial text!');
  clock += 50;
  mgr.record('reloadTab', 'initial text!a', { selBefore: { start: 13, end: 13 }, selAfter: { start: 14, end: 14 } });
  // Create a redo entry again
  assert.equal(mgr.undo('reloadTab', 'initial text!a').text, 'initial text!');
  assert.equal(mgr.canUndo('reloadTab'), true);
  assert.equal(mgr.canRedo('reloadTab'), true);
  assert.ok(mgr.getStats('reloadTab').totalBytes > 0);

  // Normal tab switch with matching text preserves undo/redo stacks and totalBytes
  const bytesBeforeSwitch = mgr.getStats('reloadTab').totalBytes;
  mgr.syncBaseline('reloadTab', 'initial text!');
  assert.equal(mgr.canUndo('reloadTab'), true);
  assert.equal(mgr.canRedo('reloadTab'), true);
  assert.equal(mgr.getStats('reloadTab').totalBytes, bytesBeforeSwitch);

  // Baseline divergence (e.g. external text replacement) clears both stacks, zeroes totalBytes, closes batch
  mgr.syncBaseline('reloadTab', 'reloaded from disk');
  assert.equal(mgr.canUndo('reloadTab'), false);
  assert.equal(mgr.canRedo('reloadTab'), false);
  assert.equal(mgr.getLastText('reloadTab'), 'reloaded from disk');
  assert.deepEqual(mgr.getStats('reloadTab'), {
    undoCount: 0,
    redoCount: 0,
    totalBytes: 0,
    hasTab: true,
  });
  assert.equal(mgr.undo('reloadTab', 'reloaded from disk'), null);
  assert.equal(mgr.redo('reloadTab', 'reloaded from disk'), null);

  // Subsequent edits on the reloaded baseline undo and redo normally
  mgr.record('reloadTab', 'reloaded from disk + edit', { atomic: true });
  assert.equal(mgr.undo('reloadTab', 'reloaded from disk + edit').text, 'reloaded from disk');
  assert.equal(mgr.redo('reloadTab', 'reloaded from disk').text, 'reloaded from disk + edit');
}

// 9. Explicit reset() clears stacks, zeroes totalBytes, closes active batch, and updates baseline
{
  let clock = 2000;
  const mgr = TabUndoHistory.createManager({ coalesceMs: 600, now: () => clock });
  mgr.syncBaseline('diskTab', 'hello world');

  // Delete text (pure-deletion entry) and leave batch open
  mgr.record('diskTab', 'hello worl', { selBefore: { start: 11, end: 11 }, selAfter: { start: 10, end: 10 } });
  clock += 50;
  mgr.record('diskTab', 'hello wor', { selBefore: { start: 10, end: 10 }, selAfter: { start: 9, end: 9 } });
  assert.equal(mgr.canUndo('diskTab'), true);
  assert.ok(mgr.getStats('diskTab').totalBytes > 0);

  // Simulate adoptDiskText / refreshTabFromDisk calling reset()
  mgr.reset('diskTab', 'fresh disk document');
  assert.equal(mgr.canUndo('diskTab'), false);
  assert.equal(mgr.canRedo('diskTab'), false);
  assert.equal(mgr.getLastText('diskTab'), 'fresh disk document');
  assert.equal(mgr.getStats('diskTab').totalBytes, 0);
  assert.equal(mgr.undo('diskTab', 'fresh disk document'), null);

  // Explicit reset() with identical text also clears history
  mgr.record('diskTab', 'fresh disk document!', { atomic: true });
  assert.equal(mgr.canUndo('diskTab'), true);
  mgr.reset('diskTab', 'fresh disk document!');
  assert.equal(mgr.canUndo('diskTab'), false);
  assert.equal(mgr.canRedo('diskTab'), false);
  assert.equal(mgr.getStats('diskTab').totalBytes, 0);

  // Top-level defaultManager API also exposes reset()
  assert.equal(typeof TabUndoHistory.reset, 'function');
}

// 10. Pure-deletion drift guard in undo never splices deleted text into diverged document
{
  const mgr = TabUndoHistory.createManager();
  mgr.syncBaseline('delDrift', 'hello secret world');
  // Pure deletion: removes 'secret ' at pos 6 (inserted === '')
  mgr.record('delDrift', 'hello world', { atomic: true });
  assert.equal(mgr.canUndo('delDrift'), true);
  assert.ok(mgr.getStats('delDrift').totalBytes > 0);

  // External text drifted to a completely different document of sufficient length
  const drifted = 'completely unrelated content';
  const res = mgr.undo('delDrift', drifted);
  assert.equal(res, null);
  assert.equal(mgr.canUndo('delDrift'), false);
  assert.equal(mgr.canRedo('delDrift'), false);
  assert.equal(mgr.getLastText('delDrift'), drifted);
  assert.equal(mgr.getStats('delDrift').totalBytes, 0);
}

// 11. Pure-insertion drift guard in undo and redo clears stale stacks instead of stalling
{
  const mgr = TabUndoHistory.createManager();
  mgr.syncBaseline('insDrift', 'alpha');
  // Pure insertion: inserts ' beta' at pos 5
  mgr.record('insDrift', 'alpha beta', { atomic: true });
  assert.equal(mgr.canUndo('insDrift'), true);

  // Untracked divergence: undo must clear stacks, resync lastText, and return null (not stall with canUndo === true)
  const resUndo = mgr.undo('insDrift', 'gamma');
  assert.equal(resUndo, null);
  assert.equal(mgr.canUndo('insDrift'), false);
  assert.equal(mgr.canRedo('insDrift'), false);
  assert.equal(mgr.getLastText('insDrift'), 'gamma');
  assert.equal(mgr.getStats('insDrift').totalBytes, 0);

  // Subsequent edit works cleanly on the resynced baseline
  mgr.record('insDrift', 'gamma delta', { atomic: true });
  assert.equal(mgr.undo('insDrift', 'gamma delta').text, 'gamma');
  assert.equal(mgr.canRedo('insDrift'), true);

  // Pure-insertion redo drift: entry.removed === '', so slice check alone would have spliced ' delta'
  const resRedo = mgr.redo('insDrift', 'completely different text');
  assert.equal(resRedo, null);
  assert.equal(mgr.canUndo('insDrift'), false);
  assert.equal(mgr.canRedo('insDrift'), false);
  assert.equal(mgr.getLastText('insDrift'), 'completely different text');
  assert.equal(mgr.getStats('insDrift').totalBytes, 0);
}

// 12. Atomic scrap-append and OCR-replacement recording on a dirty tab
{
  let clock = 3000;
  const mgr = TabUndoHistory.createManager({ coalesceMs: 600, now: () => clock });
  mgr.syncBaseline('scrapTab', '# Daily Scrap\n');

  // User types unsaved edits into the scrap tab
  mgr.record('scrapTab', '# Daily Scrap\nmy draft note', { atomic: true });
  // Quick Capture appends an entry atomically (capturing prevText before mutation)
  const beforeAppend = '# Daily Scrap\nmy draft note';
  const afterAppend = beforeAppend + '\n\n- 10:00 Quick capture <!-- ocr:1 -->';
  mgr.record('scrapTab', afterAppend, { prevText: beforeAppend, atomic: true });

  // OCR replacement replaces the marker atomically
  const afterOcr = afterAppend.replace('<!-- ocr:1 -->', 'OCR text result');
  mgr.record('scrapTab', afterOcr, { prevText: afterAppend, atomic: true });

  // Matching syncBaseline (as triggered by selectTab) preserves all steps
  mgr.syncBaseline('scrapTab', afterOcr);
  assert.equal(mgr.getStats('scrapTab').undoCount, 3);

  // 1st Ctrl+Z undoes OCR replacement only
  const u1 = mgr.undo('scrapTab', afterOcr);
  assert.equal(u1.text, afterAppend);
  // 2nd Ctrl+Z undoes Quick Capture append only
  const u2 = mgr.undo('scrapTab', u1.text);
  assert.equal(u2.text, beforeAppend);
  // 3rd Ctrl+Z undoes user's earlier draft edit
  const u3 = mgr.undo('scrapTab', u2.text);
  assert.equal(u3.text, '# Daily Scrap\n');

  // Redo restores all three steps in order
  const r1 = mgr.redo('scrapTab', u3.text);
  assert.equal(r1.text, beforeAppend);
  const r2 = mgr.redo('scrapTab', r1.text);
  assert.equal(r2.text, afterAppend);
  const r3 = mgr.redo('scrapTab', r2.text);
  assert.equal(r3.text, afterOcr);
}

// 13. undo() and redo() return exact changed span (pos, oldEnd, replacement) for ranged incremental patching
{
  const mgr = TabUndoHistory.createManager();
  mgr.syncBaseline('spanTab', 'hello world');

  // Replacement edit: 'world' -> 'syki!'
  mgr.record('spanTab', 'hello syki!', {
    atomic: true,
    selBefore: { start: 6, end: 11 },
    selAfter: { start: 11, end: 11 },
    scrollTop: 42,
  });

  const u = mgr.undo('spanTab', 'hello syki!');
  assert.equal(u.text, 'hello world');
  assert.equal(u.pos, 6);
  assert.equal(u.oldEnd, 11);
  assert.equal(u.replacement, 'world');
  assert.equal(u.scrollTop, 42);
  assert.equal('hello syki!'.slice(0, u.pos) + u.replacement + 'hello syki!'.slice(u.oldEnd), u.text);

  const r = mgr.redo('spanTab', 'hello world');
  assert.equal(r.text, 'hello syki!');
  assert.equal(r.pos, 6);
  assert.equal(r.oldEnd, 11);
  assert.equal(r.replacement, 'syki!');
  assert.equal('hello world'.slice(0, r.pos) + r.replacement + 'hello world'.slice(r.oldEnd), r.text);

  // Pure insertion -> undo is pure deletion (replacement === '')
  mgr.record('spanTab', 'hello syki! extra', { atomic: true });
  const uIns = mgr.undo('spanTab', 'hello syki! extra');
  assert.equal(uIns.pos, 11);
  assert.equal(uIns.oldEnd, 17);
  assert.equal(uIns.replacement, '');
  assert.equal(uIns.text, 'hello syki!');

  const rIns = mgr.redo('spanTab', 'hello syki!');
  assert.equal(rIns.pos, 11);
  assert.equal(rIns.oldEnd, 11);
  assert.equal(rIns.replacement, ' extra');
  assert.equal(rIns.text, 'hello syki! extra');
}

// 14. changedSpan hinted fast path (trusted & untrusted) handles insertions, deletions, surrogate pairs, and stale hints
{
  const prefix = 'line '.repeat(2000); // 10,000 chars
  const suffix = ' tail'.repeat(2000); // 10,000 chars
  const base = prefix + 'MIDDLE' + suffix;
  const inserted = prefix + 'MIDDLE!' + suffix;
  const deleted = prefix + 'MIDDL' + suffix;
  const replaced = prefix + 'CENTER' + suffix;

  // Valid hints with trustedHint=true and default (trustedHint=false)
  for (const trusted of [false, true]) {
    const insSpan = TabUndoHistory.changedSpan(
      base,
      inserted,
      { start: prefix.length + 6, end: prefix.length + 6 },
      { start: prefix.length + 7, end: prefix.length + 7 },
      trusted
    );
    assert.deepEqual(insSpan, { from: prefix.length + 6, oldEnd: prefix.length + 6, newEnd: prefix.length + 7 });

    const delSpan = TabUndoHistory.changedSpan(
      base,
      deleted,
      { start: prefix.length + 6, end: prefix.length + 6 },
      { start: prefix.length + 5, end: prefix.length + 5 },
      trusted
    );
    assert.deepEqual(delSpan, { from: prefix.length + 5, oldEnd: prefix.length + 6, newEnd: prefix.length + 5 });

    const repSpan = TabUndoHistory.changedSpan(
      base,
      replaced,
      { start: prefix.length, end: prefix.length + 6 },
      { start: prefix.length + 6, end: prefix.length + 6 },
      trusted
    );
    assert.deepEqual(repSpan, { from: prefix.length, oldEnd: prefix.length + 6, newEnd: prefix.length + 6 });
  }

  // Surrogate pairs right at selection hint boundaries
  const emojiA = 'abc\uD83D\uDE00def';
  const emojiB = 'abc\uD83D\uDE01def';
  for (const trusted of [false, true]) {
    // Hint points right between high and low surrogate
    const sp = TabUndoHistory.changedSpan(
      emojiA,
      emojiB,
      { start: 4, end: 5 },
      { start: 5, end: 5 },
      trusted
    );
    assert.equal(emojiA.substring(sp.from, sp.oldEnd), '\uD83D\uDE00');
    assert.equal(emojiB.substring(sp.from, sp.newEnd), '\uD83D\uDE01');
  }

  // Stale selection hints: mutation occurred inside prefix/suffix outside hinted window (untrusted must detect & fall back)
  const mutatedPrefix = 'line '.repeat(500) + 'X' + 'line '.repeat(1499).slice(1) + 'MIDDLE' + suffix;
  const stalePrefixSpan = TabUndoHistory.changedSpan(
    base,
    mutatedPrefix,
    { start: prefix.length + 6, end: prefix.length + 6 },
    { start: prefix.length + 6, end: prefix.length + 6 }
  );
  assert.equal(
    base.slice(0, stalePrefixSpan.from) + mutatedPrefix.slice(stalePrefixSpan.from, stalePrefixSpan.newEnd) + base.slice(stalePrefixSpan.oldEnd),
    mutatedPrefix,
    'stale prefix hint must fall back to exact diff'
  );

  const mutatedSuffix = prefix + 'MIDDLE' + ' tail'.repeat(1000) + 'Z' + ' tail'.repeat(999).slice(1);
  const staleSuffixSpan = TabUndoHistory.changedSpan(
    base,
    mutatedSuffix,
    { start: prefix.length, end: prefix.length },
    { start: prefix.length, end: prefix.length }
  );
  assert.equal(
    base.slice(0, staleSuffixSpan.from) + mutatedSuffix.slice(staleSuffixSpan.from, staleSuffixSpan.newEnd) + base.slice(staleSuffixSpan.oldEnd),
    mutatedSuffix,
    'stale suffix hint must fall back to exact diff'
  );

  // Out-of-bounds / negative selection hints must clamp cleanly without throwing
  const oobSpan = TabUndoHistory.changedSpan(
    'hello world',
    'hello syki!',
    { start: -10, end: 9999 },
    { start: -5, end: 9999 },
    true
  );
  assert.deepEqual(oobSpan, { from: 6, oldEnd: 11, newEnd: 11 });
}

// 13. Direct delta recording (recordDelta) without full-document strings
{
  let clock = 2000;
  const mgr = TabUndoHistory.createManager({ coalesceMs: 600, now: () => clock });

  // Without baseline, recordDelta returns false so caller can fall back to record()
  assert.equal(mgr.recordDelta('noBase', { pos: 0, removed: '', inserted: 'a' }), false);

  mgr.syncBaseline('deltaTab', 'hello world');
  // Type " syki" via recordDelta -> space breaks batch, "syki" coalesces into 1 entry
  assert.equal(mgr.recordDelta('deltaTab', { pos: 5, removed: '', inserted: ' ' }, {
    selBefore: { start: 5, end: 5 }, selAfter: { start: 6, end: 6 }, scrollTop: 40
  }), true);
  clock += 50;
  for (let i = 0; i < 4; i++) {
    const ch = 'syki'[i];
    assert.equal(mgr.recordDelta('deltaTab', { pos: 6 + i, removed: '', inserted: ch }, {
      selBefore: { start: 6 + i, end: 6 + i }, selAfter: { start: 7 + i, end: 7 + i }, scrollTop: 40
    }), true);
    clock += 40;
  }
  assert.equal(mgr.getStats('deltaTab').undoCount, 2);

  // syncBaseline with matching materialized text must preserve undo stack
  mgr.syncBaseline('deltaTab', 'hello syki world');
  assert.equal(mgr.getStats('deltaTab').undoCount, 2);
  assert.equal(mgr.getLastText('deltaTab'), 'hello syki world');

  // Consecutive Backspace via recordDelta coalesces
  clock += 700;
  assert.equal(mgr.recordDelta('deltaTab', { pos: 9, removed: 'i', inserted: '' }, {
    selBefore: { start: 10, end: 10 }, selAfter: { start: 9, end: 9 }, scrollTop: 40
  }), true);
  clock += 50;
  assert.equal(mgr.recordDelta('deltaTab', { pos: 8, removed: 'k', inserted: '' }, {
    selBefore: { start: 9, end: 9 }, selAfter: { start: 8, end: 8 }, scrollTop: 40
  }), true);
  assert.equal(mgr.getStats('deltaTab').undoCount, 3);

  // Out-of-bounds delta returns false without corrupting stack
  assert.equal(mgr.recordDelta('deltaTab', { pos: 999, removed: '', inserted: '!' }), false);

  // Step-by-step undo & redo
  let cur = 'hello sy world';
  const u1 = mgr.undo('deltaTab', cur);
  assert.ok(u1);
  assert.equal(u1.text, 'hello syki world');
  assert.equal(u1.selStart, 10);
  cur = u1.text;

  const u2 = mgr.undo('deltaTab', cur);
  assert.ok(u2);
  assert.equal(u2.text, 'hello  world');
  cur = u2.text;

  const u3 = mgr.undo('deltaTab', cur);
  assert.ok(u3);
  assert.equal(u3.text, 'hello world');
  cur = u3.text;

  assert.equal(mgr.undo('deltaTab', cur), null);

  // Redo all the way back
  cur = mgr.redo('deltaTab', cur).text; assert.equal(cur, 'hello  world');
  cur = mgr.redo('deltaTab', cur).text; assert.equal(cur, 'hello syki world');
  cur = mgr.redo('deltaTab', cur).text; assert.equal(cur, 'hello sy world');
}

// 14. App integration regression: recordAtomicTabEdit & suppressed recordAutoHistory consume stale VirtualEditor._lastEdit
{
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const { extractFunctionSource } = require('../../tests/helpers/source_extract.js');

  const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const recordAutoSrc = extractFunctionSource(appSrc, /function\s+recordAutoHistory\s*\(/);
  const recordAtomicSrc = extractFunctionSource(appSrc, /function\s+recordAtomicTabEdit\s*\(/);

  let clock = 5000;
  const mgr = TabUndoHistory.createManager({ coalesceMs: 600, now: () => clock });
  const tab = { id: 't_atomic' };
  mgr.syncBaseline(tab.id, 'hello\nworld');

  let pendingDelta = null;
  let consumeCalls = 0;
  const editor = {
    value: 'hello\nworld',
    selectionStart: 0,
    selectionEnd: 11,
    __sykiVirtualEditor: {
      consumeLastEdit() {
        consumeCalls++;
        const d = pendingDelta;
        pendingDelta = null;
        return d;
      },
    },
  };

  const sandbox = {
    tabUndoHistory: mgr,
    isComposing: false,
    isApplyingUndoRedo: false,
    suppressAutoHistoryDepth: 0,
    pendingBeforeInput: new WeakMap(),
    getCachedScrollTop: () => 0,
    getTabIdForEditor: () => tab.id,
  };

  vm.runInNewContext(
    `${recordAutoSrc}\n${recordAtomicSrc}\nthis.recordAutoHistory = recordAutoHistory;\nthis.recordAtomicTabEdit = recordAtomicTabEdit;`,
    sandbox
  );

  // 14a. Atomic edit (e.g. applyTabIndent / writeTabText) leaves a VirtualEditor._lastEdit, then triggers onEditorInput -> recordAutoHistory
  const beforeText = editor.value;
  editor.value = '  hello\n  world';
  editor.selectionStart = 0;
  editor.selectionEnd = editor.value.length;
  pendingDelta = {
    pos: 0,
    removed: beforeText,
    inserted: editor.value,
    selBefore: { start: 0, end: beforeText.length },
  };

  sandbox.recordAtomicTabEdit(editor, beforeText, { start: 0, end: beforeText.length });
  assert.equal(pendingDelta, null, 'recordAtomicTabEdit must consume VirtualEditor._lastEdit');
  assert.equal(consumeCalls, 1);

  // Subsequent onEditorInput -> recordAutoHistory must NOT double-record the delta or corrupt undo stack
  clock += 10;
  sandbox.recordAutoHistory(editor, tab);
  assert.equal(mgr.getStats(tab.id).undoCount, 1, 'trailing recordAutoHistory must not duplicate atomic edit');

  // Undo must restore original text without hitting drift guard clearStacks(st)
  const undone = mgr.undo(tab.id, editor.value);
  assert.ok(undone, 'undo after atomic edit + onEditorInput must succeed');
  assert.equal(undone.text, 'hello\nworld');

  // 14b. Suppressed recordAutoHistory (suppressAutoHistoryDepth > 0) consumes stale delta
  editor.value = undone.text;
  pendingDelta = { pos: 0, removed: '', inserted: 'stale' };
  sandbox.suppressAutoHistoryDepth = 1;
  sandbox.recordAutoHistory(editor, tab);
  assert.equal(pendingDelta, null, 'suppressed recordAutoHistory must consume stale edit delta');
  sandbox.suppressAutoHistoryDepth = 0;

  // 14c. isApplyingUndoRedo consumes stale delta
  pendingDelta = { pos: 0, removed: '', inserted: 'undo-delta' };
  sandbox.isApplyingUndoRedo = true;
  sandbox.recordAutoHistory(editor, tab);
  assert.equal(pendingDelta, null, 'isApplyingUndoRedo must consume stale edit delta');
  sandbox.isApplyingUndoRedo = false;

  // 14d. IME composition (isComposing === true) must NOT consume user-typed delta
  const imeDelta = { pos: 0, removed: '', inserted: 'あ' };
  pendingDelta = imeDelta;
  sandbox.isComposing = true;
  sandbox.recordAutoHistory(editor, tab);
  assert.strictEqual(pendingDelta, imeDelta, 'isComposing early return must preserve pending edit delta');
  sandbox.isComposing = false;
}

// 15. applyTransientEdit inserts, updates, and removes markers with zero undo entries and preserves redo stack
{
  let clock = 1000;
  const mgr = TabUndoHistory.createManager({ coalesceMs: 600, now: () => clock });
  mgr.syncBaseline('tTrans', 'Hello world');

  // Create undo + redo history first
  mgr.record('tTrans', 'Hello world!', { atomic: true, selBefore: { start: 11, end: 11 }, selAfter: { start: 12, end: 12 } });
  mgr.record('tTrans', 'Hello world!!', { atomic: true, selBefore: { start: 12, end: 12 }, selAfter: { start: 13, end: 13 } });
  assert.equal(mgr.undo('tTrans', 'Hello world!!').text, 'Hello world!');
  assert.equal(mgr.getStats('tTrans').undoCount, 1);
  assert.equal(mgr.getStats('tTrans').redoCount, 1);

  // Insert transient marker at start (before existing undo/redo entries)
  const m1 = '[WAIT] ';
  assert.equal(mgr.applyTransientEdit('tTrans', 0, 0, m1), true);
  assert.equal(mgr.getLastText('tTrans'), '[WAIT] Hello world!');
  assert.equal(mgr.getStats('tTrans').undoCount, 1, 'transient insert must not add undo entry');
  assert.equal(mgr.getStats('tTrans').redoCount, 1, 'transient insert must preserve redo stack');

  // Update transient marker in place (recording -> transcribing)
  const m2 = '[TRANSCRIBING...] ';
  assert.equal(mgr.applyTransientEdit('tTrans', 0, m1.length, m2), true);
  assert.equal(mgr.getLastText('tTrans'), '[TRANSCRIBING...] Hello world!');
  assert.equal(mgr.getStats('tTrans').undoCount, 1);
  assert.equal(mgr.getStats('tTrans').redoCount, 1);

  // Redo and undo work cleanly while marker is shifted in front
  const r = mgr.redo('tTrans', '[TRANSCRIBING...] Hello world!');
  assert.equal(r.text, '[TRANSCRIBING...] Hello world!!');
  const u = mgr.undo('tTrans', r.text);
  assert.equal(u.text, '[TRANSCRIBING...] Hello world!');

  // Remove transient marker (cancel)
  assert.equal(mgr.applyTransientEdit('tTrans', 0, m2.length, ''), true);
  assert.equal(mgr.getLastText('tTrans'), 'Hello world!');
  assert.equal(mgr.getStats('tTrans').undoCount, 1);
  assert.equal(mgr.getStats('tTrans').redoCount, 1);
  assert.equal(mgr.undo('tTrans', 'Hello world!').text, 'Hello world');
}

// 16. commitTransientReplacement records one net undo step and handles mid-flight typing after marker
{
  const mgr = TabUndoHistory.createManager();
  mgr.syncBaseline('tRewrite', 'Hello wrld!');

  // Replace 'wrld' (6..10) with '[AI Correcting...]' (len 18) transiently
  const marker = '[AI Correcting...]';
  assert.equal(mgr.applyTransientEdit('tRewrite', 6, 4, marker), true);
  assert.equal(mgr.getLastText('tRewrite'), 'Hello [AI Correcting...]!');
  assert.equal(mgr.getStats('tRewrite').undoCount, 0);

  // User types ' Very nice' at end while waiting
  mgr.record('tRewrite', 'Hello [AI Correcting...]! Very nice', {
    atomic: true,
    selBefore: { start: 25, end: 25 },
    selAfter: { start: 35, end: 35 },
  });
  assert.equal(mgr.getStats('tRewrite').undoCount, 1);

  // AI delivers 'world' replacing marker, with originalText = 'wrld'
  assert.equal(
    mgr.commitTransientReplacement('tRewrite', 6, marker.length, 'wrld', 'world', {
      selBefore: { start: 35, end: 35 },
      selAfter: { start: 22, end: 22 },
    }),
    true
  );
  assert.equal(mgr.getLastText('tRewrite'), 'Hello world! Very nice');
  assert.equal(mgr.getStats('tRewrite').undoCount, 2);

  // Undo 1 reverts AI result directly to 'wrld' without showing marker
  const u1 = mgr.undo('tRewrite', 'Hello world! Very nice');
  assert.equal(u1.text, 'Hello wrld! Very nice');
  assert.equal(u1.selStart, 21, 'selBefore shifted from marker space to clean space');

  // Undo 2 reverts user's mid-flight typing
  const u2 = mgr.undo('tRewrite', u1.text);
  assert.equal(u2.text, 'Hello wrld!');

  // Redo all the way forward without markers
  const r1 = mgr.redo('tRewrite', u2.text);
  assert.equal(r1.text, 'Hello wrld! Very nice');
  const r2 = mgr.redo('tRewrite', r1.text);
  assert.equal(r2.text, 'Hello world! Very nice');

  // No-op replacement (replacement === originalText) pushes no undo entry
  assert.equal(mgr.applyTransientEdit('tRewrite', 6, 5, marker), true);
  assert.equal(mgr.commitTransientReplacement('tRewrite', 6, marker.length, 'world', 'world'), false);
  assert.equal(mgr.getLastText('tRewrite'), 'Hello world! Very nice');
  assert.equal(mgr.getStats('tRewrite').undoCount, 2);
}

// 17. Concurrent transient markers finishing out of order keep full undo/redo integrity
{
  const mgr = TabUndoHistory.createManager();
  mgr.syncBaseline('tConc', 'Line 1\nLine 2\nLine 3');

  // Prior user edit on Line 1
  mgr.record('tConc', 'Line 1!\nLine 2\nLine 3', { atomic: true });

  // Task A (Ask) inserts marker after Line 1! (pos 7)
  const mA = '\n\n[AI Generating: A...]\n';
  assert.equal(mgr.applyTransientEdit('tConc', 7, 0, mA), true);
  let doc = mgr.getLastText('tConc');
  assert.equal(doc, `Line 1!${mA}\nLine 2\nLine 3`);

  // Task B (Rewrite) replaces 'Line 2' with marker
  const mB = '[AI Correcting...]';
  const posB = doc.indexOf('Line 2');
  assert.equal(mgr.applyTransientEdit('tConc', posB, 'Line 2'.length, mB), true);
  doc = mgr.getLastText('tConc');

  // User types at end of Line 3 while both are pending
  doc += ' (edited)';
  mgr.record('tConc', doc, { atomic: true });

  // Task B finishes FIRST
  const curPosB = doc.indexOf(mB);
  assert.equal(mgr.commitTransientReplacement('tConc', curPosB, mB.length, 'Line 2', 'Line Two'), true);
  doc = mgr.getLastText('tConc');
  assert.equal(doc, `Line 1!${mA}\nLine Two\nLine 3 (edited)`);

  // Task A finishes SECOND
  const curPosA = doc.indexOf(mA);
  const ansA = '\n\nAnswer A\n';
  assert.equal(mgr.commitTransientReplacement('tConc', curPosA, mA.length, '', ansA), true);
  doc = mgr.getLastText('tConc');
  assert.equal(doc, `Line 1!${ansA}\nLine Two\nLine 3 (edited)`);
  assert.equal(mgr.getStats('tConc').undoCount, 4);

  // Undo all 4 steps cleanly without any markers
  const u1 = mgr.undo('tConc', doc);
  assert.equal(u1.text, 'Line 1!\nLine Two\nLine 3 (edited)');
  const u2 = mgr.undo('tConc', u1.text);
  assert.equal(u2.text, 'Line 1!\nLine 2\nLine 3 (edited)');
  const u3 = mgr.undo('tConc', u2.text);
  assert.equal(u3.text, 'Line 1!\nLine 2\nLine 3');
  const u4 = mgr.undo('tConc', u3.text);
  assert.equal(u4.text, 'Line 1\nLine 2\nLine 3');
  assert.equal(mgr.undo('tConc', u4.text), null);

  // Redo all 4 steps cleanly
  const r1 = mgr.redo('tConc', u4.text);
  assert.equal(r1.text, 'Line 1!\nLine 2\nLine 3');
  const r2 = mgr.redo('tConc', r1.text);
  assert.equal(r2.text, 'Line 1!\nLine 2\nLine 3 (edited)');
  const r3 = mgr.redo('tConc', r2.text);
  assert.equal(r3.text, 'Line 1!\nLine Two\nLine 3 (edited)');
  const r4 = mgr.redo('tConc', r3.text);
  assert.equal(r4.text, `Line 1!${ansA}\nLine Two\nLine 3 (edited)`);
}

// 18. Transient edit closes open typing batch so typing after marker never coalesces with typing before it
{
  let clock = 2000;
  const mgr = TabUndoHistory.createManager({ coalesceMs: 600, now: () => clock });
  mgr.syncBaseline('tBatch', '');

  mgr.record('tBatch', 'a', { selBefore: { start: 0, end: 0 }, selAfter: { start: 1, end: 1 } });
  clock += 50;
  mgr.applyTransientEdit('tBatch', 1, 0, '[M]');
  clock += 50;
  mgr.record('tBatch', 'a[M]b', { selBefore: { start: 4, end: 4 }, selAfter: { start: 5, end: 5 } });
  assert.equal(mgr.getStats('tBatch').undoCount, 2, 'typing after transient marker must start a new undo batch');
}

// 19. Global cross-tab byte budget evicts least-recently-used inactive tabs before active tab
{
  // Each chunk of 50 chars = 100 B + 64 B overhead = 164 B per entry.
  const mgr = TabUndoHistory.createManager({ maxEntries: 50, maxBytes: 2000, maxTotalBytes: 600 });
  mgr.syncBaseline('tab1', '');
  mgr.syncBaseline('tab2', '');
  mgr.syncBaseline('tab3', '');

  // tab1 (oldest): 2 entries = 328 B
  mgr.record('tab1', 'a'.repeat(50), { atomic: true });
  mgr.record('tab1', 'a'.repeat(100), { atomic: true });

  // tab2 (middle): 2 entries = 328 B -> total would be 656 B > 600 B, so tab1 evicts oldest entry (total 492 B)
  mgr.record('tab2', 'b'.repeat(50), { atomic: true });
  mgr.record('tab2', 'b'.repeat(100), { atomic: true });
  assert.ok(mgr.getGlobalStats().totalBytes <= 600, `expected <= 600, got ${mgr.getGlobalStats().totalBytes}`);
  assert.equal(mgr.getStats('tab2').undoCount, 2, 'active tab2 keeps its full history');
  assert.equal(mgr.getStats('tab1').undoCount, 1, 'oldest inactive tab1 evicted first');

  // tab3 (active): 2 entries = 328 B -> evicts remaining tab1 and oldest tab2, keeping tab3 intact
  mgr.record('tab3', 'c'.repeat(50), { atomic: true });
  mgr.record('tab3', 'c'.repeat(100), { atomic: true });
  assert.ok(mgr.getGlobalStats().totalBytes <= 600, `expected <= 600, got ${mgr.getGlobalStats().totalBytes}`);
  assert.equal(mgr.getStats('tab3').undoCount, 2, 'active tab3 preserves its undo history');
  assert.equal(mgr.getStats('tab1').undoCount, 0, 'oldest inactive tab1 fully evicted first');
  assert.equal(mgr.getStats('tab2').undoCount, 1, 'newer inactive tab2 partially evicted');
}

// 20. trimIdleMemory evicts inactive tabs LRU-first down to budget while preserving active-tab undo history
{
  const mgr = TabUndoHistory.createManager({ maxEntries: 50, maxBytes: 4000, maxTotalBytes: 4000 });
  mgr.syncBaseline('idleOld', '');
  mgr.syncBaseline('idleNew', '');
  mgr.syncBaseline('active', '');

  mgr.record('idleOld', 'x'.repeat(50), { atomic: true }); // 164 B
  mgr.record('idleOld', 'x'.repeat(100), { atomic: true }); // 328 B
  mgr.record('idleNew', 'y'.repeat(50), { atomic: true }); // 492 B
  mgr.record('idleNew', 'y'.repeat(100), { atomic: true }); // 656 B
  mgr.record('active', 'z'.repeat(50), { atomic: true }); // 820 B
  mgr.record('active', 'z'.repeat(100), { atomic: true }); // 984 B

  const res = mgr.trimIdleMemory({ activeTabIds: ['active'], maxTotalBytes: 400 });
  assert.ok(res.evictedEntries >= 3, `expected inactive eviction, got ${res.evictedEntries}`);
  assert.ok(mgr.getGlobalStats().totalBytes <= 400, `expected <= 400, got ${mgr.getGlobalStats().totalBytes}`);
  assert.equal(mgr.getStats('active').undoCount, 2, 'active tab history must be preserved by idle compaction');
  assert.equal(mgr.getStats('idleOld').undoCount, 0, 'oldest inactive tab evicted first');
  assert.equal(mgr.getStats('idleNew').undoCount, 0, 'inactive tabs evicted down to target');

  // Even when target is smaller than active tab alone, trimIdleMemory never evicts protected active tabs
  const res2 = mgr.trimIdleMemory({ activeTabIds: ['active'], maxTotalBytes: 100 });
  assert.equal(res2.evictedEntries, 0);
  assert.equal(mgr.getStats('active').undoCount, 2, 'active tab must never be evicted by idle trim');
}

// 21. Atomic IME commit + Zenkaku normalization recorded via recordDelta keeps two-step undo and never coalesces
{
  let clock = 5000;
  const mgr = TabUndoHistory.createManager({ coalesceMs: 600, now: () => clock });
  mgr.syncBaseline('imeTab', '');

  // Step 1: IME composition commit ('＃　') recorded atomically via recordDelta
  const ok1 = mgr.recordDelta('imeTab', { pos: 0, removed: '', inserted: '＃　' }, {
    selBefore: { start: 0, end: 0 },
    selAfter: { start: 2, end: 2 },
    scrollTop: 0,
    atomic: true,
  });
  assert.equal(ok1, true, 'recordDelta must succeed for atomic IME commit');

  // Step 2: Zenkaku guard normalization ('＃　' -> '# ') recorded atomically via recordDelta
  clock += 10;
  const ok2 = mgr.recordDelta('imeTab', { pos: 0, removed: '＃　', inserted: '# ' }, {
    selBefore: { start: 2, end: 2 },
    selAfter: { start: 2, end: 2 },
    scrollTop: 0,
    atomic: true,
  });
  assert.equal(ok2, true, 'recordDelta must succeed for atomic Zenkaku normalization');

  // Step 3: Next single-char typing must not coalesce into the atomic Zenkaku entry
  clock += 10;
  const ok3 = mgr.recordDelta('imeTab', { pos: 2, removed: '', inserted: 'A' }, {
    selBefore: { start: 2, end: 2 },
    selAfter: { start: 3, end: 3 },
    scrollTop: 0,
    atomic: false,
  });
  assert.equal(ok3, true);
  assert.equal(mgr.getStats('imeTab').undoCount, 3, 'IME commit, Zenkaku guard, and next typing are 3 distinct undo steps');

  const u1 = mgr.undo('imeTab', '# A');
  assert.equal(u1.text, '# ');
  const u2 = mgr.undo('imeTab', u1.text);
  assert.equal(u2.text, '＃　');
  const u3 = mgr.undo('imeTab', u2.text);
  assert.equal(u3.text, '');

  // Without baseline, atomic recordDelta returns false so caller falls back to record()
  assert.equal(mgr.recordDelta('missingTab', { pos: 0, removed: '', inserted: 'あ' }, { atomic: true }), false);
}

console.log('PASS: tab_undo_history_test (all assertions passed)');
