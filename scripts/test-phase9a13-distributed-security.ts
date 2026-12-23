/**
 * FEF CORTEX — PHASE 9A.13 DISTRIBUTED SECURITY & STAGING READINESS SUITE
 *
 * Tests (UNIT / MOCK ONLY for Upstash KV; never claims live cloud verification):
 *  1. requireDistributed: true fails closed when KV unconfigured (zero local fallback).
 *  2. requireDistributed: true fails closed on KV HTTP 503 / network error / timeout.
 *  3. Atomic Upstash /pipeline executes INCR + EXPIRE NX + TTL in one roundtrip
 *     and returns Retry-After when limit exceeded.
 *  4. Concurrent requests across simulated multi-instance calls enforce exact global cap.
 *  5. UPSTASH_REDIS_REST_URL / TOKEN aliases are supported cleanly.
 *  6. Ingress route verifies HMAC signature BEFORE per-device rate limiting
 *     (prevents unauthenticated deviceId quota-exhaustion spoofing),
 *     enforces requireDistributed in production, and sets Retry-After headers.
 *  7. GLOBAL_READ_ONLY_LOCK remains active.
 */

import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { checkApiRateLimit, clearLocalBucketsForTest } from '../src/lib/security/rate-limiter';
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
  console.log('FEF CORTEX: PHASE 9A.13 DISTRIBUTED SECURITY SUITE');
  console.log('================================================================\n');

  const origFetch = globalThis.fetch;
  const prevEnv = {
    KV_REST_API_URL: process.env.KV_REST_API_URL,
    KV_REST_API_TOKEN: process.env.KV_REST_API_TOKEN,
    UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
    UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
  };

  const resetEnv = () => {
    delete process.env.KV_REST_API_URL;
    delete process.env.KV_REST_API_TOKEN;
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
  };

  try {
    await test('1. requireDistributed fails closed when KV unconfigured (zero silent local fallback)', async () => {
      resetEnv();
      clearLocalBucketsForTest();
      const res = await checkApiRateLimit('telemetry-ingress', 'dev-a', 60, 60, { requireDistributed: true });
      assert.strictEqual(res.allowed, false);
      assert.strictEqual(res.distributed, false);
      assert.strictEqual(res.unavailable, true);
      assert.strictEqual(res.enforcement, 'FAIL_CLOSED_UNAVAILABLE');
      assert(typeof res.retryAfterSec === 'number' && res.retryAfterSec > 0);
    });

    await test('2. requireDistributed fails closed on KV HTTP 503 and timeout/network failure', async () => {
      resetEnv();
      process.env.KV_REST_API_URL = 'https://mock-kv.invalid';
      process.env.KV_REST_API_TOKEN = 'mock-token';

      globalThis.fetch = async () => new Response('down', { status: 503 });
      const res503 = await checkApiRateLimit('telemetry-ingress', 'dev-a', 60, 60, { requireDistributed: true });
      assert.strictEqual(res503.allowed, false);
      assert.strictEqual(res503.unavailable, true);
      assert.strictEqual(res503.enforcement, 'FAIL_CLOSED_UNAVAILABLE');

      globalThis.fetch = async () => {
        const e: any = new Error('aborted');
        e.name = 'AbortError';
        throw e;
      };
      const resTimeout = await checkApiRateLimit('telemetry-ingress', 'dev-a', 60, 60, { requireDistributed: true, timeoutMs: 250 });
      assert.strictEqual(resTimeout.allowed, false);
      assert.strictEqual(resTimeout.unavailable, true);
      assert.strictEqual(resTimeout.enforcement, 'FAIL_CLOSED_UNAVAILABLE');
    });

    await test('3-4-5. Atomic Upstash /pipeline enforces exact global cap across concurrent multi-instance calls', async () => {
      resetEnv();
      process.env.UPSTASH_REDIS_REST_URL = 'https://mock-upstash.invalid';
      process.env.UPSTASH_REDIS_REST_TOKEN = 'mock-upstash-token';

      let sharedCounter = 0;
      let capturedUrl = '';
      let capturedCommands: any[] = [];

      globalThis.fetch = async (input: any, init?: any) => {
        capturedUrl = String(input);
        capturedCommands = JSON.parse(String(init?.body || '[]'));
        sharedCounter += 1;
        return new Response(
          JSON.stringify([
            { result: sharedCounter },
            { result: sharedCounter === 1 ? 1 : 0 },
            { result: 42 },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      };

      const limit = 5;
      const calls = Array.from({ length: 8 }, () =>
        checkApiRateLimit('telemetry-ingress', 'dev-alpha', limit, 60, { requireDistributed: true })
      );
      const results = await Promise.all(calls);
      const allowedCount = results.filter((r) => r.allowed).length;
      const denied = results.filter((r) => !r.allowed);

      assert.strictEqual(capturedUrl, 'https://mock-upstash.invalid/pipeline');
      assert.deepStrictEqual(capturedCommands[0][0], 'INCR');
      assert.deepStrictEqual(capturedCommands[1][0], 'EXPIRE');
      assert.deepStrictEqual(capturedCommands[1][3], 'NX');
      assert.strictEqual(allowedCount, limit, `Expected exact global cap ${limit}, got ${allowedCount}`);
      assert.strictEqual(denied.length, 3);
      assert(results.every((r) => r.distributed === true && r.enforcement === 'DISTRIBUTED_KV'));
      assert(denied.every((r) => r.retryAfterSec === 42));
    });

    await test('6. Ingress verifies HMAC BEFORE rate limiting, requires distributed in prod & sets Retry-After', () => {
      const src = fs.readFileSync(path.resolve(process.cwd(), 'src/app/api/telemetry/ingress/route.ts'), 'utf8');
      const sigIdx = src.indexOf('verifyTelemetrySignature(');
      const rlIdx = src.search(/checkApiRateLimit\(\s*'telemetry-ingress'/);
      assert(sigIdx > 0 && rlIdx > sigIdx, 'HMAC signature MUST be verified BEFORE per-device rate limiting');
      assert(src.includes('requireDistributed'));
      assert(src.includes("code: 'RATE_LIMITER_UNAVAILABLE'"));
      assert(src.includes("'Retry-After'"));
    });

    await test('7. GLOBAL_READ_ONLY_LOCK remains active', () => {
      assert.strictEqual(CANONICAL_EXECUTION_MODE, 'READ_ONLY');
      assert.strictEqual(MT5_ORDER_TRANSPORT_ENABLED, false);
      assert.strictEqual(isMt5OrderTransportAllowed(), false);
    });
  } finally {
    globalThis.fetch = origFetch;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v !== undefined) process.env[k] = v;
      else delete process.env[k];
    }
    clearLocalBucketsForTest();
  }

  console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal Phase 9A.13 test error:', err);
  process.exit(1);
});
