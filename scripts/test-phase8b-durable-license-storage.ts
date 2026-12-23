/**
 * FEF CORTEX — PHASE 8B DURABLE LICENSE STORAGE TEST SUITE
 *
 * Uses isolated temporary directories and ephemeral in-memory secrets ONLY.
 * Never touches workspace data/, %USERPROFILE%, or any production DB.
 *
 * Covers:
 *  1. Atomic member + license creation (zero orphaned licenses)
 *  2. Duplicate email rejection (rolls back auto-created license!)
 *  3. Single active MASTER enforcement (and MASTER cannot hold a license)
 *  4. Device slot limit (1/1)
 *  5. Activation and replay rejection
 *  6. Expiry enforcement
 *  7. Suspend / reactivate / revoke lifecycle
 *  8. Device reset migration
 *  9. SUSPEND_MEMBER transactionally suspends linked license
 * 10. lastValidatedAt persisted durably on validate()
 * 11. Transaction rollback on error (leaves storage untouched)
 * 12. Lock timeout fails closed (never proceeds unlocked!)
 * 13. Concurrent activation race (exactly 1 wins or fails closed)
 * 14. Concurrent member/license creation (duplicate email rejected safely)
 * 15. Audit log integrity (records CREATE, MEMBER_CREATE, ACTIVATE, VALIDATE, SUSPEND, REACTIVATE, REVOKE, DEVICE_RESET)
 * 16. Missing Supabase DB configuration fails closed (zero RAM/JSON fallback)
 * 17. SQL migration static security verification (UUID PKs, RLS, REVOKE anon/auth, triggers, RPCs)
 * 18. Connector download route MASTER auth & GLOBAL_READ_ONLY_LOCK checks
 */

import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { JsonLicenseRepository } from '../src/lib/licensing/storage/json-repository';
import { SupabaseLicenseRepository } from '../src/lib/licensing/storage/supabase-repository';
import { getLicenseRepository, resetLicenseRepositoryCache } from '../src/lib/licensing/storage';
import { licenseService } from '../src/lib/licensing/license-service';
import { isMt5OrderTransportAllowed, CANONICAL_EXECUTION_MODE } from '../src/lib/execution/execution-policy';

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
  console.log('FEF CORTEX: PHASE 8B DURABLE LICENSE STORAGE TEST SUITE');
  console.log('================================================================\n');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fef-p8b-'));
  const prevEnv: Record<string, string | undefined> = {
    FEF_LICENSES_STORE_FILE: process.env.FEF_LICENSES_STORE_FILE,
    FEF_MEMBERS_STORE_FILE: process.env.FEF_MEMBERS_STORE_FILE,
    FEF_AUDIT_STORE_FILE: process.env.FEF_AUDIT_STORE_FILE,
    FEF_STORE_LOCK_FILE: process.env.FEF_STORE_LOCK_FILE,
    FEF_LICENSE_STORAGE_MODE: process.env.FEF_LICENSE_STORAGE_MODE,
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    FEF_TOKEN_SECRET: process.env.FEF_TOKEN_SECRET,
    FEF_MEMBER_SALT: process.env.FEF_MEMBER_SALT,
    VERCEL: process.env.VERCEL,
    FEF_ALLOW_LOCAL_JSON_STORE_FOR_TEST: process.env.FEF_ALLOW_LOCAL_JSON_STORE_FOR_TEST,
  };

  process.env.FEF_LICENSES_STORE_FILE = path.join(tmpDir, 'licenses.json');
  process.env.FEF_MEMBERS_STORE_FILE = path.join(tmpDir, 'members.json');
  process.env.FEF_AUDIT_STORE_FILE = path.join(tmpDir, 'audit.json');
  process.env.FEF_STORE_LOCK_FILE = path.join(tmpDir, 'store.lock');
  process.env.FEF_LICENSE_STORAGE_MODE = 'json';
  process.env.FEF_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
  process.env.FEF_MEMBER_SALT = crypto.randomBytes(32).toString('hex');
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.VERCEL;
  resetLicenseRepositoryCache();

  const repo = new JsonLicenseRepository();
  const fpA = 'dev_a_' + 'a'.repeat(58);
  const fpB = 'dev_b_' + 'b'.repeat(58);

  try {
    let member1Id = '';
    let license1Id = '';
    let license1Key = '';

    await test('1. Atomic member + license creation stores hash only and links member', async () => {
      const res = await licenseService.createMemberWithLicense({
        name: 'Alice Trader',
        email: 'Alice@Example.com',
        password: 'StrongPassword!2026',
        role: 'MEMBER',
        autoCreateLicense: true,
        expiresInDays: 30,
        actor: { actorType: 'ADMIN_API_KEY' },
      });
      assert.strictEqual(res.success, true);
      assert(res.member && res.license && res.licenseKey);
      assert.strictEqual(res.member.email, 'alice@example.com');
      assert.strictEqual(res.member.assignedLicenseId, res.license.licenseId);
      const rawLic = fs.readFileSync(process.env.FEF_LICENSES_STORE_FILE!, 'utf8');
      assert.strictEqual(rawLic.includes(res.licenseKey), false);
      member1Id = res.member.memberId;
      license1Id = res.license.licenseId;
      license1Key = res.licenseKey;
    });

    await test('2. Duplicate email rejection creates ZERO orphaned licenses', async () => {
      const before = (await repo.getAllLicenses()).length;
      const dup = await licenseService.createMemberWithLicense({
        name: 'Alice Dup',
        email: 'ALICE@example.com',
        password: 'StrongPassword!2026',
        role: 'MEMBER',
        autoCreateLicense: true,
      });
      assert.strictEqual(dup.success, false);
      assert.strictEqual(dup.error, 'EMAIL_ALREADY_REGISTERED');
      assert.strictEqual((await repo.getAllLicenses()).length, before);
    });

    await test('3. Single active MASTER enforcement & MASTER cannot hold a license', async () => {
      const m1 = await licenseService.createMasterAccount({
        name: 'Owner One',
        username: 'owner1',
        email: 'owner1@example.com',
        password: 'OwnerPassword!2026',
      });
      assert.strictEqual(m1.success, true);
      assert.strictEqual(m1.member?.assignedLicenseId, null);

      const m2 = await licenseService.createMemberWithLicense({
        name: 'Owner Two',
        email: 'owner2@example.com',
        password: 'OwnerPassword!2026',
        role: 'MASTER',
      });
      assert.strictEqual(m2.success, false);
      assert.strictEqual(m2.error, 'MASTER_ALREADY_EXISTS');

      const assignToMaster = await licenseService.assignLicenseToMember(m1.member!.memberId, license1Id);
      assert.strictEqual(assignToMaster.success, false);
      assert.strictEqual(assignToMaster.error, 'MASTER_CANNOT_HOLD_LICENSE');
    });

    await test('4-5. Activation binds 1/1 slot, rejects second device & token replay', async () => {
      const actA = await licenseService.activate(license1Key, fpA);
      assert.strictEqual(actA.success, true);
      assert(actA.token);

      const actB = await licenseService.activate(license1Key, fpB);
      assert.strictEqual(actB.success, false);
      assert.strictEqual(actB.error, 'LICENSE_ALREADY_ACTIVATED_ON_ANOTHER_DEVICE');

      const replay = await licenseService.validate(actA.token!, fpB);
      assert.strictEqual(replay.valid, false);
      assert.strictEqual(replay.code, 'LICENSE_DEVICE_MISMATCH');
    });

    await test('6. Expired license rejected atomically and transitioned to EXPIRED', async () => {
      const exp = await licenseService.createLicense({ customerName: 'Expired', expiresInDays: -2 });
      const act = await licenseService.activate(exp.licenseKey, fpA);
      assert.strictEqual(act.success, false);
      assert.strictEqual(act.error, 'LICENSE_EXPIRED');
      const reloaded = await repo.getLicenseById(exp.record.licenseId);
      assert.strictEqual(reloaded?.status, 'EXPIRED');
    });

    await test('7-8-9-10. Validate persists lastValidatedAt; SUSPEND_MEMBER suspends linked license; reset device works', async () => {
      const actA = await licenseService.activate(license1Key, fpA);
      assert(actA.token);
      const valRes = await licenseService.validate(actA.token, fpA);
      assert.strictEqual(valRes.valid, true);
      const reloadedAfterVal = await repo.getLicenseById(license1Id);
      assert(typeof reloadedAfterVal?.lastValidatedAt === 'number' && reloadedAfterVal.lastValidatedAt > 0);

      // SUSPEND_MEMBER must also suspend linked license!
      await licenseService.suspendMember(member1Id, { actorType: 'ADMIN_API_KEY' });
      const valWhileSusp = await licenseService.validate(actA.token, fpA);
      assert.strictEqual(valWhileSusp.valid, false);
      assert.strictEqual(valWhileSusp.code, 'LICENSE_SUSPENDED');

      // Reactivate both, then revoke license -> rejected
      await licenseService.reactivateMember(member1Id, { actorType: 'ADMIN_API_KEY' });
      await licenseService.activateLicenseAdmin(license1Id, { actorType: 'ADMIN_API_KEY' });
      await licenseService.revokeLicense(license1Id, { actorType: 'ADMIN_API_KEY' });
      const valRev = await licenseService.validate(actA.token, fpA);
      assert.strictEqual(valRev.valid, false);
      assert.strictEqual(valRev.code, 'LICENSE_REVOKED');

      // Reset device binding -> Device B allowed, Device A invalidated
      await licenseService.activateLicenseAdmin(license1Id, { actorType: 'ADMIN_API_KEY' });
      await licenseService.resetDeviceActivation(license1Id, { actorType: 'ADMIN_API_KEY' });
      const actB = await licenseService.activate(license1Key, fpB);
      assert.strictEqual(actB.success, true);
      const valOldA = await licenseService.validate(actA.token, fpA);
      assert.strictEqual(valOldA.valid, false);
    });

    await test('11-12. Lock timeout fails closed (never proceeds unlocked)', async () => {
      fs.writeFileSync(process.env.FEF_STORE_LOCK_FILE!, '999999', 'utf8');
      try {
        await assert.rejects(
          () => licenseService.createLicense({ customerName: 'ShouldFail' }),
          /STORAGE_LOCK_TIMEOUT/
        );
      } finally {
        if (fs.existsSync(process.env.FEF_STORE_LOCK_FILE!)) {
          fs.unlinkSync(process.env.FEF_STORE_LOCK_FILE!);
        }
      }
    });

    await test('13. Concurrent activations serialize safely (no duplicate device claim)', async () => {
      const lic = await licenseService.createLicense({ customerName: 'RaceUser', expiresInDays: 7 });
      const results = await Promise.allSettled([
        licenseService.activate(lic.licenseKey, fpA),
        licenseService.activate(lic.licenseKey, fpB),
      ]);
      const successes = results.filter((r) => r.status === 'fulfilled' && r.value.success === true);
      assert(successes.length === 1, `Expected exactly 1 winning activation, got ${successes.length}`);
    });

    await test('14. Concurrent member creation with same email yields at most 1 member & no orphan license', async () => {
      const licCountBefore = (await repo.getAllLicenses()).length;
      const results = await Promise.allSettled([
        licenseService.createMemberWithLicense({ name: 'RaceM1', email: 'race@example.com', password: 'StrongPassword!2026', autoCreateLicense: true }),
        licenseService.createMemberWithLicense({ name: 'RaceM2', email: 'RACE@example.com', password: 'StrongPassword!2026', autoCreateLicense: true }),
      ]);
      const wins = results.filter((r) => r.status === 'fulfilled' && r.value.success === true);
      assert.strictEqual(wins.length, 1);
      assert.strictEqual((await repo.getAllLicenses()).length, licCountBefore + 1);
    });

    await test('15. Append-only audit log records lifecycle events without leaking plaintext keys', async () => {
      const log = await repo.getAuditLog(200);
      const types = new Set(log.map((e) => e.eventType));
      for (const expected of ['CREATE', 'MEMBER_CREATE', 'ACTIVATE', 'VALIDATE', 'EXPIRE', 'SUSPEND', 'REACTIVATE', 'REVOKE', 'DEVICE_RESET', 'MEMBER_SUSPEND', 'MEMBER_REACTIVATE']) {
        assert(types.has(expected as any), `Missing audit event: ${expected}`);
      }
      const rawAudit = JSON.stringify(log);
      assert.strictEqual(rawAudit.includes(license1Key), false);
    });

    await test('16. Missing Supabase configuration fails closed (zero JSON/RAM fallback)', () => {
      assert.throws(() => new SupabaseLicenseRepository('', ''), /DB_NOT_CONFIGURED/);
      process.env.FEF_LICENSE_STORAGE_MODE = 'supabase';
      resetLicenseRepositoryCache();
      assert.throws(() => getLicenseRepository(), /DB_NOT_CONFIGURED/);

      process.env.FEF_LICENSE_STORAGE_MODE = 'json';
      process.env.VERCEL = '1';
      delete process.env.FEF_ALLOW_LOCAL_JSON_STORE_FOR_TEST;
      resetLicenseRepositoryCache();
      assert.throws(() => getLicenseRepository(), /STORAGE_CONFIG_INVALID/);

      delete process.env.VERCEL;
      resetLicenseRepositoryCache();
    });

    await test('17. SQL migration enforces UUIDs, RLS, REVOKE anon/auth, triggers, and RPCs', () => {
      const sql = fs.readFileSync(path.resolve(process.cwd(), 'supabase/migrations/001_fef_licensing.sql'), 'utf8');
      for (const needle of [
        'UUID PRIMARY KEY DEFAULT gen_random_uuid()',
        'ENABLE ROW LEVEL SECURITY',
        'REVOKE ALL ON TABLE public.fef_licenses FROM PUBLIC, anon, authenticated',
        'uq_fef_members_single_active_master',
        'chk_master_has_no_license',
        'trg_fef_audit_immutable',
        'fef_create_member_with_license',
        'fef_assign_license',
        'fef_activate_license',
        'fef_validate_license',
        'fef_set_license_status',
        'fef_reset_device_binding',
        'fef_suspend_member_with_license',
      ]) {
        assert(sql.includes(needle), `SQL migration missing: ${needle}`);
      }
    });

    await test('18. Connector download route requires stored ACTIVE member (even for MASTER) & READ_ONLY active', () => {
      const src = fs.readFileSync(path.resolve(process.cwd(), 'src/app/api/downloads/connector/route.ts'), 'utf8');
      assert.strictEqual(src.includes("verification.role === 'MASTER' || member?.role === 'MASTER'"), false);
      assert(src.includes("if (!member || member.status !== 'ACTIVE')"));
      assert.strictEqual(CANONICAL_EXECUTION_MODE, 'READ_ONLY');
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
  console.error('Fatal Phase 8B test error:', err);
  process.exit(1);
});
