# FEF CORTEX — Start Local Next.js Cortex API (Loopback Only: 127.0.0.1:3000)
# Single-instance safe, PID-identity verified, readiness-checked, zero secrets logged.
param(
  [int]$ReadyTimeoutSeconds = 20
)
$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$RuntimeDir = Join-Path $RepoRoot ".bridge-runtime"
$PidFile = Join-Path $RuntimeDir "cortex-api.pid"
$LauncherLog = Join-Path $RuntimeDir "cortex-api-launcher.log"
$BuildIdFile = Join-Path $RepoRoot ".next\BUILD_ID"
$NextBin = Join-Path $RepoRoot "node_modules\next\dist\bin\next"

if (-not (Test-Path $RuntimeDir)) {
  New-Item -ItemType Directory -Path $RuntimeDir -Force | Out-Null
}

function Write-ApiLog([string]$Msg) {
  $ts = (Get-Date).ToUniversalTime().ToString("o")
  try { Add-Content -Path $LauncherLog -Value "[$ts] $Msg" -ErrorAction SilentlyContinue } catch {}
}

function Test-CortexApiReady {
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:3000/api/bridge/mt5" -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
    return ($r.StatusCode -eq 200)
  } catch {
    return $false
  }
}

# 1. Adopt healthy existing listener on port 3000 without duplicate spawn
$listener = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue
if ($listener) {
  $listenPid = $listener[0].OwningProcess
  if (Test-CortexApiReady) {
    Write-ApiLog "ADOPTED_HEALTHY PID=$listenPid"
    Write-Host "[FEF] Cortex API already ONLINE on 127.0.0.1:3000 (PID=$listenPid). Adopted."
    exit 0
  }
  Write-ApiLog "PORT_3000_BUSY_UNHEALTHY PID=$listenPid"
  Write-Host "[FEF] Port 3000 is occupied by PID=$listenPid but readiness check failed."
  exit 1
}

# 2. Validate and clean stale PID file (prevents Windows PID reuse false-positive)
if (Test-Path $PidFile) {
  $existingPid = (Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1).Trim()
  if ($existingPid -match '^\d+$') {
    $procInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$existingPid" -ErrorAction SilentlyContinue
    if ($procInfo -and $procInfo.CommandLine -match 'next(\\|/)dist(\\|/)bin(\\|/)next') {
      Write-ApiLog "ALREADY_STARTING PID=$existingPid"
      Write-Host "[FEF] Cortex API process already starting (PID=$existingPid)."
    } else {
      Write-ApiLog "STALE_PID_CLEARED PID=$existingPid"
      Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
    }
  } else {
    Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
  }
}

# 3. Fail closed if production build is missing (never silently run dev server)
if (-not (Test-Path $BuildIdFile)) {
  Write-ApiLog "MISSING_BUILD_ID"
  Write-Host "[FEF] ERROR: Production build missing (.next/BUILD_ID not found). Run 'npm run build' first."
  exit 1
}
if (-not (Test-Path $NextBin)) {
  Write-ApiLog "MISSING_NEXT_BIN"
  Write-Host "[FEF] ERROR: Next.js binary not found at $NextBin."
  exit 1
}

# 4. Launch Next.js detached from caller job object, strictly on loopback 127.0.0.1:3000
try {
  $nodeExe = (Get-Command node -ErrorAction Stop).Source
  $cmdLine = "`"$nodeExe`" `"$NextBin`" start -H 127.0.0.1 -p 3000"
  $launchedPid = $null
  $launchMethod = "CIM_DETACHED"

  # Prefer Win32_Process.Create so the API survives launcher/job-object exit (no Admin required)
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
    $fallbackProc = Start-Process -FilePath $nodeExe -ArgumentList "`"$NextBin`" start -H 127.0.0.1 -p 3000" -WorkingDirectory $RepoRoot -WindowStyle Hidden -PassThru
    $launchedPid = [int]$fallbackProc.Id
  }

  Set-Content -Path $PidFile -Value $launchedPid -Encoding ASCII
  Write-ApiLog "STARTED PID=$launchedPid METHOD=$launchMethod NODE=$nodeExe"

  # 5. Bounded readiness poll (never claim ONLINE from PID alone)
  $deadline = (Get-Date).AddSeconds($ReadyTimeoutSeconds)
  $ready = $false
  while ((Get-Date) -lt $deadline) {
    $alive = Get-Process -Id $launchedPid -ErrorAction SilentlyContinue
    if (-not $alive) {
      Write-ApiLog "EXITED_EARLY PID=$launchedPid"
      throw "Cortex API process PID=$launchedPid exited before becoming ready."
    }
    if (Test-CortexApiReady) {
      $ready = $true
      break
    }
    Start-Sleep -Milliseconds 500
  }

  if ($ready) {
    Write-ApiLog "READY PID=$launchedPid METHOD=$launchMethod URL=http://127.0.0.1:3000"
    Write-Host "[FEF] Cortex API ONLINE on http://127.0.0.1:3000 (PID=$launchedPid, method=$launchMethod)."
    exit 0
  } else {
    Write-ApiLog "READINESS_TIMEOUT PID=$launchedPid TIMEOUT_S=$ReadyTimeoutSeconds"
    Write-Host "[FEF] WARN: Cortex API started (PID=$launchedPid) but readiness check timed out after ${ReadyTimeoutSeconds}s."
    exit 2
  }
} catch {
  Write-ApiLog "START_FAILED ERR=$($_.Exception.Message)"
  Write-Host "[FEF] ERROR: Failed to start Cortex API: $($_.Exception.Message)"
  exit 1
}
