// Unit tests for prune.css_pruned_selectors in evals/checks/static_contract.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkCssPrunedSelectors,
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

console.log('css_prune_contract_test.mjs: all assertions passed');
