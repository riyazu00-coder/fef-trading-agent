/**
 * FEF CORTEX — PHASE 9A.22 COMMUNITY MT5 AUTO-DISCOVERY & CONNECTION MANAGER
 *
 * Server-side ONLY. Reuses existing Windows hashed terminal discovery rules
 * (32-hex folders under %APPDATA%\MetaQuotes\Terminal, excluding Common/Community).
 *
 * SECURITY & TRUTHFULNESS INVARIANTS:
 * - Zero broker passwords, account numbers, tokens, or secrets read or returned.
 * - A detected executable does NOT imply the terminal is running or logged in.
 * - A present Experts folder does NOT imply FEF_HTTP_Bridge.ex5 is installed.
 * - Never overwrites a newer or user-modified EA binary.
 * - Reports CONNECTED ONLY when every required local pipeline layer is healthy.
 * - Always keeps operatingMode === 'READ_ONLY' and isExecutable === false.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { CANONICAL_EXECUTION_MODE } from '../execution/execution-policy';
import { CONNECTOR_RELEASE_MANIFEST } from '../downloads/connector-manifest';

const MT5_TERMINAL_HASH_REGEX = /^[0-9a-f]{32}$/i;
const EXCLUDED_DIRS = new Set(['common', 'community', 'help']);
const EA_FILENAME = 'FEF_HTTP_Bridge.ex5';

export type CommunityMt5ConnectionState =
  | 'MT5_NOT_INSTALLED'
  | 'MT5_NOT_RUNNING'
  | 'MT5_NOT_LOGGED_IN'
  | 'EA_NOT_ATTACHED'
  | 'BRIDGE_NOT_INSTALLED'
  | 'BRIDGE_OFFLINE'
  | 'CONNECTOR_OFFLINE'
  | 'CORTEX_API_OFFLINE'
  | 'TELEMETRY_STALE'
  | 'MULTIPLE_TERMINALS_DETECTED'
  | 'CONNECTION_CONFIG_REQUIRED'
  | 'CONNECTED'
  | 'RECOVERING';

export interface DiscoveredMt5Terminal {
  terminalId: string;
  installType: 'STANDARD' | 'CUSTOM' | 'PORTABLE';
  executablePath: string | null;
  executableExists: boolean;
  dataDirectory: string;
  expertsDirectory: string;
  filesDirectory: string;
  eaInstalled: boolean;
  eaPath: string;
  eaSizeBytes: number | null;
  eaSha256Prefix: string | null;
  eaMatchesRelease: boolean;
  eaStatus: 'VERIFIED_RELEASE' | 'INSTALLED_CUSTOM_OR_MODIFIED' | 'NOT_INSTALLED';
  hasDeviceIdentityFile: boolean;
  running: boolean;
}

export interface Mt5DiscoveryResult {
  platform: string;
  terminals: DiscoveredMt5Terminal[];
  selectedTerminalId: string | null;
  selectionAmbiguous: boolean;
  standardExecutableFound: boolean;
}

export interface Mt5ConnectionEvaluationInput {
  terminals: DiscoveredMt5Terminal[];
  selectedTerminalId?: string | null;
  terminalProcessRunning?: boolean | null;
  brokerConnected?: boolean | null;
  eaHeartbeatFresh?: boolean | null;
  bridgeOnline?: boolean | null;
  connectorOnline?: boolean | null;
  cortexApiOnline?: boolean | null;
  liveQuotesAvailable?: boolean | null;
  quoteAgeMs?: number | null;
  recovering?: boolean;
  configRequired?: boolean;
  lastTelemetryAt?: string | null;
}

export interface Mt5SetupStep {
  id: number;
  title: string;
  status: 'COMPLETE' | 'PENDING' | 'ACTION_REQUIRED' | 'ERROR';
  detail: string;
}

export interface Mt5ConnectionEvaluation {
  state: CommunityMt5ConnectionState;
  connected: boolean;
  operatingMode: 'READ_ONLY';
  isExecutable: false;
  selectedTerminal: DiscoveredMt5Terminal | null;
  summary: string;
  troubleshooting: string | null;
  steps: Mt5SetupStep[];
  lastTelemetryAt: string | null;
  quoteAgeMs: number | null;
}

function isDir(p: string): boolean {
  try {
    return Boolean(p && fs.existsSync(p) && fs.statSync(p).isDirectory());
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return Boolean(p && fs.existsSync(p) && fs.statSync(p).isFile());
  } catch {
    return false;
  }
}

function readOriginExePath(terminalDataDir: string): string | null {
  const originFile = path.join(terminalDataDir, 'origin.txt');
  if (!isFile(originFile)) return null;
  try {
    const buf = fs.readFileSync(originFile);
    // MT5 writes origin.txt in UTF-16LE (often with BOM) or UTF-8
    const text = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe
      ? buf.slice(2).toString('utf16le')
      : buf.toString('utf8');
    const clean = text.replace(/\0/g, '').trim();
    if (!clean) return null;
    const candidate = path.join(clean, 'terminal64.exe');
    return candidate;
  } catch {
    return null;
  }
}

function inspectEaFile(expertsDir: string, expectedSha256: string) {
  const eaPath = path.join(expertsDir, EA_FILENAME);
  if (!isFile(eaPath)) {
    return {
      eaInstalled: false,
      eaPath,
      eaSizeBytes: null,
      eaSha256Prefix: null,
      eaMatchesRelease: false,
      eaStatus: 'NOT_INSTALLED' as const,
    };
  }
  try {
    const stat = fs.statSync(eaPath);
    const buf = fs.readFileSync(eaPath);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const matches = Boolean(expectedSha256 && sha.toLowerCase() === expectedSha256.toLowerCase());
    return {
      eaInstalled: true,
      eaPath,
      eaSizeBytes: stat.size,
      eaSha256Prefix: sha.slice(0, 12),
      eaMatchesRelease: matches,
      eaStatus: matches ? ('VERIFIED_RELEASE' as const) : ('INSTALLED_CUSTOM_OR_MODIFIED' as const),
    };
  } catch {
    return {
      eaInstalled: true,
      eaPath,
      eaSizeBytes: null,
      eaSha256Prefix: null,
      eaMatchesRelease: false,
      eaStatus: 'INSTALLED_CUSTOM_OR_MODIFIED' as const,
    };
  }
}

/**
 * Pure, testable discovery function that accepts optional overrides for
 * platform, appData, customPaths, runningExecutablePaths, and selectedTerminalId.
 */
export function discoverCommunityMt5Terminals(options: {
  platform?: string;
  appData?: string | null;
  customInstallDirs?: string[];
  runningExecutablePaths?: string[];
  selectedTerminalId?: string | null;
  expectedEaSha256?: string;
} = {}): Mt5DiscoveryResult {
  const platform = options.platform || process.platform;
  const appData = options.appData !== undefined ? options.appData : (process.env.APPDATA || null);
  const expectedSha = options.expectedEaSha256 || CONNECTOR_RELEASE_MANIFEST.expectedSha256 || '';
  const runningNorm = new Set(
    (options.runningExecutablePaths || []).map((p) => path.resolve(p).toLowerCase())
  );

  const terminals: DiscoveredMt5Terminal[] = [];
  const seenDataDirs = new Set<string>();
  const stdExe = 'C:\\Program Files\\MetaTrader 5\\terminal64.exe';
  const standardExecutableFound = platform === 'win32' && isFile(stdExe);

  const addTerminal = (
    terminalId: string,
    dataDir: string,
    exePath: string | null,
    installType: 'STANDARD' | 'CUSTOM' | 'PORTABLE'
  ) => {
    const resolvedData = path.resolve(dataDir);
    const key = platform === 'win32' ? resolvedData.toLowerCase() : resolvedData;
    if (seenDataDirs.has(key)) return;
    seenDataDirs.add(key);

    const expertsDir = path.join(resolvedData, 'MQL5', 'Experts');
    const filesDir = path.join(resolvedData, 'MQL5', 'Files');
    const eaInfo = inspectEaFile(expertsDir, expectedSha);
    const exeExists = Boolean(exePath && isFile(exePath));
    const exeRunning = Boolean(exePath && runningNorm.has(path.resolve(exePath).toLowerCase()));
    const hasIdentity = isFile(path.join(filesDir, 'fef_device_identity.json')) || isFile(path.join(filesDir, 'fef_bridge_token.txt'));

    terminals.push({
      terminalId,
      installType,
      executablePath: exePath,
      executableExists: exeExists,
      dataDirectory: resolvedData,
      expertsDirectory: expertsDir,
      filesDirectory: filesDir,
      ...eaInfo,
      hasDeviceIdentityFile: hasIdentity,
      running: exeRunning,
    });
  };

  // 1. Hashed MT5 terminal data directories under %APPDATA%\MetaQuotes\Terminal\<32-hex>
  if (appData) {
    const terminalRoot = path.join(appData, 'MetaQuotes', 'Terminal');
    if (isDir(terminalRoot)) {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(terminalRoot, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const name = entry.name;
        if (EXCLUDED_DIRS.has(name.toLowerCase())) continue;
        if (!MT5_TERMINAL_HASH_REGEX.test(name)) continue;

        const dataDir = path.join(terminalRoot, name);
        const exePath = readOriginExePath(dataDir);
        const isStandard = Boolean(exePath && exePath.toLowerCase() === stdExe.toLowerCase());
        addTerminal(name.toUpperCase(), dataDir, exePath, isStandard ? 'STANDARD' : 'CUSTOM');
      }
    }
  }

  // 2. Explicit custom/portable installation directories (contains terminal64.exe + MQL5)
  for (const rawDir of options.customInstallDirs || []) {
    if (!rawDir || !isDir(rawDir)) continue;
    const resolved = path.resolve(rawDir);
    const exe = path.join(resolved, 'terminal64.exe');
    if (!isFile(exe)) continue;
    const mql5Dir = path.join(resolved, 'MQL5');
    if (!isDir(mql5Dir)) continue;
    const id = 'PORTABLE-' + crypto.createHash('sha256').update(resolved.toLowerCase()).digest('hex').slice(0, 12).toUpperCase();
    addTerminal(id, resolved, exe, 'PORTABLE');
  }

  terminals.sort((a, b) => a.terminalId.localeCompare(b.terminalId));

  const reqSel = (options.selectedTerminalId || process.env.FEF_MT5_TERMINAL_ID || '').trim().toUpperCase();
  let selectedTerminalId: string | null = null;
  let selectionAmbiguous = false;

  if (reqSel && terminals.some((t) => t.terminalId.toUpperCase() === reqSel)) {
    selectedTerminalId = terminals.find((t) => t.terminalId.toUpperCase() === reqSel)!.terminalId;
  } else if (terminals.length === 1) {
    selectedTerminalId = terminals[0].terminalId;
  } else if (terminals.length > 1) {
    const runningTerms = terminals.filter((t) => t.running);
    if (runningTerms.length === 1) {
      selectedTerminalId = runningTerms[0].terminalId;
    } else {
      selectionAmbiguous = true;
    }
  }

  return {
    platform,
    terminals,
    selectedTerminalId,
    selectionAmbiguous,
    standardExecutableFound,
  };
}

/**
 * Pure, deterministic connection state evaluator across all required hops.
 * Never returns CONNECTED unless every required layer is genuinely healthy.
 */
export function evaluateMt5ConnectionState(input: Mt5ConnectionEvaluationInput): Mt5ConnectionEvaluation {
  const { terminals } = input;
  const reqId = (input.selectedTerminalId || '').trim().toUpperCase();
  const selected = reqId
    ? terminals.find((t) => t.terminalId.toUpperCase() === reqId) || null
    : terminals.length === 1
    ? terminals[0]
    : terminals.find((t) => t.running) || null;

  const isStaleQuote =
    input.liveQuotesAvailable === false ||
    (typeof input.quoteAgeMs === 'number' && Number.isFinite(input.quoteAgeMs) && input.quoteAgeMs > 15000);

  let state: CommunityMt5ConnectionState;
  let summary: string;
  let troubleshooting: string | null = null;

  if (terminals.length === 0) {
    state = 'MT5_NOT_INSTALLED';
    summary = 'No MetaTrader 5 terminal installation was detected on this PC.';
    troubleshooting = 'Install MetaTrader 5 Community Edition, open it once, and click Retry Discovery.';
  } else if (terminals.length > 1 && !reqId && !selected) {
    state = 'MULTIPLE_TERMINALS_DETECTED';
    summary = `Detected ${terminals.length} MT5 terminals. Select the target terminal to continue safely.`;
    troubleshooting = 'Choose your intended MT5 terminal from the selector below to avoid installing into the wrong folder.';
  } else if (!selected) {
    state = 'CONNECTION_CONFIG_REQUIRED';
    summary = 'Selected MT5 terminal ID was not found.';
    troubleshooting = 'Pick a detected terminal from the list and retry validation.';
  } else if (input.configRequired) {
    state = 'CONNECTION_CONFIG_REQUIRED';
    summary = 'Local bridge authentication configuration is required.';
    troubleshooting = 'Ensure local device identity provisioning has completed before connecting.';
  } else if (input.recovering) {
    state = 'RECOVERING';
    summary = 'Attempting bounded automatic reconnection to the local MT5 pipeline.';
    troubleshooting = 'Wait a few seconds for automatic recovery or click Retry.';
  } else if (!selected.eaInstalled) {
    state = 'BRIDGE_NOT_INSTALLED';
    summary = 'FEF_HTTP_Bridge.ex5 is not installed in the selected terminal MQL5\\Experts directory.';
    troubleshooting = 'Copy FEF_HTTP_Bridge.ex5 into the displayed Experts folder and refresh MT5 Navigator (Ctrl+N).';
  } else if (input.terminalProcessRunning === false) {
    state = 'MT5_NOT_RUNNING';
    summary = 'MetaTrader 5 terminal is installed but not currently running.';
    troubleshooting = 'Open the selected MetaTrader 5 terminal and wait for it to initialize.';
  } else if (input.bridgeOnline === false) {
    state = 'BRIDGE_OFFLINE';
    summary = 'Local MT5 HTTP Bridge (127.0.0.1:5556) is offline.';
    troubleshooting = 'Start the local FEF Connectivity Supervisor to bring Bridge 5556 online.';
  } else if (input.brokerConnected === false) {
    state = 'MT5_NOT_LOGGED_IN';
    summary = 'MT5 terminal is open, but no active broker login/connection is detected.';
    troubleshooting = 'Complete your broker account login directly inside MetaTrader 5.';
  } else if (input.eaHeartbeatFresh === false) {
    state = 'EA_NOT_ATTACHED';
    summary = 'Bridge is online, but no fresh EA heartbeat is being received.';
    troubleshooting = 'Attach FEF_HTTP_Bridge to a chart, enable Algo Trading, and allow WebRequest for http://127.0.0.1:5556.';
  } else if (input.connectorOnline === false) {
    state = 'CONNECTOR_OFFLINE';
    summary = 'Local Connector Agent is offline or not persisting telemetry.';
    troubleshooting = 'Ensure the FEF Connectivity Supervisor is running to start the Connector Agent.';
  } else if (input.cortexApiOnline === false) {
    state = 'CORTEX_API_OFFLINE';
    summary = 'Local Cortex API (127.0.0.1:3000) is offline.';
    troubleshooting = 'Run the local startup orchestrator to launch Cortex API on loopback port 3000.';
  } else if (isStaleQuote) {
    state = 'TELEMETRY_STALE';
    summary = 'Pipeline is connected, but broker quote telemetry is stale (>15s) or unavailable.';
    troubleshooting = 'Check MT5 Market Watch symbol ticks and market trading hours.';
  } else {
    state = 'CONNECTED';
    summary = 'Full local MT5 READ_ONLY pipeline verified and live.';
    troubleshooting = null;
  }

  const steps: Mt5SetupStep[] = [
    {
      id: 1,
      title: 'Install Community MT5',
      status: terminals.length > 0 ? 'COMPLETE' : 'ACTION_REQUIRED',
      detail: terminals.length > 0 ? `${terminals.length} terminal(s) detected` : 'Install MetaTrader 5 Community Edition',
    },
    {
      id: 2,
      title: 'Select Target Terminal',
      status: selected ? 'COMPLETE' : terminals.length > 1 ? 'ACTION_REQUIRED' : 'PENDING',
      detail: selected ? `${selected.terminalId} (${selected.installType})` : 'Selection required',
    },
    {
      id: 3,
      title: 'Open MT5 Terminal',
      status: input.terminalProcessRunning ? 'COMPLETE' : selected ? 'ACTION_REQUIRED' : 'PENDING',
      detail: input.terminalProcessRunning ? 'Running & responding' : 'Launch MetaTrader 5',
    },
    {
      id: 4,
      title: 'Complete Broker Login in MT5',
      status: input.brokerConnected ? 'COMPLETE' : input.terminalProcessRunning ? 'ACTION_REQUIRED' : 'PENDING',
      detail: input.brokerConnected ? 'Broker connected (READ_ONLY)' : 'Log in directly inside MT5 (never share credentials with Cortex)',
    },
    {
      id: 5,
      title: 'Install FEF_HTTP_Bridge.ex5',
      status: selected?.eaInstalled ? 'COMPLETE' : selected ? 'ACTION_REQUIRED' : 'PENDING',
      detail: selected?.eaInstalled
        ? selected.eaMatchesRelease
          ? `Verified release (${selected.eaSha256Prefix})`
          : `Installed (custom/modified ${selected.eaSha256Prefix || 'unknown'}) — preserved`
        : 'Copy EA into MQL5\\Experts and refresh Navigator',
    },
    {
      id: 6,
      title: 'Attach EA & Allow WebRequest',
      status: input.eaHeartbeatFresh ? 'COMPLETE' : selected?.eaInstalled ? 'ACTION_REQUIRED' : 'PENDING',
      detail: input.eaHeartbeatFresh ? 'Fresh EA heartbeat received' : 'Allow http://127.0.0.1:5556 in Tools → Options → Expert Advisors',
    },
    {
      id: 7,
      title: 'Local HTTP Bridge (5556)',
      status: input.bridgeOnline ? 'COMPLETE' : 'ERROR',
      detail: input.bridgeOnline ? 'Online on 127.0.0.1:5556' : 'Offline',
    },
    {
      id: 8,
      title: 'Connector Agent & Persistence',
      status: input.connectorOnline ? 'COMPLETE' : 'ERROR',
      detail: input.connectorOnline ? 'Online & persisting local telemetry' : 'Offline',
    },
    {
      id: 9,
      title: 'Local Cortex API (3000)',
      status: input.cortexApiOnline ? 'COMPLETE' : 'ERROR',
      detail: input.cortexApiOnline ? 'Online on 127.0.0.1:3000' : 'Offline',
    },
    {
      id: 10,
      title: 'Live Telemetry & Cortex Connected',
      status: state === 'CONNECTED' ? 'COMPLETE' : state === 'TELEMETRY_STALE' ? 'ACTION_REQUIRED' : 'PENDING',
      detail: state === 'CONNECTED' ? 'Verified live (READ_ONLY — order execution locked)' : summary,
    },
  ];

  return {
    state,
    connected: state === 'CONNECTED',
    operatingMode: CANONICAL_EXECUTION_MODE,
    isExecutable: false,
    selectedTerminal: selected,
    summary,
    troubleshooting,
    steps,
    lastTelemetryAt: input.lastTelemetryAt || null,
    quoteAgeMs: typeof input.quoteAgeMs === 'number' && Number.isFinite(input.quoteAgeMs) ? Math.floor(input.quoteAgeMs) : null,
  };
}
