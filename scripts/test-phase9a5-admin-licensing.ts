/**
 * FEF CORTEX — PHASE 9A.5 ADMIN LICENSING MANAGEMENT VERIFICATION SUITE
 *
 * Covers:
 *  1. End-to-end isolated JSON repository lifecycle (create -> assign -> activate ->
 *     validate -> suspend -> reactivate -> suspend member -> reactivate member policy ->
 *     explicit license activation -> device reset -> revoke -> delete member).
 *  2. Negative & edge cases (no-license auth, duplicate assignment, concurrent assignment,
 *     MASTER cannot hold license, expired license validation, invalid expiry days).
 *  3. Password/key secrecy at rest (no plaintext passwords or license keys stored).
 *  4. Audit log completeness, canonical 15-event alignment, and MEMBER_DELETE accuracy.
 *  5. Admin API route security & contract assertions (14 actions, sanitizer coverage,
 *     expiry bounds 1..3650, lifecycle transition guards, RESET_MEMBER_PASSWORD fix,
 *     REACTIVATE_MEMBER explicit policy fields, AUDIT_LOG allowlist & limit cap).
 *  6. Live HTTP fail-closed checks on http://127.0.0.1:3000/api/license/admin (401 before parse).
 *  7. Admin UI contract checks (3 tabs, guard, warning badge, modals, zero hash leaks,
 *     loading/empty/error states).
 *  8. Global READ_ONLY lock invariant.
 */

import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { licenseService } from '../src/lib/licensing/license-service';
import { licenseStore } from '../src/lib/licensing/license-store';
import { resetLicenseRepositoryCache } from '../src/lib/licensing/storage';
import {
  CANONICAL_EXECUTION_MODE,
  MT5_ORDER_TRANSPORT_ENABLED,
  isMt5OrderTransportAllowed,
} from '../src/lib/execution/execution-policy';

const CANONICAL_15_EVENTS = [
  'CREATE',
  'ASSIGN_LICENSE',
  'ACTIVATE',
  'VALIDATE',
  'EXPIRE',
  'SUSPEND',
  'REACTIVATE',
  'REVOKE',
  'DEVICE_RESET',
  'MEMBER_CREATE',
  'MEMBER_SUSPEND',
  'MEMBER_REACTIVATE',
  'MEMBER_DELETE',
  'PASSWORD_RESET',
  'PASSWORD_CHANGE',
];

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
  console.log('FEF CORTEX: PHASE 9A.5 ADMIN LICENSING MANAGEMENT SUITE');
  console.log('================================================================\n');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fef-p9a5-'));
  const prevEnv: Record<string, string | undefined> = {
    FEF_LICENSES_STORE_FILE: process.env.FEF_LICENSES_STORE_FILE,
    FEF_MEMBERS_STORE_FILE: process.env.FEF_MEMBERS_STORE_FILE,
    FEF_AUDIT_STORE_FILE: process.env.FEF_AUDIT_STORE_FILE,
    FEF_STORE_LOCK_FILE: process.env.FEF_STORE_LOCK_FILE,
    FEF_LICENSE_STORAGE_MODE: process.env.FEF_LICENSE_STORAGE_MODE,
    FEF_TOKEN_SECRET: process.env.FEF_TOKEN_SECRET,
    FEF_MEMBER_SALT: process.env.FEF_MEMBER_SALT,
    FEF_ADMIN_API_KEY: process.env.FEF_ADMIN_API_KEY,
    KV_REST_API_URL: process.env.KV_REST_API_URL,
    KV_REST_API_TOKEN: process.env.KV_REST_API_TOKEN,
  };

  const licFile = path.join(tmpDir, 'licenses.json');
  const memFile = path.join(tmpDir, 'members.json');
  const audFile = path.join(tmpDir, 'audit.json');
  process.env.FEF_LICENSES_STORE_FILE = licFile;
  process.env.FEF_MEMBERS_STORE_FILE = memFile;
  process.env.FEF_AUDIT_STORE_FILE = audFile;
  process.env.FEF_STORE_LOCK_FILE = path.join(tmpDir, 'store.lock');
  process.env.FEF_LICENSE_STORAGE_MODE = 'json';
  process.env.FEF_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
  process.env.FEF_MEMBER_SALT = crypto.randomBytes(32).toString('hex');
  process.env.FEF_ADMIN_API_KEY = crypto.randomBytes(32).toString('hex');
  delete process.env.KV_REST_API_URL;
  delete process.env.KV_REST_API_TOKEN;
  resetLicenseRepositoryCache();

  try {
    const adminActor = { actorType: 'ADMIN_API_KEY' as const, actorMemberId: null };
    const fp1 = 'dev_p9a5_1_' + 'a'.repeat(53);
    const fp2 = 'dev_p9a5_2_' + 'b'.repeat(53);

    let createdKey = '';
    let createdLicId = '';
    let member1Id = '';
    let member2Id = '';
    let masterId = '';
    let member1TempPass = '';

    await test('1. Standalone license creation, expiry handling & secrecy at rest', async () => {
      const lic30 = await licenseService.createLicense(
        { customerName: 'Alpha', customerEmail: 'alpha@example.com', expiresInDays: 30, notes: 'cohort-1' },
        adminActor
      );
      createdKey = lic30.licenseKey;
      createdLicId = lic30.record.licenseId;
      assert(lic30.record.expiresAt && lic30.record.expiresAt > Date.now() + 29 * 86_400_000);
      assert.strictEqual(lic30.record.status, 'ACTIVE');

      const lifetime = await licenseService.createLicense({ customerName: 'Life' }, adminActor);
      assert.strictEqual(lifetime.record.expiresAt, null);

      const rawStore = fs.readFileSync(licFile, 'utf8');
      assert.strictEqual(rawStore.includes(createdKey), false, 'Plaintext license key must never be stored');
      assert.strictEqual(rawStore.includes(lifetime.licenseKey), false, 'Plaintext lifetime key must never be stored');
    });

    await test('2. Member creation, MASTER isolation, no-license rejection & password secrecy', async () => {
      const masterRes = await licenseService.createMasterAccount({
        name: 'Owner',
        username: 'owner_test',
        email: 'owner@example.com',
        password: 'Strong!Master#2026Password',
      });
      assert.strictEqual(masterRes.success, true);
      masterId = masterRes.member!.memberId;

      member1TempPass = licenseService.generateTemporaryPassword();
      const m1 = await licenseService.createMemberWithLicense({
        email: 'member1@example.com',
        password: member1TempPass,
        name: 'Member One',
        role: 'MEMBER',
        autoCreateLicense: false,
        mustChangePassword: true,
        actor: adminActor,
      });
      assert.strictEqual(m1.success, true);
      member1Id = m1.member!.memberId;

      const m2 = await licenseService.createMemberWithLicense({
        email: 'member2@example.com',
        password: licenseService.generateTemporaryPassword(),
        name: 'Member Two',
        role: 'MEMBER',
        autoCreateLicense: false,
        mustChangePassword: true,
        actor: adminActor,
      });
      assert.strictEqual(m2.success, true);
      member2Id = m2.member!.memberId;

      const rawMembers = fs.readFileSync(memFile, 'utf8');
      assert.strictEqual(rawMembers.includes(member1TempPass), false, 'Plaintext password must never be stored');
      assert.strictEqual(rawMembers.includes('Strong!Master#2026Password'), false, 'Master password must never be stored');

      const noLicAuth = await licenseService.authorizeMemberDevice(member1Id, fp1);
      assert.strictEqual(noLicAuth.success, false);
      assert.strictEqual(noLicAuth.error, 'NO_LICENSE_ASSIGNED');

      const masterAssign = await licenseService.assignLicenseToMember(masterId, createdLicId, adminActor);
      assert.strictEqual(masterAssign.success, false);
      assert.strictEqual(masterAssign.error, 'MASTER_CANNOT_HOLD_LICENSE');
    });

    await test('3. Concurrent license assignment allows exactly one member to bind', async () => {
      const [r1, r2] = await Promise.all([
        licenseService.assignLicenseToMember(member1Id, createdLicId, adminActor),
        licenseService.assignLicenseToMember(member2Id, createdLicId, adminActor),
      ]);
      const successes = [r1, r2].filter((r) => r.success);
      const failures = [r1, r2].filter((r) => !r.success);
      assert.strictEqual(successes.length, 1, 'Exactly one concurrent assignment must succeed');
      assert.strictEqual(failures.length, 1);
      assert.strictEqual(failures[0].error, 'LICENSE_ALREADY_ASSIGNED');

      // Normalize so member1Id holds createdLicId for remaining lifecycle tests
      const holderId = r1.success ? member1Id : member2Id;
      const otherId = r1.success ? member2Id : member1Id;
      if (holderId !== member1Id) {
        const un = await licenseService.assignLicenseToMember(holderId, null, adminActor);
        assert.strictEqual(un.success, true);
        const re = await licenseService.assignLicenseToMember(member1Id, createdLicId, adminActor);
        assert.strictEqual(re.success, true);
      } else {
        const dup = await licenseService.assignLicenseToMember(otherId, createdLicId, adminActor);
        assert.strictEqual(dup.success, false);
        assert.strictEqual(dup.error, 'LICENSE_ALREADY_ASSIGNED');
      }
    });

    await test('4. Full lifecycle: activate -> device-lock -> validate -> suspend -> reactivate -> reset -> revoke', async () => {
      const act1 = await licenseService.authorizeMemberDevice(member1Id, fp1);
      assert.strictEqual(act1.success, true);
      assert(act1.token);

      // Device 2 rejected while slot 1/1 is bound
      const act2Blocked = await licenseService.authorizeMemberDevice(member1Id, fp2);
      assert.strictEqual(act2Blocked.success, false);
      assert.strictEqual(act2Blocked.error, 'LICENSE_ALREADY_ACTIVATED_ON_ANOTHER_DEVICE');

      const val1 = await licenseService.validate(act1.token!, fp1);
      assert.strictEqual(val1.valid, true);
      const storedAfterVal = await licenseStore.getByLicenseId(createdLicId);
      assert(storedAfterVal && storedAfterVal.lastValidatedAt !== null, 'lastValidatedAt must be persisted');

      // Suspend license -> validate fails
      await licenseService.suspendLicense(createdLicId, adminActor);
      const valSuspended = await licenseService.validate(act1.token!, fp1);
      assert.strictEqual(valSuspended.valid, false);

      // Reactivate license -> validate succeeds
      await licenseService.activateLicenseAdmin(createdLicId, adminActor);
      const valReactivated = await licenseService.validate(act1.token!, fp1);
      assert.strictEqual(valReactivated.valid, true);

      // Suspend member -> linked license MUST be suspended atomically
      const suspendedMember = await licenseService.suspendMember(member1Id, adminActor);
      assert.strictEqual(suspendedMember?.status, 'SUSPENDED');
      const licAfterMemSuspend = await licenseStore.getByLicenseId(createdLicId);
      assert.strictEqual(licAfterMemSuspend?.status, 'SUSPENDED', 'Linked license must suspend with member');
      const valDuringMemSuspend = await licenseService.validate(act1.token!, fp1);
      assert.strictEqual(valDuringMemSuspend.valid, false);

      // Reactivate member -> policy: linked license MUST REMAIN SUSPENDED until explicitly activated
      const reactivatedMember = await licenseService.reactivateMember(member1Id, adminActor);
      assert.strictEqual(reactivatedMember?.status, 'ACTIVE');
      const licAfterMemReactivate = await licenseStore.getByLicenseId(createdLicId);
      assert.strictEqual(
        licAfterMemReactivate?.status,
        'SUSPENDED',
        'REACTIVATE_MEMBER must NOT silently reactivate suspended linked license'
      );
      const valBeforeExplicit = await licenseService.validate(act1.token!, fp1);
      assert.strictEqual(valBeforeExplicit.valid, false);

      // Explicit license activation restores validation
      await licenseService.activateLicenseAdmin(createdLicId, adminActor);
      const valAfterExplicit = await licenseService.validate(act1.token!, fp1);
      assert.strictEqual(valAfterExplicit.valid, true);

      // Reset device allows device 2 to bind
      await licenseService.resetDeviceActivation(createdLicId, adminActor);
      const act2 = await licenseService.authorizeMemberDevice(member1Id, fp2);
      assert.strictEqual(act2.success, true);

      // Revoke blocks validation permanently
      await licenseService.revokeLicense(createdLicId, adminActor);
      const valRevoked = await licenseService.validate(act2.token!, fp2);
      assert.strictEqual(valRevoked.valid, false);
    });

    await test('5. Expired license fails validation & audit log records canonical events + MEMBER_DELETE', async () => {
      const expired = await licenseService.createLicense(
        { customerName: 'Expired', expiresInDays: -2 },
        adminActor
      );
      const expAct = await licenseService.activate(expired.licenseKey, fp1, adminActor);
      assert.strictEqual(expAct.success, false);

      // Password reset + member deletion
      const pwdReset = await licenseService.resetMemberTemporaryPassword(member2Id, adminActor);
      assert.strictEqual(pwdReset.success, true);
      assert(pwdReset.tempPassword && pwdReset.tempPassword.length >= 12);

      const deleted = await licenseStore.deleteMember(member2Id, {
        actorType: 'MASTER',
        actorMemberId: masterId,
        reason: 'phase9a5-cleanup',
      });
      assert.strictEqual(deleted, true);

      const audit = await licenseService.getAuditLog(100);
      assert(audit.length >= 8, `Expected >= 8 audit entries, got ${audit.length}`);
      for (const entry of audit) {
        assert(CANONICAL_15_EVENTS.includes(entry.eventType), `Non-canonical audit event: ${entry.eventType}`);
      }
      const delEntry = audit.find((e) => e.eventType === 'MEMBER_DELETE');
      assert(delEntry, 'Missing MEMBER_DELETE event');
      assert.strictEqual(delEntry!.actorMemberId, masterId);
      assert.strictEqual(delEntry!.targetMemberId, member2Id);
      assert.strictEqual(delEntry!.metadata.deletedMemberId, member2Id);
    });

    await test('6. Admin API route enforces all 14 actions, sanitization, expiry bounds & lifecycle guards', () => {
      const src = fs.readFileSync(path.resolve(process.cwd(), 'src/app/api/license/admin/route.ts'), 'utf8');

      const requiredActions = [
        'CREATE',
        'SUSPEND',
        'REVOKE',
        'ACTIVATE',
        'RESET_DEVICE',
        'CREATE_MEMBER',
        'ASSIGN_LICENSE',
        'SUSPEND_MEMBER',
        'REACTIVATE_MEMBER',
        'RESET_MEMBER_PASSWORD',
        'LIST_MEMBERS',
        'LIST_LICENSES',
        'BOOTSTRAP_MASTER',
        'AUDIT_LOG',
      ];
      for (const action of requiredActions) {
        assert(src.includes(`case '${action}':`), `Missing action handler: ${action}`);
      }

      // Sanitizer protections (no raw passwordHash / licenseKeyHash / res leak)
      assert(src.includes('function sanitizeMember('));
      assert(src.includes('function sanitizeLicense('));
      assert(src.includes('function sanitizeAuditMetadata('));
      assert.strictEqual(src.includes('return NextResponse.json(res);'), false, 'RESET_MEMBER_PASSWORD must sanitize member');
      assert.strictEqual(/licenses\s*=\s*await licenseService\.listLicenses\(\)/.test(src), false);
      assert(src.includes('sanitizeMember(res.member || null)'));
      assert(src.includes('sanitizeMember(res.member)'));
      assert(src.includes('sanitizeMember(updated)'));
      assert(src.includes('sanitizeMember(master)'));

      // Strict validation & lifecycle guards
      assert(src.includes('const MAX_EXPIRY_DAYS = 3650;'));
      assert(src.includes("error: 'INVALID_EXPIRY_DAYS'"));
      assert(src.includes("error: 'CANNOT_ACTIVATE_REVOKED_LICENSE'"));
      assert(src.includes("error: 'CANNOT_ACTIVATE_EXPIRED_LICENSE'"));
      assert(src.includes("error: 'CANNOT_SUSPEND_REVOKED_LICENSE'"));
      assert(src.includes("error: 'CANNOT_RESET_REVOKED_LICENSE'"));
      assert(src.includes("error: 'LICENSE_NOT_ASSIGNABLE'"));
      assert(src.includes("error: 'INVALID_AUDIT_EVENT_FILTER'"));
      assert(src.includes('linkedLicenseStatus'));
      assert(src.includes('requiresExplicitLicenseActivation'));
      assert(src.includes('Math.min(Math.max(1, Math.floor(body.limit)), 200)'));

      for (const ev of CANONICAL_15_EVENTS) {
        assert(src.includes(`'${ev}'`), `Missing canonical audit event in API allowlist: ${ev}`);
      }
    });

    await test('7. Live Next.js /api/license/admin fails closed (HTTP 401 before payload parsing)', async () => {
      const testIp = `203.0.113.${Math.floor(Math.random() * 200) + 10}`;
      const headers = { 'x-forwarded-for': testIp, 'content-type': 'application/json' };

      const getRes = await fetch('http://127.0.0.1:3000/api/license/admin', { headers });
      assert.strictEqual(getRes.status, 401, `Expected 401 on unauthorized GET, got ${getRes.status}`);

      for (const body of [
        '{malformed-json',
        JSON.stringify({ action: 'LIST_LICENSES' }),
        JSON.stringify({ action: 'AUDIT_LOG', limit: 50 }),
        JSON.stringify({ action: 'CREATE' }),
        JSON.stringify({ action: 'REVOKE', licenseId: 'fake' }),
        JSON.stringify({ action: 'UNSUPPORTED_XYZ' }),
      ]) {
        const res = await fetch('http://127.0.0.1:3000/api/license/admin', {
          method: 'POST',
          headers,
          body,
        });
        assert.strictEqual(res.status, 401, `Expected 401 before parse, got ${res.status} for ${body}`);
      }
    });

    await test('8. Admin UI page contract: 3 tabs, guard, warning badge, modals, zero hash leaks', () => {
      const ui = fs.readFileSync(path.resolve(process.cwd(), 'src/app/admin/members/page.tsx'), 'utf8');

      assert(ui.includes('MemberAccessGuard'));
      assert(ui.includes('requireMaster={true}'));
      assert(ui.includes("setActiveTab('MEMBERS')"));
      assert(ui.includes("setActiveTab('LICENSES')"));
      assert(ui.includes("setActiveTab('AUDIT_LOG')"));

      for (const action of [
        'LIST_MEMBERS',
        'LIST_LICENSES',
        'AUDIT_LOG',
        'CREATE_MEMBER',
        'CREATE',
        'ASSIGN_LICENSE',
        'RESET_DEVICE',
        'RESET_MEMBER_PASSWORD',
        'SUSPEND_MEMBER',
        'REACTIVATE_MEMBER',
      ]) {
        assert(ui.includes(`'${action}'`), `Admin UI missing action: ${action}`);
      }
      assert(ui.includes("'SUSPEND'") && ui.includes("'ACTIVATE'") && ui.includes("'REVOKE'"));
      assert(ui.includes('expiresInDays'));
      assert(ui.includes('MAX_EXPIRY_DAYS = 3650'));
      assert(ui.includes('LICENSE {licStatus}'));
      assert(ui.includes('Activate License'));
      assert(ui.includes('requiresExplicitLicenseActivation'));
      assert(ui.includes('IRREVERSIBLE ACTION'));
      assert(ui.includes('Loading member database...'));
      assert(ui.includes('Loading license registry...'));
      assert(ui.includes('Loading immutable audit log...'));
      assert(ui.includes('Retry'));

      // Never expose raw hashes in UI
      assert.strictEqual(ui.includes('passwordHash'), false, 'UI must never reference passwordHash');
      assert.strictEqual(ui.includes('licenseKeyHash'), false, 'UI must never reference licenseKeyHash');
      assert.strictEqual(ui.includes('activatedDeviceHash'), false, 'UI must never reference activatedDeviceHash');

      for (const ev of CANONICAL_15_EVENTS) {
        assert(ui.includes(`'${ev}'`), `Admin UI audit filter missing event: ${ev}`);
      }
    });

    await test('9. Global READ_ONLY execution lock remains active', () => {
      assert.strictEqual(CANONICAL_EXECUTION_MODE, 'READ_ONLY');
      assert.strictEqual(MT5_ORDER_TRANSPORT_ENABLED, false);
      assert.strictEqual(isMt5OrderTransportAllowed(), false);
    });
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v !== undefined) process.env[k] = v;
      else delete process.env[k];
    }
    resetLicenseRepositoryCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal Phase 9A.5 test error:', err);
  process.exit(1);
});
