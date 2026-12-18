// Unit tests for prune.app_js_pruned_calls and prune.ime_guardian_pruned_symbols in evals/checks/static_contract.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkAppJsPrunedCalls,
  checkImeGuardianPrunedSymbols,
  runStaticChecks,
} from '../evals/checks/static_contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

// 1. Repository frontend JS passes both prune guards and runStaticChecks includes them.
{
  const appRes = checkAppJsPrunedCalls(REPO_ROOT);
  assert.equal(appRes.ok, true, `checkAppJsPrunedCalls failed: ${appRes.detail}`);
  assert.equal(appRes.status, 'pass');

  const imeRes = checkImeGuardianPrunedSymbols(REPO_ROOT);
  assert.equal(imeRes.ok, true, `checkImeGuardianPrunedSymbols failed: ${imeRes.detail}`);
  assert.equal(imeRes.status, 'pass');

  const all = runStaticChecks(REPO_ROOT);
  assert.ok('prune.app_js_pruned_calls' in all.checks, 'runStaticChecks must include prune.app_js_pruned_calls');
  assert.ok('prune.ime_guardian_pruned_symbols' in all.checks, 'runStaticChecks must include prune.ime_guardian_pruned_symbols');
  assert.equal(all.checks['prune.app_js_pruned_calls'].ok, true);
  assert.equal(all.checks['prune.ime_guardian_pruned_symbols'].ok, true);
}

// 2. Reintroducing any pruned app.js symbol fails checkAppJsPrunedCalls.
{
  const prunedSymbols = [
    'onDeepDialogChange',
    'deepDialogOpen',
    'closeScrapsSearchModal',
    'setScrapsSearchMode',
    'lastCursorAuraPos',
    '__sykiAgentController',
    '__testHelper',
  ];
  for (const sym of prunedSymbols) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-app-prune-'));
    try {
      const jsDir = path.join(tmpRoot, 'frontend', 'js');
      fs.mkdirSync(jsDir, { recursive: true });
      fs.writeFileSync(path.join(jsDir, 'app.js'), `window.${sym} = true;\n`);
      const res = checkAppJsPrunedCalls(tmpRoot);
      assert.equal(res.ok, false, `expected ${sym} to fail checkAppJsPrunedCalls`);
      assert.equal(res.status, 'fail');
      assert.ok(res.detail.includes(sym), `expected detail to mention ${sym}, got: ${res.detail}`);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
}

// 3. Reintroducing pruned ime_guardian.js symbols fails checkImeGuardianPrunedSymbols,
//    while active normalizeZenkakuCode and normalizeZenkakuMarkdownPrefix remain allowed.
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-ime-prune-'));
  try {
    const jsDir = path.join(tmpRoot, 'frontend', 'js');
    fs.mkdirSync(jsDir, { recursive: true });

    fs.writeFileSync(
      path.join(jsDir, 'ime_guardian.js'),
      'function normalizeZenkakuCode(s) { return s; }\nfunction normalizeZenkakuMarkdownPrefix(p) { return p; }\n'
    );
    const safeRes = checkImeGuardianPrunedSymbols(tmpRoot);
    assert.equal(safeRes.ok, true, `active IME helpers must not be flagged: ${safeRes.detail}`);

    for (const sym of ['zenkakuAlnumToAscii', 'normalizeZenkakuMarkdown']) {
      fs.writeFileSync(path.join(jsDir, 'ime_guardian.js'), `function ${sym}(x) { return x; }\n`);
      const badRes = checkImeGuardianPrunedSymbols(tmpRoot);
      assert.equal(badRes.ok, false, `expected ${sym} to fail checkImeGuardianPrunedSymbols`);
      assert.equal(badRes.status, 'fail');
      assert.ok(badRes.detail.includes(sym), `expected detail to mention ${sym}, got: ${badRes.detail}`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

console.log('PASS: js_prune_contract_test');
