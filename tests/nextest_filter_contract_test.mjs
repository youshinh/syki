// Unit tests for checkNextestFilterContract in evals/checks/rules/07_rust_workspace.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkNextestFilterContract } from '../evals/checks/static_contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

function makeTempRepo(nextestToml, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-nextest-contract-'));
  const configDir = path.join(dir, '.config');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'nextest.toml'), nextestToml, 'utf8');
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }
  return dir;
}

// 1. Valid filters (inline cfg(all(test, windows)) module, nested module, and file-backed tests.rs) pass
{
  const dir = makeTempRepo(
    `
[[profile.ci.overrides]]
filter = '''
(package(syki-core) & (
  test(=ipc::windows_tests::send_ipc_request_fails_fast_on_missing_pipe)
  | test(=storage::watch::tests::watcher_emits_events)
))
| (package(syki-win) & (
  test(=rpc_dispatch::tests::watch_active_file_emits_event)
))
'''
test-group = "timing-sensitive"
`,
    {
      'crates/syki-core/src/ipc.rs': `
#[cfg(test)]
mod tests {
    #[test]
    fn other_test() {}
}

#[cfg(all(test, windows))]
mod windows_tests {
    #[test]
    fn send_ipc_request_fails_fast_on_missing_pipe() {
        let _brace_in_str = "} fn fake() {";
    }
}
`,
      'crates/syki-core/src/storage/mod.rs': 'pub mod watch;\n',
      'crates/syki-core/src/storage/watch.rs': `
#[cfg(test)]
mod tests {
    #[test]
    fn watcher_emits_events() {}
}
`,
      'crates/syki-win/src/rpc_dispatch/mod.rs': '#[cfg(test)]\nmod tests;\n',
      'crates/syki-win/src/rpc_dispatch/tests.rs': `
#[test]
fn watch_active_file_emits_event() {}
`,
    }
  );
  try {
    const res = checkNextestFilterContract(dir);
    assert.equal(res.ok, true, `expected valid filters to pass, got: ${res.detail}`);
    assert.equal(res.status, 'pass');
    console.log('PASS: valid nextest filters pass contract:', res.detail);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 2. Renamed test function fails
{
  const dir = makeTempRepo(
    `
[[profile.ci.overrides]]
filter = '''
(package(syki-win) & (
  test(=llama_sidecar::tests::stop_async_returns_immediately_and_allows_immediate_restart)
))
'''
test-group = "timing-sensitive"
`,
    {
      'crates/syki-win/src/llama_sidecar.rs': `
#[cfg(test)]
mod tests {
    #[test]
    fn stop_advances_generation_and_allows_immediate_restart() {}
}
`,
    }
  );
  try {
    const res = checkNextestFilterContract(dir);
    assert.equal(res.ok, false, 'renamed test function must fail contract');
    assert.equal(res.status, 'fail');
    assert.ok(
      res.detail.includes('syki-win::llama_sidecar::tests::stop_async_returns_immediately_and_allows_immediate_restart'),
      `expected renamed filter in detail, got: ${res.detail}`
    );
    console.log('PASS: renamed test function fails contract');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 3. Wrong module path fails even when function exists in a sibling module in the same file
{
  const dir = makeTempRepo(
    `
[[profile.ci.overrides]]
filter = '''
(package(syki-core) & (
  test(=ipc::tests::send_ipc_request_fails_fast_on_missing_pipe)
))
'''
test-group = "timing-sensitive"
`,
    {
      'crates/syki-core/src/ipc.rs': `
#[cfg(test)]
mod tests {
    #[test]
    fn unrelated_test() {}
}

#[cfg(all(test, windows))]
mod windows_tests {
    #[test]
    fn send_ipc_request_fails_fast_on_missing_pipe() {}
}
`,
    }
  );
  try {
    const res = checkNextestFilterContract(dir);
    assert.equal(res.ok, false, 'wrong module path must fail contract');
    assert.equal(res.status, 'fail');
    assert.ok(
      res.detail.includes('syki-core::ipc::tests::send_ipc_request_fails_fast_on_missing_pipe'),
      `expected wrong module filter in detail, got: ${res.detail}`
    );
    console.log('PASS: wrong module path fails contract');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 4. Real repository .config/nextest.toml passes
{
  const res = checkNextestFilterContract(REPO_ROOT);
  assert.equal(res.ok, true, `expected repo .config/nextest.toml to pass, got: ${res.detail}`);
  assert.equal(res.status, 'pass');
  console.log('PASS: repo .config/nextest.toml passes contract:', res.detail);
}
