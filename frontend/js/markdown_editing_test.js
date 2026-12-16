// Unit tests for frontend/js/markdown_editing.js (pure zero-DOM Markdown editing engine).
const assert = require('node:assert/strict');
const ME = require('./markdown_editing.js');

function applyEdit(text, selStart, selEnd, edit) {
  if (!edit) return { text, selStart, selEnd };
  const next = text.slice(0, edit.start) + edit.replacement + text.slice(edit.end);
  return { text: next, selStart: edit.selStart, selEnd: edit.selEnd };
}

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('PASS:', name);
}

// 1. Inline wrapping & unwrapping
test('toggleInlineWrap wraps and unwraps bold with selection', () => {
  const r1 = applyEdit('hello world', 6, 11, ME.toggleInlineWrap('hello world', 6, 11, '**'));
  assert.equal(r1.text, 'hello **world**');
  assert.equal(r1.selStart, 8);
  assert.equal(r1.selEnd, 13);

  // Calling again with inner selection unwraps cleanly
  const r2 = applyEdit(r1.text, r1.selStart, r1.selEnd, ME.toggleInlineWrap(r1.text, r1.selStart, r1.selEnd, '**'));
  assert.equal(r2.text, 'hello world');
  assert.equal(r2.selStart, 6);
  assert.equal(r2.selEnd, 11);

  // Calling with outer markers selected also unwraps cleanly
  const r3 = applyEdit(r1.text, 6, 15, ME.toggleInlineWrap(r1.text, 6, 15, '**'));
  assert.equal(r3.text, 'hello world');
  assert.equal(r3.selStart, 6);
  assert.equal(r3.selEnd, 11);
});

test('toggleInlineWrap disambiguates italic * vs bold ** vs bold+italic ***', () => {
  // Adding italic inside bold: **word** with "word" selected -> ***word***
  const r1 = applyEdit('**word**', 2, 6, ME.toggleInlineWrap('**word**', 2, 6, '*'));
  assert.equal(r1.text, '***word***');
  assert.equal(r1.selStart, 3);
  assert.equal(r1.selEnd, 7);

  // Toggling italic again removes only 1 star -> **word**
  const r2 = applyEdit(r1.text, r1.selStart, r1.selEnd, ME.toggleInlineWrap(r1.text, r1.selStart, r1.selEnd, '*'));
  assert.equal(r2.text, '**word**');
  assert.equal(r2.selStart, 2);
  assert.equal(r2.selEnd, 6);

  // Selecting whole "**word**" and toggling italic wraps rather than mistaking ** for *
  const r3 = applyEdit('**word**', 0, 8, ME.toggleInlineWrap('**word**', 0, 8, '*'));
  assert.equal(r3.text, '***word***');
});

test('toggleInlineWrap handles collapsed caret insert and empty pair removal', () => {
  const r1 = applyEdit('hi ', 3, 3, ME.toggleInlineWrap('hi ', 3, 3, '`'));
  assert.equal(r1.text, 'hi ``');
  assert.equal(r1.selStart, 4);
  assert.equal(r1.selEnd, 4);

  const r2 = applyEdit(r1.text, r1.selStart, r1.selEnd, ME.toggleInlineWrap(r1.text, r1.selStart, r1.selEnd, '`'));
  assert.equal(r2.text, 'hi ');
  assert.equal(r2.selStart, 3);
  assert.equal(r2.selEnd, 3);
});

test('toggleInlineWrap handles strikethrough ~~', () => {
  const r1 = applyEdit('old text', 0, 3, ME.applyFormatAction('formatStrikethrough', 'old text', 0, 3));
  assert.equal(r1.text, '~~old~~ text');
  assert.equal(r1.selStart, 2);
  assert.equal(r1.selEnd, 5);
});

// 2. Link insertion
test('insertLink wraps plain text, wraps URL, and inserts template at caret', () => {
  const rText = applyEdit('read docs', 5, 9, ME.insertLink('read docs', 5, 9));
  assert.equal(rText.text, 'read [docs](url)');
  assert.equal(rText.text.slice(rText.selStart, rText.selEnd), 'url');

  const rUrl = applyEdit('see https://example.com now', 4, 23, ME.insertLink('see https://example.com now', 4, 23));
  assert.equal(rUrl.text, 'see [](https://example.com) now');
  assert.equal(rUrl.selStart, 5);
  assert.equal(rUrl.selEnd, 5);

  const rCaret = applyEdit('hello ', 6, 6, ME.insertLink('hello ', 6, 6));
  assert.equal(rCaret.text, 'hello [](url)');
  assert.equal(rCaret.selStart, 7);
  assert.equal(rCaret.selEnd, 7);
});

// 3. Headings
test('toggleHeading adds, switches, and toggles off ATX headings', () => {
  const r1 = applyEdit('Title', 2, 2, ME.toggleHeading('Title', 2, 2, 1));
  assert.equal(r1.text, '# Title');
  assert.equal(r1.selStart, 4);

  const r2 = applyEdit(r1.text, r1.selStart, r1.selEnd, ME.toggleHeading(r1.text, r1.selStart, r1.selEnd, 3));
  assert.equal(r2.text, '### Title');
  assert.equal(r2.selStart, 6);

  const r3 = applyEdit(r2.text, r2.selStart, r2.selEnd, ME.toggleHeading(r2.text, r2.selStart, r2.selEnd, 3));
  assert.equal(r3.text, 'Title');
  assert.equal(r3.selStart, 2);
});

// 4. List toggles
test('toggleList toggles bullet, ordered, and task lists across multiple lines', () => {
  const src = 'alpha\nbeta\ngamma';
  const rBullet = applyEdit(src, 0, src.length, ME.toggleList(src, 0, src.length, 'bullet'));
  assert.equal(rBullet.text, '- alpha\n- beta\n- gamma');

  const rOrdered = applyEdit(rBullet.text, rBullet.selStart, rBullet.selEnd, ME.toggleList(rBullet.text, rBullet.selStart, rBullet.selEnd, 'ordered'));
  assert.equal(rOrdered.text, '1. alpha\n2. beta\n3. gamma');

  const rTask = applyEdit(rOrdered.text, rOrdered.selStart, rOrdered.selEnd, ME.toggleList(rOrdered.text, rOrdered.selStart, rOrdered.selEnd, 'task'));
  assert.equal(rTask.text, '- [ ] alpha\n- [ ] beta\n- [ ] gamma');

  const rOff = applyEdit(rTask.text, rTask.selStart, rTask.selEnd, ME.toggleList(rTask.text, rTask.selStart, rTask.selEnd, 'task'));
  assert.equal(rOff.text, src);
});

// 5. Smart Enter list continuation
test('computeEnterContinuation continues unordered, ordered, and task lists', () => {
  const rBullet = applyEdit('- item', 6, 6, ME.computeEnterContinuation('- item', 6, 6));
  assert.equal(rBullet.text, '- item\n- ');
  assert.equal(rBullet.selStart, 9);

  const rStar = applyEdit('  * nested', 10, 10, ME.computeEnterContinuation('  * nested', 10, 10));
  assert.equal(rStar.text, '  * nested\n  * ');

  const rOrdered = applyEdit('1. first', 8, 8, ME.computeEnterContinuation('1. first', 8, 8));
  assert.equal(rOrdered.text, '1. first\n2. ');
  assert.equal(rOrdered.selStart, 12);

  const rTaskDone = applyEdit('- [x] done', 10, 10, ME.computeEnterContinuation('- [x] done', 10, 10));
  assert.equal(rTaskDone.text, '- [x] done\n- [ ] ');
  assert.equal(rTaskDone.selStart, 17);
});

test('computeEnterContinuation exits empty list items on second Enter', () => {
  const r1 = applyEdit('- item\n- ', 9, 9, ME.computeEnterContinuation('- item\n- ', 9, 9));
  assert.equal(r1.text, '- item\n');
  assert.equal(r1.selStart, 7);

  const r2 = applyEdit('1. item\n2. ', 11, 11, ME.computeEnterContinuation('1. item\n2. ', 11, 11));
  assert.equal(r2.text, '1. item\n');
  assert.equal(r2.selStart, 8);

  const r3 = applyEdit('- [x] done\n- [ ] ', 17, 17, ME.computeEnterContinuation('- [x] done\n- [ ] ', 17, 17));
  assert.equal(r3.text, '- [x] done\n');
  assert.equal(r3.selStart, 11);
});

test('computeEnterContinuation returns null on plain text or before marker', () => {
  assert.equal(ME.computeEnterContinuation('plain line', 10, 10), null);
  assert.equal(ME.computeEnterContinuation('---', 3, 3), null);
  assert.equal(ME.computeEnterContinuation('- item', 0, 0), null);
  assert.equal(ME.computeEnterContinuation('- item', 2, 6), null);
});

// 6. List Tab / Shift+Tab indentation
test('computeListTabIndent indents and outdents at line start when caret is mid-line on a list item', () => {
  const rIn = applyEdit('- item text', 6, 6, ME.computeListTabIndent('- item text', 6, 6, false));
  assert.equal(rIn.text, '    - item text');
  assert.equal(rIn.selStart, 10);

  const rOut = applyEdit(rIn.text, rIn.selStart, rIn.selEnd, ME.computeListTabIndent(rIn.text, rIn.selStart, rIn.selEnd, true));
  assert.equal(rOut.text, '- item text');
  assert.equal(rOut.selStart, 6);

  // Ordered and task lists also indent at line start
  const rTask = applyEdit('- [ ] todo', 8, 8, ME.computeListTabIndent('- [ ] todo', 8, 8, false));
  assert.equal(rTask.text, '    - [ ] todo');
  assert.equal(rTask.selStart, 12);

  // Non-list lines return null so default 4-space mid-line insertion is preserved
  assert.equal(ME.computeListTabIndent('plain text', 5, 5, false), null);
});

// 7. Selection auto-pairing
test('computeSelectionAutoPair wraps selected text with all 6 delimiters and keeps inner text selected', () => {
  const cases = [
    ['*', '*word*'],
    ['_', '_word_'],
    ['`', '`word`'],
    ['[', '[word]'],
    ['(', '(word)'],
    ['~', '~word~']
  ];
  for (const [key, expected] of cases) {
    const r = applyEdit('a word b', 2, 6, ME.computeSelectionAutoPair('a word b', 2, 6, key));
    assert.equal(r.text, 'a ' + expected + ' b');
    assert.equal(r.text.slice(r.selStart, r.selEnd), 'word');
  }

  // Collapsed caret or non-pair key returns null
  assert.equal(ME.computeSelectionAutoPair('a word b', 2, 2, '*'), null);
  assert.equal(ME.computeSelectionAutoPair('a word b', 2, 6, 'a'), null);
});

// 8. Edge cases: blockStart selection clamping, CRLF line endings, and empty task items without trailing spaces
test('toggleHeading and toggleList clamp collapsed and range selections at blockStart', () => {
  // Collapsed caret inside heading prefix on second line (blockStart = 6, delta = -4 -> 7 - 4 = 3 < 6)
  const headingSrc = 'intro\n### Title';
  const rHeading = applyEdit(headingSrc, 7, 7, ME.toggleHeading(headingSrc, 7, 7, 3));
  assert.equal(rHeading.text, 'intro\nTitle');
  assert.equal(rHeading.selStart, 6);
  assert.equal(rHeading.selEnd, 6);

  // Range selection inside task list prefix on second line (blockStart = 6, firstDelta = -6, totalDelta = -6)
  const listSrc = 'intro\n- [ ] alpha';
  const rList = applyEdit(listSrc, 7, 10, ME.toggleList(listSrc, 7, 10, 'task'));
  assert.equal(rList.text, 'intro\nalpha');
  assert.equal(rList.selStart, 6);
  assert.equal(rList.selEnd, 6);

  // Range selection spanning multiple task lines where start clamps to blockStart and end stays >= selStart
  const multiListSrc = 'intro\n- [ ] alpha\n- [ ] beta';
  const rMulti = applyEdit(multiListSrc, 7, 24, ME.toggleList(multiListSrc, 7, 24, 'task'));
  assert.equal(rMulti.text, 'intro\nalpha\nbeta');
  assert.equal(rMulti.selStart, 6);
  assert.equal(rMulti.selEnd, 12);
});

test('toggleHeading and toggleList preserve CRLF line endings', () => {
  const headingSrc = 'first\r\nsecond';
  const rHeading = applyEdit(headingSrc, 0, headingSrc.length, ME.toggleHeading(headingSrc, 0, headingSrc.length, 2));
  assert.equal(rHeading.text, '## first\r\n## second');
  assert.equal(rHeading.selStart, 3);
  assert.equal(rHeading.selEnd, rHeading.text.length);

  const listSrc = 'alpha\r\nbeta';
  const rList = applyEdit(listSrc, 0, listSrc.length, ME.toggleList(listSrc, 0, listSrc.length, 'bullet'));
  assert.equal(rList.text, '- alpha\r\n- beta');
  assert.equal(rList.selStart, 2);
  assert.equal(rList.selEnd, rList.text.length);

  const rUnlist = applyEdit(rList.text, rList.selStart, rList.selEnd, ME.toggleList(rList.text, rList.selStart, rList.selEnd, 'bullet'));
  assert.equal(rUnlist.text, listSrc);
  assert.equal(rUnlist.selStart, 0);
  assert.equal(rUnlist.selEnd, listSrc.length);
});

test('computeEnterContinuation handles empty task items without trailing spaces', () => {
  const rSingle = applyEdit('- [ ]', 5, 5, ME.computeEnterContinuation('- [ ]', 5, 5));
  assert.equal(rSingle.text, '');
  assert.equal(rSingle.selStart, 0);
  assert.equal(rSingle.selEnd, 0);

  const rMulti = applyEdit('- [x] done\n- [ ]', 16, 16, ME.computeEnterContinuation('- [x] done\n- [ ]', 16, 16));
  assert.equal(rMulti.text, '- [x] done\n');
  assert.equal(rMulti.selStart, 11);
  assert.equal(rMulti.selEnd, 11);

  // Caret before end of "- [ ]" must return null
  assert.equal(ME.computeEnterContinuation('- [ ]', 3, 3), null);
});

console.log(`ALL ${passed} markdown_editing_test checks passed.`);
