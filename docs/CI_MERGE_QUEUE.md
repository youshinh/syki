# CI Merge Queue & Non-Blocking macOS Policy

This document records the GitHub Merge Queue configuration for `youshinh/syki` (`main`), the `protect-main` repository ruleset (`28837781`), and the non-blocking `build-macos` policy in `.github/workflows/ci.yml`.

## Background

Merging parallel pull requests directly onto `main` without testing the combined tree allows independently green PRs on stale bases to introduce semantic conflicts (for example across `frontend/js/app.js`, `evals/checks/rules/09_deferred_bridge.mjs`, or `crates/syki-core/src/ipc.rs`). Enabling GitHub Merge Queue validates speculative merge groups before commits land on `main`.

At the same time, `macos-latest` runners can experience 15–130+ minute capacity queues during merge bursts. Excluding `build-macos` from merge-queue required status checks and skipping it on `merge_group` events keeps merge throughput high while preserving macOS validation on pull requests, `main` pushes, and `v*` tag releases.

## Repository Ruleset: `protect-main` (`28837781`)

Target: `~DEFAULT_BRANCH` (`main`)

### `merge_queue` Rule Parameters

| Parameter | Value | Notes |
| --- | --- | --- |
| `merge_method` | `SQUASH` | Matches repository merge strategy for `main` |
| `grouping_strategy` | `ALLGREEN` | All entries in a merge group must pass required checks |
| `max_entries_to_build` | `5` | Maximum PRs speculatively built concurrently |
| `max_entries_to_merge` | `5` | Maximum PRs merged per batch |
| `min_entries_to_merge` | `1` | Allows single PRs to merge without waiting for a batch |
| `min_entries_to_merge_wait_minutes` | `5` | Wait window for batching before merging `min_entries_to_merge` |
| `check_response_timeout_minutes` | `60` | Upper bound for required status checks to report |

### `required_status_checks`

Only the five fast Linux and Windows verification jobs are required on `protect-main`:

1. `node-checks` (`ubuntu-latest`)
2. `rust-lint-and-test` (`windows-latest`)
3. `build-release` (`windows-latest`)
4. `smoke-tests` (`windows-latest`)
5. `perf-and-cli-gates` (`windows-latest`, `needs: build-release`)

`build-macos` is **intentionally excluded** from `required_status_checks` so `macos-latest` runner starvation cannot stall or time out the merge queue.

## Workflow Behavior Across Events (`.github/workflows/ci.yml`)

| Job / Step | `pull_request` | `merge_group` | `push` (`main`) | `push` (`v*` tag) | `workflow_dispatch` |
| --- | --- | --- | --- | --- | --- |
| `node-checks` | Runs | **Runs (ignores `[skip ci]`)** | Runs | Runs | Runs |
| `rust-lint-and-test` | Runs | **Runs (ignores `[skip ci]`)** | Runs | Runs | Runs |
| `build-release` | Runs | **Runs (ignores `[skip ci]`)** | Runs | Runs | Runs |
| `smoke-tests` | Runs | **Runs (ignores `[skip ci]`)** | Runs | Runs | Runs |
| `perf-and-cli-gates` | Runs | **Runs** | Runs | Runs | Runs |
| `Upload Perf Artifacts` | Skipped | **Skipped (read-only)** | Runs | Runs | Runs |
| `build-macos` | Runs | **Skipped** | Runs | Runs | Runs |
| `commit-perf-history` | Skipped | **Skipped (read-only)** | Runs | Skipped | Runs |
| `publish-windows-release` | Skipped | **Skipped (read-only)** | Skipped | Runs | Runs (`v*` tag) |
| `publish-macos-release` | Skipped | **Skipped (read-only)** | Skipped | Runs | Runs (`v*` tag) |

### Key Guardrails

- **Merge-queue `[skip ci]` exemption**: The four root verification jobs (`node-checks`, `rust-lint-and-test`, `build-release`, `smoke-tests`) include `github.event_name == 'merge_group'` in their `if:` filter so a `[skip ci]` commit message in a queued branch can never skip required merge-queue checks. `perf-and-cli-gates` has `needs: build-release` with no job-level `if:` and runs `Deploy Perf & Memory Benchmark & Regression Gate` on `merge_group`.
- **Non-blocking `build-macos`**: `build-macos` uses `github.event_name != 'merge_group' && (startsWith(github.ref, 'refs/tags/v') || github.event_name == 'workflow_dispatch' || !contains(github.event.head_commit.message, '[skip ci]'))`. It stays active on `pull_request`, `push` (`main`), `v*` tag releases (required by `publish-macos-release`), and `workflow_dispatch`.
- **Read-only speculative runs**: `Upload Perf Artifacts`, `commit-perf-history`, `publish-windows-release`, and `publish-macos-release` never run on `merge_group`.
- **Non-cancelling concurrency for `merge_group`**: Workflow-level concurrency sets `cancel-in-progress: ${{ github.event_name == 'pull_request' }}`, preserving `cancel-in-progress: false` for `merge_group` and isolating each merge group by `github.ref`.
- **Automated contract enforcement**: `tests/workflow_hardening_test.mjs` enforces these invariants in `node-checks`.

## Applying or Verifying `protect-main` (`28837781`)

A repository administrator can verify or update ruleset `28837781` via GitHub Settings (**Settings -> Rules -> Rulesets -> `protect-main`**) or via the GitHub CLI:

```bash
# Inspect current ruleset 28837781
gh api repos/youshinh/syki/rulesets/28837781

# Update ruleset 28837781 to enable merge_queue and require only the 5 Linux/Windows checks
# (preserve any existing non-status/non-queue rules such as deletion or non_fast_forward)
gh api --method PUT repos/youshinh/syki/rulesets/28837781 --input - <<'EOF'
{
  "name": "protect-main",
  "target": "branch",
  "enforcement": "active",
  "conditions": {
    "ref_name": {
      "include": ["~DEFAULT_BRANCH"],
      "exclude": []
    }
  },
  "rules": [
    {
      "type": "merge_queue",
      "parameters": {
        "merge_method": "SQUASH",
        "max_entries_to_build": 5,
        "min_entries_to_merge": 1,
        "max_entries_to_merge": 5,
        "min_entries_to_merge_wait_minutes": 5,
        "grouping_strategy": "ALLGREEN",
        "check_response_timeout_minutes": 60
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": false,
        "required_status_checks": [
          { "context": "node-checks" },
          { "context": "rust-lint-and-test" },
          { "context": "build-release" },
          { "context": "smoke-tests" },
          { "context": "perf-and-cli-gates" }
        ]
      }
    }
  ]
}
EOF
```
