$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$manifest = Join-Path $root 'crates\ekaki-core\Cargo.toml'
$binDir = Join-Path $root 'dist-electron\bin'
$targetExe = Join-Path $root 'crates\ekaki-core\target\release\ekaki-core.exe'
$destExe = Join-Path $binDir 'ekaki-core.exe'

Write-Host '[ekaki-core] Building release binary...'
cargo build --release --manifest-path $manifest
if ($LASTEXITCODE -ne 0) {
  $buildExit = $LASTEXITCODE
  cargo clean --manifest-path $manifest | Out-Null
  exit $buildExit
}

New-Item -ItemType Directory -Force -Path $binDir | Out-Null
Copy-Item -Force $targetExe $destExe
Write-Host "[ekaki-core] Copied to $destExe"

cargo clean --manifest-path $manifest
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host '[ekaki-core] Cleaned Rust target build cache.'
