// Regression tests for:
// 1. Status overflow menu EN/JA localization and autosave failure recovery wiring
// 2. Ask AI presets & discovered skills EN/JA localization
// 3. Expanded checkI18nContract negative tests (index.html, app.js, quick_capture.rs)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { checkI18nContract } from '../evals/checks/static_contract.mjs';

const require = createRequire(import.meta.url);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const i18nSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'i18n.js'), 'utf8');
const I18N = vm.runInNewContext(`${i18nSrc}\n;I18N;`, {});
const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'app.js'), 'utf8');
const llmBarsSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'deferred_llm_bars.js'), 'utf8');

function makeTranslator(lang) {
  return (key, vars) => {
    let s = (I18N[lang] && I18N[lang][key]) || key;
    if (vars) {
      for (const [k, v] of Object.entries(vars)) s = s.replace(`{${k}}`, String(v));
    }
    return s;
  };
}

function makeNode(tag, id = '', attrs = {}, classes = []) {
  const classSet = new Set(classes);
  const attrMap = { ...attrs };
  const node = {
    tagName: tag.toUpperCase(),
    id,
    value: '',
    textContent: '',
    title: '',
    style: {},
    children: [],
    classList: {
      add: (...cs) => cs.forEach((c) => classSet.add(c)),
      remove: (...cs) => cs.forEach((c) => classSet.delete(c)),
      contains: (c) => classSet.has(c),
      toggle: (c, force) => {
        const want = force === undefined ? !classSet.has(c) : !!force;
        if (want) classSet.add(c);
        else classSet.delete(c);
        return want;
      },
    },
    set className(v) {
      classSet.clear();
      String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c));
    },
    set innerHTML(v) {
      if (v === '') node.children = [];
    },
    getAttribute: (k) => (k in attrMap ? attrMap[k] : null),
    setAttribute: (k, v) => { attrMap[k] = String(v); },
    appendChild: (c) => { node.children.push(c); return c; },
  };
  return node;
}

function extractFunction(src, headerRe) {
  const m = headerRe.exec(src);
  assert.ok(m, `Could not find function matching ${headerRe}`);
  const openIdx = src.indexOf('{', m.index);
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(m.index, i + 1);
    }
  }
  throw new Error(`Unclosed function for ${headerRe}`);
}

// 1. Status overflow menu localization (EN & JA) and autosave failure recovery wiring
{
  const renderOverflowSrc = extractFunction(appSrc, /function\s+renderStatusOverflowMenu\s*\(/);
  const renderAutosaveSrc = extractFunction(appSrc, /function\s+renderAutosaveStatus\s*\(/);

  for (const lang of ['en', 'ja']) {
    const t = makeTranslator(lang);
    const statusOverflowMenu = makeNode('div', 'status-overflow-menu', { role: 'dialog' }, []);
    const statOverflowBtn = makeNode('button', 'stat-overflow-btn');
    const statHighContrast = makeNode('button', 'stat-high-contrast', { 'aria-pressed': 'true' });
    const statZoom = makeNode('button', 'stat-zoom');
    statZoom.textContent = '100%';
    const statIme = makeNode('button', 'stat-ime', { 'aria-pressed': 'true' });
    statIme.style.display = '';
    const statAutosave = makeNode('button', 'stat-autosave', { 'aria-pressed': 'true' });
    const statEncoding = makeNode('button', 'stat-encoding');
    statEncoding.textContent = 'UTF-8';

    let handleAutosaveClicks = 0;
    let toggleAutoSaveCalls = 0;
    let overflowCloseCalls = 0;

    const tabs = [{ id: 1, title: 'a.md', isDirty: true, saveFailed: true }];
    const ctx = {
      document: { createElement: (tag) => makeNode(tag) },
      t,
      tabs,
      config: { general: { autoSave: true, language: lang }, text: { provider: 'openai' } },
      statusOverflowMenu,
      statOverflowBtn,
      statHighContrast,
      statZoom,
      statIme,
      statAutosave,
      statEncoding,
      statusOverflowController: {
        close: () => { overflowCloseCalls++; },
      },
      isCloudEndpoint: () => true,
      toggleHighContrast: () => {},
      zoomOut: () => {},
      zoomReset: () => {},
      zoomIn: () => {},
      toggleIME: () => {},
      toggleAutoSave: () => { toggleAutoSaveCalls++; },
      handleAutosaveStatusClick: async () => { handleAutosaveClicks++; },
      setEncoding: () => {},
    };

    vm.runInNewContext(`${renderAutosaveSrc}\n${renderOverflowSrc}\nrenderAutosaveStatus();`, ctx);

    // Overflow trigger reflects failed state
    assert.ok(statOverflowBtn.classList.contains('status-autosave-failed'), `${lang}: overflow btn marked failed`);
    assert.equal(statOverflowBtn.title, t('statAutosaveFailedTooltip'));
    assert.equal(statusOverflowMenu.getAttribute('aria-label'), t('statOverflowTitle'));

    // Every row label matches localized dictionary (no duplicate PII row)
    const labels = statusOverflowMenu.children.map((r) => r.children[0].textContent);
    assert.deepEqual(labels, [
      t('statOverflowHighContrast'),
      t('zoomPopoverLabel'),
      t('statOverflowIme'),
      t('statOverflowAutosave'),
      t('encodingPopoverTitle'),
    ]);

    // Autosave row displays statAutosaveFailed, danger class, and routes click to handleAutosaveStatusClick()
    const autosaveRow = statusOverflowMenu.children[3];
    const autosaveBtn = autosaveRow.children[1];
    assert.equal(autosaveBtn.textContent, t('statAutosaveFailed'));
    assert.ok(autosaveBtn.classList.contains('status-autosave-failed'), `${lang}: overflow autosave btn marked failed`);
    assert.equal(autosaveBtn.getAttribute('title'), t('statAutosaveFailedTooltip'));

    await autosaveBtn.onclick({ stopPropagation: () => {} });
    assert.equal(overflowCloseCalls, 1, `${lang}: overflow menu closes before recovery dialog`);
    assert.equal(handleAutosaveClicks, 1, `${lang}: clicking failed autosave calls handleAutosaveStatusClick`);
    assert.equal(toggleAutoSaveCalls, 0, `${lang}: clicking failed autosave does not call toggleAutoSave directly`);

    // Recover tab and re-render: failed indicators clear
    tabs[0].saveFailed = false;
    vm.runInNewContext(`${renderAutosaveSrc}\n${renderOverflowSrc}\nrenderAutosaveStatus();`, ctx);
    assert.ok(!statOverflowBtn.classList.contains('status-autosave-failed'), `${lang}: overflow btn clears failed state`);
    assert.equal(statOverflowBtn.title, t('statOverflowTitle'));
    const recoveredBtn = statusOverflowMenu.children[3].children[1];
    assert.equal(recoveredBtn.textContent, t('badgeOn'));
    assert.ok(!recoveredBtn.classList.contains('status-autosave-failed'));
  }
  console.log('PASS: status overflow menu EN/JA localization & autosave failure recovery verified');
}

// 2. Ask AI presets and discovered skills localization (EN & JA)
{
  const presetsMatch = llmBarsSrc.match(/const\s+INLINE_REWRITE_PRESETS\s*=\s*\[[\s\S]*?\];/);
  assert.ok(presetsMatch, 'INLINE_REWRITE_PRESETS must exist');
  const refreshFnSrc = extractFunction(llmBarsSrc, /async\s+function\s+refreshInlinePromptSuggestions\s*\(/);

  for (const lang of ['en', 'ja']) {
    const t = makeTranslator(lang);
    const datalist = makeNode('datalist', 'inline-prompt-suggestions');
    const ctx = {
      document: {
        getElementById: (id) => (id === 'inline-prompt-suggestions' ? datalist : null),
        createElement: (tag) => makeNode(tag),
      },
      window: {
        backend: {
          getAvailableSkillsJSON: async () => JSON.stringify([
            { name: 'lint-docs', description: 'Check markdown links' },
          ]),
        },
      },
      t,
      console,
    };

    const run = vm.runInNewContext(
      `${presetsMatch[0]}\n${refreshFnSrc}\nrefreshInlinePromptSuggestions('/tmp/note.md');`,
      ctx
    );
    await run;

    assert.equal(datalist.children.length, 10, `${lang}: 9 presets + 1 discovered skill`);
    assert.equal(datalist.children[0].value, '/chat');
    assert.equal(datalist.children[0].textContent, t('askPresetChat'));
    assert.equal(datalist.children[2].value, '/summary');
    assert.equal(datalist.children[2].textContent, t('askPresetSummary'));
    assert.equal(datalist.children[9].value, '/lint-docs');
    assert.equal(datalist.children[9].textContent, `${t('askSkillPrefix')} lint-docs (Check markdown links)`);

    if (lang === 'en') {
      const jpRe = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;
      for (const opt of datalist.children) {
        assert.ok(!jpRe.test(opt.textContent), `EN Ask AI suggestion must not contain Japanese: ${opt.textContent}`);
      }
    }
  }
  console.log('PASS: Ask AI presets and discovered skill prefix localize cleanly in EN and JA');
}

// 3. checkI18nContract positive & negative tests
{
  const realRes = checkI18nContract(REPO_ROOT);
  assert.equal(realRes.ok, true, `real repo checkI18nContract must pass: ${realRes.detail}`);

  const makeTempRepo = (overrides = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-i18n-contract-'));
    fs.mkdirSync(path.join(dir, 'frontend', 'js'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'crates', 'syki-win', 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'frontend', 'js', 'i18n.js'),
      `const I18N = { en: { hello: "Hello" }, ja: { hello: "こんにちは" } };`
    );
    fs.writeFileSync(
      path.join(dir, 'frontend', 'index.html'),
      overrides.indexHtml ?? `<div data-i18n="hello">Hello</div>`
    );
    fs.writeFileSync(
      path.join(dir, 'frontend', 'js', 'app.js'),
      overrides.appJs ?? `const INLINE_REWRITE_PRESETS = [{ value: '/a', labelKey: 'hello', instruction: '要約' }];\nasync function refreshInlinePromptSuggestions() { return t('hello'); }\nfunction renderStatusOverflowMenu() { return t('hello'); }`
    );
    fs.writeFileSync(
      path.join(dir, 'crates', 'syki-win', 'src', 'quick_capture.rs'),
      overrides.quickCaptureRs ?? `fn hint(l: UiLocale) -> &'static str { match l { UiLocale::Ja => "録音中...", UiLocale::En => "Recording..." } }`
    );
    return dir;
  };

  // Baseline synthetic repo passes
  {
    const dir = makeTempRepo();
    try {
      const res = checkI18nContract(dir);
      assert.equal(res.ok, true, `clean synthetic repo must pass: ${res.detail}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Unlocalized Japanese string in frontend/index.html fails
  {
    const dir = makeTempRepo({
      indexHtml: `<div data-i18n="hello">Hello</div><option value="/x">未翻訳ラベル</option>`,
    });
    try {
      const res = checkI18nContract(dir);
      assert.equal(res.ok, false, 'unlocalized Japanese in index.html must fail checkI18nContract');
      assert.match(res.detail, /unlocalized HTML strings/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Unlocalized Japanese literal in app.js refreshInlinePromptSuggestions fails
  {
    const dir = makeTempRepo({
      appJs: `const INLINE_REWRITE_PRESETS = [{ value: '/a', labelKey: 'hello', instruction: '要約' }];\nasync function refreshInlinePromptSuggestions() { return 'スキル: foo' + t('hello'); }\nfunction renderStatusOverflowMenu() { return t('hello'); }`,
    });
    try {
      const res = checkI18nContract(dir);
      assert.equal(res.ok, false, 'unlocalized Japanese in refreshInlinePromptSuggestions must fail');
      assert.match(res.detail, /unlocalized app\.js UI literals/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Unlocalized Japanese literal in quick_capture.rs outside UiLocale::Ja arm fails
  {
    const dir = makeTempRepo({
      quickCaptureRs: `fn bad() -> &'static str { "録音中..." }`,
    });
    try {
      const res = checkI18nContract(dir);
      assert.equal(res.ok, false, 'unlocalized Japanese in quick_capture.rs must fail');
      assert.match(res.detail, /unlocalized quick_capture\.rs strings/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // I18N keys referenced only in *_test.js, tests/, or evals/ must fail as unreferenced
  {
    const dir = makeTempRepo();
    try {
      fs.writeFileSync(
        path.join(dir, 'frontend', 'js', 'i18n.js'),
        `const I18N = { en: { hello: "Hello", testOnlyKey: "Only in test", testsDirKey: "Only in tests", evalsDirKey: "Only in evals" }, ja: { hello: "こんにちは", testOnlyKey: "テスト専用", testsDirKey: "tests専用", evalsDirKey: "evals専用" } };`
      );
      fs.writeFileSync(
        path.join(dir, 'frontend', 'js', 'i18n_test.js'),
        `assert.equal(I18N.en.testOnlyKey, 'Only in test');`
      );
      fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'tests', 'sample_test.mjs'),
        `const k = 'testsDirKey';`
      );
      fs.mkdirSync(path.join(dir, 'evals'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'evals', 'sample_eval.mjs'),
        `const k = 'evalsDirKey';`
      );
      const res = checkI18nContract(dir);
      assert.equal(res.ok, false, 'test-only i18n keys must fail checkI18nContract');
      assert.match(res.detail, /unreferenced I18N keys \(3\)/);
      assert.match(res.detail, /testOnlyKey/);
      assert.match(res.detail, /testsDirKey/);
      assert.match(res.detail, /evalsDirKey/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Split i18n_en.js / i18n_ja.js dictionaries are excluded from self-references,
  // while referenced keys and DYNAMIC_I18N_KEY_ALLOWLIST keys pass.
  {
    const dir = makeTempRepo();
    try {
      fs.writeFileSync(
        path.join(dir, 'frontend', 'js', 'i18n.js'),
        `const I18N = { en: {}, ja: {} };`
      );
      fs.writeFileSync(
        path.join(dir, 'frontend', 'js', 'i18n_en.js'),
        `Object.assign(I18N.en, { hello: "Hello", voiceMeetingMicOk: "Mic OK" });`
      );
      fs.writeFileSync(
        path.join(dir, 'frontend', 'js', 'i18n_ja.js'),
        `Object.assign(I18N.ja, { hello: "こんにちは", voiceMeetingMicOk: "マイクOK" });`
      );
      const passRes = checkI18nContract(dir);
      assert.equal(passRes.ok, true, `referenced & allowlisted split i18n keys must pass: ${passRes.detail}`);

      fs.writeFileSync(
        path.join(dir, 'frontend', 'js', 'i18n_en.js'),
        `Object.assign(I18N.en, { hello: "Hello", voiceMeetingMicOk: "Mic OK", orphanSplitKey: "Dead" });`
      );
      fs.writeFileSync(
        path.join(dir, 'frontend', 'js', 'i18n_ja.js'),
        `Object.assign(I18N.ja, { hello: "こんにちは", voiceMeetingMicOk: "マイクOK", orphanSplitKey: "未使用" });`
      );
      const failRes = checkI18nContract(dir);
      assert.equal(failRes.ok, false, 'unreferenced key in split i18n_en.js/i18n_ja.js must fail checkI18nContract');
      assert.match(failRes.detail, /unreferenced I18N keys \(1\)/);
      assert.match(failRes.detail, /orphanSplitKey/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Unlocalized English placeholder in HTML without data-i18n-placeholder must fail
  {
    const dir = makeTempRepo({
      indexHtml: `<div data-i18n="hello">Hello</div><input id="cfg-demo" placeholder="Enter your prompt here">`,
    });
    try {
      const res = checkI18nContract(dir);
      assert.equal(res.ok, false, 'unlocalized HTML placeholder must fail checkI18nContract');
      assert.match(res.detail, /unlocalized HTML placeholders \(1\)/);
      assert.match(res.detail, /cfg-demo/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Hardcoded Ctrl+ or Alt+ in i18n_en.js / i18n_ja.js (outside {key:...}) must fail, while {key:...} passes
  {
    const dir = makeTempRepo({
      indexHtml: `<div data-i18n="hello">Hello</div><div data-i18n="saveHint">Save</div><div data-i18n="modeHint">Mode</div>`,
    });
    try {
      fs.writeFileSync(
        path.join(dir, 'frontend', 'js', 'i18n.js'),
        `const I18N = { en: {}, ja: {} };`
      );
      fs.writeFileSync(
        path.join(dir, 'frontend', 'js', 'i18n_en.js'),
        `Object.assign(I18N.en, { hello: "Hello", saveHint: "Press {key:Ctrl+S}", modeHint: "Press {key:Alt+M}" });`
      );
      fs.writeFileSync(
        path.join(dir, 'frontend', 'js', 'i18n_ja.js'),
        `Object.assign(I18N.ja, { hello: "こんにちは", saveHint: "{key:Ctrl+S} を押す", modeHint: "{key:Alt+M} で切替" });`
      );
      const tokenPass = checkI18nContract(dir);
      assert.equal(tokenPass.ok, true, `{key:...} tokens must pass checkI18nContract: ${tokenPass.detail}`);

      fs.writeFileSync(
        path.join(dir, 'frontend', 'js', 'i18n_en.js'),
        `Object.assign(I18N.en, { hello: "Hello", saveHint: "Press Ctrl+S", modeHint: "Press Alt+M" });`
      );
      const rawFail = checkI18nContract(dir);
      assert.equal(rawFail.ok, false, 'raw Ctrl+/Alt+ in i18n_en.js must fail checkI18nContract');
      assert.match(rawFail.detail, /hardcoded Ctrl\+\/Alt\+ in i18n \(2\)/);
      assert.match(rawFail.detail, /en\.saveHint/);
      assert.match(rawFail.detail, /en\.modeHint/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // User-facing syki::sok literals in HTML, i18n dictionaries, or frontend JS must fail
  {
    const dir = makeTempRepo({
      indexHtml: `<div data-i18n="hello">About syki::sok</div>`,
    });
    try {
      const res = checkI18nContract(dir);
      assert.equal(res.ok, false, 'syki::sok in HTML must fail checkI18nContract');
      assert.match(res.detail, /legacy syki::sok UI strings/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  {
    const dir = makeTempRepo();
    try {
      fs.writeFileSync(
        path.join(dir, 'frontend', 'js', 'i18n.js'),
        `const I18N = { en: { hello: "Welcome to syki::sok" }, ja: { hello: "syki::sok へようこそ" } };`
      );
      const res = checkI18nContract(dir);
      assert.equal(res.ok, false, 'syki::sok in i18n dictionary must fail checkI18nContract');
      assert.match(res.detail, /legacy syki::sok UI strings \(2\)/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  {
    const dir = makeTempRepo();
    try {
      fs.writeFileSync(
        path.join(dir, 'frontend', 'js', 'first_run.js'),
        `// syki::sok comment is allowed\nconst WELCOME = '# Welcome to syki::sok';`
      );
      const res = checkI18nContract(dir);
      assert.equal(res.ok, false, 'non-comment syki::sok in frontend JS must fail checkI18nContract');
      assert.match(res.detail, /legacy syki::sok UI strings \(1\)/);
      assert.match(res.detail, /first_run\.js/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Unlocalized HTML aria-label without data-i18n-aria-label must fail
  {
    const dir = makeTempRepo({
      indexHtml: `<div data-i18n="hello">Hello</div><div id="demo-group" role="group" aria-label="Demo controls"></div>`,
    });
    try {
      const res = checkI18nContract(dir);
      assert.equal(res.ok, false, 'unlocalized HTML aria-label must fail checkI18nContract');
      assert.match(res.detail, /unlocalized HTML aria-labels \(1\)/);
      assert.match(res.detail, /demo-group/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Raw Japanese literal in showMessage(...) must fail
  {
    const dir = makeTempRepo({
      appJs: `const INLINE_REWRITE_PRESETS = [{ value: '/a', labelKey: 'hello', instruction: '要約' }];\nasync function refreshInlinePromptSuggestions() { return t('hello'); }\nfunction renderStatusOverflowMenu() { return t('hello'); }\nfunction onCopyEmpty() { showMessage('コピーする通知メッセージがありません', 2000); }`,
    });
    try {
      const res = checkI18nContract(dir);
      assert.equal(res.ok, false, 'raw Japanese literal in showMessage must fail checkI18nContract');
      assert.match(res.detail, /unlocalized showMessage literals \(1\)/);
      assert.match(res.detail, /app\.js/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('PASS: checkI18nContract rejects unlocalized strings, placeholders, aria-labels, showMessage literals, raw shortcuts, legacy syki::sok, and unreferenced i18n keys');
}

// 4. Speech catalog i18n coverage contract (Windows speech.rs & macOS speech_mac.rs -> CATALOG_I18N_KEYS + i18n_en/ja)
{
  const { loadI18n } = require('./helpers/vm_harness.js');
  const fullI18N = loadI18n(path.join(REPO_ROOT, 'frontend', 'js'));
  const SpeechSettings = require(path.join(REPO_ROOT, 'frontend', 'js', 'speech_settings.js'));
  const jpRe = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;

  function extractRustCatalogIds(src) {
    const prodSrc = src.split(/^#\[cfg\(test\)\]\s*\r?\n\s*mod\s+tests\b/m)[0];
    const ids = new Set();
    for (const m of prodSrc.matchAll(/CatalogPart\s*\{[\s\S]*?\bid\s*:\s*"([^"]+)"/g)) {
      ids.add(m[1]);
    }
    for (const m of prodSrc.matchAll(/CatalogPart::(?:file_model|addon)\(\s*"([^"]+)"/g)) {
      ids.add(m[1]);
    }
    for (const m of prodSrc.matchAll(/\bmk\(\s*"([^"]+)"/g)) {
      ids.add(m[1]);
    }
    for (const m of prodSrc.matchAll(/\bmk\(\s*"([^"]+)"/g)) {
      ids.add(m[1]);
    }
    return [...ids];
  }

  function validateSpeechCatalogI18nCoverage({ catalogIds, catalogI18nKeys, i18nEn, i18nJa }) {
    const issues = [];
    for (const id of catalogIds) {
      const entry = catalogI18nKeys[id];
      if (!entry || typeof entry !== 'object') {
        issues.push(`missing CATALOG_I18N_KEYS entry for ${id}`);
        continue;
      }
      if (!entry.title) {
        issues.push(`missing title key mapping for ${id}`);
      } else {
        if (!i18nEn[entry.title]) issues.push(`missing i18n_en key ${entry.title} for ${id}`);
        else if (jpRe.test(i18nEn[entry.title])) issues.push(`raw Japanese in i18n_en.${entry.title} for ${id}`);
        if (!i18nJa[entry.title]) issues.push(`missing i18n_ja key ${entry.title} for ${id}`);
      }
      if (id !== 'custom-url') {
        if (!entry.note) {
          issues.push(`missing note key mapping for ${id}`);
        } else {
          if (!i18nEn[entry.note]) issues.push(`missing i18n_en key ${entry.note} for ${id}`);
          else if (jpRe.test(i18nEn[entry.note])) issues.push(`raw Japanese in i18n_en.${entry.note} for ${id}`);
          if (!i18nJa[entry.note]) issues.push(`missing i18n_ja key ${entry.note} for ${id}`);
        }
      }
    }
    return issues;
  }

  const sharedCatalogSrc = fs.readFileSync(path.join(REPO_ROOT, 'crates', 'syki-core', 'src', 'speech', 'catalog.rs'), 'utf8');
  const winSpeechSrc = fs.readFileSync(path.join(REPO_ROOT, 'crates', 'syki-win', 'src', 'speech.rs'), 'utf8');
  const macSpeechSrc = fs.readFileSync(path.join(REPO_ROOT, 'crates', 'syki-mac', 'src', 'speech_mac.rs'), 'utf8');
  const sharedIds = extractRustCatalogIds(sharedCatalogSrc);
  const winIds = [...new Set([...sharedIds, ...extractRustCatalogIds(winSpeechSrc)])];
  const macIds = [...new Set([...sharedIds, ...extractRustCatalogIds(macSpeechSrc)])];
  const allBackendIds = [...new Set([...winIds, ...macIds])];

  assert.ok(winIds.includes('speech-runtime-v0.21.0-win-x64'), 'Windows catalog includes speech-runtime-v0.21.0-win-x64');
  assert.ok(macIds.includes('speech-runtime-macos-arm64'), 'macOS catalog includes speech-runtime-macos-arm64');
  assert.ok(winIds.includes('chibi-asr-v2-q8_0'), 'Windows catalog includes chibi-asr-v2-q8_0');
  assert.ok(macIds.includes('chibi-asr-v2-q8_0'), 'macOS catalog includes chibi-asr-v2-q8_0');
  for (const id of ['haas-ja-v1.5-q8_0', 'haas-ja-v1.5-q5_k', 'haas-ja-v1.5-q4_k']) {
    assert.ok(winIds.includes(id), `Windows catalog includes ${id}`);
    assert.ok(macIds.includes(id), `macOS catalog includes ${id}`);
  }

  const realIssues = validateSpeechCatalogI18nCoverage({
    catalogIds: allBackendIds,
    catalogI18nKeys: SpeechSettings.CATALOG_I18N_KEYS,
    i18nEn: fullI18N.en,
    i18nJa: fullI18N.ja,
  });
  assert.deepEqual(realIssues, [], `all backend catalog IDs must have EN/JA i18n mappings: ${realIssues.join('; ')}`);

  // Negative checks: missing CATALOG_I18N_KEYS entry, missing EN key, missing JA key must fail
  const missingMapIssues = validateSpeechCatalogI18nCoverage({
    catalogIds: ['unmapped-future-runtime'],
    catalogI18nKeys: SpeechSettings.CATALOG_I18N_KEYS,
    i18nEn: fullI18N.en,
    i18nJa: fullI18N.ja,
  });
  assert.ok(missingMapIssues.some((s) => s.includes('unmapped-future-runtime')), 'unmapped backend catalog ID must fail');

  const enWithoutMac = { ...fullI18N.en };
  delete enWithoutMac.speechCatalogRuntimeSpeechMacTitle;
  const missingEnIssues = validateSpeechCatalogI18nCoverage({
    catalogIds: ['speech-runtime-macos-arm64'],
    catalogI18nKeys: SpeechSettings.CATALOG_I18N_KEYS,
    i18nEn: enWithoutMac,
    i18nJa: fullI18N.ja,
  });
  assert.ok(missingEnIssues.some((s) => s.includes('speechCatalogRuntimeSpeechMacTitle')), 'missing EN key must fail');

  const jaWithoutMac = { ...fullI18N.ja };
  delete jaWithoutMac.speechCatalogRuntimeSpeechMacNote;
  const missingJaIssues = validateSpeechCatalogI18nCoverage({
    catalogIds: ['speech-runtime-macos-arm64'],
    catalogI18nKeys: SpeechSettings.CATALOG_I18N_KEYS,
    i18nEn: fullI18N.en,
    i18nJa: jaWithoutMac,
  });
  assert.ok(missingJaIssues.some((s) => s.includes('speechCatalogRuntimeSpeechMacNote')), 'missing JA key must fail');

  console.log(`PASS: speech catalog i18n coverage verified for ${allBackendIds.length} Windows/macOS catalog IDs`);
}

// 5. Command Bar presets localization (EN & JA) and empty static #cli-snippets datalist
{
  const { loadI18n } = require('./helpers/vm_harness.js');
  const fullI18N = loadI18n(path.join(REPO_ROOT, 'frontend', 'js'));
  const jpRe = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;

  const cliBarHtml = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'partials', 'cli-filter-bar.html'), 'utf8');
  assert.match(cliBarHtml, /<datalist\s+id="cli-snippets">\s*<\/datalist>/, 'cli-filter-bar.html #cli-snippets datalist must not duplicate static <option> items');

  const presetsMatch = llmBarsSrc.match(/const\s+CLI_PRESET_SNIPPETS\s*=\s*\[[\s\S]*?\];/);
  assert.ok(presetsMatch, 'CLI_PRESET_SNIPPETS must exist in deferred_llm_bars.js');
  const cliPresetLabelSrc = extractFunction(llmBarsSrc, /function\s+cliPresetLabel\s*\(/);
  const cliPresetSnippetsSrc = extractFunction(llmBarsSrc, /function\s+cliPresetSnippets\s*\(/);
  const commandPresetItemsSrc = extractFunction(llmBarsSrc, /function\s+commandPresetItems\s*\(/);
  const refreshCliSnippetsSrc = extractFunction(llmBarsSrc, /function\s+refreshCliSnippetsDatalist\s*\(/);

  const makeFullTranslator = (lang) => (key, vars) => {
    let s = (fullI18N[lang] && fullI18N[lang][key]) || key;
    if (vars) {
      for (const [k, v] of Object.entries(vars)) s = s.replace(`{${k}}`, String(v));
    }
    return s;
  };

  for (const lang of ['en', 'ja']) {
    const t = makeFullTranslator(lang);
    const datalist = makeNode('datalist', 'cli-snippets');
    const ctx = {
      document: {
        getElementById: (id) => (id === 'cli-snippets' ? datalist : null),
        createElement: (tag) => makeNode(tag),
      },
      localStorage: { getItem: () => null },
      t,
    };

    const presets = vm.runInNewContext(
      `${presetsMatch[0]}\n${cliPresetLabelSrc}\n${cliPresetSnippetsSrc}\n${commandPresetItemsSrc}\n${refreshCliSnippetsSrc}\nrefreshCliSnippetsDatalist();\nCLI_PRESET_SNIPPETS;`,
      ctx
    );

    assert.equal(presets.length, 17, `${lang}: CLI_PRESET_SNIPPETS has 17 presets`);
    assert.equal(datalist.children.length, 17, `${lang}: #cli-snippets populated with 17 localized options`);
    for (let i = 0; i < presets.length; i++) {
      const p = presets[i];
      const opt = datalist.children[i];
      assert.ok(p.labelKey && !p.label, `${lang}: preset ${p.value} must use labelKey instead of hardcoded label`);
      assert.equal(opt.value, p.value);
      assert.equal(opt.label, fullI18N[lang][p.labelKey], `${lang}: option label matches i18n.${p.labelKey}`);
      if (lang === 'en') {
        assert.ok(!jpRe.test(opt.label), `EN Command Bar preset must not contain Japanese: ${opt.label}`);
      } else {
        assert.ok(!/\([A-Za-z][^()]*\)\s*$/.test(opt.label), `JA Command Bar preset must not append English parenthetical duplicate: ${opt.label}`);
      }
    }
  }
  assert.match(appSrc, /refreshCliSnippetsDatalist\s*\(\s*\)/, 'app.js must refresh #cli-snippets on language change');
  console.log('PASS: Command Bar 17 presets localize cleanly in EN and JA without static HTML duplication');
}

// 6. Agent Launcher hints localization (EN & JA, Windows & macOS, agy prose vs cc/codex shell commands)
{
  const { loadI18n } = require('./helpers/vm_harness.js');
  const fullI18N = loadI18n(path.join(REPO_ROOT, 'frontend', 'js'));
  const TP = require(path.join(REPO_ROOT, 'frontend', 'js', 'terminal_pane.js'));

  const agyPreset = TP.DEFAULT_PRESETS.find((p) => p.id === 'agy');
  const ccPreset = TP.DEFAULT_PRESETS.find((p) => p.id === 'cc');
  const codexPreset = TP.DEFAULT_PRESETS.find((p) => p.id === 'codex');
  assert.ok(agyPreset && agyPreset.installGuideKey === 'agentPresetAgyInstallGuide' && !agyPreset.installCmd && !agyPreset.copyableCmd, 'agy uses localized prose installGuideKey without installCmd/copyableCmd');
  assert.equal(ccPreset.installCmd, 'npm install -g @anthropic-ai/claude-code');
  assert.equal(ccPreset.copyableCmd, 'npm install -g @anthropic-ai/claude-code');
  assert.equal(codexPreset.installCmd, 'npm install -g @openai/codex');
  assert.equal(codexPreset.copyableCmd, 'npm install -g @openai/codex');

  function makeTermNode(tag) {
    const classSet = new Set();
    const attrs = {};
    const node = {
      tagName: String(tag || 'div').toUpperCase(),
      id: '',
      textContent: '',
      value: '',
      title: '',
      disabled: false,
      style: {},
      children: [],
      classList: {
        add: (...cs) => cs.forEach((c) => classSet.add(c)),
        remove: (...cs) => cs.forEach((c) => classSet.delete(c)),
        contains: (c) => classSet.has(c),
        toggle: (c, force) => {
          const want = force === undefined ? !classSet.has(c) : !!force;
          if (want) classSet.add(c); else classSet.delete(c);
          return want;
        },
      },
      get className() { return [...classSet].join(' '); },
      set className(v) {
        classSet.clear();
        String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c));
      },
      set innerHTML(v) { if (v === '') node.children = []; },
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      setAttribute: (k, v) => { attrs[k] = String(v); },
      appendChild: (c) => { node.children.push(c); return c; },
      removeChild: (c) => {
        const idx = node.children.indexOf(c);
        if (idx >= 0) node.children.splice(idx, 1);
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      focus: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    return node;
  }

  function findByClass(node, cls) {
    if (!node) return null;
    if (node.classList && node.classList.contains(cls)) return node;
    for (const c of (node.children || [])) {
      const found = findByClass(c, cls);
      if (found) return found;
    }
    return null;
  }

  for (const isMac of [false, true]) {
    for (const lang of ['en', 'ja']) {
      const root = makeTermNode('div');
      const doc = {
        createElement: (tag) => makeTermNode(tag),
        body: makeTermNode('body'),
        documentElement: { lang },
      };
      const win = {
        I18N: fullI18N,
        SykiPlatform: { isMac },
        localStorage: { getItem: () => null, setItem: () => {} },
        navigator: { platform: isMac ? 'MacIntel' : 'Win32' },
        addEventListener: () => {},
        removeEventListener: () => {},
      };
      const backend = {
        ptyAvailablePresets: async () => JSON.stringify(['shell']),
        ptyListSessions: async () => '[]',
        getDefaultWorkDir: async () => '/tmp',
      };
      const t = (key, vars) => {
        let s = (fullI18N[lang] && fullI18N[lang][key]) || key;
        if (vars) {
          for (const [k, v] of Object.entries(vars)) s = s.replace(`{${k}}`, String(v));
        }
        return s;
      };
      const ctrl = TP.createController({ doc, win, backend, getLanguage: () => lang, t });
      await ctrl.openPane(root);

      const cliRow = findByClass(root, 'agent-preset-grid');
      const presetGuideMsg = findByClass(root, 'agent-preset-guidance-msg');
      const presetGuideCmd = findByClass(root, 'agent-preset-guidance-cmd');
      const presetGuideActions = findByClass(root, 'agent-preset-guidance-actions');
      const copyInstallBtn = presetGuideActions && presetGuideActions.children[0];
      assert.ok(cliRow && presetGuideMsg && presetGuideCmd && copyInstallBtn, `${lang}/${isMac}: launcher guide elements mounted`);

      // Select Agy (index 2 on both Windows and macOS)
      cliRow.children[2].onclick();
      const expectedGuideKey = isMac ? 'agentPresetUnavailableGuideMac' : 'agentPresetUnavailableGuide';
      assert.equal(presetGuideMsg.textContent, fullI18N[lang][expectedGuideKey].replace('{preset}', 'Agy'));
      assert.equal(presetGuideCmd.textContent, fullI18N[lang].agentPresetAgyInstallGuide);
      assert.ok(!presetGuideCmd.textContent.includes('Install: ') && !presetGuideCmd.textContent.includes('インストール例:'), `${lang}/${isMac}: agy prose guidance is not wrapped in agentPresetInstallCmd`);
      assert.equal(copyInstallBtn.classList.contains('hidden'), true, `${lang}/${isMac}: agy hides copy button`);

      // Select Claude Code (index 0): shell installCmd + copy button preserved
      cliRow.children[0].onclick();
      assert.equal(
        presetGuideCmd.textContent,
        fullI18N[lang].agentPresetInstallCmd.replace('{cmd}', 'npm install -g @anthropic-ai/claude-code')
      );
      assert.equal(copyInstallBtn.classList.contains('hidden'), false, `${lang}/${isMac}: cc shows copy button`);
      assert.equal(
        copyInstallBtn.getAttribute('aria-label'),
        `${fullI18N[lang].agentPresetCopyCmd} npm install -g @anthropic-ai/claude-code`
      );
    }
  }
  console.log('PASS: Agent Launcher agy prose guidance, macOS fallback, and cc/codex copy commands localize cleanly in EN and JA');
}

// 7. CLI error tabs localization (EN & JA, non-zero exit & exception paths)
{
  const { loadI18n } = require('./helpers/vm_harness.js');
  const fullI18N = loadI18n(path.join(REPO_ROOT, 'frontend', 'js'));
  const execCliSrc = extractFunction(llmBarsSrc, /async\s+function\s+executeCliFilter\s*\(/);
  assert.ok(!execCliSrc.includes('# CLI Execution Error') && !execCliSrc.includes('# CLI Execution Exception'), 'executeCliFilter must not hardcode English error tab headings');
  assert.ok(!execCliSrc.includes('> **Tip**:') && !execCliSrc.includes('> **ヒント**:'), 'executeCliFilter must not hardcode inline error tab tips');

  const makeFullTranslator = (lang) => (key, vars) => {
    let s = (fullI18N[lang] && fullI18N[lang][key]) || key;
    if (vars) {
      for (const [k, v] of Object.entries(vars)) s = s.replace(`{${k}}`, String(v));
    }
    return s;
  };

  for (const lang of ['en', 'ja']) {
    const t = makeFullTranslator(lang);
    const createdTabs = [];
    const messages = [];

    // Non-zero exit code with stderr & stdout
    {
      const cliFilterInput = { value: 'jq .', disabled: false };
      const ctx = {
        S: {
          config: { general: { language: lang }, cli: { openErrorInNewTab: true } },
          isAiCliMode: false,
          cliFilterInput,
          btnCliFilterSend: { disabled: false },
          cliFilterBar: makeNode('div', 'cli-filter-bar'),
        },
        isCliFilterRunning: false,
        isAiCliGenerating: false,
        activeCliReqId: null,
        window: {
          backend: {
            runCommandFilter: async () => ({ exitCode: 2, error: 'parse error', output: 'partial out' }),
          },
          __cliCallbacks: new Map(),
        },
        updateCliFilterBarModeUI: () => {},
        getTabIdForEditor: () => 1,
        genReqId: (p) => `${p}1`,
        getActiveEditor: () => ({ value: 'hello', selectionStart: 0, selectionEnd: 0 }),
        getActiveTab: () => ({ id: 1, path: '/tmp/note.md' }),
        getFormattedDateTime: () => '2026-12-23 07:00',
        createTab: (title, content) => {
          const tab = { id: createdTabs.length + 1, title, content };
          createdTabs.push(tab);
          return tab;
        },
        selectTab: () => {},
        showMessage: (msg) => messages.push(msg),
        reopenCliFilterAfterError: () => {},
        resetCliFilterUI: () => {},
        t,
        Date,
        Math,
        Promise,
      };
      createdTabs.length = 0;
      await vm.runInNewContext(`${execCliSrc}\nexecuteCliFilter();`, ctx);
      assert.equal(createdTabs.length, 1, `${lang}: error tab created on non-zero exit`);
      assert.equal(createdTabs[0].title, t('cliErrorTabTitle', { cmd: 'jq .' }));
      assert.ok(createdTabs[0].content.includes(`# ${t('cliErrorTabHeading')}`));
      assert.ok(createdTabs[0].content.includes(`- **${t('cliErrorTabCommand')}**: \`jq .\``));
      assert.ok(createdTabs[0].content.includes(`- **${t('cliErrorTabExitCode')}**: \`2\``));
      assert.ok(createdTabs[0].content.includes(`- **${t('cliErrorTabTimestamp')}**: 2026-12-23 07:00`));
      assert.ok(createdTabs[0].content.includes(`## ${t('cliErrorTabStderrHeading')}`));
      assert.ok(createdTabs[0].content.includes(`## ${t('cliErrorTabStdoutHeading')}`));
      assert.ok(createdTabs[0].content.includes(t('cliErrorTabTip')));
    }

    // Exception path
    {
      const cliFilterInput = { value: 'jq .', disabled: false };
      const ctx = {
        S: {
          config: { general: { language: lang }, cli: { openErrorInNewTab: true } },
          isAiCliMode: false,
          cliFilterInput,
          btnCliFilterSend: { disabled: false },
          cliFilterBar: makeNode('div', 'cli-filter-bar'),
        },
        isCliFilterRunning: false,
        isAiCliGenerating: false,
        activeCliReqId: null,
        window: {
          backend: {
            runCommandFilter: async () => { throw new Error('boom'); },
          },
          __cliCallbacks: new Map(),
        },
        updateCliFilterBarModeUI: () => {},
        getTabIdForEditor: () => 1,
        genReqId: (p) => `${p}2`,
        getActiveEditor: () => ({ value: 'hello', selectionStart: 0, selectionEnd: 0 }),
        getActiveTab: () => ({ id: 1, path: '/tmp/note.md' }),
        getFormattedDateTime: () => '2026-12-23 07:00',
        createTab: (title, content) => {
          const tab = { id: createdTabs.length + 1, title, content };
          createdTabs.push(tab);
          return tab;
        },
        selectTab: () => {},
        showMessage: (msg) => messages.push(msg),
        reopenCliFilterAfterError: () => {},
        resetCliFilterUI: () => {},
        t,
        Date,
        Math,
        Promise,
      };
      createdTabs.length = 0;
      await vm.runInNewContext(`${execCliSrc}\nexecuteCliFilter();`, ctx);
      assert.equal(createdTabs.length, 1, `${lang}: exception error tab created`);
      assert.equal(createdTabs[0].title, t('cliErrorTabTitle', { cmd: 'cli-exception' }));
      assert.ok(createdTabs[0].content.includes(`# ${t('cliErrorTabExceptionHeading')}`));
      assert.ok(createdTabs[0].content.includes(`- **${t('cliErrorTabError')}**: \`boom\``));
      assert.ok(createdTabs[0].content.includes(`## ${t('cliErrorTabExceptionDetails')}`));
      assert.ok(createdTabs[0].content.includes(t('cliErrorTabTip')));
    }
  }
  console.log('PASS: CLI error tabs localize title, headings, labels, and tip cleanly in EN and JA');
}

// 8. Diagram export fallback toasts localization (EN & JA)
{
  const { loadI18n } = require('./helpers/vm_harness.js');
  const fullI18N = loadI18n(path.join(REPO_ROOT, 'frontend', 'js'));
  const copyPngSrc = extractFunction(appSrc, /async\s+function\s+copyMermaidDiagramAsPng\s*\(/);
  const renderImgSrc = extractFunction(appSrc, /async\s+function\s+renderMermaidToImage\s*\(/);

  const makeFullTranslator = (lang) => (key, vars) => {
    let s = (fullI18N[lang] && fullI18N[lang][key]) || key;
    if (vars) {
      for (const [k, v] of Object.entries(vars)) s = s.replace(`{${k}}`, String(v));
    }
    return s;
  };

  for (const lang of ['en', 'ja']) {
    const t = makeFullTranslator(lang);

    // 8a. copyMermaidDiagramAsPng clipboard fallback toast
    {
      const shown = [];
      let downloaded = null;
      const ctx = {
        rasterizeMermaidSvgToCanvas: async () => ({ fakeCanvas: true }),
        writeCanvasPngToClipboard: async () => false,
        downloadCanvasAsPng: (_c, name) => { downloaded = name; },
        showMessage: (msg, ms) => shown.push({ msg, ms }),
        t,
        console,
      };
      await vm.runInNewContext(`${copyPngSrc}\ncopyMermaidDiagramAsPng({});`, ctx);
      assert.equal(downloaded, 'diagram.png');
      assert.equal(shown.length, 1);
      assert.equal(shown[0].msg, fullI18N[lang].mermaidClipboardFallbackDownload);
    }

    // 8b. renderMermaidToImage: saved in note without clipboard, and downloaded PNG fallback
    for (const scenario of ['insertedOnly', 'downloadOnly']) {
      const shown = [];
      let downloaded = null;
      const editor = {
        value: '```mermaid\ngraph TD; A-->B;\n```',
        selectionStart: 12,
        selectionEnd: 12,
        setSelectionRange: () => {},
      };
      const curTab = { id: 1, path: '/tmp/note.md', content: editor.value, isDirty: false };
      const ctx = {
        clearGhostText: () => {},
        getActivePaneTarget: () => ({ editor, tab: curTab, previewPane: null }),
        extractMermaidAtCursor: () => 'graph TD; A-->B;',
        ensureMermaidLibraries: async () => {},
        removeMermaidLeftovers: () => {},
        document: {
          createElement: () => ({ style: {}, dataset: {}, innerHTML: '', parentNode: null }),
          body: { appendChild: () => {}, removeChild: () => {} },
        },
        rasterizeMermaidSvgToCanvas: async () => ({ toDataURL: () => 'data:image/png;base64,AA==' }),
        writeCanvasPngToClipboard: async () => false,
        downloadCanvasAsPng: (_c, name) => { downloaded = name; },
        getNoteDir: async () => '/tmp',
        insertTextWithUndo: (txt, ed) => { ed.value += txt; },
        window: {
          mermaid: { render: async () => ({ svg: '<svg></svg>' }) },
          backend: scenario === 'insertedOnly'
            ? { saveAsset: async () => ({ RelPath: 'assets/diagram.png' }) }
            : {},
        },
        isSplitMode: false,
        isPreviewMode: false,
        renderTabs: () => {},
        updateLineNumbers: () => {},
        updateStats: () => {},
        updateStatusBar: () => {},
        scheduleSave: () => {},
        showMessage: (msg, ms) => shown.push({ msg, ms }),
        t,
        Date,
        Math,
        console,
      };
      await vm.runInNewContext(`${renderImgSrc}\nrenderMermaidToImage();`, ctx);
      assert.equal(shown.length, 1, `${lang}/${scenario}: toast shown`);
      if (scenario === 'insertedOnly') {
        assert.equal(shown[0].msg, fullI18N[lang].mermaidImageSavedInNote);
      } else {
        assert.ok(downloaded && downloaded.endsWith('.png'), `${lang}/${scenario}: PNG downloaded`);
        assert.equal(shown[0].msg, fullI18N[lang].mermaidImageDownloaded);
      }
    }
  }
  console.log('PASS: Diagram PNG export fallback toasts localize cleanly in EN and JA');
}

// 9. Core surfaces localization: status bar copy, table preview, outline & search line prefixes, and chrome ARIA labels
{
  const { loadI18n } = require('./helpers/vm_harness.js');
  const fullI18N = loadI18n(path.join(REPO_ROOT, 'frontend', 'js'));
  const jpRe = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;

  function makeFullTranslator(lang) {
    return (key, vars) => {
      let s = (fullI18N[lang] && fullI18N[lang][key]) || key;
      if (vars && typeof vars === 'object') {
        for (const [k, v] of Object.entries(vars)) {
          s = s.split(`{${k}}`).join(String(v));
        }
      }
      return s;
    };
  }

  // 9a. Status bar copy actions: empty-message toast & Copy All Status Info prefixes (EN & JA)
  {
    const marker = '// Status Bar Context Menu Actions';
    const startIdx = appSrc.indexOf(marker);
    assert.ok(startIdx >= 0, 'Status Bar Context Menu Actions section must exist in app.js');
    const ifStart = appSrc.indexOf('if (statusContextMenu', startIdx);
    const openBrace = appSrc.indexOf('{', ifStart);
    let depth = 0;
    let endIdx = -1;
    for (let i = openBrace; i < appSrc.length; i++) {
      if (appSrc[i] === '{') depth++;
      else if (appSrc[i] === '}') {
        depth--;
        if (depth === 0) {
          endIdx = i + 1;
          break;
        }
      }
    }
    assert.ok(endIdx > openBrace, 'Status Bar Context Menu Actions block must be balanced');
    const blockSrc = appSrc.slice(ifStart, endIdx);

    for (const lang of ['en', 'ja']) {
      const t = makeFullTranslator(lang);
      const shown = [];
      const copied = [];
      const btnCopyMsg = makeNode('button', 'stat-ctx-copy-message');
      const btnCopyAll = makeNode('button', 'stat-ctx-copy-all-info');
      const statMessage = makeNode('span', 'stat-message');
      const statCursor = makeNode('span', 'stat-cursor');
      const statChars = makeNode('span', 'stat-chars');
      const statSelection = makeNode('span', 'stat-selection');
      const statEncoding = makeNode('span', 'stat-encoding');
      const statAutosave = makeNode('span', 'stat-autosave');

      statCursor.textContent = t('lineCol', { line: 3, col: 7 });
      statChars.textContent = t('charCount', { count: 42 });
      statEncoding.textContent = 'UTF-8';
      statAutosave.textContent = t('statAutosaveOn');

      const byIdMap = {
        'stat-ctx-copy-message': btnCopyMsg,
        'stat-ctx-copy-all-info': btnCopyAll,
        'stat-cursor': statCursor,
        'stat-chars': statChars,
        'stat-selection': statSelection,
        'stat-encoding': statEncoding,
        'stat-autosave': statAutosave,
      };
      const ctx = {
        statusContextMenu: makeNode('div', 'status-context-menu'),
        statMessage,
        document: { getElementById: (id) => byIdMap[id] || null },
        hideAllContextMenus: () => {},
        copyTextToClipboard: async (txt) => { copied.push(txt); },
        showMessage: (msg, ms) => { shown.push({ msg, ms }); },
        dismissFloatingToast: () => {},
        toastSeq: 0,
        lastNonInteractiveToast: null,
        t,
      };
      vm.runInNewContext(blockSrc, ctx);

      // Empty message branch emits localized toast
      await btnCopyMsg.onclick();
      assert.equal(shown.length, 1, `${lang}: empty copy emits one toast`);
      assert.equal(shown[0].msg, fullI18N[lang].statCtxNoMessage);
      if (lang === 'en') {
        assert.ok(!jpRe.test(shown[0].msg), `EN empty status copy toast must not contain Japanese: ${shown[0].msg}`);
      }

      // Copy All Status Info uses localized Encoding and Message prefixes
      statMessage.textContent = lang === 'ja' ? '保存完了' : 'Saved';
      await btnCopyAll.onclick();
      assert.equal(copied.length, 1, `${lang}: copy all writes clipboard once`);
      assert.ok(copied[0].includes(t('statCtxEncodingPrefix', { value: 'UTF-8' })), `${lang}: localized encoding prefix`);
      assert.ok(copied[0].includes(t('statCtxMessagePrefix', { value: statMessage.textContent })), `${lang}: localized message prefix`);
      if (lang === 'ja') {
        assert.ok(!copied[0].includes('Encoding:'), `JA copy all must not leak English Encoding prefix: ${copied[0]}`);
        assert.ok(!copied[0].includes('Message:'), `JA copy all must not leak English Message prefix: ${copied[0]}`);
      }
    }
    console.log('PASS: status bar copy empty toast and copy-all prefixes localize cleanly in EN and JA');
  }

  // 9b. Table preview resizer tooltips, pagination button, fallback without SykiI18n, and language-switch refresh
  {
    const tpSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'table_preview.js'), 'utf8');
    const platSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'platform.js'), 'utf8');
    const i18nRuntimeSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'i18n.js'), 'utf8');

    const makeTablePane = () => {
      const resizers = [];
      const moreBtns = [];
      const pane = {
        _html: '',
        classList: { remove: () => {}, add: () => {} },
        set innerHTML(html) {
          this._html = html;
          resizers.length = 0;
          moreBtns.length = 0;
          for (const m of html.matchAll(/<span class="tp-resizer"[^>]*data-i18n-title="([^"]+)"[^>]*title="([^"]*)"/g)) {
            resizers.push({ title: m[2], dataset: { i18nTitle: m[1] } });
          }
          for (const m of html.matchAll(/<button[^>]*class="tp-more-btn"[^>]*>([^<]*)<\/button>/g)) {
            moreBtns.push({ textContent: m[1] });
          }
        },
        get innerHTML() { return this._html; },
        get firstElementChild() {
          return {
            querySelector: (sel) => (sel === '.tp-more-btn' ? (moreBtns[0] ? { addEventListener: () => {} } : null) : null),
          };
        },
        querySelectorAll: (sel) => {
          if (sel === '.tp-resizer[data-i18n-title]') return resizers;
          if (sel === '.tp-more-btn') return moreBtns;
          return [];
        },
      };
      return { pane, resizers, moreBtns };
    };

    const bigCsv = Array.from({ length: 505 }, (_, i) => `a${i},b${i}`).join('\n');

    // Isolated fallback when window.SykiI18n is absent
    {
      const sandbox = { window: {}, document: { documentElement: { lang: 'en' } } };
      sandbox.window = sandbox;
      sandbox.globalThis = sandbox;
      vm.runInNewContext(`${platSrc}\n${tpSrc}`, sandbox);
      const { pane, resizers, moreBtns } = makeTablePane();
      sandbox.TablePreview.renderTablePreview(bigCsv, pane, { id: 't-fallback', path: 'data.csv' });
      assert.equal(resizers.length, 2);
      assert.equal(resizers[0].title, 'Drag to resize / Double-click to fit');
      assert.equal(resizers[0].dataset.i18nTitle, 'tablePreviewResizerTitle');
      assert.equal(moreBtns.length, 1);
      assert.equal(moreBtns[0].textContent, 'Load next 500 rows');
    }

    // With SykiI18n: EN -> JA -> EN language switch updates open table preview
    {
      const docEl = { lang: 'en' };
      const { pane, resizers, moreBtns } = makeTablePane();
      const sandbox = {
        document: {
          documentElement: docEl,
          querySelectorAll: (sel) => pane.querySelectorAll(sel),
        },
        I18N: fullI18N,
      };
      sandbox.window = sandbox;
      sandbox.globalThis = sandbox;
      vm.runInNewContext(`${platSrc}\n${i18nRuntimeSrc}\n${tpSrc}`, sandbox);

      sandbox.TablePreview.renderTablePreview(bigCsv, pane, { id: 't-live', path: 'data.csv' });
      assert.equal(resizers[0].title, fullI18N.en.tablePreviewResizerTitle);
      assert.equal(moreBtns[0].textContent, fullI18N.en.tablePreviewLoadMoreRows.replace('{count}', '500'));

      docEl.lang = 'ja';
      sandbox.TablePreview.refreshLanguage();
      assert.equal(resizers[0].title, fullI18N.ja.tablePreviewResizerTitle);
      assert.equal(moreBtns[0].textContent, fullI18N.ja.tablePreviewLoadMoreRows.replace('{count}', '500'));

      docEl.lang = 'en';
      sandbox.TablePreview.refreshLanguage();
      assert.equal(resizers[0].title, fullI18N.en.tablePreviewResizerTitle);
      assert.equal(moreBtns[0].textContent, fullI18N.en.tablePreviewLoadMoreRows.replace('{count}', '500'));
    }

    // Verify applyLanguage in app.js invokes TablePreview.refreshLanguage()
    const applyLangSrc = extractFunction(appSrc, /function\s+applyLanguage\s*\(/);
    assert.ok(applyLangSrc.includes('TablePreview.refreshLanguage'), 'applyLanguage must call TablePreview.refreshLanguage()');
    console.log('PASS: table preview tooltips, pagination button, fallback, and language switch verified');
  }

  // 9c. Heading outline & workspace search match line prefixes (EN & JA, consistent with lineCol)
  {
    const quickPickSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'deferred_quick_pick.js'), 'utf8');
    const buildHeadingsSrc = extractFunction(quickPickSrc, /function\s+buildQuickPickHeadingItems\s*\(/);
    const searchSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'search_workbench.js'), 'utf8');
    assert.ok(
      searchSrc.includes("<span class=\"scraps-match-line\">${escapeHtml(t('lineNumberShort', { line: lines }))}</span>"),
      'search_workbench.js must render match line numbers via lineNumberShort'
    );

    for (const lang of ['en', 'ja']) {
      const t = makeFullTranslator(lang);
      const expectedPrefix = fullI18N[lang].lineCol.split('{line}')[0];
      assert.ok(
        fullI18N[lang].lineNumberShort.startsWith(expectedPrefix),
        `${lang}: lineNumberShort (${fullI18N[lang].lineNumberShort}) must match lineCol prefix (${expectedPrefix})`
      );

      const ctx = {
        window: {
          DocOutline: {
            parseHeadings: () => [{ level: 2, line: 12, slug: 'intro', text: 'Intro' }],
            filterHeadings: (hs) => hs,
          },
        },
        getOutlineSourceContent: () => '## Intro',
        quickPickHeadingCache: { source: null, headings: null },
        jumpToHeading: () => {},
        t,
      };
      const items = vm.runInNewContext(`${buildHeadingsSrc}\nbuildQuickPickHeadingItems('');`, ctx);
      assert.equal(items.length, 1);
      assert.equal(items[0].desc, `H2 · ${t('lineNumberShort', { line: 12 })}`);
      assert.equal(t('lineNumberShort', { line: '3–5' }), lang === 'ja' ? '行 3–5' : 'Ln 3–5');
    }
    console.log('PASS: heading outline and search match line prefixes localize consistently in EN and JA');
  }

  // 9d. Core chrome ARIA labels resolve via translateDomSubtree in EN and JA
  {
    const translateSubtreeSrc = extractFunction(appSrc, /function\s+translateDomSubtree\s*\(/);
    const expectedAriaBindings = [
      { file: 'frontend/index.html', id: 'tabs-list', key: 'tabsListAriaLabel' },
      { file: 'frontend/index.html', id: 'tabs-list-right', key: 'tabsListRightAriaLabel' },
      { file: 'frontend/index.html', className: 'rec-split', key: 'voiceSplitTitle' },
      { file: 'frontend/index.html', className: 'rec-stop', key: 'voiceStopTitle' },
      { file: 'frontend/partials/encoding-popover.html', id: 'encoding-popover', key: 'encodingPopoverTitle' },
      { file: 'frontend/partials/print-modal.html', id: 'print-orientation', key: 'printOrientation' },
      { file: 'frontend/partials/print-modal.html', id: 'print-margin', key: 'printMargin' },
      { file: 'frontend/partials/help-menu.html', id: 'help-menu', key: 'helpTitle' },
      { file: 'frontend/partials/scraps-search-modal.html', id: 'scraps-search-mode', key: 'scrapsModeLabel' },
    ];

    const nodes = expectedAriaBindings.map((spec) => {
      const html = fs.readFileSync(path.join(REPO_ROOT, spec.file), 'utf8');
      const needle = spec.id ? `id="${spec.id}"` : `class="${spec.className}"`;
      const idx = html.indexOf(needle);
      assert.ok(idx >= 0, `${spec.file}: missing ${needle}`);
      const tagStart = html.lastIndexOf('<', idx);
      const tagEnd = html.indexOf('>', idx);
      const tagText = html.slice(tagStart, tagEnd + 1);
      const ariaKeyMatch = /\bdata-i18n-aria-label\s*=\s*["']([^"']+)["']/.exec(tagText);
      const ariaValMatch = /\baria-label\s*=\s*["']([^"']+)["']/.exec(tagText);
      assert.ok(ariaKeyMatch, `${spec.file} (${needle}) must have data-i18n-aria-label`);
      assert.equal(ariaKeyMatch[1], spec.key, `${spec.file} (${needle}) data-i18n-aria-label mismatch`);
      assert.ok(ariaValMatch, `${spec.file} (${needle}) must keep fallback aria-label`);
      return {
        spec,
        node: makeNode('div', spec.id || spec.className, {
          'aria-label': ariaValMatch[1],
          'data-i18n-aria-label': ariaKeyMatch[1],
        }),
      };
    });

    const root = {
      getAttribute: () => null,
      querySelectorAll: (sel) => (sel === '[data-i18n-aria-label]' ? nodes.map((n) => n.node) : []),
    };

    for (const lang of ['en', 'ja']) {
      const t = makeFullTranslator(lang);
      vm.runInNewContext(`${translateSubtreeSrc}\ntranslateDomSubtree(root, false);`, { root, t });
      for (const { spec, node } of nodes) {
        assert.equal(
          node.getAttribute('aria-label'),
          fullI18N[lang][spec.key],
          `${lang}: ${spec.file} (${spec.id || spec.className}) aria-label must match ${spec.key}`
        );
      }
    }
    console.log('PASS: core chrome ARIA labels localize cleanly via translateDomSubtree in EN and JA');
  }
}
