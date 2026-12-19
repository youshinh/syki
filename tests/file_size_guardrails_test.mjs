import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FILE_SIZE_GUARDRAILS,
  checkFileSizeGuardrails,
} from '../evals/checks/rules/file_size_guardrails.mjs';
import { runStaticChecks } from '../evals/checks/static_contract.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

// 1. Guardrail check passes on the live repository.
const liveResult = checkFileSizeGuardrails(REPO_ROOT);
assert.equal(liveResult.ok, true, `expected file-size guardrails to pass: ${liveResult.detail}`);
assert.equal(liveResult.status, 'pass');
assert.ok(FILE_SIZE_GUARDRAILS.length >= 6, 'expected at least 6 file-size guardrail rules');

// 2. Guardrail check is registered in runStaticChecks under repo.file_size_guardrails.
const report = runStaticChecks(REPO_ROOT);
const guardrailCheck = report.checks['repo.file_size_guardrails'];
assert.ok(guardrailCheck, 'repo.file_size_guardrails must be registered in runStaticChecks');
assert.equal(guardrailCheck.ok, true, `repo.file_size_guardrails failed: ${guardrailCheck.detail}`);
assert.equal(guardrailCheck.status, 'pass');

// 3. Guardrail check catches oversized single-file and directory targets.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-size-guardrail-'));
try {
  fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'big.js'), 'line\n'.repeat(12), 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'src', 'ok.rs'), 'fn ok() {}\n', 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'src', 'too_big.rs'), '// line\n'.repeat(15), 'utf8');

  const rules = [
    { id: 'single_file', kind: 'file', relPath: 'big.js', maxLines: 10 },
    { id: 'dir_files', kind: 'dir', relPath: 'src', ext: '.rs', maxLines: 10 },
    { id: 'missing_file', kind: 'file', relPath: 'nope.js', maxLines: 10 },
  ];

  const failResult = checkFileSizeGuardrails(tmpDir, rules);
  assert.equal(failResult.ok, false);
  assert.equal(failResult.status, 'fail');
  assert.match(failResult.detail, /big\.js: \d+ lines > 10 max/);
  assert.match(failResult.detail, /src\/too_big\.rs: \d+ lines > 10 max/);
  assert.match(failResult.detail, /nope\.js missing/);

  // Within ceiling passes cleanly.
  fs.writeFileSync(path.join(tmpDir, 'big.js'), 'line\n'.repeat(5), 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'src', 'too_big.rs'), '// line\n'.repeat(5), 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'nope.js'), 'ok\n', 'utf8');
  const passResult = checkFileSizeGuardrails(tmpDir, rules);
  assert.equal(passResult.ok, true, `expected synthetic guardrail pass: ${passResult.detail}`);
  assert.equal(passResult.status, 'pass');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log('file_size_guardrails_test: PASS');
