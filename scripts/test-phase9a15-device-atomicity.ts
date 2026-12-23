/**
 * FEF CORTEX — PHASE 9A.15 DEVICE REGISTRY ATOMICITY, CONCURRENCY & SECURITY SUITE
 *
 * NOTE: These are isolated local / mocked-fetch concurrency tests.
 * Live PostgreSQL 16 RPC execution remains DEFERRED until DB auth is restored.
 *
 * Covers:
 *  1. Concurrent duplicate deviceId enrollment (exactly 1 wins).
 *  2. Concurrent PRIMARY enrollment across distinct deviceIds (at most 1 PRIMARY).
 *  3. Concurrent secret rotation (serialized + optimistic VERSION_CONFLICT).
 *  4. Rotation vs revocation race (revocation clears previous secret, cannot undo).
 *  5. Repeated revoke determinism & duplicate-revocation rejection.
 *  6. Primary role transitions & concurrent promotion conflicts.
 *  7. Write-boundary authorization & public `:latest` isolation (SECONDARY blocked).
 *  8. Partial-write rollback simulation (devicesFile restored if audit write fails).
 *  9. Audit metadata sanitization & zero secret/hash/ciphertext leakage.
 * 10. Supabase RPC contract & SQL migration 003 transactional safety verification.
 * 11. Bounded timeout & fail-closed behavior when Supabase hangs or is unconfigured.
 * 12. GLOBAL_READ_ONLY_LOCK & READ_ONLY execution policy preserved.
 */

import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  TelemetryDeviceRegistry,
  sanitizeDeviceMetadata,
} from '../src/lib/telemetry/telemetry-device-registry';
import { TelemetryRepository } from '../src/lib/telemetry/telemetry-repository';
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
  console.log('FEF CORTEX: PHASE 9A.15 DEVICE ATOMICITY & CONCURRENCY SUITE');
  console.log('================================================================\n');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fef-p9a15-'));
  const prevEnv: Record<string, string | undefined> = {
    FEF_TELEMETRY_DEVICES_STORE_FILE: process.env.FEF_TELEMETRY_DEVICES_STORE_FILE,
    FEF_TELEMETRY_DEVICE_AUDIT_FILE: process.env.FEF_TELEMETRY_DEVICE_AUDIT_FILE,
    FEF_LICENSE_STORAGE_MODE: process.env.FEF_LICENSE_STORAGE_MODE,
    FEF_TELEMETRY_DEVICE_MASTER_KEY: process.env.FEF_TELEMETRY_DEVICE_MASTER_KEY,
    FEF_TELEMETRY_REGISTRY_TIMEOUT_MS: process.env.FEF_TELEMETRY_REGISTRY_TIMEOUT_MS,
    FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST: process.env.FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST,
    FEF_TELEMETRY_PRIMARY_DEVICE_ID: process.env.FEF_TELEMETRY_PRIMARY_DEVICE_ID,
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
  process.env.FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST = 'true';
  delete process.env.FEF_TELEMETRY_PRIMARY_DEVICE_ID;
  delete process.env.VERCEL;

  const registry = new TelemetryDeviceRegistry();
  const actor = { actorType: 'MASTER' as const, actorMemberId: crypto.randomUUID(), reason: 'phase9a15-test' };

  try {
    await test('1. Concurrent duplicate deviceId enrollment: exactly 1 succeeds', async () => {
      const results = await Promise.allSettled(
        Array.from({ length: 6 }, () =>
          registry.enrollDevice({
            deviceId: 'dup-race-dev-01',
            deviceName: 'Duplicate Race Node',
            deviceRole: 'SECONDARY',
            actor,
          })
        )
      );
      const ok = results.filter((r) => r.status === 'fulfilled');
      const err = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      assert.strictEqual(ok.length, 1, `Expected exactly 1 win, got ${ok.length}`);
      assert.strictEqual(err.length, 5);
      for (const e of err) {
        assert.match(String(e.reason?.message || e.reason), /DEVICE_ALREADY_EXISTS/);
      }
      const audit = await registry.getDeviceAuditLog(50, 'dup-race-dev-01');
      assert.strictEqual(audit.filter((a) => a.eventType === 'DEVICE_ENROLL').length, 1);
    });

    await test('2. Concurrent PRIMARY enrollment: at most 1 active PRIMARY exists', async () => {
      const results = await Promise.allSettled(
        ['pri-race-a', 'pri-race-b', 'pri-race-c', 'pri-race-d'].map((id) =>
          registry.enrollDevice({
            deviceId: id,
            deviceName: `Primary Candidate ${id}`,
            deviceRole: 'PRIMARY',
            actor,
          })
        )
      );
      const ok = results.filter((r) => r.status === 'fulfilled');
      const err = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      assert.strictEqual(ok.length, 1, `Expected exactly 1 PRIMARY winner, got ${ok.length}`);
      assert.strictEqual(err.length, 3);
      for (const e of err) {
        assert.match(String(e.reason?.message || e.reason), /PRIMARY_DEVICE_ALREADY_EXISTS/);
      }
      const listed = await registry.listDevices();
      const activePrimaries = listed.filter((d) => d.deviceRole === 'PRIMARY' && d.status === 'ACTIVE');
      assert.strictEqual(activePrimaries.length, 1);
    });

    await test('3. Concurrent secret rotation: optimistic VERSION_CONFLICT & monotonic versioning', async () => {
      const base = await registry.enrollDevice({
        deviceId: 'rot-race-dev-01',
        deviceName: 'Rotation Target',
        deviceRole: 'SECONDARY',
        actor,
      });
      assert.strictEqual(base.device.version, 1);

      // Optimistic conflict: 4 concurrent rotations all expecting version 1
      const results = await Promise.allSettled(
        Array.from({ length: 4 }, () =>
          registry.rotateDeviceSecret({
            deviceId: 'rot-race-dev-01',
            graceMinutes: 10,
            expectedVersion: 1,
            actor,
          })
        )
      );
      const ok = results.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<{ device: any; secret: string }>[];
      const err = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      assert.strictEqual(ok.length, 1, 'Expected exactly 1 rotation to win expectedVersion=1');
      assert.strictEqual(ok[0].value.device.version, 2);
      assert.strictEqual(err.length, 3);
      for (const e of err) {
        assert.match(String(e.reason?.message || e.reason), /VERSION_CONFLICT/);
      }

      // Grace=0 clears previous secret immediately
      const zeroGrace = await registry.rotateDeviceSecret({
        deviceId: 'rot-race-dev-01',
        graceMinutes: 0,
        expectedVersion: 2,
        actor,
      });
      assert.strictEqual(zeroGrace.device.version, 3);
      assert.strictEqual(zeroGrace.device.rotationGraceActive, false);
      const resolved = await registry.resolveSigningSecretsForIngress('rot-race-dev-01');
      assert.strictEqual(resolved.secrets?.length, 1);
      assert.strictEqual(resolved.secrets![0], zeroGrace.secret);
    });

    await test('4. Rotation vs revocation race & repeated revoke determinism', async () => {
      await registry.enrollDevice({
        deviceId: 'rev-race-dev-01',
        deviceName: 'Revocation Race Node',
        deviceRole: 'SECONDARY',
        actor,
      });
      // Give it a grace secret first
      await registry.rotateDeviceSecret({
        deviceId: 'rev-race-dev-01',
        graceMinutes: 15,
        actor,
      });

      // Race 2 revokes + 2 rotations concurrently
      const [rev1, rev2, rot1, rot2] = await Promise.allSettled([
        registry.revokeDevice({ deviceId: 'rev-race-dev-01', actor }),
        registry.revokeDevice({ deviceId: 'rev-race-dev-01', actor }),
        registry.rotateDeviceSecret({ deviceId: 'rev-race-dev-01', actor }),
        registry.rotateDeviceSecret({ deviceId: 'rev-race-dev-01', actor }),
      ]);
      const revWins = [rev1, rev2].filter((r) => r.status === 'fulfilled');
      assert.strictEqual(revWins.length, 1, 'Exactly one revoke must succeed');
      const revFail = [rev1, rev2].find((r) => r.status === 'rejected') as PromiseRejectedResult;
      assert.match(String(revFail.reason?.message || revFail.reason), /DEVICE_ALREADY_REVOKED/);

      // Final authoritative state must ALWAYS be REVOKED with no active grace secret
      const authState = await registry.resolveAuthoritativeDeviceState('rev-race-dev-01');
      assert.strictEqual(authState.status, 'REVOKED');
      const secretsState = await registry.resolveSigningSecretsForIngress('rev-race-dev-01');
      assert.strictEqual(secretsState.status, 'REVOKED');
      assert.strictEqual(secretsState.secrets, undefined);

      // Post-revocation rotation & re-enroll always rejected
      await assert.rejects(() => registry.rotateDeviceSecret({ deviceId: 'rev-race-dev-01', actor }), /DEVICE_REVOKED/);
      await assert.rejects(
        () => registry.enrollDevice({ deviceId: 'rev-race-dev-01', deviceName: 'Sneaky', actor }),
        /DEVICE_REVOKED/
      );
      void rot1;
      void rot2;
    });

    await test('5. Primary role transitions & concurrent promotion conflict', async () => {
      const listed = await registry.listDevices();
      const curPri = listed.find((d) => d.deviceRole === 'PRIMARY' && d.status === 'ACTIVE')!;
      assert(curPri);

      // Cannot promote two secondaries to PRIMARY while another PRIMARY is active
      const sec1 = await registry.enrollDevice({
        deviceId: 'role-sec-01',
        deviceName: 'Secondary 1',
        deviceRole: 'SECONDARY',
        actor,
      });
      await assert.rejects(
        () => registry.updateDeviceRole({ deviceId: 'role-sec-01', deviceRole: 'PRIMARY', actor }),
        /PRIMARY_DEVICE_ALREADY_EXISTS/
      );

      // Demote current PRIMARY, then race two promotions
      await registry.updateDeviceRole({ deviceId: curPri.deviceId, deviceRole: 'SECONDARY', actor });
      const promoRes = await Promise.allSettled([
        registry.updateDeviceRole({ deviceId: 'role-sec-01', deviceRole: 'PRIMARY', expectedVersion: sec1.device.version, actor }),
        registry.updateDeviceRole({ deviceId: 'dup-race-dev-01', deviceRole: 'PRIMARY', actor }),
      ]);
      const promoWins = promoRes.filter((r) => r.status === 'fulfilled');
      assert.strictEqual(promoWins.length, 1, 'Only one device may become PRIMARY');

      const afterList = await registry.listDevices();
      assert.strictEqual(afterList.filter((d) => d.deviceRole === 'PRIMARY' && d.status === 'ACTIVE').length, 1);
    });

    await test('6. Explicit publishToPublicLatest isolates SECONDARY devices even without primary env var', async () => {
      const repo = new TelemetryRepository();
      const nowIso = new Date().toISOString();
      const priId = 'pub-pri-device';
      const secId = 'pub-sec-device';

      // Clear any prior test keys by writing fresh primary heartbeat
      await repo.saveHeartbeat(priId, nowIso, 1, {
        mt5Connected: true,
        bridgeReachable: true,
        eaHeartbeatFresh: true,
        liveQuotesAvailable: true,
        operatingMode: 'READ_ONLY',
      }, true);
      // Secondary attempts to write with publishToPublicLatest=false
      await repo.saveHeartbeat(secId, nowIso, 99, {
        mt5Connected: false,
        bridgeReachable: false,
        eaHeartbeatFresh: false,
        liveQuotesAvailable: false,
        operatingMode: 'READ_ONLY',
      }, false);

      const publicLatest = await repo.getLatestHeartbeat();
      assert(publicLatest);
      assert.strictEqual(publicLatest!.deviceId, priId, 'SECONDARY must NEVER overwrite public :latest');
      const secScoped = await repo.getHeartbeatForDevice(secId);
      assert(secScoped && secScoped.deviceId === secId);
    });

    await test('7. Partial-write rollback: failed audit write reverts devices.json atomically', async () => {
      const rbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fef-p9a15-rb-'));
      const rbDevFile = path.join(rbDir, 'devices.json');
      const rbAudFile = path.join(rbDir, 'device-audit.json');

      const savedDev = process.env.FEF_TELEMETRY_DEVICES_STORE_FILE;
      const savedAud = process.env.FEF_TELEMETRY_DEVICE_AUDIT_FILE;
      process.env.FEF_TELEMETRY_DEVICES_STORE_FILE = rbDevFile;
      process.env.FEF_TELEMETRY_DEVICE_AUDIT_FILE = rbAudFile;

      const origRename = fs.renameSync;
      let devWriteAttempted = false;
      let audWriteFailed = false;
      (fs as any).renameSync = (oldPath: fs.PathLike, newPath: fs.PathLike) => {
        if (String(newPath) === rbDevFile && !audWriteFailed) {
          devWriteAttempted = true;
          return origRename(oldPath, newPath);
        }
        if (String(newPath) === rbAudFile) {
          audWriteFailed = true;
          throw new Error('SIMULATED_AUDIT_DISK_FAILURE');
        }
        return origRename(oldPath, newPath);
      };

      try {
        await assert.rejects(
          () => registry.enrollDevice({ deviceId: 'rollback-dev-01', deviceName: 'Should Rollback', actor }),
          /STORAGE_WRITE_FAILED/
        );
        assert.strictEqual(devWriteAttempted, true, 'Expected devices.json write to happen first');
        assert.strictEqual(audWriteFailed, true, 'Expected audit write failure simulation to trigger');
        assert.strictEqual(fs.existsSync(rbDevFile), false, 'devices.json must be rolled back when audit write fails');
      } finally {
        (fs as any).renameSync = origRename;
        process.env.FEF_TELEMETRY_DEVICES_STORE_FILE = savedDev;
        process.env.FEF_TELEMETRY_DEVICE_AUDIT_FILE = savedAud;
        fs.rmSync(rbDir, { recursive: true, force: true });
      }
    });

    await test('8. Audit metadata sanitization & zero secret/hash/ciphertext leakage', async () => {
      const dirty = sanitizeDeviceMetadata({
        okLabel: 'safe-value',
        secret: 'TOP_SECRET',
        secretHash: 'deadbeef',
        secretCiphertext: 'v1:aa:bb:cc',
        apiKey: 'xyz',
        password: 'pw',
      });
      assert.strictEqual(dirty.okLabel, 'safe-value');
      assert.strictEqual(dirty.secret, undefined);
      assert.strictEqual(dirty.secretHash, undefined);
      assert.strictEqual(dirty.secretCiphertext, undefined);
      assert.strictEqual(dirty.apiKey, undefined);
      assert.strictEqual(dirty.password, undefined);

      const rawAudit = fs.readFileSync(audFile, 'utf8');
      assert.strictEqual(/secretHash|secretCiphertext|previousSecret/i.test(rawAudit), false);
    });

    await test('9. Bounded timeout & fail-closed behavior on hung Supabase backend', async () => {
      const savedMode = process.env.FEF_LICENSE_STORAGE_MODE;
      const savedUrl = process.env.SUPABASE_URL;
      const savedKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
      const savedTimeout = process.env.FEF_TELEMETRY_REGISTRY_TIMEOUT_MS;
      const origFetch = global.fetch;

      process.env.FEF_LICENSE_STORAGE_MODE = 'supabase';
      process.env.SUPABASE_URL = 'https://invalid-local-test.example.com';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'dummy-test-key-not-real';
      process.env.FEF_TELEMETRY_REGISTRY_TIMEOUT_MS = '300';

      global.fetch = ((_url: any, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          });
        })) as typeof fetch;

      try {
        const t0 = Date.now();
        await assert.rejects(() => registry.resolveAuthoritativeDeviceState('pri-race-a'), /DB_READ_ERROR/);
        const elapsed = Date.now() - t0;
        assert(elapsed < 1500, `Expected bounded abort <1500ms, got ${elapsed}ms`);
      } finally {
        global.fetch = origFetch;
        process.env.FEF_LICENSE_STORAGE_MODE = savedMode;
        if (savedUrl !== undefined) process.env.SUPABASE_URL = savedUrl;
        else delete process.env.SUPABASE_URL;
        if (savedKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = savedKey;
        else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (savedTimeout !== undefined) process.env.FEF_TELEMETRY_REGISTRY_TIMEOUT_MS = savedTimeout;
        else delete process.env.FEF_TELEMETRY_REGISTRY_TIMEOUT_MS;
      }
    });

    await test('10. SQL migration 003 transactional RPCs, ingress write-boundary check & READ_ONLY lock', () => {
      const sql = fs.readFileSync(path.resolve(process.cwd(), 'supabase/migrations/003_fef_telemetry_devices.sql'), 'utf8');
      for (const rpc of [
        'fef_enroll_telemetry_device',
        'fef_rotate_telemetry_device_secret',
        'fef_revoke_telemetry_device',
        'fef_update_telemetry_device_role',
      ]) {
        assert(sql.includes(`CREATE OR REPLACE FUNCTION public.${rpc}(`), `Missing RPC ${rpc}`);
        assert(sql.includes(`REVOKE ALL ON FUNCTION public.${rpc}(`), `Missing REVOKE on ${rpc}`);
        assert(sql.includes(`GRANT EXECUTE ON FUNCTION public.${rpc}(`), `Missing GRANT on ${rpc}`);
      }
      assert(sql.includes('ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1'));
      assert(sql.includes('FOR UPDATE'));
      assert(sql.includes('VERSION_CONFLICT'));
      assert(sql.includes('chk_tel_dev_revoked_no_prev'));

      const ingress = fs.readFileSync(path.resolve(process.cwd(), 'src/app/api/telemetry/ingress/route.ts'), 'utf8');
      assert(ingress.includes('resolveAuthoritativeDeviceState'));
      assert(ingress.includes('publishToPublicLatest = verifiedDeviceRole === \'PRIMARY\''));

      const regSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/telemetry/telemetry-device-registry.ts'), 'utf8');
      assert(regSrc.includes("client.rpc('fef_enroll_telemetry_device'"));
      assert(regSrc.includes("client.rpc('fef_rotate_telemetry_device_secret'"));
      assert(regSrc.includes("client.rpc('fef_revoke_telemetry_device'"));
      assert(regSrc.includes("client.rpc('fef_update_telemetry_device_role'"));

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
  console.error('Fatal Phase 9A.15 test error:', err);
  process.exit(1);
});
