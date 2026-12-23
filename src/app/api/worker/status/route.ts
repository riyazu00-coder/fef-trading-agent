import { NextResponse } from 'next/server';
import { workerStateManager } from '@/lib/worker/worker-state';
import { telemetryRepository } from '@/lib/telemetry/telemetry-repository';

export const dynamic = 'force-dynamic';

const WORKER_RUNTIME_KV_KEY = 'fef:worker:runtime:latest';
const WORKER_FRESH_THRESHOLD_MS = 90_000;

async function readCloudRuntimeSnapshot(): Promise<any | null> {
  if (!telemetryRepository.isCloudStoreConfigured()) return null;
  try {
    const url = telemetryRepository.getKvUrl();
    const token = telemetryRepository.getKvToken();
    const res = await fetch(`${url}/get/${encodeURIComponent(WORKER_RUNTIME_KV_KEY)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (!json || json.result == null) return null;
    return typeof json.result === 'string' ? JSON.parse(json.result) : json.result;
  } catch {
    return null;
  }
}

export async function GET() {
  const cloudSnap = await readCloudRuntimeSnapshot();
  if (cloudSnap && typeof cloudSnap.lastCycle === 'number') {
    const hbMs = Date.parse(cloudSnap.lastHeartbeat || '');
    const heartbeatAgeMs = Number.isFinite(hbMs) ? Math.max(0, Date.now() - hbMs) : null;
    const isStale = heartbeatAgeMs === null || heartbeatAgeMs > WORKER_FRESH_THRESHOLD_MS;
    return NextResponse.json(
      {
        ...cloudSnap,
        status: isStale ? 'STALE' : cloudSnap.status,
        syncStatus: isStale ? 'STALE' : 'CONNECTED',
        heartbeatAgeMs,
        isStale,
        source: 'CLOUD_KV_RUNTIME',
      },
      {
        status: 200,
        headers: { 'Cache-Control': 'no-store, max-age=0' },
      }
    );
  }

  const state = workerStateManager.getState();
  const hbMs = Date.parse(state.lastHeartbeat || '');
  const heartbeatAgeMs = Number.isFinite(hbMs) ? Math.max(0, Date.now() - hbMs) : null;
  const isStale = heartbeatAgeMs === null || heartbeatAgeMs > WORKER_FRESH_THRESHOLD_MS;
  return NextResponse.json(
    {
      ...state,
      syncStatus: isStale ? 'STALE' : 'LOCAL_ONLY',
      heartbeatAgeMs,
      isStale,
      source: 'LOCAL_DISK',
    },
    {
      status: 200,
      headers: { 'Cache-Control': 'no-store, max-age=0' },
    }
  );
}
