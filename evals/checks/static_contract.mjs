// Layer 1 static contract & compatibility fixture verification checks for syki.
// Run standalone: node evals/checks/static_contract.mjs [--json]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { runWorkflowHardeningChecks } from './workflow_hardening.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..', '..');

const DELETED_PRUNED_JS_FILES = [
  'frontend/js/agent_risk.js', 'frontend/js/agent_risk_test.js',
  'frontend/js/auto_selector.js', 'frontend/js/auto_selector_test.js',
  'frontend/js/config_pack.js', 'frontend/js/config_pack_test.js',
  'frontend/js/jev_action.js', 'frontend/js/jev_action_test.js',
  'frontend/js/lessons.js', 'frontend/js/lessons_test.js',
  'frontend/js/mermaid_repair.js',
  'frontend/js/slot_agent.js', 'frontend/js/slot_agent_test.js',
  'frontend/js/slot_snippets.js', 'frontend/js/slot_snippets_test.js',
  'frontend/js/tag_edit.js', 'frontend/js/tag_edit_test.js',
];

const PRUNED_HTML_IDS = [
  'btn-mobile-drop', 'jev-action-panel', 'stat-gitsync', 'pack-modal',
  'mobile-drop-modal', 'cf-bridge-qr-modal', 'tag-pick-modal',
  'deep-search-modal', 'lesson-modal', 'local-ai-card', 'cfg-ocr-on-device',
  'btn-scraps-deep', 'ctx-new-window',
];

const PRUNED_APP_JS_CALLS = [
  'startMobileDrop', 'jevPredict', 'jevExecuteAsync', 'runSlotAgentAsync',
  'lessonPlan', 'tagEdit', 'deepSearchPlan', 'packExport', 'triggerGitSync',
  'testDiscordBridgeConnection', 'setupOllamaGemma4Async', 'startOllamaService',
];

const PRUNED_CSS_IDS = [
  ...PRUNED_HTML_IDS,
  'mobile-drop-content',
  'pack-body',
  'slot-quick-selector',
  'slot-run-button',
];

const PRUNED_CSS_CLASS_PREFIXES = [
  'mobile-drop-',
  'tag-pick-',
  'lesson-',
  'scraps-deep-',
  'deep-search-',
  'slot-selector-',
  'slot-item-',
  'jev-',
  'pack-',
  'task-lessons-',
];

const PRUNED_CSS_EXACT_CLASSES = [
  'is-pack',
  'task-card-lessons',
  'btn-task-lessons',
];

const PRUNED_CSS_KEYFRAMES = [
  'slotFadeIn',
];

function walkFiles(dir, extFilter, skipDirs = null) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory() && skipDirs && skipDirs.has(ent.name)) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(p, extFilter, skipDirs));
    else if (!extFilter || extFilter(ent.name)) out.push(p);
  }
  return out;
}

function checkDeletedJsFiles(repoRoot) {
  const remaining = DELETED_PRUNED_JS_FILES.filter((rel) => fs.existsSync(path.join(repoRoot, rel)));
  return {
    ok: remaining.length === 0,
    status: remaining.length === 0 ? 'pass' : 'fail',
    detail: remaining.length === 0 ? '0/17 pruned JS files present' : `remaining: ${remaining.join(', ')}`,
  };
}

function checkHtmlPrunedIds(repoRoot) {
  const htmlPath = path.join(repoRoot, 'frontend', 'index.html');
  if (!fs.existsSync(htmlPath)) return { ok: false, status: 'fail', detail: 'frontend/index.html missing' };
  const html = fs.readFileSync(htmlPath, 'utf8');
  const present = PRUNED_HTML_IDS.filter((id) => new RegExp(`\\bid\\s*=\\s*["']${id}["']`).test(html));
  return {
    ok: present.length === 0,
    status: present.length === 0 ? 'pass' : 'fail',
    detail: present.length === 0 ? '0 pruned IDs in index.html' : `still present (${present.length}): ${present.join(', ')}`,
  };
}

function checkAppJsPrunedCalls(repoRoot) {
  const appPath = path.join(repoRoot, 'frontend', 'js', 'app.js');
  if (!fs.existsSync(appPath)) return { ok: false, status: 'fail', detail: 'frontend/js/app.js missing' };
  const src = fs.readFileSync(appPath, 'utf8');
  const hits = PRUNED_APP_JS_CALLS.filter((sym) => new RegExp(`\\b${sym}\\b`).test(src));
  return {
    ok: hits.length === 0,
    status: hits.length === 0 ? 'pass' : 'fail',
    detail: hits.length === 0 ? '0 pruned backend calls in app.js' : `still present (${hits.length}): ${hits.join(', ')}`,
  };
}

export function findPrunedCssSelectors(cssText) {
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const hits = new Set();

  for (const id of PRUNED_CSS_IDS) {
    if (new RegExp(`(?<![A-Za-z0-9_-])#${id}(?![A-Za-z0-9_-])`).test(stripped)) {
      hits.add(`#${id}`);
    }
  }

  for (const prefix of PRUNED_CSS_CLASS_PREFIXES) {
    const re = new RegExp(`(?<![A-Za-z0-9_-])\\.${prefix}[A-Za-z0-9_-]*`, 'g');
    let m;
    while ((m = re.exec(stripped))) {
      hits.add(m[0]);
    }
  }

  for (const cls of PRUNED_CSS_EXACT_CLASSES) {
    if (new RegExp(`(?<![A-Za-z0-9_-])\\.${cls}(?![A-Za-z0-9_-])`).test(stripped)) {
      hits.add(`.${cls}`);
    }
  }

  for (const kf of PRUNED_CSS_KEYFRAMES) {
    if (new RegExp(`@keyframes\\s+${kf}(?![A-Za-z0-9_-])`).test(stripped)) {
      hits.add(`@keyframes ${kf}`);
    }
  }

  return [...hits];
}

export function checkCssPrunedSelectors(repoRoot) {
  const cssDir = path.join(repoRoot, 'frontend', 'css');
  if (!fs.existsSync(cssDir)) return { ok: false, status: 'fail', detail: 'frontend/css missing' };
  const cssFiles = walkFiles(cssDir, (n) => n.endsWith('.css')).sort();
  const offending = [];
  let totalHits = 0;
  for (const p of cssFiles) {
    const src = fs.readFileSync(p, 'utf8');
    const hits = findPrunedCssSelectors(src);
    if (hits.length > 0) {
      totalHits += hits.length;
      const rel = path.relative(repoRoot, p).replace(/\\/g, '/');
      offending.push(`${rel}: ${hits.join(', ')}`);
    }
  }
  return {
    ok: offending.length === 0,
    status: offending.length === 0 ? 'pass' : 'fail',
    detail: offending.length === 0
      ? `0 pruned selectors across ${cssFiles.length} CSS file(s)`
      : `pruned selectors found (${totalHits}): ${offending.join('; ')}`,
  };
}

function checkHtmlAssetsResolve(repoRoot) {
  const htmlPath = path.join(repoRoot, 'frontend', 'index.html');
  if (!fs.existsSync(htmlPath)) return { ok: false, status: 'fail', detail: 'frontend/index.html missing' };
  const html = fs.readFileSync(htmlPath, 'utf8');
  const refs = [];
  const tagRe = /<(?:script|link)\b[^>]*(?:\bsrc|\bhref)\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let m;
  while ((m = tagRe.exec(html))) {
    const raw = m[1];
    if (!raw || /^(?:https?:|data:|mailto:|#|\/)/i.test(raw)) continue;
    const clean = raw.split(/[?#]/)[0];
    refs.push(clean);
  }
  const missing = [...new Set(refs)].filter((rel) => !fs.existsSync(path.join(repoRoot, 'frontend', rel)));
  return {
    ok: missing.length === 0,
    status: missing.length === 0 ? 'pass' : 'fail',
    detail: missing.length === 0 ? `all ${refs.length} local asset refs resolve` : `missing assets (${missing.length}): ${missing.join(', ')}`,
  };
}

function checkHtmlDivBalance(repoRoot) {
  const htmlPath = path.join(repoRoot, 'frontend', 'index.html');
  if (!fs.existsSync(htmlPath)) return { ok: false, status: 'fail', detail: 'frontend/index.html missing' };
  const html = fs.readFileSync(htmlPath, 'utf8');
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  let depth = 0;
  let minDepth = 0;
  const divRe = /<\/?div\b[^>]*>/gi;
  let m;
  while ((m = divRe.exec(stripped))) {
    if (m[0].startsWith('</')) {
      depth--;
      if (depth < minDepth) minDepth = depth;
    } else if (!m[0].endsWith('/>')) {
      depth++;
    }
  }
  const ok = depth === 0 && minDepth >= 0;
  return {
    ok,
    status: ok ? 'pass' : 'fail',
    detail: ok ? 'balanced <div> tags' : `unbalanced <div> tags (finalDepth=${depth}, minDepth=${minDepth})`,
  };
}

function checkJsSyntax(repoRoot) {
  const jsDir = path.join(repoRoot, 'frontend', 'js');
  if (!fs.existsSync(jsDir)) return { ok: false, status: 'fail', detail: 'frontend/js missing' };
  const files = fs.readdirSync(jsDir).filter((f) => f.endsWith('.js')).sort();
  const bad = [];
  for (const f of files) {
    const res = spawnSync(process.execPath, ['--check', path.join(jsDir, f)], { encoding: 'utf8' });
    if (res.status !== 0) bad.push(`${f}: ${(res.stderr || '').trim().split('\n')[0]}`);
  }
  return {
    ok: bad.length === 0,
    status: bad.length === 0 ? 'pass' : 'fail',
    detail: bad.length === 0 ? `${files.length} JS file(s) pass node --check` : `syntax errors: ${bad.join('; ')}`,
  };
}

export function checkPluginJsSyntax(repoRoot) {
  const pluginsDir = path.join(repoRoot, 'examples', 'plugins');
  if (!fs.existsSync(pluginsDir)) {
    return { ok: false, status: 'fail', detail: 'examples/plugins missing' };
  }
  const files = walkFiles(pluginsDir, (n) => n.endsWith('.js')).sort();
  if (files.length === 0) {
    return { ok: false, status: 'fail', detail: 'no .js files found under examples/plugins' };
  }
  const bad = [];
  for (const filePath of files) {
    const res = spawnSync(process.execPath, ['--check', filePath], { encoding: 'utf8' });
    if (res.status !== 0) {
      const rel = path.relative(repoRoot, filePath).replace(/\\/g, '/');
      bad.push(`${rel}: ${(res.stderr || '').trim().split('\n')[0]}`);
    }
  }
  return {
    ok: bad.length === 0,
    status: bad.length === 0 ? 'pass' : 'fail',
    detail: bad.length === 0
      ? `${files.length} bundled plugin JS file(s) pass node --check`
      : `syntax errors: ${bad.join('; ')}`,
  };
}

const SCRIPT_SYNTAX_DIRS = ['tools', 'tests', 'evals'];
const SCRIPT_SYNTAX_SKIP_DIRS = new Set(['node_modules', 'target', '.git']);

export function checkScriptsJsSyntax(repoRoot) {
  const missingDirs = SCRIPT_SYNTAX_DIRS.filter((dir) => !fs.existsSync(path.join(repoRoot, dir)));
  if (missingDirs.length > 0) {
    return {
      ok: false,
      status: 'fail',
      detail: `missing script director${missingDirs.length === 1 ? 'y' : 'ies'}: ${missingDirs.join(', ')}`,
    };
  }
  const files = SCRIPT_SYNTAX_DIRS
    .flatMap((dir) => walkFiles(
      path.join(repoRoot, dir),
      (n) => n.endsWith('.js') || n.endsWith('.mjs'),
      SCRIPT_SYNTAX_SKIP_DIRS,
    ))
    .sort();
  if (files.length === 0) {
    return {
      ok: false,
      status: 'fail',
      detail: 'no .js/.mjs files found under tools/, tests/, evals/',
    };
  }
  const bad = [];
  for (const filePath of files) {
    const res = spawnSync(process.execPath, ['--check', filePath], { encoding: 'utf8' });
    if (res.status !== 0) {
      const rel = path.relative(repoRoot, filePath).replace(/\\/g, '/');
      const firstLine = (res.stderr || res.error?.message || '').trim().split(/\r?\n/)[0];
      bad.push(`${rel}: ${firstLine}`);
    }
  }
  return {
    ok: bad.length === 0,
    status: bad.length === 0 ? 'pass' : 'fail',
    detail: bad.length === 0
      ? `${files.length} script JS/MJS file(s) under tools/, tests/, evals/ pass node --check`
      : `syntax errors: ${bad.join('; ')}`,
  };
}

function checkBackendProxyPresent(repoRoot) {
  const proxyPath = path.join(repoRoot, 'frontend', 'js', 'backend_proxy.js');
  const htmlPath = path.join(repoRoot, 'frontend', 'index.html');
  if (!fs.existsSync(proxyPath)) {
    return { ok: false, status: 'fail', detail: 'frontend/js/backend_proxy.js not created yet (#04)' };
  }
  const src = fs.readFileSync(proxyPath, 'utf8');
  const html = fs.existsSync(htmlPath) ? fs.readFileSync(htmlPath, 'utf8') : '';
  const idxProxy = html.indexOf('js/backend_proxy.js');
  const idxPlatform = html.indexOf('js/platform.js');
  const hasPostMessage = /postMessage|webview\.postMessage/i.test(src);
  const ok = idxProxy >= 0 && idxPlatform > idxProxy && hasPostMessage;
  return {
    ok,
    status: ok ? 'pass' : 'fail',
    detail: ok ? 'backend_proxy.js present and ordered before platform.js' : `proxyOrder=${idxProxy}<${idxPlatform}, hasPostMessage=${hasPostMessage}`,
  };
}

function checkFixturesValid(repoRoot) {
  const fx = path.join(repoRoot, 'evals', 'fixtures');
  const probs = [];
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(fx, 'config_v1_legacy.json'), 'utf8'));
    if (!cfg.general || !cfg.semantic || !cfg.ocr || !cfg.gitSync) probs.push('config_v1_legacy.json missing expected sections');

    const s17 = path.join(fx, 'scraps', '2026-09-17.md');
    const s15 = path.join(fx, 'scraps', '2026-09-15.md');
    if (!fs.existsSync(s17) || !fs.existsSync(s15)) probs.push('UTF-8 scrap fixtures missing');

    const sjis = fs.readFileSync(path.join(fx, 'scraps', 'shift_jis_note.md'));
    const decodedUtf8 = new TextDecoder('utf-8', { fatal: false }).decode(sjis);
    if (!decodedUtf8.includes('\uFFFD')) probs.push('shift_jis_note.md unexpectedly valid UTF-8');

    const chunksPath = path.join(fx, 'semindex', 'chunks.jsonl');
    const vecsPath = path.join(fx, 'semindex', 'vectors.bin');
    const man = JSON.parse(fs.readFileSync(path.join(fx, 'semindex', 'manifest.json'), 'utf8'));
    const vecs = fs.readFileSync(vecsPath);
    if (vecs.subarray(0, 4).toString('ascii') !== 'MDSV') probs.push('vectors.bin bad magic');
    if (vecs.readUInt32LE(4) !== 1 || vecs.readUInt32LE(8) !== 4) probs.push('vectors.bin bad header');
    if (vecs.length !== 16 + man.vecs * man.dim * 4) probs.push('vectors.bin size mismatch');
    if (fs.statSync(chunksPath).size !== man.metas_bytes) probs.push('manifest.json metas_bytes mismatch');

    const ipc = JSON.parse(fs.readFileSync(path.join(fx, 'ipc_auth_vectors.json'), 'utf8'));
    if (!Array.isArray(ipc.cases) || ipc.cases.length < 8) probs.push('ipc_auth_vectors.json incomplete');

    const wav = fs.readFileSync(path.join(fx, 'audio', 'tone_44100_stereo.wav'));
    if (wav.subarray(0, 4).toString('ascii') !== 'RIFF' || wav.subarray(8, 12).toString('ascii') !== 'WAVE') probs.push('audio wav bad header');

    const png = fs.readFileSync(path.join(fx, 'images', 'sample_ocr.png'));
    if (!png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) probs.push('sample_ocr.png bad magic');
  } catch (err) {
    probs.push(err.message);
  }
  return {
    ok: probs.length === 0,
    status: probs.length === 0 ? 'pass' : 'fail',
    detail: probs.length === 0 ? 'all 7 fixture sets valid' : probs.join('; '),
  };
}

function checkRustWorkspace(repoRoot) {
  const cargoPath = path.join(repoRoot, 'Cargo.toml');
  if (!fs.existsSync(cargoPath)) {
    return { ok: false, status: 'pending', detail: 'Cargo.toml not created yet (#01)' };
  }
  const txt = fs.readFileSync(cargoPath, 'utf8');
  const needed = ['syki-core', 'syki-win', 'syki-gui', 'syki-cli'];
  const missing = needed.filter((c) => !txt.includes(c));
  return {
    ok: missing.length === 0,
    status: missing.length === 0 ? 'pass' : 'fail',
    detail: missing.length === 0 ? 'Cargo workspace defines all 4 crates' : `missing crates: ${missing.join(', ')}`,
  };
}

function checkRustStaticPattern(repoRoot, pattern, label) {
  const cratesDir = path.join(repoRoot, 'crates');
  if (!fs.existsSync(cratesDir)) {
    return { ok: false, status: 'pending', detail: `crates/ not created yet (#01) for ${label}` };
  }
  const rsFiles = walkFiles(cratesDir, (n) => n.endsWith('.rs') || n === 'Cargo.toml');
  const hits = [];
  for (const p of rsFiles) {
    const txt = fs.readFileSync(p, 'utf8');
    if (pattern.test(txt)) hits.push(path.relative(repoRoot, p));
  }
  return {
    ok: hits.length === 0,
    status: hits.length === 0 ? 'pass' : 'fail',
    detail: hits.length === 0 ? `0 ${label} occurrences across ${rsFiles.length} Rust file(s)` : `${label} found in: ${hits.join(', ')}`,
  };
}

// Dynamically constructed translation keys verified in runtime callers.
// Keep this allowlist minimal and cite the caller for every entry.
const DYNAMIC_I18N_KEY_ALLOWLIST = new Set([
  // frontend/js/app.js (__onMeetingAudioCheck): t(key + 'Ok') / t(key + 'Fail')
  // called with 'voiceMeetingMic' and 'voiceMeetingSys'
  'voiceMeetingMicOk',
  'voiceMeetingMicFail',
  'voiceMeetingSysOk',
  'voiceMeetingSysFail',
]);

const I18N_SCAN_DIRS = ['frontend', 'crates', 'tests', 'evals', 'examples', 'tools'];

const BINARY_FILE_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.bmp',
  '.wav', '.mp3', '.ogg', '.flac',
  '.bin', '.exe', '.dll', '.so', '.dylib', '.pdb', '.lib',
  '.pdf', '.zip', '.gz', '.tar', '.7z',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
]);

function walkNonBinaryFiles(dir, excludePaths) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'target' || ent.name === '.git') continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkNonBinaryFiles(p, excludePaths));
    } else {
      if (excludePaths.has(path.resolve(p))) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (BINARY_FILE_EXTS.has(ext)) continue;
      out.push(p);
    }
  }
  return out;
}

export function checkI18nContract(repoRoot) {
  const i18nPath = path.join(repoRoot, 'frontend', 'js', 'i18n.js');
  if (!fs.existsSync(i18nPath)) {
    return { ok: false, status: 'fail', detail: 'frontend/js/i18n.js missing' };
  }
  const issues = [];
  let enKeys;
  let jaKeys;
  try {
    const src = fs.readFileSync(i18nPath, 'utf8');
    const I18N = vm.runInNewContext(`${src}\n;I18N;`, {});
    if (!I18N || !I18N.en || !I18N.ja) {
      return { ok: false, status: 'fail', detail: 'I18N.en or I18N.ja missing' };
    }
    enKeys = new Set(Object.keys(I18N.en));
    jaKeys = new Set(Object.keys(I18N.ja));
    const onlyEn = [...enKeys].filter((k) => !jaKeys.has(k));
    const onlyJa = [...jaKeys].filter((k) => !enKeys.has(k));
    if (onlyEn.length > 0) issues.push(`missing in ja (${onlyEn.length}): ${onlyEn.slice(0, 8).join(', ')}`);
    if (onlyJa.length > 0) issues.push(`missing in en (${onlyJa.length}): ${onlyJa.slice(0, 8).join(', ')}`);
  } catch (err) {
    return { ok: false, status: 'fail', detail: `failed to parse i18n.js: ${err.message}` };
  }

  // 1. Validate all data-i18n* attributes in index.html and partials/*.html
  const htmlFiles = [];
  const indexHtml = path.join(repoRoot, 'frontend', 'index.html');
  if (fs.existsSync(indexHtml)) htmlFiles.push(indexHtml);
  const partialsDir = path.join(repoRoot, 'frontend', 'partials');
  const partialFiles = fs.existsSync(partialsDir)
    ? fs.readdirSync(partialsDir).filter((f) => f.endsWith('.html')).sort().map((f) => path.join(partialsDir, f))
    : [];
  htmlFiles.push(...partialFiles);

  const missingHtmlRefs = [];
  const i18nAttrRe = /\bdata-i18n(?:-(?:title|placeholder|aria-label))?\s*=\s*["']([^"']+)["']/g;
  for (const p of htmlFiles) {
    const html = fs.readFileSync(p, 'utf8');
    let m;
    while ((m = i18nAttrRe.exec(html))) {
      const key = m[1];
      if (!enKeys.has(key) || !jaKeys.has(key)) {
        missingHtmlRefs.push(`${path.relative(repoRoot, p)}:${key}`);
      }
    }
  }
  if (missingHtmlRefs.length > 0) {
    issues.push(`unresolved data-i18n* (${missingHtmlRefs.length}): ${missingHtmlRefs.slice(0, 8).join(', ')}`);
  }

  // 2. Validate all static t('key') / t("key") calls in frontend/js/*.js (non-test)
  const jsDir = path.join(repoRoot, 'frontend', 'js');
  const missingJsRefs = [];
  if (fs.existsSync(jsDir)) {
    const jsFiles = fs.readdirSync(jsDir).filter((f) => f.endsWith('.js') && !f.endsWith('_test.js')).sort();
    const staticCallRe = /(?:^|[^\w$.])t\(\s*['"]([A-Za-z0-9_]+)['"]/gm;
    for (const f of jsFiles) {
      const src = fs.readFileSync(path.join(jsDir, f), 'utf8');
      let m;
      while ((m = staticCallRe.exec(src))) {
        const key = m[1];
        if (!enKeys.has(key) || !jaKeys.has(key)) {
          missingJsRefs.push(`${f}:${key}`);
        }
      }
    }
  }
  if (missingJsRefs.length > 0) {
    issues.push(`unresolved t() keys (${missingJsRefs.length}): ${missingJsRefs.slice(0, 8).join(', ')}`);
  }

  // 3. Flag unlocalized Japanese text/attributes in frontend/index.html and frontend/partials/*.html
  const jpRe = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;
  const unlocalizedHtml = [];
  for (const p of htmlFiles) {
    const rel = path.relative(repoRoot, p);
    const stripped = fs.readFileSync(p, 'utf8')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');

    const tagRe = /<([a-zA-Z0-9-]+)([^>]*)>/g;
    let m;
    while ((m = tagRe.exec(stripped))) {
      const tag = m[1].toLowerCase();
      const attrs = m[2];
      for (const [attr, i18nAttr] of [
        ['placeholder', 'data-i18n-placeholder'],
        ['title', 'data-i18n-title'],
        ['aria-label', 'data-i18n-aria-label'],
      ]) {
        const am = new RegExp(`\\b${attr}\\s*=\\s*["']([^"']*)["']`, 'i').exec(attrs);
        if (am && jpRe.test(am[1]) && !new RegExp(`\\b${i18nAttr}\\s*=`, 'i').test(attrs)) {
          unlocalizedHtml.push(`${rel} <${tag} ${attr}="${am[1]}">`);
        }
      }
    }

    const elemRe = /<([a-zA-Z0-9-]+)([^>]*)>([^<]+)<\/\1>/g;
    while ((m = elemRe.exec(stripped))) {
      const tag = m[1].toLowerCase();
      const attrs = m[2];
      const text = m[3].trim();
      if (!text || !jpRe.test(text)) continue;
      // Allow language autonym option (e.g. <option value="ja">日本語 (Japanese)</option>)
      if (tag === 'option' && /\bvalue\s*=\s*["']ja["']/i.test(attrs)) continue;
      if (!/\bdata-i18n\s*=/i.test(attrs)) {
        unlocalizedHtml.push(`${rel} <${tag}>"${text.slice(0, 32)}"`);
      }
    }
  }
  if (unlocalizedHtml.length > 0) {
    issues.push(`unlocalized HTML strings (${unlocalizedHtml.length}): ${unlocalizedHtml.slice(0, 8).join(', ')}`);
  }

  // 3b. Targeted checks for hardcoded Japanese UI literals in frontend/js/app.js
  const appJsPath = path.join(repoRoot, 'frontend', 'js', 'app.js');
  const unlocalizedAppJs = [];
  if (fs.existsSync(appJsPath)) {
    const appSrc = fs.readFileSync(appJsPath, 'utf8');
    const presetsMatch = appSrc.match(/const\s+INLINE_REWRITE_PRESETS\s*=\s*\[([\s\S]*?)\];/);
    if (presetsMatch) {
      const labelRe = /\blabel\s*:\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
      let lm;
      while ((lm = labelRe.exec(presetsMatch[1]))) {
        if (jpRe.test(lm[2])) {
          unlocalizedAppJs.push(`INLINE_REWRITE_PRESETS.label:"${lm[2].slice(0, 24)}"`);
        }
      }
    }

    const extractJsFunction = (src, fnHeaderRe) => {
      const hm = fnHeaderRe.exec(src);
      if (!hm) return '';
      const openIdx = src.indexOf('{', hm.index);
      if (openIdx < 0) return '';
      let depth = 0;
      for (let i = openIdx; i < src.length; i++) {
        const ch = src[i];
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) return src.slice(openIdx, i + 1);
        }
      }
      return '';
    };

    for (const [fnName, re] of [
      ['refreshInlinePromptSuggestions', /async\s+function\s+refreshInlinePromptSuggestions\s*\(/],
      ['renderStatusOverflowMenu', /function\s+renderStatusOverflowMenu\s*\(/],
    ]) {
      const body = extractJsFunction(appSrc, re);
      if (!body) continue;
      const strippedBody = body
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '');
      const strRe = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
      let sm;
      while ((sm = strRe.exec(strippedBody))) {
        if (jpRe.test(sm[2])) {
          unlocalizedAppJs.push(`${fnName}:"${sm[2].slice(0, 24)}"`);
        }
      }
    }
  }
  if (unlocalizedAppJs.length > 0) {
    issues.push(`unlocalized app.js UI literals (${unlocalizedAppJs.length}): ${unlocalizedAppJs.slice(0, 8).join(', ')}`);
  }

  // 3c. Targeted check for hardcoded Japanese UI literals outside UiLocale::Ja arms in quick_capture.rs
  const qcPath = path.join(repoRoot, 'crates', 'syki-win', 'src', 'quick_capture.rs');
  const unlocalizedQc = [];
  if (fs.existsSync(qcPath)) {
    const qcLines = fs.readFileSync(qcPath, 'utf8').split(/\r?\n/);
    let inTest = false;
    let jaArmDepth = 0;
    for (let i = 0; i < qcLines.length; i++) {
      const raw = qcLines[i];
      const trimmed = raw.trim();
      if (/^#\[cfg\(test\)\]/.test(trimmed)) {
        inTest = true;
        break;
      }
      if (trimmed.startsWith('//')) continue;
      const code = raw.replace(/\/\/.*$/, '');
      const isJaArmStart = /\bUiLocale::Ja\b/.test(code) && code.includes('=>');
      if (isJaArmStart) {
        const opens = (code.match(/\{/g) || []).length;
        const closes = (code.match(/\}/g) || []).length;
        if (opens > closes) {
          jaArmDepth += opens - closes;
        }
        continue;
      }
      if (jaArmDepth > 0) {
        const opens = (code.match(/\{/g) || []).length;
        const closes = (code.match(/\}/g) || []).length;
        jaArmDepth = Math.max(0, jaArmDepth + opens - closes);
        continue;
      }
      if (jpRe.test(code)) {
        unlocalizedQc.push(`quick_capture.rs:L${i + 1}`);
      }
    }
    void inTest;
  }
  if (unlocalizedQc.length > 0) {
    issues.push(`unlocalized quick_capture.rs strings (${unlocalizedQc.length}): ${unlocalizedQc.slice(0, 8).join(', ')}`);
  }

  // 4. Reject unreferenced I18N keys across repository sources
  const excludePaths = new Set([
    path.resolve(i18nPath),
    path.resolve(repoRoot, 'evals', 'checks', 'static_contract.mjs'),
  ]);
  const referencedTokens = new Set();
  const identRe = /[A-Za-z0-9_]+/g;
  for (const dirName of I18N_SCAN_DIRS) {
    const files = walkNonBinaryFiles(path.join(repoRoot, dirName), excludePaths);
    for (const f of files) {
      const buf = fs.readFileSync(f);
      if (buf.includes(0)) continue;
      const text = buf.toString('utf8');
      let m;
      while ((m = identRe.exec(text))) {
        referencedTokens.add(m[0]);
      }
    }
  }
  const allKeys = [...new Set([...enKeys, ...jaKeys])];
  const unreferencedKeys = allKeys.filter(
    (k) => !referencedTokens.has(k) && !DYNAMIC_I18N_KEY_ALLOWLIST.has(k)
  );
  if (unreferencedKeys.length > 0) {
    issues.push(`unreferenced I18N keys (${unreferencedKeys.length}): ${unreferencedKeys.slice(0, 12).join(', ')}`);
  }

  return {
    ok: issues.length === 0,
    status: issues.length === 0 ? 'pass' : 'fail',
    detail: issues.length === 0
      ? `${enKeys.size} en/ja keys in parity, all static t() & data-i18n* refs resolve, 0 unlocalized HTML/UI strings, 0 unreferenced keys`
      : issues.join('; '),
  };
}

export function runStaticChecks(repoRoot = DEFAULT_ROOT) {
  const checks = {
    'prune.deleted_js_files': checkDeletedJsFiles(repoRoot),
    'prune.html_pruned_ids': checkHtmlPrunedIds(repoRoot),
    'prune.app_js_pruned_calls': checkAppJsPrunedCalls(repoRoot),
    'prune.css_pruned_selectors': checkCssPrunedSelectors(repoRoot),
    'frontend.html_assets_resolve': checkHtmlAssetsResolve(repoRoot),
    'frontend.html_div_balance': checkHtmlDivBalance(repoRoot),
    'frontend.js_syntax': checkJsSyntax(repoRoot),
    'plugins.js_syntax': checkPluginJsSyntax(repoRoot),
    'scripts.js_syntax': checkScriptsJsSyntax(repoRoot),
    'frontend.i18n_contract': checkI18nContract(repoRoot),
    'seam.backend_proxy_present': checkBackendProxyPresent(repoRoot),
    'fixtures.v1_valid': checkFixturesValid(repoRoot),
    'rust.workspace_present': checkRustWorkspace(repoRoot),
    'rust.zero_powershell_static': checkRustStaticPattern(repoRoot, /powershell(?:\.exe)?/i, 'powershell'),
    'rust.zero_macos_static': checkRustStaticPattern(repoRoot, /target_os\s*=\s*"macos"|\b(?:objc|cocoa|core_foundation)\b/i, 'macOS/objc'),
    ...runWorkflowHardeningChecks(repoRoot),
  };
  const keys = Object.keys(checks);
  const passed = keys.filter((k) => checks[k].ok).length;
  return { checks, passed, total: keys.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = runStaticChecks(DEFAULT_ROOT);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    for (const [id, c] of Object.entries(res.checks)) {
      console.log(`${c.ok ? 'PASS' : c.status.toUpperCase()}  ${id}: ${c.detail}`);
    }
    console.log(`\n${res.passed}/${res.total} static contract check(s) passed.`);
  }
  process.exit(res.passed === res.total ? 0 : 1);
}
