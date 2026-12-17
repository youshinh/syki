// Regression tests for:
// 1. Status overflow menu EN/JA localization and autosave failure recovery wiring
// 2. Ask AI presets & discovered skills EN/JA localization
// 3. Expanded checkI18nContract negative tests (index.html, app.js, quick_capture.rs)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { checkFrontendJsReferenced, checkI18nContract } from '../evals/checks/static_contract.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const i18nSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'i18n.js'), 'utf8');
const I18N = vm.runInNewContext(`${i18nSrc}\n;I18N;`, {});
const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'app.js'), 'utf8');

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
    const statPii = makeNode('button', 'stat-pii', { 'aria-pressed': 'false' });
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
      statPii,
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
      togglePiiMask: () => {},
      toggleAutoSave: () => { toggleAutoSaveCalls++; },
      handleAutosaveStatusClick: async () => { handleAutosaveClicks++; },
      setEncoding: () => {},
    };

    vm.runInNewContext(`${renderAutosaveSrc}\n${renderOverflowSrc}\nrenderAutosaveStatus();`, ctx);

    // Overflow trigger reflects failed state
    assert.ok(statOverflowBtn.classList.contains('status-autosave-failed'), `${lang}: overflow btn marked failed`);
    assert.equal(statOverflowBtn.title, t('statAutosaveFailedTooltip'));
    assert.equal(statusOverflowMenu.getAttribute('aria-label'), t('statOverflowTitle'));

    // Every row label matches localized dictionary
    const labels = statusOverflowMenu.children.map((r) => r.children[0].textContent);
    assert.deepEqual(labels, [
      t('statOverflowHighContrast'),
      t('zoomPopoverLabel'),
      t('statOverflowIme'),
      t('statOverflowPii'),
      t('statOverflowAutosave'),
      t('encodingPopoverTitle'),
    ]);

    // Autosave row displays statAutosaveFailed, danger class, and routes click to handleAutosaveStatusClick()
    const autosaveRow = statusOverflowMenu.children[4];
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
    const recoveredBtn = statusOverflowMenu.children[4].children[1];
    assert.equal(recoveredBtn.textContent, t('badgeOn'));
    assert.ok(!recoveredBtn.classList.contains('status-autosave-failed'));
  }
  console.log('PASS: status overflow menu EN/JA localization & autosave failure recovery verified');
}

// 2. Ask AI presets and discovered skills localization (EN & JA)
{
  const presetsMatch = appSrc.match(/const\s+INLINE_REWRITE_PRESETS\s*=\s*\[[\s\S]*?\];/);
  assert.ok(presetsMatch, 'INLINE_REWRITE_PRESETS must exist');
  const refreshFnSrc = extractFunction(appSrc, /async\s+function\s+refreshInlinePromptSuggestions\s*\(/);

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

  // I18N key referenced only in *_test.js, tests/, or evals/ fails
  {
    const dir = makeTempRepo();
    try {
      fs.writeFileSync(
        path.join(dir, 'frontend', 'js', 'i18n.js'),
        `const I18N = { en: { hello: "Hello", testOnlyKey: "Only in tests" }, ja: { hello: "こんにちは", testOnlyKey: "テストのみ" } };`
      );
      fs.writeFileSync(
        path.join(dir, 'frontend', 'js', 'app_test.js'),
        `console.log(I18N.en.testOnlyKey);`
      );
      fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'tests', 'dummy_test.mjs'), `const k = 'testOnlyKey';`);
      fs.mkdirSync(path.join(dir, 'evals', 'checks'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'evals', 'checks', 'dummy.mjs'), `const k = 'testOnlyKey';`);
      const res = checkI18nContract(dir);
      assert.equal(res.ok, false, 'test-only I18N key must fail checkI18nContract');
      assert.match(res.detail, /unreferenced I18N keys.*testOnlyKey/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('PASS: checkI18nContract rejects unlocalized strings and test-only I18N keys');
}

// 4. checkFrontendJsReferenced positive & negative tests
{
  const realRes = checkFrontendJsReferenced(REPO_ROOT);
  assert.equal(realRes.ok, true, `real repo checkFrontendJsReferenced must pass: ${realRes.detail}`);

  const makeJsRepo = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-js-ref-contract-'));
    fs.mkdirSync(path.join(dir, 'frontend', 'js'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'crates', 'syki-win', 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'frontend', 'index.html'), `<script src="js/app.js"></script>`);
    fs.writeFileSync(path.join(dir, 'frontend', 'js', 'app.js'), `loadScript('js/feature.js');`);
    fs.writeFileSync(path.join(dir, 'frontend', 'js', 'feature.js'), `console.log('ok');`);
    fs.writeFileSync(path.join(dir, 'frontend', 'js', 'worker.js'), `self.onmessage = () => {};`);
    fs.writeFileSync(path.join(dir, 'crates', 'syki-win', 'src', 'host.rs'), `const WORKER: &str = "js/worker.js";`);
    return dir;
  };

  // Clean synthetic repo passes
  {
    const dir = makeJsRepo();
    try {
      const res = checkFrontendJsReferenced(dir);
      assert.equal(res.ok, true, `clean synthetic repo must pass checkFrontendJsReferenced: ${res.detail}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Standalone orphan (even with *_test.js reference) and orphaned chain both fail
  {
    const dir = makeJsRepo();
    try {
      fs.writeFileSync(path.join(dir, 'frontend', 'js', 'orphan_a.js'), `const w = 'js/orphan_b.js';`);
      fs.writeFileSync(path.join(dir, 'frontend', 'js', 'orphan_b.js'), `console.log('worklet');`);
      fs.writeFileSync(path.join(dir, 'frontend', 'js', 'orphan_a_test.js'), `require('./orphan_a.js');`);
      const res = checkFrontendJsReferenced(dir);
      assert.equal(res.ok, false, 'orphaned frontend/js files must fail checkFrontendJsReferenced');
      assert.match(res.detail, /orphan_a\.js/);
      assert.match(res.detail, /orphan_b\.js/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('PASS: checkFrontendJsReferenced passes on valid graph and rejects orphaned frontend/js modules');
}
