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

  console.log('PASS: checkI18nContract rejects unlocalized strings, placeholders, raw shortcuts, legacy syki::sok, and unreferenced i18n keys');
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

  assert.ok(winIds.includes('speech-runtime-v0.20.0-win-x64'), 'Windows catalog includes speech-runtime-v0.20.0-win-x64');
  assert.ok(macIds.includes('speech-runtime-macos-arm64'), 'macOS catalog includes speech-runtime-macos-arm64');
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
