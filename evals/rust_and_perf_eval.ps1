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
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $cliExe
    $psi.Arguments = '--version'
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    # Warm OS page cache once before timing
    $warm = [System.Diagnostics.Process]::Start($psi)
    $warmOutTask = $warm.StandardOutput.ReadToEndAsync()
    $null = $warm.StandardError.ReadToEnd()
    $warm.WaitForExit()
    $null = $warmOutTask.GetAwaiter().GetResult()
    $warm.Dispose()
    for ($i = 0; $i -lt 5; $i++) {
      $sw = [Diagnostics.Stopwatch]::StartNew()
      $p = [System.Diagnostics.Process]::Start($psi)
      $outTask = $p.StandardOutput.ReadToEndAsync()
      $stderr = $p.StandardError.ReadToEnd()
      $p.WaitForExit()
      $sw.Stop()
      $null = $outTask.GetAwaiter().GetResult()
      if ($p.ExitCode -ne 0) { $verOk = $false }
      $p.Dispose()
      $osSpawnTimes += $sw.Elapsed.TotalMilliseconds
      if ($stderr -match 'SYKI_CLI_STARTUP_MS=([0-9]+(?:\.[0-9]+)?)') {
        $internalTimes += [double]$Matches[1]
      } else {
        $verOk = $false
      }
    }
    $osSorted = $osSpawnTimes | Sort-Object
    $osMedian = [Math]::Round($osSorted[2], 2)
    $internalMedian = if ($internalTimes.Count -eq 5) {
      [Math]::Round(($internalTimes | Sort-Object)[2], 3)
    } else {
      9999.0
    }
    $checks['cli.cold_start_ms'] = New-CheckResult -Ok ($verOk -and $internalMedian -lt 5.0) -Status $(if ($verOk -and $internalMedian -lt 5.0) { 'pass' } else { 'fail' }) -Detail "internal_median=${internalMedian}ms (gate < 5ms; os_spawn=${osMedian}ms)" -Metrics @{ median_ms = $internalMedian; os_spawn_ms = $osMedian }
    $checks['cli.os_spawn_ms'] = New-CheckResult -Ok $true -Status 'info' -Detail "os_spawn_median=${osMedian}ms (informational)" -Metrics @{ median_ms = $osMedian }

    $keptSubs = @('buffer', 'tab', 'ui', 'pty', 'ocr', 'speech', 'info', 'scrap', 'config')
    $missingSubs = @()
    foreach ($sub in $keptSubs) {
      & $cliExe $sub --help *> $null
      if ($LASTEXITCODE -ne 0) { $missingSubs += $sub }
    }
    $checks['cli.kept_subcommands'] = New-CheckResult -Ok ($missingSubs.Count -eq 0) -Status $(if ($missingSubs.Count -eq 0) { 'pass' } else { 'fail' }) -Detail $(if ($missingSubs.Count -eq 0) { '9/9 subcommands respond' } else { "missing/failed: $($missingSubs -join ', ')" })

    $prunedSubs = @('jev', 'slot', 'lesson', 'pack', 'drop', 'git')
    $acceptedPruned = @()
    foreach ($sub in $prunedSubs) {
      & $cliExe $sub --help *> $null
      if ($LASTEXITCODE -eq 0) { $acceptedPruned += $sub }
    }
    $checks['cli.pruned_subcommands_rejected'] = New-CheckResult -Ok ($acceptedPruned.Count -eq 0) -Status $(if ($acceptedPruned.Count -eq 0) { 'pass' } else { 'fail' }) -Detail $(if ($acceptedPruned.Count -eq 0) { '6/6 pruned subcommands rejected' } else { "unexpectedly accepted: $($acceptedPruned -join ', ')" })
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
  try {
    # 1 warmup invocation followed by 5 measured runs
    $null = (& $guiExe --perf-probe 2>$null | Out-String)
    $wakeSamples = @()
    $ramSamples = @()
    $zeroPs = $true
    for ($i = 0; $i -lt 5; $i++) {
      $lastProbeOut = (& $guiExe --perf-probe 2>$null | Out-String).Trim()
      $probe = $lastProbeOut | ConvertFrom-Json
      $wakeSamples += [double]$probe.hotkeyWakeMs
      $ramSamples += [double]$probe.detachedRamMb
      $zeroPs = $zeroPs -and [bool]$probe.zeroPsRuntime
    }
    $wakeMs = [Math]::Round(($wakeSamples | Sort-Object)[2], 3)
    $ramMb = [Math]::Round(($ramSamples | Sort-Object)[2], 2)
    $checks['perf.hotkey_wake_ms'] = New-CheckResult -Ok ($wakeMs -lt 15.0) -Status $(if ($wakeMs -lt 15.0) { 'pass' } else { 'fail' }) -Detail "wake=${wakeMs}ms (median of 5, gate < 15ms)" -Metrics @{ wake_ms = $wakeMs; samples_ms = $wakeSamples }
    $checks['perf.detached_ram_mb'] = New-CheckResult -Ok ($ramMb -le 5.0) -Status $(if ($ramMb -le 5.0) { 'pass' } else { 'fail' }) -Detail "detached=${ramMb}MB (median of 5, gate <= 5MB)" -Metrics @{ ram_mb = $ramMb; samples_mb = $ramSamples }
    $checks['perf.zero_powershell_runtime'] = New-CheckResult -Ok $zeroPs -Status $(if ($zeroPs) { 'pass' } else { 'fail' }) -Detail '0 powershell child processes spawned'
  } catch {
    foreach ($id in @('perf.hotkey_wake_ms', 'perf.detached_ram_mb', 'perf.zero_powershell_runtime')) {
      $checks[$id] = New-CheckResult -Ok $false -Status 'fail' -Detail "perf-probe parse failed: $lastProbeOut"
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
