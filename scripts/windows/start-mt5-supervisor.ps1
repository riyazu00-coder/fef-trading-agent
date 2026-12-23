# FEF CORTEX — Authoritative Local Full-Stack Orchestrator (Read-Only, Loopback Only)
# Order: (1) Cortex API 127.0.0.1:3000 -> (2) MT5 Supervisor 127.0.0.1:5558 (adopts/starts Bridge 5556 + Connector)
param(
  [switch]$SkipCortexApi,
  [switch]$SkipMt5Terminal,
  [int]$ReadyTimeoutSeconds = 15
)
$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$RuntimeDir = Join-Path $RepoRoot ".bridge-runtime"
$PidFile = Join-Path $RuntimeDir "supervisor.pid"
$LauncherLog = Join-Path $RuntimeDir "supervisor-launcher.log"
$CortexStartScript = Join-Path $PSScriptRoot "start-cortex-api.ps1"
$Mt5StartScript = Join-Path $PSScriptRoot "start-mt5-terminal.ps1"

if (-not (Test-Path $RuntimeDir)) {
  New-Item -ItemType Directory -Path $RuntimeDir -Force | Out-Null
}

function Write-LauncherLog([string]$Msg) {
  $ts = (Get-Date).ToUniversalTime().ToString("o")
  try { Add-Content -Path $LauncherLog -Value "[$ts] $Msg" -ErrorAction SilentlyContinue } catch {}
}

function Test-SupervisorReady {
  try {
    $r = Invoke-RestMethod -Uri "http://127.0.0.1:5558/health" -TimeoutSec 2 -ErrorAction Stop
    return ($r.supervisor -eq "ONLINE")
  } catch {
    return $false
  }
}

# Step 1: Ensure Local Cortex API (127.0.0.1:3000) unless explicitly skipped
if (-not $SkipCortexApi -and (Test-Path $CortexStartScript)) {
  try {
    Write-LauncherLog "STEP1_ENSURE_CORTEX_API"
    & $CortexStartScript -ReadyTimeoutSeconds 20
    $apiExit = $LASTEXITCODE
    Write-LauncherLog "STEP1_CORTEX_EXIT=$apiExit"
  } catch {
    Write-LauncherLog "STEP1_CORTEX_WARN=$($_.Exception.Message)"
  }
}

# Step 2: Verify existing Supervisor PID belongs to fef-bridge-supervisor.js (prevents PID reuse false-positive)
if (Test-Path $PidFile) {
  $existingPid = (Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1).Trim()
  if ($existingPid -match '^\d+$') {
    $procInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$existingPid" -ErrorAction SilentlyContinue
    if ($procInfo -and $procInfo.CommandLine -match 'fef-bridge-supervisor\.js') {
      Write-LauncherLog "ALREADY_RUNNING PID=$existingPid"
      Write-Host "[FEF] Supervisor already running (PID=$existingPid). Skipping duplicate start."
      if (-not $SkipMt5Terminal -and (Test-Path $Mt5StartScript)) {
        try {
          Write-LauncherLog "STEP3_ENSURE_MT5_TERMINAL"
          & $Mt5StartScript
          Write-LauncherLog "STEP3_MT5_EXIT=$LASTEXITCODE"
        } catch {
          Write-LauncherLog "STEP3_MT5_WARN=$($_.Exception.Message)"
        }
      }
      exit 0
    } else {
      Write-LauncherLog "STALE_PID_CLEARED PID=$existingPid"
      Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
    }
  }
}

# Step 3: Launch Supervisor detached from caller job object (Win32_Process.Create) and verify bounded HTTP readiness
try {
  $nodeExe = (Get-Command node -ErrorAction Stop).Source
  $supScript = Join-Path $RepoRoot "scripts\fef-bridge-supervisor.js"
  $cmdLine = "`"$nodeExe`" `"$supScript`""
  $launchedPid = $null
  $launchMethod = "CIM_DETACHED"

  try {
    $startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly
    $cimRes = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
      CommandLine = $cmdLine
      CurrentDirectory = $RepoRoot
      ProcessStartupInformation = $startup
    }
    if ($cimRes.ReturnValue -eq 0 -and $cimRes.ProcessId) {
      $launchedPid = [int]$cimRes.ProcessId
    } else {
      throw "CIM_CREATE_FAILED ReturnValue=$($cimRes.ReturnValue)"
    }
  } catch {
    $launchMethod = "START_PROCESS_FALLBACK"
    $fallbackProc = Start-Process -FilePath $nodeExe -ArgumentList "`"$supScript`"" -WorkingDirectory $RepoRoot -WindowStyle Hidden -PassThru
    $launchedPid = [int]$fallbackProc.Id
  }

  Write-LauncherLog "STARTED PID=$launchedPid METHOD=$launchMethod NODE=$nodeExe"

  $deadline = (Get-Date).AddSeconds($ReadyTimeoutSeconds)
  $ready = $false
  while ((Get-Date) -lt $deadline) {
    $alive = Get-Process -Id $launchedPid -ErrorAction SilentlyContinue
    if (-not $alive) {
      Write-LauncherLog "EXITED_EARLY PID=$launchedPid"
      throw "Supervisor exited early (PID=$launchedPid)"
    }
    if (Test-SupervisorReady) {
      $ready = $true
      break
    }
    Start-Sleep -Milliseconds 500
  }

  if ($ready) {
    Write-LauncherLog "READY PID=$launchedPid METHOD=$launchMethod URL=http://127.0.0.1:5558/health"
    Write-Host "[FEF] Started MT5 Connectivity Supervisor (PID=$launchedPid, method=$launchMethod). Status: http://127.0.0.1:5558/health"
    if (-not $SkipMt5Terminal -and (Test-Path $Mt5StartScript)) {
      try {
        Write-LauncherLog "STEP3_ENSURE_MT5_TERMINAL"
        & $Mt5StartScript
        Write-LauncherLog "STEP3_MT5_EXIT=$LASTEXITCODE"
      } catch {
        Write-LauncherLog "STEP3_MT5_WARN=$($_.Exception.Message)"
      }
    }
    exit 0
  } else {
    Write-LauncherLog "READINESS_TIMEOUT PID=$launchedPid TIMEOUT_S=$ReadyTimeoutSeconds"
    Write-Host "[FEF] WARN: Supervisor started (PID=$launchedPid) but /health check timed out after ${ReadyTimeoutSeconds}s."
    exit 2
  }
} catch {
  Write-LauncherLog "START_FAILED ERR=$($_.Exception.Message)"
  throw
}
