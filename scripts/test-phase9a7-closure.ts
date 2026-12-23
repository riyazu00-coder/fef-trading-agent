/**
 * FEF CORTEX — PHASE 9A.7 INDEPENDENT CLOSURE REGRESSION SUITE
 *
 * Verifies the specific Phase 9A.7 audit findings and cross-system invariants:
 *  1. Zero raw err.message leaks in /api/auth/member, /api/license/status, and /api/license/admin.
 *  2. Suspended member sessions fail closed on GET /api/auth/member, CHANGE_PASSWORD, and AUTHORIZE_DEVICE.
 *  3. Admin UI row actions enforce duplicate-submission protection (busyActionKey).
 *  4. getIdentityFilePath() avoids fs.existsSync/statSync(homeDir) (Windows @vercel/nft EPERM prevention)
 *     and resolves to <homedir>/.fef/device-identity.json accurately.
 *  5. ClientLicenseController covers all 8 fail-closed config/security/lock error codes.
 *  6. remote-mt5/execute enforces member auth + top-level GLOBAL_READ_ONLY_LOCK.
 *  7. Global READ_ONLY invariant preserved.
 */

import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getIdentityFilePath } from '../src/lib/bridge/device-identity';
import { isStorageConfigError, isTransientNetworkError } from '../src/lib/licensing/client-license-controller';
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
console.log('FEF CORTEX: PHASE 9A.7 INDEPENDENT CLOSURE REGRESSION SUITE');
console.log('================================================================\n');

test('1. Auth, License Status, and Admin API routes sanitize 500 errors (no raw err.message)', () => {
  for (const rel of [
    'src/app/api/auth/member/route.ts',
    'src/app/api/license/status/route.ts',
    'src/app/api/license/admin/route.ts',
  ]) {
    const src = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
    assert.strictEqual(src.includes('err.message'), false, `${rel} must not leak raw err.message`);
    assert(src.includes('INTERNAL_SERVER_ERROR'), `${rel} must return sanitized INTERNAL_SERVER_ERROR`);
  }
});

test('2. Suspended members blocked across GET session, CHANGE_PASSWORD, and AUTHORIZE_DEVICE', () => {
  const src = fs.readFileSync(path.resolve(process.cwd(), 'src/app/api/auth/member/route.ts'), 'utf8');
  const activeChecks = src.match(/member\.status\s*!==\s*'ACTIVE'/g) || [];
  assert(activeChecks.length >= 3, `Expected >= 3 active status checks in auth/member/route.ts, found ${activeChecks.length}`);
  assert(src.includes("reason: 'ACCOUNT_SUSPENDED'"));
});

test('3. Admin UI protects row mutations against duplicate rapid submissions', () => {
  const ui = fs.readFileSync(path.resolve(process.cwd(), 'src/app/admin/members/page.tsx'), 'utf8');
  assert(ui.includes('const [busyActionKey, setBusyActionKey]'));
  assert(ui.includes('if (busyActionKey === key) return;'));
  assert(ui.includes('setBusyActionKey(null)'));
  assert(ui.includes('isSubmittingMember'));
  assert(ui.includes('isSubmittingLicense'));
  assert(ui.includes('isAssigning'));
});

test('4. getIdentityFilePath avoids NFT home-glob trigger & resolves exact runtime path', () => {
  const src = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/bridge/device-identity.ts'), 'utf8');
  assert.strictEqual(src.includes('fs.existsSync(homeDir)'), false);
  assert.strictEqual(src.includes('fs.statSync(homeDir)'), false);
  assert(src.includes('path.isAbsolute(homeDir)'));
  assert.strictEqual(
    getIdentityFilePath(),
    path.join(os.homedir(), '.fef', 'device-identity.json')
  );
});

test('5. Fail-closed classifier covers all 8 config/security/lock codes & blocks offline grace', () => {
  const codes = [
    'DB_NOT_CONFIGURED',
    'STORAGE_CONFIG_INVALID',
    'SECURITY_VIOLATION',
    'STORAGE_LOCK_FAILED',
    'STORAGE_LOCK_TIMEOUT',
    'SECRET_NOT_CONFIGURED',
    'SECRET_DEFAULT_FORBIDDEN',
    'SECRET_TOO_WEAK',
  ];
  for (const code of codes) {
    const err = new Error(`${code}: fetch failed simulated`);
    assert.strictEqual(isStorageConfigError(err), true, `${code} must be classified as config/security error`);
    assert.strictEqual(isTransientNetworkError(err), false, `${code} must never trigger transient offline grace`);
  }
});

test('6. remote-mt5/execute enforces member auth + top-level GLOBAL_READ_ONLY_LOCK', () => {
  const src = fs.readFileSync(path.resolve(process.cwd(), 'src/app/api/remote-mt5/execute/route.ts'), 'utf8');
  const authIdx = src.indexOf('MEMBER_AUTH_REQUIRED');
  const activeIdx = src.indexOf("member.status !== 'ACTIVE'");
  const lockIdx = src.indexOf('if (!isMt5OrderTransportAllowed())');
  const relayFetchIdx = src.indexOf('fetch(`${relayUrl}');
  assert(authIdx > 0 && activeIdx > authIdx && lockIdx > activeIdx && relayFetchIdx > lockIdx);
  assert.strictEqual(CANONICAL_EXECUTION_MODE, 'READ_ONLY');
  assert.strictEqual(MT5_ORDER_TRANSPORT_ENABLED, false);
  assert.strictEqual(isMt5OrderTransportAllowed(), false);
});

console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
if (failed > 0) process.exit(1);
