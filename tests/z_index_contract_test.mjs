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
  --z-modal: 1000;
  --z-popover: 2000;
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
  assert.equal(good.tokens.get('--z-critical'), 10000);

  const inverted = parseZIndexTokens(`
    :root {
      --z-chrome: 100;
      --z-floating: 250;
      --z-modal: 2000;
      --z-popover: 1000;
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
    'var(--z-chrome)', 'var(--z-floating)', 'var(--z-modal)',
    'var(--z-popover)', 'var(--z-popover, 2000)', 'var(--z-toast)', 'var(--z-critical)',
    'calc(var(--z-chrome) + 1)', 'calc(var(--z-chrome) + 50)', 'calc(var(--z-popover) + 10)',
  ]) {
    const res = evaluateZIndexValue(okVal, tokens);
    assert.equal(res.ok, true, `expected "${okVal}" to pass, got: ${res.reason}`);
  }

  for (const badVal of [
    '50', '60', '65', '101', '1200', '9999', '10020',
    'var(--z-unknown)', 'var(--z-popover, 1500)',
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
      `,
    );
    const res = checkZIndexTokenContract(tmpRoot);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'fail');
    assert.match(res.detail, /\.modal-backdrop/);
    assert.match(res.detail, /\.help-menu/);
    assert.match(res.detail, /\.find-replace-bar/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

console.log('z_index_contract_test.mjs: all assertions passed');
