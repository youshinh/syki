// Unit tests for text_wrap.js (SykiTextWrap shared CJK/Kinsoku soft-wrap primitives).
const assert = require('node:assert/strict');
const TW = require('./text_wrap.js');

// 1. Exported API surface
assert.ok(TW.WIDE_CHARS instanceof RegExp, 'WIDE_CHARS must be a RegExp');
assert.ok(TW.NO_BREAK_BEFORE instanceof Set, 'NO_BREAK_BEFORE must be a Set');
assert.ok(TW.NO_BREAK_AFTER instanceof Set, 'NO_BREAK_AFTER must be a Set');
assert.strictEqual(typeof TW.isCjkCode, 'function');
assert.strictEqual(typeof TW.isSurrogatePairAt, 'function');
assert.strictEqual(typeof TW.fallbackGlyphWidth, 'function');
assert.strictEqual(typeof TW.scanNonCjkWordRun, 'function');

// 2. WIDE_CHARS matches multi-em dashes and Arabic ligatures and works with .match()
{
  const s = 'a\u2E3Ab\uFDFDc';
  const m = s.match(TW.WIDE_CHARS);
  assert.deepStrictEqual(m, ['\u2E3A', '\uFDFD']);
  TW.WIDE_CHARS.lastIndex = 0;
  assert.strictEqual(TW.WIDE_CHARS.test('plain ascii'), false);
}

// 3. Kinsoku sets
assert.strictEqual(TW.NO_BREAK_BEFORE.has('。'), true);
assert.strictEqual(TW.NO_BREAK_BEFORE.has('」'), true);
assert.strictEqual(TW.NO_BREAK_BEFORE.has(')'), true);
assert.strictEqual(TW.NO_BREAK_BEFORE.has('｡'), true);
assert.strictEqual(TW.NO_BREAK_AFTER.has('「'), true);
assert.strictEqual(TW.NO_BREAK_AFTER.has('('), true);
assert.strictEqual(TW.NO_BREAK_AFTER.has('。'), false);

// 4. isCjkCode
assert.strictEqual(TW.isCjkCode('あ'.charCodeAt(0)), true);
assert.strictEqual(TW.isCjkCode('ア'.charCodeAt(0)), true);
assert.strictEqual(TW.isCjkCode('漢'.charCodeAt(0)), true);
assert.strictEqual(TW.isCjkCode('한'.charCodeAt(0)), true);
assert.strictEqual(TW.isCjkCode('。'.charCodeAt(0)), true);
assert.strictEqual(TW.isCjkCode('Ａ'.charCodeAt(0)), true);
assert.strictEqual(TW.isCjkCode('A'.charCodeAt(0)), false);
assert.strictEqual(TW.isCjkCode(' '.charCodeAt(0)), false);

// 5. isSurrogatePairAt
{
  const s = 'a😀b';
  assert.strictEqual(TW.isSurrogatePairAt(s, 0, s.length), false);
  assert.strictEqual(TW.isSurrogatePairAt(s, 1, s.length), true);
  assert.strictEqual(TW.isSurrogatePairAt(s, 1, 2), false, 'respects end bound');
  assert.strictEqual(TW.isSurrogatePairAt(s, 2, s.length), false);
}

// 6. fallbackGlyphWidth
assert.strictEqual(TW.fallbackGlyphWidth('A'.charCodeAt(0), 1, 14, 8), 8);
assert.strictEqual(TW.fallbackGlyphWidth('漢'.charCodeAt(0), 1, 14, 8), 14);
assert.strictEqual(TW.fallbackGlyphWidth(0xD83D, 2, 14, 8), 14, 'surrogate pair uses full fontSize');
assert.strictEqual(TW.fallbackGlyphWidth(0xFF71, 1, 14, 8), 8, 'halfwidth katakana uses spaceW');
assert.strictEqual(TW.fallbackGlyphWidth(0xFF21, 1, 14, 8), 14, 'fullwidth Latin uses fontSize');

// 7. scanNonCjkWordRun
{
  // Stops at space
  assert.strictEqual(TW.scanNonCjkWordRun('hello world', 1, 11), 5);
  // Stops at tab
  assert.strictEqual(TW.scanNonCjkWordRun('foo\tbar', 1, 7), 3);
  // Stops before breakable CJK char
  assert.strictEqual(TW.scanNonCjkWordRun('abc漢字', 1, 5), 3);
  // Attaches NO_BREAK_BEFORE CJK punctuation to preceding Latin word
  assert.strictEqual(TW.scanNonCjkWordRun('abc。次', 1, 5), 4);
  // Attaches CJK char following NO_BREAK_AFTER opening bracket
  assert.strictEqual(TW.scanNonCjkWordRun('(漢)次', 1, 4), 3);
  // Breaks after hyphen when followed by non-closing char
  assert.strictEqual(TW.scanNonCjkWordRun('foo-bar', 1, 7), 4);
  // Does not break after hyphen when followed by NO_BREAK_BEFORE char
  assert.strictEqual(TW.scanNonCjkWordRun('foo-) bar', 1, 9), 5);
}

console.log('text_wrap_test: ALL PASSED');
