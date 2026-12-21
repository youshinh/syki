// Contract & accessibility tests for opt-in High Contrast mode toggle and WCAG AA overrides.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const FRONTEND_DIR = path.resolve(__dirname, '..');
const indexHtml = fs.readFileSync(path.join(FRONTEND_DIR, 'index.html'), 'utf8');
const settingsHtml = fs.readFileSync(path.join(FRONTEND_DIR, 'partials', 'settings-modal.html'), 'utf8');
const chromeCss = fs.readFileSync(path.join(FRONTEND_DIR, 'css', 'chrome.css'), 'utf8');
const styleCss = fs.readFileSync(path.join(FRONTEND_DIR, 'css', 'style.css'), 'utf8');
const modalsCss = fs.readFileSync(path.join(FRONTEND_DIR, 'css', 'modals.css'), 'utf8');
const appJs = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'app.js'), 'utf8');

// 1. Native <button> semantics with aria-pressed in status bar and Settings > Appearance
assert.match(
  indexHtml,
  /<button\b[^>]*type="button"[^>]*id="stat-high-contrast"[^>]*aria-pressed="false"/,
  'status bar High Contrast toggle must be a native <button type="button"> with aria-pressed'
);
assert.match(
  settingsHtml,
  /<button\b[^>]*type="button"[^>]*id="cfg-high-contrast"[^>]*aria-pressed="false"/,
  'Settings > Appearance High Contrast toggle must be a native <button type="button"> with aria-pressed'
);

// 2. Early boot script restores body.high-contrast before first paint
const bootLookJs = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'boot_look.js'), 'utf8');
const bootLookTagIdx = indexHtml.indexOf('<script src="js/boot_look.js"></script>');
const appDivIdx = indexHtml.indexOf('<div id="app">');
assert.ok(
  bootLookTagIdx > 0 && bootLookTagIdx < appDivIdx,
  'index.html must load js/boot_look.js synchronously before #app'
);
assert.match(
  bootLookJs,
  /if\s*\(p\[2\]\s*===\s*'hc'\)\s*\{\s*b\.classList\.add\('high-contrast'\);\s*\}/,
  'early boot script in js/boot_look.js must restore body.high-contrast from syki_look'
);

// 3. renderZoomStatus uses CSS class instead of inline opacity: 0.6
const zoomFnMatch = appJs.match(/function renderZoomStatus\(\)\s*\{[\s\S]*?\n\s*\}/);
assert.ok(zoomFnMatch, 'renderZoomStatus function must exist in app.js');
assert.ok(!/statZoom\.style\.opacity/.test(zoomFnMatch[0]), 'renderZoomStatus must not set inline opacity on #stat-zoom');
assert.ok(/classList\.toggle\('is-default-zoom'/.test(zoomFnMatch[0]), 'renderZoomStatus must toggle is-default-zoom class');
assert.match(
  styleCss,
  /#stat-zoom\.is-default-zoom\s*\{[^}]*color:\s*var\(--text-on-statusbar-muted\)[^}]*opacity:\s*1;/s,
  'style.css must style #stat-zoom.is-default-zoom with --text-on-statusbar-muted at opacity: 1'
);

// 4. CSS compatibility (no color-mix) and cascade ordering in chrome.css
const chromeCssNoComments = chromeCss.replace(/\/\*[\s\S]*?\*\//g, '');
assert.ok(!/color-mix\s*\(/i.test(chromeCssNoComments), 'chrome.css must not use color-mix() for Safari 15.6 compatibility');
const minimalLineNumIdx = chromeCss.indexOf('#workspace #line-numbers,');
const hcLineNumIdx = chromeCss.indexOf('body.high-contrast #workspace #line-numbers');
const mediaHcLineNumIdx = chromeCss.lastIndexOf('#workspace #line-numbers,');
assert.ok(minimalLineNumIdx > 0, 'Minimal Quiet Chrome line-numbers rule exists');
assert.ok(hcLineNumIdx > minimalLineNumIdx, 'body.high-contrast line-numbers override must follow Minimal Quiet Chrome');
assert.ok(mediaHcLineNumIdx > minimalLineNumIdx, '@media (prefers-contrast: more) line-numbers override must follow Minimal Quiet Chrome');

// 5. Required selectors present for both body.high-contrast and @media (prefers-contrast: more)
for (const snippet of [
  'body.dark-theme.high-contrast',
  'body.high-contrast #status-bar .clickable-badge',
  'body.high-contrast #stat-zoom.is-default-zoom',
  'body.high-contrast #cfg-settings-search::placeholder',
  'body.high-contrast .btn-primary:hover',
  '#status-bar #stat-high-contrast',
  '.btn-high-contrast-toggle',
]) {
  const haystack = snippet === '.btn-high-contrast-toggle' ? modalsCss : chromeCss;
  assert.ok(haystack.includes(snippet), 'expected CSS selector: ' + snippet);
}

// 6. Both High Contrast blocks define --border-btn-action and --switch-track-border
const hcBlockMatch = chromeCssNoComments.match(/body\.dark-theme\.high-contrast\s*\{([^}]*)\}/);
assert.ok(hcBlockMatch, 'body.dark-theme.high-contrast block must exist in chrome.css');
const pcBlockMatch = chromeCssNoComments.match(/@media\s*\(prefers-contrast:\s*more\)\s*\{([\s\S]*?)\n\}/);
assert.ok(pcBlockMatch, '@media (prefers-contrast: more) block must exist in chrome.css');
for (const tok of ['--border-btn-action', '--switch-track-border']) {
  const re = new RegExp(`${tok}:\\s*rgb\\(var\\(--ink-rgb\\)\\s*\\/\\s*0\\.72\\)`);
  assert.match(hcBlockMatch[1], re, `body.dark-theme.high-contrast must define ${tok}: rgb(var(--ink-rgb) / 0.72)`);
  assert.match(pcBlockMatch[1], re, `@media (prefers-contrast: more) must define ${tok}: rgb(var(--ink-rgb) / 0.72)`);
}
assert.match(
  hcBlockMatch[1],
  /--text-key-empty:\s*var\(--text-soft\)/,
  'body.dark-theme.high-contrast must define --text-key-empty: var(--text-soft)'
);
assert.match(
  pcBlockMatch[1],
  /--text-key-empty:\s*var\(--text-soft\)/,
  '@media (prefers-contrast: more) must define --text-key-empty: var(--text-soft)'
);

// 7. Forced-colors rules in chrome.css restore .syki-ve-caret and .syki-ve-sel-rect while keeping find rects distinct
const forcedColorsBlocks = [...chromeCssNoComments.matchAll(/@media\s*\(forced-colors:\s*active\)\s*\{([\s\S]*?)\n\}/g)].map((m) => m[1]);
assert.ok(forcedColorsBlocks.length > 0, '@media (forced-colors: active) block must exist in chrome.css');
const forcedColorsCombined = forcedColorsBlocks.join('\n');

const caretRuleMatch = forcedColorsCombined.match(/\.syki-ve-caret\s*\{([^}]*)\}/);
assert.ok(caretRuleMatch, '@media (forced-colors: active) in chrome.css must define .syki-ve-caret');
assert.match(caretRuleMatch[1], /forced-color-adjust:\s*none\b/, '.syki-ve-caret forced-colors rule must set forced-color-adjust: none');
assert.match(caretRuleMatch[1], /background:\s*CanvasText\b/, '.syki-ve-caret forced-colors rule must set background: CanvasText');
assert.ok(!/\bdisplay\s*:/.test(caretRuleMatch[1]), '.syki-ve-caret forced-colors rule must not set display');

const selRectRuleMatch = forcedColorsCombined.match(/\.syki-ve-sel-rect\s*\{([^}]*)\}/);
assert.ok(selRectRuleMatch, '@media (forced-colors: active) in chrome.css must define .syki-ve-sel-rect');
assert.match(selRectRuleMatch[1], /forced-color-adjust:\s*none\b/, '.syki-ve-sel-rect forced-colors rule must set forced-color-adjust: none');
assert.match(selRectRuleMatch[1], /background:\s*Highlight\b/, '.syki-ve-sel-rect forced-colors rule must set background: Highlight');
assert.match(selRectRuleMatch[1], /opacity:\s*0\.35\b/, '.syki-ve-sel-rect forced-colors rule must set opacity: 0.35');
assert.match(selRectRuleMatch[1], /outline:\s*1px\s+solid\s+Highlight\b/, '.syki-ve-sel-rect forced-colors rule must set outline: 1px solid Highlight');
assert.match(selRectRuleMatch[1], /outline-offset:\s*-1px\b/, '.syki-ve-sel-rect forced-colors rule must set outline-offset: -1px');
assert.ok(!/\bdisplay\s*:/.test(selRectRuleMatch[1]), '.syki-ve-sel-rect forced-colors rule must not set display');

const findRectRuleMatch = forcedColorsCombined.match(/\.syki-ve-find-rect\s*\{([^}]*)\}/);
assert.ok(findRectRuleMatch, '@media (forced-colors: active) in chrome.css must keep .syki-ve-find-rect');
assert.match(findRectRuleMatch[1], /background:\s*none\b/, '.syki-ve-find-rect must remain unfilled');
assert.match(findRectRuleMatch[1], /outline:\s*1px\s+solid\s+CanvasText\b/, '.syki-ve-find-rect must keep 1px solid CanvasText outline');

const findActiveRuleMatch = forcedColorsCombined.match(/\.syki-ve-find-rect-active[\s\S]*?\{([^}]*)\}/);
assert.ok(findActiveRuleMatch, '@media (forced-colors: active) in chrome.css must keep .syki-ve-find-rect-active');
assert.match(findActiveRuleMatch[1], /background:\s*none\b/, '.syki-ve-find-rect-active must remain unfilled');
assert.match(findActiveRuleMatch[1], /outline:\s*2px\s+solid\s+Highlight\b/, '.syki-ve-find-rect-active must keep 2px solid Highlight outline');

console.log('high contrast tests passed');
