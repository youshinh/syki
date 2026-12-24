import fs from 'node:fs';
import path from 'node:path';
import {
  walkFiles,
  collectFrontendHtmlFiles,
  stripCssCommentsPreserveLines,
  stripJsCommentsPreserveLines,
  walkNonBinaryFiles,
} from './_lib.mjs';

const DELETED_PRUNED_JS_FILES = [
  'frontend/js/agent_risk.js', 'frontend/js/agent_risk_test.js',
  'frontend/js/auto_selector.js', 'frontend/js/auto_selector_test.js',
  'frontend/js/config_pack.js', 'frontend/js/config_pack_test.js',
  'frontend/js/jev_action.js', 'frontend/js/jev_action_test.js',
  'frontend/js/lessons.js', 'frontend/js/lessons_test.js',
  'frontend/js/mermaid_repair.js',
  'frontend/js/slot_agent.js', 'frontend/js/slot_agent_test.js',
  'frontend/js/slot_snippets.js', 'frontend/js/slot_snippets_test.js',
  'frontend/js/speech_stream.js', 'frontend/js/speech_stream_worklet.js', 'frontend/js/speech_stream_test.js',
  'frontend/js/tag_edit.js', 'frontend/js/tag_edit_test.js',
];

const PRUNED_HTML_IDS = [
  'btn-mobile-drop', 'jev-action-panel', 'stat-gitsync', 'pack-modal',
  'mobile-drop-modal', 'cf-bridge-qr-modal', 'tag-pick-modal',
  'deep-search-modal', 'lesson-modal', 'local-ai-card', 'cfg-ocr-on-device',
  'btn-scraps-deep', 'ctx-new-window', 'filetypes-card',
];

const PRUNED_APP_JS_CALLS = [
  'startMobileDrop', 'jevPredict', 'jevExecuteAsync', 'runSlotAgentAsync',
  'lessonPlan', 'tagEdit', 'deepSearchPlan', 'packExport', 'triggerGitSync',
  'testDiscordBridgeConnection', 'setupOllamaGemma4Async', 'startOllamaService',
  'ActionPlan', 'sykiActionPlan', 'executeSykiActionPlan',
  'buildFallbackSykiApi', 'isActionPlan', 'getCurrentTabPath', 'getActiveEditorEl',
  'onDeepDialogChange', 'deepDialogOpen', 'closeScrapsSearchModal', 'setScrapsSearchMode',
  'lastCursorAuraPos', '__sykiAgentController', '__testHelper',
  'fileTypesStatus', 'registerFileTypes', 'unregisterFileTypes',
];

const PRUNED_IME_GUARDIAN_SYMBOLS = [
  'zenkakuAlnumToAscii',
  'normalizeZenkakuMarkdown',
];

const PRUNED_CSS_IDS = [
  ...PRUNED_HTML_IDS,
  'mobile-drop-content',
  'pack-body',
  'slot-quick-selector',
  'slot-run-button',
  'btn-export-settings',
  'btn-import-settings',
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
  'syki-floating-shell',
  'modal-overlay',
  'settings-slider-row',
  'cfg-telemetry-info',
  'cfg-telemetry-actions',
  'btn-text',
  'status-ai-sub',
  'settings-details',
  'btn-close',
  'field-muted',
  'btn-subtle',
  'mermaid-tone-btn',
];

const PRUNED_CSS_KEYFRAMES = [
  'slotFadeIn',
];


function checkDeletedJsFiles(repoRoot) {
  const remaining = DELETED_PRUNED_JS_FILES.filter((rel) => fs.existsSync(path.join(repoRoot, rel)));
  return {
    ok: remaining.length === 0,
    status: remaining.length === 0 ? 'pass' : 'fail',
    detail: remaining.length === 0 ? `0/${DELETED_PRUNED_JS_FILES.length} pruned JS files present` : `remaining: ${remaining.join(', ')}`,
  };
}


export function checkHtmlPrunedIds(repoRoot) {
  const htmlPath = path.join(repoRoot, 'frontend', 'index.html');
  if (!fs.existsSync(htmlPath)) return { ok: false, status: 'fail', detail: 'frontend/index.html missing' };
  const htmlFiles = collectFrontendHtmlFiles(repoRoot);
  const offending = [];
  let totalHits = 0;
  for (const p of htmlFiles) {
    const html = fs.readFileSync(p, 'utf8');
    const present = PRUNED_HTML_IDS.filter((id) => new RegExp(`\\bid\\s*=\\s*["']${id}["']`).test(html));
    if (present.length > 0) {
      totalHits += present.length;
      const rel = path.relative(repoRoot, p).replace(/\\/g, '/');
      offending.push(`${rel}: ${present.join(', ')}`);
    }
  }
  return {
    ok: offending.length === 0,
    status: offending.length === 0 ? 'pass' : 'fail',
    detail: offending.length === 0
      ? `0 pruned IDs across ${htmlFiles.length} HTML file(s)`
      : `still present (${totalHits}): ${offending.join('; ')}`,
  };
}

export function checkAppJsPrunedCalls(repoRoot) {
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

export function checkImeGuardianPrunedSymbols(repoRoot) {
  const imePath = path.join(repoRoot, 'frontend', 'js', 'ime_guardian.js');
  if (!fs.existsSync(imePath)) return { ok: false, status: 'fail', detail: 'frontend/js/ime_guardian.js missing' };
  const src = fs.readFileSync(imePath, 'utf8');
  const hits = PRUNED_IME_GUARDIAN_SYMBOLS.filter((sym) => new RegExp(`\\b${sym}\\b`).test(src));
  return {
    ok: hits.length === 0,
    status: hits.length === 0 ? 'pass' : 'fail',
    detail: hits.length === 0 ? '0 pruned symbols in ime_guardian.js' : `still present (${hits.length}): ${hits.join(', ')}`,
  };
}

export function findPrunedCssSelectors(cssText) {
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const hits = new Set();

  for (const id of PRUNED_CSS_IDS) {
    if (new RegExp(`(?<!\\\\)#${id}(?![A-Za-z0-9_-])`).test(stripped)) {
      hits.add(`#${id}`);
    }
  }

  for (const prefix of PRUNED_CSS_CLASS_PREFIXES) {
    const re = new RegExp(`(?<!\\\\)\\.${prefix}[A-Za-z0-9_-]*`, 'g');
    let m;
    while ((m = re.exec(stripped))) {
      hits.add(m[0]);
    }
  }

  for (const cls of PRUNED_CSS_EXACT_CLASSES) {
    if (new RegExp(`(?<!\\\\)\\.${cls}(?![A-Za-z0-9_-])`).test(stripped)) {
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


export const UNUSED_CSS_TOKEN_ALLOWLIST = new Set([
  // Documented user.css semantic variables — Background
  '--bg-main',
  '--bg-header',
  '--bg-editor',
  '--bg-modal',
  '--bg-field',
  '--bg-input',
  '--bg-btn',
  '--bg-btn-hover',
  '--bg-preview',
  '--bg-statusbar',
  // Documented user.css semantic variables — Text
  '--text-main',
  '--text-muted',
  '--text-active',
  '--text-editor',
  '--text-on-accent',
  '--text-ok',
  '--text-warn-orange',
  '--text-error',
  // Documented user.css semantic variables — Accent & decoration
  '--accent-color',
  '--accent-hover',
  '--accent-label',
  '--border-color',
  '--radius-sm',
  '--radius-md',
  '--radius-lg',
  '--radius-pill',
]);

const CSS_TOKEN_CONSUMER_DIRS = ['frontend', 'crates'];

const NON_RUNTIME_TOKEN_FILE_RE = /(?:(?:_test|\.test)\.(?:[cm]?js|ts|rs)|\.md)$/i;

function stripNonCssTokenWrites(text, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  let cleaned = text;
  if (ext === '.html' || ext === '.htm') {
    cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, ' ');
  } else if (ext === '.js' || ext === '.mjs' || ext === '.cjs' || ext === '.ts' || ext === '.rs') {
    cleaned = stripJsCommentsPreserveLines(cleaned);
    if (ext === '.rs') {
      const cfgTestIdx = cleaned.search(/#\[\s*cfg\s*\(\s*test\s*\)\s*\]/);
      if (cfgTestIdx >= 0) cleaned = cleaned.slice(0, cfgTestIdx);
    }
  }
  // Ignore property writes / declarations so write-only tokens are not counted as runtime reads.
  cleaned = cleaned
    .replace(/\b(?:setProperty|removeProperty)\s*\(\s*(['"`])--[A-Za-z0-9_-]+\1/g, 'setProperty(')
    .replace(/\[\s*(['"`])--[A-Za-z0-9_-]+\1\s*\]\s*=(?!=)/g, '[] =')
    .replace(/(^|[{,\s])(['"`])--[A-Za-z0-9_-]+\2\s*:/gm, '$1:')
    .replace(/(^|[;{"'\s])--[A-Za-z0-9_-]+\s*:/gm, '$1:');
  return cleaned;
}

export function checkUnusedCssTokens(repoRoot) {
  const cssDir = path.join(repoRoot, 'frontend', 'css');
  if (!fs.existsSync(cssDir)) {
    return { ok: false, status: 'fail', detail: 'frontend/css missing' };
  }
  const cssFiles = walkFiles(cssDir, (n) => n.endsWith('.css')).sort();
  const declared = new Map(); // token -> Set<relPath>
  const cssVarRefs = new Set();

  const declRe = /(?:^|[;{\s])(--[A-Za-z0-9_-]+)\s*:/gm;
  const varRe = /var\(\s*(--[A-Za-z0-9_-]+)/g;

  for (const p of cssFiles) {
    const rel = path.relative(repoRoot, p).replace(/\\/g, '/');
    const stripped = stripCssCommentsPreserveLines(fs.readFileSync(p, 'utf8'));
    let m;
    while ((m = declRe.exec(stripped))) {
      const token = m[1];
      if (!declared.has(token)) declared.set(token, new Set());
      declared.get(token).add(rel);
    }
    while ((m = varRe.exec(stripped))) {
      cssVarRefs.add(m[1]);
    }
  }

  const excludePaths = new Set(cssFiles.map((p) => path.resolve(p)));
  const nonCssRefs = new Set();
  const tokenMentionRe = /--[A-Za-z0-9_-]+/g;
  const walkOpts = {
    skipDirs: new Set(['tests']),
    skipFile: (name) => NON_RUNTIME_TOKEN_FILE_RE.test(name),
  };

  for (const dirName of CSS_TOKEN_CONSUMER_DIRS) {
    const files = walkNonBinaryFiles(path.join(repoRoot, dirName), excludePaths, walkOpts);
    for (const f of files) {
      const buf = fs.readFileSync(f);
      if (buf.includes(0)) continue;
      const text = stripNonCssTokenWrites(buf.toString('utf8'), f);
      let m;
      while ((m = tokenMentionRe.exec(text))) {
        if (declared.has(m[0])) nonCssRefs.add(m[0]);
      }
    }
  }

  const unused = [];
  for (const [token, files] of [...declared.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (cssVarRefs.has(token) || nonCssRefs.has(token) || UNUSED_CSS_TOKEN_ALLOWLIST.has(token)) {
      continue;
    }
    unused.push(`${token} (${[...files].sort().join(', ')})`);
  }

  return {
    ok: unused.length === 0,
    status: unused.length === 0 ? 'pass' : 'fail',
    detail: unused.length === 0
      ? `0 unused CSS custom properties across ${declared.size} declared token(s) in ${cssFiles.length} CSS file(s)`
      : `unused CSS custom properties (${unused.length}): ${unused.slice(0, 12).join('; ')}`,
  };
}


export function run(repoRoot) {
  return {
    'prune.deleted_js_files': checkDeletedJsFiles(repoRoot),
    'prune.html_pruned_ids': checkHtmlPrunedIds(repoRoot),
    'prune.app_js_pruned_calls': checkAppJsPrunedCalls(repoRoot),
    'prune.ime_guardian_pruned_symbols': checkImeGuardianPrunedSymbols(repoRoot),
    'prune.css_pruned_selectors': checkCssPrunedSelectors(repoRoot),
    'prune.unused_css_tokens': checkUnusedCssTokens(repoRoot),
  };
}
