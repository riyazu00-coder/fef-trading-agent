# FEF CORTEX — Phase 2: MT5 Connectivity Final Integration & READ_ONLY Safety Repair

- **Workspace:** `E:\GitHub\fef-cortex-recovery`
- **Branch:** `recovery-v122-agents`
- **Status:** `IMPLEMENTED_NOT_RUNTIME_VERIFIED`
- **Live MT5 Connectivity Claimed:** **No** (no end-to-end MT5/broker runtime test performed in this phase).
- **Package Manager / Lockfile State:** `npm` (`package.json` + `package-lock.json` present; no `pnpm-lock.yaml`, `yarn.lock`, or `bun.lockb`). `node_modules` is **not** installed. No packages were installed and no lockfiles were modified.

---

## Exact Files Changed

### Created (Phase 2)
- `src/lib/bridge/mt5-files-discovery.js` — Single shared CommonJS source of truth for MT5 `MQL5/Files` discovery and safe Windows multi-terminal target resolution.
- `src/lib/bridge/mt5-files-discovery.d.ts` — Strict TypeScript declarations for `mt5-files-discovery.js`.
- `docs/mt5-phase-2-final-integration-report.md` — This report.

### Modified (Phase 2)
- `mql5/Experts/FEF_HTTP_Bridge.mq5`
- `scripts/fef-device-identity.js`
- `scripts/fef-local-connector-agent.js`
- `scripts/mt5-http-bridge-service.js`
- `src/lib/bridge/device-identity.ts`
- `src/app/api/bridge/mt5/route.ts`
- `src/app/api/remote-mt5/telemetry/route.ts`
- `src/lib/bridge/local-telemetry-enricher.ts`
- `src/context/MT5TelemetryContext.tsx`

### Preserved from Phase 1 (unchanged in Phase 2)
- `src/lib/bridge/mt5-bridge-protocol.ts`
- `src/lib/bridge/mt5-http-client.ts`
- `src/lib/bridge/mt5-telemetry-state.ts`

---

## Summary of Fixes Implemented

### A. Strict `READ_ONLY` Execution Policy (`IMPLEMENTED_NOT_RUNTIME_VERIFIED`)
1. **`mql5/Experts/FEF_HTTP_Bridge.mq5`**
   - Changed `InpOperatingMode` default from `MODE_DEMO_EXECUTION` to `MODE_READ_ONLY`.
   - Locked `#define OPERATING_MODE "READ_ONLY"`.
   - Removed the entire `OrderSend(req, res)` execution path from `HandlePendingOrder()`, leaving only a `GLOBAL_READ_ONLY_LOCK` log and immediate `return`.
   - Updated `OnInit()` to enforce `GLOBAL_READ_ONLY_LOCK` (real accounts with non-`MODE_READ_ONLY` still fail initialization; demo accounts override to `READ_ONLY`).
   - Preserved `LoadRuntimeAuthToken()`, symbol resolution, and all read-only telemetry pushes.
2. **`scripts/mt5-http-bridge-service.js`**
   - Removed caller-controlled bypass flags (`params.allowOrderDispatch`, `body.allowOrderDispatch`, `params.orderTransportEnabled`, `body.orderTransportEnabled`).
   - Enforced `const isTransportAllowed = Boolean(MT5_ORDER_TRANSPORT_ENABLED);` so mutating commands cannot bypass `GLOBAL_READ_ONLY_LOCK` via HTTP payloads.
3. **`src/app/api/bridge/mt5/route.ts`**
   - Removed `params.allowOrderDispatch = true` and `params.orderTransportEnabled = true` assignments in both `PLACE_ORDER` and generic command dispatch branches.
   - Preserved all existing risk, protection, license, and auth gates.
4. **`scripts/fef-local-connector-agent.js`**
   - Changed remote relay snapshot `account.operatingMode` from `'DEMO_EXECUTION'` to `'READ_ONLY'`.
   - Removed dead unreachable execution-forwarding code containing `allowOrderDispatch: true` and `orderTransportEnabled: true`, leaving the early `GLOBAL_READ_ONLY_LOCK` rejection intact.
5. **`src/context/MT5TelemetryContext.tsx`**
   - Locked frontend `opMode` to `CANONICAL_EXECUTION_MODE` (`'READ_ONLY'`) and `isReadOnly = true` so `DEMO_EXECUTION` / `LIVE_EXECUTION` can never be enabled automatically.

### B. Connector Authentication (`IMPLEMENTED_NOT_RUNTIME_VERIFIED`)
- Added `options.createIfMissing` (default `true` for provisioning CLI/supervisor; `false` for read-only consumers) to `resolveActiveBridgeToken()` in both `scripts/fef-device-identity.js` and `src/lib/bridge/device-identity.ts`.
- Replaced eager startup token loading in `scripts/fef-local-connector-agent.js` with `getLocalBridgeToken()`, which resolves via `resolveActiveBridgeToken({ createIfMissing: false })`:
  - Reads `process.env.FEF_BRIDGE_TOKEN` → `.env.local` → existing `device-identity.json` without creating or overwriting files.
  - Rejects empty tokens, tokens shorter than 32 chars, and the retired universal fallback `fef_local_bridge_token_v1`.
  - Never logs token contents (`start()` prints only `CONFIGURED` or `NOT_CONFIGURED (FAIL-CLOSED)`).
- `dispatchToLocalBridge()`, `fetchLocalBridgeStatus()`, and `fetchLocalBridgeCandles()` now fail closed when `getLocalBridgeToken()` returns `null`, never sending empty `Authorization: Bearer ` or `x-bridge-token` headers.
- `persistLocalTelemetryCycle()` reports `lastError: 'BRIDGE_AUTH_NOT_CONFIGURED'` when no valid token is configured, requires explicit fresh heartbeat/terminal connectivity flags for `isConnected`, and sets `bridgeConnected` dynamically from bridge status rather than hardcoding `true`.
- Local SQLite and remote relay workflows remain preserved.

### C. Identity Discovery Alignment (`IMPLEMENTED_NOT_RUNTIME_VERIFIED`)
- Extracted Windows hashed terminal discovery and multi-terminal resolution into a single zero-dependency CommonJS module: `src/lib/bridge/mt5-files-discovery.js` (with `src/lib/bridge/mt5-files-discovery.d.ts`).
- Both `scripts/fef-device-identity.js` (`require('../src/lib/bridge/mt5-files-discovery')`) and `src/lib/bridge/device-identity.ts` (`import ... from './mt5-files-discovery'`) now share the exact same implementation (zero duplicate conflicting discovery logic).
- Excludes `Common` and `Community`, matches only 32-hex terminal directories under `%APPDATA%\MetaQuotes\Terminal\*\MQL5\Files`, preserves macOS Wine and Windows `Program Files` / `Common\Files` fallbacks, fails closed with `AMBIGUOUS_MT5_TERMINALS` when multiple hashed terminals exist without explicit pinning (`FEF_MT5_TERMINAL_ID` / `targetDirectory`), and writes only to the single pinned/detected terminal sandbox.
- Existing identity/auth files are never overwritten by read-only discovery or token resolution.

### D. Server-Side Telemetry Freshness (`IMPLEMENTED_NOT_RUNTIME_VERIFIED`)
- Updated `src/app/api/remote-mt5/telemetry/route.ts` with `evaluateRemoteTelemetryPayload()` and `hasFreshLiveQuote()`:
  - Validates `heartbeatAgeMs` is finite, non-negative, and within `HEARTBEAT_EXPIRED_THRESHOLD_MS` (20s).
  - Separates `relayReachable` / `bridgeReachable` from `terminalConnected`, `eaHeartbeatFresh`, and `liveQuotesAvailable`.
  - Sets `connected` and `mt5Connected` true **only** when relay reachable + `terminalConnected === true` + fresh heartbeat.
  - Emits explicit `state` (`LIVE`, `CONNECTED_DEGRADED`, `STALE`, `TERMINAL_DISCONNECTED`, `MT5_OFFLINE`), `diagnosticReason` (`LIVE_TELEMETRY_ACTIVE`, `CONNECTED_NO_LIVE_QUOTES`, `EA_HEARTBEAT_AGING`, `EA_HEARTBEAT_STALE`, `HEARTBEAT_AGE_MISSING`, `MT5_TERMINAL_DISCONNECTED`, `REMOTE_RELAY_DISCONNECTED`, `RELAY_UNREACHABLE`), and `operatingMode: CANONICAL_EXECUTION_MODE` (`'READ_ONLY'`).
  - Cloud store fallback never promotes stale/cached quotes alone to `LIVE` or `connected: true`.

### E. SQLite Telemetry Truthfulness (`IMPLEMENTED_NOT_RUNTIME_VERIFIED`)
- Updated `src/lib/bridge/local-telemetry-enricher.ts`:
  - `bridgeReachable`, `eaHeartbeatFresh`, `terminalConnected`, and `mt5Connected` are derived strictly from current bridge telemetry (`baseStatus`), never from persisted SQLite rows.
  - Historical SQLite quotes remain readable when the bridge is offline/stale, annotated with `isHistorical: true`, `quoteSource: 'LOCAL_SQLITE_CACHED'`, `storage: 'LOCAL_SQLITE'`, `isStale: true`, and `freshness: 'STALE' | 'HISTORICAL_CACHED'`.
  - `feedStatus` preserves `'LIVE' | 'FALLBACK' | 'OFFLINE'`: `'LIVE'` strictly requires `isMt5Conn && liveQuotesAvailable`; offline/stale hosts with cached SQLite quotes report `'FALLBACK'` (with `state: 'MT5_OFFLINE' | 'STALE' | 'BRIDGE_ONLINE_NO_EA' | 'TERMINAL_DISCONNECTED'`, `historicalQuotesAvailable: true`, and explicit `diagnosticReason`).

---

## Checks & Tests Actually Run

All checks below ran locally with Node `v22.24.0` without installing packages, modifying databases, sending orders, sending Telegram messages, or creating `%USERPROFILE%\.fef\device-identity.json`:

1. **JS Syntax (`node --check`):**
   - `src/lib/bridge/mt5-files-discovery.js` — PASS
   - `scripts/fef-device-identity.js` — PASS
   - `scripts/mt5-http-bridge-service.js` — PASS
   - `scripts/fef-local-connector-agent.js` — PASS
2. **TypeScript ESM Syntax (`module.stripTypeScriptTypes` + `node --input-type=module --check`):**
   - `src/lib/bridge/device-identity.ts` — PASS
   - `src/lib/bridge/local-telemetry-enricher.ts` — PASS
   - `src/lib/bridge/mt5-bridge-protocol.ts` — PASS
   - `src/lib/bridge/mt5-telemetry-state.ts` — PASS
   - `src/lib/bridge/mt5-http-client.ts` — PASS
   - `src/app/api/bridge/mt5/route.ts` — PASS
   - `src/app/api/remote-mt5/telemetry/route.ts` — PASS
   - `src/lib/bridge/mt5-files-discovery.d.ts` — present (declaration file)
3. **Static Security Audit (`Select-String`):**
   - `mql5/Experts/FEF_HTTP_Bridge.mq5`: zero `OrderSend(`, zero `CTrade`, zero `PositionOpen`, zero `#import`, default `MODE_READ_ONLY`.
   - `scripts/mt5-http-bridge-service.js`, `src/app/api/bridge/mt5/route.ts`, `scripts/fef-local-connector-agent.js`: zero `allowOrderDispatch` / `orderTransportEnabled`.
4. **Focused Behavioral Unit Checks (isolated / in-memory / temp dirs):**
   - Shared discovery + `scripts/fef-device-identity.js`: PASS (real Windows terminal `D0E8209F77C8CF37AD8BF550E51FF075\MQL5\Files` detected; `Common` and `Community` excluded; `createIfMissing: false` did not create files; retired/short tokens rejected; existing identity preserved without overwrite; multi-terminal `AMBIGUOUS_MT5_TERMINALS` fail-closed; pinned terminal isolation verified).
   - `scripts/mt5-http-bridge-service.js`: PASS (all 6 mutating commands rejected with `GLOBAL_READ_ONLY_LOCK` even when caller sends `allowOrderDispatch: true` and `orderTransportEnabled: true`; expired heartbeat reports `bridgeReachable: true`, `eaHeartbeatFresh: false`, `terminalConnected: false`, `mt5Connected: false`, `liveQuotesAvailable: false`, `state: 'STALE'`, `diagnosticReason: 'EA_HEARTBEAT_STALE'`).
   - `src/lib/bridge/local-telemetry-enricher.ts` (mocked provider, zero DB writes): PASS 3/3 scenarios (offline bridge + SQLite quotes → `mt5Connected: false`, `feedStatus: 'FALLBACK'`, `isHistorical: true`; stale heartbeat → `mt5Connected: false`, `state: 'STALE'`; fresh bridge + connected terminal + fresh quote → `mt5Connected: true`, `feedStatus: 'LIVE'`, `isHistorical: false`).
   - `src/app/api/remote-mt5/telemetry/route.ts` `evaluateRemoteTelemetryPayload`: PASS 6/6 scenarios (offline relay, terminal disconnected, missing heartbeat age, stale heartbeat, degraded aging heartbeat, fresh live quote).
   - `scripts/fef-local-connector-agent.js` (`ws` and SQLite repo stubbed): PASS 5/5 fail-closed auth scenarios (missing token → `null` without creating identity file; retired token → `null`; `dispatchToLocalBridge` returns `AUTH_FAILED` / `BRIDGE_AUTH_NOT_CONFIGURED`; `fetchLocalBridgeStatus` returns `null`; `fetchLocalBridgeCandles` returns `[]`; valid env token resolves).
5. **Credential Hygiene Verification:**
   - `%USERPROFILE%\.fef\device-identity.json` confirmed absent (`exists: False`) after all checks.

### Not Run (and Why)
- Full `npx tsc --noEmit`, `next build`, `npm test`, and JSX syntax parse of `src/context/MT5TelemetryContext.tsx`: `node_modules` is not installed in `E:\GitHub\fef-cortex-recovery`.
- MQL5 compilation of `FEF_HTTP_Bridge.mq5` to `.ex5`: requires MetaEditor on Windows.
- Live MT5 / broker runtime verification: not attempted pending dependencies, WebRequest config, identity provisioning, and compiled EA.

---

## Remaining Blockers

1. **`node_modules` not installed** in `E:\GitHub\fef-cortex-recovery` (blocks `tsc`, `npm test`, `ws`, `next dev`/`build`).
2. **Compiled EA binary (`storage/binaries/FEF_HTTP_Bridge.ex5`)** must be recompiled in MetaEditor from the updated `mql5/Experts/FEF_HTTP_Bridge.mq5` so the deployed binary matches the `READ_ONLY` / zero-`OrderSend()` source (note: `scripts/test-secure-provisioning-release.ts` pins the previous binary hash/size in `connector-manifest.ts` until intentionally updated during a release).
3. **MT5 WebRequest disabled** for `http://127.0.0.1:5556` (Error 4014).
4. **Device identity & terminal auth file absent** (`%USERPROFILE%\.fef\device-identity.json` and `%APPDATA%\MetaQuotes\Terminal\D0E8209F77C8CF37AD8BF550E51FF075\MQL5\Files\fef\bridge-auth.dat`).
5. **Legacy residual note (non-blocking / unreachable under lock):** `scripts/mt5-http-bridge-service.js` line 684 still sets `journalEntry.operatingMode = 'DEMO_EXECUTION'` inside the unreachable `POST /mt5/order-result` handler; clean up if/when journal schema is updated.
6. **Runtime services offline** (HTTP bridge `:5556`, connector agent, Next.js app).

---

## Exact Next Runtime Startup Sequence (Windows PowerShell)

1. **Install dependencies** (from `E:\GitHub\fef-cortex-recovery`, using `npm ci` to respect `package-lock.json`):
   ```powershell
   npm ci
   npx tsc --noEmit
   ```
2. **Configure MT5 Terminal (`D0E8209F77C8CF37AD8BF550E51FF075`):**
   - **Tools → Options → Expert Advisors** → check **Allow WebRequest for listed URL**.
   - Add `http://127.0.0.1:5556` and click **OK**.
   - Keep **Algo Trading** OFF.
3. **Compile updated `mql5/Experts/FEF_HTTP_Bridge.mq5`** in MetaEditor and place the compiled `.ex5` in `D0E8209F77C8CF37AD8BF550E51FF075\MQL5\Experts\`.
4. **Provision device identity and terminal-isolated auth file:**
   ```powershell
   node -e "const id=require('./scripts/fef-device-identity'); console.log(id.provisionMt5SandboxCredential({ terminalId: 'D0E8209F77C8CF37AD8BF550E51FF075' }));"
   ```
5. **Start the local HTTP bridge (`127.0.0.1:5556`, `READ_ONLY`):**
   ```powershell
   node scripts/mt5-http-bridge-service.js
   ```
6. **Verify honest pre-EA status** (expect `state: BRIDGE_ONLINE_NO_EA`, `terminalConnected: false`):
   ```powershell
   Invoke-RestMethod http://127.0.0.1:5556/api/status | Select-Object bridgeReachable,terminalConnected,eaHeartbeatFresh,liveQuotesAvailable,operatingMode,diagnosticReason,state
   ```
7. **Attach `FEF_HTTP_Bridge` to an MT5 chart** (`InpBridgeBaseUrl = http://127.0.0.1:5556`, `InpAuthTokenFallback = ""`, `InpOperatingMode = MODE_READ_ONLY`) and re-run step 6 (expect `terminalConnected: true`, `eaHeartbeatFresh: true`, `operatingMode: READ_ONLY`, `diagnosticReason: LIVE_TELEMETRY_ACTIVE` once fresh quotes arrive).
8. **Start the local connector agent** (separate terminal):
   ```powershell
   npm run mt5:remote-connector
   ```
   Confirm startup log shows `Local Bridge Auth: CONFIGURED` and `Mode: READ-ONLY TELEMETRY`.
9. **Start the Next.js app** (separate terminal):
   ```powershell
   npm run dev
   ```
   Confirm dashboard status reflects real MT5 telemetry state without any synthetic `LIVE` or `DEMO_EXECUTION` promotion.
