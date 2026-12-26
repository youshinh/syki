// Unit tests for text_wrap.js (SykiTextWrap shared CJK/Kinsoku soft-wrap primitives).
const assert = require('node:assert/strict');
const TW = require('./text_wrap.js');

// 1. Exported API surface
assert.ok(TW.WIDE_CHARS instanceof RegExp, 'WIDE_CHARS must be a RegExp');
assert.ok(TW.NO_BREAK_BEFORE instanceof Set, 'NO_BREAK_BEFORE must be a Set');
assert.ok(TW.NO_BREAK_AFTER instanceof Set, 'NO_BREAK_AFTER must be a Set');
assert.strictEqual(typeof TW.isCombiningOrVariationCode, 'function');
assert.strictEqual(typeof TW.isCjkCode, 'function');
assert.strictEqual(typeof TW.isSurrogatePairAt, 'function');
assert.strictEqual(typeof TW.fallbackGlyphWidth, 'function');
assert.strictEqual(typeof TW.scanNonCjkWordRun, 'function');
assert.strictEqual(typeof TW.scanWrapSegment, 'function');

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
  // Stops before breakable astral CJK char
  assert.strictEqual(TW.scanNonCjkWordRun('hello𠮷野家', 1, 'hello𠮷野家'.length), 5);
  // Keeps combining mark attached after hyphen
  assert.strictEqual(TW.scanNonCjkWordRun('foo-\u0301bar', 1, 'foo-\u0301bar'.length), 'foo-\u0301bar'.length);
}

// 8. isCombiningOrVariationCode & NO_BREAK_BEFORE combining marks
assert.strictEqual(TW.isCombiningOrVariationCode(0x3099), true, 'combining dakuten U+3099');
assert.strictEqual(TW.isCombiningOrVariationCode(0x309A), true, 'combining handakuten U+309A');
assert.strictEqual(TW.isCombiningOrVariationCode(0xFE0F), true, 'variation selector U+FE0F');
assert.strictEqual(TW.isCombiningOrVariationCode(0xE0100), true, 'IVS U+E0100');
assert.strictEqual(TW.isCombiningOrVariationCode(0xE01EF), true, 'IVS U+E01EF');
assert.strictEqual(TW.isCombiningOrVariationCode(0x0301), true, 'combining acute U+0301');
assert.strictEqual(TW.isCombiningOrVariationCode(0x1AB0), true, 'combining diacritical extended');
assert.strictEqual(TW.isCombiningOrVariationCode(0x1DC0), true, 'combining diacritical supplement');
assert.strictEqual(TW.isCombiningOrVariationCode(0x20D0), true, 'combining marks for symbols');
assert.strictEqual(TW.isCombiningOrVariationCode(0xFE20), true, 'combining half marks');
assert.strictEqual(TW.isCombiningOrVariationCode('あ'.charCodeAt(0)), false);
assert.strictEqual(TW.isCombiningOrVariationCode(0x20BB7), false, 'astral CJK is not combining');
assert.strictEqual(TW.isCombiningOrVariationCode(0xD83D), false, 'lone high surrogate is not combining');
assert.strictEqual(TW.NO_BREAK_BEFORE.has('\u3099'), true);
assert.strictEqual(TW.NO_BREAK_BEFORE.has('\u309A'), true);

// 9. isCjkCode handles astral CJK and excludes U+3099 / U+309A
assert.strictEqual(TW.isCjkCode('𠮷'.codePointAt(0)), true, 'U+20BB7 (Ext B) is CJK');
assert.strictEqual(TW.isCjkCode('𠮟'.codePointAt(0)), true, 'U+20B9F (Ext B) is CJK');
assert.strictEqual(TW.isCjkCode(0x30000), true, 'TIP astral CJK is CJK');
assert.strictEqual(TW.isCjkCode(0x3099), false, 'U+3099 combining dakuten is not breakable CJK');
assert.strictEqual(TW.isCjkCode(0x309A), false, 'U+309A combining handakuten is not breakable CJK');
assert.strictEqual(TW.isCjkCode(0xD842), false, 'lone high surrogate is not CJK');

// 10. fallbackGlyphWidth returns 0 for combining marks and IVS
assert.strictEqual(TW.fallbackGlyphWidth(0x3099, 1, 14, 8), 0, 'combining dakuten is 0px');
assert.strictEqual(TW.fallbackGlyphWidth(0x309A, 1, 14, 8), 0, 'combining handakuten is 0px');
assert.strictEqual(TW.fallbackGlyphWidth(0xFE0F, 1, 14, 8), 0, 'variation selector is 0px');
assert.strictEqual(TW.fallbackGlyphWidth(0xE0100, 2, 14, 8), 0, 'astral IVS is 0px');
assert.strictEqual(TW.fallbackGlyphWidth(0x0301, 1, 14, 8), 0, 'combining acute is 0px');
assert.strictEqual(TW.fallbackGlyphWidth(0x20BB7, 2, 14, 8), 14, 'astral CJK uses fontSize');

// 11. scanWrapSegment
{
  function collectSegments(str) {
    const out = [];
    for (let i = 0; i < str.length; ) {
      const c = str.charCodeAt(i);
      if (c === 32 || c === 9) {
        out.push(str.charAt(i));
        i++;
        continue;
      }
      const end = TW.scanWrapSegment(str, i, str.length);
      out.push(str.slice(i, end));
      i = end;
    }
    return out;
  }

  assert.deepStrictEqual(collectSegments('hello𠮷野家'), ['hello', '𠮷', '野', '家']);
  assert.deepStrictEqual(collectSegments('あああ𠮷𠮟'), ['あ', 'あ', 'あ', '𠮷', '𠮟']);
  assert.deepStrictEqual(collectSegments('あああか\u3099い'), ['あ', 'あ', 'あ', 'か\u3099', 'い']);
  assert.deepStrictEqual(collectSegments('か\u3099き\u3099く\u3099け\u3099'), ['か\u3099', 'き\u3099', 'く\u3099', 'け\u3099']);
  assert.deepStrictEqual(collectSegments('あああ葛\u{E0100}い'), ['あ', 'あ', 'あ', '葛\u{E0100}', 'い']);
  assert.deepStrictEqual(collectSegments('あああ葛\u{E0100}abc'), ['あ', 'あ', 'あ', '葛\u{E0100}', 'abc']);
  assert.deepStrictEqual(collectSegments('「𠮷」次'), ['「𠮷」', '次']);
  assert.deepStrictEqual(collectSegments('「abc」次'), ['「abc」', '次']);
}

console.log('text_wrap_test: ALL PASSED');
