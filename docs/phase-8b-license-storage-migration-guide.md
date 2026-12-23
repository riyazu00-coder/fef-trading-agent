# FEF CORTEX — Phase 8B: Durable License Storage Migration & Rollback Guide

> **Safety Notice:** This guide documents a **local / staging** procedure only. **No production migration has been performed**, and no production data or secrets should be imported automatically.

---

## 1. Existing JSON Registry Format

Legacy local registries reside under `data/` (overridable via `FEF_LICENSES_STORE_FILE`, `FEF_MEMBERS_STORE_FILE`, `FEF_AUDIT_STORE_FILE`):

### `data/fef-licenses-registry.json`
Array of `LicenseRecord`:
- `licenseId` (string — legacy `lic_<hex>` or UUID; convert non-UUID IDs via deterministic UUIDv5/mapping table during import)
- `licenseKeyHash` (64-char lowercase hex SHA-256 of `"LICENSE:" + normalizedKey`)
- `licenseKeyPrefix` (`FEF-XXXX`)
- `status` (`ACTIVE` | `SUSPENDED` | `REVOKED` | `EXPIRED`)
- `maxDevices` (`1`)
- `activatedDeviceHash` (string | `null`)
- `activatedAt` (epoch ms | `null`)
- `lastValidatedAt` (epoch ms | `null`)
- `customerName`, `customerEmail`, `notes` (optional strings)
- `createdAt` (epoch ms), `expiresAt` (epoch ms | `null`)

### `data/fef-members-registry.json`
Array of `MemberRecord`:
- `memberId` (string — legacy `mem_<hex>` / `master_<hex>` or UUID)
- `email` (normalized lowercase), `username` (optional lowercase)
- `passwordHash` (HMAC-SHA256 hex using `FEF_MEMBER_SALT`)
- `name` (string)
- `role` (`MASTER` | `MEMBER`), `status` (`ACTIVE` | `SUSPENDED`)
- `mustChangePassword` (boolean)
- `assignedLicenseId` (string | `null`; MUST be `null` for `MASTER`)
- `createdAt` (epoch ms), `lastLoginAt` (epoch ms | `null`)

---

## 2. Applying the Schema Locally / to Staging

### Option A — Docker Desktop + Local Supabase Stack (Recommended)
1. Ensure Docker Desktop (WSL 2 backend) is installed and running on your machine.
2. Start an isolated local Supabase stack (never link a remote/production project for testing):
   ```powershell
   npx supabase init
   npx supabase start
   ```
3. Apply the versioned migration **only to the local PostgreSQL URL** (default `postgresql://postgres:postgres@127.0.0.1:54322/postgres`):
   ```powershell
   psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres" -f supabase/migrations/001_fef_licensing.sql
   ```
4. Retrieve the local `API URL` and `service_role` key via `npx supabase status` and supply them **locally only** (never commit or reuse in production).

### Option B — Native Local PostgreSQL 15+
1. Create an isolated local test database bound to `127.0.0.1:5432` (never point at production).
2. *(If not using Supabase)* Create test stubs for `anon`, `authenticated`, and `service_role` roles before running the migration so `REVOKE`/`GRANT` statements apply cleanly.
3. Apply the versioned migration:
   ```powershell
   psql "$LOCAL_DATABASE_URL" -f supabase/migrations/001_fef_licensing.sql
   ```

### Post-Apply Security Checks
- Confirm `anon` and `authenticated` have **zero** privileges on `fef_licenses`, `fef_members`, `fef_license_audit_log`, and all **10** `fef_*` `SECURITY DEFINER` RPC functions.
- Confirm only `service_role` can execute the 10 RPCs (`fef_create_member_with_license`, `fef_assign_license`, `fef_activate_license`, `fef_validate_license`, `fef_set_license_status`, `fef_reset_device_binding`, `fef_suspend_member_with_license`, `fef_create_license`, `fef_reactivate_member`, `fef_update_member_password`).
- Confirm `trg_fef_audit_immutable` rejects `UPDATE` and `DELETE` on `fef_license_audit_log`.
- Confirm `chk_member_email_normalized` and `chk_member_username_normalized` reject mixed-case or untrimmed values.
- Confirm `.gitignore` anchors `/storage/` so `src/lib/licensing/storage/*.ts` remain tracked in Git.

---

## 3. Safe Local Import Procedure (Dry-Run First)

1. **Back up** any existing JSON files to an encrypted offline archive and record SHA-256 checksums.
2. **Validate before import:**
   - Parse both JSON arrays strictly; fail on malformed JSON.
   - Check duplicate `LOWER(TRIM(email))`, duplicate `LOWER(TRIM(username))`, duplicate `licenseKeyHash`.
   - Confirm **at most 1** active `role = 'MASTER'` record and confirm its `assignedLicenseId` is `null`.
   - Confirm every non-null `assignedLicenseId` references an existing license and is assigned to **at most 1** member.
   - Confirm every `licenseKeyHash` matches `^[0-9a-f]{64}$` and every `licenseKeyPrefix` matches `^FEF-[A-Z0-9]{4}$`.
   - Confirm **zero** plaintext license keys (`FEF-XXXX-XXXX-XXXX-XXXX`) or plaintext passwords exist in either file.
3. **Map legacy IDs** (`mem_*`, `master_*`, `lic_*`) to UUIDs in memory, maintaining a one-to-one mapping table so `assigned_license_id` foreign keys remain exact.
4. **Execute inside a single PostgreSQL transaction** (`BEGIN ... COMMIT`, `ROLLBACK` on any constraint violation):
   - Insert `fef_licenses` first (convert epoch ms → `to_timestamp(ms / 1000.0)`).
   - Insert `fef_members` second with mapped `assigned_license_id`.
   - Append a `SYSTEM` migration audit record (counts only — zero keys, hashes, or passwords).
5. **Reconcile counts & invariants:**
   - `COUNT(*)` in `fef_licenses` and `fef_members` matches source JSON counts.
   - Active `MASTER` count `<= 1`.
   - Bound device count (`activated_device_hash IS NOT NULL`) matches source JSON.
   - Expired/suspended/revoked counts match per status.
   - Never run dual-write between JSON and PostgreSQL.

---

## 4. Cutover Strategy (When Approved for Staging / Production)

1. Provision dedicated Supabase project with **daily automated backups + Point-in-Time Recovery (PITR)**.
2. Set **server-only** environment variables (never `NEXT_PUBLIC_*`):
   - `FEF_LICENSE_STORAGE_MODE=supabase`
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_ROLE_KEY`
   - Phase 5 required secrets: `FEF_ADMIN_API_KEY`, `FEF_SESSION_SECRET`, `FEF_TOKEN_SECRET`, `FEF_DEVICE_SALT`, `FEF_MEMBER_SALT`.
3. Confirm missing DB env vars fail closed (`DB_NOT_CONFIGURED`) — zero fallback to JSON or RAM.
4. Verify `GET /api/license/admin` returns `401` without auth / with old default key.
5. Verify `MASTER` login, listing members, audit log writes, and single-device license lifecycle on a staging account.
6. Confirm `MT5_ORDER_TRANSPORT_ENABLED=false` and `GLOBAL_READ_ONLY_LOCK` remain enforced.

---

## 5. Backup & Rollback Plan

- **Pre-cutover rollback:** Keep the encrypted JSON snapshot untouched. Because the migration is additive and explicit via `FEF_LICENSE_STORAGE_MODE`, reverting the deployment before any new production customer records are written restores the prior state cleanly.
- **Post-cutover rollback:** Once real customer records exist in PostgreSQL, **do NOT revert to ephemeral JSON** (would silently drop post-migration licenses and break device bindings). Instead:
  1. Freeze admin mutations briefly.
  2. Roll forward with a fix or restore PostgreSQL via **PITR** to the verified pre-incident timestamp.
  3. Reconcile `fef_license_audit_log` against active customer bindings.
- **Audit log retention:** Append-only (`UPDATE`/`DELETE` blocked by trigger). Export encrypted archives periodically if required for compliance.
