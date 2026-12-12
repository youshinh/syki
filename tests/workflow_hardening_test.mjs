// Unit tests for GitHub Actions workflow hardening static lint checks and repo workflow structure.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkWorkflowCargoLocked,
  checkWorkflowConcurrencySafe,
  checkWorkflowNoInputInjection,
  checkWorkflowShaPinnedActions,
  checkWorkflowTopLevelReadOnly,
  findInputInterpolationsInRun,
  findUnlockedCargoCommands,
  findUnpinnedUses,
  listWorkflowFiles,
  runWorkflowHardeningChecks,
  validateTopLevelConcurrency,
  validateTopLevelPermissions,
} from '../evals/checks/workflow_hardening.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

// 1. Repository workflows pass all hardening checks.
{
  const workflows = listWorkflowFiles(REPO_ROOT);
  assert.ok(workflows.length >= 2, 'expected at least ci.yml and weekly-autotune.yml');

  const results = runWorkflowHardeningChecks(REPO_ROOT);
  assert.ok('ci.workflows_concurrency_safe' in results, 'expected ci.workflows_concurrency_safe check');
  assert.ok('ci.workflows_cargo_locked' in results, 'expected ci.workflows_cargo_locked check');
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

// 5. Top-level concurrency enforcement requires a non-empty group and forbids unconditional cancel-in-progress: true on push/schedule workflows.
{
  const validEventAware = `
name: CI
on:
  push:
    branches: [main, master]
    tags: ["v*"]
  pull_request:
    branches: [main, master]
  workflow_dispatch:

concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}

jobs: {}
`;
  assert.deepEqual(validateTopLevelConcurrency(validEventAware), []);

  const validScheduled = `
name: Weekly
on:
  schedule:
    - cron: "0 18 * * 6"
  workflow_dispatch:

concurrency:
  group: weekly-autotune
  cancel-in-progress: false

jobs: {}
`;
  assert.deepEqual(validateTopLevelConcurrency(validScheduled), []);

  const validPrOnly = `
name: PR Lint
on:
  pull_request:
    branches: [main]

concurrency:
  group: pr-lint-\${{ github.ref }}
  cancel-in-progress: true

jobs: {}
`;
  assert.deepEqual(validateTopLevelConcurrency(validPrOnly), []);

  const missingConcurrency = `
name: Missing
on:
  push:
    branches: [main]
jobs: {}
`;
  assert.ok(validateTopLevelConcurrency(missingConcurrency).length > 0);

  const emptyGroup = `
name: EmptyGroup
on:
  pull_request:
concurrency:
  group: ""
  cancel-in-progress: true
jobs: {}
`;
  assert.ok(validateTopLevelConcurrency(emptyGroup).length > 0);

  const unsafePushCancel = `
name: UnsafePush
on:
  push:
    branches: [main]
  pull_request:
concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: true
jobs: {}
`;
  assert.ok(validateTopLevelConcurrency(unsafePushCancel).length > 0);

  const unsafeInlinePushCancel = `
name: UnsafeInlinePush
on: [push, pull_request]
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs: {}
`;
  assert.ok(validateTopLevelConcurrency(unsafeInlinePushCancel).length > 0);

  const unsafeScheduleCancel = `
name: UnsafeSchedule
on:
  schedule:
    - cron: "0 0 * * 0"
concurrency:
  group: nightly
  cancel-in-progress: true
jobs: {}
`;
  assert.ok(validateTopLevelConcurrency(unsafeScheduleCancel).length > 0);

  assert.equal(
    checkWorkflowConcurrencySafe([{ name: 'missing.yml', content: missingConcurrency }]).ok,
    false
  );
  assert.equal(
    checkWorkflowConcurrencySafe([{ name: 'unsafe.yml', content: unsafePushCancel }]).ok,
    false
  );
  assert.equal(
    checkWorkflowConcurrencySafe([{ name: 'ok.yml', content: validEventAware }]).ok,
    true
  );
}

// 6. Structural checks on ci.yml and weekly-autotune.yml.
{
  const ci = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ci, /^permissions:\r?\n  contents: read/m, 'ci.yml must set top-level contents: read');
  assert.match(
    ci,
    /^permissions:\r?\n  contents: read\r?\n\r?\nconcurrency:\r?\n  group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}\r?\n  cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/m,
    'ci.yml must define event-aware top-level concurrency directly after permissions'
  );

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
    /(?:contents|id-token|attestations):\s*write/,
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

  // Release artifact packaging uploads both the ZIP and SHA256SUMS.txt.
  assert.match(
    preWriteBlock,
    /dist-release\/syki-v\*\.zip\r?\n\s+dist-release\/SHA256SUMS\.txt/,
    'build-and-test must upload both release zip and SHA256SUMS.txt'
  );

  // commit-perf-history must not request attestation or OIDC write permissions.
  const commitPerfMatch = /^  commit-perf-history:\r?\n([\s\S]*?)(?=\r?\n  publish-release:)/m.exec(ci);
  assert.ok(commitPerfMatch, 'ci.yml must define commit-perf-history before publish-release');
  assert.doesNotMatch(
    commitPerfMatch[1],
    /(?:id-token|attestations):\s*write/,
    'commit-perf-history must not grant id-token or attestations write permissions'
  );

  // publish-release grants least-privilege attestation permissions, verifies SHA256SUMS.txt,
  // attests build provenance with a 40-char SHA, and uploads both ZIP and SHA256SUMS.txt.
  const publishReleaseMatch = /^  publish-release:\r?\n([\s\S]*)$/m.exec(ci);
  assert.ok(publishReleaseMatch, 'ci.yml must define publish-release');
  const publishBlock = publishReleaseMatch[1];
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

console.log('workflow_hardening_test.mjs: all assertions passed');
