param(
  [string]$Version = "",
  [string]$OutDir = "",
  [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $RepoRoot

$cargo = Get-Content (Join-Path $RepoRoot "Cargo.toml") -Raw
$workspacePkgMatch = [regex]::Match($cargo, '(?ms)^\[workspace\.package\]\s*(.*?)(?=^\[|\z)')
if (-not $workspacePkgMatch.Success) {
  throw "Could not find [workspace.package] section in Cargo.toml"
}
$versionMatch = [regex]::Match($workspacePkgMatch.Groups[1].Value, '(?m)^\s*version\s*=\s*"([^"]+)"')
if (-not $versionMatch.Success) {
  throw "Could not determine [workspace.package] version from Cargo.toml"
}
$cargoVersion = $versionMatch.Groups[1].Value.Trim()

if ($Version) {
  $requestedVersion = $Version.Trim()
  if ($requestedVersion -ne $cargoVersion) {
    throw "Version mismatch: requested '$requestedVersion' does not match Cargo.toml [workspace.package] version '$cargoVersion'"
  }
  $Version = $requestedVersion
} else {
  $Version = $cargoVersion
}

if (-not $OutDir) {
  $OutDir = Join-Path $env:TEMP "syki-dist"
}

if (-not $SkipBuild) {
  cargo build --locked --release -p syki-gui
  if ($LASTEXITCODE -ne 0) { throw "cargo build --locked --release -p syki-gui failed" }
  cargo build --locked --release -p syki-cli
  if ($LASTEXITCODE -ne 0) { throw "cargo build --locked --release -p syki-cli failed" }
}

$stage = Join-Path $OutDir "stage-v$Version"
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Force -Path $stage | Out-Null
$OutDir = (Resolve-Path $OutDir).Path

# 1. Core binaries & docs
Copy-Item "target\release\syki.exe", "target\release\syki-cli.exe", "README.md", "README.ja.md", "LICENSE", "llms.txt" -Destination $stage -Force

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

$zipName = "syki-v$Version-windows-x64.zip"
$zipPath = Join-Path $OutDir $zipName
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
  "llms.txt",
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

$sha256 = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
$checksumsPath = Join-Path $OutDir "SHA256SUMS.txt"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($checksumsPath, "$sha256  $zipName`n", $utf8NoBom)

Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
Write-Host "Release ZIP verified ($($entries.Count) entries, $((Get-Item $zipPath).Length) bytes, sha256=$sha256): $zipPath"
Write-Host "Checksums written: $checksumsPath"
