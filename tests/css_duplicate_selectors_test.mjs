// Unit tests for frontend.css_duplicate_selectors in evals/checks/static_contract.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkCssDuplicateSelectors,
  findCrossFileShadowedCssProperties,
  findDuplicateCssSelectors,
  runStaticChecks,
  splitCssSelectorList,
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

// 6. Duplicate selectors inside matching @media blocks (same or split @media blocks) are flagged.
{
  const mediaDupCss = [
    '@media (max-width: 520px) {',
    '  #status-bar { height: auto; }',
    '  #status-bar { min-height: 24px; }',
    '}',
    '@media (max-width: 520px) {',
    '  .pane-header { right: 12px; }',
    '}',
    '@media   (max-width: 520px) {',
    '  .pane-header { top: 0; }',
    '}',
  ].join('\n');
  const hits = findDuplicateCssSelectors(mediaDupCss);
  assert.equal(hits.length, 2, `expected 2 @media duplicate groups, got: ${JSON.stringify(hits)}`);
  assert.deepEqual(hits[0], { selector: '@media (max-width: 520px) > #status-bar', lines: [2, 3] });
  assert.deepEqual(hits[1], { selector: '@media (max-width: 520px) > .pane-header', lines: [6, 9] });
}

// 7. Cross-file shadowed screen properties across style.css/panels.css/modals.css/chrome.css fail,
//    while non-overlapping properties, print.css overrides, and tokens.css custom properties pass.
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-css-cross-shadow-'));
  try {
    const cssDir = path.join(tmpRoot, 'frontend', 'css');
    fs.mkdirSync(cssDir, { recursive: true });
    fs.writeFileSync(
      path.join(cssDir, 'tokens.css'),
      ':root { --accent-color: #111; }\nbody.theme-blue { --accent-color: #222; }\n',
    );
    fs.writeFileSync(
      path.join(cssDir, 'style.css'),
      [
        '.pane-header { position: absolute; z-index: 8; }',
        '@media (max-width: 520px) { #status-bar { padding: 0 6px; } }',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(cssDir, 'chrome.css'),
      [
        '.pane-header { right: 20px; }',
        '@media (max-width: 520px) { #status-bar { height: auto; } }',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(cssDir, 'print.css'),
      '.pane-header { position: static; right: 0; }\n',
    );

    const passRes = checkCssDuplicateSelectors(tmpRoot);
    assert.equal(passRes.ok, true, `non-overlapping screen rules & print.css must pass: ${passRes.detail}`);

    // Introduce a top-level cross-file shadowed property (style.css -> chrome.css)
    fs.writeFileSync(
      path.join(cssDir, 'style.css'),
      [
        '.pane-header { position: absolute; right: 20px; }',
        '@media (max-width: 520px) { #status-bar { padding: 0 6px; height: auto; } }',
      ].join('\n'),
    );
    const failRes = checkCssDuplicateSelectors(tmpRoot);
    assert.equal(failRes.ok, false, 'cross-file shadowed screen properties must fail');
    assert.match(failRes.detail, /cross-file shadowed screen properties \(2\)/);
    assert.match(failRes.detail, /\.pane-header \{ right \}/);
    assert.match(failRes.detail, /@media \(max-width: 520px\) > #status-bar \{ height \}/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// 8. splitCssSelectorList ignores commas inside nested pseudo-class functions, attribute brackets, and quotes.
{
  assert.deepEqual(
    splitCssSelectorList('#editor, :where(.a, :not(.b, .c)), [data-k="x,y"], .d'),
    ['#editor', ':where(.a, :not(.b, .c))', '[data-k="x,y"]', '.d'],
  );
  const nestedSafeCss = `
    :where(.a, :not(.b, .c)) { color: var(--text-main); }
    .b { color: var(--text-muted); }
    .c { color: var(--accent-color); }
  `;
  assert.deepEqual(findDuplicateCssSelectors(nestedSafeCss), []);
}

// 9. Comma-grouped same-file shadowing is flagged when a later rule overwrites all properties of an earlier selector.
{
  const shadowedGroupCss = [
    '.card.tone-light,',
    '.card.tone-neutral,',
    '.card.tone-forest {',
    '  background: var(--bg-light);',
    '  color: var(--text-light);',
    '}',
    '.card.bg-gray,',
    '.card.tone-neutral {',
    '  background: var(--bg-gray);',
    '  color: var(--text-gray);',
    '}',
  ].join('\n');
  const hits = findDuplicateCssSelectors(shadowedGroupCss);
  assert.equal(hits.length, 1, `expected 1 shadowed selector, got: ${JSON.stringify(hits)}`);
  assert.deepEqual(hits[0], { selector: '.card.tone-neutral', lines: [1, 7] });
}

// 10. Comma-grouped cross-file shadowed screen properties are flagged even when selector lists differ.
{
  const shadows = findCrossFileShadowedCssProperties([
    {
      file: 'frontend/css/preview.css',
      cssText: '#preview-pane, .secondary-preview-pane { scrollbar-width: thin; scrollbar-color: rgb(var(--ink-rgb) / 0.5) transparent; }\n',
    },
    {
      file: 'frontend/css/chrome.css',
      cssText: '#editor, #editor-secondary, #preview-pane, .secondary-preview-pane { scrollbar-color: rgb(var(--ink-rgb) / 0.2) transparent; }\n',
    },
  ]);
  assert.equal(shadows.length, 2, `expected 2 cross-file shadows, got: ${JSON.stringify(shadows)}`);
  assert.equal(shadows[0].selector, '#preview-pane');
  assert.equal(shadows[0].property, 'scrollbar-color');
  assert.equal(shadows[1].selector, '.secondary-preview-pane');
  assert.equal(shadows[1].property, 'scrollbar-color');
}

console.log('css_duplicate_selectors_test.mjs: all assertions passed');
