# FEF CORTEX — Phase 5: Critical Security Remediation Report

- **Workspace:** `E:\GitHub\fef-cortex-recovery`
- **Branch:** `recovery-v122-agents`
- **Final State:** `LIVE_TELEMETRY_VERIFIED_EXECUTION_LOCKED`
- **Canonical Execution Mode:** `READ_ONLY` (`MT5_ORDER_TRANSPORT_ENABLED = false`)
- **Broker Orders Placed / Modified / Closed:** **ZERO**
- **Live Telemetry Preserved:** **YES** (`Exness Technologies Ltd` / `Exness-MT5Trial16`, `mt5Connected: true`, `eaHeartbeatFresh: true`, `liveQuotesAvailable: true`, `quotesAvailable: 27`, `heartbeatCount: 482`, `diagnosticReason: "LIVE_TELEMETRY_ACTIVE"`)
- **Execution Readiness Claimed:** **NO** — execution remains strictly locked.

---

## Files Changed (Phase 5)

### Created
- `src/lib/security/env-secrets.ts` — Centralized fail-closed secret validator and length-safe `timingSafeStringEqual()`.
- `scripts/test-phase5-security-remediation.ts` — Dedicated Phase 5 security regression suite (18 tests).
- `docs/phase-5-critical-security-remediation-report.md` — This report.

### Modified
- `.env.example` (placeholders only — zero real secrets)
- `src/app/api/license/admin/route.ts`
- `src/app/api/auth/member/route.ts`
- `src/lib/telegram/telegram-auth.ts`
- `src/lib/licensing/member-session-token.ts`
- `src/lib/licensing/local-token-manager.ts`
- `src/lib/licensing/device-identity.ts`
- `src/lib/licensing/license-service.ts`
- `src/lib/licensing/client-license-controller.ts`
- `src/lib/execution/execution-policy.ts`
- `src/lib/execution/trade-protection-validator.ts`
- `src/app/api/bridge/mt5/route.ts`
- `src/app/api/remote-mt5/execute/route.ts`
- `scripts/mt5-http-bridge-service.js`
- `mql5/Experts/FEF_HTTP_Bridge_V2.mq5`
- `src/components/cockpit/ExecutionControlCard.tsx`
- `src/components/cockpit/CurrentAiDecision.tsx`
- `src/components/cockpit/FullSmartPositionCalculator.tsx`
- `src/components/tradingview/QuickScalpDock.tsx`
- `src/components/cockpit/QuickCockpitExecutionCard.tsx`
- `scripts/test-truthfulness-hardening.js`
- `scripts/test-connectivity-anti-flap.ts`

---

## Fixes Implemented

### P0 — Critical Secret Remediation
1. Added [env-secrets.ts](file:///E:/GitHub/fef-cortex-recovery/src/lib/security/env-secrets.ts) enforcing non-empty, length-checked secrets and blocking forbidden defaults/placeholders (`fef_admin_secret_key_v1`, `FEF_CORTEX_MEMBER_SESSION_SECRET_V1`, `FEF_CORTEX_LOCAL_ACTIVATION_TOKEN_SECRET_V1`, `FEF_CORTEX_STABLE_DEVICE_SALT_V1`, `FEF_CORTEX_MEMBER_AUTH_SALT_V1`, `MasterPassword123!`, `fef_local_bridge_token_v1`, placeholder prefixes). Error messages name only the env variable, never the secret value.
2. Removed all hardcoded fallback secrets across:
   - `src/app/api/license/admin/route.ts` (`FEF_ADMIN_API_KEY`)
   - `src/lib/telegram/telegram-auth.ts` (`FEF_ADMIN_API_KEY`)
   - `src/lib/licensing/member-session-token.ts` (`FEF_SESSION_SECRET`, length-safe `timingSafeStringEqual`)
   - `src/app/api/auth/member/route.ts` (removed unused hardcoded `SESSION_SECRET`)
   - `src/lib/licensing/local-token-manager.ts` (`FEF_TOKEN_SECRET`, length-safe `timingSafeStringEqual`)
   - `src/lib/licensing/device-identity.ts` (`FEF_DEVICE_SALT`)
   - `src/lib/licensing/license-service.ts` (`FEF_MEMBER_SALT`, removed `'MasterPassword123!'` default in `bootstrapMasterAccount()`, now requires explicit email + strong non-default password)
3. Updated `client-license-controller.ts` so missing local activation tokens still return `LICENSE_REQUIRED`, and missing `FEF_DEVICE_SALT` fails closed as `LICENSE_VALIDATION_UNAVAILABLE` without throwing unhandled exceptions.
4. Updated `.env.example` with safe placeholder entries for all required secrets, bridge/terminal pinning, and Risk Guardian caps (zero real credentials).
5. **Secret Exposure Scan (no history rewrite / no external revocation performed):**
   - No `.env` / `.env.local` / `.env.production` files found in git history (`git log --all --stat -- .env .env.local .env.production`).
   - Hardcoded default literal references remain only in non-runtime documentation/admin/test scripts (see Remaining Gaps below).

### P1 — Execution API Hardening & Risk Guardian
1. **Top-level `READ_ONLY` enforcement in `POST /api/bridge/mt5`:** Returns HTTP `403` `GLOBAL_READ_ONLY_LOCK` immediately for any command in `RESTRICTED_EXECUTION_COMMANDS` when `!isMt5OrderTransportAllowed()`.
2. **Removed `isVerifiedDemoAccount` bypass:** `POST /api/bridge/mt5` no longer bypasses Member session authentication or `clientLicenseController.evaluateClientLicense()` for demo accounts.
3. **Removed caller-supplied `tradeMode` fallback:** Uses only authoritative `bridgeStatus.account?.tradeMode ?? null`.
4. **Fail-closed quote freshness:** Removed silent `try/catch {}` around quote freshness verification in `POST /api/bridge/mt5`, and updated `validateTradeProtection()` to default `requireBrokerQuote: true` (rejects missing/null `brokerQuote` with `STALE_PRICE`). Updated `POST /api/remote-mt5/execute` to fetch live broker quote and pass `requireBrokerQuote: true`.
5. **Removed silent `XAUUSD` SL rewrite:** `POST /api/bridge/mt5` no longer substitutes `calculateAutomaticStopLoss()` when SL is missing or for `XAUUSD`; missing/non-positive SL is rejected HTTP `400` `MISSING_SL`.
6. **Authoritative server-side Risk Guardian (`evaluateServerRiskGuardian()` in `execution-policy.ts`):** Enforces pinned account identity (`FEF_PINNED_BROKER`, `FEF_PINNED_SERVER`, `FEF_PINNED_ACCOUNT_LOGIN`), `0.50%` max risk per trade against verified equity, and `-2.0%` max intraday drawdown cap. Wired into both `POST /api/bridge/mt5` and `POST /api/remote-mt5/execute`.
7. **Bridge truthfulness fix:** `scripts/mt5-http-bridge-service.js` now returns `evaluateBridgeHealth().state` on `GLOBAL_READ_ONLY_LOCK` rejections instead of hardcoding `CONNECTED_READ_ONLY`.
8. **Neutralized dormant `mql5/Experts/FEF_HTTP_Bridge_V2.mq5`:** Defaulted `InpOperatingMode = V2_MODE_READ_ONLY` and removed `OrderSend()` from `PollExecutionCommands()`.
9. **Fixed stale policy comment** in `src/lib/execution/execution-policy.ts` (`READ_ONLY`, not `ARMED_WITH_CONFIRMATION`).

### P1 — UI Truthfulness & Safety
1. **`ExecutionControlCard.tsx`:** Replaced `DEMO ARMED ⚡` with `READ ONLY — ORDER EXECUTION BLOCKED` while locked.
2. **`CurrentAiDecision.tsx`:** Removed `EXECUTION: DEMO ARMED`, `SETUP REVIEWED (ARMED DISPATCH)`, and `ARMED • AWAITING SETUP` while locked; displays `READ ONLY — ORDER EXECUTION BLOCKED` / `Planning only`.
3. **`FullSmartPositionCalculator.tsx`:** Removed `isDemoAccount` bypass from `isExecutionAuthorized`, added `!isExecutionLocked` to `isExecutionTransportReady`, disabled the execute button while `READ_ONLY` with label `READ ONLY — ORDER EXECUTION BLOCKED`, while keeping all calculator/planning inputs functional.
4. **`QuickScalpDock.tsx`:** Removed `isDemoAccount` bypass from `canExecute`, added `!isExecutionLocked` to `isExecutionTransportReady`, fixed `disabled={(!canExecute && false) || ...}` to strictly disable in `READ_ONLY`, and replaced `ARMED: 1-CLICK GUARD` / `MT5 DIRECT` with `READ ONLY — ORDER EXECUTION BLOCKED` / `PLANNING ONLY`.
5. **`QuickCockpitExecutionCard.tsx`:** Removed hardcoded `humanApproved: true` and `tradeMode: 'DEMO'`, added explicit `humanConfirmed` checkbox gate, disabled SELL/BUY and confirm buttons while `READ_ONLY`, and displayed `🔒 READ ONLY — ORDER EXECUTION BLOCKED (Planning only)`.

### Test Updates
1. **`scripts/test-connectivity-anti-flap.ts`:**
   - Test 4 updated to reflect intentional `MAX_TRANSIENT_POLL_FAILURES = 6` (aligned with `HEARTBEAT_WARNING_THRESHOLD_MS = 20_000`, 6 × 3s = 18s).
   - Test 11 updated from obsolete `ARMED_WITH_CONFIRMATION` / `true` expectations to the intentional `READ_ONLY` / `MT5_ORDER_TRANSPORT_ENABLED = false` lock.
2. **`scripts/test-truthfulness-hardening.js`:**
   - Assertion 13 updated to accept `data.heartbeatAgeMs >= 0` + `heartbeatAgeMs: rawHeartbeatAge` (preserves `0` without coercing to `null`).
   - Assertion 15 updated to accept Phase 1 CRLF-safe `isRemote` + `bridgeReachable === true` check.
   - Assertion 31 updated to accept truthful `state: lockHealth.state` (`CONNECTED_READ_ONLY` when connected, never `CONNECTED_UNIVERSAL_EXECUTION`).

---

## Tests & Live Checks Run (Actual Results)

| Check / Command | Exit | Result |
| --- | --- | --- |
| `.\node_modules\.bin\tsc.cmd --noEmit` | `0` | **PASS** — Zero TypeScript errors. |
| `node scripts/test-truthfulness-hardening.js` | `0` | **35/35 PASSED** |
| `.\node_modules\.bin\sucrase-node.cmd scripts/test-connectivity-anti-flap.ts` | `0` | **87/87 PASSED, 0 FAILED** |
| `.\node_modules\.bin\sucrase-node.cmd scripts/test-phase5-security-remediation.ts` | `0` | **18/18 PASSED, 0 FAILED** |
| Live `GET http://127.0.0.1:5556/api/status` | `0` | `mt5Connected: true`, `terminalConnected: true`, `eaHeartbeatFresh: true`, `liveQuotesAvailable: true`, `operatingMode: "READ_ONLY"`, `diagnosticReason: "LIVE_TELEMETRY_ACTIVE"`, `heartbeatCount: 482`, `quotesAvailable: 27`. |
| Live `POST http://127.0.0.1:3000/api/bridge/mt5` (`PLACE_ORDER`, `humanApproved: true`, `tradeMode: "DEMO"`) | — | **HTTP `403`** `{"code":"GLOBAL_READ_ONLY_LOCK"}` (rejected immediately at top level). |
| Live `GET http://127.0.0.1:3000/api/license/admin` (old default `'fef_admin_secret_key_v1'`) | — | **HTTP `401`** (default key rejected). |
| Live `GET http://127.0.0.1:3000/api/license/status` | `0` | `valid: false`, `code: "LICENSE_REQUIRED"`. |
| Live `POST http://127.0.0.1:3000/api/remote-mt5/execute` (no auth) | — | **HTTP `401`**. |

---

## Remaining Gaps & Configuration Required from User

1. **Required environment secrets (unset locally right now):** Before enabling Member/Master login, License activation, or Admin/Telegram admin endpoints, configure unique random values in `.env.local` (never commit):
   - `FEF_ADMIN_API_KEY`, `FEF_SESSION_SECRET`, `FEF_TOKEN_SECRET` (≥ 32 chars each)
   - `FEF_DEVICE_SALT`, `FEF_MEMBER_SALT` (≥ 16 chars each)
   - Optional hard account pins: `FEF_PINNED_BROKER`, `FEF_PINNED_SERVER`, `FEF_PINNED_ACCOUNT_LOGIN`
2. **Legacy non-runtime script/doc references from secret scan (untouched for scope safety):**
   - `plans/2026-11-01-final-production-readiness-audit.md`
   - `scripts/cortex-master-provision-production.js`, `scripts/get-master-token.js`
   - `scripts/test-env-master-auth.js`, `scripts/test-env-master-auth.ts`, `scripts/test-phase13-api-routes.ts`
   - `src/components/cockpit/TelegramSignalCenter.tsx` (check separately if any literal pattern matched)
3. **Additional P2 items from Phase 4 (deferred):**
   - Persist `lastValidatedAt` in `licenseService.validate()`.
   - Replace deprecated `wmic csproduct get uuid` in `src/lib/licensing/device-identity.ts`.
   - Add rate limiting & origin checks to `POST /api/license/status`.
   - Upgrade `next@13.5.6` separately (flagged by `npm ci` security advisory).
4. **Release binary promotion:** `storage/binaries/FEF_HTTP_Bridge.ex5` still holds the preserved legacy 101,348-byte binary; the newly compiled `READ_ONLY` 85,278-byte binary is active in the local MT5 terminal.

---

## Confirmation

- **No broker orders** were placed, modified, or closed.
- **MT5 EA and Bridge remain strictly `READ_ONLY`** (`MT5_ORDER_TRANSPORT_ENABLED = false`).
- **LIVE MT5 telemetry is preserved** (`Exness Technologies Ltd` / `Exness-MT5Trial16`, 27 quotes, fresh heartbeats).
- **No real secrets** were generated, logged, exposed, or committed.
- **Final State:** `LIVE_TELEMETRY_VERIFIED_EXECUTION_LOCKED`
