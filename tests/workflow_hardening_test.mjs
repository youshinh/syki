// Unit tests for GitHub Actions workflow hardening static lint checks and repo workflow structure.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkWorkflowNoInputInjection,
  checkWorkflowPwshNativeErrorHandling,
  checkWorkflowShaPinnedActions,
  checkWorkflowTopLevelReadOnly,
  findInputInterpolationsInRun,
  findUnguardedPwshNativeCommands,
  findUnpinnedUses,
  listWorkflowFiles,
  runWorkflowHardeningChecks,
  validateTopLevelPermissions,
} from '../evals/checks/workflow_hardening.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

// 1. Repository workflows pass all hardening checks.
{
  const workflows = listWorkflowFiles(REPO_ROOT);
  assert.ok(workflows.length >= 2, 'expected at least ci.yml and weekly-autotune.yml');

  const results = runWorkflowHardeningChecks(REPO_ROOT);
  assert.ok(
    'ci.workflows_pwsh_native_error_handling' in results,
    'runWorkflowHardeningChecks must include ci.workflows_pwsh_native_error_handling'
  );
  for (const [id, res] of Object.entries(results)) {
    assert.equal(res.ok, true, `${id} failed: ${res.detail}`);
  }
}

// 2. Input interpolation inside run: blocks is rejected, while env: mapping is allowed.
{
  const vulnerableMultiLine = `
jobs:
  test:
    steps:
      - name: Bad
        run: |
          $rounds = "\${{ github.event.inputs.rounds }}"
          echo $rounds
`;
  const hitsMulti = findInputInterpolationsInRun(vulnerableMultiLine);
  assert.equal(hitsMulti.length, 1);
  assert.match(hitsMulti[0].expression, /github\.event\.inputs\.rounds/);

  const vulnerableSingleLine = `
jobs:
  test:
    steps:
      - run: echo \${{ inputs.iterations }}
`;
  const hitsSingle = findInputInterpolationsInRun(vulnerableSingleLine);
  assert.equal(hitsSingle.length, 1);
  assert.match(hitsSingle[0].expression, /inputs\.iterations/);

  const safeEnvMapping = `
jobs:
  test:
    steps:
      - name: Safe
        env:
          ROUNDS: \${{ github.event.inputs.rounds }}
          ITERATIONS: \${{ github.event.inputs.iterations }}
        run: |
          echo "$env:ROUNDS $env:ITERATIONS"
`;
  assert.deepEqual(findInputInterpolationsInRun(safeEnvMapping), []);
  assert.equal(
    checkWorkflowNoInputInjection([{ name: 'vuln.yml', content: vulnerableMultiLine }]).ok,
    false
  );
}

// 3. Top-level permissions enforcement rejects missing, write, and write-all permissions.
{
  assert.deepEqual(
    validateTopLevelPermissions(`
name: Good
permissions:
  contents: read
jobs:
  deploy:
    permissions:
      contents: write
`),
    []
  );

  assert.ok(
    validateTopLevelPermissions(`
name: BadWrite
permissions:
  contents: write
`).length > 0
  );

  assert.ok(
    validateTopLevelPermissions(`
name: BadWriteAll
permissions: write-all
`).length > 0
  );

  assert.ok(
    validateTopLevelPermissions(`
name: MissingPerms
on: push
jobs: {}
`).length > 0
  );

  assert.equal(
    checkWorkflowTopLevelReadOnly([{ name: 'bad.yml', content: 'permissions:\n  contents: write\n' }]).ok,
    false
  );
}

// 4. Action uses: pinning rejects mutable tags and short SHAs, and accepts 40-char SHAs with comments.
{
  const good = `
steps:
  - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
  - uses: "./.github/actions/local"
`;
  assert.deepEqual(findUnpinnedUses(good), []);

  const bad = `
steps:
  - uses: actions/checkout@v4
  - uses: dtolnay/rust-toolchain@stable
  - uses: Swatinem/rust-cache@d1527c8
`;
  const unpinned = findUnpinnedUses(bad);
  assert.equal(unpinned.length, 3);
  assert.equal(checkWorkflowShaPinnedActions([{ name: 'bad.yml', content: bad }]).ok, false);
}

// 5. Structural checks on ci.yml and weekly-autotune.yml.
{
  const ci = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ci, /^permissions:\r?\n  contents: read/m, 'ci.yml must set top-level contents: read');

  const preWriteJobsMatch = /^jobs:\r?\n([\s\S]*?)(?=\r?\n  commit-perf-history:)/m.exec(ci);
  assert.ok(preWriteJobsMatch, 'ci.yml must define verification jobs before commit-perf-history');
  const preWriteBlock = preWriteJobsMatch[1];
  for (const jobName of ['node-checks', 'build-and-test', 'smoke-tests', 'perf-and-cli-gates']) {
    assert.match(
      preWriteBlock,
      new RegExp(`^  ${jobName}:`, 'm'),
      `ci.yml must define ${jobName} before commit-perf-history`
    );
  }
  assert.doesNotMatch(
    preWriteBlock,
    /contents:\s*write/,
    'all four verification jobs must remain read-only'
  );
  const expectedRootSkipFilter =
    "startsWith(github.ref, 'refs/tags/v') || github.event_name == 'workflow_dispatch' || !contains(github.event.head_commit.message, '[skip ci]')";
  for (const rootJob of ['node-checks', 'build-and-test', 'smoke-tests']) {
    const jobIfMatch = new RegExp(
      `^  ${rootJob}:\\r?\\n(?:    .*\\r?\\n)*?    if:\\s*(.+)$`,
      'm'
    ).exec(preWriteBlock);
    assert.ok(jobIfMatch, `ci.yml must define an if: condition on ${rootJob}`);
    const actualIf = jobIfMatch[1].trim().replace(/^(['"])(.*)\1$/, '$2');
    assert.equal(
      actualIf,
      expectedRootSkipFilter,
      `${rootJob} must exempt refs/tags/v and workflow_dispatch from [skip ci] while preserving the [skip ci] guard`
    );
  }
  const smokeJobMatch = /^  smoke-tests:\r?\n([\s\S]*?)(?=\r?\n  [a-z0-9-]+:|$)/m.exec(preWriteBlock);
  assert.ok(smokeJobMatch, 'ci.yml must define smoke-tests job');
  const smokeJobBlock = smokeJobMatch[1];
  assert.doesNotMatch(
    smokeJobBlock,
    /^    needs:/m,
    'smoke-tests must not declare needs: so it runs in parallel with build-and-test'
  );
  assert.doesNotMatch(
    smokeJobBlock,
    /release-bins/,
    'smoke-tests must not download release-bins artifacts'
  );
  assert.match(ci, /  perf-and-cli-gates:\r?\n    needs: build-and-test/);
  assert.match(
    ci,
    /  commit-perf-history:\r?\n    needs: \[node-checks, build-and-test, smoke-tests, perf-and-cli-gates\]/
  );
  assert.match(
    ci,
    /  publish-release:\r?\n    needs: \[node-checks, build-and-test, smoke-tests, perf-and-cli-gates\]/
  );

  const autotune = fs.readFileSync(
    path.join(REPO_ROOT, '.github', 'workflows', 'weekly-autotune.yml'),
    'utf8'
  );
  assert.match(
    autotune,
    /^permissions:\r?\n  contents: read/m,
    'weekly-autotune.yml must set top-level contents: read'
  );
  const autotunePreWriteMatch = /^jobs:\r?\n([\s\S]*?)(?=\r?\n  commit-autotune:)/m.exec(autotune);
  assert.ok(
    autotunePreWriteMatch,
    'weekly-autotune.yml must define autotune before commit-autotune'
  );
  const autotunePreWriteBlock = autotunePreWriteMatch[1];
  assert.match(
    autotunePreWriteBlock,
    /^  autotune:/m,
    'weekly-autotune.yml must define autotune before commit-autotune'
  );
  assert.doesNotMatch(
    autotunePreWriteBlock,
    /contents:\s*write/,
    'autotune job must remain read-only'
  );
  assert.match(
    autotune,
    /  commit-autotune:\r?\n    needs: autotune/,
    'commit-autotune must depend on autotune'
  );
  assert.match(autotune, /ROUNDS:\s*\$\{\{\s*github\.event\.inputs\.rounds\s*\}\}/);
  assert.match(autotune, /ITERATIONS:\s*\$\{\{\s*github\.event\.inputs\.iterations\s*\}\}/);
  assert.match(autotune, /\$env:ROUNDS/);
  assert.match(autotune, /\$env:ITERATIONS/);
}

// 6. pwsh native command error handling lint catches piped & chained violations and allows safe/intentional patterns.
{
  const passingSteps = `
jobs:
  test:
    steps:
      - name: Strict preference enabled
        shell: pwsh
        run: |
          $ErrorActionPreference = 'Stop'
          $PSNativeCommandUseErrorActionPreference = $true
          node tools/perf/autotune_loop.mjs | Tee-Object -FilePath out.json
          git status
          git push

      - name: Single trailing unpiped native command
        shell: pwsh
        run: |
          $lines = Get-Content file.txt | Where-Object { $_.Trim() -ne "" }
          cargo test -p syki-win pii

      - name: Per-command LASTEXITCODE guards
        shell: pwsh
        run: |
          node a.mjs
          if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
          cargo test --workspace
          if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

      - name: Intentional LASTEXITCODE capture (Smoke Tests style)
        shell: pwsh
        run: |
          node tests/smoke/run.mjs --json-out smoke-result.json
          $ec = $LASTEXITCODE
          if ($ec -ne 0 -and (Test-Path smoke-result.json)) {
            Write-Host "::error::failed"
          }
          exit $ec

      - name: Intentional probe and mutually exclusive terminal commands (Publish Release style)
        shell: pwsh
        run: |
          $exists = $true
          try { gh release view v1.0.0 2>$null | Out-Null } catch { $exists = $false }
          if ($LASTEXITCODE -ne 0) { $exists = $false }
          if ($exists) {
            gh release upload v1.0.0 app.zip --clobber
          } else {
            gh release create v1.0.0 app.zip --generate-notes
          }

      - name: Non-pwsh bash step is ignored
        shell: bash
        run: |
          node a.mjs | tee out.txt
          git status
          git push
`;
  assert.deepEqual(findUnguardedPwshNativeCommands(passingSteps), []);
  assert.equal(
    checkWorkflowPwshNativeErrorHandling([{ name: 'good.yml', content: passingSteps }]).ok,
    true
  );

  const pipedViolation = `
jobs:
  test:
    steps:
      - name: Piped native command without guard
        shell: pwsh
        run: |
          $evalJson = powershell -NoProfile -File evals/rust_and_perf_eval.ps1 | Out-String
          $evalObj = $evalJson | ConvertFrom-Json
      - name: Single-line piped native command
        shell: pwsh
        run: node tools/perf/autotune_loop.mjs | Tee-Object -FilePath out.json
`;
  const pipedHits = findUnguardedPwshNativeCommands(pipedViolation);
  assert.equal(pipedHits.length, 2);
  assert.match(pipedHits[0].reason, /piped native command 'powershell'/);
  assert.match(pipedHits[1].reason, /piped native command 'node'/);
  const pipedCheck = checkWorkflowPwshNativeErrorHandling([
    { name: 'piped.yml', content: pipedViolation },
  ]);
  assert.equal(pipedCheck.ok, false);
  assert.match(pipedCheck.detail, /piped\.yml:L\d+/);

  const chainedViolation = `
jobs:
  test:
    steps:
      - name: Chained git commands without guard
        shell: pwsh
        run: |
          git config user.name "bot"
          git add file.txt
          git commit -m "update"
          git push
`;
  const chainedHits = findUnguardedPwshNativeCommands(chainedViolation);
  assert.equal(chainedHits.length, 3);
  assert.match(chainedHits[0].reason, /non-terminal native command 'git'/);
  assert.equal(
    checkWorkflowPwshNativeErrorHandling([{ name: 'chained.yml', content: chainedViolation }]).ok,
    false
  );

  const nativeBeforeCmdletViolation = `
jobs:
  test:
    steps:
      - name: Native command followed by cmdlet
        shell: pwsh
        run: |
          $changed = git diff --name-only config/perf_params.json
          if ($changed) {
            "improved=true" | Out-File -FilePath $env:GITHUB_OUTPUT -Append
          }
`;
  const beforeCmdletHits = findUnguardedPwshNativeCommands(nativeBeforeCmdletViolation);
  assert.equal(beforeCmdletHits.length, 1);
  assert.match(beforeCmdletHits[0].reason, /non-terminal native command 'git'/);
}

console.log('workflow_hardening_test.mjs: all assertions passed');
