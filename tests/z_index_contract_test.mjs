// Unit tests for frontend.z_index_tokens in evals/checks/static_contract.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkZIndexTokenContract,
  evaluateZIndexValue,
  findZIndexViolationsInCss,
  findZIndexViolationsInJs,
  parseZIndexTokens,
  runStaticChecks,
} from '../evals/checks/static_contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

const SAMPLE_TOKENS_CSS = `
:root {
  --z-chrome: 100;
  --z-floating: 250;
  --z-popover: 500;
  --z-modal: 1000;
  --z-toast: 9500;
  --z-critical: 10000;
}
`;

// 1. Repository passes frontend.z_index_tokens and runStaticChecks includes it.
{
  const res = checkZIndexTokenContract(REPO_ROOT);
  assert.equal(res.ok, true, `checkZIndexTokenContract failed: ${res.detail}`);
  assert.equal(res.status, 'pass');

  const all = runStaticChecks(REPO_ROOT);
  assert.ok('frontend.z_index_tokens' in all.checks, 'runStaticChecks must include frontend.z_index_tokens');
  assert.equal(all.checks['frontend.z_index_tokens'].ok, true);
}

// 2. Token parsing enforces presence and strict ascending order.
{
  const good = parseZIndexTokens(SAMPLE_TOKENS_CSS);
  assert.deepEqual(good.errors, []);
  assert.equal(good.tokens.get('--z-chrome'), 100);
  assert.equal(good.tokens.get('--z-popover'), 500);
  assert.equal(good.tokens.get('--z-modal'), 1000);
  assert.ok(good.tokens.get('--z-popover') < good.tokens.get('--z-modal'), '--z-popover must sit strictly below --z-modal');
  assert.equal(good.tokens.get('--z-critical'), 10000);

  const inverted = parseZIndexTokens(`
    :root {
      --z-chrome: 100;
      --z-floating: 250;
      --z-popover: 2000;
      --z-modal: 1000;
      --z-toast: 9500;
      --z-critical: 10000;
    }
  `);
  assert.ok(inverted.errors.some((e) => /tier inversion/i.test(e)), `expected inversion error, got: ${inverted.errors}`);
}

// 3. Value evaluator accepts local integers (< 50), valid token refs, and small positive intra-tier calc().
{
  const { tokens } = parseZIndexTokens(SAMPLE_TOKENS_CSS);
  for (const okVal of [
    '-1', '0', '1', '35', '49', 'auto', 'inherit',
    'var(--z-chrome)', 'var(--z-floating)', 'var(--z-popover)',
    'var(--z-popover, 500)', 'var(--z-modal)', 'var(--z-toast)', 'var(--z-critical)',
    'calc(var(--z-chrome) + 1)', 'calc(var(--z-floating) + 50)', 'calc(var(--z-popover) + 10)',
  ]) {
    const res = evaluateZIndexValue(okVal, tokens);
    assert.equal(res.ok, true, `expected "${okVal}" to pass, got: ${res.reason}`);
  }

  for (const badVal of [
    '50', '60', '65', '101', '1200', '9999', '10020',
    'var(--z-unknown)', 'var(--z-popover, 2000)',
    'calc(var(--z-popover) - 500)',
    'calc(var(--z-popover) + 500)',
    'calc(var(--z-modal) + 1000)',
    'calc(100 + 50)',
  ]) {
    const res = evaluateZIndexValue(badVal, tokens);
    assert.equal(res.ok, false, `expected "${badVal}" to be rejected`);
  }
}

// 4. CSS scanner catches hardcoded global z-index and disallowed calc(), ignores comments and local values.
{
  const { tokens } = parseZIndexTokens(SAMPLE_TOKENS_CSS);
  const badCss = `
    /* z-index: 9999; calc(var(--z-popover) - 500); */
    .local-layer { z-index: 20; }
    .find-bar { z-index: 60; }
    .encoding-pop { z-index: 1200; }
    .help-menu { z-index: calc(var(--z-popover) - 500); }
    .quick-pick { z-index: calc(var(--z-popover) + 500); }
  `;
  const hits = findZIndexViolationsInCss(badCss, tokens, 'frontend/css/bad.css');
  assert.equal(hits.length, 4, `expected 4 violations, got: ${hits.join('; ')}`);
  assert.ok(hits.some((h) => h.includes('60')));
  assert.ok(hits.some((h) => h.includes('1200')));
  assert.ok(hits.some((h) => h.includes('negative calc()')));
  assert.ok(hits.some((h) => h.includes('+500')));
}

// 5. JS scanner catches hardcoded inline CSS z-index and .style.zIndex assignments, ignores comments and token refs.
{
  const { tokens } = parseZIndexTokens(SAMPLE_TOKENS_CSS);
  const sampleJs = `
    // z-index: 9999; overlay.style.zIndex = '10020';
    const okCss = '.tip{position:fixed;z-index:var(--z-popover);}.layer{z-index:1;}';
    overlay.style.zIndex = 'var(--z-modal)';
    const badCss = '.bad-tip{position:fixed;z-index:9999;}';
    modal.style.zIndex = '10020';
    banner.style.zIndex = 500;
  `;
  const hits = findZIndexViolationsInJs(sampleJs, tokens, 'frontend/js/sample.js');
  assert.equal(hits.length, 3, `expected 3 JS violations, got: ${hits.join('; ')}`);
  assert.ok(hits.some((h) => h.includes('9999')));
  assert.ok(hits.some((h) => h.includes('10020')));
  assert.ok(hits.some((h) => h.includes('500')));
}

// 6. Synthetic repo test: tier inversion (e.g. .modal-backdrop on --z-popover, .help-menu on --z-modal) fails.
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-zindex-'));
  try {
    const cssDir = path.join(tmpRoot, 'frontend', 'css');
    const jsDir = path.join(tmpRoot, 'frontend', 'js');
    fs.mkdirSync(cssDir, { recursive: true });
    fs.mkdirSync(jsDir, { recursive: true });
    fs.writeFileSync(path.join(cssDir, 'tokens.css'), SAMPLE_TOKENS_CSS);
    fs.writeFileSync(
      path.join(cssDir, 'style.css'),
      `
        .modal-backdrop { z-index: var(--z-popover); }
        .help-menu { z-index: var(--z-modal); }
        .find-replace-bar { z-index: var(--z-chrome); }
        .immersive-exit { z-index: var(--z-toast); }
      `,
    );
    const res = checkZIndexTokenContract(tmpRoot);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'fail');
    assert.match(res.detail, /\.modal-backdrop/);
    assert.match(res.detail, /\.help-menu/);
    assert.match(res.detail, /\.find-replace-bar/);
    assert.match(res.detail, /\.immersive-exit/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// 7. Real repo checks: skip-link > --z-floating, plugin panel host & immersive-exit on --z-floating, and top-tab overlays anchor to --ov-inset-top.
{
  const tokensCss = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'css', 'tokens.css'), 'utf8');
  const chromeCss = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'css', 'chrome.css'), 'utf8');
  const panelsCss = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'css', 'panels.css'), 'utf8');
  const { tokens } = parseZIndexTokens(tokensCss);

  assert.ok(tokens.get('--z-popover') < tokens.get('--z-modal'), 'repo --z-popover must be < --z-modal');
  assert.ok(tokens.get('--z-floating') < tokens.get('--z-modal'), 'repo --z-floating must be < --z-modal');
  assert.match(chromeCss, /\.skip-link:focus-visible\s*\{[^}]*z-index:\s*calc\(var\(--z-floating\)\s*\+\s*50\)/);
  assert.match(chromeCss, /\.preview-print-btn\s*\{[^}]*top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*5px\)/);
  assert.match(chromeCss, /\.find-replace-bar\s*\{[^}]*top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*var\(--target-min\)\s*\+\s*12px\s*\+\s*var\(--ov-top-banner-h,\s*0px\)\)/);
  assert.match(chromeCss, /\.inline-prompt-bar\s*\{[^}]*top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*var\(--panel-top,\s*16px\)\)/);
  assert.match(chromeCss, /--panel-modal-top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*15px\)/);
  assert.match(chromeCss, /:root\s*\{[^}]*--ov-find-bar-h:\s*0px;/s);
  assert.match(panelsCss, /\.voice-inline-banner\s*\{[^}]*top:\s*var\(--ov-inset-top,\s*var\(--ov-top\)\)/);
  assert.match(panelsCss, /\.voice-recovery-bar\s*\{[^}]*top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*var\(--ov-voice-banner-h,\s*0px\)\s*\+\s*8px\)/);
  assert.match(chromeCss, /body\.zen-mode\s+\.find-replace-bar\s*\{[^}]*top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*var\(--ov-live-top,\s*0px\)\s*\+\s*var\(--target-min\)\s*\+\s*12px\s*\+\s*var\(--ov-top-banner-h,\s*0px\)\)/);
  assert.match(chromeCss, /body\.zen-mode\s+\.inline-prompt-bar:not\(\.panel-dock-bottom\)\s*\{[^}]*top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*var\(--ov-live-top,\s*0px\)\s*\+\s*var\(--panel-top,\s*16px\)\s*\+\s*var\(--ov-top-banner-h,\s*0px\)\)/);
  assert.match(chromeCss, /body\.zen-mode\[data-view="side"\]\s+\.inline-prompt-bar:not\(\.panel-dock-bottom\),\s*body\.zen-mode\[data-view="pair"\]\s+\.inline-prompt-bar:not\(\.panel-dock-bottom\),\s*body\.zen-mode\[data-view="agent"\]\s+\.inline-prompt-bar:not\(\.panel-dock-bottom\)\s*\{[^}]*top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*var\(--ov-live-top,\s*0px\)\s*\+\s*var\(--pane-band-h,\s*28px\)\s*\+\s*8px\s*\+\s*var\(--ov-top-banner-h,\s*0px\)\)/);
  assert.match(panelsCss, /body\.zen-mode\s+\.voice-recovery-bar\s*\{[^}]*top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*var\(--ov-live-top,\s*0px\)\s*\+\s*var\(--ov-voice-banner-h,\s*0px\)\s*\+\s*8px\)/);
  assert.match(panelsCss, /\.syki-plugin-panel-host\s*\{[^}]*position:\s*fixed[^}]*z-index:\s*var\(--z-floating\)/s);
  assert.match(panelsCss, /\.syki-plugin-panel-host\s*\{[^}]*top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*var\(--ov-top-banner-h,\s*0px\)\s*\+\s*var\(--ov-find-bar-h,\s*0px\)\s*\+\s*8px\)[^}]*max-height:\s*calc\(100vh\s*-\s*var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*-\s*var\(--ov-top-banner-h,\s*0px\)\s*-\s*var\(--ov-find-bar-h,\s*0px\)\s*-\s*var\(--ov-inset-bottom,\s*var\(--ov-bottom\)\)\s*-\s*16px\)/s);
  assert.match(panelsCss, /body\.zen-mode\s+\.syki-plugin-panel-host\s*\{[^}]*top:\s*calc\(var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*\+\s*var\(--ov-live-top,\s*0px\)\s*\+\s*var\(--ov-top-banner-h,\s*0px\)\s*\+\s*var\(--ov-find-bar-h,\s*0px\)\s*\+\s*8px\)[^}]*max-height:\s*calc\(100vh\s*-\s*var\(--ov-inset-top,\s*var\(--ov-top\)\)\s*-\s*var\(--ov-live-top,\s*0px\)\s*-\s*var\(--ov-top-banner-h,\s*0px\)\s*-\s*var\(--ov-find-bar-h,\s*0px\)\s*-\s*var\(--ov-inset-bottom,\s*var\(--ov-bottom\)\)\s*-\s*16px\)/s);
  assert.match(panelsCss, /\.immersive-exit\s*\{[^}]*position:\s*fixed[^}]*z-index:\s*var\(--z-floating\)/s);
}

console.log('z_index_contract_test.mjs: all assertions passed');
