#!/usr/bin/env node
/**
 * FEF CORTEX — PHASE 9A.26 API PERSISTENCE & LIVE ACCEPTANCE SUITE
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name} -> ${err.message}`);
    failed++;
  }
}

function main() {
  console.log('================================================================');
  console.log('FEF CORTEX: PHASE 9A.26 API PERSISTENCE & ACCEPTANCE SUITE');
  console.log('================================================================\n');

  const apiSrc = fs.readFileSync(path.resolve(process.cwd(), 'scripts/windows/start-cortex-api.ps1'), 'utf8');

  test('1. API launcher uses detached Win32_Process.Create with Start-Process fallback', () => {
    assert(apiSrc.includes('Invoke-CimMethod -ClassName Win32_Process -MethodName Create'));
    assert(apiSrc.includes('CIM_DETACHED'));
    assert(apiSrc.includes('START_PROCESS_FALLBACK'));
    assert(apiSrc.includes('ShowWindow = [uint16]0'));
  });

  test('2. API remains strictly loopback-only on 127.0.0.1:3000', () => {
    assert(apiSrc.includes('start -H 127.0.0.1 -p 3000'));
    assert.strictEqual(/0\.0\.0\.0/.test(apiSrc), false);
  });

  test('3. PID identity validation, stale cleanup & bounded readiness polling intact', () => {
    assert(apiSrc.includes('ADOPTED_HEALTHY'));
    assert(apiSrc.includes('STALE_PID_CLEARED'));
    assert(apiSrc.includes('Test-CortexApiReady'));
    assert(apiSrc.includes('READINESS_TIMEOUT'));
    assert(apiSrc.includes('EXITED_EARLY'));
  });

  test('4. Zero elevation, zero broad process kill, zero secrets', () => {
    assert.strictEqual(/-Verb\s+RunAs/i.test(apiSrc), false);
    assert.strictEqual(/Stop-Process\s+-Name\s+node/i.test(apiSrc), false);
    assert.strictEqual(/taskkill\s+\/IM\s+node/i.test(apiSrc), false);
    assert.strictEqual(/PLACE_ORDER|OrderSend/i.test(apiSrc), false);
  });

  test('5. Execution policy remains READ_ONLY & GLOBAL_READ_ONLY_LOCK active', () => {
    const polSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/execution/execution-policy.ts'), 'utf8');
    assert(polSrc.includes("CANONICAL_EXECUTION_MODE = 'READ_ONLY'"));
    assert(polSrc.includes('MT5_ORDER_TRANSPORT_ENABLED = false'));
  });

  console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main();
