'use client';

import React, { useCallback, useEffect, useState } from 'react';

interface DiscoveredTerminal {
  terminalId: string;
  installType: 'STANDARD' | 'CUSTOM' | 'PORTABLE';
  executablePath: string | null;
  dataDirectory: string;
  expertsDirectory: string;
  eaInstalled: boolean;
  eaStatus: 'VERIFIED_RELEASE' | 'INSTALLED_CUSTOM_OR_MODIFIED' | 'NOT_INSTALLED';
  eaSha256Prefix: string | null;
  running: boolean;
}

interface SetupStep {
  id: number;
  title: string;
  status: 'COMPLETE' | 'PENDING' | 'ACTION_REQUIRED' | 'ERROR';
  detail: string;
}

interface DiscoveryResponse {
  success: boolean;
  checkedAt: string;
  discovery: {
    terminalCount: number;
    selectedTerminalId: string | null;
    selectionAmbiguous: boolean;
    terminals: DiscoveredTerminal[];
  };
  pipeline: {
    broker: string | null;
    tradeMode: string | null;
    bridgeOnline: boolean;
    eaHeartbeatFresh: boolean;
    heartbeatAgeMs: number | null;
    connectorOnline: boolean;
    supervisorOnline: boolean;
    cortexApiOnline: boolean;
    quoteCount: number;
    staleCount: number;
    maxQuoteAgeMs: number | null;
    operatingMode: 'READ_ONLY';
  };
  evaluation: {
    state: string;
    connected: boolean;
    summary: string;
    troubleshooting: string | null;
    steps: SetupStep[];
    lastTelemetryAt: string | null;
  };
}

export function CommunityMt5SetupAssistant() {
  const [data, setData] = useState<DiscoveryResponse | null>(null);
  const [selectedId, setSelectedId] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const runDiscovery = useCallback(async (terminalId?: string) => {
    setLoading(true);
    setError(null);
    try {
      const qs = terminalId ? `?terminalId=${encodeURIComponent(terminalId)}` : '';
      const res = await fetch(`/api/bridge/discovery${qs}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP_${res.status}`);
      const json: DiscoveryResponse = await res.json();
      setData(json);
      if (json.discovery?.selectedTerminalId && !terminalId) {
        setSelectedId(json.discovery.selectedTerminalId);
      }
    } catch {
      setError('Unable to query local MT5 discovery endpoint.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    runDiscovery();
  }, [runDiscovery]);

  const evalState = data?.evaluation?.state || 'UNKNOWN';
  const isConnected = Boolean(data?.evaluation?.connected);
  const badgeClass = isConnected
    ? 'bg-emerald-950/70 border-emerald-500/50 text-emerald-300'
    : evalState === 'TELEMETRY_STALE' || evalState === 'RECOVERING' || evalState === 'MULTIPLE_TERMINALS_DETECTED'
    ? 'bg-amber-950/70 border-amber-500/50 text-amber-300'
    : 'bg-rose-950/60 border-rose-500/40 text-rose-300';

  const selectedTerm = data?.discovery?.terminals?.find((t) => t.terminalId === selectedId) || null;

  return (
    <div className="ghost-glass-panel rounded-2xl p-6 space-y-5 font-sans">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-white uppercase tracking-wider">
            COMMUNITY MT5 AUTO-DISCOVERY &amp; CONNECTION ASSISTANT
          </h2>
          <p className="text-xs text-gray-400">
            Detects standard, custom, and portable MT5 terminals without exposing broker credentials. Mode: READ_ONLY.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className={`px-2.5 py-1 rounded border text-[11px] font-mono font-bold ${badgeClass}`}>
            {loading ? 'CHECKING...' : evalState}
          </span>
          <button
            type="button"
            onClick={() => runDiscovery(selectedId || undefined)}
            disabled={loading}
            className="px-3 py-1.5 rounded bg-cyan-600/20 hover:bg-cyan-600/35 border border-cyan-500/40 text-cyan-200 text-xs font-mono disabled:opacity-50"
          >
            {loading ? 'Scanning...' : 'Retry / Reconnect'}
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-rose-950/50 border border-rose-500/40 text-xs text-rose-200 font-mono">
          {error}
        </div>
      )}

      {data && (
        <>
          <div className="text-xs text-gray-300 bg-black/40 border border-white/10 rounded-lg p-3 space-y-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-white">{data.evaluation.summary}</div>
              <span className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold border ${
                isConnected
                  ? 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300'
                  : 'bg-amber-950/60 border-amber-500/40 text-amber-300'
              }`}>
                {isConnected ? 'PIPELINE LIVE (READ_ONLY)' : 'SETUP PARTIAL — ACTION REQUIRED'}
              </span>
            </div>
            {data.evaluation.troubleshooting && (
              <div className="text-amber-300/90 text-[11px]">{data.evaluation.troubleshooting}</div>
            )}
          </div>

          {data.discovery.terminals.length > 0 && (
            <div className="space-y-2">
              <label className="text-[11px] font-mono text-gray-400 uppercase">
                Detected MT5 Terminals ({data.discovery.terminalCount})
              </label>
              <select
                value={selectedId}
                onChange={(e) => {
                  setSelectedId(e.target.value);
                  runDiscovery(e.target.value);
                }}
                className="w-full bg-black/60 border border-white/15 rounded-lg px-3 py-2 text-xs font-mono text-white"
              >
                {data.discovery.terminals.map((t) => (
                  <option key={t.terminalId} value={t.terminalId}>
                    {t.terminalId} [{t.installType}] {t.running ? '(RUNNING)' : '(STOPPED)'} — EA: {t.eaStatus}
                  </option>
                ))}
              </select>

              {selectedTerm && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-[11px] font-mono bg-black/40 border border-white/10 rounded-lg p-3 text-gray-300">
                  <div>Install: <span className="text-cyan-300 break-all">{selectedTerm.executablePath || 'Not recorded'}</span></div>
                  <div>Data Dir: <span className="text-cyan-300 break-all">{selectedTerm.dataDirectory}</span></div>
                  <div>Experts Dir: <span className="text-cyan-300 break-all">{selectedTerm.expertsDirectory}</span></div>
                  <div>EA Status: <span className={selectedTerm.eaInstalled ? 'text-emerald-300' : 'text-amber-300'}>{selectedTerm.eaStatus}</span></div>
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] font-mono">
            {[
              { label: 'Bridge 5556', ok: data.pipeline.bridgeOnline },
              { label: 'EA Heartbeat', ok: data.pipeline.eaHeartbeatFresh },
              { label: 'Connector', ok: data.pipeline.connectorOnline },
              { label: 'Supervisor 5558', ok: data.pipeline.supervisorOnline },
              { label: 'Cortex API 3000', ok: data.pipeline.cortexApiOnline },
              { label: 'Quotes', val: `${data.pipeline.quoteCount} (stale: ${data.pipeline.staleCount})` },
              { label: 'Broker', val: data.pipeline.broker || 'Not detected' },
              { label: 'Mode', val: 'READ_ONLY' },
            ].map((item, idx) => (
              <div key={idx} className="bg-black/50 border border-white/10 rounded-lg p-2.5">
                <div className="text-gray-400 text-[10px] uppercase">{item.label}</div>
                {'ok' in item ? (
                  <div className={`font-bold ${item.ok ? 'text-emerald-300' : 'text-rose-300'}`}>
                    {item.ok ? 'ONLINE' : 'OFFLINE'}
                  </div>
                ) : (
                  <div className="font-bold text-cyan-200 truncate">{item.val}</div>
                )}
              </div>
            ))}
          </div>

          <div className="space-y-1.5">
            <div className="text-[11px] font-mono text-gray-400 uppercase">10-Step Guided Setup Progress</div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              {data.evaluation.steps.map((s) => (
                <div key={s.id} className="flex items-start gap-2.5 bg-black/40 border border-white/10 rounded-lg p-2.5 text-xs">
                  <span className={`mt-0.5 px-1.5 py-0.5 rounded text-[10px] font-mono font-bold ${
                    s.status === 'COMPLETE'
                      ? 'bg-emerald-950 text-emerald-300 border border-emerald-500/40'
                      : s.status === 'ERROR'
                      ? 'bg-rose-950 text-rose-300 border border-rose-500/40'
                      : 'bg-amber-950 text-amber-300 border border-amber-500/40'
                  }`}>
                    {s.id}
                  </span>
                  <div className="min-w-0">
                    <div className="text-white font-semibold">{s.title}</div>
                    <div className="text-gray-400 text-[11px] truncate">{s.detail}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
