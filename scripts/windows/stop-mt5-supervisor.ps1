# FEF CORTEX — Stop Local MT5 Supervisor Gracefully
$ErrorActionPreference = "Continue"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$PidFile = Join-Path $RepoRoot ".bridge-runtime\supervisor.pid"

if (-not (Test-Path $PidFile)) {
  Write-Host "[FEF] No supervisor.pid file found. Checking port 5558..."
  $c = Get-NetTCPConnection -LocalPort 5558 -State Listen -ErrorAction SilentlyContinue
  if (-not $c) {
    Write-Host "[FEF] Supervisor is not running."
    exit 0
  }
  Stop-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
  Write-Host "[FEF] Stopped supervisor listener PID=$($c.OwningProcess)."
  exit 0
}

$supPid = (Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1).Trim()
if ($supPid -match '^\d+$') {
  $proc = Get-Process -Id ([int]$supPid) -ErrorAction SilentlyContinue
  if ($proc) {
    Stop-Process -Id ([int]$supPid) -ErrorAction SilentlyContinue
    Write-Host "[FEF] Stopped supervisor PID=$supPid."
  } else {
    Write-Host "[FEF] Supervisor PID=$supPid already exited."
  }
}
Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
