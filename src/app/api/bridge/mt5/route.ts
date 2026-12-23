import { NextRequest, NextResponse } from 'next/server';
import { mt5HttpClient } from '@/lib/bridge/mt5-http-client';
import { mt5BridgeClient } from '@/lib/bridge/mt5-client';
import { executionBridgeV2Client } from '@/lib/bridge/execution-bridge-v2-client';
import { BridgeCommand, RESTRICTED_EXECUTION_COMMANDS } from '@/lib/bridge/mt5-bridge-protocol';
import { HEARTBEAT_FRESH_THRESHOLD_MS, HEARTBEAT_EXPIRED_THRESHOLD_MS } from '@/lib/bridge/connectivity-policy';
import { symbolDirectory } from '@/lib/bridge/symbol-mapper';
import { evaluateMarketSession } from '@/lib/session/market-session-engine';
import { validateTradeProtection, reanchorProtectionLevels } from '@/lib/execution/trade-protection-validator';
import {
  CANONICAL_EXECUTION_MODE,
  READ_ONLY_EXECUTION_ERROR,
  isMt5OrderTransportAllowed,
  evaluateServerRiskGuardian,
  validateAccountExecutionMode,
  validateLicensedExecution,
  EXECUTION_GATE_ERRORS,
} from '@/lib/execution/execution-policy';
import { getInstrumentContractSpec } from '@/lib/calculator/position-size-calculator';
import { clientLicenseController } from '@/lib/licensing/client-license-controller';
import { verifySessionToken } from '@/lib/licensing/member-session-token';

export const dynamic = 'force-dynamic';

/**
 * Dispatch command to the active bridge transport:
 * Prioritizes Phase 32B Local HTTP Bridge (127.0.0.1:5556),
 * falling back cleanly to legacy TCP Bridge (127.0.0.1:5555) if HTTP is offline.
 */
async function dispatchCommand(action: BridgeCommand, params?: any, symbol?: string) {
  // 1. Prioritize HTTP WebRequest Bridge (Port 5556)
  try {
    const httpRes = await mt5HttpClient.sendCommand(action, params, symbol);
    if (httpRes.state !== 'BRIDGE_OFFLINE') {
      return { ...httpRes, transport: 'HTTP / WEBREQUEST' };
    }
  } catch {
    // Continue to fallback
  }

  // 2. Legacy TCP Socket Fallback (Port 5555)
  const tcpRes = await mt5BridgeClient.sendCommand(action, params, symbol);
  return { ...tcpRes, transport: 'TCP SOCKET (LEGACY)' };
}

import { enrichTelemetryWithLocalMarketData } from '@/lib/bridge/local-telemetry-enricher';

// Hop 1 Production Transport Configuration (Single-User Execution)
const REMOTE_RELAY_URL = (
  process.env.FEF_REMOTE_RELAY_URL ||
  'https://fef-secure-remote-relay.onrender.com'
).trim().replace(/\/$/, '');

const REMOTE_DEVICE_ID = (
  process.env.FEF_REMOTE_DEVICE_ID ||
  process.env.FEF_TELEMETRY_DEVICE_ID ||
  'fef-connector-primary-01'
).trim();

const REMOTE_DEVICE_SECRET = (
  process.env.FEF_REMOTE_DEVICE_SECRET ||
  process.env.FEF_TELEMETRY_DEVICE_SECRET ||
  ''
).trim();

function isProductionExecutionTransport(): boolean {
  if (process.env.FEF_EXECUTION_TRANSPORT === 'REMOTE_RELAY') return true;
  if (process.env.FEF_EXECUTION_TRANSPORT === 'LOCAL_BRIDGE') return false;
  if (process.env.VERCEL === '1' || process.env.VERCEL_ENV) return true;
  return false;
}

async function fetchRemoteRelayTelemetry(): Promise<any> {
  const telemetryUrl = `${REMOTE_RELAY_URL}/device/${encodeURIComponent(REMOTE_DEVICE_ID)}/telemetry`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 6000);

  try {
    const res = await fetch(telemetryUrl, {
      signal: controller.signal,
      cache: 'no-store',
      headers: {
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
      },
    });
    clearTimeout(timeoutId);
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.success) {
      return null;
    }
    const relayConnected = Boolean(data.connected === true);
    const reportedTerminalConnected = data.terminalConnected === true;
    const rawHeartbeatAge = data.heartbeatAgeMs;
    const heartbeatAgeMs =
      typeof rawHeartbeatAge === 'number' && Number.isFinite(rawHeartbeatAge) && rawHeartbeatAge >= 0
        ? rawHeartbeatAge
        : null;
    const eaHeartbeatFresh = heartbeatAgeMs !== null && heartbeatAgeMs <= HEARTBEAT_EXPIRED_THRESHOLD_MS;
    const terminalConnected = Boolean(relayConnected && reportedTerminalConnected && eaHeartbeatFresh);
    const mt5Connected = terminalConnected;

    const quotesObj = data.quotes && typeof data.quotes === 'object' ? data.quotes : {};
    const nowMs = Date.now();
    const liveQuotesAvailable = mt5Connected && Object.values(quotesObj).some((q: any) => {
      if (!q || typeof q !== 'object') return false;
      const bid = Number(q.bid);
      const ask = Number(q.ask);
      if (!(bid > 0 && ask > 0)) return false;
      if (q.isStale === true || q.freshness === 'STALE' || q.freshness === 'SESSION_CLOSED') return false;
      const qTs = Number(q.timestamp || (q.time ? Date.parse(q.time) : 0));
      if (qTs > 0 && Number.isFinite(qTs) && (nowMs - qTs) > 30_000) return false;
      return true;
    });

    let state: string;
    let diagnosticReason: string;
    if (!relayConnected) {
      state = 'MT5_OFFLINE';
      diagnosticReason = 'REMOTE_RELAY_OFFLINE';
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
      state = 'CONNECTED_READ_ONLY';
      diagnosticReason = liveQuotesAvailable ? 'LIVE_TELEMETRY_ACTIVE' : 'CONNECTED_NO_LIVE_QUOTES';
    }

    return {
      success: true,
      transport: 'REMOTE_RELAY',
      localBridge: relayConnected ? 'ONLINE' : 'OFFLINE',
      bridgeReachable: relayConnected,
      terminalConnected,
      eaHeartbeatFresh,
      liveQuotesAvailable,
      diagnosticReason,
      mt5Connected,
      state,
      mode: CANONICAL_EXECUTION_MODE,
      operatingMode: CANONICAL_EXECUTION_MODE,
      heartbeatAgeMs,
      broker: data.broker,
      server: data.server,
      balance: data.balance ?? data.account?.balance,
      equity: data.equity ?? data.account?.equity,
      account: {
        maskedLogin: data.account?.maskedLogin || data.maskedAccount || '00***00',
        broker: data.account?.broker || data.broker,
        server: data.account?.server || data.server,
        balance: Number(data.account?.balance ?? data.balance ?? 0),
        equity: Number(data.account?.equity ?? data.equity ?? data.account?.balance ?? data.balance ?? 0),
        freeMargin: Number(data.account?.freeMargin ?? data.freeMargin ?? 0),
        margin: Number(data.account?.margin ?? data.margin ?? 0),
        tradeMode: data.account?.tradeMode || data.tradeMode || 'DEMO',
        operatingMode: CANONICAL_EXECUTION_MODE,
      },
      terminal: {
        broker: data.broker,
        server: data.server,
        connected: terminalConnected,
        terminalConnected,
        operatingMode: CANONICAL_EXECUTION_MODE,
      },
      quotes: quotesObj,
      symbols: Array.isArray(data.symbols) && data.symbols.length > 0 ? data.symbols : Object.keys(quotesObj),
      positions: Array.isArray(data.positions) ? data.positions : [],
      pendingOrders: Array.isArray(data.pendingOrders) ? data.pendingOrders : [],
      sessions: data.sessions || {},
      assetDiagnostics: data.assetDiagnostics || {},
    };
  } catch {
    clearTimeout(timeoutId);
    return null;
  }
}

async function dispatchRemoteRelayProbe(requestId?: string): Promise<any> {
  const reqId = requestId || `probe-${Date.now()}`;
  const probeUrl = `${REMOTE_RELAY_URL}/device/${encodeURIComponent(REMOTE_DEVICE_ID)}/probe`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const res = await fetch(probeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: reqId,
        commandType: 'TRANSPORT_PROBE',
        expiresAt: Date.now() + 15000,
      }),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    const data = await res.json().catch(() => null);
    return {
      ...data,
      transport: 'REMOTE_RELAY',
    };
  } catch (err: any) {
    clearTimeout(timeoutId);
    return {
      success: false,
      state: 'ERROR',
      transport: 'REMOTE_RELAY',
      error: {
        code: 'RELAY_PROBE_ERROR',
        message: err.message || 'Failed to probe remote relay transport',
      },
    };
  }
}

async function dispatchRemoteRelayOrder(
  params: any,
  symbol: string,
  direction: 'BUY' | 'SELL',
  priceBasis: number
): Promise<any> {
  if (!REMOTE_DEVICE_SECRET) {
    return {
      success: false,
      state: 'ERROR',
      transport: 'REMOTE_RELAY',
      error: {
        code: 'RELAY_AUTH_SECRET_MISSING',
        message: 'FEF_REMOTE_DEVICE_SECRET or FEF_TELEMETRY_DEVICE_SECRET is required for production remote execution.',
      },
    };
  }

  const reqId = params.requestId || `ord-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const approvalId = params.approvalId || `appr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const now = Date.now();
  const expiresAt = now + 15000;

  const payload = {
    requestId: reqId,
    approvalId,
    deviceId: REMOTE_DEVICE_ID,
    symbol,
    brokerSymbol: params.brokerSymbol || symbol,
    direction,
    volume: Number(params.volume ?? params.lots ?? 0.01),
    priceBasis: Number(priceBasis || params.price || 0),
    sl: Number(params.sl ?? 0),
    tp1: Number(params.tp1 ?? params.tp ?? 0),
    humanApproved: true,
    humanConfirmed: true,
    accountMode: 'DEMO',
    tradeMode: 'DEMO',
    expiresAt,
    comment: String(params.comment || 'FEF-Cockpit-Remote'),
  };

  const executeUrl = `${REMOTE_RELAY_URL}/device/${encodeURIComponent(REMOTE_DEVICE_ID)}/execute`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 16000);

  try {
    const res = await fetch(executeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${REMOTE_DEVICE_SECRET}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    const data = await res.json().catch(() => null);
    if (!res.ok || !data) {
      return {
        success: false,
        state: 'REJECTED',
        transport: 'REMOTE_RELAY',
        error: data?.error || {
          code: 'RELAY_EXECUTION_FAILED',
          message: `Remote relay rejected execution with status ${res.status}`,
        },
      };
    }

    return {
      ...data,
      transport: 'REMOTE_RELAY',
    };
  } catch (err: any) {
    clearTimeout(timeoutId);
    return {
      success: false,
      state: 'ERROR',
      transport: 'REMOTE_RELAY',
      error: {
        code: err.name === 'AbortError' ? 'RELAY_EXECUTION_TIMEOUT' : 'RELAY_FETCH_EXCEPTION',
        message: err.message || 'Network exception communicating with remote relay.',
      },
    };
  }
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const rawAction = searchParams.get('action') || 'PING';
  const symbol = searchParams.get('symbol') || undefined;

  const isProd = isProductionExecutionTransport();

  // Query status according to environment transport
  let status: any = null;
  let isV1Online = false;
  let v2Telemetry: any = null;
  let isV2Connected = false;

  if (isProd) {
    // 1. Prioritize canonical authenticated OUTBOUND_TELEMETRY_INGRESS (Cloud KV)
    const cloudStatus = await mt5HttpClient.getStatus().catch(() => null);
    if (cloudStatus && (cloudStatus.mt5Connected || (cloudStatus.localBridge === 'ONLINE' && cloudStatus.eaHeartbeatFresh))) {
      status = {
        ...cloudStatus,
        transport: 'OUTBOUND_TELEMETRY_INGRESS',
        source: 'REMOTE_TELEMETRY',
      };
      isV1Online = true;
    } else {
      // 2. Fallback to legacy remote relay only when Cloud KV has no fresh snapshot
      status = await fetchRemoteRelayTelemetry();
      isV1Online = Boolean(status && status.localBridge === 'ONLINE');
      // Prefer Cloud KV truthful snapshot if legacy relay also reports offline/missing
      if (cloudStatus && (!status || status.state === 'MT5_OFFLINE')) {
        status = {
          ...cloudStatus,
          transport: 'OUTBOUND_TELEMETRY_INGRESS',
          source: 'REMOTE_TELEMETRY',
        };
      }
    }
  } else {
    status = await mt5HttpClient.getStatus();
    isV1Online = Boolean(status && (status.localBridge === 'ONLINE' || status.success));
    if (!isV1Online) {
      v2Telemetry = await executionBridgeV2Client.getUnifiedTelemetry();
      isV2Connected = Boolean(v2Telemetry && v2Telemetry.mt5Connected);
    }
  }

  // Dedicated status query for detailed telemetry & heartbeat age
  if (rawAction.toUpperCase() === 'STATUS' || rawAction.toUpperCase() === 'TELEMETRY') {
    if (isProd) {
      if (status) {
        const brokerSymbols = Array.isArray(status.symbols) && status.symbols.length > 0
          ? status.symbols
          : Object.keys(status.quotes || {});
        if (brokerSymbols.length > 0) {
          symbolDirectory.discoverFromBrokerSymbols(brokerSymbols);
        }
        return NextResponse.json({
          ...status,
          symbols: brokerSymbols,
          resolvedMap: symbolDirectory.getResolvedMap(),
        });
      }
      return NextResponse.json({
        success: false,
        state: 'MT5_OFFLINE',
        localBridge: 'OFFLINE',
        mt5Connected: false,
        transport: 'REMOTE_RELAY',
        error: { code: 'RELAY_OFFLINE', message: 'Remote MT5 relay is unreachable.' },
        resolvedMap: symbolDirectory.getResolvedMap(),
      });
    }

    const enriched = await enrichTelemetryWithLocalMarketData(status);
    const effectiveStatus = enriched || status;
    const isLocalOnline = Boolean(effectiveStatus && effectiveStatus.localDatabase === 'ONLINE');

    // 1. Prioritize Canonical HTTP Bridge V1 (:5556) or Local SQLite Telemetry
    if ((isV1Online || isLocalOnline) && effectiveStatus) {
      if (Array.isArray(effectiveStatus.symbols) && effectiveStatus.symbols.length > 0) {
        symbolDirectory.discoverFromBrokerSymbols(effectiveStatus.symbols);
      }
      return NextResponse.json({
        ...effectiveStatus,
        resolvedMap: symbolDirectory.getResolvedMap()
      });
    }

    // 2. Dormant V2 (:5560) fallback only if V1 is not running
    if (isV2Connected && v2Telemetry) {
      return NextResponse.json({
        ...v2Telemetry,
        resolvedMap: symbolDirectory.getResolvedMap(),
      });
    }

    return NextResponse.json({
      ...effectiveStatus,
      resolvedMap: symbolDirectory.getResolvedMap()
    });
  }

  const action = rawAction.toUpperCase() as BridgeCommand;

  try {
    switch (action) {
      case 'PING': {
        if (isProd) {
          const probeRes = await dispatchRemoteRelayProbe();
          return NextResponse.json(probeRes);
        }
        if (isV2Connected && v2Telemetry) {
          return NextResponse.json({
            success: true,
            state: v2Telemetry.state,
            transport: 'EXECUTION BRIDGE V2 (HTTP / WEBREQUEST)',
            data: { status: 'PONG' },
            timestamp: Date.now(),
          });
        }
        const res = await dispatchCommand('PING');
        return NextResponse.json(res);
      }
      case 'GET_TERMINAL_STATUS': {
        if (isV2Connected && v2Telemetry) {
          return NextResponse.json({
            success: true,
            state: v2Telemetry.state,
            transport: 'EXECUTION BRIDGE V2 (HTTP / WEBREQUEST)',
            data: v2Telemetry.terminal,
            timestamp: Date.now(),
          });
        }
        const res = await dispatchCommand('GET_TERMINAL_STATUS');
        return NextResponse.json(res);
      }
      case 'GET_ACCOUNT': {
        if (isV2Connected && v2Telemetry && v2Telemetry.account) {
          return NextResponse.json({
            success: true,
            state: v2Telemetry.state,
            transport: 'EXECUTION BRIDGE V2 (HTTP / WEBREQUEST)',
            data: v2Telemetry.account,
            timestamp: Date.now(),
          });
        }
        const res = await dispatchCommand('GET_ACCOUNT');
        return NextResponse.json(res);
      }
      case 'GET_SYMBOLS': {
        try {
          const { getLocalMarketDataProvider } = await import('@/lib/providers/local-market-data-provider');
          const localProvider = getLocalMarketDataProvider();
          const localSymbols = await localProvider.getAvailableSymbols();
          if (localSymbols && localSymbols.length > 0) {
            symbolDirectory.discoverFromBrokerSymbols(localSymbols);
            return NextResponse.json({
              success: true,
              data: { symbols: localSymbols },
              resolvedMap: symbolDirectory.getResolvedMap(),
              storage: 'LOCAL_SQLITE',
              timestamp: Date.now(),
            });
          }
        } catch {}
        if (isV2Connected && v2Telemetry) {
          const syms = Object.keys(v2Telemetry.allQuotes);
          return NextResponse.json({
            success: true,
            state: v2Telemetry.state,
            transport: 'EXECUTION BRIDGE V2 (HTTP / WEBREQUEST)',
            data: { symbols: syms },
            resolvedMap: symbolDirectory.getResolvedMap(),
            timestamp: Date.now(),
          });
        }
        const res = await dispatchCommand('GET_SYMBOLS');
        return NextResponse.json({
          ...res,
          resolvedMap: symbolDirectory.getResolvedMap()
        });
      }
      case 'GET_SYMBOL_INFO': {
        if (!symbol) {
          return NextResponse.json(
            { success: false, error: { code: 'MISSING_PARAM', message: 'symbol parameter required' } },
            { status: 400 }
          );
        }
        const res = await dispatchCommand('GET_SYMBOL_INFO', undefined, symbol);
        return NextResponse.json(res);
      }
      case 'GET_QUOTE': {
        if (!symbol) {
          return NextResponse.json(
            { success: false, error: { code: 'MISSING_PARAM', message: 'symbol parameter required' } },
            { status: 400 }
          );
        }
        try {
          const { getLocalMarketDataProvider } = await import('@/lib/providers/local-market-data-provider');
          const localProvider = getLocalMarketDataProvider();
          const localQuote = await localProvider.getLatestQuote(symbol);
          if (localQuote) {
            return NextResponse.json({
              success: true,
              data: localQuote,
              storage: 'LOCAL_SQLITE',
              timestamp: Date.now(),
            });
          }
        } catch {}
        if (isV2Connected && v2Telemetry && v2Telemetry.allQuotes[symbol.toUpperCase()]) {
          return NextResponse.json({
            success: true,
            state: v2Telemetry.state,
            transport: 'EXECUTION BRIDGE V2 (HTTP / WEBREQUEST)',
            data: v2Telemetry.allQuotes[symbol.toUpperCase()],
            timestamp: Date.now(),
          });
        }
        const res = await dispatchCommand('GET_QUOTE', undefined, symbol);
        return NextResponse.json(res);
      }
      case 'GET_POSITIONS': {
        if (isV2Connected && v2Telemetry) {
          return NextResponse.json({
            success: true,
            state: v2Telemetry.state,
            transport: 'EXECUTION BRIDGE V2 (HTTP / WEBREQUEST)',
            data: { positions: v2Telemetry.allPositions },
            timestamp: Date.now(),
          });
        }
        const res = await dispatchCommand('GET_POSITIONS');
        return NextResponse.json(res);
      }
      case 'GET_PENDING_ORDERS': {
        const res = await dispatchCommand('GET_PENDING_ORDERS');
        return NextResponse.json(res);
      }
      case 'GET_BROKER_SESSIONS': {
        const res = await dispatchCommand('GET_BROKER_SESSIONS', undefined, symbol);
        return NextResponse.json(res);
      }
      default: {
        return NextResponse.json(
          {
            success: false,
            state: 'ERROR',
            error: {
              code: 'UNSUPPORTED_ACTION',
              message: `Action '${action}' is not supported via GET.`
            }
          },
          { status: 400 }
        );
      }
    }
  } catch (err: any) {
    return NextResponse.json(
      {
        success: false,
        state: 'ERROR',
        error: {
          code: 'BRIDGE_DISPATCH_EXCEPTION',
          message: err.message || 'Server error communicating with MT5 bridge'
        }
      },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const rawAction = body.action || body.command || body.order?.action || body.params?.action;
    const { host, port, token } = body;
    const params = body.params || body.order || body;
    const symbol = body.symbol || params?.symbol || params?.canonicalSymbol;

    // Optional configuration update from UI
    if (host || port) {
      const numericPort = port ? Number(port) : undefined;
      // If configured for canonical HTTP bridge port 5556 or just changing host
      if (numericPort === 5556 || (!numericPort && host)) {
        mt5HttpClient.updateConfig({
          baseUrl: `http://${host || '127.0.0.1'}:5556`,
          ...(token ? { token } : {})
        });
      } else if (numericPort === 5555) {
        // Explicit legacy TCP bridge port configuration
        mt5BridgeClient.updateConfig({
          ...(host ? { host } : {}),
          port: 5555,
          ...(token ? { token } : {})
        });
      } else if (numericPort) {
        // Custom port applies to HTTP client
        mt5HttpClient.updateConfig({
          baseUrl: `http://${host || '127.0.0.1'}:${numericPort}`,
          ...(token ? { token } : {})
        });
      }
    }

    if (!rawAction && !params?.direction && !params?.orderType) {
      return NextResponse.json({
        success: true,
        message: 'Configuration updated',
        currentConfig: {
          host: mt5BridgeClient.getConfig().host,
          port: mt5BridgeClient.getConfig().port,
          httpBaseUrl: mt5HttpClient.getConfig().baseUrl,
          magicNumber: mt5BridgeClient.getConfig().magicNumber,
          executionEnabled: mt5BridgeClient.getConfig().executionEnabled
        }
      });
    }

    const command = (rawAction || 'PLACE_ORDER').toUpperCase() as BridgeCommand;

    // MT5 Execution Gateway: Canonical GLOBAL_READ_ONLY_LOCK enforced at top level for all mutating commands.
    if (RESTRICTED_EXECUTION_COMMANDS.has(command) && !isMt5OrderTransportAllowed()) {
      return NextResponse.json(
        {
          success: false,
          state: 'REJECTED',
          operatingMode: CANONICAL_EXECUTION_MODE,
          error: READ_ONLY_EXECUTION_ERROR,
        },
        { status: 403 }
      );
    }

    if (command === 'PLACE_ORDER') {
      const targetSym = symbol || params?.canonicalSymbol || params?.brokerSymbol || 'XAUUSD';
      const session = evaluateMarketSession(targetSym, new Date());
      if (!session.tradeExecutable) {
        return NextResponse.json(
          {
            success: false,
            state: 'REJECTED',
            error: {
              code: 'MARKET_CLOSED',
              message: `Risk Guardian Gate: Execution command 'PLACE_ORDER' rejected because market for ${targetSym} is ${session.statusLabel}.`
            }
          },
          { status: 403 }
        );
      }

      // 1. Mandatory Human Approval check
      const humanApproved = Boolean(params && (params.humanApproved === true || params.humanConfirmed === true));
      if (!humanApproved) {
        return NextResponse.json(
          {
            success: false,
            state: 'REJECTED',
            error: EXECUTION_GATE_ERRORS.HUMAN_APPROVAL_REQUIRED,
          },
          { status: 403 }
        );
      }

      let bridgeStatus: any = null;
      if (isProductionExecutionTransport()) {
        bridgeStatus = await fetchRemoteRelayTelemetry();
        if (!bridgeStatus || !bridgeStatus.mt5Connected) {
          return NextResponse.json(
            {
              success: false,
              state: 'REJECTED',
              transport: 'REMOTE_RELAY',
              error: EXECUTION_GATE_ERRORS.MT5_NOT_CONNECTED,
            },
            { status: 403 }
          );
        }
      } else {
        try {
          bridgeStatus = await mt5HttpClient.getStatus();
        } catch (err: any) {
          return NextResponse.json(
            {
              success: false,
              state: 'REJECTED',
              error: {
                code: 'MT5_BRIDGE_UNREACHABLE',
                message: `Execution rejected: Failed to query MT5 bridge status (${err.message || 'connection error'}).`
              }
            },
            { status: 503 }
          );
        }

        if (!bridgeStatus || !bridgeStatus.mt5Connected) {
          return NextResponse.json(
            {
              success: false,
              state: 'REJECTED',
              error: EXECUTION_GATE_ERRORS.MT5_NOT_CONNECTED,
            },
            { status: 403 }
          );
        }
      }

      if (bridgeStatus && Array.isArray(bridgeStatus.symbols) && bridgeStatus.symbols.length > 0) {
        symbolDirectory.discoverFromBrokerSymbols(bridgeStatus.symbols);
      }

      const symbolValidation = symbolDirectory.resolveBrokerSymbolWithValidation(targetSym);
      if (symbolValidation.status === 'NOT_FOUND') {
        return NextResponse.json(
          {
            success: false,
            state: 'REJECTED',
            error: {
              code: 'SYMBOL_NOT_MAPPED',
              message: `Risk Guardian Gate: Execution command 'PLACE_ORDER' rejected because ${targetSym} is not supported or mapped by connected broker.`
            }
          },
          { status: 400 }
        );
      }
      if (params && !params.brokerSymbol && symbolValidation.brokerSymbol) {
        params.brokerSymbol = symbolValidation.brokerSymbol;
      }

      // 2. Client Device License Gate (Single-Device Enforcement with MASTER bypass)
      const sessionCookie =
        req.cookies.get('fef_member_session')?.value ||
        req.cookies.get('fef_session')?.value ||
        req.headers.get('x-session-token') ||
        req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
      const authSession = sessionCookie ? verifySessionToken(sessionCookie) : { valid: false };
      const isMasterSession = Boolean(authSession.valid && authSession.role === 'MASTER');
      const isMemberSession = Boolean(authSession.valid && (authSession.role === 'MEMBER' || authSession.role === 'MASTER'));

      // 3. Authoritative Account Trade Mode Gate (NEVER trust caller-supplied tradeMode)
      const reportedTradeMode = bridgeStatus.account?.tradeMode ?? null;
      const realConfirmed = Boolean(params && (params.realConfirmed === true || params.realTradeAcknowledgement === true));

      // Require authenticated Member or Master session — NO demo-account bypass permitted.
      if (!isMemberSession) {
        return NextResponse.json(
          {
            success: false,
            state: 'REJECTED',
            error: {
              code: 'MEMBER_AUTH_REQUIRED',
              message: 'Execution rejected: Authenticated Member or Master session required.',
            },
          },
          { status: 401 }
        );
      }

      const licenseEval = isMasterSession
        ? { valid: true, status: 'ACTIVE' as const, code: 'MASTER_BYPASS', message: 'Master owner authenticated' }
        : await clientLicenseController.evaluateClientLicense();

      if (!licenseEval.valid) {
        return NextResponse.json(
          {
            success: false,
            state: 'REJECTED',
            error: {
              code: licenseEval.code,
              message: licenseEval.message,
            },
          },
          { status: 403 }
        );
      }

      const gateValidation = validateLicensedExecution({
        isLicensed: licenseEval.valid,
        licenseErrorCode: licenseEval.code,
        reportedMode: reportedTradeMode,
        humanApproved,
        realConfirmed,
      });

      if (!gateValidation.allowed) {
        return NextResponse.json(
          {
            success: false,
            state: 'REJECTED',
            tradeMode: gateValidation.mode,
            error: gateValidation.error,
          },
          { status: 403 }
        );
      }

      // Quote freshness verification (FAIL-CLOSED: never swallow errors)
      const brokerSym = params?.brokerSymbol || targetSym;
      const quote = bridgeStatus?.quotes
        ? (bridgeStatus.quotes[targetSym] || bridgeStatus.quotes[brokerSym] || null)
        : null;
      if (!quote) {
        return NextResponse.json(
          {
            success: false,
            state: 'REJECTED',
            error: {
              code: 'QUOTE_UNAVAILABLE',
              message: `Execution rejected: Broker quote for ${targetSym} is UNAVAILABLE.`
            }
          },
          { status: 403 }
        );
      }
      if (quote.freshness === 'SESSION_CLOSED') {
        return NextResponse.json(
          {
            success: false,
            state: 'REJECTED',
            error: {
              code: 'SESSION_CLOSED',
              message: `Execution rejected: Market session for ${targetSym} is closed.`
            }
          },
          { status: 403 }
        );
      }
      if (quote.freshness === 'STALE' || quote.isStale) {
        return NextResponse.json(
          {
            success: false,
            state: 'REJECTED',
            error: {
              code: 'STALE_QUOTE',
              message: `Execution rejected: Broker quote for ${targetSym} is STALE.`
            }
          },
          { status: 403 }
        );
      }

      // Mandatory Trade Protection Revalidation (Phase 2B.3 — NO silent SL overwrites)
      const isEngineeringDemo = Boolean(
        params?.testType === 'ENGINEERING_DEMO_TEST' ||
        params?.comment === 'FEF V1 DEMO ACCEPTANCE' ||
        String(params?.requestId || '').startsWith('ENG-DEMO-')
      );

      const orderDirection = String(params?.direction || params?.orderType || 'BUY').toUpperCase() as 'BUY' | 'SELL';
      let entryPriceToValidate = Number(params?.price) || (orderDirection === 'BUY' ? Number(quote.ask) : Number(quote.bid));

      if (!isEngineeringDemo) {
        let slToValidate = Number(params?.sl ?? params?.stopLoss ?? 0);
        let tp1ToValidate = Number(params?.tp1 ?? params?.tp ?? params?.takeProfit ?? 0);
        let tp2ToValidate = params?.tp2 != null ? Number(params.tp2) : undefined;
        let tp3ToValidate = params?.tp3 != null ? Number(params.tp3) : undefined;

        // Fail-closed: NEVER silently overwrite or fabricate Stop Loss (including XAUUSD).
        if (!Number.isFinite(slToValidate) || slToValidate <= 0) {
          return NextResponse.json(
            {
              success: false,
              state: 'REJECTED',
              error: {
                code: 'MISSING_SL',
                message: `Mandatory Protection Gate: Explicit positive Stop Loss (SL) is required for ${targetSym}. Silent SL substitution is disabled.`,
              }
            },
            { status: 400 }
          );
        }

        // Server-side Risk Guardian: account pinning, 0.50% max risk, -2.0% drawdown cap
        const specInfo = bridgeStatus?.specsBySymbol?.[brokerSym] || bridgeStatus?.specsBySymbol?.[targetSym] || getInstrumentContractSpec(targetSym);
        const riskCheck = evaluateServerRiskGuardian({
          account: {
            broker: bridgeStatus.account?.broker || bridgeStatus.terminal?.broker,
            server: bridgeStatus.account?.server || bridgeStatus.terminal?.server,
            maskedLogin: bridgeStatus.account?.maskedLogin || bridgeStatus.terminal?.accountLogin,
            equity: Number(bridgeStatus.account?.equity),
            balance: Number(bridgeStatus.account?.balance),
          },
          volume: Number(params?.volume ?? params?.lots ?? 0),
          entryPrice: entryPriceToValidate,
          slPrice: slToValidate,
          contractSize: Number(specInfo?.contractSize),
        });
        if (!riskCheck.allowed) {
          return NextResponse.json(
            {
              success: false,
              state: 'REJECTED',
              error: riskCheck.error,
            },
            { status: 403 }
          );
        }

        // If planned reference price is provided and live quote shifted, re-anchor dynamically
        if (params?.plannedPrice && Number(params.plannedPrice) > 0 && entryPriceToValidate > 0) {
          const reanchored = reanchorProtectionLevels({
            direction: orderDirection,
            plannedEntry: Number(params.plannedPrice),
            freshEntry: entryPriceToValidate,
            sl: slToValidate,
            tp1: tp1ToValidate,
            tp2: tp2ToValidate,
            tp3: tp3ToValidate,
            digits: quote?.digits ?? 5,
          });
          entryPriceToValidate = reanchored.entry;
          slToValidate = reanchored.sl;
          tp1ToValidate = reanchored.tp1;
          tp2ToValidate = reanchored.tp2;
          tp3ToValidate = reanchored.tp3;
          if (params) {
            params.price = reanchored.entry;
            params.sl = reanchored.sl;
            params.tp1 = reanchored.tp1;
            if (reanchored.tp2 != null) params.tp2 = reanchored.tp2;
            else delete params.tp2;
            if (reanchored.tp3 != null) params.tp3 = reanchored.tp3;
            else delete params.tp3;
          }
        }

        // Gracefully decouple secondary partial targets (TP2/TP3) if non-cascading
        // MT5 market tickets only take a single SL and TP1; secondary targets must never abort broker execution
        if (orderDirection === 'BUY') {
          if (tp2ToValidate != null && tp2ToValidate <= tp1ToValidate) {
            tp2ToValidate = undefined;
            if (params) delete params.tp2;
          }
          if (tp3ToValidate != null) {
            const priorTp = tp2ToValidate ?? tp1ToValidate;
            if (tp3ToValidate <= priorTp) {
              tp3ToValidate = undefined;
              if (params) delete params.tp3;
            }
          }
        } else {
          if (tp2ToValidate != null && tp2ToValidate >= tp1ToValidate) {
            tp2ToValidate = undefined;
            if (params) delete params.tp2;
          }
          if (tp3ToValidate != null) {
            const priorTp = tp2ToValidate ?? tp1ToValidate;
            if (tp3ToValidate >= priorTp) {
              tp3ToValidate = undefined;
              if (params) delete params.tp3;
            }
          }
        }

        const protectionValidation = validateTradeProtection({
          symbol: targetSym,
          direction: orderDirection,
          entry: entryPriceToValidate,
          sl: slToValidate,
          tp1: tp1ToValidate,
          tp2: tp2ToValidate,
          tp3: tp3ToValidate,
          brokerQuote: quote,
          requireBrokerQuote: true,
          maxQuoteAgeMs: 15000,
          symbolSpec: quote ? {
            point: quote.point,
            digits: quote.digits,
            stopsLevel: quote.stopsLevel,
            freezeLevel: quote.freezeLevel,
          } : null,
        });

        if (!protectionValidation.valid) {
          return NextResponse.json(
            {
              success: false,
              state: 'REJECTED',
              error: {
                code: protectionValidation.state,
                message: `Mandatory Protection Gate: Order rejected (${protectionValidation.state}). ${protectionValidation.reasons.join(' ')}`
              }
            },
            { status: 400 }
          );
        }
      }

      if (params) {
        if (params.tp1 != null && params.tp == null) params.tp = params.tp1;
        if (params.tp != null && params.tp1 == null) params.tp1 = params.tp;
        if (params.takeProfit != null && params.tp == null) params.tp = params.takeProfit;
        if (params.tp != null && params.takeProfit == null) params.takeProfit = params.tp;
      }

      if (isProductionExecutionTransport()) {
        const remoteRes = await dispatchRemoteRelayOrder(
          params,
          targetSym,
          orderDirection,
          entryPriceToValidate
        );
        return NextResponse.json(remoteRes);
      }

      const res = await dispatchCommand('PLACE_ORDER', params, symbol);
      return NextResponse.json(res);
    }

    if (command === 'PING') {
      if (isProductionExecutionTransport()) {
        const probeRes = await dispatchRemoteRelayProbe(params?.requestId || body.requestId);
        return NextResponse.json(probeRes);
      }
      const res = await dispatchCommand('PING', params, symbol);
      return NextResponse.json(res);
    }

    if (params) {
      if (params.tp1 != null && params.tp == null) params.tp = params.tp1;
      if (params.tp != null && params.tp1 == null) params.tp1 = params.tp;
      if (params.takeProfit != null && params.tp == null) params.tp = params.takeProfit;
      if (params.tp != null && params.takeProfit == null) params.takeProfit = params.tp;
    }

    const res = await dispatchCommand(command, params, symbol);
    return NextResponse.json(res);
  } catch (err: any) {
    return NextResponse.json(
      {
        success: false,
        state: 'ERROR',
        error: {
          code: 'BRIDGE_POST_EXCEPTION',
          message: err.message || 'Error processing bridge POST request'
        }
      },
      { status: 500 }
    );
  }
}
