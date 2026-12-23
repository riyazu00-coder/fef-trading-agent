/**
 * FEF CORTEX — PHASE 8D REPOSITORY HARDENING REGRESSION TEST SUITE
 *
 * Strictly isolated local tests (temp directory + mocked Supabase client).
 * Never accesses any remote/production DB, network, or real secrets.
 */

import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  mapPostgresUniqueError,
  SupabaseLicenseRepository,
} from '../src/lib/licensing/storage/supabase-repository';
import { JsonLicenseRepository } from '../src/lib/licensing/storage/json-repository';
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

function makeMockSupabaseClient(handler: {
  rpc?: (fn: string, args: Record<string, any>) => { data: any; error: any };
  selectEq?: (table: string, column: string, value: any) => { data: any; error: any };
}) {
  const calls: Array<{ kind: string; target: string; args: any }> = [];
  const client = {
    rpc: async (fn: string, args: Record<string, any>) => {
      calls.push({ kind: 'rpc', target: fn, args });
      return handler.rpc ? handler.rpc(fn, args) : { data: null, error: null };
    },
    from: (table: string) => ({
      select: () => ({
        eq: (column: string, value: any) => ({
          maybeSingle: async () => {
            calls.push({ kind: 'eq', target: `${table}.${column}`, args: value });
            return handler.selectEq ? handler.selectEq(table, column, value) : { data: null, error: null };
          },
        }),
        ilike: () => {
          throw new Error('SECURITY_REGRESSION: .ilike() must not be used for member lookup');
        },
      }),
      insert: () => {
        throw new Error(`ATOMIC_AUDIT_REGRESSION: direct .insert() called on ${table} instead of RPC`);
      },
      update: () => {
        throw new Error(`ATOMIC_AUDIT_REGRESSION: direct .update() called on ${table} instead of RPC`);
      },
    }),
  };
  return { client, calls };
}

async function main() {
  console.log('================================================================');
  console.log('FEF CORTEX: PHASE 8D REPOSITORY HARDENING TEST SUITE');
  console.log('================================================================\n');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fef-p8d-'));
  const prevEnv = {
    FEF_LICENSES_STORE_FILE: process.env.FEF_LICENSES_STORE_FILE,
    FEF_MEMBERS_STORE_FILE: process.env.FEF_MEMBERS_STORE_FILE,
    FEF_AUDIT_STORE_FILE: process.env.FEF_AUDIT_STORE_FILE,
    FEF_STORE_LOCK_FILE: process.env.FEF_STORE_LOCK_FILE,
  };
  process.env.FEF_LICENSES_STORE_FILE = path.join(tmpDir, 'licenses.json');
  process.env.FEF_MEMBERS_STORE_FILE = path.join(tmpDir, 'members.json');
  process.env.FEF_AUDIT_STORE_FILE = path.join(tmpDir, 'audit.json');
  process.env.FEF_STORE_LOCK_FILE = path.join(tmpDir, 'store.lock');

  try {
    await test('1. No .ilike() or direct audit table inserts remain in supabase-repository.ts', () => {
      const src = fs.readFileSync(
        path.resolve(process.cwd(), 'src/lib/licensing/storage/supabase-repository.ts'),
        'utf8'
      );
      assert.strictEqual(src.includes('.ilike('), false, 'Found forbidden .ilike() call');
      assert.strictEqual(src.includes(".from('fef_license_audit_log').insert("), false, 'Found non-atomic direct audit insert');
      assert.strictEqual(src.includes(".eq('email', clean)"), true);
      assert.strictEqual(src.includes(".eq('username', clean)"), true);
    });

    await test('2. mapPostgresUniqueError maps all canonical 23505 constraint codes accurately', () => {
      assert.strictEqual(
        mapPostgresUniqueError({ code: '23505', constraint: 'uq_fef_members_email_lower' }),
        'EMAIL_ALREADY_REGISTERED'
      );
      assert.strictEqual(
        mapPostgresUniqueError({ code: '23505', details: 'Key (lower(TRIM(BOTH FROM email)))=(a@b.com) already exists.' }),
        'EMAIL_ALREADY_REGISTERED'
      );
      assert.strictEqual(
        mapPostgresUniqueError({ code: '23505', constraint: 'uq_fef_members_username_lower' }),
        'USERNAME_ALREADY_TAKEN'
      );
      assert.strictEqual(
        mapPostgresUniqueError({ code: '23505', constraint: 'uq_fef_members_single_active_master' }),
        'MASTER_ALREADY_EXISTS'
      );
      assert.strictEqual(
        mapPostgresUniqueError({ code: '23505', constraint: 'fef_licenses_license_key_hash_key' }),
        'DUPLICATE_LICENSE'
      );
      assert.strictEqual(
        mapPostgresUniqueError({ code: '23505', details: 'Key (license_key_hash)=(abc) already exists.' }),
        'DUPLICATE_LICENSE'
      );
      assert.strictEqual(
        mapPostgresUniqueError({ code: '23505', constraint: 'uq_fef_members_assigned_license' }),
        'LICENSE_ALREADY_ASSIGNED'
      );
      assert.strictEqual(
        mapPostgresUniqueError({ code: '23505', constraint: 'unknown_constraint' }),
        null
      );
      assert.strictEqual(
        mapPostgresUniqueError({ code: '22P02', constraint: 'uq_fef_members_email_lower' }),
        null
      );
    });

    await test('3. Mocked SupabaseLicenseRepository uses exact .eq() and rejects empty lookups', async () => {
      const repo = new SupabaseLicenseRepository('https://local-mock.invalid', 'mock-service-role-key-not-real');
      const mock = makeMockSupabaseClient({});
      (repo as any).client = mock.client;

      assert.strictEqual(await repo.getMemberByEmail('   '), null);
      assert.strictEqual(await repo.getMemberByUsername('   '), null);
      assert.strictEqual(mock.calls.length, 0);

      await repo.getMemberByEmail('  A_B%C@Example.COM ');
      await repo.getMemberByUsername('  Trader_One% ');
      assert.strictEqual(mock.calls[0].kind, 'eq');
      assert.strictEqual(mock.calls[0].target, 'fef_members.email');
      assert.strictEqual(mock.calls[0].args, 'a_b%c@example.com');
      assert.strictEqual(mock.calls[1].kind, 'eq');
      assert.strictEqual(mock.calls[1].target, 'fef_members.username');
      assert.strictEqual(mock.calls[1].args, 'trader_one%');
    });

    await test('4. Mocked SupabaseLicenseRepository routes create/reactivate/password through atomic RPCs', async () => {
      const repo = new SupabaseLicenseRepository('https://local-mock.invalid', 'mock-service-role-key-not-real');
      const nowIso = new Date().toISOString();
      const fakeLic = {
        id: crypto.randomUUID(),
        license_key_hash: 'a'.repeat(64),
        license_key_prefix: 'FEF-ABCD',
        status: 'ACTIVE',
        max_devices: 1,
        created_at: nowIso,
      };
      const fakeMem = {
        id: crypto.randomUUID(),
        email: 'member@example.com',
        username: 'member1',
        password_hash: 'b'.repeat(64),
        name: 'Member One',
        role: 'MEMBER',
        status: 'ACTIVE',
        must_change_password: false,
        assigned_license_id: null,
        created_at: nowIso,
      };

      const mock = makeMockSupabaseClient({
        rpc: (fn) => {
          if (fn === 'fef_create_license') return { data: { success: true, license: fakeLic }, error: null };
          if (fn === 'fef_reactivate_member') return { data: { success: true, member: fakeMem }, error: null };
          if (fn === 'fef_update_member_password') return { data: { success: true, member: fakeMem }, error: null };
          if (fn === 'fef_create_member_with_license') {
            return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_fef_members_username_lower"' } };
          }
          return { data: null, error: null };
        },
      });
      (repo as any).client = mock.client;

      const lic = await repo.createLicense({
        licenseId: fakeLic.id,
        licenseKeyHash: fakeLic.license_key_hash,
        licenseKeyPrefix: 'FEF-ABCD',
        status: 'ACTIVE',
        maxDevices: 1,
        activatedDeviceHash: null,
        activatedAt: null,
        lastValidatedAt: null,
        createdAt: Date.now(),
        expiresAt: null,
      });
      assert.strictEqual(lic.licenseId, fakeLic.id);

      const reactivated = await repo.reactivateMember(fakeMem.id, { actorType: 'MASTER', actorMemberId: 'admin-1' });
      assert.strictEqual(reactivated?.status, 'ACTIVE');

      const pwUpdated = await repo.updateMemberPassword(fakeMem.id, 'c'.repeat(64), true, { actorType: 'ADMIN_API_KEY' });
      assert.strictEqual(pwUpdated?.memberId, fakeMem.id);

      const dupUser = await repo.createMemberWithLicenseAtomic({
        email: 'x@example.com',
        username: 'member1',
        passwordHash: 'd'.repeat(64),
        name: 'Dup',
        role: 'MEMBER',
      });
      assert.strictEqual(dupUser.success, false);
      assert.strictEqual(dupUser.error, 'USERNAME_ALREADY_TAKEN');

      assert.strictEqual(mock.calls[0].target, 'fef_create_license');
      assert.strictEqual(mock.calls[1].target, 'fef_reactivate_member');
      assert.strictEqual(mock.calls[2].target, 'fef_update_member_password');
      assert.strictEqual(mock.calls[2].args.p_actor_type, 'ADMIN_API_KEY');
    });

    await test('5. Mocked SupabaseLicenseRepository maps DUPLICATE_LICENSE & MASTER_ALREADY_EXISTS', async () => {
      const repo = new SupabaseLicenseRepository('https://local-mock.invalid', 'mock-service-role-key-not-real');
      const mock = makeMockSupabaseClient({
        rpc: (fn) => {
          if (fn === 'fef_create_license') {
            return { data: { success: false, error: 'DUPLICATE_LICENSE' }, error: null };
          }
          if (fn === 'fef_reactivate_member') {
            return { data: { success: false, error: 'MASTER_ALREADY_EXISTS' }, error: null };
          }
          return { data: null, error: null };
        },
      });
      (repo as any).client = mock.client;

      await assert.rejects(
        () =>
          repo.createLicense({
            licenseId: crypto.randomUUID(),
            licenseKeyHash: 'e'.repeat(64),
            licenseKeyPrefix: 'FEF-WXYZ',
            status: 'ACTIVE',
            maxDevices: 1,
            activatedDeviceHash: null,
            activatedAt: null,
            lastValidatedAt: null,
            createdAt: Date.now(),
            expiresAt: null,
          }),
        /^Error: DUPLICATE_LICENSE$/
      );

      await assert.rejects(
        () => repo.reactivateMember(crypto.randomUUID(), { actorType: 'ADMIN_API_KEY' }),
        /^Error: MASTER_ALREADY_EXISTS$/
      );
    });

    await test('6. JsonLicenseRepository wildcard email/username lookup is exact (no cross-match)', async () => {
      const repo = new JsonLicenseRepository();
      const pw = 'p'.repeat(64);
      const r1 = await repo.createMemberWithLicenseAtomic({
        email: 'axb@example.com',
        username: 'userx1',
        passwordHash: pw,
        name: 'Exact User',
        role: 'MEMBER',
      });
      assert.strictEqual(r1.success, true);

      // SQL LIKE wildcards must NOT match axb@example.com or userx1
      assert.strictEqual(await repo.getMemberByEmail('a_b@example.com'), null);
      assert.strictEqual(await repo.getMemberByEmail('a%b@example.com'), null);
      assert.strictEqual(await repo.getMemberByUsername('user_1'), null);
      assert.strictEqual(await repo.getMemberByUsername('user%'), null);
      assert.strictEqual(await repo.getMemberByEmail(''), null);
      assert.strictEqual(await repo.getMemberByUsername('   '), null);

      // Exact normalized match succeeds
      const exact = await repo.getMemberByEmail('AXB@Example.com');
      assert.strictEqual(exact?.memberId, r1.member?.memberId);

      // Literal underscore member matches ONLY itself
      const r2 = await repo.createMemberWithLicenseAtomic({
        email: 'a_b@example.com',
        username: 'user_1',
        passwordHash: pw,
        name: 'Underscore User',
        role: 'MEMBER',
      });
      assert.strictEqual(r2.success, true);
      assert.strictEqual((await repo.getMemberByEmail('a_b@example.com'))?.memberId, r2.member?.memberId);
      assert.strictEqual((await repo.getMemberByUsername('user_1'))?.memberId, r2.member?.memberId);
    });

    await test('7. JsonLicenseRepository canonical duplicate error parity & MASTER reactivation guard', async () => {
      const repo = new JsonLicenseRepository();
      const pw = 'p'.repeat(64);

      const dupEmail = await repo.createMemberWithLicenseAtomic({
        email: 'axb@example.com',
        passwordHash: pw,
        name: 'Dup Email',
        role: 'MEMBER',
      });
      assert.strictEqual(dupEmail.error, 'EMAIL_ALREADY_REGISTERED');

      const dupUser = await repo.createMemberWithLicenseAtomic({
        email: 'unique-user@example.com',
        username: 'USERX1',
        passwordHash: pw,
        name: 'Dup User',
        role: 'MEMBER',
      });
      assert.strictEqual(dupUser.error, 'USERNAME_ALREADY_TAKEN');

      const dupHash = 'f'.repeat(64);
      await repo.createLicense({
        licenseId: crypto.randomUUID(),
        licenseKeyHash: dupHash,
        licenseKeyPrefix: 'FEF-1234',
        status: 'ACTIVE',
        maxDevices: 1,
        activatedDeviceHash: null,
        activatedAt: null,
        lastValidatedAt: null,
        createdAt: Date.now(),
        expiresAt: null,
      });
      await assert.rejects(
        () =>
          repo.createLicense({
            licenseId: crypto.randomUUID(),
            licenseKeyHash: dupHash,
            licenseKeyPrefix: 'FEF-1234',
            status: 'ACTIVE',
            maxDevices: 1,
            activatedDeviceHash: null,
            activatedAt: null,
            lastValidatedAt: null,
            createdAt: Date.now(),
            expiresAt: null,
          }),
        /^Error: DUPLICATE_LICENSE$/
      );

      const dupLicMember = await repo.createMemberWithLicenseAtomic({
        email: 'lic-dup@example.com',
        passwordHash: pw,
        name: 'Dup Lic',
        role: 'MEMBER',
        newLicense: { licenseKeyHash: dupHash, licenseKeyPrefix: 'FEF-1234', expiresAt: null },
      });
      assert.strictEqual(dupLicMember.error, 'DUPLICATE_LICENSE');

      // Single active MASTER guard on reactivateMember
      const m1 = await repo.createMemberWithLicenseAtomic({
        email: 'm1@example.com',
        passwordHash: pw,
        name: 'M1',
        role: 'MASTER',
      });
      assert.strictEqual(m1.success, true);
      await repo.suspendMemberWithLicenseAtomic(m1.member!.memberId, { actorType: 'ADMIN_API_KEY' });
      const m2 = await repo.createMemberWithLicenseAtomic({
        email: 'm2@example.com',
        passwordHash: pw,
        name: 'M2',
        role: 'MASTER',
      });
      assert.strictEqual(m2.success, true);
      await assert.rejects(
        () => repo.reactivateMember(m1.member!.memberId, { actorType: 'ADMIN_API_KEY' }),
        /^Error: MASTER_ALREADY_EXISTS$/
      );
    });

    await test('8. SQL migration enforces 11 SECURITY DEFINER RPCs, normalized CHECKs, and service_role only', () => {
      const sql = fs.readFileSync(path.resolve(process.cwd(), 'supabase/migrations/001_fef_licensing.sql'), 'utf8');
      const secDefCount = (sql.match(/SECURITY DEFINER\s+SET search_path = public, pg_temp/g) || []).length;
      const revokeCount = (sql.match(/REVOKE EXECUTE ON FUNCTION public\.fef_.*FROM PUBLIC, anon, authenticated;/g) || []).length;
      const grantCount = (sql.match(/GRANT EXECUTE ON FUNCTION public\.fef_.*TO service_role;/g) || []).length;

      assert.strictEqual(secDefCount, 11, `Expected 11 SECURITY DEFINER RPCs, found ${secDefCount}`);
      assert.strictEqual(revokeCount, 11, `Expected 11 REVOKE EXECUTE statements, found ${revokeCount}`);
      assert.strictEqual(grantCount, 11, `Expected 11 GRANT EXECUTE statements, found ${grantCount}`);
      assert(sql.includes('chk_member_email_normalized'));
      assert(sql.includes('chk_member_username_normalized'));
      assert(sql.includes('CREATE OR REPLACE FUNCTION public.fef_create_license('));
      assert(sql.includes('CREATE OR REPLACE FUNCTION public.fef_reactivate_member('));
      assert(sql.includes('CREATE OR REPLACE FUNCTION public.fef_update_member_password('));
      assert(sql.includes("RETURN jsonb_build_object('success', false, 'error', 'LICENSE_ALREADY_ASSIGNED');"));
      assert(sql.includes("RETURN jsonb_build_object('success', false, 'error', 'DUPLICATE_LICENSE');"));
      assert.strictEqual((sql.match(/\$\$/g) || []).length % 2, 0);
    });

    await test('9. Repository contract & GLOBAL_READ_ONLY_LOCK invariant remain intact', () => {
      const jsonRepo = new JsonLicenseRepository();
      const supaRepo = new SupabaseLicenseRepository('https://local-mock.invalid', 'mock-key');
      const methods = [
        'createLicense',
        'getLicenseById',
        'getLicenseByKeyHash',
        'getAllLicenses',
        'activateLicenseAtomic',
        'validateLicenseAtomic',
        'setLicenseStatus',
        'resetDeviceBinding',
        'createMemberWithLicenseAtomic',
        'assignLicenseAtomic',
        'getMemberById',
        'getMemberByEmail',
        'getMemberByUsername',
        'getMemberByIdentifier',
        'getAllMembers',
        'suspendMemberWithLicenseAtomic',
        'reactivateMember',
        'updateMemberPassword',
        'updateLastLogin',
        'deleteMember',
        'getAuditLog',
      ];
      for (const m of methods) {
        assert.strictEqual(typeof (jsonRepo as any)[m], 'function', `JsonLicenseRepository missing ${m}`);
        assert.strictEqual(typeof (supaRepo as any)[m], 'function', `SupabaseLicenseRepository missing ${m}`);
      }
      assert.strictEqual(CANONICAL_EXECUTION_MODE, 'READ_ONLY');
      assert.strictEqual(isMt5OrderTransportAllowed(), false);
    });
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v !== undefined) process.env[k] = v;
      else delete process.env[k];
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal Phase 8D test error:', err);
  process.exit(1);
});