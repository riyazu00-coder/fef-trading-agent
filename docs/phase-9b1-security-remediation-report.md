# FEF CORTEX — Phase 9B.1 Security Remediation Report

**Date:** 2026-12-21  
**Workspace:** `E:\GitHub\fef-cortex-recovery`  
**Branch:** `recovery-v122-agents`  
**System State:** `LIVE_TELEMETRY_VERIFIED_EXECUTION_LOCKED`  
**Execution Policy:** `CANONICAL_EXECUTION_MODE = READ_ONLY`, `MT5_ORDER_TRANSPORT_ENABLED = false`

> **Strict Safety Confirmation:** `GLOBAL_READ_ONLY_LOCK` preserved. Zero `OrderSend()` calls or broker orders. Zero production DB or domain access. Zero live Supabase mutation. Zero commits, pushes, or deployments. `scripts/cortex-master-provision-production.js` left untouched (`0` diff lines).

---

## 1. Fixes Implemented & Files Changed

| # | Approved Item | File(s) Changed | Summary |
|---|---|---|---|
| 1 | Restrict bridge CORS to trusted localhost origins | [mt5-http-bridge-service.js](file:///E:/GitHub/fef-cortex-recovery/scripts/mt5-http-bridge-service.js) | Removed wildcard `'Access-Control-Allow-Origin': '*'`. Added `ALLOWED_CORS_ORIGINS` (`http://127.0.0.1:3000`, `http://localhost:3000`), `Vary: Origin`, and HTTP `403` on untrusted `OPTIONS` preflight. |
| 2 | Bridge `crypto.timingSafeEqual` & constant | [mt5-http-bridge-service.js](file:///E:/GitHub/fef-cortex-recovery/scripts/mt5-http-bridge-service.js) | Added length-safe `timingSafeEqualStr()` and replaced string literal `'fef_local_bridge_token_v1'` with `RETIRED_UNIVERSAL_TOKEN`. |
| 3 | Rate limiting on `/api/license/admin` | [admin/route.ts](file:///E:/GitHub/fef-cortex-recovery/src/app/api/license/admin/route.ts) | Added `checkApiRateLimit('license-admin', ip, 30, 60)` to both `POST` and `GET` (HTTP `429`). |
| 4 | Sanitize admin API `500` responses | [admin/route.ts](file:///E:/GitHub/fef-cortex-recovery/src/app/api/license/admin/route.ts) | Added `sanitizeAdminError()` with `SAFE_ADMIN_ERROR_CODES` allowlist; unexpected errors log sanitized code server-side and return `'INTERNAL_SERVER_ERROR'` (never raw `err.message`). |
| 5 | Targeted expired-entry pruning in rate limiter | [rate-limiter.ts](file:///E:/GitHub/fef-cortex-recovery/src/lib/security/rate-limiter.ts) | Replaced `localBuckets.clear()` on `size > 5000` with `pruneExpiredBuckets()` (and single earliest-expiring eviction only if still at capacity). Active buckets are never wiped wholesale. |
| 6 | `licenseKeyHash` consistency & `expiresInDays=0` | [license-service.ts](file:///E:/GitHub/fef-cortex-recovery/src/lib/licensing/license-service.ts) | `validate()` now cross-checks `timingSafeStringEqual(token.licenseKeyHash, result.record.licenseKeyHash)`. Extracted `resolveLicenseExpiresAt()` preserving `undefined | null | 0 => null` (lifetime) and rejecting `NaN`/`Infinity` with `INVALID_EXPIRY_DAYS`. |
| 7 | `MEMBER_DELETE` audit event & atomic RPC | [types.ts](file:///E:/GitHub/fef-cortex-recovery/src/lib/licensing/storage/types.ts), [json-repository.ts](file:///E:/GitHub/fef-cortex-recovery/src/lib/licensing/storage/json-repository.ts), [supabase-repository.ts](file:///E:/GitHub/fef-cortex-recovery/src/lib/licensing/storage/supabase-repository.ts), [license-service.ts](file:///E:/GitHub/fef-cortex-recovery/src/lib/licensing/license-service.ts), [001_fef_licensing.sql](file:///E:/GitHub/fef-cortex-recovery/supabase/migrations/001_fef_licensing.sql) | Added `'MEMBER_DELETE'` to `AuditEventType` & SQL `CHECK` constraint. Added atomic `public.fef_delete_member(...)` RPC (records `deletedMemberId` & `role` in `metadata` *before* delete so FK `ON DELETE SET NULL` preserves audit trail; `SECURITY DEFINER`, fixed `search_path`, `service_role` only — total **11** RPCs). Updated `JsonLicenseRepository.deleteMember()` and `SupabaseLicenseRepository.deleteMember()`. |
| 8 | Remove fake `VERCEL_PROTECTION_BYPASS` placeholder | [fef-local-connector-agent.js](file:///E:/GitHub/fef-cortex-recovery/scripts/fef-local-connector-agent.js) | Changed default from `'[REDACTED_BYPASS_TOKEN]'` to `''`. |
| 9 | Remove unreachable branch & unused import | [downloads/connector/route.ts](file:///E:/GitHub/fef-cortex-recovery/src/app/api/downloads/connector/route.ts), [bridge/mt5/route.ts](file:///E:/GitHub/fef-cortex-recovery/src/app/api/bridge/mt5/route.ts) | Removed unreachable `if (!isMaster && member.status !== 'ACTIVE')` branch and unused `calculateAutomaticStopLoss` import. |
| 10 | Focused regression tests & aligned SQL tests | [test-phase9b1-security-remediation.ts](file:///E:/GitHub/fef-cortex-recovery/scripts/test-phase9b1-security-remediation.ts) *(new)*, [test-phase8d-repository-hardening.ts](file:///E:/GitHub/fef-cortex-recovery/scripts/test-phase8d-repository-hardening.ts), [test-phase9a-postgres.sql](file:///E:/GitHub/fef-cortex-recovery/scripts/test-phase9a-postgres.sql) | Added 8 regression tests covering items 1–10; updated expected RPC count from `10` → `11`. |

---

## 2. Verification & Test Results

| Suite / Check | Result | Notes |
|---|---|---|
| `tsc --noEmit` | **PASS** (exit 0) | Re-run after fixing TS2802 (`Set` → `readonly string[]` in `admin/route.ts`). |
| `node --check` (bridge & connector) | **PASS** (`JS_SYNTAX_OK`) | Syntax verified post-edit. |
| Phase 5 security (`test-phase5-security-remediation.ts`) | **PASS** (`18 PASSED, 0 FAILED`) | Run during Phase 9B.1 (prior to final 2-line `admin/route.ts` `Set`→array refactor). |
| Anti-flap (`test-connectivity-anti-flap.ts`) | **PASS** (`87 PASSED, 0 FAILED`) | Run during Phase 9B.1 (prior to final `admin/route.ts` refactor). |
| Truthfulness (`test-truthfulness-hardening.js`) | **PASS** (`35/35 PASSED`) | Run during Phase 9B.1 (prior to final `admin/route.ts` refactor). |
| Phase 8B storage (`test-phase8b-durable-license-storage.ts`) | **PASS** (`13/13` blocks, `0 FAILED`) | Run during Phase 9B.1 (prior to final `admin/route.ts` refactor). |
| Phase 8D repo hardening (`test-phase8d-repository-hardening.ts`) | **PASS** (`9 PASSED, 0 FAILED`) | Verified **11** `SECURITY DEFINER` RPCs, `11` `REVOKE`, `11` `GRANT`. |
| Phase 9B fast-connect (`test-phase9b-mt5-fast-connect.ts`) | **PASS** (`10 PASSED, 0 FAILED`) | Run during Phase 9B.1. |
| Phase 9B.1 remediation (`test-phase9b1-security-remediation.ts`) | **PASS** (`8 PASSED, 0 FAILED`) | Re-run after final edits; includes **live HTTP `429`** test against `POST http://127.0.0.1:3000/api/license/admin`. |
| SQL static check (`001_fef_licensing.sql`) | **PASS** | `SEC_DEF: 11`, `REVOKE: 11`, `GRANT: 11`, `DOLLAR_BALANCED: true`. |
| Live bridge CORS & health (`127.0.0.1:5556`) | **PASS** | `BRIDGE_START` → `EA_CONNECTED` in **`187 ms`**; `TRUSTED_GET`: `200` + `acao=http://127.0.0.1:3000`; `UNTRUSTED_GET`: `200` + `acao=null`; `UNTRUSTED_OPTIONS`: **`403`**; `TRUSTED_OPTIONS`: `204` + `acao=http://localhost:3000`; `connected=true`, `mode=READ_ONLY`, `quotes=27`, `live=27`, `hbCount=11`. |
| Live `PLACE_ORDER` lock (`POST /api/bridge/mt5`) | **PASS** | HTTP **`403`**, `code: "GLOBAL_READ_ONLY_LOCK"`. Zero broker orders. |
| `scripts/cortex-master-provision-production.js` | **UNTOUCHED** | `git diff HEAD` line count: `0`. |
| Phase 9A native PostgreSQL 16 (`run-phase9a-postgres-tests.ps1`) | **NOT_RUN** | Local `PGPASSWORD` and `%APPDATA%\postgresql\pgpass.conf` remain unset in this agent shell. Re-run locally to validate the updated `11`-RPC migration (`MEMBER_DELETE` + `fef_delete_member`). |

---

## 3. Remaining Risks & Follow-Ups

1. **Updated SQL migration needs local PostgreSQL 16 re-run:** Because `001_fef_licensing.sql` gained `MEMBER_DELETE` and `fef_delete_member` (11th RPC), run `.\scripts\run-phase9a-postgres-tests.ps1` locally to confirm the updated migration executes cleanly and passes idempotency & RBAC checks.
2. **Legacy file intentionally untouched:** `scripts/cortex-master-provision-production.js:24` still contains a legacy salt fallback and requires separate owner review before any use.
3. **Unauthenticated loopback `GET` on bridge:** `isAuthorized()` still allows unauthenticated `GET` from `127.0.0.1`/`::1` (read-only masked telemetry). CORS now blocks malicious browser sites from reading it, though local processes on the same PC can still read status.
4. **Live Supabase PostgREST / GoTrue HTTP parity:** Remains unverified until tested against a dedicated staging Supabase project.
5. **Distributed rate limiter:** `rate-limiter.ts` uses per-instance memory unless `KV_REST_API_URL` and `KV_REST_API_TOKEN` are configured in production.
6. **Local PostgreSQL `listen_addresses = '*'`:** Consider tightening to `'localhost'` on this Windows host.

---

**Final State:** **`LIVE_TELEMETRY_VERIFIED_EXECUTION_LOCKED`** (`READ_ONLY`, zero broker orders, zero commits/pushes/deployments).
