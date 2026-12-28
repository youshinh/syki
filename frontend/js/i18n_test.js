// Regression tests for frontend/js/i18n.js:
// - Rejects duplicate translation keys within any locale block (I18N.en, I18N.ja, ...).
// - Verifies I18N.en and I18N.ja define identical key sets with string values.
// - Checks active runtime strings for previously shadowed keys.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const I18N_PATH = path.join(__dirname, 'i18n.js');
const I18N_EN_PATH = path.join(__dirname, 'i18n_en.js');
const I18N_JA_PATH = path.join(__dirname, 'i18n_ja.js');

/**
 * Tokenize JS source into structural tokens while skipping whitespace and comments.
 * Returns tokens of kind: 'ident', 'string', 'punct' (only '{', '}', ':', ',').
 */
function tokenizeI18nObject(source) {
  const tokens = [];
  let i = 0;
  let line = 1;
  const len = source.length;

  while (i < len) {
    const ch = source[i];

    // Whitespace
    if (ch === '\n') {
      line++;
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Line comment
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }

    // Block comment
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line++;
        i++;
      }
      i += 2;
      continue;
    }

    // String or template literal
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      const startLine = line;
      let value = '';
      i++;
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\') {
          if (i + 1 < len) {
            if (source[i + 1] === '\n') line++;
            value += source[i] + source[i + 1];
            i += 2;
            continue;
          }
        }
        if (source[i] === '\n') line++;
        value += source[i];
        i++;
      }
      i++; // closing quote
      tokens.push({ kind: 'string', value, line: startLine });
      continue;
    }

    // Identifier
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      const startLine = line;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) i++;
      tokens.push({ kind: 'ident', value: source.slice(start, i), line: startLine });
      continue;
    }

    // Punctuation relevant to object literals
    if (ch === '{' || ch === '}' || ch === ':' || ch === ',') {
      tokens.push({ kind: 'punct', value: ch, line });
      i++;
      continue;
    }

    i++;
  }

  return tokens;
}

/**
 * Parse the `const I18N = { ... }` object literal and detect duplicate keys
 * in each locale object (depth 2) as well as duplicate locale blocks (depth 1).
 */
function findDuplicateLocaleKeys(source) {
  const tokens = tokenizeI18nObject(source);

  // Locate `I18N` followed by `{`
  let idx = tokens.findIndex((t) => t.kind === 'ident' && t.value === 'I18N');
  assert.ok(idx !== -1, 'Expected I18N declaration in i18n source');
  while (idx < tokens.length && !(tokens[idx].kind === 'punct' && tokens[idx].value === '{')) {
    idx++;
  }
  assert.ok(idx < tokens.length, 'Expected opening brace for I18N object');

  const duplicates = [];
  const localeSeen = new Map();
  const localeKeys = {};
  let depth = 0;
  let currentLocale = null;

  for (let i = idx; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === 'punct' && tok.value === '{') {
      depth++;
      continue;
    }
    if (tok.kind === 'punct' && tok.value === '}') {
      if (depth === 2) {
        currentLocale = null;
      }
      depth--;
      if (depth === 0) break;
      continue;
    }

    const next = tokens[i + 1];
    const isKey = (tok.kind === 'ident' || tok.kind === 'string') &&
      next && next.kind === 'punct' && next.value === ':';

    if (!isKey) continue;

    if (depth === 1) {
      currentLocale = tok.value;
      if (localeSeen.has(currentLocale)) {
        duplicates.push({
          locale: '<root>',
          key: currentLocale,
          firstLine: localeSeen.get(currentLocale),
          duplicateLine: tok.line,
        });
      } else {
        localeSeen.set(currentLocale, tok.line);
        localeKeys[currentLocale] = new Map();
      }
    } else if (depth === 2 && currentLocale) {
      const seen = localeKeys[currentLocale];
      if (seen.has(tok.value)) {
        duplicates.push({
          locale: currentLocale,
          key: tok.value,
          firstLine: seen.get(tok.value),
          duplicateLine: tok.line,
        });
      } else {
        seen.set(tok.value, tok.line);
      }
    }
  }

  return { duplicates, localeKeys };
}

// 0. Self-test: verify duplicate detector catches duplicates in both locales
{
  const synthetic = `const I18N = {
    en: {
      foo: "first",
      // comment with foo: "ignored"
      bar: "value with { brace }",
      foo: "second",
    },
    ja: {
      "baz": "1",
      baz: "2",
    }
  };`;
  const { duplicates } = findDuplicateLocaleKeys(synthetic);
  assert.equal(duplicates.length, 2, 'duplicate detector must catch synthetic duplicate keys');
  assert.equal(duplicates[0].locale, 'en');
  assert.equal(duplicates[0].key, 'foo');
  assert.equal(duplicates[1].locale, 'ja');
  assert.equal(duplicates[1].key, 'baz');
}

// 1. Parse frontend/js/i18n_en.js and frontend/js/i18n_ja.js and reject any duplicate keys
const runtimeSource = fs.readFileSync(I18N_PATH, 'utf8');
const enSource = fs.readFileSync(I18N_EN_PATH, 'utf8');
const jaSource = fs.readFileSync(I18N_JA_PATH, 'utf8');
const extractDictObject = (src, label) => {
  const start = src.indexOf('const dict = {');
  const end = src.indexOf('\n  };', start);
  assert.ok(start >= 0 && end > start, `Expected "const dict = { ... };" in ${label}`);
  return src.slice(start + 'const dict = '.length, end + '\n  }'.length);
};
const combinedForDupCheck = `const I18N = {\n  en: ${extractDictObject(enSource, 'i18n_en.js')},\n  ja: ${extractDictObject(jaSource, 'i18n_ja.js')}\n};`;
const { duplicates, localeKeys } = findDuplicateLocaleKeys(combinedForDupCheck);
assert.deepEqual(
  duplicates,
  [],
  `Duplicate i18n keys found:\n${duplicates.map((d) => `  ${d.locale}.${d.key} (lines ${d.firstLine} and ${d.duplicateLine})`).join('\n')}`
);
assert.ok(localeKeys.en && localeKeys.en.size > 0, 'I18N.en must contain translation keys');
assert.ok(localeKeys.ja && localeKeys.ja.size > 0, 'I18N.ja must contain translation keys');

// 2. Evaluate frontend/js/i18n.js + i18n_en.js + i18n_ja.js and verify equal key sets & string values
const source = [runtimeSource, enSource, jaSource].join('\n');
const I18N = vm.runInNewContext(`${source}\n;I18N;`, {});
assert.ok(I18N && typeof I18N === 'object', 'I18N must evaluate to an object');

const enKeys = Object.keys(I18N.en).sort();
const jaKeys = Object.keys(I18N.ja).sort();
const enSet = new Set(enKeys);
const jaSet = new Set(jaKeys);
const onlyInEn = enKeys.filter((k) => !jaSet.has(k));
const onlyInJa = jaKeys.filter((k) => !enSet.has(k));

assert.deepEqual(onlyInEn, [], `Keys present in I18N.en but missing in I18N.ja: ${onlyInEn.join(', ')}`);
assert.deepEqual(onlyInJa, [], `Keys present in I18N.ja but missing in I18N.en: ${onlyInJa.join(', ')}`);
assert.equal(enKeys.length, localeKeys.en.size, 'Parsed en key count must match runtime I18N.en key count');
assert.equal(jaKeys.length, localeKeys.ja.size, 'Parsed ja key count must match runtime I18N.ja key count');

for (const locale of ['en', 'ja']) {
  for (const [key, val] of Object.entries(I18N[locale])) {
    assert.equal(typeof val, 'string', `I18N.${locale}.${key} must be a string`);
  }
}

// 3. Verify active runtime strings for the previously shadowed keys
assert.equal(I18N.en.tabShortcuts, 'Shortcuts');
assert.equal(I18N.en.cliError, 'CLI error: {err}');
assert.equal(I18N.en.autoMaxTokensLabel, 'Ghost Text Max Tokens (5–100, default 30):');

assert.equal(I18N.ja.tabShortcuts, 'ショートカット');
assert.equal(I18N.ja.cliError, 'CLIエラー: {err}');
assert.equal(I18N.ja.autoMaxTokensLabel, '入力予測 最大トークン数 (5–100, 既定30):');

// 4. Verify backfilled keys exist in both en and ja with expected values
const BACKFILLED_KEYS = [
  'scrapsSearchError', 'agentHarnessNoTask', 'agentDispatchNoText',
  'piiConfirmSummary', 'piiConfirmItemOne', 'piiConfirmItemMany',
  'piiConfirmIrreversible', 'piiConfirmModalFallbackPrompt',
  'piiCheckZeroHits', 'piiHashMismatch',
  'piiCatOrg', 'piiCatPerson', 'piiCatProject', 'piiCatEmail', 'piiCatPhone',
  'piiCatAddress', 'piiCatId', 'piiCatFin', 'piiCatTech', 'piiCatKey',
  'piiCatCustom', 'piiCatEntity',
  'liteStatusChecking', 'liteStatusInstalled', 'liteStatusMissing', 'liteRemoved',
  'liteInstallBtn', 'liteInstallHint',
  'localStageMetadata', 'piiFilterProgressLabel',
  'sykiDiagramInstallFirstCue', 'sykiDiagramBusyWaitLite',
  'aiTierTabsLabel', 'thinkingMaxOutputPlaceholder',
  'aiSetupBannerLocal', 'aiSetupBannerCloud', 'aiQuickPickAriaLabel',
  'aiQuickPickGemini', 'aiQuickPickOpenAI', 'aiQuickPickClaude', 'aiQuickPickOpenRouter',
  'zoomPopoverLabel', 'zoomOutTitle', 'zoomInTitle', 'zoomResetTitle', 'zoomResetBtn',
  'sykiDiagramInstallProgressLabel', 'aiChoiceLiteProgressLabel',
];
for (const key of BACKFILLED_KEYS) {
  assert.ok(typeof I18N.en[key] === 'string' && I18N.en[key].length > 0, `Missing or empty I18N.en.${key}`);
  assert.ok(typeof I18N.ja[key] === 'string' && I18N.ja[key].length > 0, `Missing or empty I18N.ja.${key}`);
}

for (const removedKey of [
  'tabSync',
  'voiceApiStyleInteractions', 'voiceApiStyleGenerateContent', 'cliModelHint',
  'piiLayer2Failed', 'piiCheckFailedBlocked',
  'liteRuntimeInstalled', 'liteRuntimeMissing', 'liteVersionInstalled', 'liteVersionMissing',
  'liteDownloadCanceled', 'liteDownloadFailed', 'liteDownloadPreparing',
  'liteDownloadProgress', 'liteDownloadCompleted', 'aiChoiceLiteProgress', 'sykiDiagramInstallProgress',
]) {
  assert.equal(I18N.en[removedKey], undefined, `Unused ${removedKey} should be removed from I18N.en`);
  assert.equal(I18N.ja[removedKey], undefined, `Unused ${removedKey} should be removed from I18N.ja`);
}
for (const key of ['statAiTitleNotSet', 'askLlmNotConfigured', 'cmdPaletteAiSetupDesc']) {
  assert.ok(I18N.en[key].includes('Settings › AI'), `I18N.en.${key} should reference Settings › AI`);
  assert.ok(!I18N.en[key].includes('AI Models'), `I18N.en.${key} should not reference AI Models`);
  assert.ok(I18N.ja[key].includes('設定 › AI'), `I18N.ja.${key} should reference 設定 › AI`);
  assert.ok(!I18N.ja[key].includes('設定 › AIモデル'), `I18N.ja.${key} should not reference 設定 › AIモデル`);
}
for (const key of ['llmErrConnCloud', 'llmErrAuth', 'llmErrModel', 'piiOpenAiModelsBtn', 'pasteImageSavedNoVision']) {
  assert.ok(I18N.en[key].includes('AI'), `I18N.en.${key} should reference the AI tab`);
  assert.ok(!I18N.en[key].includes('AI Models'), `I18N.en.${key} should not reference AI Models`);
  assert.ok(I18N.ja[key].includes('AI'), `I18N.ja.${key} should reference the AI tab`);
  assert.ok(!/AI\s*モデル/.test(I18N.ja[key]), `I18N.ja.${key} should not reference AIモデル`);
}
assert.ok(I18N.en.askUnknownCommand.includes('{command}'), 'I18N.en.askUnknownCommand should include {command}');
assert.ok(!I18N.en.askUnknownCommand.includes('SKILL.md'), 'I18N.en.askUnknownCommand must not expose SKILL.md');
assert.ok(I18N.ja.askUnknownCommand.includes('{command}'), 'I18N.ja.askUnknownCommand should include {command}');
assert.ok(!I18N.ja.askUnknownCommand.includes('SKILL.md'), 'I18N.ja.askUnknownCommand must not expose SKILL.md');

// 5. Verify app.js t(key, params) respects string fallbacks without overriding caller fallback text
{
  const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const m = appSrc.match(/function t\(key, params\) \{[\s\S]*?\n  \}/);
  assert.ok(m, 'Expected function t(key, params) in frontend/js/app.js');
  const tFn = vm.runInNewContext(
    `const config = { general: { language: 'ja' } };\n${source}\n${m[0]}\nt;`,
    {}
  );
  assert.equal(tFn('scrapsSearchError'), I18N.ja.scrapsSearchError);
  assert.equal(tFn('nonExistentTestKey', 'Caller fallback'), 'Caller fallback');
  assert.equal(tFn('nonExistentTestKey'), 'nonExistentTestKey');
  assert.equal(tFn('piiConfirmSummary', { masked: 3, total: 4 }), '3/4件を仮名化（外すとそのまま送信）');

  // 5b. Verify t() resolves {key:...} tokens via formatShortcutForDisplay on macOS vs Windows/Linux
  const fmtStart = appSrc.indexOf('  function formatShortcutForDisplay(shortcutStr) {');
  const fmtEnd = appSrc.indexOf('\n  // A palette description', fmtStart);
  assert.ok(fmtStart > 0 && fmtEnd > fmtStart, 'Expected formatShortcutForDisplay in frontend/js/app.js');
  const fmtSrc = appSrc.slice(fmtStart, fmtEnd);

  const SHORTCUT_KEYS = [
    'saveFailedTabTitle',
    'diskChangedUnsaved',
    'diskConflictTabTitle',
    'pasteHtmlMdLabel',
    'pasteHtmlMdHint',
    'pasteImageOcrLabel',
    'pasteImageOcrHint',
    'barVoiceHint',
    'commandBarBadgeHint',
    'askKeysHint',
    'rewriteKeysHint',
  ];
  for (const lang of ['en', 'ja']) {
    const tMac = vm.runInNewContext(
      `const isMac = true;\nconst config = { general: { language: '${lang}' } };\n${source}\n${fmtSrc}\n${m[0]}\nt;`,
      {}
    );
    const tWin = vm.runInNewContext(
      `const isMac = false;\nconst config = { general: { language: '${lang}' } };\n${source}\n${fmtSrc}\n${m[0]}\nt;`,
      {}
    );
    for (const key of SHORTCUT_KEYS) {
      const params = key === 'diskChangedUnsaved' ? { title: 'note.md' } : undefined;
      const macOut = tMac(key, params);
      const winOut = tWin(key, params);
      assert.ok(!macOut.includes('{key:'), `macOS ${lang}.${key} must not leave raw {key:...} token: ${macOut}`);
      assert.ok(!winOut.includes('{key:'), `Win/Linux ${lang}.${key} must not leave raw {key:...} token: ${winOut}`);
      assert.ok(!/(?:Ctrl|Alt)\+/.test(macOut), `macOS ${lang}.${key} must not show Ctrl+/Alt+: ${macOut}`);
      assert.ok(/(?:Cmd|Option)\+/.test(macOut), `macOS ${lang}.${key} must show Cmd+/Option+: ${macOut}`);
      assert.ok(/(?:Ctrl|Alt)\+/.test(winOut), `Win/Linux ${lang}.${key} must show Ctrl+/Alt+: ${winOut}`);
      assert.ok(!/(?:Cmd|Option)\+/.test(winOut), `Win/Linux ${lang}.${key} must not show Cmd+/Option+: ${winOut}`);
    }
    // User-supplied params containing {key:...} must NOT be expanded as shortcut tokens
    const literalOut = tMac('diskChangedUnsaved', { title: '{key:Ctrl+S}.md' });
    assert.ok(literalOut.includes('{key:Ctrl+S}.md'), 'user param must not be expanded as a shortcut token');
    assert.ok(literalOut.includes('Cmd+S'), 'template shortcut token must still expand on macOS');
  }

  // 5c. Verify updateApiKeyPlaceholders falls back to localized data-i18n-placeholder when mainKey is empty and isLocal is false
  const settingsHelpSrc = fs.readFileSync(path.join(__dirname, 'deferred_settings_help.js'), 'utf8');
  const updMatch = settingsHelpSrc.match(/function updateApiKeyPlaceholders\(\) \{[\s\S]*?\n  \}/);
  assert.ok(updMatch, 'Expected function updateApiKeyPlaceholders() in frontend/js/deferred_settings_help.js');
  for (const lang of ['en', 'ja']) {
    const nodes = {
      'cfg-api-key': { value: '' },
      'cfg-base-url': { value: 'https://api.openai.com/v1' },
      'cfg-vision-api-key': { placeholder: 'stale', getAttribute: (a) => (a === 'data-i18n-placeholder' ? 'visionApiKeyPlaceholder' : null) },
      'cfg-image-api-key': { placeholder: 'stale', getAttribute: (a) => (a === 'data-i18n-placeholder' ? 'imageApiKeyPlaceholder' : null) },
      'cfg-auto-api-key': { placeholder: 'stale', getAttribute: (a) => (a === 'data-i18n-placeholder' ? 'autoApiKeyPlaceholder' : null) },
      'cfg-action-api-key': { placeholder: 'stale', getAttribute: (a) => (a === 'data-i18n-placeholder' ? 'actionApiKeyPlaceholder' : null) },
      'cfg-semantic-api-key': { placeholder: 'stale', getAttribute: (a) => (a === 'data-i18n-placeholder' ? 'semanticApiKeyPlaceholder' : null) },
    };
    vm.runInNewContext(
      `${updMatch[0]}\nupdateApiKeyPlaceholders();`,
      {
        document: { getElementById: (id) => nodes[id] || null },
        t: (k) => (I18N[lang] && I18N[lang][k]) || k,
      }
    );
    assert.equal(nodes['cfg-vision-api-key'].placeholder, I18N[lang].visionApiKeyPlaceholder);
    assert.equal(nodes['cfg-image-api-key'].placeholder, I18N[lang].imageApiKeyPlaceholder);
    assert.equal(nodes['cfg-auto-api-key'].placeholder, I18N[lang].autoApiKeyPlaceholder);
    assert.equal(nodes['cfg-action-api-key'].placeholder, I18N[lang].actionApiKeyPlaceholder);
    assert.equal(nodes['cfg-semantic-api-key'].placeholder, I18N[lang].semanticApiKeyPlaceholder);
  }
}

// 6. Verify SykiI18n helpers exposed on globalThis in a blank sandbox (no window/document)
{
  const sandbox = {};
  vm.runInNewContext(source, sandbox);
  const SykiI18n = sandbox.SykiI18n;
  assert.ok(SykiI18n && typeof SykiI18n === 'object', 'Expected SykiI18n on globalThis');
  assert.equal(typeof SykiI18n.getUILang, 'function');
  assert.equal(typeof SykiI18n.interpolate, 'function');
  assert.equal(typeof SykiI18n.translate, 'function');

  // getUILang: empty/missing documentElement.lang respects defaultLang
  const emptyDoc = { documentElement: { lang: '' } };
  const unsetDoc = { documentElement: {} };
  const enDoc = { documentElement: { lang: 'en' } };
  const jaDoc = { documentElement: { lang: 'ja' } };
  const jaJpDoc = { documentElement: { lang: 'ja-JP' } };
  const enUsDoc = { documentElement: { lang: 'en-US' } };

  assert.equal(SykiI18n.getUILang({ doc: emptyDoc }), 'en');
  assert.equal(SykiI18n.getUILang({ doc: emptyDoc, defaultLang: 'ja' }), 'ja');
  assert.equal(SykiI18n.getUILang({ doc: unsetDoc, defaultLang: 'ja' }), 'ja');
  assert.equal(SykiI18n.getUILang({ defaultLang: 'ja' }), 'ja');
  assert.equal(SykiI18n.getUILang({ doc: enDoc, defaultLang: 'ja' }), 'en');
  assert.equal(SykiI18n.getUILang({ doc: jaDoc, defaultLang: 'en' }), 'ja');
  assert.equal(SykiI18n.getUILang({ doc: jaJpDoc, defaultLang: 'en' }), 'ja');
  assert.equal(SykiI18n.getUILang({ doc: enUsDoc, defaultLang: 'ja' }), 'en');

  // interpolate: placeholder substitution
  assert.equal(SykiI18n.interpolate('Hello {name}', { name: 'Syki' }), 'Hello Syki');
  assert.equal(SykiI18n.interpolate('{a}/{b} ({a})', { a: 0, b: 4 }), '0/4 (0)');
  assert.equal(SykiI18n.interpolate('No params {x}'), 'No params {x}');
  assert.equal(SykiI18n.interpolate('Price: {p}', { p: '$& $$' }), 'Price: $& $$');

  // translate: en, ja, placeholder substitution, missing keys, fallback & fallbackTable
  assert.equal(SykiI18n.translate('tabShortcuts', { doc: enDoc }), 'Shortcuts');
  assert.equal(SykiI18n.translate('tabShortcuts', { doc: jaDoc }), 'ショートカット');
  assert.equal(SykiI18n.translate('tabShortcuts', { doc: emptyDoc, defaultLang: 'ja' }), 'ショートカット');
  assert.equal(SykiI18n.translate('tabShortcuts', { doc: emptyDoc, defaultLang: 'en' }), 'Shortcuts');
  assert.equal(
    SykiI18n.translate('cliError', { doc: enDoc, params: { err: 'boom' } }),
    'CLI error: boom'
  );
  assert.equal(
    SykiI18n.translate('cliError', { doc: jaDoc, params: { err: 'boom' } }),
    'CLIエラー: boom'
  );
  assert.equal(SykiI18n.translate('missingKeyXYZ', { doc: enDoc }), 'missingKeyXYZ');
  assert.equal(
    SykiI18n.translate('missingKeyXYZ', { doc: enDoc, fallback: 'Fallback {n}', params: { n: 2 } }),
    'Fallback 2'
  );
  assert.equal(
    SykiI18n.translate('customOnlyKey', {
      doc: enDoc,
      defaultLang: 'ja',
      fallbackTable: { en: { customOnlyKey: 'EN {v}' }, ja: { customOnlyKey: 'JA {v}' } },
      params: { v: 7 }
    }),
    'EN 7'
  );
  assert.equal(
    SykiI18n.translate('flatOnlyKey', {
      doc: emptyDoc,
      defaultLang: 'ja',
      fallbackTable: { flatOnlyKey: 'Flat {v}' },
      params: { v: 9 }
    }),
    'Flat 9'
  );
}

// 7. Verify CommonJS require('./i18n.js') export, bridge.t precedence, and global.I18N override
{
  const cjsI18n = require('./i18n.js');
  assert.ok(cjsI18n && typeof cjsI18n === 'object', 'Expected CommonJS export from i18n.js');
  assert.equal(typeof cjsI18n.getUILang, 'function');
  assert.equal(typeof cjsI18n.interpolate, 'function');
  assert.equal(typeof cjsI18n.translate, 'function');
  assert.equal(globalThis.SykiI18n, cjsI18n, 'Expected globalThis.SykiI18n to match CommonJS export');

  // bridge.t precedence and fallback on identity/throw
  const okBridge = { t: (k, p) => (k === 'tabShortcuts' ? `Bridged:${p && p.v}` : k) };
  const throwingBridge = { t: () => { throw new Error('boom'); } };
  const enDoc = { documentElement: { lang: 'en' } };
  assert.equal(
    cjsI18n.translate('tabShortcuts', { bridge: okBridge, doc: enDoc, params: { v: 42 } }),
    'Bridged:42'
  );
  assert.equal(
    cjsI18n.translate('cliError', { bridge: okBridge, doc: enDoc, params: { err: 'x' } }),
    'CLI error: x'
  );
  assert.equal(
    cjsI18n.translate('tabShortcuts', { bridge: throwingBridge, doc: enDoc }),
    'Shortcuts'
  );

  // global.I18N override in Node is honored
  const prevGlobalI18N = global.I18N;
  try {
    global.I18N = { en: { tabShortcuts: 'Overridden Shortcuts' }, ja: { tabShortcuts: '上書き' } };
    assert.equal(cjsI18n.translate('tabShortcuts', { doc: enDoc }), 'Overridden Shortcuts');
    assert.equal(
      cjsI18n.translate('tabShortcuts', { doc: { documentElement: { lang: 'ja' } } }),
      '上書き'
    );
  } finally {
    if (prevGlobalI18N === undefined) delete global.I18N;
    else global.I18N = prevGlobalI18N;
  }
  assert.equal(cjsI18n.translate('tabShortcuts', { doc: enDoc }), 'Shortcuts');
}

// 8. Verify lazy locale loading (i18n.js + i18n_en.js without i18n_ja.js, then ensureLocale('ja'))
{
  const appended = [];
  const fakeDoc = {
    documentElement: { lang: 'en' },
    createElement: (tag) => ({ tagName: tag.toUpperCase(), src: '', async: true, onload: null, onerror: null }),
    head: {
      appendChild: (el) => {
        appended.push(el);
        if (el.src.includes('i18n_ja.js')) {
          vm.runInContext(jaSource, lazyCtx);
        }
        if (typeof el.onload === 'function') el.onload();
      },
    },
  };
  const lazyWin = { document: fakeDoc };
  const lazyCtx = vm.createContext({ window: lazyWin, document: fakeDoc, Promise, Object, Error, String });
  vm.runInContext(`${runtimeSource}\n${enSource}`, lazyCtx);
  assert.equal(lazyWin.SykiI18n.hasLocale('en'), true, 'en locale must be loaded initially');
  assert.equal(lazyWin.SykiI18n.hasLocale('ja'), false, 'ja locale must not be loaded initially');
  const p1 = lazyWin.SykiI18n.ensureLocale('ja');
  const p2 = lazyWin.SykiI18n.ensureLocale('ja');
  assert.equal(appended.length, 1, 'ensureLocale must deduplicate concurrent locale loads');
  assert.ok(appended[0].src.includes('js/i18n_ja.js'), 'ensureLocale("ja") must load js/i18n_ja.js');
  assert.equal(lazyWin.SykiI18n.hasLocale('ja'), true, 'ja locale must be registered after script load');
  assert.equal(lazyWin.SykiI18n.translate('preview', { lang: 'ja' }), 'プレビュー');
  assert.ok(p1 && p2);
}

// 9. Static HTML contract: reject any data-i18n element wrapping child element tags in index.html & partials
{
  const VOID_TAGS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr',
  ]);

  function findDataI18nContainerViolations(html, fileLabel) {
    const violations = [];
    // Strip HTML comments while preserving newlines so line numbers stay accurate
    const cleaned = html.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
    const tagRe = /<\/?([A-Za-z][A-Za-z0-9-]*)([^<>]*)>/g;
    const stack = [];
    let match;
    while ((match = tagRe.exec(cleaned)) !== null) {
      const fullTag = match[0];
      const tagName = match[1].toLowerCase();
      const attrs = match[2] || '';
      const isClosing = fullTag.startsWith('</');
      const isSelfClosing = fullTag.endsWith('/>') || VOID_TAGS.has(tagName);

      if (isClosing) {
        for (let i = stack.length - 1; i >= 0; i--) {
          if (stack[i].tagName === tagName) {
            stack.length = i;
            break;
          }
        }
        continue;
      }

      // If any open ancestor has data-i18n, this child element tag would be wiped by textContent assignment
      for (let i = 0; i < stack.length; i++) {
        if (stack[i].dataI18nKey && !stack[i].reported) {
          stack[i].reported = true;
          violations.push({
            file: fileLabel,
            line: stack[i].line,
            tag: stack[i].tagName,
            id: stack[i].id,
            key: stack[i].dataI18nKey,
            childTag: tagName,
          });
        }
      }

      if (!isSelfClosing) {
        const i18nMatch = attrs.match(/\bdata-i18n\s*=\s*(?:"([^"]+)"|'([^']+)')/);
        const idMatch = attrs.match(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/);
        const line = cleaned.slice(0, match.index).split('\n').length;
        stack.push({
          tagName,
          dataI18nKey: i18nMatch ? (i18nMatch[1] || i18nMatch[2]) : null,
          id: idMatch ? (idMatch[1] || idMatch[2]) : null,
          line,
          reported: false,
        });
      }
    }
    return violations;
  }

  // Self-test: synthetic outer data-i18n wrapping <svg> and <span> must be rejected
  {
    const badHtml = '<div id="preview-badge" data-i18n="preview"><svg><circle cx="12" cy="12" r="3"/></svg><span data-i18n="preview">Preview</span></div>';
    const goodHtml = '<div id="preview-badge" data-i18n-title="preview"><svg><circle cx="12" cy="12" r="3"/></svg><span data-i18n="preview">Preview</span></div>';
    const badHits = findDataI18nContainerViolations(badHtml, 'synthetic-bad.html');
    assert.equal(badHits.length, 1, 'HTML scanner must reject data-i18n element wrapping child tags');
    assert.equal(badHits[0].id, 'preview-badge');
    assert.equal(badHits[0].key, 'preview');
    assert.equal(badHits[0].childTag, 'svg');
    assert.deepEqual(
      findDataI18nContainerViolations(goodHtml, 'synthetic-good.html'),
      [],
      'HTML scanner must allow data-i18n-title on container and data-i18n on leaf span'
    );
  }

  const frontendDir = path.join(__dirname, '..');
  const htmlFiles = [path.join(frontendDir, 'index.html')];
  const partialsDir = path.join(frontendDir, 'partials');
  if (fs.existsSync(partialsDir)) {
    for (const entry of fs.readdirSync(partialsDir).sort()) {
      if (entry.endsWith('.html')) htmlFiles.push(path.join(partialsDir, entry));
    }
  }
  const allViolations = [];
  for (const filePath of htmlFiles) {
    const rel = path.relative(frontendDir, filePath).replace(/\\/g, '/');
    const html = fs.readFileSync(filePath, 'utf8');
    allViolations.push(...findDataI18nContainerViolations(html, rel));
  }
  assert.deepEqual(
    allViolations,
    [],
    `Elements with data-i18n must not wrap child element tags (translateDomSubtree overwrites textContent):\n${allViolations.map((v) => `  ${v.file}:${v.line} <${v.tag}${v.id ? ` id="${v.id}"` : ''} data-i18n="${v.key}"> wraps <${v.childTag}>`).join('\n')}`
  );
}

// 10. Deferred menu & popover hydration contract: translates both text and title attributes for all locales (en & ja)
{
  const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const frontendDir = path.join(__dirname, '..');

  // 10a. Verify deferred menu/popover ensureModalHydrated calls do not pass skipTitles: true
  const deferredMenuIds = [
    'context-menu',
    'ctx-format-submenu',
    'tab-context-menu',
    'agent-tab-context-menu',
    'status-context-menu',
    'encoding-popover',
    'zoom-popover',
  ];
  for (const id of deferredMenuIds) {
    const callRe = new RegExp(`ensureModalHydrated\\(\\s*['"]${id}['"][\\s\\S]*?\\);`);
    const callMatch = appSrc.match(callRe);
    assert.ok(callMatch, `Expected ensureModalHydrated call for #${id} in frontend/js/app.js`);
    assert.ok(
      !/skipTitles\s*:\s*true/.test(callMatch[0]),
      `ensureModalHydrated('${id}', ...) must not pass skipTitles: true`
    );
  }

  // 10b. Execute real translateDomSubtree + ensureModalHydrated from app.js against actual partial HTMLs in en and ja
  const tStart = appSrc.indexOf('  function translateDomSubtree(root, skipTitles) {');
  const tEnd = appSrc.indexOf('\n  let deferredModalI18nPending', tStart);
  assert.ok(tStart > 0 && tEnd > tStart, 'Expected translateDomSubtree in frontend/js/app.js');

  const hStart = appSrc.indexOf('  function ensureModalHydrated(');
  const hEnd = appSrc.indexOf('\n  if (window.TaskManager &&', hStart);
  assert.ok(hStart > 0 && hEnd > hStart, 'Expected ensureModalHydrated in frontend/js/app.js');

  function parsePartialElements(html) {
    const elements = [];
    const openRe = /<([A-Za-z][A-Za-z0-9-]*)\b([^<>]*)>([^<]*)/g;
    let m;
    while ((m = openRe.exec(html)) !== null) {
      const attrs = {};
      const attrRe = /([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"/g;
      let am;
      while ((am = attrRe.exec(m[2])) !== null) {
        attrs[am[1]] = am[2];
      }
      if (!attrs['data-i18n'] && !attrs['data-i18n-title'] && !attrs['data-i18n-placeholder'] && !attrs['data-i18n-aria-label'] && !attrs['data-i18n-label'] && !attrs.id) {
        continue;
      }
      elements.push({
        tag: m[1].toLowerCase(),
        id: attrs.id || '',
        textContent: m[3].trim(),
        title: attrs.title || '',
        placeholder: attrs.placeholder || '',
        _attrs: attrs,
        getAttribute(name) { return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null; },
        setAttribute(name, val) { this._attrs[name] = String(val); },
      });
    }
    return elements;
  }

  async function hydratePartialInLocale(modalId, partialRelPath, lang) {
    const html = fs.readFileSync(path.join(frontendDir, partialRelPath), 'utf8');
    let hydratedRoot = null;
    const fakeDoc = {
      getElementById(id) {
        if (id === modalId) return hydratedRoot;
        if (id === 'app') {
          return {
            appendChild(frag) {
              const allNodes = parsePartialElements(frag._html);
              const rootNode = allNodes.find((n) => n.id === modalId) || {
                id: modalId,
                textContent: '',
                title: '',
                placeholder: '',
                _attrs: {},
                getAttribute() { return null; },
                setAttribute() {},
              };
              const descendants = allNodes.filter((n) => n !== rootNode);
              rootNode.querySelectorAll = (sel) => {
                const attrMatch = sel.match(/^\[([a-z0-9-]+)\]$/i);
                if (!attrMatch) return [];
                return descendants.filter((n) => n.getAttribute(attrMatch[1]) !== null);
              };
              rootNode._descendants = descendants;
              hydratedRoot = rootNode;
            },
          };
        }
        return null;
      },
      createElement() {
        const tpl = { _html: '', content: {} };
        Object.defineProperty(tpl, 'innerHTML', {
          set(v) { tpl._html = v; tpl.content = { _html: v }; },
          get() { return tpl._html; },
        });
        return tpl;
      },
    };
    const ctx = {
      Promise,
      Map,
      modalHydrationPromises: new Map(),
      ensureDeferredBootCss: async () => {},
      ensureDeferredBootScripts: async () => {},
      fetch: async () => ({ ok: true, status: 200, text: async () => html }),
      document: fakeDoc,
      window: {},
      config: { general: { language: lang } },
      updateShortcutLabels: () => {},
      t: (key) => (I18N[lang] && I18N[lang][key]) || key,
    };
    vm.runInNewContext(
      `${appSrc.slice(tStart, tEnd)}\n${appSrc.slice(hStart, hEnd)}\nthis.ensureModalHydrated = ensureModalHydrated;`,
      ctx
    );
    return await ctx.ensureModalHydrated(modalId, partialRelPath);
  }

  (async () => {
    // Three context menus with hardcoded Japanese defaults must translate all 32 labels to English on en hydration
    const menuPartials = [
      ['tab-context-menu', 'partials/tab-context-menu.html'],
      ['agent-tab-context-menu', 'partials/agent-tab-context-menu.html'],
      ['status-context-menu', 'partials/status-context-menu.html'],
    ];
    let totalTranslatedMenuItems = 0;
    for (const [id, partialPath] of menuPartials) {
      const enRoot = await hydratePartialInLocale(id, partialPath, 'en');
      const enItems = enRoot.querySelectorAll('[data-i18n]');
      assert.ok(enItems.length > 0, `Expected data-i18n items in ${partialPath}`);
      for (const item of enItems) {
        const key = item.getAttribute('data-i18n');
        assert.equal(item.textContent, I18N.en[key], `EN hydration of #${id} must translate ${key}`);
        assert.ok(
          !/[\u3040-\u30ff\u4e00-\u9faf]/.test(item.textContent),
          `EN hydration of #${id} (${key}) must not leave Japanese text: ${item.textContent}`
        );
        totalTranslatedMenuItems++;
      }

      const jaRoot = await hydratePartialInLocale(id, partialPath, 'ja');
      for (const item of jaRoot.querySelectorAll('[data-i18n]')) {
        const key = item.getAttribute('data-i18n');
        assert.equal(item.textContent, I18N.ja[key], `JA hydration of #${id} must translate ${key}`);
      }
    }
    assert.equal(totalTranslatedMenuItems, 32, 'Expected 32 localized items across the three deferred context menus');

    // Zoom popover must translate data-i18n-title attributes on hydration in both ja and en
    for (const lang of ['ja', 'en']) {
      const zoomRoot = await hydratePartialInLocale('zoom-popover', 'partials/zoom-popover.html', lang);
      const byId = new Map(zoomRoot._descendants.filter((n) => n.id).map((n) => [n.id, n]));
      assert.equal(byId.get('zoom-pop-out').title, I18N[lang].zoomOutTitle, `${lang} hydration must translate #zoom-pop-out title`);
      assert.equal(byId.get('zoom-pop-in').title, I18N[lang].zoomInTitle, `${lang} hydration must translate #zoom-pop-in title`);
      assert.equal(byId.get('zoom-pop-reset').title, I18N[lang].zoomResetTitle, `${lang} hydration must translate #zoom-pop-reset title`);
      assert.equal(byId.get('zoom-pop-reset').textContent, I18N[lang].zoomResetBtn, `${lang} hydration must translate #zoom-pop-reset label`);
    }

    // Settings modal static dropdowns: all <optgroup> and <option> elements in the 5 AI dropdowns
    // must carry data-i18n-label / data-i18n and translate on EN <-> JA switches.
    const settingsHtml = fs.readFileSync(path.join(frontendDir, 'partials/settings-modal.html'), 'utf8');
    const targetSelectIds = [
      'cfg-text-provider',
      'cfg-fast-provider',
      'cfg-thinking-provider',
      'cfg-image-aspect-ratio',
      'cfg-image-resolution',
    ];
    for (const selId of targetSelectIds) {
      const selRe = new RegExp(`<select\\b[^>]*\\bid="${selId}"[^>]*>([\\s\\S]*?)<\\/select>`);
      const selMatch = settingsHtml.match(selRe);
      assert.ok(selMatch, `Expected <select id="${selId}"> in settings-modal.html`);
      const inner = selMatch[1];
      const optgroups = [...inner.matchAll(/<optgroup\b([^>]*)>/g)];
      for (const og of optgroups) {
        assert.ok(/\bdata-i18n-label="[^"]+"/.test(og[1]), `<optgroup> in #${selId} must declare data-i18n-label`);
      }
      const options = [...inner.matchAll(/<option\b([^>]*)>([^<]*)<\/option>/g)];
      assert.ok(options.length > 0, `Expected <option> elements in #${selId}`);
      for (const opt of options) {
        assert.ok(/\bdata-i18n="[^"]+"/.test(opt[1]), `<option> in #${selId} (${opt[2]}) must declare data-i18n`);
      }
    }
    for (const lang of ['en', 'ja']) {
      const settingsRoot = await hydratePartialInLocale('settings-modal', 'partials/settings-modal.html', lang);
      const optgroupNodes = settingsRoot.querySelectorAll('[data-i18n-label]');
      assert.equal(optgroupNodes.length, 4, `Expected 4 localized <optgroup> elements in settings-modal.html (${lang})`);
      for (const og of optgroupNodes) {
        const key = og.getAttribute('data-i18n-label');
        assert.equal(og.getAttribute('label'), I18N[lang][key], `${lang} hydration must translate optgroup ${key}`);
      }
      const optionNodes = settingsRoot._descendants.filter((n) => n.tag === 'option' && n.getAttribute('data-i18n'));
      const keysFound = new Set(optionNodes.map((n) => n.getAttribute('data-i18n')));
      for (const expectedKey of [
        'providerOptCustom',
        'imageAspect16x9',
        'imageAspect1x1',
        'imageAspect4x3',
        'imageAspect3x4',
        'imageAspect9x16',
        'imageRes1k',
        'imageRes05k',
        'imageRes2k',
        'imageRes4k',
      ]) {
        assert.ok(keysFound.has(expectedKey), `Expected option with data-i18n="${expectedKey}"`);
        const node = optionNodes.find((n) => n.getAttribute('data-i18n') === expectedKey);
        assert.equal(node.textContent, I18N[lang][expectedKey], `${lang} hydration must translate option ${expectedKey}`);
      }
    }

    console.log(`PASS: i18n_test (0 duplicate keys, ${enKeys.length} en/ja keys in parity, active strings, SykiI18n, lazy locale, HTML data-i18n containers & deferred menu hydration verified)`);
  })().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
