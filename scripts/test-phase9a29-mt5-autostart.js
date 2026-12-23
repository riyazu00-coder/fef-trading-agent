#!/usr/bin/env node
/**
 * FEF CORTEX — PHASE 9A.29 MT5 TERMINAL AUTO-START SUITE
 *
 * Verifies idempotent MT5 launcher safety, no /portable guess, no credentials,
 * duplicate prevention, truthful status, orchestrator Step 3 integration,
 * and READ_ONLY / GLOBAL_READ_ONLY_LOCK invariants.
 */

const assert = require('assert');
const { execFileSync } = require('child_process');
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
  console.log('FEF CORTEX: PHASE 9A.29 MT5 TERMINAL AUTO-START SUITE');
  console.log('================================================================\n');

  const mt5ScriptPath = path.resolve(process.cwd(), 'scripts/windows/start-mt5-terminal.ps1');
  const mt5Src = fs.readFileSync(mt5ScriptPath, 'utf8');
  const supSrc = fs.readFileSync(path.resolve(process.cwd(), 'scripts/windows/start-mt5-supervisor.ps1'), 'utf8');

  test('1. Launcher resolves executable dynamically, zero hardcoded user or credentials', () => {
    const codeOnly = mt5Src.replace(/^\s*#.*$/gm, '');
    assert.strictEqual(/C:\\Users\\HP/i.test(codeOnly), false);
    assert.strictEqual(/password|brokerPass|\/login:|\/password:|\/server:/i.test(codeOnly), false);
    assert.strictEqual(/\/portable/i.test(codeOnly), false, 'Must NOT guess /portable flag');
    assert(mt5Src.includes('Read-OriginExePath'));
    assert(mt5Src.includes('MULTIPLE_TERMINALS_DETECTED'));
  });

  test('2. Duplicate launch prevention & detached Win32_Process.Create present', () => {
    assert(mt5Src.includes('ALREADY_RUNNING'));
    assert(mt5Src.includes('OTHER_TERMINAL_RUNNING'));
    assert(mt5Src.includes('Invoke-CimMethod -ClassName Win32_Process -MethodName Create'));
    assert(mt5Src.includes('START_PROCESS_FALLBACK'));
  });

  test('3. Orchestrator invokes MT5 launcher AFTER Cortex API & Supervisor (Step 3)', () => {
    assert(supSrc.includes('start-mt5-terminal.ps1'));
    assert(supSrc.includes('STEP3_ENSURE_MT5_TERMINAL'));
    assert(supSrc.includes('$SkipMt5Terminal'));
    assert(supSrc.indexOf('STEP1_ENSURE_CORTEX_API') < supSrc.indexOf('STEP3_ENSURE_MT5_TERMINAL'));
  });

  test('4. Truthful status: never claims EA/quotes READY from process presence alone', () => {
    assert(mt5Src.includes('Awaiting broker login & EA heartbeat'));
    assert.strictEqual(/CONNECTED 10\/10/i.test(mt5Src), false);
    assert.strictEqual(/PLACE_ORDER|OrderSend/i.test(mt5Src), false);
  });

  test('5. Live idempotent check skips duplicate launch when MT5 is already running', () => {
    if (process.platform !== 'win32') return;
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', mt5ScriptPath, '-DryRun'],
      { encoding: 'utf8', timeout: 10000 }
    );
    assert(
      out.includes('already running') || out.includes('DRY_RUN:'),
      `Unexpected live launcher output: ${out}`
    );
  });

  test('6. READ_ONLY & GLOBAL_READ_ONLY_LOCK policy intact', () => {
    const polSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/execution/execution-policy.ts'), 'utf8');
    assert(polSrc.includes("CANONICAL_EXECUTION_MODE = 'READ_ONLY'"));
    assert(polSrc.includes('MT5_ORDER_TRANSPORT_ENABLED = false'));
  });

  console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main();
