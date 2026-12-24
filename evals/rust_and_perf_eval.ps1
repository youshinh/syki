param(
  [string]$RepoRoot = (Split-Path -Parent $PSScriptRoot),
  [switch]$Json,
  [switch]$SkipCargoTest
)

$ErrorActionPreference = 'Continue'
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'User') + ';' + [Environment]::GetEnvironmentVariable('Path', 'Machine')

function New-CheckResult {
  param([bool]$Ok, [string]$Status, [string]$Detail, [hashtable]$Metrics = @{})
  return [ordered]@{ ok = $Ok; status = $Status; detail = $Detail; metrics = $Metrics }
}

function Stop-ProcessTree {
  param([System.Diagnostics.Process]$Process)
  if ($null -eq $Process) { return }
  $procId = 0
  try { $procId = $Process.Id } catch {}
  if ($procId -gt 0) {
    try { & taskkill /PID $procId /T /F *> $null } catch {}
  }
  try {
    if (-not $Process.HasExited) { $Process.Kill() }
  } catch {}
  try { [void]$Process.WaitForExit(3000) } catch {}
}

function Invoke-BoundedProcess {
  param(
    [string]$FilePath,
    [string]$Arguments = '',
    [int]$TimeoutMs = 15000,
    [string]$Phase = 'process'
  )
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FilePath
  $psi.Arguments = $Arguments
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $p = [System.Diagnostics.Process]::Start($psi)
  try {
    $outTask = $p.StandardOutput.ReadToEndAsync()
    $errTask = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit($TimeoutMs)) {
      $sw.Stop()
      Stop-ProcessTree -Process $p
      return [ordered]@{
        TimedOut = $true
        ExitCode = -1
        StdOut = ''
        StdErr = "timed out after ${TimeoutMs}ms in phase '$Phase'"
        ElapsedMs = $sw.Elapsed.TotalMilliseconds
      }
    }
    $sw.Stop()
    $p.WaitForExit()
    $stdout = if ($outTask.Wait(2000)) { $outTask.Result } else { '' }
    $stderr = if ($errTask.Wait(2000)) { $errTask.Result } else { '' }
    return [ordered]@{
      TimedOut = $false
      ExitCode = $p.ExitCode
      StdOut = $stdout
      StdErr = $stderr
      ElapsedMs = $sw.Elapsed.TotalMilliseconds
    }
  } finally {
    $p.Dispose()
  }
}

$anyProbeTimedOut = $false

# ---- 1. Toolchain & MSVC Environment ----
$rustcVer = (& rustc --version 2>$null | Select-Object -First 1)
$cargoVer = (& cargo --version 2>$null | Select-Object -First 1)
$vswherePath = 'C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe'
$vsCount = 0
if (Test-Path $vswherePath) {
  $vsJson = (& $vswherePath -all -products * -format json 2>$null | Out-String)
  try { $vsCount = @($vsJson | ConvertFrom-Json).Count } catch { $vsCount = 0 }
}
$linkBins = @(Get-ChildItem -Path 'C:\Program Files\Microsoft Visual Studio', 'C:\Program Files (x86)\Microsoft Visual Studio' -Filter 'link.exe' -Recurse -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName)
$sdkLibs = @(Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\Lib' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name)
$setupProcs = @(Get-Process -Name 'setup', 'vs_installer', 'vs_installershell', 'VisualStudioInstaller' -ErrorAction SilentlyContinue | Select-Object Name, Id)

$msvcReady = ($linkBins.Count -gt 0 -and $sdkLibs.Count -gt 0)
$rustReady = [bool]($rustcVer -and $cargoVer)

$envInfo = [ordered]@{
  rustc = ($rustcVer | Out-String).Trim()
  cargo = ($cargoVer | Out-String).Trim()
  rust_ready = $rustReady
  vs_instances = $vsCount
  msvc_link_count = $linkBins.Count
  windows_sdk_libs = $sdkLibs
  msvc_ready = $msvcReady
  installer_running = ($setupProcs.Count -gt 0)
  installer_pids = @($setupProcs | ForEach-Object { "$($_.Name):$($_.Id)" })
}

$checks = [ordered]@{}
$cargoToml = Join-Path $RepoRoot 'Cargo.toml'
$workspacePresent = Test-Path $cargoToml
$checks['rust.workspace_present'] = if ($workspacePresent) {
  New-CheckResult -Ok $true -Status 'pass' -Detail 'Cargo.toml exists'
} else {
  New-CheckResult -Ok $false -Status 'MISSING_WORKSPACE' -Detail 'Cargo.toml not created yet (#01)'
}

# ---- 2. Cargo Test Gate ----
if ($SkipCargoTest) {
  $checks['cargo_test_workspace'] = New-CheckResult -Ok $true -Status 'skipped' -Detail 'skipped via -SkipCargoTest'
} elseif (-not $workspacePresent) {
  $checks['cargo_test_workspace'] = New-CheckResult -Ok $false -Status 'MISSING_WORKSPACE' -Detail 'Cannot run cargo test: Cargo.toml missing (#01)'
} elseif (-not ($rustReady -and $msvcReady)) {
  $checks['cargo_test_workspace'] = New-CheckResult -Ok $false -Status 'BLOCKED_MSVC_LINK' -Detail "rustc=$rustReady, msvc_link=$($linkBins.Count), win10_sdk=$($sdkLibs.Count)"
} else {
  Push-Location $RepoRoot
  $testOut = (& cargo test --locked --workspace 2>&1 | Out-String)
  $exit = $LASTEXITCODE
  Pop-Location
  if ($exit -eq 0) {
    $checks['cargo_test_workspace'] = New-CheckResult -Ok $true -Status 'pass' -Detail 'cargo test --locked --workspace passed'
  } else {
    $tail = ($testOut -split "`n" | Select-Object -Last 8) -join ' | '
    $checks['cargo_test_workspace'] = New-CheckResult -Ok $false -Status 'fail' -Detail "cargo test failed (exit $exit): $tail"
  }
}

# ---- 3. Black-box CLI & Runtime Perf Gates (target/release) ----
$cliExe = Join-Path $RepoRoot 'target\release\syki-cli.exe'
if (-not (Test-Path $cliExe)) { $cliExe = Join-Path $RepoRoot 'target\debug\syki-cli.exe' }
$guiExe = Join-Path $RepoRoot 'target\release\syki.exe'
if (-not (Test-Path $guiExe)) { $guiExe = Join-Path $RepoRoot 'target\debug\syki.exe' }

if (-not (Test-Path $cliExe)) {
  foreach ($id in @('cli.cold_start_ms', 'cli.kept_subcommands', 'cli.pruned_subcommands_rejected')) {
    $checks[$id] = New-CheckResult -Ok $false -Status 'PENDING_BINARY' -Detail 'syki-cli.exe not built yet (#06)'
  }
} else {
  $tmpData = Join-Path ([IO.Path]::GetTempPath()) ("syki-eval-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $tmpData | Out-Null
  $oldData = $env:SYKI_DATA_DIR
  $oldInst = $env:SYKI_INSTANCE_ID
  $oldBenchTiming = $env:SYKI_CLI_BENCH_TIMING
  $env:SYKI_DATA_DIR = $tmpData
  $env:SYKI_INSTANCE_ID = "syki-eval-$PID"
  $env:SYKI_CLI_BENCH_TIMING = '1'
  try {
    $osSpawnTimes = @()
    $internalTimes = @()
    $verOk = $true
    $coldTimeoutDetail = $null
    # Warm OS page cache once before timing
    $warmRes = Invoke-BoundedProcess -FilePath $cliExe -Arguments '--version' -TimeoutMs 15000 -Phase 'cli.cold_start_warmup'
    if ($warmRes.TimedOut) {
      $verOk = $false
      $anyProbeTimedOut = $true
      $coldTimeoutDetail = "CLI cold-start warmup $($warmRes.StdErr)"
      [Console]::Error.WriteLine("[rust_and_perf_eval] $coldTimeoutDetail")
    }
    if (-not $coldTimeoutDetail) {
      for ($i = 0; $i -lt 5; $i++) {
        $pRes = Invoke-BoundedProcess -FilePath $cliExe -Arguments '--version' -TimeoutMs 15000 -Phase "cli.cold_start[$i]"
        if ($pRes.TimedOut) {
          $verOk = $false
          $anyProbeTimedOut = $true
          $coldTimeoutDetail = "CLI cold-start run $i $($pRes.StdErr)"
          [Console]::Error.WriteLine("[rust_and_perf_eval] $coldTimeoutDetail")
          break
        }
        if ($pRes.ExitCode -ne 0) { $verOk = $false }
        $osSpawnTimes += $pRes.ElapsedMs
        if ($pRes.StdErr -match 'SYKI_CLI_STARTUP_MS=([0-9]+(?:\.[0-9]+)?)') {
          $internalTimes += [double]$Matches[1]
        } else {
          $verOk = $false
        }
      }
    }
    if ($coldTimeoutDetail) {
      $checks['cli.cold_start_ms'] = New-CheckResult -Ok $false -Status 'timeout' -Detail $coldTimeoutDetail
      $checks['cli.os_spawn_ms'] = New-CheckResult -Ok $false -Status 'timeout' -Detail $coldTimeoutDetail
    } else {
      $osSorted = $osSpawnTimes | Sort-Object
      $osMedian = [Math]::Round($osSorted[2], 2)
      $internalMedian = if ($internalTimes.Count -eq 5) {
        [Math]::Round(($internalTimes | Sort-Object)[2], 3)
      } else {
        9999.0
      }
      $checks['cli.cold_start_ms'] = New-CheckResult -Ok ($verOk -and $internalMedian -lt 5.0) -Status $(if ($verOk -and $internalMedian -lt 5.0) { 'pass' } else { 'fail' }) -Detail "internal_median=${internalMedian}ms (gate < 5ms; os_spawn=${osMedian}ms)" -Metrics @{ median_ms = $internalMedian; os_spawn_ms = $osMedian }
      $checks['cli.os_spawn_ms'] = New-CheckResult -Ok $true -Status 'info' -Detail "os_spawn_median=${osMedian}ms (informational)" -Metrics @{ median_ms = $osMedian }
    }

    $keptSubs = @('buffer', 'tab', 'ui', 'pty', 'ocr', 'speech', 'info', 'scrap', 'config')
    $missingSubs = @()
    $keptTimedOutDetail = $null
    foreach ($sub in $keptSubs) {
      $subRes = Invoke-BoundedProcess -FilePath $cliExe -Arguments "$sub --help" -TimeoutMs 15000 -Phase "cli.kept_subcommands:$sub"
      if ($subRes.TimedOut) {
        $anyProbeTimedOut = $true
        $keptTimedOutDetail = "subcommand '$sub --help' $($subRes.StdErr)"
        [Console]::Error.WriteLine("[rust_and_perf_eval] $keptTimedOutDetail")
        break
      }
      if ($subRes.ExitCode -ne 0) { $missingSubs += $sub }
    }
    $checks['cli.kept_subcommands'] = if ($keptTimedOutDetail) {
      New-CheckResult -Ok $false -Status 'timeout' -Detail $keptTimedOutDetail
    } else {
      New-CheckResult -Ok ($missingSubs.Count -eq 0) -Status $(if ($missingSubs.Count -eq 0) { 'pass' } else { 'fail' }) -Detail $(if ($missingSubs.Count -eq 0) { '9/9 subcommands respond' } else { "missing/failed: $($missingSubs -join ', ')" })
    }

    $prunedSubs = @('jev', 'slot', 'lesson', 'pack', 'drop', 'git')
    $acceptedPruned = @()
    $prunedTimedOutDetail = $null
    foreach ($sub in $prunedSubs) {
      $subRes = Invoke-BoundedProcess -FilePath $cliExe -Arguments "$sub --help" -TimeoutMs 15000 -Phase "cli.pruned_subcommands:$sub"
      if ($subRes.TimedOut) {
        $anyProbeTimedOut = $true
        $prunedTimedOutDetail = "pruned subcommand '$sub --help' $($subRes.StdErr)"
        [Console]::Error.WriteLine("[rust_and_perf_eval] $prunedTimedOutDetail")
        break
      }
      if ($subRes.ExitCode -eq 0) { $acceptedPruned += $sub }
    }
    $checks['cli.pruned_subcommands_rejected'] = if ($prunedTimedOutDetail) {
      New-CheckResult -Ok $false -Status 'timeout' -Detail $prunedTimedOutDetail
    } else {
      New-CheckResult -Ok ($acceptedPruned.Count -eq 0) -Status $(if ($acceptedPruned.Count -eq 0) { 'pass' } else { 'fail' }) -Detail $(if ($acceptedPruned.Count -eq 0) { '6/6 pruned subcommands rejected' } else { "unexpectedly accepted: $($acceptedPruned -join ', ')" })
    }
  } finally {
    $env:SYKI_DATA_DIR = $oldData
    $env:SYKI_INSTANCE_ID = $oldInst
    $env:SYKI_CLI_BENCH_TIMING = $oldBenchTiming
    Remove-Item -Recurse -Force $tmpData -ErrorAction SilentlyContinue
  }
}

if (-not (Test-Path $guiExe)) {
  foreach ($id in @('perf.hotkey_wake_ms', 'perf.detached_ram_mb', 'perf.zero_powershell_runtime')) {
    $checks[$id] = New-CheckResult -Ok $false -Status 'PENDING_BINARY' -Detail 'syki.exe not built yet (#08/#16)'
  }
} else {
  $lastProbeOut = ''
  $probeTimeoutDetail = $null
  try {
    # 1 warmup invocation followed by 5 measured runs
    $warmProbe = Invoke-BoundedProcess -FilePath $guiExe -Arguments '--perf-probe' -TimeoutMs 30000 -Phase 'perf-probe:warmup'
    if ($warmProbe.TimedOut) {
      $anyProbeTimedOut = $true
      $probeTimeoutDetail = "perf-probe warmup $($warmProbe.StdErr)"
      [Console]::Error.WriteLine("[rust_and_perf_eval] $probeTimeoutDetail")
    }
    $wakeSamples = @()
    $ramSamples = @()
    $zeroPs = $true
    if (-not $probeTimeoutDetail) {
      for ($i = 0; $i -lt 5; $i++) {
        $probeRes = Invoke-BoundedProcess -FilePath $guiExe -Arguments '--perf-probe' -TimeoutMs 30000 -Phase "perf-probe[$i]"
        if ($probeRes.TimedOut) {
          $anyProbeTimedOut = $true
          $probeTimeoutDetail = "perf-probe run $i $($probeRes.StdErr)"
          [Console]::Error.WriteLine("[rust_and_perf_eval] $probeTimeoutDetail")
          break
        }
        $lastProbeOut = ($probeRes.StdOut | Out-String).Trim()
        if ($probeRes.ExitCode -ne 0) {
          throw "perf-probe run $i exited with $($probeRes.ExitCode): $($probeRes.StdErr.Trim())"
        }
        $probe = $lastProbeOut | ConvertFrom-Json
        $wakeSamples += [double]$probe.hotkeyWakeMs
        $ramSamples += [double]$probe.detachedRamMb
        $zeroPs = $zeroPs -and [bool]$probe.zeroPsRuntime
      }
    }
    if ($probeTimeoutDetail) {
      foreach ($id in @('perf.hotkey_wake_ms', 'perf.detached_ram_mb', 'perf.zero_powershell_runtime')) {
        $checks[$id] = New-CheckResult -Ok $false -Status 'timeout' -Detail $probeTimeoutDetail
      }
    } else {
      $wakeMs = [Math]::Round(($wakeSamples | Sort-Object)[2], 3)
      $ramMb = [Math]::Round(($ramSamples | Sort-Object)[2], 2)
      $checks['perf.hotkey_wake_ms'] = New-CheckResult -Ok ($wakeMs -lt 15.0) -Status $(if ($wakeMs -lt 15.0) { 'pass' } else { 'fail' }) -Detail "wake=${wakeMs}ms (median of 5, gate < 15ms)" -Metrics @{ wake_ms = $wakeMs; samples_ms = $wakeSamples }
      $checks['perf.detached_ram_mb'] = New-CheckResult -Ok ($ramMb -le 5.0) -Status $(if ($ramMb -le 5.0) { 'pass' } else { 'fail' }) -Detail "detached=${ramMb}MB (median of 5, gate <= 5MB)" -Metrics @{ ram_mb = $ramMb; samples_mb = $ramSamples }
      $checks['perf.zero_powershell_runtime'] = New-CheckResult -Ok $zeroPs -Status $(if ($zeroPs) { 'pass' } else { 'fail' }) -Detail '0 powershell child processes spawned'
    }
  } catch {
    foreach ($id in @('perf.hotkey_wake_ms', 'perf.detached_ram_mb', 'perf.zero_powershell_runtime')) {
      $checks[$id] = New-CheckResult -Ok $false -Status 'fail' -Detail "perf-probe failed: $($_.Exception.Message) ($lastProbeOut)"
    }
  }
}

$passed = @($checks.Values | Where-Object { $_.ok }).Count
$report = [ordered]@{
  env = $envInfo
  checks = $checks
  passed = $passed
  total = $checks.Count
}

if ($Json) {
  $report | ConvertTo-Json -Depth 6
} else {
  Write-Host "Rust: $($envInfo.rustc) | Cargo: $($envInfo.cargo)"
  Write-Host "MSVC link.exe: $($envInfo.msvc_link_count) | Win10 SDK Libs: $($envInfo.windows_sdk_libs -join ', ') | Setup running: $($envInfo.installer_running)"
  foreach ($k in $checks.Keys) {
    $c = $checks[$k]
    Write-Host ("{0,-18} {1}: {2}" -f $c.status, $k, $c.detail)
  }
}

if ($anyProbeTimedOut) {
  exit 124
}
