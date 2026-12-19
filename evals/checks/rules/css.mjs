// CSS duplicate selector, unused token, z-index scale, and modal token checks.
import fs from 'node:fs';
import path from 'node:path';
import {
  collectFrontendCssFiles,
  stripCssCommentsPreserveLines,
  stripJsCommentsPreserveLines,
  walkFiles,
  walkNonBinaryFiles,
} from './common.mjs';

const SCREEN_CSS_LOAD_ORDER = [
  'style.css',
  'components/split_pane.css',
  'components/editor.css',
  'components/preview.css',
  'components/status_bar.css',
  'components/context_menu.css',
  'components/settings_modal.css',
  'components/inline_bars.css',
  'components/palettes_and_tasks.css',
  'components/sticky_and_top_tabs.css',
  'components/agent_launcher.css',
  'panels.css',
  'modals.css',
  'chrome.css',
];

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
  '--z-modal',
  '--z-popover',
  '--z-toast',
  '--z-critical',
];
const Z_INDEX_LOCAL_MAX = 49;
const Z_INDEX_MAX_CALC_OFFSET = 50;
const Z_INDEX_KEYWORDS = new Set(['auto', 'inherit', 'initial', 'unset', 'revert']);

const EXPECTED_OVERLAY_TIERS = [
  { selector: '.find-replace-bar', tier: '--z-floating' },
  { selector: '.inline-prompt-bar', tier: '--z-floating' },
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
  { selector: '.context-submenu', aboveTier: '--z-popover', belowTier: '--z-toast' },
  { selector: '.drop-overlay', tier: '--z-critical' },
];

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
