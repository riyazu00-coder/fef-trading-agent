/**
 * FEF TRADING SOLUTIONS — HTTP / WEBREQUEST MT5 BRIDGE CLIENT
 * 
 * Communicates with the local Node HTTP Bridge service (127.0.0.1:5556).
 * Queries aggregated push telemetry from FEF_HTTP_Bridge.mq5.
 * Distinguishes LOCAL HTTP BRIDGE LATENCY from MT5 HEARTBEAT AGE.
 * Defense-in-depth: Rejects all mutating commands with READ_ONLY_LOCK_ACTIVE.
 */

import fs from 'fs';
import path from 'path';
import {
  BridgeCommand,
  BridgeConnectionState,
  BridgeResponsePayload,
  RESTRICTED_EXECUTION_COMMANDS,
  MT5TerminalStatus,
  MT5AccountInfo,
  MT5QuoteData,
  MT5PositionItem,
  MT5PendingOrderItem,
  MT5BrokerSessionInfo,
  DemoOrderPayload,
  DemoExecutionResult
} from './mt5-bridge-protocol';
import { symbolDirectory } from './symbol-mapper';
import { READ_ONLY_EXECUTION_ERROR, CANONICAL_EXECUTION_MODE, isMt5OrderTransportAllowed } from '../execution/execution-policy';
import { ConnectivityState, HEARTBEAT_FRESH_THRESHOLD_MS, HEARTBEAT_WARNING_THRESHOLD_MS, HEARTBEAT_EXPIRED_THRESHOLD_MS } from './connectivity-policy';
import { telemetryRepository } from '../telemetry/telemetry-repository';
import { RETIRED_UNIVERSAL_TOKEN, getIdentityFilePath } from './device-identity';

export interface MT5HttpClientConfig {
  baseUrl: string;
  token: string;
  timeoutMs: number;
  magicNumber: number;
}

export const DEFAULT_HTTP_BRIDGE_CONFIG: MT5HttpClientConfig = {
  baseUrl: 'http://127.0.0.1:5556',
  token: (process.env.FEF_BRIDGE_TOKEN || '').trim(),
  timeoutMs: 2000,
  magicNumber: 8882026,
};

export class MT5HttpClient {
  private config: MT5HttpClientConfig;

  constructor(config?: Partial<MT5HttpClientConfig>) {
    this.config = { ...DEFAULT_HTTP_BRIDGE_CONFIG, ...config };
  }

  public getConfig(): MT5HttpClientConfig {
    return { ...this.config };
  }

  public updateConfig(config: Partial<MT5HttpClientConfig>): void {
    this.config = { ...this.config, ...config };
  }

  /**
   * Resolves the active local bridge authentication token without ever creating
   * credentials as a side effect, logging token contents, or accepting empty/retired tokens.
   * Precedence:
   * 1. Explicit client config token (if non-empty and not retired)
   * 2. process.env.FEF_BRIDGE_TOKEN (if non-empty and not retired)
   * 3. .env.local FEF_BRIDGE_TOKEN (if non-empty and not retired)
   * 4. Existing secure device-identity.json ($HOME/.fef/ or .bridge-runtime/)
   */
  private resolveBridgeToken(): string | null {
    const isValidToken = (candidate: string | undefined | null): candidate is string => {
      if (typeof candidate !== 'string') return false;
      const trimmed = candidate.trim();
      return trimmed.length >= 32 && trimmed !== RETIRED_UNIVERSAL_TOKEN;
    };

    if (isValidToken(this.config.token)) {
      return this.config.token.trim();
    }

    const envToken = (process.env.FEF_BRIDGE_TOKEN || '').trim();
    if (isValidToken(envToken)) {
      return envToken;
    }

    try {
      const envLocalPath = path.resolve(process.cwd(), '.env.local');
      if (fs.existsSync(envLocalPath)) {
        const content = fs.readFileSync(envLocalPath, 'utf8');
        const match = content.match(/FEF_BRIDGE_TOKEN=["']?([^"'\r\n]+)["']?/);
        if (match && isValidToken(match[1])) {
          return match[1].trim();
        }
      }
    } catch {
      // Fail closed on read errors
    }

    const candidatePaths = [
      getIdentityFilePath(),
      path.resolve(process.cwd(), '.bridge-runtime', 'device-identity.json'),
    ];
    const seen = new Set<string>();

    for (const filePath of candidatePaths) {
      const normalized = path.resolve(filePath);
      if (seen.has(normalized)) continue;
      seen.add(normalized);

      try {
        if (!fs.existsSync(normalized)) continue;
        const parsed = JSON.parse(fs.readFileSync(normalized, 'utf8'));
        if (parsed && isValidToken(parsed.bridgeToken)) {
          return parsed.bridgeToken.trim();
        }
      } catch {
        // Ignore unreadable/corrupt identity file and continue fail-closed
      }
    }

    return null;
  }

  /**
   * Execute a command via POST /api/command to the HTTP Bridge service
   */
  public async sendCommand<T = any>(
    command: BridgeCommand,
    params?: Record<string, any>,
    symbol?: string
  ): Promise<BridgeResponsePayload<T>> {
    // 1. Reject live execution and unauthorized mutating commands if order transport is locked
    if (RESTRICTED_EXECUTION_COMMANDS.has(command) && !isMt5OrderTransportAllowed()) {
      return {
        reqId: `req-${Date.now()}`,
        command,
        success: false,
        state: 'CONNECTED_READ_ONLY',
        error: {
          code: READ_ONLY_EXECUTION_ERROR.code,
          message: `${READ_ONLY_EXECUTION_ERROR.message} Command '${command}' was denied.`
        },
        timestamp: Date.now()
      };
    }

    // 2. Enforce configured local bridge authentication token (fail-closed, no empty/public fallback)
    const activeToken = this.resolveBridgeToken();
    if (!activeToken) {
      return {
        reqId: `req-${Date.now()}`,
        command,
        success: false,
        state: 'AUTH_FAILED',
        error: {
          code: 'BRIDGE_AUTH_NOT_CONFIGURED',
          message: 'Bridge authentication token is missing or invalid. Configure FEF_BRIDGE_TOKEN or provision device-identity.json. Fail-closed.'
        },
        timestamp: Date.now()
      };
    }

    const startTime = Date.now();
    const reqId = `http-cmd-${startTime}`;
    const controller = new AbortController();
    const effectiveTimeout = command === 'PLACE_ORDER' ? Math.max(12000, this.config.timeoutMs) : this.config.timeoutMs;
    const timeout = setTimeout(() => controller.abort(), effectiveTimeout);

    try {
      const res = await fetch(`${this.config.baseUrl}/api/command`, {
        method: 'POST',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${activeToken}`,
          'x-bridge-token': activeToken,
        },
        body: JSON.stringify({
          reqId,
          command,
          symbol,
          params,
          token: activeToken,
        }),
        signal: controller.signal,
      });

      const localLatencyMs = Date.now() - startTime;

      if (!res.ok) {
        return {
          reqId,
          command,
          success: false,
          state: res.status === 401 || res.status === 403 ? 'AUTH_FAILED' : 'ERROR',
          latencyMs: localLatencyMs,
          error: {
            code: `HTTP_${res.status}`,
            message: `HTTP bridge service returned status ${res.status}`
          },
          timestamp: Date.now()
        };
      }

      const json = await res.json();
      return {
        ...json,
        latencyMs: localLatencyMs, // Local HTTP request latency
      };
    } catch (err: any) {
      const localLatencyMs = Date.now() - startTime;
      const isTimeout = err.name === 'AbortError';

      return {
        reqId,
        command,
        success: false,
        state: 'BRIDGE_OFFLINE',
        latencyMs: localLatencyMs,
        error: {
          code: isTimeout ? 'BRIDGE_TIMEOUT' : 'BRIDGE_OFFLINE',
          message: isTimeout
            ? `HTTP bridge request exceeded ${this.config.timeoutMs}ms cap`
            : `Cannot connect to HTTP bridge on ${this.config.baseUrl}`
        },
        timestamp: Date.now()
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Get raw aggregated bridge status
   */
  public async getStatus(): Promise<any> {
    const isVercel = process.env.VERCEL === '1';

    // 1. In Vercel cloud production, NEVER attempt to contact localhost:5556
    if (isVercel || telemetryRepository.isCloudStoreConfigured()) {
      try {
        const hbRecord = await telemetryRepository.getLatestHeartbeat();
        const accRecord = await telemetryRepository.getLatestAccountStatus();

        if (hbRecord) {
          const hb = hbRecord.data;
          const acc = accRecord?.data;
          const capturedTime = Date.parse(hbRecord.capturedAt) || Date.now();
          const heartbeatAgeMs = Math.max(0, Date.now() - capturedTime);

          // Load all persisted broker quotes from the persistent symbol-indexed repository.
          // Returns {} when no quotes are present or all have expired — never invents data.
          const quotesMap = await telemetryRepository.getLatestQuotes();

          // Convert StoredRecord<QuoteItem> map to the quote dict shape expected by
          // MT5TelemetryContext (allQuotes / quotes) and MarketOverviewCard.
          // Each entry retains the fields needed for buildCanonicalFromBrokerQuote().
          const quotesDict: Record<string, {
            symbol: string;
            bid: number;
            ask: number;
            spread: number;
            timestamp: number;
            capturedAt: string;
            receivedAt: string;
            sequence: number;
            deviceId: string;
          }> = {};
          for (const [sym, rec] of Object.entries(quotesMap)) {
            quotesDict[sym] = {
              symbol: rec.data.symbol,
              bid: rec.data.bid,
              ask: rec.data.ask,
              spread: rec.data.spread,
              timestamp: rec.data.timestamp,
              capturedAt: rec.capturedAt,
              receivedAt: rec.receivedAt,
              sequence: rec.sequence,
              deviceId: rec.deviceId,
            };
          }

          // quotesAvailable reflects the number of actually retrievable quote records,
          // not the heartbeat's quotesCount (which could be stale / ahead of stored data).
          const quotesAvailable = Object.keys(quotesDict).length;

          const isFresh = heartbeatAgeMs <= HEARTBEAT_FRESH_THRESHOLD_MS;
          const isDegraded = heartbeatAgeMs > HEARTBEAT_FRESH_THRESHOLD_MS && heartbeatAgeMs <= HEARTBEAT_WARNING_THRESHOLD_MS;
          const isExpired = heartbeatAgeMs > HEARTBEAT_EXPIRED_THRESHOLD_MS;
          const eaHeartbeatFresh = !isExpired;
          const terminalConnected = Boolean(hb.terminalConnected === true && eaHeartbeatFresh);
          const mt5Connected = terminalConnected;
          const liveQuotesAvailable = mt5Connected && Object.values(quotesDict).some(
            (q) => q.bid > 0 && q.ask > 0 && (Date.now() - q.timestamp) <= 30_000
          );

          const connState: BridgeConnectionState = !hb.terminalConnected
            ? 'TERMINAL_DISCONNECTED'
            : isExpired
            ? 'STALE'
            : isDegraded
            ? 'CONNECTED_DEGRADED'
            : 'CONNECTED_READ_ONLY';

          const connectionStatus: ConnectivityState = !hb.terminalConnected
            ? 'OFFLINE'
            : isExpired
            ? 'OFFLINE'
            : isDegraded
            ? 'DEGRADED'
            : 'ONLINE';

          const diagnosticReason = !hb.terminalConnected
            ? 'MT5_TERMINAL_DISCONNECTED'
            : isExpired
            ? 'EA_HEARTBEAT_STALE'
            : !liveQuotesAvailable
            ? 'CONNECTED_NO_LIVE_QUOTES'
            : 'LIVE_TELEMETRY_ACTIVE';

          return {
            success: true,
            transport: 'CLOUD_PERSISTENT_TELEMETRY',
            localBridge: (isExpired && heartbeatAgeMs > 60_000) ? 'OFFLINE' : 'ONLINE',
            bridgeReachable: !(isExpired && heartbeatAgeMs > 60_000),
            terminalConnected,
            eaHeartbeatFresh,
            liveQuotesAvailable,
            diagnosticReason,
            mt5Connected,
            state: connState,
            connectionStatus,
            mode: CANONICAL_EXECUTION_MODE,
            operatingMode: CANONICAL_EXECUTION_MODE,
            heartbeatAgeMs,
            lastHeartbeat: hbRecord.capturedAt,
            heartbeatCount: hbRecord.sequence,
            host: 'cloud-ingress',
            port: 443,
            terminal: {
              build: hb.terminalBuild,
              broker: hb.broker,
              server: hb.server,
              accountLogin: acc?.maskedLogin || '00***00',
              currency: acc?.currency || 'USD',
              magic: hb.magicNumber,
              terminalConnected: hb.terminalConnected,
              operatingMode: hb.operatingMode || 'READ_ONLY',
            },
            account: acc
              ? {
                  maskedLogin: acc.maskedLogin,
                  broker: acc.broker,
                  server: acc.server,
                  currency: acc.currency,
                  tradeMode: acc.tradeMode,
                  balance: acc.balance,
                  equity: acc.equity,
                  margin: acc.margin,
                  freeMargin: acc.freeMargin,
                  marginLevel: acc.marginLevel,
                  leverage: acc.leverage,
                  tradeAllowed: false,
                  terminalBuild: hb.terminalBuild,
                  operatingMode: acc.operatingMode,
                  lastUpdated: Date.parse(accRecord!.capturedAt) || Date.now(),
                }
              : undefined,
            activePositionsCount: 0,
            activeOrdersCount: 0,
            quotesAvailable,
            quotes: quotesDict,
            allQuotes: quotesDict,
            positions: [],
            orders: [],
            sessions: {},
            symbols: Object.keys(quotesDict),
            symbolSpecs: [],
            specsBySymbol: {},
            assetDiagnostics: {},
            journal: [],
            localBridgeLatencyMs: 5,
          };
        }
      } catch (err: any) {
        console.warn('[MT5HttpClient.getStatus] Error reading cloud telemetry:', err?.message);
      }

      // If running on Vercel and no cloud telemetry found, fail closed immediately (DO NOT call localhost)
      if (isVercel) {
        return {
          success: false,
          localBridge: 'OFFLINE',
          mt5Connected: false,
          state: 'BRIDGE_OFFLINE',
          connectionStatus: 'OFFLINE' as ConnectivityState,
          heartbeatAgeMs: null,
          localBridgeLatencyMs: 0,
          error: { code: 'NO_CLOUD_TELEMETRY', message: 'No live telemetry found in cloud persistent store' },
        };
      }
    }

    // 2. Local development: query local HTTP Bridge (:5556) with fail-closed auth
    const activeToken = this.resolveBridgeToken();
    if (!activeToken) {
      return {
        success: false,
        bridgeReachable: false,
        localBridge: 'OFFLINE',
        terminalConnected: false,
        eaHeartbeatFresh: false,
        liveQuotesAvailable: false,
        mt5Connected: false,
        operatingMode: CANONICAL_EXECUTION_MODE,
        state: 'AUTH_FAILED',
        diagnosticReason: 'BRIDGE_AUTH_NOT_CONFIGURED',
        error: {
          code: 'BRIDGE_AUTH_NOT_CONFIGURED',
          message: 'Bridge authentication token is missing or invalid. Configure FEF_BRIDGE_TOKEN or provision device-identity.json.',
        },
        localBridgeLatencyMs: 0,
      };
    }

    const startTime = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const res = await fetch(`${this.config.baseUrl}/api/status`, {
        cache: 'no-store',
        headers: {
          'Authorization': `Bearer ${activeToken}`,
          'x-bridge-token': activeToken,
        },
        signal: controller.signal,
      });

      const localLatencyMs = Date.now() - startTime;

      if (res.ok) {
        const json = await res.json();
        const bridgeReachable = typeof json.bridgeReachable === 'boolean'
          ? json.bridgeReachable
          : json.localBridge === 'ONLINE';
        const eaHeartbeatFresh = typeof json.eaHeartbeatFresh === 'boolean'
          ? json.eaHeartbeatFresh
          : (typeof json.heartbeatAgeMs === 'number' && json.heartbeatAgeMs >= 0 && json.heartbeatAgeMs <= HEARTBEAT_EXPIRED_THRESHOLD_MS);
        const terminalConnected = typeof json.terminalConnected === 'boolean'
          ? Boolean(json.terminalConnected && eaHeartbeatFresh)
          : Boolean(json.terminal?.terminalConnected === true && eaHeartbeatFresh);
        const mt5Connected = Boolean(json.mt5Connected === true && terminalConnected && eaHeartbeatFresh);

        return {
          ...json,
          bridgeReachable,
          terminalConnected,
          eaHeartbeatFresh,
          liveQuotesAvailable: typeof json.liveQuotesAvailable === 'boolean' ? json.liveQuotesAvailable : false,
          mt5Connected,
          operatingMode: CANONICAL_EXECUTION_MODE,
          diagnosticReason: json.diagnosticReason || (!eaHeartbeatFresh ? (json.lastHeartbeat ? 'EA_HEARTBEAT_STALE' : 'NO_EA_HEARTBEAT') : !terminalConnected ? 'MT5_TERMINAL_DISCONNECTED' : 'LIVE_TELEMETRY_ACTIVE'),
          localBridgeLatencyMs: localLatencyMs,
        };
      }
      if (res.status === 401 || res.status === 403) {
        return {
          success: false,
          bridgeReachable: true,
          localBridge: 'ONLINE',
          terminalConnected: false,
          eaHeartbeatFresh: false,
          liveQuotesAvailable: false,
          mt5Connected: false,
          operatingMode: CANONICAL_EXECUTION_MODE,
          state: 'AUTH_FAILED',
          diagnosticReason: 'BRIDGE_AUTH_REJECTED',
          error: {
            code: 'AUTH_FAILED',
            message: `Local bridge rejected authentication (HTTP ${res.status}).`,
          },
          localBridgeLatencyMs: localLatencyMs,
        };
      }
      return {
        success: false,
        bridgeReachable: false,
        localBridge: 'OFFLINE',
        terminalConnected: false,
        eaHeartbeatFresh: false,
        liveQuotesAvailable: false,
        mt5Connected: false,
        operatingMode: CANONICAL_EXECUTION_MODE,
        state: 'BRIDGE_OFFLINE',
        diagnosticReason: `BRIDGE_HTTP_${res.status}`,
        localBridgeLatencyMs: localLatencyMs,
      };
    } catch (err: any) {
      return {
        success: false,
        bridgeReachable: false,
        localBridge: 'OFFLINE',
        terminalConnected: false,
        eaHeartbeatFresh: false,
        liveQuotesAvailable: false,
        mt5Connected: false,
        operatingMode: CANONICAL_EXECUTION_MODE,
        state: 'BRIDGE_OFFLINE',
        diagnosticReason: err?.name === 'AbortError' ? 'BRIDGE_TIMEOUT' : 'BRIDGE_UNREACHABLE',
        localBridgeLatencyMs: Date.now() - startTime,
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  public async ping(): Promise<BridgeResponsePayload<{ status: string }>> {
    return this.sendCommand<{ status: string }>('PING');
  }

  public async getTerminalStatus(): Promise<BridgeResponsePayload<MT5TerminalStatus>> {
    return this.sendCommand<MT5TerminalStatus>('GET_TERMINAL_STATUS');
  }

  public async getAccount(): Promise<BridgeResponsePayload<MT5AccountInfo>> {
    return this.sendCommand<MT5AccountInfo>('GET_ACCOUNT');
  }

  public async getQuote(symbol: string): Promise<BridgeResponsePayload<MT5QuoteData>> {
    const isVercel = process.env.VERCEL === '1';

    // 1. In cloud production or when cloud store is configured, check persistent repository first
    if (isVercel || telemetryRepository.isCloudStoreConfigured()) {
      try {
        const record = await telemetryRepository.getLatestQuote(symbol.toUpperCase());
        if (record) {
          const q = record.data;
          const quoteAgeMs = Math.max(0, Date.now() - q.timestamp);
          const normSym = symbol.toUpperCase();
          return {
            reqId: `cloud-quote-${Date.now()}`,
            command: 'GET_QUOTE',
            success: true,
            state: 'CONNECTED_READ_ONLY',
            data: {
              canonicalSymbol: normSym,
              brokerSymbol: normSym,
              bid: q.bid,
              ask: q.ask,
              spread: q.spread,
              digits: 5,
              point: 0.00001,
              time: new Date(q.timestamp).toISOString(),
              timestamp: q.timestamp,
              isStale: quoteAgeMs > 15000,
              ageMs: quoteAgeMs,
            },
            timestamp: Date.now(),
          };
        }
      } catch (err: any) {
        console.warn('[MT5HttpClient.getQuote] Cloud quote error:', err?.message);
      }

      if (isVercel) {
        return {
          reqId: `cloud-quote-${Date.now()}`,
          command: 'GET_QUOTE',
          success: false,
          state: 'MT5_OFFLINE',
          error: { code: 'QUOTE_UNAVAILABLE', message: `No quote available in cloud store for ${symbol}` },
          timestamp: Date.now(),
        };
      }
    }

    return this.sendCommand<MT5QuoteData>('GET_QUOTE', undefined, symbol);
  }

  public async getPositions(): Promise<BridgeResponsePayload<{ positions: MT5PositionItem[] }>> {
    return this.sendCommand<{ positions: MT5PositionItem[] }>('GET_POSITIONS');
  }

  public async getPendingOrders(): Promise<BridgeResponsePayload<{ orders: MT5PendingOrderItem[] }>> {
    return this.sendCommand<{ orders: MT5PendingOrderItem[] }>('GET_PENDING_ORDERS');
  }

  public async getSymbols(): Promise<BridgeResponsePayload<{ symbols: string[] }>> {
    const res = await this.sendCommand<{ symbols: string[] }>('GET_SYMBOLS');
    if (res.success && res.data?.symbols) {
      symbolDirectory.discoverFromBrokerSymbols(res.data.symbols);
    }
    return res;
  }

  public async getBrokerSessions(symbol?: string): Promise<BridgeResponsePayload<MT5BrokerSessionInfo>> {
    return this.sendCommand<MT5BrokerSessionInfo>('GET_BROKER_SESSIONS', undefined, symbol);
  }

  /**
   * Retrieve verified OHLC candles from persistent cloud telemetry or local bridge.
   * Returns UNAVAILABLE if candles have not yet been pushed for the requested symbol/timeframe.
   */
  public async getCandles(symbol: string, timeframe: string): Promise<{
    success: boolean;
    state: string;
    symbol: string;
    timeframe: string;
    count: number;
    updatedAt?: number;
    ageMs?: number;
    candles: Array<{ timestamp: number; open: number; high: number; low: number; close: number; tickVolume: number }>;
    error?: { code: string; message: string };
  }> {
    const isVercel = process.env.VERCEL === '1';

    // 1. Check persistent cloud telemetry store
    if (isVercel || telemetryRepository.isCloudStoreConfigured()) {
      try {
        const record = await telemetryRepository.getLatestCandles(symbol.toUpperCase(), timeframe.toUpperCase());
        if (record && record.data.candles && record.data.candles.length > 0) {
          const c = record.data;
          const capturedTime = Date.parse(record.capturedAt) || Date.now();
          return {
            success: true,
            state: 'VERIFIED_REAL',
            symbol: c.canonicalSymbol,
            timeframe: c.timeframe,
            count: c.candles.length,
            updatedAt: capturedTime,
            ageMs: Math.max(0, Date.now() - capturedTime),
            candles: c.candles.map((b) => ({
              timestamp: b.timestamp,
              open: b.open,
              high: b.high,
              low: b.low,
              close: b.close,
              tickVolume: b.tickVolume || 0,
            })),
          };
        }
      } catch (err: any) {
        console.warn('[MT5HttpClient.getCandles] Cloud candles error:', err?.message);
      }

      if (isVercel) {
        return {
          success: false,
          state: 'UNAVAILABLE',
          symbol,
          timeframe,
          count: 0,
          candles: [],
          error: { code: 'NO_CLOUD_CANDLES', message: `No verified candles in cloud store for ${symbol} (${timeframe})` },
        };
      }
    }

    // 2. Local development fallback to local HTTP Bridge (fail-closed auth)
    const activeToken = this.resolveBridgeToken();
    if (!activeToken) {
      return {
        success: false,
        state: 'AUTH_FAILED',
        symbol,
        timeframe,
        count: 0,
        candles: [],
        error: {
          code: 'BRIDGE_AUTH_NOT_CONFIGURED',
          message: 'Bridge authentication token is missing or invalid. Fail-closed.',
        },
      };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const res = await fetch(
        `${this.config.baseUrl}/api/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(timeframe)}`,
        {
          cache: 'no-store',
          headers: {
            'Authorization': `Bearer ${activeToken}`,
            'x-bridge-token': activeToken,
          },
          signal: controller.signal,
        }
      );
      if (res.ok) {
        return await res.json();
      }
      return { success: false, state: res.status === 401 || res.status === 403 ? 'AUTH_FAILED' : 'UNAVAILABLE', symbol, timeframe, count: 0, candles: [], error: { code: 'BRIDGE_ERROR', message: `HTTP ${res.status}` } };
    } catch (err: any) {
      return { success: false, state: 'BRIDGE_OFFLINE', symbol, timeframe, count: 0, candles: [], error: { code: err?.name === 'AbortError' ? 'BRIDGE_TIMEOUT' : 'BRIDGE_OFFLINE', message: err?.message || 'Bridge unreachable' } };
    } finally {
      clearTimeout(timeout);
    }
  }

  public async placeDemoOrder(payload: DemoOrderPayload): Promise<BridgeResponsePayload<DemoExecutionResult>> {
    return this.sendCommand<DemoExecutionResult>('PLACE_ORDER', payload as any, payload.brokerSymbol);
  }
}

export const mt5HttpClient = new MT5HttpClient();
