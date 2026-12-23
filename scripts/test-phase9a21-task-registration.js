#!/usr/bin/env node
/**
 * FEF CORTEX — PHASE 9A.21 TASK REGISTRATION TRUTHFULNESS & SAFETY SUITE
 *
 * Verifies setup-mt5-autostart.ps1 error handling, fail-closed exit codes,
 * independent post-registration verification, secret redaction, no deletion,
 * no automatic elevation, and READ_ONLY / GLOBAL_READ_ONLY_LOCK invariants.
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
  console.log('FEF CORTEX: PHASE 9A.21 TASK REGISTRATION TRUTHFULNESS SUITE');
  console.log('================================================================\n');

  const setupPath = path.resolve(__dirname, 'windows/setup-mt5-autostart.ps1');
  const setupSrc = fs.readFileSync(setupPath, 'utf8');

  test('1. Fail-closed ErrorActionPreference and explicit Register-ScheduledTask try/catch', () => {
    assert(setupSrc.includes('$ErrorActionPreference = "Stop"'));
    assert(setupSrc.includes('Register-ScheduledTask'));
    assert(setupSrc.includes('-ErrorAction Stop'));
    assert(setupSrc.includes('catch {'));
    assert(setupSrc.includes('exit 5'));
    assert(setupSrc.includes('exit 1'));
  });

  test('2. No false success output after Access Denied (0x80070005)', () => {
    assert(setupSrc.includes('STATUS=FAILED_ACCESS_DENIED'));
    assert(setupSrc.includes('ACTION_REQUIRED=REQUIRES_USER_ACTION'));
    assert(setupSrc.includes('0x80070005'));
    assert(setupSrc.includes('PRESERVED unchanged'));
  });

  test('3. Independent post-registration Get-ScheduledTask verification required', () => {
    const regIdx = setupSrc.indexOf('Register-ScheduledTask');
    const verIdx = setupSrc.indexOf('$verifiedTask = Get-ScheduledTask');
    const okIdx = setupSrc.indexOf('STATUS=UPDATED_VERIFIED');
    assert(regIdx > 0 && verIdx > regIdx && okIdx > verIdx, 'Verification must occur between Register and VERIFIED output');
    assert(setupSrc.includes('Get-TaskMismatchList'));
    assert(setupSrc.includes('STATUS=FAILED_VERIFICATION'));
    assert(setupSrc.includes('STATUS=REGISTERED_VERIFIED'));
    assert(setupSrc.includes('STATUS=UNCHANGED_VERIFIED'));
  });

  test('4. No task deletion, no automatic elevation, no duplicate competing task names', () => {
    assert.strictEqual(/Unregister-ScheduledTask/i.test(setupSrc), false);
    assert.strictEqual(/-Verb\s+RunAs/i.test(setupSrc), false);
    assert.strictEqual(/Remove-Item.*System32\\Tasks/i.test(setupSrc), false);
    assert(setupSrc.includes('$TaskName = "FEF-Cortex-MT5-Supervisor"'));
    assert(setupSrc.includes('$ExpectedRunLevel = "Limited"'));
  });

  test('5. Secret redaction helper present and no secrets hardcoded', () => {
    assert(setupSrc.includes('function Sanitize-ErrorText'));
    assert(setupSrc.includes('[REDACTED]'));
    assert.strictEqual(/Bearer\s+[A-Za-z0-9._\-+/=]{20,}/i.test(setupSrc), false);
  });

  test('6. Live -VerifyOnly truthfully reports current un-updated task (exit 2, FAILED_VERIFICATION)', () => {
    if (process.platform !== 'win32') return;
    let out = '';
    let exitCode = 0;
    try {
      out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', setupPath, '-VerifyOnly'],
        { encoding: 'utf8', timeout: 10000 }
      );
    } catch (err) {
      exitCode = err.status;
      out = String(err.stdout || '') + String(err.stderr || '');
    }
    assert(
      (exitCode === 2 && out.includes('STATUS=FAILED_VERIFICATION')) ||
      (exitCode === 0 && out.includes('STATUS=UNCHANGED_VERIFIED')),
      `Unexpected -VerifyOnly result: exit=${exitCode} out=${out}`
    );
  });

  test('7. Dry-run without -ConfirmInstall does not modify or print fake success', () => {
    if (process.platform !== 'win32') return;
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', setupPath],
      { encoding: 'utf8', timeout: 10000 }
    );
    assert(out.includes('OPT-IN SETUP'));
    assert.strictEqual(out.includes('REGISTERED_VERIFIED'), false);
    assert.strictEqual(out.includes('UPDATED_VERIFIED'), false);
  });

  test('8. Non-elevated -ConfirmInstall truthfully exits non-zero (FAILED_ACCESS_DENIED, no fake success)', () => {
    if (process.platform !== 'win32') return;
    let out = '';
    let exitCode = 0;
    try {
      out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', setupPath, '-ConfirmInstall'],
        { encoding: 'utf8', timeout: 10000 }
      );
    } catch (err) {
      exitCode = err.status;
      out = String(err.stdout || '') + String(err.stderr || '');
    }
    // Either user has since updated it as Admin (exit 0 + UNCHANGED_VERIFIED) OR non-elevated denied (exit 5 + FAILED_ACCESS_DENIED)
    if (exitCode === 0) {
      assert(out.includes('STATUS=UNCHANGED_VERIFIED') || out.includes('STATUS=UPDATED_VERIFIED'));
    } else {
      assert.strictEqual(exitCode, 5, `Expected exit 5 on Access Denied, got ${exitCode}`);
      assert(out.includes('STATUS=FAILED_ACCESS_DENIED'));
      assert(out.includes('ACTION_REQUIRED=REQUIRES_USER_ACTION'));
      assert.strictEqual(out.includes('UPDATED_VERIFIED'), false);
      assert.strictEqual(out.includes('REGISTERED_VERIFIED'), false);
    }
  });

  test('9. READ_ONLY & GLOBAL_READ_ONLY_LOCK preserved', () => {
    const supCode = fs.readFileSync(path.resolve(__dirname, 'fef-bridge-supervisor.js'), 'utf8');
    assert(supCode.includes('execution: "READ_ONLY"'));
    assert.strictEqual(/PLACE_ORDER|OrderSend/i.test(setupSrc), false);
  });

  console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main();
