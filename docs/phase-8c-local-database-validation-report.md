# FEF CORTEX — Phase 8C: Local Database Validation & Git Tracking Fix Report

**Date:** 2026-12-21  
**Workspace:** `E:\GitHub\fef-cortex-recovery`  
**Branch:** `recovery-v122-agents`  
**System State:** `LIVE_TELEMETRY_VERIFIED_EXECUTION_LOCKED`  
**Execution Policy:** `CANONICAL_EXECUTION_MODE = READ_ONLY`, `MT5_ORDER_TRANSPORT_ENABLED = false`

> **Strict Safety Confirmation:** No production database was accessed or modified. No deployment or `git push` was performed. No system software was installed or altered. No broker orders were sent. No real customer accounts, licenses, or secrets were created.

---

## 1. Git Tracking Fix (`.gitignore`)

- **Change:** Anchored line 54 of [.gitignore](file:///E:/GitHub/fef-cortex-recovery/.gitignore) from `storage/` to `/storage/`.
- **Verification (`git status --short --untracked-files=all -- src/lib/licensing/storage`):**
  - `?? src/lib/licensing/storage/index.ts`
  - `?? src/lib/licensing/storage/json-repository.ts`
  - `?? src/lib/licensing/storage/supabase-repository.ts`
  - `?? src/lib/licensing/storage/types.ts`
- **Root directory protection (`git check-ignore -v storage/dummy.bin`):**
  - `.gitignore:54:/storage/  storage/dummy.bin` — root runtime `/storage/` remains ignored while source code under `src/lib/licensing/storage/` is now tracked.
- **Note:** `git check-ignore -v src/lib/licensing/storage/index.ts` returned empty (no longer ignored).

---

## 2. Local PostgreSQL / Supabase / Docker Environment Check

All checks were read-only; no software was installed or modified.

| Probe | Target | Result |
|---|---|---|
| CLI binaries | `psql`, `postgres`, `pg_ctl`, `initdb`, `supabase`, `docker` | **All MISSING** |
| Available package helpers | `npx`, `winget` | Found (`npx.ps1`, `winget.exe`); `choco` missing |
| Program directories | `C:\Program Files\PostgreSQL`, `(x86)\PostgreSQL`, `Docker`, `%LOCALAPPDATA%\Programs\Docker`, Scoop `supabase`/`postgresql` | **All MISSING** |
| WSL | `wsl --list --quiet` | **Not installed** |
| Windows services | Matching `postgres`, `pgsql`, `docker`, `supabase` | **None** |
| Listening TCP ports | `5432`, `5433`, `54321`, `54322`, `54323` | **None** |
| DB env vars (presence only) | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `NEXT_PUBLIC_SUPABASE_URL`, `DATABASE_URL`, `POSTGRES_URL`, `PGHOST`, `FEF_LICENSE_STORAGE_MODE` | **All `set=False`** |

**Conclusion:** No isolated local PostgreSQL or Supabase instance is currently installed or running on this machine. Per Phase 8C safety rules, execution stopped before any DB migration/connection step, and **no** software was installed without approval.

---

## 3. SQL Migration & Repository Static Audit

### [supabase/migrations/001_fef_licensing.sql](file:///E:/GitHub/fef-cortex-recovery/supabase/migrations/001_fef_licensing.sql) (20/20 static invariants PASS)
- `CREATE EXTENSION IF NOT EXISTS pgcrypto;`
- 3 core tables (`public.fef_licenses`, `public.fef_members`, `public.fef_license_audit_log`) with `UUID PRIMARY KEY DEFAULT gen_random_uuid()`.
- Strict `CHECK` constraints: 64-char lowercase hex `license_key_hash`, `^FEF-[A-Z0-9]{4}$` prefix, `password_hash` length `>= 64`, `max_devices = 1`, `role <> 'MASTER' OR assigned_license_id IS NULL`.
- Indexes: normalized `LOWER(TRIM(email))`, partial unique `LOWER(TRIM(username))`, partial unique single active `MASTER` (`uq_fef_members_single_active_master`), partial unique 1:1 `assigned_license_id`.
- Triggers: `updated_at` on `fef_licenses`/`fef_members`, and `trg_fef_audit_immutable` blocking `UPDATE`/`DELETE` on `fef_license_audit_log`.
- RLS enabled on all 3 tables with `REVOKE ALL FROM PUBLIC, anon, authenticated`.
- 7 `SECURITY DEFINER` RPCs with `SET search_path = public, pg_temp`, `REVOKE EXECUTE FROM PUBLIC, anon, authenticated`, and `GRANT EXECUTE TO service_role`.
- Comment-stripped SQL scan: **0** plaintext key/password column definitions.
- Balanced `$$` dollar-quotes; **0** `DROP TABLE` statements.

### Static Findings in [supabase-repository.ts](file:///E:/GitHub/fef-cortex-recovery/src/lib/licensing/storage/supabase-repository.ts) (Fix Recommended Before Live Cutover)
1. **Medium — `.ilike()` wildcard matching in `getMemberByEmail` / `getMemberByUsername`:**
   - Currently uses `.ilike('email', clean)` and `.ilike('username', clean)`. Characters `_` or `%` act as SQL LIKE wildcards. Because emails and usernames are normalized lowercase on write, switch to exact `.eq()` (or escape `%`/`_`/`\`).
2. **Medium — Generic `DUPLICATE_RECORD` error on `23505`:**
   - `createMemberWithLicenseAtomic()` maps any PostgreSQL `unique_violation` (`23505`) to `'DUPLICATE_RECORD'` instead of distinguishing `'EMAIL_ALREADY_REGISTERED'`, `'USERNAME_ALREADY_TAKEN'`, or `'MASTER_ALREADY_EXISTS'` (safe fail-closed behavior, but less informative for admin UI/callers).
3. **Minor — Separate audit inserts outside RPC transaction:**
   - `createLicense()`, `reactivateMember()`, and `updateMemberPassword()` perform their `fef_license_audit_log` insert in a second REST call rather than inside a single atomic RPC (and `createLicense()` does not check the audit insert error).
4. **Design Note — `REVOKED` → `ACTIVE` transition:**
   - `fef_set_license_status` permits admin reactivation from `REVOKED` to `ACTIVE`, matching current `license-service.ts` behavior (confirmed in Phase 8B tests). Confirm with owner if `REVOKED` should instead be terminal in production.
5. **Consistency Check — Device mismatch code:**
   - Both `001_fef_licensing.sql` (`fef_validate_license`) and `json-repository.ts` (`validateLicenseAtomic`) return `'LICENSE_ALREADY_ACTIVATED_ON_ANOTHER_DEVICE'`, matching consistently across both backends.

---

## 4. Task-by-Task Validation Matrix

| # | Task | Status | Evidence |
|---|---|---|---|
| 1 | Anchor `.gitignore` `storage/` → `/storage/` | **PASS** | `.gitignore:54` updated; `storage/dummy.bin` still ignored |
| 2 | Verify all 4 repo files in Git status | **PASS** | All 4 files shown under `?? src/lib/licensing/storage/` |
| 3 | Static verify `001_fef_licensing.sql` | **PASS** | 20/20 SQL static invariants pass; 0 plaintext column definitions |
| 4 | Inspect local PostgreSQL/Supabase availability | **PASS** | Confirmed none installed/running (no CLI, service, port, WSL, env) |
| 5 | Setup instructions (no unapproved install) | **PASS** | Section 5 below; zero system changes made |
| 6 | Apply migration to isolated local DB | **NOT_VERIFIED** | Blocked: no local PostgreSQL/Supabase available |
| 7 | Schema, constraint, RPC & transaction runtime tests | **NOT_VERIFIED** | Blocked: requires live local Postgres instance |
| 8 | Real Postgres lifecycle (`CREATE` → `REVOKE`) | **NOT_VERIFIED** | Blocked on Postgres; isolated `JsonLicenseRepository` passed in Phase 8B (`13/13` blocks) |
| 9 | Real Postgres concurrency, rollback, duplicates, single `MASTER`, expiry, device slot | **NOT_VERIFIED** | Blocked on Postgres; isolated `JsonLicenseRepository` passed in Phase 8B |
| 10 | Verify no plaintext keys/passwords stored | **PASS** | Confirmed in SQL schema (0 matches in code) and Phase 8B JSON/audit tests |
| 11 | Verify production remains untouched | **PASS** | No DB env vars set; no local registries/activation files; zero push/deploy |
| 12 | Preserve MT5 `READ_ONLY` lock & live telemetry | **PASS** | Verified live below |

---

## 5. Local Database Setup Instructions (No Software Installed Yet)

Choose **one** option below (requires your approval before installing):

### Option A — Local Supabase Stack (Recommended; closest to hosted production)
1. Install **Docker Desktop** (via Windows installer or `winget install Docker.DockerDesktop`) and start it (requires WSL 2).
2. Install **Supabase CLI** (or use `npx supabase` directly; Scoop/binary also supported).
3. Initialize and start an isolated local stack inside a scratch folder or repo root (without linking any remote/prod project):
   ```powershell
   npx supabase init
   npx supabase start
   ```
4. Apply the migration **only to the local URL** (typically `postgresql://postgres:postgres@127.0.0.1:54322/postgres`):
   ```powershell
   psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres" -f supabase/migrations/001_fef_licensing.sql
   ```
5. Read the local `API URL` and `service_role key` from `npx supabase status` and set **local-only** env vars for the integration test run (never commit them).

### Option B — Native Local PostgreSQL 16 (Lightweight, no Docker required)
1. Install PostgreSQL 16 on Windows (`winget install PostgreSQL.PostgreSQL.16`) with a local-only password bound to `127.0.0.1:5432`.
2. Create an isolated test database:
   ```powershell
   createdb -h 127.0.0.1 -U postgres fef_cortex_test
   psql -h 127.0.0.1 -U postgres -d fef_cortex_test -f supabase/migrations/001_fef_licensing.sql
   ```
   *(Note: Native Postgres lacks Supabase's built-in `anon`, `authenticated`, and `service_role` roles unless created first in the test DB.)*

Once either option is available, run a dedicated live-Postgres validation script verifying:
- Migration applies cleanly twice (or cleanly on fresh DB).
- `anon` and `authenticated` roles receive permission denied on all 3 tables and all 7 RPCs.
- Full lifecycle, concurrent `fef_activate_license` race (2 parallel transactions, exactly 1 binds), transaction rollback on duplicate email (0 orphaned licenses), single active `MASTER`, `chk_master_has_no_license`, expiry, `last_validated_at` persistence, and immutable audit trigger (`UPDATE`/`DELETE` raises `AUDIT_LOG_IMMUTABLE`).

---

## 6. Live Local MT5 Telemetry & Safety Verification

- **`GET http://127.0.0.1:5556/api/status`:**
  `{"bridgeReachable":true,"mt5Connected":true,"terminalConnected":true,"eaHeartbeatFresh":true,"liveQuotesAvailable":true,"operatingMode":"READ_ONLY","diagnosticReason":"LIVE_TELEMETRY_ACTIVE","quotesAvailable":27,"heartbeatCount":1658,"heartbeatAgeMs":395}`
- **`POST http://127.0.0.1:3000/api/bridge/mt5` (`PLACE_ORDER`, `humanApproved: true`, `tradeMode: "DEMO"`):**
  HTTP `403` — `{"success":false,"state":"REJECTED","operatingMode":"READ_ONLY","error":{"code":"GLOBAL_READ_ONLY_LOCK","message":"MT5 order transport is currently disabled."}}`
- **Local workspace registry/activation absence check:**
  - `data/fef-licenses-registry.json` → `exists=False`
  - `data/fef-members-registry.json` → `exists=False`
  - `C:\Users\HP\.fef-cortex-activation.json` → `exists=False`
  - `.env.local` → `exists=False`

---

## 7. Recommended Next Step

1. Review and fix the two medium static findings in [supabase-repository.ts](file:///E:/GitHub/fef-cortex-recovery/src/lib/licensing/storage/supabase-repository.ts) (`.ilike()` → exact `.eq()` and specific `23505` constraint error mapping).
2. Choose **Option A (Docker + local Supabase)** or **Option B (native PostgreSQL 16 + role stubs)**, install/start it with owner approval, and re-run Phase 8C Tasks 6–9 against that isolated local DB.
3. Do not connect to or migrate production until live local/staging Postgres validation passes completely.

**Final State:** `LIVE_TELEMETRY_VERIFIED_EXECUTION_LOCKED`
