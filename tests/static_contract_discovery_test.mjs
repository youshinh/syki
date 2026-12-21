// Unit test verifying evals/checks/static_contract.mjs auto-discovers rule modules from rules/.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  listRuleModuleFiles,
  loadRuleModules,
  runStaticChecks,
  runStaticChecksFromModules,
} from '../evals/checks/static_contract.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-static-rules-'));
try {
  // Hidden, underscore-prefixed, and *_test.mjs files must be ignored.
  fs.writeFileSync(path.join(tmpDir, '.hidden.mjs'), 'export function run() { return { bad: { ok: false, status: "fail", detail: "hidden" } }; }\n');
  fs.writeFileSync(path.join(tmpDir, '_helper.mjs'), 'export const helper = true;\n');
  fs.writeFileSync(path.join(tmpDir, 'sample_test.mjs'), 'export function run() { return { bad2: { ok: false, status: "fail", detail: "test" } }; }\n');
  fs.writeFileSync(path.join(tmpDir, 'b_rule.mjs'), 'export function run(root) { return { "demo.b": { ok: true, status: "pass", detail: root } }; }\n');
  fs.writeFileSync(path.join(tmpDir, 'a_rule.mjs'), 'export function run() { return { "demo.a": { ok: true, status: "pass", detail: "ok-a" } }; }\n');

  const files = listRuleModuleFiles(tmpDir).map((p) => path.basename(p));
  assert.deepEqual(files, ['a_rule.mjs', 'b_rule.mjs'], 'rule files must sort deterministically and skip hidden/helper/test files');

  const mods = await loadRuleModules(tmpDir);
  assert.equal(mods.length, 2, 'should load both standalone rule modules');

  const res = runStaticChecksFromModules('/fake/root', mods);
  assert.equal(res.total, 2);
  assert.equal(res.passed, 2);
  assert.deepEqual(Object.keys(res.checks), ['demo.a', 'demo.b']);
  assert.equal(res.checks['demo.b'].detail, '/fake/root');

  // Verify default repo rules all auto-discover and pass.
  const repoRes = runStaticChecks();
  assert.ok(repoRes.total >= 31, `expected >= 31 auto-discovered checks, got ${repoRes.total}`);
  assert.equal(repoRes.passed, repoRes.total, 'all auto-discovered repo checks must pass');

  console.log('PASS: static_contract_discovery_test (auto-discovery, deterministic sorting, filtering, repo parity)');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
