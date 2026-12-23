# FEF CORTEX — Local MT5 Pipeline Status Check (Read-Only)
Write-Host "=== FEF CORTEX LOCAL MT5 STATUS ==="
$mt5 = Get-Process -Name terminal64 -ErrorAction SilentlyContinue
if ($mt5) { Write-Host "MT5_TERMINAL_CONNECTED : PID=$($mt5.Id) RESPONDING=$($mt5.Responding)" }
else { Write-Host "MT5_TERMINAL_CONNECTED : OFFLINE" }

foreach ($entry in @(@{n='BRIDGE_5556';p=5556}, @{n='LOCAL_CORTEX_3000';p=3000}, @{n='SUPERVISOR_5558';p=5558})) {
  $c = Get-NetTCPConnection -LocalPort $entry.p -State Listen -ErrorAction SilentlyContinue
  Write-Host "$($entry.n) : $(if ($c) { 'LISTENING PID=' + $c.OwningProcess } else { 'OFFLINE' })"
}

try {
  $s = Invoke-RestMethod -Uri "http://127.0.0.1:5558/health" -TimeoutSec 3
  Write-Host "SUPERVISOR_STATE : supervisor=$($s.supervisor) bridge=$($s.localBridge) connector=$($s.connectorAgent) cortex=$($s.localCortexApi) ea=$($s.eaConnected) mode=$($s.execution)"
  Write-Host "STATUS_FLAGS : $(($s.statusFlags) -join ', ')"
} catch {
  Write-Host "SUPERVISOR_STATE : UNREACHABLE"
}

$task = Get-ScheduledTask -TaskName "FEF-Cortex-MT5-Supervisor" -ErrorAction SilentlyContinue
if ($task) { Write-Host "SCHEDULED_TASK : REGISTERED (State=$($task.State))" }
else { Write-Host "SCHEDULED_TASK : NOT_REGISTERED (Opt-in via scripts\windows\setup-mt5-autostart.ps1)" }
