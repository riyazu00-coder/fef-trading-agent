/**
 * FEF CORTEX — PHASE 9B MT5 FAST CONNECT & HARDENING TEST SUITE
 *
 * Tests:
 * 1. Bounded exponential backoff calculation in local connector agent.
 * 2. Connector duplicate start() guard & clean stop().
 * 3. Bridge keep-alive & timeout configuration.
 * 4. Bridge hot-path HTTP debug logging gated behind FEF_BRIDGE_DEBUG_HTTP=1.
 * 5. Bridge evaluateBridgeHealth() separates bridgeReachable, terminalConnected,
 *    eaHeartbeatFresh, liveQuotesAvailable, and staleQuotesCount.
 * 6. Bridge quote freshness rejects stale / zero-price quotes cleanly.
 * 7. MT5HttpClient timeout / offline handling & independence from PostgreSQL failure.
 * 8. SupabaseLicenseRepository timeout wrapper present without affecting MT5 health.
 * 9. MT5TelemetryContext bounded backoff & unmount cleanup contract.
 * 10. Global READ_ONLY invariant & PLACE_ORDER locked.
 */

import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { MT5HttpClient } from '../src/lib/bridge/mt5-http-client';
import { CANONICAL_EXECUTION_MODE, MT5_ORDER_TRANSPORT_ENABLED, isMt5OrderTransportAllowed } from '../src/lib/execution/execution-policy';

// CommonJS modules
const bridge = require('../scripts/mt5-http-bridge-service.js');
const connector = require('../scripts/fef-local-connector-agent.js');

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`  FAIL: ${name} -> ${err.message}`);
    failed++;
  }
}

async function main() {
  console.log('================================================================');
  console.log('FEF CORTEX: PHASE 9B MT5 FAST CONNECT TEST SUITE');
  console.log('================================================================\n');

  await test('1. Connector computeBackoffDelayMs scales exponentially and caps strictly', () => {
    assert.strictEqual(connector.computeBackoffDelayMs(0, 2000, 10000), 2000);
    assert.strictEqual(connector.computeBackoffDelayMs(1, 2000, 10000), 3000);
    assert.strictEqual(connector.computeBackoffDelayMs(2, 2000, 10000), 4500);
    assert.strictEqual(connector.computeBackoffDelayMs(3, 2000, 10000), 6750);
    assert.strictEqual(connector.computeBackoffDelayMs(10, 2000, 10000), 10000);
    assert.strictEqual(connector.computeBackoffDelayMs(100, 2000, 10000), 10000);
  });

  await test('2. Connector keeps single-flight guard, keepAlive agent, and structured logs', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'scripts/fef-local-connector-agent.js'), 'utf8');
    assert(src.includes('keepAlive: true'));
    assert(src.includes('DUPLICATE_START_IGNORED'));
    assert(src.includes('isLocalCycleRunning'));
    assert(src.includes('isCloudCycleRunning'));
    assert(src.includes('if (isConnected) {')); // candle sync skipped when offline
    assert(src.includes('Promise.all(')); // bounded concurrent candle sync
    assert(src.includes('[CONNECTOR-EVENT]'));
  });

  await test('3. Bridge configures persistent loopback keep-alive and request timeouts', () => {
    assert.strictEqual(bridge.HOST, '127.0.0.1');
    assert.strictEqual(bridge.PORT, 5556);
    assert(bridge.server.keepAliveTimeout >= 60000);
    assert(bridge.server.headersTimeout > bridge.server.keepAliveTimeout);
    assert(bridge.server.requestTimeout > 0 && bridge.server.requestTimeout <= 30000);
  });

  await test('4. Bridge hot-path HTTP byte logging is gated behind FEF_BRIDGE_DEBUG_HTTP=1', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'scripts/mt5-http-bridge-service.js'), 'utf8');
    assert(src.includes("const DEBUG_HTTP = process.env.FEF_BRIDGE_DEBUG_HTTP === '1';"));
    assert(src.includes('if (DEBUG_HTTP) {'));
    assert(src.includes('[BRIDGE-EVENT]'));
  });

  await test('5. Bridge evaluateBridgeHealth separates reachability, heartbeat, terminal, and stale quotes', () => {
    const now = Date.now();
    // Reset test state cleanly
    const origHb = bridge.bridgeState.lastHeartbeat;
    const origConn = bridge.bridgeState.terminal.terminalConnected;
    const origQuotes = { ...bridge.bridgeState.quotes };
    try {
      // No EA heartbeat
      bridge.bridgeState.lastHeartbeat = 0;
      bridge.bridgeState.terminal.terminalConnected = false;
      bridge.bridgeState.quotes = {};
      const noEa = bridge.evaluateBridgeHealth(now);
      assert.strictEqual(noEa.bridgeReachable, true);
      assert.strictEqual(noEa.eaHeartbeatFresh, false);
      assert.strictEqual(noEa.mt5Connected, false);
      assert.strictEqual(noEa.state, 'BRIDGE_ONLINE_NO_EA');

      // Fresh heartbeat + terminal disconnected
      bridge.bridgeState.lastHeartbeat = now - 500;
      bridge.bridgeState.terminal.terminalConnected = false;
      const disc = bridge.evaluateBridgeHealth(now);
      assert.strictEqual(disc.eaHeartbeatFresh, true);
      assert.strictEqual(disc.terminalConnected, false);
      assert.strictEqual(disc.mt5Connected, false);
      assert.strictEqual(disc.state, 'TERMINAL_DISCONNECTED');

      // Fresh heartbeat + connected + 1 fresh quote + 1 stale quote
      bridge.bridgeState.lastHeartbeat = now - 500;
      bridge.bridgeState.terminal.terminalConnected = true;
      bridge.bridgeState.quotes = {
        BTCUSD: { canonicalSymbol: 'BTCUSD', bid: 95000, ask: 95010, timestamp: now - 1000 },
        ETHUSD: { canonicalSymbol: 'ETHUSD', bid: 3200, ask: 3202, timestamp: now - 120000 },
      };
      const mixed = bridge.evaluateBridgeHealth(now);
      assert.strictEqual(mixed.mt5Connected, true);
      assert.strictEqual(mixed.liveQuotesAvailable, true);
      assert.strictEqual(mixed.liveQuotesCount, 1);
      assert.strictEqual(mixed.staleQuotesCount, 1);
      assert.strictEqual(mixed.operatingMode, 'READ_ONLY');

      // Stale heartbeat (>20s) forces mt5Connected=false even with fresh quote
      bridge.bridgeState.lastHeartbeat = now - 25000;
      const staleHb = bridge.evaluateBridgeHealth(now);
      assert.strictEqual(staleHb.eaHeartbeatFresh, false);
      assert.strictEqual(staleHb.mt5Connected, false);
      assert.strictEqual(staleHb.liveQuotesAvailable, false);
      assert.strictEqual(staleHb.state, 'STALE');
    } finally {
      bridge.bridgeState.lastHeartbeat = origHb;
      bridge.bridgeState.terminal.terminalConnected = origConn;
      bridge.bridgeState.quotes = origQuotes;
    }
  });

  await test('6. Bridge evaluateQuoteFreshness rejects zero/missing and stale crypto quotes', () => {
    const now = Date.now();
    assert.strictEqual(bridge.evaluateQuoteFreshness('BTCUSD', { bid: 0, ask: 0, timestamp: now }, now).freshness, 'UNAVAILABLE');
    assert.strictEqual(bridge.evaluateQuoteFreshness('BTCUSD', { bid: 95000, ask: 95010, timestamp: now - 45000 }, now).isStale, true);
    assert.strictEqual(bridge.evaluateQuoteFreshness('BTCUSD', { bid: 95000, ask: 95010, timestamp: now - 2000 }, now).freshness, 'FRESH');
  });

  await test('7. MT5HttpClient fails closed offline & stays independent of PostgreSQL config', async () => {
    const prevMode = process.env.FEF_LICENSE_STORAGE_MODE;
    const prevUrl = process.env.SUPABASE_URL;
    const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    process.env.FEF_LICENSE_STORAGE_MODE = 'supabase';
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;

    try {
      const deadClient = new MT5HttpClient({
        baseUrl: 'http://127.0.0.1:59999', // unused closed port
        token: 'a'.repeat(40),
        timeoutMs: 400,
      });
      const res = await deadClient.getStatus();
      assert.strictEqual(res.mt5Connected, false);
      assert.strictEqual(res.bridgeReachable, false);
      assert.strictEqual(res.state, 'BRIDGE_OFFLINE');
      assert.strictEqual(res.operatingMode, 'READ_ONLY');
    } finally {
      if (prevMode !== undefined) process.env.FEF_LICENSE_STORAGE_MODE = prevMode; else delete process.env.FEF_LICENSE_STORAGE_MODE;
      if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl; else delete process.env.SUPABASE_URL;
      if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey; else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    }
  });

  await test('8. MT5HttpClient uses cache no-store, finally clearTimeout, and 2000ms loopback timeout', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/bridge/mt5-http-client.ts'), 'utf8');
    assert(src.includes('timeoutMs: 2000'));
    assert(src.includes("cache: 'no-store'"));
    assert(src.includes('} finally {\n      clearTimeout(timeout);') || src.includes('} finally {\r\n      clearTimeout(timeout);'));
  });

  await test('9. SupabaseLicenseRepository configures bounded AbortController request timeout', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/licensing/storage/supabase-repository.ts'), 'utf8');
    assert(src.includes('FEF_DB_TIMEOUT_MS'));
    assert(src.includes('global: { fetch: timeoutFetch }'));
  });

  await test('10. MT5TelemetryContext uses bounded backoff & unmount cleanup; READ_ONLY active', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'src/context/MT5TelemetryContext.tsx'), 'utf8');
    assert(src.includes('let cancelled = false;'));
    assert(src.includes('Math.pow(1.5, Math.min(failures - 1, 4))'));
    assert(src.includes('if (pollTimer) clearTimeout(pollTimer);'));
    assert.strictEqual(CANONICAL_EXECUTION_MODE, 'READ_ONLY');
    assert.strictEqual(MT5_ORDER_TRANSPORT_ENABLED, false);
    assert.strictEqual(isMt5OrderTransportAllowed(), false);
  });

  console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal Phase 9B test error:', err);
  process.exit(1);
});