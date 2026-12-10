const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const A11y = require('./a11y.js');

// Load I18N dictionary from frontend/js/i18n.js
const i18nSrc = fs.readFileSync(path.join(__dirname, 'i18n.js'), 'utf8');
const i18nSandbox = {};
vm.runInNewContext(i18nSrc + '\nthis.__I18N = I18N;', i18nSandbox);
const I18N = i18nSandbox.__I18N;

// 1. needsLabel & buildButtonLabel preserve visible alphanumeric text (WCAG 2.2 SC 2.5.3 / G208)
assert.strictEqual(A11y.needsLabel('Aa', true), true);
assert.strictEqual(A11y.needsLabel('\\b', true), true);
assert.strictEqual(A11y.needsLabel('.*', true), true);
assert.strictEqual(A11y.needsLabel('✕', true), true);
assert.strictEqual(A11y.needsLabel('Replace', true), false);

assert.strictEqual(
  A11y.buildButtonLabel('Aa', 'Match case (Alt+C)'),
  'Aa, Match case (Alt+C)'
);
assert.strictEqual(
  A11y.buildButtonLabel('Aa', '大文字小文字を区別 (Alt+C)'),
  'Aa, 大文字小文字を区別 (Alt+C)'
);
assert.strictEqual(
  A11y.buildButtonLabel('\\b', 'Match whole word (Alt+W)'),
  '\\b, Match whole word (Alt+W)'
);
assert.strictEqual(
  A11y.buildButtonLabel('\\b', '単語全体に一致 (Alt+W)'),
  '\\b, 単語全体に一致 (Alt+W)'
);

// Pure symbol buttons use localized title directly
assert.strictEqual(
  A11y.buildButtonLabel('.*', 'Use regular expression (Alt+R)'),
  'Use regular expression (Alt+R)'
);
assert.strictEqual(
  A11y.buildButtonLabel('.*', '正規表現を使う (Alt+R)'),
  '正規表現を使う (Alt+R)'
);
assert.strictEqual(
  A11y.buildButtonLabel('✕', 'Close (Esc)'),
  'Close (Esc)'
);

// Avoid duplicating visible text when title already begins with it (e.g. JA 2-char buttons)
assert.strictEqual(
  A11y.buildButtonLabel('実行', '実行 (Enter)'),
  '実行 (Enter)'
);
assert.strictEqual(
  A11y.buildButtonLabel('置換', '置換'),
  '置換'
);
assert.strictEqual(
  A11y.buildButtonLabel('Replace', 'Replace'),
  ''
);

// 2. A11y.refresh() updates aria-label across language switches without stale strings
function makeButton(text, title) {
  const attrs = {};
  if (title) attrs.title = title;
  return {
    textContent: text,
    hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
    getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
    setAttribute: (k, v) => { attrs[k] = String(v); },
    removeAttribute: (k) => { delete attrs[k]; },
  };
}

{
  const btnCase = makeButton('Aa', I18N.en.tipMatchCase);
  const btnWord = makeButton('\\b', I18N.en.tipMatchWord);
  const btnRegex = makeButton('.*', I18N.en.tipRegex);
  const btnReplace = makeButton('Replace', I18N.en.tipReplaceOne);
  const fakeDoc = {
    querySelectorAll: () => [btnCase, btnWord, btnRegex, btnReplace],
  };

  A11y.refresh(fakeDoc);
  assert.strictEqual(btnCase.getAttribute('aria-label'), 'Aa, ' + I18N.en.tipMatchCase);
  assert.strictEqual(btnWord.getAttribute('aria-label'), '\\b, ' + I18N.en.tipMatchWord);
  assert.strictEqual(btnRegex.getAttribute('aria-label'), I18N.en.tipRegex);
  assert.strictEqual(btnReplace.getAttribute('aria-label'), null);

  // Switch to Japanese
  btnCase.setAttribute('title', I18N.ja.tipMatchCase);
  btnWord.setAttribute('title', I18N.ja.tipMatchWord);
  btnRegex.setAttribute('title', I18N.ja.tipRegex);
  btnReplace.textContent = I18N.ja.btnReplace;
  btnReplace.setAttribute('title', I18N.ja.tipReplaceOne);
  A11y.refresh(fakeDoc);
  assert.strictEqual(btnCase.getAttribute('aria-label'), 'Aa, ' + I18N.ja.tipMatchCase);
  assert.strictEqual(btnWord.getAttribute('aria-label'), '\\b, ' + I18N.ja.tipMatchWord);
  assert.strictEqual(btnRegex.getAttribute('aria-label'), I18N.ja.tipRegex);

  // Switch back to English
  btnCase.setAttribute('title', I18N.en.tipMatchCase);
  btnWord.setAttribute('title', I18N.en.tipMatchWord);
  btnRegex.setAttribute('title', I18N.en.tipRegex);
  btnReplace.textContent = I18N.en.btnReplace;
  btnReplace.setAttribute('title', I18N.en.tipReplaceOne);
  A11y.refresh(fakeDoc);
  assert.strictEqual(btnCase.getAttribute('aria-label'), 'Aa, ' + I18N.en.tipMatchCase);
  assert.strictEqual(btnWord.getAttribute('aria-label'), '\\b, ' + I18N.en.tipMatchWord);
  assert.strictEqual(btnReplace.getAttribute('aria-label'), null);
}

// 3. Verify all 13 targeted controls in index.html have localized <label for="..."> elements
{
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const expectedControls = [
    'cfg-pii-preset',
    'cfg-settings-search',
    'cfg-accent-custom',
    'cfg-accent-custom-hex',
    'cfg-shortcuts-filter',
    'find-input',
    'replace-input',
    'inline-prompt-input',
    'cli-filter-input',
    'quick-pick-input',
    'scraps-search-input',
    'editor',
    'editor-secondary',
  ];

  for (const id of expectedControls) {
    const labelRe = new RegExp('<label\\b[^>]*\\bfor="' + id + '"[^>]*>([\\s\\S]*?)<\\/label>');
    const match = html.match(labelRe);
    assert.ok(match, 'Expected <label for="' + id + '"> in frontend/index.html');
    const tag = match[0];
    const i18nMatch = tag.match(/\bdata-i18n="([^"]+)"/);
    assert.ok(i18nMatch, 'Expected data-i18n on <label for="' + id + '">');
    const key = i18nMatch[1];
    assert.ok(I18N.en[key], 'Missing EN i18n key "' + key + '" for ' + id);
    assert.ok(I18N.ja[key], 'Missing JA i18n key "' + key + '" for ' + id);
  }
}

console.log('a11y_test: all assertions passed');
