// Zero-dependency Git hooks installer for syki.
// Usage: node tools/install_hooks.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(HERE, '..');
const HOOKS_DIR_REL = '.githooks';

function runGit(args, cwd) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.error) {
    throw new Error(`Failed to run git ${args.join(' ')}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    throw new Error(`git ${args.join(' ')} exited with code ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  return (res.stdout || '').trim();
}

export function installHooks({ repoRoot = DEFAULT_REPO_ROOT, platform = process.platform } = {}) {
  const preCommitPath = path.join(repoRoot, HOOKS_DIR_REL, 'pre-commit');
  if (!fs.existsSync(preCommitPath)) {
    throw new Error(`Expected hook script not found: ${preCommitPath}`);
  }

  let chmodApplied = false;
  if (platform !== 'win32') {
    fs.chmodSync(preCommitPath, 0o755);
    chmodApplied = true;
  }

  runGit(['config', '--local', 'core.hooksPath', HOOKS_DIR_REL], repoRoot);
  const actualHooksPath = runGit(['config', '--local', '--get', 'core.hooksPath'], repoRoot);
  if (actualHooksPath !== HOOKS_DIR_REL) {
    throw new Error(`Verification failed: expected core.hooksPath='${HOOKS_DIR_REL}', got '${actualHooksPath}'`);
  }

  return {
    repoRoot,
    hooksPath: actualHooksPath,
    preCommitPath,
    chmodApplied,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = installHooks();
    const permNote = result.chmodApplied ? ' (executable mode 0755 ensured on .githooks/pre-commit)' : '';
    console.log(`Git hooks installed: core.hooksPath=${result.hooksPath}${permNote}`);
    console.log(
      'Pre-commit hook is now active and will run static_contract.mjs, run_js_tests.mjs, plugin_scenarios_random20_test.mjs, bug_hunt_round3_converge.mjs, (when tools/pii/ Python files are staged) py_compile + tools/pii/evaluate.py, and (when Rust files are staged) cargo fmt --all -- --check on every commit.'
    );
    process.exit(0);
  } catch (err) {
    console.error(`install_hooks: error: ${err.message}`);
    process.exit(1);
  }
}
