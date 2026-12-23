# FEF CORTEX — Phase 9: Local PostgreSQL / Supabase Setup & Validation Report

**Date:** 2026-12-21  
**Workspace:** `E:\GitHub\fef-cortex-recovery`  
**Branch:** `recovery-v122-agents`  
**Current Phase Status:** **PREFLIGHT COMPLETE — AWAITING APPROVAL FOR LOCAL DB SETUP**  
**System State:** `LIVE_TELEMETRY_VERIFIED_EXECUTION_LOCKED`  
**Execution Policy:** `CANONICAL_EXECUTION_MODE = READ_ONLY`, `MT5_ORDER_TRANSPORT_ENABLED = false`

> **Strict Safety Confirmation:** No software was installed (`Docker`, `WSL`, `PostgreSQL`, `Supabase CLI`). No production database or credentials were accessed. No Git push or Vercel deployment occurred. No broker orders were sent. No secrets were printed or created.

---

## 1. Environment & Database Identity (Step 1 — Preflight)

| Item | Observed Value |
|---|---|
| OS | Microsoft Windows 11 Home, Build `26300`, 64-bit |
| CPU / Virtualization | Intel Core i5-8400 (6C/6T, 2.80 GHz) — `HypervisorPresent: True` *(note: Windows masks `VirtualizationFirmwareEnabled: False` when Hyper-V/VBS is active)* |
| Memory | `15.83 GB` total / **`3.77 GB` free** (with MT5, bridge, connector, Next.js dev server running) |
| Disk Space | **`C:` `30.08 GB` free** (`70.84 GB` used) · **`E:` `85.40 GB` free** (`51.32 GB` used) |
| Git Branch / Status | `recovery-v122-agents` (`63` working-tree entries; `.gitignore` `/storage/` anchor applied in Phase 8C) |
| Database / Container CLI | `psql`, `postgres`, `pg_ctl`, `initdb`, `supabase`, `docker`, `podman` → **All MISSING** |
| WSL | `C:\WINDOWS\system32\wsl.exe` present; **no distro / WSL 2 engine installed** |
| Package Manager | `winget.exe` available (candidates: `PostgreSQL.PostgreSQL.16` `16.16-4`, `Docker.DockerDesktop` `4.103.0`) |
| DB Ports (`5432`, `5433`, `54321`, `54322`, `54323`) | **All FREE** |
| Project DB Dependencies | `@supabase/supabase-js` `2.39.4` only (no `pg` driver installed) |
| DB Env Vars (presence only) | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `NEXT_PUBLIC_SUPABASE_URL`, `DATABASE_URL`, `POSTGRES_URL`, `PGHOST`, `FEF_LICENSE_STORAGE_MODE` → **All `set=False`** |
| Migration File | [supabase/migrations/001_fef_licensing.sql](file:///E:/GitHub/fef-cortex-recovery/supabase/migrations/001_fef_licensing.sql) (`29,098 bytes`) — **0 non-idempotent statements** statically |
| Local DB Engine Target | **NONE YET** (stopped cleanly pending owner installation choice & approval) |

---

## 2. Live Local MT5 Telemetry & Execution Lock Check

- **`GET http://127.0.0.1:5556/api/status`:**
  `{"bridgeReachable":true,"mt5Connected":true,"terminalConnected":true,"eaHeartbeatFresh":true,"liveQuotesAvailable":true,"operatingMode":"READ_ONLY","diagnosticReason":"LIVE_TELEMETRY_ACTIVE","quotesAvailable":27,"heartbeatCount":1821,"heartbeatAgeMs":536}`
- **`POST http://127.0.0.1:3000/api/bridge/mt5` (`PLACE_ORDER`, `humanApproved: true`, `tradeMode: "DEMO"`):**
  HTTP `403` — `{"success":false,"state":"REJECTED","operatingMode":"READ_ONLY","error":{"code":"GLOBAL_READ_ONLY_LOCK","message":"MT5 order transport is currently disabled."}}`

---

## 3. Step 2 — Proposed Local Database Setup Options (Approval Required)

**No installation has been executed.** Choose **one** option below and confirm explicitly before proceeding:

### Option A — Native Local PostgreSQL 16 via `winget` *(Recommended for this PC's RAM/disk)*
- **Why recommended:** Lightweight (~250–400 MB disk, ~50–100 MB RAM). Fits comfortably inside `3.77 GB` free RAM and `30 GB` free `C:` without disrupting MT5 or requiring a WSL/Docker reboot.
- **Exact installation plan (requires approval):**
  1. `winget install --id PostgreSQL.PostgreSQL.16 --exact --source winget` (bound to `127.0.0.1:5432` only; data dir on `E:` if preferred or default `C:`).
  2. Create an isolated disposable DB: `createdb -h 127.0.0.1 -U postgres fef_cortex_phase9_test`.
  3. Create minimal role stubs (`anon`, `authenticated`, `service_role`) inside that test DB only so Supabase RLS/GRANT/REVOKE rules run identically.
  4. Apply `supabase/migrations/001_fef_licensing.sql` twice to verify repeatability.
  5. Run full SQL, RLS, all 10 RPC, constraint, normalization, transaction rollback, audit immutability, and parallel concurrency tests directly via `psql`.
- **Limitation:** Does **not** run PostgREST/GoTrue HTTP API, so `@supabase/supabase-js` HTTP calls in `SupabaseLicenseRepository` remain mocked unless paired with Option B or Option C.
- **Cleanup:** `dropdb fef_cortex_phase9_test` (and optional `winget uninstall PostgreSQL.PostgreSQL.16`).

### Option B — WSL 2 + Docker Desktop + Local Supabase CLI *(Full HTTP/PostgREST parity)*
- **Exact installation plan (requires approval + possible reboot):**
  1. `wsl --install` (WSL 2 kernel + distro).
  2. `winget install --id Docker.DockerDesktop --exact --source winget` (`4.103.0`).
  3. Reboot Windows if required, start Docker Desktop.
  4. Run `npx supabase init` and `npx supabase start` (isolated local stack on `127.0.0.1:54321`–`54323`, never linked to production).
  5. Apply `001_fef_licensing.sql` to `postgresql://postgres:postgres@127.0.0.1:54322/postgres` and run full end-to-end tests through `SupabaseLicenseRepository` + `@supabase/supabase-js` with real `anon` / `authenticated` / `service_role` JWTs.
- **Resource caveat:** With only **`3.77 GB` free RAM** and **`30.08 GB` free on `C:`**, running Docker Desktop + Supabase containers (often 10–15 GB disk and 2–4 GB RAM) alongside MT5 + Next.js dev server may cause memory pressure unless unused apps are closed or Docker data lives on `E:`.

### Option C — Disposable Non-Production Staging Supabase Project *(Zero local install)*
- Create a brand-new, empty Supabase project strictly named for staging/testing (never production), supply its staging URL and `service_role` key locally in an untracked session env (never committed, never pasted into reports), run Steps 3–5 end-to-end against it, and delete/reset test data afterward.

---

## 4. Validation Status Matrix (Steps 3–5)

| Step | Check | Status | Notes |
|---|---|---|---|
| Step 1 | Environment, disk, RAM, port, Git, MT5 lock preflight | **PASS** | Completed (Section 1–2) |
| Step 2 | Local DB tooling install / start | **PENDING_APPROVAL** | Awaiting owner selection (Option A / B / C) |
| Step 3 | Migration apply & repeatability (`001_fef_licensing.sql`) | **NOT_VERIFIED** | Static idempotency check: **0** non-idempotent statements |
| Step 4 | Live RLS & `anon`/`authenticated`/`service_role` checks (3 tables, 10 RPCs) | **NOT_VERIFIED** | Static SQL check verified in Phase 8D (`10/10` RPCs) |
| Step 4 | Live `trg_fef_audit_immutable` & normalization `CHECK` rejection | **NOT_VERIFIED** | Requires live Postgres engine |
| Step 5 | Live Postgres transactions, rollbacks & parallel concurrency races | **NOT_VERIFIED** | Isolated `JsonLicenseRepository` passed Phase 8B (`13/13`) & 8D (`9/9`) |
| Step 5 | End-to-end `SupabaseLicenseRepository` HTTP integration | **NOT_VERIFIED** | Requires Option B (local Supabase) or Option C (staging Supabase) |

---

## 5. Remaining Risks

1. **Unverified runtime SQL execution:** Until `001_fef_licensing.sql` executes on PostgreSQL 15+/16, subtle PL/pgSQL runtime issues (e.g., implicit casts, lock ordering under concurrency, trigger interactions) cannot be fully ruled out.
2. **Low local free RAM (`3.77 GB`):** Installing Docker Desktop + local Supabase (Option B) risks swapping/slowdowns if MT5 and dev services remain open simultaneously.
3. **Production cutover readiness:** Current Phase 8D code has NOT been deployed, and legacy scripts listed in Phase 8B (e.g., `scripts/cortex-master-provision-production.js:24`) still contain old fallback references.
4. **Owner policy decision:** Confirm whether admin `REACTIVATE` from `REVOKED` → `ACTIVE` should stay allowed or become terminal.

---

## 6. Exact Production Migration Prerequisites (Before Any Prod Action)

1. Complete Phase 9 Steps 3–5 cleanly on an isolated local or staging PostgreSQL/Supabase instance (Option A + C, or Option B).
2. Verify all **3 tables** and **10 RPCs** reject `anon` and `authenticated` JWTs.
3. Verify `fef_create_member_with_license`, `fef_activate_license`, and `fef_reactivate_member` concurrency races and zero-orphan rollback.
4. Commit the verified Phase 8B–8D changes (including `.gitignore:54` `/storage/` anchor so `src/lib/licensing/storage/*.ts` are tracked).
5. Provision production Supabase with automated daily backups + **PITR**.
6. Configure server-only production env vars (`FEF_LICENSE_STORAGE_MODE=supabase`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, Phase 5 required secrets, and `KV_REST_API_URL`/`KV_REST_API_TOKEN` for distributed rate limiting).
7. Obtain explicit owner approval before any production DB migration, deployment, or Git push.
8. Keep `CANONICAL_EXECUTION_MODE = READ_ONLY` and `MT5_ORDER_TRANSPORT_ENABLED = false` throughout.

---

## 7. Next Action Required From You

Please confirm which option you authorize:
- **Option A:** Install `PostgreSQL 16` (`16.16-4`) via `winget` for isolated local SQL/RLS/RPC/concurrency testing.
- **Option B:** Install `WSL 2` + `Docker Desktop 4.103.0` + run local Supabase stack (note: may require Windows reboot + closing apps for RAM headroom).
- **Option C:** Use a dedicated, empty, non-production staging Supabase project (zero local software install).

**Final State:** `LIVE_TELEMETRY_VERIFIED_EXECUTION_LOCKED`
