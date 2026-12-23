/**
 * FEF CORTEX — PHASE 9A.4 FAIL-CLOSED LICENSE VALIDATION TEST SUITE
 *
 * Exercises the REAL ClientLicenseController.evaluateClientLicense() implementation
 * using an isolated temp directory (USERPROFILE/HOME redirected? No — uses save/load
 * directly? Wait: local-token-manager caches FALLBACK_STORAGE_FILE at module load,
 * so we temporarily swap ONLY licenseService.validate AND loadLocalActivationToken?
 * Even better: spawn a clean child or redirect HOME/USERPROFILE before importing!).
 *
 * Covers all 10 required scenarios:
 *  1. DB_NOT_CONFIGURED -> valid: false, status: ERROR (real getLicenseRepository() throw!)
 *  2. STORAGE_CONFIG_INVALID -> valid: false, status: ERROR (real Vercel+json throw!)
 *  3. Configuration error NEVER sets isOfflineGrace: true
 *  4. Fresh valid cached token CANNOT bypass config error
 *  5. Transient network error -> preserves 72h offline grace (valid: true, isOfflineGrace: true)
 *  6. Expired offline grace (>72h) on transient network error -> fail-closed
 *  7. Valid durable storage response -> returns valid: true, status: ACTIVE, code: LICENSE_VALID
 *  8. Unknown storage error -> fail-closed (valid: false, status: ERROR, no offline grace)
 *  9. Sanitized error messages (zero secrets/raw error text leaked)
 * 10. Tampered token signature rejected unchanged by loadLocalActivationToken() / verifyTokenPayload()
 */

import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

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
  console.log('FEF CORTEX: PHASE 9A.4 FAIL-CLOSED LICENSE VALIDATION SUITE');
  console.log('================================================================\n');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fef-p9a4-'));
  const prevEnv: Record<string, string | undefined> = {
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
    FEF_TOKEN_SECRET: process.env.FEF_TOKEN_SECRET,
    FEF_DEVICE_SALT: process.env.FEF_DEVICE_SALT,
    FEF_MEMBER_SALT: process.env.FEF_MEMBER_SALT,
    FEF_LICENSES_STORE_FILE: process.env.FEF_LICENSES_STORE_FILE,
    FEF_MEMBERS_STORE_FILE: process.env.FEF_MEMBERS_STORE_FILE,
    FEF_AUDIT_STORE_FILE: process.env.FEF_AUDIT_STORE_FILE,
    FEF_STORE_LOCK_FILE: process.env.FEF_STORE_LOCK_FILE,
    FEF_LICENSE_STORAGE_MODE: process.env.FEF_LICENSE_STORAGE_MODE,
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    VERCEL: process.env.VERCEL,
    FEF_ALLOW_LOCAL_JSON_STORE_FOR_TEST: process.env.FEF_ALLOW_LOCAL_JSON_STORE_FOR_TEST,
  };

  // Redirect home directory BEFORE importing local-token-manager so real disk token file stays isolated
  process.env.USERPROFILE = tmpDir;
  process.env.HOME = tmpDir;
  process.env.FEF_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
  process.env.FEF_DEVICE_SALT = crypto.randomBytes(32).toString('hex');
  process.env.FEF_MEMBER_SALT = crypto.randomBytes(32).toString('hex');
  process.env.FEF_LICENSES_STORE_FILE = path.join(tmpDir, 'licenses.json');
  process.env.FEF_MEMBERS_STORE_FILE = path.join(tmpDir, 'members.json');
  process.env.FEF_AUDIT_STORE_FILE = path.join(tmpDir, 'audit.json');
  process.env.FEF_STORE_LOCK_FILE = path.join(tmpDir, 'store.lock');
  process.env.FEF_LICENSE_STORAGE_MODE = 'json';
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.VERCEL;

  const {
    clientLicenseController,
    isStorageConfigError,
    isTransientNetworkError,
  } = await import('../src/lib/licensing/client-license-controller');
  const { licenseService } = await import('../src/lib/licensing/license-service');
  const { resetLicenseRepositoryCache } = await import('../src/lib/licensing/storage');
  const { getDeviceIdentity } = await import('../src/lib/licensing/device-identity');
  const {
    saveLocalActivationToken,
    loadLocalActivationToken,
    clearLocalActivationToken,
    signTokenPayload,
    verifyTokenPayload,
  } = await import('../src/lib/licensing/local-token-manager');
  const { LICENSE_CONFIG } = await import('../src/lib/licensing/license-types');
  const { CANONICAL_EXECUTION_MODE, isMt5OrderTransportAllowed } = await import('../src/lib/execution/execution-policy');

  const deviceFp = getDeviceIdentity().fingerprint;
  const origValidate = licenseService.validate.bind(licenseService);

  try {
    // Seed a real valid license in isolated JSON store and activate to obtain a genuinely signed token
    resetLicenseRepositoryCache();
    const created = await licenseService.createLicense({ customerName: 'P9A4 User', expiresInDays: 30 });
    const activated = await clientLicenseController.activateClient(created.licenseKey);
    assert.strictEqual(activated.success, true, 'Initial test license activation failed');
    const validCachedToken = loadLocalActivationToken();
    assert(validCachedToken && verifyTokenPayload(validCachedToken), 'Cached token signature must be valid');

    await test('1-3-4. Real DB_NOT_CONFIGURED fails closed immediately (no offline grace bypass)', async () => {
      process.env.FEF_LICENSE_STORAGE_MODE = 'supabase';
      delete process.env.SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      resetLicenseRepositoryCache();

      const res = await clientLicenseController.evaluateClientLicense();
      assert.strictEqual(res.valid, false);
      assert.strictEqual(res.status, 'ERROR');
      assert.strictEqual(res.code, 'LICENSE_VALIDATION_UNAVAILABLE');
      assert.strictEqual(Boolean(res.isOfflineGrace), false);
      assert.strictEqual(res.message.includes('SUPABASE_SERVICE_ROLE_KEY'), false);
    });

    await test('2-3-4. Real STORAGE_CONFIG_INVALID (Vercel + json) fails closed immediately', async () => {
      process.env.FEF_LICENSE_STORAGE_MODE = 'json';
      process.env.VERCEL = '1';
      delete process.env.FEF_ALLOW_LOCAL_JSON_STORE_FOR_TEST;
      resetLicenseRepositoryCache();

      const res = await clientLicenseController.evaluateClientLicense();
      assert.strictEqual(res.valid, false);
      assert.strictEqual(res.status, 'ERROR');
      assert.strictEqual(res.code, 'LICENSE_VALIDATION_UNAVAILABLE');
      assert.strictEqual(Boolean(res.isOfflineGrace), false);

      delete process.env.VERCEL;
      resetLicenseRepositoryCache();
    });

    await test('5. Transient network error preserves bounded 72h offline grace policy', async () => {
      saveLocalActivationToken(
        signTokenPayload({
          licenseId: validCachedToken!.licenseId,
          licenseKeyHash: validCachedToken!.licenseKeyHash,
          deviceFingerprint: deviceFp,
          issuedAt: Date.now() - 1000,
          lastValidatedAt: Date.now() - 1000,
          expiresAt: Date.now() + 30 * 86_400_000,
        })
      );

      (licenseService as any).validate = async () => {
        throw new Error('DB_RPC_VALIDATE_FAILED: fetch failed');
      };
      try {
        const res = await clientLicenseController.evaluateClientLicense();
        assert.strictEqual(res.valid, true);
        assert.strictEqual(res.status, 'ACTIVE');
        assert.strictEqual(res.code, 'LICENSE_VALID');
        assert.strictEqual(res.isOfflineGrace, true);
      } finally {
        (licenseService as any).validate = origValidate;
      }
    });

    await test('6. Expired offline grace (>72h) on transient network error fails closed', async () => {
      const expiredGraceTs = Date.now() - (LICENSE_CONFIG.OFFLINE_GRACE_PERIOD_MS + 60_000);
      saveLocalActivationToken(
        signTokenPayload({
          licenseId: validCachedToken!.licenseId,
          licenseKeyHash: validCachedToken!.licenseKeyHash,
          deviceFingerprint: deviceFp,
          issuedAt: expiredGraceTs,
          lastValidatedAt: expiredGraceTs,
          expiresAt: Date.now() + 30 * 86_400_000,
        })
      );

      (licenseService as any).validate = async () => {
        const e: any = new Error('connection reset');
        e.code = 'ECONNRESET';
        throw e;
      };
      try {
        const res = await clientLicenseController.evaluateClientLicense();
        assert.strictEqual(res.valid, false);
        assert.strictEqual(res.status, 'UNLICENSED');
        assert.strictEqual(res.code, 'LICENSE_VALIDATION_UNAVAILABLE');
        assert.strictEqual(Boolean(res.isOfflineGrace), false);
      } finally {
        (licenseService as any).validate = origValidate;
      }
    });

    await test('7. Valid durable storage response preserves normal ACTIVE validation behavior', async () => {
      saveLocalActivationToken(validCachedToken!);
      process.env.FEF_LICENSE_STORAGE_MODE = 'json';
      delete process.env.VERCEL;
      resetLicenseRepositoryCache();

      const res = await clientLicenseController.evaluateClientLicense();
      assert.strictEqual(res.valid, true);
      assert.strictEqual(res.status, 'ACTIVE');
      assert.strictEqual(res.code, 'LICENSE_VALID');
      assert.strictEqual(Boolean(res.isOfflineGrace), false);
      assert.strictEqual(res.licenseId, created.record.licenseId);
    });

    await test('8-9. Unknown storage error fails closed without offline grace or leaking secret text', async () => {
      saveLocalActivationToken(validCachedToken!);
      const secretMarker = 'TOP_SECRET_CONN_STRING_XYZ';
      (licenseService as any).validate = async () => {
        throw new Error(`Unexpected postgres failure: ${secretMarker}`);
      };
      try {
        const res = await clientLicenseController.evaluateClientLicense();
        assert.strictEqual(res.valid, false);
        assert.strictEqual(res.status, 'ERROR');
        assert.strictEqual(res.code, 'LICENSE_VALIDATION_UNAVAILABLE');
        assert.strictEqual(Boolean(res.isOfflineGrace), false);
        assert.strictEqual(res.message.includes(secretMarker), false);
        assert.strictEqual(res.message.includes('Unexpected postgres'), false);
      } finally {
        (licenseService as any).validate = origValidate;
      }
    });

    await test('10. Error classifiers & tampered token signature validation remain strict', () => {
      assert.strictEqual(isStorageConfigError(new Error('DB_NOT_CONFIGURED: missing')), true);
      assert.strictEqual(isStorageConfigError(new Error('STORAGE_CONFIG_INVALID: vercel')), true);
      assert.strictEqual(isStorageConfigError(new Error('STORAGE_LOCK_TIMEOUT: busy')), true);
      assert.strictEqual(isTransientNetworkError(new Error('DB_NOT_CONFIGURED: fetch failed')), false);
      assert.strictEqual(isTransientNetworkError(new Error('DB_RPC_VALIDATE_FAILED: fetch failed')), true);
      assert.strictEqual(isTransientNetworkError({ name: 'AbortError', message: 'aborted' }), true);
      assert.strictEqual(isTransientNetworkError(new Error('permission denied for function')), false);

      // Tampered token signature must be rejected by verifyTokenPayload & loadLocalActivationToken
      const tampered = { ...validCachedToken!, signature: '0'.repeat(64) };
      assert.strictEqual(verifyTokenPayload(tampered), false);
      saveLocalActivationToken(tampered);
      assert.strictEqual(loadLocalActivationToken(), null);

      assert.strictEqual(CANONICAL_EXECUTION_MODE, 'READ_ONLY');
      assert.strictEqual(isMt5OrderTransportAllowed(), false);
    });
  } finally {
    clearLocalActivationToken();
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
  console.error('Fatal Phase 9A.4 test error:', err);
  process.exit(1);
});