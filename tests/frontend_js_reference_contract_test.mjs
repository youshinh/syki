// Unit tests for frontend.js_referenced in evals/checks/static_contract.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkFrontendJsReferences,
  runStaticChecks,
} from '../evals/checks/static_contract.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

// 1. Repository passes frontend.js_referenced and runStaticChecks includes it.
{
  const res = checkFrontendJsReferences(REPO_ROOT);
  assert.equal(res.ok, true, `repo frontend.js_referenced must pass: ${res.detail}`);
  assert.match(res.detail, /all \d+ non-test frontend\/js file\(s\) referenced in production/);

  const all = runStaticChecks(REPO_ROOT);
  assert.ok('frontend.js_referenced' in all.checks, 'runStaticChecks must include frontend.js_referenced');
  assert.equal(all.checks['frontend.js_referenced'].ok, true, all.checks['frontend.js_referenced'].detail);
  console.log('PASS: repo passes frontend.js_referenced and runStaticChecks registers it');
}

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-js-ref-contract-'));
  fs.mkdirSync(path.join(dir, 'frontend', 'js'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'crates', 'syki-win', 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'frontend', 'index.html'),
    `<script src="js/app.js"></script>`
  );
  fs.writeFileSync(
    path.join(dir, 'frontend', 'js', 'app.js'),
    `loadScript('js/lazy_mod.js');`
  );
  fs.writeFileSync(
    path.join(dir, 'frontend', 'js', 'lazy_mod.js'),
    `export const ok = true;`
  );
  fs.writeFileSync(
    path.join(dir, 'frontend', 'js', 'rust_referenced.js'),
    `export const fromRust = true;`
  );
  fs.writeFileSync(
    path.join(dir, 'crates', 'syki-win', 'src', 'webview_host.rs'),
    `const WORKER: &str = "js/rust_referenced.js";`
  );
  fs.writeFileSync(
    path.join(dir, 'frontend', 'js', 'app_test.js'),
    `// tests are ignored`
  );
  return dir;
}

// 2. Clean synthetic repo passes (index.html, lazy-loaded JS, Rust reference, *_test.js ignored).
{
  const dir = makeTempRepo();
  try {
    const res = checkFrontendJsReferences(dir);
    assert.equal(res.ok, true, `clean synthetic repo must pass: ${res.detail}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('PASS: clean synthetic repo passes checkFrontendJsReferences');
}

// 3. Unreferenced non-test file (even if referenced in *_test.js or by another orphaned module) fails.
{
  const dir = makeTempRepo();
  try {
    fs.writeFileSync(
      path.join(dir, 'frontend', 'js', 'orphan_client.js'),
      `const WORKLET = 'js/orphan_worklet.js';`
    );
    fs.writeFileSync(
      path.join(dir, 'frontend', 'js', 'orphan_worklet.js'),
      `registerProcessor('orphan', class {});`
    );
    fs.writeFileSync(
      path.join(dir, 'frontend', 'js', 'orphan_client_test.js'),
      `require('./orphan_client.js'); require('./orphan_worklet.js');`
    );
    const res = checkFrontendJsReferences(dir);
    assert.equal(res.ok, false, 'orphaned JS files must fail checkFrontendJsReferences');
    assert.match(res.detail, /unreferenced frontend\/js file\(s\) \(2\)/);
    assert.match(res.detail, /orphan_client\.js/);
    assert.match(res.detail, /orphan_worklet\.js/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('PASS: checkFrontendJsReferences rejects orphaned files and orphaned chains');
}
