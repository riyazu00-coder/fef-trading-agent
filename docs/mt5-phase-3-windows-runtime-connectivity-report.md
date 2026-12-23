# FEF CORTEX — Phase 3: Windows MT5 Bridge Runtime Connectivity Report

- **Workspace:** `E:\GitHub\fef-cortex-recovery`
- **Branch:** `recovery-v122-agents`
- **Timestamp:** 2026-12-21 (local UTC+4)
- **Overall End-to-End Status:** **NOT COMPLETE (`FAIL` at MT5 EA Attachment Hop — legacy `FEF_HTTP_Bridge_Candidate` is attached instead of compiled `READ_ONLY` `FEF_HTTP_Bridge.ex5`)**
- **Canonical Execution Mode:** `READ_ONLY` (`MT5_ORDER_TRANSPORT_ENABLED = false`; live `PLACE_ORDER` verified rejected with `GLOBAL_READ_ONLY_LOCK`)
- **Broker Orders / Telegram / Prod Deploy / DB Migrations:** **None**

---

## Component Acceptance Matrix

| Component / Hop | Status | Evidence |
| --- | --- | --- |
| MT5 terminal detected | `PASS` | `terminal64.exe` running (PID `11016`, `C:\Program Files\MetaTrader 5\terminal64.exe`); data folder `D0E8209F77C8CF37AD8BF550E51FF075` verified via `origin.txt`. |
| MetaEditor availability & EA compilation | `PASS` | `MetaEditor64.exe` compiled updated `READ_ONLY` `mql5/Experts/FEF_HTTP_Bridge.mq5` with `0 errors, 0 warnings` (6213 ms, X64 Regular). |
| Compiled EA staged in MT5 terminal | `PASS` | Copied (non-overwrite) to `%APPDATA%\MetaQuotes\Terminal\D0E8209F77C8CF37AD8BF550E51FF075\MQL5\Experts\FEF_HTTP_Bridge.ex5` (`85278 bytes`, SHA-256 `553664e28024811324d4c194b0a5d1cba33cc0042fa21c2ba941d8e1c963c905`). |
| Correct EA initialized in MT5 | `FAIL` | Chart currently runs legacy `FEF_HTTP_Bridge_Candidate` (sends `DEMO_EXECUTION (Unlocked)` 687-byte payloads to `/api/mt5/candles` / `/api/mt5/tick`), **not** `FEF_HTTP_Bridge.ex5`. |
| MT5 WebRequest reaching `127.0.0.1:5556` | `PASS` | `common.ini` has `WebRequest=1` and a 46-byte (23 UTF-16LE chars) `WebRequestUrl`; bridge log confirmed continuous incoming 687-byte POSTs from MT5 to `127.0.0.1:5556`. |
| EA heartbeat received (`/mt5/heartbeat`) | `FAIL` | `heartbeatCount: 0`, `eaHeartbeatFresh: false`, `terminalConnected: false`, `diagnosticReason: "NO_EA_HEARTBEAT"` because wrong EA (`FEF_HTTP_Bridge_Candidate`) is attached. |
| Local HTTP bridge health (`127.0.0.1:5556`) | `PASS` | Running (`node scripts/mt5-http-bridge-service.js`), auth source `DEVICE_IDENTITY`, `Mode: READ_ONLY`, `bridgeReachable: true`, `state: "BRIDGE_ONLINE_NO_EA"`. Unauthenticated `POST /api/command` rejected HTTP `401`. Authenticated `PLACE_ORDER` rejected `GLOBAL_READ_ONLY_LOCK`. |
| Telemetry received by bridge | `FAIL` | `quotesAvailable: 0`, `liveQuotesAvailable: false` (no `/mt5/heartbeat` or `/mt5/quote` received from `FEF_HTTP_Bridge.ex5`). |
| Local identity & auth provisioning | `PASS` | Created `%USERPROFILE%\.fef\device-identity.json` and terminal-isolated `%APPDATA%\MetaQuotes\Terminal\D0E8209F77C8CF37AD8BF550E51FF075\MQL5\Files\fef\bridge-auth.dat` via `provisionMt5SandboxCredential` (zero tokens logged, `Common\Files` untouched). |
| Connector authenticated (`fef-local-connector-agent.js`) | `PASS` | Startup log: `Local Bridge Auth: CONFIGURED`, `Remote Relay Auth: NOT_CONFIGURED (FAIL-CLOSED)`, `Mode: READ-ONLY TELEMETRY (Zero Execution Transport)`. |
| Connector local persistence / forwarding | `PASS` (local SQLite) / `NOT_VERIFIED` (MT5 quotes) | Persisted honest cycles to `C:\Users\HP\.fef\data\fef-cortex.db` (`[CONNECTOR] Persisted telemetry cycle (seq 5) to local SQLite [DB: ONLINE]`). No live MT5 quotes available yet to forward. |
| Next.js API `/api/bridge/mt5?action=TELEMETRY` | `PASS` (truthful status) / `NOT_VERIFIED` (live MT5 payload) | Returned HTTP 200 with `bridgeReachable: true`, `localBridge: "ONLINE"`, `terminalConnected: false`, `eaHeartbeatFresh: false`, `liveQuotesAvailable: false`, `mt5Connected: false`, `operatingMode: "READ_ONLY"`, `diagnosticReason: "NO_EA_HEARTBEAT"`, `state: "BRIDGE_ONLINE_NO_EA"`, `feedStatus: "OFFLINE"`, `localDatabase: "ONLINE"`. |
| Next.js API `/api/remote-mt5/telemetry` | `PASS` (fail-closed) | Returned `success: false`, `connected: false`, `mt5Connected: false`, `relayReachable: false`, `operatingMode: "READ_ONLY"`, `state: "MT5_OFFLINE"`, `diagnosticReason: "RELAY_UNREACHABLE"`. |
| Frontend pages served | `PASS` (HTTP) / `NOT_VERIFIED` (visual browser telemetry) | `GET /cockpit` → HTTP `200` (`341996 bytes`); `GET /` → HTTP `200` (`341542 bytes`). No live browser verification claimed until correct EA emits telemetry. |
| Dashboard shows live MT5 status & Bid/Ask freshness | `NOT_VERIFIED` | Blocked until `FEF_HTTP_Bridge.ex5` replaces `FEF_HTTP_Bridge_Candidate` on an MT5 chart and emits live `/mt5/heartbeat` and `/mt5/quote` payloads. |

---

## Dependency Setup & TypeScript Check

- Package manager: `npm` (`package.json` + `package-lock.json` present; `npm.ps1` blocked by PowerShell execution policy, so `npm.cmd` was used).
- Command: `npm.cmd ci --no-audit --no-fund`
  - Result: **exit code 0**, `added 126 packages in 26s`. Lockfile unchanged.
  - Note: npm warned `next@13.5.6` is deprecated with a known security vulnerability (no upgrades applied to avoid altering lockfile/dependencies).
- Command: `.\node_modules\.bin\tsc.cmd --noEmit`
  - Result: **exit code 0** (zero TypeScript errors across the repo, including all Phase 1 & Phase 2 edits).
- Runtime module checks: `ws` installed; `scripts/fef-local-telemetry-repository.js` uses built-in `node:sqlite` (`DatabaseSync`, `StatementSync`, `constants`, `backup`).

---

## EA Binary Audit & Pinned Hash Investigation

| Binary | Location | Size | Magic | SHA-256 | Notes |
| --- | --- | --- | --- | --- | --- |
| Legacy (preserved) | `storage/binaries/FEF_HTTP_Bridge.ex5` | `101348` bytes | `EX5\x02` (`45583502`) | `194d577313291a5dad2945888f1e24b7b8dd94104c9da88b79df9db5ecaf55f5` | Matches `CONNECTOR_RELEASE_MANIFEST` in `src/lib/downloads/connector-manifest.ts` and `scripts/test-secure-provisioning-release.ts`. **Preserved untouched.** |
| Newly compiled `READ_ONLY` | Scratch + `%APPDATA%\MetaQuotes\Terminal\D0E8209F77C8CF37AD8BF550E51FF075\MQL5\Experts\FEF_HTTP_Bridge.ex5` | `85278` bytes | `EX5\x02` (`45583502`) | `553664e28024811324d4c194b0a5d1cba33cc0042fa21c2ba941d8e1c963c905` | Compiled from Phase 2 `mql5/Experts/FEF_HTTP_Bridge.mq5` (`0 errors, 0 warnings`). 16,070 bytes smaller due to removal of order-submission code. No embedded `fef_local_bridge_token_v1` or 64-hex token. |
| Unrelated terminal EA (left untouched) | `%APPDATA%\MetaQuotes\Terminal\D0E8209F77C8CF37AD8BF550E51FF075\MQL5\Experts\FEF_HTTP_Bridge_Candidate.ex5` | `68002` bytes | — | — | Currently attached to XAUUSD M15; logs `Operating Mode: DEMO_EXECUTION (Unlocked)` and targets `/api/mt5/tick` + `/api/mt5/candles`. |

- **Source verification of `mql5/Experts/FEF_HTTP_Bridge.mq5`:** `defaultReadOnly: true`, `lockedOperatingMode: true`, `hasCTrade: false`, `hasImport: false`, `hasHardcodedToken: false`. (The only regex match for `OrderSend(` is the prose comment `// Zero OrderSend() calls exist in this EA build.` on line 976.)
- **Release manifest / test hash:** Intentionally **not** changed yet — `storage/binaries/FEF_HTTP_Bridge.ex5` remains intact until you explicitly approve promoting the new `READ_ONLY` binary into `storage/binaries/` and updating `src/lib/downloads/connector-manifest.ts` + `scripts/test-secure-provisioning-release.ts` together.

---

## Local Identity & Authentication Provisioned

Verified both files were absent before provisioning (no existing files overwritten):

1. `%USERPROFILE%\.fef\device-identity.json` — created by `provisionMt5SandboxCredential` (256-bit cryptographically random `bridgeToken`, `deviceId`, `installationId`, `credentialVersion: 1`).
2. `%APPDATA%\MetaQuotes\Terminal\D0E8209F77C8CF37AD8BF550E51FF075\MQL5\Files\fef\bridge-auth.dat` — atomically written, isolated strictly to terminal `D0E8209F77C8CF37AD8BF550E51FF075`. `Common\Files` was not modified. No token contents were printed or logged.

---

## Running Local Development Services (Currently Active in Session)

| Service | Command | Endpoint / Storage | Task |
| --- | --- | --- | --- |
| Local MT5 HTTP Bridge | `node scripts/mt5-http-bridge-service.js` | `http://127.0.0.1:5556` (`READ_ONLY`, auth enabled) | Daemon `task-196` |
| Local Connector Agent | `node scripts/fef-local-connector-agent.js` | `LOCAL` SQLite (`C:\Users\HP\.fef\data\fef-cortex.db`) | Daemon `task-200` |
| Next.js Dev Server | `.\node_modules\.bin\next.cmd dev -H 127.0.0.1 -p 3000` | `http://127.0.0.1:3000` | Daemon `task-201` |

---

## Key Commands Run & Actual Results

- `npm.cmd ci --no-audit --no-fund` → exit `0` (`added 126 packages in 26s`).
- `.\node_modules\.bin\tsc.cmd --noEmit` → exit `0`.
- `MetaEditor64.exe /compile:"...\scratch\FEF_HTTP_Bridge.mq5" /log:"...\scratch\compile.log"` → `Result: 0 errors, 0 warnings, 6213 ms elapsed, cpu='X64 Regular'` (`MetaEditor` exit code `1` = success).
- `Invoke-RestMethod http://127.0.0.1:5556/api/status` → `bridgeReachable: true`, `terminalConnected: false`, `eaHeartbeatFresh: false`, `liveQuotesAvailable: false`, `mt5Connected: false`, `operatingMode: "READ_ONLY"`, `diagnosticReason: "NO_EA_HEARTBEAT"`, `state: "BRIDGE_ONLINE_NO_EA"`.
- `Invoke-RestMethod http://127.0.0.1:3000/api/bridge/mt5?action=TELEMETRY` → identical truthful `BRIDGE_ONLINE_NO_EA` status + `localDatabase: "ONLINE"`, `feedStatus: "OFFLINE"`.
- `Invoke-RestMethod http://127.0.0.1:3000/api/remote-mt5/telemetry` → `success: false`, `connected: false`, `mt5Connected: false`, `state: "MT5_OFFLINE"`, `diagnosticReason: "RELAY_UNREACHABLE"`, `operatingMode: "READ_ONLY"`.
- `GET http://127.0.0.1:3000/cockpit` → HTTP `200` (`341996 bytes`); `GET http://127.0.0.1:3000/` → HTTP `200` (`341542 bytes`).
- Unauthenticated `POST http://127.0.0.1:5556/api/command` → HTTP `401` (`FAIL-CLOSED OK`).
- Authenticated `POST http://127.0.0.1:5556/api/command` (`PLACE_ORDER`) → `success: false`, `operatingMode: "READ_ONLY"`, `errorCode: "GLOBAL_READ_ONLY_LOCK"`.

---

## Remaining Blockers & Exact Action Required in MT5

1. **Swap the attached EA in MT5 (primary blocker):**
   - In MT5 **Navigator → Expert Advisors**, right-click **Refresh** so the newly staged `FEF_HTTP_Bridge` appears.
   - **Remove** `FEF_HTTP_Bridge_Candidate` from the XAUUSD chart (it is sending legacy `DEMO_EXECUTION` requests to `/api/mt5/candles` / `/api/mt5/tick`).
   - **Attach `FEF_HTTP_Bridge`** to a chart with:
     - `InpBridgeBaseUrl = http://127.0.0.1:5556`
     - `InpAuthTokenFallback = ""` (reads provisioned `MQL5\Files\fef\bridge-auth.dat`)
     - `InpOperatingMode = MODE_READ_ONLY`
   - Confirm **Tools → Options → Expert Advisors → Allow WebRequest for listed URL** includes `http://127.0.0.1:5556`.
   - Keep **Algo Trading** off unless required by MT5 to run `OnTimer` telemetry (note: `FEF_HTTP_Bridge.ex5` has zero `OrderSend()` calls).
2. **Verify live end-to-end telemetry after attaching `FEF_HTTP_Bridge`:**
   ```powershell
   Invoke-RestMethod http://127.0.0.1:5556/api/status | Select-Object bridgeReachable,terminalConnected,eaHeartbeatFresh,liveQuotesAvailable,mt5Connected,operatingMode,diagnosticReason,state,heartbeatCount,quotesAvailable
   Invoke-RestMethod "http://127.0.0.1:3000/api/bridge/mt5?action=TELEMETRY" | Select-Object bridgeReachable,terminalConnected,eaHeartbeatFresh,liveQuotesAvailable,mt5Connected,operatingMode,diagnosticReason,state,feedStatus
   ```
   Confirm `terminalConnected: true`, `eaHeartbeatFresh: true`, `liveQuotesAvailable: true`, `operatingMode: "READ_ONLY"`, `diagnosticReason: "LIVE_TELEMETRY_ACTIVE"`, and verify Bid/Ask quotes in `http://127.0.0.1:3000/cockpit`.
3. **Minor truthfulness note (non-blocking):** When `PLACE_ORDER` is rejected by `GLOBAL_READ_ONLY_LOCK` while `heartbeatCount === 0`, the bridge returns `state: "CONNECTED_READ_ONLY"` (though `success: false` and `error.code: "GLOBAL_READ_ONLY_LOCK"`).
4. **Release promotion (optional follow-up):** Once live telemetry is verified with the new `FEF_HTTP_Bridge.ex5`, decide whether to back up `storage/binaries/FEF_HTTP_Bridge.ex5`, replace it with the new `85278`-byte binary, and update the pinned size/SHA-256 in `src/lib/downloads/connector-manifest.ts` and `scripts/test-secure-provisioning-release.ts`.
5. **Security note:** `npm ci` reported `next@13.5.6` has a known security vulnerability; address separately in a dedicated dependency upgrade PR.
