/**
 * FEF CORTEX — PHASE 9A.23 PORTABLE FIRST-TIME SETUP & CROSS-PC CONFIG MODEL
 *
 * SECURITY & PORTABILITY INVARIANTS:
 * - Zero hardcoded usernames (never assumes C:\Users\HP) or fixed MT5 paths.
 * - Zero broker passwords, raw bridge tokens, device secrets, signing keys,
 *   database credentials, or service-role keys ever stored in this profile.
 * - Truthful completion: displays "FEF CORTEX SETUP COMPLETE" ONLY when every
 *   required component is genuinely verified healthy & READ_ONLY is enforced.
 */

import os from 'os';
import path from 'path';
import { CANONICAL_EXECUTION_MODE } from '../execution/execution-policy';

export type CompatibilityLevel = 'READY' | 'WARNING' | 'ACTION_REQUIRED' | 'BLOCKED';

export type FirstTimeSetupState =
  | 'INSTALLATION_REQUIRED'
  | 'MT5_NOT_INSTALLED'
  | 'MT5_NOT_RUNNING'
  | 'MT5_NOT_LOGGED_IN'
  | 'EA_NOT_ATTACHED'
  | 'BRIDGE_NOT_INSTALLED'
  | 'BRIDGE_OFFLINE'
  | 'CONNECTOR_OFFLINE'
  | 'SUPERVISOR_OFFLINE'
  | 'CORTEX_API_OFFLINE'
  | 'STARTUP_CONFIGURATION_REQUIRED'
  | 'STARTUP_CONFIGURATION_BLOCKED'
  | 'TELEMETRY_STALE'
  | 'MULTIPLE_TERMINALS_DETECTED'
  | 'CONNECTION_CONFIG_REQUIRED'
  | 'RECOVERING'
  | 'CONNECTED';

export interface PortableSetupProfile {
  schemaVersion: 1;
  selectedTerminalId: string | null;
  terminalDataDirectory: string | null;
  terminalExecutablePath: string | null;
  eaStatus: 'VERIFIED_RELEASE' | 'INSTALLED_CUSTOM_OR_MODIFIED' | 'NOT_INSTALLED' | 'UNKNOWN';
  connectorConfigured: boolean;
  startupAutomationState: 'VERIFIED' | 'ACTION_REQUIRED' | 'BLOCKED_ADMIN_OWNED' | 'NOT_CONFIGURED';
  deviceEnrolled: boolean;
  lastVerifiedState: FirstTimeSetupState;
  operatingMode: 'READ_ONLY';
  updatedAtIso: string;
}

export interface SystemCompatibilityReport {
  overall: CompatibilityLevel;
  platform: string;
  arch: string;
  nodeVersion: string;
  profileDir: string;
  checks: Array<{
    name: string;
    status: CompatibilityLevel;
    detail: string;
  }>;
}

const FORBIDDEN_PROFILE_KEYS = /password|secret|token|apikey|privatekey|service_role|credential|dsn|connectionstring/i;

/**
 * Resolves the portable per-user setup profile path without hardcoding any username.
 */
export function resolvePortableSetupProfilePath(env: NodeJS.ProcessEnv = process.env): string {
  const baseHome = (env.USERPROFILE || env.HOME || os.homedir() || '').trim();
  if (!baseHome) {
    throw new Error('USER_PROFILE_UNAVAILABLE');
  }
  return path.join(baseHome, '.fef', 'setup-profile.json');
}

/**
 * Evaluates portable system compatibility without inventing arbitrary hardware minimums.
 */
export function evaluateSystemCompatibility(input: {
  platform?: string;
  arch?: string;
  nodeVersion?: string;
  hasBuildId: boolean;
  hasBridgeScript: boolean;
  hasConnectorScript: boolean;
  hasSupervisorScript: boolean;
  portConflicts?: number[];
  env?: NodeJS.ProcessEnv;
}): SystemCompatibilityReport {
  const platform = input.platform || process.platform;
  const arch = input.arch || process.arch;
  const nodeVersion = input.nodeVersion || process.version;
  const profileDir = (input.env?.USERPROFILE || input.env?.HOME || os.homedir() || '');

  const checks: SystemCompatibilityReport['checks'] = [
    {
      name: 'Operating System',
      status: platform === 'win32' ? 'READY' : 'WARNING',
      detail: platform === 'win32' ? `Windows (${arch})` : `${platform} (${arch}) — Windows Task Scheduler checks skipped`,
    },
    {
      name: 'Node.js Runtime',
      status: parseInt(nodeVersion.replace(/^v/, ''), 10) >= 18 ? 'READY' : 'ACTION_REQUIRED',
      detail: nodeVersion,
    },
    {
      name: 'Production Build (.next/BUILD_ID)',
      status: input.hasBuildId ? 'READY' : 'ACTION_REQUIRED',
      detail: input.hasBuildId ? 'Present' : 'Run npm run build before starting local Cortex API',
    },
    {
      name: 'Core Local Scripts',
      status: input.hasBridgeScript && input.hasConnectorScript && input.hasSupervisorScript ? 'READY' : 'BLOCKED',
      detail: input.hasBridgeScript && input.hasConnectorScript && input.hasSupervisorScript
        ? 'Bridge, Connector, and Supervisor scripts verified'
        : 'One or more required runtime scripts missing',
    },
  ];

  if (input.portConflicts && input.portConflicts.length > 0) {
    checks.push({
      name: 'Local Ports (3000/5556/5558)',
      status: 'WARNING',
      detail: `Active listeners detected on: ${input.portConflicts.join(', ')} (will adopt if healthy)`,
    });
  }

  let overall: CompatibilityLevel = 'READY';
  if (checks.some((c) => c.status === 'BLOCKED')) overall = 'BLOCKED';
  else if (checks.some((c) => c.status === 'ACTION_REQUIRED')) overall = 'ACTION_REQUIRED';
  else if (checks.some((c) => c.status === 'WARNING')) overall = 'WARNING';

  return { overall, platform, arch, nodeVersion, profileDir, checks };
}

/**
 * Strips any forbidden secret-like keys before persisting a portable cross-PC setup profile.
 */
export function sanitizePortableProfile(raw: Record<string, unknown>): PortableSetupProfile {
  for (const key of Object.keys(raw || {})) {
    if (FORBIDDEN_PROFILE_KEYS.test(key)) {
      throw new Error(`FORBIDDEN_PROFILE_FIELD:${key}`);
    }
  }
  return {
    schemaVersion: 1,
    selectedTerminalId: typeof raw.selectedTerminalId === 'string' && raw.selectedTerminalId.trim() ? raw.selectedTerminalId.trim() : null,
    terminalDataDirectory: typeof raw.terminalDataDirectory === 'string' && raw.terminalDataDirectory.trim() ? raw.terminalDataDirectory.trim() : null,
    terminalExecutablePath: typeof raw.terminalExecutablePath === 'string' && raw.terminalExecutablePath.trim() ? raw.terminalExecutablePath.trim() : null,
    eaStatus:
      raw.eaStatus === 'VERIFIED_RELEASE' ||
      raw.eaStatus === 'INSTALLED_CUSTOM_OR_MODIFIED' ||
      raw.eaStatus === 'NOT_INSTALLED'
        ? raw.eaStatus
        : 'UNKNOWN',
    connectorConfigured: Boolean(raw.connectorConfigured),
    startupAutomationState:
      raw.startupAutomationState === 'VERIFIED' ||
      raw.startupAutomationState === 'ACTION_REQUIRED' ||
      raw.startupAutomationState === 'BLOCKED_ADMIN_OWNED'
        ? raw.startupAutomationState
        : 'NOT_CONFIGURED',
    deviceEnrolled: Boolean(raw.deviceEnrolled),
    lastVerifiedState: (typeof raw.lastVerifiedState === 'string' ? raw.lastVerifiedState : 'INSTALLATION_REQUIRED') as FirstTimeSetupState,
    operatingMode: CANONICAL_EXECUTION_MODE,
    updatedAtIso: new Date().toISOString(),
  };
}

/**
 * Truthful completion banner resolver: NEVER shows complete unless all required checks pass.
 */
export function getSetupCompletionBanner(input: {
  connected: boolean;
  startupVerified: boolean;
  eaInstalled: boolean;
  operatingMode: string;
}): { complete: boolean; label: string } {
  const complete = Boolean(
    input.connected &&
    input.startupVerified &&
    input.eaInstalled &&
    input.operatingMode === CANONICAL_EXECUTION_MODE
  );
  return {
    complete,
    label: complete ? 'FEF CORTEX SETUP COMPLETE' : 'SETUP PARTIAL — ACTION REQUIRED',
  };
}
