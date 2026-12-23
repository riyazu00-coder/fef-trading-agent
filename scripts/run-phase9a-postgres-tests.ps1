<#
  FEF CORTEX — PHASE 9A LOCAL POSTGRESQL 16 RUNNER
  Runs strictly against 127.0.0.1:5432 isolated DB 'fef_cortex_phase9a_test'.
  Prompts securely for local postgres password ONLY if %APPDATA%\postgresql\pgpass.conf
  and PGPASSWORD are unset. Never prints, logs, or writes the password anywhere.
#>
param(
  [string]$PgHost = '127.0.0.1',
  [int]$PgPort = 5432,
  [string]$PgUser = 'postgres',
  [string]$TestDb = 'fef_cortex_phase9a_test',
  [switch]$KeepDb
)

$ErrorActionPreference = 'Stop'
if ($PgHost -notin @('127.0.0.1', 'localhost', '::1')) {
  throw "SAFETY_ABORT: Refusing non-localhost host '$PgHost'."
}
if ($TestDb -ne 'fef_cortex_phase9a_test') {
  throw "SAFETY_ABORT: Expected isolated DB 'fef_cortex_phase9a_test'."
}

$psql = 'C:\Program Files\PostgreSQL\16\bin\psql.exe'
if (-not (Test-Path $psql)) { throw "psql not found at $psql" }

$clearPgPass = $false
if (-not $env:PGPASSWORD -and -not (Test-Path "$env:APPDATA\postgresql\pgpass.conf")) {
  $sec = Read-Host -Prompt "Enter local PostgreSQL password for '$PgUser' (hidden, never logged)" -AsSecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try {
    $env:PGPASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
    $clearPgPass = $true
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
  }
}

try {
  Write-Host "=== 1. CREATE ISOLATED TEST DB ==="
  & $psql -h $PgHost -p $PgPort -U $PgUser -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS $TestDb;"
  & $psql -h $PgHost -p $PgPort -U $PgUser -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE $TestDb;"

  Write-Host "=== 2. CREATE SUPABASE ROLE STUBS (LOCAL TEST DB ONLY) ==="
  $rolesSql = @"
DO `$`$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
END `$`$;
"@
  & $psql -h $PgHost -p $PgPort -U $PgUser -d $TestDb -v ON_ERROR_STOP=1 -c $rolesSql

  Write-Host "=== 3. APPLY MIGRATIONS #1 (001 + 002) ==="
  & $psql -h $PgHost -p $PgPort -U $PgUser -d $TestDb -v ON_ERROR_STOP=1 -f 'supabase/migrations/001_fef_licensing.sql'
  if ($LASTEXITCODE -ne 0) { throw "MIGRATION_001_RUN1_FAILED" }
  & $psql -h $PgHost -p $PgPort -U $PgUser -d $TestDb -v ON_ERROR_STOP=1 -f 'supabase/migrations/002_fef_licensing_legacy_upgrade.sql'
  if ($LASTEXITCODE -ne 0) { throw "MIGRATION_002_RUN1_FAILED" }

  Write-Host "=== 4. RE-APPLY MIGRATIONS #2 (IDEMPOTENCY CHECK) ==="
  & $psql -h $PgHost -p $PgPort -U $PgUser -d $TestDb -v ON_ERROR_STOP=1 -f 'supabase/migrations/001_fef_licensing.sql'
  if ($LASTEXITCODE -ne 0) { throw "MIGRATION_001_RUN2_FAILED" }
  & $psql -h $PgHost -p $PgPort -U $PgUser -d $TestDb -v ON_ERROR_STOP=1 -f 'supabase/migrations/002_fef_licensing_legacy_upgrade.sql'
  if ($LASTEXITCODE -ne 0) { throw "MIGRATION_002_RUN2_FAILED" }

  Write-Host "=== 5. RUN REAL SQL / RLS / RBAC / ROLLBACK / AUDIT SUITE ==="
  & $psql -h $PgHost -p $PgPort -U $PgUser -d $TestDb -v ON_ERROR_STOP=1 -f 'scripts/test-phase9a-postgres.sql'
  if ($LASTEXITCODE -ne 0) { throw "PHASE9A_SQL_SUITE_FAILED" }

  Write-Host "=== 6. RUN REAL PARALLEL CONCURRENCY TESTS ==="
  $pwHash = 'c' * 64
  $raceLicHash = '7' * 64
  $raceLic2Hash = '8' * 64
  & $psql -h $PgHost -p $PgPort -U $PgUser -d $TestDb -v ON_ERROR_STOP=1 -c "SELECT public.fef_create_license(NULL, '$raceLicHash', 'FEF-RCE1', 'ACTIVE', 'Race', NULL, NOW() + interval '7 days', NULL, NULL, 'ADMIN_API_KEY', 'race');" | Out-Null

  # Test A: Concurrent activation (2 devices racing for 1 license)
  $pgPassNow = $env:PGPASSWORD
  $j1 = Start-Job -ScriptBlock {
    param($psql,$h,$p,$u,$d,$pw,$lh)
    if ($pw) { $env:PGPASSWORD = $pw }
    & $psql -h $h -p $p -U $u -d $d -t -A -c "SELECT public.fef_activate_license('$lh', 'dev_race_a_' || repeat('a', 52), NULL);"
  } -ArgumentList $psql,$PgHost,$PgPort,$PgUser,$TestDb,$pgPassNow,$raceLicHash
  $j2 = Start-Job -ScriptBlock {
    param($psql,$h,$p,$u,$d,$pw,$lh)
    if ($pw) { $env:PGPASSWORD = $pw }
    & $psql -h $h -p $p -U $u -d $d -t -A -c "SELECT public.fef_activate_license('$lh', 'dev_race_b_' || repeat('b', 52), NULL);"
  } -ArgumentList $psql,$PgHost,$PgPort,$PgUser,$TestDb,$pgPassNow,$raceLicHash
  Wait-Job $j1,$j2 | Out-Null
  Receive-Job $j1,$j2 | Out-Null
  Remove-Job $j1,$j2 -Force

  $bound = (& $psql -h $PgHost -p $PgPort -U $PgUser -d $TestDb -t -A -c "SELECT COUNT(*) FROM public.fef_licenses WHERE license_key_hash = '$raceLicHash' AND activated_device_hash IS NOT NULL;").Trim()
  $actEvents = (& $psql -h $PgHost -p $PgPort -U $PgUser -d $TestDb -t -A -c "SELECT COUNT(*) FROM public.fef_license_audit_log WHERE event_type = 'ACTIVATE';").Trim()
  Write-Host "CONCURRENCY_ACTIVATE => bound=$bound (expect 1), activate_events=$actEvents (expect 1)"
  if ($bound -ne '1' -or $actEvents -ne '1') { throw "CONCURRENCY_ACTIVATE_FAILED" }

  # Test B: Concurrent member+license creation with same email (expect 1 member, 1 license, 0 orphans)
  $m1 = Start-Job -ScriptBlock {
    param($psql,$h,$p,$u,$d,$pw,$pwh,$lh)
    if ($pw) { $env:PGPASSWORD = $pw }
    & $psql -h $h -p $p -U $u -d $d -c "SELECT public.fef_create_member_with_license('race@example.com','race1','$pwh','Race1','MEMBER',false,NULL,'$lh','FEF-RC1A',NOW()+interval '7 days',NULL,NULL,'ADMIN_API_KEY');" 2>&1
  } -ArgumentList $psql,$PgHost,$PgPort,$PgUser,$TestDb,$pgPassNow,$pwHash,('9'*64)
  $m2 = Start-Job -ScriptBlock {
    param($psql,$h,$p,$u,$d,$pw,$pwh,$lh)
    if ($pw) { $env:PGPASSWORD = $pw }
    & $psql -h $h -p $p -U $u -d $d -c "SELECT public.fef_create_member_with_license('RACE@example.com','race2','$pwh','Race2','MEMBER',false,NULL,'$lh','FEF-RC2B',NOW()+interval '7 days',NULL,NULL,'ADMIN_API_KEY');" 2>&1
  } -ArgumentList $psql,$PgHost,$PgPort,$PgUser,$TestDb,$pgPassNow,$pwHash,('a'*64)
  Wait-Job $m1,$m2 | Out-Null
  Remove-Job $m1,$m2 -Force
  $memCount = (& $psql -h $PgHost -p $PgPort -U $PgUser -d $TestDb -t -A -c "SELECT COUNT(*) FROM public.fef_members WHERE LOWER(email) = 'race@example.com';").Trim()
  $orphanCount = (& $psql -h $PgHost -p $PgPort -U $PgUser -d $TestDb -t -A -c "SELECT COUNT(*) FROM public.fef_licenses WHERE license_key_hash IN ('$('9'*64)','$('a'*64)') AND id NOT IN (SELECT assigned_license_id FROM public.fef_members WHERE assigned_license_id IS NOT NULL);").Trim()
  Write-Host "CONCURRENCY_MEMBER_CREATE => members=$memCount (expect 1), orphan_licenses=$orphanCount (expect 0)"
  if ($memCount -ne '1' -or $orphanCount -ne '0') { throw "CONCURRENCY_MEMBER_CREATE_FAILED" }

  # Test C: Concurrent MASTER creation (expect exactly 1 active MASTER)
  $ms1 = Start-Job -ScriptBlock {
    param($psql,$h,$p,$u,$d,$pw,$pwh)
    if ($pw) { $env:PGPASSWORD = $pw }
    & $psql -h $h -p $p -U $u -d $d -c "SELECT public.fef_create_member_with_license('m_race1@example.com','mr1','$pwh','MR1','MASTER',false,NULL,NULL,NULL,NULL,NULL,NULL,'ADMIN_API_KEY');" 2>&1
  } -ArgumentList $psql,$PgHost,$PgPort,$PgUser,$TestDb,$pgPassNow,$pwHash
  $ms2 = Start-Job -ScriptBlock {
    param($psql,$h,$p,$u,$d,$pw,$pwh)
    if ($pw) { $env:PGPASSWORD = $pw }
    & $psql -h $h -p $p -U $u -d $d -c "SELECT public.fef_create_member_with_license('m_race2@example.com','mr2','$pwh','MR2','MASTER',false,NULL,NULL,NULL,NULL,NULL,NULL,'ADMIN_API_KEY');" 2>&1
  } -ArgumentList $psql,$PgHost,$PgPort,$PgUser,$TestDb,$pgPassNow,$pwHash
  Wait-Job $ms1,$ms2 | Out-Null
  Remove-Job $ms1,$ms2 -Force
  $masterCount = (& $psql -h $PgHost -p $PgPort -U $PgUser -d $TestDb -t -A -c "SELECT COUNT(*) FROM public.fef_members WHERE role = 'MASTER' AND status = 'ACTIVE';").Trim()
  Write-Host "CONCURRENCY_MASTER => active_masters=$masterCount (expect 1)"
  if ($masterCount -ne '1') { throw "CONCURRENCY_MASTER_FAILED" }

  # Test D: Concurrent license assignment (2 members racing for 1 license)
  $licAssignId = (& $psql -h $PgHost -p $PgPort -U $PgUser -d $TestDb -t -A -c "SELECT (public.fef_create_license(NULL, '$raceLic2Hash', 'FEF-ASGN', 'ACTIVE', 'AssignRace', NULL, NULL, NULL, NULL, 'ADMIN_API_KEY', 'race')->'license'->>'id');").Trim()
  $xId = (& $psql -h $PgHost -p $PgPort -U $PgUser -d $TestDb -t -A -c "SELECT (public.fef_create_member_with_license('ax@example.com','ax','$pwHash','AX','MEMBER',false,NULL,NULL,NULL,NULL,NULL,NULL,'ADMIN_API_KEY')->'member'->>'id');").Trim()
  $yId = (& $psql -h $PgHost -p $PgPort -U $PgUser -d $TestDb -t -A -c "SELECT (public.fef_create_member_with_license('ay@example.com','ay','$pwHash','AY','MEMBER',false,NULL,NULL,NULL,NULL,NULL,NULL,'ADMIN_API_KEY')->'member'->>'id');").Trim()
  $a1 = Start-Job -ScriptBlock {
    param($psql,$h,$p,$u,$d,$pw,$mid,$lid)
    if ($pw) { $env:PGPASSWORD = $pw }
    & $psql -h $h -p $p -U $u -d $d -c "SELECT public.fef_assign_license('$mid'::uuid, '$lid'::uuid, NULL, 'ADMIN_API_KEY');" 2>&1
  } -ArgumentList $psql,$PgHost,$PgPort,$PgUser,$TestDb,$pgPassNow,$xId,$licAssignId
  $a2 = Start-Job -ScriptBlock {
    param($psql,$h,$p,$u,$d,$pw,$mid,$lid)
    if ($pw) { $env:PGPASSWORD = $pw }
    & $psql -h $h -p $p -U $u -d $d -c "SELECT public.fef_assign_license('$mid'::uuid, '$lid'::uuid, NULL, 'ADMIN_API_KEY');" 2>&1
  } -ArgumentList $psql,$PgHost,$PgPort,$PgUser,$TestDb,$pgPassNow,$yId,$licAssignId
  Wait-Job $a1,$a2 | Out-Null
  Remove-Job $a1,$a2 -Force
  $assignedCount = (& $psql -h $PgHost -p $PgPort -U $PgUser -d $TestDb -t -A -c "SELECT COUNT(*) FROM public.fef_members WHERE assigned_license_id = '$licAssignId'::uuid;").Trim()
  Write-Host "CONCURRENCY_ASSIGN => assigned_holders=$assignedCount (expect 1)"
  if ($assignedCount -ne '1') { throw "CONCURRENCY_ASSIGN_FAILED" }

  Write-Host "`nALL PHASE 9A POSTGRESQL 16 INTEGRATION & CONCURRENCY TESTS PASSED!"
} finally {
  if (-not $KeepDb) {
    & $psql -h $PgHost -p $PgPort -U $PgUser -d postgres -c "DROP DATABASE IF EXISTS $TestDb;" 2>&1 | Out-Null
    Write-Host "CLEANUP: Dropped disposable database $TestDb"
  }
  if ($clearPgPass) { Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue }
}
