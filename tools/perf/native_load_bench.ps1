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

function Wait-PerfEvent(
  [System.Threading.EventWaitHandle]$ev,
  [int]$timeoutMs = 15000,
  [Diagnostics.Stopwatch]$sw = $null
) {
  if ($null -eq $sw) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
  }
  if ($ev.WaitOne($timeoutMs)) {
    return [Math]::Round($sw.Elapsed.TotalMilliseconds, 1)
  }
  return $null
}

function Stop-GuiAndWait($proc) {
  if ($null -eq $proc) { return }
  Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
  try {
    [void]$proc.WaitForExit(5000)
  } catch {}
}

function Invoke-CliUi([string]$subcmd) {
  $prevErr = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    for ($attempt = 0; $attempt -lt 5; $attempt++) {
      & $cli ui $subcmd *> $null
      if ($LASTEXITCODE -eq 0) { return $true }
      Start-Sleep -Milliseconds 50
    }
    return $false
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
try {
  # 1. Cold-profile app_ready
  [void]$evAppReady.Reset()
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $guiProc = Start-Process -FilePath $gui -PassThru
  $coldReadyMs = Wait-PerfEvent $evAppReady 15000 $sw
  Stop-GuiAndWait $guiProc
  $guiProc = $null

  # 2. Warm-profile app_ready (3 runs, keep the 3rd running)
  $warmRuns = @()
  for ($i = 0; $i -lt 3; $i++) {
    [void]$evAppReady.Reset()
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $guiProc = Start-Process -FilePath $gui -PassThru
    $ms = Wait-PerfEvent $evAppReady 15000 $sw
    $warmRuns += $ms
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
  [void](Invoke-CliUi 'hide')
  [void](Wait-PerfEvent $evSuspended 10000)
  $suspendedMem = Get-TreeMem $guiProc.Id

  [void]$evAppReady.Reset()
  [void](Invoke-CliUi 'activate')
  [void](Wait-PerfEvent $evAppReady 5000)

  $suspendedWakeRuns = @()
  for ($i = 0; $i -lt 3; $i++) {
    [void]$evSuspended.Reset()
    [void](Invoke-CliUi 'hide')
    [void](Wait-PerfEvent $evSuspended 10000)

    [void]$evAppReady.Reset()
    [void](Invoke-CliUi 'activate')
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $suspendedWakeRuns += (Wait-PerfEvent $evAppReady 5000 $sw)
  }
  $suspendedWakeMs = Get-Median $suspendedWakeRuns

  # 4. Detached (wait for detached event, then poll Get-TreeMem) -> 3 warmed reattachWakeMs samples
  [void]$evDetached.Reset()
  [void](Invoke-CliUi 'hide')
  [void](Wait-PerfEvent $evDetached 15000)
  $detachedMem = Wait-DetachedMem $guiProc.Id 5000

  # Warmup reattach wake
  [void]$evAppReady.Reset()
  [void](Invoke-CliUi 'activate')
  [void](Wait-PerfEvent $evAppReady 15000)

  $reattachWakeRuns = @()
  for ($i = 0; $i -lt 3; $i++) {
    [void]$evDetached.Reset()
    [void](Invoke-CliUi 'hide')
    [void](Wait-PerfEvent $evDetached 15000)

    [void]$evAppReady.Reset()
    [void](Invoke-CliUi 'activate')
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $reattachWakeRuns += (Wait-PerfEvent $evAppReady 15000 $sw)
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
