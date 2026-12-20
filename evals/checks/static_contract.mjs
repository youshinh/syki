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
    detail: remaining.length === 0 ? `0/${DELETED_PRUNED_JS_FILES.length} pruned JS files present` : `remaining: ${remaining.join(', ')}`,
  };
}

function collectFrontendHtmlFiles(repoRoot) {
  const htmlFiles = [];
  const indexHtml = path.join(repoRoot, 'frontend', 'index.html');
  if (fs.existsSync(indexHtml)) htmlFiles.push(indexHtml);
  const partialsDir = path.join(repoRoot, 'frontend', 'partials');
  if (fs.existsSync(partialsDir)) {
    const partialFiles = fs.readdirSync(partialsDir)
      .filter((f) => f.endsWith('.html'))
      .sort()
      .map((f) => path.join(partialsDir, f));
    htmlFiles.push(...partialFiles);
  }
  return htmlFiles;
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

const SCREEN_CSS_LOAD_ORDER = ['style.css', 'preview.css', 'panels.css', 'modals.css', 'agent.css', 'chrome.css'];

function extractCssRules(stripped, mediaContext = '', baseLineOffset = 0) {
  const len = stripped.length;
  const rules = [];
  let i = 0;

  while (i < len) {
    while (i < len && /\s/.test(stripped[i])) i++;
    if (i >= len) break;

    const start = i;
    let braceIdx = -1;
    let semiIdx = -1;
    let quote = null;

    while (i < len) {
      const ch = stripped[i];
      if (quote) {
        if (ch === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i++;
        continue;
      }
      if (ch === '\'' || ch === '"') {
        quote = ch;
        i++;
        continue;
      }
      if (ch === '{') {
        braceIdx = i;
        break;
      }
      if (ch === ';') {
        semiIdx = i;
        break;
      }
      i++;
    }

    if (semiIdx >= 0) {
      i = semiIdx + 1;
      continue;
    }
    if (braceIdx < 0) break;

    const prelude = stripped.slice(start, braceIdx).trim();
    const line = baseLineOffset + stripped.slice(0, start).split('\n').length;

    let depth = 1;
    let j = braceIdx + 1;
    quote = null;
    while (j < len && depth > 0) {
      const ch = stripped[j];
      if (quote) {
        if (ch === '\\' && j + 1 < len) {
          j += 2;
          continue;
        }
        if (ch === quote) quote = null;
        j++;
        continue;
      }
      if (ch === '\'' || ch === '"') {
        quote = ch;
        j++;
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      j++;
    }

    const body = stripped.slice(braceIdx + 1, j - 1);
    const bodyLineOffset = baseLineOffset + stripped.slice(0, braceIdx + 1).split('\n').length - 1;

    if (/^@media\b/i.test(prelude)) {
      const normalizedMedia = prelude.replace(/\s+/g, ' ').trim();
      const nestedMedia = mediaContext ? `${mediaContext} && ${normalizedMedia}` : normalizedMedia;
      rules.push(...extractCssRules(body, nestedMedia, bodyLineOffset));
    } else if (prelude && !prelude.startsWith('@')) {
      const normalized = prelude.replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ').trim();
      if (normalized) {
        rules.push({ media: mediaContext, selector: normalized, line, body });
      }
    }

    i = j;
  }

  return rules;
}

function extractCssPropertyNames(body) {
  const props = [];
  let start = 0;
  let quote = null;
  let parenDepth = 0;

  const pushDecl = (raw) => {
    const colon = raw.indexOf(':');
    if (colon < 0) return;
    const prop = raw.slice(0, colon).trim().toLowerCase();
    if (!prop || prop.startsWith('--')) return;
    if (/^[a-z-][a-z0-9-]*$/.test(prop)) {
      props.push(prop);
    }
  };

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\' && i + 1 < body.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      continue;
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth--;
      continue;
    }
    if (ch === ';' && parenDepth === 0) {
      pushDecl(body.slice(start, i));
      start = i + 1;
    }
  }
  if (start < body.length) {
    pushDecl(body.slice(start));
  }
  return props;
}

export function findDuplicateCssSelectors(cssText) {
  const stripped = stripCssCommentsPreserveLines(cssText);
  const rules = extractCssRules(stripped);
  const occurrences = new Map();

  for (const rule of rules) {
    const key = rule.media ? `${rule.media} > ${rule.selector}` : rule.selector;
    if (!occurrences.has(key)) occurrences.set(key, []);
    occurrences.get(key).push(rule.line);
  }

  const duplicates = [];
  for (const [selector, lines] of occurrences.entries()) {
    if (lines.length > 1) {
      duplicates.push({ selector, lines });
    }
  }
  return duplicates;
}

export function findCrossFileShadowedCssProperties(screenStyleEntries) {
  const seen = new Map();
  const shadows = [];

  for (const { file, cssText } of screenStyleEntries) {
    const stripped = stripCssCommentsPreserveLines(cssText);
    const rules = extractCssRules(stripped);
    for (const rule of rules) {
      const key = `${rule.media}\0${rule.selector}`;
      if (!seen.has(key)) seen.set(key, new Map());
      const propMap = seen.get(key);
      for (const property of extractCssPropertyNames(rule.body)) {
        const prev = propMap.get(property);
        if (prev && prev.file !== file) {
          shadows.push({
            media: rule.media,
            selector: rule.selector,
            property,
            earlierFile: prev.file,
            earlierLine: prev.line,
            laterFile: file,
            laterLine: rule.line,
          });
        }
        propMap.set(property, { file, line: rule.line });
      }
    }
  }

  return shadows;
}

export function checkCssDuplicateSelectors(repoRoot) {
  const cssDir = path.join(repoRoot, 'frontend', 'css');
  if (!fs.existsSync(cssDir)) {
    return { ok: false, status: 'fail', detail: 'frontend/css missing' };
  }
  const cssFiles = walkFiles(cssDir, (n) => n.endsWith('.css')).sort();
  if (cssFiles.length === 0) {
    return { ok: false, status: 'fail', detail: 'no .css files in frontend/css' };
  }
  const allDuplicates = [];
  for (const p of cssFiles) {
    const rel = path.relative(repoRoot, p).replace(/\\/g, '/');
    const duplicates = findDuplicateCssSelectors(fs.readFileSync(p, 'utf8'));
    for (const d of duplicates) {
      allDuplicates.push({ file: rel, selector: d.selector, lines: d.lines });
    }
  }

  const screenEntries = [];
  for (const name of SCREEN_CSS_LOAD_ORDER) {
    const p = path.join(cssDir, name);
    if (!fs.existsSync(p)) continue;
    screenEntries.push({
      file: path.relative(repoRoot, p).replace(/\\/g, '/'),
      cssText: fs.readFileSync(p, 'utf8'),
    });
  }
  const crossFileShadows = findCrossFileShadowedCssProperties(screenEntries);

  const issues = [];
  if (allDuplicates.length > 0) {
    issues.push(
      `duplicate selectors (${allDuplicates.length}): ${allDuplicates.slice(0, 8).map((d) => `${d.file}: ${d.selector} (${d.lines.map((l) => `L${l}`).join(', ')})`).join('; ')}`,
    );
  }
  if (crossFileShadows.length > 0) {
    issues.push(
      `cross-file shadowed screen properties (${crossFileShadows.length}): ${crossFileShadows.slice(0, 8).map((s) => {
        const target = s.media ? `${s.media} > ${s.selector}` : s.selector;
        return `${target} { ${s.property} } (${s.earlierFile}:L${s.earlierLine} shadowed by ${s.laterFile}:L${s.laterLine})`;
      }).join('; ')}`,
    );
  }

  return {
    ok: issues.length === 0,
    status: issues.length === 0 ? 'pass' : 'fail',
    detail: issues.length === 0
      ? `0 duplicate or cross-file shadowed selectors across ${cssFiles.length} CSS file(s) in frontend/css`
      : issues.join('; '),
  };
}

// Public user.css semantic hooks (frontend/resources/syki/references/config-and-css.md)
// that must remain defined even if no stylesheet references them via var().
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

  for (const dirName of CSS_TOKEN_CONSUMER_DIRS) {
    const files = walkNonBinaryFiles(path.join(repoRoot, dirName), excludePaths);
    for (const f of files) {
      const buf = fs.readFileSync(f);
      if (buf.includes(0)) continue;
      const text = buf.toString('utf8');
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

const Z_INDEX_TIER_ORDER = [
  '--z-chrome',
  '--z-floating',
  '--z-popover',
  '--z-modal',
  '--z-toast',
  '--z-critical',
];
const Z_INDEX_LOCAL_MAX = 49;
const Z_INDEX_MAX_CALC_OFFSET = 50;
const Z_INDEX_KEYWORDS = new Set(['auto', 'inherit', 'initial', 'unset', 'revert']);

const EXPECTED_OVERLAY_TIERS = [
  { selector: '.find-replace-bar', tier: '--z-floating' },
  { selector: '.inline-prompt-bar', tier: '--z-floating' },
  { selector: '.syki-plugin-panel-host', tier: '--z-floating' },
  { selector: '.skip-link:focus-visible', aboveTier: '--z-floating', belowTier: '--z-popover' },
  { selector: '.modal-backdrop', tier: '--z-modal' },
  { selector: '.quick-pick-modal', tier: '--z-modal' },
  { selector: '#context-menu', tier: '--z-popover' },
  { selector: '#tab-context-menu', tier: '--z-popover' },
  { selector: '#status-context-menu', tier: '--z-popover' },
  { selector: '#agent-tab-context-menu', tier: '--z-popover' },
  { selector: '.status-ai-pop', tier: '--z-popover' },
  { selector: '.running-tasks-panel', tier: '--z-popover' },
  { selector: '.encoding-popover', tier: '--z-popover' },
  { selector: '.help-menu', tier: '--z-popover' },
  { selector: '#zoom-popover', tier: '--z-popover' },
  { selector: '.tab-list-panel', tier: '--z-popover' },
  { selector: '.chrome-overflow-popover', tier: '--z-popover' },
  { selector: '.mermaid-style-popover', tier: '--z-popover' },
  { selector: '.context-submenu', aboveTier: '--z-popover', belowTier: '--z-modal' },
  { selector: '.drop-overlay', tier: '--z-critical' },
];

function stripCssCommentsPreserveLines(cssText) {
  return cssText.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

function stripJsCommentsPreserveLines(jsText) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < jsText.length) {
    const ch = jsText[i];
    const next = jsText[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < jsText.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < jsText.length && jsText[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < jsText.length && !(jsText[i] === '*' && jsText[i + 1] === '/')) {
        out += jsText[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < jsText.length) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function parseZIndexTokens(tokensCssText) {
  const stripped = stripCssCommentsPreserveLines(tokensCssText);
  const tokens = new Map();
  const errors = [];
  const rootRe = /:root\s*\{([^}]*)\}/g;
  let rm;
  while ((rm = rootRe.exec(stripped))) {
    const body = rm[1];
    const declRe = /(--z-[a-z0-9-]+)\s*:\s*([^;]+);/gi;
    let dm;
    while ((dm = declRe.exec(body))) {
      const name = dm[1].trim();
      const rawVal = dm[2].trim();
      if (!/^-?\d+$/.test(rawVal)) {
        errors.push(`token ${name} has non-integer value "${rawVal}"`);
        continue;
      }
      tokens.set(name, Number(rawVal));
    }
  }
  for (const tier of Z_INDEX_TIER_ORDER) {
    if (!tokens.has(tier)) {
      errors.push(`missing required z-index token ${tier} in tokens.css :root`);
    }
  }
  for (let i = 1; i < Z_INDEX_TIER_ORDER.length; i++) {
    const prev = Z_INDEX_TIER_ORDER[i - 1];
    const curr = Z_INDEX_TIER_ORDER[i];
    if (tokens.has(prev) && tokens.has(curr) && tokens.get(prev) >= tokens.get(curr)) {
      errors.push(`z-index tier inversion in tokens.css: ${prev} (${tokens.get(prev)}) >= ${curr} (${tokens.get(curr)})`);
    }
  }
  return { tokens, errors };
}

export function evaluateZIndexValue(rawValue, tokens) {
  const cleaned = String(rawValue || '').replace(/\s*!important\s*$/i, '').trim();
  if (!cleaned) return { ok: false, reason: 'empty z-index value' };
  if (Z_INDEX_KEYWORDS.has(cleaned.toLowerCase())) {
    return { ok: true, resolved: null };
  }
  if (/^-?\d+$/.test(cleaned)) {
    const num = Number(cleaned);
    if (num > Z_INDEX_LOCAL_MAX) {
      return { ok: false, reason: `hardcoded global z-index ${num} (>= ${Z_INDEX_LOCAL_MAX + 1}); use var(--z-*)` };
    }
    return { ok: true, resolved: num };
  }
  const varMatch = /^var\(\s*(--z-[a-z0-9-]+)\s*(?:,\s*(-?\d+)\s*)?\)$/i.exec(cleaned);
  if (varMatch) {
    const tokenName = varMatch[1];
    if (!tokens.has(tokenName)) {
      return { ok: false, reason: `unknown z-index token ${tokenName}` };
    }
    const base = tokens.get(tokenName);
    if (varMatch[2] !== undefined && Number(varMatch[2]) !== base) {
      return { ok: false, reason: `fallback ${varMatch[2]} does not match ${tokenName} (${base})` };
    }
    return { ok: true, resolved: base, token: tokenName };
  }
  const calcMatch = /^calc\(\s*var\(\s*(--z-[a-z0-9-]+)\s*\)\s*([+-])\s*(\d+)\s*\)$/i.exec(cleaned);
  if (calcMatch) {
    const tokenName = calcMatch[1];
    const op = calcMatch[2];
    const offset = Number(calcMatch[3]);
    if (!tokens.has(tokenName)) {
      return { ok: false, reason: `unknown z-index token ${tokenName} in calc()` };
    }
    if (op !== '+') {
      return { ok: false, reason: `disallowed negative calc() offset "${cleaned}"` };
    }
    if (offset < 1 || offset > Z_INDEX_MAX_CALC_OFFSET) {
      return { ok: false, reason: `disallowed calc() offset +${offset} (allowed: +1..+${Z_INDEX_MAX_CALC_OFFSET})` };
    }
    const base = tokens.get(tokenName);
    const resolved = base + offset;
    const tierIdx = Z_INDEX_TIER_ORDER.indexOf(tokenName);
    if (tierIdx >= 0 && tierIdx + 1 < Z_INDEX_TIER_ORDER.length) {
      const nextTier = Z_INDEX_TIER_ORDER[tierIdx + 1];
      if (tokens.has(nextTier) && resolved >= tokens.get(nextTier)) {
        return { ok: false, reason: `calc() offset crosses into ${nextTier} (${resolved} >= ${tokens.get(nextTier)})` };
      }
    }
    return { ok: true, resolved, token: tokenName, offset };
  }
  if (/^calc\(/i.test(cleaned)) {
    return { ok: false, reason: `disallowed calc() expression "${cleaned}"` };
  }
  return { ok: false, reason: `unsupported z-index value "${cleaned}"` };
}

function collectCssRuleZIndex(strippedCss, tokens, selectorMap) {
  let i = 0;
  const len = strippedCss.length;
  const parseBlock = (endIdx) => {
    while (i < endIdx) {
      while (i < endIdx && /\s/.test(strippedCss[i])) i++;
      if (i >= endIdx) break;
      const start = i;
      let braceIdx = -1;
      let semiIdx = -1;
      while (i < endIdx) {
        if (strippedCss[i] === '{') {
          braceIdx = i;
          break;
        }
        if (strippedCss[i] === ';') {
          semiIdx = i;
          break;
        }
        i++;
      }
      if (semiIdx >= 0) {
        i = semiIdx + 1;
        continue;
      }
      if (braceIdx < 0) break;
      const prelude = strippedCss.slice(start, braceIdx).trim();
      let depth = 1;
      let j = braceIdx + 1;
      while (j < endIdx && depth > 0) {
        if (strippedCss[j] === '{') depth++;
        else if (strippedCss[j] === '}') depth--;
        j++;
      }
      const blockEnd = j - 1;
      if (prelude.startsWith('@')) {
        if (/^@(?:media|supports|layer|document)\b/i.test(prelude)) {
          i = braceIdx + 1;
          parseBlock(blockEnd);
        }
        i = j;
        continue;
      }
      const declBlock = strippedCss.slice(braceIdx + 1, blockEnd);
      const declRe = /(?:^|[;\s])z-index\s*:\s*([^;{}]+)/gi;
      let dm;
      let lastResolved = null;
      while ((dm = declRe.exec(declBlock))) {
        const evalRes = evaluateZIndexValue(dm[1], tokens);
        if (evalRes.ok && typeof evalRes.resolved === 'number') {
          lastResolved = evalRes.resolved;
        }
      }
      if (lastResolved !== null) {
        for (const rawSel of prelude.split(',')) {
          const sel = rawSel.replace(/\s+/g, ' ').trim();
          if (sel) selectorMap.set(sel, lastResolved);
        }
      }
      i = j;
    }
  };
  parseBlock(len);
}

export function findZIndexViolationsInCss(cssText, tokens, relPath = '<css>') {
  const stripped = stripCssCommentsPreserveLines(cssText);
  const violations = [];
  const declRe = /(?:^|[;{\s])z-index\s*:\s*([^;{}]+)/gi;
  let m;
  while ((m = declRe.exec(stripped))) {
    const rawVal = m[1].trim();
    const evalRes = evaluateZIndexValue(rawVal, tokens);
    if (!evalRes.ok) {
      const line = stripped.slice(0, m.index).split('\n').length;
      violations.push(`${relPath}:L${line}: ${evalRes.reason}`);
    }
  }
  return violations;
}

export function findZIndexViolationsInJs(jsText, tokens, relPath = '<js>') {
  const stripped = stripJsCommentsPreserveLines(jsText);
  const violations = [];
  const cssInJsRe = /z-index\s*:\s*([^;}"'`\n]+)/gi;
  let m;
  while ((m = cssInJsRe.exec(stripped))) {
    const rawVal = m[1].trim();
    const evalRes = evaluateZIndexValue(rawVal, tokens);
    if (!evalRes.ok) {
      const line = stripped.slice(0, m.index).split('\n').length;
      violations.push(`${relPath}:L${line}: ${evalRes.reason}`);
    }
  }
  const propAssignRe = /\.zIndex\s*=\s*(?:(['"`])([^'"`]*)\1|(-?\d+))/g;
  while ((m = propAssignRe.exec(stripped))) {
    const rawVal = (m[2] !== undefined ? m[2] : m[3]).trim();
    if (!rawVal) continue;
    const evalRes = evaluateZIndexValue(rawVal, tokens);
    if (!evalRes.ok) {
      const line = stripped.slice(0, m.index).split('\n').length;
      violations.push(`${relPath}:L${line}: ${evalRes.reason}`);
    }
  }
  return violations;
}

export function checkZIndexTokenContract(repoRoot) {
  const tokensPath = path.join(repoRoot, 'frontend', 'css', 'tokens.css');
  if (!fs.existsSync(tokensPath)) {
    return { ok: false, status: 'fail', detail: 'frontend/css/tokens.css missing' };
  }
  const { tokens, errors: tokenErrors } = parseZIndexTokens(fs.readFileSync(tokensPath, 'utf8'));
  const violations = [...tokenErrors];

  const cssDir = path.join(repoRoot, 'frontend', 'css');
  const cssFiles = walkFiles(cssDir, (n) => n.endsWith('.css') && n !== 'tokens.css').sort();
  const selectorMap = new Map();
  for (const p of cssFiles) {
    const rel = path.relative(repoRoot, p).replace(/\\/g, '/');
    const src = fs.readFileSync(p, 'utf8');
    violations.push(...findZIndexViolationsInCss(src, tokens, rel));
    if (tokenErrors.length === 0) {
      collectCssRuleZIndex(stripCssCommentsPreserveLines(src), tokens, selectorMap);
    }
  }

  const jsDir = path.join(repoRoot, 'frontend', 'js');
  const jsFiles = fs.existsSync(jsDir)
    ? walkFiles(jsDir, (n) => n.endsWith('.js') && !n.endsWith('_test.js')).sort()
    : [];
  for (const p of jsFiles) {
    const rel = path.relative(repoRoot, p).replace(/\\/g, '/');
    const src = fs.readFileSync(p, 'utf8');
    violations.push(...findZIndexViolationsInJs(src, tokens, rel));
  }

  if (tokenErrors.length === 0) {
    for (const spec of EXPECTED_OVERLAY_TIERS) {
      if (!selectorMap.has(spec.selector)) continue;
      const actual = selectorMap.get(spec.selector);
      if (spec.tier) {
        const expected = tokens.get(spec.tier);
        if (actual !== expected) {
          violations.push(`tier mismatch for ${spec.selector}: resolved ${actual}, expected ${spec.tier} (${expected})`);
        }
      } else if (spec.aboveTier && spec.belowTier) {
        const low = tokens.get(spec.aboveTier);
        const high = tokens.get(spec.belowTier);
        if (!(actual > low && actual < high)) {
          violations.push(`tier mismatch for ${spec.selector}: resolved ${actual}, expected (${low} < z < ${high})`);
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    status: violations.length === 0 ? 'pass' : 'fail',
    detail: violations.length === 0
      ? `6-tier z-index scale valid across ${cssFiles.length} CSS and ${jsFiles.length} JS file(s)`
      : `z-index contract violations (${violations.length}): ${violations.slice(0, 8).join('; ')}`,
  };
}

const REQUIRED_RADIUS_TOKENS = ['--radius-sm', '--radius-md', '--radius-lg', '--radius-pill'];
const MODAL_OR_BAR_BUTTON_SELECTOR_RE = /(?:^|[\s,+>~])\.(?:modal-card|quick-pick-modal|inline-prompt-bar)\b[^,]*\sbutton(?:\b|[:.[#]|$)/i;

export function parseRadiusTokens(tokensCssText) {
  const stripped = stripCssCommentsPreserveLines(tokensCssText);
  const tokens = new Map();
  const errors = [];
  const rootRe = /:root\s*\{([^}]*)\}/g;
  let rm;
  while ((rm = rootRe.exec(stripped))) {
    const body = rm[1];
    const declRe = /(--radius-[a-z0-9-]+)\s*:\s*([^;]+);/gi;
    let dm;
    while ((dm = declRe.exec(body))) {
      tokens.set(dm[1].trim(), dm[2].trim());
    }
  }
  for (const name of REQUIRED_RADIUS_TOKENS) {
    if (!tokens.has(name)) {
      errors.push(`missing required radius token ${name} in tokens.css :root`);
    }
  }
  return { tokens, errors };
}

export function collectDefinedCssCustomProperties(cssTexts) {
  const defined = new Set();
  for (const raw of cssTexts) {
    const stripped = stripCssCommentsPreserveLines(raw);
    const declRe = /(?:^|[{;\s])(--[a-z0-9-]+)\s*:/gi;
    let m;
    while ((m = declRe.exec(stripped))) {
      defined.add(m[1].trim());
    }
  }
  return defined;
}

export function findModalButtonCursorViolations(cssText, relPath = '<css>') {
  const stripped = stripCssCommentsPreserveLines(cssText);
  const violations = [];
  const ruleRe = /([^{}@]+)\{([^{}]+)\}/g;
  let m;
  while ((m = ruleRe.exec(stripped))) {
    const selectorBlock = m[1];
    const declBlock = m[2];
    if (!/\bcursor\s*:\s*auto\b/i.test(declBlock)) continue;
    const selectors = selectorBlock.split(',').map((s) => s.trim()).filter(Boolean);
    const offending = selectors.filter((sel) => MODAL_OR_BAR_BUTTON_SELECTOR_RE.test(sel));
    if (offending.length > 0) {
      const line = stripped.slice(0, m.index).split('\n').length;
      violations.push(`${relPath}:${line} sets cursor: auto on ${offending.join(', ')}`);
    }
  }
  return violations;
}

export function findRadiusFallbackViolations(cssText, radiusTokens, relPath = '<css>') {
  const stripped = stripCssCommentsPreserveLines(cssText);
  const violations = [];
  const varRe = /var\(\s*(--radius-[a-z0-9-]+)\s*,\s*([^)]+)\)/gi;
  let m;
  while ((m = varRe.exec(stripped))) {
    const name = m[1].trim();
    const fallback = m[2].trim();
    const expected = radiusTokens.get(name);
    if (!expected) {
      const line = stripped.slice(0, m.index).split('\n').length;
      violations.push(`${relPath}:${line} references unknown radius token ${name}`);
    } else if (fallback !== expected) {
      const line = stripped.slice(0, m.index).split('\n').length;
      violations.push(`${relPath}:${line} mismatched fallback for ${name}: got "${fallback}", expected "${expected}"`);
    }
  }
  return violations;
}

export function findUndefinedCssVarsInCss(cssText, definedTokens, relPath = '<css>') {
  const stripped = stripCssCommentsPreserveLines(cssText);
  const violations = [];
  const varRe = /var\(\s*(--[a-z0-9-]+)(?:\s*,[^)]*)?\)/gi;
  let m;
  while ((m = varRe.exec(stripped))) {
    const name = m[1].trim();
    if (!definedTokens.has(name)) {
      const line = stripped.slice(0, m.index).split('\n').length;
      violations.push(`${relPath}:${line} references undefined CSS custom property ${name}`);
    }
  }
  return violations;
}

export function checkModalTokenContract(repoRoot) {
  const tokensPath = path.join(repoRoot, 'frontend', 'css', 'tokens.css');
  if (!fs.existsSync(tokensPath)) {
    return { ok: false, status: 'fail', detail: 'frontend/css/tokens.css missing' };
  }
  const tokensSrc = fs.readFileSync(tokensPath, 'utf8');
  const { tokens: radiusTokens, errors: radiusErrors } = parseRadiusTokens(tokensSrc);
  const violations = [...radiusErrors];

  const cssDir = path.join(repoRoot, 'frontend', 'css');
  const cssFiles = walkFiles(cssDir, (n) => n.endsWith('.css')).sort();
  const allCssTexts = cssFiles.map((p) => fs.readFileSync(p, 'utf8'));
  const definedTokens = collectDefinedCssCustomProperties(allCssTexts);

  if (!collectDefinedCssCustomProperties([tokensSrc]).has('--font-mono')) {
    violations.push('frontend/css/tokens.css missing required --font-mono token');
  }

  for (let i = 0; i < cssFiles.length; i++) {
    const p = cssFiles[i];
    const rel = path.relative(repoRoot, p).replace(/\\/g, '/');
    const src = allCssTexts[i];
    if (path.basename(p) !== 'tokens.css') {
      violations.push(...findModalButtonCursorViolations(src, rel));
      violations.push(...findRadiusFallbackViolations(src, radiusTokens, rel));
    }
    if (path.basename(p) === 'modals.css') {
      violations.push(...findUndefinedCssVarsInCss(src, definedTokens, rel));
    }
  }

  return {
    ok: violations.length === 0,
    status: violations.length === 0 ? 'pass' : 'fail',
    detail: violations.length === 0
      ? `modal button cursors, --font-mono, radius fallbacks, and modals.css custom properties valid across ${cssFiles.length} CSS file(s)`
      : `modal token contract violations (${violations.length}): ${violations.slice(0, 8).join('; ')}`,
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

export function checkHtmlDivBalance(repoRoot) {
  const htmlPath = path.join(repoRoot, 'frontend', 'index.html');
  if (!fs.existsSync(htmlPath)) return { ok: false, status: 'fail', detail: 'frontend/index.html missing' };
  const htmlFiles = collectFrontendHtmlFiles(repoRoot);
  const unbalanced = [];
  for (const p of htmlFiles) {
    const html = fs.readFileSync(p, 'utf8');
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
    if (depth !== 0 || minDepth < 0) {
      const rel = path.relative(repoRoot, p).replace(/\\/g, '/');
      unbalanced.push(`${rel} (finalDepth=${depth}, minDepth=${minDepth})`);
    }
  }
  const ok = unbalanced.length === 0;
  return {
    ok,
    status: ok ? 'pass' : 'fail',
    detail: ok
      ? `balanced <div> tags across ${htmlFiles.length} HTML file(s)`
      : `unbalanced <div> tags in ${unbalanced.length} file(s): ${unbalanced.join('; ')}`,
  };
}

const IGNORED_FRONTEND_JS_FILES = new Set(['.DS_Store', 'Thumbs.db']);

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function checkFrontendJsReferences(repoRoot) {
  const jsDir = path.join(repoRoot, 'frontend', 'js');
  if (!fs.existsSync(jsDir)) {
    return { ok: false, status: 'fail', detail: 'frontend/js missing' };
  }
  const prodFiles = fs.readdirSync(jsDir, { withFileTypes: true })
    .filter((ent) => ent.isFile() && !ent.name.endsWith('_test.js') && !IGNORED_FRONTEND_JS_FILES.has(ent.name))
    .map((ent) => ent.name)
    .sort();
  if (prodFiles.length === 0) {
    return { ok: true, status: 'pass', detail: '0 non-test files in frontend/js' };
  }

  const filePatterns = new Map(
    prodFiles.map((name) => [name, new RegExp(`(?:^|[^A-Za-z0-9_.-])${escapeRegExp(name)}(?![A-Za-z0-9_.-])`)])
  );

  const rootFiles = [];
  const indexHtml = path.join(repoRoot, 'frontend', 'index.html');
  if (fs.existsSync(indexHtml)) rootFiles.push(indexHtml);
  const partialsDir = path.join(repoRoot, 'frontend', 'partials');
  if (fs.existsSync(partialsDir)) {
    for (const f of fs.readdirSync(partialsDir).filter((n) => n.endsWith('.html')).sort()) {
      rootFiles.push(path.join(partialsDir, f));
    }
  }
  const cratesDir = path.join(repoRoot, 'crates');
  if (fs.existsSync(cratesDir)) {
    rootFiles.push(...walkFiles(cratesDir, (n) => n.endsWith('.rs'), new Set(['target', 'tests'])));
  }

  const reachable = new Set();
  const queue = [];

  const scanText = (text, selfName = null) => {
    for (const name of prodFiles) {
      if (name === selfName || reachable.has(name)) continue;
      if (filePatterns.get(name).test(text)) {
        reachable.add(name);
        queue.push(name);
      }
    }
  };

  for (const rf of rootFiles) {
    scanText(fs.readFileSync(rf, 'utf8'));
  }

  while (queue.length > 0) {
    const cur = queue.shift();
    const curPath = path.join(jsDir, cur);
    const buf = fs.readFileSync(curPath);
    if (buf.includes(0)) continue;
    scanText(buf.toString('utf8'), cur);
  }

  const unreferenced = prodFiles.filter((name) => !reachable.has(name));
  return {
    ok: unreferenced.length === 0,
    status: unreferenced.length === 0 ? 'pass' : 'fail',
    detail: unreferenced.length === 0
      ? `all ${prodFiles.length} non-test frontend/js file(s) referenced in production`
      : `unreferenced frontend/js file(s) (${unreferenced.length}): ${unreferenced.join(', ')}`,
  };
}

const SYNC_BODY_BOOT_JS = new Set(['js/boot_look.js']);

function stripRustCfgTest(src) {
  const idx = src.search(/^[ \t]*#\[cfg\(test\)\]/m);
  return idx >= 0 ? src.slice(0, idx) : src;
}

function collectInlinedHtmlAssets(html) {
  const inlined = new Set();
  const linkRe = /<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*>/gi;
  let m;
  while ((m = linkRe.exec(html))) {
    const rel = m[1].split(/[?#]/)[0];
    if (rel.startsWith('css/')) inlined.add(rel);
  }
  const scriptRe = /<script\b[^>]*src=["'](js\/[^"']+)["'][^>]*>\s*<\/script>/gi;
  while ((m = scriptRe.exec(html))) {
    const rel = m[1].split(/[?#]/)[0];
    if (!SYNC_BODY_BOOT_JS.has(rel)) inlined.add(rel);
  }
  return inlined;
}

export function checkFrontendAssetManifest(repoRoot) {
  const frontendDir = path.join(repoRoot, 'frontend');
  const manifestPath = path.join(frontendDir, 'asset_manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, status: 'fail', detail: 'frontend/asset_manifest.json missing' };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { ok: false, status: 'fail', detail: `invalid frontend/asset_manifest.json: ${err.message}` };
  }

  const issues = [];
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 'fail', detail: 'frontend/asset_manifest.json root must be an object' };
  }
  if (parsed.version !== 1) {
    issues.push(`unsupported manifest version: ${JSON.stringify(parsed.version)} (expected 1)`);
  }
  if (!Array.isArray(parsed.assets)) {
    return { ok: false, status: 'fail', detail: 'frontend/asset_manifest.json missing assets array' };
  }

  const manifestEntries = [];
  const manifestSet = new Set();
  const invalidEntries = [];
  const duplicateEntries = [];
  const missingOnDisk = [];

  for (const item of parsed.assets) {
    if (typeof item !== 'string' || item.length === 0) {
      invalidEntries.push(String(item));
      continue;
    }
    if (
      item.startsWith('/') ||
      item.includes('\\') ||
      item.includes('"') ||
      item.split('/').some((seg) => !seg || seg === '.' || seg === '..') ||
      item.endsWith('_test.js')
    ) {
      invalidEntries.push(item);
      continue;
    }
    if (manifestSet.has(item)) {
      duplicateEntries.push(item);
      continue;
    }
    manifestSet.add(item);
    manifestEntries.push(item);
    const fullPath = path.join(frontendDir, item);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      missingOnDisk.push(item);
    }
  }

  if (invalidEntries.length > 0) {
    issues.push(`invalid manifest path(s) (${invalidEntries.length}): ${invalidEntries.slice(0, 8).join(', ')}`);
  }
  if (duplicateEntries.length > 0) {
    issues.push(`duplicate manifest path(s) (${duplicateEntries.length}): ${duplicateEntries.slice(0, 8).join(', ')}`);
  }
  if (missingOnDisk.length > 0) {
    issues.push(`missing on disk (${missingOnDisk.length}): ${missingOnDisk.slice(0, 8).join(', ')}`);
  }

  const sortedEntries = [...manifestEntries].sort();
  if (manifestEntries.some((entry, idx) => entry !== sortedEntries[idx])) {
    issues.push('manifest assets array must be sorted lexicographically');
  }

  const indexHtmlPath = path.join(frontendDir, 'index.html');
  const indexHtml = fs.existsSync(indexHtmlPath) ? fs.readFileSync(indexHtmlPath, 'utf8') : '';
  const inlinedAssets = collectInlinedHtmlAssets(indexHtml);

  const alreadyInlined = manifestEntries.filter((rel) => inlinedAssets.has(rel));
  if (alreadyInlined.length > 0) {
    issues.push(`already inlined by index.html (${alreadyInlined.length}): ${alreadyInlined.slice(0, 8).join(', ')}`);
  }

  // Collect all candidate non-test files on disk under frontend/
  const allFrontendFiles = walkFiles(
    frontendDir,
    (name) => !name.endsWith('_test.js') && !IGNORED_FRONTEND_JS_FILES.has(name),
    new Set(['node_modules', '.git']),
  )
    .map((abs) => path.relative(frontendDir, abs).replace(/\\/g, '/'))
    .filter((rel) => rel !== 'index.html' && rel !== 'asset_manifest.json' && !rel.startsWith('resources/'))
    .sort();

  const candidateSet = new Set(allFrontendFiles);
  const candidatePatterns = new Map(
    allFrontendFiles.map((rel) => {
      const token = rel.startsWith('js/') && !rel.slice(3).includes('/') ? rel.slice(3) : rel;
      return [rel, new RegExp(`(?:^|[^A-Za-z0-9_.-])${escapeRegExp(token)}(?![A-Za-z0-9_.-])`)];
    })
  );

  const visited = new Set();
  const queue = [];
  const reachableStandalone = new Set();

  const markReachable = (rel) => {
    if (!candidateSet.has(rel)) return;
    if (!inlinedAssets.has(rel)) {
      reachableStandalone.add(rel);
    }
    if (!visited.has(rel)) {
      visited.add(rel);
      queue.push(rel);
    }
  };

  const scanText = (text, selfRel = null) => {
    for (const rel of allFrontendFiles) {
      if (rel === selfRel || visited.has(rel)) continue;
      if (candidatePatterns.get(rel).test(text)) {
        markReachable(rel);
      }
    }
  };

  const scanCssUrls = (cssText, cssRel) => {
    const baseDir = path.posix.dirname(cssRel);
    const urlRe = /url\(\s*['"]?([^'")]+)['"]?\s*\)/gi;
    let m;
    while ((m = urlRe.exec(cssText))) {
      const raw = m[1].trim();
      if (!raw || /^(?:data:|https?:|#)/i.test(raw)) continue;
      const clean = raw.split(/[?#]/)[0];
      const resolved = path.posix.normalize(path.posix.join(baseDir, clean));
      markReachable(resolved);
    }
  };

  if (indexHtml) {
    scanText(indexHtml);
  }

  const cratesDir = path.join(repoRoot, 'crates');
  if (fs.existsSync(cratesDir)) {
    const rsFiles = walkFiles(cratesDir, (n) => n.endsWith('.rs'), new Set(['target', 'tests']));
    for (const rf of rsFiles) {
      const prodRust = stripRustCfgTest(fs.readFileSync(rf, 'utf8'));
      scanText(prodRust);
    }
  }

  while (queue.length > 0) {
    const curRel = queue.shift();
    const curPath = path.join(frontendDir, curRel);
    const ext = path.extname(curRel).toLowerCase();
    if (!['.js', '.mjs', '.html', '.css'].includes(ext)) continue;
    const buf = fs.readFileSync(curPath);
    if (buf.includes(0)) continue;
    const text = buf.toString('utf8');
    scanText(text, curRel);
    if (ext === '.css') {
      scanCssUrls(text, curRel);
    }
  }

  const missingFromManifest = [...reachableStandalone].filter((rel) => !manifestSet.has(rel)).sort();
  if (missingFromManifest.length > 0) {
    issues.push(`production asset(s) missing from manifest (${missingFromManifest.length}): ${missingFromManifest.slice(0, 8).join(', ')}`);
  }

  const unreferencedInManifest = manifestEntries.filter(
    (rel) => !missingOnDisk.includes(rel) && !alreadyInlined.includes(rel) && !reachableStandalone.has(rel)
  );
  if (unreferencedInManifest.length > 0) {
    issues.push(`unreferenced manifest asset(s) (${unreferencedInManifest.length}): ${unreferencedInManifest.slice(0, 8).join(', ')}`);
  }

  return {
    ok: issues.length === 0,
    status: issues.length === 0 ? 'pass' : 'fail',
    detail: issues.length === 0
      ? `asset_manifest.json v1 valid (${manifestEntries.length} standalone asset(s) aligned with production references)`
      : issues.join('; '),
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

function extractMatchMethodArms(src, relPath) {
  const dispatchStart = src.indexOf('match req.method.as_str()');
  if (dispatchStart === -1) {
    return { error: `could not locate match req.method.as_str() in ${relPath}` };
  }
  const openBrace = src.indexOf('{', dispatchStart);
  if (openBrace === -1) {
    return { error: `malformed match req.method.as_str() block in ${relPath}` };
  }

  let depth = 0;
  let endIdx = -1;
  let inStr = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = openBrace; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inStr) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }
  if (endIdx === -1) {
    return { error: `unterminated match req.method.as_str() block in ${relPath}` };
  }

  const dispatchBlock = src.slice(openBrace + 1, endIdx);
  let topLevel = '';
  let subDepth = 0;
  inStr = false;
  inLineComment = false;
  inBlockComment = false;
  for (let i = 0; i < dispatchBlock.length; i += 1) {
    const ch = dispatchBlock[i];
    const next = dispatchBlock[i + 1];
    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        if (subDepth === 0) topLevel += '\n';
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inStr) {
      if (subDepth === 0) topLevel += ch;
      if (ch === '\\') {
        i += 1;
        if (subDepth === 0 && i < dispatchBlock.length) topLevel += dispatchBlock[i];
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      if (subDepth === 0) topLevel += ch;
      continue;
    }
    if (ch === '{') {
      subDepth += 1;
      continue;
    }
    if (ch === '}') {
      if (subDepth > 0) subDepth -= 1;
      continue;
    }
    if (subDepth === 0) topLevel += ch;
  }

  const arms = [];
  const armRe = /"([A-Za-z0-9_]+)"\s*(?:\||=>)/g;
  let armMatch;
  while ((armMatch = armRe.exec(topLevel)) !== null) {
    arms.push(armMatch[1]);
  }
  return { arms };
}

export function checkBackendProxyRpcParity(repoRoot) {
  const proxyPath = path.join(repoRoot, 'frontend', 'js', 'backend_proxy.js');
  const rpcPath = path.join(repoRoot, 'crates', 'syki-win', 'src', 'rpc_dispatch.rs');
  if (!fs.existsSync(proxyPath)) {
    return { ok: false, status: 'fail', detail: 'missing frontend/js/backend_proxy.js' };
  }
  if (!fs.existsSync(rpcPath)) {
    return { ok: false, status: 'fail', detail: 'missing crates/syki-win/src/rpc_dispatch.rs' };
  }
  const proxySrc = fs.readFileSync(proxyPath, 'utf8');
  const keptMatch = proxySrc.match(/const\s+KEPT_METHODS\s*=\s*Object\.freeze\(\s*\[([\s\S]*?)\]\s*\)/);
  if (!keptMatch) {
    return { ok: false, status: 'fail', detail: 'could not locate KEPT_METHODS in frontend/js/backend_proxy.js' };
  }
  const keptMethods = [...keptMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
  if (keptMethods.length === 0) {
    return { ok: false, status: 'fail', detail: 'KEPT_METHODS in frontend/js/backend_proxy.js is empty' };
  }

  const rpcSrc = fs.readFileSync(rpcPath, 'utf8');
  const winParsed = extractMatchMethodArms(rpcSrc, 'crates/syki-win/src/rpc_dispatch.rs');
  if (winParsed.error) {
    return { ok: false, status: 'fail', detail: winParsed.error };
  }

  const handled = new Set(winParsed.arms);
  const sources = ['crates/syki-win/src/rpc_dispatch.rs'];
  if (rpcSrc.includes('dispatch_core_rpc(')) {
    const coreRouterRel = 'crates/syki-core/src/rpc_router.rs';
    const coreRouterPath = path.join(repoRoot, 'crates', 'syki-core', 'src', 'rpc_router.rs');
    if (!fs.existsSync(coreRouterPath)) {
      return { ok: false, status: 'fail', detail: `missing ${coreRouterRel} referenced by dispatch_core_rpc` };
    }
    const coreParsed = extractMatchMethodArms(fs.readFileSync(coreRouterPath, 'utf8'), coreRouterRel);
    if (coreParsed.error) {
      return { ok: false, status: 'fail', detail: coreParsed.error };
    }
    for (const arm of coreParsed.arms) handled.add(arm);
    sources.push(coreRouterRel);
  }

  const sourceList = sources.join(' and ');
  const missing = keptMethods.filter((name) => !handled.has(name));
  return {
    ok: missing.length === 0,
    status: missing.length === 0 ? 'pass' : 'fail',
    detail: missing.length === 0
      ? `all ${keptMethods.length} KEPT_METHODS entries have dispatch arms in ${sourceList}`
      : `missing dispatch arm(s) in ${sourceList} (${missing.length}): ${missing.join(', ')}`,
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

function checkRustStaticPattern(repoRoot, pattern, label, excludePrefixes = []) {
  const cratesDir = path.join(repoRoot, 'crates');
  if (!fs.existsSync(cratesDir)) {
    return { ok: false, status: 'pending', detail: `crates/ not created yet (#01) for ${label}` };
  }
  const rsFiles = walkFiles(cratesDir, (n) => n.endsWith('.rs') || n === 'Cargo.toml').filter((p) => {
    const rel = path.relative(repoRoot, p).replace(/\\/g, '/');
    return !excludePrefixes.some((prefix) => rel.startsWith(prefix));
  });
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

const I18N_SCAN_DIRS = ['frontend', 'crates', 'examples', 'tools'];

const BINARY_FILE_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.bmp',
  '.wav', '.mp3', '.ogg', '.flac',
  '.bin', '.exe', '.dll', '.so', '.dylib', '.pdb', '.lib',
  '.pdf', '.zip', '.gz', '.tar', '.7z',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
]);

function walkNonBinaryFiles(dir, excludePaths, options = {}) {
  const { skipDirs = null, skipFile = null } = options;
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'target' || ent.name === '.git') continue;
    if (ent.isDirectory() && skipDirs && skipDirs.has(ent.name)) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkNonBinaryFiles(p, excludePaths, options));
    } else {
      if (excludePaths.has(path.resolve(p))) continue;
      if (skipFile && skipFile(ent.name, p)) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (BINARY_FILE_EXTS.has(ext)) continue;
      out.push(p);
    }
  }
  return out;
}

export function checkI18nContract(repoRoot) {
  const i18nPath = path.join(repoRoot, 'frontend', 'js', 'i18n.js');
  const i18nEnPath = path.join(repoRoot, 'frontend', 'js', 'i18n_en.js');
  const i18nJaPath = path.join(repoRoot, 'frontend', 'js', 'i18n_ja.js');
  if (!fs.existsSync(i18nPath)) {
    return { ok: false, status: 'fail', detail: 'frontend/js/i18n.js missing' };
  }
  const issues = [];
  let enKeys;
  let jaKeys;
  try {
    const parts = [fs.readFileSync(i18nPath, 'utf8')];
    if (fs.existsSync(i18nEnPath)) parts.push(fs.readFileSync(i18nEnPath, 'utf8'));
    if (fs.existsSync(i18nJaPath)) parts.push(fs.readFileSync(i18nJaPath, 'utf8'));
    const src = parts.join('\n');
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
  const htmlFiles = collectFrontendHtmlFiles(repoRoot);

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

  // 4. Reject unreferenced I18N keys across production sources (exclude *_test.js, tests/, evals/)
  const excludePaths = new Set([
    path.resolve(i18nPath),
    path.resolve(i18nEnPath),
    path.resolve(i18nJaPath),
    path.resolve(repoRoot, 'frontend', 'asset_manifest.json'),
    path.resolve(repoRoot, 'evals', 'checks', 'static_contract.mjs'),
  ]);
  const i18nWalkOptions = {
    skipDirs: new Set(['tests', 'evals']),
    skipFile: (name) => name.endsWith('_test.js'),
  };
  const referencedTokens = new Set();
  const identRe = /[A-Za-z0-9_]+/g;
  for (const dirName of I18N_SCAN_DIRS) {
    const files = walkNonBinaryFiles(path.join(repoRoot, dirName), excludePaths, i18nWalkOptions);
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

const DISALLOWED_TEST_HELPER_PATTERNS = [
  {
    id: 'inline extractFunction',
    re: /\b(?:function\s+extractFunction\b|(?:const|let|var)\s+extractFunction\s*=)/,
    hint: 'use tests/helpers/source_extract.js (extractFunctionSource)',
  },
  {
    id: 'inline extractSlice',
    re: /\b(?:function\s+extractSlice\b|(?:const|let|var)\s+extractSlice\s*=)/,
    hint: 'use tests/helpers/source_extract.js (extractSlice)',
  },
  {
    id: 'inline createGuardTracker',
    re: /\b(?:function\s+createGuardTracker\b|(?:const|let|var)\s+createGuardTracker\s*=)/,
    hint: 'use tests/helpers/vm_harness.js (createGuardTracker)',
  },
  {
    id: 'inline richEl',
    re: /\b(?:function\s+richEl\b|(?:const|let|var)\s+richEl\s*=)/,
    hint: 'use tests/helpers/mock_dom.js (createMockNode)',
  },
  {
    id: 'inline fakeEditor with setRangeText',
    re: /\b(?:function\s+fakeEditor\b|(?:const|let|var)\s+fakeEditor\s*=)/,
    extraRe: /\bsetRangeText\s*\(/,
    hint: 'use tests/helpers/mock_dom.js (createMockTextarea)',
  },
  {
    id: 'inline class MockClassList',
    re: /\bclass\s+MockClassList\b/,
    hint: 'use tests/helpers/mock_dom.js (createMockClassList)',
  },
  {
    id: 'standalone class MockElement',
    re: /\bclass\s+MockElement\s*\{/,
    hint: 'use tests/helpers/mock_dom.js (createMockNode)',
  },
];

export function findDisallowedTestHelperBoilerplate(src) {
  const hits = [];
  for (const rule of DISALLOWED_TEST_HELPER_PATTERNS) {
    if (rule.re.test(src) && (!rule.extraRe || rule.extraRe.test(src))) {
      hits.push(`${rule.id} (${rule.hint})`);
    }
  }
  return hits;
}

export function checkFrontendTestHelperContract(repoRoot) {
  const jsDir = path.join(repoRoot, 'frontend', 'js');
  if (!fs.existsSync(jsDir)) {
    return { ok: false, status: 'fail', detail: 'frontend/js missing' };
  }
  const testFiles = walkFiles(jsDir, (n) => n.endsWith('_test.js')).sort();
  const offending = [];
  for (const p of testFiles) {
    const src = fs.readFileSync(p, 'utf8');
    const hits = findDisallowedTestHelperBoilerplate(src);
    if (hits.length > 0) {
      const rel = path.relative(repoRoot, p).replace(/\\/g, '/');
      offending.push(`${rel}: ${hits.join(', ')}`);
    }
  }
  return {
    ok: offending.length === 0,
    status: offending.length === 0 ? 'pass' : 'fail',
    detail: offending.length === 0
      ? `0 disallowed inline test helper clones across ${testFiles.length} frontend/js/*_test.js file(s)`
      : `disallowed test helper boilerplate in ${offending.length} file(s): ${offending.join('; ')}`,
  };
}

const MAX_INDEX_SYNC_SCRIPTS = 35;
const MAX_INDEX_SCRIPT_BYTES = 2_150_000;

function checkFrontendStartupBudget(repoRoot) {
  const indexPath = path.join(repoRoot, 'frontend', 'index.html');
  if (!fs.existsSync(indexPath)) {
    return { ok: false, status: 'fail', detail: 'missing frontend/index.html' };
  }
  const html = fs.readFileSync(indexPath, 'utf8');
  const scriptRe = /<script\b([^>]*)src=["']([^"']+)["'][^>]*>/gi;
  let syncCount = 0;
  let totalBytes = 0;
  let m;
  while ((m = scriptRe.exec(html))) {
    const attrs = m[1] || '';
    const rawSrc = (m[2] || '').split('?')[0];
    if (!/\b(?:defer|async)\b/i.test(attrs)) syncCount += 1;
    const assetPath = path.join(repoRoot, 'frontend', rawSrc);
    if (fs.existsSync(assetPath)) {
      totalBytes += fs.statSync(assetPath).size;
    }
  }
  const problems = [];
  if (syncCount > MAX_INDEX_SYNC_SCRIPTS) {
    problems.push(`sync <script> count ${syncCount} > ${MAX_INDEX_SYNC_SCRIPTS} (defer new scripts into /__boot_deferred.js or lazy load)`);
  }
  if (totalBytes > MAX_INDEX_SCRIPT_BYTES) {
    problems.push(`startup JS total ${totalBytes} bytes > ${MAX_INDEX_SCRIPT_BYTES} bytes`);
  }
  if (problems.length > 0) {
    return { ok: false, status: 'fail', detail: problems.join('; ') };
  }
  return { ok: true, status: 'pass', detail: `${syncCount}/${MAX_INDEX_SYNC_SCRIPTS} sync <script> tag(s), ${totalBytes}/${MAX_INDEX_SCRIPT_BYTES} bytes` };
}

export function runStaticChecks(repoRoot = DEFAULT_ROOT) {
  const checks = {
    'prune.deleted_js_files': checkDeletedJsFiles(repoRoot),
    'prune.html_pruned_ids': checkHtmlPrunedIds(repoRoot),
    'prune.app_js_pruned_calls': checkAppJsPrunedCalls(repoRoot),
    'prune.ime_guardian_pruned_symbols': checkImeGuardianPrunedSymbols(repoRoot),
    'prune.css_pruned_selectors': checkCssPrunedSelectors(repoRoot),
    'frontend.css_duplicate_selectors': checkCssDuplicateSelectors(repoRoot),
    'prune.unused_css_tokens': checkUnusedCssTokens(repoRoot),
    'frontend.z_index_tokens': checkZIndexTokenContract(repoRoot),
    'frontend.modal_tokens': checkModalTokenContract(repoRoot),
    'frontend.html_assets_resolve': checkHtmlAssetsResolve(repoRoot),
    'frontend.startup_budget': checkFrontendStartupBudget(repoRoot),
    'frontend.js_referenced': checkFrontendJsReferences(repoRoot),
    'frontend.asset_manifest': checkFrontendAssetManifest(repoRoot),
    'frontend.html_div_balance': checkHtmlDivBalance(repoRoot),
    'frontend.js_syntax': checkJsSyntax(repoRoot),
    'frontend.test_helper_contract': checkFrontendTestHelperContract(repoRoot),
    'plugins.js_syntax': checkPluginJsSyntax(repoRoot),
    'scripts.js_syntax': checkScriptsJsSyntax(repoRoot),
    'frontend.i18n_contract': checkI18nContract(repoRoot),
    'seam.backend_proxy_present': checkBackendProxyPresent(repoRoot),
    'seam.backend_proxy_rpc_parity': checkBackendProxyRpcParity(repoRoot),
    'fixtures.v1_valid': checkFixturesValid(repoRoot),
    'rust.workspace_present': checkRustWorkspace(repoRoot),
    'rust.zero_powershell_static': checkRustStaticPattern(repoRoot, /powershell(?:\.exe)?/i, 'powershell'),
    'rust.zero_macos_static': checkRustStaticPattern(repoRoot, /target_os\s*=\s*"macos"|\b(?:objc|cocoa|core_foundation)\b/i, 'macOS/objc', ['crates/syki-mac/']),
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
