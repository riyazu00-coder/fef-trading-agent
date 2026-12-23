# FEF CORTEX - PHASE 9A.29 IDEMPOTENT MT5 TERMINAL LAUNCHER
# Launches the intended Community MT5 terminal (standard mode, NO /portable guess,
# ZERO credentials on command line) strictly within the interactive user session.
# NEVER reports broker login, EA heartbeat, or quotes as READY from process presence alone.
param(
  [string]$TerminalId = "",
  [switch]$DryRun,
  [int]$VerifySeconds = 5
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$RuntimeDir = Join-Path $RepoRoot ".bridge-runtime"
$LauncherLog = Join-Path $RuntimeDir "mt5-terminal-launcher.log"

if (-not (Test-Path $RuntimeDir)) {
  New-Item -ItemType Directory -Path $RuntimeDir -Force | Out-Null
}

function Write-Mt5Log([string]$Msg) {
  $ts = (Get-Date).ToUniversalTime().ToString("o")
  try { Add-Content -Path $LauncherLog -Value "[$ts] $Msg" -ErrorAction SilentlyContinue } catch {}
}

function Read-OriginExePath([string]$DataDir) {
  $origFile = Join-Path $DataDir "origin.txt"
  if (-not (Test-Path $origFile)) { return $null }
  try {
    $buf = [System.IO.File]::ReadAllBytes($origFile)
    $text = if ($buf.Length -ge 2 -and $buf[0] -eq 0xFF -and $buf[1] -eq 0xFE) {
      [System.Text.Encoding]::Unicode.GetString($buf, 2, $buf.Length - 2)
    } else {
      [System.Text.Encoding]::UTF8.GetString($buf)
    }
    $clean = $text.Replace("`0", "").Trim()
    if (-not $clean) { return $null }
    return (Join-Path $clean "terminal64.exe")
  } catch {
    return $null
  }
}

# 1. Resolve target terminal executable dynamically (zero hardcoded usernames)
$targetExe = $null
$selectedId = $null
$termRoot = Join-Path $env:APPDATA "MetaQuotes\Terminal"
$candidates = @()

if (Test-Path $termRoot) {
  Get-ChildItem $termRoot -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^[0-9a-f]{32}$' -and $_.Name.ToLower() -notin @('common','community','help') } |
    ForEach-Object {
      $exe = Read-OriginExePath $_.FullName
      if ($exe -and (Test-Path $exe)) {
        $candidates += [PSCustomObject]@{ Id = $_.Name.ToUpper(); Exe = $exe; DataDir = $_.FullName }
      }
    }
}

$pin = $TerminalId.Trim().ToUpper()
if (-not $pin -and $env:FEF_MT5_TERMINAL_ID) { $pin = $env:FEF_MT5_TERMINAL_ID.Trim().ToUpper() }

if ($pin) {
  $match = $candidates | Where-Object { $_.Id -eq $pin } | Select-Object -First 1
  if ($match) {
    $selectedId = $match.Id
    $targetExe = $match.Exe
  } else {
    Write-Mt5Log "TERMINAL_NOT_FOUND ID=$pin"
    Write-Host "[FEF] ERROR: Pinned MT5 terminal ID '$pin' not found."
    exit 3
  }
} elseif ($candidates.Count -eq 1) {
  $selectedId = $candidates[0].Id
  $targetExe = $candidates[0].Exe
} elseif ($candidates.Count -gt 1) {
  Write-Mt5Log "MULTIPLE_TERMINALS_DETECTED COUNT=$($candidates.Count)"
  Write-Host "[FEF] ACTION_REQUIRED: Multiple MT5 terminals detected ($($candidates.Count)). Specify -TerminalId or FEF_MT5_TERMINAL_ID."
  exit 4
} else {
  $stdExe = "C:\Program Files\MetaTrader 5\terminal64.exe"
  if (Test-Path $stdExe) {
    $targetExe = $stdExe
    $selectedId = "STANDARD"
  }
}

if (-not $targetExe -or -not (Test-Path $targetExe)) {
  Write-Mt5Log "MT5_NOT_INSTALLED"
  Write-Host "[FEF] ERROR: MetaTrader 5 terminal64.exe not found."
  exit 1
}

# 2. Duplicate-launch prevention (check running terminal64.exe instances)
$running = Get-CimInstance Win32_Process -Filter "Name='terminal64.exe'" -ErrorAction SilentlyContinue
if ($running) {
  $sameExe = $running | Where-Object { $_.ExecutablePath -and ($_.ExecutablePath.ToLower() -eq $targetExe.ToLower()) } | Select-Object -First 1
  if ($sameExe) {
    Write-Mt5Log "ALREADY_RUNNING PID=$($sameExe.ProcessId) ID=$selectedId"
    Write-Host "[FEF] MT5 Terminal already running (PID=$($sameExe.ProcessId), ID=$selectedId). Skipping duplicate launch."
    exit 0
  }
  $otherPid = ($running | Select-Object -First 1).ProcessId
  Write-Mt5Log "OTHER_TERMINAL_RUNNING PID=$otherPid"
  Write-Host "[FEF] Another MT5 Terminal instance is already running (PID=$otherPid). Skipping duplicate launch."
  exit 0
}

if ($DryRun) {
  Write-Mt5Log "DRY_RUN_READY ID=$selectedId EXE=$targetExe"
  Write-Host "[FEF] DRY_RUN: Would launch MT5 Terminal ($selectedId): $targetExe"
  exit 0
}

# 3. Launch detached in standard mode (NO /portable guess, NO credentials)
try {
  $workDir = Split-Path $targetExe -Parent
  $cmdLine = "`"$targetExe`""
  $launchedPid = $null
  $method = "CIM_DETACHED"

  try {
    $startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]1 } -ClientOnly
    $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
      CommandLine = $cmdLine
      CurrentDirectory = $workDir
      ProcessStartupInformation = $startup
    }
    if ($res.ReturnValue -eq 0 -and $res.ProcessId) {
      $launchedPid = [int]$res.ProcessId
    } else {
      throw "CIM_CREATE_FAILED ReturnValue=$($res.ReturnValue)"
    }
  } catch {
    $method = "START_PROCESS_FALLBACK"
    $p = Start-Process -FilePath $targetExe -WorkingDirectory $workDir -PassThru
    $launchedPid = [int]$p.Id
  }

  Start-Sleep -Seconds $VerifySeconds
  $alive = Get-Process -Id $launchedPid -ErrorAction SilentlyContinue
  if (-not $alive) {
    Write-Mt5Log "EXITED_EARLY PID=$launchedPid ID=$selectedId"
    Write-Host "[FEF] ERROR: MT5 Terminal PID=$launchedPid exited early."
    exit 2
  }

  Write-Mt5Log "STARTED_PROCESS_RUNNING PID=$launchedPid ID=$selectedId METHOD=$method"
  Write-Host "[FEF] MT5 Terminal process started (PID=$launchedPid, ID=$selectedId, method=$method). Awaiting broker login & EA heartbeat."
  exit 0
} catch {
  Write-Mt5Log "START_FAILED ERR=$($_.Exception.Message)"
  Write-Host "[FEF] ERROR: Failed to launch MT5 Terminal: $($_.Exception.Message)"
  exit 1
}
