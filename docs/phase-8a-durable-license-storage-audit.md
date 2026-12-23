# FEF CORTEX — Phase 8A: Durable License Storage & Production Security Hardening Audit

- **Workspace:** `E:\GitHub\fef-cortex-recovery`
- **Branch:** `recovery-v122-agents`
- **Audit Mode:** **Strict Read-Only** — Zero source files edited; zero accounts, licenses, secrets, or DB writes; zero deployments or pushes.
- **Live Local MT5 Telemetry Preserved:** **YES** (`mt5Connected: true`, `terminalConnected: true`, `eaHeartbeatFresh: true`, `liveQuotesAvailable: true`, `operatingMode: "READ_ONLY"`, `diagnosticReason: "LIVE_TELEMETRY_ACTIVE"`, `state: "CONNECTED_READ_ONLY"`, `heartbeatCount: 1286`, `quotesAvailable: 27`).
- **Execution Lock:** `GLOBAL_READ_ONLY_LOCK` active (`MT5_ORDER_TRANSPORT_ENABLED = false`).
- **Final State:** `LIVE_TELEMETRY_VERIFIED_EXECUTION_LOCKED`

---

## 1. Current Architecture & Every Read/Write Path

All licensing and member persistence goes through a single synchronous singleton `licenseStore` (`src/lib/licensing/license-store.ts`), wrapped by synchronous `licenseService` (`src/lib/licensing/license-service.ts`).

### Storage Backend
- `data/fef-licenses-registry.json` (`FEF_LICENSES_STORE_FILE`)
- `data/fef-members-registry.json` (`FEF_MEMBERS_STORE_FILE`)
- `data/fef-licenses-registry.lock` (`FEF_STORE_LOCK_FILE`)
- **Current local state:** `data/` does **not** exist in this workspace.
- **Serverless env override:** `MASTER` account is re-hydrated in memory on every `loadFromDisk()` from `FEF_MASTER_EMAIL`, `FEF_MASTER_PASSWORD_HASH`, `FEF_MASTER_USERNAME`, `FEF_MASTER_NAME`, `FEF_MASTER_ID`.

### Complete Caller Inventory

| Layer | File | Access Type |
| --- | --- | --- |
| Core Service | `src/lib/licensing/license-service.ts` | All reads/writes into `licenseStore` (all **synchronous**) |
| Client Controller | `src/lib/licensing/client-license-controller.ts` | `licenseService.validate`, `licenseService.activate` |
| Admin API | `src/app/api/license/admin/route.ts` | `licenseService.*` + direct `licenseStore.getAllMembers()`, `licenseStore.getByLicenseId()` (`LIST_MEMBERS`) |
| License Status API | `src/app/api/license/status/route.ts` | Indirect via `clientLicenseController` |
| Member Auth API | `src/app/api/auth/member/route.ts` | `getMemberById`, `getLicenseForMember`, `authenticateMember`, `changeMemberPassword`, `authorizeMemberDevice` |
| Connector Download API | `src/app/api/downloads/connector/route.ts` | `getMemberById` |
| Remote Execute API | `src/app/api/remote-mt5/execute/route.ts` | `getMemberById` |
| Telegram Admin Auth | `src/lib/telegram/telegram-auth.ts` | `getMemberById` |
| CLI & Tests (11 scripts) | `cortex-master-create.js`, `cortex-master-reset-password.js`, `test-e2e-connector-download.ts`, `test-env-master-auth.{js,ts}`, `test-master-credential-bootstrap.js`, `test-member-access-architecture.js`, `test-member-download-repair.ts`, `test-phase5-security-remediation.ts`, `test-single-device-licensing.js`, `verify-master-header-cdp.js` | Direct or via `licenseService` |

> **Migration Impact:** Because every `licenseStore` and `licenseService` method is synchronous, migrating to Supabase PostgreSQL requires introducing an **async repository interface** (`Promise<T>`) and updating the 6 `src/` callers (plus `license-store` / `license-service` / CLI scripts / licensing tests) to `await`.

---

## 2. Production Persistence Findings

1. **Hosted production (`Vercel` / read-only serverless) silently drops registry writes.**
   - In `saveToDisk()` (`license-store.ts:147–151`), `EROFS` and `EACCES` errors are caught and ignored.
   - In `withLock()` (`license-store.ts:169–173`), `EROFS` and `EACCES` skip locking and skip calling `saveToDisk()`.
   - API calls return HTTP `200 { success: true }` while mutating only that serverless instance's `inMemoryCache`.
2. **Only `MASTER` survives cold starts** because `loadFromDisk()` re-hydrates it from `FEF_MASTER_*` environment variables.
3. **Normal customer accounts and licenses created via `https://app.feftradingsolutions.com/admin/members` are NOT durable** on serverless hosting — they disappear on cold start/redeploy and diverge across concurrent instances.
4. **Separate note on telemetry storage:** `src/lib/telemetry/telemetry-repository.ts` uses Upstash Redis REST (`KV_REST_API_URL` / `KV_REST_API_TOKEN`) for short-TTL telemetry (10s–60s quotes/heartbeats/nonces) — **not** suitable as the primary relational store for members/licenses/audit logs.

---

## 3. Supabase Readiness Assessment

| Check | Status | Finding |
| --- | --- | --- |
| `@supabase/supabase-js` dependency | `PRESENT` | Version `2.39.4` already listed in `package.json` (and installed in `node_modules`). |
| Supabase client helper in `src/` | `NOT PRESENT` | Zero imports or initializers anywhere in `src/`. |
| SQL schema / migrations in repo | `NOT PRESENT` | Zero `.sql` or migration files exist in the repository. |
| `vercel.json` configuration | `NOT PRESENT` | None in repo root. |
| Supabase env vars referenced / set | `UNSET` | `SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `DATABASE_URL`, `POSTGRES_URL` are all unset locally and unreferenced in `src/`. |

**Conclusion:** Only the npm package is installed. Server-only Supabase setup (project creation, `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` server-only env vars, SQL migration, RLS policies, and async repository adapter) must be provisioned from scratch.

---

## 4. Concurrency, Atomicity & Race-Condition Risks in Current JSON Store

| Risk | Location | Impact |
| --- | --- | --- |
| Event-loop-blocking busy-wait lock (`50 × 10ms`) | `license-store.ts:161–179` | Blocks Node.js thread; after 50 retries **proceeds without acquiring the lock**, risking lost updates / corruption. |
| No stale-lock recovery | `license-store.ts:166` | Process crash leaves `data/fef-licenses-registry.lock` indefinitely until manual removal. |
| Two sequential file renames | `license-store.ts:139–146` | Crash between license file rename and member file rename leaves orphaned licenses or dangling `assignedLicenseId`. |
| Non-transactional `CREATE_MEMBER` + `autoCreateLicense` | `admin/route.ts:136–142` | If `registerMember()` throws (duplicate email/username), an orphaned license record remains persisted. |
| Unpersisted `lastValidatedAt` | `license-service.ts:153` | Mutated only in memory; overwritten on next `loadFromDisk()`. |
| Read-modify-write races across serverless instances | `license-store.ts` | Two concurrent activations on different machines can both claim `0/1` → `1/1` in separate container memories. |
| Duplicate key collision throws instead of retrying | `license-service.ts:206` | Throws on `keyHashIndex.has()` instead of retrying generation. |
| In-memory login rate limiter | `auth/member/route.ts:13` | `loginAttemptMap` resets on cold start and is not shared across instances. |

---

## 5. Recommended Durable PostgreSQL (Supabase) Schema

Server-side access **only** via `SUPABASE_SERVICE_ROLE_KEY` (never expose service role key in client bundles or `NEXT_PUBLIC_*`). Enable **Row Level Security (RLS)** on all tables with zero public policies (deny-by-default for `anon`/`authenticated`).

### Table 1: `fef_licenses`
```sql
CREATE TABLE fef_licenses (
  license_id             TEXT PRIMARY KEY,
  license_key_hash       TEXT NOT NULL UNIQUE,
  license_key_prefix     TEXT NOT NULL,
  status                 TEXT NOT NULL CHECK (status IN ('ACTIVE', 'SUSPENDED', 'REVOKED', 'EXPIRED')),
  max_devices            INTEGER NOT NULL DEFAULT 1 CHECK (max_devices = 1),
  activated_device_hash  TEXT,
  activated_at           TIMESTAMPTZ,
  last_validated_at      TIMESTAMPTZ,
  customer_name          TEXT,
  customer_email         TEXT,
  expires_at             TIMESTAMPTZ,
  notes                  TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_fef_licenses_status ON fef_licenses (status);
CREATE INDEX idx_fef_licenses_device ON fef_licenses (activated_device_hash) WHERE activated_device_hash IS NOT NULL;
CREATE INDEX idx_fef_licenses_expires ON fef_licenses (expires_at) WHERE expires_at IS NOT NULL;
```

### Table 2: `fef_members`
```sql
CREATE TABLE fef_members (
  member_id             TEXT PRIMARY KEY,
  email                 TEXT NOT NULL,
  username              TEXT,
  password_hash         TEXT NOT NULL,
  name                  TEXT NOT NULL,
  role                  TEXT NOT NULL CHECK (role IN ('MASTER', 'MEMBER')),
  status                TEXT NOT NULL CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  must_change_password  BOOLEAN NOT NULL DEFAULT FALSE,
  assigned_license_id   TEXT REFERENCES fef_licenses (license_id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at         TIMESTAMPTZ,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT master_has_no_license CHECK (role <> 'MASTER' OR assigned_license_id IS NULL)
);

-- Case-insensitive uniqueness
CREATE UNIQUE INDEX uq_fef_members_email_lower ON fef_members (LOWER(email));
CREATE UNIQUE INDEX uq_fef_members_username_lower ON fef_members (LOWER(username)) WHERE username IS NOT NULL;
-- Enforce single active MASTER account at database level
CREATE UNIQUE INDEX uq_fef_members_single_active_master ON fef_members (role) WHERE role = 'MASTER' AND status = 'ACTIVE';
-- Enforce 1 license -> at most 1 member
CREATE UNIQUE INDEX uq_fef_members_assigned_license ON fef_members (assigned_license_id) WHERE assigned_license_id IS NOT NULL;
```

### Table 3: `fef_license_audit_log` (Append-Only)
```sql
CREATE TABLE fef_license_audit_log (
  id              BIGSERIAL PRIMARY KEY,
  event_type      TEXT NOT NULL, -- LICENSE_CREATED, ACTIVATED, VALIDATED, DEVICE_RESET, SUSPENDED, REVOKED, REACTIVATED, MEMBER_CREATED, MEMBER_SUSPENDED, MEMBER_REACTIVATED, PASSWORD_RESET, LOGIN_OK, LOGIN_FAIL
  actor_member_id TEXT,
  actor_type      TEXT NOT NULL CHECK (actor_type IN ('MASTER', 'ADMIN_API_KEY', 'MEMBER', 'SYSTEM')),
  target_member_id  TEXT,
  target_license_id TEXT,
  device_hash_prefix TEXT,       -- First 8 chars only; never full secrets/keys
  reason          TEXT,
  metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_fef_audit_created ON fef_license_audit_log (created_at DESC);
CREATE INDEX idx_fef_audit_license ON fef_license_audit_log (target_license_id) WHERE target_license_id IS NOT NULL;
CREATE INDEX idx_fef_audit_member ON fef_license_audit_log (target_member_id) WHERE target_member_id IS NOT NULL;
```

### Atomic SQL RPC Functions (Race-Free Transactions)
1. **`activate_license_atomic(p_key_hash TEXT, p_device_hash TEXT)`:**
   - Single `SELECT ... FROM fef_licenses WHERE license_key_hash = p_key_hash FOR UPDATE`.
   - Rejects missing (`LICENSE_INVALID`), non-`ACTIVE`, or `expires_at <= NOW()` (updates status to `'EXPIRED'`).
   - If `activated_device_hash IS NULL`, binds atomically; if equal to `p_device_hash`, updates `last_validated_at`; otherwise rejects `LICENSE_ALREADY_ACTIVATED_ON_ANOTHER_DEVICE`.
   - Writes `fef_license_audit_log` row inside the **same transaction**.
2. **`create_member_with_license_atomic(...)`:**
   - Inserts `fef_licenses` (when `auto_create_license = true`) and `fef_members` in one transaction — eliminates orphaned licenses on duplicate email/username!
3. **`suspend_member_and_license_atomic(p_member_id TEXT, p_suspend_license BOOLEAN)`:**
   - Updates `fef_members.status = 'SUSPENDED'` and optionally `fef_licenses.status = 'SUSPENDED'` atomically so already-issued activation tokens cannot bypass suspension.
4. **Rate-limiting table or Upstash Redis counter:** Reuse `KV_REST_API_URL` / `KV_REST_API_TOKEN` (if already configured on hosted production) for distributed login/activation rate limiting instead of process-local `loginAttemptMap`.

### `MASTER` Bypass Separation (Preserved)
- `CHECK (role <> 'MASTER' OR assigned_license_id IS NULL)` guarantees at the DB layer that `MASTER` never consumes a customer license.
- Partial unique index `uq_fef_members_single_active_master` enforces exactly one active `MASTER`.
- Existing `FEF_MASTER_*` env vars remain a **recovery/bootstrap-only** fallback strictly gated by `role = 'MASTER'` — never used for normal customer licensing.

---

## 6. Production Security Gap Matrix

| Security Area | Status | Gap / Requirement |
| --- | --- | --- |
| Admin Authentication | `PASS` (local Phase 5) / `NOT VERIFIED` (hosted) | Local `admin/route.ts` fails closed without strong `FEF_ADMIN_API_KEY` or active `MASTER` cookie. Hosted prod still needs Phase 5 deployed + env vars confirmed. |
| Connector Download Auth | `FAIL` (Subtle Gap) | `src/app/api/downloads/connector/route.ts:56` trusts `verification.role === 'MASTER'` even when `member` is missing from store. Tighten to require DB/store verification for `MASTER` too (consistent with `admin/route.ts` and `telegram-auth.ts`). |
| Member Creation & Single MASTER | `FAIL` | `CREATE_MEMBER` allows `role = 'MASTER'` via `registerMember()`, bypassing `createMasterAccount()`. Fix in app + enforce via DB partial unique index. |
| License Assignment & Expiry | `FAIL` | No UI controls for `expiresInDays`, `CREATE`, or `ASSIGN_LICENSE`. |
| License Activation & Device Binding | `PASS` (logic) / `FAIL` (hosted durability) | Atomic in single-process JSON; must move to Postgres `FOR UPDATE` RPC for multi-instance safety. |
| Suspend / Reactivate / Revoke | `PASS` (API) / `FAIL` (UI + linked behavior) | `SUSPEND_MEMBER` does not suspend linked license; license-level `SUSPEND`/`REVOKE`/`ACTIVATE` missing from UI. |
| `lastValidatedAt` Persistence | `FAIL` | `licenseService.validate()` mutates in memory only. Fix inside DB update query. |
| Secret Configuration | `PASS` (local Phase 5) / `NOT VERIFIED` (hosted) | Local code fails closed; `.env.local` not yet configured; Phase 5 not yet deployed. Legacy `scripts/cortex-master-provision-production.js:24` still has old salt fallback. |
| API Rate Limiting | `FAIL` | `auth/member` uses in-memory `Map`; `license/status` has zero rate limit or origin check. Move to distributed store (Redis/KV or Postgres). |
| Serverless Runtime Compatibility | `FAIL` | Current JSON store silently drops writes on `EROFS`/`EACCES`. |

---

## 7. Migration & Rollback Strategy (Existing JSON → Supabase Postgres)

### Migration Plan (Zero Downtime, Fail-Closed)
1. **Provision & Secure Supabase:** Create dedicated Postgres project (enable PITR / daily automated backups). Store `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` **server-only** (never `NEXT_PUBLIC_`).
2. **Apply SQL Schema:** Run migrations creating `fef_licenses`, `fef_members`, `fef_license_audit_log`, RLS (deny-all public), indexes, constraints, and atomic RPC functions.
3. **Implement Repository Abstraction (`src/lib/licensing/storage/`):**
   - `types.ts`: `LicenseRepository` async interface.
   - `json-repository.ts`: preserves local file storage strictly for dev/isolated tests (`NODE_ENV !== 'production'` and explicit opt-in).
   - `supabase-repository.ts`: production durable implementation using service role key and atomic RPCs.
   - Factory selector: in production (`VERCEL === '1'` or `NODE_ENV === 'production'`), **fail closed** if `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` are missing (never silently fall back to ephemeral JSON or RAM!).
4. **Update `licenseService` & 6 `src/` Callers to `async/await`:** Including `admin/route.ts`, `member/route.ts`, `status/route.ts`, `downloads/connector/route.ts`, `remote-mt5/execute/route.ts`, `telegram-auth.ts`, `client-license-controller.ts`, and licensing CLI/test scripts.
5. **Backfill Script (Dry-Run First):** One-time idempotent CLI `scripts/migrate-licenses-json-to-supabase.js` (`--dry-run` default) that:
   - Reads existing JSON registries (if any exist — none exist locally in `E:\GitHub\fef-cortex-recovery`).
   - Validates hashes, uniqueness, `MASTER` count ≤ 1, foreign keys.
   - Upserts in a single transaction, logs counts only (never hashes/keys/passwords), and verifies row counts match.
6. **Shadow Read Verification:** Verify row counts, `MASTER` login, and admin listing against Supabase before cutting traffic over.
7. **Cutover & Lock:** Switch `FEF_LICENSE_STORAGE_MODE=supabase`, deploy Phase 5 + Phase 8 changes together, remove any accidental JSON fallback in production, and run smoke tests (admin `401` on invalid key, `MASTER` login, test member creation/activation/revoke/cleanup in a dedicated non-production test record or staging project).

### Rollback Strategy
- Keep an encrypted offline backup snapshot of any existing JSON registries taken prior to migration.
- Because the cutover uses an additive schema + explicit `FEF_LICENSE_STORAGE_MODE` flag:
  - **Code rollback:** Redeploy previous release / switch flag only if DB migration failed prior to issuing new production customer records.
  - **Data rollback:** Before any new customer records are issued on Supabase, export snapshot + restore backup. Once real customer records exist in Supabase, **prefer forward-fix + PITR restore** rather than reverting to ephemeral JSON (which would drop post-migration licenses).

### Backup & Retention Strategy
- Enable Supabase **daily automated backups + Point-in-Time Recovery (PITR)** on production.
- Retain `fef_license_audit_log` append-only (no `DELETE`/`UPDATE` grant to app role).
- Quarterly backup restore drill to a scratch staging database.

---

## 8. Phased Implementation Checklist (After Approval)

1. **Phase 8B:** Add SQL migration + atomic RPCs (`supabase/migrations/001_fef_licensing.sql`) — review only, do not apply to prod automatically.
2. **Phase 8C:** Implement `LicenseRepository` interface, `supabase-repository.ts`, `json-repository.ts` (dev/test only), and fail-closed production selector.
3. **Phase 8D:** Convert `licenseService` and all callers to `async/await`; fix `validate()` `lastValidatedAt` persistence, `downloads/connector/route.ts` `MASTER` check, single-`MASTER` guard on `CREATE_MEMBER`, `SUSPEND_MEMBER` linked-license option, and `expiresInDays` + license `SUSPEND`/`REVOKE`/`ACTIVATE`/`ASSIGN_LICENSE` UI controls in `/admin/members`.
4. **Phase 8E:** Add distributed rate limiting on `/api/auth/member` and `/api/license/status`; clean up legacy fallback in `scripts/cortex-master-provision-production.js`.
5. **Phase 8F:** Run full unit/integration tests against local/staging Postgres, then prepare owner-approved production rollout checklist.

---

## 9. Confirmation

- **No source files were edited** in Phase 8A.
- **No accounts, licenses, secrets, or database writes** were created.
- **No production deployments or git pushes** were performed.
- **Local MT5 telemetry & `GLOBAL_READ_ONLY_LOCK` remain active and unchanged** (`heartbeatCount: 1286`, `quotesAvailable: 27`, `operatingMode: "READ_ONLY"`).
- **Final State:** `LIVE_TELEMETRY_VERIFIED_EXECUTION_LOCKED`
