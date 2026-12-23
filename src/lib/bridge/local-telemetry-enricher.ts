/**
 * FEF CORTEX — LOCAL TELEMETRY ENRICHER
 *
 * Enriches MT5 telemetry status with authoritative local SQLite market data
 * for local-first operations.
 */

/**
 * Sanitize telemetry payload to prevent leaking filesystem paths, secrets, or tokens
 */
function sanitizePayload(obj: any): any {
  if (!obj || typeof obj !== 'object') {
    if (typeof obj === 'string' && (obj.startsWith('/Users/') || obj.includes('/.fef/'))) {
      return '[REDACTED_LOCAL_PATH]';
    }
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map(item => sanitizePayload(item));
  }

  const sanitized: Record<string, any> = {};
  const SENSITIVE_KEYS = new Set([
    'token', 'bridgetoken', 'secret', 'devicesecret', 'privatekey', 'password',
    'dbpath', 'filepath', 'databasepath', 'credentials', 'apikey', 'auth'
  ]);

  for (const [key, value] of Object.entries(obj)) {
    const lowerKey = key.toLowerCase();
    if (SENSITIVE_KEYS.has(lowerKey)) {
      continue;
    }
    sanitized[key] = sanitizePayload(value);
  }
  return sanitized;
}

export async function enrichTelemetryWithLocalMarketData(baseStatus: any): Promise<any> {
  try {
    let getLocalMarketDataProvider: any = null;
    try {
      const mod = await import('@/lib/providers/local-market-data-provider');
      getLocalMarketDataProvider = mod.getLocalMarketDataProvider;
    } catch {
      const mod = await import('../providers/local-market-data-provider');
      getLocalMarketDataProvider = mod.getLocalMarketDataProvider;
    }

    const localProvider = getLocalMarketDataProvider ? getLocalMarketDataProvider() : null;
    const health = localProvider ? await localProvider.getHealth() : null;

    if (health && health.localDatabase === 'ONLINE') {
      const localQuotes = await localProvider.getLatestQuotes();
      const localQuoteKeys = Object.keys(localQuotes || {});
      const hasLocalQuotes = localQuoteKeys.length > 0;
      const HEARTBEAT_FRESH_MAX_MS = 20_000;
      const LIVE_QUOTE_MAX_AGE_MS = 30_000;

      // Explicit Terminal Disconnect check from live bridge
      const explicitDisconnect = Boolean(
        baseStatus && (
          (baseStatus.terminal && (baseStatus.terminal.connected === false || baseStatus.terminal.terminalConnected === false)) ||
          baseStatus.terminalConnected === false
        )
      );

      // Bridge liveness & EA heartbeat freshness MUST come from current bridge telemetry,
      // NEVER from historical persisted SQLite rows.
      const bridgeReachable = Boolean(
        baseStatus && (baseStatus.bridgeReachable === true || baseStatus.localBridge === 'ONLINE')
      );
      const rawHeartbeatAge =
        baseStatus && typeof baseStatus.heartbeatAgeMs === 'number' && Number.isFinite(baseStatus.heartbeatAgeMs) && baseStatus.heartbeatAgeMs >= 0
          ? baseStatus.heartbeatAgeMs
          : null;
      const eaHeartbeatFresh = Boolean(
        bridgeReachable && (
          typeof baseStatus?.eaHeartbeatFresh === 'boolean'
            ? baseStatus.eaHeartbeatFresh
            : (rawHeartbeatAge !== null && rawHeartbeatAge <= HEARTBEAT_FRESH_MAX_MS)
        )
      );
      const terminalConnected = Boolean(
        bridgeReachable &&
        !explicitDisconnect &&
        eaHeartbeatFresh &&
        (baseStatus?.terminalConnected === true ||
          baseStatus?.terminal?.terminalConnected === true ||
          baseStatus?.terminal?.connected === true)
      );
      const isMt5Conn = Boolean(
        bridgeReachable &&
        terminalConnected &&
        eaHeartbeatFresh &&
        baseStatus?.mt5Connected === true
      );

      const mergedQuotes: Record<string, any> = {
        ...(baseStatus?.quotes || {}),
      };

      let freshBrokerQuotesCount = 0;
      if (hasLocalQuotes) {
        for (const [sym, quoteVal] of Object.entries(localQuotes)) {
          const q = quoteVal as any;
          const ageMs = typeof q.ageMs === 'number' && Number.isFinite(q.ageMs) ? q.ageMs : Infinity;
          const isQuoteFresh = isMt5Conn && ageMs <= LIVE_QUOTE_MAX_AGE_MS;
          if (isQuoteFresh && Number(q.bid) > 0 && Number(q.ask) > 0) {
            freshBrokerQuotesCount++;
          }

          // Preserve live bridge quote when present; otherwise annotate SQLite quote honestly as historical/cached
          const existingLiveQuote = baseStatus?.quotes?.[sym];
          if (isMt5Conn && existingLiveQuote && existingLiveQuote.freshness === 'FRESH' && !existingLiveQuote.isStale) {
            mergedQuotes[sym] = {
              ...existingLiveQuote,
              quoteSource: 'LIVE_BRIDGE',
              isHistorical: false,
            };
          } else {
            mergedQuotes[sym] = {
              symbol: q.brokerSymbol || sym,
              canonicalSymbol: q.canonicalSymbol,
              bid: q.bid,
              ask: q.ask,
              mid: q.mid,
              spread: q.spread,
              digits: q.digits,
              timestamp: q.quoteTimestamp,
              ageMs: q.ageMs,
              freshness: isQuoteFresh ? 'FRESH' : (ageMs <= 60_000 ? 'STALE' : 'HISTORICAL_CACHED'),
              isStale: !isQuoteFresh,
              isHistorical: !isMt5Conn || !isQuoteFresh,
              quoteSource: isQuoteFresh ? 'LIVE_BRIDGE' : 'LOCAL_SQLITE_CACHED',
              source: 'MT5_BROKER',
              storage: 'LOCAL_SQLITE',
              isExecutable: false,
            };
          }
        }
      }

      const liveQuotesFromBridge = Boolean(
        isMt5Conn && (
          baseStatus?.liveQuotesAvailable === true ||
          Object.values(baseStatus?.quotes || {}).some(
            (q: any) => q && q.freshness === 'FRESH' && !q.isStale && Number(q.bid) > 0 && Number(q.ask) > 0
          )
        )
      );
      const liveQuotesAvailable = isMt5Conn && (liveQuotesFromBridge || freshBrokerQuotesCount > 0);
      const historicalQuotesAvailable = hasLocalQuotes && !liveQuotesAvailable;

      let diagnosticReason = baseStatus?.diagnosticReason || '';
      if (!bridgeReachable) {
        diagnosticReason = hasLocalQuotes ? 'BRIDGE_OFFLINE_SERVING_CACHED_SQLITE' : 'BRIDGE_UNREACHABLE';
      } else if (!eaHeartbeatFresh) {
        diagnosticReason = baseStatus?.lastHeartbeat ? 'EA_HEARTBEAT_STALE' : 'NO_EA_HEARTBEAT';
      } else if (!terminalConnected) {
        diagnosticReason = 'MT5_TERMINAL_DISCONNECTED';
      } else if (!liveQuotesAvailable) {
        diagnosticReason = 'CONNECTED_NO_LIVE_QUOTES';
      } else if (!diagnosticReason) {
        diagnosticReason = 'LIVE_TELEMETRY_ACTIVE';
      }

      // Preserve feedStatus union ('LIVE' | 'FALLBACK' | 'OFFLINE') truthfully:
      // 'LIVE' strictly requires fresh bridge heartbeat + connected terminal + fresh quote.
      const feedStatus: 'LIVE' | 'FALLBACK' | 'OFFLINE' =
        isMt5Conn && liveQuotesAvailable
          ? 'LIVE'
          : (hasLocalQuotes ? 'FALLBACK' : 'OFFLINE');

      const state = isMt5Conn
        ? (baseStatus?.state || 'CONNECTED_READ_ONLY')
        : (!bridgeReachable
          ? 'MT5_OFFLINE'
          : (!eaHeartbeatFresh
            ? (baseStatus?.lastHeartbeat ? 'STALE' : 'BRIDGE_ONLINE_NO_EA')
            : 'TERMINAL_DISCONNECTED'));

      // Measured connection states for transparency
      const measuredStates = {
        processRunning: bridgeReachable,
        terminalConnected,
        eaAttached: Boolean(bridgeReachable && (baseStatus?.lastHeartbeat || (typeof baseStatus?.heartbeatCount === 'number' && baseStatus.heartbeatCount > 0))),
        eaHeartbeatFresh,
        brokerQuotesFresh: liveQuotesAvailable,
        localDatabaseWritable: health.localDatabase === 'ONLINE',
        cockpitDataFresh: liveQuotesAvailable,
      };

      const enriched = {
        success: Boolean(baseStatus?.success || bridgeReachable),
        ...(baseStatus || {}),
        localDatabase: 'ONLINE',
        storageMode: 'LOCAL',
        cloudSync: 'DISABLED',
        bridgeReachable,
        terminalConnected,
        eaHeartbeatFresh,
        liveQuotesAvailable,
        historicalQuotesAvailable,
        diagnosticReason,
        state,
        mt5Connected: isMt5Conn,
        brokerConnected: terminalConnected,
        quotesAvailable: hasLocalQuotes ? localQuoteKeys.length : (baseStatus?.quotesAvailable || 0),
        quotes: mergedQuotes,
        allQuotes: mergedQuotes,
        symbols: hasLocalQuotes ? localQuoteKeys : (baseStatus?.symbols || []),
        execution: 'READ_ONLY',
        operatingMode: 'READ_ONLY',
        feedStatus,
        broker: baseStatus?.broker || baseStatus?.terminal?.broker || health.broker,
        server: baseStatus?.server || baseStatus?.terminal?.server || health.server,
        measuredStates,
      };
      return sanitizePayload(enriched);
    }
  } catch (err) {
    // Fail safe to baseStatus if local provider fails
  }
  return sanitizePayload(baseStatus);
}

// CommonJS support for Node test scripts
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    enrichTelemetryWithLocalMarketData,
    sanitizePayload,
  };
}
