# FEF CORTEX — Phase 8D: Repository Hardening & Local Database Test Preparation Report

**Date:** 2026-12-21  
**Workspace:** `E:\GitHub\fef-cortex-recovery`  
**Branch:** `recovery-v122-agents`  
**System State:** `LIVE_TELEMETRY_VERIFIED_EXECUTION_LOCKED`  
**Execution Policy:** `CANONICAL_EXECUTION_MODE = READ_ONLY`, `MT5_ORDER_TRANSPORT_ENABLED = false`

> **Boundary Confirmation:** Docker and PostgreSQL were NOT installed or altered. No production database was accessed or modified. No deployment or `git push` was performed. No real accounts, licenses, or secrets were created. No broker orders were sent.

---

## 1. Files Modified and Created

### Modified
- [src/lib/licensing/storage/supabase-repository.ts](file:///E:/GitHub/fef-cortex-recovery/src/lib/licensing/storage/supabase-repository.ts)
  - Replaced wildcard-sensitive `.ilike()` with exact normalized `.eq('email', clean)` and `.eq('username', clean)` (returning `null` immediately on empty/whitespace input).
  - Exported deterministic `mapPostgresUniqueError()` handling PostgreSQL `23505` unique violations (including Postgres `Key (lower(TRIM(BOTH FROM email)))=(...)` functional-index format) and mapping them to canonical codes: `EMAIL_ALREADY_REGISTERED`, `USERNAME_ALREADY_TAKEN`, `MASTER_ALREADY_EXISTS`, `DUPLICATE_LICENSE`, and `LICENSE_ALREADY_ASSIGNED`.
  - Replaced all remaining non-atomic direct `.from('fef_license_audit_log').insert()` REST calls with transactional RPC calls:
    - `createLicense()` → `fef_create_license`
    - `reactivateMember()` → `fef_reactivate_member`
    - `updateMemberPassword()` → `fef_update_member_password` (also preserves caller `actorType` instead of overriding).
- [src/lib/licensing/storage/json-repository.ts](file:///E:/GitHub/fef-cortex-recovery/src/lib/licensing/storage/json-repository.ts)
  - Aligned canonical error codes: `'USERNAME_ALREADY_REGISTERED'` → `'USERNAME_ALREADY_TAKEN'`, `'DUPLICATE_LICENSE_KEY_HASH'` → `'DUPLICATE_LICENSE'`.
  - Added empty/whitespace short-circuit (`if (!clean) return null;`) to `getMemberByEmail()` and `getMemberByUsername()`.
  - Added single active `MASTER` guard inside `reactivateMember()` (parity with `fef_reactivate_member`).
- [src/lib/licensing/license-service.ts](file:///E:/GitHub/fef-cortex-recovery/src/lib/licensing/license-service.ts)
  - Updated license key collision retry check to handle `'DUPLICATE_LICENSE'` (and keep compatibility with `'DUPLICATE_LICENSE_KEY_HASH'`).
- [supabase/migrations/001_fef_licensing.sql](file:///E:/GitHub/fef-cortex-recovery/supabase/migrations/001_fef_licensing.sql)
  - Added DB-level normalization `CHECK` constraints `chk_member_email_normalized` and `chk_member_username_normalized` guaranteeing exact `.eq()` lookups match normalized lowercase values.
  - Added `LICENSE_ALREADY_ASSIGNED` pre-check in `fef_create_member_with_license` (matching `json-repository.ts`).
  - Added 3 atomic `SECURITY DEFINER` RPCs (total **10** RPCs): `fef_create_license`, `fef_reactivate_member`, `fef_update_member_password`.
  - Applied `REVOKE EXECUTE ... FROM PUBLIC, anon, authenticated` and `GRANT EXECUTE ... TO service_role` to all 10 RPCs.
- [docs/phase-8b-license-storage-migration-guide.md](file:///E:/GitHub/fef-cortex-recovery/docs/phase-8b-license-storage-migration-guide.md)
  - Updated Section 2 with explicit **Option A (Docker Desktop + local Supabase)** and **Option B (native PostgreSQL 15+)** instructions, verification of all **10** RPCs, normalized `CHECK` constraints, and `.gitignore` `/storage/` anchor.

### Created
- [scripts/test-phase8d-repository-hardening.ts](file:///E:/GitHub/fef-cortex-recovery/scripts/test-phase8d-repository-hardening.ts) — 9 regression tests covering wildcard inputs, `23505` constraint mapping (including Postgres functional-index text format), mocked RPC routing, JSON error-code parity, `MASTER` reactivation guard, SQL RPC security invariants, and `GLOBAL_READ_ONLY_LOCK`.

---

## 2. Mutation Path Atomic Audit Log Matrix

| Repository Method | Postgres Path | Audit Event | Atomic With Mutation? | Status |
|---|---|---|---|---|
| `createLicense` | `rpc('fef_create_license')` | `CREATE` | **YES** (upgraded in 8D) | Static/Mock **PASS**; Live DB `NOT_VERIFIED` |
| `createMemberWithLicenseAtomic` | `rpc('fef_create_member_with_license')` | `CREATE` + `MEMBER_CREATE` | **YES** | Static/Mock **PASS**; Live DB `NOT_VERIFIED` |
| `assignLicenseAtomic` | `rpc('fef_assign_license')` | `ASSIGN_LICENSE` | **YES** | Static **PASS**; Live DB `NOT_VERIFIED` |
| `activateLicenseAtomic` | `rpc('fef_activate_license')` | `ACTIVATE` / `EXPIRE` | **YES** | Static **PASS**; Live DB `NOT_VERIFIED` |
| `validateLicenseAtomic` | `rpc('fef_validate_license')` | `VALIDATE` / `EXPIRE` | **YES** | Static **PASS**; Live DB `NOT_VERIFIED` |
| `setLicenseStatus` | `rpc('fef_set_license_status')` | `SUSPEND` / `REVOKE` / `REACTIVATE` | **YES** | Static **PASS**; Live DB `NOT_VERIFIED` |
| `resetDeviceBinding` | `rpc('fef_reset_device_binding')` | `DEVICE_RESET` | **YES** | Static **PASS**; Live DB `NOT_VERIFIED` |
| `suspendMemberWithLicenseAtomic` | `rpc('fef_suspend_member_with_license')` | `SUSPEND` + `MEMBER_SUSPEND` | **YES** | Static **PASS**; Live DB `NOT_VERIFIED` |
| `reactivateMember` | `rpc('fef_reactivate_member')` | `MEMBER_REACTIVATE` | **YES** (upgraded in 8D) | Static/Mock **PASS**; Live DB `NOT_VERIFIED` |
| `updateMemberPassword` | `rpc('fef_update_member_password')` | `PASSWORD_RESET` / `PASSWORD_CHANGE` | **YES** (upgraded in 8D) | Static/Mock **PASS**; Live DB `NOT_VERIFIED` |
| `updateLastLogin` | Direct `.update()` | None (high-frequency login timestamp) | N/A | Intentional |
| `deleteMember` | Direct `.delete()` | None (no `MEMBER_DELETE` enum event yet) | N/A | Optional follow-up |

---

## 3. Verification of All 10 `SECURITY DEFINER` RPCs (Original 7 + New 3)

Static SQL check confirms every RPC in [001_fef_licensing.sql](file:///E:/GitHub/fef-cortex-recovery/supabase/migrations/001_fef_licensing.sql) has:
- `SECURITY DEFINER` with fixed `SET search_path = public, pg_temp` (**10/10**)
- `REVOKE EXECUTE ... FROM PUBLIC, anon, authenticated` (**10/10**)
- `GRANT EXECUTE ... TO service_role` (**10/10**)
- Balanced `$$` quoting and zero plaintext key/password column definitions

---

## 4. Test Execution Results

*(Note: During the first Phase 8D test run, Test 2 caught that `mapPostgresUniqueError()` didn't match PostgreSQL's real functional-index error text `Key (lower(TRIM(BOTH FROM email)))=(...)`. Fixed with regex matching both `trim(...)` and `trim(both from ...)` and re-ran cleanly.)*

| Suite | Command | Result | Status |
|---|---|---|---|
| TypeScript typecheck | `.\node_modules\.bin\tsc.cmd --noEmit` | Exit 0 (0 errors) | **PASS** |
| Phase 5 security tests | `.\node_modules\.bin\sucrase-node.cmd scripts/test-phase5-security-remediation.ts` | `18 PASSED, 0 FAILED` | **PASS** |
| Connectivity anti-flap | `.\node_modules\.bin\sucrase-node.cmd scripts/test-connectivity-anti-flap.ts` | `87 PASSED, 0 FAILED` | **PASS** |
| Truthfulness hardening | `node scripts/test-truthfulness-hardening.js` | `35/35 PASSED` | **PASS** |
| Phase 8B repository tests | `.\node_modules\.bin\sucrase-node.cmd scripts/test-phase8b-durable-license-storage.ts` | `13/13 blocks PASSED, 0 FAILED` | **PASS** |
| Phase 8D regression tests | `.\node_modules\.bin\sucrase-node.cmd scripts/test-phase8d-repository-hardening.ts` | `9 PASSED, 0 FAILED` | **PASS** |
| Live MT5 bridge status | `GET http://127.0.0.1:5556/api/status` | `mt5Connected: true`, `operatingMode: "READ_ONLY"`, `diagnosticReason: "LIVE_TELEMETRY_ACTIVE"`, `quotesAvailable: 27`, `heartbeatCount: 1733`, `heartbeatAgeMs: 278` | **PASS** |
| Execution lock check | `POST http://127.0.0.1:3000/api/bridge/mt5` (`PLACE_ORDER`, `humanApproved: true`, `tradeMode: "DEMO"`) | HTTP `403` `GLOBAL_READ_ONLY_LOCK` | **PASS** |

---

## 5. Remaining Database-Level Checks (`NOT_VERIFIED`)

Because Docker Desktop, Supabase CLI, and PostgreSQL are not installed on this host (and were not installed per safety rules), the following remain **`NOT_VERIFIED`** until an isolated local PostgreSQL 15+ / Supabase database is available:
- Executing `supabase/migrations/001_fef_licensing.sql` cleanly against a live PostgreSQL 15+ engine.
- Verifying `anon` and `authenticated` JWTs receive permission denied on all 3 tables and all 10 RPCs.
- Running real concurrent row-locking tests (`fef_activate_license`, `fef_create_member_with_license`, `fef_reactivate_member` with two active `MASTER` attempts).
- Verifying `23505` constraint violation rollback leaves zero orphaned `fef_licenses` rows.
- Verifying `trg_fef_audit_immutable` rejects `UPDATE` and `DELETE` on `fef_license_audit_log`.
- Verifying `chk_member_email_normalized` and `chk_member_username_normalized` reject mixed-case/untrimmed rows.
- Verifying `REVOKED` → `ACTIVE` admin policy decision with owner.

*(Optional follow-up noted: add a `MEMBER_DELETE` audit event + RPC if member deletion is ever exposed beyond test cleanup.)*

---

**Final State:** `LIVE_TELEMETRY_VERIFIED_EXECUTION_LOCKED`
