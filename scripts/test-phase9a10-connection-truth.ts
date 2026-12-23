/**
 * FEF CORTEX — PHASE 9A.10 CONNECTION TRUTH & LOGGING HYGIENE SUITE
 *
 * Covers all 16 required connection truth scenarios plus EA logging hygiene
 * and GLOBAL_READ_ONLY_LOCK enforcement:
 *  1. All layers connected
 *  2. Terminal disconnected
 *  3. EA heartbeat stale
 *  4. Bridge offline
 *  5. Connector offline
 *  6. API unavailable (never labeled broker disconnected)
 *  7. Relay not configured (CONFIGURATION_REQUIRED)
 *  8. Remote telemetry stale
 *  9. API restart with healthy MT5 (recovery)
 * 10. Bridge restart (offline -> online recovery)
 * 11. Connector restart (offline -> online recovery)
 * 12. Invalid telemetry payload
 * 13. Missing authentication
 * 14. Unknown connection state
 * 15. Recovery after transient failure
 * 16. Permanent failure without false recovery
 * 17. EA verbose HTTP logging gated safely (errors & READ_ONLY warnings preserved)
 */

import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { evaluateConnectionTruth } from '../src/lib/bridge/connection-truth-model';
import {
  CANONICAL_EXECUTION_MODE,
  MT5_ORDER_TRANSPORT_ENABLED,
  isMt5OrderTransportAllowed,
} from '../src/lib/execution/execution-policy';

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`  FAIL: ${name} -> ${err.message}`);
    failed++;
  }
}

console.log('================================================================');
console.log('FEF CORTEX: PHASE 9A.10 CONNECTION TRUTH & LOG HYGIENE SUITE');
console.log('================================================================\n');

test('1. All layers connected -> CONNECTED_READ_ONLY', () => {
  const s = evaluateConnectionTruth({
    apiAvailable: true,
    bridgeReachable: true,
    terminalConnected: true,
    eaHeartbeatPresent: true,
    heartbeatAgeMs: 900,
    connectorOnline: true,
    liveQuotesAvailable: true,
    lastUpdatedAt: 1_797_870_000_000,
  });
  assert.strictEqual(s.overall, 'CONNECTED_READ_ONLY');
  assert.strictEqual(s.statusLabel, 'MT5 CONNECTED / READ ONLY');
  assert.strictEqual(s.layers.mt5Terminal, 'CONNECTED');
  assert.strictEqual(s.layers.ea, 'HEARTBEAT_FRESH');
  assert.strictEqual(s.layers.localBridge, 'ONLINE');
  assert.strictEqual(s.layers.connectorAgent, 'ONLINE');
  assert.strictEqual(s.layers.api, 'AVAILABLE');
  assert.strictEqual(s.operatingMode, 'READ_ONLY');
  assert.strictEqual(s.isExecutable, false);
});

test('2. Terminal disconnected -> DISCONNECTED', () => {
  const s = evaluateConnectionTruth({
    apiAvailable: true,
    bridgeReachable: true,
    terminalConnected: false,
    eaHeartbeatPresent: true,
    heartbeatAgeMs: 1200,
    connectorOnline: true,
  });
  assert.strictEqual(s.overall, 'DISCONNECTED');
  assert.strictEqual(s.layers.mt5Terminal, 'DISCONNECTED');
  assert.strictEqual(s.layers.localBridge, 'ONLINE');
  assert.strictEqual(s.statusLabel, 'MT5 TERMINAL DISCONNECTED');
});

test('3. EA heartbeat stale -> TELEMETRY_STALE (never CONNECTED)', () => {
  const s = evaluateConnectionTruth({
    apiAvailable: true,
    bridgeReachable: true,
    terminalConnected: true,
    eaHeartbeatPresent: true,
    heartbeatAgeMs: 45_000,
    connectorOnline: true,
  });
  assert.strictEqual(s.overall, 'TELEMETRY_STALE');
  assert.strictEqual(s.layers.ea, 'HEARTBEAT_STALE');
  assert.strictEqual(s.statusLabel, 'LAST TELEMETRY STALE');
  assert.strictEqual(s.liveQuotesAvailable, false);
});

test('4. Local bridge offline -> DISCONNECTED / LOCAL BRIDGE OFFLINE', () => {
  const s = evaluateConnectionTruth({
    apiAvailable: true,
    bridgeReachable: false,
    connectorOnline: true,
  });
  assert.strictEqual(s.overall, 'DISCONNECTED');
  assert.strictEqual(s.layers.localBridge, 'OFFLINE');
  assert.strictEqual(s.layers.mt5Terminal, 'UNKNOWN');
  assert.strictEqual(s.statusLabel, 'LOCAL BRIDGE OFFLINE');
});

test('5. Connector agent offline -> PARTIALLY_CONNECTED', () => {
  const s = evaluateConnectionTruth({
    apiAvailable: true,
    bridgeReachable: true,
    terminalConnected: true,
    eaHeartbeatPresent: true,
    heartbeatAgeMs: 1000,
    connectorOnline: false,
  });
  assert.strictEqual(s.overall, 'PARTIALLY_CONNECTED');
  assert.strictEqual(s.layers.connectorAgent, 'OFFLINE');
  assert.strictEqual(s.statusLabel, 'CONNECTOR AGENT OFFLINE');
});

test('6. API unavailable -> TELEMETRY_UNAVAILABLE (never labeled broker disconnected)', () => {
  const s = evaluateConnectionTruth({
    apiAvailable: false,
    bridgeReachable: true,
    terminalConnected: true,
  });
  assert.strictEqual(s.overall, 'TELEMETRY_UNAVAILABLE');
  assert.strictEqual(s.layers.api, 'UNAVAILABLE');
  assert.strictEqual(s.layers.mt5Terminal, 'UNKNOWN');
  assert.strictEqual(s.statusLabel, 'API TEMPORARILY UNAVAILABLE');
  assert.strictEqual(s.statusLabel.includes('BROKER'), false);
});

test('7. Remote relay not configured -> CONFIGURATION_REQUIRED', () => {
  const s = evaluateConnectionTruth({
    apiAvailable: true,
    isRemote: true,
    relayConfigured: false,
  });
  assert.strictEqual(s.overall, 'CONFIGURATION_REQUIRED');
  assert.strictEqual(s.layers.remoteTelemetry, 'NOT_CONFIGURED');
  assert.strictEqual(s.statusLabel, 'REMOTE RELAY NOT CONFIGURED');
});

test('8. Remote telemetry stale -> TELEMETRY_STALE / remote STALE', () => {
  const s = evaluateConnectionTruth({
    apiAvailable: true,
    isRemote: true,
    relayConfigured: true,
    bridgeReachable: true,
    terminalConnected: true,
    eaHeartbeatPresent: true,
    heartbeatAgeMs: 60_000,
  });
  assert.strictEqual(s.overall, 'TELEMETRY_STALE');
  assert.strictEqual(s.layers.remoteTelemetry, 'STALE');
  assert.strictEqual(s.layers.ea, 'HEARTBEAT_STALE');
});

test('9-10-11-15. Recovery sequences (API, Bridge, Connector, transient failure)', () => {
  // API restart with healthy MT5
  assert.strictEqual(evaluateConnectionTruth({ apiAvailable: false }).overall, 'TELEMETRY_UNAVAILABLE');
  assert.strictEqual(
    evaluateConnectionTruth({
      apiAvailable: true, bridgeReachable: true, terminalConnected: true,
      eaHeartbeatPresent: true, heartbeatAgeMs: 500, connectorOnline: true, liveQuotesAvailable: true,
    }).overall,
    'CONNECTED_READ_ONLY'
  );
  // Bridge restart
  assert.strictEqual(evaluateConnectionTruth({ apiAvailable: true, bridgeReachable: false }).overall, 'DISCONNECTED');
  assert.strictEqual(
    evaluateConnectionTruth({
      apiAvailable: true, bridgeReachable: true, terminalConnected: true,
      eaHeartbeatPresent: true, heartbeatAgeMs: 1200, connectorOnline: true, liveQuotesAvailable: true,
    }).overall,
    'CONNECTED_READ_ONLY'
  );
  // Connector restart
  assert.strictEqual(
    evaluateConnectionTruth({
      apiAvailable: true, bridgeReachable: true, terminalConnected: true,
      eaHeartbeatPresent: true, heartbeatAgeMs: 1000, connectorOnline: false,
    }).overall,
    'PARTIALLY_CONNECTED'
  );
  assert.strictEqual(
    evaluateConnectionTruth({
      apiAvailable: true, bridgeReachable: true, terminalConnected: true,
      eaHeartbeatPresent: true, heartbeatAgeMs: 1000, connectorOnline: true, liveQuotesAvailable: true,
    }).overall,
    'CONNECTED_READ_ONLY'
  );
});

test('12. Invalid telemetry payload -> TELEMETRY_UNAVAILABLE', () => {
  const s = evaluateConnectionTruth({
    apiAvailable: true,
    bridgeReachable: true,
    terminalConnected: true,
    invalidTelemetry: true,
  });
  assert.strictEqual(s.overall, 'TELEMETRY_UNAVAILABLE');
  assert.strictEqual(s.statusLabel, 'INVALID TELEMETRY PAYLOAD');
});

test('13. Missing authentication -> AUTHENTICATION_FAILED', () => {
  const s = evaluateConnectionTruth({
    apiAvailable: true,
    authValid: false,
  });
  assert.strictEqual(s.overall, 'AUTHENTICATION_FAILED');
  assert.strictEqual(s.statusLabel, 'AUTHENTICATION REQUIRED');
});

test('14. Unknown connection state -> UNKNOWN', () => {
  const s = evaluateConnectionTruth({});
  assert.strictEqual(s.overall, 'UNKNOWN');
  assert.strictEqual(s.statusLabel, 'MT5 STATUS UNKNOWN');
});

test('16. Permanent failure / HTTP 200 without EA never falsely recovers', () => {
  const s = evaluateConnectionTruth({
    apiAvailable: true,
    bridgeReachable: true,
    eaHeartbeatPresent: false,
    heartbeatAgeMs: null,
    terminalConnected: null,
  });
  assert.strictEqual(s.overall, 'PARTIALLY_CONNECTED');
  assert.strictEqual(s.layers.ea, 'NOT_ATTACHED');
  assert.strictEqual(s.statusLabel, 'LOCAL BRIDGE ONLINE — NO EA');
  assert.notStrictEqual(s.overall, 'CONNECTED_READ_ONLY');
});

test('17. EA logging hygiene gates routine verbose HTTP prints while preserving errors & READ_ONLY', () => {
  const mq5 = fs.readFileSync(path.resolve(process.cwd(), 'mql5/Experts/FEF_HTTP_Bridge.mq5'), 'utf8');
  assert(mq5.includes('input bool     InpVerboseHttpLogs        = false;'));
  assert(mq5.includes('if(InpVerboseHttpLogs && endpoint != "/mt5/candles")'));
  assert(mq5.includes('if(InpVerboseHttpLogs && g_candle_batch_seq % 5 == 1)'));
  // Critical error/security logs remain unconditional
  assert(mq5.includes('Print("[FEF-HTTP] Request failed to ", endpoint'));
  assert(mq5.includes('Print("✕ [FEF-HTTP] Authentication failed!'));
  assert(mq5.includes('GLOBAL_READ_ONLY_LOCK'));
  assert.strictEqual(CANONICAL_EXECUTION_MODE, 'READ_ONLY');
  assert.strictEqual(MT5_ORDER_TRANSPORT_ENABLED, false);
  assert.strictEqual(isMt5OrderTransportAllowed(), false);
});

console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
if (failed > 0) process.exit(1);
