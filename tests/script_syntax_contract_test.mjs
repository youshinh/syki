// Unit tests for scripts.js_syntax in evals/checks/static_contract.mjs
// and CI Python/PowerShell native syntax check steps in .github/workflows/ci.yml.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkScriptsJsSyntax,
  runStaticChecks,
} from '../evals/checks/static_contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

// 1. Repository scripts pass scripts.js_syntax and are registered in runStaticChecks.
{
  const res = checkScriptsJsSyntax(REPO_ROOT);
  assert.equal(res.ok, true, `checkScriptsJsSyntax failed: ${res.detail}`);
  assert.equal(res.status, 'pass');
  const countMatch = /^(\d+)\s+script JS\/MJS file\(s\)/.exec(res.detail);
  assert.ok(countMatch && Number(countMatch[1]) >= 84, `expected >= 84 script files checked, got: ${res.detail}`);

  const all = runStaticChecks(REPO_ROOT);
  assert.ok('scripts.js_syntax' in all.checks, 'runStaticChecks must include scripts.js_syntax');
  assert.equal(all.checks['scripts.js_syntax'].ok, true);
}

// 2. Valid nested .js and .mjs files pass, while node_modules/target and frontend/vendor are ignored.
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-script-syntax-ok-'));
  try {
    fs.mkdirSync(path.join(tmpRoot, 'tools', 'ci'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'tools', 'pii', 'rust_smoke', 'target'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'tests', 'smoke'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'evals', 'checks'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'frontend', 'vendor'), { recursive: true });

    fs.writeFileSync(path.join(tmpRoot, 'tools', 'ci', 'ok.mjs'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(tmpRoot, 'tests', 'smoke', 'ok.js'), 'const b = 2;\n');
    fs.writeFileSync(path.join(tmpRoot, 'evals', 'checks', 'ok.mjs'), 'export const c = 3;\n');
    // Ignored directories must not cause failures even with invalid JS.
    fs.writeFileSync(path.join(tmpRoot, 'tools', 'pii', 'rust_smoke', 'target', 'broken.js'), 'function ( {\n');
    fs.writeFileSync(path.join(tmpRoot, 'frontend', 'vendor', 'broken.js'), 'function ( {\n');

    const res = checkScriptsJsSyntax(tmpRoot);
    assert.equal(res.ok, true, `expected pass, got: ${res.detail}`);
    assert.equal(res.status, 'pass');
    assert.match(res.detail, /^3 script JS\/MJS file\(s\)/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// 3. Syntax errors under tools/, tests/smoke/, and evals/ are all reported with relative paths.
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-script-syntax-bad-'));
  try {
    fs.mkdirSync(path.join(tmpRoot, 'tools', 'perf'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'tests', 'smoke'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'evals', 'checks'), { recursive: true });

    fs.writeFileSync(path.join(tmpRoot, 'tools', 'perf', 'bad_tool.mjs'), 'export const x = ;\n');
    fs.writeFileSync(path.join(tmpRoot, 'tests', 'smoke', 'bad_smoke.mjs'), 'function broken( {\n');
    fs.writeFileSync(path.join(tmpRoot, 'evals', 'checks', 'bad_eval.js'), 'const y = [1, 2;\n');

    const res = checkScriptsJsSyntax(tmpRoot);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'fail');
    assert.match(res.detail, /tools\/perf\/bad_tool\.mjs:/);
    assert.match(res.detail, /tests\/smoke\/bad_smoke\.mjs:/);
    assert.match(res.detail, /evals\/checks\/bad_eval\.js:/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// 4. CI workflow includes Python py_compile in node-checks and PowerShell AST check before Rust setup in rust-lint-and-test.
{
  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const nodeChecksStart = ciYml.indexOf('  node-checks:');
  const rustLintAndTestStart = ciYml.indexOf('  rust-lint-and-test:');
  const buildReleaseStart = ciYml.indexOf('  build-release:');

  assert.ok(
    nodeChecksStart >= 0 &&
      rustLintAndTestStart > nodeChecksStart &&
      buildReleaseStart > rustLintAndTestStart
  );

  const nodeChecksBlock = ciYml.slice(nodeChecksStart, rustLintAndTestStart);
  assert.match(nodeChecksBlock, /python3\s+-m\s+py_compile/, 'node-checks must run python3 -m py_compile');
  assert.match(nodeChecksBlock, /tools\/pii\//, 'node-checks Python check must target tools/pii/');

  const rustLintBlock = ciYml.slice(rustLintAndTestStart, buildReleaseStart);
  const psParseIdx = rustLintBlock.indexOf('[System.Management.Automation.Language.Parser]::ParseFile');
  const setupRustIdx = rustLintBlock.indexOf('Setup Rust');
  assert.ok(psParseIdx >= 0, 'rust-lint-and-test must parse .ps1 files via Parser::ParseFile');
  assert.ok(setupRustIdx > psParseIdx, 'PowerShell syntax check must run before Rust setup/build steps');
}

console.log('script_syntax_contract_test.mjs: all assertions passed');
