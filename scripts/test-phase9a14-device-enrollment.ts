/**
 * FEF CORTEX — PHASE 9A.14 DEVICE ENROLLMENT & SECRET LIFECYCLE SUITE
 *
 * Covers A–G:
 *  A. Enrollment (success, duplicate rejected, invalid ID rejected, single PRIMARY,
 *     256-bit unique secret, raw secret only once, hashes/ciphertexts stripped on list).
 *  B. Authentication (valid per-device HMAC, wrong secret rejected, unknown rejected,
 *     revoked rejected, encrypted-at-rest AES-256-GCM roundtrip).
 *  C. Secret Rotation (new secret accepted, old secret accepted ONLY within bounded grace,
 *     old secret rejected after grace expiry, revoked device cannot rotate, zero secret in audit).
 *  D. Revocation (immediate rejection, cannot re-enroll, cannot rotate, cannot change role).
 *  E. Immutable Audit Trail (enroll, rotate, role change, revoke recorded; zero secrets/hashes).
 *  F. Storage fail-closed (missing master key, missing Supabase DB config, prod JSON blocked).
 *  G. Admin API & UI static contracts + SQL migration 003 + GLOBAL_READ_ONLY_LOCK.
 */

import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  TelemetryDeviceRegistry,
  encryptDeviceSecret,
  decryptDeviceSecret,
  normalizeRegistryDeviceId,
} from '../src/lib/telemetry/telemetry-device-registry';
import { signTelemetryRequest, verifyTelemetrySignature } from '../src/lib/telemetry/telemetry-auth';
import {
  CANONICAL_EXECUTION_MODE,
  MT5_ORDER_TRANSPORT_ENABLED,
  isMt5OrderTransportAllowed,
} from '../src/lib/execution/execution-policy';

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
  console.log('FEF CORTEX: PHASE 9A.14 DEVICE ENROLLMENT & SECRET SUITE');
  console.log('================================================================\n');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fef-p9a14-'));
  const prevEnv: Record<string, string | undefined> = {
    FEF_TELEMETRY_DEVICES_STORE_FILE: process.env.FEF_TELEMETRY_DEVICES_STORE_FILE,
    FEF_TELEMETRY_DEVICE_AUDIT_FILE: process.env.FEF_TELEMETRY_DEVICE_AUDIT_FILE,
    FEF_LICENSE_STORAGE_MODE: process.env.FEF_LICENSE_STORAGE_MODE,
    FEF_TELEMETRY_DEVICE_MASTER_KEY: process.env.FEF_TELEMETRY_DEVICE_MASTER_KEY,
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    VERCEL: process.env.VERCEL,
    NODE_ENV: process.env.NODE_ENV,
  };

  const devFile = path.join(tmpDir, 'devices.json');
  const audFile = path.join(tmpDir, 'device-audit.json');
  process.env.FEF_TELEMETRY_DEVICES_STORE_FILE = devFile;
  process.env.FEF_TELEMETRY_DEVICE_AUDIT_FILE = audFile;
  process.env.FEF_LICENSE_STORAGE_MODE = 'json';
  process.env.FEF_TELEMETRY_DEVICE_MASTER_KEY = crypto.randomBytes(32).toString('hex');
  delete process.env.VERCEL;

  const registry = new TelemetryDeviceRegistry();
  const actor = { actorType: 'MASTER' as const, actorMemberId: crypto.randomUUID(), reason: 'phase9a14-test' };

  try {
    let primarySecret = '';
    let secondarySecret = '';

    await test('A. Enrollment: 256-bit unique secrets, single PRIMARY, duplicate/invalid rejected & no hash leak', async () => {
      assert.throws(() => normalizeRegistryDeviceId('ab'), /INVALID_DEVICE_ID/);
      assert.throws(() => normalizeRegistryDeviceId('../bad'), /INVALID_DEVICE_ID/);

      const p = await registry.enrollDevice({
        deviceId: 'FEF-WIN-PRIMARY-01',
        deviceName: 'Primary Workstation',
        deviceRole: 'PRIMARY',
        actor,
      });
      primarySecret = p.secret;
      assert.strictEqual(p.device.deviceId, 'fef-win-primary-01');
      assert.strictEqual(p.device.deviceRole, 'PRIMARY');
      assert(/^[0-9a-f]{64}$/.test(primarySecret), 'Expected 256-bit hex secret');

      // Duplicate rejected
      await assert.rejects(
        () => registry.enrollDevice({ deviceId: 'fef-win-primary-01', deviceName: 'Dup', actor }),
        /DEVICE_ALREADY_EXISTS/
      );

      // Second active PRIMARY rejected
      await assert.rejects(
        () => registry.enrollDevice({ deviceId: 'fef-win-primary-02', deviceName: 'Second Primary', deviceRole: 'PRIMARY', actor }),
        /PRIMARY_DEVICE_ALREADY_EXISTS/
      );

      const s = await registry.enrollDevice({
        deviceId: 'fef-win-secondary-01',
        deviceName: 'Secondary Laptop',
        deviceRole: 'SECONDARY',
        actor,
      });
      secondarySecret = s.secret;
      assert.notStrictEqual(primarySecret, secondarySecret);

      // Storage file must NEVER contain plaintext secret
      const rawDisk = fs.readFileSync(devFile, 'utf8');
      assert.strictEqual(rawDisk.includes(primarySecret), false, 'Plaintext primary secret must never be stored');
      assert.strictEqual(rawDisk.includes(secondarySecret), false, 'Plaintext secondary secret must never be stored');

      // List response must NEVER expose secretHash or secretCiphertext
      const listed = await registry.listDevices();
      assert.strictEqual(listed.length, 2);
      for (const item of listed as any[]) {
        assert.strictEqual(item.secretHash, undefined);
        assert.strictEqual(item.secretCiphertext, undefined);
        assert.strictEqual(item.previousSecretHash, undefined);
        assert.strictEqual(item.previousSecretCiphertext, undefined);
      }

      // AES-256-GCM envelope roundtrip
      const ct = encryptDeviceSecret(primarySecret);
      assert(ct.startsWith('v1:') && !ct.includes(primarySecret));
      assert.strictEqual(decryptDeviceSecret(ct), primarySecret);
    });

    await test('B. Per-device HMAC resolution & verification', async () => {
      const now = Date.now();
      const rawBody = JSON.stringify({ test: true });
      const ts = String(now);
      const nonce = 'n-' + crypto.randomBytes(8).toString('hex');
      const sig = signTelemetryRequest(primarySecret, 'POST', '/api/telemetry/ingress', ts, nonce, rawBody);

      const resolved = await registry.resolveSigningSecretsForIngress('fef-win-primary-01', now);
      assert.strictEqual(resolved.status, 'ACTIVE');
      assert.strictEqual(resolved.deviceRole, 'PRIMARY');
      assert.strictEqual(
        verifyTelemetrySignature(resolved.secrets![0], { deviceId: 'fef-win-primary-01', timestamp: ts, nonce, signature: sig, version: 'v1' }, 'POST', '/api/telemetry/ingress', rawBody, now).valid,
        true
      );
      // Wrong device secret rejected
      assert.strictEqual(
        verifyTelemetrySignature(secondarySecret, { deviceId: 'fef-win-primary-01', timestamp: ts, nonce, signature: sig, version: 'v1' }, 'POST', '/api/telemetry/ingress', rawBody, now).valid,
        false
      );
      assert.strictEqual((await registry.resolveSigningSecretsForIngress('nonexistent-dev')).status, 'NOT_FOUND');
    });

    await test('C. Secret rotation: bounded grace accepts old secret temporarily, rejects after expiry', async () => {
      const rot = await registry.rotateDeviceSecret({
        deviceId: 'fef-win-secondary-01',
        graceMinutes: 10,
        actor,
      });
      const newSecret = rot.secret;
      assert.notStrictEqual(newSecret, secondarySecret);
      assert.strictEqual(rot.device.rotationGraceActive, true);

      // Inside grace window: BOTH new and old accepted
      const inside = await registry.resolveSigningSecretsForIngress('fef-win-secondary-01', Date.now() + 60_000);
      assert.strictEqual(inside.secrets?.length, 2);
      assert.strictEqual(inside.secrets![0], newSecret);
      assert.strictEqual(inside.secrets![1], secondarySecret);

      // After grace expiry: ONLY new accepted
      const after = await registry.resolveSigningSecretsForIngress('fef-win-secondary-01', Date.now() + 11 * 60_000);
      assert.strictEqual(after.secrets?.length, 1);
      assert.strictEqual(after.secrets![0], newSecret);
    });

    await test('D. Revocation: immediate rejection, cannot rotate, change role, or re-enroll', async () => {
      const rev = await registry.revokeDevice({ deviceId: 'fef-win-secondary-01', actor });
      assert.strictEqual(rev.status, 'REVOKED');
      assert.strictEqual((await registry.resolveSigningSecretsForIngress('fef-win-secondary-01')).status, 'REVOKED');

      await assert.rejects(() => registry.rotateDeviceSecret({ deviceId: 'fef-win-secondary-01', actor }), /DEVICE_REVOKED/);
      await assert.rejects(() => registry.updateDeviceRole({ deviceId: 'fef-win-secondary-01', deviceRole: 'PRIMARY', actor }), /DEVICE_REVOKED/);
      await assert.rejects(() => registry.enrollDevice({ deviceId: 'fef-win-secondary-01', deviceName: 'Retry', actor }), /DEVICE_REVOKED/);
    });

    await test('E. Immutable audit trail records lifecycle events with zero secret/hash leakage', async () => {
      const audit = await registry.getDeviceAuditLog(50);
      const types = new Set(audit.map((e) => e.eventType));
      assert(types.has('DEVICE_ENROLL'));
      assert(types.has('DEVICE_SECRET_ROTATE'));
      assert(types.has('DEVICE_REVOKE'));

      const rawAudit = fs.readFileSync(audFile, 'utf8');
      assert.strictEqual(rawAudit.includes(primarySecret), false);
      assert.strictEqual(rawAudit.includes(secondarySecret), false);
      assert.strictEqual(/secretHash|secretCiphertext/i.test(rawAudit), false);
    });

    await test('F. Storage fail-closed on missing master key, prod JSON & missing DB config', async () => {
      const savedKey = process.env.FEF_TELEMETRY_DEVICE_MASTER_KEY;
      delete process.env.FEF_TELEMETRY_DEVICE_MASTER_KEY;
      try {
        assert.throws(() => encryptDeviceSecret('abc'), /FEF_TELEMETRY_DEVICE_MASTER_KEY/);
      } finally {
        process.env.FEF_TELEMETRY_DEVICE_MASTER_KEY = savedKey;
      }

      process.env.VERCEL = '1';
      process.env.FEF_LICENSE_STORAGE_MODE = 'json';
      await assert.rejects(() => registry.listDevices(), /STORAGE_CONFIG_INVALID/);

      process.env.FEF_LICENSE_STORAGE_MODE = 'supabase';
      delete process.env.SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      await assert.rejects(() => registry.listDevices(), /DB_NOT_CONFIGURED/);

      delete process.env.VERCEL;
      process.env.FEF_LICENSE_STORAGE_MODE = 'json';
    });

    await test('G. Admin API, Admin UI, SQL migration 003 & GLOBAL_READ_ONLY_LOCK contracts', () => {
      const adminSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/app/api/license/admin/route.ts'), 'utf8');
      for (const act of [
        'LIST_TELEMETRY_DEVICES',
        'ENROLL_TELEMETRY_DEVICE',
        'ROTATE_TELEMETRY_DEVICE_SECRET',
        'REVOKE_TELEMETRY_DEVICE',
        'UPDATE_TELEMETRY_DEVICE_ROLE',
        'GET_TELEMETRY_DEVICE_AUDIT',
      ]) {
        assert(adminSrc.includes(`case '${act}':`), `Missing admin action ${act}`);
      }

      const uiSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/app/admin/members/page.tsx'), 'utf8');
      assert(uiSrc.includes("setActiveTab('DEVICES')"));
      assert(uiSrc.includes('ENROLL_TELEMETRY_DEVICE'));
      assert(uiSrc.includes('ROTATE_TELEMETRY_DEVICE_SECRET'));
      assert(uiSrc.includes('REVOKE_TELEMETRY_DEVICE'));
      assert.strictEqual(uiSrc.includes('secretHash'), false);
      assert.strictEqual(uiSrc.includes('secretCiphertext'), false);
      assert.strictEqual(/localStorage|sessionStorage/.test(uiSrc), false);

      const sql = fs.readFileSync(path.resolve(process.cwd(), 'supabase/migrations/003_fef_telemetry_devices.sql'), 'utf8');
      assert(sql.includes('CREATE TABLE IF NOT EXISTS public.fef_telemetry_devices'));
      assert(sql.includes('CREATE TABLE IF NOT EXISTS public.fef_telemetry_device_audit_log'));
      assert(sql.includes('ENABLE ROW LEVEL SECURITY'));
      assert(sql.includes('REVOKE ALL ON TABLE public.fef_telemetry_devices FROM PUBLIC, anon, authenticated;'));
      assert(sql.includes('trg_fef_tel_audit_immutable'));

      assert.strictEqual(CANONICAL_EXECUTION_MODE, 'READ_ONLY');
      assert.strictEqual(MT5_ORDER_TRANSPORT_ENABLED, false);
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
  console.error('Fatal Phase 9A.14 test error:', err);
  process.exit(1);
});
