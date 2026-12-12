// Unit tests for GitHub Actions workflow hardening static lint checks and repo workflow structure.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkWorkflowConcurrencySafe,
  checkWorkflowNoInputInjection,
  checkWorkflowShaPinnedActions,
  checkWorkflowTopLevelReadOnly,
  findInputInterpolationsInRun,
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
    /contents:\s*write/,
    'all four verification jobs must remain read-only'
  );
  const expectedRootSkipFilter =
    "startsWith(github.ref, 'refs/tags/v') || github.event_name == 'workflow_dispatch' || !contains(github.event.head_commit.message, '[skip ci]')";
  for (const rootJob of ['node-checks', 'build-and-test']) {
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
  assert.match(ci, /  smoke-tests:\r?\n    needs: build-and-test/);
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
  assert.match(autotune, /ROUNDS:\s*\$\{\{\s*github\.event\.inputs\.rounds\s*\}\}/);
  assert.match(autotune, /ITERATIONS:\s*\$\{\{\s*github\.event\.inputs\.iterations\s*\}\}/);
  assert.match(autotune, /\$env:ROUNDS/);
  assert.match(autotune, /\$env:ITERATIONS/);
}

console.log('workflow_hardening_test.mjs: all assertions passed');
