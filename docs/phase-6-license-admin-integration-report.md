# FEF CORTEX — Phase 6: License Admin Integration Report

- **Workspace:** `E:\GitHub\fef-cortex-recovery`
- **Branch:** `recovery-v122-agents`
- **Audit / Verification Mode:** Read-only inspection + isolated temp-dir lifecycle tests + live fail-closed HTTP probes. Zero real licenses, members, secrets, or activation files were created. Zero source files were modified in Phase 6.
- **Live MT5 Telemetry Preserved:** **YES** (`mt5Connected: true`, `terminalConnected: true`, `eaHeartbeatFresh: true`, `liveQuotesAvailable: true`, `operatingMode: "READ_ONLY"`, `diagnosticReason: "LIVE_TELEMETRY_ACTIVE"`, `state: "CONNECTED_READ_ONLY"`, `heartbeatCount: 867`, `quotesAvailable: 27`).
- **Broker Orders / Execution Unlocked:** **NO** (`POST /api/bridge/mt5` `PLACE_ORDER` returned HTTP `403` `GLOBAL_READ_ONLY_LOCK`).
- **Final State:** `LIVE_TELEMETRY_VERIFIED_EXECUTION_LOCKED`

---

## 1. Located License Admin Architecture

| Component | Path | Purpose |
| --- | --- | --- |
| **License Admin UI** | `src/app/admin/members/page.tsx` | Master Console (`/admin/members`), gated by `<MemberAccessGuard requireMaster={true}>`. Exposes `LIST_MEMBERS`, `CREATE_MEMBER` (with `autoCreateLicense`), `RESET_DEVICE`, `SUSPEND_MEMBER`, `REACTIVATE_MEMBER`, `RESET_MEMBER_PASSWORD`. |
| **Member Portal UI** | `src/app/member/page.tsx` | Member status, device binding (`AUTHORIZE THIS COMPUTER (1/1)`), connector download, and link to `/admin/members` for Master. |
| **License Activation Modal** | `src/components/common/LicenseActivationModal.tsx` | Prompts for `FEF-XXXX-XXXX-XXXX-XXXX` key and posts `{ action: 'ACTIVATE', licenseKey }` to `/api/license/status`. |
| **Admin API Route** | `src/app/api/license/admin/route.ts` | `GET` (list licenses) and `POST` (`CREATE`, `SUSPEND`, `REVOKE`, `ACTIVATE`, `RESET_DEVICE`, `CREATE_MEMBER`, `ASSIGN_LICENSE`, `SUSPEND_MEMBER`, `REACTIVATE_MEMBER`, `RESET_MEMBER_PASSWORD`, `LIST_MEMBERS`, `BOOTSTRAP_MASTER`). |
| **Device Status / Activation API** | `src/app/api/license/status/route.ts` | `GET` (current device status) and `POST` (`ACTIVATE` / `DEACTIVATE`). |
| **Member Auth API** | `src/app/api/auth/member/route.ts` | `GET` (session + device status) and `POST` (`LOGIN`, `LOGOUT`, `CHANGE_PASSWORD`, `AUTHORIZE_DEVICE`). |
| **Registry Storage** | `src/lib/licensing/license-store.ts` | File-backed JSON registries with atomic `.lock` + temp-file rename (`mode: 0o600`): `data/fef-licenses-registry.json`, `data/fef-members-registry.json`, `data/fef-licenses-registry.lock` (overridable via `FEF_LICENSES_STORE_FILE`, `FEF_MEMBERS_STORE_FILE`, `FEF_STORE_LOCK_FILE`). |
| **Core Service** | `src/lib/licensing/license-service.ts` | License creation (SHA-256 hash only), atomic activation, validation, suspension, revocation, device reset, and member/master auth (`HMAC-SHA256` with `FEF_MEMBER_SALT`). |
| **Client Token Manager** | `src/lib/licensing/local-token-manager.ts` | HMAC-SHA256 signed local activation token (`FEF_TOKEN_SECRET`). Stored in macOS Keychain or `%USERPROFILE%\.fef-cortex-activation.json`. |
| **Device Fingerprinting** | `src/lib/licensing/device-identity.ts` | HMAC-SHA256 salted fingerprint (`FEF_DEVICE_SALT`), raw hardware ID never exposed. |
| **Owner CLI Scripts** | `scripts/cortex-master-create.js`, `scripts/cortex-master-reset-password.js` | Interactive `npm run cortex:master:create` / `npm run cortex:master:reset-password` CLIs (note: do **not** auto-load `.env.local`). |

---

## 2. Admin Access Mechanism (Verified After Phase 5)

`src/app/api/license/admin/route.ts` (`isAuthorized()`) supports two owner-only authentication paths:

1. **Admin API Key Header:** `Authorization: Bearer <FEF_ADMIN_API_KEY>` or `x-admin-key: <FEF_ADMIN_API_KEY>`.
   - Uses `resolveStrongSecret('FEF_ADMIN_API_KEY', { minLength: 32 })` + length-safe `timingSafeStringEqual()`.
   - Fails closed if `FEF_ADMIN_API_KEY` is missing, shorter than 32 chars, or matches a forbidden default (such as retired `'fef_admin_secret_key_v1'`).
2. **Master Session Cookie (used by `/admin/members` UI):** `fef_member_session` HTTP-only cookie.
   - Verified with `verifySessionToken()` (requires `FEF_SESSION_SECRET` ≥ 32 chars, fails closed otherwise).
   - Looks up the member record in `licenseStore` and strictly requires `role === 'MASTER'` and `status === 'ACTIVE'`.

**Live Probes Confirmed:**
- `GET /api/license/admin` (no header) → **HTTP `401`**
- `GET /api/license/admin` (old default `'fef_admin_secret_key_v1'`) → **HTTP `401`**
- `GET /api/license/admin` (random invalid key) → **HTTP `401`**
- `GET /admin/members` → **HTTP `200`** (renders `<MemberAccessGuard requireMaster={true}>`)

---

## 3. Required Configuration (Local `.env.local` Currently Absent)

`.env.local` does **not** exist yet (`Test-Path .env.local` = `False`). Before creating the Master account or activating any license, configure `.env.local` (server-side only, never committed, never prefixed with `NEXT_PUBLIC_`):

| Variable | Min Length | Purpose |
| --- | --- | --- |
| `FEF_ADMIN_API_KEY` | 32 chars | Authenticates `GET/POST /api/license/admin` and Telegram admin endpoints via API key. |
| `FEF_SESSION_SECRET` | 32 chars | Signs/verifies `fef_member_session` HTTP-only cookies. |
| `FEF_TOKEN_SECRET` | 32 chars | Signs/verifies local activation tokens (`%USERPROFILE%\.fef-cortex-activation.json`). |
| `FEF_DEVICE_SALT` | 16 chars | HMAC salt for single-device hardware fingerprint binding. |
| `FEF_MEMBER_SALT` | 16 chars | HMAC salt for Member/Master password hashing (must match when running CLI scripts AND Next.js server). |

Optional Risk Guardian account pins: `FEF_PINNED_BROKER`, `FEF_PINNED_SERVER`, `FEF_PINNED_ACCOUNT_LOGIN`.

> **Important CLI Note:** `scripts/cortex-master-create.js` and `scripts/cortex-master-reset-password.js` do **not** auto-load `.env.local`. Export `FEF_MEMBER_SALT` in the same PowerShell session before running `npm.cmd run cortex:master:create`, using the **exact same value** stored in `.env.local`.

---

## 4. License Creation, Activation & Safety Separation

- **Creation (`licenseService.createLicense`):** Generates random `FEF-XXXX-XXXX-XXXX-XXXX` key (Crockford-like Base32 excluding `I`/`O`), computes SHA-256 hash, persists **only** the hash + 8-char prefix (`FEF-XXXX`) + status + optional `expiresAt`. Plaintext key is returned once and never stored on disk.
- **Activation (`licenseService.activate` / `POST /api/license/status`):** Normalizes key, hashes it, runs `licenseStore.atomicActivate()` under file lock:
  - Rejects unknown, `SUSPENDED`, `REVOKED`, or `EXPIRED` keys.
  - Enforces `maxDevices = 1` atomically: first device binds `activatedDeviceHash`; any second device is rejected with `LICENSE_ALREADY_ACTIVATED_ON_ANOTHER_DEVICE`.
  - Returns an HMAC-SHA256-signed `ActivationTokenPayload` saved locally.
- **Safety Separation Confirmed:**
  - License activation does **not** issue a Member session cookie.
  - An activation token cannot pass `verifySessionToken()`.
  - Even with both a valid Master session AND active license, `MT5_ORDER_TRANSPORT_ENABLED = false` (`GLOBAL_READ_ONLY_LOCK`) keeps all MT5 order execution strictly blocked (`POST /api/bridge/mt5` → HTTP `403`).

---

## 5. `PASS` / `FAIL` / `NOT VERIFIED` Verification Matrix

| Check | Status | Evidence |
| --- | --- | --- |
| License Admin UI (`/admin/members`) located & loads | `PASS` | `src/app/admin/members/page.tsx` returned HTTP `200`, guarded by `requireMaster={true}`. |
| Admin API fails closed (no header / old default / invalid key) | `PASS` | All 3 live probes returned HTTP `401`. |
| License creation stores hash only (never plaintext) | `PASS` | Verified in isolated temp-dir test (`diskRaw.includes(created.licenseKey) === false`). |
| Device binding (1/1 slot) & replay protection | `PASS` | Device A accepted; Device B rejected `LICENSE_ALREADY_ACTIVATED_ON_ANOTHER_DEVICE`; Device A token on Device B rejected `LICENSE_DEVICE_MISMATCH`. |
| Suspend / reactivate / revoke lifecycle | `PASS` | `LICENSE_SUSPENDED`, re-validates on reactivate, `LICENSE_REVOKED`. |
| Device reset migration workflow | `PASS` | `resetDeviceActivation()` allowed Device B binding and invalidated Device A. |
| Expiry enforcement | `PASS` | Expired license (`expiresInDays: -1`) rejected `LICENSE_EXPIRED`. |
| License cannot bypass Member auth or `GLOBAL_READ_ONLY_LOCK` | `PASS` | `verifySessionToken(activationSig)` is `false`; `isMt5OrderTransportAllowed()` is `false`; live `PLACE_ORDER` returned HTTP `403`. |
| Real registries & activation file untouched | `PASS` | `data/fef-licenses-registry.json`, `data/fef-members-registry.json`, and `%USERPROFILE%\.fef-cortex-activation.json` all remain `False`. |
| Live MT5 telemetry preserved in `READ_ONLY` | `PASS` | `mt5Connected: true`, `operatingMode: "READ_ONLY"`, `heartbeatCount: 867`, `quotesAvailable: 27`, `LIVE_TELEMETRY_ACTIVE`. |
| Direct license `REVOKE`/`SUSPEND`/`CREATE` buttons in `/admin/members` UI | `NOT VERIFIED` / Gap | UI currently exposes `CREATE_MEMBER` (auto-creates license), `RESET_DEVICE`, `SUSPEND_MEMBER`/`REACTIVATE_MEMBER`, `RESET_MEMBER_PASSWORD`. Direct license-level `REVOKE`/`SUSPEND`/`ACTIVATE`/`CREATE` are API-only on `/api/license/admin`. |
| Legacy `scripts/cortex-master-provision-production.js` secret hygiene | `FAIL` (Non-Runtime Script) | Line 24 still contains fallback `'FEF_CORTEX_MEMBER_AUTH_SALT_V1'`. Do not use for local setup without remediating that script. |
| `POST /api/license/status` CSRF/rate limiting | `FAIL` (Low — Deferred P2) | Still lacks rate limiting / origin guard. |
| `POST /api/license/admin` with real `.env.local` + live Master session | `NOT VERIFIED` | Deferred until owner configures `.env.local` and bootstraps Master account. |
| Live MT5 order execution | `NOT VERIFIED` (Intentionally Locked) | Prohibited; `READ_ONLY` remains enforced. |

---

## 6. Minor Notes for Owner Awareness

- `src/app/admin/members/page.tsx` line 183 (`copyLoginDetails`) hardcodes `https://app.feftradingsolutions.com` in the clipboard template.
- `scripts/cortex-master-provision-production.js` targets Vercel production env vars and retains the old salt fallback on line 24 — avoid running it during local Windows setup.
- On Windows, `%USERPROFILE%\.fef-cortex-activation.json` is stored as base64 JSON with POSIX `mode: 0o600` (which does not set Windows ACLs).

---

## 7. Next Steps for Owner-Controlled License Activation (Keeps `READ_ONLY` Active)

1. **Create `.env.local`** in `E:\GitHub\fef-cortex-recovery` with 5 unique random secrets (copy structure from `.env.example`; never share or commit them). You can generate them locally in PowerShell via:
   ```powershell
   node -e "const c=require('crypto'); for (const k of ['FEF_ADMIN_API_KEY','FEF_SESSION_SECRET','FEF_TOKEN_SECRET','FEF_DEVICE_SALT','FEF_MEMBER_SALT']) console.log(k+'='+c.randomBytes(32).toString('hex'));"
   ```
2. **Restart the Next.js dev server** (`127.0.0.1:3000`) so it loads `.env.local` (leave the MT5 bridge `:5556` and connector running untouched).
3. **Bootstrap your owner `MASTER` account** (in PowerShell, loading `FEF_MEMBER_SALT` from `.env.local` first without printing it):
   ```powershell
   $saltLine = Get-Content .env.local | Where-Object { $_ -match '^FEF_MEMBER_SALT=' } | Select-Object -First 1
   $env:FEF_MEMBER_SALT = ($saltLine -replace '^FEF_MEMBER_SALT=','').Trim().Trim('"').Trim("'")
   npm.cmd run cortex:master:create
   Remove-Item Env:FEF_MEMBER_SALT
   ```
4. **Sign in via `/member`** using your Master username/email and password. `MasterTopNav` will transition from `LICENSE: REQUIRED` to `MASTER: ACTIVE` (exempt from community license).
5. **Manage community licenses via `/admin/members`** (or via `POST /api/license/admin` with `Authorization: Bearer <FEF_ADMIN_API_KEY>` or your Master cookie) to create/assign/reset/revoke licenses.
6. **Confirm execution stays locked:** `http://127.0.0.1:5556/api/status` continues reporting `operatingMode: "READ_ONLY"`, and all cockpit execution buttons remain disabled displaying `READ ONLY — ORDER EXECUTION BLOCKED`.
