// Unit tests for checkRustDeadPubFunctions in evals/checks/rules/07_rust_workspace.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RUST_DEAD_PUB_ALLOWLIST,
  checkRustDeadPubFunctions,
} from '../evals/checks/static_contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

function makeTempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-dead-pub-contract-'));
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }
  return dir;
}

// 1. Synthetic uncalled pub fn fails
{
  const dir = makeTempRepo({
    'crates/syki-core/src/lib.rs': `
pub fn live_helper() -> i32 { 1 }
pub fn stranded_dead_helper() -> i32 { 42 }
`,
    'crates/syki-cli/src/main.rs': `
fn main() {
    let _ = syki_core::live_helper();
}
`,
  });
  try {
    const res = checkRustDeadPubFunctions(dir, new Set());
    assert.equal(res.ok, false, 'synthetic uncalled pub fn must fail contract');
    assert.equal(res.status, 'fail');
    assert.ok(
      res.detail.includes('crates/syki-core/src/lib.rs:3 (stranded_dead_helper)'),
      `expected stranded_dead_helper in detail, got: ${res.detail}`
    );
    console.log('PASS: synthetic uncalled pub fn fails contract');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 2. pub fn called only inside #[cfg(test)] fails
{
  const dir = makeTempRepo({
    'crates/syki-win/src/helper.rs': `
pub fn test_only_pub_helper() -> bool { true }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exercises_helper() {
        assert!(test_only_pub_helper());
    }
}
`,
  });
  try {
    const res = checkRustDeadPubFunctions(dir, new Set());
    assert.equal(res.ok, false, 'pub fn with only #[cfg(test)] callers must fail');
    assert.equal(res.status, 'fail');
    assert.ok(
      res.detail.includes('crates/syki-win/src/helper.rs:2 (test_only_pub_helper)'),
      `expected test_only_pub_helper in detail, got: ${res.detail}`
    );
    console.log('PASS: test-only pub fn fails contract');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 3. Dead recursive pub fn fails (self-call inside own body does not count as caller)
{
  const dir = makeTempRepo({
    'crates/syki-core/src/rec.rs': `
pub fn dead_recursive(n: u32) -> u32 {
    if n == 0 { 0 } else { dead_recursive(n - 1) }
}
`,
  });
  try {
    const res = checkRustDeadPubFunctions(dir, new Set());
    assert.equal(res.ok, false, 'dead recursive pub fn must fail');
    assert.ok(
      res.detail.includes('dead_recursive'),
      `expected dead_recursive in detail, got: ${res.detail}`
    );
    console.log('PASS: dead recursive pub fn fails contract');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 4. Exclusions (impl Trait for, extern fn, #[cfg(test)] pub fn, main.rs, allowlist) pass
{
  const dir = makeTempRepo({
    'crates/syki-core/src/lib.rs': `
pub struct Foo;
impl std::fmt::Display for Foo {
    pub fn fmt_trait_like(&self) {}
}

pub extern "C" fn ffi_entry_point() {}

#[cfg(test)]
pub fn cfg_test_helper() {}

pub fn allowlisted_hook() {}

pub fn used_in_cli() -> i32 { 7 }
`,
    'crates/syki-core/src/main.rs': `
pub fn binary_only_pub() {}
fn main() {}
`,
    'crates/syki-cli/src/main.rs': `
fn main() {
    let _ = syki_core::used_in_cli();
}
`,
  });
  try {
    const allowlist = new Set(['crates/syki-core/src/lib.rs::allowlisted_hook']);
    const res = checkRustDeadPubFunctions(dir, allowlist);
    assert.equal(res.ok, true, `expected exclusions & allowlist to pass, got: ${res.detail}`);
    assert.equal(res.status, 'pass');
    console.log('PASS: impl Trait, extern, cfg(test), main.rs, and allowlist pass contract');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 5. Real repository passes with default allowlist
{
  assert.ok(RUST_DEAD_PUB_ALLOWLIST instanceof Set, 'RUST_DEAD_PUB_ALLOWLIST should be a Set');
  const res = checkRustDeadPubFunctions(REPO_ROOT);
  assert.equal(res.ok, true, `expected repo to pass dead-pub contract, got: ${res.detail}`);
  assert.equal(res.status, 'pass');
  console.log('PASS: repo passes dead-pub contract:', res.detail);
}
