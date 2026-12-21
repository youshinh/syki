import { runWorkflowHardeningChecks } from '../workflow_hardening.mjs';

export function run(repoRoot) {
  return runWorkflowHardeningChecks(repoRoot);
}
