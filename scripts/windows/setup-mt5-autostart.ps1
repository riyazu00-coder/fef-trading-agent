# FEF CORTEX — Opt-In Windows User-Level Startup Task Setup (Truthful & Verified)
# Phase 9A.21:
#   - Fail-closed ($ErrorActionPreference = "Stop")
#   - Never prints success unless Get-ScheduledTask independently verifies persisted config
#   - Never deletes existing task or elevates to Administrator automatically
#   - Returns explicit status codes: REGISTERED_VERIFIED, UPDATED_VERIFIED,
#     UNCHANGED_VERIFIED, FAILED_ACCESS_DENIED, FAILED_VERIFICATION, REQUIRES_USER_ACTION
param(
  [switch]$ConfirmInstall,
  [switch]$VerifyOnly
)

$ErrorActionPreference = "Stop"

$TaskName = "FEF-Cortex-MT5-Supervisor"
$TaskPath = "\"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$StartScript = Join-Path $PSScriptRoot "start-mt5-supervisor.ps1"

$ExpectedExecute = "powershell.exe"
$ExpectedArgs = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$StartScript`""
$ExpectedWorkingDir = $RepoRoot
$ExpectedRunLevel = "Limited"
$ExpectedLogonType = "Interactive"
$ExpectedDelay = "PT45S"
$ExpectedStartWhenAvailable = $true
$ExpectedMultipleInstances = "IgnoreNew"
$ExpectedExecutionTimeLimit = "PT5M"
$ExpectedRestartCount = 3
$ExpectedRestartInterval = "PT1M"

function Get-TaskMismatchList($Task) {
  $mismatches = @()
  if (-not $Task) { return @("TASK_NOT_FOUND") }
  $act = $Task.Actions | Select-Object -First 1
  $trg = $Task.Triggers | Select-Object -First 1
  $prn = $Task.Principal
  $set = $Task.Settings

  if ([string]$act.Execute -ne $ExpectedExecute) { $mismatches += "Action.Execute='$($act.Execute)' expected='$ExpectedExecute'" }
  if ([string]$act.Arguments -ne $ExpectedArgs) { $mismatches += "Action.Arguments mismatch" }
  if ([string]$act.WorkingDirectory -ne $ExpectedWorkingDir) { $mismatches += "Action.WorkingDirectory='$($act.WorkingDirectory)' expected='$ExpectedWorkingDir'" }
  if ([string]$prn.RunLevel -ne $ExpectedRunLevel) { $mismatches += "Principal.RunLevel='$($prn.RunLevel)' expected='$ExpectedRunLevel'" }
  if ([string]$prn.LogonType -ne $ExpectedLogonType) { $mismatches += "Principal.LogonType='$($prn.LogonType)' expected='$ExpectedLogonType'" }
  if (-not $trg -or $trg.Enabled -ne $true) { $mismatches += "Trigger.Enabled='$($trg.Enabled)' expected='True'" }
  if ([string]$trg.Delay -ne $ExpectedDelay) { $mismatches += "Trigger.Delay='$($trg.Delay)' expected='$ExpectedDelay'" }
  if ($set.StartWhenAvailable -ne $ExpectedStartWhenAvailable) { $mismatches += "Settings.StartWhenAvailable='$($set.StartWhenAvailable)' expected='$ExpectedStartWhenAvailable'" }
  if ([string]$set.MultipleInstances -ne $ExpectedMultipleInstances) { $mismatches += "Settings.MultipleInstances='$($set.MultipleInstances)' expected='$ExpectedMultipleInstances'" }
  if ([string]$set.ExecutionTimeLimit -ne $ExpectedExecutionTimeLimit) { $mismatches += "Settings.ExecutionTimeLimit='$($set.ExecutionTimeLimit)' expected='$ExpectedExecutionTimeLimit'" }
  if ([int]$set.RestartCount -ne $ExpectedRestartCount) { $mismatches += "Settings.RestartCount='$($set.RestartCount)' expected='$ExpectedRestartCount'" }
  if ([string]$set.RestartInterval -ne $ExpectedRestartInterval) { $mismatches += "Settings.RestartInterval='$($set.RestartInterval)' expected='$ExpectedRestartInterval'" }
  return $mismatches
}

function Sanitize-ErrorText([string]$Msg) {
  if (-not $Msg) { return "UNKNOWN_ERROR" }
  $clean = $Msg -replace '(?i)(token|secret|password|apikey|bearer)\s*[:=]\s*\S+', '$1=[REDACTED]'
  if ($clean.Length -gt 240) { return $clean.Substring(0, 240) }
  return $clean
}

if ($VerifyOnly) {
  $existing = Get-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -ErrorAction SilentlyContinue
  if (-not $existing) {
    Write-Host "STATUS=NOT_REGISTERED"
    exit 3
  }
  $diffs = Get-TaskMismatchList -Task $existing
  if ($diffs.Count -eq 0) {
    Write-Host "STATUS=UNCHANGED_VERIFIED"
    Write-Host "[FEF] Scheduled Task '$TaskName' matches hardened Phase 9A.20 configuration."
    exit 0
  } else {
    Write-Host "STATUS=FAILED_VERIFICATION"
    Write-Host "[FEF] Existing Scheduled Task '$TaskName' does NOT match target configuration:"
    foreach ($d in $diffs) { Write-Host "  - $d" }
    exit 2
  }
}

if (-not $ConfirmInstall) {
  Write-Host "OPT-IN SETUP: This script registers/updates a user-level Windows Scheduled Task:"
  Write-Host "  TaskName : $TaskName"
  Write-Host "  Trigger  : AtLogOn (Delay=$ExpectedDelay, current user only, RunLevel=$ExpectedRunLevel)"
  Write-Host "  Settings : StartWhenAvailable, MultipleInstances=$ExpectedMultipleInstances, ExecutionTimeLimit=$ExpectedExecutionTimeLimit, RestartCount=$ExpectedRestartCount"
  Write-Host "  Action   : $ExpectedExecute $ExpectedArgs"
  Write-Host "Re-run with -ConfirmInstall to apply, or -VerifyOnly to inspect the actual persisted task."
  exit 0
}

$existedBefore = $false
$existingTask = Get-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -ErrorAction SilentlyContinue
if ($existingTask) {
  $existedBefore = $true
  $preDiffs = Get-TaskMismatchList -Task $existingTask
  if ($preDiffs.Count -eq 0) {
    Write-Host "STATUS=UNCHANGED_VERIFIED"
    Write-Host "[FEF] Scheduled Task '$TaskName' is already registered and verified with target configuration."
    exit 0
  }
}

$action = New-ScheduledTaskAction -Execute $ExpectedExecute -Argument $ExpectedArgs -WorkingDirectory $ExpectedWorkingDir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$trigger.Delay = $ExpectedDelay
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType $ExpectedLogonType -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 5) `
  -RestartCount $ExpectedRestartCount `
  -RestartInterval (New-TimeSpan -Minutes 1)

try {
  Register-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force -ErrorAction Stop | Out-Null
} catch {
  $errMsg = Sanitize-ErrorText $_.Exception.Message
  $isAccessDenied = ($errMsg -match 'Access is denied' -or $errMsg -match '0x80070005' -or $_.Exception.HResult -eq -2147024891)
  if ($isAccessDenied) {
    Write-Host "STATUS=FAILED_ACCESS_DENIED"
    Write-Host "ACTION_REQUIRED=REQUIRES_USER_ACTION"
    Write-Host "[FEF] ERROR: Register-ScheduledTask was denied by Windows (HRESULT 0x80070005)."
    if ($existedBefore) {
      Write-Host "[FEF] Existing task '$TaskName' was PRESERVED unchanged (likely owned by BUILTIN\Administrators)."
      Write-Host "[FEF] Next step: Run this exact command once in an elevated (Administrator) PowerShell window:"
      Write-Host "      .\scripts\windows\setup-mt5-autostart.ps1 -ConfirmInstall"
    }
    exit 5
  }
  Write-Host "STATUS=FAILED_REGISTRATION"
  Write-Host "[FEF] ERROR: Register-ScheduledTask failed: $errMsg"
  exit 1
}

# Independent post-registration verification directly from Windows Task Scheduler
$verifiedTask = Get-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -ErrorAction SilentlyContinue
if (-not $verifiedTask) {
  Write-Host "STATUS=FAILED_VERIFICATION"
  Write-Host "[FEF] ERROR: Task '$TaskName' not found after Register-ScheduledTask."
  exit 2
}

$postDiffs = Get-TaskMismatchList -Task $verifiedTask
if ($postDiffs.Count -gt 0) {
  Write-Host "STATUS=FAILED_VERIFICATION"
  Write-Host "[FEF] ERROR: Persisted task '$TaskName' does not match requested configuration:"
  foreach ($d in $postDiffs) { Write-Host "  - $d" }
  exit 2
}

if ($existedBefore) {
  Write-Host "STATUS=UPDATED_VERIFIED"
  Write-Host "[FEF] Updated and independently verified Scheduled Task '$TaskName' (RunLevel=$ExpectedRunLevel, Delay=$ExpectedDelay, IgnoreNew)."
} else {
  Write-Host "STATUS=REGISTERED_VERIFIED"
  Write-Host "[FEF] Registered and independently verified Scheduled Task '$TaskName' (RunLevel=$ExpectedRunLevel, Delay=$ExpectedDelay, IgnoreNew)."
}
exit 0
