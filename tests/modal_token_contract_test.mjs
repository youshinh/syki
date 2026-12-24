// Unit tests for frontend.modal_tokens in evals/checks/static_contract.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkModalTokenContract,
  collectDefinedCssCustomProperties,
  findModalButtonCursorViolations,
  findRadiusFallbackViolations,
  findUndefinedCssVarsInCss,
  parseRadiusTokens,
  runStaticChecks,
} from '../evals/checks/static_contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

const SAMPLE_TOKENS_CSS = `
:root {
  --radius-sm: 4px;
  --radius-md: 6px;
  --radius-lg: 10px;
  --radius-pill: 999px;
  --target-min: 24px;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
body.dark-theme {
  --sheet: #252526;
  --border-color: rgba(255, 255, 255, 0.4);
}
`;

// 1. Repository passes frontend.modal_tokens and runStaticChecks includes it.
{
  const res = checkModalTokenContract(REPO_ROOT);
  assert.equal(res.ok, true, `checkModalTokenContract failed: ${res.detail}`);
  assert.equal(res.status, 'pass');

  const all = runStaticChecks(REPO_ROOT);
  assert.ok('frontend.modal_tokens' in all.checks, 'runStaticChecks must include frontend.modal_tokens');
  assert.equal(all.checks['frontend.modal_tokens'].ok, true);
}

// 2. Radius token parsing enforces all required --radius-* tokens.
{
  const good = parseRadiusTokens(SAMPLE_TOKENS_CSS);
  assert.deepEqual(good.errors, []);
  assert.equal(good.tokens.get('--radius-sm'), '4px');
  assert.equal(good.tokens.get('--radius-md'), '6px');
  assert.equal(good.tokens.get('--radius-lg'), '10px');
  assert.equal(good.tokens.get('--radius-pill'), '999px');

  const missing = parseRadiusTokens(':root { --radius-sm: 4px; }');
  assert.equal(missing.errors.length, 3, `expected 3 missing radius token errors, got: ${missing.errors}`);
}

// 3. Modal/floating-bar button cursor scanner flags cursor: auto on buttons, ignores inputs and comments.
{
  const css = `
    /* .modal-card button { cursor: auto; } */
    .modal-card input,
    .modal-card textarea {
      cursor: auto;
    }
    .modal-card button:not(:disabled),
    .quick-pick-modal button:not(:disabled) {
      cursor: pointer;
    }
    .inline-prompt-bar button,
    .quick-pick-modal button,
    .modal-card button {
      cursor: auto;
    }
  `;
  const hits = findModalButtonCursorViolations(css, 'frontend/css/style.css');
  assert.equal(hits.length, 1, `expected 1 cursor violation rule, got: ${hits.join('; ')}`);
  assert.match(hits[0], /\.inline-prompt-bar button/);
  assert.match(hits[0], /\.quick-pick-modal button/);
  assert.match(hits[0], /\.modal-card button/);
}

// 4. Radius fallback scanner catches mismatched fallbacks and accepts exact matches or bare var(--radius-*).
{
  const { tokens } = parseRadiusTokens(SAMPLE_TOKENS_CSS);
  const css = `
    /* border-radius: var(--radius-md, 8px); */
    .good-a { border-radius: var(--radius-md); }
    .good-b { border-radius: var(--radius-md, 6px); }
    .good-c { border-radius: var(--radius-sm, 4px); }
    .bad-a { border-radius: var(--radius-md, 8px); }
    .bad-b { border-radius: var(--radius-lg, 8px); }
  `;
  const hits = findRadiusFallbackViolations(css, tokens, 'frontend/css/modals.css');
  assert.equal(hits.length, 2, `expected 2 radius fallback violations, got: ${hits.join('; ')}`);
  assert.ok(hits.some((h) => h.includes('--radius-md') && h.includes('8px')));
  assert.ok(hits.some((h) => h.includes('--radius-lg') && h.includes('8px')));
}

// 5. Undefined custom property scanner catches undefined var(--...) in modals.css.
{
  const defined = collectDefinedCssCustomProperties([SAMPLE_TOKENS_CSS]);
  const css = `
    /* color: var(--commented-out-var); */
    .ok-card {
      background: var(--sheet);
      border: 1px solid var(--border-color);
      border-radius: var(--radius-lg);
      font-family: var(--font-mono, monospace);
    }
    .bad-card {
      background: var(--undefined-surface, #000);
      color: var(--missing-ink);
    }
  `;
  const hits = findUndefinedCssVarsInCss(css, defined, 'frontend/css/modals.css');
  assert.equal(hits.length, 2, `expected 2 undefined var violations, got: ${hits.join('; ')}`);
  assert.ok(hits.some((h) => h.includes('--undefined-surface')));
  assert.ok(hits.some((h) => h.includes('--missing-ink')));
}

// 6. Synthetic repo test: missing --font-mono, broken button cursor, mismatched fallback, and undefined var all fail.
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-modal-tokens-'));
  try {
    const cssDir = path.join(tmpRoot, 'frontend', 'css');
    fs.mkdirSync(cssDir, { recursive: true });
    fs.writeFileSync(
      path.join(cssDir, 'tokens.css'),
      `
        :root {
          --radius-sm: 4px;
          --radius-md: 6px;
          --radius-lg: 10px;
          --radius-pill: 999px;
        }
      `,
    );
    fs.writeFileSync(
      path.join(cssDir, 'style.css'),
      `
        .modal-card button { cursor: auto; }
      `,
    );
    fs.writeFileSync(
      path.join(cssDir, 'modals.css'),
      `
        .bad-modal {
          border-radius: var(--radius-md, 8px);
          color: var(--nonexistent-token);
        }
      `,
    );
    const res = checkModalTokenContract(tmpRoot);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'fail');
    assert.match(res.detail, /--font-mono/);
    assert.match(res.detail, /\.modal-card button/);
    assert.match(res.detail, /mismatched fallback for --radius-md/);
    assert.match(res.detail, /--nonexistent-token/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// 7. Shared modal chrome spacing tokens, footer wrapping, button height parity, and DOM button order.
{
  const tokensCss = fs.readFileSync(path.join(REPO_ROOT, 'frontend/css/tokens.css'), 'utf8');
  const styleCss = fs.readFileSync(path.join(REPO_ROOT, 'frontend/css/style.css'), 'utf8');
  const modalsCss = fs.readFileSync(path.join(REPO_ROOT, 'frontend/css/modals.css'), 'utf8');
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'frontend/js/app.js'), 'utf8');

  assert.match(tokensCss, /--modal-pad-x:\s*18px\s*;/);
  assert.match(tokensCss, /--modal-pad-y:\s*18px\s*;/);
  assert.match(tokensCss, /--modal-header-pad-y:\s*12px\s*;/);
  assert.match(tokensCss, /--modal-close-inset:\s*7px\s*;/);

  assert.match(
    modalsCss,
    /(?:^|\n)\.modal-header\s*\{[^}]*padding:\s*var\(--modal-header-pad-y\)\s+var\(--modal-pad-x\)\s*;/s,
    '.modal-header must use symmetric padding with --modal-header-pad-y and --modal-pad-x',
  );
  assert.match(
    modalsCss,
    /(?:^|\n)\.modal-header\s*>\s*\.modal-close\s*\{[^}]*margin-right:\s*calc\(-1\s*\*\s*var\(--modal-close-inset\)\)\s*;/s,
    '.modal-header > .modal-close must apply optical right inset via negative --modal-close-inset margin',
  );
  assert.match(
    modalsCss,
    /\.modal-body\s*\{[^}]*padding:\s*var\(--modal-pad-y\)\s+var\(--modal-pad-x\)/s,
    '.modal-body must use --modal-pad-y and --modal-pad-x',
  );
  assert.match(
    modalsCss,
    /\.modal-footer\s*\{[^}]*align-items:\s*center[^}]*flex-wrap:\s*wrap[^}]*padding:\s*var\(--modal-header-pad-y\)\s+var\(--modal-pad-x\)/s,
    '.modal-footer must set align-items: center, flex-wrap: wrap, and token padding',
  );
  assert.match(
    modalsCss,
    /\.btn-primary\s*\{[^}]*border:\s*1px\s+solid\s+transparent/s,
    '.btn-primary must use border: 1px solid transparent for intrinsic height parity with .btn-secondary',
  );
  assert.match(
    modalsCss,
    /#about-body\s*\{[^}]*padding:\s*16px\s+var\(--modal-pad-x\)\s+var\(--modal-pad-y\)/s,
    '#about-body must align bottom padding with #settings-modal via --modal-pad-y',
  );
  assert.match(
    modalsCss,
    /#about-modal\s+\.modal-footer\s*\{[^}]*min-height:\s*56px[^}]*height:\s*auto[^}]*padding:\s*10px\s+var\(--modal-pad-x\)/s,
    '#about-modal .modal-footer must use min-height: 56px, height: auto, and token horizontal padding',
  );
  assert.match(
    modalsCss,
    /@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*?#settings-modal,\s*#about-modal\s*\{[^}]*--modal-pad-x:\s*14px[^}]*--modal-pad-y:\s*18px/s,
    'modals.css must override panel modal spacing tokens below 640px for both #settings-modal and #about-modal',
  );
  assert.ok(
    !/#confirm-modal\.confirm-save-failure[^{]*\{[^}]*\border:\s*\d+/s.test(modalsCss) &&
      !/#confirm-modal\.confirm-save-failure[^{]*\{[^}]*\border:\s*\d+/s.test(styleCss),
    '#confirm-modal.confirm-save-failure must not use CSS order rules',
  );
  assert.ok(
    !/modal-header-actions/.test(appJs),
    'openAiActivityLogModal must not place actions in .modal-header-actions',
  );
}

console.log('modal_token_contract_test.mjs: all assertions passed');
