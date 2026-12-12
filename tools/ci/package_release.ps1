param(
  [string]$Version = "",
  [string]$OutDir = "",
  [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $RepoRoot

if (-not $Version) {
  $cargo = Get-Content (Join-Path $RepoRoot "Cargo.toml") -Raw
  if ($cargo -match 'version\s*=\s*"([^"]+)"') {
    $Version = $Matches[1]
  } else {
    throw "Could not determine version from Cargo.toml"
  }
}

if (-not $OutDir) {
  $OutDir = Join-Path $env:TEMP "syki-dist"
}

if (-not $SkipBuild) {
  cargo build --locked --release --workspace
  if ($LASTEXITCODE -ne 0) { throw "cargo build --locked --release failed" }
}

$stage = Join-Path $OutDir "stage-v$Version"
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Force -Path $stage | Out-Null

# 1. Core binaries & docs
Copy-Item "target\release\syki.exe", "target\release\syki-cli.exe", "README.md", "README.ja.md", "LICENSE" -Destination $stage -Force

# 2. skills/syki/ (from frontend/resources/syki/)
$skillsDst = Join-Path $stage "skills\syki"
New-Item -ItemType Directory -Force -Path $skillsDst | Out-Null
Copy-Item "frontend\resources\syki\*" -Destination $skillsDst -Recurse -Force

# 3. examples/plugins/
$pluginsDst = Join-Path $stage "examples\plugins"
New-Item -ItemType Directory -Force -Path $pluginsDst | Out-Null
Copy-Item "examples\plugins\*" -Destination $pluginsDst -Recurse -Force

# 4. config/perf_params.json
$cfgDst = Join-Path $stage "config"
New-Item -ItemType Directory -Force -Path $cfgDst | Out-Null
Copy-Item "config\perf_params.json" -Destination $cfgDst -Force

$zipPath = Join-Path $OutDir "syki-v$Version-windows-x64.zip"
if (Test-Path $zipPath) { Remove-Item -Force $zipPath }
Compress-Archive -Path "$stage\*" -DestinationPath $zipPath -Force

# Release Checklist Verification
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
try {
  $entries = @($zip.Entries | ForEach-Object { $_.FullName -replace '\\', '/' })
} finally {
  $zip.Dispose()
}

$requiredExact = @(
  "syki.exe",
  "syki-cli.exe",
  "README.md",
  "README.ja.md",
  "LICENSE",
  "skills/syki/SKILL.md",
  "skills/syki/syki-api.d.ts",
  "config/perf_params.json"
)
$requiredPrefixes = @(
  "skills/syki/references/",
  "examples/plugins/"
)

$missing = @()
foreach ($req in $requiredExact) {
  if ($entries -notcontains $req) { $missing += $req }
}
foreach ($pfx in $requiredPrefixes) {
  if (-not ($entries | Where-Object { $_.StartsWith($pfx) -and -not $_.EndsWith('/') })) {
    $missing += "$pfx*"
  }
}

if ($missing.Count -gt 0) {
  throw "Release ZIP checklist FAILED! Missing entries: $($missing -join ', ')"
}

Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
Write-Host "Release ZIP verified ($($entries.Count) entries, $((Get-Item $zipPath).Length) bytes): $zipPath"
