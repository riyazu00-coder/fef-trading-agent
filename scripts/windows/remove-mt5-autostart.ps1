# FEF CORTEX — Remove Windows User-Level Startup Task Safely
$TaskName = "FEF-Cortex-MT5-Supervisor"
$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $existing) {
  Write-Host "[FEF] Scheduled Task '$TaskName' is not registered. Nothing to remove."
  exit 0
}
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
Write-Host "[FEF] Removed Scheduled Task '$TaskName'."
