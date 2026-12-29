const assert = require('assert');
const Engine = require('./find_replace_engine.js');

console.log('=== FindReplaceEngine Tests ===');

// 1. buildFindRegex
const r1 = Engine.buildFindRegex('foo', false, false);
assert.ok(r1.test('Foo'), 'case-insensitive plain');
const r2 = Engine.buildFindRegex('foo', false, true);
assert.ok(!r2.test('Foo'), 'case-sensitive plain');

// 2. isWholeWordMatch
const text = 'これは日本語です。 a 日本語 b 😀';
assert.ok(Engine.isWholeWordMatch(text, 12, 15), 'standalone Japanese word');
assert.ok(Engine.isWholeWordMatch(text, 3, 6), 'Japanese word in natural prose');
assert.ok(!Engine.isWholeWordMatch(text, 3, 5), 'partial kanji prefix inside 日本語 does not match');

// 3. scanFindMatches
const matches = [];
const r3 = Engine.buildFindRegex('日本語', false, false);
Engine.scanFindMatches(text, r3, true, (m) => matches.push(m.index));
assert.deepStrictEqual(matches, [3, 12], 'matches both prose and standalone Japanese whole words');

// 3b. Mixed Japanese-ASCII, script transitions, negative controls, combining marks, surrogate pairs, and fallback
function collectWholeWordMatches(input, query, caseSensitive = false) {
  const found = [];
  const rx = Engine.buildFindRegex(query, false, caseSensitive);
  Engine.scanFindMatches(input, rx, true, (m) => found.push(m.index));
  return found;
}

assert.deepStrictEqual(collectWholeWordMatches('新しいAPIを使う', 'API'), [3], 'ASCII token surrounded by Japanese matches');
assert.deepStrictEqual(collectWholeWordMatches('sykiを使う', 'syki'), [0], 'ASCII token before Japanese matches');
assert.deepStrictEqual(collectWholeWordMatches('JSON形式', 'JSON'), [0], 'ASCII token before kanji matches');
assert.deepStrictEqual(collectWholeWordMatches('日本語テストです', '日本語'), [0], 'kanji before katakana matches');
assert.deepStrictEqual(collectWholeWordMatches('日本語テストです', 'テスト'), [3], 'katakana between kanji and hiragana matches');
assert.deepStrictEqual(collectWholeWordMatches('東京都渋谷区', '東京'), [0], 'same-script kanji word boundary matches via Intl.Segmenter');

// Partial negative controls & ASCII rules
assert.deepStrictEqual(collectWholeWordMatches('新しいAPIsを使う', 'API'), [], 'partial ASCII prefix next to Latin char does not match');
assert.deepStrictEqual(collectWholeWordMatches('日本語', '日本'), [], 'partial kanji inside compound does not match');
assert.deepStrictEqual(collectWholeWordMatches('foo foo_bar bar_foo', 'foo'), [0], 'ASCII underscore rule preserved');
assert.deepStrictEqual(collectWholeWordMatches('café cafe', 'caf'), [], 'ASCII prefix does not split accented Latin word');
assert.deepStrictEqual(collectWholeWordMatches('cafe\u0301', 'cafe'), [], 'base Latin word does not split combining mark');
assert.deepStrictEqual(collectWholeWordMatches('新しいcafe\u0301を使う', 'cafe\u0301'), [3], 'decomposed accented word matches adjacent to Japanese');
assert.deepStrictEqual(collectWholeWordMatches('か\u3099', 'か'), [], 'hiragana base does not split combining dakuten');

// Surrogate pairs (emoji and CJK Extension B)
assert.deepStrictEqual(collectWholeWordMatches('😀日本語😀', '日本語'), [2], 'surrogate pair emoji acts as word boundary');
assert.deepStrictEqual(collectWholeWordMatches('𠮟る', '𠮟'), [0], 'CJK Extension B surrogate pair before hiragana matches');
assert.deepStrictEqual(collectWholeWordMatches('a𠮟b', '𠮟'), [1], 'CJK Extension B surrogate pair between ASCII letters matches');

// Fallback when Intl.Segmenter is unavailable
const origSegmenter = Intl.Segmenter;
try {
  Intl.Segmenter = undefined;
  assert.deepStrictEqual(collectWholeWordMatches('これは日本語です。', '日本語'), [3], 'script-class fallback matches Japanese prose without Intl.Segmenter');
  assert.deepStrictEqual(collectWholeWordMatches('新しいAPIを使う', 'API'), [3], 'script-class fallback matches mixed Japanese-ASCII without Intl.Segmenter');
  assert.deepStrictEqual(collectWholeWordMatches('日本語', '日本'), [], 'script-class fallback rejects partial same-script kanji without Intl.Segmenter');
} finally {
  Intl.Segmenter = origSegmenter;
}

// 4. expandReplacement
const m = /(\w+)@(\w+)/.exec('mail bob@host now');
assert.strictEqual(Engine.expandReplacement('$2:$1', m, 'mail bob@host now'), 'host:bob');
assert.strictEqual(Engine.expandReplacement('[$&]', m, 'mail bob@host now'), '[bob@host]');
assert.strictEqual(Engine.expandReplacement('$$1 $2 $$', m, 'mail bob@host now'), '$1 host $');
assert.strictEqual(Engine.expandReplacement('$10|$3', m, 'mail bob@host now'), 'bob0|$3');

const namedMatch = /(?<user>\w+)@(?<host>\w+)/.exec('mail alice@example now');
assert.strictEqual(
  Engine.expandReplacement('$<host>/$<user> ($&) $$', namedMatch, 'mail alice@example now'),
  'example/alice (alice@example) $',
  'expands named groups, $&, and escaped $$'
);
assert.strictEqual(
  Engine.expandReplacement('$<missing>', namedMatch, 'mail alice@example now'),
  '',
  'missing named group expands to empty string when groups object exists'
);

console.log('All FindReplaceEngine tests passed.');
