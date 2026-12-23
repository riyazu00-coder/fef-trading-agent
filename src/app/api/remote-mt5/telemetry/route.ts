import { NextRequest, NextResponse } from 'next/server';
import { mt5HttpClient } from '@/lib/bridge/mt5-http-client';
import { HEARTBEAT_FRESH_THRESHOLD_MS, HEARTBEAT_EXPIRED_THRESHOLD_MS } from '@/lib/bridge/connectivity-policy';
import { CANONICAL_EXECUTION_MODE } from '@/lib/execution/execution-policy';

export const dynamic = 'force-dynamic';

const QUOTE_LIVE_MAX_AGE_MS = 30_000;

function hasFreshLiveQuote(quotes: Record<string, any>, nowMs: number = Date.now()): boolean {
  if (!quotes || typeof quotes !== 'object') return false;
  return Object.values(quotes).some((q: any) => {
    if (!q || typeof q !== 'object') return false;
    const bid = Number(q.bid);
    const ask = Number(q.ask);
    if (!(bid > 0 && ask > 0)) return false;
    if (q.isStale === true || q.freshness === 'STALE' || q.freshness === 'SESSION_CLOSED') return false;
    const qTs = Number(q.timestamp || (q.time ? Date.parse(q.time) : 0));
    if (qTs > 0 && Number.isFinite(qTs) && (nowMs - qTs) > QUOTE_LIVE_MAX_AGE_MS) return false;
    return true;
  });
}

function evaluateRemoteTelemetryPayload(data: any, nowMs: number = Date.now()) {
  const relayReachable = Boolean(data && data.connected === true);
  const reportedTerminalConnected = Boolean(data && data.terminalConnected === true);
  const rawHeartbeatAge = data?.heartbeatAgeMs;
  const heartbeatAgeMs =
    typeof rawHeartbeatAge === 'number' && Number.isFinite(rawHeartbeatAge) && rawHeartbeatAge >= 0
      ? rawHeartbeatAge
      : null;

  const eaHeartbeatFresh = heartbeatAgeMs !== null && heartbeatAgeMs <= HEARTBEAT_EXPIRED_THRESHOLD_MS;
  const terminalConnected = Boolean(relayReachable && reportedTerminalConnected && eaHeartbeatFresh);
  const mt5Connected = terminalConnected;

  const quotes = data?.quotes && typeof data.quotes === 'object' ? data.quotes : {};
  const liveQuotesAvailable = mt5Connected && hasFreshLiveQuote(quotes, nowMs);

  let state: string;
  let diagnosticReason: string;
  if (!relayReachable) {
    state = 'MT5_OFFLINE';
    diagnosticReason = 'REMOTE_RELAY_DISCONNECTED';
  } else if (!reportedTerminalConnected) {
    state = 'TERMINAL_DISCONNECTED';
    diagnosticReason = 'MT5_TERMINAL_DISCONNECTED';
  } else if (heartbeatAgeMs === null) {
    state = 'STALE';
    diagnosticReason = 'HEARTBEAT_AGE_MISSING';
  } else if (!eaHeartbeatFresh) {
    state = 'STALE';
    diagnosticReason = 'EA_HEARTBEAT_STALE';
  } else if (heartbeatAgeMs > HEARTBEAT_FRESH_THRESHOLD_MS) {
    state = 'CONNECTED_DEGRADED';
    diagnosticReason = 'EA_HEARTBEAT_AGING';
  } else {
    state = 'LIVE';
    diagnosticReason = liveQuotesAvailable ? 'LIVE_TELEMETRY_ACTIVE' : 'CONNECTED_NO_LIVE_QUOTES';
  }

  return {
    relayReachable,
    bridgeReachable: relayReachable,
    terminalConnected,
    eaHeartbeatFresh,
    mt5Connected,
    connected: mt5Connected,
    liveQuotesAvailable,
    heartbeatAgeMs,
    state,
    diagnosticReason,
    operatingMode: CANONICAL_EXECUTION_MODE,
    quotes,
  };
}

export async function GET(req: NextRequest) {
  const relayUrl = process.env.FEF_REMOTE_RELAY_URL || 'http://127.0.0.1:5557';
  const deviceId = process.env.FEF_REMOTE_DEVICE_ID || process.env.FEF_TELEMETRY_DEVICE_ID || 'fef-connector-primary-01';

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2000);

    const res = await fetch(`${relayUrl}/device/${encodeURIComponent(deviceId)}/telemetry`, {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
      signal: controller.signal,
      cache: 'no-store',
    });

    clearTimeout(timeout);

    if (res.ok) {
      const data = await res.json();
      const { authToken, authTokenHash, keyId, ...sanitized } = data || {};
      const evaluation = evaluateRemoteTelemetryPayload(sanitized);
      const brokerSymbols = Array.isArray(sanitized.symbols) && sanitized.symbols.length > 0
        ? sanitized.symbols
        : Object.keys(evaluation.quotes);

      return NextResponse.json({
        ...sanitized,
        success: true,
        localBridge: evaluation.relayReachable ? 'ONLINE' : 'OFFLINE',
        bridgeReachable: evaluation.bridgeReachable,
        relayReachable: evaluation.relayReachable,
        terminalConnected: evaluation.terminalConnected,
        eaHeartbeatFresh: evaluation.eaHeartbeatFresh,
        liveQuotesAvailable: evaluation.liveQuotesAvailable,
        mt5Connected: evaluation.mt5Connected,
        connected: evaluation.connected,
        heartbeatAgeMs: evaluation.heartbeatAgeMs,
        state: evaluation.state,
        diagnosticReason: evaluation.diagnosticReason,
        operatingMode: CANONICAL_EXECUTION_MODE,
        account: sanitized.account
          ? { ...sanitized.account, operatingMode: CANONICAL_EXECUTION_MODE }
          : sanitized.account,
        symbols: brokerSymbols,
        priceAuthority: evaluation.liveQuotesAvailable ? 'MT5_BROKER' : 'REFERENCE',
        isExecutable: false,
      });
    }
  } catch {
    // Relay failed or timed out — fall back to cloud telemetry store
  }

  // Cloud Telemetry Store fallback: NEVER promote stale/cached quotes alone to LIVE or connected.
  try {
    const cloudStatus = await mt5HttpClient.getStatus();
    if (cloudStatus) {
      const rawHbAge = cloudStatus.heartbeatAgeMs;
      const heartbeatAgeMs =
        typeof rawHbAge === 'number' && Number.isFinite(rawHbAge) && rawHbAge >= 0
          ? rawHbAge
          : null;
      const eaHeartbeatFresh = typeof cloudStatus.eaHeartbeatFresh === 'boolean'
        ? cloudStatus.eaHeartbeatFresh
        : (heartbeatAgeMs !== null && heartbeatAgeMs <= HEARTBEAT_EXPIRED_THRESHOLD_MS);
      const terminalConnected = Boolean(
        (cloudStatus.terminalConnected === true || cloudStatus.terminal?.terminalConnected === true) &&
        eaHeartbeatFresh
      );
      const mt5Connected = Boolean(cloudStatus.mt5Connected === true && terminalConnected && eaHeartbeatFresh);
      const quotes = cloudStatus.quotes && typeof cloudStatus.quotes === 'object' ? cloudStatus.quotes : {};
      const liveQuotesAvailable = mt5Connected && hasFreshLiveQuote(quotes);
      const brokerSymbols = Array.isArray(cloudStatus.symbols) && cloudStatus.symbols.length > 0
        ? cloudStatus.symbols
        : Object.keys(quotes);

      if (mt5Connected || brokerSymbols.length > 0 || heartbeatAgeMs !== null) {
        const state = mt5Connected
          ? (heartbeatAgeMs !== null && heartbeatAgeMs > HEARTBEAT_FRESH_THRESHOLD_MS ? 'CONNECTED_DEGRADED' : 'LIVE')
          : (heartbeatAgeMs !== null && !eaHeartbeatFresh ? 'STALE' : 'MT5_OFFLINE');
        const diagnosticReason = cloudStatus.diagnosticReason || (
          mt5Connected
            ? (liveQuotesAvailable ? 'LIVE_TELEMETRY_ACTIVE' : 'CONNECTED_NO_LIVE_QUOTES')
            : (heartbeatAgeMs !== null && !eaHeartbeatFresh ? 'EA_HEARTBEAT_STALE' : 'MT5_TERMINAL_DISCONNECTED')
        );

        return NextResponse.json({
          ...cloudStatus,
          success: mt5Connected,
          bridgeReachable: Boolean(cloudStatus.bridgeReachable === true || cloudStatus.localBridge === 'ONLINE'),
          relayReachable: false,
          terminalConnected,
          eaHeartbeatFresh,
          liveQuotesAvailable,
          mt5Connected,
          connected: mt5Connected,
          heartbeatAgeMs,
          state,
          diagnosticReason,
          operatingMode: CANONICAL_EXECUTION_MODE,
          symbols: brokerSymbols,
          isExecutable: false,
          transport: 'OUTBOUND_TELEMETRY_INGRESS',
          priceAuthority: liveQuotesAvailable ? 'MT5_BROKER' : 'REFERENCE',
        });
      }
    }
  } catch {}

  return NextResponse.json({
    success: false,
    connected: false,
    mt5Connected: false,
    bridgeReachable: false,
    relayReachable: false,
    terminalConnected: false,
    eaHeartbeatFresh: false,
    liveQuotesAvailable: false,
    heartbeatAgeMs: null,
    state: 'MT5_OFFLINE',
    diagnosticReason: 'RELAY_UNREACHABLE',
    operatingMode: CANONICAL_EXECUTION_MODE,
    priceAuthority: 'REFERENCE',
    broker: 'UNKNOWN',
    server: 'UNKNOWN',
    maskedAccount: '00***00',
    quotes: {},
    symbolSpecs: {},
    positions: [],
    pendingOrders: [],
    isExecutable: false,
    error: { code: 'RELAY_UNREACHABLE', message: 'No active remote telemetry received.' },
  });
}
