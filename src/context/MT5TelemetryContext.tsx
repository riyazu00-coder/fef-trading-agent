'use client';

import React, { createContext, useContext, useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { useActiveAsset } from './ActiveAssetContext';
import {
  MT5UnifiedTelemetry,
  MT5ActiveSymbolTelemetry,
  MT5TelemetryStatus,
  compareBrokerQuote,
  deriveAccountRiskContext,
  filterPositionsForSymbol,
  filterOrdersForSymbol
} from '@/lib/bridge/mt5-telemetry-state';
import { symbolDirectory } from '@/lib/bridge/symbol-mapper';
import {
  ConnectivityState,
  HEARTBEAT_EXPIRED_THRESHOLD_MS,
  evaluateConnectivityStatus
} from '@/lib/bridge/connectivity-policy';
import { CANONICAL_EXECUTION_MODE } from '@/lib/execution/execution-policy';

interface MT5TelemetryContextType {
  telemetry: MT5UnifiedTelemetry;
  activeTelemetry: MT5ActiveSymbolTelemetry | null;
  telemetryStatus: MT5TelemetryStatus;
  isMt5Connected: boolean;
  isLocalBridgeOnline: boolean;
  refreshTelemetry: () => Promise<void>;
  lastSyncTimestamp: number;
}

const INITIAL_TELEMETRY: MT5UnifiedTelemetry = {
  localBridgeOnline: false,
  bridgeReachable: false,
  terminalConnected: false,
  eaHeartbeatFresh: false,
  liveQuotesAvailable: false,
  diagnosticReason: 'NOT_CONFIGURED',
  telemetryStatus: 'OFFLINE',
  mt5Connected: false,
  state: 'NOT_CONFIGURED',
  transport: 'HTTP / WEBREQUEST',
  heartbeatAgeMs: null,
  lastHeartbeat: null,
  terminal: null,
  account: null,
  allPositions: [],
  allPendingOrders: [],
  allQuotes: {},
  operatingMode: 'READ_ONLY',
  readOnlyLockActive: true,
  lastSyncTimestamp: 0
};

const MT5TelemetryContext = createContext<MT5TelemetryContextType | null>(null);

export const MT5TelemetryProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { activeSymbol, activeAsset } = useActiveAsset();
  const [telemetry, setTelemetry] = useState<MT5UnifiedTelemetry>(INITIAL_TELEMETRY);
  const isFetchingRef = useRef<boolean>(false);

  // Anti-flap tracking refs and generation guard
  const consecutiveFailuresRef = useRef<number>(0);
  const lastSuccessTimeRef = useRef<number>(Date.now());
  const connectionStateRef = useRef<ConnectivityState>('OFFLINE');
  const telemetryGenRef = useRef<number>(0);

  // Single-flight fetch to retrieve complete status & telemetry with anti-flap hysteresis
  const refreshTelemetry = useCallback(async () => {
    if (isFetchingRef.current) return;
    isFetchingRef.current = true;
    const currentGen = ++telemetryGenRef.current;

    try {
      let data: any = null;
      let localOnline = false;
      let mt5Online = false;
      let isRemote = false;

      // 1. Try local bridge / cloud ingress endpoint first
      try {
        const res = await fetch('/api/bridge/mt5?action=TELEMETRY', {
          headers: { 'Cache-Control': 'no-cache' }
        });
        if (res.ok) {
          const localData = await res.json();
          if (localData && typeof localData === 'object') {
            data = localData;
            localOnline = localData.bridgeReachable === true || localData.localBridge === 'ONLINE';
            const localHbAge =
              typeof localData.heartbeatAgeMs === 'number' && Number.isFinite(localData.heartbeatAgeMs) && localData.heartbeatAgeMs >= 0
                ? localData.heartbeatAgeMs
                : null;
            const localHbFresh = typeof localData.eaHeartbeatFresh === 'boolean'
              ? localData.eaHeartbeatFresh
              : (localHbAge !== null && localHbAge <= HEARTBEAT_EXPIRED_THRESHOLD_MS);
            const localTermConnected =
              localData.terminalConnected === true ||
              localData.terminal?.terminalConnected === true ||
              localData.terminal?.connected === true;
            mt5Online = Boolean(localData.mt5Connected === true && localTermConnected && localHbFresh);
            isRemote = false;
          }
        }
      } catch {}

      // 2. Only fall back to remote relay if local/cloud bridge was not configured or completely failed
      // and not already served by cloud persistent telemetry transport
      const isCloudTransport = data?.transport === 'CLOUD_PERSISTENT_TELEMETRY' || data?.transport === 'OUTBOUND_TELEMETRY_INGRESS';
      if (!mt5Online && !isCloudTransport) {
        try {
          const remoteRes = await fetch('/api/remote-mt5/telemetry', {
            headers: { 'Cache-Control': 'no-cache' }
          });
          if (remoteRes.ok) {
            const remoteData = await remoteRes.json();
            if (remoteData && remoteData.success) {
              const remoteReachable = Boolean(remoteData.connected === true || remoteData.bridgeReachable === true);
              const remoteHbAge =
                typeof remoteData.heartbeatAgeMs === 'number' && Number.isFinite(remoteData.heartbeatAgeMs) && remoteData.heartbeatAgeMs >= 0
                  ? remoteData.heartbeatAgeMs
                  : null;
              const remoteHbFresh = typeof remoteData.eaHeartbeatFresh === 'boolean'
                ? remoteData.eaHeartbeatFresh
                : (remoteHbAge !== null && remoteHbAge <= HEARTBEAT_EXPIRED_THRESHOLD_MS);
              const remoteTermConnected = remoteData.terminalConnected === true;
              const remoteMt5Live = Boolean(remoteReachable && remoteTermConnected && remoteHbFresh);

              if (remoteMt5Live || (!localOnline && remoteReachable)) {
                data = remoteData;
                localOnline = remoteReachable;
                mt5Online = remoteMt5Live;
                isRemote = true;
              }
            }
          }
        } catch (e) {
          // Both offline
        }
      }

      // Derive explicit truth flags strictly from upstream evidence (bridge health alone != MT5 live)
      const bridgeReachable = Boolean(
        data && (
          isRemote
            ? (data.connected === true || data.bridgeReachable === true)
            : (data.bridgeReachable === true || data.localBridge === 'ONLINE')
        )
      );
      localOnline = bridgeReachable;

      // Check if bridge explicitly reported a CONFIRMED terminal disconnect.
      // During transient CONNECTION_UNSTABLE confirmation window (1-2 false heartbeats),
      // let anti-flap hysteresis hold DEGRADED/RECOVERING instead of snapping immediately to OFFLINE.
      const isTransientUnstable = Boolean(
        data &&
        (data.state === 'CONNECTION_UNSTABLE' || data.disconnectPending === true)
      );
      const explicitDisconnect = Boolean(
        data &&
        !isTransientUnstable &&
        (
          (data.terminal && (data.terminal.connected === false || data.terminal.terminalConnected === false)) ||
          data.terminalConnected === false
        )
      );

      const rawHeartbeatAge =
        data && typeof data.heartbeatAgeMs === 'number' && Number.isFinite(data.heartbeatAgeMs) && data.heartbeatAgeMs >= 0
          ? data.heartbeatAgeMs
          : null;

      const hasAnyHeartbeat = Boolean(
        data && (
          data.lastHeartbeat ||
          rawHeartbeatAge !== null ||
          (typeof data.heartbeatCount === 'number' && data.heartbeatCount > 0)
        )
      );

      const eaHeartbeatFresh = Boolean(
        data && (
          typeof data.eaHeartbeatFresh === 'boolean'
            ? data.eaHeartbeatFresh
            : (rawHeartbeatAge !== null && rawHeartbeatAge <= HEARTBEAT_EXPIRED_THRESHOLD_MS)
        )
      );

      const terminalConnected = Boolean(
        data &&
        !explicitDisconnect &&
        (
          data.terminalConnected === true ||
          data.terminal?.terminalConnected === true ||
          data.terminal?.connected === true
        )
      );

      mt5Online = Boolean(data && bridgeReachable && terminalConnected && eaHeartbeatFresh && (isRemote ? true : data.mt5Connected === true));

      // Evaluate connectivity through deterministic anti-flap hysteresis policy
      const connEval = evaluateConnectivityStatus({
        isAuthoritativeConnected: Boolean(data && mt5Online),
        heartbeatAgeMs: rawHeartbeatAge,
        previousState: connectionStateRef.current,
        consecutiveFailures: consecutiveFailuresRef.current,
        timeSinceLastSuccessMs: Date.now() - lastSuccessTimeRef.current,
        explicitTerminalDisconnect: explicitDisconnect,
      });

      connectionStateRef.current = connEval.state;
      consecutiveFailuresRef.current = connEval.consecutiveFailures;
      if (connEval.state === 'ONLINE' || (connEval.state === 'DEGRADED' && !connEval.isInGracePeriod)) {
        lastSuccessTimeRef.current = Date.now();
      }

      // Drop stale out-of-order response
      if (currentGen !== telemetryGenRef.current) return;

      if (!data || (!bridgeReachable && !mt5Online)) {
        if (connEval.isInGracePeriod && connEval.isMt5Connected) {
          // Grace period: keep previous telemetry alive, mark DEGRADED / STALE
          setTelemetry(prev => ({
            ...prev,
            connectionStatus: 'DEGRADED',
            telemetryStatus: 'STALE',
            statusLabel: connEval.statusLabel,
            diagnosticReason: 'SYNC_RETRY_GRACE_PERIOD',
            isInGracePeriod: true,
            mt5Connected: true,
            localBridgeOnline: true,
            bridgeReachable: true,
            state: 'CONNECTED_DEGRADED',
            lastSyncTimestamp: Date.now()
          }));
        } else {
          setTelemetry(prev => ({
            ...prev,
            localBridgeOnline: false,
            bridgeReachable: false,
            terminalConnected: false,
            eaHeartbeatFresh: false,
            liveQuotesAvailable: false,
            telemetryStatus: 'OFFLINE',
            diagnosticReason: data?.diagnosticReason || 'BRIDGE_UNREACHABLE',
            mt5Connected: false,
            connectionStatus: 'OFFLINE',
            statusLabel: connEval.statusLabel,
            isInGracePeriod: false,
            state: 'MT5_OFFLINE',
            operatingMode: 'READ_ONLY',
            readOnlyLockActive: true,
            lastSyncTimestamp: Date.now()
          }));
        }
        return;
      }

      // Format quotes map
      const allQuotes: Record<string, any> = data.allQuotes || data.quotes || {};
      const liveQuotesAvailable = typeof data.liveQuotesAvailable === 'boolean'
        ? Boolean(data.liveQuotesAvailable && mt5Online)
        : Boolean(
            mt5Online &&
            Object.values(allQuotes).some((q: any) => {
              if (!q || typeof q !== 'object') return false;
              const bid = Number(q.bid);
              const ask = Number(q.ask);
              return bid > 0 && ask > 0 && q.isStale !== true && q.freshness !== 'STALE' && q.freshness !== 'SESSION_CLOSED';
            })
          );

      // Hydrate symbolDirectory from verified broker symbol inventory (either symbols array or quotes keys)
      const brokerSymbols: string[] = Array.isArray(data.symbols) && data.symbols.length > 0
        ? data.symbols
        : Object.keys(allQuotes);

      if (brokerSymbols.length > 0) {
        symbolDirectory.discoverFromBrokerSymbols(brokerSymbols);
      }

      // Execution policy: Strictly enforce canonical READ_ONLY policy (no auto-arming execution).
      const opMode: 'READ_ONLY' = CANONICAL_EXECUTION_MODE;
      const isReadOnly = true;

      // Transform authentic account only when provided by upstream telemetry
      const rawAccount = data.account || (data.maskedAccount || data.balance != null || data.equity != null || data.tradeMode != null ? {
        maskedLogin: data.maskedAccount || data.accountMasked,
        broker: data.broker,
        server: data.server,
        balance: data.balance,
        equity: data.equity,
        margin: data.margin,
        freeMargin: data.freeMargin,
        leverage: data.leverage,
        currency: data.currency,
        tradeMode: data.tradeMode,
        tradeAllowed: data.tradeAllowed
      } : null);
      const accountContext = deriveAccountRiskContext(rawAccount, data.positions || data.allPositions, opMode);

      // Terminal status: preserve authentic terminal telemetry if provided, otherwise null
      const terminalStatus = data.terminal ? {
        terminalConnected: Boolean(mt5Online && terminalConnected && eaHeartbeatFresh),
        brokerConnected: Boolean(mt5Online && terminalConnected && eaHeartbeatFresh),
        brokerName: data.terminal.brokerName || data.terminal.broker || data.broker || '',
        brokerServer: data.terminal.brokerServer || data.terminal.server || data.server || '',
        terminalBuild: Number(data.terminal.terminalBuild || data.terminal.build || 0),
        tradeAllowed: Boolean(data.terminal.tradeAllowed),
        tradeExpert: Boolean(data.terminal.tradeExpert),
        pingToBrokerMs: typeof data.terminal.pingToBrokerMs === 'number'
          ? data.terminal.pingToBrokerMs
          : (typeof data.terminal.ping === 'number' ? data.terminal.ping : 0),
        bridgeVersion: data.terminal.bridgeVersion || '',
        operatingMode: opMode,
        lastHeartbeat: data.terminal.lastHeartbeat || data.lastHeartbeat || ''
      } : null;

      // Classify explicit dashboard telemetry status:
      // LIVE | BRIDGE_ONLINE_NO_EA | TERMINAL_DISCONNECTED | STALE | OFFLINE
      let telemetryStatus: MT5TelemetryStatus;
      let diagnosticReason: string = data.diagnosticReason || '';

      if (mt5Online && connEval.state === 'ONLINE' && !connEval.isInGracePeriod) {
        telemetryStatus = 'LIVE';
        diagnosticReason = diagnosticReason || (liveQuotesAvailable ? 'LIVE_TELEMETRY_ACTIVE' : 'CONNECTED_NO_LIVE_QUOTES');
      } else if (connEval.isInGracePeriod && connEval.isMt5Connected) {
        telemetryStatus = 'STALE';
        diagnosticReason = diagnosticReason || 'SYNC_RETRY_GRACE_PERIOD';
      } else if (bridgeReachable && !hasAnyHeartbeat && !explicitDisconnect) {
        telemetryStatus = 'BRIDGE_ONLINE_NO_EA';
        diagnosticReason = diagnosticReason || 'NO_EA_HEARTBEAT';
      } else if (bridgeReachable && (explicitDisconnect || (hasAnyHeartbeat && eaHeartbeatFresh && !terminalConnected))) {
        telemetryStatus = 'TERMINAL_DISCONNECTED';
        diagnosticReason = diagnosticReason || 'MT5_TERMINAL_DISCONNECTED';
      } else if (bridgeReachable && hasAnyHeartbeat && !eaHeartbeatFresh) {
        telemetryStatus = 'STALE';
        diagnosticReason = diagnosticReason || 'EA_HEARTBEAT_STALE';
      } else if (mt5Online && connEval.state === 'DEGRADED') {
        telemetryStatus = 'STALE';
        diagnosticReason = diagnosticReason || 'EA_HEARTBEAT_AGING';
      } else if (bridgeReachable) {
        telemetryStatus = 'BRIDGE_ONLINE_NO_EA';
        diagnosticReason = diagnosticReason || 'NO_EA_HEARTBEAT';
      } else {
        telemetryStatus = 'OFFLINE';
        diagnosticReason = diagnosticReason || 'BRIDGE_UNREACHABLE';
      }

      const effectiveMt5Connected = telemetryStatus === 'LIVE' || (connEval.isInGracePeriod && connEval.isMt5Connected);
      const connectionState =
        telemetryStatus === 'LIVE'
          ? (isReadOnly ? 'CONNECTED_READ_ONLY' : (data.state || 'CONNECTED_READ_ONLY'))
          : telemetryStatus === 'BRIDGE_ONLINE_NO_EA'
          ? 'BRIDGE_ONLINE_NO_EA'
          : telemetryStatus === 'TERMINAL_DISCONNECTED'
          ? 'TERMINAL_DISCONNECTED'
          : telemetryStatus === 'STALE'
          ? (connEval.isMt5Connected ? 'CONNECTED_DEGRADED' : 'STALE')
          : 'MT5_OFFLINE';

      const statusLabel =
        telemetryStatus === 'LIVE'
          ? 'LIVE'
          : telemetryStatus === 'BRIDGE_ONLINE_NO_EA'
          ? 'BRIDGE_ONLINE_NO_EA'
          : telemetryStatus === 'TERMINAL_DISCONNECTED'
          ? 'TERMINAL_DISCONNECTED'
          : telemetryStatus === 'STALE'
          ? (connEval.isInGracePeriod ? connEval.statusLabel : 'STALE')
          : 'OFFLINE';

      const transportLabel = isRemote
        ? (data.transport || 'SECURE_RELAY (WSS)')
        : (data.transport || 'HTTP / WEBREQUEST');

      setTelemetry(prev => {
        const allPositions = Array.isArray(data.allPositions) ? data.allPositions : (Array.isArray(data.positions) ? data.positions : (prev.allPositions || []));
        const allPendingOrders = Array.isArray(data.allPendingOrders) ? data.allPendingOrders : (Array.isArray(data.orders) ? data.orders : (prev.allPendingOrders || []));

        return {
          localBridgeOnline: bridgeReachable,
          bridgeReachable,
          terminalConnected: Boolean(terminalConnected && eaHeartbeatFresh),
          eaHeartbeatFresh,
          liveQuotesAvailable,
          diagnosticReason,
          telemetryStatus,
          mt5Connected: effectiveMt5Connected,
          isRemote,
          state: connectionState,
          connectionStatus: connEval.state,
          statusLabel,
          isInGracePeriod: connEval.isInGracePeriod,
          transport: transportLabel,
          heartbeatAgeMs: rawHeartbeatAge,
          lastHeartbeat: data.lastHeartbeat ?? null,
          terminal: terminalStatus || (effectiveMt5Connected ? prev.terminal : null),
          account: accountContext || (effectiveMt5Connected ? prev.account : null),
          allPositions,
          allPendingOrders,
          allQuotes,
          symbols: brokerSymbols,
          operatingMode: opMode,
          readOnlyLockActive: isReadOnly,
          lastSyncTimestamp: Date.now()
        };
      });
    } catch {
      const connEval = evaluateConnectivityStatus({
        isAuthoritativeConnected: false,
        heartbeatAgeMs: null,
        previousState: connectionStateRef.current,
        consecutiveFailures: consecutiveFailuresRef.current,
        timeSinceLastSuccessMs: Date.now() - lastSuccessTimeRef.current,
      });

      connectionStateRef.current = connEval.state;
      consecutiveFailuresRef.current = connEval.consecutiveFailures;

      if (currentGen !== telemetryGenRef.current) return;

      if (connEval.isInGracePeriod && connEval.isMt5Connected) {
        setTelemetry(prev => ({
          ...prev,
          connectionStatus: 'DEGRADED',
          telemetryStatus: 'STALE',
          statusLabel: connEval.statusLabel,
          diagnosticReason: 'SYNC_RETRY_GRACE_PERIOD',
          isInGracePeriod: true,
          mt5Connected: true,
          localBridgeOnline: true,
          bridgeReachable: true,
          state: 'CONNECTED_DEGRADED',
          lastSyncTimestamp: Date.now()
        }));
      } else {
        setTelemetry((prev) => ({
          ...prev,
          localBridgeOnline: false,
          bridgeReachable: false,
          terminalConnected: false,
          eaHeartbeatFresh: false,
          liveQuotesAvailable: false,
          telemetryStatus: 'OFFLINE',
          diagnosticReason: 'TELEMETRY_FETCH_FAILED',
          mt5Connected: false,
          isRemote: false,
          connectionStatus: 'OFFLINE',
          statusLabel: connEval.statusLabel,
          isInGracePeriod: false,
          state: 'BRIDGE_OFFLINE',
          lastSyncTimestamp: Date.now()
        }));
      }
    } finally {
      isFetchingRef.current = false;
    }
  }, []);

  // Poll at 3s on localhost; 60s on hosted cloud (Free-Tier Redis quota preservation) with bounded backoff when offline
  useEffect(() => {
    let cancelled = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;

    const isLocalHost =
      typeof window !== 'undefined' &&
      (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost');
    const basePollMs = isLocalHost ? 3000 : 60000;
    const maxBackoffMs = isLocalHost ? 10000 : 120000;

    const scheduleNext = () => {
      if (cancelled) return;
      const failures = consecutiveFailuresRef.current;
      const delay =
        connectionStateRef.current === 'OFFLINE' && failures > 0
          ? Math.min(Math.round(basePollMs * Math.pow(1.5, Math.min(failures - 1, 4))), maxBackoffMs)
          : basePollMs;
      if (pollTimer) clearTimeout(pollTimer);
      pollTimer = setTimeout(runPoll, delay);
    };

    const runPoll = async () => {
      await refreshTelemetry();
      scheduleNext();
    };

    runPoll();

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && !cancelled && isLocalHost) {
        if (pollTimer) clearTimeout(pollTimer);
        runPoll();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      cancelled = true;
      if (pollTimer) clearTimeout(pollTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [refreshTelemetry]);

  // Reactive derivation of activeSymbolTelemetry with ZERO gold residue
  const activeTelemetry = useMemo<MT5ActiveSymbolTelemetry | null>(() => {
    const canonical = activeSymbol.toUpperCase().trim();
    const brokerSym = symbolDirectory.toBrokerSymbol(canonical) || canonical;

    // Look up quote under canonical or broker symbol
    const quote = telemetry.allQuotes[canonical] || telemetry.allQuotes[brokerSym] || null;
    const spec = symbolDirectory.getSpec(canonical) || symbolDirectory.getSpec(brokerSym) || null;

    // Compare with public price
    const comparison = compareBrokerQuote(
      activeAsset.price,
      quote,
      spec?.pipSize || 0.1
    );

    // Filter positions and pending orders strictly for current activeSymbol
    const positions = filterPositionsForSymbol(telemetry.allPositions, canonical);
    const pendingOrders = filterOrdersForSymbol(telemetry.allPendingOrders, canonical);

    return {
      canonicalSymbol: canonical,
      brokerSymbol: brokerSym,
      quote,
      spec,
      session: null,
      comparison,
      positions,
      pendingOrders
    };
  }, [activeSymbol, activeAsset.price, telemetry.allQuotes, telemetry.allPositions, telemetry.allPendingOrders]);

  const value = useMemo(
    () => ({
      telemetry,
      activeTelemetry,
      telemetryStatus: telemetry.telemetryStatus || 'OFFLINE',
      isMt5Connected: telemetry.mt5Connected,
      isLocalBridgeOnline: telemetry.localBridgeOnline,
      refreshTelemetry,
      lastSyncTimestamp: telemetry.lastSyncTimestamp
    }),
    [telemetry, activeTelemetry, refreshTelemetry]
  );

  return <MT5TelemetryContext.Provider value={value}>{children}</MT5TelemetryContext.Provider>;
};

export function useMT5Telemetry(): MT5TelemetryContextType {
  const ctx = useContext(MT5TelemetryContext);
  if (!ctx) {
    throw new Error('useMT5Telemetry must be used within an MT5TelemetryProvider');
  }
  return ctx;
}
