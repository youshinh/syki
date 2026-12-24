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
  assert.match(
    perfJobBlock,
    /- name: Deploy Perf & Memory Benchmark & Regression Gate[\s\S]*?timeout-minutes:\s*10\b/,
    'Deploy Perf & Memory Benchmark & Regression Gate must set step-level timeout-minutes: 10'
  );
  assert.match(
    perfJobBlock,
    /Invoke-BoundedCommand\s+-Phase\s+'rust_and_perf_eval\.ps1'/,
    'perf-and-cli-gates must bound rust_and_perf_eval.ps1 with Invoke-BoundedCommand'
  );
  assert.match(
    perfJobBlock,
    /Invoke-BoundedCommand\s+-Phase\s+'native_load_bench\.ps1'/,
    'perf-and-cli-gates must bound native_load_bench.ps1 with Invoke-BoundedCommand'
  );
  assert.match(
    perfJobBlock,
    /Invoke-BoundedCommand\s+-Phase\s+'autotune_bench\.mjs'/,
    'perf-and-cli-gates must bound autotune_bench.mjs with Invoke-BoundedCommand'
  );
  assert.match(
    perfJobBlock,
    /- name: Upload Perf Gate Diagnostics\r?\n\s+if:\s*always\(\)[\s\S]*?name:\s*perf-gate-diagnostics-\$\{\{\s*github\.sha\s*\}\}-\$\{\{\s*github\.run_attempt\s*\}\}[\s\S]*?if-no-files-found:\s*ignore/,
    'perf-and-cli-gates must upload failure diagnostics with if: always(), rerun-safe name, and if-no-files-found: ignore'
  );
}

// 5. Invoke-CliUi enforces a bounded per-invocation timeout with process-tree cleanup.
{
  const invokeCliStart = benchScript.indexOf('function Invoke-CliUi');
  const waitDetachedStart = benchScript.indexOf('function Wait-DetachedMem');
  assert.ok(invokeCliStart >= 0 && waitDetachedStart > invokeCliStart);
  const invokeCliBlock = benchScript.slice(invokeCliStart, waitDetachedStart);
  assert.match(
    invokeCliBlock,
    /\$timeoutMs\s*=\s*10000/,
    'Invoke-CliUi must default to a bounded 10000ms timeout'
  );
  assert.match(
    invokeCliBlock,
    /WaitForExit\(\$timeoutMs\)/,
    'Invoke-CliUi must wait on syki-cli.exe with a bounded timeout'
  );
  assert.match(
    invokeCliBlock,
    /taskkill\s+\/PID\s+\$procId\s+\/T\s+\/F/,
    'Invoke-CliUi must terminate the hung child process tree on timeout'
  );
}

// 6. evals/rust_and_perf_eval.ps1 bounds all CLI and --perf-probe subprocesses.
{
  const evalScript = fs.readFileSync(
    path.join(REPO_ROOT, 'evals', 'rust_and_perf_eval.ps1'),
    'utf8'
  );
  assert.match(
    evalScript,
    /function Invoke-BoundedProcess/,
    'rust_and_perf_eval.ps1 must define Invoke-BoundedProcess'
  );
  assert.match(
    evalScript,
    /function Stop-ProcessTree/,
    'rust_and_perf_eval.ps1 must define Stop-ProcessTree'
  );
  assert.match(
    evalScript,
    /if\s*\(-not\s*\$p\.WaitForExit\(\$TimeoutMs\)\)/,
    'Invoke-BoundedProcess must enforce WaitForExit($TimeoutMs)'
  );
  const probesStart = evalScript.indexOf('# ---- 3. Black-box CLI & Runtime Perf Gates');
  assert.ok(probesStart >= 0, 'rust_and_perf_eval.ps1 must define Black-box CLI & Runtime Perf Gates section');
  const probesBlock = evalScript.slice(probesStart);
  assert.doesNotMatch(
    probesBlock,
    /\.WaitForExit\(\s*\)/,
    'rust_and_perf_eval.ps1 probes must not call unbounded WaitForExit()'
  );
  assert.doesNotMatch(
    probesBlock,
    /&\s*\$guiExe\s+--perf-probe/,
    'rust_and_perf_eval.ps1 must not invoke $guiExe --perf-probe synchronously without timeout'
  );
}

// 5. CreationDate monotonicity guards process-tree traversal against recycled Windows PIDs.
{
  const convStart = benchScript.indexOf('function ConvertTo-ProcessCreationDate');
  const treeMemStart = benchScript.indexOf('function Get-TreeMem');
  const formatHexStart = benchScript.indexOf('function Format-ExitCodeHex');
  const remainingStart = benchScript.indexOf('function Get-RemainingGuiProcessIds');
  const stopStart = benchScript.indexOf('function Stop-GuiAndWait');

  assert.ok(
    convStart >= 0 && treeMemStart > convStart && formatHexStart > treeMemStart,
    'native_load_bench.ps1 must define ConvertTo-ProcessCreationDate before Get-TreeMem'
  );
  assert.ok(
    remainingStart > formatHexStart && stopStart > remainingStart,
    'native_load_bench.ps1 must define Get-RemainingGuiProcessIds before Stop-GuiAndWait'
  );

  const convBlock = benchScript.slice(convStart, treeMemStart);
  assert.match(
    convBlock,
    /\$value\s+-is\s+\[DateTime\]/,
    'ConvertTo-ProcessCreationDate must accept [DateTime] values from Get-CimInstance directly'
  );
  assert.match(
    convBlock,
    /\[System\.Management\.ManagementDateTimeConverter\]::ToDateTime/,
    'ConvertTo-ProcessCreationDate must convert CIM timestamp strings via ManagementDateTimeConverter::ToDateTime'
  );
  assert.match(
    convBlock,
    /if\s*\(\s*\$null\s+-eq\s+\$value\s*\)\s*\{\s*return\s+\$null\s*\}/,
    'ConvertTo-ProcessCreationDate must return $null when CreationDate is missing'
  );

  const treeMemBlock = benchScript.slice(treeMemStart, formatHexStart);
  assert.match(
    treeMemBlock,
    /Get-CimInstance\s+Win32_Process\s*\|\s*Select-Object[^\r\n]*\bCreationDate\b/,
    'Get-TreeMem must select CreationDate from Win32_Process'
  );
  assert.match(
    treeMemBlock,
    /\$byPid\s*=\s*@\{\}/,
    'Get-TreeMem must index process rows by ProcessId in $byPid'
  );
  assert.match(
    treeMemBlock,
    /\$null\s+-ne\s+\$parentCreation\s+-and\s+\$byParent\.ContainsKey\(\$cur\)/,
    'Get-TreeMem must guard against missing parent CreationDate before traversing children'
  );
  assert.match(
    treeMemBlock,
    /\$null\s+-ne\s+\$childCreation\s+-and\s+\$childCreation\s+-ge\s+\$parentCreation/,
    'Get-TreeMem must require valid child CreationDate >= parent CreationDate before enqueuing'
  );

  const remainingBlock = benchScript.slice(remainingStart, stopStart);
  assert.match(
    remainingBlock,
    /Get-CimInstance\s+Win32_Process[^\r\n]*\|\s*Select-Object[^\r\n]*\bCreationDate\b/,
    'Get-RemainingGuiProcessIds must select CreationDate from Win32_Process'
  );
  assert.match(
    remainingBlock,
    /\$byPid\s*=\s*@\{\}/,
    'Get-RemainingGuiProcessIds must index process rows by ProcessId in $byPid'
  );
  assert.match(
    remainingBlock,
    /\$trackedPids\[\$cur\]\s*=\s*\$curCreation/,
    'Get-RemainingGuiProcessIds must record each tracked PID CreationDate in $trackedPids'
  );
  assert.match(
    remainingBlock,
    /\$null\s+-eq\s+\$curCreation\s+-or\s+\$curCreation\s+-ne\s+\$trackedCreation/,
    'Get-RemainingGuiProcessIds must skip a tracked PID if Windows recycles it with a different CreationDate'
  );
  assert.match(
    remainingBlock,
    /\$null\s+-ne\s+\$curCreation\s+-and\s+\$byParent\.ContainsKey\(\$cur\)/,
    'Get-RemainingGuiProcessIds must guard against missing parent CreationDate before traversing children'
  );
  assert.match(
    remainingBlock,
    /\$null\s+-ne\s+\$childCreation\s+-and\s+\$childCreation\s+-ge\s+\$curCreation/,
    'Get-RemainingGuiProcessIds must require valid child CreationDate >= parent CreationDate before enqueuing'
  );
}

console.log('native_load_bench_contract_test.mjs: all assertions passed');
