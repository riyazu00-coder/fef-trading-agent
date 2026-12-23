#!/usr/bin/env node
/**
 * FEF CORTEX — PHASE 9A.17 SUPERVISOR RECOVERY, BACKOFF & SAFETY SUITE
 * Isolated unit/mock tests — does NOT disrupt live MT5, Bridge, Connector, or Next.js.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
  ConnectivitySupervisor,
  SAFE_SYSTEM_ENV_KEYS,
  buildBridgeChildEnv,
  buildConnectorChildEnv,
  redactSecrets,
  computeBackoffMs,
  isPidAlive,
} = require('./fef-bridge-supervisor');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name} -> ${err.message}`);
    failed++;
  }
}

async function main() {
  console.log('================================================================');
  console.log('FEF CORTEX: PHASE 9A.17 SUPERVISOR RECOVERY & SAFETY SUITE');
  console.log('================================================================\n');

  await test('1. Windows env allowlist preserves critical paths & excludes unrelated secrets', () => {
    for (const k of ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMROOT', 'PATH']) {
      assert(SAFE_SYSTEM_ENV_KEYS.includes(k), `Missing ${k} in SAFE_SYSTEM_ENV_KEYS`);
    }
    const fakeEnv = {
      PATH: 'C:\\Windows',
      APPDATA: 'C:\\Users\\Test\\AppData\\Roaming',
      USERPROFILE: 'C:\\Users\\Test',
      FEF_BRIDGE_TOKEN: 'bridge-tok-dummy',
      SUPABASE_SERVICE_ROLE_KEY: 'must-not-leak',
      RANDOM_SECRET: 'must-not-leak',
    };
    const bEnv = buildBridgeChildEnv(fakeEnv, 5556);
    assert.strictEqual(bEnv.APPDATA, fakeEnv.APPDATA);
    assert.strictEqual(bEnv.USERPROFILE, fakeEnv.USERPROFILE);
    assert.strictEqual(bEnv.SUPABASE_SERVICE_ROLE_KEY, undefined);
    assert.strictEqual(bEnv.RANDOM_SECRET, undefined);

    const cEnv = buildConnectorChildEnv(fakeEnv, 'http://127.0.0.1:5556');
    assert.strictEqual(cEnv.APPDATA, fakeEnv.APPDATA);
    assert.strictEqual(cEnv.SUPABASE_SERVICE_ROLE_KEY, undefined);
  });

  await test('2. Bounded exponential backoff (1s -> 2s -> 4s -> 8s -> 16s -> 30s cap)', () => {
    assert.strictEqual(computeBackoffMs(1), 1000);
    assert.strictEqual(computeBackoffMs(2), 2000);
    assert.strictEqual(computeBackoffMs(3), 4000);
    assert.strictEqual(computeBackoffMs(4), 8000);
    assert.strictEqual(computeBackoffMs(5), 16000);
    assert.strictEqual(computeBackoffMs(6), 30000);
    assert.strictEqual(computeBackoffMs(20), 30000);
  });

  await test('3. Secret redaction masks tokens, bearer headers, passwords & long hex', () => {
    const raw = 'Authorization: Bearer abc123.xyz token=supersecret password="pw" key=' + 'a'.repeat(64);
    const clean = redactSecrets(raw);
    assert.strictEqual(clean.includes('abc123'), false);
    assert.strictEqual(clean.includes('supersecret'), false);
    assert.strictEqual(clean.includes('"pw"'), false);
    assert.strictEqual(clean.includes('a'.repeat(48)), false);
    assert(clean.includes('[REDACTED]'));
  });

  await test('4. Duplicate PID protection detects live vs dead PIDs', () => {
    assert.strictEqual(isPidAlive(process.pid), true);
    assert.strictEqual(isPidAlive(0), false);
    assert.strictEqual(isPidAlive(-1), false);
    assert.strictEqual(isPidAlive(99999999), false);
  });

  await test('5. Truthful layered status flags (healthy pipeline)', async () => {
    const sup = new ConnectivitySupervisor({ persistState: false });
    sup.bridgeProcess = { pid: 1001 }; // mock handle so healthCycle does not spawn real child
    sup.queryLocalBridgeHealth = async () => ({
      success: true,
      localBridge: 'ONLINE',
      heartbeatAgeMs: 250,
      mt5Connected: true,
      terminal: { broker: 'Exness Technologies Ltd', server: 'Exness-MT5Trial16' },
      quotes: { XAUUSD: { bid: 3620.1, ask: 3620.3, digits: 3, timestamp: Date.now() - 300, ageMs: 300 } },
    });
    sup.queryRemoteRelayHealth = async () => null;
    sup.queryLocalCortexApiHealth = async () => ({ httpStatus: 200, body: { success: true } });
    sup.lastConnectorPush = Date.now() - 500;
    sup.lastConnectorSuccess = true;
    await sup.runHealthCycle();

    assert.strictEqual(sup.healthState.eaConnected, true);
    assert.strictEqual(sup.healthState.localCortexApi, 'ONLINE');
    assert(sup.healthState.statusFlags.includes('MT5_TERMINAL_CONNECTED'));
    assert(sup.healthState.statusFlags.includes('EA_CONNECTED'));
    assert(sup.healthState.statusFlags.includes('BRIDGE_ONLINE'));
    assert(sup.healthState.statusFlags.includes('LOCAL_CORTEX_ONLINE'));
    assert.strictEqual(sup.healthState.statusFlags.includes('TELEMETRY_STALE'), false);
    assert.strictEqual(sup.healthState.execution, 'READ_ONLY');
  });

  await test('6. Temporary API failure & stale quote accurately flag OFFLINE / TELEMETRY_STALE', async () => {
    const sup = new ConnectivitySupervisor({ persistState: false });
    sup.bridgeProcess = { pid: 1001 };
    sup.queryLocalBridgeHealth = async () => ({
      success: true,
      localBridge: 'ONLINE',
      heartbeatAgeMs: 1200,
      mt5Connected: true,
      quotes: { XAUUSD: { bid: 3620.1, ask: 3620.3, digits: 3, timestamp: Date.now() - 25000, ageMs: 25000 } },
    });
    sup.queryRemoteRelayHealth = async () => null;
    sup.queryLocalCortexApiHealth = async () => null; // API temporarily down
    await sup.runHealthCycle();

    assert.strictEqual(sup.healthState.localCortexApi, 'OFFLINE');
    assert.strictEqual(sup.healthState.statusFlags.includes('LOCAL_CORTEX_ONLINE'), false);
    assert(sup.healthState.statusFlags.includes('TELEMETRY_STALE'));
  });

  await test('7. MT5 terminal unavailable reports DISCONNECTED & REFERENCE fallback', async () => {
    const sup = new ConnectivitySupervisor({ persistState: false });
    sup.bridgeProcess = { pid: 1001 };
    sup.queryLocalBridgeHealth = async () => ({
      success: true,
      localBridge: 'ONLINE',
      heartbeatAgeMs: 35000,
      mt5Connected: false,
    });
    sup.queryRemoteRelayHealth = async () => null;
    sup.queryLocalCortexApiHealth = async () => ({ httpStatus: 200, body: { success: true } });
    await sup.runHealthCycle();

    assert.strictEqual(sup.healthState.mt5Terminal, 'DISCONNECTED');
    assert.strictEqual(sup.healthState.eaConnected, false);
    assert.strictEqual(sup.healthState.priceAuthority, 'REFERENCE');
    assert.strictEqual(sup.healthState.statusFlags.includes('MT5_TERMINAL_CONNECTED'), false);
    assert.strictEqual(sup.healthState.statusFlags.includes('EA_CONNECTED'), false);
  });

  await test('8. Rapid crash loop protection triggers RECOVERY_FAILED at threshold 5', () => {
    const sup = new ConnectivitySupervisor({ persistState: false });
    const history = [];
    for (let i = 0; i < 4; i++) assert.strictEqual(sup.recordCrash(history), false);
    assert.strictEqual(sup.recordCrash(history), true);
  });

  await test('9. Opt-in Windows control scripts exist with least privilege (RunLevel Limited)', () => {
    const winDir = path.resolve(__dirname, 'windows');
    for (const f of [
      'start-mt5-supervisor.ps1',
      'stop-mt5-supervisor.ps1',
      'status-mt5-supervisor.ps1',
      'setup-mt5-autostart.ps1',
      'remove-mt5-autostart.ps1',
    ]) {
      assert(fs.existsSync(path.join(winDir, f)), `Missing ${f}`);
    }
    const setupSrc = fs.readFileSync(path.join(winDir, 'setup-mt5-autostart.ps1'), 'utf8');
    assert(setupSrc.includes('-ConfirmInstall'));
    assert(setupSrc.includes('-RunLevel Limited'));
  });

  console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal Phase 9A.17 test error:', err);
  process.exit(1);
});
