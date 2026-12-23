/**
 * FEF CORTEX — LAYERED MT5 CONNECTION TRUTH MODEL
 *
 * Separates every layer of the MT5 telemetry pipeline so a single failure
 * (e.g., API restart or unconfigured remote relay) is NEVER misreported as
 * a broker or MT5 terminal disconnect, and stale data / HTTP 200 alone can
 * NEVER be promoted to CONNECTED_READ_ONLY.
 *
 * Pure, deterministic, read-only, zero secret/account-login leakage.
 */

import { HEARTBEAT_EXPIRED_THRESHOLD_MS, HEARTBEAT_FRESH_THRESHOLD_MS } from './connectivity-policy';
import { CANONICAL_EXECUTION_MODE } from '../execution/execution-policy';

export type TerminalLayerState = 'CONNECTED' | 'DISCONNECTED' | 'UNKNOWN';
export type EaLayerState = 'HEARTBEAT_FRESH' | 'HEARTBEAT_STALE' | 'NOT_ATTACHED' | 'UNKNOWN';
export type BridgeLayerState = 'ONLINE' | 'OFFLINE' | 'UNKNOWN';
export type ConnectorLayerState = 'ONLINE' | 'OFFLINE' | 'UNKNOWN';
export type ApiLayerState = 'AVAILABLE' | 'UNAVAILABLE' | 'UNKNOWN';
export type RemoteTelemetryLayerState = 'LIVE' | 'STALE' | 'UNAVAILABLE' | 'NOT_CONFIGURED';

export type OverallCockpitState =
  | 'CONNECTED_READ_ONLY'
  | 'PARTIALLY_CONNECTED'
  | 'DISCONNECTED'
  | 'TELEMETRY_UNAVAILABLE'
  | 'TELEMETRY_STALE'
  | 'CONFIGURATION_REQUIRED'
  | 'AUTHENTICATION_FAILED'
  | 'UNKNOWN';

export interface ConnectionTruthInput {
  apiAvailable?: boolean | null;
  bridgeReachable?: boolean | null;
  terminalConnected?: boolean | null;
  eaHeartbeatPresent?: boolean | null;
  eaHeartbeatFresh?: boolean | null;
  heartbeatAgeMs?: number | null;
  connectorOnline?: boolean | null;
  isRemote?: boolean;
  relayConfigured?: boolean | null;
  liveQuotesAvailable?: boolean | null;
  authValid?: boolean | null;
  invalidTelemetry?: boolean;
  lastUpdatedAt?: string | number | null;
  diagnosticReason?: string | null;
  nowMs?: number;
}

export interface ConnectionTruthSnapshot {
  layers: {
    mt5Terminal: TerminalLayerState;
    ea: EaLayerState;
    localBridge: BridgeLayerState;
    connectorAgent: ConnectorLayerState;
    api: ApiLayerState;
    remoteTelemetry: RemoteTelemetryLayerState;
  };
  overall: OverallCockpitState;
  statusLabel: string;
  diagnosticReason: string;
  operatingMode: 'READ_ONLY';
  isExecutable: false;
  telemetryAgeMs: number | null;
  lastUpdatedIso: string | null;
  liveQuotesAvailable: boolean;
}

function normalizeAgeMs(raw: number | null | undefined): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
  return Math.floor(raw);
}

function normalizeTimestampIso(raw: string | number | null | undefined): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const ms = typeof raw === 'number' ? raw : Date.parse(raw);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

function sanitizeReason(raw: string | null | undefined, fallback: string): string {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  return raw.trim().slice(0, 96).replace(/[^A-Z0-9_:\- ]/gi, '');
}

export function evaluateConnectionTruth(input: ConnectionTruthInput): ConnectionTruthSnapshot {
  const telemetryAgeMs = normalizeAgeMs(input.heartbeatAgeMs);
  const lastUpdatedIso = normalizeTimestampIso(input.lastUpdatedAt);
  const isRemote = Boolean(input.isRemote);

  // 1. API Layer
  const api: ApiLayerState =
    input.apiAvailable === true
      ? 'AVAILABLE'
      : input.apiAvailable === false
      ? 'UNAVAILABLE'
      : 'UNKNOWN';

  // 2. Connector Agent Layer
  const connectorAgent: ConnectorLayerState =
    input.connectorOnline === true
      ? 'ONLINE'
      : input.connectorOnline === false
      ? 'OFFLINE'
      : 'UNKNOWN';

  // 3. Invalid telemetry or missing auth fails closed immediately
  if (input.authValid === false) {
    return {
      layers: {
        mt5Terminal: 'UNKNOWN',
        ea: 'UNKNOWN',
        localBridge: 'UNKNOWN',
        connectorAgent,
        api,
        remoteTelemetry: isRemote ? 'UNAVAILABLE' : 'NOT_CONFIGURED',
      },
      overall: 'AUTHENTICATION_FAILED',
      statusLabel: isRemote ? 'CLOUD AUTHENTICATION FAILED' : 'AUTHENTICATION REQUIRED',
      diagnosticReason: sanitizeReason(input.diagnosticReason, 'AUTH_FAILED'),
      operatingMode: CANONICAL_EXECUTION_MODE,
      isExecutable: false,
      telemetryAgeMs,
      lastUpdatedIso,
      liveQuotesAvailable: false,
    };
  }

  if (input.invalidTelemetry === true) {
    return {
      layers: {
        mt5Terminal: 'UNKNOWN',
        ea: 'UNKNOWN',
        localBridge: input.bridgeReachable === true ? 'ONLINE' : input.bridgeReachable === false ? 'OFFLINE' : 'UNKNOWN',
        connectorAgent,
        api,
        remoteTelemetry: isRemote ? 'UNAVAILABLE' : 'NOT_CONFIGURED',
      },
      overall: 'TELEMETRY_UNAVAILABLE',
      statusLabel: 'INVALID TELEMETRY PAYLOAD',
      diagnosticReason: sanitizeReason(input.diagnosticReason, 'INVALID_TELEMETRY_SCHEMA'),
      operatingMode: CANONICAL_EXECUTION_MODE,
      isExecutable: false,
      telemetryAgeMs,
      lastUpdatedIso,
      liveQuotesAvailable: false,
    };
  }

  // 4. API Unavailable — NEVER label as broker disconnected
  if (api === 'UNAVAILABLE') {
    return {
      layers: {
        mt5Terminal: 'UNKNOWN',
        ea: 'UNKNOWN',
        localBridge: 'UNKNOWN',
        connectorAgent,
        api: 'UNAVAILABLE',
        remoteTelemetry: isRemote ? 'UNAVAILABLE' : (input.relayConfigured === false ? 'NOT_CONFIGURED' : 'UNAVAILABLE'),
      },
      overall: 'TELEMETRY_UNAVAILABLE',
      statusLabel: 'API TEMPORARILY UNAVAILABLE',
      diagnosticReason: sanitizeReason(input.diagnosticReason, 'API_UNAVAILABLE'),
      operatingMode: CANONICAL_EXECUTION_MODE,
      isExecutable: false,
      telemetryAgeMs,
      lastUpdatedIso,
      liveQuotesAvailable: false,
    };
  }

  // 5. Remote Relay Not Configured (honest cloud-vs-local state)
  if (isRemote && input.relayConfigured === false) {
    return {
      layers: {
        mt5Terminal: 'UNKNOWN',
        ea: 'UNKNOWN',
        localBridge: input.bridgeReachable === true ? 'ONLINE' : input.bridgeReachable === false ? 'OFFLINE' : 'UNKNOWN',
        connectorAgent,
        api,
        remoteTelemetry: 'NOT_CONFIGURED',
      },
      overall: 'CONFIGURATION_REQUIRED',
      statusLabel: 'REMOTE RELAY NOT CONFIGURED',
      diagnosticReason: sanitizeReason(input.diagnosticReason, 'REMOTE_RELAY_NOT_CONFIGURED'),
      operatingMode: CANONICAL_EXECUTION_MODE,
      isExecutable: false,
      telemetryAgeMs,
      lastUpdatedIso,
      liveQuotesAvailable: false,
    };
  }

  // 6. Bridge Layer
  const localBridge: BridgeLayerState =
    input.bridgeReachable === true
      ? 'ONLINE'
      : input.bridgeReachable === false
      ? 'OFFLINE'
      : 'UNKNOWN';

  // 7. EA Heartbeat Layer
  const derivedFresh =
    typeof input.eaHeartbeatFresh === 'boolean'
      ? input.eaHeartbeatFresh
      : telemetryAgeMs !== null
      ? telemetryAgeMs <= HEARTBEAT_EXPIRED_THRESHOLD_MS
      : false;

  let ea: EaLayerState;
  if (localBridge === 'OFFLINE') {
    ea = 'UNKNOWN';
  } else if (input.eaHeartbeatPresent === false && telemetryAgeMs === null) {
    ea = 'NOT_ATTACHED';
  } else if (derivedFresh && (telemetryAgeMs === null || telemetryAgeMs <= HEARTBEAT_FRESH_THRESHOLD_MS)) {
    ea = 'HEARTBEAT_FRESH';
  } else if (input.eaHeartbeatPresent === true || telemetryAgeMs !== null) {
    ea = 'HEARTBEAT_STALE';
  } else {
    ea = 'UNKNOWN';
  }

  // 8. MT5 Terminal Layer
  let mt5Terminal: TerminalLayerState;
  if (localBridge === 'OFFLINE' || ea === 'NOT_ATTACHED') {
    mt5Terminal = 'UNKNOWN';
  } else if (input.terminalConnected === true && derivedFresh) {
    mt5Terminal = 'CONNECTED';
  } else if (input.terminalConnected === false) {
    mt5Terminal = 'DISCONNECTED';
  } else {
    mt5Terminal = 'UNKNOWN';
  }

  // 9. Remote Telemetry Layer
  let remoteTelemetry: RemoteTelemetryLayerState;
  if (!isRemote) {
    remoteTelemetry = input.relayConfigured === false ? 'NOT_CONFIGURED' : 'UNAVAILABLE';
  } else if (localBridge === 'OFFLINE') {
    remoteTelemetry = 'UNAVAILABLE';
  } else if (ea === 'HEARTBEAT_FRESH' && mt5Terminal === 'CONNECTED') {
    remoteTelemetry = 'LIVE';
  } else if (ea === 'HEARTBEAT_STALE') {
    remoteTelemetry = 'STALE';
  } else {
    remoteTelemetry = 'UNAVAILABLE';
  }

  // 10. Overall Cockpit Truth
  const allUnknown =
    api === 'UNKNOWN' &&
    localBridge === 'UNKNOWN' &&
    ea === 'UNKNOWN' &&
    mt5Terminal === 'UNKNOWN';

  if (allUnknown) {
    return {
      layers: { mt5Terminal, ea, localBridge, connectorAgent, api, remoteTelemetry },
      overall: 'UNKNOWN',
      statusLabel: 'MT5 STATUS UNKNOWN',
      diagnosticReason: sanitizeReason(input.diagnosticReason, 'INSUFFICIENT_TELEMETRY_EVIDENCE'),
      operatingMode: CANONICAL_EXECUTION_MODE,
      isExecutable: false,
      telemetryAgeMs,
      lastUpdatedIso,
      liveQuotesAvailable: false,
    };
  }

  // Full live READ_ONLY requires API available (or unspecified local bridge test) + bridge ONLINE + terminal CONNECTED + fresh heartbeat
  const canBeLive =
    api === 'AVAILABLE' &&
    localBridge === 'ONLINE' &&
    mt5Terminal === 'CONNECTED' &&
    ea === 'HEARTBEAT_FRESH' &&
    connectorAgent !== 'OFFLINE';

  if (canBeLive) {
    const quotesLive = input.liveQuotesAvailable === true;
    return {
      layers: { mt5Terminal, ea, localBridge, connectorAgent, api, remoteTelemetry },
      overall: 'CONNECTED_READ_ONLY',
      statusLabel: quotesLive ? 'MT5 CONNECTED / READ ONLY' : 'MT5 CONNECTED / NO LIVE QUOTES',
      diagnosticReason: sanitizeReason(
        input.diagnosticReason,
        quotesLive ? 'LIVE_TELEMETRY_ACTIVE' : 'CONNECTED_NO_LIVE_QUOTES'
      ),
      operatingMode: CANONICAL_EXECUTION_MODE,
      isExecutable: false,
      telemetryAgeMs,
      lastUpdatedIso,
      liveQuotesAvailable: quotesLive,
    };
  }

  if (localBridge === 'OFFLINE') {
    return {
      layers: { mt5Terminal, ea, localBridge, connectorAgent, api, remoteTelemetry },
      overall: isRemote ? 'TELEMETRY_UNAVAILABLE' : 'DISCONNECTED',
      statusLabel: isRemote ? 'CLOUD TELEMETRY UNAVAILABLE' : 'LOCAL BRIDGE OFFLINE',
      diagnosticReason: sanitizeReason(
        input.diagnosticReason,
        isRemote ? 'REMOTE_RELAY_UNREACHABLE' : 'BRIDGE_OFFLINE'
      ),
      operatingMode: CANONICAL_EXECUTION_MODE,
      isExecutable: false,
      telemetryAgeMs,
      lastUpdatedIso,
      liveQuotesAvailable: false,
    };
  }

  if (mt5Terminal === 'DISCONNECTED') {
    return {
      layers: { mt5Terminal, ea, localBridge, connectorAgent, api, remoteTelemetry },
      overall: 'DISCONNECTED',
      statusLabel: 'MT5 TERMINAL DISCONNECTED',
      diagnosticReason: sanitizeReason(input.diagnosticReason, 'MT5_TERMINAL_DISCONNECTED'),
      operatingMode: CANONICAL_EXECUTION_MODE,
      isExecutable: false,
      telemetryAgeMs,
      lastUpdatedIso,
      liveQuotesAvailable: false,
    };
  }

  if (ea === 'NOT_ATTACHED') {
    return {
      layers: { mt5Terminal, ea, localBridge, connectorAgent, api, remoteTelemetry },
      overall: 'PARTIALLY_CONNECTED',
      statusLabel: 'LOCAL BRIDGE ONLINE — NO EA',
      diagnosticReason: sanitizeReason(input.diagnosticReason, 'NO_EA_HEARTBEAT'),
      operatingMode: CANONICAL_EXECUTION_MODE,
      isExecutable: false,
      telemetryAgeMs,
      lastUpdatedIso,
      liveQuotesAvailable: false,
    };
  }

  if (ea === 'HEARTBEAT_STALE') {
    return {
      layers: { mt5Terminal, ea, localBridge, connectorAgent, api, remoteTelemetry },
      overall: 'TELEMETRY_STALE',
      statusLabel: 'LAST TELEMETRY STALE',
      diagnosticReason: sanitizeReason(input.diagnosticReason, 'EA_HEARTBEAT_STALE'),
      operatingMode: CANONICAL_EXECUTION_MODE,
      isExecutable: false,
      telemetryAgeMs,
      lastUpdatedIso,
      liveQuotesAvailable: false,
    };
  }

  if (connectorAgent === 'OFFLINE' && localBridge === 'ONLINE' && mt5Terminal === 'CONNECTED') {
    return {
      layers: { mt5Terminal, ea, localBridge, connectorAgent, api, remoteTelemetry },
      overall: 'PARTIALLY_CONNECTED',
      statusLabel: 'CONNECTOR AGENT OFFLINE',
      diagnosticReason: sanitizeReason(input.diagnosticReason, 'CONNECTOR_AGENT_OFFLINE'),
      operatingMode: CANONICAL_EXECUTION_MODE,
      isExecutable: false,
      telemetryAgeMs,
      lastUpdatedIso,
      liveQuotesAvailable: false,
    };
  }

  return {
    layers: { mt5Terminal, ea, localBridge, connectorAgent, api, remoteTelemetry },
    overall: 'UNKNOWN',
    statusLabel: 'MT5 STATUS UNKNOWN',
    diagnosticReason: sanitizeReason(input.diagnosticReason, 'INSUFFICIENT_TELEMETRY_EVIDENCE'),
    operatingMode: CANONICAL_EXECUTION_MODE,
    isExecutable: false,
    telemetryAgeMs,
    lastUpdatedIso,
    liveQuotesAvailable: false,
  };
}
