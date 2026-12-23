/**
 * FEF CORTEX — PHASE 9A.8 SCALABILITY & LEGACY PROVISIONING SECURITY SUITE
 *
 * Covers:
 *  1. Audit log repository filtering correctness on a 350-entry synthetic registry
 *     (rare older events MUST NOT be truncated by a recent-200 window).
 *  2. Audit log limit bounds (1..200), empty filter, non-matching filter, reverse ordering.
 *  3. Mocked SupabaseLicenseRepository.getAuditLog applies .eq('event_type', ...) server-side
 *     with bounded .limit(1..200).
 *  4. JsonLicenseRepository.getLicensesByIds eliminates N+1 lookups with exact parity
 *     (active, suspended, revoked, unassigned, MASTER members).
 *  5. Mocked SupabaseLicenseRepository.getLicensesByIds deduplicates & chunks at 200.
 *  6. Admin API source verifies batch getLicensesByIds() & filtered getAuditLog(limit, eventType).
 *  7. Legacy scripts/cortex-master-provision-production.js fails closed on missing, empty,
 *     default/placeholder, or weak FEF_MEMBER_SALT (never falls back to legacy default salt),
 *     and matches licenseService.hashPassword() with a strong salt.
 *  8. Global READ_ONLY lock preserved.
 */

import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { JsonLicenseRepository } from '../src/lib/licensing/storage/json-repository';
import { SupabaseLicenseRepository } from '../src/lib/licensing/storage/supabase-repository';
import { licenseService } from '../src/lib/licensing/license-service';
import { licenseStore } from '../src/lib/licensing/license-store';
import { resetLicenseRepositoryCache, LicenseAuditEntry } from '../src/lib/licensing/storage';
import {
  CANONICAL_EXECUTION_MODE,
  MT5_ORDER_TRANSPORT_ENABLED,
  isMt5OrderTransportAllowed,
} from '../src/lib/execution/execution-policy';

const legacyProvision = require('./cortex-master-provision-production.js');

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
  console.log('FEF CORTEX: PHASE 9A.8 SCALABILITY & SECURITY REGRESSION SUITE');
  console.log('================================================================\n');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fef-p9a8-'));
  const prevEnv: Record<string, string | undefined> = {
    FEF_LICENSES_STORE_FILE: process.env.FEF_LICENSES_STORE_FILE,
    FEF_MEMBERS_STORE_FILE: process.env.FEF_MEMBERS_STORE_FILE,
    FEF_AUDIT_STORE_FILE: process.env.FEF_AUDIT_STORE_FILE,
    FEF_STORE_LOCK_FILE: process.env.FEF_STORE_LOCK_FILE,
    FEF_LICENSE_STORAGE_MODE: process.env.FEF_LICENSE_STORAGE_MODE,
    FEF_MEMBER_SALT: process.env.FEF_MEMBER_SALT,
    FEF_TOKEN_SECRET: process.env.FEF_TOKEN_SECRET,
  };

  const licFile = path.join(tmpDir, 'licenses.json');
  const memFile = path.join(tmpDir, 'members.json');
  const audFile = path.join(tmpDir, 'audit.json');
  const strongSalt = crypto.randomBytes(32).toString('hex');

  process.env.FEF_LICENSES_STORE_FILE = licFile;
  process.env.FEF_MEMBERS_STORE_FILE = memFile;
  process.env.FEF_AUDIT_STORE_FILE = audFile;
  process.env.FEF_STORE_LOCK_FILE = path.join(tmpDir, 'store.lock');
  process.env.FEF_LICENSE_STORAGE_MODE = 'json';
  process.env.FEF_MEMBER_SALT = strongSalt;
  process.env.FEF_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
  resetLicenseRepositoryCache();

  try {
    await test('1-2. Large synthetic audit log (350 entries) filters older events accurately & bounds limits', async () => {
      const baseTs = 1_700_000_000_000;
      const entries: LicenseAuditEntry[] = [];

      // 10 OLD MEMBER_DELETE entries (older than newest 300 rows)
      for (let i = 0; i < 10; i++) {
        entries.push({
          id: `del-${i}`,
          eventType: 'MEMBER_DELETE',
          actorMemberId: null,
          actorType: 'ADMIN_API_KEY',
          targetMemberId: `mem-del-${i}`,
          targetLicenseId: null,
          deviceHashPrefix: null,
          reason: 'synthetic-old',
          metadata: { seq: i },
          createdAt: baseTs + i * 1000,
        });
      }
      // 40 CREATE entries
      for (let i = 0; i < 40; i++) {
        entries.push({
          id: `cre-${i}`,
          eventType: 'CREATE',
          actorMemberId: null,
          actorType: 'ADMIN_API_KEY',
          targetMemberId: null,
          targetLicenseId: `lic-${i}`,
          deviceHashPrefix: null,
          reason: null,
          metadata: {},
          createdAt: baseTs + (10 + i) * 1000,
        });
      }
      // 300 newest VALIDATE entries (would push MEMBER_DELETE beyond old 200-row window!)
      for (let i = 0; i < 300; i++) {
        entries.push({
          id: `val-${i}`,
          eventType: 'VALIDATE',
          actorMemberId: null,
          actorType: 'SYSTEM',
          targetMemberId: null,
          targetLicenseId: `lic-${i % 10}`,
          deviceHashPrefix: 'abcd1234',
          reason: null,
          metadata: {},
          createdAt: baseTs + (50 + i) * 1000,
        });
      }

      fs.writeFileSync(audFile, JSON.stringify(entries, null, 2), 'utf8');

      const repo = new JsonLicenseRepository();
      // Rare older event MUST return all 10 entries in descending order
      const deletes = await repo.getAuditLog(25, 'MEMBER_DELETE');
      assert.strictEqual(deletes.length, 10, `Expected 10 older MEMBER_DELETE rows, got ${deletes.length}`);
      assert.strictEqual(deletes[0].id, 'del-9');
      assert.strictEqual(deletes[9].id, 'del-0');

      // Empty filter returns latest 25 across all types
      const latest25 = await repo.getAuditLog(25, null);
      assert.strictEqual(latest25.length, 25);
      assert.strictEqual(latest25[0].id, 'val-299');

      // No matching event returns []
      const none = await repo.getAuditLog(50, 'EXPIRE');
      assert.strictEqual(none.length, 0);

      // Maximum bound 200 enforced
      const maxCap = await repo.getAuditLog(9999, null);
      assert.strictEqual(maxCap.length, 200);

      // Minimum bound 1 enforced
      const minCap = await repo.getAuditLog(0, null);
      assert.strictEqual(minCap.length, 1);
    });

    await test('3. Mocked SupabaseLicenseRepository.getAuditLog applies server-side .eq & bounded .limit', async () => {
      const supaRepo = new SupabaseLicenseRepository('https://local-mock.invalid', 'mock-key');
      const calls: Array<{ op: string; args: any[] }> = [];

      const makeChain = () => {
        const chain: any = {
          select: (...args: any[]) => { calls.push({ op: 'select', args }); return chain; },
          eq: (...args: any[]) => { calls.push({ op: 'eq', args }); return chain; },
          order: (...args: any[]) => { calls.push({ op: 'order', args }); return chain; },
          limit: async (...args: any[]) => { calls.push({ op: 'limit', args }); return { data: [], error: null }; },
        };
        return chain;
      };
      (supaRepo as any).client = { from: () => makeChain() };

      await supaRepo.getAuditLog(25, 'MEMBER_DELETE');
      assert(calls.some((c) => c.op === 'eq' && c.args[0] === 'event_type' && c.args[1] === 'MEMBER_DELETE'));
      assert(calls.some((c) => c.op === 'limit' && c.args[0] === 25));

      calls.length = 0;
      await supaRepo.getAuditLog(500, null);
      assert.strictEqual(calls.some((c) => c.op === 'eq'), false, 'Null filter must not call .eq()');
      assert(calls.some((c) => c.op === 'limit' && c.args[0] === 200), 'Limit must cap at 200');
    });

    await test('4. JsonLicenseRepository.getLicensesByIds batch loads mixed member states accurately', async () => {
      const activeLic = await licenseService.createLicense({ customerName: 'Active' });
      const suspLic = await licenseService.createLicense({ customerName: 'Susp' });
      const revLic = await licenseService.createLicense({ customerName: 'Rev' });
      await licenseService.createLicense({ customerName: 'Unassigned' });
      await licenseService.suspendLicense(suspLic.record.licenseId);
      await licenseService.revokeLicense(revLic.record.licenseId);

      await licenseService.createMasterAccount({
        name: 'Master',
        username: 'master_p9a8',
        email: 'master-p9a8@example.com',
        password: 'Strong!Master#2026Password',
      });
      await licenseService.createMemberWithLicense({
        email: 'm-active@example.com',
        password: licenseService.generateTemporaryPassword(),
        name: 'M Active',
        assignedLicenseId: activeLic.record.licenseId,
      });
      await licenseService.createMemberWithLicense({
        email: 'm-susp@example.com',
        password: licenseService.generateTemporaryPassword(),
        name: 'M Susp',
        assignedLicenseId: suspLic.record.licenseId,
      });
      await licenseService.createMemberWithLicense({
        email: 'm-rev@example.com',
        password: licenseService.generateTemporaryPassword(),
        name: 'M Rev',
        assignedLicenseId: revLic.record.licenseId,
      });
      await licenseService.createMemberWithLicense({
        email: 'm-none@example.com',
        password: licenseService.generateTemporaryPassword(),
        name: 'M None',
      });

      const emptyRes = await licenseStore.getLicensesByIds([]);
      assert.strictEqual(emptyRes.length, 0);

      const batch = await licenseStore.getLicensesByIds([
        activeLic.record.licenseId,
        activeLic.record.licenseId, // duplicate
        suspLic.record.licenseId,
        revLic.record.licenseId,
        '',
      ]);
      assert.strictEqual(batch.length, 3);
      const byId = new Map(batch.map((l) => [l.licenseId, l]));
      assert.strictEqual(byId.get(activeLic.record.licenseId)?.status, 'ACTIVE');
      assert.strictEqual(byId.get(suspLic.record.licenseId)?.status, 'SUSPENDED');
      assert.strictEqual(byId.get(revLic.record.licenseId)?.status, 'REVOKED');
    });

    await test('5. Mocked SupabaseLicenseRepository.getLicensesByIds deduplicates and chunks at 200', async () => {
      const supaRepo = new SupabaseLicenseRepository('https://local-mock.invalid', 'mock-key');
      const chunkSizes: number[] = [];
      (supaRepo as any).client = {
        from: () => ({
          select: () => ({
            in: async (_col: string, ids: string[]) => {
              chunkSizes.push(ids.length);
              return { data: [], error: null };
            },
          }),
        }),
      };

      const ids = Array.from({ length: 450 }, (_, i) => `id-${i}`);
      ids.push('id-0', 'id-1', ''); // duplicates + blank
      await supaRepo.getLicensesByIds(ids);
      assert.deepStrictEqual(chunkSizes, [200, 200, 50]);
    });

    await test('6. Admin API route uses batch getLicensesByIds & filtered getAuditLog(limit, eventType)', () => {
      const src = fs.readFileSync(path.resolve(process.cwd(), 'src/app/api/license/admin/route.ts'), 'utf8');
      assert(src.includes('licenseStore.getLicensesByIds('), 'LIST_MEMBERS must use batch getLicensesByIds');
      assert.strictEqual(src.includes('Math.min(limit * 4, 200)'), false, 'Old 4x/200 truncation hack must be removed');
      assert(src.includes('licenseService.getAuditLog(\n          limit,'));
    });

    await test('7. Legacy master provisioning script fails closed on missing/default/weak FEF_MEMBER_SALT', () => {
      const src = fs.readFileSync(
        path.resolve(process.cwd(), 'scripts/cortex-master-provision-production.js'),
        'utf8'
      );
      assert.strictEqual(
        src.includes("process.env.FEF_MEMBER_SALT || 'FEF_CORTEX_MEMBER_AUTH_SALT_V1'"),
        false,
        'Legacy hardcoded salt fallback must be removed'
      );

      assert.throws(() => legacyProvision.resolveMemberSalt(null), /SECRET_NOT_CONFIGURED/);
      assert.throws(() => legacyProvision.resolveMemberSalt('   '), /SECRET_NOT_CONFIGURED/);
      assert.throws(() => legacyProvision.resolveMemberSalt('FEF_CORTEX_MEMBER_AUTH_SALT_V1'), /SECRET_DEFAULT_FORBIDDEN/);
      assert.throws(() => legacyProvision.resolveMemberSalt('REPLACE_WITH_SECRET_VALUE'), /SECRET_DEFAULT_FORBIDDEN/);
      assert.throws(() => legacyProvision.resolveMemberSalt('short123'), /SECRET_TOO_WEAK/);

      // Strong salt matches licenseService.hashPassword() identically
      const samplePass = 'Synthetic!Test#2026Pass';
      const legacyHash = legacyProvision.hashPassword(samplePass, strongSalt);
      const serviceHash = licenseService.hashPassword(samplePass);
      assert.strictEqual(legacyHash, serviceHash, 'Hash derivation must match licenseService.hashPassword exactly');

      // CLI invocation with missing FEF_MEMBER_SALT exits 1 before prompting or calling Vercel CLI
      const childEnv = { ...process.env };
      delete childEnv.FEF_MEMBER_SALT;
      const cli = spawnSync(
        process.execPath,
        [path.resolve(process.cwd(), 'scripts/cortex-master-provision-production.js')],
        { env: childEnv, input: '', encoding: 'utf8', timeout: 10000 }
      );
      assert.strictEqual(cli.status, 1, `Expected exit 1 when FEF_MEMBER_SALT unset, got ${cli.status}`);
      assert(cli.stderr.includes('SECRET_NOT_CONFIGURED'), 'Expected sanitized SECRET_NOT_CONFIGURED error');
      assert.strictEqual(cli.stdout.includes('Master Password:'), false, 'Must fail before prompting password');
    });

    await test('8. Global READ_ONLY execution lock preserved', () => {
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
  console.error('Fatal Phase 9A.8 test error:', err);
  process.exit(1);
});
