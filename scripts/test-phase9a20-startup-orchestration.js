#!/usr/bin/env node
/**
 * FEF CORTEX — PHASE 9A.20 FULL-STACK STARTUP ORCHESTRATION TEST SUITE
 *
 * Isolated static + mock/unit verification.
 * Does NOT restart or disturb live MT5, Bridge, Connector, Supervisor, or API.
 * Does NOT claim real Windows reboot verification.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
  ConnectivitySupervisor,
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
  console.log('FEF CORTEX: PHASE 9A.20 STARTUP ORCHESTRATION SUITE');
  console.log('================================================================\n');

  const winDir = path.resolve(__dirname, 'windows');
  const apiScript = fs.readFileSync(path.join(winDir, 'start-cortex-api.ps1'), 'utf8');
  const supScript = fs.readFileSync(path.join(winDir, 'start-mt5-supervisor.ps1'), 'utf8');
  const setupScript = fs.readFileSync(path.join(winDir, 'setup-mt5-autostart.ps1'), 'utf8');

  await test('1. Cortex API launcher binds strictly to loopback 127.0.0.1:3000 & checks BUILD_ID', () => {
    assert(apiScript.includes('start -H 127.0.0.1 -p 3000'));
    assert(apiScript.includes('.next\\BUILD_ID'));
    assert(apiScript.includes('ADOPTED_HEALTHY'));
    assert(apiScript.includes('Test-CortexApiReady'));
    assert(apiScript.includes('READINESS_TIMEOUT'));
    assert(apiScript.includes('MISSING_BUILD_ID'));
  });

  await test('2. PID reuse protection validates command-line identity in BOTH launchers', () => {
    assert(apiScript.includes('Get-CimInstance Win32_Process'));
    assert(apiScript.includes('STALE_PID_CLEARED'));
    assert(supScript.includes('Get-CimInstance Win32_Process'));
    assert(supScript.includes("fef-bridge-supervisor\\.js"));
    assert(supScript.includes('STALE_PID_CLEARED'));
  });

  await test('3. Single authoritative startup dependency order (API -> Supervisor -> Bridge/Connector)', () => {
    const step1Idx = supScript.indexOf('STEP1_ENSURE_CORTEX_API');
    const step2Idx = supScript.indexOf('fef-bridge-supervisor.js');
    assert(step1Idx > 0 && step2Idx > step1Idx, 'Cortex API check must precede Supervisor launch');
    assert(supScript.includes('Test-SupervisorReady'));
    assert(supScript.includes('READINESS_TIMEOUT'));
    assert(supScript.includes('ALREADY_RUNNING'));
  });

  await test('4. Scheduled Task hardening preserves Limited RunLevel & zero secrets', () => {
    assert(setupScript.includes('-ConfirmInstall'));
    assert(setupScript.includes('-RunLevel Limited'));
    assert(setupScript.includes('-NonInteractive'));
    assert(setupScript.includes('PT45S'));
    assert(setupScript.includes('-StartWhenAvailable'));
    assert(setupScript.includes('-MultipleInstances IgnoreNew'));
    assert(setupScript.includes('-ExecutionTimeLimit'));
    assert.strictEqual(
      /secret|token|password|apikey/i.test(
        setupScript
          .replace(/zero secrets|no secrets/gi, '')
          .replace(/\(token\|secret\|password\|apikey\|bearer\)/gi, '')
      ),
      false
    );
  });

  await test('5. Bounded retry backoff & duplicate PID helper behavior', () => {
    assert.strictEqual(computeBackoffMs(1), 1000);
    assert.strictEqual(computeBackoffMs(3), 4000);
    assert.strictEqual(computeBackoffMs(10), 30000);
    assert.strictEqual(isPidAlive(process.pid), true);
    assert.strictEqual(isPidAlive(99999999), false);
  });

  await test('6. Truthful ONLINE/OFFLINE state distinction when Cortex API is offline', async () => {
    const sup = new ConnectivitySupervisor({ persistState: false });
    sup.bridgeProcess = { pid: 1001 };
    sup.queryLocalBridgeHealth = async () => ({
      success: true,
      localBridge: 'ONLINE',
      heartbeatAgeMs: 250,
      mt5Connected: true,
      quotes: { XAUUSD: { bid: 3625.1, ask: 3625.3, digits: 3, timestamp: Date.now() - 300, ageMs: 300 } },
    });
    sup.queryRemoteRelayHealth = async () => null;
    sup.queryLocalCortexApiHealth = async () => null;
    await sup.runHealthCycle();

    assert.strictEqual(sup.healthState.localBridge, 'ONLINE');
    assert.strictEqual(sup.healthState.localCortexApi, 'OFFLINE');
    assert(sup.healthState.statusFlags.includes('BRIDGE_ONLINE'));
    assert.strictEqual(sup.healthState.statusFlags.includes('LOCAL_CORTEX_ONLINE'), false);
    assert.strictEqual(sup.healthState.execution, 'READ_ONLY');
  });

  await test('7. Secret redaction protects launcher & supervisor logs', () => {
    const leaked = 'Authorization: Bearer my.secret.token token=abcdef123456 password="xyz"';
    const clean = redactSecrets(leaked);
    assert.strictEqual(clean.includes('my.secret.token'), false);
    assert.strictEqual(clean.includes('abcdef123456'), false);
    assert.strictEqual(clean.includes('"xyz"'), false);
  });

  await test('8. READ_ONLY & GLOBAL_READ_ONLY_LOCK preserved in launcher/supervisor scripts', () => {
    assert.strictEqual(/PLACE_ORDER|OrderSend|DEMO_EXECUTION|LIVE_EXECUTION/i.test(apiScript), false);
    assert.strictEqual(/PLACE_ORDER|OrderSend|DEMO_EXECUTION|LIVE_EXECUTION/i.test(supScript), false);
    const supCode = fs.readFileSync(path.resolve(__dirname, 'fef-bridge-supervisor.js'), 'utf8');
    assert(supCode.includes('execution: "READ_ONLY"'));
  });

  console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal Phase 9A.20 test error:', err);
  process.exit(1);
});
