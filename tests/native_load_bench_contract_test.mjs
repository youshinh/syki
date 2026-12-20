// Static contract tests for tools/perf/native_load_bench.ps1 teardown, warm warmup,
// JSON schema preservation, and the 600ms warm startup CI gate in .github/workflows/ci.yml.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

const benchScript = fs.readFileSync(
  path.join(REPO_ROOT, 'tools', 'perf', 'native_load_bench.ps1'),
  'utf8'
);
const ciYml = fs.readFileSync(
  path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'),
  'utf8'
);

// 1. Process-tree and $tmpData handle teardown in Stop-GuiAndWait.
{
  const helperStart = benchScript.indexOf('function Get-RemainingGuiProcessIds');
  const stopStart = benchScript.indexOf('function Stop-GuiAndWait');
  const invokeCliStart = benchScript.indexOf('function Invoke-CliUi');
  assert.ok(
    helperStart >= 0 && stopStart > helperStart && invokeCliStart > stopStart,
    'native_load_bench.ps1 must define Get-RemainingGuiProcessIds before Stop-GuiAndWait'
  );

  const teardownBlock = benchScript.slice(helperStart, invokeCliStart);
  assert.match(
    teardownBlock,
    /Get-CimInstance\s+Win32_Process/,
    'process-tree teardown must query Win32_Process for descendant processes'
  );
  assert.match(
    teardownBlock,
    /ParentProcessId/,
    'process-tree teardown must traverse ParentProcessId relationships'
  );
  assert.match(
    teardownBlock,
    /CommandLine/,
    'process-tree teardown must inspect CommandLine for processes holding $tmpData handles'
  );
  assert.match(
    teardownBlock,
    /\$dataDir\s*=\s*\$tmpData/,
    'Stop-GuiAndWait must default $dataDir to $tmpData'
  );
  assert.match(
    teardownBlock,
    /\$timeoutMs\s*=\s*5000/,
    'Stop-GuiAndWait must bound teardown polling to a 5000ms timeout'
  );
  assert.match(
    teardownBlock,
    /Stop-Process\s+-Id\s+\$procId\s+-Force/,
    'Stop-GuiAndWait must terminate descendant processes in addition to root'
  );
  assert.match(
    teardownBlock,
    /while\s*\(\s*\$sw\.ElapsedMilliseconds\s*-lt\s*\$timeoutMs\s*\)/,
    'Stop-GuiAndWait must poll within the bounded timeout until tree processes exit'
  );
  assert.match(
    teardownBlock,
    /\$rootExited\s*-and\s*\$remaining\.Count\s*-eq\s*0/,
    'Stop-GuiAndWait must wait until both root and all descendant/dataDir processes have exited'
  );
}

// 2. Phase 2 executes a discarded warm-profile warmup launch + teardown before the 3 measured runs.
{
  const phase2Start = benchScript.indexOf('# 2. Warm-profile app_ready');
  const phase3Start = benchScript.indexOf('# 3. Attached -> SuspendedLowMem');
  assert.ok(
    phase2Start >= 0 && phase3Start > phase2Start,
    'native_load_bench.ps1 must define Phase 2 before Phase 3'
  );

  const phase2Block = benchScript.slice(phase2Start, phase3Start);
  const warmupWaitIdx = phase2Block.indexOf("Wait-PerfEvent $evAppReady $guiProc 15000 'warm_warmup' $sw");
  const warmRunsInitIdx = phase2Block.indexOf('$warmRuns = @()');
  const measuredLoopIdx = phase2Block.indexOf('for ($i = 0; $i -lt 3; $i++)');

  assert.ok(warmupWaitIdx >= 0, "Phase 2 must run a 'warm_warmup' Wait-PerfEvent launch");
  assert.ok(
    warmRunsInitIdx > warmupWaitIdx && measuredLoopIdx > warmRunsInitIdx,
    'Phase 2 must complete warm_warmup before initializing $warmRuns and running the 3 measured warm[$i] iterations'
  );

  const warmupBlock = phase2Block.slice(0, warmRunsInitIdx);
  assert.match(
    warmupBlock,
    /\$guiProc\s*=\s*Start-Process\s+-FilePath\s+\$gui\s+-PassThru/,
    'Phase 2 warmup must launch $gui'
  );
  assert.match(
    warmupBlock,
    /if\s*\(\s*\$warmWarmup\.status\s*-eq\s*'exited'\s*-and\s*\$null\s*-eq\s*\$processFailure\s*\)/,
    'Phase 2 warmup must record unexpected process exits in $processFailure'
  );
  assert.match(
    warmupBlock,
    /Stop-GuiAndWait\s+\$guiProc/,
    'Phase 2 warmup must perform full process-tree teardown via Stop-GuiAndWait before measured runs'
  );
  assert.doesNotMatch(
    warmupBlock,
    /\$warmRuns\s*\+=/,
    'Phase 2 warmup sample must be discarded and not added to $warmRuns'
  );
}

// 3. Output JSON schema contract is preserved for ci.yml, record_perf_history.mjs, and autotune_bench.mjs.
{
  const resultStart = benchScript.indexOf('$result = [ordered]@{');
  const finallyStart = benchScript.indexOf('} finally {', resultStart);
  assert.ok(resultStart >= 0 && finallyStart > resultStart);
  const resultBlock = benchScript.slice(resultStart, finallyStart);
  for (const field of [
    'sykiExeMb',
    'sykiCliExeMb',
    'coldAppReadyMs',
    'warmAppReadyRunsMs',
    'warmAppReadyMedianMs',
    'attached',
    'suspendedLowMem',
    'suspendedWakeRunsMs',
    'suspendedWakeMs',
    'detached',
    'reattachWakeRunsMs',
    'reattachWakeMs',
    'reattached',
    'processExit',
    'phaseStatus',
    'cliErrors',
  ]) {
    assert.match(
      resultBlock,
      new RegExp(`\\b${field}\\s*=`),
      `native_load_bench.ps1 JSON output must preserve field '${field}'`
    );
  }
}

// 4. CI workflow invokes native_load_bench.ps1 and strictly enforces the 600ms warm startup gate.
{
  const perfJobStart = ciYml.indexOf('  perf-and-cli-gates:');
  const buildMacosStart = ciYml.indexOf('  build-macos:');
  assert.ok(perfJobStart >= 0 && buildMacosStart > perfJobStart);
  const perfJobBlock = ciYml.slice(perfJobStart, buildMacosStart);

  assert.match(
    perfJobBlock,
    /powershell\s+-NoProfile\s+-ExecutionPolicy\s+Bypass\s+-File\s+tools\/perf\/native_load_bench\.ps1\s+-OutJson\s+perf-latest\.json/,
    'perf-and-cli-gates must run tools/perf/native_load_bench.ps1 via Windows PowerShell'
  );
  assert.match(
    perfJobBlock,
    /if\s*\(\s*\$null\s*-ne\s*\$p\.processExit\s*\)/,
    'perf-and-cli-gates must fail when $p.processExit is recorded'
  );
  assert.match(
    perfJobBlock,
    /if\s*\(\s*\[double\]\$p\.warmAppReadyMedianMs\s*-gt\s*600\.0\s*\)\s*\{\s*throw\s+"Warm startup regression:/,
    'perf-and-cli-gates must enforce the unchanged 600.0ms warmAppReadyMedianMs gate'
  );
}

console.log('native_load_bench_contract_test.mjs: all assertions passed');
