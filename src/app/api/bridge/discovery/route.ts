/**
 * FEF CORTEX — PHASE 9A.22 READ-ONLY COMMUNITY MT5 DISCOVERY & DIAGNOSTIC API
 *
 * GET /api/bridge/discovery?terminalId=<optional>
 *
 * Discovers installed MT5 terminals, checks FEF_HTTP_Bridge.ex5 status,
 * queries live local Bridge (5556) & Supervisor (5558) health, and evaluates
 * the exact truthful CommunityMt5ConnectionState.
 *
 * STRICT SAFETY:
 * - Zero broker credentials, account numbers, tokens, or secrets returned.
 * - Never overwrites user EA binaries or alters Windows Task Scheduler.
 * - Never enables order execution (always READ_ONLY).
 */

import { execFileSync } from 'child_process';
import { NextRequest, NextResponse } from 'next/server';
import {
  discoverCommunityMt5Terminals,
  evaluateMt5ConnectionState,
} from '@/lib/bridge/community-mt5-discovery';
import { resolveActiveBridgeToken } from '@/lib/bridge/device-identity';

export const dynamic = 'force-dynamic';

async function fetchJsonWithTimeout(url: string, headers: Record<string, string>, timeoutMs: number): Promise<any | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal, cache: 'no-store' });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function getRunningMt5ExecutablePaths(): string[] {
  if (process.platform !== 'win32') return [];
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='terminal64.exe'\" | Select-Object -ExpandProperty ExecutablePath",
      ],
      { encoding: 'utf8', timeout: 3000 }
    );
    return out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export async function GET(req: NextRequest) {
  const selectedTerminalId = req.nextUrl.searchParams.get('terminalId') || null;
  const runningPaths = getRunningMt5ExecutablePaths();

  const discovery = discoverCommunityMt5Terminals({
    runningExecutablePaths: runningPaths,
    selectedTerminalId,
  });

  // Query live local Bridge (5556) using existing fail-closed token resolution
  let bridgeStatus: any = null;
  let configRequired = false;
  try {
    const tokRes = resolveActiveBridgeToken();
    if (!tokRes || !tokRes.token) {
      configRequired = true;
    } else {
      bridgeStatus = await fetchJsonWithTimeout(
        'http://127.0.0.1:5556/mt5/status',
        { Authorization: `Bearer ${tokRes.token}` },
        2000
      );
    }
  } catch {
    configRequired = true;
  }

  // Query live local Supervisor (5558)
  const supStatus = await fetchJsonWithTimeout('http://127.0.0.1:5558/health', {}, 1500);

  const quotes = bridgeStatus?.quotes || {};
  const syms = Object.keys(quotes);
  const now = Date.now();
  let staleCount = 0;
  let maxQuoteAgeMs: number | null = null;
  for (const s of syms) {
    const ts = quotes[s]?.receivedAt || quotes[s]?.timestamp || 0;
    if (ts > 0) {
      const age = Math.max(0, now - ts);
      if (maxQuoteAgeMs === null || age > maxQuoteAgeMs) maxQuoteAgeMs = age;
      if (age > 15000) staleCount++;
    }
  }

  const evaluation = evaluateMt5ConnectionState({
    terminals: discovery.terminals,
    selectedTerminalId: selectedTerminalId || discovery.selectedTerminalId,
    terminalProcessRunning:
      runningPaths.length > 0 ||
      Boolean(bridgeStatus?.terminalConnected) ||
      supStatus?.mt5Terminal === 'CONNECTED',
    brokerConnected: bridgeStatus ? Boolean(bridgeStatus.terminalConnected) : null,
    eaHeartbeatFresh: bridgeStatus ? Boolean(bridgeStatus.eaHeartbeatFresh) : false,
    bridgeOnline: Boolean(bridgeStatus && bridgeStatus.bridgeReachable),
    connectorOnline: supStatus ? supStatus.connectorAgent === 'ONLINE' : null,
    cortexApiOnline: true, // This route itself is served by Cortex API
    liveQuotesAvailable: bridgeStatus ? Boolean(bridgeStatus.liveQuotesAvailable && syms.length > 0) : false,
    quoteAgeMs: maxQuoteAgeMs,
    recovering: supStatus?.recoveryState === 'RECOVERY_IN_PROGRESS',
    configRequired,
    lastTelemetryAt: bridgeStatus?.heartbeatAgeMs != null ? new Date(now - bridgeStatus.heartbeatAgeMs).toISOString() : null,
  });

  // Never leak raw account login / broker credentials
  return NextResponse.json({
    success: true,
    checkedAt: new Date().toISOString(),
    discovery: {
      platform: discovery.platform,
      terminalCount: discovery.terminals.length,
      selectedTerminalId: discovery.selectedTerminalId,
      selectionAmbiguous: discovery.selectionAmbiguous,
      terminals: discovery.terminals,
    },
    pipeline: {
      broker: bridgeStatus?.account?.broker || supStatus?.broker || null,
      tradeMode: bridgeStatus?.account?.tradeMode || null,
      bridgeOnline: Boolean(bridgeStatus?.bridgeReachable),
      eaHeartbeatFresh: Boolean(bridgeStatus?.eaHeartbeatFresh),
      heartbeatAgeMs: bridgeStatus?.heartbeatAgeMs ?? null,
      connectorOnline: supStatus ? supStatus.connectorAgent === 'ONLINE' : false,
      supervisorOnline: supStatus ? supStatus.supervisor === 'ONLINE' : false,
      cortexApiOnline: true,
      quoteCount: syms.length,
      staleCount,
      maxQuoteAgeMs,
      positionsCount: Array.isArray(bridgeStatus?.positions) ? bridgeStatus.positions.length : 0,
      ordersCount: Array.isArray(bridgeStatus?.orders) ? bridgeStatus.orders.length : 0,
      operatingMode: 'READ_ONLY',
      isExecutable: false,
    },
    evaluation,
  });
}
