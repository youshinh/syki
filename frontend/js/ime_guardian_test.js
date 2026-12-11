// Unit tests for ime_guardian.js: code-fence offset caching, binary-search parity,
// incremental edit shifting, cache invalidation on backtick/split/merge/complex edits,
// and isInsideCodeOrUrl / getRomajiSuggestion behavior.
const assert = require('assert');

global.window = global;
require('./ime_guardian.js');
const { IMEGuardian, planImeRetypeFallback } = global;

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

console.log('ime_guardian_test: all assertions passed');
