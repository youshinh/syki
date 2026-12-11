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

console.log('PASS: tab_undo_history_test (all assertions passed)');
