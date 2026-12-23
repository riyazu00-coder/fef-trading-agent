# FEF CORTEX — Phase 7: License Admin Live UI Audit

- **Workspace:** `E:\GitHub\fef-cortex-recovery`
- **Branch:** `recovery-v122-agents`
- **Audit Scope:** Read-only code inspection of the Admin Console (`https://app.feftradingsolutions.com/admin/members` source) + live local telemetry verification.
- **Changes Made:** Zero source files modified; zero accounts/licenses/secrets created; zero deployments or git pushes; zero broker orders.
- **Live Local MT5 Telemetry:** `mt5Connected: true`, `terminalConnected: true`, `eaHeartbeatFresh: true`, `liveQuotesAvailable: true`, `operatingMode: "READ_ONLY"`, `diagnosticReason: "LIVE_TELEMETRY_ACTIVE"`, `state: "CONNECTED_READ_ONLY"`, `heartbeatCount: 1210`, `quotesAvailable: 27`.
- **Final State:** `LIVE_TELEMETRY_VERIFIED_EXECUTION_LOCKED`

---

## 1. Admin UI & API Findings (`CREATE NEW MEMBER`)

Source: `src/app/admin/members/page.tsx` → `POST /api/license/admin` (`src/app/api/license/admin/route.ts`).

### Modal Behavior (`PROVISION NEW MEMBER ACCOUNT`)
- Fields:
  - `Full Name` (required)
  - `Email Address` (required)
  - `Account Role`: defaults to `MEMBER` (also allows `MASTER`)
  - Checkbox (shown when `role === 'MEMBER'`): **`Automatically generate and assign a new 1-device license key`** — defaults to **`checked` (`autoCreateLicense = true`)**.
- API call submitted:
  ```json
  {
    "action": "CREATE_MEMBER",
    "name": "...",
    "email": "...",
    "role": "MEMBER",
    "autoCreateLicense": true
  }
  ```
- Backend handler (`src/app/api/license/admin/route.ts` lines 123–164):
  1. Generates a random 12-character temporary password (`mustChangePassword: true`).
  2. When `role === 'MEMBER' && !assignedLicenseId && autoCreateLicense`, automatically calls `licenseService.createLicense({ customerName: name, customerEmail: email })`.
     - **Important:** `expiresInDays` is **not** passed → auto-created licenses have **`expiresAt: null` (lifetime)** with no expiry picker in the UI.
  3. Persists the member record with `assignedLicenseId`.
  4. Returns `{ success: true, tempPassword, licenseKey, member }` **once** in a confirmation modal with a `COPY LOGIN DETAILS` button.
- Note: If `autoCreateLicense` is unchecked, **only** the member account is created (`assignedLicenseId: null`), and the UI has **no** follow-up control to create or assign a license.

---

## 2. Member Creation vs License Creation

| Action | UI Support (`/admin/members`) | API Support (`/api/license/admin`) | Notes |
| --- | --- | --- | --- |
| `CREATE_MEMBER` (with `autoCreateLicense: true`) | **YES** (default checked) | **YES** | Creates member + lifetime 1-device license key atomically in sequence. |
| `CREATE_MEMBER` (with `autoCreateLicense: false`) | **YES** | **YES** | Creates member only (`No License`); no UI button to assign one later. |
| `LIST_MEMBERS` | **YES** | **YES** | Lists members with joined license metadata. |
| `RESET_DEVICE` | **YES** (when `deviceSlot === '1/1'`) | **YES** | Clears `activatedDeviceHash` / `activatedAt`, allows binding 1 new device. |
| `SUSPEND_MEMBER` / `REACTIVATE_MEMBER` | **YES** | **YES** | Toggles member `status` (`ACTIVE` ↔ `SUSPENDED`); blocks login only, does **not** change license `status`. |
| `RESET_MEMBER_PASSWORD` | **YES** | **YES** | Generates temporary password (`mustChangePassword: true`). |
| `CREATE` (standalone license, supports `expiresInDays`) | **NO** | **YES** | API-only (`POST /api/license/admin`). |
| `ASSIGN_LICENSE` | **NO** | **YES** | API-only. |
| `SUSPEND` (license-level) | **NO** | **YES** | API-only. |
| `REVOKE` (license-level) | **NO** | **YES** | API-only. |
| `ACTIVATE` (reactivate license) | **NO** | **YES** | API-only. |
| List all licenses (incl. unassigned) | **NO** | **YES** (`GET`) | API-only (`GET /api/license/admin`). |
| `BOOTSTRAP_MASTER` | **NO** | **YES** | API-only (requires strong non-default password after Phase 5). |

---

## 3. Supported Customer License Creation & Activation Workflow

1. **Creation:** Owner creates a member with `autoCreateLicense: true` in `/admin/members` (or calls `POST /api/license/admin` with `{ action: 'CREATE', customerName, customerEmail, expiresInDays }` for expiring licenses, then `ASSIGN_LICENSE`).
2. **Hashing & Storage:** `licenseService.createLicense()` generates `FEF-XXXX-XXXX-XXXX-XXXX`, stores **only** `SHA-256("LICENSE:" + normalizedKey)` and the 8-char prefix (`FEF-XXXX`) in `licenseStore`. Plaintext is returned once and never persisted.
3. **Member First Login & Binding:**
   - Customer logs in on `/member` with email + temp password (`mustChangePassword: true` forces password change).
   - Customer clicks **`AUTHORIZE THIS COMPUTER (1/1)`** (`POST /api/auth/member` `{ action: 'AUTHORIZE_DEVICE' }`) — or enters the key in `LicenseActivationModal` (`POST /api/license/status` `{ action: 'ACTIVATE', licenseKey }`).
   - Backend runs `licenseStore.atomicActivate(licenseKeyHash, deviceFingerprint)` (`maxDevices = 1`), signs an HMAC-SHA256 `ActivationTokenPayload` (`FEF_TOKEN_SECRET`), and stores it locally (macOS Keychain or `%USERPROFILE%\.fef-cortex-activation.json`).
4. **Ongoing Validation:**
   - Checks device fingerprint match (`LICENSE_DEVICE_MISMATCH`), server record exists (`LICENSE_INVALID`), server device binding (`LICENSE_ALREADY_ACTIVATED_ON_ANOTHER_DEVICE`), status (`LICENSE_REVOKED`, `LICENSE_SUSPENDED`), and `expiresAt` (`LICENSE_EXPIRED`).
   - Falls back to 72h offline grace only inside `catch` if server validation throws.
5. **Lifecycle Controls:**
   - `suspendLicense()` → `LICENSE_SUSPENDED`
   - `revokeLicense()` → `LICENSE_REVOKED`
   - `activateLicenseAdmin()` → `ACTIVE`
   - `resetDeviceActivation()` → clears `activatedDeviceHash` / `activatedAt` (updates `lastValidatedAt`), allowing migration to 1 new computer.
   - Note: All 12 lifecycle transitions were verified in Phase 6 using isolated temp-dir registries.

---

## 4. MASTER Bypass vs Normal Customer Licensing (Confirmed Separate)

- `MASTER` account: `role === 'MASTER'`, `assignedLicenseId: null`.
  - In `/admin/members`: renders `N/A (Bypassed)` and `Unlimited`.
  - In `GET /api/auth/member` and `MemberAccessGuard`: returns `MASTER_BYPASS` and `isDeviceAuthorized: true` without invoking `atomicActivate()`.
  - Hydrated on serverless cold starts from `FEF_MASTER_EMAIL`, `FEF_MASTER_PASSWORD_HASH`, `FEF_MASTER_USERNAME`, `FEF_MASTER_NAME`, `FEF_MASTER_ID` (`src/lib/licensing/license-store.ts:93–129`).
- Normal `MEMBER` account: `role === 'MEMBER'`, `maxDevices: 1`, `assignedLicenseId` set to a license record, mandatory password change on first login, strict single-device binding.

---

## 5. Why `Last Validated` Shows `Never`

1. **For the existing `MASTER` account — EXPECTED:** Because `MASTER` bypasses licensing, `m.license` is `null`. `src/app/admin/members/page.tsx:346–348` renders `m.license?.lastValidatedAt ? ... : 'Never'`.
2. **Code bug affecting normal `MEMBER` accounts too:** In `src/lib/licensing/license-service.ts:153`, `validate()` sets `record.lastValidatedAt = Date.now()` in memory only — it does **not** persist via `licenseStore.withLock()`. So even after a real customer validates, `Last Validated` reverts on the next `loadFromDisk()` unless triggered by `atomicActivate()` or `resetDeviceActivation()`.

---

## 6. Security & Reliability Gaps Identified

| Severity | Finding | Location |
| --- | --- | --- |
| **CRITICAL (Hosted Production)** | **Non-durable file storage on serverless hosting:** `license-store.ts` writes to local JSON files (`data/fef-licenses-registry.json`, `data/fef-members-registry.json`). On read-only serverless runtimes (`EROFS`/`EACCES`), `saveToDisk()` silently skips disk writes and keeps changes only in process memory! `MASTER` survives cold starts only because of env-var hydration; **normal customer accounts/licenses created on hosted Vercel can be lost on cold start, redeploy, or across instances.** | `src/lib/licensing/license-store.ts:137–196` |
| **HIGH (Deployment Gap)** | Phase 5 secret remediation is **local only** (not pushed/deployed to `app.feftradingsolutions.com`). Confirm all 5 secrets (`FEF_ADMIN_API_KEY`, `FEF_SESSION_SECRET`, `FEF_TOKEN_SECRET`, `FEF_DEVICE_SALT`, `FEF_MEMBER_SALT`) are explicitly configured in hosted Vercel environment variables. | Hosted environment |
| **MEDIUM** | `CREATE NEW MEMBER` modal allows selecting `role = 'MASTER'` and calls `licenseService.registerMember()` directly, bypassing `createMasterAccount()`'s single-MASTER uniqueness check. | `src/app/api/license/admin/route.ts:141` |
| **MEDIUM** | `SUSPEND_MEMBER` blocks member login but does **not** suspend the member's assigned license; an already-issued local activation token continues validating unless license-level `SUSPEND` / `REVOKE` is also called (currently missing from UI). | `src/app/api/license/admin/route.ts:175` |
| **MEDIUM** | Auto-created licenses from the UI have no expiry option (`expiresAt: null` = lifetime). | `src/app/api/license/admin/route.ts:136` |
| **LOW** | `licenseService.validate()` updates `lastValidatedAt` in memory only (not persisted). | `src/lib/licensing/license-service.ts:153` |
| **LOW** | Missing UI buttons for standalone `CREATE`, `ASSIGN_LICENSE`, `SUSPEND` (license), `REVOKE` (license), and `ACTIVATE` (license). | `src/app/admin/members/page.tsx` |
| **LOW** | `copyLoginDetails()` hardcodes `https://app.feftradingsolutions.com`. | `src/app/admin/members/page.tsx:183` |
| **LOW** | `POST /api/license/status` lacks rate limiting / origin guard. | `src/app/api/license/status/route.ts` |

---

## 7. Recommended Safest Next Action Before Creating a Real Customer Account

**Do NOT create a paying/real customer account on `https://app.feftradingsolutions.com/admin/members` until storage durability is confirmed:**

1. **First verify / migrate persistence on hosted production:** Check whether `app.feftradingsolutions.com` runs on a writable persistent disk or ephemeral/read-only serverless (Vercel). If serverless, migrate `LicenseStore` to a durable backend (e.g., Supabase Postgres, already a dependency `@supabase/supabase-js` in `package.json`) **before** issuing real customer licenses or accounts.
2. **Verify hosted secrets match Phase 5 standards** (set unique random `FEF_ADMIN_API_KEY`, `FEF_SESSION_SECRET`, `FEF_TOKEN_SECRET`, `FEF_DEVICE_SALT`, `FEF_MEMBER_SALT` in hosting env vars) before deploying Phase 5 fixes.
3. **Add missing small safeguards before onboarding customers** (in a future approved edit phase):
   - Persist `lastValidatedAt` in `licenseService.validate()`.
   - Add UI expiry picker (`expiresInDays`) and standalone license `REVOKE` / `SUSPEND` / `ASSIGN_LICENSE` actions in `/admin/members`.
   - Also suspend/revoke the linked license when `SUSPEND_MEMBER` runs (or show both statuses clearly).
   - Restrict `CREATE_MEMBER` from creating duplicate `MASTER` accounts.
4. **Keep local MT5 environment unchanged:** `LIVE_TELEMETRY_VERIFIED_EXECUTION_LOCKED` remains active (`READ_ONLY`, `MT5_ORDER_TRANSPORT_ENABLED=false`, zero broker orders).
