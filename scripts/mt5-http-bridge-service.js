#!/usr/bin/env node
/**
 * FEF TRADING SOLUTIONS — LOCAL HTTP / WEBREQUEST MT5 BRIDGE SERVICE
 * 
 * Phase 32B Transport:
 * Binds strictly to 127.0.0.1:5556 (Loopback only, never 0.0.0.0).
 * Receives read-only push telemetry from FEF_HTTP_Bridge.mq5 via native WebRequest().
 * Serves aggregated telemetry to Next.js API route (/api/bridge/mt5).
 * Enforces strict READ_ONLY_LOCK_ACTIVE on any mutating command.
 */

const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// Load device identity & secure token provisioning
const { resolveActiveBridgeToken, RETIRED_UNIVERSAL_TOKEN } = require('./fef-device-identity');

const ALLOWED_CORS_ORIGINS = new Set([
  'http://127.0.0.1:3000',
  'http://localhost:3000',
]);

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getCorsHeaders(reqOrigin) {
  const headers = { Vary: 'Origin' };
  if (typeof reqOrigin === 'string' && ALLOWED_CORS_ORIGINS.has(reqOrigin)) {
    headers['Access-Control-Allow-Origin'] = reqOrigin;
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, x-bridge-token';
  }
  return headers;
}

const PORT = 5556;
const HOST = '127.0.0.1';
const tokenResolution = resolveActiveBridgeToken();
const VALID_TOKEN = (tokenResolution.token || '').trim();
if (!VALID_TOKEN || VALID_TOKEN === RETIRED_UNIVERSAL_TOKEN) {
  console.warn('[BRIDGE CONFIG] FEF_BRIDGE_TOKEN is unconfigured or uses retired public fallback. Fail-closed.');
} else {
  console.log(`[BRIDGE CONFIG] Active bridge authentication source: ${tokenResolution.source}`);
}
const HEARTBEAT_TIMEOUT_MS = 20000; // 20 seconds aligns with HEARTBEAT_EXPIRED_THRESHOLD_MS
// Disconnect confirmation hysteresis (prevents single transient false heartbeat from flapping state to TERMINAL_DISCONNECTED)
const DISCONNECT_CONFIRM_CONSECUTIVE_FALSE = Math.max(2, Number(process.env.FEF_DISCONNECT_CONFIRM_COUNT || 3));
const DISCONNECT_CONFIRM_WINDOW_MS = Math.max(2000, Number(process.env.FEF_DISCONNECT_CONFIRM_MS || 6000));
const DEBUG_HTTP = process.env.FEF_BRIDGE_DEBUG_HTTP === '1';
const CANONICAL_EXECUTION_MODE = 'READ_ONLY';
const MT5_ORDER_TRANSPORT_ENABLED = false;
const GLOBAL_READ_ONLY_ERROR = {
  code: 'GLOBAL_READ_ONLY_LOCK',
  message: 'FEF CORTEX V1.1.2-S is READ_ONLY / TELEMETRY ONLY. All MT5 order transport is disabled.'
};

// Lightweight structured logger for connection, heartbeat, and quote latency events (never logs secrets)
let lastLoggedBridgeState = null;
let lastQuoteLatencyLogAt = 0;
function logBridgeEvent(event, meta = {}) {
  const entry = {
    ts: new Date().toISOString(),
    component: 'mt5-http-bridge',
    event,
    ...meta,
  };
  console.log(`[BRIDGE-EVENT] ${JSON.stringify(entry)}`);
}

// In-Memory Telemetry State & Demo Execution Queues
const executedRequestIds = new Map();
const pendingOrdersQueue = [];
const orderWaiters = new Map();

const bridgeState = {
  serviceStartedAt: Date.now(),
  lastHeartbeat: 0,
  lastQuotePushAt: 0,
  lastQuoteIngestLatencyMs: null,
  heartbeatCount: 0,
  mt5Connected: false,
  consecutiveTerminalFalseCount: 0,
  firstTerminalFalseAt: 0,
  everConfirmedConnected: false,
  lastConfirmedConnectedAt: 0,
  operatingMode: 'READ_ONLY',
  transport: 'HTTP / WEBREQUEST',
  terminal: {
    build: 0,
    broker: 'UNKNOWN BROKER',
    server: 'MT5 SERVER',
    accountLogin: '00***00',
    currency: 'USD',
    magic: 8882026,
    terminalConnected: false,
  },
  account: {
    maskedLogin: '00***00',
    broker: 'UNKNOWN BROKER',
    server: 'MT5 SERVER',
    currency: 'USD',
    tradeMode: 'DEMO',
    balance: 0,
    equity: 0,
    margin: 0,
    freeMargin: 0,
    marginLevel: 0,
    leverage: 100,
    tradeAllowed: false,
    terminalBuild: 0,
    operatingMode: 'READ_ONLY',
    lastUpdated: 0,
  },
  quotes: {}, // Keyed by canonical symbol and broker symbol
  positions: [],
  orders: [],
  symbols: [],
  symbolSpecs: [],
  specsBySymbol: {},
  sessions: {},
  candles: {},
  assetDiagnostics: {},
  journal: [],
};

// Mask account number for security
function maskAccount(login) {
  if (!login) return '00***00';
  const str = String(login);
  if (str.includes('***')) return str;
  if (str.length <= 4) return str;
  return str.slice(0, 2) + '***' + str.slice(-2);
}

// Check if request is authenticated
function isAuthorized(req, bodyObj) {
  // Fail-closed: Missing token or retired public fallback can never authorize
  if (!VALID_TOKEN || timingSafeEqualStr(VALID_TOKEN, RETIRED_UNIVERSAL_TOKEN)) {
    return false;
  }

  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (timingSafeEqualStr(bearer, VALID_TOKEN)) return true;
  }

  const customHeader = req.headers['x-bridge-token'];
  if (customHeader && timingSafeEqualStr(customHeader.trim(), VALID_TOKEN)) return true;

  if (bodyObj && typeof bodyObj.token === 'string' && timingSafeEqualStr(bodyObj.token, VALID_TOKEN)) return true;

  // For localhost GET requests from Next.js server actions
  const ip = req.socket.remoteAddress;
  if (req.method === 'GET' && (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1')) {
    return true;
  }

  return false;
}

// Collect raw body helper with diagnostic inspection & trailing NUL tolerance
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalLength = 0;

    req.on('data', chunk => {
      chunks.push(chunk);
      totalLength += chunk.length;
      if (totalLength > 5 * 1024 * 1024) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });

    req.on('end', () => {
      if (chunks.length === 0 || totalLength === 0) {
        return resolve({});
      }

      const buffer = Buffer.concat(chunks);
      const rawContentLength = req.headers['content-length'];

      // Diagnostic logging of byte structure (gated by FEF_BRIDGE_DEBUG_HTTP=1 to avoid hot-path stdout overhead)
      if (DEBUG_HTTP) {
        const lastBytes = [];
        const inspectCount = Math.min(4, buffer.length);
        for (let i = buffer.length - inspectCount; i < buffer.length; i++) {
          lastBytes.push('0x' + buffer[i].toString(16).padStart(2, '0'));
        }
        console.log(`[FEF-HTTP-DEBUG] received content-length=${rawContentLength || 'chunked'} | byte length=${buffer.length} | last 4 bytes=[${lastBytes.join(', ')}]`);
      }

      let str = buffer.toString('utf8');

      // Compatibility tolerance: If trailing NUL (0x00) was sent, strip and warn
      let hadTrailingNul = false;
      if (str.length > 0 && str.charCodeAt(str.length - 1) === 0) {
        hadTrailingNul = true;
        console.warn('⚠ [FEF-HTTP-COMPAT] Notice: Request contained trailing 0x00 NUL terminator. Stripped for compatibility.');
        str = str.slice(0, -1);
      }

      const trimmed = str.trim();
      if (trimmed.length === 0) {
        return resolve({});
      }

      try {
        const parsed = JSON.parse(trimmed);
        resolve(parsed);
      } catch (err) {
        console.error(`✕ [FEF-HTTP-ERROR] Malformed JSON parse failure: ${err.message} | Preview: ${trimmed.slice(0, 100)}`);
        resolve({ _rawInvalid: trimmed, _parseError: err.message, _hadTrailingNul: hadTrailingNul });
      }
    });

    req.on('error', reject);
  });
}

// Send JSON response helper (CORS restricted strictly to trusted localhost origins via res._fefOrigin)
function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    ...getCorsHeaders(res._fefOrigin),
    'Cache-Control': 'no-cache, no-store',
  });
  res.end(body);
}

// Heartbeat liveness check
function isHeartbeatFresh(nowMs = Date.now()) {
  if (!bridgeState.lastHeartbeat) return false;
  return (nowMs - bridgeState.lastHeartbeat) < HEARTBEAT_TIMEOUT_MS;
}

// Authoritative Bridge Health & Terminal Connectivity Evaluator
// Strictly separates local HTTP bridge reachability from MT5 terminal connectivity,
// EA heartbeat freshness, and live Bid/Ask quote availability.
function evaluateBridgeHealth(nowMs = Date.now()) {
  const eaHeartbeatFresh = isHeartbeatFresh(nowMs);
  const lastReportedTerminalConnected = bridgeState.terminal.terminalConnected === true;
  const terminalConnected = Boolean(eaHeartbeatFresh && lastReportedTerminalConnected);
  const mt5Connected = terminalConnected;
  const operatingMode = getAuthoritativeOperatingMode();
  const heartbeatAgeMs = bridgeState.lastHeartbeat ? Math.max(0, nowMs - bridgeState.lastHeartbeat) : null;

  // Dynamically evaluate freshness for all quotes at query time
  const enrichedQuotes = {};
  let liveQuotesCount = 0;
  let staleQuotesCount = 0;
  for (const [key, quote] of Object.entries(bridgeState.quotes)) {
    if (quote) {
      const evalResult = evaluateQuoteFreshness(quote.canonicalSymbol || key, quote, nowMs);
      const enriched = {
        ...quote,
        freshness: evalResult.freshness,
        isStale: evalResult.isStale,
        ageMs: evalResult.ageMs,
        freshnessReason: evalResult.reason,
      };
      enrichedQuotes[key] = enriched;
      if (
        evalResult.freshness === 'FRESH' &&
        !evalResult.isStale &&
        Number(quote.bid) > 0 &&
        Number(quote.ask) > 0
      ) {
        liveQuotesCount++;
      } else if (evalResult.isStale) {
        staleQuotesCount++;
      }
    }
  }

  const liveQuotesAvailable = mt5Connected && liveQuotesCount > 0;

  let diagnosticReason;
  let state;
  let disconnectPending = false;
  if (!bridgeState.lastHeartbeat) {
    diagnosticReason = 'NO_EA_HEARTBEAT';
    state = 'BRIDGE_ONLINE_NO_EA';
  } else if (!eaHeartbeatFresh) {
    diagnosticReason = 'EA_HEARTBEAT_STALE';
    state = 'STALE';
  } else if (!lastReportedTerminalConnected) {
    const falseDurationMs = bridgeState.firstTerminalFalseAt > 0
      ? Math.max(0, nowMs - bridgeState.firstTerminalFalseAt)
      : 0;
    const isTransientDisconnect = Boolean(
      bridgeState.everConfirmedConnected &&
      bridgeState.consecutiveTerminalFalseCount > 0 &&
      bridgeState.consecutiveTerminalFalseCount < DISCONNECT_CONFIRM_CONSECUTIVE_FALSE &&
      falseDurationMs < DISCONNECT_CONFIRM_WINDOW_MS
    );
    if (isTransientDisconnect) {
      disconnectPending = true;
      diagnosticReason = 'TERMINAL_DISCONNECT_PENDING_CONFIRMATION';
      state = 'CONNECTION_UNSTABLE';
    } else {
      diagnosticReason = 'MT5_TERMINAL_DISCONNECTED';
      state = 'TERMINAL_DISCONNECTED';
    }
  } else if (!liveQuotesAvailable) {
    diagnosticReason = 'CONNECTED_NO_LIVE_QUOTES';
    state = operatingMode === 'DEMO_EXECUTION' ? 'CONNECTED_DEMO_EXECUTION' : 'CONNECTED_READ_ONLY';
  } else {
    diagnosticReason = 'LIVE_TELEMETRY_ACTIVE';
    state = operatingMode === 'DEMO_EXECUTION' ? 'CONNECTED_DEMO_EXECUTION' : 'CONNECTED_READ_ONLY';
  }

  return {
    bridgeReachable: true,
    terminalConnected,
    lastReportedTerminalConnected,
    eaHeartbeatFresh,
    liveQuotesAvailable,
    liveQuotesCount,
    staleQuotesCount,
    mt5Connected,
    operatingMode,
    diagnosticReason,
    state,
    disconnectPending,
    consecutiveTerminalFalseCount: bridgeState.consecutiveTerminalFalseCount,
    disconnectConfirmThreshold: DISCONNECT_CONFIRM_CONSECUTIVE_FALSE,
    disconnectConfirmWindowMs: DISCONNECT_CONFIRM_WINDOW_MS,
    heartbeatAgeMs,
    enrichedQuotes,
  };
}

// Authoritative Single-Source Operating Mode
function getAuthoritativeOperatingMode() {
  return CANONICAL_EXECUTION_MODE;
}

// Institutional Market Session Evaluator (UTC-based)
function isMarketSessionOpen(symbol, now = new Date()) {
  const s = String(symbol || '').toUpperCase().trim();
  // Crypto is 24/7 (BTC, ETH, SOL, XRP, BNB, etc.)
  if (s.startsWith('BTC') || s.startsWith('ETH') || s.startsWith('SOL') || s.startsWith('XRP') || s.startsWith('BNB') || s.includes('CRYPTO')) {
    return true;
  }

  const dayOfWeek = now.getUTCDay(); // 0 = Sun, 1 = Mon, ..., 5 = Fri, 6 = Sat
  const hour = now.getUTCHours();
  const minute = now.getUTCMinutes();
  const totalMins = hour * 60 + minute;

  // Saturday: All non-crypto markets are closed
  if (dayOfWeek === 6) {
    return false;
  }

  // Metals (XAUUSD, XAGUSD, GOLD, SILVER)
  if (s.startsWith('XAU') || s.startsWith('XAG') || s.includes('GOLD') || s.includes('SILVER')) {
    // Sunday: Opens at 23:00 UTC
    if (dayOfWeek === 0) {
      return totalMins >= 23 * 60;
    }
    // Friday: Closes at 21:55 UTC
    if (dayOfWeek === 5) {
      return totalMins < 21 * 60 + 55;
    }
    // Mon-Thu: Daily maintenance break 21:00-22:00 UTC
    if (totalMins >= 21 * 60 && totalMins < 22 * 60) {
      return false;
    }
    return true;
  }

  // Forex (EURUSD, GBPUSD, USDJPY, AUDUSD, etc.)
  if (s.length === 6 || s.includes('USD') || s.includes('EUR') || s.includes('GBP') || s.includes('JPY')) {
    // Sunday: Opens at 21:05 UTC
    if (dayOfWeek === 0) {
      return totalMins >= 21 * 60 + 5;
    }
    // Friday: Closes at 21:55 UTC
    if (dayOfWeek === 5) {
      return totalMins < 21 * 60 + 55;
    }
    return true;
  }

  // US Indices (US30, US100, US500, etc.)
  if (s.startsWith('US30') || s.startsWith('US100') || s.startsWith('US500') || s.includes('WS30') || s.includes('DJ30') || s.includes('NAS100') || s.includes('SPX')) {
    if (dayOfWeek === 0) {
      return totalMins >= 23 * 60;
    }
    if (dayOfWeek === 5) {
      return totalMins < 21 * 60;
    }
    if (totalMins >= 21 * 60 && totalMins < 22 * 60) {
      return false;
    }
    return true;
  }

  // Energies (USOIL, WTI, etc.)
  if (s.includes('OIL') || s.includes('WTI') || s.includes('CRUDE')) {
    if (dayOfWeek === 0) {
      return totalMins >= 23 * 60;
    }
    if (dayOfWeek === 5) {
      return totalMins < 21 * 60;
    }
    if (totalMins >= 21 * 60 && totalMins < 22 * 60) {
      return false;
    }
    return true;
  }

  return true;
}

// Quote Freshness Evaluator (Asset- & Session-Aware)
function evaluateQuoteFreshness(symbol, quote, nowMs = Date.now()) {
  if (!quote || typeof quote !== 'object' || !quote.bid || quote.bid <= 0 || !quote.ask || quote.ask <= 0) {
    return {
      freshness: 'UNAVAILABLE',
      isStale: true,
      ageMs: Infinity,
      reason: 'NO_QUOTE_DATA'
    };
  }

  const quoteTimeMs = Number(quote.timestamp || (quote.time ? new Date(quote.time).getTime() : 0));
  const ageMs = quoteTimeMs > 0 ? Math.max(0, nowMs - quoteTimeMs) : Infinity;

  const upper = String(symbol || quote.canonicalSymbol || '').toUpperCase().trim();
  const isCrypto = upper.startsWith('BTC') || upper.startsWith('ETH') || upper.startsWith('SOL') || upper.startsWith('XRP') || upper.startsWith('BNB') || upper.includes('CRYPTO');

  // Freshness thresholds:
  // Crypto: 30s (24/7)
  // Metals / Forex: 30s
  // Indices / Energies: 45s
  const freshnessThresholdMs = isCrypto ? 30000 : (upper.startsWith('US30') || upper.startsWith('US500') || upper.startsWith('US100') || upper.includes('OIL') ? 45000 : 30000);

  const sessionOpen = isMarketSessionOpen(upper, new Date(nowMs));

  // If session/market closed and quote not updating:
  if (!sessionOpen && ageMs > freshnessThresholdMs) {
    return {
      freshness: 'SESSION_CLOSED',
      isStale: true,
      ageMs,
      reason: 'MARKET_SESSION_CLOSED'
    };
  }

  // If market should be trading (or crypto 24/7) but quote age exceeds freshness threshold:
  if (ageMs > freshnessThresholdMs) {
    return {
      freshness: sessionOpen ? 'STALE' : 'SESSION_CLOSED',
      isStale: true,
      ageMs,
      reason: sessionOpen ? 'QUOTE_AGE_EXCEEDED' : 'MARKET_SESSION_CLOSED'
    };
  }

  // If quote age is within threshold:
  return {
    freshness: 'FRESH',
    isStale: false,
    ageMs,
    reason: 'LIVE_FEED_UPDATING'
  };
}

// Candlestick validation helper
function validateCandles(candles, timeframe) {
  if (!Array.isArray(candles) || candles.length === 0) {
    return { valid: false, reason: 'Candle payload is empty or not an array' };
  }

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (typeof c.timestamp !== 'number' || isNaN(c.timestamp) || c.timestamp <= 0) {
      return { valid: false, reason: `Candle index ${i} has invalid timestamp: ${c.timestamp}` };
    }
    if (typeof c.open !== 'number' || typeof c.high !== 'number' || typeof c.low !== 'number' || typeof c.close !== 'number') {
      return { valid: false, reason: `Candle index ${i} has non-numeric OHLC values` };
    }
    if (c.open <= 0 || c.high <= 0 || c.low <= 0 || c.close <= 0) {
      return { valid: false, reason: `Candle index ${i} has non-positive OHLC values` };
    }
    if (c.high < c.low || c.high < c.open || c.high < c.close || c.low > c.open || c.low > c.close) {
      return { valid: false, reason: `Candle index ${i} has corrupt bounds: H=${c.high}, L=${c.low}, O=${c.open}, C=${c.close}` };
    }

    if (i > 0) {
      const prev = candles[i - 1];
      if (c.timestamp <= prev.timestamp) {
        return { valid: false, reason: `Candles not in strictly ascending chronological order at index ${i}: prev=${prev.timestamp}, curr=${c.timestamp}` };
      }
    }
  }

  return { valid: true, count: candles.length };
}

// HTTP Request Handler
async function handleHttpRequest(req, res) {
  const reqOrigin = req.headers?.origin;
  res._fefOrigin = reqOrigin;

  // CORS Preflight (strictly restricted to trusted localhost origins)
  if (req.method === 'OPTIONS') {
    if (reqOrigin && !ALLOWED_CORS_ORIGINS.has(reqOrigin)) {
      res.writeHead(403, { Vary: 'Origin' });
      return res.end();
    }
    res.writeHead(204, getCorsHeaders(reqOrigin));
    return res.end();
  }

  const urlPath = req.url.split('?')[0];

  // Parse Body for POST
  let body = {};
  if (req.method === 'POST') {
    try {
      body = await readJsonBody(req);
      if (body._rawInvalid) {
        return sendJson(res, 400, {
          success: false,
          error: { code: 'INVALID_JSON', message: 'Malformed JSON payload' },
        });
      }
    } catch (err) {
      return sendJson(res, 400, {
        success: false,
        error: { code: 'READ_BODY_FAILED', message: err.message },
      });
    }
  }

  // Verify Auth for all mutating or telemetry endpoints
  if (!isAuthorized(req, body)) {
    return sendJson(res, 401, {
      success: false,
      state: 'AUTH_FAILED',
      error: { code: 'AUTH_FAILED', message: 'Invalid or missing authentication token' },
    });
  }

  // =========================================================================
  // 1. POST /mt5/heartbeat (From FEF_HTTP_Bridge.mq5)
  // =========================================================================
  if (req.method === 'POST' && urlPath === '/mt5/heartbeat') {
    const now = Date.now();
    bridgeState.lastHeartbeat = now;
    bridgeState.heartbeatCount++;

    if (body.terminalBuild) bridgeState.terminal.build = Number(body.terminalBuild);
    if (body.accountLogin) bridgeState.terminal.accountLogin = maskAccount(body.accountLogin);
    if (body.broker) bridgeState.terminal.broker = String(body.broker);
    if (body.server) bridgeState.terminal.server = String(body.server);
    if (body.accountCurrency) bridgeState.terminal.currency = String(body.accountCurrency);
    if (body.magic) bridgeState.terminal.magic = Number(body.magic);

    // Fail-closed: Never assume MT5 terminal is connected on heartbeat alone.
    // Respect explicit boolean body.terminalConnected; default false if absent/invalid.
    const reportedTerminalConnected = typeof body.terminalConnected === 'boolean'
      ? body.terminalConnected
      : false;
    bridgeState.terminal.terminalConnected = reportedTerminalConnected;
    if (reportedTerminalConnected) {
      bridgeState.consecutiveTerminalFalseCount = 0;
      bridgeState.firstTerminalFalseAt = 0;
      bridgeState.everConfirmedConnected = true;
      bridgeState.lastConfirmedConnectedAt = now;
    } else {
      bridgeState.consecutiveTerminalFalseCount += 1;
      if (bridgeState.firstTerminalFalseAt === 0) {
        bridgeState.firstTerminalFalseAt = now;
      }
    }

    bridgeState.operatingMode = CANONICAL_EXECUTION_MODE;
    bridgeState.account.operatingMode = CANONICAL_EXECUTION_MODE;

    const health = evaluateBridgeHealth(now);
    bridgeState.mt5Connected = health.mt5Connected;

    if (lastLoggedBridgeState !== health.state) {
      logBridgeEvent(
        health.mt5Connected ? 'EA_CONNECTED' : 'EA_STATE_CHANGED',
        {
          prevState: lastLoggedBridgeState,
          state: health.state,
          reason: health.diagnosticReason,
          broker: bridgeState.terminal.broker,
          build: bridgeState.terminal.build,
          account: bridgeState.terminal.accountLogin,
          mode: bridgeState.operatingMode,
          heartbeatCount: bridgeState.heartbeatCount,
        }
      );
      lastLoggedBridgeState = health.state;
    } else if (bridgeState.heartbeatCount % 60 === 1) {
      logBridgeEvent('HEARTBEAT_SUMMARY', {
        state: health.state,
        heartbeatCount: bridgeState.heartbeatCount,
        liveQuotesCount: health.liveQuotesCount,
        staleQuotesCount: health.staleQuotesCount,
        mode: bridgeState.operatingMode,
      });
    }

    let pendingOrder = null;
    let has_orders = false;
    let orders = [];

    if (health.mt5Connected && pendingOrdersQueue.length > 0) {
      pendingOrder = pendingOrdersQueue.shift();
      has_orders = true;
      const cmd = (pendingOrder.direction === 'BUY' || pendingOrder.orderType === 'BUY') ? 0 : 1;
      orders = [
        {
          id: pendingOrder.requestId,
          requestId: pendingOrder.requestId,
          symbol: pendingOrder.brokerSymbol || pendingOrder.symbol,
          brokerSymbol: pendingOrder.brokerSymbol || pendingOrder.symbol,
          cmd: cmd,
          direction: pendingOrder.direction,
          orderType: pendingOrder.orderType || pendingOrder.direction,
          volume: pendingOrder.volume,
          price: pendingOrder.entryReference || pendingOrder.price || 0,
          sl: pendingOrder.sl || pendingOrder.stopLoss || 0,
          tp: pendingOrder.tp || pendingOrder.takeProfit || 0,
          magic: Number(pendingOrder.magic || 8882026),
          comment: String(pendingOrder.comment || 'FEF-Cockpit'),
        }
      ];
      console.log(`[BRIDGE] EA polled orders. Dispatching to MT5 terminal... ReqID=${pendingOrder.requestId} | ${pendingOrder.direction} ${pendingOrder.volume} ${pendingOrder.brokerSymbol || pendingOrder.symbol}`);
    }

    return sendJson(res, 200, {
      success: true,
      state: health.mt5Connected ? 'CONNECTED' : 'TERMINAL_DISCONNECTED',
      bridgeReachable: true,
      terminalConnected: health.terminalConnected,
      eaHeartbeatFresh: health.eaHeartbeatFresh,
      liveQuotesAvailable: health.liveQuotesAvailable,
      mt5Connected: health.mt5Connected,
      diagnosticReason: health.diagnosticReason,
      serverTime: new Date().toISOString(),
      mode: bridgeState.operatingMode,
      operatingMode: bridgeState.operatingMode,
      heartbeatCount: bridgeState.heartbeatCount,
      has_orders,
      orders,
      pendingOrder,
    });
  }

  // =========================================================================
  // 1a. Dedicated pending orders polling endpoints (GET /orders, GET /orders/pending, POST /telemetry)
  // =========================================================================
  if (
    (req.method === 'GET' && (urlPath === '/api/v1/bridge/orders/pending' || urlPath === '/orders/pending' || urlPath === '/orders' || urlPath === '/mt5/orders/pending')) ||
    (req.method === 'POST' && (urlPath === '/telemetry' || urlPath === '/api/v1/bridge/telemetry' || urlPath === '/heartbeat'))
  ) {
    let pendingOrder = null;
    let has_orders = false;
    let orders = [];

    if (pendingOrdersQueue.length > 0) {
      pendingOrder = pendingOrdersQueue.shift();
      has_orders = true;
      const cmd = (pendingOrder.direction === 'BUY' || pendingOrder.orderType === 'BUY') ? 0 : 1;
      orders = [
        {
          id: pendingOrder.requestId,
          requestId: pendingOrder.requestId,
          symbol: pendingOrder.brokerSymbol || pendingOrder.symbol,
          brokerSymbol: pendingOrder.brokerSymbol || pendingOrder.symbol,
          cmd: cmd,
          direction: pendingOrder.direction,
          orderType: pendingOrder.orderType || pendingOrder.direction,
          volume: pendingOrder.volume,
          price: pendingOrder.entryReference || pendingOrder.price || 0,
          sl: pendingOrder.sl || pendingOrder.stopLoss || 0,
          tp: pendingOrder.tp || pendingOrder.takeProfit || 0,
          magic: Number(pendingOrder.magic || 8882026),
          comment: String(pendingOrder.comment || 'FEF-Cockpit'),
        }
      ];
      console.log(`[BRIDGE] EA polled orders. Dispatching to MT5 terminal... ReqID=${pendingOrder.requestId} | ${pendingOrder.direction} ${pendingOrder.volume} ${pendingOrder.brokerSymbol || pendingOrder.symbol}`);
    }

    return sendJson(res, 200, {
      success: true,
      has_orders,
      orders,
      pendingOrder,
      timestamp: Date.now(),
    });
  }

  // =========================================================================
  // 1b. POST /mt5/order-result (From FEF_HTTP_Bridge.mq5)
  // =========================================================================
  if (req.method === 'POST' && (urlPath === '/mt5/order-result' || urlPath === '/mt5/execution-result')) {
    const result = body;
    const reqId = result.requestId;
    console.log(`[BRIDGE] Received fill confirmation. Ticket: #${result.ticket || result.orderTicket || result.deal || 'N/A'} | ReqID=${reqId} | Success=${result.success}`);
    if (reqId) {
      executedRequestIds.set(reqId, result);
      const waiter = orderWaiters.get(reqId);
      if (waiter) {
        clearTimeout(waiter.timer);
        orderWaiters.delete(reqId);
        waiter.resolve(result);
      }
    }

    // Append executed position to local in-memory state so positions immediately update
    if (result.success && result.ticket) {
      const existingPos = bridgeState.positions.find(p => p.ticket === result.ticket);
      if (!existingPos) {
        bridgeState.positions.unshift({
          ticket: Number(result.ticket),
          brokerSymbol: String(result.brokerSymbol || result.symbol || ''),
          canonicalSymbol: String(result.canonicalSymbol || result.brokerSymbol || result.symbol || ''),
          direction: String(result.direction || 'BUY'),
          volume: Number(result.volume || 0.01),
          openPrice: Number(result.fillPrice || result.openPrice || result.price || 0),
          currentPrice: Number(result.fillPrice || result.openPrice || result.price || 0),
          sl: Number(result.sl || 0),
          tp: Number(result.tp || 0),
          profit: 0.00,
          swap: 0.00,
          magic: Number(result.magic || 8882026),
          comment: String(result.comment || 'FEF V1 DEMO ACCEPTANCE'),
          openTime: new Date(result.timestamp || Date.now()).toISOString().replace('T', ' ').substring(0, 19),
        });
      }

      // Compute explicit slippage telemetry: BUY: fillPrice - approvedAsk; SELL: approvedBid - fillPrice
      const rawQuote = bridgeState.quotes[result.symbol || result.brokerSymbol || 'XAUUSD'];
      const approvedAsk = Number(result.ask || rawQuote?.ask || 0);
      const approvedBid = Number(result.bid || rawQuote?.bid || 0);
      const fillP = Number(result.price || result.fillPrice || 0);
      const slippage = result.direction === 'BUY' ? (fillP - (approvedAsk || fillP)) : ((approvedBid || fillP) - fillP);

      // Record in journal
      const journalEntry = {
        id: `jrn-${result.ticket}`,
        requestId: reqId,
        ticket: Number(result.ticket),
        deal: Number(result.deal || 0),
        dealTicket: Number(result.deal || 0),
        positionTicket: Number(result.ticket),
        symbol: String(result.symbol || result.brokerSymbol || 'XAUUSD'),
        direction: String(result.direction || 'BUY'),
        orderType: 'MARKET',
        volume: Number(result.volume || 0.01),
        price: fillP,
        actualFillPrice: fillP,
        fillPrice: fillP,
        approvedBid: approvedBid || undefined,
        approvedAsk: approvedAsk || undefined,
        bid: Number(result.bid || 0),
        ask: Number(result.ask || 0),
        spread: Number(result.spread || 0),
        slippagePrice: Number(slippage.toFixed(5)),
        slippageFormula: result.direction === 'BUY' ? 'fillPrice - approvedAsk' : 'approvedBid - fillPrice',
        retcode: Number(result.retcode || 10009),
        retcodeDescription: String(result.retcodeDescription || 'TRADE_RETCODE_DONE'),
        comment: String(result.comment || 'FEF V1 DEMO ACCEPTANCE'),
        magic: Number(result.magic || 8882026),
        account: bridgeState.account?.maskedLogin || 'DEMO',
        maskedAccount: bridgeState.account?.maskedLogin || 'DEMO',
        broker: bridgeState.terminal?.broker || 'Exness Technologies Ltd',
        tradeMode: 'DEMO',
        operatingMode: 'DEMO_EXECUTION',
        testType: 'ENGINEERING_DEMO_TEST',
        timestamp: new Date(result.timestamp || Date.now()).toISOString(),
      };

      if (!bridgeState.journal) bridgeState.journal = [];
      bridgeState.journal.unshift(journalEntry);

      try {
        const journalDir = path.resolve(__dirname, '../data');
        if (!fs.existsSync(journalDir)) {
          fs.mkdirSync(journalDir, { recursive: true });
        }
        fs.appendFileSync(path.join(journalDir, 'fef-execution-journal.jsonl'), JSON.stringify(journalEntry) + '\n', 'utf8');
      } catch (err) {
        console.error('[FEF-HTTP] Failed to write journal log:', err.message);
      }
    }

    return sendJson(res, 200, { success: true, acknowledged: true });
  }

  // =========================================================================
  // 2. POST /mt5/account (From FEF_HTTP_Bridge.mq5)
  // =========================================================================
  if (req.method === 'POST' && urlPath === '/mt5/account') {
    const reportedTradeMode = String(body.tradeMode || 'DEMO').trim().toUpperCase();

    bridgeState.operatingMode = CANONICAL_EXECUTION_MODE;

    bridgeState.account = {
      maskedLogin: maskAccount(body.maskedLogin),
      broker: body.broker || bridgeState.terminal.broker,
      server: body.server || bridgeState.terminal.server,
      currency: body.currency || bridgeState.terminal.currency,
      tradeMode: reportedTradeMode,
      balance: Number(body.balance || 0),
      equity: Number(body.equity || 0),
      margin: Number(body.margin || 0),
      freeMargin: Number(body.freeMargin || 0),
      marginLevel: Number(body.marginLevel || 0),
      leverage: Number(body.leverage || 100),
      tradeAllowed: Boolean(body.tradeAllowed),
      terminalBuild: Number(body.terminalBuild || bridgeState.terminal.build),
      operatingMode: CANONICAL_EXECUTION_MODE,
      lastUpdated: Date.now(),
    };

    const authMode = getAuthoritativeOperatingMode();
    bridgeState.operatingMode = authMode;
    bridgeState.account.operatingMode = authMode;

    return sendJson(res, 200, {
      success: true,
      stored: 'account',
      mode: authMode,
      operatingMode: authMode,
    });
  }

  // =========================================================================
  // 3. POST /mt5/quote (From FEF_HTTP_Bridge.mq5)
  // =========================================================================
  if (req.method === 'POST' && urlPath === '/mt5/quote') {
    const t0 = Date.now();
    const quoteList = Array.isArray(body.quotes) ? body.quotes : (Array.isArray(body) ? body : []);
    const now = t0;
    let maxQuoteAgeMs = 0;
    let staleInBatch = 0;

    for (const q of quoteList) {
      if (q && (q.canonicalSymbol || q.brokerSymbol)) {
        const canonical = q.canonicalSymbol || q.brokerSymbol;
        const prev = bridgeState.quotes[canonical];
        const bidNum = Number(q.bid || 0);
        const askNum = Number(q.ask || 0);

        // Preserve real broker tick timestamp strictly; NEVER substitute poll/receipt time (`now`).
        const parsedTs = Number(
          q.quoteTimestamp || q.timestamp || (q.time ? Date.parse(q.time) : 0)
        );
        const isIncomingTsValid =
          Number.isFinite(parsedTs) && parsedTs > 0 && parsedTs <= now + 60000;
        const samePriceAsPrev =
          prev &&
          Number(prev.bid) === bidNum &&
          Number(prev.ask) === askNum &&
          Number.isFinite(prev.timestamp) &&
          prev.timestamp > 0;
        const qTimestamp = isIncomingTsValid
          ? parsedTs
          : samePriceAsPrev
            ? prev.timestamp
            : 0;
        const receivedAtIso = new Date(now).toISOString();

        const evalResult = evaluateQuoteFreshness(
          canonical,
          { ...q, timestamp: qTimestamp > 0 ? qTimestamp : 0 },
          now
        );
        if (Number.isFinite(evalResult.ageMs) && evalResult.ageMs > maxQuoteAgeMs) {
          maxQuoteAgeMs = evalResult.ageMs;
        }
        if (evalResult.isStale) staleInBatch++;

        const storedQuote = {
          canonicalSymbol: canonical,
          brokerSymbol: q.brokerSymbol || canonical,
          bid: bidNum,
          ask: askNum,
          spread: Number(q.spread || 0),
          digits: Number(q.digits || 2),
          point: Number(q.point || 0.01),
          time: qTimestamp > 0 ? (q.time || new Date(qTimestamp).toISOString()) : null,
          timestamp: qTimestamp,
          quoteTimestamp: qTimestamp > 0 ? qTimestamp : null,
          receivedAt: receivedAtIso,
          freshness: evalResult.freshness,
          isStale: evalResult.isStale,
          ageMs: evalResult.ageMs,
          freshnessReason: evalResult.reason,
        };

        bridgeState.quotes[canonical] = storedQuote;
        if (q.brokerSymbol) {
          bridgeState.quotes[q.brokerSymbol] = storedQuote;
        }
      }
    }

    bridgeState.lastQuotePushAt = now;
    bridgeState.lastQuoteIngestLatencyMs = Math.max(0, Date.now() - t0);
    if (now - lastQuoteLatencyLogAt >= 60000 || staleInBatch > 0) {
      lastQuoteLatencyLogAt = now;
      logBridgeEvent(staleInBatch > 0 ? 'QUOTE_STALE_DETECTED' : 'QUOTE_LATENCY', {
        storedQuotes: quoteList.length,
        staleInBatch,
        maxQuoteAgeMs: Number.isFinite(maxQuoteAgeMs) ? maxQuoteAgeMs : null,
        ingestLatencyMs: bridgeState.lastQuoteIngestLatencyMs,
      });
    }

    return sendJson(res, 200, { success: true, storedQuotes: quoteList.length, staleInBatch });
  }

  // =========================================================================
  // 4. POST /mt5/positions (From FEF_HTTP_Bridge.mq5)
  // =========================================================================
  if (req.method === 'POST' && urlPath === '/mt5/positions') {
    const list = Array.isArray(body.positions) ? body.positions : [];
    bridgeState.positions = list.map(p => ({
      ticket: Number(p.ticket || 0),
      brokerSymbol: String(p.brokerSymbol || ''),
      canonicalSymbol: String(p.canonicalSymbol || p.brokerSymbol || ''),
      direction: String(p.direction || 'BUY'),
      volume: Number(p.volume || 0),
      openPrice: Number(p.openPrice || 0),
      currentPrice: Number(p.currentPrice || 0),
      sl: Number(p.sl || 0),
      tp: Number(p.tp || 0),
      profit: Number(p.profit || 0),
      swap: Number(p.swap || 0),
      magic: Number(p.magic || 8882026),
      openTime: String(p.openTime || ''),
    }));

    return sendJson(res, 200, { success: true, count: bridgeState.positions.length });
  }

  // =========================================================================
  // 5. POST /mt5/pending-orders (From FEF_HTTP_Bridge.mq5)
  // =========================================================================
  if (req.method === 'POST' && urlPath === '/mt5/pending-orders') {
    const list = Array.isArray(body.orders) ? body.orders : [];
    bridgeState.orders = list.map(o => ({
      ticket: Number(o.ticket || 0),
      symbol: String(o.symbol || ''),
      type: String(o.type || 'BUY_LIMIT'),
      volume: Number(o.volume || 0),
      price: Number(o.price || 0),
      sl: Number(o.sl || 0),
      tp: Number(o.tp || 0),
      expiration: String(o.expiration || 'GTC'),
      magic: Number(o.magic || 8882026),
      creationTime: String(o.creationTime || ''),
    }));

    return sendJson(res, 200, { success: true, count: bridgeState.orders.length });
  }

  // =========================================================================
  // 6. POST /mt5/symbols or POST /mt5/symbol-specs (From FEF_HTTP_Bridge.mq5)
  // =========================================================================
  if (req.method === 'POST' && (urlPath === '/mt5/symbols' || urlPath === '/mt5/symbol-specs')) {
    if (Array.isArray(body.symbols)) {
      bridgeState.symbols = body.symbols;
    }
    if (Array.isArray(body.specs)) {
      bridgeState.symbolSpecs = body.specs;
      if (!bridgeState.specsBySymbol) bridgeState.specsBySymbol = {};
      body.specs.forEach(spec => {
        if (spec.brokerSymbol) bridgeState.specsBySymbol[spec.brokerSymbol] = spec;
        if (spec.canonicalSymbol) bridgeState.specsBySymbol[spec.canonicalSymbol] = spec;
      });
    }
    if (body.assetDiagnostics && typeof body.assetDiagnostics === 'object') {
      bridgeState.assetDiagnostics = {
        ...bridgeState.assetDiagnostics,
        ...body.assetDiagnostics
      };
    }
    return sendJson(res, 200, {
      success: true,
      symbolsCount: bridgeState.symbols.length,
      specsCount: (bridgeState.symbolSpecs || []).length,
      diagnosticsCount: Object.keys(bridgeState.assetDiagnostics || {}).length
    });
  }

  // =========================================================================
  // 7. POST /mt5/session-info (From FEF_HTTP_Bridge.mq5)
  // =========================================================================
  if (req.method === 'POST' && urlPath === '/mt5/session-info') {
    if (body.session && body.session.brokerSymbol) {
      bridgeState.sessions[body.session.brokerSymbol] = body.session;
    }
    if (Array.isArray(body.sessions)) {
      body.sessions.forEach(s => {
        if (s.brokerSymbol) bridgeState.sessions[s.brokerSymbol] = s;
        if (s.canonicalSymbol) bridgeState.sessions[s.canonicalSymbol] = s;
      });
    }
    return sendJson(res, 200, { success: true, storedSession: true, count: Object.keys(bridgeState.sessions).length });
  }

  // =========================================================================
  // 7b. POST /mt5/candles (From FEF_HTTP_Bridge.mq5)
  // =========================================================================
  if (req.method === 'POST' && (urlPath === '/mt5/candles' || urlPath === '/mt5/rates')) {
    const symbol = body.canonicalSymbol || body.symbol;
    const timeframe = (body.timeframe || 'H1').toUpperCase();
    const candles = body.candles;

    if (!symbol) {
      return sendJson(res, 400, { success: false, error: { code: 'MISSING_SYMBOL', message: 'Symbol is required' } });
    }

    const val = validateCandles(candles, timeframe);
    if (!val.valid) {
      return sendJson(res, 400, { success: false, error: { code: 'INVALID_CANDLES', message: val.reason } });
    }

    if (!bridgeState.candles) bridgeState.candles = {};
    if (!bridgeState.candles[symbol]) bridgeState.candles[symbol] = {};
    bridgeState.candles[symbol][timeframe] = {
      symbol,
      brokerSymbol: body.brokerSymbol || symbol,
      timeframe,
      count: candles.length,
      updatedAt: Date.now(),
      candles,
    };

    return sendJson(res, 200, {
      success: true,
      symbol,
      timeframe,
      count: candles.length,
      firstTime: candles[0].timestamp,
      lastTime: candles[candles.length - 1].timestamp,
    });
  }

  // =========================================================================
  // 7c. GET /api/candles (Query verified OHLC from Next.js / Technical Engine)
  // =========================================================================
  if (req.method === 'GET' && (urlPath === '/api/candles' || urlPath === '/mt5/candles')) {
    const parsedUrl = new URL(req.url, `http://${HOST}:${PORT}`);
    const symbol = parsedUrl.searchParams.get('symbol') || 'XAUUSD';
    const timeframe = (parsedUrl.searchParams.get('timeframe') || 'H1').toUpperCase();
    const isBundle = parsedUrl.searchParams.get('bundle') === 'true' || timeframe === 'BUNDLE';

    if (isBundle) {
      const symCandles = (bridgeState.candles && bridgeState.candles[symbol]) || {};
      const tfs = ['M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1'];
      const timeframes = {};
      let totalBars = 0;
      let lastUpdated = 0;

      for (const tf of tfs) {
        if (symCandles[tf] && Array.isArray(symCandles[tf].candles) && symCandles[tf].candles.length > 0) {
          timeframes[tf] = symCandles[tf].candles;
          totalBars += symCandles[tf].candles.length;
          if (symCandles[tf].updatedAt > lastUpdated) lastUpdated = symCandles[tf].updatedAt;
        }
      }

      const primaryCandles = timeframes[timeframe] || timeframes['H1'] || (Object.values(timeframes)[0] || []);

      return sendJson(res, 200, {
        success: Object.keys(timeframes).length > 0,
        bundle: true,
        symbol,
        timeframe,
        totalBars,
        updatedAt: lastUpdated || Date.now(),
        timeframes,
        count: primaryCandles.length,
        candles: primaryCandles,
      });
    }

    const entry = (bridgeState.candles && bridgeState.candles[symbol] && bridgeState.candles[symbol][timeframe]) || null;

    if (!entry) {
      return sendJson(res, 200, {
        success: false,
        symbol,
        timeframe,
        state: 'UNAVAILABLE',
        count: 0,
        candles: [],
        error: { code: 'CANDLES_UNAVAILABLE', message: `No verified candles available for ${symbol} on ${timeframe}` },
      });
    }

    const now = Date.now();
    const lastCandleTime = entry.candles[entry.candles.length - 1].timestamp;
    const lastCandleMs = lastCandleTime < 1e11 ? lastCandleTime * 1000 : lastCandleTime;
    const ageMs = now - (entry.updatedAt || lastCandleMs);

    return sendJson(res, 200, {
      success: true,
      symbol,
      timeframe,
      count: entry.count,
      updatedAt: entry.updatedAt,
      ageMs,
      candles: entry.candles,
    });
  }

  // =========================================================================
  // 8. GET /api/status or GET /mt5/status (Query from Next.js API / Website)
  // =========================================================================
  if (req.method === 'GET' && (urlPath === '/api/status' || urlPath === '/mt5/status' || urlPath === '/')) {
    const now = Date.now();
    const health = evaluateBridgeHealth(now);
    const effectiveMode = health.operatingMode;
    bridgeState.operatingMode = effectiveMode;
    bridgeState.mt5Connected = health.mt5Connected;
    if (bridgeState.account) {
      bridgeState.account.operatingMode = effectiveMode;
    }

    const enrichedQuotes = health.enrichedQuotes;

    return sendJson(res, 200, {
      success: true,
      transport: 'HTTP / WEBREQUEST',
      localBridge: 'ONLINE',
      bridgeReachable: health.bridgeReachable,
      terminalConnected: health.terminalConnected,
      eaHeartbeatFresh: health.eaHeartbeatFresh,
      liveQuotesAvailable: health.liveQuotesAvailable,
      diagnosticReason: health.diagnosticReason,
      mt5Connected: health.mt5Connected,
      state: health.state,
      disconnectPending: health.disconnectPending,
      consecutiveTerminalFalseCount: health.consecutiveTerminalFalseCount,
      mode: effectiveMode,
      operatingMode: effectiveMode,
      heartbeatAgeMs: health.heartbeatAgeMs,
      lastHeartbeat: bridgeState.lastHeartbeat ? new Date(bridgeState.lastHeartbeat).toISOString() : null,
      heartbeatCount: bridgeState.heartbeatCount,
      host: HOST,
      port: PORT,
      terminal: {
        ...bridgeState.terminal,
        terminalConnected: health.terminalConnected,
        lastReportedConnected: health.lastReportedTerminalConnected,
        operatingMode: effectiveMode,
      },
      account: bridgeState.account ? {
        ...bridgeState.account,
        operatingMode: effectiveMode,
      } : bridgeState.account,
      activePositionsCount: bridgeState.positions.length,
      activeOrdersCount: bridgeState.orders.length,
      quotesAvailable: Object.keys(enrichedQuotes).length,
      liveQuotesCount: health.liveQuotesCount,
      staleQuotesCount: health.staleQuotesCount,
      lastQuotePushAt: bridgeState.lastQuotePushAt ? new Date(bridgeState.lastQuotePushAt).toISOString() : null,
      lastQuoteIngestLatencyMs: bridgeState.lastQuoteIngestLatencyMs,
      quotes: enrichedQuotes,
      positions: bridgeState.positions,
      orders: bridgeState.orders,
      sessions: bridgeState.sessions,
      symbols: bridgeState.symbols,
      symbolSpecs: bridgeState.symbolSpecs || [],
      specsBySymbol: bridgeState.specsBySymbol || {},
      assetDiagnostics: bridgeState.assetDiagnostics || {},
      journal: bridgeState.journal || [],
    });
  }

  // =========================================================================
  // 9. POST /api/command (Command Dispatcher for Next.js)
  // =========================================================================
  if (req.method === 'POST' && (urlPath === '/api/command' || urlPath === '/command')) {
    const command = body.command || 'PING';
    const params = body.params || {};
    const reqId = params.requestId || body.requestId || body.reqId || params.reqId || `cmd-${Date.now()}`;

    const mutatingCommands = ['PLACE_ORDER', 'MODIFY_ORDER', 'CANCEL_ORDER', 'CLOSE_POSITION', 'CLOSE_ALL', 'DELETE_ORDER'];
    // Canonical READ_ONLY enforcement: caller payloads cannot bypass MT5_ORDER_TRANSPORT_ENABLED.
    const isTransportAllowed = Boolean(MT5_ORDER_TRANSPORT_ENABLED);
    if (!isTransportAllowed && mutatingCommands.includes(command)) {
      const lockHealth = evaluateBridgeHealth(Date.now());
      return sendJson(res, 200, {
        reqId,
        command,
        success: false,
        state: lockHealth.state,
        operatingMode: CANONICAL_EXECUTION_MODE,
        error: GLOBAL_READ_ONLY_ERROR,
        timestamp: Date.now(),
      });
    }

    if (command === 'PLACE_ORDER') {
      // 1. MT5 connection & heartbeat freshness (fail-safe)
      if (!isHeartbeatFresh()) {
        return sendJson(res, 200, {
          reqId,
          command: 'PLACE_ORDER',
          success: false,
          state: 'MT5_OFFLINE',
          error: {
            code: bridgeState.lastHeartbeat ? 'STALE_HEARTBEAT' : 'MT5_OFFLINE',
            message: 'MT5 terminal is disconnected or heartbeat is stale. Execution blocked.'
          },
          timestamp: Date.now(),
        });
      }

      // 4. Duplicate request ID check (Idempotency)
      if (executedRequestIds.has(reqId)) {
        return sendJson(res, 200, {
          reqId,
          command: 'PLACE_ORDER',
          success: false,
          state: 'REJECTED',
          error: {
            code: 'DUPLICATE_EXECUTION_REQUEST',
            message: `Duplicate execution request rejected: requestId '${reqId}' has already been processed.`
          },
          timestamp: Date.now(),
        });
      }

      const sym = params.brokerSymbol || params.symbol || body.brokerSymbol || body.symbol || 'XAUUSD';
      const volume = Number(params.volume ?? params.lots ?? body.volume ?? body.lots ?? 0);
      const direction = String(params.direction || params.orderType || body.direction || body.orderType || 'BUY').toUpperCase();
      let sl = Number(params.sl ?? params.stopLoss ?? body.sl ?? body.stopLoss ?? 0);
      let tp = Number(params.tp1 ?? params.tp ?? params.takeProfit ?? body.tp1 ?? body.tp ?? body.takeProfit ?? 0);
      if (params) {
        if (!params.tp && tp > 0) params.tp = tp;
        if (!params.tp1 && tp > 0) params.tp1 = tp;
      }

      // 5. Volume validation
      if (volume <= 0 || isNaN(volume)) {
        return sendJson(res, 200, {
          reqId,
          command: 'PLACE_ORDER',
          success: false,
          state: 'REJECTED',
          error: {
            code: 'INVALID_VOLUME',
            message: 'Order rejected: lot size must be greater than 0.'
          },
          timestamp: Date.now(),
        });
      }
      if (volume > 20.0) {
        return sendJson(res, 200, {
          reqId,
          command: 'PLACE_ORDER',
          success: false,
          state: 'REJECTED',
          error: {
            code: 'MAX_VOLUME_EXCEEDED',
            message: `Order rejected: lot size ${volume} exceeds max permitted lot size of 20.0 under Risk Guardian.`
          },
          timestamp: Date.now(),
        });
      }
      const stepCheck = Math.round(volume * 100);
      if (Math.abs(volume * 100 - stepCheck) > 0.0001) {
        return sendJson(res, 200, {
          reqId,
          command: 'PLACE_ORDER',
          success: false,
          state: 'REJECTED',
          error: {
            code: 'INVALID_VOLUME_STEP',
            message: `Order rejected: lot size ${volume} does not align with 0.01 lot step.`
          },
          timestamp: Date.now(),
        });
      }

      // 6. Stop Loss required under institutional policy (exempt for isolated ENGINEERING_DEMO_TEST where fabrication is prohibited)
      const isEngineeringDemo = Boolean(
        params.testType === 'ENGINEERING_DEMO_TEST' ||
        body.testType === 'ENGINEERING_DEMO_TEST' ||
        params.comment === 'FEF V1 DEMO ACCEPTANCE' ||
        body.comment === 'FEF V1 DEMO ACCEPTANCE' ||
        String(reqId).startsWith('ENG-DEMO-')
      );

      if (!isEngineeringDemo && (sl <= 0 || isNaN(sl))) {
        return sendJson(res, 200, {
          reqId,
          command: 'PLACE_ORDER',
          success: false,
          state: 'REJECTED',
          error: {
            code: 'INVALID_SL',
            message: 'Order rejected: valid positive Stop Loss (SL) is mandatory under institutional protection policy.'
          },
          timestamp: Date.now(),
        });
      }

      // 7. Quote validation & freshness
      const rawQuote = bridgeState.quotes[sym] || bridgeState.quotes[body.symbol || ''] || null;
      if (!rawQuote) {
        return sendJson(res, 200, {
          reqId,
          command: 'PLACE_ORDER',
          success: false,
          state: 'REJECTED',
          error: {
            code: 'QUOTE_UNAVAILABLE',
            message: `Order rejected: No broker quote available for ${sym}.`
          },
          timestamp: Date.now(),
        });
      }

      const evalResult = evaluateQuoteFreshness(sym, rawQuote, Date.now());
      if (evalResult.freshness === 'SESSION_CLOSED') {
        return sendJson(res, 200, {
          reqId,
          command: 'PLACE_ORDER',
          success: false,
          state: 'REJECTED',
          error: {
            code: 'SESSION_CLOSED',
            message: `Order rejected: Market session for ${sym} is currently closed.`
          },
          timestamp: Date.now(),
        });
      }

      if (evalResult.freshness === 'STALE' || evalResult.isStale) {
        return sendJson(res, 200, {
          reqId,
          command: 'PLACE_ORDER',
          success: false,
          state: 'REJECTED',
          error: {
            code: 'STALE_QUOTE',
            message: `Order rejected: broker quote for ${sym} is stale (${Math.round(evalResult.ageMs / 1000)}s old). Fresh live quote is strictly required.`
          },
          timestamp: Date.now(),
        });
      }

      if (rawQuote.spread > 50) {
        return sendJson(res, 200, {
          reqId,
          command: 'PLACE_ORDER',
          success: false,
          state: 'REJECTED',
          error: {
            code: 'WIDE_SPREAD',
            message: `Order rejected: broker spread (${rawQuote.spread} pips) exceeds maximum threshold.`
          },
          timestamp: Date.now(),
        });
      }

      // 8. Mandatory Trade Protection (SL & TP1 required under Phase 2B.3)
      if (!isEngineeringDemo) {
        if (sl <= 0 || isNaN(sl)) {
          return sendJson(res, 200, {
            reqId,
            command: 'PLACE_ORDER',
            success: false,
            state: 'REJECTED',
            error: {
              code: 'MISSING_SL',
              message: 'Order rejected: valid positive Stop Loss (SL) is mandatory under institutional protection policy.'
            },
            timestamp: Date.now(),
          });
        }
        if (tp <= 0 || isNaN(tp)) {
          return sendJson(res, 200, {
            reqId,
            command: 'PLACE_ORDER',
            success: false,
            state: 'REJECTED',
            error: {
              code: 'MISSING_TP1',
              message: 'Order rejected: valid positive Take Profit 1 (TP1) is mandatory under institutional protection policy.'
            },
            timestamp: Date.now(),
          });
        }

        const entryRef = direction === 'BUY' ? rawQuote.ask : rawQuote.bid;

        // Dynamic Live Pip Re-anchoring if planned reference price was provided
        const plannedRef = Number((params && (params.plannedPrice || params.plannedEntry)) || body.plannedPrice || body.plannedEntry || 0);
        if (plannedRef > 0 && Math.abs(plannedRef - entryRef) > 1e-6) {
          const slDistance = Math.abs(plannedRef - sl);
          const tpDistance = Math.abs(plannedRef - tp);
          const digits = rawQuote.digits || 5;
          if (direction === 'BUY') {
            sl = Number((entryRef - slDistance).toFixed(digits));
            tp = Number((entryRef + tpDistance).toFixed(digits));
          } else {
            sl = Number((entryRef + slDistance).toFixed(digits));
            tp = Number((entryRef - tpDistance).toFixed(digits));
          }
          if (params) {
            params.sl = sl;
            params.tp = tp;
            params.tp1 = tp;
          }
        }

        const slDist = Math.abs(entryRef - sl);
        const tpDist = Math.abs(tp - entryRef);

        if (direction === 'BUY') {
          if (sl >= entryRef) {
            return sendJson(res, 200, {
              reqId,
              command: 'PLACE_ORDER',
              success: false,
              state: 'REJECTED',
              error: {
                code: 'INVALID_GEOMETRY',
                message: `Order rejected: BUY Stop Loss (${sl}) must be strictly below Entry (${entryRef}).`
              },
              timestamp: Date.now(),
            });
          }
          if (tp <= entryRef) {
            return sendJson(res, 200, {
              reqId,
              command: 'PLACE_ORDER',
              success: false,
              state: 'REJECTED',
              error: {
                code: 'INVALID_GEOMETRY',
                message: `Order rejected: BUY Take Profit (${tp}) must be strictly above Entry (${entryRef}).`
              },
              timestamp: Date.now(),
            });
          }
        } else {
          // SELL
          if (sl <= entryRef) {
            return sendJson(res, 200, {
              reqId,
              command: 'PLACE_ORDER',
              success: false,
              state: 'REJECTED',
              error: {
                code: 'INVALID_GEOMETRY',
                message: `Order rejected: SELL Stop Loss (${sl}) must be strictly above Entry (${entryRef}).`
              },
              timestamp: Date.now(),
            });
          }
          if (tp >= entryRef) {
            return sendJson(res, 200, {
              reqId,
              command: 'PLACE_ORDER',
              success: false,
              state: 'REJECTED',
              error: {
                code: 'INVALID_GEOMETRY',
                message: `Order rejected: SELL Take Profit (${tp}) must be strictly below Entry (${entryRef}).`
              },
              timestamp: Date.now(),
            });
          }
        }

        // Stops level validation
        const point = rawQuote.point || 0.001;
        const stopsLevel = rawQuote.stopsLevel || 0;
        const minStopDist = stopsLevel * point;
        if (stopsLevel > 0 && minStopDist > 0) {
          if (slDist < minStopDist - 1e-9 || tpDist < minStopDist - 1e-9) {
            return sendJson(res, 200, {
              reqId,
              command: 'PLACE_ORDER',
              success: false,
              state: 'REJECTED',
              error: {
                code: 'BROKER_STOP_LEVEL_VIOLATION',
                message: `Order rejected: SL or TP distance is within broker minimum stops level (${stopsLevel} points = ${minStopDist.toFixed(4)} distance).`
              },
              timestamp: Date.now(),
            });
          }
        }
      }

      // 8. Free margin check
      const estPrice = rawQuote ? rawQuote.ask : (Number(params.price || body.price) || 2650);
      const estMarginRequired = (volume * 100 * estPrice) / 500;
      if (bridgeState.account.freeMargin < estMarginRequired || (bridgeState.account.freeMargin > 0 && bridgeState.account.freeMargin < 20)) {
        return sendJson(res, 200, {
          reqId,
          command: 'PLACE_ORDER',
          success: false,
          state: 'REJECTED',
          error: {
            code: 'INSUFFICIENT_MARGIN',
            message: `Order rejected: estimated required margin ($${estMarginRequired.toFixed(2)}) exceeds free margin ($${bridgeState.account.freeMargin.toFixed(2)}).`
          },
          timestamp: Date.now(),
        });
      }

      // Queue order for EA dispatch
      const orderPayload = {
        requestId: reqId,
        symbol: sym,
        canonicalSymbol: params.canonicalSymbol || body.symbol || sym,
        brokerSymbol: sym,
        direction,
        orderType: direction, // "BUY" or "SELL" for EA
        volume,
        entryReference: Number(params.entryReference || body.price || (rawQuote ? (direction === 'BUY' ? rawQuote.ask : rawQuote.bid) : 0)),
        stopLoss: sl,
        takeProfit: tp,
        sl: sl,
        tp: tp,
        magic: Number(params.magic || bridgeState.terminal.magic || 8882026),
        comment: String(params.comment || 'FEF V1 DEMO ACCEPTANCE'),
        testType: isEngineeringDemo ? 'ENGINEERING_DEMO_TEST' : undefined,
        timestamp: Date.now()
      };

      pendingOrdersQueue.push(orderPayload);
      console.log(`[BRIDGE] Queued order for MT5: ReqID=${orderPayload.requestId} | ${orderPayload.symbol} ${orderPayload.direction} ${orderPayload.volume} lots (SL: ${orderPayload.sl}, TP: ${orderPayload.tp})`);

      // Await EA execution result via Promise (10000ms timeout)
      const timeoutMs = 10000;
      const executionPromise = new Promise((resolve) => {
        const timer = setTimeout(() => {
          orderWaiters.delete(reqId);
          resolve({
            success: false,
            error: {
              code: 'EXECUTION_TIMEOUT',
              message: `Demo order dispatch timed out after ${timeoutMs}ms awaiting MT5 EA fill.`
            }
          });
        }, timeoutMs);

        orderWaiters.set(reqId, { resolve, timer });
      });

      const execResult = await executionPromise;
      if (!execResult.success) {
        return sendJson(res, 200, {
          reqId,
          command: 'PLACE_ORDER',
          success: false,
          state: 'REJECTED',
          error: execResult.error || {
            code: 'BROKER_REJECTED',
            message: 'Demo order rejected by broker.'
          },
          timestamp: Date.now(),
        });
      }

      return sendJson(res, 200, {
        reqId,
        command: 'PLACE_ORDER',
        success: true,
        state: 'CONNECTED_DEMO_EXECUTION',
        data: execResult,
        timestamp: Date.now(),
      });
    }

    const cmdHealth = evaluateBridgeHealth(Date.now());
    const isConnected = cmdHealth.mt5Connected;
    const authMode = cmdHealth.operatingMode;
    bridgeState.operatingMode = authMode;
    bridgeState.mt5Connected = isConnected;
    if (bridgeState.account) bridgeState.account.operatingMode = authMode;

    if (command === 'PING') {
      return sendJson(res, 200, {
        reqId,
        command: 'PING',
        success: true,
        state: isConnected ? (authMode === 'DEMO_EXECUTION' ? 'CONNECTED_DEMO_EXECUTION' : 'CONNECTED_READ_ONLY') : 'MT5_OFFLINE',
        data: {
          status: 'PONG',
          transport: 'HTTP / WEBREQUEST',
          localBridge: 'ONLINE',
          bridgeReachable: true,
          terminalConnected: cmdHealth.terminalConnected,
          eaHeartbeatFresh: cmdHealth.eaHeartbeatFresh,
          liveQuotesAvailable: cmdHealth.liveQuotesAvailable,
          diagnosticReason: cmdHealth.diagnosticReason,
          mt5Connected: isConnected,
          operatingMode: authMode,
          heartbeatAgeMs: cmdHealth.heartbeatAgeMs,
          terminalBuild: bridgeState.terminal.build,
          serverTime: new Date().toISOString(),
          magicNumber: bridgeState.terminal.magic,
        },
        timestamp: Date.now(),
      });
    }

    if (command === 'GET_TERMINAL_STATUS') {
      return sendJson(res, 200, {
        reqId,
        command: 'GET_TERMINAL_STATUS',
        success: true,
        state: isConnected ? (authMode === 'DEMO_EXECUTION' ? 'CONNECTED_DEMO_EXECUTION' : 'CONNECTED_READ_ONLY') : 'MT5_OFFLINE',
        data: {
          bridgeReachable: true,
          terminalConnected: cmdHealth.terminalConnected,
          brokerConnected: isConnected,
          eaHeartbeatFresh: cmdHealth.eaHeartbeatFresh,
          liveQuotesAvailable: cmdHealth.liveQuotesAvailable,
          diagnosticReason: cmdHealth.diagnosticReason,
          brokerName: bridgeState.terminal.broker,
          brokerServer: bridgeState.terminal.server,
          terminalBuild: bridgeState.terminal.build,
          tradeAllowed: bridgeState.account.tradeAllowed,
          tradeExpert: true,
          pingToBrokerMs: 12,
          bridgeVersion: '1.2.0-HTTP',
          transport: 'HTTP / WEBREQUEST',
          operatingMode: authMode,
          heartbeatAgeMs: cmdHealth.heartbeatAgeMs,
          lastHeartbeat: bridgeState.lastHeartbeat ? new Date(bridgeState.lastHeartbeat).toISOString() : null,
        },
        timestamp: Date.now(),
      });
    }

    if (command === 'GET_ACCOUNT') {
      if (bridgeState.account) {
        bridgeState.account.operatingMode = authMode;
      }
      return sendJson(res, 200, {
        reqId,
        command: 'GET_ACCOUNT',
        success: true,
        state: isConnected ? (authMode === 'DEMO_EXECUTION' ? 'CONNECTED_DEMO_EXECUTION' : 'CONNECTED_READ_ONLY') : 'MT5_OFFLINE',
        data: bridgeState.account,
        timestamp: Date.now(),
      });
    }

    if (command === 'GET_QUOTE') {
      const sym = body.symbol || 'XAUUSD';
      const rawQuote = bridgeState.quotes[sym] || null;
      if (!rawQuote) {
        return sendJson(res, 200, {
          reqId,
          command: 'GET_QUOTE',
          success: false,
          state: isConnected ? (authMode === 'DEMO_EXECUTION' ? 'CONNECTED_DEMO_EXECUTION' : 'CONNECTED_READ_ONLY') : 'MT5_OFFLINE',
          error: {
            code: 'QUOTE_NOT_AVAILABLE',
            message: `No active quote pushed for symbol ${sym}`,
          },
          timestamp: Date.now(),
        });
      }

      const evalResult = evaluateQuoteFreshness(rawQuote.canonicalSymbol || sym, rawQuote, Date.now());
      const enriched = {
        ...rawQuote,
        freshness: evalResult.freshness,
        isStale: evalResult.isStale,
        ageMs: evalResult.ageMs,
        freshnessReason: evalResult.reason,
      };

      return sendJson(res, 200, {
        reqId,
        command: 'GET_QUOTE',
        success: true,
        state: isConnected ? (authMode === 'DEMO_EXECUTION' ? 'CONNECTED_DEMO_EXECUTION' : 'CONNECTED_READ_ONLY') : 'MT5_OFFLINE',
        data: enriched,
        timestamp: Date.now(),
      });
    }

    if (command === 'GET_POSITIONS') {
      return sendJson(res, 200, {
        reqId,
        command: 'GET_POSITIONS',
        success: true,
        state: isConnected ? 'CONNECTED_READ_ONLY' : 'MT5_OFFLINE',
        data: { positions: bridgeState.positions },
        timestamp: Date.now(),
      });
    }

    if (command === 'GET_PENDING_ORDERS') {
      return sendJson(res, 200, {
        reqId,
        command: 'GET_PENDING_ORDERS',
        success: true,
        state: isConnected ? 'CONNECTED_READ_ONLY' : 'MT5_OFFLINE',
        data: { orders: bridgeState.orders },
        timestamp: Date.now(),
      });
    }

    if (command === 'GET_SYMBOLS') {
      return sendJson(res, 200, {
        reqId,
        command: 'GET_SYMBOLS',
        success: true,
        state: isConnected ? 'CONNECTED_READ_ONLY' : 'MT5_OFFLINE',
        data: {
          symbols: bridgeState.symbols,
          symbolSpecs: bridgeState.symbolSpecs || [],
          specsBySymbol: bridgeState.specsBySymbol || {}
        },
        timestamp: Date.now(),
      });
    }

    if (command === 'GET_SYMBOL_INFO') {
      const sym = body.symbol || params.symbol || '';
      const spec = bridgeState.specsBySymbol ? bridgeState.specsBySymbol[sym] : null;
      return sendJson(res, 200, {
        reqId,
        command: 'GET_SYMBOL_INFO',
        success: true,
        state: isConnected ? 'CONNECTED_READ_ONLY' : 'MT5_OFFLINE',
        data: spec || null,
        timestamp: Date.now(),
      });
    }

    if (command === 'GET_BROKER_SESSIONS') {
      const sym = body.symbol || 'XAUUSD';
      const session = bridgeState.sessions[sym] || {
        brokerSymbol: sym,
        tradeMode: 'FULL',
        sessionStart: '00:00:00',
        sessionEnd: '23:59:59',
        serverTime: new Date().toISOString(),
        marketAvailable: true,
      };
      return sendJson(res, 200, {
        reqId,
        command: 'GET_BROKER_SESSIONS',
        success: true,
        state: isConnected ? 'CONNECTED_READ_ONLY' : 'MT5_OFFLINE',
        data: session,
        timestamp: Date.now(),
      });
    }

    if (command === 'GET_CANDLES') {
      const sym = body.symbol || (params && params.symbol) || 'XAUUSD';
      const tf = ((body.params && body.params.timeframe) || body.timeframe || (params && params.timeframe) || 'H1').toUpperCase();
      const entry = (bridgeState.candles && bridgeState.candles[sym] && bridgeState.candles[sym][tf]) || null;

      if (!entry) {
        return sendJson(res, 200, {
          reqId,
          command: 'GET_CANDLES',
          success: false,
          state: 'UNAVAILABLE',
          data: { symbol: sym, timeframe: tf, count: 0, candles: [] },
          error: { code: 'CANDLES_UNAVAILABLE', message: `No verified candles available for ${sym} on ${tf}` },
          timestamp: Date.now(),
        });
      }

      return sendJson(res, 200, {
        reqId,
        command: 'GET_CANDLES',
        success: true,
        state: 'VERIFIED_LIVE',
        data: {
          symbol: sym,
          brokerSymbol: entry.brokerSymbol,
          timeframe: tf,
          count: entry.count,
          updatedAt: entry.updatedAt,
          candles: entry.candles,
        },
        timestamp: Date.now(),
      });
    }

    return sendJson(res, 200, {
      reqId,
      command,
      success: false,
      error: { code: 'UNKNOWN_COMMAND', message: `Unknown command '${command}'` },
      timestamp: Date.now(),
    });
  }

  // Fallback 404
  return sendJson(res, 404, {
    success: false,
    error: { code: 'NOT_FOUND', message: `Route ${req.method} ${urlPath} not found` },
  });
}

// Create HTTP Server with persistent loopback keep-alive tuning
const server = http.createServer(handleHttpRequest);
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.requestTimeout = 15000;

// Start Server strictly binding to 127.0.0.1
if (require.main === module) {
  server.listen(PORT, HOST, () => {
    logBridgeEvent('BRIDGE_START', { host: HOST, port: PORT, mode: CANONICAL_EXECUTION_MODE, authEnabled: Boolean(VALID_TOKEN) });
    console.log('====================================================');
    console.log('FEF MT5 HTTP BRIDGE ONLINE');
    console.log(`Listening on ${HOST}:${PORT}`);
    console.log('Mode: READ_ONLY (SAFE STARTUP DEFAULT)');
    console.log('Auth: ENABLED');
    console.log('Waiting for FEF_HTTP_Bridge.mq5');
    console.log('====================================================');
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      logBridgeEvent('BRIDGE_DUPLICATE_PORT', { host: HOST, port: PORT, code: err.code });
      console.error(`✕ ERROR: Port ${PORT} is already in use on ${HOST}!`);
    } else {
      logBridgeEvent('BRIDGE_SERVER_ERROR', { code: err.code || 'UNKNOWN', message: err.message });
      console.error('✕ HTTP Bridge Server Error:', err);
    }
    process.exit(1);
  });
}

function setOperatingMode(mode) {
  if (mode === 'LIVE' || mode === 'LIVE_EXECUTION') {
    throw new Error('LIVE_EXECUTION_LOCKED: Live trading is strictly disabled and locked.');
  }
  bridgeState.operatingMode = CANONICAL_EXECUTION_MODE;
  bridgeState.account.operatingMode = CANONICAL_EXECUTION_MODE;
}

module.exports = {
  server,
  handleHttpRequest,
  bridgeState,
  PORT,
  HOST,
  VALID_TOKEN,
  HEARTBEAT_TIMEOUT_MS,
  maskAccount,
  isAuthorized,
  timingSafeEqualStr,
  getCorsHeaders,
  ALLOWED_CORS_ORIGINS,
  isHeartbeatFresh,
  evaluateBridgeHealth,
  executedRequestIds,
  pendingOrdersQueue,
  orderWaiters,
  setOperatingMode,
  getAuthoritativeOperatingMode,
  isMarketSessionOpen,
  evaluateQuoteFreshness,
  validateCandles,
};
