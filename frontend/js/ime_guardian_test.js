// Unit tests for ime_guardian.js: code-fence offset caching, binary-search parity,
// incremental edit shifting, cache invalidation on backtick/split/merge/complex edits,
// and isInsideCodeOrUrl / getRomajiSuggestion behavior.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { extractFunctionSource } = require('../../tests/helpers/source_extract.js');

global.window = global;
require('./ime_guardian.js');
require('./virtual_editor.js');
require('./tab_undo_history.js');
const {
  IMEGuardian,
  romajiToHiragana,
  planImeRetypeFallback,
  newImeKeyLog,
  resetImeKeyLog,
  imeKeyLogPush,
  englishRetypeCandidate,
  normalizeZenkakuCode,
  normalizeZenkakuMarkdownPrefix,
  isInLineCommentOrString,
  shouldSkipCodeZenkakuNormalization,
} = global;
const { LineBuffer } = global.VirtualEditor;
const TabUndoHistory = global.TabUndoHistory;

// Helper: verify cached guardian matches a fresh uncached guardian at every cursor offset.
function assertParityEverywhere(guardian, text, label) {
  const fresh = new IMEGuardian();
  for (let pos = 0; pos <= text.length; pos++) {
    assert.strictEqual(
      guardian.isInsideCodeBlock(text, pos),
      fresh.isInsideCodeBlock(text, pos),
      `${label}: isInsideCodeBlock mismatch at pos=${pos}`
    );
    assert.strictEqual(
      guardian.isInsideCodeOrUrl(text, pos),
      fresh.isInsideCodeOrUrl(text, pos),
      `${label}: isInsideCodeOrUrl mismatch at pos=${pos}`
    );
  }
}

(function fenceParityAndCacheHits() {
  const g = new IMEGuardian();
  assert.strictEqual(g.isInsideCodeBlock('', 0), false);
  assert.strictEqual(g.isInsideCodeBlock('hello', 0), false);
  assert.strictEqual(g.isInsideCodeBlock('hello', -1), false);
  assert.strictEqual(g.isInsideCodeBlock('hello', 5), false);

  const doc = 'intro\n```js\nconst a = 1;\n```\nout\n```\nopen block';
  // First fence: indices 6..9 (end=9). Second fence: indices 25..28 (end=28). Third fence: indices 33..36 (end=36).
  assert.strictEqual(g.isInsideCodeBlock(doc, 8), false, 'before end of opening fence');
  assert.strictEqual(g.isInsideCodeBlock(doc, 9), true, 'immediately after opening fence');
  assert.strictEqual(g.isInsideCodeBlock(doc, 27), true, 'inside closing fence');
  assert.strictEqual(g.isInsideCodeBlock(doc, 28), false, 'immediately after closing fence');
  assert.strictEqual(g.isInsideCodeBlock(doc, 35), false, 'before end of 3rd fence');
  assert.strictEqual(g.isInsideCodeBlock(doc, 36), true, 'after 3rd fence');
  assert.strictEqual(g.isInsideCodeBlock(doc, doc.length), true, 'end of unclosed fence');

  // Cache hit check: _fenceEnds array reference stays identical on repeated queries.
  const cachedEnds = g._fenceEnds;
  assert.deepStrictEqual(cachedEnds, [9, 28, 36]);
  assert.strictEqual(g.isInsideCodeBlock(doc, 15), true);
  assert.strictEqual(g.isInsideCodeOrUrl(doc, 15), true);
  assert.strictEqual(g._fenceEnds, cachedEnds, 'repeated queries reuse cached fence offsets');

  // Consecutive backticks (4 and 6)
  assertParityEverywhere(new IMEGuardian(), '````', '4 backticks');
  assertParityEverywhere(new IMEGuardian(), '``````', '6 backticks');
  assertParityEverywhere(new IMEGuardian(), 'a````b```c', 'mixed consecutive backticks');
})();

(function nonBacktickInsertionsShiftCachedOffsets() {
  const g = new IMEGuardian();
  let text = 'ab\n```\ncode\n```\nend';
  // Warm cache: fences at [6, 15]
  assert.strictEqual(g.isInsideCodeBlock(text, 7), true);
  const cachedEnds = g._fenceEnds;
  assert.deepStrictEqual(cachedEnds, [6, 15]);

  // 1. Insert before all fences (pos 1: 'XYZ')
  let next = text.slice(0, 1) + 'XYZ' + text.slice(1);
  assert.strictEqual(g.applySimpleEdit(next, 1, 0, 'XYZ'), true);
  assert.strictEqual(g._fenceText, next);
  assert.strictEqual(g._fenceEnds, cachedEnds, 'shifts in-place without rescanning');
  assert.deepStrictEqual(g._fenceEnds, [9, 18]);
  assertParityEverywhere(g, next, 'insert before fences');
  text = next;

  // 2. Insert between fences (pos 10: 'hello')
  next = text.slice(0, 10) + 'hello' + text.slice(10);
  assert.strictEqual(g.applySimpleEdit(next, 10, 0, 'hello'), true);
  assert.strictEqual(g._fenceEnds, cachedEnds);
  assert.deepStrictEqual(g._fenceEnds, [9, 23]);
  assertParityEverywhere(g, next, 'insert between fences');
  text = next;

  // 3. Insert after all fences (pos text.length: '!')
  next = text + '!';
  assert.strictEqual(g.applySimpleEdit(next, text.length, 0, '!'), true);
  assert.strictEqual(g._fenceEnds, cachedEnds);
  assert.deepStrictEqual(g._fenceEnds, [9, 23]);
  assertParityEverywhere(g, next, 'insert after fences');
  text = next;

  // 4. Insert immediately after an existing fence end (pos 9, right after ```)
  next = text.slice(0, 9) + 'ts' + text.slice(9);
  assert.strictEqual(g.applySimpleEdit(next, 9, 0, 'ts'), true);
  assert.strictEqual(g._fenceEnds, cachedEnds);
  assert.deepStrictEqual(g._fenceEnds, [9, 25]);
  assertParityEverywhere(g, next, 'insert immediately after fence');
})();

(function nonBacktickDeletionsShiftCachedOffsets() {
  const g = new IMEGuardian();
  let text = 'hello\n```\nbody\n```\ntail';
  assert.strictEqual(g.isInsideCodeBlock(text, 10), true);
  const cachedEnds = g._fenceEnds;
  assert.deepStrictEqual(cachedEnds, [9, 18]);

  // Delete before fences (delete 'll' at pos 2, count 2)
  let next = text.slice(0, 2) + text.slice(4);
  assert.strictEqual(g.applySimpleEdit(next, 2, 2, ''), true);
  assert.strictEqual(g._fenceEnds, cachedEnds);
  assert.deepStrictEqual(g._fenceEnds, [7, 16]);
  assertParityEverywhere(g, next, 'delete before fences');
  text = next;

  // Delete between fences (delete 'bo' at pos 8, count 2)
  next = text.slice(0, 8) + text.slice(10);
  assert.strictEqual(g.applySimpleEdit(next, 8, 2, ''), true);
  assert.strictEqual(g._fenceEnds, cachedEnds);
  assert.deepStrictEqual(g._fenceEnds, [7, 14]);
  assertParityEverywhere(g, next, 'delete between fences');
  text = next;

  // Delete after fences (delete 'ai' at pos 16, count 2)
  next = text.slice(0, 16) + text.slice(18);
  assert.strictEqual(g.applySimpleEdit(next, 16, 2, ''), true);
  assert.strictEqual(g._fenceEnds, cachedEnds);
  assert.deepStrictEqual(g._fenceEnds, [7, 14]);
  assertParityEverywhere(g, next, 'delete after fences');
})();

(function backtickInsertionsAndFenceDeletionsInvalidateCache() {
  const g = new IMEGuardian();
  const base = 'abc\n``\nkonnichiwa';
  assert.strictEqual(g.isInsideCodeBlock(base, base.length), false);

  // Inserting a backtick turns `` into ```
  const withFence = base.slice(0, 6) + '`' + base.slice(6);
  assert.strictEqual(g.applySimpleEdit(withFence, 6, 0, '`'), false, 'backtick insert invalidates');
  assert.strictEqual(g._fenceEnds, null);
  assert.strictEqual(g.isInsideCodeBlock(withFence, withFence.length), true);
  assertParityEverywhere(g, withFence, 'after backtick insert');

  // Deleting a backtick breaks the ``` fence
  const fenceBroken = withFence.slice(0, 5) + withFence.slice(6);
  assert.strictEqual(g.applySimpleEdit(fenceBroken, 5, 1, ''), false, 'backtick delete invalidates');
  assert.strictEqual(g._fenceEnds, null);
  assert.strictEqual(g.isInsideCodeBlock(fenceBroken, fenceBroken.length), false);
  assertParityEverywhere(g, fenceBroken, 'after fence deletion');
})();

(function insertingBetweenBackticksOfFenceInvalidatesCache() {
  const g = new IMEGuardian();
  const base = 'pre\n```\ncode';
  // Fence is at indices 4, 5, 6 (end=7)
  assert.strictEqual(g.isInsideCodeBlock(base, base.length), true);
  assert.deepStrictEqual(g._fenceEnds, [7]);

  // Insert 'x' strictly between 1st and 2nd backtick (pos 5)
  const split1 = base.slice(0, 5) + 'x' + base.slice(5);
  assert.strictEqual(g.applySimpleEdit(split1, 5, 0, 'x'), false, 'split at pos 5 must invalidate');
  assert.strictEqual(g._fenceEnds, null);
  assert.strictEqual(g.isInsideCodeBlock(split1, split1.length), false);
  assertParityEverywhere(g, split1, 'split fence between 1st and 2nd backtick');

  // Warm cache again and insert 'x' between 2nd and 3rd backtick (pos 6)
  assert.strictEqual(g.isInsideCodeBlock(base, base.length), true);
  const split2 = base.slice(0, 6) + 'x' + base.slice(6);
  assert.strictEqual(g.applySimpleEdit(split2, 6, 0, 'x'), false, 'split at pos 6 must invalidate');
  assert.strictEqual(g._fenceEnds, null);
  assert.strictEqual(g.isInsideCodeBlock(split2, split2.length), false);
  assertParityEverywhere(g, split2, 'split fence between 2nd and 3rd backtick');
})();

(function deletingBetweenBackticksMergingIntoFenceInvalidatesCache() {
  const g = new IMEGuardian();
  const base = 'pre\n``x`\ncode';
  assert.strictEqual(g.isInsideCodeBlock(base, base.length), false);

  // Delete 'x' at pos 6, merging `` and ` into ```
  const merged = base.slice(0, 6) + base.slice(7);
  assert.strictEqual(g.applySimpleEdit(merged, 6, 1, ''), false, 'merge across backticks must invalidate');
  assert.strictEqual(g._fenceEnds, null);
  assert.strictEqual(g.isInsideCodeBlock(merged, merged.length), true);
  assertParityEverywhere(g, merged, 'delete merges backticks into fence');
})();

(function complexAndInvalidEditsInvalidateSafely() {
  const g = new IMEGuardian();
  const base = 'hello\n```\nworld';
  assert.strictEqual(g.isInsideCodeBlock(base, base.length), true);

  // Simultaneous delete + insert (selection replacement)
  const replaced = 'hi\n```\nworld';
  assert.strictEqual(g.applySimpleEdit(replaced, 0, 5, 'hi'), false);
  assert.strictEqual(g._fenceEnds, null);
  assert.strictEqual(g.isInsideCodeBlock(replaced, replaced.length), true);

  // Mismatched inserted text
  const mismatch = 'hi\n```\nworld!';
  assert.strictEqual(g.applySimpleEdit(mismatch, replaced.length, 0, '?'), false);
  assert.strictEqual(g._fenceEnds, null);

  // reset() clears fence cache
  assert.strictEqual(g.isInsideCodeBlock(base, base.length), true);
  g.reset();
  assert.strictEqual(g._fenceText, null);
  assert.strictEqual(g._fenceEnds, null);
})();

(function romajiSuggestionRespectsCachedFencesAndInlineCodeAndUrls() {
  const g = new IMEGuardian();

  // Outside code block: romaji suggestion offered
  const plain = '```\ncode\n```\nkonnichiwa';
  const sug = g.getRomajiSuggestion(plain, plain.length, true);
  assert.ok(sug, 'should suggest hiragana outside code block');
  assert.strictEqual(sug.hiragana, 'こんにちわ');

  // Inside code block: suppressed
  const inBlock = '```\nkonnichiwa';
  assert.strictEqual(g.getRomajiSuggestion(inBlock, inBlock.length, true), null);

  // Inside inline code: suppressed
  const inInline = '`konnichiwa';
  assert.strictEqual(g.getRomajiSuggestion(inInline, inInline.length, true), null);

  // Inside URL: suppressed
  const inUrl = 'https://example.com/konnichiwa';
  assert.strictEqual(g.getRomajiSuggestion(inUrl, inUrl.length, true), null);
})();

(function planImeRetypeFallbackCases() {
  // Matching romaji at start, middle, and end of text with caret right after it
  assert.deepStrictEqual(
    planImeRetypeFallback('konnichiwa', 0, 'konnichiwa', 10),
    { start: 0, end: 10 },
    'matching romaji at start'
  );
  assert.deepStrictEqual(
    planImeRetypeFallback('hello konnichiwa world', 6, 'konnichiwa', 16),
    { start: 6, end: 16 },
    'matching romaji in middle'
  );
  assert.deepStrictEqual(
    planImeRetypeFallback('prefix nihongo', 7, 'nihongo', 14),
    { start: 7, end: 14 },
    'matching romaji at end'
  );

  // Empty insertion at cursor (OS keys never arrived, caret stayed at pos)
  assert.deepStrictEqual(
    planImeRetypeFallback('prefix ', 7, 'nihongo', 7),
    { start: 7, end: 7 },
    'keys never arrived at end'
  );
  assert.deepStrictEqual(
    planImeRetypeFallback('hello  world', 6, 'konnichiwa', 6),
    { start: 6, end: 6 },
    'keys never arrived in middle'
  );
  assert.deepStrictEqual(
    planImeRetypeFallback('abc', 2, '', 2),
    { start: 2, end: 2 },
    'empty romaji at cursor'
  );

  // User-modified text or moved caret: leave alone (return null)
  assert.strictEqual(
    planImeRetypeFallback('hello something world', 6, 'konnichiwa', 16),
    null,
    'different text of same length at pos'
  );
  assert.strictEqual(
    planImeRetypeFallback('hello konnichiwa!', 6, 'konnichiwa', 17),
    null,
    'user typed extra characters after romaji'
  );
  assert.strictEqual(
    planImeRetypeFallback('hello konnichiwa world', 6, 'konnichiwa', 12),
    null,
    'matching romaji present but caret moved elsewhere'
  );
  assert.strictEqual(
    planImeRetypeFallback('prefix ', 7, 'nihongo', 3),
    null,
    'caret moved away from pos when keys never arrived'
  );
})();

(function romajiToHiraganaCases() {
  assert.strictEqual(romajiToHiragana('konnichiha'), 'こんにちは');
  assert.strictEqual(romajiToHiragana('konnichiwa'), 'こんにちわ');
  assert.strictEqual(romajiToHiragana('gakkou'), 'がっこう');
  assert.strictEqual(romajiToHiragana('kitte'), 'きって');
  assert.strictEqual(romajiToHiragana('shashin'), 'しゃしん');
  assert.strictEqual(romajiToHiragana('chotto'), 'ちょっと');
  assert.strictEqual(romajiToHiragana('tsukue'), 'つくえ');
  assert.strictEqual(romajiToHiragana('ryokou'), 'りょこう');
  assert.strictEqual(romajiToHiragana('nihon'), 'にほん');
  assert.strictEqual(romajiToHiragana("kin'en"), 'きんえん');
  assert.strictEqual(romajiToHiragana('ra-men'), 'らーめん');
  assert.strictEqual(romajiToHiragana('TOKYO'), 'ときょ');
  assert.strictEqual(romajiToHiragana('hello'), 'へっlお');
  assert.strictEqual(romajiToHiragana(''), '');
})();

(function isLikelyJapaneseRomajiCases() {
  const g = new IMEGuardian();
  assert.strictEqual(g.isLikelyJapaneseRomaji('konnichiwa'), true);
  assert.strictEqual(g.isLikelyJapaneseRomaji('arigatou'), true);
  assert.strictEqual(g.isLikelyJapaneseRomaji('shinkansen'), true);
  assert.strictEqual(g.isLikelyJapaneseRomaji('gakkou'), true);
  assert.strictEqual(g.isLikelyJapaneseRomaji('ryokou'), true);

  // Too short or empty
  assert.strictEqual(g.isLikelyJapaneseRomaji(''), false);
  assert.strictEqual(g.isLikelyJapaneseRomaji('ka'), false);

  // English words and prefixes shielded
  assert.strictEqual(g.isLikelyJapaneseRomaji('the'), false);
  assert.strictEqual(g.isLikelyJapaneseRomaji('return'), false);
  assert.strictEqual(g.isLikelyJapaneseRomaji('component'), false);
  assert.strictEqual(g.isLikelyJapaneseRomaji('make'), false);

  // Unconvertible ASCII letters / illegal consonant clusters / low vowel density
  assert.strictEqual(g.isLikelyJapaneseRomaji('hello'), false);
  assert.strictEqual(g.isLikelyJapaneseRomaji('strict'), false);
  assert.strictEqual(g.isLikelyJapaneseRomaji('kraft'), false);
  assert.strictEqual(g.isLikelyJapaneseRomaji('nnk'), false);
})();

(function normalizeZenkakuCodeCases() {
  assert.strictEqual(normalizeZenkakuCode(''), '');
  assert.strictEqual(normalizeZenkakuCode(null), null);
  assert.strictEqual(normalizeZenkakuCode('（１＋２）；'), '(1+2);');
  assert.strictEqual(normalizeZenkakuCode('　'), ' ');
  assert.strictEqual(normalizeZenkakuCode('“hello”'), '"hello"');
  assert.strictEqual(normalizeZenkakuCode('‘x’'), "'x'");
  assert.strictEqual(normalizeZenkakuCode('￥¥'), '\\\\');
  assert.strictEqual(normalizeZenkakuCode('〜'), '~');
  assert.strictEqual(normalizeZenkakuCode('日本語そのまま'), '日本語そのまま');
})();

(function normalizeZenkakuMarkdownPrefixCases() {
  assert.strictEqual(normalizeZenkakuMarkdownPrefix(''), '');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix(null), null);

  // Requirement 1: Japanese ellipses and triple middle-dots must NOT become code fences
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('…'), '…');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('……'), '……');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('  ……'), '  ……');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('・・・'), '・・・');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('  ・・・js'), '  ・・・js');

  // Remaining code fence triggers still work
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('｀｀｀'), '```');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('  ｀｀｀ｊｓ'), '  ```js');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix("'''py"), '```py');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('"""ts'), '```ts');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('@@@rust'), '```rust');

  // Requirement 2: Ordered lists require explicit trailing whitespace (preserve decimals)
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('1.'), '1.');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('１．'), '１．');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('  １．'), '  １．');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('12.'), '12.');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('１． '), '1. ');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('１．　'), '1. ');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix(' １． '), ' 1. ');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('1.　'), '1. ');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('  １２．\t'), '  12. ');

  // Other Markdown prefix triggers remain intact
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('＃＃ '), '## ');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('##　'), '## ');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('＃　見出し'), '# 見出し');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('・ '), '- ');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('-　'), '- ');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('＞'), '> ');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('>　'), '> ');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('｜a｜b｜'), '|a|b|');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('ーーー'), '---');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('- ［ ］'), '- [ ] ');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('- ［ｘ］todo'), '- [x] todo');

  // Single-commit unordered lists, ordered lists, blockquotes, and full-width task lists with trailing text
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('・ 項目'), '- 項目');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('－　項目'), '- 項目');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('  ＊　項目'), '  - 項目');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('-　項目'), '- 項目');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('*　項目'), '* 項目');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('１．　項目'), '1. 項目');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('１． 項目'), '1. 項目');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('1.　項目'), '1. 項目');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('  １２．\t項目'), '  12. 項目');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('＞　引用'), '> 引用');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('＞ 引用'), '> 引用');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('>　引用'), '> 引用');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('  ＞　引用'), '  > 引用');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('－　［ｘ］　タスク'), '- [x] タスク');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('－　［　］　タスク'), '- [ ] タスク');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('・　［Ｘ］タスク'), '- [x] タスク');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('-　［ｘ］　タスク'), '- [x] タスク');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('  －　［ ］　タスク'), '  - [ ] タスク');

  // Non-list / non-quote Japanese prose guards
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('・項目'), '・項目');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('１．５'), '１．５');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('＞5'), '＞5');
  assert.strictEqual(normalizeZenkakuMarkdownPrefix('＞引用'), '＞引用');
})();

(function imeKeyLogAndEnglishRetypeCases() {
  const log = newImeKeyLog();
  assert.deepStrictEqual(log, { text: '', valid: true, spaced: false });

  // Basic key sequence + Shift + ignored keys + trailing Space
  imeKeyLogPush(log, { code: 'ShiftLeft', shiftKey: true });
  imeKeyLogPush(log, { code: 'KeyH', shiftKey: true });
  imeKeyLogPush(log, { code: 'KeyE' });
  imeKeyLogPush(log, { code: 'KeyL' });
  imeKeyLogPush(log, { code: 'KeyL' });
  imeKeyLogPush(log, { code: 'KeyO' });
  imeKeyLogPush(log, { code: 'Space' });
  imeKeyLogPush(log, { code: 'Enter' });
  assert.strictEqual(log.valid, true);
  assert.strictEqual(log.spaced, true);
  assert.strictEqual(log.text, 'Hello');

  // Typing after Space invalidates
  imeKeyLogPush(log, { code: 'KeyW' });
  assert.strictEqual(log.valid, false);

  // Reset restores clean state
  resetImeKeyLog(log);
  assert.deepStrictEqual(log, { text: '', valid: true, spaced: false });

  // CapsLock toggles case; modifier keys invalidate; leading Space invalidates
  imeKeyLogPush(log, { code: 'KeyA', capsLock: true, shiftKey: false });
  imeKeyLogPush(log, { code: 'KeyB', getModifierState: (m) => m === 'CapsLock', shiftKey: true });
  assert.strictEqual(log.text, 'Ab');
  imeKeyLogPush(log, { code: 'KeyC', ctrlKey: true });
  assert.strictEqual(log.valid, false);

  resetImeKeyLog(log);
  imeKeyLogPush(log, { code: 'Space' });
  assert.strictEqual(log.valid, false);

  resetImeKeyLog(log);
  imeKeyLogPush(log, { code: 'Digit1' });
  assert.strictEqual(log.valid, false);

  // englishRetypeCandidate cases
  assert.strictEqual(englishRetypeCandidate('hello', 'へっlお'), 'hello');
  assert.strictEqual(englishRetypeCandidate('Hello', 'へっlお'), 'Hello');
  assert.strictEqual(englishRetypeCandidate('abc', 'あbc'), null, 'too short (< 4)');
  assert.strictEqual(englishRetypeCandidate('a'.repeat(33), 'あ'), null, 'too long (> 32)');
  assert.strictEqual(englishRetypeCandidate('hi12', 'ひ12'), null, 'non-alpha keys');
  assert.strictEqual(englishRetypeCandidate('hello', 'hello'), null, 'already ASCII');
  assert.strictEqual(englishRetypeCandidate('hello', ''), null, 'empty committed');
  assert.strictEqual(englishRetypeCandidate('make', 'まけ'), null, 'fully converts as romaji');
})();

(function lexicalCodeGuardCases() {
  // Single-line comments
  assert.strictEqual(isInLineCommentOrString('// comment'), true);
  assert.strictEqual(isInLineCommentOrString('const x = 1; // '), true);
  assert.strictEqual(isInLineCommentOrString('# python comment'), true);
  assert.strictEqual(isInLineCommentOrString('SELECT 1 -- sql'), true);

  // Unclosed vs closed strings and escaped quotes
  assert.strictEqual(isInLineCommentOrString('const s = "hello'), true);
  assert.strictEqual(isInLineCommentOrString('const s = "hello\\"'), true);
  assert.strictEqual(isInLineCommentOrString('const s = "hello" + '), false);
  assert.strictEqual(isInLineCommentOrString("const s = 'hello"), true);
  assert.strictEqual(isInLineCommentOrString('const s = `template'), true);
  assert.strictEqual(isInLineCommentOrString('const s = `template', { allowBacktickQuote: false }), false);
  assert.strictEqual(isInLineCommentOrString('const s = "not // a comment" + '), false);

  // shouldSkipCodeZenkakuNormalization
  assert.strictEqual(shouldSkipCodeZenkakuNormalization('// ', '注意（重要）'), true);
  assert.strictEqual(shouldSkipCodeZenkakuNormalization('// ', '（１）'), true);
  assert.strictEqual(shouldSkipCodeZenkakuNormalization('# ', '（１）'), true);
  assert.strictEqual(shouldSkipCodeZenkakuNormalization('-- ', '（１）'), true);
  assert.strictEqual(shouldSkipCodeZenkakuNormalization('const s = "', '完了！'), true);
  assert.strictEqual(shouldSkipCodeZenkakuNormalization('const s = "', '！"'), true);
  assert.strictEqual(shouldSkipCodeZenkakuNormalization('', '// ！'), true);
  assert.strictEqual(shouldSkipCodeZenkakuNormalization('const x = ', '日本語（１）'), true);
  assert.strictEqual(shouldSkipCodeZenkakuNormalization('const x = ', '（１）'), false);
  assert.strictEqual(shouldSkipCodeZenkakuNormalization('const x = "ok" + ', '１'), false);
})();

(function versionedLineBufferApplySimpleEditCases() {
  const g = new IMEGuardian();
  const buf = new LineBuffer('ab\n```\ncode\n```\nend');

  // Spy on LineBuffer.getValue to guarantee it is NEVER invoked
  let getValueCalls = 0;
  buf.getValue = function () {
    getValueCalls++;
    throw new Error('LineBuffer.getValue() must not be called');
  };

  const readBufferText = (b) => b.lines.join('\n');

  // Warm cache directly from LineBuffer without calling getValue()
  assert.strictEqual(g.isInsideCodeBlock(buf, 7), true);
  assert.strictEqual(getValueCalls, 0);
  const cachedEnds = g._fenceEnds;
  assert.deepStrictEqual(cachedEnds, [6, 15]);
  assert.strictEqual(g._fenceBuffer, buf);
  assert.strictEqual(g._fenceVersion, buf.version);

  // Repeated query is an O(log F) cache hit
  assert.strictEqual(g.isInsideCodeBlock(buf, 15), false);
  assert.strictEqual(g._fenceEnds, cachedEnds);
  assert.strictEqual(getValueCalls, 0);

  // 1. Insert before fences
  buf.replaceRange(1, 1, 'XYZ');
  assert.strictEqual(g.applySimpleEdit(buf, 1, '', 'XYZ', buf.version), true);
  assert.strictEqual(g._fenceEnds, cachedEnds, 'shifts in-place without rescanning');
  assert.deepStrictEqual(g._fenceEnds, [9, 18]);
  assert.strictEqual(g._fenceVersion, buf.version);
  assert.strictEqual(g.isInsideCodeBlock(buf, 9), true);
  assert.strictEqual(g.isInsideCodeBlock(buf, 18), false);
  assert.strictEqual(getValueCalls, 0);

  // 2. Insert between fences (including newline)
  buf.replaceRange(10, 10, 'hello\n');
  assert.strictEqual(g.applySimpleEdit(buf, 10, '', 'hello\n', buf.version), true);
  assert.strictEqual(g._fenceEnds, cachedEnds);
  assert.deepStrictEqual(g._fenceEnds, [9, 24]);
  assert.strictEqual(getValueCalls, 0);

  // 3. Delete before fences
  const removed = buf.slice(1, 4);
  buf.replaceRange(1, 4, '');
  assert.strictEqual(g.applySimpleEdit(buf, 1, removed, '', buf.version), true);
  assert.strictEqual(g._fenceEnds, cachedEnds);
  assert.deepStrictEqual(g._fenceEnds, [6, 21]);
  assert.strictEqual(getValueCalls, 0);

  // Verify full parity against fresh string guardian
  const snapshot = readBufferText(buf);
  const fresh = new IMEGuardian();
  for (let pos = 0; pos <= snapshot.length; pos++) {
    assert.strictEqual(g.isInsideCodeBlock(buf, pos), fresh.isInsideCodeBlock(snapshot, pos));
  }
  assert.strictEqual(getValueCalls, 0);

  // 4. Backtick insertion invalidates cleanly and next query rescans without getValue()
  buf.replaceRange(0, 0, '`');
  assert.strictEqual(g.applySimpleEdit(buf, 0, '', '`', buf.version), false);
  assert.strictEqual(g._fenceEnds, null);
  assert.strictEqual(g.isInsideCodeBlock(buf, 7), true);
  assert.strictEqual(getValueCalls, 0);

  // 5. Version gap invalidates safely
  buf.replaceRange(0, 0, 'a'); // skipped
  buf.replaceRange(0, 0, 'b'); // version jumped by 2
  assert.strictEqual(g.applySimpleEdit(buf, 0, '', 'b', buf.version), false);
  assert.strictEqual(g._fenceEnds, null);
  assert.strictEqual(getValueCalls, 0);
})();

(function appIntegrationTwoStepUndoAndVirtualEditorSync() {
  const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

  function extractListenerBlock(src, marker) {
    const start = src.indexOf(marker);
    assert.ok(start !== -1, `Could not find ${marker} in app.js`);
    const lineStart = src.lastIndexOf('\n', start) + 1;
    const indent = src.slice(lineStart, start);
    const closeMarker = `\n${indent}});`;
    const end = src.indexOf(closeMarker, start);
    assert.ok(end !== -1, `Could not find end of ${marker}`);
    return src.slice(start, end + closeMarker.length);
  }

  const syncFnSrc = extractFunctionSource(appSrc, 'function syncCodeBlockIMEModeNow(editor)');
  const guardFnSrc = extractFunctionSource(appSrc, 'function handleZenkakuGuardOnCompositionEnd(editor, committedData)');
  const cacheFnSrc = extractFunctionSource(appSrc, 'function updateImeGuardianFenceCacheOnInput(editor, e)');
  const commitImeFnSrc = extractFunctionSource(appSrc, 'function commitImeComposition(editor, tabId, scrollTop, e, offerRetype)');
  const primaryCompEndSrc = extractListenerBlock(appSrc, "editorEl.addEventListener('compositionend', (e) => {");
  const secondaryCompEndSrc = extractListenerBlock(appSrc, "editorSecondary.addEventListener('compositionend', (e) => {");

  function makeMockEditor(initial) {
    const listeners = new Map();
    const ed = {
      value: initial,
      selectionStart: initial.length,
      selectionEnd: initial.length,
      setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, ev) {
        for (const fn of (listeners.get(type) || [])) fn(ev);
      },
    };
    return ed;
  }

  const editorEl = makeMockEditor('');
  const editorSecondary = makeMockEditor('');
  const tabUndoHistory = TabUndoHistory.createManager({ coalesceMs: 600 });
  tabUndoHistory.syncBaseline('tab-1', '');
  tabUndoHistory.syncBaseline('tab-2', '');

  const guardian = new IMEGuardian();
  let onEditorInputCalls = 0;
  const offerRetypeCalls = [];
  const setImeModeCalls = [];

  const ctx = vm.createContext({
    config: { general: { imeGuardian: true } },
    platformCapabilities: { nativeImeSwitch: true },
    window: { backend: { setIMEMode(v) { setImeModeCalls.push(v); } } },
    lastInCodeBlock: false,
    isComposing: false,
    suppressAutoHistoryDepth: 0,
    cachedPrimaryScrollTop: 0,
    cachedSecondaryScrollTop: 0,
    activeTabId: 'tab-1',
    secondaryTabId: 'tab-2',
    pendingCompositionSnap: new WeakMap(),
    tabUndoHistory,
    agentBridge: null,
    editorEl,
    editorSecondary,
    imeGuardianInstance: guardian,
    getImeGuardian: () => guardian,
    getActiveEditor: () => editorEl,
    getTab: (id) => ({ id }),
    normalizeZenkakuCode,
    normalizeZenkakuMarkdownPrefix,
    shouldSkipCodeZenkakuNormalization,
    offerEnglishRetype(data) { offerRetypeCalls.push(data); },
    triggerCursorAuraDebounced() {},
    onEditorInput() { onEditorInputCalls++; },
    replaceRangeWithUndo(ed, from, to, text) {
      ed.value = ed.value.slice(0, from) + text + ed.value.slice(to);
      ed.setSelectionRange(from + text.length, from + text.length);
    },
  });

  vm.runInContext(
    `${syncFnSrc}\n${guardFnSrc}\n${cacheFnSrc}\n${commitImeFnSrc}\n${primaryCompEndSrc}\n${secondaryCompEndSrc}`,
    ctx
  );

  // 1. Two-step undo in primary editor on Zenkaku prefix rewrite (＃  -> # )
  ctx.pendingCompositionSnap.set(editorEl, { text: '', sel: { start: 0, end: 0 }, scrollTop: 0 });
  editorEl.value = '＃　';
  editorEl.setSelectionRange(2, 2);
  onEditorInputCalls = 0;
  editorEl.dispatch('compositionend', { data: '＃　' });
  assert.strictEqual(editorEl.value, '# ', 'primary editor rewrote ＃　 to # ');
  assert.strictEqual(onEditorInputCalls, 1, 'onEditorInput must be called once when guard rewrites');
  assert.deepStrictEqual(offerRetypeCalls, ['＃　'], 'primary compositionend invokes offerEnglishRetype');

  const pUndo1 = tabUndoHistory.undo('tab-1', editorEl.value);
  assert.ok(pUndo1, 'first Ctrl+Z must exist');
  assert.strictEqual(pUndo1.text, '＃　', 'first Ctrl+Z restores committed Japanese text');
  const pUndo2 = tabUndoHistory.undo('tab-1', pUndo1.text);
  assert.ok(pUndo2, 'second Ctrl+Z must exist');
  assert.strictEqual(pUndo2.text, '', 'second Ctrl+Z restores pre-composition text');

  // 2. Two-step undo in secondary editor on Zenkaku prefix rewrite (１．　 -> 1. )
  ctx.pendingCompositionSnap.set(editorSecondary, { text: '', sel: { start: 0, end: 0 }, scrollTop: 0 });
  editorSecondary.value = '１．　';
  editorSecondary.setSelectionRange(3, 3);
  onEditorInputCalls = 0;
  editorSecondary.dispatch('compositionend', { data: '１．　' });
  assert.strictEqual(editorSecondary.value, '1. ', 'secondary editor rewrote １．　 to 1. ');
  assert.strictEqual(onEditorInputCalls, 1, 'secondary onEditorInput must be called once when guard rewrites');
  assert.deepStrictEqual(offerRetypeCalls, ['＃　'], 'secondary compositionend must not invoke offerEnglishRetype');

  const sUndo1 = tabUndoHistory.undo('tab-2', editorSecondary.value);
  assert.ok(sUndo1, 'secondary first Ctrl+Z must exist');
  assert.strictEqual(sUndo1.text, '１．　', 'secondary first Ctrl+Z restores committed Japanese text');
  const sUndo2 = tabUndoHistory.undo('tab-2', sUndo1.text);
  assert.ok(sUndo2, 'secondary second Ctrl+Z must exist');
  assert.strictEqual(sUndo2.text, '', 'secondary second Ctrl+Z restores pre-composition text');

  // 2b. Fullwidth triple-backtick fences (bare, indented, with language) & inline backtick fallback on compositionend
  tabUndoHistory.syncBaseline('tab-1', '');
  ctx.pendingCompositionSnap.set(editorEl, { text: '', sel: { start: 0, end: 0 }, scrollTop: 0 });
  editorEl.value = '｀｀｀';
  editorEl.setSelectionRange(3, 3);
  onEditorInputCalls = 0;
  editorEl.dispatch('compositionend', { data: '｀｀｀' });
  assert.strictEqual(editorEl.value, '```', 'bare ｀｀｀ must normalize to ASCII code fence');
  assert.strictEqual(editorEl.selectionStart, 3);
  assert.strictEqual(editorEl.selectionEnd, 3);
  assert.strictEqual(onEditorInputCalls, 1, 'onEditorInput called once for bare ｀｀｀ fence');
  assert.strictEqual(guardian.isInsideCodeBlock(editorEl.value, editorEl.selectionStart), true, 'bare ｀｀｀ opens a code block');
  const fenceUndo1 = tabUndoHistory.undo('tab-1', editorEl.value);
  assert.ok(fenceUndo1, 'first Ctrl+Z must exist for bare ｀｀｀');
  assert.strictEqual(fenceUndo1.text, '｀｀｀', 'first Ctrl+Z restores committed ｀｀｀');
  const fenceUndo2 = tabUndoHistory.undo('tab-1', fenceUndo1.text);
  assert.ok(fenceUndo2, 'second Ctrl+Z must exist for bare ｀｀｀');
  assert.strictEqual(fenceUndo2.text, '', 'second Ctrl+Z restores pre-composition text');

  tabUndoHistory.syncBaseline('tab-1', '  ');
  ctx.pendingCompositionSnap.set(editorEl, { text: '  ', sel: { start: 2, end: 2 }, scrollTop: 0 });
  editorEl.value = '  ｀｀｀';
  editorEl.setSelectionRange(5, 5);
  onEditorInputCalls = 0;
  editorEl.dispatch('compositionend', { data: '｀｀｀' });
  assert.strictEqual(editorEl.value, '  ```', 'indented ｀｀｀ must normalize to indented ASCII code fence');
  assert.strictEqual(editorEl.selectionStart, 5);
  assert.strictEqual(onEditorInputCalls, 1);
  assert.strictEqual(guardian.isInsideCodeBlock(editorEl.value, editorEl.selectionStart), true, 'indented ｀｀｀ opens a code block');

  tabUndoHistory.syncBaseline('tab-1', '');
  ctx.pendingCompositionSnap.set(editorEl, { text: '', sel: { start: 0, end: 0 }, scrollTop: 0 });
  editorEl.value = '｀｀｀js';
  editorEl.setSelectionRange(5, 5);
  onEditorInputCalls = 0;
  editorEl.dispatch('compositionend', { data: '｀｀｀js' });
  assert.strictEqual(editorEl.value, '```js', '｀｀｀js must normalize to ```js code fence');
  assert.strictEqual(editorEl.selectionStart, 5);
  assert.strictEqual(onEditorInputCalls, 1);
  assert.strictEqual(guardian.isInsideCodeBlock(editorEl.value, editorEl.selectionStart), true, '｀｀｀js opens a code block');

  tabUndoHistory.syncBaseline('tab-1', 'foo');
  ctx.pendingCompositionSnap.set(editorEl, { text: 'foo', sel: { start: 3, end: 3 }, scrollTop: 0 });
  editorEl.value = 'foo｀';
  editorEl.setSelectionRange(4, 4);
  onEditorInputCalls = 0;
  editorEl.dispatch('compositionend', { data: '｀' });
  assert.strictEqual(editorEl.value, 'foo`', 'inline foo｀ must still convert trailing ｀ to ASCII backtick');
  assert.strictEqual(editorEl.selectionStart, 4);
  assert.strictEqual(onEditorInputCalls, 1);
  assert.strictEqual(guardian.isInsideCodeBlock(editorEl.value, editorEl.selectionStart), false, 'inline foo｀ must not open a code block');
  assert.strictEqual(guardian.isInsideCode(editorEl.value, editorEl.selectionStart), true, 'inline foo｀ enters inline code');

  // 2c. Combined prefix normalization + trailing full-width backtick in a single commit
  tabUndoHistory.syncBaseline('tab-1', '');
  ctx.pendingCompositionSnap.set(editorEl, { text: '', sel: { start: 0, end: 0 }, scrollTop: 0 });
  editorEl.value = '＃　｀';
  editorEl.setSelectionRange(3, 3);
  onEditorInputCalls = 0;
  editorEl.dispatch('compositionend', { data: '＃　｀' });
  assert.strictEqual(editorEl.value, '# `', '＃　｀ must normalize heading prefix and trailing ｀ in one commit');
  assert.strictEqual(editorEl.selectionStart, 3);
  assert.strictEqual(editorEl.selectionEnd, 3);
  assert.strictEqual(onEditorInputCalls, 1, 'combined ＃　｀ must call onEditorInput exactly once');
  const hTickUndo1 = tabUndoHistory.undo('tab-1', editorEl.value);
  assert.ok(hTickUndo1, 'first Ctrl+Z must exist for ＃　｀');
  assert.strictEqual(hTickUndo1.text, '＃　｀', 'first Ctrl+Z restores committed ＃　｀');
  const hTickUndo2 = tabUndoHistory.undo('tab-1', hTickUndo1.text);
  assert.ok(hTickUndo2, 'second Ctrl+Z must exist for ＃　｀');
  assert.strictEqual(hTickUndo2.text, '', 'second Ctrl+Z restores pre-composition text for ＃　｀');

  tabUndoHistory.syncBaseline('tab-1', '');
  ctx.pendingCompositionSnap.set(editorEl, { text: '', sel: { start: 0, end: 0 }, scrollTop: 0 });
  editorEl.value = '｜列｜｀';
  editorEl.setSelectionRange(4, 4);
  onEditorInputCalls = 0;
  editorEl.dispatch('compositionend', { data: '｜列｜｀' });
  assert.strictEqual(editorEl.value, '|列|`', '｜列｜｀ must normalize table pipes and trailing ｀ in one commit');
  assert.strictEqual(editorEl.selectionStart, 4);
  assert.strictEqual(editorEl.selectionEnd, 4);
  assert.strictEqual(onEditorInputCalls, 1, 'combined ｜列｜｀ must call onEditorInput exactly once');
  const tTickUndo1 = tabUndoHistory.undo('tab-1', editorEl.value);
  assert.ok(tTickUndo1, 'first Ctrl+Z must exist for ｜列｜｀');
  assert.strictEqual(tTickUndo1.text, '｜列｜｀', 'first Ctrl+Z restores committed ｜列｜｀');
  const tTickUndo2 = tabUndoHistory.undo('tab-1', tTickUndo1.text);
  assert.ok(tTickUndo2, 'second Ctrl+Z must exist for ｜列｜｀');
  assert.strictEqual(tTickUndo2.text, '', 'second Ctrl+Z restores pre-composition text for ｜列｜｀');

  tabUndoHistory.syncBaseline('tab-1', '');
  ctx.pendingCompositionSnap.set(editorEl, { text: '', sel: { start: 0, end: 0 }, scrollTop: 0 });
  editorEl.value = '－　［ｘ］　タスク';
  editorEl.setSelectionRange(editorEl.value.length, editorEl.value.length);
  onEditorInputCalls = 0;
  editorEl.dispatch('compositionend', { data: '－　［ｘ］　タスク' });
  assert.strictEqual(editorEl.value, '- [x] タスク', 'single-commit full-width task list must normalize in one pass');
  assert.strictEqual(editorEl.selectionStart, '- [x] タスク'.length);
  assert.strictEqual(onEditorInputCalls, 1, 'single-commit task list must call onEditorInput exactly once');

  // 3. Closing-fence check inside code block does NOT rewrite … or ・・・
  editorEl.value = '```js\n……';
  editorEl.setSelectionRange(editorEl.value.length, editorEl.value.length);
  assert.strictEqual(ctx.handleZenkakuGuardOnCompositionEnd(editorEl, '……'), false);
  assert.strictEqual(editorEl.value, '```js\n……');

  editorEl.value = '```js\n・・・';
  editorEl.setSelectionRange(editorEl.value.length, editorEl.value.length);
  assert.strictEqual(ctx.handleZenkakuGuardOnCompositionEnd(editorEl, '・・・'), false);
  assert.strictEqual(editorEl.value, '```js\n・・・');

  // 4. Lexical code guard preserves comments & strings, normalizes bare code tokens
  editorEl.value = '```js\n// 注意（重要）';
  editorEl.setSelectionRange(editorEl.value.length, editorEl.value.length);
  assert.strictEqual(ctx.handleZenkakuGuardOnCompositionEnd(editorEl, '注意（重要）'), false);
  assert.strictEqual(editorEl.value, '```js\n// 注意（重要）');

  editorEl.value = '```js\nconst s = "完了！"';
  editorEl.setSelectionRange(editorEl.value.length, editorEl.value.length);
  assert.strictEqual(ctx.handleZenkakuGuardOnCompositionEnd(editorEl, '完了！"'), false);
  assert.strictEqual(editorEl.value, '```js\nconst s = "完了！"');

  editorEl.value = '```py\n# （１）';
  editorEl.setSelectionRange(editorEl.value.length, editorEl.value.length);
  assert.strictEqual(ctx.handleZenkakuGuardOnCompositionEnd(editorEl, '（１）'), false);
  assert.strictEqual(editorEl.value, '```py\n# （１）');

  editorEl.value = '```js\nconst x = （１）';
  editorEl.setSelectionRange(editorEl.value.length, editorEl.value.length);
  assert.strictEqual(ctx.handleZenkakuGuardOnCompositionEnd(editorEl, '（１）'), true);
  assert.strictEqual(editorEl.value, '```js\nconst x = (1)');

  // 5. VirtualEditor delta cache + syncCodeBlockIMEModeNow without LineBuffer.getValue()
  const veBuffer = new LineBuffer('intro\n```js\nconst a = 1;\n```\ntail');
  let veGetValueCalls = 0;
  veBuffer.getValue = function () {
    veGetValueCalls++;
    throw new Error('syncCodeBlockIMEModeNow must not call LineBuffer.getValue()');
  };
  let lastEdit = null;
  const veEditor = {
    selectionStart: 12,
    selectionEnd: 12,
    get value() { return veBuffer.getValue(); },
    __sykiVirtualEditor: {
      buffer: veBuffer,
      getLastEdit: () => lastEdit,
    },
  };

  guardian.invalidateFenceCache();
  ctx.lastInCodeBlock = false;
  setImeModeCalls.length = 0;

  ctx.syncCodeBlockIMEModeNow(veEditor);
  assert.deepStrictEqual(setImeModeCalls, [false], 'detected inside code block via LineBuffer');
  assert.strictEqual(veGetValueCalls, 0);
  const veEndsRef = guardian._fenceEnds;
  assert.deepStrictEqual(veEndsRef, [9, 28]);

  // Simulate non-backtick typing before the fence: shifts cached fence offsets in-place
  veBuffer.replaceRange(0, 0, 'hi ');
  lastEdit = { pos: 0, removed: '', inserted: 'hi ', version: veBuffer.version };
  veEditor.selectionStart = 15;
  ctx.updateImeGuardianFenceCacheOnInput(veEditor, { inputType: 'insertText', data: 'hi ' });
  assert.strictEqual(guardian._fenceEnds, veEndsRef, 'shifted in-place via applySimpleEdit');
  assert.deepStrictEqual(guardian._fenceEnds, [12, 31]);

  ctx.syncCodeBlockIMEModeNow(veEditor);
  assert.strictEqual(veGetValueCalls, 0, 'zero LineBuffer.getValue() calls across edit + sync');

  // 6. IMEGuardian.isInsideCode on LineBuffer without calling LineBuffer.getValue()
  const inlineBuf = new LineBuffer('plain `code` text\n`open inline\n```\nfenced\n```');
  let inlineGetValueCalls = 0;
  inlineBuf.getValue = function () {
    inlineGetValueCalls++;
    throw new Error('isInsideCode must not call LineBuffer.getValue()');
  };
  guardian.invalidateFenceCache();
  assert.strictEqual(guardian.isInsideCode(inlineBuf, 5), false, 'before inline backtick');
  assert.strictEqual(guardian.isInsideCode(inlineBuf, 9), true, 'inside inline backtick pair');
  assert.strictEqual(guardian.isInsideCode(inlineBuf, 14), false, 'after closing inline backtick');
  assert.strictEqual(guardian.isInsideCode(inlineBuf, 18), false, 'start of next line col 0');
  assert.strictEqual(guardian.isInsideCode(inlineBuf, 24), true, 'inside unclosed inline backtick on line 2');
  assert.strictEqual(guardian.isInsideCode(inlineBuf, 38), true, 'inside fenced code block');
  assert.strictEqual(inlineGetValueCalls, 0, 'isInsideCode must never call LineBuffer.getValue()');

  // 7. VirtualEditor compositionstart/compositionend + handleZenkakuGuardOnCompositionEnd via recordDelta (zero getValue())
  const primaryCompStartSrc = extractListenerBlock(appSrc, "editorEl.addEventListener('compositionstart', () => {");
  const secondaryCompStartSrc = extractListenerBlock(appSrc, "editorSecondary.addEventListener('compositionstart', () => {");

  function makeMockVirtualEditor(initial) {
    const buf = new LineBuffer(initial);
    const listeners = new Map();
    let lastEditLocal = null;
    let lastEditConsumed = true;
    let getValueHits = 0;
    const origGetValue = buf.getValue.bind(buf);
    buf.getValue = function () {
      getValueHits++;
      return origGetValue();
    };
    const veObj = {
      buffer: buf,
      getLastEdit() {
        return lastEditLocal && lastEditLocal.version === buf.version ? lastEditLocal : null;
      },
      consumeLastEdit() {
        if (lastEditLocal && !lastEditConsumed && lastEditLocal.version === buf.version) {
          lastEditConsumed = true;
          return lastEditLocal;
        }
        return null;
      },
      applyEdit(start, end, replacement) {
        const prevSel = { start: ed.selectionStart, end: ed.selectionEnd };
        const removed = start < end ? buf.slice(start, end) : '';
        const res = buf.replaceRange(start, end, replacement);
        const caret = start + res.normText.length;
        ed.selectionStart = caret;
        ed.selectionEnd = caret;
        lastEditLocal = {
          pos: start,
          oldEnd: end,
          newEnd: caret,
          removed,
          inserted: res.normText,
          selBefore: prevSel,
          selAfter: { start: caret, end: caret },
          version: buf.version,
        };
        lastEditConsumed = false;
      },
    };
    const ed = {
      selectionStart: buf.totalLength,
      selectionEnd: buf.totalLength,
      __sykiVirtualEditor: veObj,
      get value() { return buf.getValue(); },
      setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, ev) {
        for (const fn of (listeners.get(type) || [])) fn(ev);
      },
      getValueHits: () => getValueHits,
      resetValueHits: () => { getValueHits = 0; },
      peekText: () => buf.lines.join('\n'),
    };
    return ed;
  }

  const vePrimary = makeMockVirtualEditor('hello ');
  const veSecondary = makeMockVirtualEditor('');
  const veUndo = TabUndoHistory.createManager({ coalesceMs: 600 });
  veUndo.syncBaseline('vtab-1', 'hello ');
  veUndo.syncBaseline('vtab-2', '');
  const veGuardian = new IMEGuardian();

  const veCtx = vm.createContext({
    config: { general: { imeGuardian: true } },
    platformCapabilities: { nativeImeSwitch: true },
    window: { backend: { setIMEMode() {} } },
    lastInCodeBlock: false,
    isComposing: false,
    suppressAutoHistoryDepth: 0,
    cachedPrimaryScrollTop: 0,
    cachedSecondaryScrollTop: 0,
    activeTabId: 'vtab-1',
    secondaryTabId: 'vtab-2',
    pendingCompositionSnap: new WeakMap(),
    pendingImeRetype: null,
    autocompleteTimer: null,
    tabUndoHistory: veUndo,
    agentBridge: null,
    editorEl: vePrimary,
    editorSecondary: veSecondary,
    imeGuardianInstance: veGuardian,
    getImeGuardian: () => veGuardian,
    getActiveEditor: () => vePrimary,
    getTab: (id) => ({ id }),
    normalizeZenkakuCode,
    normalizeZenkakuMarkdownPrefix,
    shouldSkipCodeZenkakuNormalization,
    clearGhostText() {},
    hideCursorAura() {},
    clearTimeout() {},
    offerEnglishRetype() {},
    triggerCursorAuraDebounced() {},
    onEditorInput() {},
    replaceRangeWithUndo(ed, from, to, text) {
      ed.__sykiVirtualEditor.applyEdit(from, to, text);
    },
  });

  vm.runInContext(
    `${commitImeFnSrc}\n${guardFnSrc}\n${primaryCompStartSrc}\n${primaryCompEndSrc}\n${secondaryCompStartSrc}\n${secondaryCompEndSrc}`,
    veCtx
  );

  // 7a. Normal Japanese commit in primary VirtualEditor: zero getValue() calls, atomic delta recorded
  vePrimary.resetValueHits();
  vePrimary.dispatch('compositionstart', {});
  vePrimary.__sykiVirtualEditor.applyEdit(6, 6, '日本語');
  vePrimary.dispatch('compositionend', { data: '日本語' });
  assert.strictEqual(vePrimary.getValueHits(), 0, 'primary normal IME commit must not call LineBuffer.getValue()');
  assert.strictEqual(vePrimary.peekText(), 'hello 日本語');
  const uPrim = veUndo.undo('vtab-1', vePrimary.peekText());
  assert.strictEqual(uPrim.text, 'hello ', 'primary IME commit undone via recordDelta');
  const rPrim = veUndo.redo('vtab-1', uPrim.text);
  assert.strictEqual(rPrim.text, 'hello 日本語', 'primary IME commit redone cleanly');

  // 7b. Zenkaku prefix rewrite in secondary VirtualEditor: two-step atomic undo with zero getValue() calls
  veSecondary.resetValueHits();
  veSecondary.dispatch('compositionstart', {});
  veSecondary.__sykiVirtualEditor.applyEdit(0, 0, '＃　');
  veSecondary.dispatch('compositionend', { data: '＃　' });
  assert.strictEqual(veSecondary.getValueHits(), 0, 'secondary Zenkaku IME commit + guard must not call LineBuffer.getValue()');
  assert.strictEqual(veSecondary.peekText(), '# ');
  const uSec1 = veUndo.undo('vtab-2', veSecondary.peekText());
  assert.strictEqual(uSec1.text, '＃　', 'first Ctrl+Z restores committed Zenkaku text');
  const uSec2 = veUndo.undo('vtab-2', uSec1.text);
  assert.strictEqual(uSec2.text, '', 'second Ctrl+Z restores pre-composition text');

  // 7b2. Bare ｀｀｀ fence rewrite in secondary VirtualEditor: zero getValue() calls + two-step undo + isInsideCodeBlock
  veSecondary.__sykiVirtualEditor.applyEdit(0, veSecondary.peekText().length, '');
  veUndo.syncBaseline('vtab-2', '');
  veSecondary.resetValueHits();
  veSecondary.dispatch('compositionstart', {});
  veSecondary.__sykiVirtualEditor.applyEdit(0, 0, '｀｀｀');
  veSecondary.dispatch('compositionend', { data: '｀｀｀' });
  assert.strictEqual(veSecondary.getValueHits(), 0, 'VirtualEditor ｀｀｀ commit + guard must not call LineBuffer.getValue()');
  assert.strictEqual(veSecondary.peekText(), '```', 'VirtualEditor bare ｀｀｀ normalizes to ```');
  assert.strictEqual(
    veGuardian.isInsideCodeBlock(veSecondary.__sykiVirtualEditor.buffer, veSecondary.selectionStart),
    true,
    'VirtualEditor bare ｀｀｀ enters fenced code block'
  );
  assert.strictEqual(veSecondary.getValueHits(), 0, 'isInsideCodeBlock after ｀｀｀ must not call LineBuffer.getValue()');
  const uFence1 = veUndo.undo('vtab-2', veSecondary.peekText());
  assert.strictEqual(uFence1.text, '｀｀｀', 'VirtualEditor first Ctrl+Z restores committed ｀｀｀');
  const uFence2 = veUndo.undo('vtab-2', uFence1.text);
  assert.strictEqual(uFence2.text, '', 'VirtualEditor second Ctrl+Z restores pre-composition text');

  // 7c. Empty/cancelled composition does not call getValue()
  vePrimary.resetValueHits();
  vePrimary.dispatch('compositionstart', {});
  vePrimary.__sykiVirtualEditor.applyEdit(9, 9, '');
  vePrimary.dispatch('compositionend', { data: '' });
  assert.strictEqual(vePrimary.getValueHits(), 0, 'cancelled IME composition must not call LineBuffer.getValue()');

  // 7d. Fallback when tabUndoHistory has no baseline yet: recordDelta returns false and falls back to record()
  veCtx.activeTabId = 'vtab-nobase';
  vePrimary.dispatch('compositionstart', {});
  vePrimary.__sykiVirtualEditor.applyEdit(9, 9, '追加');
  vePrimary.dispatch('compositionend', { data: '追加' });
  const uNoBase = veUndo.undo('vtab-nobase', vePrimary.peekText());
  assert.ok(uNoBase, 'fallback to record() must preserve undo when tab has no baseline yet');
  assert.strictEqual(uNoBase.text, 'hello 日本語', 'fallback undo restores pre-composition text');
})();

(function editorKeydownImeCompositionGuardCases() {
  const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

  function extractListenerBlock(src, marker) {
    const start = src.indexOf(marker);
    assert.ok(start !== -1, `Could not find ${marker} in app.js`);
    const lineStart = src.lastIndexOf('\n', start) + 1;
    const indent = src.slice(lineStart, start);
    const closeMarker = `\n${indent}});`;
    const end = src.indexOf(closeMarker, start);
    assert.ok(end !== -1, `Could not find end of ${marker}`);
    return src.slice(start, end + closeMarker.length);
  }

  const isImeComposingKeySrc = extractFunctionSource(appSrc, 'function isImeComposingKey(e)');
  const primaryKeydownSrc = extractListenerBlock(
    appSrc,
    "editorEl.addEventListener('keydown', (e) => {\n    hideCursorAura(false);"
  );
  const secondaryKeydownSrc = extractListenerBlock(
    appSrc,
    "editorSecondary.addEventListener('keydown', (e) => {"
  );

  function makeMockEditor() {
    const listeners = new Map();
    return {
      value: 'hello',
      selectionStart: 5,
      selectionEnd: 5,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, ev) {
        for (const fn of (listeners.get(type) || [])) fn(ev);
      },
    };
  }

  function makeKeyEvent(overrides) {
    const ev = Object.assign({
      key: '',
      code: '',
      keyCode: 0,
      isComposing: false,
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
    }, overrides);
    return ev;
  }

  const editorEl = makeMockEditor();
  const editorSecondary = makeMockEditor();
  const calls = {
    hideCursorAura: 0,
    undoRedo: 0,
    smartKeydown: 0,
    applyTabIndent: [],
    acceptGhostSuggestion: 0,
    acceptGhostWord: 0,
  };
  function resetCalls() {
    calls.hideCursorAura = 0;
    calls.undoRedo = 0;
    calls.smartKeydown = 0;
    calls.applyTabIndent = [];
    calls.acceptGhostSuggestion = 0;
    calls.acceptGhostWord = 0;
  }

  const ctx = vm.createContext({
    window: {},
    editorEl,
    editorSecondary,
    isComposing: false,
    ghostSuggestion: null,
    activeImeSuggestion: null,
    ghostTargetCursor: 5,
    hideCursorAura() { calls.hideCursorAura++; },
    handleUndoRedoKeydown() { calls.undoRedo++; return false; },
    handleEditorSmartKeydown() { calls.smartKeydown++; return false; },
    applyTabIndent(ed, e) {
      e.preventDefault();
      calls.applyTabIndent.push(ed);
    },
    acceptGhostSuggestion() { calls.acceptGhostSuggestion++; return true; },
    acceptGhostWord() { calls.acceptGhostWord++; return true; },
  });

  vm.runInContext(`${isImeComposingKeySrc}\n${primaryKeydownSrc}\n${secondaryKeydownSrc}`, ctx);

  // --- 6 IME composition scenarios: must NOT intercept ---

  // 1. Primary #editor: Tab with e.isComposing: true
  resetCalls();
  ctx.isComposing = false;
  ctx.ghostSuggestion = 'world';
  ctx.activeImeSuggestion = null;
  let ev = makeKeyEvent({ key: 'Tab', code: 'Tab', keyCode: 9, isComposing: true });
  editorEl.dispatch('keydown', ev);
  assert.strictEqual(ev.defaultPrevented, false, 'primary Tab during e.isComposing must not preventDefault');
  assert.strictEqual(ev.propagationStopped, false, 'primary Tab during e.isComposing must not stopPropagation');
  assert.strictEqual(calls.applyTabIndent.length, 0, 'primary Tab during e.isComposing must not indent');
  assert.strictEqual(calls.acceptGhostSuggestion, 0, 'primary Tab during e.isComposing must not accept ghost');

  // 2. Primary #editor: VK_PROCESSKEY Tab (key: 'Process', code: 'Tab', keyCode: 229, isComposing: false)
  resetCalls();
  ctx.isComposing = false;
  ctx.ghostSuggestion = 'world';
  ev = makeKeyEvent({ key: 'Process', code: 'Tab', keyCode: 229, isComposing: false });
  editorEl.dispatch('keydown', ev);
  assert.strictEqual(ev.defaultPrevented, false, 'primary VK_PROCESSKEY Tab must not preventDefault');
  assert.strictEqual(calls.applyTabIndent.length, 0, 'primary VK_PROCESSKEY Tab must not indent');
  assert.strictEqual(calls.acceptGhostSuggestion, 0, 'primary VK_PROCESSKEY Tab must not accept ghost');

  // 3. Primary #editor: Tab while module-level isComposing is true
  resetCalls();
  ctx.isComposing = true;
  ctx.ghostSuggestion = null;
  ctx.activeImeSuggestion = { text: 'hello' };
  ev = makeKeyEvent({ key: 'Tab', code: 'Tab', keyCode: 9, isComposing: false });
  editorEl.dispatch('keydown', ev);
  assert.strictEqual(ev.defaultPrevented, false, 'primary Tab during module isComposing must not preventDefault');
  assert.strictEqual(calls.applyTabIndent.length, 0, 'primary Tab during module isComposing must not indent');
  assert.strictEqual(calls.acceptGhostSuggestion, 0, 'primary Tab during module isComposing must not accept IME suggestion');

  // 4. Primary #editor: ArrowRight during composition (e.isComposing / keyCode 229 / module isComposing)
  for (const variant of [
    { label: 'e.isComposing', isComposingFlag: false, event: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, isComposing: true } },
    { label: 'VK_PROCESSKEY', isComposingFlag: false, event: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 229, isComposing: false } },
    { label: 'module isComposing', isComposingFlag: true, event: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, isComposing: false } },
  ]) {
    resetCalls();
    ctx.isComposing = variant.isComposingFlag;
    ctx.ghostSuggestion = 'world';
    ctx.activeImeSuggestion = { text: 'hello' };
    ev = makeKeyEvent(variant.event);
    editorEl.dispatch('keydown', ev);
    assert.strictEqual(ev.defaultPrevented, false, `primary ArrowRight (${variant.label}) must not preventDefault`);
    assert.strictEqual(calls.acceptGhostSuggestion, 0, `primary ArrowRight (${variant.label}) must not accept suggestion`);
    assert.strictEqual(calls.acceptGhostWord, 0, `primary ArrowRight (${variant.label}) must not accept word`);
  }

  // 5. Primary #editor: Ctrl+ArrowRight during composition
  for (const variant of [
    { label: 'e.isComposing', isComposingFlag: false, event: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, ctrlKey: true, isComposing: true } },
    { label: 'VK_PROCESSKEY', isComposingFlag: false, event: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 229, ctrlKey: true, isComposing: false } },
    { label: 'module isComposing', isComposingFlag: true, event: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, ctrlKey: true, isComposing: false } },
  ]) {
    resetCalls();
    ctx.isComposing = variant.isComposingFlag;
    ctx.ghostSuggestion = 'world';
    ctx.activeImeSuggestion = { text: 'hello' };
    ev = makeKeyEvent(variant.event);
    editorEl.dispatch('keydown', ev);
    assert.strictEqual(ev.defaultPrevented, false, `primary Ctrl+ArrowRight (${variant.label}) must not preventDefault`);
    assert.strictEqual(calls.acceptGhostWord, 0, `primary Ctrl+ArrowRight (${variant.label}) must not accept word`);
    assert.strictEqual(calls.acceptGhostSuggestion, 0, `primary Ctrl+ArrowRight (${variant.label}) must not accept suggestion`);
  }

  // 6. Secondary #editor-secondary: Tab during e.isComposing, VK_PROCESSKEY, and module isComposing
  for (const variant of [
    { label: 'e.isComposing', isComposingFlag: false, event: { key: 'Tab', code: 'Tab', keyCode: 9, isComposing: true } },
    { label: 'VK_PROCESSKEY', isComposingFlag: false, event: { key: 'Process', code: 'Tab', keyCode: 229, isComposing: false } },
    { label: 'module isComposing', isComposingFlag: true, event: { key: 'Tab', code: 'Tab', keyCode: 9, isComposing: false } },
  ]) {
    resetCalls();
    ctx.isComposing = variant.isComposingFlag;
    ev = makeKeyEvent(variant.event);
    editorSecondary.dispatch('keydown', ev);
    assert.strictEqual(ev.defaultPrevented, false, `secondary Tab (${variant.label}) must not preventDefault`);
    assert.strictEqual(calls.applyTabIndent.length, 0, `secondary Tab (${variant.label}) must not indent`);
  }

  // --- Non-composing controls: existing behavior preserved ---

  // Primary non-composing Tab indents when no suggestion is active
  resetCalls();
  ctx.isComposing = false;
  ctx.ghostSuggestion = null;
  ctx.activeImeSuggestion = null;
  ev = makeKeyEvent({ key: 'Tab', code: 'Tab', keyCode: 9 });
  editorEl.dispatch('keydown', ev);
  assert.strictEqual(ev.defaultPrevented, true, 'non-composing primary Tab indents');
  assert.deepStrictEqual(calls.applyTabIndent, [editorEl]);

  // Secondary non-composing Tab indents
  resetCalls();
  ev = makeKeyEvent({ key: 'Tab', code: 'Tab', keyCode: 9 });
  editorSecondary.dispatch('keydown', ev);
  assert.strictEqual(ev.defaultPrevented, true, 'non-composing secondary Tab indents');
  assert.deepStrictEqual(calls.applyTabIndent, [editorSecondary]);

  // Primary post-commit Tab accepts ghostSuggestion
  resetCalls();
  ctx.ghostSuggestion = 'world';
  ctx.activeImeSuggestion = null;
  ev = makeKeyEvent({ key: 'Tab', code: 'Tab', keyCode: 9 });
  editorEl.dispatch('keydown', ev);
  assert.strictEqual(ev.defaultPrevented, true, 'post-commit Tab prevents default to accept ghostSuggestion');
  assert.strictEqual(calls.acceptGhostSuggestion, 1);
  assert.strictEqual(calls.applyTabIndent.length, 0);

  // Primary post-commit Tab accepts activeImeSuggestion
  resetCalls();
  ctx.ghostSuggestion = null;
  ctx.activeImeSuggestion = { text: 'hello' };
  ev = makeKeyEvent({ key: 'Tab', code: 'Tab', keyCode: 9 });
  editorEl.dispatch('keydown', ev);
  assert.strictEqual(ev.defaultPrevented, true, 'post-commit Tab prevents default to accept activeImeSuggestion');
  assert.strictEqual(calls.acceptGhostSuggestion, 1);
  assert.strictEqual(calls.applyTabIndent.length, 0);

  // Primary post-commit ArrowRight accepts ghostSuggestion and activeImeSuggestion
  resetCalls();
  ctx.ghostSuggestion = 'world';
  ctx.activeImeSuggestion = null;
  ev = makeKeyEvent({ key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 });
  editorEl.dispatch('keydown', ev);
  assert.strictEqual(ev.defaultPrevented, true, 'post-commit ArrowRight accepts ghostSuggestion');
  assert.strictEqual(calls.acceptGhostSuggestion, 1);

  resetCalls();
  ctx.ghostSuggestion = null;
  ctx.activeImeSuggestion = { text: 'hello' };
  ev = makeKeyEvent({ key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 });
  editorEl.dispatch('keydown', ev);
  assert.strictEqual(ev.defaultPrevented, true, 'post-commit ArrowRight accepts activeImeSuggestion');
  assert.strictEqual(calls.acceptGhostSuggestion, 1);

  // Primary post-commit Ctrl+ArrowRight accepts word
  resetCalls();
  ctx.ghostSuggestion = 'world';
  ctx.activeImeSuggestion = null;
  ev = makeKeyEvent({ key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, ctrlKey: true });
  editorEl.dispatch('keydown', ev);
  assert.strictEqual(ev.defaultPrevented, true, 'post-commit Ctrl+ArrowRight accepts ghost word');
  assert.strictEqual(calls.acceptGhostWord, 1);
})();

console.log('ime_guardian_test: all assertions passed');
