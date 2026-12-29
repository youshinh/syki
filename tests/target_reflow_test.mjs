// Contract tests for WCAG 2.2 SC 2.5.8 (Target Size Minimum) tokens
// and SC 1.4.10 (Reflow at 320px) CSS breakpoints, preserving Safari 15.6 compat.
// Runs automatically via `node tools/run_js_tests.mjs`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const tokensCss = readFileSync(path.join(repoRoot, 'frontend/css/tokens.css'), 'utf8');
const chromeCss = readFileSync(path.join(repoRoot, 'frontend/css/chrome.css'), 'utf8');
const styleCss = readFileSync(path.join(repoRoot, 'frontend/css/style.css'), 'utf8');
const previewCss = readFileSync(path.join(repoRoot, 'frontend/css/preview.css'), 'utf8');
const panelsCss = readFileSync(path.join(repoRoot, 'frontend/css/panels.css'), 'utf8');
const modalsCss = readFileSync(path.join(repoRoot, 'frontend/css/modals.css'), 'utf8');
const agentCss = readFileSync(path.join(repoRoot, 'frontend/css/agent.css'), 'utf8');

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

const cleanTokens = stripComments(tokensCss);
const cleanChrome = stripComments(chromeCss);
const cleanStyle = stripComments(styleCss);
const cleanPreview = stripComments(previewCss);
const cleanPanels = stripComments(panelsCss);
const cleanModals = stripComments(modalsCss);
const cleanAgent = stripComments(agentCss);
const cleanAllFeature = [cleanStyle, cleanPreview, cleanPanels, cleanModals, cleanAgent].join('\n');

// 1. Safari 15.6 / macOS 10.15 compatibility guardrails (no @container, :has(), color-mix())
for (const [name, content] of [
  ['tokens.css', cleanTokens],
  ['chrome.css', cleanChrome],
  ['style.css', cleanStyle],
  ['preview.css', cleanPreview],
  ['panels.css', cleanPanels],
  ['modals.css', cleanModals],
  ['agent.css', cleanAgent],
]) {
  assert.ok(!/@container\b/i.test(content), `${name} must not use @container (Safari 15.6 compat)`);
  assert.ok(!/:has\(/i.test(content), `${name} must not use :has() (Safari 15.6 compat)`);
  assert.ok(!/color-mix\(/i.test(content), `${name} must not use color-mix() (Safari 15.6 compat)`);
}

// 2. Shared --target-min: 24px token in tokens.css :root
assert.match(
  cleanTokens,
  /:root\s*\{[^}]*--target-min:\s*24px\s*;/s,
  'tokens.css :root must define --target-min: 24px'
);

// 3. Collapsed .tab-index-foot / .tab-index-btn keeps #btn-new-tab focusable, clickable, and >= --target-min wide,
//    expanding to 3 columns (calc(100% / 3)) on hover, focus-within, dock-live, or pinned
assert.ok(
  !/\.tab-index-foot\s*\{[^}]*visibility:\s*hidden/s.test(cleanStyle),
  'collapsed .tab-index-foot must not set visibility: hidden (blocks keyboard focus and smoke tests on #btn-new-tab)'
);
assert.match(
  cleanStyle,
  /\.tab-index-btn\s*\{[^}]*width:\s*100%[^}]*min-width:\s*var\(--target-min\)/s,
  'collapsed .tab-index-btn must span full collapsed strip width with min-width: var(--target-min)'
);
assert.match(
  cleanStyle,
  /\.tab-index:is\(:hover,\s*:focus-within\)\s+\.tab-index-btn\s*\{[^}]*width:\s*calc\(100%\s*\/\s*3\)/s,
  'expanded .tab-index must size .tab-index-btn to calc(100% / 3)'
);
assert.match(
  cleanStyle,
  /body\.tabs-pinned:not\(\.tabs-top\)\s+\.tab-index\s+\.tab-index-btn\s*\{[^}]*width:\s*calc\(100%\s*\/\s*3\)/s,
  'pinned .tab-index must size .tab-index-btn to calc(100% / 3) when not in top tab mode'
);
assert.match(
  cleanStyle,
  /\.tab-index\.dock-live\s+\.tab-index-btn\s*\{[^}]*width:\s*calc\(100%\s*\/\s*3\)/s,
  'dock-live .tab-index must size .tab-index-btn to calc(100% / 3)'
);

// 4. Settings .hint-toggle and switch checkboxes meet 24px minimum via --target-min
assert.match(
  cleanModals,
  /\.hint-toggle\s*\{[^}]*width:\s*var\(--target-min\)[^}]*height:\s*var\(--target-min\)/s,
  '.hint-toggle must size to var(--target-min) x var(--target-min)'
);
assert.match(
  cleanModals,
  /#settings-modal\s+input\[type="checkbox"\]\s*\{[^}]*height:\s*var\(--target-min\)/s,
  '#settings-modal input[type="checkbox"] must expand hit height to var(--target-min)'
);
assert.match(
  cleanModals,
  /#settings-modal\s+\.settings-adv-toggle\s+input\[type="checkbox"\]\s*\{[^}]*height:\s*var\(--target-min\)/s,
  'compact advanced toggle checkbox must also maintain var(--target-min) height'
);

// 5. Running Tasks .btn-task-action meets 24px minimum via --target-min (no 20px height override)
assert.ok(
  !/\.btn-task-action\s*\{[^}]*height:\s*20px/s.test(cleanStyle),
  '.btn-task-action must not clamp height to 20px'
);
assert.match(
  cleanPanels,
  /\.btn-task-action\s*\{[^}]*min-width:\s*var\(--target-min\)[^}]*min-height:\s*var\(--target-min\)/s,
  '.btn-task-action must set min-width and min-height to var(--target-min)'
);

// 5b. Tab close buttons, compressed tab row minimum height, preview print button, and Find bar clearance
assert.match(
  cleanStyle,
  /--tab-h-min:\s*var\(--target-min\)\s*;/,
  'style.css must set --tab-h-min to var(--target-min) so compressed tab rows never clip .tab-close'
);
assert.match(
  cleanStyle,
  /\.tab-item\s+\.tab-close\s*\{[^}]*width:\s*var\(--target-min\)[^}]*height:\s*var\(--target-min\)[^}]*min-width:\s*var\(--target-min\)[^}]*min-height:\s*var\(--target-min\)/s,
  '.tab-item .tab-close must set width, height, min-width, and min-height to var(--target-min)'
);
assert.ok(
  !/\.tab-item\s+\.tab-close::before\s*\{/s.test(cleanStyle),
  '.tab-item .tab-close::before pseudo-element must be removed now that native box meets --target-min'
);
assert.match(
  cleanPreview,
  /\.preview-print-btn\s*\{[^}]*min-width:\s*var\(--target-min\)[^}]*width:\s*28px[^}]*min-height:\s*var\(--target-min\)[^}]*height:\s*var\(--target-min\)/s,
  '.preview-print-btn must size to 28px x var(--target-min) with min-width and min-height set to var(--target-min)'
);
assert.match(
  cleanStyle,
  /\.btn-pane-icon\s*\{[^}]*min-width:\s*var\(--target-min\)[^}]*min-height:\s*var\(--target-min\)/s,
  '.btn-pane-icon must set min-width and min-height to var(--target-min)'
);
assert.match(
  cleanChrome,
  /\.find-replace-bar\s*\{[^}]*top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*var\(--target-min\)\s*\+\s*12px\s*\+\s*var\(--ov-top-banner-h,\s*0px\)\)/s,
  'chrome.css must offset .find-replace-bar below .preview-print-btn and .preview-badge'
);

// 6. Narrow-viewport (@media (max-width: 520px)) reflow rules for #status-bar, --ov-inset-bottom, and .find-replace-bar
assert.match(
  cleanStyle,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?#status-bar\s*\{[^}]*flex-wrap:\s*wrap/s,
  'style.css must enable flex-wrap on #status-bar below 520px'
);
assert.match(
  cleanChrome,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?--ov-inset-bottom:/s,
  'chrome.css must update --ov-inset-bottom below 520px'
);
assert.match(
  cleanChrome,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?#status-bar\s*\{[^}]*height:\s*auto/s,
  'chrome.css must allow #status-bar height: auto below 520px'
);
assert.match(
  cleanPanels,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?\.find-replace-bar\s*\{[^}]*left:\s*calc\(var\(--ov-inset-left,\s*0px\)\s*\+\s*8px\)[^}]*right:\s*calc\(var\(--ov-inset-right,\s*0px\)\s*\+\s*8px\)[^}]*max-width:\s*calc\(100%\s*-\s*var\(--ov-inset-left,\s*0px\)\s*-\s*var\(--ov-inset-right,\s*0px\)\s*-\s*16px\)/s,
  'panels.css must constrain .find-replace-bar within the viewport using horizontal inset tokens below 520px'
);
assert.match(
  cleanPanels,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?\.find-row,\s*\.replace-row\s*\{[^}]*flex-wrap:\s*wrap/s,
  'panels.css must wrap .find-row and .replace-row below 520px'
);

// 7. Responsive overflow menus, floating toast, narrow #header-title, and stacked .ai-tier-tabs
assert.match(
  cleanChrome,
  /@media\s*\(max-width:\s*900px\)\s*\{[\s\S]*?#header-title\s*\{[^}]*min-width:\s*140px/s,
  'chrome.css must reserve at least 140px width for #header-title below 900px'
);
assert.match(
  cleanStyle,
  /#header-actions\s+\.header-more-btn\s*\{[^}]*display:\s*none/s,
  'style.css must hide #btn-header-overflow on desktop viewports > 900px'
);
assert.match(
  cleanStyle,
  /#status-bar\s+\.status-overflow-btn\s*\{[^}]*display:\s*none/s,
  'style.css must hide #stat-overflow-btn on desktop viewports > 900px'
);
assert.match(
  cleanStyle,
  /\.floating-toast\s*\{[^}]*position:\s*fixed[^}]*z-index:\s*var\(--z-toast\)/s,
  'style.css must style .floating-toast as a fixed overlay on --z-toast'
);
assert.match(
  cleanModals,
  /@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*?\.ai-tier-tabs\s*\{[^}]*grid-template-columns:\s*1fr/s,
  'modals.css must stack .ai-tier-tabs into a single column below 640px'
);

// 8. Settings modal narrow-viewport reflow (WCAG 2.2 SC 1.4.10): shared wrapping input rows, wrapped .settings-tabs, stacked .form-row
assert.match(
  cleanModals,
  /\.font-row,\s*\.settings-input-row\s*\{[^}]*display:\s*flex[^}]*flex-wrap:\s*wrap/s,
  'modals.css must define shared flex-wrap: wrap rules on .font-row and .settings-input-row'
);
assert.match(
  cleanModals,
  /\.font-row\s+input,\s*\.settings-input-row\s+input\[type="text"\],\s*\.settings-input-row\s+input\[type="password"\]\s*\{[^}]*flex:\s*1\s+1\s+140px[^}]*min-width:\s*0/s,
  'modals.css must set flex: 1 1 140px and min-width: 0 on .font-row and .settings-input-row inputs'
);
assert.match(
  cleanModals,
  /@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*?\.settings-tabs\s*\{[^}]*flex-wrap:\s*wrap[^}]*height:\s*auto[^}]*overflow-x:\s*visible/s,
  'modals.css must wrap .settings-tabs with height: auto and overflow-x: visible below 640px'
);
assert.match(
  cleanModals,
  /@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*?#settings-modal\s+\.form-row\s*\{[^}]*flex-direction:\s*column/s,
  'modals.css must stack #settings-modal .form-row into a single column below 640px'
);
const settingsModalHtml = readFileSync(path.join(repoRoot, 'frontend/partials/settings-modal.html'), 'utf8');
const inputRowCount = (settingsModalHtml.match(/class="settings-input-row"/g) || []).length;
assert.ok(
  inputRowCount >= 6,
  `frontend/partials/settings-modal.html must use .settings-input-row for the 6 input+button rows (found ${inputRowCount})`
);

// 9. Pinned split-view secondary pane header clearance (WCAG 2.2 SC 2.4.11 Focus Not Obscured)
assert.match(
  cleanChrome,
  /body\.tabs-pinned:not\(\.tabs-top\)\[data-view="pair"\]\s+\.pane-header\s*\{[^}]*right:\s*calc\(max\(var\(--tab-strip-gap-right\),\s*var\(--tab-scrollbar-w,\s*0px\)\)\s*\+\s*var\(--tab-open-w\)\s*\+\s*var\(--tab-strip-w\)\)/s,
  'chrome.css must offset .pane-header left of #tab-index-right using var(--tab-open-w) when tabs are pinned in split view (guarded by :not(.tabs-top))'
);
assert.match(
  cleanChrome,
  /body\.tabs-pinned:not\(\.tabs-top\)\[data-view="pair"\]\s+\.pane-header\s*\{[^}]*max-width:\s*calc\(100%\s*-\s*max\(var\(--tab-strip-gap-right\),\s*var\(--tab-scrollbar-w,\s*0px\)\)\s*-\s*var\(--tab-open-w\)\s*-\s*var\(--tab-strip-w\)\s*-\s*var\(--pad-x\)\)/s,
  'chrome.css must constrain .pane-header max-width using var(--tab-open-w) when tabs are pinned in split view (guarded by :not(.tabs-top))'
);

// 10. Voice recovery button target sizes (WCAG 2.2 SC 2.5.8 / C42)
for (const cls of ['.btn-recovery-primary', '.btn-recovery-secondary', '.btn-recovery-close']) {
  const escaped = cls.replace('.', '\\.');
  const re = new RegExp(
    `${escaped}\\s*\\{[^}]*display:\\s*inline-flex[^}]*align-items:\\s*center[^}]*justify-content:\\s*center[^}]*min-width:\\s*var\\(--target-min\\)[^}]*min-height:\\s*var\\(--target-min\\)`,
    's'
  );
  assert.match(
    cleanPanels,
    re,
    `panels.css ${cls} must declare display: inline-flex, center alignment, min-width: var(--target-min), and min-height: var(--target-min)`
  );
}

// 11. Compact split header inline-size container, 80px .pane-title budget, and split-mode floating panel offset
assert.match(
  cleanStyle,
  /#workspace\.split-mode\s+#secondary-pane\s*\{[^}]*container-type:\s*inline-size/s,
  'style.css must make #secondary-pane a CSS inline-size container in split mode'
);
assert.match(
  cleanStyle,
  /\.pane-title\s*\{[^}]*min-width:\s*80px/s,
  'style.css must reserve at least 80px min-width on .pane-title'
);
assert.match(
  cleanChrome,
  /body\[data-view="side"\]\s+\.quick-pick-modal[\s\S]*?top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*var\(--pane-band-h,\s*28px\)\s*\+\s*8px\)/s,
  'chrome.css must offset floating panels below .pane-header in split mode'
);

// 12. Shared quick-pick / scraps-search modal header reflow (WCAG 2.2 SC 1.4.10 / C31)
assert.ok(
  !/\.quick-pick-input-wrap\s*\{[^}]*(?<!min-)height:\s*44px/s.test(cleanPanels),
  '.quick-pick-input-wrap must not clamp height to a fixed 44px'
);
assert.match(
  cleanPanels,
  /\.quick-pick-input-wrap\s*\{[^}]*min-height:\s*44px[^}]*flex-wrap:\s*wrap/s,
  'panels.css must set min-height: 44px and flex-wrap: wrap on .quick-pick-input-wrap'
);
assert.match(
  cleanPanels,
  /\.quick-pick-input\s*\{[^}]*flex:\s*1\s+1\s+140px[^}]*min-width:\s*0[^}]*min-height:\s*var\(--target-min\)/s,
  'panels.css must set flex: 1 1 140px, min-width: 0, and min-height: var(--target-min) on .quick-pick-input'
);
assert.ok(
  !/\.scraps-mode\s*\{[^}]*(?<!min-)height:\s*24px/s.test(cleanModals),
  '.scraps-mode must not clamp height to a fixed 24px'
);
assert.match(
  cleanModals,
  /\.scraps-mode\s*\{[^}]*min-height:\s*var\(--target-min\)[^}]*max-width:\s*100%/s,
  'modals.css must set min-height: var(--target-min) and max-width: 100% on .scraps-mode'
);
assert.match(
  cleanModals,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?\.scraps-mode\s*\{[^}]*flex-wrap:\s*wrap/s,
  'modals.css must allow .scraps-mode to wrap below 520px'
);

// 13. Voice inline banner and recovery bar narrow-viewport reflow (WCAG 2.2 SC 1.4.10 / C31 / C32)
for (const cls of ['.voice-inline-banner-actions', '.voice-recovery-actions']) {
  const escaped = cls.replace('.', '\\.');
  assert.match(
    cleanPanels,
    new RegExp(`${escaped}\\s*\\{[^}]*flex-wrap:\\s*wrap[^}]*flex-shrink:\\s*1[^}]*max-width:\\s*100%`, 's'),
    `panels.css ${cls} must declare flex-wrap: wrap, flex-shrink: 1, and max-width: 100%`
  );
}
assert.match(
  cleanPanels,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?\.voice-inline-banner-main\s*\{[^}]*flex:\s*1\s+1\s+100%[^}]*flex-wrap:\s*wrap[^}]*align-items:\s*flex-start/s,
  'panels.css must reflow .voice-inline-banner-main below 520px'
);
assert.match(
  cleanPanels,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?\.voice-inline-banner-text,\s*\.voice-inline-banner-meta,\s*\.voice-recovery-text\s*\{[^}]*white-space:\s*normal[^}]*overflow:\s*visible[^}]*text-overflow:\s*clip[^}]*overflow-wrap:\s*anywhere/s,
  'panels.css must unclip and wrap voice banner and recovery text below 520px'
);
assert.match(
  cleanPanels,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?\.voice-inline-banner-meta\s*\{[^}]*flex-shrink:\s*1[^}]*max-width:\s*100%/s,
  'panels.css must allow .voice-inline-banner-meta to shrink within 100% width below 520px'
);
assert.match(
  cleanPanels,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?\.voice-recovery-body\s*\{[^}]*flex:\s*1\s+1\s+100%/s,
  'panels.css must give .voice-recovery-body full row width below 520px'
);

// 14. Status bar recording/plugin controls and tab conflict indicator target sizes (WCAG 2.2 SC 2.5.8 / C42)
assert.match(
  cleanStyle,
  /#stat-recording\s*\{[^}]*cursor:\s*default/s,
  '#stat-recording must set cursor: default as a non-clickable group container'
);
assert.ok(
  !/#stat-recording\s+\.rec-split,\s*#stat-recording\s+\.rec-stop\s*\{[^}]*(?<!min-)height:\s*18px/s.test(cleanStyle),
  '#stat-recording .rec-split and .rec-stop must not clamp height to 18px'
);
assert.match(
  cleanStyle,
  /#stat-recording\s+\.rec-split,\s*#stat-recording\s+\.rec-stop\s*\{[^}]*min-width:\s*var\(--target-min\)[^}]*min-height:\s*var\(--target-min\)/s,
  '#stat-recording .rec-split and .rec-stop must set min-width and min-height to var(--target-min)'
);
assert.match(
  cleanStyle,
  /#stat-recording\s+\.rec-split:focus-visible,\s*#stat-recording\s+\.rec-stop:focus-visible\s*\{[^}]*outline:/s,
  '#stat-recording .rec-split and .rec-stop must define visible focus-visible outlines'
);
assert.ok(
  !/\.plugin-status-pill\s*\{[^}]*border:\s*1px/s.test(cleanPanels),
  '.plugin-status-pill must not use a 1px border that shrinks inner child height below var(--target-min)'
);
assert.match(
  cleanPanels,
  /\.plugin-status-pill\s*\{[^}]*height:\s*var\(--target-min\)[^}]*box-shadow:\s*inset\s+0\s+0\s+0\s+1px/s,
  '.plugin-status-pill must preserve var(--target-min) inner height using an inset box-shadow border'
);
assert.ok(
  !/\.plugin-status-dismiss-btn\s*\{[^}]*width:\s*22px/s.test(cleanPanels),
  '.plugin-status-dismiss-btn must not clamp width to 22px'
);
assert.match(
  cleanPanels,
  /\.plugin-status-dismiss-btn\s*\{[^}]*min-width:\s*var\(--target-min\)[^}]*min-height:\s*var\(--target-min\)/s,
  '.plugin-status-dismiss-btn must set min-width and min-height to var(--target-min)'
);
assert.ok(
  !/\.tab-item\s+\.tab-conflict-mark\s*\{[^}]*(?:min-width:\s*18px|height:\s*18px)/s.test(cleanStyle),
  '.tab-item .tab-conflict-mark must not clamp width or height to 18px'
);
assert.match(
  cleanStyle,
  /\.tab-item\s+\.tab-conflict-mark\s*\{[^}]*min-width:\s*var\(--target-min\)[^}]*min-height:\s*var\(--target-min\)/s,
  '.tab-item .tab-conflict-mark must set min-width and min-height to var(--target-min)'
);
assert.match(
  cleanStyle,
  /\.tab-index\[data-side="right"\]\s+\.tab-item\s+\.tab-conflict-mark\s*\{[^}]*margin:\s*0\s+0\s+0\s+6px/s,
  '.tab-index[data-side="right"] .tab-item .tab-conflict-mark must preserve mirrored left margin'
);

// 15. Narrow-viewport stacked split panes (@media (max-width: 480px)), compact .pane-title, and wrapped .status-right / #stat-recording (WCAG 2.2 SC 1.4.10)
assert.match(
  cleanStyle,
  /\.secondary-pane-container\.pane-compact\s+\.pane-title\s*\{[^}]*flex:\s*1\s+1\s+0[^}]*min-width:\s*0/s,
  'style.css must relax .pane-title to flex: 1 1 0 and min-width: 0 inside .pane-compact'
);
assert.match(
  cleanStyle,
  /@media\s*\(max-width:\s*480px\)\s*\{[\s\S]*?#workspace\.split-mode\s*\{[^}]*flex-direction:\s*column/s,
  'style.css must stack #workspace.split-mode vertically below 480px'
);
assert.match(
  cleanStyle,
  /@media\s*\(max-width:\s*480px\)\s*\{[\s\S]*?#workspace\.split-mode\s+#editor-pane,\s*#workspace\.split-mode\s+#secondary-pane\s*\{[^}]*min-width:\s*0[^}]*min-height:\s*0[^}]*width:\s*100%/s,
  'style.css must reset min-width, min-height, and width on stacked split panes below 480px'
);
assert.match(
  cleanStyle,
  /@media\s*\(max-width:\s*480px\)\s*\{[\s\S]*?#workspace\.split-mode\s+#pane-resizer\s*\{[^}]*width:\s*100%[^}]*height:\s*var\(--split-w\)[^}]*cursor:\s*row-resize/s,
  'style.css must convert #pane-resizer to a horizontal bar reusing --split-w below 480px'
);
assert.match(
  cleanStyle,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?\.status-right\s*\{[^}]*flex-wrap:\s*wrap[^}]*justify-content:\s*flex-start/s,
  'style.css must wrap and left-align .status-right below 520px'
);
assert.match(
  cleanStyle,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?#status-bar\s+#stat-recording\s*\{[^}]*flex-wrap:\s*wrap[^}]*white-space:\s*normal[^}]*height:\s*auto[^}]*min-height:\s*var\(--target-min\)[^}]*max-width:\s*100%/s,
  'style.css must allow #stat-recording to wrap within 100% width below 520px'
);
assert.match(
  cleanStyle,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?#status-bar\s+#stat-recording\s+\.rec-mode,\s*#status-bar\s+#stat-recording\s+\.rec-warn\s*\{[^}]*min-width:\s*0[^}]*max-width:\s*100%[^}]*overflow-wrap:\s*anywhere/s,
  'style.css must allow .rec-mode and .rec-warn to shrink and wrap below 520px'
);

// 16. Settings modal short-viewport reflow (@media (max-height: 420px)) (WCAG 2.2 SC 1.4.10, C31/C32)
assert.match(
  cleanModals,
  /@media\s*\(max-height:\s*420px\)\s*\{[\s\S]*?#settings-modal\s+\.modal-card\s*\{[^}]*height:\s*auto[^}]*max-height:\s*calc\(100vh\s*-\s*16px\)[^}]*max-height:\s*calc\(100dvh\s*-\s*16px\)[^}]*overflow-x:\s*hidden[^}]*overflow-y:\s*auto[^}]*scroll-padding-bottom:/s,
  'modals.css must make #settings-modal .modal-card a vertical scroll container with scroll-padding-bottom below 420px height'
);
assert.match(
  cleanModals,
  /@media\s*\(max-height:\s*420px\)\s*\{[\s\S]*?#settings-modal\s+\.modal-body,\s*#settings-modal\s+\.modal-body\.tab-shortcuts-active\s*\{[^}]*flex:\s*0\s+0\s+auto[^}]*overflow:\s*visible/s,
  'modals.css must let #settings-modal .modal-body and .tab-shortcuts-active flow inside .modal-card below 420px height'
);
assert.match(
  cleanModals,
  /@media\s*\(max-height:\s*420px\)\s*\{[\s\S]*?#settings-modal\s+\.shortcuts-table-wrap\s*\{[^}]*flex:\s*0\s+0\s+auto[^}]*overflow-y:\s*visible/s,
  'modals.css must prevent .shortcuts-table-wrap from collapsing below 420px height'
);
assert.match(
  cleanModals,
  /@media\s*\(max-height:\s*420px\)\s*\{[\s\S]*?#settings-modal\s+\.modal-footer\.settings-modal-footer\s*\{[^}]*position:\s*sticky[^}]*bottom:\s*0[^}]*min-height:\s*0[^}]*background:\s*var\(--sheet\)/s,
  'modals.css must pin #settings-modal .modal-footer.settings-modal-footer as a compact sticky footer below 420px height'
);

// 17. PII settings dictionary remove button and confirm preview toggle target sizes (WCAG 2.2 SC 2.5.8 / C42)
assert.ok(
  !/\.pii-dict-item-remove\s*\{[^}]*(?:width:\s*18px|height:\s*18px)/s.test(cleanModals),
  '.pii-dict-item-remove must not clamp width or height to 18px'
);
assert.match(
  cleanStyle,
  /\.pii-dict-item-remove(?:,\s*\.tab-item\s+\.tab-close)?\s*\{[^}]*width:\s*var\(--target-min\)[^}]*height:\s*var\(--target-min\)[^}]*min-width:\s*var\(--target-min\)[^}]*min-height:\s*var\(--target-min\)/s,
  '.pii-dict-item-remove must set width, height, min-width, and min-height to var(--target-min)'
);
assert.match(
  cleanModals,
  /#btn-pii-confirm-preview-toggle\s*\{[^}]*min-width:\s*var\(--target-min\)[^}]*min-height:\s*var\(--target-min\)/s,
  'modals.css #btn-pii-confirm-preview-toggle must set min-width and min-height to var(--target-min)'
);
const piiConfirmModalHtml = readFileSync(path.join(repoRoot, 'frontend/partials/pii-confirm-modal.html'), 'utf8');
const previewToggleTag = piiConfirmModalHtml.match(/<button\b[^>]*id="btn-pii-confirm-preview-toggle"[^>]*>/);
assert.ok(previewToggleTag, 'pii-confirm-modal.html must contain #btn-pii-confirm-preview-toggle');
assert.ok(
  !/\bstyle\s*=/i.test(previewToggleTag[0]),
  '#btn-pii-confirm-preview-toggle must not use an inline style attribute that overrides min target height'
);

// 18. Interactive floating toast narrow-viewport reflow and 24px minimum action target size (WCAG 2.2 SC 1.4.10 / SC 2.5.8)
assert.match(
  cleanStyle,
  /\.floating-toast\.floating-toast-interactive\s*\{[^}]*flex-wrap:\s*wrap[^}]*max-height:\s*calc\(100vh\s*-\s*24px\)[^}]*overflow-y:\s*auto/s,
  'style.css must enable flex-wrap: wrap, max-height: calc(100vh - 24px), and overflow-y: auto on .floating-toast.floating-toast-interactive'
);
assert.match(
  cleanStyle,
  /\.floating-toast-text\s*\{[^}]*flex:\s*1\s+1\s+160px[^}]*min-width:\s*0/s,
  'style.css must give .floating-toast-text a flexible basis with min-width: 0'
);
assert.match(
  cleanStyle,
  /\.floating-toast-actions\s*\{[^}]*flex-wrap:\s*wrap[^}]*max-width:\s*100%/s,
  'style.css must enable flex-wrap: wrap and max-width: 100% on .floating-toast-actions'
);
assert.match(
  cleanStyle,
  /\.floating-toast-action\s*\{[^}]*min-width:\s*var\(--target-min,\s*24px\)[^}]*min-height:\s*var\(--target-min,\s*24px\)/s,
  'style.css must set min-width and min-height to var(--target-min, 24px) on .floating-toast-action'
);

// 19. PII confirm modal short-viewport pane collapse prevention (scrolling body with non-shrinking panes)
assert.ok(
  !/#pii-confirm-modal\s+\.modal-card\s*\{[^}]*max-height\s*:/s.test(cleanModals),
  'modals.css #pii-confirm-modal .modal-card must not override the shared .modal-card max-height: calc(100dvh - 32px)'
);
assert.match(
  cleanModals,
  /\.pii-confirm-body\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0/s,
  'modals.css must set flex-shrink: 0 on .pii-confirm-body > * so sibling elements never shrink or clip'
);
assert.match(
  cleanModals,
  /\.pii-confirm-list\s*\{[^}]*flex-shrink:\s*0[^}]*max-height:\s*180px[^}]*overflow-y:\s*auto/s,
  'modals.css .pii-confirm-list must set flex-shrink: 0 while preserving max-height: 180px and overflow-y: auto'
);
assert.match(
  cleanModals,
  /\.pii-confirm-preview\s*\{[^}]*flex-shrink:\s*0[^}]*max-height:\s*160px[^}]*overflow-y:\s*auto/s,
  'modals.css .pii-confirm-preview must set flex-shrink: 0 while preserving max-height: 160px and overflow-y: auto'
);

// 20. Status overflow popover width bounds on narrow viewports (<= 520px and < 256px)
assert.match(
  cleanStyle,
  /\.status-overflow-popover\s*\{[^}]*min-width:\s*min\(240px,\s*calc\(100vw\s*-\s*16px\)\)[^}]*max-width:\s*min\(320px,\s*calc\(100vw\s*-\s*16px\)\)/s,
  'style.css .status-overflow-popover must bound min-width to min(240px, calc(100vw - 16px)) and max-width to min(320px, calc(100vw - 16px))'
);

// 22. Print modal dependent rules and .btn-primary:disabled live in modals.css in proper cascade order
{
  // Disabled primary button rules live in modals.css after .btn-primary:hover and reset hover text color
  const btnHoverIdx = cleanModals.search(/\.btn-primary:hover\s*\{/);
  const btnDisabledIdx = cleanModals.search(/\.btn-primary:disabled\s*\{/);
  const btnDisabledHoverIdx = cleanModals.search(/\.btn-primary:disabled:hover\s*\{/);
  assert.ok(btnHoverIdx >= 0 && btnDisabledIdx > btnHoverIdx, 'modals.css must define .btn-primary:disabled after .btn-primary:hover');
  assert.ok(btnDisabledHoverIdx > btnDisabledIdx, 'modals.css must define .btn-primary:disabled:hover after .btn-primary:disabled');
  assert.match(
    cleanModals,
    /\.btn-primary:disabled:hover\s*\{[^}]*background:\s*var\(--accent-color\)[^}]*color:\s*var\(--text-on-accent\)/s,
    'modals.css .btn-primary:disabled:hover must keep background: var(--accent-color) and color: var(--text-on-accent)'
  );
  assert.ok(!/\.btn-primary:disabled\b/.test(cleanStyle), 'style.css must not retain orphaned .btn-primary:disabled rules');

  // .print-footer must come after .modal-footer in modals.css so justify-content: flex-start wins
  const modalFooterIdx = cleanModals.search(/(?:^|\n)\.modal-footer\s*\{/);
  const printFooterIdx = cleanModals.search(/(?:^|\n)\.print-footer\s*\{/);
  assert.ok(modalFooterIdx >= 0 && printFooterIdx > modalFooterIdx, 'modals.css must define .print-footer after .modal-footer');
  assert.match(
    cleanModals,
    /\.print-footer\s*\{[^}]*justify-content:\s*flex-start/s,
    'modals.css .print-footer must set justify-content: flex-start'
  );
  assert.match(
    cleanModals,
    /\.print-spacer\s*\{[^}]*flex:\s*1/s,
    'modals.css .print-spacer must set flex: 1'
  );

  // @media (max-width: 760px) Print layout must come after .print-side in modals.css
  const printSideIdx = cleanModals.search(/(?:^|\n)\.print-side\s*\{/);
  const printMediaIdx = cleanModals.search(/@media\s*\(max-width:\s*760px\)\s*\{[^}]*\.print-body/);
  assert.ok(printSideIdx >= 0 && printMediaIdx > printSideIdx, 'modals.css must define @media (max-width: 760px) Print layout after .print-side');
  assert.match(
    cleanModals,
    /@media\s*\(max-width:\s*760px\)\s*\{[^}]*\.print-body\s*\{[^}]*flex-direction:\s*column[^}]*\}[^}]*\.print-side\s*\{[^}]*flex:\s*0\s+0\s+auto[^}]*border-left:\s*0[^}]*border-top:\s*1px\s+solid\s+var\(--border-color\)[^}]*max-height:\s*40%/s,
    'modals.css @media (max-width: 760px) must stack .print-body and restyle .print-side'
  );

  // @media (max-height: 420px) Print short-viewport reflow must come after @media (max-width: 760px)
  const printShortMediaIdx = cleanModals.search(/@media\s*\(max-height:\s*420px\)\s*\{\s*\.print-card\s*\{/);
  assert.ok(
    printShortMediaIdx > printMediaIdx,
    'modals.css must define @media (max-height: 420px) Print short-viewport reflow after @media (max-width: 760px)'
  );
  // Extract the exact @media (max-height: 420px) block for Print modal by balanced braces
  let depth = 0;
  let printShortBlockEnd = -1;
  for (let i = cleanModals.indexOf('{', printShortMediaIdx); i < cleanModals.length; i++) {
    if (cleanModals[i] === '{') depth++;
    else if (cleanModals[i] === '}') {
      depth--;
      if (depth === 0) {
        printShortBlockEnd = i + 1;
        break;
      }
    }
  }
  assert.ok(printShortBlockEnd > printShortMediaIdx, 'modals.css Print @media (max-height: 420px) block must have balanced braces');
  const printShortBlock = cleanModals.slice(printShortMediaIdx, printShortBlockEnd);
  assert.match(
    printShortBlock,
    /\.print-card\s*\{[^}]*height:\s*auto[^}]*max-height:\s*calc\(100vh\s*-\s*16px\)[^}]*max-height:\s*calc\(100dvh\s*-\s*16px\)[^}]*overflow-x:\s*hidden[^}]*overflow-y:\s*auto[^}]*scroll-padding-bottom:/s,
    'modals.css Print @media (max-height: 420px) must make .print-card a vertical scroll container with scroll-padding-bottom'
  );
  assert.match(
    printShortBlock,
    /\.print-body\s*\{[^}]*flex-direction:\s*column[^}]*flex:\s*0\s+0\s+auto[^}]*overflow:\s*visible/s,
    'modals.css Print @media (max-height: 420px) must stack .print-body with flex: 0 0 auto and overflow: visible'
  );
  assert.match(
    printShortBlock,
    /\.print-stage\s*\{[^}]*flex:\s*0\s+0\s+auto[^}]*min-height:\s*150px[^}]*overflow-y:\s*auto/s,
    'modals.css Print @media (max-height: 420px) must keep .print-stage non-collapsing with vertical scroll support'
  );
  assert.match(
    printShortBlock,
    /\.print-side\s*\{[^}]*flex:\s*0\s+0\s+auto[^}]*max-height:\s*none[^}]*overflow-y:\s*visible[^}]*border-left:\s*0[^}]*border-top:\s*1px\s+solid\s+var\(--border-color\)/s,
    'modals.css Print @media (max-height: 420px) must clear max-height: none and overflow-y: visible on .print-side'
  );
  assert.match(
    printShortBlock,
    /\.print-footer\s*\{[^}]*position:\s*sticky[^}]*bottom:\s*0[^}]*background:\s*var\(--sheet\)/s,
    'modals.css Print @media (max-height: 420px) must pin .print-footer as a sticky footer'
  );

  // Orphaned Print modal selectors must no longer live in style.css, while shared switch rules remain
  for (const sel of ['.print-hint', '.print-meta', '.print-summary', '.print-scope-note', '.print-footer', '.print-spacer']) {
    assert.ok(!cleanStyle.includes(sel), `style.css must not retain orphaned ${sel} rule`);
    assert.ok(cleanModals.includes(sel), `modals.css must define ${sel}`);
  }
  assert.ok(
    !/@media\s*\(max-width:\s*760px\)/.test(cleanStyle),
    'style.css must not retain orphaned @media (max-width: 760px) Print layout block'
  );
  assert.match(
    cleanStyle,
    /\.status-ai-track,\s*#settings-modal\s+input\[type="checkbox"\]::before,\s*\.print-switch-row\s*>\s*input\[type="checkbox"\]/s,
    'style.css must retain shared toggle switch rules for .status-ai-track'
  );
}

// 21. Pinned-tab horizontal inset tokens (--ov-inset-left / --ov-inset-right) and floating surface clearance
assert.match(
  cleanStyle,
  /(?:^|\n)body\s*\{[^}]*--ov-inset-left:\s*0px\s*;[^}]*--ov-inset-right:\s*0px\s*;/s,
  'style.css must define default --ov-inset-left: 0px and --ov-inset-right: 0px on body'
);
assert.match(
  cleanStyle,
  /body\.tabs-pinned:not\(\.tabs-top\):not\(\[data-view="preview"\]\)\s*\{[^}]*--ov-inset-left:\s*var\(--tab-open-w\)\s*;/s,
  'style.css must set --ov-inset-left to var(--tab-open-w) when vertical left tabs are pinned'
);
assert.match(
  cleanStyle,
  /body\.tabs-pinned:not\(\.tabs-top\)\[data-view="pair"\],\s*body\.tabs-pinned:not\(\.tabs-top\)\[data-view="agent"\]\s*\{[^}]*--ov-inset-right:\s*calc\(var\(--tab-open-w\)\s*\+\s*max\(var\(--tab-strip-gap-right\),\s*var\(--tab-scrollbar-w,\s*0px\)\)\)\s*;/s,
  'style.css must set --ov-inset-right when pinned right tabs are shown in pair and agent views'
);
assert.match(
  cleanStyle,
  /body\.tabs-top\[data-view="agent"\]\s*\{[^}]*--ov-inset-right:\s*calc\(var\(--tab-hit-w\)\s*\+\s*max\(var\(--tab-strip-gap-right\),\s*var\(--tab-scrollbar-w,\s*0px\)\)\)\s*;/s,
  'style.css must reserve --ov-inset-right for visible #tab-index-right in body.tabs-top[data-view="agent"]'
);
assert.match(
  cleanPanels,
  /\.find-replace-bar\s*\{[^}]*right:\s*calc\(var\(--ov-inset-right,\s*0px\)\s*\+\s*24px\)[^}]*max-width:\s*calc\(100%\s*-\s*var\(--ov-inset-left,\s*0px\)\s*-\s*var\(--ov-inset-right,\s*0px\)\s*-\s*32px\)/s,
  'panels.css must offset .find-replace-bar right by --ov-inset-right and clamp max-width by both horizontal insets'
);
assert.match(
  cleanPanels,
  /body\.tabs-pinned:not\(\.tabs-top\)\s+#workspace:not\(\[data-tabs="none"\]\)\s+\.find-replace-bar\s*\{[^}]*max-width:\s*calc\(100%\s*-\s*var\(--ov-inset-left,\s*0px\)\s*-\s*var\(--ov-inset-right,\s*0px\)\s*-\s*40px\)/s,
  'panels.css must constrain .find-replace-bar max-width by both horizontal insets when tabs are pinned (guarded by :not(.tabs-top))'
);
assert.match(
  cleanPanels,
  /body\.tabs-pinned:not\(\.tabs-top\)\s+#workspace:not\(\[data-tabs="none"\]\)\s+\.find-replace-bar\s+\.find-row,\s*body\.tabs-pinned:not\(\.tabs-top\)\s+#workspace:not\(\[data-tabs="none"\]\)\s+\.find-replace-bar\s+\.replace-row\s*\{[^}]*flex-wrap:\s*wrap/s,
  'panels.css must enable flex-wrap: wrap on .find-row and .replace-row when tabs are pinned (guarded by :not(.tabs-top))'
);
assert.match(
  cleanPanels,
  /body\.tabs-pinned:not\(\.tabs-top\)\s+#workspace:not\(\[data-tabs="none"\]\)\s+\.find-replace-bar\s+\.find-input-wrap\s*\{[^}]*min-width:\s*0/s,
  'panels.css must set min-width: 0 on .find-input-wrap when tabs are pinned (guarded by :not(.tabs-top))'
);
assert.match(
  cleanPanels,
  /\.inline-prompt-bar\s*\{[^}]*left:\s*var\(--ov-inset-left,\s*0px\)[^}]*right:\s*var\(--ov-inset-right,\s*0px\)[^}]*width:\s*min\(var\(--panel-width,\s*560px\),\s*calc\(100%\s*-\s*var\(--ov-inset-left,\s*0px\)\s*-\s*var\(--ov-inset-right,\s*0px\)\s*-\s*32px\)\)/s,
  'panels.css must offset and constrain .inline-prompt-bar by both --ov-inset-left and --ov-inset-right'
);
assert.match(
  cleanPanels,
  /\.voice-rescue-pill\s*\{[^}]*right:\s*calc\(var\(--ov-inset-right,\s*0px\)\s*\+\s*16px\)[^}]*max-width:\s*min\(640px,\s*calc\(100%\s*-\s*var\(--ov-inset-left,\s*0px\)\s*-\s*var\(--ov-inset-right,\s*0px\)\s*-\s*32px\)\)/s,
  'panels.css must offset .voice-rescue-pill right by --ov-inset-right and clamp max-width by both horizontal insets'
);
assert.match(
  cleanAgent,
  /\.agent-rename-floating\s*\{[^}]*right:\s*calc\(var\(--ov-inset-right,\s*0px\)\s*\+\s*16px\)[^}]*max-width:\s*calc\(100%\s*-\s*var\(--ov-inset-right,\s*0px\)\s*-\s*32px\)/s,
  'agent.css must offset .agent-rename-floating right by --ov-inset-right and clamp max-width'
);
assert.match(
  cleanAgent,
  /\.agent-launcher\s*\{[^}]*inset:\s*var\(--agent-top-inset,\s*66px\)\s+var\(--ov-inset-right,\s*0px\)\s+var\(--ov-inset-bottom,\s*24px\)\s+0\s*;/s,
  'agent.css must inset .agent-launcher right by var(--ov-inset-right, 0px)'
);
assert.match(
  cleanAgent,
  /\.agent-mermaid-overlay\s*\{[^}]*inset:\s*calc\(var\(--agent-top-inset,\s*66px\)\s*\+\s*6px\)\s+var\(--ov-inset-right,\s*0px\)\s+calc\(var\(--ov-inset-bottom,\s*24px\)\s*\+\s*8px\)\s+10px\s*;/s,
  'agent.css must inset .agent-mermaid-overlay right by var(--ov-inset-right, 0px)'
);
assert.match(
  cleanAgent,
  /body:not\(\.tabs-pinned\):not\(\.tabs-top\)\[data-view="agent"\]\s+\.agent-mermaid-bar\s*\{[^}]*padding-right:\s*calc\(var\(--tab-fill-w,\s*24px\)\s*\+\s*var\(--tab-strip-gap-right,\s*9px\)\s*\+\s*10px\)/s,
  'agent.css must retain .agent-mermaid-bar right padding only for unpinned side-tab Agent view'
);
assert.ok(
  !/body\.tabs-pinned:not\(\.tabs-top\)\[data-view="agent"\]\s+\.agent-mermaid-bar\s*\{[^}]*--tab-open-w/s.test(cleanAgent),
  'agent.css must not double-pad .agent-mermaid-bar with --tab-open-w when .agent-mermaid-overlay consumes --ov-inset-right'
);
assert.ok(
  !/body\.tabs-top\[data-view="agent"\]\s+\.agent-mermaid-bar\b/.test(cleanAgent),
  'agent.css must not double-pad .agent-mermaid-bar in body.tabs-top[data-view="agent"] when --ov-inset-right is applied'
);

// 22. Top tab mode (body.tabs-top) must never inherit side-rail body.tabs-pinned CSS or DOM state
for (const [name, content] of [
  ['style.css', cleanStyle],
  ['chrome.css', cleanChrome],
  ['panels.css', cleanPanels],
  ['agent.css', cleanAgent],
]) {
  const unguarded = content.match(/body\.tabs-pinned(?!:not\(\.tabs-top\))/g);
  assert.strictEqual(
    unguarded,
    null,
    `${name} must guard all body.tabs-pinned selectors with :not(.tabs-top) (found ${unguarded ? unguarded.length : 0} unguarded)`
  );
}
const appJs = readFileSync(path.join(repoRoot, 'frontend/js/app.js'), 'utf8');
assert.match(
  appJs,
  /function applyTabBarTop\(\)\s*\{[\s\S]*?document\.body\.classList\.toggle\('tabs-top',\s*on\);[\s\S]*?document\.body\.classList\.toggle\('tabs-pinned',\s*isTabsPinned\s*&&\s*!on\);/,
  'applyTabBarTop() must suppress body.tabs-pinned when top tab mode is active'
);
assert.match(
  appJs,
  /function setPinTabs\(pinned\)\s*\{[\s\S]*?const isTopBar\s*=\s*!!\(config\.general\s*&&\s*config\.general\.tabBarTop\);[\s\S]*?document\.body\.classList\.toggle\('tabs-pinned',\s*isTabsPinned\s*&&\s*!isTopBar\);/,
  'setPinTabs() must suppress body.tabs-pinned when top tab mode is active'
);

// 23. Pinned-tab horizontal offsets and top-overlay vertical coordination for voice bars (.voice-inline-banner and .voice-recovery-bar)
assert.match(
  cleanPanels,
  /body\.tabs-pinned:not\(\.tabs-top\)\s+#workspace:not\(\[data-tabs="none"\]\)\s+\.voice-inline-banner\s*\{[^}]*left:\s*var\(--tab-open-w\)/s,
  'panels.css must offset .voice-inline-banner by var(--tab-open-w) when tabs are pinned (guarded by :not(.tabs-top))'
);
assert.match(
  cleanPanels,
  /\.voice-recovery-bar\s*\{[^}]*top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*var\(--ov-voice-banner-h,\s*0px\)\s*\+\s*8px\)[^}]*left:\s*0[^}]*right:\s*0[^}]*margin:\s*0\s+auto/s,
  'panels.css must stack .voice-recovery-bar using --ov-voice-banner-h and center via left/right/margin'
);
assert.match(
  cleanPanels,
  /body\.tabs-pinned:not\(\.tabs-top\)\s+#workspace:not\(\[data-tabs="none"\]\)\s+\.voice-recovery-bar\s*\{[^}]*left:\s*var\(--tab-open-w\)[^}]*right:\s*0[^}]*width:\s*min\(720px,\s*calc\(100%\s*-\s*var\(--tab-open-w\)\s*-\s*32px\)\)/s,
  'panels.css must offset and center .voice-recovery-bar by var(--tab-open-w) when tabs are pinned (guarded by :not(.tabs-top))'
);
assert.match(
  cleanChrome,
  /\.find-replace-bar\s*\{[^}]*top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*var\(--target-min\)\s*\+\s*12px\s*\+\s*var\(--ov-top-banner-h,\s*0px\)\)/s,
  'chrome.css must offset .find-replace-bar by var(--ov-top-banner-h, 0px)'
);
assert.match(
  cleanChrome,
  /\.inline-prompt-bar:not\(\.panel-dock-bottom\)\s*\{[^}]*top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*var\(--panel-top,\s*16px\)\s*\+\s*var\(--ov-top-banner-h,\s*0px\)\)/s,
  'chrome.css must offset top-docked .inline-prompt-bar:not(.panel-dock-bottom) by var(--ov-top-banner-h, 0px)'
);
assert.match(
  cleanChrome,
  /\.inline-prompt-bar\.panel-dock-bottom\s*\{[^}]*top:\s*auto[^}]*bottom:\s*calc\(var\(--ov-live-bottom,\s*var\(--ov-bottom\)\)\s*\+\s*var\(--panel-top,\s*16px\)\)/s,
  'chrome.css must leave bottom-docked .inline-prompt-bar.panel-dock-bottom unchanged'
);
assert.match(
  cleanPanels,
  /body\.zen-mode\s+\.voice-recovery-bar\s*\{[^}]*top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*var\(--ov-live-top,\s*0px\)\s*\+\s*var\(--ov-voice-banner-h,\s*0px\)\s*\+\s*8px\)/s,
  'panels.css must stack body.zen-mode .voice-recovery-bar using --ov-live-top and --ov-voice-banner-h + 8px'
);
assert.match(
  cleanChrome,
  /body\.zen-mode\s+\.find-replace-bar\s*\{[^}]*top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*var\(--ov-live-top,\s*0px\)\s*\+\s*var\(--target-min\)\s*\+\s*12px\s*\+\s*var\(--ov-top-banner-h,\s*0px\)\)/s,
  'chrome.css must offset body.zen-mode .find-replace-bar by var(--ov-top-banner-h, 0px)'
);
assert.match(
  cleanChrome,
  /body\.zen-mode\s+\.inline-prompt-bar:not\(\.panel-dock-bottom\)\s*\{[^}]*top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*var\(--ov-live-top,\s*0px\)\s*\+\s*var\(--panel-top,\s*16px\)\s*\+\s*var\(--ov-top-banner-h,\s*0px\)\)/s,
  'chrome.css must offset body.zen-mode .inline-prompt-bar:not(.panel-dock-bottom) by var(--ov-top-banner-h, 0px)'
);
assert.match(
  cleanChrome,
  /body\.zen-mode\[data-view="side"\]\s+\.inline-prompt-bar:not\(\.panel-dock-bottom\),\s*body\.zen-mode\[data-view="pair"\]\s+\.inline-prompt-bar:not\(\.panel-dock-bottom\),\s*body\.zen-mode\[data-view="agent"\]\s+\.inline-prompt-bar:not\(\.panel-dock-bottom\)\s*\{[^}]*top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*var\(--ov-live-top,\s*0px\)\s*\+\s*var\(--pane-band-h,\s*28px\)\s*\+\s*8px\s*\+\s*var\(--ov-top-banner-h,\s*0px\)\)/s,
  'chrome.css must offset Zen split/pair/agent .inline-prompt-bar:not(.panel-dock-bottom) by var(--ov-top-banner-h, 0px)'
);

// 24. Agent launcher vertical scrolling, safe centering, and narrow-card word wrapping
assert.ok(
  !/\.agent-launcher\s*\{[^}]*align-items:\s*center\b/s.test(cleanAgent),
  'agent.css .agent-launcher must not use unsafe align-items: center (clips top overflow on compact viewports)'
);
assert.match(
  cleanAgent,
  /\.agent-launcher\s*\{[^}]*align-items:\s*flex-start[^}]*overflow-y:\s*auto[^}]*overscroll-behavior:\s*contain/s,
  'agent.css .agent-launcher must set align-items: flex-start, overflow-y: auto, and overscroll-behavior: contain'
);
assert.match(
  cleanAgent,
  /\.agent-launcher-card\s*\{[^}]*margin:\s*auto\s+0\s*;/s,
  'agent.css .agent-launcher-card must set margin: auto 0 for safe vertical centering'
);
assert.ok(
  !/\.agent-dir-empty-detail\s*\{[^}]*word-break:\s*break-all/s.test(cleanAgent),
  'agent.css .agent-dir-empty-detail must not use word-break: break-all'
);
assert.match(
  cleanAgent,
  /\.agent-dir-empty-detail\s*\{[^}]*overflow-wrap:\s*anywhere/s,
  'agent.css .agent-dir-empty-detail must use overflow-wrap: anywhere'
);

// 25. Pinned-tab width clamp above 520px and narrow-viewport (<= 520px) overlay collapse (WCAG 2.2 SC 1.4.10 / SC 2.4.11)
assert.match(
  cleanStyle,
  /body\.tabs-pinned:not\(\.tabs-top\)\s*\{[^}]*--tab-open-w:\s*max\(96px,\s*min\(var\(--tab-pinned-w,\s*200px\),\s*calc\(100vw\s*-\s*320px\)\)\)\s*;/s,
  'style.css must clamp --tab-open-w on body.tabs-pinned:not(.tabs-top) using max() and min() to preserve workspace width'
);
assert.match(
  cleanStyle,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?body\.tabs-pinned:not\(\.tabs-top\)\s*\{[^}]*--tab-open-w:\s*min\(var\(--tab-pinned-w,\s*200px\),\s*calc\(100vw\s*-\s*16px\)\)[\s\S]*?body\.tabs-pinned:not\(\.tabs-top\)\s+\.tab-index\s*\{[^}]*width:\s*var\(--tab-hit-w\)\s*!important[\s\S]*?body\.tabs-pinned:not\(\.tabs-top\)\s+#tab-index-left\s+\.tab-index-resizer\s*\{[^}]*display:\s*none[\s\S]*?body\.tabs-pinned:not\(\.tabs-top\)\s+#workspace\s+#editor-pane\s*\{[^}]*padding-left:\s*calc\(var\(--tab-strip-w\)\s*-\s*2px\)\s*!important[\s\S]*?body\.tabs-pinned:not\(\.tabs-top\)\s+#header\s+#header-title\s*\{[^}]*margin-left:\s*calc\(var\(--tab-strip-w\)\s*\+\s*8px\)\s*!important/s,
  'style.css must collapse pinned tabs to the overlay rail, hide #tab-index-resizer, and reset editor/header offsets below 520px'
);
assert.match(
  cleanPanels,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?body\.tabs-pinned:not\(\.tabs-top\)\s+#workspace:not\(\[data-tabs="none"\]\)\s+\.find-replace-bar\s*\{[^}]*left:\s*8px[^}]*right:\s*8px[^}]*max-width:\s*calc\(100%\s*-\s*16px\)/s,
  'panels.css must reset pinned .find-replace-bar bounds below 520px'
);
assert.match(
  cleanPanels,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?body\.tabs-pinned:not\(\.tabs-top\)\s+#workspace:not\(\[data-tabs="none"\]\)\s+\.inline-prompt-bar\s*\{[^}]*left:\s*0[^}]*right:\s*0[^}]*width:\s*min\(var\(--panel-width,\s*560px\),\s*calc\(100%\s*-\s*16px\)\)[\s\S]*?\.inline-prompt-row\s*\{[^}]*flex-wrap:\s*wrap[^}]*height:\s*auto[\s\S]*?#inline-prompt-input\s*\{[^}]*min-width:\s*0/s,
  'panels.css must reset pinned .inline-prompt-bar bounds and wrap .inline-prompt-row with min-width: 0 on #inline-prompt-input below 520px'
);
assert.match(
  cleanPanels,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?body\.tabs-pinned:not\(\.tabs-top\)\s+#workspace:not\(\[data-tabs="none"\]\)\s+\.voice-inline-banner\s*\{[^}]*left:\s*0[\s\S]*?body\.tabs-pinned:not\(\.tabs-top\)\s+#workspace:not\(\[data-tabs="none"\]\)\s+\.voice-recovery-bar\s*\{[^}]*left:\s*0/s,
  'panels.css must reset pinned voice banner and recovery bar offsets below 520px'
);
assert.match(
  cleanChrome,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?body\.tabs-pinned:not\(\.tabs-top\)\[data-view="pair"\]\s+\.pane-header\s*\{[^}]*right:\s*calc\(max\(var\(--tab-strip-gap-right\),\s*var\(--tab-scrollbar-w,\s*0px\)\)\s*\+\s*var\(--tab-hit-w\)\s*\+\s*10px\)/s,
  'chrome.css must reset pinned pair-view .pane-header offset below 520px'
);
assert.match(
  cleanAgent,
  /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?body\.tabs-pinned:not\(\.tabs-top\)\[data-view="agent"\]\s+\.secondary-agent-pane\s*\{[^}]*padding-right:\s*0[\s\S]*?body\.tabs-pinned:not\(\.tabs-top\)\[data-view="agent"\]\s+\.agent-mermaid-bar\s*\{[^}]*padding-right:\s*calc\(var\(--tab-fill-w,\s*24px\)\s*\+\s*var\(--tab-strip-gap-right,\s*9px\)\s*\+\s*10px\)/s,
  'agent.css must reset pinned .secondary-agent-pane and .agent-mermaid-bar offsets below 520px'
);

console.log('PASS: shared target-size tokens, Safari 15.6 compatibility, and responsive overflow/reflow breakpoints verified.');
