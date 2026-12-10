// Tests for a11y.js: button label preservation (WCAG 2.2 SC 2.5.3), persistent form labels,
// editor exit hint ARIA wiring, localized text updates, focus visibility toggling,
// and F6 / Shift+F6 fallback when config.shortcuts.focusChrome is cleared.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const A11y = require('./a11y.js');

console.log('=== a11y.js ===');

const FRONTEND_DIR = path.resolve(__dirname, '..');

function loadI18n() {
  const src = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'i18n.js'), 'utf8');
  const ctx = { window: {} };
  vm.runInNewContext(src + '\nwindow.I18N = I18N;', ctx);
  return ctx.window.I18N;
}

const I18N = loadI18n();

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
console.log('PASS: needsLabel and buildButtonLabel preserve visible alphanumeric button text.');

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
    documentElement: { lang: 'en' },
    getElementById: () => null,
    querySelectorAll: (sel) => (sel && sel.includes('button') ? [btnCase, btnWord, btnRegex, btnReplace] : []),
  };

  A11y.refresh(fakeDoc);
  assert.strictEqual(btnCase.getAttribute('aria-label'), 'Aa, ' + I18N.en.tipMatchCase);
  assert.strictEqual(btnWord.getAttribute('aria-label'), '\\b, ' + I18N.en.tipMatchWord);
  assert.strictEqual(btnRegex.getAttribute('aria-label'), I18N.en.tipRegex);
  assert.strictEqual(btnReplace.getAttribute('aria-label'), null);

  // Switch to Japanese
  fakeDoc.documentElement.lang = 'ja';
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
  fakeDoc.documentElement.lang = 'en';
  btnCase.setAttribute('title', I18N.en.tipMatchCase);
  btnWord.setAttribute('title', I18N.en.tipMatchWord);
  btnRegex.setAttribute('title', I18N.en.tipRegex);
  btnReplace.textContent = I18N.en.btnReplace;
  btnReplace.setAttribute('title', I18N.en.tipReplaceOne);
  A11y.refresh(fakeDoc);
  assert.strictEqual(btnCase.getAttribute('aria-label'), 'Aa, ' + I18N.en.tipMatchCase);
  assert.strictEqual(btnWord.getAttribute('aria-label'), '\\b, ' + I18N.en.tipMatchWord);
  assert.strictEqual(btnReplace.getAttribute('aria-label'), null);
  console.log('PASS: A11y.refresh updates button aria-labels across EN/JA language switches.');
}

// 3. Verify all 13 targeted controls across index.html and lazy modal partials have localized <label for="..."> elements
{
  const partialsDir = path.join(FRONTEND_DIR, 'partials');
  const htmlSources = [
    fs.readFileSync(path.join(FRONTEND_DIR, 'index.html'), 'utf8'),
    ...fs.readdirSync(partialsDir)
      .filter((name) => name.endsWith('.html'))
      .map((name) => fs.readFileSync(path.join(partialsDir, name), 'utf8')),
  ];
  const html = htmlSources.join('\n');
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
    assert.ok(match, 'Expected <label for="' + id + '"> in frontend/index.html or frontend/partials/*.html');
    const tag = match[0];
    const i18nMatch = tag.match(/\bdata-i18n="([^"]+)"/);
    assert.ok(i18nMatch, 'Expected data-i18n on <label for="' + id + '">');
    const key = i18nMatch[1];
    assert.ok(I18N.en[key], 'Missing EN i18n key "' + key + '" for ' + id);
    assert.ok(I18N.ja[key], 'Missing JA i18n key "' + key + '" for ' + id);
  }
  console.log('PASS: index.html and modal partials associate localized <label for="..."> elements with all 13 targeted controls.');
}

function makeFakeDom(lang) {
  const listeners = {};
  const byId = {};

  function el(id, tagName, initialClasses) {
    const attrs = new Map();
    const classes = new Set(initialClasses || []);
    const node = {
      id: id,
      tagName: (tagName || 'DIV').toUpperCase(),
      lang: '',
      textContent: '',
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c)
      },
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      hasAttribute: (k) => attrs.has(k),
      removeAttribute: (k) => attrs.delete(k),
      querySelectorAll: () => [],
      querySelector: () => null,
      closest: () => null
    };
    if (id) byId[id] = node;
    return node;
  }

  const html = el('', 'HTML');
  html.lang = lang || 'en';
  const body = el('', 'BODY');
  const editor = el('editor', 'TEXTAREA');
  const editorSecondary = el('editor-secondary', 'TEXTAREA');
  const hint = el('stat-editor-exit-hint', 'SPAN', ['editor-exit-hint', 'visually-hidden']);
  const helpBtn = el('btn-help', 'BUTTON');

  const doc = {
    documentElement: html,
    body: body,
    activeElement: body,
    getElementById: (id) => byId[id] || null,
    querySelectorAll: () => [],
    addEventListener(type, fn) {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    fire(type, event) {
      (listeners[type] || []).slice().forEach((fn) => fn(event || {}));
    }
  };

  return { doc, html, body, editor, editorSecondary, hint, helpBtn };
}

// 4. Markup wiring in frontend/index.html for editor exit hint
{
  const html = fs.readFileSync(path.join(FRONTEND_DIR, 'index.html'), 'utf8');
  assert.match(
    html,
    /<textarea\b[^>]*id="editor"[^>]*aria-describedby="stat-editor-exit-hint"/,
    '#editor should reference #stat-editor-exit-hint via aria-describedby'
  );
  assert.match(
    html,
    /<textarea\b[^>]*id="editor-secondary"[^>]*aria-describedby="stat-editor-exit-hint"/,
    '#editor-secondary should reference #stat-editor-exit-hint via aria-describedby'
  );
  assert.match(
    html,
    /<div class="status-left">[\s\S]*?<span id="stat-selection"[^>]*>[^<]*<\/span>\s*<span id="stat-editor-exit-hint" class="editor-exit-hint visually-hidden">/,
    '#stat-editor-exit-hint should sit inside #status-bar .status-left after #stat-selection and start visually hidden'
  );
  console.log('PASS: index.html wires aria-describedby on both editors and places #stat-editor-exit-hint in .status-left.');
}

// 5. Localized hint text updates (en & ja), custom shortcut, and F6 fallback
{
  const prevI18n = globalThis.I18N;
  try {
    globalThis.I18N = I18N;
    const { doc, html, editor, editorSecondary, hint } = makeFakeDom('en');

    A11y.syncEditorExitHint(doc, '');
    assert.strictEqual(hint.textContent, 'Tab: indent · F6: exit editor', 'empty shortcut falls back to F6 in English');
    assert.strictEqual(editor.getAttribute('aria-describedby'), 'stat-editor-exit-hint');
    assert.strictEqual(editorSecondary.getAttribute('aria-describedby'), 'stat-editor-exit-hint');

    A11y.syncEditorExitHint(doc, 'Alt+F6');
    assert.strictEqual(hint.textContent, 'Tab: indent · Alt+F6: exit editor', 'custom shortcut updates English hint');

    html.lang = 'ja';
    A11y.refresh(doc);
    assert.strictEqual(hint.textContent, 'Tab: インデント · Alt+F6: エディタから移動', 'refresh keeps custom shortcut after switching to Japanese');

    A11y.syncEditorExitHint(doc, '   ');
    assert.strictEqual(hint.textContent, 'Tab: インデント · F6: エディタから移動', 'whitespace shortcut falls back to F6 in Japanese');
    assert.strictEqual(A11y.resolveEditorExitShortcut(''), 'F6');
    assert.strictEqual(A11y.resolveEditorExitShortcut('Ctrl+Shift+B'), 'Ctrl+Shift+B');
  } finally {
    if (prevI18n === undefined) delete globalThis.I18N;
    else globalThis.I18N = prevI18n;
  }
  console.log('PASS: syncEditorExitHint and refresh localize en/ja text and fall back to F6.');
}

// 6. Focus visibility toggling on focusin / focusout for both editors
{
  const prevI18n = globalThis.I18N;
  try {
    globalThis.I18N = I18N;
    const { doc, editor, editorSecondary, hint, helpBtn } = makeFakeDom('en');

    A11y.init(doc);
    assert.ok(hint.classList.contains('visually-hidden'), 'hint starts visually hidden when neither editor has focus');

    doc.activeElement = editor;
    doc.fire('focusin', { target: editor });
    assert.ok(!hint.classList.contains('visually-hidden'), 'focusing #editor reveals the hint');

    // Moving focus directly from #editor to #editor-secondary keeps the hint visible
    doc.activeElement = editorSecondary;
    doc.fire('focusout', { target: editor, relatedTarget: editorSecondary });
    assert.ok(!hint.classList.contains('visually-hidden'), 'moving directly to #editor-secondary keeps hint visible');
    doc.fire('focusin', { target: editorSecondary });
    assert.ok(!hint.classList.contains('visually-hidden'), 'focusing #editor-secondary keeps hint visible');

    // Moving focus to a non-editor control hides the hint visually while preserving text for aria-describedby
    doc.activeElement = helpBtn;
    doc.fire('focusout', { target: editorSecondary, relatedTarget: helpBtn });
    assert.ok(hint.classList.contains('visually-hidden'), 'leaving editor hides the hint visually');
    assert.strictEqual(hint.textContent, 'Tab: indent · F6: exit editor', 'hint text stays populated while visually hidden');

    // Focusing #editor again and blurring the window (relatedTarget: null) hides it again
    doc.activeElement = editor;
    doc.fire('focusin', { target: editor });
    assert.ok(!hint.classList.contains('visually-hidden'), 're-focusing #editor reveals the hint');
    doc.activeElement = doc.body;
    doc.fire('focusout', { target: editor, relatedTarget: null });
    assert.ok(hint.classList.contains('visually-hidden'), 'blurring editor hides the hint visually');
  } finally {
    if (prevI18n === undefined) delete globalThis.I18N;
    else globalThis.I18N = prevI18n;
  }
  console.log('PASS: focusin/focusout toggles hint visibility cleanly across #editor and #editor-secondary.');
}

// 7. Global F6 / Shift+F6 fallback in app.js when config.shortcuts.focusChrome is cleared
{
  const appSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'app.js'), 'utf8');

  // Extract the exact focusChrome handler block and matchShortcut helpers from app.js
  const matchStart = appSrc.indexOf('  const shortcutParseCache = new Map();');
  const matchEnd = appSrc.indexOf('\n  function updateShortcutLabels()', matchStart);
  assert.ok(matchStart > 0 && matchEnd > matchStart, 'should locate matchShortcut in app.js');
  const matchShortcutSrc = appSrc.slice(matchStart, matchEnd);

  const handlerStart = appSrc.indexOf('    // F6 / Shift+F6 by default');
  const handlerEnd = appSrc.indexOf('    // Full screen (F11 by default).', handlerStart);
  assert.ok(handlerStart > 0 && handlerEnd > handlerStart, 'should locate focusChrome handler in app.js');
  const handlerSrc = appSrc.slice(handlerStart, handlerEnd);

  function runFocusChromeKey(event, focusChromeValue, dialogOpen) {
    const calls = [];
    let prevented = false;
    const e = Object.assign({
      key: 'F6',
      code: 'F6',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault() { prevented = true; }
    }, event);

    const ctx = {
      isMac: false,
      config: { shortcuts: { focusChrome: focusChromeValue } },
      chromeOverlay: { focusBar(dir) { calls.push(dir); } },
      isDialogOpen: () => !!dialogOpen,
      e: e
    };

    vm.runInNewContext(
      matchShortcutSrc + '\n(function () {\n' + handlerSrc + '\n})();',
      ctx
    );
    return { calls, prevented };
  }

  // Cleared focusChrome still falls back to F6 and Shift+F6
  const f6Cleared = runFocusChromeKey({ key: 'F6', code: 'F6', shiftKey: false }, '', false);
  assert.deepStrictEqual(f6Cleared.calls, [1], 'F6 moves focus to chrome bar when focusChrome is cleared');
  assert.strictEqual(f6Cleared.prevented, true);

  const shiftF6Cleared = runFocusChromeKey({ key: 'F6', code: 'F6', shiftKey: true }, '', false);
  assert.deepStrictEqual(shiftF6Cleared.calls, [-1], 'Shift+F6 moves focus backwards when focusChrome is cleared');
  assert.strictEqual(shiftF6Cleared.prevented, true);

  // Open dialog suppresses focusChrome
  const inDialog = runFocusChromeKey({ key: 'F6', code: 'F6', shiftKey: false }, '', true);
  assert.deepStrictEqual(inDialog.calls, [], 'F6 does not steal focus while a dialog is open');
  assert.strictEqual(inDialog.prevented, false);

  // Custom focusChrome shortcut still works
  const custom = runFocusChromeKey({ key: 'F6', code: 'F6', altKey: true, shiftKey: false }, 'Alt+F6', false);
  assert.deepStrictEqual(custom.calls, [1], 'custom Alt+F6 shortcut calls chromeOverlay.focusBar(1)');
  assert.strictEqual(custom.prevented, true);

  console.log('PASS: app.js focusChrome handler keeps F6 / Shift+F6 working when focusChrome is cleared.');
}

// 8. Shared floating-bar helper: Alt+M toggle, Escape dismissal, Tab passthrough, IME guard, focus restoration
{
  assert.strictEqual(A11y.isFloatingBarModeToggleKey({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, code: 'KeyM', key: 'm' }), true);
  assert.strictEqual(A11y.isFloatingBarModeToggleKey({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, code: 'KeyM', key: 'µ' }), true, 'macOS Option+M produces µ but code is KeyM');
  assert.strictEqual(A11y.isFloatingBarModeToggleKey({ altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, code: 'Tab', key: 'Tab' }), false);
  assert.strictEqual(A11y.isFloatingBarModeToggleKey({ altKey: true, ctrlKey: true, metaKey: false, shiftKey: false, code: 'KeyM', key: 'm' }), false);
  assert.strictEqual(A11y.isFloatingBarModeToggleKey({ altKey: true, ctrlKey: false, metaKey: true, shiftKey: false, code: 'KeyM', key: 'm' }), false);
  assert.strictEqual(A11y.isFloatingBarModeToggleKey({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: true, code: 'KeyM', key: 'M' }), false);
  assert.strictEqual(A11y.isFloatingBarModeToggleKey({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, code: 'KeyM', key: 'm', isComposing: true }), false);
  assert.strictEqual(A11y.isFloatingBarModeToggleKey({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, code: 'KeyM', key: 'm', keyCode: 229 }), false);

  const listeners = [];
  let focusedEl = null;
  const openerBtn = {
    id: 'btn-open-bar',
    isConnected: true,
    getBoundingClientRect: () => ({ width: 24, height: 24 }),
    focus() { focusedEl = openerBtn; }
  };
  const editorFallback = {
    id: 'editor',
    isConnected: true,
    focus() { focusedEl = editorFallback; }
  };
  const insideInput = { id: 'inline-prompt-input' };
  const fakeBar = {
    contains: (node) => node === insideInput,
    addEventListener: (type, fn) => { if (type === 'keydown') listeners.push(fn); },
    removeEventListener: (type, fn) => {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    }
  };
  const fakeDoc = { body: {}, activeElement: openerBtn };
  let toggled = 0;
  let closed = 0;
  let open = true;

  const ctrl = A11y.bindFloatingBar(fakeBar, {
    doc: fakeDoc,
    isOpen: () => open,
    onToggleMode: () => { toggled++; },
    onClose: () => { closed++; }
  });

  function fireKey(props) {
    let prevented = false;
    let stopped = false;
    const ev = Object.assign({
      key: '',
      code: '',
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      keyCode: 0,
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; }
    }, props);
    listeners.slice().forEach((fn) => fn(ev));
    return { prevented, stopped };
  }

  // Tab and Shift+Tab pass through untouched
  const tabRes = fireKey({ key: 'Tab', code: 'Tab' });
  assert.strictEqual(tabRes.prevented, false, 'Tab must not be intercepted');
  assert.strictEqual(tabRes.stopped, false);
  assert.strictEqual(toggled, 0);

  const shiftTabRes = fireKey({ key: 'Tab', code: 'Tab', shiftKey: true });
  assert.strictEqual(shiftTabRes.prevented, false, 'Shift+Tab must not be intercepted');
  assert.strictEqual(toggled, 0);

  // Alt+M toggles mode and prevents default (macOS Option character insertion)
  const altMRes = fireKey({ altKey: true, code: 'KeyM', key: 'µ' });
  assert.strictEqual(altMRes.prevented, true);
  assert.strictEqual(altMRes.stopped, true);
  assert.strictEqual(toggled, 1);

  // IME composing suppresses Alt+M and Escape
  const imeAltM = fireKey({ altKey: true, code: 'KeyM', key: 'm', isComposing: true });
  assert.strictEqual(imeAltM.prevented, false);
  assert.strictEqual(toggled, 1);

  const imeEsc = fireKey({ key: 'Escape', code: 'Escape', keyCode: 229 });
  assert.strictEqual(imeEsc.prevented, false);
  assert.strictEqual(closed, 0);

  // Escape dismisses bar
  const escRes = fireKey({ key: 'Escape', code: 'Escape' });
  assert.strictEqual(escRes.prevented, true);
  assert.strictEqual(escRes.stopped, true);
  assert.strictEqual(closed, 1);

  // Opener focus restoration prefers remembered opener outside bar, falls back when hidden/disconnected
  ctrl.rememberOpener(openerBtn);
  ctrl.rememberOpener(insideInput); // inside bar is ignored
  assert.strictEqual(ctrl.restoreFocus(editorFallback), openerBtn);
  assert.strictEqual(focusedEl, openerBtn);

  openerBtn.isConnected = false;
  ctrl.rememberOpener(openerBtn);
  assert.strictEqual(ctrl.restoreFocus(editorFallback), editorFallback);
  assert.strictEqual(focusedEl, editorFallback);

  ctrl.destroy();
  assert.strictEqual(listeners.length, 0);
  console.log('PASS: A11y.bindFloatingBar handles Alt+M, Escape, IME guards, Tab passthrough, and focus restoration.');
}

// 9. Native button markup for floating-bar badges, native Tab order for scraps filter, and updated EN/JA hints
{
  const indexHtml = fs.readFileSync(path.join(FRONTEND_DIR, 'index.html'), 'utf8');
  const scrapsHtml = fs.readFileSync(path.join(FRONTEND_DIR, 'partials', 'scraps-search-modal.html'), 'utf8');

  assert.match(indexHtml, /<button\b[^>]*type="button"[^>]*id="inline-prompt-badge"[^>]*aria-pressed="false"/, '#inline-prompt-badge must be a native button with aria-pressed');
  assert.match(indexHtml, /<button\b[^>]*type="button"[^>]*id="cli-filter-badge"[^>]*aria-pressed="false"/, '#cli-filter-badge must be a native button with aria-pressed');
  assert.ok(!/<button\b[^>]*id="btn-scraps-filter"[^>]*tabindex="-1"/.test(scrapsHtml), '#btn-scraps-filter must not have tabindex="-1"');

  for (const lang of ['en', 'ja']) {
    assert.ok(I18N[lang].commandBarBadgeHint.includes('Alt+M'), `${lang}.commandBarBadgeHint should mention Alt+M`);
    assert.ok(I18N[lang].inlinePromptBadgeHint.includes('Alt+M'), `${lang}.inlinePromptBadgeHint should mention Alt+M`);
    assert.ok(I18N[lang].askKeysHint.includes('Alt+M'), `${lang}.askKeysHint should mention Alt+M`);
    assert.ok(I18N[lang].rewriteKeysHint.includes('Alt+M'), `${lang}.rewriteKeysHint should mention Alt+M`);
    assert.ok(I18N[lang].scrapsSearchHint.includes('Shift+Enter') && !I18N[lang].scrapsSearchHint.includes('Tab:'), `${lang}.scrapsSearchHint should mention Shift+Enter instead of Tab`);
    assert.ok(I18N[lang].scrapsSearchHintMeaning.includes('Shift+Enter') && !I18N[lang].scrapsSearchHintMeaning.includes('Tab:'), `${lang}.scrapsSearchHintMeaning should mention Shift+Enter instead of Tab`);
  }
  console.log('PASS: Floating-bar badges use native buttons, scraps filter has native Tab order, and EN/JA hints reflect Alt+M / Shift+Enter.');
}

console.log('a11y_test: all assertions passed');
