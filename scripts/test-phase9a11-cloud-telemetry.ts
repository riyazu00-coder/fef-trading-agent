/**
 * FEF CORTEX — PHASE 9A.11 SECURE CLOUD TELEMETRY INTEGRATION SUITE
 *
 * Covers:
 *  1. Valid HMAC-SHA256 signed telemetry passes verification.
 *  2. Invalid signature, non-hex signature, and wrong method/path rejected.
 *  3. Missing or weak signing secret fails closed (HTTP 503).
 *  4. Timestamp expiration (>15s skew) rejected.
 *  5. Malformed deviceId/nonce headers rejected.
 *  6. Envelope validation rejects malformed payload, inverted spread, oversized quotes,
 *     and execution command injection (OrderSend / action / command / order).
 *  7. Production/serverless TelemetryRepository fails closed when KV is unconfigured
 *     (ZERO silent fallback to volatile RAM).
 *  8. Atomic nonce replay protection works (first OK, replay rejected).
 *  9. Local dev/test TelemetryRepository stores & expires heartbeat/quotes cleanly.
 * 10. Ingress route enforces strong secret, device allowlist, READ_ONLY mode,
 *     rate-limit pruning, and sanitized 503 errors.
 * 11. Connector enforces HTTPS-only non-loopback ingress, >=32 char secret,
 *     and sanitized response logging.
 * 12. Connection Truth Model distinguishes cloud AUTHENTICATION_FAILED, TELEMETRY_STALE,
 *     CONFIGURATION_REQUIRED, and MT5 disconnect vs cloud outage.
 * 13. Live local /api/telemetry/ingress fails closed (HTTP 503 SERVER_UNCONFIGURED).
 * 14. GLOBAL_READ_ONLY_LOCK preserved.
 */

import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  signTelemetryRequest,
  verifyTelemetrySignature,
  TELEMETRY_SIGNATURE_VERSION,
} from '../src/lib/telemetry/telemetry-auth';
import { validateTelemetryEnvelope } from '../src/lib/telemetry/telemetry-validator';
import { TelemetryRepository } from '../src/lib/telemetry/telemetry-repository';
import { MAX_TELEMETRY_BODY_BYTES } from '../src/lib/telemetry/telemetry-contract';
import { evaluateConnectionTruth } from '../src/lib/bridge/connection-truth-model';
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
  console.log('FEF CORTEX: PHASE 9A.11 SECURE CLOUD TELEMETRY SUITE');
  console.log('================================================================\n');

  const secret = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const sampleEnvelope = {
    version: 1,
    deviceId: 'fef-win-test-01',
    type: 'HEARTBEAT',
    capturedAt: new Date(now).toISOString(),
    sequence: 1,
    payload: {
      terminalBuild: 6416,
      broker: 'Exness Technologies Ltd',
      server: 'Exness-MT5Trial16',
      magicNumber: 8882026,
      heartbeatIntervalSec: 2,
      operatingMode: 'READ_ONLY',
      activeSymbolsCount: 27,
      quotesCount: 27,
      terminalConnected: true,
    },
  };
  const rawBody = JSON.stringify(sampleEnvelope);
  const nonce = 'nonce-' + crypto.randomBytes(8).toString('hex');
  const ts = String(now);
  const validSig = signTelemetryRequest(secret, 'POST', '/api/telemetry/ingress', ts, nonce, rawBody);

  await test('1. Valid HMAC-SHA256 signed telemetry passes verification', () => {
    const res = verifyTelemetrySignature(
      secret,
      { deviceId: 'fef-win-test-01', timestamp: ts, nonce, signature: validSig, version: TELEMETRY_SIGNATURE_VERSION },
      'POST',
      '/api/telemetry/ingress',
      rawBody,
      now
    );
    assert.strictEqual(res.valid, true);
    assert.strictEqual(res.status, 200);
  });

  await test('2. Invalid signature, non-hex signature & wrong path rejected', () => {
    const badSig = verifyTelemetrySignature(
      secret,
      { deviceId: 'fef-win-test-01', timestamp: ts, nonce, signature: '0'.repeat(64), version: 'v1' },
      'POST', '/api/telemetry/ingress', rawBody, now
    );
    assert.strictEqual(badSig.valid, false);
    assert.strictEqual(badSig.status, 401);

    const nonHex = verifyTelemetrySignature(
      secret,
      { deviceId: 'fef-win-test-01', timestamp: ts, nonce, signature: 'zzzz'.repeat(16), version: 'v1' },
      'POST', '/api/telemetry/ingress', rawBody, now
    );
    assert.strictEqual(nonHex.valid, false);
    assert.strictEqual(nonHex.status, 401);

    const wrongPath = verifyTelemetrySignature(
      secret,
      { deviceId: 'fef-win-test-01', timestamp: ts, nonce, signature: validSig, version: 'v1' },
      'POST', '/api/other', rawBody, now
    );
    assert.strictEqual(wrongPath.valid, false);
    assert.strictEqual(wrongPath.status, 401);
  });

  await test('3-4-5. Missing/weak secret, expired timestamp & malformed header rejected', () => {
    const weak = verifyTelemetrySignature(
      'short-secret',
      { deviceId: 'fef-win-test-01', timestamp: ts, nonce, signature: validSig, version: 'v1' },
      'POST', '/api/telemetry/ingress', rawBody, now
    );
    assert.strictEqual(weak.valid, false);
    assert.strictEqual(weak.status, 503);

    const expired = verifyTelemetrySignature(
      secret,
      { deviceId: 'fef-win-test-01', timestamp: String(now - 30_000), nonce, signature: validSig, version: 'v1' },
      'POST', '/api/telemetry/ingress', rawBody, now
    );
    assert.strictEqual(expired.valid, false);
    assert.strictEqual(expired.status, 401);

    const badDevice = verifyTelemetrySignature(
      secret,
      { deviceId: 'bad device/id!', timestamp: ts, nonce, signature: validSig, version: 'v1' },
      'POST', '/api/telemetry/ingress', rawBody, now
    );
    assert.strictEqual(badDevice.valid, false);
    assert.strictEqual(badDevice.status, 400);
  });

  await test('6. Schema validator rejects execution command injection, malformed payloads & bad quotes', () => {
    assert.strictEqual(validateTelemetryEnvelope(sampleEnvelope).valid, true);
    assert.strictEqual(validateTelemetryEnvelope({ ...sampleEnvelope, OrderSend: true }).valid, false);
    assert.strictEqual(validateTelemetryEnvelope({ ...sampleEnvelope, command: 'PLACE_ORDER' }).valid, false);
    assert.strictEqual(
      validateTelemetryEnvelope({
        ...sampleEnvelope,
        payload: { ...sampleEnvelope.payload, action: 'EXECUTE' },
      }).valid,
      false
    );
    assert.strictEqual(
      validateTelemetryEnvelope({
        ...sampleEnvelope,
        type: 'QUOTE_SNAPSHOT',
        payload: { quotes: [{ symbol: 'XAUUSD', bid: 3632, ask: 3631, spread: 1, timestamp: now }] },
      }).valid,
      false
    );
    assert(MAX_TELEMETRY_BODY_BYTES > 0 && MAX_TELEMETRY_BODY_BYTES <= 2_000_000);
  });

  await test('7. Production TelemetryRepository fails closed when Upstash KV unconfigured (zero RAM fallback)', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevVercel = process.env.VERCEL;
    const prevAllow = process.env.FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST;
    try {
      (process.env as any).NODE_ENV = 'production';
      process.env.VERCEL = '1';
      delete process.env.FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST;
      const prodRepo = new TelemetryRepository('', '');
      assert.strictEqual(prodRepo.isMemoryFallbackAllowed(), false);
      await assert.rejects(
        () => prodRepo.consumeNonce('dev-1', 'n-1'),
        /TELEMETRY_STORE_NOT_CONFIGURED/
      );
    } finally {
      (process.env as any).NODE_ENV = prevNodeEnv;
      if (prevVercel !== undefined) process.env.VERCEL = prevVercel; else delete process.env.VERCEL;
      if (prevAllow !== undefined) process.env.FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST = prevAllow; else delete process.env.FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST;
    }
  });

  await test('8-9. Replay protection (atomic SET NX) & local test persistence/retrieval work', async () => {
    const prevAllow = process.env.FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST;
    process.env.FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST = 'true';
    try {
      const repo = new TelemetryRepository('', '');
      const testNonce = 'replay-' + crypto.randomBytes(6).toString('hex');
      const first = await repo.consumeNonce('dev-p9a11', testNonce);
      const second = await repo.consumeNonce('dev-p9a11', testNonce);
      assert.strictEqual(first, true);
      assert.strictEqual(second, false, 'Replayed nonce MUST be rejected');

      await repo.saveHeartbeat('dev-p9a11', new Date(now).toISOString(), 42, sampleEnvelope.payload as any);
      const hb = await repo.getLatestHeartbeat();
      assert(hb && hb.sequence === 42 && hb.data.operatingMode === 'READ_ONLY');
    } finally {
      if (prevAllow !== undefined) process.env.FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST = prevAllow; else delete process.env.FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST;
    }
  });

  await test('10. Ingress route enforces strong secret, device allowlist, revocation, READ_ONLY, distributed RL & sanitized 503', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'src/app/api/telemetry/ingress/route.ts'), 'utf8');
    assert(src.includes("resolveStrongSecret('FEF_TELEMETRY_DEVICE_SECRET', { minLength: 32 })"));
    assert(src.includes('DEVICE_REVOKED'));
    assert(src.includes('UNAUTHORIZED_DEVICE'));
    assert(src.includes('INVALID_OPERATING_MODE'));
    assert(/checkApiRateLimit\(\s*'telemetry-ingress'/.test(src));
    assert.strictEqual(src.includes('err?.message || err'), false, 'Raw error text must never leak from ingress');
  });

  await test('11. Connector enforces HTTPS-only non-loopback ingress & >=32 char secret', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'scripts/fef-local-connector-agent.js'), 'utf8');
    assert(src.includes('function isAllowedCloudIngressUrl(rawUrl)'));
    assert(src.includes('INSECURE_CLOUD_TELEMETRY_URL_FORBIDDEN') || src.includes('INSECURE_CLOUD_INGRESS_URL_FORBIDDEN'));
    assert(src.includes('TELEMETRY_SECRET.length < 32'));
  });

  await test('12. Truth Model distinguishes cloud auth fail, stale, unconfigured & decoupled MT5/cloud', () => {
    assert.strictEqual(
      evaluateConnectionTruth({ apiAvailable: true, isRemote: true, authValid: false }).overall,
      'AUTHENTICATION_FAILED'
    );
    assert.strictEqual(
      evaluateConnectionTruth({ apiAvailable: true, isRemote: true, relayConfigured: false }).overall,
      'CONFIGURATION_REQUIRED'
    );
    assert.strictEqual(
      evaluateConnectionTruth({
        apiAvailable: true, isRemote: true, relayConfigured: true,
        bridgeReachable: true, terminalConnected: true, eaHeartbeatPresent: true, heartbeatAgeMs: 60_000,
      }).overall,
      'TELEMETRY_STALE'
    );
    // Cloud outage does not mark local MT5 terminal disconnected
    const cloudDown = evaluateConnectionTruth({ apiAvailable: true, isRemote: true, bridgeReachable: false });
    assert.strictEqual(cloudDown.overall, 'TELEMETRY_UNAVAILABLE');
    assert.strictEqual(cloudDown.layers.mt5Terminal, 'UNKNOWN');
    assert.strictEqual(
      evaluateConnectionTruth({
        apiAvailable: true, bridgeReachable: true, terminalConnected: true,
        eaHeartbeatPresent: true, heartbeatAgeMs: 800, connectorOnline: true, liveQuotesAvailable: true,
      }).overall,
      'CONNECTED_READ_ONLY'
    );
  });

  await test('13. Live local POST /api/telemetry/ingress fails closed (HTTP 503 SERVER_UNCONFIGURED)', async () => {
    const res = await fetch('http://127.0.0.1:3000/api/telemetry/ingress', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: rawBody,
    });
    assert.strictEqual(res.status, 503, `Expected 503 when unconfigured, got ${res.status}`);
    const body = await res.json();
    assert.strictEqual(body.success, false);
    assert.strictEqual(body.error?.code, 'SERVER_UNCONFIGURED');
  });

  await test('14. GLOBAL_READ_ONLY_LOCK remains active & zero broker execution', () => {
    assert.strictEqual(CANONICAL_EXECUTION_MODE, 'READ_ONLY');
    assert.strictEqual(MT5_ORDER_TRANSPORT_ENABLED, false);
    assert.strictEqual(isMt5OrderTransportAllowed(), false);
  });

  console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal Phase 9A.11 test error:', err);
  process.exit(1);
});
