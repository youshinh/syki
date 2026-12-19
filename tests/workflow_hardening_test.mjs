// Unit tests for GitHub Actions workflow hardening static lint checks and repo workflow structure.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkWorkflowArtifactRerunSafe,
  checkWorkflowCargoLocked,
  checkWorkflowCiGate,
  checkWorkflowNoInputInjection,
  checkWorkflowPwshNativeErrorHandling,
  checkWorkflowShaPinnedActions,
  checkWorkflowTopLevelReadOnly,
  findInputInterpolationsInRun,
  findRerunUnsafeArtifactUploads,
  findUnguardedPwshNativeCommands,
  findUnlockedCargoCommands,
  findUnpinnedUses,
  listWorkflowFiles,
  runWorkflowHardeningChecks,
  validateCiGateJob,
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
  assert.ok('ci.workflows_cargo_locked' in results, 'expected ci.workflows_cargo_locked check');
  assert.ok(
    'ci.workflows_artifact_rerun_safe' in results,
    'expected ci.workflows_artifact_rerun_safe check'
  );
  assert.ok('ci.workflows_ci_gate' in results, 'expected ci.workflows_ci_gate check');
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
  for (const jobName of [
    'node-checks',
    'build-and-test',
    'smoke-tests',
    'perf-and-cli-gates',
    'ci-gate',
  ]) {
    assert.match(
      preWriteBlock,
      new RegExp(`^  ${jobName}:`, 'm'),
      `ci.yml must define ${jobName} before commit-perf-history`
    );
  }
  assert.doesNotMatch(
    preWriteBlock,
    /(?:contents|id-token|attestations):\s*write/,
    'all verification jobs and ci-gate must remain read-only'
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
  const nodeChecksJobMatch = /^  node-checks:\r?\n([\s\S]*?)(?=\r?\n  [a-z0-9-]+:|(?![\s\S]))/m.exec(preWriteBlock);
  assert.ok(nodeChecksJobMatch, 'ci.yml must define node-checks job');
  const nodeChecksJobBlock = nodeChecksJobMatch[1];
  assert.match(
    nodeChecksJobBlock,
    /run:\s*node evals\/checks\/bug_hunt_round3_converge\.mjs\b/,
    'node-checks must run evals/checks/bug_hunt_round3_converge.mjs'
  );
  assert.match(
    nodeChecksJobBlock,
    /run:\s*python3 tools\/pii\/evaluate\.py\b/,
    'node-checks must run tools/pii/evaluate.py'
  );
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
  const ciGateJobMatch = /^  ci-gate:\r?\n([\s\S]*?)(?=\r?\n  [a-z0-9-]+:|(?![\s\S]))/m.exec(
    preWriteBlock
  );
  assert.ok(ciGateJobMatch, 'ci.yml must define ci-gate job before commit-perf-history');
  const ciGateBlock = ciGateJobMatch[1];
  assert.match(
    ciGateBlock,
    /^    needs:\s*\[node-checks,\s*build-and-test,\s*smoke-tests,\s*perf-and-cli-gates\]$/m,
    'ci-gate must depend on all four verification jobs'
  );
  assert.match(
    ciGateBlock,
    /^    runs-on:\s*ubuntu-latest$/m,
    'ci-gate must run on ubuntu-latest'
  );
  assert.match(
    ciGateBlock,
    /^    timeout-minutes:\s*5$/m,
    'ci-gate must set timeout-minutes: 5'
  );
  const ciGateIfMatch = /^    if:\s*(.+)$/m.exec(ciGateBlock);
  assert.ok(ciGateIfMatch, 'ci-gate must define an if: condition');
  assert.equal(
    ciGateIfMatch[1].trim().replace(/^(['"])(.*)\1$/, '$2'),
    `always() && (${expectedRootSkipFilter})`,
    'ci-gate must use always() combined with the root [skip ci] guard'
  );
  assert.doesNotMatch(
    ciGateBlock,
    /actions\/checkout/,
    'ci-gate must not check out the repository'
  );
  assert.match(
    ci,
    /  commit-perf-history:\r?\n    needs: \[node-checks, build-and-test, smoke-tests, perf-and-cli-gates\]/
  );
  assert.match(
    ci,
    /  publish-release:\r?\n    needs: \[node-checks, build-and-test, smoke-tests, perf-and-cli-gates\]/
  );

  // build-and-test packages and verifies SHA256SUMS.txt on every CI run, while keeping release ZIP upload tag-only.
  const buildAndTestMatch = /^  build-and-test:\r?\n([\s\S]*?)(?=\r?\n  [a-z0-9-]+:|(?![\s\S]))/m.exec(
    preWriteBlock
  );
  assert.ok(buildAndTestMatch, 'ci.yml must define build-and-test job');
  const buildAndTestBlock = buildAndTestMatch[1];

  const packageStepMatch = /^      - name: Package Release Artifact\r?\n([\s\S]*?)(?=\r?\n      - name:|(?![\s\S]))/m.exec(
    buildAndTestBlock
  );
  assert.ok(packageStepMatch, 'build-and-test must define Package Release Artifact step');
  const packageStepBlock = packageStepMatch[1];
  assert.doesNotMatch(
    packageStepBlock,
    /^        if:/m,
    'Package Release Artifact must run unconditionally in build-and-test (no tag-only if: gate)'
  );
  assert.match(
    packageStepBlock,
    /tools\/ci\/package_release\.ps1\s+-OutDir\s+\$outDir\s+-SkipBuild\b/,
    'Package Release Artifact must invoke package_release.ps1 without -Version on non-tag runs'
  );
  assert.match(
    packageStepBlock,
    /GITHUB_REF_NAME/,
    'Package Release Artifact must read GITHUB_REF_NAME for v* tag pushes'
  );
  assert.match(
    packageStepBlock,
    /tools\/ci\/package_release\.ps1\s+-Version\s+\$ver\s+-OutDir\s+\$outDir\s+-SkipBuild\b/,
    'Package Release Artifact must pass -Version on v* tag pushes'
  );
  assert.match(
    packageStepBlock,
    /SHA256SUMS\.txt/,
    'Package Release Artifact must verify SHA256SUMS.txt'
  );
  assert.match(
    packageStepBlock,
    /\^\(\[0-9a-f\]\{64\}\)  \(\.\+\)\$/,
    'Package Release Artifact must validate SHA256SUMS.txt line format'
  );
  assert.match(
    packageStepBlock,
    /Get-FileHash\s+-Path\s+\$zip\s+-Algorithm\s+SHA256/,
    'Package Release Artifact must verify the release zip SHA-256 digest with Get-FileHash'
  );

  const uploadReleaseStepMatch = /^      - name: Upload Release Artifact\r?\n([\s\S]*?)(?=\r?\n      - name:|(?![\s\S]))/m.exec(
    buildAndTestBlock
  );
  assert.ok(uploadReleaseStepMatch, 'build-and-test must define Upload Release Artifact step');
  const uploadReleaseStepBlock = uploadReleaseStepMatch[1];
  assert.match(
    uploadReleaseStepBlock,
    /^        if:\s*github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/v'\)$/m,
    'Upload Release Artifact must remain gated to v* tag pushes'
  );
  assert.match(
    uploadReleaseStepBlock,
    /dist-release\/syki-v\*\.zip\r?\n\s+dist-release\/SHA256SUMS\.txt/,
    'build-and-test must upload both release zip and SHA256SUMS.txt'
  );

  // Artifact uploads are attempt-scoped and downstream downloads resolve via producer job outputs.
  assert.match(
    ci,
    /release_bins_artifact:\s*release-bins-\$\{\{\s*github\.sha\s*\}\}-\$\{\{\s*github\.run_attempt\s*\}\}/
  );
  assert.match(
    ci,
    /release_zip_artifact:\s*release-zip-\$\{\{\s*github\.sha\s*\}\}-\$\{\{\s*github\.run_attempt\s*\}\}/
  );
  assert.match(
    ci,
    /perf_history_artifact:\s*perf-history-\$\{\{\s*github\.sha\s*\}\}-\$\{\{\s*github\.run_attempt\s*\}\}/
  );
  assert.match(
    ci,
    /name:\s*\$\{\{\s*needs\.build-and-test\.outputs\.release_bins_artifact\s*\}\}/
  );
  assert.match(
    ci,
    /name:\s*\$\{\{\s*needs\.perf-and-cli-gates\.outputs\.perf_history_artifact\s*\}\}/
  );
  assert.match(
    ci,
    /name:\s*\$\{\{\s*needs\.build-and-test\.outputs\.release_zip_artifact\s*\}\}/
  );

  // commit-perf-history must not request attestation or OIDC write permissions,
  // must mint a SHA-pinned GitHub App token for checkout and gh CLI, must omit [skip ci],
  // must guard against recursive perf-history push loops, and must clear $LASTEXITCODE after auto-merge.
  const commitPerfMatch = /^  commit-perf-history:\r?\n([\s\S]*?)(?=\r?\n  publish-release:)/m.exec(ci);
  assert.ok(commitPerfMatch, 'ci.yml must define commit-perf-history before publish-release');
  const commitPerfBlock = commitPerfMatch[1];
  assert.doesNotMatch(
    commitPerfBlock,
    /(?:id-token|attestations):\s*write/,
    'commit-perf-history must not grant id-token or attestations write permissions'
  );
  assert.match(
    commitPerfBlock,
    /uses:\s*actions\/create-github-app-token@[0-9a-f]{40}\b/,
    'commit-perf-history must pin actions/create-github-app-token to a 40-char commit SHA'
  );
  assert.match(
    commitPerfBlock,
    /token:\s*\$\{\{\s*steps\.app-token\.outputs\.token\s*\}\}/,
    'commit-perf-history must pass the GitHub App token to actions/checkout'
  );
  assert.match(
    commitPerfBlock,
    /GH_TOKEN:\s*\$\{\{\s*steps\.app-token\.outputs\.token\s*\}\}/,
    'commit-perf-history must pass GH_TOKEN from steps.app-token.outputs.token'
  );
  assert.doesNotMatch(
    commitPerfBlock,
    /GH_TOKEN:\s*\$\{\{\s*(?:github\.token|secrets\.GITHUB_TOKEN)\s*\}\}/,
    'commit-perf-history must not use github.token for bot PR creation'
  );
  assert.doesNotMatch(
    commitPerfBlock,
    /\[skip ci\]/,
    'commit-perf-history must not include [skip ci] in its commit message'
  );
  for (const guardedFile of [
    'docs/perf-history.jsonl',
    'docs/PERF_HISTORY.md',
    'docs/autotune-history.jsonl',
    'docs/AUTOTUNE_HISTORY.md',
  ]) {
    assert.ok(
      commitPerfBlock.includes(`'${guardedFile}'`),
      `commit-perf-history loop guard must cover ${guardedFile}`
    );
  }
  assert.match(
    commitPerfBlock,
    /\$env:GITHUB_EVENT_NAME -eq 'push'/,
    'commit-perf-history loop guard must scope skipping to push events'
  );
  assert.match(
    commitPerfBlock,
    /gh pr merge chore\/perf-history --auto --squash\b/,
    'commit-perf-history must request squash auto-merge for chore/perf-history'
  );
  assert.match(
    commitPerfBlock,
    /\$global:LASTEXITCODE\s*=\s*0/,
    'commit-perf-history must reset $global:LASTEXITCODE after optional auto-merge'
  );

  // publish-release grants least-privilege attestation permissions, verifies SHA256SUMS.txt,
  // attests build provenance with a 40-char SHA, and uploads both ZIP and SHA256SUMS.txt.
  const publishReleaseMatch = /^  publish-release:\r?\n([\s\S]*)$/m.exec(ci);
  assert.ok(publishReleaseMatch, 'ci.yml must define publish-release');
  const publishBlock = publishReleaseMatch[1];
  assert.match(
    publishBlock,
    /^    if:\s*github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/v'\)$/m,
    'publish-release must remain gated to v* tag pushes'
  );
  assert.match(publishBlock, /permissions:\r?\n(?:\s+\S+:.*\r?\n)*?\s+contents:\s*write/);
  assert.match(publishBlock, /permissions:\r?\n(?:\s+\S+:.*\r?\n)*?\s+id-token:\s*write/);
  assert.match(publishBlock, /permissions:\r?\n(?:\s+\S+:.*\r?\n)*?\s+attestations:\s*write/);
  assert.match(
    publishBlock,
    /uses:\s*actions\/attest-build-provenance@[0-9a-f]{40}\b/,
    'publish-release must pin actions/attest-build-provenance to a 40-char commit SHA'
  );
  assert.match(
    publishBlock,
    /Get-FileHash\s+-Path\s+\$zip\s+-Algorithm\s+SHA256/,
    'publish-release must verify the release zip SHA-256 against SHA256SUMS.txt'
  );
  assert.match(
    publishBlock,
    /gh release upload \$tag \$zip \$sums\b/,
    'publish-release must upload both $zip and $sums on existing releases'
  );
  assert.match(
    publishBlock,
    /gh release create \$tag \$zip \$sums\b/,
    'publish-release must attach both $zip and $sums on new releases'
  );

  // package_release.ps1 always enforces Cargo.toml [workspace.package] version and writes SHA256SUMS.txt.
  const pkgScript = fs.readFileSync(
    path.join(REPO_ROOT, 'tools', 'ci', 'package_release.ps1'),
    'utf8'
  );
  assert.match(pkgScript, /\\\[workspace\\\.package\\\]/, 'package_release.ps1 must parse [workspace.package]');
  assert.match(pkgScript, /Version mismatch:/, 'package_release.ps1 must reject mismatched -Version');
  assert.match(
    pkgScript,
    /Get-FileHash\s+-Path\s+\$zipPath\s+-Algorithm\s+SHA256/,
    'package_release.ps1 must compute SHA-256 of the release zip'
  );
  assert.match(pkgScript, /SHA256SUMS\.txt/, 'package_release.ps1 must write SHA256SUMS.txt');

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
  assert.match(
    autotune,
    /adopted_artifact:\s*weekly-autotune-adopted-\$\{\{\s*github\.run_id\s*\}\}-\$\{\{\s*github\.run_attempt\s*\}\}/
  );
  assert.match(
    autotune,
    /name:\s*\$\{\{\s*needs\.autotune\.outputs\.adopted_artifact\s*\}\}/
  );

  const commitAutotuneMatch = /^  commit-autotune:\r?\n([\s\S]*)$/m.exec(autotune);
  assert.ok(commitAutotuneMatch, 'weekly-autotune.yml must define commit-autotune');
  const commitAutotuneBlock = commitAutotuneMatch[1];
  assert.match(
    commitAutotuneBlock,
    /permissions:\r?\n(?:\s+\S+:.*\r?\n)*?\s+contents:\s*write/,
    'commit-autotune must grant contents: write'
  );
  assert.match(
    commitAutotuneBlock,
    /permissions:\r?\n(?:\s+\S+:.*\r?\n)*?\s+pull-requests:\s*write/,
    'commit-autotune must grant pull-requests: write'
  );
  assert.match(
    commitAutotuneBlock,
    /uses:\s*actions\/create-github-app-token@[0-9a-f]{40}\b/,
    'commit-autotune must pin actions/create-github-app-token to a 40-char commit SHA'
  );
  assert.match(
    commitAutotuneBlock,
    /token:\s*\$\{\{\s*steps\.app-token\.outputs\.token\s*\}\}/,
    'commit-autotune must pass the GitHub App token to actions/checkout'
  );
  assert.match(
    commitAutotuneBlock,
    /GH_TOKEN:\s*\$\{\{\s*steps\.app-token\.outputs\.token\s*\}\}/,
    'commit-autotune must pass GH_TOKEN from steps.app-token.outputs.token'
  );
  assert.doesNotMatch(
    commitAutotuneBlock,
    /GH_TOKEN:\s*\$\{\{\s*(?:github\.token|secrets\.GITHUB_TOKEN)\s*\}\}/,
    'commit-autotune must not use github.token for bot PR creation'
  );
  assert.match(
    commitAutotuneBlock,
    /git checkout -B chore\/weekly-autotune origin\/main\b/,
    'commit-autotune must reset chore/weekly-autotune onto origin/main'
  );
  assert.match(
    commitAutotuneBlock,
    /git push --force origin chore\/weekly-autotune\b/,
    'commit-autotune must force-push to origin chore/weekly-autotune'
  );
  assert.match(
    commitAutotuneBlock,
    /gh pr list --head chore\/weekly-autotune --base main --state open\b/,
    'commit-autotune must check for an open PR from chore/weekly-autotune to main'
  );
  assert.match(
    commitAutotuneBlock,
    /gh pr create --base main --head chore\/weekly-autotune\b/,
    'commit-autotune must open a PR from chore/weekly-autotune to main when none exists'
  );
  assert.match(
    commitAutotuneBlock,
    /gh pr merge chore\/weekly-autotune --auto --squash\b/,
    'commit-autotune must request squash auto-merge for chore/weekly-autotune'
  );
  assert.match(
    commitAutotuneBlock,
    /\$global:LASTEXITCODE\s*=\s*0/,
    'commit-autotune must reset $global:LASTEXITCODE after optional auto-merge'
  );
  assert.doesNotMatch(
    commitAutotuneBlock,
    /^\s*git push\s*(?:#.*)?$/m,
    'commit-autotune must not run bare git push'
  );
  assert.doesNotMatch(
    commitAutotuneBlock,
    /\bgit push\b[^\r\n]*\bmain\b/,
    'commit-autotune must not push directly to main'
  );
  assert.doesNotMatch(
    commitAutotuneBlock,
    /\[skip ci\]/,
    'commit-autotune must not include [skip ci] in its commit message'
  );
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

// 7. Cargo --locked / --frozen enforcement across single-line and multi-line run: blocks.
{
  const goodWorkflow = `
jobs:
  verify:
    steps:
      - name: Fmt (exempt)
        run: cargo fmt --all -- --check
      - name: Clippy locked
        run: cargo clippy --locked --workspace --all-targets -- -D warnings
      - name: Build frozen
        run: cargo --frozen build --release --bins
      - name: Multi-line locked and exempt
        shell: pwsh
        run: |
          # cargo test --workspace (comment ignored)
          echo "cargo build --release"
          cargo --version
          cargo test --locked --workspace
          cargo metadata --locked --format-version 1
          cargo check \`
            --locked \`
            --workspace
`;
  assert.deepEqual(findUnlockedCargoCommands(goodWorkflow), []);
  assert.equal(
    checkWorkflowCargoLocked([{ name: '.github/workflows/good.yml', content: goodWorkflow }]).ok,
    true
  );

  const badSingleLine = `
jobs:
  verify:
    steps:
      - name: Unlocked clippy
        run: cargo clippy --workspace --all-targets -- -D warnings
      - name: Unlocked bench
        run: cargo bench --workspace
      - name: Locked after separator is invalid
        run: cargo test --workspace -- --locked
`;
  const singleHits = findUnlockedCargoCommands(badSingleLine);
  assert.equal(singleHits.length, 3);
  assert.deepEqual(
    singleHits.map((h) => [h.line, h.subcommand]),
    [
      [6, 'clippy'],
      [8, 'bench'],
      [10, 'test'],
    ]
  );

  const badMultiLine = `
jobs:
  verify:
    steps:
      - name: Multi-line unlocked commands
        shell: pwsh
        run: |
          cargo fmt --all -- --check
          cargo build --release --workspace
          RUST_BACKTRACE=1 cargo test -p syki-win pii # --locked
          cargo doc --no-deps && cargo fetch
          cargo run --bin syki-cli -- --version
          cargo check --workspace
          cargo metadata --format-version 1
`;
  const multiHits = findUnlockedCargoCommands(badMultiLine);
  assert.equal(multiHits.length, 7);
  assert.deepEqual(
    multiHits.map((h) => [h.line, h.subcommand]),
    [
      [9, 'build'],
      [10, 'test'],
      [11, 'doc'],
      [11, 'fetch'],
      [12, 'run'],
      [13, 'check'],
      [14, 'metadata'],
    ]
  );

  const checkRes = checkWorkflowCargoLocked([
    { name: '.github/workflows/bad.yml', content: badSingleLine },
  ]);
  assert.equal(checkRes.ok, false);
  assert.match(checkRes.detail, /\.github\/workflows\/bad\.yml:L6/);
  assert.match(checkRes.detail, /\.github\/workflows\/bad\.yml:L10/);
}

// 8. actions/upload-artifact rerun collision protection (github.run_attempt in name: or overwrite: true).
{
  const compliantWorkflow = `
jobs:
  build:
    steps:
      - name: Upload attempt-scoped artifact
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        with:
          name: release-bins-\${{ github.sha }}-\${{ github.run_attempt }}
          path: |
            target/release/syki.exe
            target/release/syki-cli.exe
      - name: Upload with overwrite true
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        with:
          name: static-report-\${{ github.sha }}
          overwrite: true
          path: report.json
      - uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        with:
          overwrite: 'true' # quoted true is accepted
          path: logs/
      - name: Download artifact is ignored
        uses: actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093 # v4.3.0
        with:
          name: \${{ needs.build.outputs.release_bins_artifact }}
          path: target/release
`;
  assert.deepEqual(findRerunUnsafeArtifactUploads(compliantWorkflow), []);
  assert.equal(
    checkWorkflowArtifactRerunSafe([{ name: '.github/workflows/good.yml', content: compliantWorkflow }]).ok,
    true
  );

  const nonCompliantWorkflow = `
jobs:
  build:
    steps:
      - name: Static sha name without overwrite
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        with:
          name: release-bins-\${{ github.sha }}
          path: |
            target/release/syki.exe
      - name: Static name with overwrite false
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        with:
          name: perf-history-\${{ github.sha }}
          overwrite: false
          path: perf.json
      - name: Missing name and overwrite
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        with:
          path: out.txt
`;
  const badHits = findRerunUnsafeArtifactUploads(nonCompliantWorkflow);
  assert.equal(badHits.length, 3);
  assert.deepEqual(
    badHits.map((h) => [h.line, h.artifactName]),
    [
      [6, 'release-bins-${{ github.sha }}'],
      [12, 'perf-history-${{ github.sha }}'],
      [18, '(default)'],
    ]
  );

  const badCheck = checkWorkflowArtifactRerunSafe([
    { name: '.github/workflows/bad.yml', content: nonCompliantWorkflow },
  ]);
  assert.equal(badCheck.ok, false);
  assert.match(badCheck.detail, /\.github\/workflows\/bad\.yml:L6/);
  assert.match(badCheck.detail, /\.github\/workflows\/bad\.yml:L12/);
  assert.match(badCheck.detail, /\.github\/workflows\/bad\.yml:L18/);
}

// 9. Aggregate ci-gate validation rejects missing gate, wrong ordering, write scopes,
//    missing always(), omitted or newly added unwired verification jobs, and weak checks.
{
  const validCiWorkflow = `
name: CI
permissions:
  contents: read
jobs:
  node-checks:
    runs-on: ubuntu-latest
    steps:
      - run: echo node
  build-and-test:
    runs-on: windows-latest
    steps:
      - run: echo build
  smoke-tests:
    runs-on: windows-latest
    steps:
      - run: echo smoke
  perf-and-cli-gates:
    needs: build-and-test
    runs-on: windows-latest
    steps:
      - run: echo perf
  ci-gate:
    needs: [node-checks, build-and-test, smoke-tests, perf-and-cli-gates]
    runs-on: ubuntu-latest
    timeout-minutes: 5
    if: always() && !contains(github.event.head_commit.message, '[skip ci]')
    steps:
      - name: Verify
        env:
          NODE_RES: \${{ needs.node-checks.result }}
          BUILD_RES: \${{ needs.build-and-test.result }}
          SMOKE_RES: \${{ needs.smoke-tests.result }}
          PERF_RES: \${{ needs.perf-and-cli-gates.result }}
        run: |
          for r in "$NODE_RES" "$BUILD_RES" "$SMOKE_RES" "$PERF_RES"; do
            if [ "$r" != "success" ]; then
              exit 1
            fi
          done
  commit-perf-history:
    needs: [node-checks, build-and-test, smoke-tests, perf-and-cli-gates]
    permissions:
      contents: write
    runs-on: windows-latest
    steps:
      - run: echo commit
`;
  assert.deepEqual(validateCiGateJob(validCiWorkflow), []);
  assert.equal(
    checkWorkflowCiGate([{ name: '.github/workflows/ci.yml', content: validCiWorkflow }]).ok,
    true
  );

  // Missing ci-gate job
  const missingGate = validCiWorkflow.replace(/  ci-gate:[\s\S]*?(?=  commit-perf-history:)/, '');
  assert.ok(validateCiGateJob(missingGate).some((p) => /missing aggregate 'ci-gate'/.test(p)));
  assert.equal(
    checkWorkflowCiGate([{ name: '.github/workflows/ci.yml', content: missingGate }]).ok,
    false
  );

  // Omitted verification job in ci-gate needs:
  const omittedJob = validCiWorkflow.replace(
    'needs: [node-checks, build-and-test, smoke-tests, perf-and-cli-gates]',
    'needs: [node-checks, build-and-test, smoke-tests]'
  );
  assert.ok(
    validateCiGateJob(omittedJob).some((p) =>
      /missing verification job\(s\): perf-and-cli-gates/.test(p)
    )
  );

  // Newly added verification job not wired into ci-gate
  const addedUnwiredJob = validCiWorkflow.replace(
    '  ci-gate:',
    '  extra-lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo lint\n  ci-gate:'
  );
  assert.ok(
    validateCiGateJob(addedUnwiredJob).some((p) =>
      /missing verification job\(s\): extra-lint/.test(p)
    )
  );

  // ci-gate defined after write job
  const gateAfterWrite = `
permissions:
  contents: read
jobs:
  node-checks:
    runs-on: ubuntu-latest
    steps:
      - run: echo node
  commit-perf-history:
    permissions:
      contents: write
    runs-on: windows-latest
    steps:
      - run: echo commit
  ci-gate:
    needs: [node-checks]
    runs-on: ubuntu-latest
    if: always()
    steps:
      - env:
          NODE_RES: \${{ needs.node-checks.result }}
        run: |
          if [ "$NODE_RES" != "success" ]; then exit 1; fi
`;
  assert.ok(
    validateCiGateJob(gateAfterWrite).some((p) => /must be defined before write job/.test(p))
  );

  // ci-gate with write permission
  const writableGate = validCiWorkflow.replace(
    '  ci-gate:\n    needs:',
    '  ci-gate:\n    permissions:\n      contents: write\n    needs:'
  );
  assert.ok(validateCiGateJob(writableGate).some((p) => /must remain read-only/.test(p)));

  // ci-gate missing always()
  const noAlwaysGate = validCiWorkflow.replace(
    "if: always() && !contains(github.event.head_commit.message, '[skip ci]')",
    "if: !contains(github.event.head_commit.message, '[skip ci]')"
  );
  assert.ok(validateCiGateJob(noAlwaysGate).some((p) => /must use always\(\)/.test(p)));

  // ci-gate missing env mapping for one upstream job
  const missingEnvBinding = validCiWorkflow.replace(
    '          PERF_RES: ${{ needs.perf-and-cli-gates.result }}\n',
    ''
  );
  assert.ok(
    validateCiGateJob(missingEnvBinding).some((p) =>
      /must pass needs\.perf-and-cli-gates\.result via env:/.test(p)
    )
  );

  // ci-gate does not reject non-success results
  const weakGate = validCiWorkflow.replace(
    '          for r in "$NODE_RES" "$BUILD_RES" "$SMOKE_RES" "$PERF_RES"; do\n            if [ "$r" != "success" ]; then\n              exit 1\n            fi\n          done',
    '          echo "$NODE_RES $BUILD_RES $SMOKE_RES $PERF_RES"'
  );
  assert.ok(
    validateCiGateJob(weakGate).some((p) => /compare upstream results against "success"/.test(p))
  );

  // ci-gate checking out repo is rejected
  const checkoutGate = validCiWorkflow.replace(
    '    steps:\n      - name: Verify',
    '    steps:\n      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262\n      - name: Verify'
  );
  assert.ok(
    validateCiGateJob(checkoutGate).some((p) => /must not check out the repository/.test(p))
  );
}

console.log('workflow_hardening_test.mjs: all assertions passed');
