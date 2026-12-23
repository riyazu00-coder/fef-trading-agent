# FEF CORTEX - Phase 9A.63 Secure Local Telemetry Secret Provisioning
# Never prints, logs, or echoes secret values.
# Preserves VERCEL_OIDC_TOKEN and all unrelated entries in .env.local.

$ErrorActionPreference = 'Stop'

$EnvPath = 'E:\GitHub\fef-cortex-rc\.env.local'
if (-not (Test-Path -LiteralPath $EnvPath)) {
    throw "Required file not found: $EnvPath"
}

# 1. Prompt securely for existing Production FEF_TELEMETRY_DEVICE_SECRET
Write-Host 'Enter existing Production FEF_TELEMETRY_DEVICE_SECRET (input is hidden):' -ForegroundColor Cyan
$sec = Read-Host -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
try {
    $plainSecret = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
} finally {
    if ($bstr -ne [IntPtr]::Zero) {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
}

$plainSecret = ($plainSecret -replace '^\s+|\s+$', '')
if ($plainSecret.StartsWith('"') -and $plainSecret.EndsWith('"') -and $plainSecret.Length -ge 2) {
    $plainSecret = $plainSecret.Substring(1, $plainSecret.Length - 2).Trim()
} elseif ($plainSecret.StartsWith("'") -and $plainSecret.EndsWith("'") -and $plainSecret.Length -ge 2) {
    $plainSecret = $plainSecret.Substring(1, $plainSecret.Length - 2).Trim()
}

if ([string]::IsNullOrWhiteSpace($plainSecret) -or $plainSecret.Length -lt 32) {
    $plainSecret = $null
    throw 'SECRET_INVALID: FEF_TELEMETRY_DEVICE_SECRET must be at least 32 characters.'
}

# 2. Read existing .env.local and preserve all unrelated entries (e.g. VERCEL_OIDC_TOKEN)
$managedKeys = @(
    'FEF_TELEMETRY_STORAGE_MODE',
    'FEF_CLOUD_TELEMETRY_URL',
    'FEF_TELEMETRY_DEVICE_ID',
    'FEF_REMOTE_DEVICE_ID',
    'FEF_TELEMETRY_DEVICE_SECRET'
)

$keptLines = New-Object System.Collections.Generic.List[string]
foreach ($line in (Get-Content -LiteralPath $EnvPath)) {
    $trimmed = $line.Trim()
    if ($trimmed -and -not $trimmed.StartsWith('#') -and $trimmed.Contains('=')) {
        $key = $trimmed.Split('=')[0].Trim()
        if ($managedKeys -contains $key) {
            continue
        }
    }
    $keptLines.Add($line)
}

$keptLines.Add('FEF_TELEMETRY_STORAGE_MODE=HYBRID')
$keptLines.Add('FEF_CLOUD_TELEMETRY_URL=https://app.feftradingsolutions.com/api/telemetry/ingress')
$keptLines.Add('FEF_TELEMETRY_DEVICE_ID=fef-connector-primary-01')
$keptLines.Add('FEF_REMOTE_DEVICE_ID=fef-connector-primary-01')
$keptLines.Add("FEF_TELEMETRY_DEVICE_SECRET=$plainSecret")

$secretLen = $plainSecret.Length
$plainSecret = $null

# 3. Write UTF-8 (no BOM) back to .env.local
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($EnvPath, ($keptLines -join "`r`n") + "`r`n", $utf8NoBom)

# 4. Restrict ACLs strictly to current user, SYSTEM, and Administrators
$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
icacls $EnvPath /inheritance:r /grant:r "${currentUser}:(F)" 'NT AUTHORITY\SYSTEM:(F)' 'BUILTIN\Administrators:(F)' | Out-Null

# 5. Summary (names and lengths ONLY - zero secret exposure)
Write-Host 'Provisioning complete. Keys present in .env.local:' -ForegroundColor Green
foreach ($line in (Get-Content -LiteralPath $EnvPath)) {
    $trimmed = $line.Trim()
    if ($trimmed -and -not $trimmed.StartsWith('#') -and $trimmed.Contains('=')) {
        $k = $trimmed.Split('=')[0].Trim()
        $vLen = ($trimmed.Substring($trimmed.IndexOf('=') + 1)).Length
        Write-Host "  $k (len=$vLen)"
    }
}
Write-Host "ACL restricted to: $currentUser, NT AUTHORITY\SYSTEM, BUILTIN\Administrators" -ForegroundColor Green
