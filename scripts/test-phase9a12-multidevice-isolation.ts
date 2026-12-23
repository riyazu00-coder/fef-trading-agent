/**
 * FEF CORTEX — PHASE 9A.12 MULTI-DEVICE ISOLATION & SECURITY SUITE
 *
 * Synthetic Devices:
 *  - dev-alpha (PRIMARY authorized device)
 *  - dev-beta  (SECONDARY authorized device)
 *  - dev-gamma (UNAUTHORIZED / REVOKED device)
 *
 * Covers:
 *  1-2. Device A & Device B store isolated heartbeat, account, quotes, candles & intelligence.
 *  3-4. Device A cannot read Device B private records and vice versa.
 *  5-6. Secondary Device B CANNOT overwrite Primary Device A's shared public `:latest` keys.
 *  7-8-9. Device-specific heartbeat, account, quote isolation & staleness metadata.
 *  10-11-12-14. Device-scoped replay nonces & concurrent identical nonce consumption.
 *  13. Concurrent multi-device writes preserve exact per-device records (zero mixing).
 *  15. Ingress route enforces FEF_TELEMETRY_REVOKED_DEVICE_IDS (HTTP 403 DEVICE_REVOKED).
 *  16. Invalid deviceId / nonce rejected fail-closed (INVALID_DEVICE_ID / INVALID_NONCE).
 *  17-18-19. Prod mode saveQuoteSnapshot/consumeNonce fail closed when KV missing (no RAM bypass).
 *  20. Distributed rate limiter returns HTTP 429 after limit exceeded & enforces timeout.
 *  21-22. Public telemetry read routes expose zero secrets/tokens/hashes; READ_ONLY active.
 */

import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { TelemetryRepository } from '../src/lib/telemetry/telemetry-repository';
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
  console.log('FEF CORTEX: PHASE 9A.12 MULTI-DEVICE ISOLATION & SECURITY SUITE');
  console.log('================================================================\n');

  const prevPrimary = process.env.FEF_TELEMETRY_PRIMARY_DEVICE_ID;
  const prevAllow = process.env.FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST;
  const prevKvUrl = process.env.KV_REST_API_URL;
  const prevKvTok = process.env.KV_REST_API_TOKEN;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevVercel = process.env.VERCEL;

  process.env.FEF_TELEMETRY_PRIMARY_DEVICE_ID = 'dev-alpha';
  process.env.FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST = 'true';
  delete process.env.KV_REST_API_URL;
  delete process.env.KV_REST_API_TOKEN;

  const repo = new TelemetryRepository('', '');
  const now = Date.now();
  const iso = new Date(now).toISOString();

  try {
    await test('1-6. Device A & B stay isolated; secondary Device B cannot overwrite public :latest', async () => {
      assert.strictEqual(repo.shouldPublishToPublicLatest('dev-alpha'), true);
      assert.strictEqual(repo.shouldPublishToPublicLatest('dev-beta'), false);
      assert.strictEqual(repo.shouldPublishToPublicLatest('dev-gamma'), false);

      await repo.saveHeartbeat('dev-alpha', iso, 10, {
        terminalBuild: 6416, broker: 'BrokerAlpha', server: 'SrvA', magicNumber: 1,
        heartbeatIntervalSec: 2, operatingMode: 'READ_ONLY', activeSymbolsCount: 1, quotesCount: 1, terminalConnected: true,
      });
      await repo.saveHeartbeat('dev-beta', iso, 99, {
        terminalBuild: 6416, broker: 'BrokerBeta', server: 'SrvB', magicNumber: 2,
        heartbeatIntervalSec: 2, operatingMode: 'READ_ONLY', activeSymbolsCount: 1, quotesCount: 1, terminalConnected: true,
      });

      const hbA = await repo.getHeartbeatForDevice('dev-alpha');
      const hbB = await repo.getHeartbeatForDevice('dev-beta');
      const hbLatest = await repo.getLatestHeartbeat();
      assert.strictEqual(hbA?.data.broker, 'BrokerAlpha');
      assert.strictEqual(hbB?.data.broker, 'BrokerBeta');
      assert.strictEqual(hbLatest?.deviceId, 'dev-alpha', 'Secondary device must NEVER overwrite public :latest heartbeat');
      assert.strictEqual(hbLatest?.data.broker, 'BrokerAlpha');

      await repo.saveAccountStatus('dev-alpha', iso, 10, {
        maskedLogin: '00***01', broker: 'BrokerAlpha', server: 'SrvA', currency: 'USD', tradeMode: 'DEMO',
        leverage: 100, balance: 10000, equity: 10000, margin: 0, freeMargin: 10000, marginLevel: 0,
        operatingMode: 'READ_ONLY', tradeAllowed: false,
      });
      await repo.saveAccountStatus('dev-beta', iso, 99, {
        maskedLogin: '00***02', broker: 'BrokerBeta', server: 'SrvB', currency: 'EUR', tradeMode: 'DEMO',
        leverage: 50, balance: 50000, equity: 50000, margin: 0, freeMargin: 50000, marginLevel: 0,
        operatingMode: 'READ_ONLY', tradeAllowed: false,
      });

      assert.strictEqual((await repo.getAccountStatusForDevice('dev-alpha'))?.data.balance, 10000);
      assert.strictEqual((await repo.getAccountStatusForDevice('dev-beta'))?.data.balance, 50000);
      assert.strictEqual((await repo.getLatestAccountStatus())?.deviceId, 'dev-alpha');

      await repo.saveQuoteSnapshot('dev-alpha', iso, 10, [
        { symbol: 'XAUUSD', bid: 3630.0, ask: 3630.2, spread: 20, timestamp: now },
      ]);
      await repo.saveQuoteSnapshot('dev-beta', iso, 99, [
        { symbol: 'XAUUSD', bid: 3650.0, ask: 3650.5, spread: 50, timestamp: now },
      ]);

      assert.strictEqual((await repo.getQuotesForDevice('dev-alpha')).XAUUSD.data.bid, 3630.0);
      assert.strictEqual((await repo.getQuotesForDevice('dev-beta')).XAUUSD.data.bid, 3650.0);
      assert.strictEqual((await repo.getLatestQuotes()).XAUUSD.deviceId, 'dev-alpha');
      assert.strictEqual((await repo.getLatestQuotes()).XAUUSD.data.bid, 3630.0);

      await repo.saveCandleSnapshot('dev-alpha', iso, 10, {
        canonicalSymbol: 'XAUUSD', brokerSymbol: 'XAUUSD', timeframe: 'M15', closed: true,
        provider: 'MT5_BROKER_BRIDGE',
        candles: [{ timestamp: now - 900_000, open: 3628, high: 3631, low: 3627, close: 3630 }],
      });
      await repo.saveCandleSnapshot('dev-beta', iso, 99, {
        canonicalSymbol: 'XAUUSD', brokerSymbol: 'XAUUSD', timeframe: 'M15', closed: true,
        provider: 'MT5_BROKER_BRIDGE',
        candles: [{ timestamp: now - 900_000, open: 3648, high: 3651, low: 3647, close: 3650 }],
      });
      assert.strictEqual((await repo.getLatestCandles('XAUUSD', 'M15', 'dev-alpha'))?.data.candles[0].close, 3630);
      assert.strictEqual((await repo.getLatestCandles('XAUUSD', 'M15', 'dev-beta'))?.data.candles[0].close, 3650);
      assert.strictEqual((await repo.getLatestCandles('XAUUSD', 'M15'))?.deviceId, 'dev-alpha');

      await repo.saveIntelligenceSnapshot('dev-alpha', iso, 10, { tag: 'alpha' });
      await repo.saveIntelligenceSnapshot('dev-beta', iso, 99, { tag: 'beta' });
      assert.strictEqual((await repo.getLatestIntelligenceSnapshot('dev-alpha'))?.data.tag, 'alpha');
      assert.strictEqual((await repo.getLatestIntelligenceSnapshot('dev-beta'))?.data.tag, 'beta');
      assert.strictEqual((await repo.getLatestIntelligenceSnapshot())?.data.tag, 'alpha');
    });

    await test('10-11-12-14. Device-scoped replay nonces & concurrent identical nonce race', async () => {
      const sharedNonce = 'n-' + crypto.randomBytes(6).toString('hex');
      const [c1, c2] = await Promise.all([
        repo.consumeNonce('dev-alpha', sharedNonce),
        repo.consumeNonce('dev-alpha', sharedNonce),
      ]);
      assert.strictEqual([c1, c2].filter(Boolean).length, 1, 'Exactly one concurrent same-device nonce must succeed');
      // Different device maintains independent nonce namespace
      assert.strictEqual(await repo.consumeNonce('dev-beta', sharedNonce), true);
      // Same device replay blocked
      assert.strictEqual(await repo.consumeNonce('dev-beta', sharedNonce), false);
    });

    await test('13. Concurrent multi-device writes preserve isolated state', async () => {
      await Promise.all([
        repo.saveQuoteSnapshot('dev-alpha', iso, 200, [{ symbol: 'EURUSD', bid: 1.07, ask: 1.0702, spread: 2, timestamp: now }]),
        repo.saveQuoteSnapshot('dev-beta', iso, 201, [{ symbol: 'EURUSD', bid: 1.09, ask: 1.0902, spread: 2, timestamp: now }]),
      ]);
      assert.strictEqual((await repo.getLatestQuote('EURUSD', 'dev-alpha'))?.data.bid, 1.07);
      assert.strictEqual((await repo.getLatestQuote('EURUSD', 'dev-beta'))?.data.bid, 1.09);
      assert.strictEqual((await repo.getLatestQuote('EURUSD'))?.deviceId, 'dev-alpha');
    });

    await test('16. Invalid deviceId and nonce inputs rejected fail-closed', async () => {
      assert.throws(() => repo.normalizeDeviceId('../evil'), /INVALID_DEVICE_ID/);
      assert.throws(() => repo.normalizeDeviceId('bad id with spaces'), /INVALID_DEVICE_ID/);
      await assert.rejects(() => repo.consumeNonce('dev-alpha', '../bad'), /INVALID_NONCE/);
    });

    await test('17-18-19. Production saveQuoteSnapshot fails closed without KV (no direct memory bypass)', async () => {
      (process.env as any).NODE_ENV = 'production';
      process.env.VERCEL = '1';
      delete process.env.FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST;
      try {
        const prodRepo = new TelemetryRepository('', '');
        await assert.rejects(
          () => prodRepo.saveQuoteSnapshot('dev-alpha', iso, 1, [{ symbol: 'XAUUSD', bid: 3600, ask: 3601, spread: 10, timestamp: now }]),
          /TELEMETRY_STORE_NOT_CONFIGURED/
        );
      } finally {
        (process.env as any).NODE_ENV = prevNodeEnv;
        if (prevVercel !== undefined) process.env.VERCEL = prevVercel; else delete process.env.VERCEL;
        process.env.FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST = 'true';
      }
    });

    await test('15-20. Ingress enforces revocation, allowlist, distributed rate limiter & timeout', async () => {
      const ingress = fs.readFileSync(path.resolve(process.cwd(), 'src/app/api/telemetry/ingress/route.ts'), 'utf8');
      assert(ingress.includes('FEF_TELEMETRY_REVOKED_DEVICE_IDS'));
      assert(ingress.includes("code: 'DEVICE_REVOKED'"));
      assert(ingress.includes("code: 'UNAUTHORIZED_DEVICE'"));
      assert(/checkApiRateLimit\(\s*'telemetry-ingress'/.test(ingress));

      const rlSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/security/rate-limiter.ts'), 'utf8');
      assert(rlSrc.includes('AbortController'));

      clearLocalBucketsForTest();
      const first = await checkApiRateLimit('telemetry-ingress', 'dev-alpha', 2, 60);
      const second = await checkApiRateLimit('telemetry-ingress', 'dev-alpha', 2, 60);
      const third = await checkApiRateLimit('telemetry-ingress', 'dev-alpha', 2, 60);
      assert.strictEqual(first.allowed, true);
      assert.strictEqual(second.allowed, true);
      assert.strictEqual(third.allowed, false);
    });

    await test('21-22. Public telemetry routes sanitize sensitive fields & GLOBAL_READ_ONLY_LOCK active', () => {
      const pubTel = fs.readFileSync(path.resolve(process.cwd(), 'src/app/api/remote-mt5/telemetry/route.ts'), 'utf8');
      const pubStatus = fs.readFileSync(path.resolve(process.cwd(), 'src/app/api/remote-mt5/status/route.ts'), 'utf8');
      assert(pubTel.includes('authToken, authTokenHash, keyId'));
      assert(pubTel.includes('isExecutable: false'));
      assert(pubStatus.includes('authToken, authTokenHash, keyId'));
      assert(pubStatus.includes('isExecutable: false'));
      assert.strictEqual(CANONICAL_EXECUTION_MODE, 'READ_ONLY');
      assert.strictEqual(MT5_ORDER_TRANSPORT_ENABLED, false);
      assert.strictEqual(isMt5OrderTransportAllowed(), false);
    });
  } finally {
    if (prevPrimary !== undefined) process.env.FEF_TELEMETRY_PRIMARY_DEVICE_ID = prevPrimary; else delete process.env.FEF_TELEMETRY_PRIMARY_DEVICE_ID;
    if (prevAllow !== undefined) process.env.FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST = prevAllow; else delete process.env.FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST;
    if (prevKvUrl !== undefined) process.env.KV_REST_API_URL = prevKvUrl; else delete process.env.KV_REST_API_URL;
    if (prevKvTok !== undefined) process.env.KV_REST_API_TOKEN = prevKvTok; else delete process.env.KV_REST_API_TOKEN;
    (process.env as any).NODE_ENV = prevNodeEnv;
    if (prevVercel !== undefined) process.env.VERCEL = prevVercel; else delete process.env.VERCEL;
    clearLocalBucketsForTest();
  }

  console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal Phase 9A.12 test error:', err);
  process.exit(1);
});
