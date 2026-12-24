// Unit tests for prune.css_pruned_selectors and prune.unused_css_tokens in evals/checks/static_contract.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkCssPrunedSelectors,
  checkUnusedCssTokens,
  findPrunedCssSelectors,
  runStaticChecks,
} from '../evals/checks/static_contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

// 1. Repository CSS passes prune.css_pruned_selectors.
{
  const res = checkCssPrunedSelectors(REPO_ROOT);
  assert.equal(res.ok, true, `checkCssPrunedSelectors failed: ${res.detail}`);
  assert.equal(res.status, 'pass');

  const all = runStaticChecks(REPO_ROOT);
  assert.ok('prune.css_pruned_selectors' in all.checks, 'runStaticChecks must include prune.css_pruned_selectors');
  assert.equal(all.checks['prune.css_pruned_selectors'].ok, true);
}

// 2. Pruned IDs, class prefixes, exact classes, and @keyframes slotFadeIn are detected.
{
  const badCss = `
    #pack-modal .modal-card { width: 560px; }
    #slot-quick-selector { position: absolute; }
    .mobile-drop-qr { width: 200px; }
    .tag-pick-place.active { color: red; }
    .lesson-card { padding: 8px; }
    .scraps-deep-btn { height: 28px; }
    .deep-search-card { width: 520px; }
    .slot-selector-item:hover { background: none; }
    .slot-item-desc { font-size: 11px; }
    .jev-action-panel { color: inherit; }
    .pack-group { display: flex; }
    .is-pack { color: blue; }
    .task-card-lessons { display: flex; }
    .task-lessons-line { flex: 1; }
    .btn-task-lessons { border: 0; }
    .btn-subtle { background: transparent; }
    .mermaid-tone-btn { display: none; }
    @keyframes slotFadeIn { from { opacity: 0; } to { opacity: 1; } }
  `;
  const hits = findPrunedCssSelectors(badCss);
  for (const expected of [
    '#pack-modal',
    '#slot-quick-selector',
    '.mobile-drop-qr',
    '.tag-pick-place',
    '.lesson-card',
    '.scraps-deep-btn',
    '.deep-search-card',
    '.slot-selector-item',
    '.slot-item-desc',
    '.jev-action-panel',
    '.pack-group',
    '.is-pack',
    '.task-card-lessons',
    '.task-lessons-line',
    '.btn-task-lessons',
    '.btn-subtle',
    '.mermaid-tone-btn',
    '@keyframes slotFadeIn',
  ]) {
    assert.ok(hits.includes(expected), `expected ${expected} to be flagged, got: ${hits.join(', ')}`);
  }
}

// 3. Comments are ignored and live dynamic classes do not trigger false positives.
{
  const safeCss = `
    /* Pruned: #pack-modal .jev-action-panel .lesson-card @keyframes slotFadeIn */
    body.theme-nord { color: var(--text-main); }
    body.look-paper .quick-pick-modal { background: transparent; }
    .inline-prompt-bar, .tab-list-panel, .status-ai-pop { border: 0; }
    .scraps-mode-btn.active { font-weight: 600; }
    #quick-pick-modal, #scraps-search-modal { background: var(--bg-scrim-note); }
  `;
  assert.deepEqual(findPrunedCssSelectors(safeCss), []);
}

// 4. checkCssPrunedSelectors reports offending relative file path and selectors.
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-css-prune-'));
  try {
    const cssDir = path.join(tmpRoot, 'frontend', 'css');
    fs.mkdirSync(cssDir, { recursive: true });
    fs.writeFileSync(path.join(cssDir, 'ok.css'), '.quick-pick-modal { color: inherit; }\n');
    fs.writeFileSync(path.join(cssDir, 'bad.css'), '#pack-body { gap: 12px; }\n.jev-err { color: red; }\n');
    const res = checkCssPrunedSelectors(tmpRoot);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'fail');
    assert.match(res.detail, /frontend\/css\/bad\.css/);
    assert.match(res.detail, /#pack-body/);
    assert.match(res.detail, /\.jev-err/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// 5. Repository CSS passes prune.unused_css_tokens and runStaticChecks exposes it.
{
  const res = checkUnusedCssTokens(REPO_ROOT);
  assert.equal(res.ok, true, `checkUnusedCssTokens failed: ${res.detail}`);
  assert.equal(res.status, 'pass');

  const all = runStaticChecks(REPO_ROOT);
  assert.ok('prune.unused_css_tokens' in all.checks, 'runStaticChecks must include prune.unused_css_tokens');
  assert.equal(all.checks['prune.unused_css_tokens'].ok, true);
  assert.equal(all.checks['prune.unused_css_tokens'].status, 'pass');
}

// 6. checkUnusedCssTokens passes when tokens are consumed by CSS var(), non-CSS code, or allowlist.
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-css-tokens-pass-'));
  try {
    const cssDir = path.join(tmpRoot, 'frontend', 'css');
    const jsDir = path.join(tmpRoot, 'frontend', 'js');
    fs.mkdirSync(cssDir, { recursive: true });
    fs.mkdirSync(jsDir, { recursive: true });
    fs.writeFileSync(
      path.join(cssDir, 'tokens.css'),
      [
        ':root {',
        '  --used-in-css: #111111;',
        '  --used-in-js: #222222;',
        '  --bg-statusbar: #333333;',
        '  --bg-preview: #444444;',
        '}',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(cssDir, 'style.css'),
      'body { color: var(--used-in-css); }\n',
    );
    fs.writeFileSync(
      path.join(jsDir, 'app.js'),
      'const v = getComputedStyle(document.body).getPropertyValue("--used-in-js");\n',
    );
    const res = checkUnusedCssTokens(tmpRoot);
    assert.equal(res.ok, true, `expected pass, got: ${res.detail}`);
    assert.equal(res.status, 'pass');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// 7. checkUnusedCssTokens fails on an unreferenced custom property and reports token and file.
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-css-tokens-fail-'));
  try {
    const cssDir = path.join(tmpRoot, 'frontend', 'css');
    fs.mkdirSync(cssDir, { recursive: true });
    fs.writeFileSync(
      path.join(cssDir, 'tokens.css'),
      ':root {\n  --active-tok: #fff;\n  --orphan-tok: #000;\n}\n',
    );
    fs.writeFileSync(
      path.join(cssDir, 'style.css'),
      'body { color: var(--active-tok); }\n',
    );
    const res = checkUnusedCssTokens(tmpRoot);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'fail');
    assert.match(res.detail, /--orphan-tok/);
    assert.match(res.detail, /frontend\/css\/tokens\.css/);
    assert.doesNotMatch(res.detail, /--active-tok/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// 8. checkUnusedCssTokens strips CSS comments for both declarations and var() references.
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-css-tokens-comments-'));
  try {
    const cssDir = path.join(tmpRoot, 'frontend', 'css');
    fs.mkdirSync(cssDir, { recursive: true });
    fs.writeFileSync(
      path.join(cssDir, 'tokens.css'),
      [
        ':root {',
        '  /* --commented-out-decl: #123456; */',
        '  --only-comment-ref: #654321;',
        '}',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(cssDir, 'style.css'),
      '/* body { color: var(--only-comment-ref); } */\n',
    );
    const res = checkUnusedCssTokens(tmpRoot);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'fail');
    assert.match(res.detail, /--only-comment-ref/);
    assert.doesNotMatch(res.detail, /--commented-out-decl/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// 9. checkUnusedCssTokens fails when a token is referenced only in tests/.
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-css-tokens-test-only-'));
  try {
    const cssDir = path.join(tmpRoot, 'frontend', 'css');
    const testsDir = path.join(tmpRoot, 'tests');
    fs.mkdirSync(cssDir, { recursive: true });
    fs.mkdirSync(testsDir, { recursive: true });
    fs.writeFileSync(
      path.join(cssDir, 'tokens.css'),
      ':root {\n  --test-only-tok: #123456;\n}\n',
    );
    fs.writeFileSync(
      path.join(testsDir, 'sample_test.mjs'),
      'const tok = "--test-only-tok";\n',
    );
    const res = checkUnusedCssTokens(tmpRoot);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'fail');
    assert.match(res.detail, /--test-only-tok/);
    assert.match(res.detail, /frontend\/css\/tokens\.css/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// 10. checkUnusedCssTokens fails on write-only JS property assignments, setProperty/removeProperty, and frontend *_test.js assertions.
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-css-tokens-write-only-'));
  try {
    const cssDir = path.join(tmpRoot, 'frontend', 'css');
    const jsDir = path.join(tmpRoot, 'frontend', 'js');
    fs.mkdirSync(cssDir, { recursive: true });
    fs.mkdirSync(jsDir, { recursive: true });
    fs.writeFileSync(
      path.join(cssDir, 'tokens.css'),
      [
        ':root {',
        '  --write-only-map: #111111;',
        '  --write-only-setprop: #222222;',
        '  --write-only-obj: #333333;',
        '  --test-assert-only: #444444;',
        '  --runtime-read: #555555;',
        '}',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(jsDir, 'appearance.js'),
      [
        "out['--write-only-map'] = '#111111';",
        "el.style.setProperty('--write-only-setprop', '#222222');",
        "el.style.removeProperty('--write-only-setprop');",
        "const defaults = { '--write-only-obj': '#333333' };",
        "const val = getComputedStyle(document.body).getPropertyValue('--runtime-read');",
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(jsDir, 'appearance_test.js'),
      "assert.strictEqual(t['--test-assert-only'], '#444444');\n",
    );
    const res = checkUnusedCssTokens(tmpRoot);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'fail');
    assert.match(res.detail, /--write-only-map/);
    assert.match(res.detail, /--write-only-setprop/);
    assert.match(res.detail, /--write-only-obj/);
    assert.match(res.detail, /--test-assert-only/);
    assert.doesNotMatch(res.detail, /--runtime-read/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

console.log('css_prune_contract_test.mjs: all assertions passed');
