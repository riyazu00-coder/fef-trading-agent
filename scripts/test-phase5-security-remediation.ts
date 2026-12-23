/**
 * FEF CORTEX — PHASE 5 CRITICAL SECURITY REMEDIATION TEST SUITE
 *
 * Verifies:
 * 1. Missing, weak, and forbidden default secrets fail closed without exposing values.
 * 2. timingSafeStringEqual handles mismatched lengths without throwing RangeError.
 * 3. Session & activation token helpers fail closed when secrets are unset.
 * 4. bootstrapMasterAccount rejects missing/weak/default passwords.
 * 5. validateTradeProtection fails closed when brokerQuote is missing or stale.
 * 6. evaluateServerRiskGuardian enforces 0.50% risk cap, -2.0% drawdown cap,
 *    equity sanity, and broker/server/login account pinning.
 * 7. Static security contracts across API routes, V2 EA, and UI controls.
 */

import assert from 'assert';
import fs from 'fs';
import path from 'path';
import {
  resolveStrongSecret,
  requireStrongSecret,
  isForbiddenDefaultPassword,
  timingSafeStringEqual,
} from '../src/lib/security/env-secrets';
import { createSessionToken, verifySessionToken } from '../src/lib/licensing/member-session-token';
import { signTokenPayload, verifyTokenPayload } from '../src/lib/licensing/local-token-manager';
import { licenseService } from '../src/lib/licensing/license-service';
import {
  CANONICAL_EXECUTION_MODE,
  MT5_ORDER_TRANSPORT_ENABLED,
  isMt5OrderTransportAllowed,
  evaluateServerRiskGuardian,
} from '../src/lib/execution/execution-policy';
import { validateTradeProtection } from '../src/lib/execution/trade-protection-validator';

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
console.log('FEF CORTEX: PHASE 5 CRITICAL SECURITY REMEDIATION TEST SUITE');
console.log('================================================================\n');

const SECRET_VARS = [
  'FEF_ADMIN_API_KEY',
  'FEF_SESSION_SECRET',
  'FEF_TOKEN_SECRET',
  'FEF_DEVICE_SALT',
  'FEF_MEMBER_SALT',
];
const savedEnv: Record<string, string | undefined> = {};
for (const k of SECRET_VARS) {
  savedEnv[k] = process.env[k];
  delete process.env[k];
}

try {
  // 1. Secret validation fail-closed
  await test('resolveStrongSecret rejects missing env var without leaking value', () => {
    const r = resolveStrongSecret('FEF_ADMIN_API_KEY');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'SECRET_NOT_CONFIGURED');
    assert.strictEqual(r.value, null);
  });

  await test('resolveStrongSecret rejects weak secret and never prints secret value', () => {
    const weak = 'too-short-secret-value';
    process.env.FEF_ADMIN_API_KEY = weak;
    const r = resolveStrongSecret('FEF_ADMIN_API_KEY');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'SECRET_TOO_WEAK');
    assert.strictEqual(r.error?.includes(weak), false);
    delete process.env.FEF_ADMIN_API_KEY;
  });

  await test('resolveStrongSecret rejects forbidden default/placeholder values', () => {
    for (const bad of ['fef_admin_secret_key_v1', 'FEF_CORTEX_MEMBER_SESSION_SECRET_V1', 'REPLACE_WITH_SECURE_RANDOM_HEX_SECRET']) {
      process.env.FEF_SESSION_SECRET = bad;
      const r = resolveStrongSecret('FEF_SESSION_SECRET');
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'SECRET_DEFAULT_FORBIDDEN');
    }
    delete process.env.FEF_SESSION_SECRET;
  });

  await test('requireStrongSecret throws on missing secret', () => {
    assert.throws(() => requireStrongSecret('FEF_TOKEN_SECRET'));
  });

  await test('timingSafeStringEqual handles mismatched lengths safely', () => {
    assert.strictEqual(timingSafeStringEqual('abc', 'abcdef'), false);
    assert.strictEqual(timingSafeStringEqual('', ''), false);
    assert.strictEqual(timingSafeStringEqual('same-value', 'same-value'), true);
  });

  // 2. Session & activation token helpers fail closed
  await test('session token creation/verification fail closed when FEF_SESSION_SECRET unset', () => {
    assert.throws(() => createSessionToken('m1', 'a@b.com', 'MEMBER'));
    assert.strictEqual(verifySessionToken('ZmFrZTp0b2tlbg==').valid, false);
  });

  await test('activation token signing/verification fail closed when FEF_TOKEN_SECRET unset', () => {
    assert.throws(() =>
      signTokenPayload({
        licenseId: 'lic_1',
        licenseKeyHash: 'hash',
        deviceFingerprint: 'fp',
        issuedAt: Date.now(),
        lastValidatedAt: Date.now(),
        expiresAt: null,
      })
    );
    assert.strictEqual(
      verifyTokenPayload({
        licenseId: 'lic_1',
        licenseKeyHash: 'hash',
        deviceFingerprint: 'fp',
        issuedAt: Date.now(),
        lastValidatedAt: Date.now(),
        expiresAt: null,
        signature: 'short',
      }),
      false
    );
  });

  await test('bootstrapMasterAccount rejects default password and weak password', async () => {
    assert.strictEqual(isForbiddenDefaultPassword('MasterPassword123!'), true);
    await assert.rejects(() => licenseService.bootstrapMasterAccount('owner@example.com', 'MasterPassword123!', 'Owner'));
    await assert.rejects(() => licenseService.bootstrapMasterAccount('owner@example.com', 'weak', 'Owner'));
    await assert.rejects(() => licenseService.bootstrapMasterAccount('owner@example.com', undefined, 'Owner'));
  });

  // 3. Global READ_ONLY invariant
  await test('Global READ_ONLY lock remains strictly enabled', () => {
    assert.strictEqual(CANONICAL_EXECUTION_MODE, 'READ_ONLY');
    assert.strictEqual(MT5_ORDER_TRANSPORT_ENABLED, false);
    assert.strictEqual(isMt5OrderTransportAllowed(), false);
  });

  // 4. validateTradeProtection fail-closed on missing/stale broker quote
  await test('validateTradeProtection rejects missing brokerQuote by default', () => {
    const res = validateTradeProtection({
      symbol: 'XAUUSD',
      direction: 'BUY',
      entry: 3000,
      sl: 2995,
      tp1: 3010,
      brokerQuote: null,
    });
    assert.strictEqual(res.valid, false);
    assert.strictEqual(res.state, 'STALE_PRICE');
  });

  await test('validateTradeProtection rejects stale brokerQuote', () => {
    const res = validateTradeProtection({
      symbol: 'BTCUSD',
      direction: 'BUY',
      entry: 95000,
      sl: 94500,
      tp1: 96000,
      brokerQuote: {
        canonicalSymbol: 'BTCUSD',
        brokerSymbol: 'BTCUSDm',
        bid: 94990,
        ask: 95000,
        spread: 10,
        digits: 2,
        point: 0.01,
        time: new Date(Date.now() - 45000).toISOString(),
        timestamp: Date.now() - 45000,
        isStale: true,
        freshness: 'STALE',
        ageMs: 45000,
      },
    });
    assert.strictEqual(res.valid, false);
    assert.strictEqual(res.state, 'STALE_PRICE');
  });

  // 5. Server-side Risk Guardian
  await test('evaluateServerRiskGuardian enforces 0.50% risk cap', () => {
    // Equity $10,000, 0.50% cap = $50 max risk. 0.20 lot * 100 oz * $5 SL = $100 (1.0%) -> REJECT
    const over = evaluateServerRiskGuardian({
      account: { broker: 'Exness', server: 'Exness-MT5Trial16', maskedLogin: '47***34', equity: 10000, balance: 10000 },
      volume: 0.2,
      entryPrice: 3000,
      slPrice: 2995,
      contractSize: 100,
    });
    assert.strictEqual(over.allowed, false);
    assert.strictEqual(over.error?.code, 'MAX_RISK_EXCEEDED');

    // 0.05 lot * 100 oz * $5 SL = $25 (0.25%) -> ALLOW
    const ok = evaluateServerRiskGuardian({
      account: { broker: 'Exness', server: 'Exness-MT5Trial16', maskedLogin: '47***34', equity: 10000, balance: 10000 },
      volume: 0.05,
      entryPrice: 3000,
      slPrice: 2995,
      contractSize: 100,
    });
    assert.strictEqual(ok.allowed, true);
  });

  await test('evaluateServerRiskGuardian enforces -2.0% intraday drawdown cap', () => {
    const res = evaluateServerRiskGuardian({
      account: { broker: 'Exness', server: 'Exness-MT5Trial16', maskedLogin: '47***34', equity: 9790, balance: 10000 },
      volume: 0.01,
      entryPrice: 3000,
      slPrice: 2995,
      contractSize: 100,
    });
    assert.strictEqual(res.allowed, false);
    assert.strictEqual(res.error?.code, 'INTRADAY_DRAWDOWN_CAP_REACHED');
  });

  await test('evaluateServerRiskGuardian enforces account identity pinning', () => {
    const res = evaluateServerRiskGuardian({
      account: { broker: 'OtherBroker', server: 'Other-Server', maskedLogin: '99***99', equity: 10000, balance: 10000 },
      volume: 0.01,
      entryPrice: 3000,
      slPrice: 2995,
      contractSize: 100,
      pinnedIdentity: { broker: 'Exness', server: 'Exness-MT5Trial16', maskedLogin: '47***34' },
    });
    assert.strictEqual(res.allowed, false);
    assert.strictEqual(res.error?.code, 'ACCOUNT_IDENTITY_MISMATCH');
  });

  // 6. Static security contract checks across API routes, V2 EA, and UI
  await test('POST /api/bridge/mt5 enforces top-level READ_ONLY lock and removes demo bypass', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'src/app/api/bridge/mt5/route.ts'), 'utf8');
    assert.strictEqual(src.includes('RESTRICTED_EXECUTION_COMMANDS.has(command) && !isMt5OrderTransportAllowed()'), true);
    assert.strictEqual(src.includes('isVerifiedDemoAccount'), false);
    assert.strictEqual(src.includes('params?.tradeMode'), false);
    assert.strictEqual(src.includes('evaluateServerRiskGuardian('), true);
    assert.strictEqual(src.includes('requireBrokerQuote: true'), true);
    assert.strictEqual(src.includes('calculateAutomaticStopLoss('), false);
  });

  await test('UI execution components stay locked in READ_ONLY with no hardcoded humanApproved: true', () => {
    const execCard = fs.readFileSync(path.resolve(process.cwd(), 'src/components/cockpit/ExecutionControlCard.tsx'), 'utf8');
    const aiDec = fs.readFileSync(path.resolve(process.cwd(), 'src/components/cockpit/CurrentAiDecision.tsx'), 'utf8');
    const calc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/cockpit/FullSmartPositionCalculator.tsx'), 'utf8');
    const dock = fs.readFileSync(path.resolve(process.cwd(), 'src/components/tradingview/QuickScalpDock.tsx'), 'utf8');
    const quick = fs.readFileSync(path.resolve(process.cwd(), 'src/components/cockpit/QuickCockpitExecutionCard.tsx'), 'utf8');

    assert.strictEqual(execCard.includes('DEMO ARMED'), false);
    assert.strictEqual(execCard.includes('READ ONLY — ORDER EXECUTION BLOCKED'), true);
    assert.strictEqual(aiDec.includes('SETUP REVIEWED (ARMED DISPATCH)'), false);
    assert.strictEqual(aiDec.includes('EXECUTION: DEMO ARMED'), false);
    assert.strictEqual(aiDec.includes('READ ONLY — ORDER EXECUTION BLOCKED'), true);
    assert.strictEqual(calc.includes('!isExecutionLocked'), true);
    assert.strictEqual(calc.includes('READ ONLY — ORDER EXECUTION BLOCKED'), true);
    assert.strictEqual(dock.includes('(!canExecute && false)'), false);
    assert.strictEqual(dock.includes('disabled={isExecutionLocked || !canExecute'), true);
    assert.strictEqual(dock.includes('READ ONLY — ORDER EXECUTION BLOCKED'), true);
    assert.strictEqual(quick.includes('humanApproved: true'), false);
    assert.strictEqual(quick.includes("tradeMode: 'DEMO'"), false);
    assert.strictEqual(quick.includes('isExecutionLocked'), true);
  });

  await test('Dormant FEF_HTTP_Bridge_V2.mq5 defaults to READ_ONLY and has no OrderSend call', () => {
    const v2 = fs.readFileSync(path.resolve(process.cwd(), 'mql5/Experts/FEF_HTTP_Bridge_V2.mq5'), 'utf8');
    assert.strictEqual(v2.includes('V2_MODE_READ_ONLY;'), true);
    assert.strictEqual(/OrderSend\s*\(/.test(v2), false);
  });

  await test('No hardcoded secret fallbacks remain in core licensing/auth modules', () => {
    const files = [
      'src/app/api/license/admin/route.ts',
      'src/app/api/auth/member/route.ts',
      'src/lib/telegram/telegram-auth.ts',
      'src/lib/licensing/member-session-token.ts',
      'src/lib/licensing/local-token-manager.ts',
      'src/lib/licensing/device-identity.ts',
      'src/lib/licensing/license-service.ts',
    ];
    for (const f of files) {
      const code = fs.readFileSync(path.resolve(process.cwd(), f), 'utf8');
      assert.strictEqual(code.includes('fef_admin_secret_key_v1'), false, `${f} still contains default admin key`);
      assert.strictEqual(code.includes('FEF_CORTEX_MEMBER_SESSION_SECRET_V1'), false, `${f} still contains default session secret`);
      assert.strictEqual(code.includes('FEF_CORTEX_LOCAL_ACTIVATION_TOKEN_SECRET_V1'), false, `${f} still contains default token secret`);
      assert.strictEqual(code.includes('FEF_CORTEX_STABLE_DEVICE_SALT_V1'), false, `${f} still contains default device salt`);
      assert.strictEqual(code.includes('FEF_CORTEX_MEMBER_AUTH_SALT_V1'), false, `${f} still contains default member salt`);
      assert.strictEqual(code.includes('MasterPassword123!'), false, `${f} still contains default master password`);
    }
  });
} finally {
  for (const k of SECRET_VARS) {
    if (savedEnv[k] !== undefined) process.env[k] = savedEnv[k];
    else delete process.env[k];
  }
}

console.log(`\nRESULTS: ${passed} PASSED, ${failed} FAILED`);
if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal Phase 5 test error:', err);
  process.exit(1);
});
