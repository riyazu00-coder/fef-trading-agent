# FEF CORTEX — PHASE 9A.23 PORTABLE FIRST-TIME WINDOWS BOOTSTRAP
# Safe, idempotent, resumable setup for new Windows PCs.
# - ZERO hardcoded username (never assumes C:\Users\HP)
# - ZERO hardcoded single MT5 install path
# - ZERO secrets, tokens, or broker credentials printed or stored
# - ZERO automatic privilege escalation or task deletion
# - Preserves newer or user-modified FEF_HTTP_Bridge.ex5 binaries
param(
  [ValidateSet("FIRST_INSTALL", "REPAIR", "UPGRADE", "VERIFY_ONLY")]
  [string]$Mode = "FIRST_INSTALL",
  [switch]$StartNow,
  [switch]$UseStartupFolderFallback,
  [string]$TerminalId = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$SetupScript = Join-Path $PSScriptRoot "setup-mt5-autostart.ps1"
$StartScript = Join-Path $PSScriptRoot "start-mt5-supervisor.ps1"
$BridgeScript = Join-Path $RepoRoot "scripts\mt5-http-bridge-service.js"
$ConnectorScript = Join-Path $RepoRoot "scripts\fef-local-connector-agent.js"
$SupervisorScript = Join-Path $RepoRoot "scripts\fef-bridge-supervisor.js"
$BuildIdFile = Join-Path $RepoRoot ".next\BUILD_ID"
$ProfileDir = Join-Path $env:USERPROFILE ".fef"
$ProfileFile = Join-Path $ProfileDir "setup-profile.json"

$Issues = @()

Write-Host "================================================================"
Write-Host "FEF CORTEX - FIRST-TIME WINDOWS SETUP ASSISTANT (READ_ONLY)"
Write-Host "================================================================"
Write-Host "Workspace : $RepoRoot"
Write-Host "Profile   : $env:USERPROFILE"
Write-Host "Mode      : $Mode"
Write-Host ""

# 1. System Compatibility
Write-Host "[1/6] Checking System Compatibility..."
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Host "  [BLOCKED] Node.js not found on PATH."
  $Issues += "NODE_MISSING"
} else {
  $nodeVer = (& node -v).Trim()
  Write-Host "  [READY] Node.js $nodeVer ($env:PROCESSOR_ARCHITECTURE)"
}

if (Test-Path $BuildIdFile) {
  Write-Host "  [READY] Production build present (.next\BUILD_ID)"
} else {
  Write-Host "  [ACTION_REQUIRED] Production build missing. Run: npm run build"
  $Issues += "BUILD_MISSING"
}

if ((Test-Path $BridgeScript) -and (Test-Path $ConnectorScript) -and (Test-Path $SupervisorScript)) {
  Write-Host "  [READY] Bridge, Connector, and Supervisor scripts present."
} else {
  Write-Host "  [BLOCKED] Required runtime scripts missing."
  $Issues += "SCRIPTS_MISSING"
}

# 2. Community MT5 Discovery (hashed data folders under %APPDATA%\MetaQuotes\Terminal)
Write-Host "[2/6] Discovering Community MT5 Installations..."
$termRoot = Join-Path $env:APPDATA "MetaQuotes\Terminal"
$discovered = @()
if (Test-Path $termRoot) {
  Get-ChildItem $termRoot -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^[0-9a-f]{32}$' -and $_.Name.ToLower() -notin @('common','community','help') } |
    ForEach-Object {
      $eaPath = Join-Path $_.FullName "MQL5\Experts\FEF_HTTP_Bridge.ex5"
      $discovered += [PSCustomObject]@{
        Id = $_.Name.ToUpper()
        DataDir = $_.FullName
        EaPath = $eaPath
        EaInstalled = (Test-Path $eaPath)
      }
    }
}

$selected = $null
if ($discovered.Count -eq 0) {
  Write-Host "  [ACTION_REQUIRED] No MT5 terminal data folder found. Install and open MetaTrader 5 Community Edition."
  $Issues += "MT5_NOT_INSTALLED"
} elseif ($TerminalId -and ($discovered | Where-Object { $_.Id -eq $TerminalId.ToUpper() })) {
  $selected = $discovered | Where-Object { $_.Id -eq $TerminalId.ToUpper() } | Select-Object -First 1
  Write-Host "  [READY] Selected MT5 terminal: $($selected.Id)"
} elseif ($discovered.Count -eq 1) {
  $selected = $discovered[0]
  Write-Host "  [READY] Detected MT5 terminal: $($selected.Id)"
} else {
  Write-Host "  [ACTION_REQUIRED] Multiple MT5 terminals detected ($($discovered.Count)). Re-run with -TerminalId <ID>."
  $discovered | ForEach-Object { Write-Host "    - $($_.Id) (EA Installed: $($_.EaInstalled))" }
  $Issues += "MULTIPLE_TERMINALS_DETECTED"
}

# 3. Bridge EA Verification (never overwrites user-modified/existing EA)
Write-Host "[3/6] Checking FEF Bridge EA Status..."
$eaStatus = "UNKNOWN"
if ($selected) {
  if ($selected.EaInstalled) {
    $eaStatus = "INSTALLED_PRESERVED"
    Write-Host "  [READY] FEF_HTTP_Bridge.ex5 present (preserved without overwrite)."
  } else {
    $eaStatus = "NOT_INSTALLED"
    Write-Host "  [ACTION_REQUIRED] Copy FEF_HTTP_Bridge.ex5 into: $(Split-Path $selected.EaPath -Parent)"
    Write-Host "  Then refresh MT5 Navigator (Ctrl+N) and attach to a chart with WebRequest enabled for http://127.0.0.1:5556"
    $Issues += "BRIDGE_NOT_INSTALLED"
  }
} else {
  Write-Host "  [PENDING] Terminal selection required first."
}

# 4. Connector Check
Write-Host "[4/6] Checking Local Connector Configuration..."
if (Test-Path $ConnectorScript) {
  Write-Host "  [READY] Local Connector script verified (credentials never printed)."
} else {
  $Issues += "CONNECTOR_MISSING"
}

# 5. Windows Startup Verification (never auto-elevates or deletes tasks)
Write-Host "[5/6] Verifying Windows Startup Automation..."
$startupState = "NOT_CONFIGURED"
& $SetupScript -VerifyOnly | Out-Null
$verExit = $LASTEXITCODE
if ($verExit -eq 0) {
  $startupState = "VERIFIED"
  Write-Host "  [READY] Scheduled Task verified with hardened Phase 9A.20 settings."
} elseif ($verExit -eq 2) {
  $startupState = "ACTION_REQUIRED"
  Write-Host "  [ACTION_REQUIRED] Existing Scheduled Task does not match hardened config (see -VerifyOnly)."
  $Issues += "STARTUP_CONFIGURATION_REQUIRED"
} else {
  $startupState = "NOT_CONFIGURED"
  Write-Host "  [ACTION_REQUIRED] Scheduled Task not registered. Run setup-mt5-autostart.ps1 -ConfirmInstall."
  $Issues += "STARTUP_NOT_CONFIGURED"
}

# Optional safe user-level Startup folder fallback (no Admin required, opt-in only, skipped in VERIFY_ONLY)
if ($UseStartupFolderFallback -and $Mode -ne "VERIFY_ONLY") {
  $startupDir = [Environment]::GetFolderPath("Startup")
  $cmdFile = Join-Path $startupDir "FEF-Cortex-MT5-Startup.cmd"
  if (-not (Test-Path $cmdFile)) {
    $cmdBody = "@echo off`r`npowershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$StartScript`"`r`n"
    Set-Content -Path $cmdFile -Value $cmdBody -Encoding ASCII
    Write-Host "  [INFO] Created opt-in user-level Startup launcher: $cmdFile"
  } else {
    Write-Host "  [INFO] User-level Startup launcher already exists: $cmdFile"
  }
}

# 6. Persist portable non-secret setup profile (skipped in VERIFY_ONLY)
Write-Host "[6/6] Checking Portable Setup Profile (zero secrets)..."
if ($Mode -ne "VERIFY_ONLY") {
  if (-not (Test-Path $ProfileDir)) {
    New-Item -ItemType Directory -Path $ProfileDir -Force | Out-Null
  }
  $profileObj = [ordered]@{
    schemaVersion = 1
    mode = $Mode
    selectedTerminalId = if ($selected) { $selected.Id } else { $null }
    terminalDataDirectory = if ($selected) { $selected.DataDir } else { $null }
    eaStatus = $eaStatus
    connectorConfigured = (Test-Path $ConnectorScript)
    startupAutomationState = $startupState
    operatingMode = "READ_ONLY"
    updatedAtIso = (Get-Date).ToUniversalTime().ToString("o")
  }
  $profileObj | ConvertTo-Json -Depth 3 | Set-Content -Path $ProfileFile -Encoding UTF8
  Write-Host "  [READY] Saved profile to $ProfileFile"
} else {
  Write-Host "  [INFO] VERIFY_ONLY mode: setup profile not modified (exists=$(Test-Path $ProfileFile))."
}

if ($StartNow -and (Test-Path $StartScript)) {
  Write-Host ""
  Write-Host "Invoking local full-stack orchestrator..."
  & $StartScript
}

Write-Host ""
if ($Issues.Count -eq 0) {
  Write-Host "FEF CORTEX SETUP COMPLETE"
  exit 0
} else {
  Write-Host "SETUP PARTIAL - ACTION REQUIRED ($($Issues -join ', '))"
  exit 2
}
