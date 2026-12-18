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

console.log('modal_token_contract_test.mjs: all assertions passed');
