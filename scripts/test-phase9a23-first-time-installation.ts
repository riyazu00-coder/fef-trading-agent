/**
 * FEF CORTEX — PHASE 9A.23 FIRST-TIME INSTALLATION & PORTABILITY SUITE
 *
 * Isolated static + mock/unit tests for new-PC setup scenarios.
 * Does NOT claim a fresh physical PC was tested live.
 */

import assert from 'assert';
import fs from 'fs';
import path from 'path';
import {
  resolvePortableSetupProfilePath,
  evaluateSystemCompatibility,
  sanitizePortableProfile,
  getSetupCompletionBanner,
} from '../src/lib/setup/first-time-setup-model';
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

function main() {
  console.log('================================================================');
  console.log('FEF CORTEX: PHASE 9A.23 FIRST-TIME INSTALLATION SUITE');
  console.log('================================================================\n');

  const installScript = fs.readFileSync(path.resolve(process.cwd(), 'scripts/windows/install-fef-cortex.ps1'), 'utf8');
  const modelSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/setup/first-time-setup-model.ts'), 'utf8');

  test('1. Portable profile path adapts to arbitrary Windows user profiles (never hardcoded HP)', () => {
    const p = resolvePortableSetupProfilePath({ USERPROFILE: 'C:\\Users\\AliceTrader' });
    assert(p.includes('AliceTrader'));
    assert(p.includes('.fef'));
    assert.strictEqual(p.includes('HP'), false);
    const installCodeOnly = installScript.replace(/^\s*#.*$/gm, '');
    assert.strictEqual(/C:\\Users\\HP/i.test(installCodeOnly), false);
    assert.strictEqual(/C:\\Users\\HP/i.test(modelSrc.replace(/never assumes C:\\Users\\HP/gi, '')), false);
  });

  test('2. System compatibility reports READY / ACTION_REQUIRED / BLOCKED accurately', () => {
    const ok = evaluateSystemCompatibility({
      platform: 'win32',
      arch: 'x64',
      nodeVersion: 'v22.24.0',
      hasBuildId: true,
      hasBridgeScript: true,
      hasConnectorScript: true,
      hasSupervisorScript: true,
    });
    assert.strictEqual(ok.overall, 'READY');

    const missingBuild = evaluateSystemCompatibility({
      platform: 'win32',
      arch: 'x64',
      nodeVersion: 'v22.24.0',
      hasBuildId: false,
      hasBridgeScript: true,
      hasConnectorScript: true,
      hasSupervisorScript: true,
    });
    assert.strictEqual(missingBuild.overall, 'ACTION_REQUIRED');

    const missingScripts = evaluateSystemCompatibility({
      platform: 'win32',
      arch: 'x64',
      nodeVersion: 'v22.24.0',
      hasBuildId: true,
      hasBridgeScript: false,
      hasConnectorScript: true,
      hasSupervisorScript: true,
    });
    assert.strictEqual(missingScripts.overall, 'BLOCKED');

    const withPorts = evaluateSystemCompatibility({
      platform: 'win32',
      arch: 'x64',
      nodeVersion: 'v22.24.0',
      hasBuildId: true,
      hasBridgeScript: true,
      hasConnectorScript: true,
      hasSupervisorScript: true,
      portConflicts: [3000, 5556],
    });
    assert.strictEqual(withPorts.overall, 'WARNING');
  });

  test('3. Portable profile rejects forbidden secrets/passwords/tokens', () => {
    for (const badKey of ['password', 'bridgeToken', 'deviceSecret', 'apiKey', 'service_role_key', 'privateKey']) {
      assert.throws(() => sanitizePortableProfile({ [badKey]: 'should-fail' }), /FORBIDDEN_PROFILE_FIELD/);
    }
    const clean = sanitizePortableProfile({
      selectedTerminalId: 'ABCD1234',
      eaStatus: 'VERIFIED_RELEASE',
      connectorConfigured: true,
      startupAutomationState: 'VERIFIED',
      deviceEnrolled: true,
      lastVerifiedState: 'CONNECTED',
    });
    assert.strictEqual(clean.selectedTerminalId, 'ABCD1234');
    assert.strictEqual(clean.operatingMode, 'READ_ONLY');
  });

  test('4. Truthful completion banner NEVER reports COMPLETE when partial', () => {
    assert.strictEqual(
      getSetupCompletionBanner({ connected: true, startupVerified: false, eaInstalled: true, operatingMode: 'READ_ONLY' }).label,
      'SETUP PARTIAL — ACTION REQUIRED'
    );
    assert.strictEqual(
      getSetupCompletionBanner({ connected: false, startupVerified: true, eaInstalled: true, operatingMode: 'READ_ONLY' }).label,
      'SETUP PARTIAL — ACTION REQUIRED'
    );
    assert.strictEqual(
      getSetupCompletionBanner({ connected: true, startupVerified: true, eaInstalled: false, operatingMode: 'READ_ONLY' }).label,
      'SETUP PARTIAL — ACTION REQUIRED'
    );
    assert.strictEqual(
      getSetupCompletionBanner({ connected: true, startupVerified: true, eaInstalled: true, operatingMode: 'READ_ONLY' }).label,
      'FEF CORTEX SETUP COMPLETE'
    );
  });

  test('5. Bootstrap script is idempotent, preserves EA, never auto-elevates or deletes tasks', () => {
    assert(installScript.includes('MULTIPLE_TERMINALS_DETECTED'));
    assert(installScript.includes('BRIDGE_NOT_INSTALLED'));
    assert(installScript.includes('STARTUP_CONFIGURATION_REQUIRED'));
    assert(installScript.includes('preserved without overwrite'));
    assert(installScript.includes('$UseStartupFolderFallback'));
    assert(installScript.includes('FEF CORTEX SETUP COMPLETE'));
    assert(installScript.includes('SETUP PARTIAL - ACTION REQUIRED'));
    assert.strictEqual(/-Verb\s+RunAs/i.test(installScript), false);
    assert.strictEqual(/Unregister-ScheduledTask/i.test(installScript), false);
    assert.strictEqual(/Invoke-WebRequest.*\.exe/i.test(installScript), false);
  });

  test('6. READ_ONLY & GLOBAL_READ_ONLY_LOCK preserved', () => {
    assert.strictEqual(CANONICAL_EXECUTION_MODE, 'READ_ONLY');
    assert.strictEqual(MT5_ORDER_TRANSPORT_ENABLED, false);
    assert.strictEqual(isMt5OrderTransportAllowed(), false);
  });

  console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main();
