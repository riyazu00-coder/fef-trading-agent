/**
 * FEF CORTEX — AUTHENTICATED WORKER RUNTIME STATE INGRESS
 *
 * POST /api/worker/runtime-ingress
 *
 * Receives HMAC-SHA256 signed, read-only BackgroundAutonomousWorker runtime
 * snapshots from the authorized local workstation and persists the sanitized
 * latest state to Redis/KV (`fef:worker:runtime:latest`).
 *
 * PHYSICALLY INCAPABLE OF EXECUTING ORDERS OR MUTATING TRADING STATE.
 */

import { NextRequest, NextResponse } from 'next/server';
import { extractAuthHeaders, verifyTelemetrySignature } from '@/lib/telemetry/telemetry-auth';
import { resolveStrongSecret } from '@/lib/security/env-secrets';
import { telemetryRepository } from '@/lib/telemetry/telemetry-repository';

export const dynamic = 'force-dynamic';

const WORKER_RUNTIME_KV_KEY = 'fef:worker:runtime:latest';
const WORKER_RUNTIME_TTL_SEC = 300;
const MAX_BODY_BYTES = 256 * 1024;

function getAllowedDeviceIds(): Set<string> | null {
  const raw = (process.env.FEF_TELEMETRY_ALLOWED_DEVICE_IDS || '').trim();
  if (raw) {
    const ids = raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (ids.length > 0) return new Set(ids);
  }
  const single = (process.env.FEF_TELEMETRY_DEVICE_ID || process.env.FEF_REMOTE_DEVICE_ID || '').trim().toLowerCase();
  return single ? new Set([single]) : null;
}

async function kvGet(key: string): Promise<any | null> {
  const url = telemetryRepository.getKvUrl();
  const token = telemetryRepository.getKvToken();
  if (!url || !token) return null;
  const res = await fetch(`${url}/get/${encodeURIComponent(key)}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) return null;
  const json = await res.json();
  if (!json || json.result == null) return null;
  return typeof json.result === 'string' ? JSON.parse(json.result) : json.result;
}

async function kvSetEx(key: string, ttlSec: number, value: any): Promise<boolean> {
  const url = telemetryRepository.getKvUrl();
  const token = telemetryRepository.getKvToken();
  if (!url || !token) return false;
  const res = await fetch(`${url}/set/${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(value),
  });
  if (!res.ok) return false;
  await fetch(`${url}/expire/${encodeURIComponent(key)}/${ttlSec}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => {});
  return true;
}

export async function POST(req: NextRequest) {
  const secretRes = resolveStrongSecret('FEF_TELEMETRY_DEVICE_SECRET', { minLength: 32 });
  if (!secretRes.ok || !secretRes.value) {
    return NextResponse.json(
      { success: false, error: { code: 'SERVER_UNCONFIGURED', message: 'Telemetry signing secret is not configured.' } },
      { status: 503 }
    );
  }

  let rawBody = '';
  try {
    rawBody = await req.text();
  } catch {
    return NextResponse.json(
      { success: false, error: { code: 'READ_BODY_FAILED', message: 'Failed to read request body.' } },
      { status: 400 }
    );
  }
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_BODY_BYTES) {
    return NextResponse.json(
      { success: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'Payload exceeds limit.' } },
      { status: 413 }
    );
  }

  const authHeaders = extractAuthHeaders((name) => req.headers.get(name));
  if (!authHeaders) {
    return NextResponse.json(
      { success: false, error: { code: 'MISSING_AUTH_HEADERS', message: 'Required auth headers missing.' } },
      { status: 401 }
    );
  }

  const allowed = getAllowedDeviceIds();
  if (allowed && !allowed.has(authHeaders.deviceId.toLowerCase())) {
    return NextResponse.json(
      { success: false, error: { code: 'UNKNOWN_DEVICE', message: 'Device is not authorized.' } },
      { status: 403 }
    );
  }

  const verify = verifyTelemetrySignature(secretRes.value, authHeaders, 'POST', req.nextUrl.pathname, rawBody);
  if (!verify.valid) {
    return NextResponse.json(
      { success: false, error: { code: 'INVALID_SIGNATURE', message: verify.error || 'Signature verification failed.' } },
      { status: verify.status || 401 }
    );
  }

  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json(
      { success: false, error: { code: 'INVALID_JSON', message: 'Invalid JSON payload.' } },
      { status: 400 }
    );
  }

  if (!payload || typeof payload.lastCycle !== 'number' || typeof payload.lastHeartbeat !== 'string') {
    return NextResponse.json(
      { success: false, error: { code: 'INVALID_SCHEMA', message: 'Missing required lastCycle or lastHeartbeat fields.' } },
      { status: 422 }
    );
  }

  if (!telemetryRepository.isCloudStoreConfigured()) {
    return NextResponse.json(
      { success: false, error: { code: 'STORAGE_UNAVAILABLE', message: 'Cloud KV store is not configured.' } },
      { status: 503 }
    );
  }

  // Monotonic cycle guard for same bootId (prevents out-of-order overwrites)
  const existing = await kvGet(WORKER_RUNTIME_KV_KEY).catch(() => null);
  const incomingBootId = typeof payload.workerBootId === 'string' ? payload.workerBootId : '';
  if (
    existing &&
    incomingBootId &&
    existing.workerBootId === incomingBootId &&
    typeof existing.lastCycle === 'number' &&
    payload.lastCycle < existing.lastCycle
  ) {
    return NextResponse.json({
      success: true,
      ignored: true,
      reason: 'OLDER_CYCLE',
      acceptedCycle: existing.lastCycle,
    });
  }

  // Sanitize public snapshot (zero secrets, zero local filesystem paths, zero private PIDs)
  const sanitized = {
    schemaVersion: 1,
    workerBootId: incomingBootId || 'default',
    lastCycle: payload.lastCycle,
    lastHeartbeat: payload.lastHeartbeat,
    publishedAt: new Date().toISOString(),
    status: payload.status === 'ACTIVE' || payload.status === 'IDLE' || payload.status === 'ERROR' ? payload.status : 'ACTIVE',
    healthyProvidersCount: Number(payload.healthyProvidersCount || 0),
    totalProvidersCount: Number(payload.totalProvidersCount || 0),
    monitoredAssetsCount: Number(payload.monitoredAssetsCount || 0),
    snapshots: payload.snapshots && typeof payload.snapshots === 'object' ? payload.snapshots : {},
    transitions: Array.isArray(payload.transitions) ? payload.transitions.slice(0, 20) : [],
    recentAlerts: Array.isArray(payload.recentAlerts) ? payload.recentAlerts.slice(0, 20) : [],
    stateVersion: 1,
    source: 'CLOUD_KV_RUNTIME',
  };

  const ok = await kvSetEx(WORKER_RUNTIME_KV_KEY, WORKER_RUNTIME_TTL_SEC, sanitized);
  if (!ok) {
    return NextResponse.json(
      { success: false, error: { code: 'PERSISTENCE_FAILED', message: 'Failed to persist runtime snapshot.' } },
      { status: 503 }
    );
  }

  return NextResponse.json({
    success: true,
    acceptedCycle: sanitized.lastCycle,
    workerBootId: sanitized.workerBootId,
    publishedAt: sanitized.publishedAt,
  });
}
