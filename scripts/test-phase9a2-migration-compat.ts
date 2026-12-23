/**
 * FEF CORTEX — PHASE 9A.2 LEGACY MIGRATION COMPATIBILITY & ACTOR FORWARDING TESTS
 *
 * Strictly isolated local tests (temp directory + mocked Supabase client).
 * Does NOT connect to PostgreSQL/Supabase, does NOT touch pg_hba.conf or prod.
 */

import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { licenseStore } from '../src/lib/licensing/license-store';
import { licenseService } from '../src/lib/licensing/license-service';
import { JsonLicenseRepository } from '../src/lib/licensing/storage/json-repository';
import { SupabaseLicenseRepository } from '../src/lib/licensing/storage/supabase-repository';
import { resetLicenseRepositoryCache } from '../src/lib/licensing/storage';
import { CANONICAL_EXECUTION_MODE, isMt5OrderTransportAllowed } from '../src/lib/execution/execution-policy';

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
  console.log('FEF CORTEX: PHASE 9A.2 MIGRATION COMPAT & ACTOR FORWARDING SUITE');
  console.log('================================================================\n');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fef-p9a2-'));
  const prevEnv: Record<string, string | undefined> = {
    FEF_LICENSES_STORE_FILE: process.env.FEF_LICENSES_STORE_FILE,
    FEF_MEMBERS_STORE_FILE: process.env.FEF_MEMBERS_STORE_FILE,
    FEF_AUDIT_STORE_FILE: process.env.FEF_AUDIT_STORE_FILE,
    FEF_STORE_LOCK_FILE: process.env.FEF_STORE_LOCK_FILE,
    FEF_LICENSE_STORAGE_MODE: process.env.FEF_LICENSE_STORAGE_MODE,
    FEF_TOKEN_SECRET: process.env.FEF_TOKEN_SECRET,
    FEF_MEMBER_SALT: process.env.FEF_MEMBER_SALT,
  };
  process.env.FEF_LICENSES_STORE_FILE = path.join(tmpDir, 'licenses.json');
  process.env.FEF_MEMBERS_STORE_FILE = path.join(tmpDir, 'members.json');
  process.env.FEF_AUDIT_STORE_FILE = path.join(tmpDir, 'audit.json');
  process.env.FEF_STORE_LOCK_FILE = path.join(tmpDir, 'store.lock');
  process.env.FEF_LICENSE_STORAGE_MODE = 'json';
  process.env.FEF_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
  process.env.FEF_MEMBER_SALT = crypto.randomBytes(32).toString('hex');
  resetLicenseRepositoryCache();

  try {
    await test('1. licenseStore.deleteMember forwards explicit actor and preserves linked license + history', async () => {
      const jsonRepo = new JsonLicenseRepository();
      const created = await licenseService.createMemberWithLicense({
        name: 'Actor Test',
        email: 'actor-test@example.com',
        password: 'StrongPassword!2026',
        role: 'MEMBER',
        autoCreateLicense: true,
        actor: { actorType: 'ADMIN_API_KEY' },
      });
      assert.strictEqual(created.success, true);
      const mid = created.member!.memberId;
      const lid = created.license!.licenseId;
      const actorId = crypto.randomUUID();

      const deleted = await licenseStore.deleteMember(mid, {
        actorType: 'MASTER',
        actorMemberId: actorId,
        reason: 'owner_requested_removal',
      });
      assert.strictEqual(deleted, true);

      // Member removed, linked license intact
      assert.strictEqual(await licenseStore.getMemberById(mid), null);
      const intactLic = await licenseStore.getByLicenseId(lid);
      assert(intactLic && intactLic.status === 'ACTIVE', 'Linked license must remain ACTIVE after member delete');

      // Audit history preserved + MEMBER_DELETE carries exact actor/target/license/metadata
      const log = await jsonRepo.getAuditLog(50);
      const memberCreate = log.find((e) => e.eventType === 'MEMBER_CREATE' && e.targetMemberId === mid);
      const memberDelete = log.find((e) => e.eventType === 'MEMBER_DELETE' && e.targetMemberId === mid);
      assert(memberCreate, 'Historical MEMBER_CREATE row must remain intact');
      assert(memberDelete, 'MEMBER_DELETE row must exist');
      assert.strictEqual(memberDelete!.actorType, 'MASTER');
      assert.strictEqual(memberDelete!.actorMemberId, actorId);
      assert.strictEqual(memberDelete!.targetLicenseId, lid);
      assert.strictEqual(memberDelete!.reason, 'owner_requested_removal');
      assert.strictEqual(memberDelete!.metadata.deletedMemberId, mid);
      assert.strictEqual(memberDelete!.metadata.role, 'MEMBER');
      assert.strictEqual(memberDelete!.metadata.hadAssignedLicense, true);

      // Duplicate deletion is safe & idempotent (zero duplicate audit row)
      const countBefore = log.filter((e) => e.eventType === 'MEMBER_DELETE').length;
      const dup = await licenseStore.deleteMember(mid, { actorType: 'MASTER', actorMemberId: actorId });
      assert.strictEqual(dup, false);
      const logAfter = await jsonRepo.getAuditLog(50);
      assert.strictEqual(logAfter.filter((e) => e.eventType === 'MEMBER_DELETE').length, countBefore);
    });

    await test('2. licenseStore.deleteMember stays backward-compatible (default actorType ADMIN_API_KEY)', async () => {
      const jsonRepo = new JsonLicenseRepository();
      const created = await licenseService.createMemberWithLicense({
        name: 'Compat User',
        email: 'compat@example.com',
        password: 'StrongPassword!2026',
        role: 'MEMBER',
        autoCreateLicense: false,
      });
      assert.strictEqual(created.success, true);
      const deleted = await licenseStore.deleteMember(created.member!.memberId);
      assert.strictEqual(deleted, true);

      const log = await jsonRepo.getAuditLog(50);
      const delEntry = log.find((e) => e.eventType === 'MEMBER_DELETE' && e.targetMemberId === created.member!.memberId);
      assert(delEntry);
      assert.strictEqual(delEntry!.actorType, 'ADMIN_API_KEY');
      assert.strictEqual(delEntry!.actorMemberId, null);
      assert.strictEqual(delEntry!.metadata.hadAssignedLicense, false);
    });

    await test('3. Mocked SupabaseLicenseRepository receives exact actor payload on deleteMember RPC', async () => {
      const supaRepo = new SupabaseLicenseRepository('https://local-mock.invalid', 'mock-key');
      let capturedFn = '';
      let capturedArgs: Record<string, any> = {};
      (supaRepo as any).client = {
        rpc: async (fn: string, args: Record<string, any>) => {
          capturedFn = fn;
          capturedArgs = args;
          return { data: { success: true, deleted: true }, error: null };
        },
      };
      const mid = crypto.randomUUID();
      const actorId = crypto.randomUUID();
      const ok = await supaRepo.deleteMember(mid, { actorType: 'MASTER', actorMemberId: actorId, reason: 'gdpr' });
      assert.strictEqual(ok, true);
      assert.strictEqual(capturedFn, 'fef_delete_member');
      assert.strictEqual(capturedArgs.p_member_id, mid);
      assert.strictEqual(capturedArgs.p_actor_member_id, actorId);
      assert.strictEqual(capturedArgs.p_actor_type, 'MASTER');
      assert.strictEqual(capturedArgs.p_reason, 'gdpr');

      // Default actor parity when omitted
      await supaRepo.deleteMember(mid);
      assert.strictEqual(capturedArgs.p_actor_type, 'ADMIN_API_KEY');
      assert.strictEqual(capturedArgs.p_actor_member_id, null);
      assert.strictEqual(capturedArgs.p_reason, null);
    });

    await test('4. Migration 002 safely upgrades legacy schemas, validates data first, and never mutates rows', () => {
      const m1 = fs.readFileSync(path.resolve(process.cwd(), 'supabase/migrations/001_fef_licensing.sql'), 'utf8');
      const m2 = fs.readFileSync(path.resolve(process.cwd(), 'supabase/migrations/002_fef_licensing_legacy_upgrade.sql'), 'utf8');
      const m2Code = m2.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');

      // Transactional & fail-closed ordering checks
      assert(m2Code.includes('BEGIN;') && m2Code.includes('COMMIT;'));
      assert(m2Code.includes('MIGRATION_ORDER_ERROR'));
      assert(m2Code.includes('LEGACY_DATA_INVALID_EVENT_TYPE'));
      assert(m2Code.includes('LEGACY_DATA_NOT_NORMALIZED'));
      assert(m2Code.indexOf('LEGACY_DATA_INVALID_EVENT_TYPE') < m2Code.indexOf('ADD CONSTRAINT fef_license_audit_log_event_type_check'));
      assert(m2Code.indexOf('LEGACY_DATA_NOT_NORMALIZED') < m2Code.indexOf('ADD CONSTRAINT chk_member_email_normalized'));

      // Never silently rewrites or deletes existing data
      assert.strictEqual(/\b(UPDATE|DELETE)\s+(FROM\s+)?public\./i.test(m2Code), false, 'Migration 002 must never mutate or delete rows');

      // Removes legacy FKs, replaces event_type CHECK, adds normalized CHECKs idempotently, preserves RLS & grants
      assert(m2Code.includes('DROP CONSTRAINT IF EXISTS fef_license_audit_log_actor_member_id_fkey;'));
      assert(m2Code.includes('DROP CONSTRAINT IF EXISTS fef_license_audit_log_target_member_id_fkey;'));
      assert(m2Code.includes('DROP CONSTRAINT IF EXISTS fef_license_audit_log_target_license_id_fkey;'));
      assert(m2Code.includes("pg_get_constraintdef(c.oid) ILIKE '%event_type%'"));
      assert(m2Code.includes("'MEMBER_DELETE'"));
      assert(m2Code.includes('chk_member_email_normalized'));
      assert(m2Code.includes('chk_member_username_normalized'));
      assert(m2Code.includes('ENABLE ROW LEVEL SECURITY;'));
      assert(m2Code.includes('REVOKE ALL ON TABLE public.fef_license_audit_log FROM PUBLIC, anon, authenticated;'));
      assert(m2Code.includes('GRANT SELECT, INSERT ON TABLE public.fef_license_audit_log TO service_role;'));
      assert.strictEqual((m2Code.match(/\$\$/g) || []).length % 2, 0);

      // Verify exact 15 event types match between types.ts, 001, and 002
      const typesSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/licensing/storage/types.ts'), 'utf8');
      const expectedEvents = [
        'CREATE', 'ASSIGN_LICENSE', 'ACTIVATE', 'VALIDATE', 'EXPIRE',
        'SUSPEND', 'REACTIVATE', 'REVOKE', 'DEVICE_RESET',
        'MEMBER_CREATE', 'MEMBER_SUSPEND', 'MEMBER_REACTIVATE', 'MEMBER_DELETE',
        'PASSWORD_RESET', 'PASSWORD_CHANGE',
      ];
      for (const evt of expectedEvents) {
        assert(typesSrc.includes(`'${evt}'`), `types.ts missing ${evt}`);
        assert(m1.includes(`'${evt}'`), `001 missing ${evt}`);
        assert(m2.includes(`'${evt}'`), `002 missing ${evt}`);
      }
    });

    await test('5. Phase 9A runner applies 001 -> 002 in order and test SQL checks post-delete immutability, rollback & self-delete', () => {
      const ps1 = fs.readFileSync(path.resolve(process.cwd(), 'scripts/run-phase9a-postgres-tests.ps1'), 'utf8');
      assert(ps1.indexOf('001_fef_licensing.sql') < ps1.indexOf('002_fef_licensing_legacy_upgrade.sql'));
      assert(ps1.includes('MIGRATION_002_RUN2_FAILED'));

      const sqlTest = fs.readFileSync(path.resolve(process.cwd(), 'scripts/test-phase9a-postgres.sql'), 'utf8');
      assert(sqlTest.includes('FAIL [12i]: Post-delete audit UPDATE was not blocked'));
      assert(sqlTest.includes('FAIL [12i]: Post-delete audit DELETE was not blocked'));
      assert(sqlTest.includes('FAIL [12j]: Invalid p_actor_type did not roll back fef_delete_member cleanly'));
      assert(sqlTest.includes('FAIL [12k]: Self-deletion did not preserve actor_member_id and target_member_id'));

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
  console.error('Fatal Phase 9A.2 test error:', err);
  process.exit(1);
});