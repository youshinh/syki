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
$oldTrace = $env:SYKI_PERF_TRACE_FILE

$env:SYKI_DATA_DIR = $tmpData
$env:SYKI_INSTANCE_ID = "syki-bench-$PID"
$env:SYKI_IDLE_DETACH_MS = "2500"
if ([string]::IsNullOrWhiteSpace($env:SYKI_PERF_TRACE_FILE)) {
  $env:SYKI_PERF_TRACE_FILE = Join-Path $tmpData 'perf-trace.jsonl'
}

$cleanInst = ($env:SYKI_INSTANCE_ID.Trim() -replace '[^A-Za-z0-9_-]', '_')
if ([string]::IsNullOrEmpty($cleanInst)) { $cleanInst = 'primary' }

function ConvertTo-ProcessCreationDate($value) {
  if ($null -eq $value) { return $null }
  if ($value -is [DateTime]) { return [DateTime]$value }
  if ($value -is [string]) {
    if ([string]::IsNullOrWhiteSpace($value)) { return $null }
    try {
      return [System.Management.ManagementDateTimeConverter]::ToDateTime($value)
    } catch {
      return $null
    }
  }
  return $null
}

function Get-TreeMem([int]$rootPid) {
  $procs = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, WorkingSetSize, CreationDate)
  $perf = @{}
  foreach ($pf in (Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Select-Object IDProcess, WorkingSetPrivate)) {
    $perf[[int]$pf.IDProcess] = [int64]$pf.WorkingSetPrivate
  }
  $byPid = @{}
  $byParent = @{}
  foreach ($p in $procs) {
    if ($null -eq $p) { continue }
    $procId = [int]$p.ProcessId
    $byPid[$procId] = $p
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
    $row = if ($byPid.ContainsKey($cur)) { $byPid[$cur] } else { $null }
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
    $parentCreation = if ($null -ne $row) { ConvertTo-ProcessCreationDate $row.CreationDate } else { $null }
    if ($null -ne $parentCreation -and $byParent.ContainsKey($cur)) {
      foreach ($child in $byParent[$cur]) {
        $childCreation = ConvertTo-ProcessCreationDate $child.CreationDate
        if ($null -ne $childCreation -and $childCreation -ge $parentCreation) {
          $queue.Enqueue([int]$child.ProcessId)
        }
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

function Wait-PerfEvent(
  [System.Threading.EventWaitHandle]$ev,
  [System.Diagnostics.Process]$proc = $null,
  [int]$timeoutMs = 15000,
  [string]$phase = 'ready',
  [Diagnostics.Stopwatch]$sw = $null
) {
  if ($null -eq $sw) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
  }
  while ($true) {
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
    $remaining = [int]($timeoutMs - $sw.ElapsedMilliseconds)
    if ($remaining -le 0) {
      break
    }
    $slice = [Math]::Min(50, $remaining)
    if ($ev.WaitOne($slice)) {
      return [ordered]@{
        ms = [Math]::Round($sw.Elapsed.TotalMilliseconds, 1)
        status = 'ready'
        phase = $phase
        exitCode = $null
        exitCodeHex = $null
      }
    }
  }
  return [ordered]@{
    ms = $null
    status = 'timeout'
    phase = $phase
    exitCode = $null
    exitCodeHex = $null
  }
}

function Get-RemainingGuiProcessIds([int]$rootPid, [hashtable]$trackedPids, [string]$dataDir) {
  $procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object ProcessId, ParentProcessId, CommandLine, CreationDate)
  $byPid = @{}
  $byParent = @{}
  foreach ($p in $procs) {
    if ($null -eq $p) { continue }
    $procId = [int]$p.ProcessId
    if ($procId -le 0) { continue }
    $byPid[$procId] = $p
    $parentPid = [int]$p.ParentProcessId
    if (-not $byParent.ContainsKey($parentPid)) { $byParent[$parentPid] = @() }
    $byParent[$parentPid] += $p
  }

  $queue = [System.Collections.Queue]::new()
  $visited = @{}
  if ($rootPid -gt 0) {
    $queue.Enqueue($rootPid)
  }
  foreach ($knownPid in @($trackedPids.Keys)) {
    $knownInt = [int]$knownPid
    if ($knownInt -gt 0) {
      $queue.Enqueue($knownInt)
    }
  }

  $normalizedDataDir = if ([string]::IsNullOrWhiteSpace($dataDir)) { '' } else { $dataDir.TrimEnd('\', '/') }
  if (-not [string]::IsNullOrEmpty($normalizedDataDir)) {
    foreach ($p in $procs) {
      if ($null -eq $p) { continue }
      $procId = [int]$p.ProcessId
      if ($procId -le 0 -or $procId -eq $PID) { continue }
      $cmd = [string]$p.CommandLine
      if (-not [string]::IsNullOrEmpty($cmd) -and $cmd.IndexOf($normalizedDataDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
        $queue.Enqueue($procId)
      }
    }
  }

  $remaining = @()
  while ($queue.Count -gt 0) {
    $cur = [int]$queue.Dequeue()
    if ($cur -le 0 -or $cur -eq $PID -or $visited.ContainsKey($cur)) { continue }
    $visited[$cur] = $true
    if (-not $byPid.ContainsKey($cur)) { continue }
    $row = $byPid[$cur]
    $curCreation = ConvertTo-ProcessCreationDate $row.CreationDate
    if ($trackedPids.ContainsKey($cur)) {
      $trackedCreation = ConvertTo-ProcessCreationDate $trackedPids[$cur]
      if ($null -ne $trackedCreation) {
        if ($null -eq $curCreation -or $curCreation -ne $trackedCreation) {
          continue
        }
      } elseif ($null -ne $curCreation) {
        $trackedPids[$cur] = $curCreation
      }
    } elseif ($null -ne $curCreation) {
      $trackedPids[$cur] = $curCreation
    }
    $remaining += $cur
    if ($null -ne $curCreation -and $byParent.ContainsKey($cur)) {
      foreach ($child in $byParent[$cur]) {
        $childPid = [int]$child.ProcessId
        if ($visited.ContainsKey($childPid)) { continue }
        $childCreation = ConvertTo-ProcessCreationDate $child.CreationDate
        if ($null -ne $childCreation -and $childCreation -ge $curCreation) {
          $queue.Enqueue($childPid)
        }
      }
    }
  }
  return @($remaining)
}

function Stop-GuiAndWait($proc, [string]$dataDir = $tmpData, [int]$timeoutMs = 5000) {
  if ($null -eq $proc) { return }
  $rootPid = [int]$proc.Id
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $trackedPids = @{}

  # Snapshot the full process tree and any $tmpData-referencing processes before killing root.
  $remaining = @(Get-RemainingGuiProcessIds $rootPid $trackedPids $dataDir)
  Stop-Process -Id $rootPid -Force -ErrorAction SilentlyContinue
  foreach ($procId in $remaining) {
    if ($procId -ne $rootPid) {
      Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    }
  }

  while ($sw.ElapsedMilliseconds -lt $timeoutMs) {
    $rootExited = $true
    try {
      $proc.Refresh()
      $rootExited = $proc.HasExited
    } catch {
      $rootExited = $true
    }

    $remaining = @(Get-RemainingGuiProcessIds $rootPid $trackedPids $dataDir)
    if ($rootExited -and $remaining.Count -eq 0) {
      return
    }

    foreach ($procId in $remaining) {
      Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    }

    $remMs = [int]($timeoutMs - $sw.ElapsedMilliseconds)
    if ($remMs -le 0) { break }
    if (-not $rootExited) {
      try {
        [void]$proc.WaitForExit([Math]::Min(50, $remMs))
      } catch {}
    } else {
      Start-Sleep -Milliseconds ([Math]::Min(50, $remMs))
    }
  }
}

function Invoke-CliUi([string]$phase, [string]$subcmd, [int]$timeoutMs = 10000) {
  $prevErr = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $lastCode = 0
    $lastOut = ''
    for ($attempt = 0; $attempt -lt 5; $attempt++) {
      $psi = New-Object System.Diagnostics.ProcessStartInfo
      $psi.FileName = $cli
      $psi.Arguments = "ui $subcmd"
      $psi.UseShellExecute = $false
      $psi.RedirectStandardOutput = $true
      $psi.RedirectStandardError = $true
      $psi.CreateNoWindow = $true
      $proc = [System.Diagnostics.Process]::Start($psi)
      try {
        $outTask = $proc.StandardOutput.ReadToEndAsync()
        $errTask = $proc.StandardError.ReadToEndAsync()
        if (-not $proc.WaitForExit($timeoutMs)) {
          $procId = 0
          try { $procId = $proc.Id } catch {}
          if ($procId -gt 0) {
            try { & taskkill /PID $procId /T /F *> $null } catch {}
          }
          try {
            if (-not $proc.HasExited) { $proc.Kill() }
          } catch {}
          try { [void]$proc.WaitForExit(3000) } catch {}
          throw "Invoke-CliUi timed out after ${timeoutMs}ms during phase '$phase' (ui $subcmd, attempt $($attempt + 1))"
        }
        $proc.WaitForExit()
        $stdout = if ($outTask.Wait(2000)) { $outTask.Result } else { '' }
        $stderr = if ($errTask.Wait(2000)) { $errTask.Result } else { '' }
        $lastCode = $proc.ExitCode
        $lastOut = (($stdout + "`n" + $stderr).Trim())
      } finally {
        $proc.Dispose()
      }
      if ($lastCode -eq 0) { return $null }
      Start-Sleep -Milliseconds 50
    }
    return [ordered]@{
      phase = $phase
      args = "ui $subcmd"
      exitCode = $lastCode
      output = $lastOut
    }
  } finally {
    $ErrorActionPreference = $prevErr
  }
}

function Wait-DetachedMem([int]$rootPid, [int]$timeoutMs = 5000) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $mem = Get-TreeMem $rootPid
  while ($sw.ElapsedMilliseconds -lt $timeoutMs) {
    if ($mem.procs -le 1 -and $mem.totalPwsMb -le 15.0 -and $mem.appPwsMb -le 5.0) {
      return $mem
    }
    Start-Sleep -Milliseconds 100
    $mem = Get-TreeMem $rootPid
  }
  return $mem
}

function Get-Median([object[]]$values) {
  $valid = @($values | Where-Object { $null -ne $_ } | Sort-Object)
  if ($valid.Count -eq 0) { return $null }
  return $valid[[int][Math]::Floor($valid.Count / 2)]
}

$evAppReady = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::ManualReset, "Local\syki-perf-$cleanInst-app_ready")
$evSuspended = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::ManualReset, "Local\syki-perf-$cleanInst-suspended")
$evDetached = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::ManualReset, "Local\syki-perf-$cleanInst-detached")

$guiProc = $null
$processFailure = $null
$cliErrors = @()
try {
  # 1. Cold-profile app_ready
  [void]$evAppReady.Reset()
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $guiProc = Start-Process -FilePath $gui -PassThru
  $coldWait = Wait-PerfEvent $evAppReady $guiProc 15000 'cold' $sw
  $coldReadyMs = $coldWait.ms
  if ($coldWait.status -eq 'exited' -and $null -eq $processFailure) {
    $processFailure = [ordered]@{
      phase = $coldWait.phase
      status = $coldWait.status
      exitCode = $coldWait.exitCode
      exitCodeHex = $coldWait.exitCodeHex
    }
  }
  Stop-GuiAndWait $guiProc
  $guiProc = $null

  # 2. Warm-profile app_ready (1 discarded warmup + 3 measured runs, keep the 3rd running)
  [void]$evAppReady.Reset()
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $guiProc = Start-Process -FilePath $gui -PassThru
  $warmWarmup = Wait-PerfEvent $evAppReady $guiProc 15000 'warm_warmup' $sw
  if ($warmWarmup.status -eq 'exited' -and $null -eq $processFailure) {
    $processFailure = [ordered]@{
      phase = $warmWarmup.phase
      status = $warmWarmup.status
      exitCode = $warmWarmup.exitCode
      exitCodeHex = $warmWarmup.exitCodeHex
    }
  }
  Stop-GuiAndWait $guiProc
  $guiProc = $null

  $warmRuns = @()
  $warmStatus = 'ready'
  for ($i = 0; $i -lt 3; $i++) {
    [void]$evAppReady.Reset()
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $guiProc = Start-Process -FilePath $gui -PassThru
    $warmWait = Wait-PerfEvent $evAppReady $guiProc 15000 ("warm[$i]") $sw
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
      Stop-GuiAndWait $guiProc
      $guiProc = $null
    }
  }
  $warmMedian = Get-Median $warmRuns

  # 3. Attached -> SuspendedLowMem -> 3 warmed suspendedWakeMs samples
  $attachedMem = Get-TreeMem $guiProc.Id

  # Warmup hide/suspend -> capture suspendedMem -> warmup wake
  [void]$evSuspended.Reset()
  $cliErr = Invoke-CliUi 'suspend_hide_warmup' 'hide'
  if ($null -ne $cliErr) { $cliErrors += $cliErr }
  $suspWait = Wait-PerfEvent $evSuspended $guiProc 10000 'suspend_warmup'
  if ($suspWait.status -eq 'exited' -and $null -eq $processFailure) {
    $processFailure = [ordered]@{
      phase = $suspWait.phase
      status = $suspWait.status
      exitCode = $suspWait.exitCode
      exitCodeHex = $suspWait.exitCodeHex
    }
  }
  $suspendedMem = Get-TreeMem $guiProc.Id

  [void]$evAppReady.Reset()
  $cliErr = Invoke-CliUi 'suspend_activate_warmup' 'activate'
  if ($null -ne $cliErr) { $cliErrors += $cliErr }
  $suspWakeWarmup = Wait-PerfEvent $evAppReady $guiProc 5000 'suspendedWake_warmup'
  if ($suspWakeWarmup.status -eq 'exited' -and $null -eq $processFailure) {
    $processFailure = [ordered]@{
      phase = $suspWakeWarmup.phase
      status = $suspWakeWarmup.status
      exitCode = $suspWakeWarmup.exitCode
      exitCodeHex = $suspWakeWarmup.exitCodeHex
    }
  }

  $suspendedWakeRuns = @()
  $suspendedWakeStatus = 'ready'
  for ($i = 0; $i -lt 3; $i++) {
    [void]$evSuspended.Reset()
    $cliErr = Invoke-CliUi ("suspend_hide[$i]") 'hide'
    if ($null -ne $cliErr) { $cliErrors += $cliErr }
    $suspLoopWait = Wait-PerfEvent $evSuspended $guiProc 10000 ("suspend[$i]")
    if ($suspLoopWait.status -eq 'exited' -and $null -eq $processFailure) {
      $processFailure = [ordered]@{
        phase = $suspLoopWait.phase
        status = $suspLoopWait.status
        exitCode = $suspLoopWait.exitCode
        exitCodeHex = $suspLoopWait.exitCodeHex
      }
    }

    [void]$evAppReady.Reset()
    $cliErr = Invoke-CliUi ("suspend_activate[$i]") 'activate'
    if ($null -ne $cliErr) { $cliErrors += $cliErr }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $suspendedWakeWait = Wait-PerfEvent $evAppReady $guiProc 5000 ("suspendedWake[$i]") $sw
    $suspendedWakeRuns += $suspendedWakeWait.ms
    if ($suspendedWakeWait.status -ne 'ready' -and $suspendedWakeStatus -eq 'ready') {
      $suspendedWakeStatus = $suspendedWakeWait.status
    }
    if ($suspendedWakeWait.status -eq 'exited' -and $null -eq $processFailure) {
      $processFailure = [ordered]@{
        phase = $suspendedWakeWait.phase
        status = $suspendedWakeWait.status
        exitCode = $suspendedWakeWait.exitCode
        exitCodeHex = $suspendedWakeWait.exitCodeHex
      }
    }
  }
  $suspendedWakeMs = Get-Median $suspendedWakeRuns

  # 4. Detached (wait for detached event, then poll Get-TreeMem) -> 3 warmed reattachWakeMs samples
  [void]$evDetached.Reset()
  $cliErr = Invoke-CliUi 'detach_hide_warmup' 'hide'
  if ($null -ne $cliErr) { $cliErrors += $cliErr }
  $detWait = Wait-PerfEvent $evDetached $guiProc 15000 'detach_warmup'
  if ($detWait.status -eq 'exited' -and $null -eq $processFailure) {
    $processFailure = [ordered]@{
      phase = $detWait.phase
      status = $detWait.status
      exitCode = $detWait.exitCode
      exitCodeHex = $detWait.exitCodeHex
    }
  }
  $detachedMem = Wait-DetachedMem $guiProc.Id 5000

  # Warmup reattach wake
  [void]$evAppReady.Reset()
  $cliErr = Invoke-CliUi 'reattach_activate_warmup' 'activate'
  if ($null -ne $cliErr) { $cliErrors += $cliErr }
  $reattachWarmup = Wait-PerfEvent $evAppReady $guiProc 15000 'reattachWake_warmup'
  if ($reattachWarmup.status -eq 'exited' -and $null -eq $processFailure) {
    $processFailure = [ordered]@{
      phase = $reattachWarmup.phase
      status = $reattachWarmup.status
      exitCode = $reattachWarmup.exitCode
      exitCodeHex = $reattachWarmup.exitCodeHex
    }
  }

  $reattachWakeRuns = @()
  $reattachWakeStatus = 'ready'
  for ($i = 0; $i -lt 3; $i++) {
    [void]$evDetached.Reset()
    $cliErr = Invoke-CliUi ("detach_hide[$i]") 'hide'
    if ($null -ne $cliErr) { $cliErrors += $cliErr }
    $detLoopWait = Wait-PerfEvent $evDetached $guiProc 15000 ("detach[$i]")
    if ($detLoopWait.status -eq 'exited' -and $null -eq $processFailure) {
      $processFailure = [ordered]@{
        phase = $detLoopWait.phase
        status = $detLoopWait.status
        exitCode = $detLoopWait.exitCode
        exitCodeHex = $detLoopWait.exitCodeHex
      }
    }

    [void]$evAppReady.Reset()
    $cliErr = Invoke-CliUi ("reattach_activate[$i]") 'activate'
    if ($null -ne $cliErr) { $cliErrors += $cliErr }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $reattachWakeWait = Wait-PerfEvent $evAppReady $guiProc 15000 ("reattachWake[$i]") $sw
    $reattachWakeRuns += $reattachWakeWait.ms
    if ($reattachWakeWait.status -ne 'ready' -and $reattachWakeStatus -eq 'ready') {
      $reattachWakeStatus = $reattachWakeWait.status
    }
    if ($reattachWakeWait.status -eq 'exited' -and $null -eq $processFailure) {
      $processFailure = [ordered]@{
        phase = $reattachWakeWait.phase
        status = $reattachWakeWait.status
        exitCode = $reattachWakeWait.exitCode
        exitCodeHex = $reattachWakeWait.exitCodeHex
      }
    }
  }
  $reattachWakeMs = Get-Median $reattachWakeRuns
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
    suspendedWakeRunsMs = $suspendedWakeRuns
    suspendedWakeMs = $suspendedWakeMs
    detached = $detachedMem
    reattachWakeRunsMs = $reattachWakeRuns
    reattachWakeMs = $reattachWakeMs
    reattached = $reattachedMem
    processExit = $processFailure
    phaseStatus = [ordered]@{
      cold = $coldWait.status
      warm = $warmStatus
      suspendedWake = $suspendedWakeStatus
      reattachWake = $reattachWakeStatus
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
  if ($guiProc) {
    Stop-GuiAndWait $guiProc
  }
  if ($evAppReady) { $evAppReady.Dispose() }
  if ($evSuspended) { $evSuspended.Dispose() }
  if ($evDetached) { $evDetached.Dispose() }
  $env:SYKI_DATA_DIR = $oldData
  $env:SYKI_INSTANCE_ID = $oldInst
  $env:SYKI_IDLE_DETACH_MS = $oldDetach
  $env:SYKI_PERF_TRACE_FILE = $oldTrace
  Remove-Item -Recurse -Force $tmpData -ErrorAction SilentlyContinue
}
