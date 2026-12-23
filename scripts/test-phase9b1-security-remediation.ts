/**
 * FEF CORTEX — PHASE 9B.1 SECURITY REMEDIATION TEST SUITE
 *
 * Regression tests for all 10 Phase 9B.1 approved fixes:
 *  1. Bridge CORS restricted to trusted localhost origins (no '*').
 *  2. Bridge token comparison uses crypto.timingSafeEqual & RETIRED_UNIVERSAL_TOKEN.
 *  3. Rate limiting enforced on POST /api/license/admin (and GET).
 *  4. Admin API 500 responses sanitize raw internal/database exception messages.
 *  5. Rate limiter prunes expired entries instead of wiping all buckets via .clear().
 *  6. license-service validate() verifies licenseKeyHash consistency & resolveLicenseExpiresAt(0) === null.
 *  7. MEMBER_DELETE audit event persisted in JSON repo, routed via fef_delete_member RPC in Supabase repo & SQL schema.
 *  8. Fake VERCEL_PROTECTION_BYPASS placeholder removed from connector.
 *  9. Unreachable download route branch & unused calculateAutomaticStopLoss import removed.
 * 10. GLOBAL_READ_ONLY_LOCK preserved.
 */

import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  checkApiRateLimit,
  pruneExpiredBuckets,
  getLocalBucketCount,
  clearLocalBucketsForTest,
} from '../src/lib/security/rate-limiter';
import { resolveLicenseExpiresAt, licenseService } from '../src/lib/licensing/license-service';
import { JsonLicenseRepository } from '../src/lib/licensing/storage/json-repository';
import { SupabaseLicenseRepository } from '../src/lib/licensing/storage/supabase-repository';
import { resetLicenseRepositoryCache } from '../src/lib/licensing/storage';
import {
  CANONICAL_EXECUTION_MODE,
  MT5_ORDER_TRANSPORT_ENABLED,
  isMt5OrderTransportAllowed,
} from '../src/lib/execution/execution-policy';

const bridge = require('../scripts/mt5-http-bridge-service.js');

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
  console.log('FEF CORTEX: PHASE 9B.1 SECURITY REMEDIATION TEST SUITE');
  console.log('================================================================\n');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fef-p9b1-'));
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

  process.env.FEF_LICENSES_STORE_FILE = path.join(tmpDir, 'licenses.json');
  process.env.FEF_MEMBERS_STORE_FILE = path.join(tmpDir, 'members.json');
  process.env.FEF_AUDIT_STORE_FILE = path.join(tmpDir, 'audit.json');
  process.env.FEF_STORE_LOCK_FILE = path.join(tmpDir, 'store.lock');
  process.env.FEF_LICENSE_STORAGE_MODE = 'json';
  process.env.FEF_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
  process.env.FEF_MEMBER_SALT = crypto.randomBytes(32).toString('hex');
  process.env.FEF_ADMIN_API_KEY = crypto.randomBytes(32).toString('hex');
  delete process.env.KV_REST_API_URL;
  delete process.env.KV_REST_API_TOKEN;
  resetLicenseRepositoryCache();

  try {
    await test('1. Bridge CORS restricts origins to trusted localhost only (never wildcard *)', () => {
      const src = fs.readFileSync(path.resolve(process.cwd(), 'scripts/mt5-http-bridge-service.js'), 'utf8');
      assert.strictEqual(src.includes("'Access-Control-Allow-Origin': '*'"), false, 'Wildcard CORS still present');
      assert.strictEqual(bridge.getCorsHeaders('http://127.0.0.1:3000')['Access-Control-Allow-Origin'], 'http://127.0.0.1:3000');
      assert.strictEqual(bridge.getCorsHeaders('http://localhost:3000')['Access-Control-Allow-Origin'], 'http://localhost:3000');
      assert.strictEqual(bridge.getCorsHeaders('https://evil.example.com')['Access-Control-Allow-Origin'], undefined);
      assert.strictEqual(bridge.getCorsHeaders(undefined)['Access-Control-Allow-Origin'], undefined);
      assert.strictEqual(bridge.getCorsHeaders('https://evil.example.com')['Vary'], 'Origin');
    });

    await test('2. Bridge timingSafeEqualStr handles empty/mismatched lengths & uses RETIRED_UNIVERSAL_TOKEN', () => {
      assert.strictEqual(bridge.timingSafeEqualStr('', ''), false);
      assert.strictEqual(bridge.timingSafeEqualStr('short', 'much-longer-token'), false);
      assert.strictEqual(bridge.timingSafeEqualStr('same-token-value', 'same-token-value'), true);
      assert.strictEqual(bridge.timingSafeEqualStr('same-token-value', 'same-token-valuE'), false);

      const src = fs.readFileSync(path.resolve(process.cwd(), 'scripts/mt5-http-bridge-service.js'), 'utf8');
      assert.strictEqual(src.includes("VALID_TOKEN === 'fef_local_bridge_token_v1'"), false);
      assert.strictEqual(src.includes('timingSafeEqualStr(VALID_TOKEN, RETIRED_UNIVERSAL_TOKEN)'), true);
    });

    await test('3. Admin API POST enforces rate limiting (HTTP 429) & sanitizes 500 errors', async () => {
      const adminSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/app/api/license/admin/route.ts'), 'utf8');
      assert(adminSrc.includes("checkApiRateLimit('license-admin', ip, 30, 60)"), 'Admin API must invoke checkApiRateLimit');
      assert(adminSrc.includes("return 'INTERNAL_SERVER_ERROR';"), 'sanitizeAdminError must default to INTERNAL_SERVER_ERROR');
      assert.strictEqual(adminSrc.includes('error: err.message'), false, 'Raw err.message must never be returned in admin API');
      assert.strictEqual(adminSrc.includes('error: err.message ||'), false, 'Raw err.message must never be returned in admin API');

      // Exercise the real running Next.js endpoint on 127.0.0.1:3000 with an isolated RFC 5737 test IP
      const testIp = `198.51.100.${Math.floor(Math.random() * 200) + 10}`;
      let hit429 = false;
      for (let i = 0; i < 32; i++) {
        const res = await fetch('http://127.0.0.1:3000/api/license/admin', {
          method: 'POST',
          headers: { 'x-forwarded-for': testIp, 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'AUDIT_LOG' }),
        });
        if (res.status === 429) {
          hit429 = true;
          break;
        }
        assert.strictEqual(res.status, 401, `Unexpected non-401/429 status: ${res.status}`);
      }
      assert.strictEqual(hit429, true, 'Expected live Next.js POST /api/license/admin to return HTTP 429 after 30 requests');
    });

    await test('4. Rate limiter prunes only expired entries instead of wiping active buckets', async () => {
      clearLocalBucketsForTest();
      const src = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/security/rate-limiter.ts'), 'utf8');
      assert.strictEqual(src.includes('localBuckets.clear()'), true); // only inside clearLocalBucketsForTest
      assert.strictEqual(/size\s*>\s*5000\)\s*localBuckets\.clear\(\)/.test(src), false);

      await checkApiRateLimit('ns', 'expired-client', 10, 0.001);
      await checkApiRateLimit('ns', 'active-client', 2, 60);
      await new Promise((r) => setTimeout(r, 15));
      const pruned = pruneExpiredBuckets(Date.now());
      assert.strictEqual(pruned, 1);
      assert.strictEqual(getLocalBucketCount(), 1);
      const second = await checkApiRateLimit('ns', 'active-client', 2, 60);
      assert.strictEqual(second.remaining, 0, 'Active bucket must remain intact after pruning expired entries');
    });

    await test('5. resolveLicenseExpiresAt preserves 0=lifetime, rejects NaN/Infinity, and validate() checks licenseKeyHash', async () => {
      assert.strictEqual(resolveLicenseExpiresAt(undefined), null);
      assert.strictEqual(resolveLicenseExpiresAt(null), null);
      assert.strictEqual(resolveLicenseExpiresAt(0), null);
      const now = 1_700_000_000_000;
      assert.strictEqual(resolveLicenseExpiresAt(30, now), now + 30 * 86_400_000);
      assert.strictEqual(resolveLicenseExpiresAt(-1, now), now - 86_400_000);
      assert.throws(() => resolveLicenseExpiresAt(NaN), /INVALID_EXPIRY_DAYS/);
      assert.throws(() => resolveLicenseExpiresAt(Infinity), /INVALID_EXPIRY_DAYS/);

      const fp = 'dev_p9b1_' + 'x'.repeat(55);
      const lic = await licenseService.createLicense({ customerName: 'HashCheck', expiresInDays: 0 });
      assert.strictEqual(lic.record.expiresAt, null);
      const act = await licenseService.activate(lic.licenseKey, fp);
      assert.strictEqual(act.success, true);
      assert(act.token);

      // Tampered licenseKeyHash must be rejected even with matching licenseId and deviceFingerprint
      const tampered = { ...act.token!, licenseKeyHash: '0'.repeat(64) };
      const val = await licenseService.validate(tampered, fp);
      assert.strictEqual(val.valid, false);
      assert.strictEqual(val.code, 'LICENSE_INVALID');
    });

    await test('6. MEMBER_DELETE audit event recorded in JSON repo, SQL schema, and mocked Supabase RPC', async () => {
      const jsonRepo = new JsonLicenseRepository();
      const created = await jsonRepo.createMemberWithLicenseAtomic({
        email: 'del@example.com',
        passwordHash: 'p'.repeat(64),
        name: 'Delete Me',
        role: 'MEMBER',
      });
      assert.strictEqual(created.success, true);
      const deleted = await licenseService.deleteMember(created.member!.memberId, {
        actorType: 'ADMIN_API_KEY',
        reason: 'cleanup-test',
      });
      assert.strictEqual(deleted, true);

      const log = await jsonRepo.getAuditLog(20);
      const delEntry = log.find((e) => e.eventType === 'MEMBER_DELETE');
      assert(delEntry, 'Missing MEMBER_DELETE audit entry in JSON repo');
      assert.strictEqual(delEntry!.targetMemberId, created.member!.memberId);
      assert.strictEqual(delEntry!.metadata.deletedMemberId, created.member!.memberId);
      assert.strictEqual(delEntry!.metadata.role, 'MEMBER');
      assert.strictEqual(delEntry!.metadata.hadAssignedLicense, false);

      // SQL migration contains MEMBER_DELETE, NO cascading ON DELETE SET NULL on audit log, idempotent DROP CONSTRAINT, & fef_delete_member RPC
      const sql = fs.readFileSync(path.resolve(process.cwd(), 'supabase/migrations/001_fef_licensing.sql'), 'utf8');
      assert(sql.includes("'MEMBER_DELETE'"));
      assert(sql.includes('DROP CONSTRAINT IF EXISTS fef_license_audit_log_actor_member_id_fkey;'));
      assert(sql.includes('DROP CONSTRAINT IF EXISTS fef_license_audit_log_target_member_id_fkey;'));
      assert(sql.includes('DROP CONSTRAINT IF EXISTS fef_license_audit_log_target_license_id_fkey;'));
      assert.strictEqual(sql.includes('actor_member_id    UUID REFERENCES'), false, 'Audit actor_member_id must not use cascading FK');
      assert.strictEqual(sql.includes('target_member_id   UUID REFERENCES'), false, 'Audit target_member_id must not use cascading FK');
      assert.strictEqual(sql.includes('target_license_id  UUID REFERENCES'), false, 'Audit target_license_id must not use cascading FK');
      assert(sql.includes('CREATE OR REPLACE FUNCTION public.fef_delete_member('));
      assert(sql.includes('REVOKE EXECUTE ON FUNCTION public.fef_delete_member(UUID,UUID,TEXT,TEXT) FROM PUBLIC, anon, authenticated;'));
      assert(sql.includes('GRANT EXECUTE ON FUNCTION public.fef_delete_member(UUID,UUID,TEXT,TEXT) TO service_role;'));

      // Mocked SupabaseLicenseRepository calls fef_delete_member RPC (never direct delete)
      const supaRepo = new SupabaseLicenseRepository('https://local-mock.invalid', 'mock-key');
      let calledRpc = '';
      (supaRepo as any).client = {
        rpc: async (fn: string) => {
          calledRpc = fn;
          return { data: { success: true, deleted: true }, error: null };
        },
        from: () => {
          throw new Error('DIRECT_DELETE_MUST_NOT_BE_USED');
        },
      };
      const supaDel = await supaRepo.deleteMember(crypto.randomUUID(), { actorType: 'MASTER' });
      assert.strictEqual(supaDel, true);
      assert.strictEqual(calledRpc, 'fef_delete_member');
    });

    await test('7. Connector fake VERCEL_PROTECTION_BYPASS placeholder removed', () => {
      const src = fs.readFileSync(path.resolve(process.cwd(), 'scripts/fef-local-connector-agent.js'), 'utf8');
      assert.strictEqual(src.includes('REDACTED_BYPASS_TOKEN'), false);
    });

    await test('8. Unreachable download route branch & unused bridge import removed; READ_ONLY active', () => {
      const dl = fs.readFileSync(path.resolve(process.cwd(), 'src/app/api/downloads/connector/route.ts'), 'utf8');
      assert.strictEqual(dl.includes('if (!isMaster && member.status !=='), false);

      const bridgeRoute = fs.readFileSync(path.resolve(process.cwd(), 'src/app/api/bridge/mt5/route.ts'), 'utf8');
      assert.strictEqual(bridgeRoute.includes('calculateAutomaticStopLoss'), false);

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
    clearLocalBucketsForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal Phase 9B.1 test error:', err);
  process.exit(1);
});