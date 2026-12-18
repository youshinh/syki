// Unit tests for versioned .githooks/pre-commit hook, .gitattributes LF rule, and tools/install_hooks.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installHooks } from '../tools/install_hooks.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const PRE_COMMIT_PATH = path.join(REPO_ROOT, '.githooks', 'pre-commit');
const GITATTRIBUTES_PATH = path.join(REPO_ROOT, '.gitattributes');

// 1. .githooks/pre-commit exists, uses LF line endings, and has executable permission on POSIX.
{
  assert.ok(fs.existsSync(PRE_COMMIT_PATH), '.githooks/pre-commit must exist');
  const rawBuf = fs.readFileSync(PRE_COMMIT_PATH);
  assert.equal(rawBuf.includes(0x0d), false, '.githooks/pre-commit must use LF line endings (no CR bytes)');

  if (process.platform !== 'win32') {
    const mode = fs.statSync(PRE_COMMIT_PATH).mode;
    assert.notEqual(mode & 0o111, 0, '.githooks/pre-commit must have executable permissions on POSIX');
  }
}

// 2. .githooks/pre-commit structure: POSIX sh, strict mode, repo root resolution, node check, and unmasked gates.
{
  const script = fs.readFileSync(PRE_COMMIT_PATH, 'utf8');
  assert.match(script, /^#!\/bin\/sh\n/, '.githooks/pre-commit must start with #!/bin/sh');
  assert.match(script, /^set -eu$/m, '.githooks/pre-commit must enable strict mode (set -eu)');
  assert.match(script, /git rev-parse --show-toplevel/, '.githooks/pre-commit must resolve repository root');
  assert.match(script, /command -v node/, '.githooks/pre-commit must check that node is on PATH');
  assert.match(
    script,
    /^node evals\/checks\/static_contract\.mjs$/m,
    '.githooks/pre-commit must invoke node evals/checks/static_contract.mjs directly'
  );
  assert.match(
    script,
    /^node tools\/run_js_tests\.mjs$/m,
    '.githooks/pre-commit must invoke node tools/run_js_tests.mjs directly'
  );
  assert.match(
    script,
    /^node evals\/checks\/plugin_scenarios_random20_test\.mjs$/m,
    '.githooks/pre-commit must invoke node evals/checks/plugin_scenarios_random20_test.mjs directly'
  );
  assert.match(
    script,
    /^node evals\/checks\/bug_hunt_round3_converge\.mjs$/m,
    '.githooks/pre-commit must invoke node evals/checks/bug_hunt_round3_converge.mjs directly'
  );
  assert.match(
    script,
    /git diff --cached --name-only --diff-filter=ACMR -- 'tools\/pii\/\*\.py'/,
    '.githooks/pre-commit must check staged tools/pii/ Python files with git diff --cached'
  );
  assert.match(
    script,
    /command -v python3/,
    '.githooks/pre-commit must check for python3 when tools/pii/ Python files are staged'
  );
  assert.match(
    script,
    /command -v py\b/,
    '.githooks/pre-commit must check for py (-3) fallback when tools/pii/ Python files are staged'
  );
  assert.match(
    script,
    /command -v python\b/,
    '.githooks/pre-commit must check for python fallback when tools/pii/ Python files are staged'
  );
  assert.match(
    script,
    /-m py_compile\b/,
    '.githooks/pre-commit must run -m py_compile on staged tools/pii/ Python files'
  );
  assert.match(
    script,
    /tools\/pii\/evaluate\.py/,
    '.githooks/pre-commit must run tools/pii/evaluate.py when tools/pii/ Python files are staged'
  );
  assert.match(
    script,
    /git diff --cached --name-only --diff-filter=ACMR -- '\*\.rs'/,
    '.githooks/pre-commit must check staged Rust files with git diff --cached'
  );
  assert.match(
    script,
    /command -v cargo/,
    '.githooks/pre-commit must check that cargo is on PATH when Rust files are staged'
  );
  assert.match(
    script,
    /^\s*cargo fmt --all -- --check$/m,
    '.githooks/pre-commit must invoke cargo fmt --all -- --check directly'
  );

  // Must not mask exit codes or disable strict mode.
  assert.doesNotMatch(script, /\|\|\s*(?:true|:|exit\s+0)\b/, '.githooks/pre-commit must not mask exit codes');
  assert.doesNotMatch(script, /\bset\s+\+e\b/, '.githooks/pre-commit must not disable errexit');
}

// 3. .gitattributes protects .githooks/* with LF line endings.
{
  assert.ok(fs.existsSync(GITATTRIBUTES_PATH), '.gitattributes must exist');
  const attrs = fs.readFileSync(GITATTRIBUTES_PATH, 'utf8');
  assert.match(
    attrs,
    /^\.githooks\/\*\s+text\s+eol=lf$/m,
    '.gitattributes must contain ".githooks/* text eol=lf"'
  );
}

// 4. tools/install_hooks.mjs configures local core.hooksPath and sets executable bit on POSIX.
{
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-hooks-test-'));
  try {
    const initRes = spawnSync('git', ['init'], { cwd: tmpRepo, encoding: 'utf8' });
    assert.equal(initRes.status, 0, `git init failed: ${initRes.stderr}`);

    const hooksDir = path.join(tmpRepo, '.githooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const tmpPreCommit = path.join(hooksDir, 'pre-commit');
    fs.writeFileSync(tmpPreCommit, '#!/bin/sh\nset -eu\n', { mode: 0o644 });

    const res = installHooks({ repoRoot: tmpRepo });
    assert.equal(res.hooksPath, '.githooks');

    const cfgRes = spawnSync('git', ['config', '--local', '--get', 'core.hooksPath'], {
      cwd: tmpRepo,
      encoding: 'utf8',
    });
    assert.equal(cfgRes.status, 0);
    assert.equal(cfgRes.stdout.trim(), '.githooks');

    if (process.platform !== 'win32') {
      assert.equal(res.chmodApplied, true);
      const mode = fs.statSync(tmpPreCommit).mode & 0o777;
      assert.equal(mode, 0o755, 'installHooks must set 0755 permissions on .githooks/pre-commit');
    }
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
}

// 5. On POSIX, .githooks/pre-commit exits non-zero with a clear message when node is missing from PATH.
if (process.platform !== 'win32') {
  const tmpBin = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-hooks-nonode-'));
  try {
    const stubGit = path.join(tmpBin, 'git');
    fs.writeFileSync(stubGit, `#!/bin/sh\nprintf '%s\\n' '${REPO_ROOT}'\n`, { mode: 0o755 });

    const runRes = spawnSync('/bin/sh', [PRE_COMMIT_PATH], {
      cwd: REPO_ROOT,
      env: { PATH: tmpBin },
      encoding: 'utf8',
    });
    assert.notEqual(runRes.status, 0, 'pre-commit must exit non-zero when node is missing');
    assert.match(runRes.stderr, /node/i, 'pre-commit error message must mention node');
  } finally {
    fs.rmSync(tmpBin, { recursive: true, force: true });
  }
}

// 6. On POSIX, verify staged .rs and tools/pii/*.py handling (missing/failing/passing tools, fallbacks, spaces).
if (process.platform !== 'win32') {
  const shSingleQuote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;

  const runPreCommitWithStubs = ({
    stagedRs = '',
    stagedPy = [],
    cargoExitCode = null,
    pythonBins = {},
  }) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-hooks-stubs-'));
    const tmpBin = path.join(tmpDir, 'bin');
    const logFile = path.join(tmpDir, 'calls.log');
    const pyArgvFile = path.join(tmpDir, 'py-argv.log');
    fs.mkdirSync(tmpBin, { recursive: true });
    try {
      const stagedPyList = Array.isArray(stagedPy) ? stagedPy : stagedPy ? [stagedPy] : [];
      const stagedPyBlock = stagedPyList.length
        ? stagedPyList.map((file) => `printf '%s\\n' ${shSingleQuote(file)}`).join('; ')
        : ':';

      const stubGit = path.join(tmpBin, 'git');
      fs.writeFileSync(
        stubGit,
        [
          '#!/bin/sh',
          'case "$1" in',
          `  rev-parse) printf '%s\\n' ${shSingleQuote(REPO_ROOT)} ;;`,
          '  diff)',
          '    case "$*" in',
          `      *'tools/pii/*.py'*) ${stagedPyBlock} ;;`,
          `      *'*.rs'*) ${stagedRs ? `printf '%s\\n' ${shSingleQuote(stagedRs)}` : ':'} ;;`,
          '      *) : ;;',
          '    esac',
          '    ;;',
          '  *) exit 1 ;;',
          'esac',
          '',
        ].join('\n'),
        { mode: 0o755 }
      );

      const stubNode = path.join(tmpBin, 'node');
      fs.writeFileSync(
        stubNode,
        `#!/bin/sh\nprintf 'node %s\\n' "$*" >> ${shSingleQuote(logFile)}\nexit 0\n`,
        { mode: 0o755 }
      );

      for (const [binName, config] of Object.entries(pythonBins)) {
        if (config === null || config === undefined) continue;
        const pyCompileExit = typeof config === 'number' ? config : (config.pyCompileExit ?? 0);
        const evalExit = typeof config === 'number' ? config : (config.evalExit ?? 0);
        const stubPy = path.join(tmpBin, binName);
        fs.writeFileSync(
          stubPy,
          [
            '#!/bin/sh',
            `printf '%s %s\\n' ${shSingleQuote(binName)} "$*" >> ${shSingleQuote(logFile)}`,
            `printf '%s' ${shSingleQuote(binName)} >> ${shSingleQuote(pyArgvFile)}`,
            'for arg in "$@"; do',
            `  printf '\\t%s' "$arg" >> ${shSingleQuote(pyArgvFile)}`,
            'done',
            `printf '\\n' >> ${shSingleQuote(pyArgvFile)}`,
            'case " $* " in',
            '  *" -m py_compile "*)',
            pyCompileExit === 0
              ? '    exit 0'
              : `    printf 'SyntaxError in staged Python file\\n' >&2\n    exit ${pyCompileExit}`,
            '    ;;',
            '  *" tools/pii/evaluate.py "*)',
            evalExit === 0
              ? '    exit 0'
              : `    printf 'PII evaluation failed\\n' >&2\n    exit ${evalExit}`,
            '    ;;',
            '  *)',
            '    exit 0',
            '    ;;',
            'esac',
            '',
          ].join('\n'),
          { mode: 0o755 }
        );
      }

      if (cargoExitCode !== null) {
        const stubCargo = path.join(tmpBin, 'cargo');
        fs.writeFileSync(
          stubCargo,
          [
            '#!/bin/sh',
            `printf 'cargo %s\\n' "$*" >> ${shSingleQuote(logFile)}`,
            cargoExitCode === 0
              ? 'exit 0'
              : `printf 'Diff in %s\\n' ${shSingleQuote(stagedRs || 'src/lib.rs')} >&2\nexit ${cargoExitCode}`,
            '',
          ].join('\n'),
          { mode: 0o755 }
        );
      }

      const runRes = spawnSync('/bin/sh', [PRE_COMMIT_PATH], {
        cwd: REPO_ROOT,
        env: { PATH: tmpBin },
        encoding: 'utf8',
      });
      const calls = fs.existsSync(logFile)
        ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean)
        : [];
      const pyArgvCalls = fs.existsSync(pyArgvFile)
        ? fs
            .readFileSync(pyArgvFile, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => line.split('\t'))
        : [];
      return { runRes, calls, pyArgvCalls };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  const expectedNodeCalls = [
    'node evals/checks/static_contract.mjs',
    'node tools/run_js_tests.mjs',
    'node evals/checks/plugin_scenarios_random20_test.mjs',
    'node evals/checks/bug_hunt_round3_converge.mjs',
  ];

  // 6a. Staged .rs commit with missing cargo must fail closed with a clear message.
  {
    const { runRes, calls } = runPreCommitWithStubs({
      stagedRs: 'crates/syki-core/src/lib.rs',
      cargoExitCode: null,
    });
    assert.notEqual(runRes.status, 0, 'pre-commit must exit non-zero when .rs files are staged and cargo is missing');
    assert.match(runRes.stderr, /cargo/i, 'pre-commit error message must mention cargo');
    assert.deepEqual(calls, expectedNodeCalls);
  }

  // 6b. Staged .rs commit with failing cargo fmt must abort the commit.
  {
    const { runRes, calls } = runPreCommitWithStubs({
      stagedRs: 'crates/syki-core/src/lib.rs',
      cargoExitCode: 1,
    });
    assert.notEqual(runRes.status, 0, 'pre-commit must exit non-zero when cargo fmt check fails');
    assert.deepEqual(calls, [...expectedNodeCalls, 'cargo fmt --all -- --check']);
  }

  // 6c. Staged .rs commit with passing cargo fmt must succeed (even when Python is absent).
  {
    const { runRes, calls } = runPreCommitWithStubs({
      stagedRs: 'crates/syki-core/src/lib.rs',
      cargoExitCode: 0,
    });
    assert.equal(runRes.status, 0, `pre-commit must succeed when cargo fmt passes: ${runRes.stderr}`);
    assert.deepEqual(calls, [...expectedNodeCalls, 'cargo fmt --all -- --check']);
  }

  // 6d. JS-only commit (no staged .rs or tools/pii/*.py files) without cargo or Python must succeed.
  {
    const { runRes, calls } = runPreCommitWithStubs({
      stagedRs: '',
      stagedPy: [],
      cargoExitCode: null,
      pythonBins: {},
    });
    assert.equal(runRes.status, 0, `pre-commit must succeed for JS-only commits without cargo/Python: ${runRes.stderr}`);
    assert.deepEqual(calls, expectedNodeCalls);
  }

  // 6e. Staged tools/pii/*.py commit with missing Python must fail closed with a clear message.
  {
    const { runRes, calls } = runPreCommitWithStubs({
      stagedPy: ['tools/pii/evaluate.py'],
      pythonBins: {},
    });
    assert.notEqual(
      runRes.status,
      0,
      'pre-commit must exit non-zero when tools/pii/*.py files are staged and Python is missing'
    );
    assert.match(runRes.stderr, /python/i, 'pre-commit error message must mention Python');
    assert.deepEqual(calls, expectedNodeCalls);
  }

  // 6f. Staged tools/pii/*.py commit prefers python3 when available.
  {
    const { runRes, calls } = runPreCommitWithStubs({
      stagedPy: ['tools/pii/evaluate.py'],
      pythonBins: { python3: 0, py: 0, python: 0 },
    });
    assert.equal(runRes.status, 0, `pre-commit must succeed when python3 checks pass: ${runRes.stderr}`);
    assert.deepEqual(calls, [
      ...expectedNodeCalls,
      'python3 -m py_compile tools/pii/evaluate.py',
      'python3 tools/pii/evaluate.py',
    ]);
  }

  // 6g. Staged tools/pii/*.py commit falls back to py -3 when python3 is absent.
  {
    const { runRes, calls } = runPreCommitWithStubs({
      stagedPy: ['tools/pii/evaluate.py'],
      pythonBins: { py: 0, python: 0 },
    });
    assert.equal(runRes.status, 0, `pre-commit must succeed when py -3 checks pass: ${runRes.stderr}`);
    assert.deepEqual(calls, [
      ...expectedNodeCalls,
      'py -3 -m py_compile tools/pii/evaluate.py',
      'py -3 tools/pii/evaluate.py',
    ]);
  }

  // 6h. Staged tools/pii/*.py commit falls back to python when python3 and py are absent.
  {
    const { runRes, calls } = runPreCommitWithStubs({
      stagedPy: ['tools/pii/evaluate.py'],
      pythonBins: { python: 0 },
    });
    assert.equal(runRes.status, 0, `pre-commit must succeed when python checks pass: ${runRes.stderr}`);
    assert.deepEqual(calls, [
      ...expectedNodeCalls,
      'python -m py_compile tools/pii/evaluate.py',
      'python tools/pii/evaluate.py',
    ]);
  }

  // 6i. Staged tools/pii/*.py commit with failing py_compile must abort before evaluate.py.
  {
    const { runRes, calls } = runPreCommitWithStubs({
      stagedPy: ['tools/pii/evaluate.py'],
      pythonBins: { python3: { pyCompileExit: 1, evalExit: 0 } },
    });
    assert.notEqual(runRes.status, 0, 'pre-commit must exit non-zero when py_compile fails');
    assert.deepEqual(calls, [...expectedNodeCalls, 'python3 -m py_compile tools/pii/evaluate.py']);
  }

  // 6j. Staged tools/pii/*.py commit with failing evaluate.py must abort the commit.
  {
    const { runRes, calls } = runPreCommitWithStubs({
      stagedPy: ['tools/pii/evaluate.py'],
      pythonBins: { python3: { pyCompileExit: 0, evalExit: 1 } },
    });
    assert.notEqual(runRes.status, 0, 'pre-commit must exit non-zero when tools/pii/evaluate.py fails');
    assert.deepEqual(calls, [
      ...expectedNodeCalls,
      'python3 -m py_compile tools/pii/evaluate.py',
      'python3 tools/pii/evaluate.py',
    ]);
  }

  // 6k. Staged tools/pii/*.py filenames with spaces must be passed intact to -m py_compile.
  {
    const { runRes, pyArgvCalls } = runPreCommitWithStubs({
      stagedPy: ['tools/pii/evaluate.py', 'tools/pii/with spaces.py'],
      pythonBins: { py: 0 },
    });
    assert.equal(runRes.status, 0, `pre-commit must handle Python filenames with spaces: ${runRes.stderr}`);
    assert.deepEqual(pyArgvCalls, [
      ['py', '-3', '-m', 'py_compile', 'tools/pii/evaluate.py', 'tools/pii/with spaces.py'],
      ['py', '-3', 'tools/pii/evaluate.py'],
    ]);
  }
}

console.log('githooks_test.mjs: all assertions passed');
