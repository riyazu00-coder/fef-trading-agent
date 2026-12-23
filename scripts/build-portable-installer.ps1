# FEF CORTEX — PHASE 9A.24 PORTABLE WINDOWS INSTALLER PACKAGER
# Builds a verified, secret-free portable ZIP bootstrap package under dist/installer/.
# Strictly excludes .env*, device-identity*, tokens, secrets, databases, and keys.
$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$Version = "1.0.0"
$OutDir = Join-Path $RepoRoot "dist\installer"
$StageDir = Join-Path $OutDir "_stage_fef_cortex"
$ZipName = "FEF-Cortex-Windows-Setup-v$Version.zip"
$ZipPath = Join-Path $OutDir $ZipName
$ShaPath = "$ZipPath.sha256"
$ManifestPath = Join-Path $OutDir "manifest.json"

$IncludeFiles = @(
  "scripts\windows\install-fef-cortex.ps1",
  "scripts\windows\setup-mt5-autostart.ps1",
  "scripts\windows\remove-mt5-autostart.ps1",
  "scripts\windows\start-cortex-api.ps1",
  "scripts\windows\start-mt5-supervisor.ps1",
  "scripts\windows\start-mt5-terminal.ps1",
  "scripts\windows\stop-mt5-supervisor.ps1",
  "scripts\windows\status-mt5-supervisor.ps1",
  "scripts\fef-bridge-supervisor.js",
  "scripts\mt5-http-bridge-service.js",
  "scripts\fef-local-connector-agent.js",
  "scripts\fef-device-identity.js",
  "scripts\fef-local-telemetry-repository.js",
  "src\lib\bridge\mt5-files-discovery.js"
)

# Forbidden patterns (fail closed if ever matched)
$ForbiddenPattern = '(?i)(\.env($|\.)|device-identity\.json|fef_bridge_token\.txt|\.db$|\.sqlite|\.pem$|\.key$)'

if (Test-Path $StageDir) { Remove-Item -Path $StageDir -Recurse -Force }
if (-not (Test-Path $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }
New-Item -ItemType Directory -Path $StageDir -Force | Out-Null

$fileManifest = @()
foreach ($rel in $IncludeFiles) {
  if ($rel -match $ForbiddenPattern) {
    throw "SECURITY_ABORT: Forbidden file matched pattern: $rel"
  }
  $src = Join-Path $RepoRoot $rel
  if (-not (Test-Path $src)) {
    throw "MISSING_REQUIRED_FILE: $rel"
  }
  $dst = Join-Path $StageDir $rel
  $dstDir = Split-Path $dst -Parent
  if (-not (Test-Path $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
  Copy-Item -Path $src -Destination $dst -Force

  $hash = (Get-FileHash -Path $dst -Algorithm SHA256).Hash.ToLower()
  $size = (Get-Item $dst).Length
  $fileManifest += [ordered]@{
    path = $rel.Replace('\', '/')
    sizeBytes = $size
    sha256 = $hash
  }
}

$readme = @"
FEF CORTEX — Portable Windows Setup Package v$Version (READ_ONLY)
================================================================

1. Extract this archive into your FEF Cortex project folder (preserving existing files).
2. Install and open MetaTrader 5 Community Edition.
3. Log in to your broker account directly inside MT5 (never share passwords with Cortex).
4. Copy FEF_HTTP_Bridge.ex5 into your MT5 MQL5\Experts folder and refresh Navigator (Ctrl+N).
5. In MT5: Tools -> Options -> Expert Advisors -> Allow WebRequest for: http://127.0.0.1:5556
6. Attach FEF_HTTP_Bridge to a chart (e.g., XAUUSD M15) with Algo Trading enabled.
7. Run first-time setup (PowerShell):
   .\scripts\windows\install-fef-cortex.ps1 -Mode FIRST_INSTALL
8. Optional startup task (run once):
   .\scripts\windows\setup-mt5-autostart.ps1 -ConfirmInstall
   (Or non-admin alternative: .\scripts\windows\install-fef-cortex.ps1 -UseStartupFolderFallback)
9. Start local services:
   .\scripts\windows\start-mt5-supervisor.ps1
10. Verify status:
   .\scripts\windows\status-mt5-supervisor.ps1
   Open http://127.0.0.1:3000/member/setup

SAFETY: This package contains ZERO secrets, passwords, tokens, or trading execution capability.
Operating Mode: READ_ONLY (GLOBAL_READ_ONLY_LOCK).
"@
$readmePath = Join-Path $StageDir "README-INSTALL.txt"
Set-Content -Path $readmePath -Value $readme -Encoding UTF8

if (Test-Path $ZipPath) { Remove-Item -Path $ZipPath -Force }
Compress-Archive -Path (Join-Path $StageDir "*") -DestinationPath $ZipPath -CompressionLevel Optimal -Force

$zipHash = (Get-FileHash -Path $ZipPath -Algorithm SHA256).Hash.ToLower()
$zipSize = (Get-Item $ZipPath).Length
Set-Content -Path $ShaPath -Value "$zipHash  $ZipName" -Encoding ASCII

$manifest = [ordered]@{
  packageName = "FEF-Cortex-Windows-Setup"
  version = $Version
  format = "PORTABLE_ZIP_BOOTSTRAP"
  artifact = $ZipName
  sizeBytes = $zipSize
  sha256 = $zipHash
  operatingMode = "READ_ONLY"
  zeroSecretsBundled = $true
  fileCount = $fileManifest.Count
  files = $fileManifest
  builtAtIso = (Get-Date).ToUniversalTime().ToString("o")
}
[System.IO.File]::WriteAllText($ManifestPath, ($manifest | ConvertTo-Json -Depth 4), [System.Text.UTF8Encoding]::new($false))

# Clean staging folder
Remove-Item -Path $StageDir -Recurse -Force

Write-Host "[PACKAGER] Built: $ZipPath ($zipSize bytes)"
Write-Host "[PACKAGER] SHA256: $zipHash"
Write-Host "[PACKAGER] Manifest: $ManifestPath ($($fileManifest.Count) files)"
