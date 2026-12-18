<#
.SYNOPSIS
Builds `syki-decision-aot.exe` + `syki-decision-v2-16l-Q4_K_M.weights` on Windows x64
from `syki-decision-v2-16l-Q4_K_M.gguf` using `p10node/aot-llm` (`--lib static --sidecar`).
#>
param(
    [Parameter(Mandatory = $true)]
    [string]$ModelGguf,

    [string]$AotLlmDir = "$env:TEMP\aot-llm",
    [string]$OutDir = "$PSScriptRoot\dist",
    [switch]$InstallToAppData,
    [switch]$RunE2e
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $ModelGguf)) {
    throw "GGUF model not found: $ModelGguf"
}

$expectedSha256 = "0c845aa47a43c0b50f471c1c1d6d132a755cacb73931e1a42b1c74a26647ba11"
$actualSha256 = (Get-FileHash -Path $ModelGguf -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actualSha256 -ne $expectedSha256) {
    throw "SHA-256 mismatch for $ModelGguf (expected $expectedSha256, got $actualSha256)"
}

if (-not (Test-Path $AotLlmDir)) {
    Write-Host "[1/5] Cloning p10node/aot-llm into $AotLlmDir ..."
    git clone --depth 1 https://github.com/p10node/aot-llm.git $AotLlmDir
}

Write-Host "[2/5] Building aot-llm compiler ..."
Push-Location $AotLlmDir
try {
    cargo build --release -p aot-llm
    $aotCli = Join-Path $AotLlmDir "target\release\aot-llm.exe"

    Write-Host "[3/5] Running Phase 0 inspect on syki-decision-v2 ..."
    & $aotCli inspect $ModelGguf

    $libOut = Join-Path $OutDir "libdecision"
    if (Test-Path $libOut) {
        Remove-Item -Recurse -Force $libOut
    }
    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

    Write-Host "[4/5] Compiling static library + sidecar weights (--lib static --sidecar) ..."
    & $aotCli compile --model $ModelGguf --output $libOut --lib static --sidecar --name decision
} finally {
    Pop-Location
}

Write-Host "[5/5] Linking syki-decision-aot.exe ..."
$env:AOT_DECISION_LIB_DIR = Join-Path $OutDir "libdecision"
$env:AOT_DECISION_LIB_NAME = "decision"
Push-Location $PSScriptRoot
try {
    cargo build --release
} finally {
    Pop-Location
}

$builtExe = Join-Path $PSScriptRoot "target\release\syki-decision-aot.exe"
$builtWeights = Join-Path $OutDir "libdecision\decision.weights"
Copy-Item -Force $builtExe (Join-Path $OutDir "syki-decision-aot.exe")
Copy-Item -Force $builtWeights (Join-Path $OutDir "syki-decision-v2-16l-Q4_K_M.weights")

Write-Host "Done:"
Write-Host "  Runtime: $(Join-Path $OutDir 'syki-decision-aot.exe')"
Write-Host "  Weights: $(Join-Path $OutDir 'syki-decision-v2-16l-Q4_K_M.weights')"

if ($InstallToAppData) {
    $dest = Join-Path $env:APPDATA "syki\decision"
    New-Item -ItemType Directory -Force -Path $dest | Out-Null
    Copy-Item -Force (Join-Path $OutDir "syki-decision-aot.exe") (Join-Path $dest "syki-decision-aot.exe")
    Copy-Item -Force (Join-Path $OutDir "syki-decision-v2-16l-Q4_K_M.weights") (Join-Path $dest "syki-decision-v2-16l-Q4_K_M.weights")
    Write-Host "Installed into $dest"
}

if ($RunE2e) {
    $env:SYKI_DECISION_BACKEND = "aot"
    $repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
    Push-Location $repoRoot
    try {
        cargo test --locked -p syki-win --test decision_lite_scenarios_e2e -- --nocapture
    } finally {
        Pop-Location
    }
}
