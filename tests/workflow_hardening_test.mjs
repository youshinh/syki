// Unit tests for GitHub Actions workflow hardening static lint checks and repo workflow structure.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkWorkflowArtifactRerunSafe,
  checkWorkflowCargoLocked,
  checkWorkflowNoInputInjection,
  checkWorkflowPwshNativeErrorHandling,
  checkWorkflowShaPinnedActions,
  checkWorkflowTopLevelReadOnly,
  findInputInterpolationsInRun,
  findInvokedShellScripts,
  findRerunUnsafeArtifactUploads,
  findUnguardedPwshNativeCommands,
  findUnlockedCargoCommands,
  findUnlockedCargoCommandsInShellScript,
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
  assert.ok('ci.workflows_cargo_locked' in results, 'expected ci.workflows_cargo_locked check');
  assert.ok(
    'ci.workflows_artifact_rerun_safe' in results,
    'expected ci.workflows_artifact_rerun_safe check'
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
  assert.match(
    ci,
    /^on:\r?\n(?:  [^\r\n]*\r?\n)*?  merge_group:/m,
    'ci.yml must declare merge_group trigger for GitHub Merge Queue support'
  );
  const concurrencyMatch =
    /^concurrency:\r?\n  group: ci-\$\{\{ github\.workflow \}\}-\$\{\{ \(github\.event_name == 'pull_request' && github\.event\.pull_request\.number\) \|\| \(github\.event_name == 'push' && format\('\{0\}-\{1\}', github\.ref, github\.sha\)\) \|\| github\.ref \}\}\r?\n  cancel-in-progress: \$\{\{ ([^\r\n]+) \}\}/m.exec(
      ci
    );
  assert.ok(
    concurrencyMatch,
    'ci.yml must define event-aware workflow-level concurrency isolating pushes per ref and commit and cancelling superseded PR runs only'
  );
  assert.equal(
    concurrencyMatch[1].trim(),
    "github.event_name == 'pull_request'",
    'ci.yml workflow concurrency must preserve cancel-in-progress: false for merge_group (only cancelling pull_request)'
  );
  assert.doesNotMatch(
    concurrencyMatch[1],
    /\bmerge_group\b/,
    'ci.yml workflow concurrency cancel-in-progress must never match merge_group'
  );
  assert.match(
    ci,
    /^      - name: Deploy Perf & Memory Benchmark & Regression Gate\r?\n        if: github\.event_name == 'push' \|\| github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group' \|\| github\.event_name == 'workflow_dispatch'$/m,
    'Deploy Perf & Memory Benchmark & Regression Gate must run on push, pull_request, merge_group, and workflow_dispatch'
  );
  assert.match(
    ci,
    /^      - name: Upload Perf Artifacts\r?\n        if: github\.event_name == 'push' \|\| github\.event_name == 'workflow_dispatch'$/m,
    'Upload Perf Artifacts must remain restricted to push and workflow_dispatch'
  );

  const preWriteJobsMatch = /^jobs:\r?\n([\s\S]*?)(?=\r?\n  commit-perf-history:)/m.exec(ci);
  assert.ok(preWriteJobsMatch, 'ci.yml must define verification jobs before commit-perf-history');
  const preWriteBlock = preWriteJobsMatch[1];
  for (const jobName of [
    'node-checks',
    'rust-lint-and-test',
    'build-release',
    'smoke-tests',
    'perf-and-cli-gates',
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
    'all five verification jobs must remain read-only'
  );
  const expectedRootSkipFilter =
    "startsWith(github.ref, 'refs/tags/v') || github.event_name == 'workflow_dispatch' || github.event_name == 'merge_group' || !contains(github.event.head_commit.message, '[skip ci]')";
  for (const rootJob of ['node-checks', 'rust-lint-and-test', 'build-release', 'smoke-tests']) {
    const jobIfMatch = new RegExp(
      `^  ${rootJob}:\\r?\\n(?:    .*\\r?\\n)*?    if:\\s*(.+)$`,
      'm'
    ).exec(preWriteBlock);
    assert.ok(jobIfMatch, `ci.yml must define an if: condition on ${rootJob}`);
    const actualIf = jobIfMatch[1].trim().replace(/^(['"])(.*)\1$/, '$2');
    assert.equal(
      actualIf,
      expectedRootSkipFilter,
      `${rootJob} must exempt refs/tags/v, workflow_dispatch, and merge_group from [skip ci] while preserving the [skip ci] guard`
    );
  }
  const perfCliJobMatch = /^  perf-and-cli-gates:\r?\n([\s\S]*?)(?=\r?\n  [a-z0-9-]+:|(?![\s\S]))/m.exec(
    preWriteBlock
  );
  assert.ok(perfCliJobMatch, 'ci.yml must define perf-and-cli-gates job');
  const perfCliJobBlock = perfCliJobMatch[1];
  assert.doesNotMatch(
    perfCliJobBlock,
    /^    if:/m,
    'perf-and-cli-gates must not define a job-level if: that skips merge_group runs'
  );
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
    /bash -n\b/,
    'node-checks must run bash -n syntax check on shell scripts'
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
    'smoke-tests must not declare needs: so it runs in parallel with rust-lint-and-test and build-release'
  );
  assert.doesNotMatch(
    smokeJobBlock,
    /release-bins/,
    'smoke-tests must not download release-bins artifacts'
  );
  assert.match(ci, /  perf-and-cli-gates:\r?\n    needs: build-release/);
  assert.match(
    ci,
    /  commit-perf-history:\r?\n    needs: \[node-checks, rust-lint-and-test, build-release, smoke-tests, perf-and-cli-gates\]/
  );
  assert.doesNotMatch(
    ci,
    /^  publish-release:/m,
    'ci.yml must replace the coupled publish-release job with independent platform publish jobs'
  );
  assert.match(
    ci,
    /  publish-windows-release:\r?\n    needs: \[node-checks, rust-lint-and-test, build-release, smoke-tests, perf-and-cli-gates\]/
  );
  assert.match(
    ci,
    /  publish-macos-release:\r?\n    needs: \[node-checks, build-macos\]/
  );

  // rust-lint-and-test runs lint/tests in parallel with build-release and caches on failure.
  const rustLintAndTestMatch = /^  rust-lint-and-test:\r?\n([\s\S]*?)(?=\r?\n  [a-z0-9-]+:|(?![\s\S]))/m.exec(
    preWriteBlock
  );
  assert.ok(rustLintAndTestMatch, 'ci.yml must define rust-lint-and-test job');
  const rustLintAndTestBlock = rustLintAndTestMatch[1];
  assert.doesNotMatch(
    rustLintAndTestBlock,
    /^    needs:/m,
    'rust-lint-and-test must not declare needs: so it runs in parallel with build-release'
  );
  assert.match(
    rustLintAndTestBlock,
    /uses:\s*Swatinem\/rust-cache@[0-9a-f]{40}[^\r\n]*\r?\n\s+with:\r?\n\s+cache-on-failure:\s*true/,
    'rust-lint-and-test must enable cache-on-failure: true on Swatinem/rust-cache'
  );

  // build-release compiles release binaries, caches on failure, packages and verifies SHA256SUMS.txt on every CI run, while keeping release ZIP upload tag-only.
  const buildReleaseMatch = /^  build-release:\r?\n([\s\S]*?)(?=\r?\n  [a-z0-9-]+:|(?![\s\S]))/m.exec(
    preWriteBlock
  );
  assert.ok(buildReleaseMatch, 'ci.yml must define build-release job');
  const buildReleaseBlock = buildReleaseMatch[1];
  assert.doesNotMatch(
    buildReleaseBlock,
    /^    needs:/m,
    'build-release must not declare needs: so it runs in parallel with rust-lint-and-test'
  );
  assert.match(
    buildReleaseBlock,
    /uses:\s*Swatinem\/rust-cache@[0-9a-f]{40}[^\r\n]*\r?\n\s+with:\r?\n\s+cache-on-failure:\s*true/,
    'build-release must enable cache-on-failure: true on Swatinem/rust-cache'
  );

  assert.match(
    rustLintAndTestBlock,
    /cargo clippy --locked -p syki-core --no-default-features --all-targets -- -D warnings\b/,
    'rust-lint-and-test must run locked clippy on lean syki-core (--no-default-features)'
  );
  assert.match(
    rustLintAndTestBlock,
    /cargo test --locked -p syki-core --no-default-features\b/,
    'rust-lint-and-test must run locked tests on lean syki-core (--no-default-features)'
  );
  assert.match(
    rustLintAndTestBlock,
    /cargo clippy --locked -p syki-cli --all-targets -- -D warnings\b/,
    'rust-lint-and-test must run locked clippy on standalone syki-cli'
  );
  assert.match(
    rustLintAndTestBlock,
    /cargo test --locked -p syki-cli\b/,
    'rust-lint-and-test must run locked tests on standalone syki-cli'
  );

  // build-macos skips merge_group, installs clippy, caches on failure, and enforces strict Clippy lint before macOS unit tests.
  const buildMacosMatch = /^  build-macos:\r?\n([\s\S]*?)(?=\r?\n  [a-z0-9-]+:|(?![\s\S]))/m.exec(
    preWriteBlock
  );
  assert.ok(buildMacosMatch, 'ci.yml must define build-macos job');
  const buildMacosBlock = buildMacosMatch[1];
  const expectedBuildMacosIf =
    "github.event_name != 'merge_group' && (startsWith(github.ref, 'refs/tags/v') || github.event_name == 'workflow_dispatch' || !contains(github.event.head_commit.message, '[skip ci]'))";
  const buildMacosIfMatch = /^    if:\s*(.+)$/m.exec(buildMacosBlock);
  assert.ok(buildMacosIfMatch, 'build-macos must define an if: condition');
  assert.equal(
    buildMacosIfMatch[1].trim().replace(/^(['"])(.*)\1$/, '$2'),
    expectedBuildMacosIf,
    'build-macos must skip merge_group while remaining active on pull_request, push, v* tags, and workflow_dispatch'
  );
  assert.match(
    buildMacosBlock,
    /uses:\s*dtolnay\/rust-toolchain@[0-9a-f]{40}[^\r\n]*\r?\n\s+with:\r?\n\s+components:\s*[^\r\n]*\bclippy\b/,
    'build-macos must install clippy via dtolnay/rust-toolchain'
  );
  assert.match(
    buildMacosBlock,
    /uses:\s*Swatinem\/rust-cache@[0-9a-f]{40}[^\r\n]*\r?\n\s+with:\r?\n\s+cache-on-failure:\s*true/,
    'build-macos must enable cache-on-failure: true on Swatinem/rust-cache'
  );
  const macosClippyRe = /cargo clippy --locked -p syki-mac --all-targets -- -D warnings\b/;
  const macosTestRe = /cargo test --locked -p syki-mac\b/;
  assert.match(
    buildMacosBlock,
    macosClippyRe,
    'build-macos must run strict locked clippy on syki-mac'
  );
  assert.match(
    buildMacosBlock,
    macosTestRe,
    'build-macos must run locked unit tests on syki-mac'
  );
  assert.ok(
    buildMacosBlock.search(macosClippyRe) < buildMacosBlock.search(macosTestRe),
    'build-macos must run Clippy lint before macOS unit tests'
  );
  assert.match(
    buildReleaseBlock,
    /cargo build --locked --release -p syki-gui\b/,
    'build-release must build syki-gui in release mode separately'
  );
  assert.match(
    buildReleaseBlock,
    /cargo build --locked --release -p syki-cli\b/,
    'build-release must build syki-cli in release mode separately to preserve lean dependencies'
  );
  assert.doesNotMatch(
    buildReleaseBlock,
    /cargo build[^\r\n]*--release[^\r\n]*--workspace\b/,
    'build-release must not use unified --workspace release builds that enable syki-core full in syki-cli'
  );

  const packageStepMatch = /^      - name: Package Release Artifact\r?\n([\s\S]*?)(?=\r?\n      - name:|(?![\s\S]))/m.exec(
    buildReleaseBlock
  );
  assert.ok(packageStepMatch, 'build-release must define Package Release Artifact step');
  const packageStepBlock = packageStepMatch[1];
  assert.doesNotMatch(
    packageStepBlock,
    /^        if:/m,
    'Package Release Artifact must run unconditionally in build-release (no tag-only if: gate)'
  );
  assert.match(
    packageStepBlock,
    /tools\/ci\/package_release\.ps1\s+-OutDir\s+\$outDir\s+-SkipBuild\b/,
    'Package Release Artifact must invoke package_release.ps1 without -Version on non-tag runs'
  );
  assert.match(
    packageStepBlock,
    /\$env:GITHUB_EVENT_NAME -eq 'push' -or \$env:GITHUB_EVENT_NAME -eq 'workflow_dispatch'/,
    'Package Release Artifact must treat both push and workflow_dispatch on v* tags as tag releases'
  );
  assert.match(
    packageStepBlock,
    /GITHUB_REF_NAME/,
    'Package Release Artifact must read GITHUB_REF_NAME for v* tag releases'
  );
  assert.match(
    packageStepBlock,
    /tools\/ci\/package_release\.ps1\s+-Version\s+\$ver\s+-OutDir\s+\$outDir\s+-SkipBuild\b/,
    'Package Release Artifact must pass -Version on v* tag releases'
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

  const expectedTagReleaseIf =
    "startsWith(github.ref, 'refs/tags/v') && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')";
  const uploadReleaseStepMatch = /^      - name: Upload Release Artifact\r?\n([\s\S]*?)(?=\r?\n      - name:|(?![\s\S]))/m.exec(
    buildReleaseBlock
  );
  assert.ok(uploadReleaseStepMatch, 'build-release must define Upload Release Artifact step');
  const uploadReleaseStepBlock = uploadReleaseStepMatch[1];
  const uploadReleaseIfMatch = /^        if:\s*(.+)$/m.exec(uploadReleaseStepBlock);
  assert.ok(uploadReleaseIfMatch, 'Upload Release Artifact must define an if: gate');
  assert.equal(
    uploadReleaseIfMatch[1].trim(),
    expectedTagReleaseIf,
    'Upload Release Artifact must be gated to v* tag push or workflow_dispatch'
  );
  assert.match(
    uploadReleaseStepBlock,
    /dist-release\/syki-v\*\.zip\r?\n\s+dist-release\/SHA256SUMS\.txt/,
    'build-release must upload both release zip and SHA256SUMS.txt'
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
    /release_mac_zip_artifact:\s*release-mac-zip-\$\{\{\s*github\.sha\s*\}\}-\$\{\{\s*github\.run_attempt\s*\}\}/
  );
  assert.match(
    ci,
    /perf_history_artifact:\s*perf-history-\$\{\{\s*github\.sha\s*\}\}-\$\{\{\s*github\.run_attempt\s*\}\}/
  );
  assert.match(
    ci,
    /name:\s*\$\{\{\s*needs\.build-release\.outputs\.release_bins_artifact\s*\}\}/
  );
  assert.match(
    ci,
    /name:\s*\$\{\{\s*needs\.perf-and-cli-gates\.outputs\.perf_history_artifact\s*\}\}/
  );
  assert.match(
    ci,
    /name:\s*\$\{\{\s*needs\.build-release\.outputs\.release_zip_artifact\s*\}\}/
  );
  assert.match(
    ci,
    /name:\s*\$\{\{\s*needs\.build-macos\.outputs\.release_mac_zip_artifact\s*\}\}/
  );

  // commit-perf-history runs on ubuntu-latest with a job-level concurrency lock,
  // must not request attestation or OIDC write permissions,
  // must mint a SHA-pinned GitHub App token for checkout and gh CLI, must omit [skip ci],
  // must guard against recursive perf-history push loops, and must keep auto-merge non-fatal.
  const commitPerfMatch = /^  commit-perf-history:\r?\n([\s\S]*?)(?=\r?\n  publish-windows-release:)/m.exec(ci);
  assert.ok(commitPerfMatch, 'ci.yml must define commit-perf-history before publish-windows-release');
  const commitPerfBlock = commitPerfMatch[1];
  const commitPerfIfMatch = /^    if:\s*(.+)$/m.exec(commitPerfBlock);
  assert.ok(commitPerfIfMatch, 'commit-perf-history must define an if: condition');
  assert.doesNotMatch(
    commitPerfIfMatch[1],
    /\bmerge_group\b/,
    'commit-perf-history must not run on merge_group events'
  );
  assert.match(
    commitPerfBlock,
    /^    runs-on:\s*ubuntu-latest$/m,
    'commit-perf-history must run on ubuntu-latest'
  );
  assert.match(
    commitPerfBlock,
    /^    concurrency:\r?\n      group: perf-history-branch\r?\n      cancel-in-progress: false$/m,
    'commit-perf-history must serialize pushes under concurrency group perf-history-branch'
  );
  assert.doesNotMatch(
    commitPerfBlock,
    /(?:id-token|attestations):\s*write/,
    'commit-perf-history must not grant id-token or attestations write permissions'
  );
  assert.doesNotMatch(
    commitPerfBlock,
    /^    if:[^\r\n]*secrets\./m,
    'commit-perf-history must not reference secrets.* in job-level if:'
  );
  const perfPreflightIdx = commitPerfBlock.indexOf('id: check-app-creds');
  const perfTokenIdx = commitPerfBlock.indexOf('actions/create-github-app-token@');
  assert.ok(perfPreflightIdx !== -1, 'commit-perf-history must define id: check-app-creds step');
  assert.ok(
    perfTokenIdx !== -1 && perfPreflightIdx < perfTokenIdx,
    'commit-perf-history must run check-app-creds before actions/create-github-app-token'
  );
  const perfPreflightMatch =
    /^      - name: .+\r?\n        id: check-app-creds\r?\n([\s\S]*?)(?=\r?\n      - name:)/m.exec(
      commitPerfBlock
    );
  assert.ok(perfPreflightMatch, 'commit-perf-history must define a check-app-creds preflight step');
  const perfPreflightBlock = perfPreflightMatch[1];
  assert.match(
    perfPreflightBlock,
    /shell:\s*bash\b/,
    'commit-perf-history check-app-creds must use bash'
  );
  assert.match(
    perfPreflightBlock,
    /BOT_APP_ID:\s*\$\{\{\s*vars\.BOT_APP_ID \|\| secrets\.BOT_APP_ID\s*\}\}/,
    'commit-perf-history check-app-creds must pass BOT_APP_ID via env'
  );
  assert.match(
    perfPreflightBlock,
    /BOT_APP_PRIVATE_KEY:\s*\$\{\{\s*secrets\.BOT_APP_PRIVATE_KEY\s*\}\}/,
    'commit-perf-history check-app-creds must pass BOT_APP_PRIVATE_KEY via env'
  );
  assert.match(
    perfPreflightBlock,
    /configured=true.*GITHUB_OUTPUT/,
    'commit-perf-history check-app-creds must write configured=true to GITHUB_OUTPUT'
  );
  assert.match(
    perfPreflightBlock,
    /configured=false.*GITHUB_OUTPUT/,
    'commit-perf-history check-app-creds must write configured=false to GITHUB_OUTPUT'
  );
  assert.match(
    perfPreflightBlock,
    /::warning::[^\r\n]*BOT_APP_ID[^\r\n]*BOT_APP_PRIVATE_KEY/,
    'commit-perf-history check-app-creds must emit a ::warning:: naming BOT_APP_ID and BOT_APP_PRIVATE_KEY'
  );
  assert.match(
    perfPreflightBlock,
    /GITHUB_STEP_SUMMARY/,
    'commit-perf-history check-app-creds must write a setup notice to GITHUB_STEP_SUMMARY'
  );
  assert.doesNotMatch(
    perfPreflightBlock,
    /echo[^\r\n]*\$\{?(?:BOT_APP_ID|BOT_APP_PRIVATE_KEY|bot_app_id|bot_app_private_key)\b/,
    'commit-perf-history check-app-creds must never echo credential values'
  );
  for (const gatedStep of [
    'Generate GitHub App Token',
    'Checkout',
    'Setup Node.js',
    'Download Perf Artifacts',
    'Record Perf History to perf-data Branch',
  ]) {
    const escaped = gatedStep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const stepMatch = new RegExp(
      `^      - name: ${escaped}\\r?\\n([\\s\\S]*?)(?=\\r?\\n      - name:|(?![\\s\\S]))`,
      'm'
    ).exec(commitPerfBlock);
    assert.ok(stepMatch, `commit-perf-history must define step '${gatedStep}'`);
    assert.match(
      stepMatch[1],
      /^        if:\s*steps\.check-app-creds\.outputs\.configured == 'true'$/m,
      `commit-perf-history step '${gatedStep}' must be gated on steps.check-app-creds.outputs.configured == 'true'`
    );
  }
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
  assert.doesNotMatch(
    commitPerfBlock,
    /pull-requests:\s*write/,
    'commit-perf-history must not request pull-requests: write when decoupled from main'
  );
  assert.doesNotMatch(
    commitPerfBlock,
    /\[skip ci\]/,
    'commit-perf-history must not include [skip ci] in its commit message'
  );
  assert.match(
    commitPerfBlock,
    /git worktree add --orphan -b perf-data perf-data-wt/,
    'commit-perf-history must initialize a dedicated perf-data orphan branch'
  );
  assert.match(
    commitPerfBlock,
    /git -C perf-data-wt push origin perf-data\b/,
    'commit-perf-history must push exclusively to the perf-data branch'
  );
  assert.doesNotMatch(
    commitPerfBlock,
    /git\b[^\r\n]*\bpush\b[^\r\n]*(?:\bmain\b|--force\b)|gh pr (?:create|merge)\b/,
    'commit-perf-history must never push to main, force-push, or open/merge PRs into main'
  );
  assert.match(
    commitPerfBlock,
    /shell:\s*bash\b/,
    'commit-perf-history must use bash on ubuntu-latest'
  );

  // publish-windows-release and publish-macos-release run independently on ubuntu-latest,
  // serialize GitHub Release creation/uploads under a shared per-tag concurrency group,
  // grant least-privilege attestation permissions, verify checksums with sha256sum,
  // attest build provenance with a 40-char SHA, and publish platform assets + checksums.
  const publishWindowsMatch =
    /^  publish-windows-release:\r?\n([\s\S]*?)(?=\r?\n  publish-macos-release:)/m.exec(ci);
  assert.ok(
    publishWindowsMatch,
    'ci.yml must define publish-windows-release before publish-macos-release'
  );
  const publishWindowsBlock = publishWindowsMatch[1];
  const publishWindowsNeedsMatch = /^    needs:\s*(.+)$/m.exec(publishWindowsBlock);
  assert.ok(publishWindowsNeedsMatch, 'publish-windows-release must declare needs:');
  assert.doesNotMatch(
    publishWindowsNeedsMatch[1],
    /\bbuild-macos\b/,
    'publish-windows-release must not depend on build-macos'
  );
  assert.match(
    publishWindowsBlock,
    /^    runs-on:\s*ubuntu-latest$/m,
    'publish-windows-release must run on ubuntu-latest'
  );
  const publishWindowsIfMatch = /^    if:\s*(.+)$/m.exec(publishWindowsBlock);
  assert.ok(publishWindowsIfMatch, 'publish-windows-release must define an if: gate');
  assert.equal(
    publishWindowsIfMatch[1].trim(),
    expectedTagReleaseIf,
    'publish-windows-release must be gated to v* tag push or workflow_dispatch'
  );
  assert.match(
    publishWindowsBlock,
    /^    concurrency:\r?\n      group: release-\$\{\{ github\.ref \}\}\r?\n      cancel-in-progress: false$/m,
    'publish-windows-release must serialize per-tag release writes under release-${{ github.ref }}'
  );
  assert.match(publishWindowsBlock, /permissions:\r?\n(?:\s+\S+:.*\r?\n)*?\s+contents:\s*write/);
  assert.match(publishWindowsBlock, /permissions:\r?\n(?:\s+\S+:.*\r?\n)*?\s+id-token:\s*write/);
  assert.match(
    publishWindowsBlock,
    /permissions:\r?\n(?:\s+\S+:.*\r?\n)*?\s+attestations:\s*write/
  );
  assert.match(
    publishWindowsBlock,
    /uses:\s*actions\/attest-build-provenance@[0-9a-f]{40}\b/,
    'publish-windows-release must pin actions/attest-build-provenance to a 40-char commit SHA'
  );
  assert.match(
    publishWindowsBlock,
    /\bsha256sum\b/,
    'publish-windows-release must verify the release zip SHA-256 against SHA256SUMS.txt with sha256sum'
  );
  assert.match(
    publishWindowsBlock,
    /gh release upload "\$\{tag\}" "\$\{zip\}" "\$\{sums\}" --repo "\$\{GITHUB_REPOSITORY\}" --clobber\b/,
    'publish-windows-release must upload $zip and $sums with --clobber on existing releases'
  );
  assert.match(
    publishWindowsBlock,
    /gh release create "\$\{tag\}" "\$\{zip\}" "\$\{sums\}" --repo "\$\{GITHUB_REPOSITORY\}" --title "syki \$\{tag\}" --generate-notes\b/,
    'publish-windows-release must attach $zip and $sums on new releases'
  );
  assert.doesNotMatch(
    publishWindowsBlock,
    /\bmac_zip\b|dist-release-mac/,
    'publish-windows-release must not couple to macOS release artifacts'
  );

  const publishMacosMatch = /^  publish-macos-release:\r?\n([\s\S]*)$/m.exec(ci);
  assert.ok(publishMacosMatch, 'ci.yml must define publish-macos-release');
  const publishMacosBlock = publishMacosMatch[1];
  assert.match(
    publishMacosBlock,
    /^    runs-on:\s*ubuntu-latest$/m,
    'publish-macos-release must run on ubuntu-latest'
  );
  const publishMacosIfMatch = /^    if:\s*(.+)$/m.exec(publishMacosBlock);
  assert.ok(publishMacosIfMatch, 'publish-macos-release must define an if: gate');
  assert.equal(
    publishMacosIfMatch[1].trim(),
    expectedTagReleaseIf,
    'publish-macos-release must be gated to v* tag push or workflow_dispatch'
  );
  assert.match(
    publishMacosBlock,
    /^    concurrency:\r?\n      group: release-\$\{\{ github\.ref \}\}\r?\n      cancel-in-progress: false$/m,
    'publish-macos-release must share per-tag concurrency group release-${{ github.ref }} with cancel-in-progress: false'
  );
  assert.match(publishMacosBlock, /permissions:\r?\n(?:\s+\S+:.*\r?\n)*?\s+contents:\s*write/);
  assert.match(publishMacosBlock, /permissions:\r?\n(?:\s+\S+:.*\r?\n)*?\s+id-token:\s*write/);
  assert.match(publishMacosBlock, /permissions:\r?\n(?:\s+\S+:.*\r?\n)*?\s+attestations:\s*write/);
  assert.match(
    publishMacosBlock,
    /uses:\s*actions\/attest-build-provenance@[0-9a-f]{40}\b/,
    'publish-macos-release must pin actions/attest-build-provenance to a 40-char commit SHA'
  );
  assert.match(
    publishMacosBlock,
    /\bsha256sum\b/,
    'publish-macos-release must verify the macOS release zip SHA-256 against SHA256SUMS-macos-arm64.txt with sha256sum'
  );
  assert.match(
    publishMacosBlock,
    /SHA256SUMS-macos-arm64\.txt/,
    'publish-macos-release must verify and publish SHA256SUMS-macos-arm64.txt'
  );
  assert.match(
    publishMacosBlock,
    /gh release upload "\$\{tag\}" "\$\{mac_zip\}" "\$\{mac_sums\}" --repo "\$\{GITHUB_REPOSITORY\}" --clobber\b/,
    'publish-macos-release must upload $mac_zip and $mac_sums with --clobber on existing releases'
  );
  assert.match(
    publishMacosBlock,
    /gh release create "\$\{tag\}" "\$\{mac_zip\}" "\$\{mac_sums\}" --repo "\$\{GITHUB_REPOSITORY\}" --title "syki \$\{tag\}" --generate-notes\b/,
    'publish-macos-release must attach $mac_zip and $mac_sums on new releases'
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
  assert.match(pkgScript, /"llms\.txt"/, 'package_release.ps1 must bundle and verify llms.txt');
  assert.match(
    pkgScript,
    /cargo build --locked --release -p syki-gui\b/,
    'package_release.ps1 must build syki-gui in release mode separately'
  );
  assert.match(
    pkgScript,
    /cargo build --locked --release -p syki-cli\b/,
    'package_release.ps1 must build syki-cli in release mode separately to preserve lean dependencies'
  );
  assert.doesNotMatch(
    pkgScript,
    /cargo build[^\r\n]*--release[^\r\n]*--workspace\b/,
    'package_release.ps1 must not use unified --workspace release builds that enable syki-core full in syki-cli'
  );

  // build-macos job and scripts/build_mac.sh enforce --locked, [workspace.package] version parity, and Info.plist verification.
  assert.match(
    buildMacosBlock,
    /"\$\{\{ github\.event_name \}\}" == "push" \|\| "\$\{\{ github\.event_name \}\}" == "workflow_dispatch"/,
    'build-macos must treat both push and workflow_dispatch on v* tags as tag releases'
  );
  assert.match(
    buildMacosBlock,
    /bash scripts\/build_mac\.sh --version "\$\{VER\}"/,
    'build-macos must pass --version "${VER}" to scripts/build_mac.sh on v* tag releases'
  );
  const uploadMacosStepMatch = /^      - name: Upload macOS Release Artifact\r?\n([\s\S]*?)(?=\r?\n      - name:|(?![\s\S]))/m.exec(
    buildMacosBlock
  );
  assert.ok(uploadMacosStepMatch, 'build-macos must define Upload macOS Release Artifact step');
  const uploadMacosIfMatch = /^        if:\s*(.+)$/m.exec(uploadMacosStepMatch[1]);
  assert.ok(uploadMacosIfMatch, 'Upload macOS Release Artifact must define an if: gate');
  assert.equal(
    uploadMacosIfMatch[1].trim(),
    expectedTagReleaseIf,
    'Upload macOS Release Artifact must be gated to v* tag push or workflow_dispatch'
  );
  assert.match(
    buildMacosBlock,
    /\\\[workspace\\\.package\\\]/,
    'build-macos must parse [workspace.package] from Cargo.toml on non-tag runs'
  );
  assert.doesNotMatch(
    buildMacosBlock,
    /awk -F'"' '\/\^version = "\//,
    'build-macos must not use unscoped awk version parsing'
  );
  assert.match(
    buildMacosBlock,
    /CFBundleShortVersionString[^\r\n]*dist\/syki\.app\/Contents\/Info\.plist/,
    'build-macos must verify CFBundleShortVersionString in dist/syki.app/Contents/Info.plist before zipping'
  );

  const macScriptPath = path.join(REPO_ROOT, 'scripts', 'build_mac.sh');
  const macScript = fs.readFileSync(macScriptPath, 'utf8');
  assert.match(
    macScript,
    /cargo build --locked -p syki-mac\b/,
    'scripts/build_mac.sh must pass --locked to cargo build -p syki-mac'
  );
  assert.deepEqual(
    findUnlockedCargoCommandsInShellScript(macScript),
    [],
    'scripts/build_mac.sh must not contain any unlocked cargo commands'
  );
  assert.match(
    macScript,
    /\\\[workspace\\\.package\\\]/,
    'scripts/build_mac.sh must parse version strictly from [workspace.package]'
  );
  assert.doesNotMatch(
    macScript,
    /VERSION="0\.0\.0"/,
    'scripts/build_mac.sh must not fall back to 0.0.0 when version is missing'
  );
  assert.match(
    macScript,
    /--version\)/,
    'scripts/build_mac.sh must accept --version <ver>'
  );
  assert.match(
    macScript,
    /Version mismatch:/,
    'scripts/build_mac.sh must reject mismatched --version values'
  );
  const bashSyntax = spawnSync('bash', ['-n', 'scripts/build_mac.sh'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  if (!(bashSyntax.error && bashSyntax.error.code === 'ENOENT' && process.platform === 'win32')) {
    assert.equal(
      bashSyntax.error,
      undefined,
      `bash -n failed to execute: ${bashSyntax.error?.message}`
    );
    assert.equal(
      bashSyntax.status,
      0,
      `bash -n scripts/build_mac.sh failed: ${bashSyntax.stderr || bashSyntax.stdout}`
    );
  }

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
    autotunePreWriteBlock,
    /uses:\s*Swatinem\/rust-cache@[0-9a-f]{40}[^\r\n]*\r?\n\s+with:\r?\n\s+cache-on-failure:\s*true/,
    'autotune must enable cache-on-failure: true on Swatinem/rust-cache'
  );
  assert.match(
    autotunePreWriteBlock,
    /cargo build --locked --release -p syki-gui\b/,
    'autotune must build syki-gui in release mode separately'
  );
  assert.match(
    autotunePreWriteBlock,
    /cargo build --locked --release -p syki-cli\b/,
    'autotune must build syki-cli in release mode separately to preserve lean dependencies'
  );
  assert.doesNotMatch(
    autotunePreWriteBlock,
    /cargo build[^\r\n]*--release[^\r\n]*(?:--bins|--workspace)\b/,
    'autotune must not use unified --bins or --workspace release builds'
  );
  const autotuneNextestInstallMatch = /^      - name: Install cargo-nextest\r?\n([\s\S]*?)(?=\r?\n      - name:|(?![\s\S]))/m.exec(
    autotunePreWriteBlock
  );
  assert.ok(autotuneNextestInstallMatch, 'autotune must define Install cargo-nextest step');
  const autotuneNextestInstallBlock = autotuneNextestInstallMatch[1];
  assert.match(
    autotuneNextestInstallBlock,
    /^        if:\s*steps\.check\.outputs\.improved == 'true'$/m,
    'autotune Install cargo-nextest must be gated on steps.check.outputs.improved == true'
  );
  assert.match(
    autotuneNextestInstallBlock,
    /uses:\s*taiki-e\/install-action@[0-9a-f]{40}\b/,
    'autotune must pin taiki-e/install-action to a 40-char commit SHA'
  );
  assert.match(
    autotuneNextestInstallBlock,
    /^\s+tool:\s*nextest\s*$/m,
    'autotune Install cargo-nextest must install nextest'
  );
  const autotuneGateMatch = /^      - name: Full UX Regression Gate \(when improved\)\r?\n([\s\S]*?)(?=\r?\n      - name:|(?![\s\S]))/m.exec(
    autotunePreWriteBlock
  );
  assert.ok(autotuneGateMatch, 'autotune must define Full UX Regression Gate (when improved) step');
  const autotuneGateBlock = autotuneGateMatch[1];
  assert.match(
    autotuneGateBlock,
    /node evals\/checks\/static_contract\.mjs\b/,
    'autotune regression gate must run evals/checks/static_contract.mjs'
  );
  assert.match(
    autotuneGateBlock,
    /node tools\/run_js_tests\.mjs\b/,
    'autotune regression gate must run tools/run_js_tests.mjs'
  );
  assert.match(
    autotuneGateBlock,
    /node evals\/checks\/plugin_scenarios_random20_test\.mjs\b/,
    'autotune regression gate must run evals/checks/plugin_scenarios_random20_test.mjs'
  );
  assert.match(
    autotuneGateBlock,
    /node evals\/checks\/bug_hunt_round3_converge\.mjs\b/,
    'autotune regression gate must run evals/checks/bug_hunt_round3_converge.mjs'
  );
  assert.match(
    autotuneGateBlock,
    /\bpython tools\/pii\/evaluate\.py\b/,
    'autotune regression gate must run tools/pii/evaluate.py via python on windows-latest'
  );
  assert.doesNotMatch(
    autotuneGateBlock,
    /\bpython3 tools\/pii\/evaluate\.py\b/,
    'autotune regression gate must not rely on the python3 Windows Store stub'
  );
  assert.match(
    autotuneGateBlock,
    /cargo nextest run --locked --workspace --profile ci\b/,
    'autotune regression gate must run cargo nextest run --locked --workspace --profile ci'
  );
  assert.doesNotMatch(
    autotuneGateBlock,
    /cargo test --locked --workspace\b/,
    'autotune regression gate must use cargo nextest instead of cargo test --locked --workspace'
  );
  assert.match(
    autotuneGateBlock,
    /cargo test --locked -p syki-core --no-default-features\b/,
    'autotune regression gate must run locked tests on lean syki-core (--no-default-features)'
  );
  assert.match(
    autotuneGateBlock,
    /cargo test --locked -p syki-cli\b/,
    'autotune regression gate must run locked tests on standalone syki-cli'
  );
  assert.match(
    autotuneGateBlock,
    /node tests\/smoke\/run\.mjs --jobs 1\b/,
    'autotune regression gate must run tests/smoke/run.mjs --jobs 1'
  );
  assert.match(
    commitAutotuneBlock,
    /^    runs-on:\s*ubuntu-latest$/m,
    'commit-autotune must run on ubuntu-latest'
  );
  assert.match(
    commitAutotuneBlock,
    /shell:\s*bash\b/,
    'commit-autotune must use bash on ubuntu-latest'
  );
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
  assert.doesNotMatch(
    commitAutotuneBlock,
    /^    if:[^\r\n]*secrets\./m,
    'commit-autotune must not reference secrets.* in job-level if:'
  );
  const autotunePreflightIdx = commitAutotuneBlock.indexOf('id: check-app-creds');
  const autotuneTokenIdx = commitAutotuneBlock.indexOf('actions/create-github-app-token@');
  assert.ok(autotunePreflightIdx !== -1, 'commit-autotune must define id: check-app-creds step');
  assert.ok(
    autotuneTokenIdx !== -1 && autotunePreflightIdx < autotuneTokenIdx,
    'commit-autotune must run check-app-creds before actions/create-github-app-token'
  );
  const autotunePreflightMatch =
    /^      - name: .+\r?\n        id: check-app-creds\r?\n([\s\S]*?)(?=\r?\n      - name:)/m.exec(
      commitAutotuneBlock
    );
  assert.ok(autotunePreflightMatch, 'commit-autotune must define a check-app-creds preflight step');
  const autotunePreflightBlock = autotunePreflightMatch[1];
  assert.match(
    autotunePreflightBlock,
    /shell:\s*bash\b/,
    'commit-autotune check-app-creds must use bash'
  );
  assert.match(
    autotunePreflightBlock,
    /BOT_APP_ID:\s*\$\{\{\s*vars\.BOT_APP_ID \|\| secrets\.BOT_APP_ID\s*\}\}/,
    'commit-autotune check-app-creds must pass BOT_APP_ID via env'
  );
  assert.match(
    autotunePreflightBlock,
    /BOT_APP_PRIVATE_KEY:\s*\$\{\{\s*secrets\.BOT_APP_PRIVATE_KEY\s*\}\}/,
    'commit-autotune check-app-creds must pass BOT_APP_PRIVATE_KEY via env'
  );
  assert.match(
    autotunePreflightBlock,
    /configured=true.*GITHUB_OUTPUT/,
    'commit-autotune check-app-creds must write configured=true to GITHUB_OUTPUT'
  );
  assert.match(
    autotunePreflightBlock,
    /configured=false.*GITHUB_OUTPUT/,
    'commit-autotune check-app-creds must write configured=false to GITHUB_OUTPUT'
  );
  assert.match(
    autotunePreflightBlock,
    /::warning::[^\r\n]*BOT_APP_ID[^\r\n]*BOT_APP_PRIVATE_KEY/,
    'commit-autotune check-app-creds must emit a ::warning:: naming BOT_APP_ID and BOT_APP_PRIVATE_KEY'
  );
  assert.match(
    autotunePreflightBlock,
    /GITHUB_STEP_SUMMARY/,
    'commit-autotune check-app-creds must write a setup notice to GITHUB_STEP_SUMMARY'
  );
  assert.doesNotMatch(
    autotunePreflightBlock,
    /echo[^\r\n]*\$\{?(?:BOT_APP_ID|BOT_APP_PRIVATE_KEY|bot_app_id|bot_app_private_key)\b/,
    'commit-autotune check-app-creds must never echo credential values'
  );
  for (const gatedStep of [
    'Generate GitHub App Token',
    'Checkout',
    'Download Adopted Params Artifact',
    'Open or Update Autotune PR',
  ]) {
    const escaped = gatedStep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const stepMatch = new RegExp(
      `^      - name: ${escaped}\\r?\\n([\\s\\S]*?)(?=\\r?\\n      - name:|(?![\\s\\S]))`,
      'm'
    ).exec(commitAutotuneBlock);
    assert.ok(stepMatch, `commit-autotune must define step '${gatedStep}'`);
    assert.match(
      stepMatch[1],
      /^        if:\s*steps\.check-app-creds\.outputs\.configured == 'true'$/m,
      `commit-autotune step '${gatedStep}' must be gated on steps.check-app-creds.outputs.configured == 'true'`
    );
  }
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

  // Every actions/upload-artifact step in both workflows must declare an explicit retention-days value.
  for (const [wfName, wfContent] of [
    ['ci.yml', ci],
    ['weekly-autotune.yml', autotune],
  ]) {
    const uploadSteps = wfContent.match(
      /^      - name: .+\r?\n(?:        .+\r?\n)*?        uses:\s*actions\/upload-artifact@[0-9a-f]{40}[^\r\n]*\r?\n(?:        .*\r?\n)*/gm
    );
    assert.ok(uploadSteps && uploadSteps.length > 0, `${wfName} must contain upload-artifact steps`);
    for (const stepBlock of uploadSteps) {
      assert.match(
        stepBlock,
        /^\s+retention-days:\s*\d+\s*$/m,
        `${wfName} upload-artifact step must set explicit retention-days:\n${stepBlock}`
      );
    }
  }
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

  // Invoked shell scripts are also scanned for unlocked cargo commands when repoRoot is supplied.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-wf-hardening-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'scripts', 'unlocked_build.sh'),
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        '# cargo build -p ignored-comment',
        'cat <<EOF',
        'cargo build -p ignored-heredoc',
        'EOF',
        '(cd "$ROOT_DIR" && cargo build -p syki-mac --release)',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scripts', 'locked_build.sh'),
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        '(cd "$ROOT_DIR" && cargo build --locked -p syki-mac --release)',
      ].join('\n'),
      'utf8'
    );

    const wfWithUnlockedScript = `
jobs:
  mac:
    steps:
      - name: Build macOS
        run: |
          if true; then
            bash scripts/unlocked_build.sh --version "0.5.0"
          fi
`;
    assert.deepEqual(findInvokedShellScripts(wfWithUnlockedScript), ['scripts/unlocked_build.sh']);
    const unlockedScriptCheck = checkWorkflowCargoLocked(
      [{ name: '.github/workflows/mac.yml', content: wfWithUnlockedScript }],
      { repoRoot: tmpDir }
    );
    assert.equal(unlockedScriptCheck.ok, false);
    assert.match(
      unlockedScriptCheck.detail,
      /\.github\/workflows\/mac\.yml -> scripts\/unlocked_build\.sh:L7/
    );

    const wfWithLockedScript = `
jobs:
  mac:
    steps:
      - name: Build macOS
        run: ./scripts/locked_build.sh
`;
    assert.deepEqual(findInvokedShellScripts(wfWithLockedScript), ['scripts/locked_build.sh']);
    const lockedScriptCheck = checkWorkflowCargoLocked(
      [{ name: '.github/workflows/mac.yml', content: wfWithLockedScript }],
      { repoRoot: tmpDir }
    );
    assert.equal(lockedScriptCheck.ok, true, lockedScriptCheck.detail);
    assert.match(lockedScriptCheck.detail, /1 invoked shell script\(s\)/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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

console.log('workflow_hardening_test.mjs: all assertions passed');
