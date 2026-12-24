// Repeatable WCAG 2.2 AA contrast audit for all 10 built-in theme/look combinations,
// custom accents, and @media (prefers-contrast: more) enhanced tier.
// Runs automatically via `node tools/run_js_tests.mjs`.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

require(path.join(repoRoot, 'frontend/js/appearance.js'));
const Appearance = globalThis.Appearance;

const tokensCss = readFileSync(path.join(repoRoot, 'frontend/css/tokens.css'), 'utf8');
const chromeCss = readFileSync(path.join(repoRoot, 'frontend/css/chrome.css'), 'utf8');
const previewCss = readFileSync(path.join(repoRoot, 'frontend/css/preview.css'), 'utf8');
const modalsCss = readFileSync(path.join(repoRoot, 'frontend/css/modals.css'), 'utf8');
const panelsCss = readFileSync(path.join(repoRoot, 'frontend/css/panels.css'), 'utf8');
const agentCss = readFileSync(path.join(repoRoot, 'frontend/css/agent.css'), 'utf8');
const styleCss = readFileSync(path.join(repoRoot, 'frontend/css/style.css'), 'utf8');
const indexHtml = readFileSync(path.join(repoRoot, 'frontend/index.html'), 'utf8');
const appJs = readFileSync(path.join(repoRoot, 'frontend/js/app.js'), 'utf8');
const deferredLlmBarsJs = readFileSync(path.join(repoRoot, 'frontend/js/deferred_llm_bars.js'), 'utf8');
const imageDrawJs = readFileSync(path.join(repoRoot, 'frontend/js/image_draw.js'), 'utf8');
const partialsDir = path.join(repoRoot, 'frontend/partials');
const partialFiles = readdirSync(partialsDir)
  .filter((f) => f.endsWith('.html'))
  .sort()
  .map((name) => ({ name, content: readFileSync(path.join(partialsDir, name), 'utf8') }));

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

// Extract top-level selector -> { '--prop': 'value' } map from tokens.css.
function parseTokenBlocks(css) {
  const clean = stripComments(css);
  const blocks = [];
  const re = /([^{}@]+)\{([^{}]+)\}/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const selectors = m[1].split(',').map((s) => s.trim()).filter(Boolean);
    const props = {};
    for (const line of m[2].split(';')) {
      const idx = line.indexOf(':');
      if (idx === -1) continue;
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      if (k.startsWith('--')) props[k] = v;
    }
    if (Object.keys(props).length > 0) blocks.push({ selectors, props });
  }
  return blocks;
}

const tokenBlocks = parseTokenBlocks(tokensCss);
const chromeTokenBlocks = parseTokenBlocks(chromeCss);

function resolveTokensFor(look, accent, { highContrast = false } = {}) {
  const classes = new Set(['dark-theme', `theme-${accent}`]);
  if (look === 'paper') classes.add('look-paper');
  if (highContrast) classes.add('high-contrast');
  const raw = {};
  const blocks = highContrast ? [...tokenBlocks, ...chromeTokenBlocks] : tokenBlocks;
  for (const { selectors, props } of blocks) {
    const matches = selectors.some((sel) => {
      if (!sel.startsWith('body')) return false;
      const req = sel.slice(4).split('.').filter(Boolean);
      return req.every((c) => classes.has(c));
    });
    if (matches) Object.assign(raw, props);
  }
  const resolveVal = (val, depth = 0) => {
    if (depth > 8 || typeof val !== 'string') return val;
    return val.replace(/var\(\s*(--[a-z0-9-]+)(?:\s*,\s*([^)]+))?\s*\)/gi, (_, name, fb) => {
      const target = raw[name] !== undefined ? raw[name] : (fb || '');
      return resolveVal(target.trim(), depth + 1);
    });
  };
  const resolved = {};
  for (const k of Object.keys(raw)) resolved[k] = resolveVal(raw[k]);
  return resolved;
}

function parseColor(str) {
  const s = str.trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) {
    return { rgb: Appearance.hexToRgb(s), a: 1 };
  }
  if (/^#[0-9a-f]{3}$/i.test(s)) {
    const full = '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
    return { rgb: Appearance.hexToRgb(full), a: 1 };
  }
  let m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(s);
  if (m) {
    return { rgb: [Number(m[1]), Number(m[2]), Number(m[3])], a: m[4] === undefined ? 1 : Number(m[4]) };
  }
  m = /^rgba?\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)$/i.exec(s);
  if (m) {
    return { rgb: [Number(m[1]), Number(m[2]), Number(m[3])], a: m[4] === undefined ? 1 : Number(m[4]) };
  }
  throw new Error(`Unsupported color syntax: ${str}`);
}

function composite(bgRgb, fg) {
  return bgRgb.map((v, i) => v * (1 - fg.a) + fg.rgb[i] * fg.a);
}

function contrastOver(fgStr, bgStr) {
  const bg = parseColor(bgStr);
  assert.strictEqual(bg.a, 1, `Expected opaque background, got ${bgStr}`);
  const fg = parseColor(fgStr);
  const comp = composite(bg.rgb, fg);
  return Appearance.contrast(comp, bg.rgb);
}

const LOOKS = ['ink', 'paper'];
const ACCENTS = ['olive', 'blue', 'forest', 'charcoal', 'vermilion'];

// Extract injected CSS from frontend/js/image_draw.js injectStyles().
const imageDrawCssBlockMatch = /function\s+injectStyles\(\)\s*\{[\s\S]*?style\.textContent\s*=\s*\[([\s\S]*?)\]\.join\('\\n'\);/.exec(imageDrawJs);
assert.ok(imageDrawCssBlockMatch, 'frontend/js/image_draw.js must define injectStyles() with style.textContent array');
const imageDrawCssLines = [...imageDrawCssBlockMatch[1].matchAll(/'((?:\\'|[^'])*)'/g)].map((m) => m[1].replace(/\\'/g, "'"));
assert.ok(imageDrawCssLines.length > 0, 'frontend/js/image_draw.js injectStyles() must contain CSS rules');
const imageDrawCss = imageDrawCssLines.join('\n');

// 1. Guardrail: no color-mix() in tokens.css, chrome.css, preview.css, modals.css, panels.css, agent.css, style.css, or image_draw.js (Safari 15.6 compat).
for (const [name, content] of [
  ['tokens.css', tokensCss],
  ['chrome.css', chromeCss],
  ['preview.css', previewCss],
  ['modals.css', modalsCss],
  ['panels.css', panelsCss],
  ['agent.css', agentCss],
  ['style.css', styleCss],
  ['image_draw.js', imageDrawCss],
]) {
  assert.ok(!/color-mix\(/i.test(stripComments(content)), `${name} must not use color-mix()`);
}

// 2. Guardrail: hardcoded low-alpha overrides removed.
assert.ok(
  !/#workspace\s+#line-numbers[\s\S]*?rgb\(var\(--text-muted-rgb\)\s*\/\s*0\.35\)/.test(stripComments(chromeCss)),
  'chrome.css must not override #line-numbers with hardcoded 0.35 alpha',
);
assert.ok(
  !/#status-bar\s+\.status-left[\s\S]*?rgb\(var\(--ink-rgb\)\s*\/\s*0\.68\)/.test(stripComments(chromeCss)),
  'chrome.css must not override #status-bar text with 0.68 alpha',
);
assert.ok(
  !/statZoom\.style\.opacity\s*=\s*pct\s*===\s*100\s*\?\s*['"]0\.6['"]/.test(appJs),
  'app.js must not set inline opacity 0.6 on #stat-zoom at 100% zoom',
);
assert.ok(
  /#cfg-settings-search::placeholder\s*\{[^}]*color:\s*var\(--text-placeholder\)[^}]*opacity:\s*1/s.test(stripComments(modalsCss)),
  'modals.css must set #cfg-settings-search::placeholder to var(--text-placeholder) with opacity: 1',
);
assert.ok(
  /\.section-status-badge\s*\{[^}]*color:\s*var\(--text-soft\)/s.test(stripComments(modalsCss)),
  'modals.css must set .section-status-badge color to var(--text-soft)',
);
assert.ok(
  /\.section-status-badge\.is-off\s*\{[^}]*color:\s*var\(--text-soft\)/s.test(stripComments(modalsCss)),
  'modals.css must set .section-status-badge.is-off color to var(--text-soft)',
);
assert.ok(
  /\.btn-primary:hover\s*\{[^}]*background:\s*var\(--accent-hover\)[^}]*color:\s*var\(--text-on-accent-hover\)/s.test(stripComments(modalsCss)),
  'modals.css must pair .btn-primary:hover background with var(--text-on-accent-hover)',
);
assert.ok(
  /\.menu-item:hover\s+\.shortcut\s*,\s*\.menu-item:focus-visible\s+\.shortcut\s*\{[^}]*color:\s*var\(--text-active\)/s.test(stripComments(panelsCss)),
  'panels.css must set .menu-item:hover/.menu-item:focus-visible .shortcut color to var(--text-active)',
);
assert.ok(
  /\.submenu-item:hover\s+\.shortcut\s*,\s*\.submenu-item:focus-visible\s+\.shortcut\s*\{[^}]*color:\s*var\(--text-active\)/s.test(stripComments(panelsCss)),
  'panels.css must set .submenu-item:hover/.submenu-item:focus-visible .shortcut color to var(--text-active)',
);
assert.ok(
  /\.quick-pick-item:hover\s+\.quick-pick-item-desc\s*,\s*\.quick-pick-item\.active\s+\.quick-pick-item-desc\s*\{[^}]*color:\s*var\(--text-soft\)/s.test(stripComments(panelsCss)),
  'panels.css must set .quick-pick-item:hover/.quick-pick-item.active .quick-pick-item-desc color to var(--text-soft)',
);
assert.ok(
  /body\.high-contrast\s+\.quick-pick-item:hover\s+\.quick-pick-item-desc\s*,\s*body\.high-contrast\s+\.quick-pick-item\.active\s+\.quick-pick-item-desc\s*\{[^}]*color:\s*var\(--text-active\)/s.test(stripComments(panelsCss)),
  'panels.css must boost active/hovered .quick-pick-item-desc to var(--text-active) under body.high-contrast',
);
assert.ok(
  /@media\s*\(prefers-contrast:\s*more\)\s*\{[^}]*\.quick-pick-item:hover\s+\.quick-pick-item-desc\s*,\s*\.quick-pick-item\.active\s+\.quick-pick-item-desc\s*\{[^}]*color:\s*var\(--text-active\)/s.test(stripComments(panelsCss)),
  'panels.css must boost active/hovered .quick-pick-item-desc to var(--text-active) under @media (prefers-contrast: more)',
);

// 2a. Guardrail: sticky-note floating sheets stay opaque in default data-bars="light" with hairline border,
// no backdrop-filter in light mode, and preserved frosted blur in data-bars="glass".
const stickySheetBaseRule = /\.inline-prompt-bar::before\s*,\s*\.quick-pick-modal::before\s*,\s*\.tab-list-panel::before\s*,\s*\.status-ai-pop::before\s*\{([^}]*)\}/s.exec(stripComments(panelsCss));
assert.ok(stickySheetBaseRule, 'panels.css must define shared sticky-note ::before sheet rule');
assert.ok(
  /border:\s*1px\s+solid\s+var\(--panel-line\)/.test(stickySheetBaseRule[1]),
  'sticky-note ::before sheet rule must include 1px solid var(--panel-line) border separation',
);
const lightOverlayRule = /body\[data-bars="light"\]\s+\.inline-prompt-bar::before\s*,\s*body\[data-bars="light"\]\s+\.quick-pick-modal::before\s*,\s*body\[data-bars="light"\]\s+\.tab-list-panel::before\s*,\s*body\[data-bars="light"\]\s+\.status-ai-pop::before\s*\{([^}]*)\}/s.exec(stripComments(panelsCss));
assert.ok(lightOverlayRule, 'panels.css must define shared body[data-bars="light"] sticky-note ::before rule');
assert.ok(
  /var\(--sheet\)/.test(lightOverlayRule[1]) &&
    !/rgb\(\s*var\(--sheet-rgb\)\s*\//.test(lightOverlayRule[1]),
  'body[data-bars="light"] floating sheets must use opaque var(--sheet) instead of translucent rgb(var(--sheet-rgb) / ...)',
);
assert.ok(
  !/body\[data-bars="light"\][^{]*\.(?:inline-prompt-bar|quick-pick-modal|tab-list-panel|status-ai-pop)[^{]*\{[^}]*backdrop-filter/s.test(stripComments(panelsCss)),
  'body[data-bars="light"] floating sheets must not use backdrop-filter',
);
assert.ok(
  /body\[data-bars="glass"\]\s+\.inline-prompt-bar\s*,\s*body\[data-bars="glass"\]\s+\.quick-pick-modal\s*,\s*body\[data-bars="glass"\]\s+\.tab-list-panel\s*,\s*body\[data-bars="glass"\]\s+\.status-ai-pop\s*\{[^}]*backdrop-filter:\s*blur\(8px\)\s+saturate\(1\.15\)/s.test(stripComments(panelsCss)),
  'body[data-bars="glass"] floating sheets must preserve backdrop-filter: blur(8px) saturate(1.15)',
);
assert.ok(
  /body\[data-bars="glass"\]\s+\.inline-prompt-bar::before\s*,\s*body\[data-bars="glass"\]\s+\.quick-pick-modal::before\s*,\s*body\[data-bars="glass"\]\s+\.tab-list-panel::before\s*,\s*body\[data-bars="glass"\]\s+\.status-ai-pop::before\s*\{[^}]*rgb\(var\(--sheet-rgb\)\s*\/\s*0\.62\)/s.test(stripComments(panelsCss)),
  'body[data-bars="glass"] floating sheets must preserve rgb(var(--sheet-rgb) / 0.62)',
);

const cleanPanelsCss = stripComments(panelsCss);
assert.ok(
  !/--bg-panel\b/.test(indexHtml) && !/--bg-panel\b/.test(cleanPanelsCss),
  '#zoom-popover must not reference undefined --bg-panel token',
);

// 2b. Guardrail: unified --focus-ring outlines and restored split-pane focus bar (SC 2.4.7 & SC 1.4.11).
const cleanTokensCss = stripComments(tokensCss);
const cleanChromeCss = stripComments(chromeCss);
const cleanPreviewCss = stripComments(previewCss);
const cleanModalsCss = stripComments(modalsCss);
const cleanAgentCss = stripComments(agentCss);
const cleanStyleCss = stripComments(styleCss);
const cleanAllFeatureCss = [cleanStyleCss, cleanPreviewCss, cleanPanelsCss, cleanModalsCss, cleanAgentCss].join('\n');

assert.ok(
  /--pane-focus:\s*var\(--focus-ring\)/.test(cleanTokensCss),
  'tokens.css must map --pane-focus to var(--focus-ring)',
);
assert.ok(
  /:where\([^)]*\binput\b[^)]*\btextarea\b[^)]*\bselect\b[^)]*\):focus-visible\s*\{[^}]*outline:\s*2px\s+solid\s+var\(--focus-ring\)/s.test(cleanStyleCss),
  'style.css global :focus-visible rule must cover input, textarea, and select with 2px solid var(--focus-ring)',
);
assert.ok(
  !/box-shadow:[^;]*var\(--ring-focus-input\)/.test(cleanStyleCss) &&
    !/box-shadow:[^;]*var\(--ring-focus-input\)/.test(cleanModalsCss),
  'style.css and modals.css must not rely on translucent --ring-focus-input box-shadow',
);
for (const [label, selRe] of [
  ['#editor', /#editor\s*\{[^}]*outline:\s*none/s],
  ['#editor-secondary', /#editor-secondary\s*\{[^}]*outline:\s*none/s],
  ['#inline-prompt-input/#cli-filter-input', /#inline-prompt-input[^{]*\{[^}]*outline:\s*none/s],
  ['.quick-pick-input', /\.quick-pick-input[^{]*\{[^}]*outline:\s*none/s],
  ['.find-input-wrap input', /\.find-input-wrap\s+input\s*\{[^}]*outline:\s*none/s],
  ['.print-input', /\.print-input\s*\{[^}]*outline:\s*none/s],
  ['.lesson-note/.lesson-rule-input', /\.lesson-note[^{]*\{[^}]*outline:\s*none/s],
  ['#settings-modal .form-group input:focus', /#settings-modal\s+\.form-group\s+input:focus[^{]*\{[^}]*outline:\s*none/s],
  ['.overflow-menu-item:focus-visible', /\.overflow-menu-item:focus(?:-visible)?[^{]*\{[^}]*outline:\s*none/s],
]) {
  assert.ok(!selRe.test(cleanAllFeatureCss), `feature CSS must not suppress focus outline with outline: none on ${label}`);
}

function assertNoAccentFocusTokens(name, cleanCss) {
  for (const m of cleanCss.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
    const sel = m[1].trim().replace(/\s+/g, ' ');
    if (!/(?::focus(?:-visible|-within)?|\.settings-focus-highlight)\b/i.test(sel)) continue;
    for (const rawDecl of m[2].split(';')) {
      const idx = rawDecl.indexOf(':');
      if (idx === -1) continue;
      const prop = rawDecl.slice(0, idx).trim().toLowerCase();
      const val = rawDecl.slice(idx + 1).trim();
      if (prop === 'outline' || prop === 'outline-color' || prop === 'border-color') {
        assert.ok(
          !/--accent-(?:color|hover)\b/i.test(val),
          `${name} focus rule "${sel}" must not reference --accent-color or --accent-hover in "${prop}: ${val}" (use var(--focus-ring))`,
        );
      }
    }
  }
}

for (const [name, clean] of [
  ['chrome.css', cleanChromeCss],
  ['preview.css', cleanPreviewCss],
  ['modals.css', cleanModalsCss],
  ['panels.css', cleanPanelsCss],
  ['agent.css', cleanAgentCss],
  ['style.css', cleanStyleCss],
  ['image_draw.js', stripComments(imageDrawCss)],
]) {
  assertNoAccentFocusTokens(name, clean);
}

// Negative self-test: verify the focus-ring guardrail rejects --accent-color and --accent-hover on focus selectors.
for (const badCss of [
  '.example:focus-visible { outline: 2px solid var(--accent-color); }',
  '.example:focus-within { outline: 2px solid var(--accent-hover); }',
  '.example:focus-visible { border-color: var(--accent-color); }',
  '.settings-focus-highlight { outline: 2px solid var(--accent-color); }',
]) {
  assert.throws(
    () => assertNoAccentFocusTokens('negative-test.css', badCss),
    /must not reference --accent-color or --accent-hover/,
    `assertNoAccentFocusTokens must reject: ${badCss}`,
  );
}

for (const [label, re] of [
  ['.floating-toast-action:focus-visible', /\.floating-toast-action:focus-visible\s*,\s*\.floating-toast-close:focus-visible\s*\{[^}]*outline:\s*2px\s+solid\s+var\(--focus-ring\)/s],
  ['.settings-focus-highlight', /\.settings-focus-highlight\s*\{[^}]*outline:\s*2px\s+solid\s+var\(--focus-ring\)/s],
  ['.overflow-menu-item:focus-visible', /\.overflow-menu-item:focus\s*,\s*\.overflow-menu-item:focus-visible\s*\{[^}]*border-color:\s*transparent[^}]*outline:\s*2px\s+solid\s+var\(--focus-ring\)/s],
  ['.menu-item:focus-visible', /\.menu-item:focus-visible\s*\{[^}]*outline:\s*2px\s+solid\s+var\(--focus-ring\)/s],
  ['.submenu-item:focus-visible', /\.submenu-item:focus-visible\s*\{[^}]*outline:\s*2px\s+solid\s+var\(--focus-ring\)/s],
  ['details.settings-section > summary:focus-visible', /details\.settings-section\s*>\s*summary:focus-visible\s*\{[^}]*outline:\s*2px\s+solid\s+var\(--focus-ring\)/s],
  ['.hint-toggle:focus-visible', /\.hint-toggle:focus-visible\s*\{[^}]*outline:\s*2px\s+solid\s+var\(--focus-ring\)/s],
  ['.accent-swatch:focus-visible', /\.accent-swatch:focus-visible\s*\{[^}]*outline:\s*2px\s+solid\s+var\(--focus-ring\)/s],
  ['button.inline-prompt-badge:focus-visible', /button\.inline-prompt-badge:focus-visible\s*\{[^}]*outline:\s*2px\s+solid\s+var\(--focus-ring\)/s],
]) {
  assert.ok(re.test(cleanAllFeatureCss), `feature CSS must style ${label} with 2px solid var(--focus-ring)`);
}
assert.ok(
  !/#cfg-settings-search:focus\s*\{[^}]*outline:\s*none/s.test(cleanModalsCss),
  'modals.css must not suppress focus outline with outline: none on #cfg-settings-search:focus',
);
assert.ok(
  /@media\s*\(forced-colors:\s*active\)[\s\S]*outline-color:\s*Highlight/.test(cleanChromeCss),
  'chrome.css must preserve forced-colors Highlight focus outlines',
);

// 2b-ii. Guardrail: all three toggle switch selectors share box-sizing: border-box and 1px solid var(--switch-track-border),
// and clear the border to transparent when checked.
const switchBorderRuleMatch = cleanStyleCss.match(
  /\.status-ai-track,\s*#settings-modal\s+input\[type="checkbox"\]::before,\s*\.print-switch-row\s*>\s*input\[type="checkbox"\]\s*\{([^}]*)\}/s,
);
assert.ok(
  switchBorderRuleMatch,
  'style.css must consolidate .status-ai-track, #settings-modal input[type="checkbox"]::before, and .print-switch-row > input[type="checkbox"]',
);
assert.ok(
  /box-sizing:\s*border-box/.test(switchBorderRuleMatch[1]) &&
    /border:\s*1px\s+solid\s+var\(--switch-track-border\)/.test(switchBorderRuleMatch[1]),
  'consolidated switch track rule must set box-sizing: border-box and border: 1px solid var(--switch-track-border)',
);
const switchCheckedRuleMatch = cleanStyleCss.match(
  /\.status-ai-row\[aria-checked="true"\]\s+\.status-ai-track,\s*#settings-modal\s+input\[type="checkbox"\]:checked::before,\s*\.print-switch-row\s*>\s*input\[type="checkbox"\]:checked\s*\{([^}]*)\}/s,
);
assert.ok(
  switchCheckedRuleMatch && /border-color:\s*transparent/.test(switchCheckedRuleMatch[1]),
  'consolidated checked switch track rule must set border-color: transparent',
);

// 2d. Guardrail: status-bar cascade isolation and semantic alert/danger tokens.
for (const m of cleanChromeCss.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
  const selBlock = m[1];
  const declBlock = m[2];
  if (!/(^|;)\s*color\s*:/i.test(declBlock)) continue;
  for (const sel of selBlock.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (!/#status-bar\s+\.clickable-badge\b/.test(sel)) continue;
    const isIsolated =
      /:where\([^)]*#status-bar\s+\.clickable-badge/.test(sel) ||
      (sel.includes(':not(.status-ai-unset)') &&
        sel.includes(':not(.status-ai-error)') &&
        sel.includes(':not(.status-autosave-failed)') &&
        sel.includes(':not([data-pii="off"])'));
    assert.ok(
      isIsolated,
      `chrome.css status-bar color rule "${sel}" must isolate alert states (.status-ai-unset, .status-ai-error, .status-autosave-failed, [data-pii="off"])`,
    );
  }
}

// 2d-i. Guardrail: status-bar ::before border rules in default, body.high-contrast, and prefers-contrast: more
// isolate [data-pii="off"], and forced-colors preserves border-style: dashed for [data-pii="off"]:not(.status-ai-error).
assert.ok(
  /#status-bar\s+:where\([^;{]*\.clickable-badge[^;{]*:not\(\[data-pii="off"\]\)[^;{]*\)::before\s*\{[^}]*border-color:\s*transparent/s.test(
    cleanChromeCss,
  ),
  'chrome.css default #status-bar .clickable-badge::before transparent border rule must isolate :not([data-pii="off"])',
);
assert.ok(
  /body\.high-contrast\s+#status-bar\s+\.clickable-badge:not\(\[data-pii="off"\]\)::before\b[^{]*\{[^}]*border\s*:/s.test(
    cleanChromeCss,
  ) &&
    !/body\.high-contrast\s+#status-bar\s+\.clickable-badge::before\b/.test(cleanChromeCss),
  'chrome.css body.high-contrast #status-bar .clickable-badge::before border rule must isolate :not([data-pii="off"])',
);
const prefersContrastBlocks = [
  ...cleanChromeCss.matchAll(/@media\s*\(prefers-contrast:\s*more\)\s*\{([\s\S]*?)\n\}/g),
].map((m) => m[1]);
const prefersContrastCombined = prefersContrastBlocks.join('\n');
assert.ok(
  /#status-bar\s+\.clickable-badge:not\(\[data-pii="off"\]\)::before\b[^{]*\{[^}]*border\s*:/s.test(
    prefersContrastCombined,
  ) && !/#status-bar\s+\.clickable-badge::before\b/.test(prefersContrastCombined),
  'chrome.css @media (prefers-contrast: more) #status-bar .clickable-badge::before border rule must isolate :not([data-pii="off"])',
);
const forcedColorsBlocks = [
  ...cleanChromeCss.matchAll(/@media\s*\(forced-colors:\s*active\)\s*\{([\s\S]*?)\n\}/g),
].map((m) => m[1]);
const forcedColorsCombined = forcedColorsBlocks.join('\n');
assert.ok(
  /#status-bar\s+\.clickable-badge\[data-pii="off"\]:not\(\.status-ai-error\)::before\s*\{[^}]*border-style:\s*dashed/s.test(
    forcedColorsCombined,
  ),
  'chrome.css @media (forced-colors: active) must preserve border-style: dashed for [data-pii="off"]:not(.status-ai-error)::before',
);

// 2d-ii. Guardrail: opacity-free status bar muted states.
assert.ok(
  /#stat-zoom\.is-default-zoom\s*\{[^}]*color:\s*var\(--text-on-statusbar-muted\)[^}]*opacity:\s*1\b/s.test(cleanStyleCss) &&
    !/#stat-zoom\.is-default-zoom\s*\{[^}]*opacity:\s*0\.\d+/s.test(cleanStyleCss),
  'style.css #stat-zoom.is-default-zoom must use var(--text-on-statusbar-muted) at opacity: 1 without opacity < 1',
);
assert.ok(
  /#status-bar\s+:where\([^;{]*\.clickable-badge[^;{]*\)::before\s*\{[^}]*border-color:\s*transparent/s.test(cleanChromeCss) &&
    !/#status-bar\s+[^{]*\.clickable-badge[^{]*::before\s*\{[^}]*border-color:\s*var\(--hair\)/s.test(cleanChromeCss),
  'chrome.css #status-bar .clickable-badge::before must default to transparent border when High Contrast is off',
);

const autosaveFailedRules = [...cleanStyleCss.matchAll(/#stat-autosave\.status-autosave-failed[^{]*\{([^}]*)\}/g)];
assert.ok(autosaveFailedRules.length >= 3, 'style.css must define #stat-autosave.status-autosave-failed base, ::before, and :hover::before rules');
const autosaveFailedCombined = autosaveFailedRules.map((m) => m[1]).join('\n');
assert.ok(!/#[0-9a-f]{3,8}\b/i.test(autosaveFailedCombined), 'style.css #stat-autosave.status-autosave-failed must not use hardcoded hex colors');
for (const tok of ['--text-on-danger', '--bg-danger-solid', '--bg-danger-solid-hover']) {
  assert.ok(
    autosaveFailedCombined.includes(`var(${tok})`),
    `style.css #stat-autosave.status-autosave-failed must reference var(${tok})`,
  );
}

const btnDangerRule = /\.btn-danger\s*\{([^}]*)\}/s.exec(cleanModalsCss);
const btnDangerHoverRule = /\.btn-danger:hover\s*\{([^}]*)\}/s.exec(cleanModalsCss);
assert.ok(btnDangerRule && btnDangerHoverRule, 'modals.css must define .btn-danger and .btn-danger:hover rules');
const btnDangerCombined = `${btnDangerRule[1]}\n${btnDangerHoverRule[1]}`;
assert.ok(!/#[0-9a-f]{3,8}\b/i.test(btnDangerCombined), 'modals.css .btn-danger must not use hardcoded hex colors');
assert.ok(!/filter\s*:\s*brightness\(/i.test(btnDangerHoverRule[1]), 'modals.css .btn-danger:hover must not use filter: brightness()');
assert.ok(btnDangerRule[1].includes('var(--bg-danger-solid)'), 'modals.css .btn-danger must use var(--bg-danger-solid)');
assert.ok(btnDangerRule[1].includes('var(--text-on-danger)'), 'modals.css .btn-danger must use var(--text-on-danger)');
assert.ok(btnDangerHoverRule[1].includes('var(--bg-danger-solid-hover)'), 'modals.css .btn-danger:hover must use var(--bg-danger-solid-hover)');

// 2c. Guardrail: #zoom-popover uses design tokens in modals.css, zero undefined color vars,
// zero hardcoded rgba(79, 140, 255...), zero undefined .btn class, and standardized modal conventions.
const zoomPopoverHtml = readFileSync(path.join(partialsDir, 'zoom-popover.html'), 'utf8');
assert.ok(
  /<div\b[^>]*id="zoom-popover"[^>]*>/.test(zoomPopoverHtml) &&
    !/<div\b[^>]*id="zoom-popover"[^>]*style=/.test(zoomPopoverHtml),
  'frontend/partials/zoom-popover.html #zoom-popover must not carry inline styles',
);
const zoomPopRule = /#zoom-popover\s*\{([^}]*)\}/s.exec(cleanModalsCss);
assert.ok(zoomPopRule, 'modals.css must define #zoom-popover rule');
for (const tok of ['--sheet', '--text-main', '--border-color', '--shadow-popover', '--z-popover', '--radius-lg']) {
  assert.ok(
    zoomPopRule[1].includes(`var(${tok})`),
    `modals.css #zoom-popover must reference var(${tok})`,
  );
}

const encodingPopRule = /\.encoding-popover\s*\{([^}]*)\}/s.exec(cleanPanelsCss);
assert.ok(encodingPopRule, 'panels.css must define .encoding-popover rule');
assert.ok(
  /box-shadow:\s*var\(--shadow-popover\)/.test(encodingPopRule[1]),
  'panels.css .encoding-popover must use box-shadow: var(--shadow-popover)',
);
assert.ok(
  !/box-shadow:[^;]*rgba\(/i.test(encodingPopRule[1]),
  'panels.css .encoding-popover must not hardcode an rgba() box-shadow literal',
);

const definedTokens = new Set([...cleanTokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
const COLOR_PROPS = new Set([
  'color',
  'background',
  'background-color',
  'border',
  'border-color',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'outline',
  'outline-color',
  'fill',
  'stroke',
  'box-shadow',
  'caret-color',
  'accent-color',
  'text-decoration-color',
]);

function checkColorVarsInDecls(label, declBlock, localDefined = new Set()) {
  for (const rawDecl of declBlock.split(';')) {
    const idx = rawDecl.indexOf(':');
    if (idx === -1) continue;
    const prop = rawDecl.slice(0, idx).trim().toLowerCase();
    if (!COLOR_PROPS.has(prop)) continue;
    const val = rawDecl.slice(idx + 1);
    for (const m of val.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)) {
      const varName = m[1];
      assert.ok(
        definedTokens.has(varName) || localDefined.has(varName),
        `${label} references undefined color token ${varName} in "${prop}: ${val.trim()}"`,
      );
    }
  }
}

for (const [name, content] of [
  ['tokens.css', tokensCss],
  ['chrome.css', chromeCss],
  ['preview.css', previewCss],
  ['modals.css', modalsCss],
  ['panels.css', panelsCss],
  ['agent.css', agentCss],
  ['style.css', styleCss],
  ['image_draw.js', imageDrawCss],
]) {
  const clean = stripComments(content);
  assert.ok(!/rgba\(\s*79\s*,\s*140\s*,\s*255/i.test(clean), `${name} must not hardcode rgba(79, 140, 255, ...)`);
  const localDefined = new Set([...clean.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
  for (const m of clean.matchAll(/\{([^{}]+)\}/g)) {
    checkColorVarsInDecls(name, m[1], localDefined);
  }
}

// 2e. Guardrail: image_draw.js semantic tokens, --target-min hit targets, :focus-visible outlines,
// theme-aware .img-draw-text-editor, and accent-themed SVG selection chrome.
const cleanImageDrawCss = stripComments(imageDrawCss);
for (const [selLabel, selRe] of [
  ['.img-draw-swatch', /\.img-draw-swatch\s*\{([^}]*)\}/],
  ['.img-draw-color-input', /\.img-draw-color-input\s*\{([^}]*)\}/],
  ['.img-draw-wbtn', /\.img-draw-wbtn\s*\{([^}]*)\}/],
]) {
  const m = selRe.exec(cleanImageDrawCss);
  assert.ok(m, `image_draw.js must define ${selLabel} rule`);
  assert.ok(
    /width:\s*var\(--target-min\b/.test(m[1]) && /height:\s*var\(--target-min\b/.test(m[1]),
    `image_draw.js ${selLabel} must enforce var(--target-min) width and height`,
  );
}
const imgDrawSwatchRule = /\.img-draw-swatch\s*\{([^}]*)\}/.exec(cleanImageDrawCss);
assert.ok(
  imgDrawSwatchRule && /border:[^;]*var\(--border-button\)/.test(imgDrawSwatchRule[1]),
  'image_draw.js .img-draw-swatch must use var(--border-button) border',
);
const imgDrawTextEditorRule = /\.img-draw-text-editor\s*\{([^}]*)\}/.exec(cleanImageDrawCss);
assert.ok(imgDrawTextEditorRule, 'image_draw.js must define .img-draw-text-editor rule');
assert.ok(
  /background:\s*rgb\(var\(--sheet-rgb\)\s*\/\s*0\.92\)/.test(imgDrawTextEditorRule[1]) &&
    /color:\s*var\(--text-main\)/.test(imgDrawTextEditorRule[1]) &&
    /border:[^;]*var\(--accent-color\)/.test(imgDrawTextEditorRule[1]),
  'image_draw.js .img-draw-text-editor must use rgb(var(--sheet-rgb) / 0.92), var(--text-main), and var(--accent-color)',
);
for (const focusSel of ['.img-draw-btn:focus-visible', '.img-draw-swatch:focus-visible', '.img-draw-wbtn:focus-visible', '.img-draw-color-input:focus-visible']) {
  const escaped = focusSel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.ok(
    new RegExp(`${escaped}[^{]*\\{[^}]*outline:\\s*2px\\s+solid\\s+var\\(--focus-ring\\)`).test(cleanImageDrawCss),
    `image_draw.js must define ${focusSel} with 2px solid var(--focus-ring)`,
  );
}
const renderSvgSelMatch = /if\s*\(state\.editing\s*&&\s*state\.selectedId\)\s*\{([\s\S]*?)\n\s{8}\}/.exec(imageDrawJs);
assert.ok(renderSvgSelMatch, 'image_draw.js renderSvg() must contain selection chrome block');
assert.ok(
  !/#3b82f6/i.test(renderSvgSelMatch[1]) &&
    /stroke:\s*'var\(--accent-color\)'/.test(renderSvgSelMatch[1]) &&
    /fill:\s*'var\(--sheet\)'/.test(renderSvgSelMatch[1]),
  'image_draw.js renderSvg() selection chrome must use var(--accent-color) stroke and var(--sheet) handle fill',
);

// 2f. Guardrail: no raw hex color literals and no foreground color: var(--accent-color) outside tokens.css.
for (const [name, clean] of [
  ['chrome.css', cleanChromeCss],
  ['preview.css', cleanPreviewCss],
  ['modals.css', cleanModalsCss],
  ['panels.css', cleanPanelsCss],
  ['agent.css', cleanAgentCss],
  ['style.css', cleanStyleCss],
]) {
  for (const m of clean.matchAll(/\{([^{}]+)\}/g)) {
    for (const rawDecl of m[1].split(';')) {
      const idx = rawDecl.indexOf(':');
      if (idx === -1) continue;
      const prop = rawDecl.slice(0, idx).trim().toLowerCase();
      const val = rawDecl.slice(idx + 1).trim();
      assert.ok(
        !/#[0-9a-f]{3,8}\b/i.test(val),
        `${name} must not hardcode raw hex color literal in "${prop}: ${val}" (define in tokens.css)`,
      );
      if (prop === 'color') {
        assert.ok(
          !/^var\(\s*--accent-color\b/i.test(val),
          `${name} must not use foreground "color: var(--accent-color)" in "${prop}: ${val}" (use --accent-label or --text-active)`,
        );
      }
    }
  }
}

// 2g. Guardrail: remapped foreground badges, hover/active icons, links, and Mermaid gray tokens.
for (const [label, css, re] of [
  ['.pty-loop-badge', cleanAgentCss, /\.pty-loop-badge\s*\{[^}]*color:\s*var\(--accent-label\)/s],
  ['.diagram-status-badge.is-installed', cleanPreviewCss, /\.diagram-status-badge\.is-installed\s*\{[^}]*color:\s*var\(--accent-label\)/s],
  ['.btn-task-action:hover', cleanPanelsCss, /\.btn-task-action:hover\s*\{[^}]*color:\s*var\(--accent-label\)/s],
  ['#btn-pty-loop-stop.stop-pending', cleanAgentCss, /#btn-pty-loop-stop\.stop-pending\s*\{[^}]*color:\s*var\(--text-active\)/s],
  ['.tab-loop-badge', cleanAgentCss, /\.tab-loop-badge\s*\{[^}]*color:\s*var\(--text-active\)/s],
  ['.immersive-exit:hover', cleanPanelsCss, /\.immersive-exit:hover\s*\{[^}]*color:\s*var\(--accent-label\)/s],
  ['.voice-recovery-icon', cleanPanelsCss, /\.voice-recovery-icon\s*\{[^}]*color:\s*var\(--accent-label\)/s],
  ['.drop-zone.is-hot .drop-zone-icon', cleanModalsCss, /\.drop-zone\.is-hot\s+\.drop-zone-icon\s*\{[^}]*color:\s*var\(--accent-label\)/s],
  ['.ai-override-badge', cleanModalsCss, /\.ai-override-badge\s*\{[^}]*color:\s*var\(--text-soft\)/s],
  ['.ai-cloud-chip', cleanModalsCss, /\.ai-cloud-chip\s*\{[^}]*color:\s*var\(--text-soft\)/s],
  ['body.high-contrast .ai-cloud-chip', cleanModalsCss, /body\.high-contrast\s+\.ai-cloud-chip\s*\{[^}]*color:\s*var\(--text-main\)/s],
  ['@media (prefers-contrast: more) .ai-cloud-chip', cleanModalsCss, /@media\s*\(prefers-contrast:\s*more\)\s*\{[^}]*\.ai-cloud-chip\s*\{[^}]*color:\s*var\(--text-main\)/s],
  ['.ai-activity-status.is-ok', cleanModalsCss, /\.ai-activity-status\.is-ok\s*\{[^}]*color:\s*var\(--text-ok\)/s],
  ['.ai-activity-status.is-error', cleanModalsCss, /\.ai-activity-status\.is-error\s*\{[^}]*color:\s*var\(--text-danger-badge\)/s],
  ['.markdown-body a & #settings-modal a', cleanStyleCss, /\.markdown-body\s+a\s*,\s*#settings-modal\s+a\s*\{[^}]*color:\s*var\(--accent-label\)/s],
  ['body.look-paper .markdown-body a', cleanPreviewCss, /body\.look-paper\s+\.markdown-body\s+a\s*\{[^}]*color:\s*var\(--accent-hover\)/s],
]) {
  assert.ok(re.test(css), `CSS guardrail failed for ${label}`);
}

// 2h. Guardrail: openAiActivityLogModal() uses semantic status classes (no inline color) and announces Clear via A11y.announce.
const activityModalMatch = /function\s+openAiActivityLogModal\s*\(\)\s*\{([\s\S]*?)\n\s{2}\}/.exec(deferredLlmBarsJs);
assert.ok(activityModalMatch, 'frontend/js/deferred_llm_bars.js must define openAiActivityLogModal()');
const activityModalBody = activityModalMatch[1];
assert.ok(
  !/right\.style\.color\b/.test(activityModalBody) && !/#ef4444/i.test(activityModalBody),
  'openAiActivityLogModal() must not assign inline right.style.color or hardcoded #ef4444',
);
assert.ok(
  /ai-activity-status/.test(activityModalBody) &&
    /is-ok/.test(activityModalBody) &&
    /is-error/.test(activityModalBody),
  'openAiActivityLogModal() must apply .ai-activity-status with .is-ok / .is-error classes',
);
assert.ok(
  /clearBtn\.addEventListener\(\s*['"]click['"][\s\S]*?A11y\.announce\([\s\S]*?aiHistoryEmpty[\s\S]*?['"]polite['"]/.test(activityModalBody),
  'openAiActivityLogModal() Clear handler must call A11y.announce with aiHistoryEmpty in polite mode',
);
for (const tok of [
  '--bg-mermaid-gray',
  '--bg-mermaid-gray-header',
  '--border-mermaid-gray',
  '--text-mermaid-gray',
  '--text-mermaid-gray-header',
]) {
  assert.ok(definedTokens.has(tok), `tokens.css must define ${tok}`);
  assert.ok(cleanAllFeatureCss.includes(`var(${tok})`), `feature CSS must reference var(${tok})`);
}

for (const { name, content } of [{ name: 'index.html', content: indexHtml }, ...partialFiles]) {
  const withoutComments = content.replace(/<!--[\s\S]*?-->/g, '');
  assert.ok(!/rgba\(\s*79\s*,\s*140\s*,\s*255/i.test(withoutComments), `${name} must not hardcode rgba(79, 140, 255, ...)`);
  for (const m of withoutComments.matchAll(/\bstyle="([^"]*)"/gi)) {
    checkColorVarsInDecls(name, m[1]);
  }
  for (const m of withoutComments.matchAll(/\bclass="([^"]*)"/gi)) {
    const tokens = m[1].trim().split(/\s+/).filter(Boolean);
    assert.ok(
      !tokens.includes('btn'),
      `${name} must not use undefined standalone ".btn" class (found class="${m[1]}")`,
    );
  }
}

for (const { name, content } of partialFiles) {
  // Check modal-footer button order: every .btn-secondary must appear before every .btn-primary.
  const footerStartRe = /<div\b[^>]*class="[^"]*\bmodal-footer\b[^"]*"[^>]*>/gi;
  let fm;
  while ((fm = footerStartRe.exec(content)) !== null) {
    let depth = 1;
    let pos = fm.index + fm[0].length;
    const divRe = /<\/?div\b[^>]*>/gi;
    divRe.lastIndex = pos;
    let dm;
    let endPos = content.length;
    while ((dm = divRe.exec(content)) !== null) {
      if (dm[0].startsWith('</')) depth--;
      else depth++;
      if (depth === 0) {
        endPos = dm.index;
        break;
      }
    }
    const footerHtml = content.slice(pos, endPos);
    let seenPrimary = false;
    for (const bm of footerHtml.matchAll(/<button\b[^>]*class="([^"]*)"[^>]*>/gi)) {
      const cls = bm[1].trim().split(/\s+/);
      if (cls.includes('btn-primary')) seenPrimary = true;
      if (cls.includes('btn-secondary')) {
        assert.ok(
          !seenPrimary,
          `${name} .modal-footer must place .btn-secondary before .btn-primary`,
        );
      }
    }
  }

  // Check modal close button standardization across dialogs that have a .modal-header.
  const headerMatch = /<div\b[^>]*class="[^"]*\bmodal-header\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(content);
  if (headerMatch) {
    const closeBtn = /<button\b[^>]*>[^<]*<\/button>/i.exec(headerMatch[1]);
    const hasFooterClose = /<button\b[^>]*\bdata-i18n="(?:dialogClose|btnCancel)"[^>]*>[^<]*<\/button>/i.test(content);
    assert.ok(
      closeBtn || hasFooterClose,
      `${name} must include either a .modal-header close button, a footer dialogClose button, or a footer btnCancel button`,
    );
    if (closeBtn) {
      assert.ok(/\btype="button"/.test(closeBtn[0]), `${name} header close button must have type="button"`);
      assert.ok(/\bclass="[^"]*\bbtn-icon\b[^"]*"/.test(closeBtn[0]), `${name} header close button must use class="btn-icon"`);
      assert.ok(/\bdata-i18n-title="dialogClose"/.test(closeBtn[0]), `${name} header close button must set data-i18n-title="dialogClose"`);
    }
  }
}

// 3. Audit all 10 built-in theme/look combinations.
const failures = [];
const check = (label, ratio, min) => {
  if (ratio < min) failures.push(`${label}: ${ratio.toFixed(2)}:1 < ${min}:1`);
};

for (const look of LOOKS) {
  for (const accent of ACCENTS) {
    const t = resolveTokensFor(look, accent);
    const id = `${look}/${accent}`;

    // Req 1: Line numbers >= 4.5:1 against --bg-editor
    const linenumColor = `rgb(${t['--text-muted-rgb']} / ${t['--linenum-a']})`;
    check(`${id} line-numbers on --bg-editor`, contrastOver(linenumColor, t['--bg-editor']), 4.5);

    // Req 2: Status bar text and muted text in both data-bars="solid" (--bar-a: 1)
    // and data-bars="light" (--bar-a: 0.86 composited over --bg-main).
    assert.notStrictEqual(
      t['--text-on-statusbar'],
      t['--text-on-statusbar-muted'],
      `${id} must preserve a two-tier hierarchy between --text-on-statusbar and --text-on-statusbar-muted`,
    );
    const mainBgRgb = parseColor(t['--bg-main']).rgb;
    const barRgb = parseColor(t['--bg-statusbar']).rgb;
    const barBottomRgb = t['--bar-bottom-rgb'].trim().split(/\s+/).map(Number);
    const lightBarRgb = composite(mainBgRgb, { rgb: barBottomRgb, a: 0.86 });
    const statusTextRgb = parseColor(t['--text-on-statusbar']).rgb;
    const statusMutedRgb = parseColor(t['--text-on-statusbar-muted']).rgb;
    const shade25 = parseColor(t['--shade-25']);
    const shade45 = parseColor(t['--shade-45']);
    for (const [barMode, effBarRgb] of [
      ['solid', barRgb],
      ['light', lightBarRgb],
    ]) {
      const effPillRgb = composite(effBarRgb, shade25);
      const effHover45Rgb = composite(effBarRgb, shade45);
      check(`${id} status-bar (${barMode}) --text-on-statusbar on bar`, Appearance.contrast(statusTextRgb, effBarRgb), 4.5);
      check(`${id} status-bar (${barMode}) --text-on-statusbar on pill`, Appearance.contrast(statusTextRgb, effPillRgb), 4.5);
      check(`${id} status-bar (${barMode}) --text-on-statusbar on hover pill`, Appearance.contrast(statusTextRgb, effHover45Rgb), 4.5);
      check(`${id} status-bar (${barMode}) --text-on-statusbar-muted on bar`, Appearance.contrast(statusMutedRgb, effBarRgb), 4.5);
      check(`${id} status-bar (${barMode}) --text-on-statusbar-muted on pill`, Appearance.contrast(statusMutedRgb, effPillRgb), 4.5);
    }
    const pillBgRgb = composite(barRgb, shade25);
    const pillHoverBgRgb = composite(barRgb, shade45);

    // Req 2b: Status bar alert badges (--status-warn, --status-error) >= 4.5:1 on pill & hover pill
    check(`${id} status-bar --status-warn on pill`, Appearance.contrast(parseColor(t['--status-warn']).rgb, pillBgRgb), 4.5);
    check(`${id} status-bar --status-warn on hover pill`, Appearance.contrast(parseColor(t['--status-warn']).rgb, pillHoverBgRgb), 4.5);
    check(`${id} status-bar --status-error on pill`, Appearance.contrast(parseColor(t['--status-error']).rgb, pillBgRgb), 4.5);
    check(`${id} status-bar --status-error on hover pill`, Appearance.contrast(parseColor(t['--status-error']).rgb, pillHoverBgRgb), 4.5);

    // Req 2c: Destructive danger surfaces (#stat-autosave.status-autosave-failed, .btn-danger) >= 5.4:1 default, >= 4.5:1 hover
    check(`${id} --text-on-danger on --bg-danger-solid`, contrastOver(t['--text-on-danger'], t['--bg-danger-solid']), 5.4);
    check(`${id} --text-on-danger on --bg-danger-solid-hover`, contrastOver(t['--text-on-danger'], t['--bg-danger-solid-hover']), 4.5);

    // Req 3: Placeholder text >= 4.5:1 on --bg-input and --bg-editor
    check(`${id} --text-placeholder on --bg-input`, contrastOver(t['--text-placeholder'], t['--bg-input']), 4.5);
    check(`${id} --text-placeholder on --bg-editor`, contrastOver(t['--text-placeholder'], t['--bg-editor']), 4.5);

    // Req 4: Hovered primary button >= 4.5:1
    check(`${id} .btn-primary:hover (--text-on-accent-hover on --accent-hover)`, contrastOver(t['--text-on-accent-hover'], t['--accent-hover']), 4.5);

    // Req 5: Non-text border contrast >= 3:1 against --bg-modal, --bg-main, --bg-input
    for (const borderTok of ['--border-color', '--border-input', '--border-button', '--border-btn-action']) {
      for (const surfaceTok of ['--bg-modal', '--bg-main', '--bg-input']) {
        check(`${id} ${borderTok} on ${surfaceTok}`, contrastOver(t[borderTok], t[surfaceTok]), 3.0);
      }
    }
    for (const surfaceTok of ['--bg-modal', '--bg-main']) {
      check(`${id} --switch-track-border on ${surfaceTok}`, contrastOver(t['--switch-track-border'], t[surfaceTok]), 3.0);
    }
    check(`${id} --switch-thumb on --switch-track`, contrastOver(t['--switch-thumb'], t['--switch-track']), 3.0);

    // Req 6: Focus ring and active split-pane bar >= 3:1 against editor, modal, input, field, and context menu surfaces
    assert.strictEqual(t['--pane-focus'], t['--focus-ring'], `${id} --pane-focus must equal --focus-ring`);
    for (const surfaceTok of ['--bg-editor', '--bg-modal', '--bg-input', '--bg-field', '--bg-context', '--bg-context-hover']) {
      check(`${id} --focus-ring on ${surfaceTok}`, contrastOver(t['--focus-ring'], t[surfaceTok]), 3.0);
    }

    // Req 7: #zoom-popover text, button pills, and High Contrast borders >= threshold on --sheet
    check(`${id} #zoom-popover --text-main on --sheet`, contrastOver(t['--text-main'], t['--sheet']), 4.5);
    const sheetRgb = parseColor(t['--sheet']).rgb;
    const zoomPillBgRgb = composite(sheetRgb, parseColor(t['--shade-25']));
    check(`${id} #zoom-popover pill text on --sheet`, Appearance.contrast(parseColor(t['--text-main']).rgb, zoomPillBgRgb), 4.5);
    const hc = resolveTokensFor(look, accent, { highContrast: true });
    check(`${id}/hc #zoom-popover (--text-main on --sheet)`, contrastOver(hc['--text-main'], hc['--sheet']), 4.5);
    check(`${id}/hc #zoom-popover (--border-color on --sheet)`, contrastOver(hc['--border-color'], hc['--sheet']), 3.0);
    check(`${id}/hc --switch-thumb on --switch-track`, contrastOver(hc['--switch-thumb'], hc['--switch-track']), 3.0);
    {
      const defTextRatio = contrastOver(t['--text-on-statusbar'], t['--bg-statusbar']);
      const hcTextRatio = contrastOver(hc['--text-on-statusbar'], hc['--bg-statusbar']);
      const defMutedRatio = contrastOver(t['--text-on-statusbar-muted'], t['--bg-statusbar']);
      const hcMutedRatio = contrastOver(hc['--text-on-statusbar-muted'], hc['--bg-statusbar']);
      check(`${id}/hc --text-on-statusbar on --bg-statusbar`, hcTextRatio, 4.5);
      check(`${id}/hc --text-on-statusbar-muted on --bg-statusbar`, hcMutedRatio, 4.5);
      assert.ok(
        hcTextRatio >= defTextRatio,
        `${id}/hc --text-on-statusbar (${hcTextRatio.toFixed(2)}:1) must maintain or exceed default AA (${defTextRatio.toFixed(2)}:1)`,
      );
      assert.ok(
        hcMutedRatio > defMutedRatio,
        `${id}/hc --text-on-statusbar-muted (${hcMutedRatio.toFixed(2)}:1) must strictly exceed default AA (${defMutedRatio.toFixed(2)}:1)`,
      );
    }
    for (const tok of ['--border-btn-action', '--switch-track-border']) {
      const defRatio = contrastOver(t[tok], t['--bg-modal']);
      const hcRatio = contrastOver(hc[tok], hc['--bg-modal']);
      assert.ok(
        hcRatio > defRatio,
        `${id}/hc ${tok} (${hcRatio.toFixed(2)}:1) must strictly exceed default AA (${defRatio.toFixed(2)}:1)`,
      );
    }

    // Req 8: .section-status-badge (--veil-08) and .section-status-badge.is-off (--veil-06)
    // over details.settings-section surfaces (--veil-03 closed, --veil-04 open, --veil-05 hover) on --bg-modal >= 4.5:1
    const modalBgRgb = parseColor(t['--bg-modal']).rgb;
    const badgeTextRgb = parseColor(t['--text-soft']).rgb;
    for (const [secState, secVeil] of [
      ['closed', '--veil-03'],
      ['open', '--veil-04'],
      ['hover', '--veil-05'],
    ]) {
      const secBgRgb = composite(modalBgRgb, parseColor(t[secVeil]));
      for (const [badgeName, badgeVeil] of [
        ['.section-status-badge', '--veil-08'],
        ['.section-status-badge.is-off', '--veil-06'],
      ]) {
        const badgeBgRgb = composite(secBgRgb, parseColor(t[badgeVeil]));
        check(
          `${id} ${badgeName} (${secState} ${secVeil} + ${badgeVeil} on --bg-modal)`,
          Appearance.contrast(badgeTextRgb, badgeBgRgb),
          4.5,
        );
      }
    }

    // Req 9: Focused/hovered context menu shortcuts (--text-active on --bg-context-hover) >= 4.5:1
    check(`${id} context-menu hover/focus shortcut (--text-active on --bg-context-hover)`, contrastOver(t['--text-active'], t['--bg-context-hover']), 4.5);
    check(`${id}/hc context-menu hover/focus shortcut (--text-active on --bg-context-hover)`, contrastOver(hc['--text-active'], hc['--bg-context-hover']), 4.5);

    // Req 10: Active/hovered Quick Pick descriptions (--text-soft on --accent-active-bg, --text-active in high-contrast) >= 4.5:1
    check(`${id} quick-pick active/hover desc (--text-soft on --accent-active-bg)`, contrastOver(t['--text-soft'], t['--accent-active-bg']), 4.5);
    check(`${id}/hc quick-pick active/hover desc (--text-active on --accent-active-bg)`, contrastOver(hc['--text-active'], hc['--accent-active-bg']), 4.5);

    // Req 11: Drawing toolbar (frontend/js/image_draw.js) foreground, hover, active, border, and focus-ring contrast
    for (const [tierId, tok] of [[id, t], [`${id}/hc`, hc]]) {
      check(`${tierId} image-draw toolbar fg (--text-main on --sheet)`, contrastOver(tok['--text-main'], tok['--sheet']), 4.5);
      check(`${tierId} image-draw button fg (--text-main on --bg-btn)`, contrastOver(tok['--text-main'], tok['--bg-btn']), 4.5);
      check(`${tierId} image-draw button hover (--text-active on --bg-btn-hover)`, contrastOver(tok['--text-active'], tok['--bg-btn-hover']), 4.5);
      check(`${tierId} image-draw button active (--text-on-accent on --accent-color)`, contrastOver(tok['--text-on-accent'], tok['--accent-color']), 4.5);
      check(`${tierId} image-draw toolbar border (--border-color on --sheet)`, contrastOver(tok['--border-color'], tok['--sheet']), 3.0);
      check(`${tierId} image-draw swatch/button border (--border-button on --sheet)`, contrastOver(tok['--border-button'], tok['--sheet']), 3.0);
      check(`${tierId} image-draw button border (--border-button on --bg-btn)`, contrastOver(tok['--border-button'], tok['--bg-btn']), 3.0);
      check(`${tierId} image-draw focus ring (--focus-ring on --sheet)`, contrastOver(tok['--focus-ring'], tok['--sheet']), 3.0);
      check(`${tierId} image-draw focus ring (--focus-ring on --bg-btn)`, contrastOver(tok['--focus-ring'], tok['--bg-btn']), 3.0);
    }

    // Req 12: --text-key-empty >= 4.5:1 on --bg-modal and --bg-main (default & high-contrast, HC strictly stronger)
    for (const surfaceTok of ['--bg-modal', '--bg-main']) {
      const defKeyEmpty = contrastOver(t['--text-key-empty'], t[surfaceTok]);
      const hcKeyEmpty = contrastOver(hc['--text-key-empty'], hc[surfaceTok]);
      check(`${id} --text-key-empty on ${surfaceTok}`, defKeyEmpty, 4.5);
      check(`${id}/hc --text-key-empty on ${surfaceTok}`, hcKeyEmpty, 4.5);
      assert.ok(
        hcKeyEmpty > defKeyEmpty,
        `${id}/hc --text-key-empty on ${surfaceTok} (${hcKeyEmpty.toFixed(2)}:1) must strictly exceed default AA (${defKeyEmpty.toFixed(2)}:1)`,
      );
    }

    // Req 13: .ai-override-badge (--text-soft over stacked settings-section + ai-override-box + badge veils on --bg-modal) >= 4.5:1
    for (const [secState, secVeil] of [
      ['closed', '--veil-03'],
      ['open', '--veil-04'],
      ['hover', '--veil-05'],
    ]) {
      const secBgRgb = composite(modalBgRgb, parseColor(t[secVeil]));
      const overrideBoxBgRgb = composite(secBgRgb, parseColor(t['--veil-03']));
      const overrideBadgeBgRgb = composite(overrideBoxBgRgb, parseColor(t['--veil-08']));
      check(
        `${id} .ai-override-badge (${secState} ${secVeil} + --veil-03 + --veil-08 on --bg-modal)`,
        Appearance.contrast(badgeTextRgb, overrideBadgeBgRgb),
        4.5,
      );
    }

    // Req 14: Markdown preview links and Settings modal links >= 4.5:1
    const mdLinkTok = look === 'paper' ? '--accent-hover' : '--accent-label';
    check(`${id} .markdown-body a (${mdLinkTok} on --bg-preview)`, contrastOver(t[mdLinkTok], t['--bg-preview']), 4.5);
    check(`${id} .markdown-body a (${mdLinkTok} on --bg-editor)`, contrastOver(t[mdLinkTok], t['--bg-editor']), 4.5);
    check(`${id} #settings-modal a (--accent-label on --bg-modal)`, contrastOver(t['--accent-label'], t['--bg-modal']), 4.5);
    check(`${id} #settings-modal a (--accent-label on --bg-field)`, contrastOver(t['--accent-label'], t['--bg-field']), 4.5);

    // Req 15: Loop badges, diagram installed badge, and hover/active icons >= 4.5:1
    check(`${id} .pty-loop-badge (--accent-label on --bg-tab)`, contrastOver(t['--accent-label'], t['--bg-tab']), 4.5);
    check(`${id} .diagram-status-badge.is-installed (--accent-label on --bg-modal)`, contrastOver(t['--accent-label'], t['--bg-modal']), 4.5);
    check(`${id} .diagram-status-badge.is-installed (--accent-label on --bg-field)`, contrastOver(t['--accent-label'], t['--bg-field']), 4.5);
    check(`${id} .tab-loop-badge / #btn-pty-loop-stop.stop-pending (--text-active on --accent-active-bg)`, contrastOver(t['--text-active'], t['--accent-active-bg']), 4.5);
    check(`${id} .btn-task-action:hover (--accent-label on --bg-tab)`, contrastOver(t['--accent-label'], t['--bg-tab']), 4.5);
    check(`${id} .immersive-exit:hover (--accent-label on --sheet)`, contrastOver(t['--accent-label'], t['--sheet']), 4.5);
    check(`${id} .voice-recovery-icon (--accent-label on --bg-modal)`, contrastOver(t['--accent-label'], t['--bg-modal']), 4.5);
    check(`${id} .drop-zone.is-hot .drop-zone-icon (--accent-label on --sheet)`, contrastOver(t['--accent-label'], t['--sheet']), 4.5);

    // Req 16: Mermaid gray/neutral card tokens >= 4.5:1
    check(`${id} mermaid gray body (--text-mermaid-gray on --bg-mermaid-gray)`, contrastOver(t['--text-mermaid-gray'], t['--bg-mermaid-gray']), 4.5);
    check(`${id} mermaid gray header (--text-mermaid-gray-header on --bg-mermaid-gray-header)`, contrastOver(t['--text-mermaid-gray-header'], t['--bg-mermaid-gray-header']), 4.5);

    // Req 17: Embedded terminal selection background and all 16 ANSI foreground tokens meet readable contrast
    const editorBgRgb = parseColor(t['--bg-editor']).rgb;
    assert.ok(t['--selection-bg'], `${id} must define --selection-bg`);
    const selBgRgb = composite(editorBgRgb, parseColor(t['--selection-bg']));
    check(`${id} terminal selection (--text-main on --selection-bg over --bg-editor)`, Appearance.contrast(parseColor(t['--text-main']).rgb, selBgRgb), 4.5);
    for (const termTok of [
      '--term-black', '--term-red', '--term-green', '--term-yellow',
      '--term-blue', '--term-magenta', '--term-cyan', '--term-white',
      '--term-bright-black', '--term-bright-red', '--term-bright-green', '--term-bright-yellow',
      '--term-bright-blue', '--term-bright-magenta', '--term-bright-cyan', '--term-bright-white',
    ]) {
      assert.ok(t[termTok], `${id} must define ${termTok}`);
      check(`${id} terminal ANSI ${termTok} on --bg-editor`, contrastOver(t[termTok], t['--bg-editor']), 4.5);
    }

    // Req 18: AI result gutter bars (--result-open, --result-body, --result-close) >= 3.0:1 against --bg-editor
    for (const resTok of ['--result-open', '--result-body', '--result-close']) {
      assert.ok(t[resTok], `${id} must define ${resTok}`);
      check(`${id} result gutter ${resTok} on --bg-editor`, contrastOver(t[resTok], t['--bg-editor']), 3.0);
    }
    if (look === 'paper' && accent !== 'olive') {
      const paperOlive = resolveTokensFor('paper', 'olive');
      assert.notStrictEqual(t['--result-open'], paperOlive['--result-open'], `${id} must override Paper olive --result-open`);
      assert.notStrictEqual(t['--result-body'], paperOlive['--result-body'], `${id} must override Paper olive --result-body`);
      assert.notStrictEqual(t['--result-close'], paperOlive['--result-close'], `${id} must override Paper olive --result-close`);
    }

    // Req 19: AI Activity Log status labels (.ai-activity-status.is-ok / .is-error on --sheet) and
    // Settings .ai-cloud-chip (--text-soft on --bg-input default, --text-main on --bg-input in high-contrast) >= 4.5:1
    for (const [tierId, tok] of [[id, t], [`${id}/hc`, hc]]) {
      check(`${tierId} .ai-activity-status.is-ok (--text-ok on --sheet)`, contrastOver(tok['--text-ok'], tok['--sheet']), 4.5);
      check(`${tierId} .ai-activity-status.is-error (--text-danger-badge on --sheet)`, contrastOver(tok['--text-danger-badge'], tok['--sheet']), 4.5);
    }
    const chipDefaultRatio = contrastOver(t['--text-soft'], t['--bg-input']);
    const chipHcRatio = contrastOver(hc['--text-main'], hc['--bg-input']);
    check(`${id} .ai-cloud-chip (--text-soft on --bg-input)`, chipDefaultRatio, 4.5);
    check(`${id} .ai-cloud-chip:hover (--text-main on --bg-input)`, contrastOver(t['--text-main'], t['--bg-input']), 4.5);
    check(`${id}/hc .ai-cloud-chip (--text-main on --bg-input)`, chipHcRatio, 4.5);
    assert.ok(
      chipHcRatio > chipDefaultRatio,
      `${id}/hc .ai-cloud-chip (${chipHcRatio.toFixed(2)}:1) must strictly exceed default AA (${chipDefaultRatio.toFixed(2)}:1)`,
    );
  }
}

// 4. Audit custom accents across a wide palette in both Ink and Paper looks.
const CUSTOM_SAMPLES = [
  '#000000', '#ffffff', '#ff0000', '#00ff00', '#0000ff', '#ffff00', '#00ffff', '#ff00ff',
  '#808080', '#556b2f', '#007acc', '#2e6656', '#b8472c', '#ffcc00', '#3366ff', '#d946ef',
  '#ff6600', '#00b894', '#8e44ad',
];
for (const look of LOOKS) {
  const baseTokens = resolveTokensFor(look, 'olive');
  for (const hex of CUSTOM_SAMPLES) {
    const ct = Appearance.customAccent(hex, look);
    assert.ok(ct, `customAccent(${hex}, ${look}) must return tokens`);
    check(`custom ${look}/${hex} --text-on-accent-hover on --accent-hover`, Appearance.contrast(ct['--text-on-accent-hover'], ct['--accent-hover']), 4.5);
    check(`custom ${look}/${hex} context-menu hover/focus shortcut (--text-active on --bg-context-hover)`, contrastOver(baseTokens['--text-active'], ct['--bg-context-hover']), 4.5);
    check(`custom ${look}/${hex} quick-pick active/hover desc (--text-soft on --accent-active-bg)`, contrastOver(baseTokens['--text-soft'], ct['--accent-active-bg']), 4.5);
    const focusColor = look === 'paper' ? ct['--accent-hover'] : ct['--accent-label'];
    for (const surfaceTok of ['--bg-editor', '--bg-modal', '--bg-input', '--bg-field', '--bg-context']) {
      check(`custom ${look}/${hex} --focus-ring on ${surfaceTok}`, contrastOver(focusColor, baseTokens[surfaceTok]), 3.0);
    }
    check(`custom ${look}/${hex} --focus-ring on --bg-context-hover`, contrastOver(focusColor, ct['--bg-context-hover']), 3.0);
    for (const resTok of ['--result-open', '--result-body', '--result-close']) {
      assert.ok(/^#[0-9a-f]{6}$/.test(ct[resTok]), `custom ${look}/${hex} must output hex ${resTok}`);
      check(`custom ${look}/${hex} ${resTok} on --bg-editor`, contrastOver(ct[resTok], baseTokens['--bg-editor']), 3.0);
    }
    const customMainBg = parseColor(baseTokens['--bg-main']).rgb;
    const customSolidBar = look === 'paper' ? parseColor(baseTokens['--bg-statusbar']).rgb : parseColor(ct['--bg-statusbar']).rgb;
    const customLightBar = composite(customMainBg, { rgb: customSolidBar, a: 0.86 });
    const customMutedRgb = parseColor(baseTokens['--text-on-statusbar-muted']).rgb;
    const customShade25 = parseColor(baseTokens['--shade-25']);
    for (const [barMode, effBarRgb] of [
      ['solid', customSolidBar],
      ['light', customLightBar],
    ]) {
      check(`custom ${look}/${hex} status-bar (${barMode}) --text-on-statusbar-muted on bar`, Appearance.contrast(customMutedRgb, effBarRgb), 4.5);
      check(
        `custom ${look}/${hex} status-bar (${barMode}) --text-on-statusbar-muted on pill`,
        Appearance.contrast(customMutedRgb, composite(effBarRgb, customShade25)),
        4.5,
      );
    }
  }
}

// 5. Req 6: Verify @media (prefers-contrast: more) is preserved and strictly stronger than default AA tier.
const pcMatch = /@media\s*\(prefers-contrast:\s*more\)\s*\{([\s\S]*?)\n\}/.exec(stripComments(chromeCss));
assert.ok(pcMatch, 'chrome.css must preserve @media (prefers-contrast: more)');
const pcBody = pcMatch[1];
assert.ok(/--text-muted-rgb:\s*var\(--ink-rgb\)/.test(pcBody), 'prefers-contrast: more must boost --text-muted-rgb to --ink-rgb');
assert.ok(/--text-key-empty:\s*var\(--text-soft\)/.test(pcBody), 'prefers-contrast: more must boost --text-key-empty to --text-soft');
assert.ok(/--text-on-statusbar-muted:\s*var\(--text-active\)/.test(pcBody), 'prefers-contrast: more must boost --text-on-statusbar-muted');
for (const borderTok of ['--border-input', '--border-btn-action', '--switch-track-border']) {
  const pcBorderRe = new RegExp(`${borderTok}:\\s*rgb\\(var\\(--ink-rgb\\)\\s*\\/\\s*([\\d.]+)\\)`);
  const pcBorderMatch = pcBorderRe.exec(pcBody);
  assert.ok(pcBorderMatch, `prefers-contrast: more must define ${borderTok}`);
  const pcBorderAlpha = Number(pcBorderMatch[1]);
  for (const look of LOOKS) {
    const t = resolveTokensFor(look, 'olive');
    const defaultRatio = contrastOver(t[borderTok], t['--bg-modal']);
    const enhancedRatio = contrastOver(`rgb(${t['--ink-rgb']} / ${pcBorderAlpha})`, t['--bg-modal']);
    assert.ok(
      enhancedRatio > defaultRatio,
      `prefers-contrast: more ${borderTok} (${enhancedRatio.toFixed(2)}:1) must exceed default AA (${defaultRatio.toFixed(2)}:1) on ${look}`,
    );
  }
}

// 6. Standard global scrollbar tokens, dark/light color-scheme parity, and macOS overlay scrollbar protection.
{
  const cleanTokens = stripComments(tokensCss);
  assert.ok(/:root\s*\{[^}]*color-scheme:\s*dark\b/s.test(cleanTokens), 'tokens.css :root must declare color-scheme: dark');
  assert.ok(/body\.dark-theme\s*\{[^}]*color-scheme:\s*dark\b/s.test(cleanTokens), 'tokens.css body.dark-theme must declare color-scheme: dark');
  assert.ok(/:root\.look-paper\s*\{[^}]*color-scheme:\s*light\b/s.test(cleanTokens), 'tokens.css :root.look-paper must declare color-scheme: light');
  assert.ok(/body\.look-paper\s*\{[^}]*color-scheme:\s*light\b/s.test(cleanTokens), 'tokens.css body.look-paper must declare color-scheme: light');
  assert.ok(/--scrollbar-thumb:\s*rgb\(var\(--ink-rgb\)\s*\/\s*[\d.]+\)/.test(cleanTokens), 'tokens.css must define --scrollbar-thumb using rgb(var(--ink-rgb) / ...)');
  assert.ok(/--scrollbar-track:\s*transparent\b/.test(cleanTokens), 'tokens.css must define --scrollbar-track: transparent');

  for (const look of LOOKS) {
    const t = resolveTokensFor(look, 'olive');
    check(`${look} --scrollbar-thumb on --page`, contrastOver(t['--scrollbar-thumb'], t['--page']), 3.0);
    check(`${look} --scrollbar-thumb on --sheet`, contrastOver(t['--scrollbar-thumb'], t['--sheet']), 3.0);
  }

  assert.ok(
    /:where\(\*\)\s*\{[^}]*scrollbar-width:\s*thin\s*;[^}]*scrollbar-color:\s*var\(--scrollbar-thumb\)\s+var\(--scrollbar-track\)/s.test(cleanStyleCss),
    'style.css must apply global scrollbar-width: thin and scrollbar-color tokens via :where(*)',
  );
  assert.ok(
    !/::-webkit-scrollbar/.test(cleanChromeCss),
    'chrome.css must not define ::-webkit-scrollbar overrides (preserves native macOS overlay scrollbars)',
  );
  assert.ok(
    /#tabs-scroll\s*,\s*#tabs-scroll-right\s*\{[^}]*scrollbar-width:\s*none/s.test(cleanStyleCss),
    'style.css must preserve scrollbar-width: none on #tabs-scroll and #tabs-scroll-right',
  );
  assert.ok(
    /\.settings-tabs\s*\{[^}]*scrollbar-width:\s*none/s.test(stripComments(modalsCss)),
    'modals.css must preserve scrollbar-width: none on .settings-tabs',
  );
}

assert.deepStrictEqual(failures, [], `Contrast audit failed:\n  ${failures.join('\n  ')}`);
console.log(`PASS: all 10 built-in themes + ${CUSTOM_SAMPLES.length * 2} custom accents + prefers-contrast: more meet WCAG 2.2 AA contrast thresholds.`);
