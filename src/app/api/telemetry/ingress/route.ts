/**
 * FEF TRADING SOLUTIONS — PRODUCTION CLOUD TELEMETRY INGRESS
 *
 * POST /api/telemetry/ingress
 *
 * Receives signed, read-only MT5 telemetry from the Mac connector agent.
 * Verifies HMAC signature, timestamp window, and persistent nonce replay protection.
 * Writes sanitized telemetry snapshots directly to Upstash Redis.
 *
 * PHYSICALLY INCAPABLE OF ISSUING OR ACCEPTING TRADING COMMANDS.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  extractAuthHeaders,
  verifyTelemetrySignature,
} from '@/lib/telemetry/telemetry-auth';
import {
  MAX_TELEMETRY_BODY_BYTES,
} from '@/lib/telemetry/telemetry-contract';
import { validateTelemetryEnvelope } from '@/lib/telemetry/telemetry-validator';
import { telemetryRepository } from '@/lib/telemetry/telemetry-repository';
import {
  isRegistryMasterKeyConfigured,
  telemetryDeviceRegistry,
} from '@/lib/telemetry/telemetry-device-registry';
import { resolveStrongSecret } from '@/lib/security/env-secrets';
import { checkApiRateLimit } from '@/lib/security/rate-limiter';
import { CANONICAL_EXECUTION_MODE } from '@/lib/execution/execution-policy';

export const dynamic = 'force-dynamic';

const RATE_LIMIT_MAX_PER_MINUTE = 180;

function parseDeviceIdSet(raw: string | undefined): Set<string> | null {
  const clean = (raw || '').trim();
  if (!clean) return null;
  const ids = clean.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return ids.length > 0 ? new Set(ids) : null;
}

function getRevokedDeviceIds(): Set<string> {
  return parseDeviceIdSet(process.env.FEF_TELEMETRY_REVOKED_DEVICE_IDS) || new Set<string>();
}

function getAllowedDeviceIds(): Set<string> | null {
  const allowlist = parseDeviceIdSet(process.env.FEF_TELEMETRY_ALLOWED_DEVICE_IDS);
  if (allowlist) return allowlist;
  const single = (process.env.FEF_TELEMETRY_DEVICE_ID || process.env.FEF_REMOTE_DEVICE_ID || '').trim();
  if (single) {
    return new Set([single]);
  }
  return null;
}

function useDeviceRegistryMode(): boolean {
  const explicit = (process.env.FEF_TELEMETRY_DEVICE_AUTH_MODE || '').trim().toLowerCase();
  if (explicit === 'registry') return true;
  if (explicit === 'legacy') return false;
  return isRegistryMasterKeyConfigured();
}

export async function POST(req: NextRequest) {
  const registryMode = useDeviceRegistryMode();
  let legacySecret: string | null = null;

  // 1. Enforce strong configuration upfront (Fail closed if missing, weak, or default)
  if (registryMode) {
    if (!isRegistryMasterKeyConfigured()) {
      return NextResponse.json(
        { success: false, error: { code: 'SERVER_UNCONFIGURED', message: 'Telemetry device registry master key is not configured.' } },
        { status: 503 }
      );
    }
  } else {
    const secretRes = resolveStrongSecret('FEF_TELEMETRY_DEVICE_SECRET', { minLength: 32 });
    if (!secretRes.ok || !secretRes.value) {
      return NextResponse.json(
        { success: false, error: { code: 'SERVER_UNCONFIGURED', message: 'Telemetry device secret is not securely configured.' } },
        { status: 503 }
      );
    }
    legacySecret = secretRes.value;
  }

  // 2. Validate Content-Length to prevent oversized payloads
  const contentLength = parseInt(req.headers.get('content-length') || '0', 10);
  if (contentLength > MAX_TELEMETRY_BODY_BYTES) {
    return NextResponse.json(
      { success: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'Payload exceeds maximum limit' } },
      { status: 413 }
    );
  }

  // 3. Read raw body text for exact hash calculation
  let rawBody = '';
  try {
    rawBody = await req.text();
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: { code: 'READ_BODY_FAILED', message: 'Failed to read request body' } },
      { status: 400 }
    );
  }

  if (Buffer.byteLength(rawBody, 'utf8') > MAX_TELEMETRY_BODY_BYTES) {
    return NextResponse.json(
      { success: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'Payload exceeds maximum limit' } },
      { status: 413 }
    );
  }

  // 4. Extract and validate authentication headers
  const authHeaders = extractAuthHeaders((name) => req.headers.get(name));
  if (!authHeaders) {
    return NextResponse.json(
      { success: false, error: { code: 'MISSING_AUTH_HEADERS', message: 'Required telemetry auth headers missing' } },
      { status: 401 }
    );
  }

  // 4b. Enforce explicit device revocation list before allowlist check (applies in BOTH modes)
  if (getRevokedDeviceIds().has(authHeaders.deviceId.toLowerCase())) {
    return NextResponse.json(
      { success: false, error: { code: 'DEVICE_REVOKED', message: 'Device identity has been revoked.' } },
      { status: 403 }
    );
  }

  // 4c. Verify device authorization & HMAC signature BEFORE per-device rate limiting
  // (prevents unauthenticated spoofing of x-fef-device-id to exhaust a real device's quota)
  const path = req.nextUrl.pathname;
  let verifiedDeviceRole: 'PRIMARY' | 'SECONDARY' | null = null;

  if (registryMode) {
    let resolution;
    try {
      resolution = await telemetryDeviceRegistry.resolveSigningSecretsForIngress(authHeaders.deviceId);
    } catch {
      return NextResponse.json(
        { success: false, error: { code: 'REGISTRY_UNAVAILABLE', message: 'Device authorization registry unavailable.' } },
        { status: 503 }
      );
    }
    if (resolution.status === 'NOT_FOUND') {
      return NextResponse.json(
        { success: false, error: { code: 'UNKNOWN_DEVICE', message: 'Device identity is not enrolled.' } },
        { status: 403 }
      );
    }
    if (resolution.status === 'REVOKED') {
      return NextResponse.json(
        { success: false, error: { code: 'DEVICE_REVOKED', message: 'Device identity has been revoked.' } },
        { status: 403 }
      );
    }
    const candidateSecrets = resolution.secrets || [];
    let matched = false;
    let lastFail = { status: 401, error: 'Invalid HMAC signature' };
    for (let i = 0; i < candidateSecrets.length; i++) {
      const check = verifyTelemetrySignature(candidateSecrets[i], authHeaders, 'POST', path, rawBody);
      if (check.valid) {
        matched = true;
        break;
      }
      lastFail = { status: check.status, error: check.error || 'Invalid HMAC signature' };
    }
    if (!matched) {
      return NextResponse.json(
        { success: false, error: { code: 'AUTH_FAILED', message: lastFail.error } },
        { status: lastFail.status }
      );
    }
    verifiedDeviceRole = resolution.deviceRole || 'SECONDARY';
  } else {
    // Legacy single-secret env allowlist mode (backward compatible)
    const allowedDevices = getAllowedDeviceIds();
    if (allowedDevices && !allowedDevices.has(authHeaders.deviceId)) {
      return NextResponse.json(
        { success: false, error: { code: 'UNAUTHORIZED_DEVICE', message: 'Device identity is not authorized for telemetry ingress.' } },
        { status: 403 }
      );
    }
    const authResult = verifyTelemetrySignature(legacySecret!, authHeaders, 'POST', path, rawBody);
    if (!authResult.valid) {
      return NextResponse.json(
        { success: false, error: { code: 'AUTH_FAILED', message: authResult.error } },
        { status: authResult.status }
      );
    }
  }

  // 5. Distributed per-device rate limiting (fail closed in production/serverless when KV unavailable)
  const requireDistributed =
    (process.env.VERCEL === '1' || process.env.NODE_ENV === 'production') &&
    process.env.FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST !== 'true';
  const rl = await checkApiRateLimit(
    'telemetry-ingress',
    authHeaders.deviceId,
    RATE_LIMIT_MAX_PER_MINUTE,
    60,
    { requireDistributed, timeoutMs: 2000 }
  );
  if (rl.unavailable) {
    return NextResponse.json(
      { success: false, error: { code: 'RATE_LIMITER_UNAVAILABLE', message: 'Distributed rate limiter unavailable.' } },
      { status: 503, headers: { 'Retry-After': String(rl.retryAfterSec || 15) } }
    );
  }
  if (!rl.allowed) {
    return NextResponse.json(
      { success: false, error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many telemetry requests. Limit: 60/min' } },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfterSec || 60) } }
    );
  }

  // 6. Atomically consume nonce in persistent storage (Replay Protection)
  try {
    const isFreshNonce = await telemetryRepository.consumeNonce(authHeaders.deviceId, authHeaders.nonce);
    if (!isFreshNonce) {
      return NextResponse.json(
        { success: false, error: { code: 'REPLAY_DETECTED', message: 'Request nonce has already been consumed' } },
        { status: 409 }
      );
    }
  } catch {
    console.error('[INGRESS] consumeNonce failed: STORAGE_UNAVAILABLE');
    return NextResponse.json(
      { success: false, error: { code: 'STORAGE_UNAVAILABLE', message: 'Persistent telemetry store unavailable.' } },
      { status: 503 }
    );
  }

  // 7. Parse and validate JSON envelope schema
  let parsedJson: any;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: { code: 'INVALID_JSON', message: 'Malformed JSON payload' } },
      { status: 400 }
    );
  }

  const validation = validateTelemetryEnvelope(parsedJson);
  if (!validation.valid || !validation.envelope) {
    return NextResponse.json(
      { success: false, error: { code: 'SCHEMA_VALIDATION_FAILED', message: validation.error } },
      { status: 422 }
    );
  }

  const env = validation.envelope;

  // 8. Device ID match verification
  if (env.deviceId !== authHeaders.deviceId) {
    return NextResponse.json(
      { success: false, error: { code: 'DEVICE_MISMATCH', message: 'Header deviceId does not match envelope' } },
      { status: 401 }
    );
  }

  // 8b. Enforce canonical READ_ONLY operatingMode on telemetry payloads
  if (
    (env.type === 'HEARTBEAT' || env.type === 'ACCOUNT_STATUS') &&
    env.payload.operatingMode &&
    String(env.payload.operatingMode).trim().toUpperCase() !== CANONICAL_EXECUTION_MODE
  ) {
    return NextResponse.json(
      { success: false, error: { code: 'INVALID_OPERATING_MODE', message: 'Only READ_ONLY telemetry is accepted.' } },
      { status: 403 }
    );
  }

  // 9. Persist into canonical persistent store
  // Phase 9A.15: Re-check authoritative device status & role immediately before writing
  // so revocation or PRIMARY->SECONDARY demotion racing with an in-flight request
  // cannot write telemetry or overwrite public `:latest`.
  let publishToPublicLatest: boolean | undefined = undefined;
  if (registryMode) {
    let authState;
    try {
      authState = await telemetryDeviceRegistry.resolveAuthoritativeDeviceState(env.deviceId);
    } catch {
      return NextResponse.json(
        { success: false, error: { code: 'REGISTRY_UNAVAILABLE', message: 'Device authorization registry unavailable.' } },
        { status: 503 }
      );
    }
    if (authState.status === 'NOT_FOUND') {
      return NextResponse.json(
        { success: false, error: { code: 'UNKNOWN_DEVICE', message: 'Device identity is not enrolled.' } },
        { status: 403 }
      );
    }
    if (authState.status === 'REVOKED') {
      return NextResponse.json(
        { success: false, error: { code: 'DEVICE_REVOKED', message: 'Device identity has been revoked.' } },
        { status: 403 }
      );
    }
    verifiedDeviceRole = authState.deviceRole || 'SECONDARY';
    publishToPublicLatest = verifiedDeviceRole === 'PRIMARY';
  }

  try {
    switch (env.type) {
      case 'HEARTBEAT':
        await telemetryRepository.saveHeartbeat(env.deviceId, env.capturedAt, env.sequence, env.payload, publishToPublicLatest);
        break;
      case 'ACCOUNT_STATUS':
        await telemetryRepository.saveAccountStatus(env.deviceId, env.capturedAt, env.sequence, env.payload, publishToPublicLatest);
        break;
      case 'QUOTE_SNAPSHOT':
        await telemetryRepository.saveQuoteSnapshot(env.deviceId, env.capturedAt, env.sequence, env.payload.quotes, publishToPublicLatest);
        break;
      case 'CANDLE_SNAPSHOT':
        await telemetryRepository.saveCandleSnapshot(env.deviceId, env.capturedAt, env.sequence, env.payload, publishToPublicLatest);
        break;
      case 'INTELLIGENCE_SNAPSHOT':
        await telemetryRepository.saveIntelligenceSnapshot(env.deviceId, env.capturedAt, env.sequence, env.payload, publishToPublicLatest);
        break;
    }
  } catch {
    console.error('[INGRESS] save failed: PERSISTENCE_FAILED');
    return NextResponse.json(
      { success: false, error: { code: 'PERSISTENCE_FAILED', message: 'Failed to write telemetry to storage.' } },
      { status: 503 }
    );
  }

  if (registryMode) {
    await telemetryDeviceRegistry.touchLastSeen(env.deviceId);
  }

  return NextResponse.json({
    success: true,
    acceptedAt: new Date().toISOString(),
    type: env.type,
    sequence: env.sequence,
    ...(verifiedDeviceRole ? { deviceRole: verifiedDeviceRole } : {}),
  });
}
