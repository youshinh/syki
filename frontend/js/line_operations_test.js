const assert = require('node:assert/strict');
const LineOps = require('./line_operations.js');

console.log('=== LineOperations Tests ===');

// 1. getLineBoundaries
assert.deepStrictEqual(LineOps.getLineBoundaries('hello', 2, 2), { lineStart: 0, lineEnd: 5 });
assert.deepStrictEqual(LineOps.getLineBoundaries('a\nbb\nccc', 3, 3), { lineStart: 2, lineEnd: 4 });
assert.deepStrictEqual(LineOps.getLineBoundaries('a\nbb\nccc', 1, 6), { lineStart: 0, lineEnd: 8 });
assert.deepStrictEqual(LineOps.getLineBoundaries('a\nbb\nccc', 6, 8), { lineStart: 5, lineEnd: 8 });

// 2. computeMoveLineUp
assert.strictEqual(LineOps.computeMoveLineUp('first\nsecond', 2, 2), null, 'already at top returns null');
{
  const res = LineOps.computeMoveLineUp('first\nsecond\nthird', 8, 8);
  assert.strictEqual(res.value, 'second\nfirst\nthird');
  assert.strictEqual(res.selectionStart, 2);
  assert.strictEqual(res.selectionEnd, 2);
  assert.strictEqual(res.prevLineStart, 0);
  assert.strictEqual(res.lineEnd, 12);
  assert.strictEqual(res.newBlock, 'second\nfirst');
  assert.strictEqual(res.shift, 6);
}
{
  // Multi-line selection moved up
  const res = LineOps.computeMoveLineUp('a\nb\nc\nd', 2, 5);
  assert.strictEqual(res.value, 'b\nc\na\nd');
  assert.strictEqual(res.selectionStart, 0);
  assert.strictEqual(res.selectionEnd, 3);
}

// 3. computeMoveLineDown
assert.strictEqual(LineOps.computeMoveLineDown('first\nsecond', 8, 8), null, 'already at bottom returns null');
{
  const res = LineOps.computeMoveLineDown('first\nsecond\nthird', 2, 2);
  assert.strictEqual(res.value, 'second\nfirst\nthird');
  assert.strictEqual(res.selectionStart, 9);
  assert.strictEqual(res.selectionEnd, 9);
  assert.strictEqual(res.lineStart, 0);
  assert.strictEqual(res.nextLineEnd, 12);
  assert.strictEqual(res.newBlock, 'second\nfirst');
  assert.strictEqual(res.shift, 7);
}
{
  // Multi-line selection moved down
  const res = LineOps.computeMoveLineDown('a\nb\nc\nd', 0, 3);
  assert.strictEqual(res.value, 'c\na\nb\nd');
  assert.strictEqual(res.selectionStart, 2);
  assert.strictEqual(res.selectionEnd, 5);
}

// 4. computeDuplicateLineDown
{
  const res = LineOps.computeDuplicateLineDown('alpha\nbeta', 2, 2);
  assert.strictEqual(res.value, 'alpha\nalpha\nbeta');
  assert.strictEqual(res.selectionStart, 8);
  assert.strictEqual(res.selectionEnd, 8);
  assert.strictEqual(res.insertPos, 5);
  assert.strictEqual(res.toInsert, '\nalpha');
  assert.strictEqual(res.shift, 6);
}
{
  const res = LineOps.computeDuplicateLineDown('a\nb\nc', 0, 3);
  assert.strictEqual(res.value, 'a\nb\na\nb\nc');
  assert.strictEqual(res.selectionStart, 4);
  assert.strictEqual(res.selectionEnd, 7);
}

// 5. computeDuplicateLineUp
{
  const res = LineOps.computeDuplicateLineUp('alpha\nbeta', 7, 10);
  assert.strictEqual(res.value, 'alpha\nbeta\nbeta');
  assert.strictEqual(res.selectionStart, 12);
  assert.strictEqual(res.selectionEnd, 15);
  assert.strictEqual(res.insertPos, 6);
  assert.strictEqual(res.toInsert, 'beta\n');
  assert.strictEqual(res.shift, 5);
}

// 6. computeDeleteLine
{
  // First line
  const res = LineOps.computeDeleteLine('one\ntwo\nthree', 1, 1);
  assert.strictEqual(res.value, 'two\nthree');
  assert.strictEqual(res.selectionStart, 0);
  assert.strictEqual(res.selectionEnd, 0);
  assert.strictEqual(res.deleteStart, 0);
  assert.strictEqual(res.deleteEnd, 4);
}
{
  // Middle line
  const res = LineOps.computeDeleteLine('one\ntwo\nthree', 5, 6);
  assert.strictEqual(res.value, 'one\nthree');
  assert.strictEqual(res.selectionStart, 4);
  assert.strictEqual(res.selectionEnd, 4);
}
{
  // Last line (removes preceding newline)
  const res = LineOps.computeDeleteLine('one\ntwo', 5, 5);
  assert.strictEqual(res.value, 'one');
  assert.strictEqual(res.selectionStart, 3);
  assert.strictEqual(res.selectionEnd, 3);
  assert.strictEqual(res.deleteStart, 3);
  assert.strictEqual(res.deleteEnd, 7);
}
{
  // Only line
  const res = LineOps.computeDeleteLine('only', 2, 2);
  assert.strictEqual(res.value, '');
  assert.strictEqual(res.selectionStart, 0);
  assert.strictEqual(res.selectionEnd, 0);
}

// 7. computeInsertLineBelow / computeInsertLineAbove
{
  const below = LineOps.computeInsertLineBelow('one\ntwo', 1, 1);
  assert.strictEqual(below.value, 'one\n\ntwo');
  assert.strictEqual(below.selectionStart, 4);
  assert.strictEqual(below.selectionEnd, 4);
  assert.strictEqual(below.insertPos, 3);

  const above = LineOps.computeInsertLineAbove('one\ntwo', 5, 5);
  assert.strictEqual(above.value, 'one\n\ntwo');
  assert.strictEqual(above.selectionStart, 4);
  assert.strictEqual(above.selectionEnd, 4);
  assert.strictEqual(above.insertPos, 4);
}

console.log('All LineOperations tests passed.');
