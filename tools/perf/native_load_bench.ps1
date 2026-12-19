param(
  [string]$OutJson = ""
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$cli = Join-Path $repo 'target\release\syki-cli.exe'
$gui = Join-Path $repo 'target\release\syki.exe'

$tmpData = Join-Path ([IO.Path]::GetTempPath()) ("syki-native-bench-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tmpData | Out-Null

$oldData = $env:SYKI_DATA_DIR
$oldInst = $env:SYKI_INSTANCE_ID
$oldDetach = $env:SYKI_IDLE_DETACH_MS

$env:SYKI_DATA_DIR = $tmpData
$env:SYKI_INSTANCE_ID = "syki-bench-$PID"
$env:SYKI_IDLE_DETACH_MS = "2500"

function Get-TreeMem([int]$rootPid) {
  $procs = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, WorkingSetSize
  $perf = @{}
  foreach ($pf in (Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Select-Object IDProcess, WorkingSetPrivate)) {
    $perf[[int]$pf.IDProcess] = [int64]$pf.WorkingSetPrivate
  }
  $byParent = @{}
  foreach ($p in $procs) {
    $ppid = [int]$p.ParentProcessId
    if (-not $byParent.ContainsKey($ppid)) { $byParent[$ppid] = @() }
    $byParent[$ppid] += $p
  }
  $seen = @{}
  $queue = [System.Collections.Queue]::new()
  $queue.Enqueue($rootPid)
  $totalWs = 0L
  $totalPws = 0L
  $appWs = 0L
  $appPws = 0L
  $count = 0
  while ($queue.Count -gt 0) {
    $cur = [int]$queue.Dequeue()
    if ($seen.ContainsKey($cur)) { continue }
    $seen[$cur] = $true
    $row = $procs | Where-Object { [int]$_.ProcessId -eq $cur } | Select-Object -First 1
    if ($row) {
      $ws = [int64]$row.WorkingSetSize
      $pws = if ($perf.ContainsKey($cur)) { $perf[$cur] } else { 0L }
      $totalWs += $ws
      $totalPws += $pws
      if ($cur -eq $rootPid) {
        $appWs = $ws
        $appPws = $pws
      }
      $count++
    }
    if ($byParent.ContainsKey($cur)) {
      foreach ($child in $byParent[$cur]) {
        $queue.Enqueue([int]$child.ProcessId)
      }
    }
  }
  return [ordered]@{
    procs = $count
    totalWsMb = [Math]::Round($totalWs / 1MB, 2)
    totalPwsMb = [Math]::Round($totalPws / 1MB, 2)
    appWsMb = [Math]::Round($appWs / 1MB, 2)
    appPwsMb = [Math]::Round($appPws / 1MB, 2)
  }
}

function Format-ExitCodeHex([int]$code) {
  $u32 = [BitConverter]::ToUInt32([BitConverter]::GetBytes($code), 0)
  return ('0x{0:X8}' -f $u32)
}

function Invoke-CliStep([string]$phase, [string[]]$cliArgs) {
  $prevErr = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $output = (& $cli @cliArgs 2>&1 | Out-String).Trim()
    $code = $LASTEXITCODE
    if ($code -ne 0) {
      return [ordered]@{
        phase = $phase
        args = ($cliArgs -join ' ')
        exitCode = $code
        output = $output
      }
    }
    return $null
  } finally {
    $ErrorActionPreference = $prevErr
  }
}

function Wait-AppReady(
  [System.Diagnostics.Process]$proc,
  [int]$timeoutMs = 15000,
  [string]$phase = 'ready'
) {
  $prevErr = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt $timeoutMs) {
      if ($null -ne $proc) {
        $proc.Refresh()
        if ($proc.HasExited) {
          $exitCode = [int]$proc.ExitCode
          return [ordered]@{
            ms = $null
            status = 'exited'
            phase = $phase
            exitCode = $exitCode
            exitCodeHex = (Format-ExitCodeHex $exitCode)
          }
        }
      }
      $out = (& $cli ui state 2>&1 | Out-String)
      if ($LASTEXITCODE -eq 0 -and $out -match 'preview') {
        return [ordered]@{
          ms = [Math]::Round($sw.Elapsed.TotalMilliseconds, 1)
          status = 'ready'
          phase = $phase
          exitCode = $null
          exitCodeHex = $null
        }
      }
      if ($null -ne $proc) {
        $proc.Refresh()
        if ($proc.HasExited) {
          $exitCode = [int]$proc.ExitCode
          return [ordered]@{
            ms = $null
            status = 'exited'
            phase = $phase
            exitCode = $exitCode
            exitCodeHex = (Format-ExitCodeHex $exitCode)
          }
        }
      }
      Start-Sleep -Milliseconds 15
    }
    return [ordered]@{
      ms = $null
      status = 'timeout'
      phase = $phase
      exitCode = $null
      exitCodeHex = $null
    }
  } finally {
    $ErrorActionPreference = $prevErr
  }
}

$guiProc = $null
$processFailure = $null
$cliErrors = @()
try {
  # 1. Cold-profile app_ready
  $guiProc = Start-Process -FilePath $gui -PassThru
  $coldWait = Wait-AppReady $guiProc 15000 'cold'
  $coldReadyMs = $coldWait.ms
  if ($coldWait.status -eq 'exited' -and $null -eq $processFailure) {
    $processFailure = [ordered]@{
      phase = $coldWait.phase
      status = $coldWait.status
      exitCode = $coldWait.exitCode
      exitCodeHex = $coldWait.exitCodeHex
    }
  }
  Stop-Process -Id $guiProc.Id -Force -ErrorAction SilentlyContinue
  $guiProc = $null
  Start-Sleep -Milliseconds 400

  # 2. Warm-profile app_ready (3 runs, keep the 3rd running)
  $warmRuns = @()
  $warmStatus = 'ready'
  for ($i = 0; $i -lt 3; $i++) {
    $guiProc = Start-Process -FilePath $gui -PassThru
    $warmWait = Wait-AppReady $guiProc 15000 ("warm[$i]")
    $warmRuns += $warmWait.ms
    if ($warmWait.status -ne 'ready' -and $warmStatus -eq 'ready') {
      $warmStatus = $warmWait.status
    }
    if ($warmWait.status -eq 'exited' -and $null -eq $processFailure) {
      $processFailure = [ordered]@{
        phase = $warmWait.phase
        status = $warmWait.status
        exitCode = $warmWait.exitCode
        exitCodeHex = $warmWait.exitCodeHex
      }
    }
    if ($i -lt 2) {
      Stop-Process -Id $guiProc.Id -Force -ErrorAction SilentlyContinue
      $guiProc = $null
      Start-Sleep -Milliseconds 400
    }
  }
  $warmMedian = ($warmRuns | Sort-Object)[1]

  # 3. Attached -> SuspendedLowMem -> Detached -> Reattach
  Start-Sleep -Milliseconds 1500
  $attachedMem = Get-TreeMem $guiProc.Id

  $cliErr = Invoke-CliStep 'suspend_hide' @('ui', 'hide')
  if ($null -ne $cliErr) { $cliErrors += $cliErr }
  Start-Sleep -Milliseconds 1200
  $suspendedMem = Get-TreeMem $guiProc.Id

  # Measure SuspendedLowMem wake (WebView2 still attached)
  $cliErr = Invoke-CliStep 'suspend_activate' @('ui', 'activate')
  if ($null -ne $cliErr) { $cliErrors += $cliErr }
  $suspendedWakeWait = Wait-AppReady $guiProc 5000 'suspendedWake'
  $suspendedWakeMs = $suspendedWakeWait.ms
  if ($suspendedWakeWait.status -eq 'exited' -and $null -eq $processFailure) {
    $processFailure = [ordered]@{
      phase = $suspendedWakeWait.phase
      status = $suspendedWakeWait.status
      exitCode = $suspendedWakeWait.exitCode
      exitCodeHex = $suspendedWakeWait.exitCodeHex
    }
  }

  # Re-hide and wait past SYKI_IDLE_DETACH_MS (2500ms) for full WebView2 detach
  $cliErr = Invoke-CliStep 'detach_hide' @('ui', 'hide')
  if ($null -ne $cliErr) { $cliErrors += $cliErr }
  Start-Sleep -Milliseconds 4200
  $detachedMem = Get-TreeMem $guiProc.Id

  # Measure Detached reattach wake (WebView2 recreated from scratch)
  $cliErr = Invoke-CliStep 'reattach_activate' @('ui', 'activate')
  if ($null -ne $cliErr) { $cliErrors += $cliErr }
  $reattachWakeWait = Wait-AppReady $guiProc 15000 'reattachWake'
  $reattachWakeMs = $reattachWakeWait.ms
  if ($reattachWakeWait.status -eq 'exited' -and $null -eq $processFailure) {
    $processFailure = [ordered]@{
      phase = $reattachWakeWait.phase
      status = $reattachWakeWait.status
      exitCode = $reattachWakeWait.exitCode
      exitCodeHex = $reattachWakeWait.exitCodeHex
    }
  }
  $reattachedMem = Get-TreeMem $guiProc.Id

  $sykiExeMb = [Math]::Round((Get-Item $gui).Length / 1MB, 2)
  $sykiCliExeMb = [Math]::Round((Get-Item $cli).Length / 1MB, 2)

  $result = [ordered]@{
    sykiExeMb = $sykiExeMb
    sykiCliExeMb = $sykiCliExeMb
    coldAppReadyMs = $coldReadyMs
    warmAppReadyRunsMs = $warmRuns
    warmAppReadyMedianMs = $warmMedian
    attached = $attachedMem
    suspendedLowMem = $suspendedMem
    suspendedWakeMs = $suspendedWakeMs
    detached = $detachedMem
    reattachWakeMs = $reattachWakeMs
    reattached = $reattachedMem
    processExit = $processFailure
    phaseStatus = [ordered]@{
      cold = $coldWait.status
      warm = $warmStatus
      suspendedWake = $suspendedWakeWait.status
      reattachWake = $reattachWakeWait.status
    }
    cliErrors = $cliErrors
  }
  $jsonText = $result | ConvertTo-Json -Depth 4
  if ($OutJson) {
    $outDir = Split-Path -Parent $OutJson
    if ($outDir) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
    Set-Content -Path $OutJson -Value $jsonText -Encoding UTF8
  }
  $jsonText
} finally {
  if ($guiProc -and -not $guiProc.HasExited) {
    Stop-Process -Id $guiProc.Id -Force -ErrorAction SilentlyContinue
  }
  $env:SYKI_DATA_DIR = $oldData
  $env:SYKI_INSTANCE_ID = $oldInst
  $env:SYKI_IDLE_DETACH_MS = $oldDetach
  Start-Sleep -Milliseconds 300
  Remove-Item -Recurse -Force $tmpData -ErrorAction SilentlyContinue
}
