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
  'liteDownloadProgress', 'liteDownloadCompleted',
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

console.log(`PASS: i18n_test (0 duplicate keys, ${enKeys.length} en/ja keys in parity, active strings, SykiI18n, lazy locale & fallback verified)`);
