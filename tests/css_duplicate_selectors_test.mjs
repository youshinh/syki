// Unit tests for frontend.css_duplicate_selectors in evals/checks/static_contract.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkCssDuplicateSelectors,
  findDuplicateCssSelectors,
  runStaticChecks,
} from '../evals/checks/static_contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

// 1. Repository frontend/css/style.css passes frontend.css_duplicate_selectors.
{
  const res = checkCssDuplicateSelectors(REPO_ROOT);
  assert.equal(res.ok, true, `checkCssDuplicateSelectors failed: ${res.detail}`);
  assert.equal(res.status, 'pass');

  const all = runStaticChecks(REPO_ROOT);
  assert.ok(
    'frontend.css_duplicate_selectors' in all.checks,
    'runStaticChecks must include frontend.css_duplicate_selectors',
  );
  assert.equal(all.checks['frontend.css_duplicate_selectors'].ok, true);
}

// 2. Duplicate top-level selectors (exact, whitespace-normalized, and comma-grouped) are flagged with line numbers.
{
  const dupCss = [
    '.btn-task-action {',
    '  background: transparent;',
    '}',
    '.shortcuts-table-wrap,',
    '  .modal-small {',
    '  border: 1px solid var(--border-color);',
    '}',
    '.btn-task-action {',
    '  background: var(--bg-tab);',
    '}',
    '.shortcuts-table-wrap, .modal-small {',
    '  border-radius: 4px;',
    '}',
  ].join('\n');

  const hits = findDuplicateCssSelectors(dupCss);
  assert.equal(hits.length, 2, `expected 2 duplicate groups, got: ${JSON.stringify(hits)}`);
  assert.deepEqual(hits[0], { selector: '.btn-task-action', lines: [1, 8] });
  assert.deepEqual(hits[1], { selector: '.shortcuts-table-wrap, .modal-small', lines: [4, 11] });
}

// 3. Comments, @keyframes, intentional @media mirrors (e.g. prefers-contrast: more), and distinct grouped vs specific selectors pass.
{
  const safeCss = `
    /* .btn-task-action { color: red; } */
    .btn-task-action {
      background: var(--bg-tab);
      content: "{ not a block }";
    }
    #line-numbers,
    .secondary-editor-pane .line-numbers {
      width: 44px;
    }
    #line-numbers {
      contain: layout style paint;
    }
    body.dark-theme.high-contrast {
      --text-muted: var(--text-soft);
    }
    @media (prefers-contrast: more) {
      body.dark-theme {
        --text-muted: var(--text-soft);
      }
      .btn-task-action {
        border-width: 2px;
      }
    }
    @media (max-width: 480px) {
      .btn-task-action {
        padding: 0 4px;
      }
    }
    @keyframes pulseRecording {
      from { opacity: 0.8; }
      to { opacity: 1; }
    }
  `;
  assert.deepEqual(findDuplicateCssSelectors(safeCss), []);
}

// 4. checkCssDuplicateSelectors reports offending selector and line numbers on a temp repo root.
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-css-dup-'));
  try {
    const cssDir = path.join(tmpRoot, 'frontend', 'css');
    fs.mkdirSync(cssDir, { recursive: true });
    fs.writeFileSync(
      path.join(cssDir, 'style.css'),
      [
        '.modal-small { width: 380px; }',
        '.quick-pick-item { cursor: pointer; }',
        '.modal-small { max-width: 320px; }',
      ].join('\n'),
    );
    const res = checkCssDuplicateSelectors(tmpRoot);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'fail');
    assert.match(res.detail, /frontend\/css\/style\.css/);
    assert.match(res.detail, /\.modal-small/);
    assert.match(res.detail, /L1, L3/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// 5. checkCssDuplicateSelectors scans all CSS files under frontend/css/ and reports relative file paths.
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-css-dup-multi-'));
  try {
    const cssDir = path.join(tmpRoot, 'frontend', 'css');
    fs.mkdirSync(cssDir, { recursive: true });
    fs.writeFileSync(path.join(cssDir, 'style.css'), '.clean-rule { color: inherit; }\n');
    fs.writeFileSync(
      path.join(cssDir, 'chrome.css'),
      [
        '#header { height: 38px; }',
        '#status-bar { height: 24px; }',
        '#header { --linenum-w: 44px; }',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(cssDir, 'tokens.css'),
      [
        'body.theme-blue { --accent-color: #0074c2; }',
        'body.theme-blue { --result-open: #6cb6ff; }',
      ].join('\n'),
    );
    const res = checkCssDuplicateSelectors(tmpRoot);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'fail');
    assert.match(res.detail, /frontend\/css\/chrome\.css: #header \(L1, L3\)/);
    assert.match(res.detail, /frontend\/css\/tokens\.css: body\.theme-blue \(L1, L2\)/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

console.log('css_duplicate_selectors_test.mjs: all assertions passed');
