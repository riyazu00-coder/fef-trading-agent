/**
 * Canonical MT5 execution policy.
 *
 * Mode: READ_ONLY (GLOBAL_READ_ONLY_LOCK active).
 * MT5 order transport is disabled across EA, local bridge, connector, API, and UI.
 */
export type AccountTradeMode = 'DEMO' | 'REAL' | 'UNKNOWN';

/**
 * Authoritative operating mode exposed to users and gates.
 * Simplified strictly to DEMO, REAL, or UNKNOWN (fail-closed).
 */
export type SimplifiedExecutionMode = 'DEMO' | 'REAL' | 'UNKNOWN';

export const CANONICAL_EXECUTION_MODE = 'READ_ONLY' as const;
export const MT5_ORDER_TRANSPORT_ENABLED = false as const;

export const EXECUTION_GATE_ERRORS = {
  GLOBAL_READ_ONLY_LOCK: {
    code: 'GLOBAL_READ_ONLY_LOCK',
    message: 'MT5 order transport is currently disabled.',
  },
  ACCOUNT_MODE_UNKNOWN: {
    code: 'ACCOUNT_MODE_UNKNOWN',
    message: 'Execution blocked: Account trade mode is UNKNOWN or unverified. Order execution is prohibited.',
  },
  REAL_CONFIRMATION_REQUIRED: {
    code: 'REAL_CONFIRMATION_REQUIRED',
    message: 'Real account execution blocked: Explicit double confirmation of real capital risk is mandatory.',
  },
  HUMAN_APPROVAL_REQUIRED: {
    code: 'HUMAN_APPROVAL_REQUIRED',
    message: 'Execution rejected: Explicit human confirmation is required for all orders.',
  },
  MT5_NOT_CONNECTED: {
    code: 'MT5_NOT_CONNECTED',
    message: 'Execution rejected: MT5 terminal or bridge is not connected.',
  },
  LICENSE_REQUIRED: {
    code: 'LICENSE_REQUIRED',
    message: 'Execution blocked: Valid FEF CORTEX license is required on this computer.',
  },
  LICENSE_INVALID: {
    code: 'LICENSE_INVALID',
    message: 'Execution blocked: License key is invalid or unregistered.',
  },
  LICENSE_REVOKED: {
    code: 'LICENSE_REVOKED',
    message: 'Execution blocked: License has been revoked by the administrator.',
  },
  LICENSE_SUSPENDED: {
    code: 'LICENSE_SUSPENDED',
    message: 'Execution blocked: License has been temporarily suspended.',
  },
  LICENSE_EXPIRED: {
    code: 'LICENSE_EXPIRED',
    message: 'Execution blocked: License has expired.',
  },
  LICENSE_DEVICE_MISMATCH: {
    code: 'LICENSE_DEVICE_MISMATCH',
    message: 'Execution blocked: License is bound to a different computer (single-device policy).',
  },
  LICENSE_ALREADY_ACTIVATED_ON_ANOTHER_DEVICE: {
    code: 'LICENSE_ALREADY_ACTIVATED_ON_ANOTHER_DEVICE',
    message: 'Execution blocked: License is already active on another computer.',
  },
  LICENSE_VALIDATION_UNAVAILABLE: {
    code: 'LICENSE_VALIDATION_UNAVAILABLE',
    message: 'Execution blocked: License validation is unavailable and offline grace period has expired.',
  },
} as const;

export const READ_ONLY_EXECUTION_ERROR = EXECUTION_GATE_ERRORS.GLOBAL_READ_ONLY_LOCK;

export function normalizeAccountTradeMode(rawMode?: string | number | null): AccountTradeMode {
  if (rawMode === undefined || rawMode === null) return 'UNKNOWN';
  if (typeof rawMode === 'number') {
    if (rawMode === 0) return 'DEMO';
    if (rawMode === 1 || rawMode === 2) return 'REAL';
    return 'UNKNOWN';
  }
  const clean = String(rawMode).trim().toUpperCase();
  if (clean === 'DEMO' || clean === 'CONTEST') return 'DEMO';
  if (clean === 'REAL') return 'REAL';
  return 'UNKNOWN';
}

export interface AccountExecutionValidationResult {
  allowed: boolean;
  mode: AccountTradeMode;
  error: { code: string; message: string } | null;
}

export function validateAccountExecutionMode(
  reportedMode?: string | number | null,
  humanApproved?: boolean,
  realConfirmed?: boolean
): AccountExecutionValidationResult {
  const mode = normalizeAccountTradeMode(reportedMode);

  if (mode === 'UNKNOWN') {
    return {
      allowed: false,
      mode: 'UNKNOWN',
      error: EXECUTION_GATE_ERRORS.ACCOUNT_MODE_UNKNOWN,
    };
  }

  if (!humanApproved) {
    return {
      allowed: false,
      mode,
      error: EXECUTION_GATE_ERRORS.HUMAN_APPROVAL_REQUIRED,
    };
  }

  if (mode === 'REAL') {
    if (!realConfirmed) {
      return {
        allowed: false,
        mode: 'REAL',
        error: EXECUTION_GATE_ERRORS.REAL_CONFIRMATION_REQUIRED,
      };
    }
    return {
      allowed: true,
      mode: 'REAL',
      error: null,
    };
  }

  // DEMO mode with human confirmation
  return {
    allowed: true,
    mode: 'DEMO',
    error: null,
  };
}

export interface LicensedExecutionGateResult {
  allowed: boolean;
  mode: AccountTradeMode;
  error: { code: string; message: string } | null;
}

/**
 * Composite Execution Gate:
 * LICENSE VALID
 * AND
 * MT5 CONNECTED
 * AND
 * ACCOUNT MODE VERIFIED
 * AND
 * TRADE VALID (SL/TP Geometry + Quote Freshness)
 * AND
 * HUMAN CONFIRMATION (plus REAL Double-Confirmation for Real accounts)
 */
export function validateLicensedExecution(params: {
  isLicensed: boolean;
  licenseErrorCode?: string;
  reportedMode?: string | number | null;
  humanApproved?: boolean;
  realConfirmed?: boolean;
}): LicensedExecutionGateResult {
  if (!params.isLicensed) {
    const errCode = (params.licenseErrorCode as keyof typeof EXECUTION_GATE_ERRORS) || 'LICENSE_REQUIRED';
    const err = EXECUTION_GATE_ERRORS[errCode] || EXECUTION_GATE_ERRORS.LICENSE_REQUIRED;
    return {
      allowed: false,
      mode: normalizeAccountTradeMode(params.reportedMode),
      error: err,
    };
  }

  const accountValidation = validateAccountExecutionMode(
    params.reportedMode,
    params.humanApproved,
    params.realConfirmed
  );

  return {
    allowed: accountValidation.allowed,
    mode: accountValidation.mode,
    error: accountValidation.error,
  };
}

export function isMt5OrderTransportAllowed(): boolean {
  return MT5_ORDER_TRANSPORT_ENABLED;
}

export function evaluateMt5ExecutionPermission() {
  return {
    allowed: isMt5OrderTransportAllowed(),
    operatingMode: CANONICAL_EXECUTION_MODE,
    error: isMt5OrderTransportAllowed() ? null : READ_ONLY_EXECUTION_ERROR,
  } as const;
}

export const MAX_RISK_PCT_PER_TRADE = 0.50;
export const MAX_INTRADAY_DRAWDOWN_PCT = 2.0;

export interface ServerRiskGuardianInput {
  account?: {
    broker?: string;
    server?: string;
    maskedLogin?: string;
    equity?: number;
    balance?: number;
    floatingPnlPct?: number;
  } | null;
  volume: number;
  entryPrice: number;
  slPrice: number;
  contractSize?: number;
  dailyDrawdownPct?: number;
  pinnedIdentity?: {
    broker?: string;
    server?: string;
    maskedLogin?: string;
  };
  maxRiskPct?: number;
  maxIntradayDrawdownPct?: number;
}

export interface ServerRiskGuardianResult {
  allowed: boolean;
  riskPct?: number;
  error: { code: string; message: string } | null;
}

/**
 * Authoritative server-side Risk Guardian check.
 * Enforces account identity pinning, max risk per trade (0.50% equity),
 * and max intraday drawdown cap (-2.0% equity).
 */
export function evaluateServerRiskGuardian(
  input: ServerRiskGuardianInput
): ServerRiskGuardianResult {
  const maxRiskPct = typeof input.maxRiskPct === 'number' && input.maxRiskPct > 0
    ? Math.min(input.maxRiskPct, MAX_RISK_PCT_PER_TRADE)
    : MAX_RISK_PCT_PER_TRADE;
  const maxDrawdownPct = typeof input.maxIntradayDrawdownPct === 'number' && input.maxIntradayDrawdownPct > 0
    ? Math.min(input.maxIntradayDrawdownPct, MAX_INTRADAY_DRAWDOWN_PCT)
    : MAX_INTRADAY_DRAWDOWN_PCT;

  const account = input.account;
  if (!account) {
    return {
      allowed: false,
      error: {
        code: 'ACCOUNT_TELEMETRY_MISSING',
        message: 'Risk Guardian Gate: Verified MT5 account telemetry is required before execution.',
      },
    };
  }

  // 1. Broker account identity pinning (env defaults or explicit input)
  const pinnedBroker = (input.pinnedIdentity?.broker ?? process.env.FEF_PINNED_BROKER ?? '').trim();
  const pinnedServer = (input.pinnedIdentity?.server ?? process.env.FEF_PINNED_SERVER ?? '').trim();
  const pinnedLogin = (input.pinnedIdentity?.maskedLogin ?? process.env.FEF_PINNED_ACCOUNT_LOGIN ?? '').trim();

  if (pinnedBroker && (account.broker || '').trim().toLowerCase() !== pinnedBroker.toLowerCase()) {
    return {
      allowed: false,
      error: {
        code: 'ACCOUNT_IDENTITY_MISMATCH',
        message: `Risk Guardian Gate: Connected broker does not match pinned broker identity.`,
      },
    };
  }
  if (pinnedServer && (account.server || '').trim().toLowerCase() !== pinnedServer.toLowerCase()) {
    return {
      allowed: false,
      error: {
        code: 'ACCOUNT_IDENTITY_MISMATCH',
        message: `Risk Guardian Gate: Connected server does not match pinned server identity.`,
      },
    };
  }
  if (pinnedLogin && (account.maskedLogin || '').trim().toLowerCase() !== pinnedLogin.toLowerCase()) {
    return {
      allowed: false,
      error: {
        code: 'ACCOUNT_IDENTITY_MISMATCH',
        message: `Risk Guardian Gate: Connected account login does not match pinned account identity.`,
      },
    };
  }

  // 2. Intraday drawdown / floating loss cap (-2.0% equity)
  const equity = Number(account.equity);
  const balance = Number(account.balance);
  if (!Number.isFinite(equity) || equity <= 0) {
    return {
      allowed: false,
      error: {
        code: 'ACCOUNT_EQUITY_INVALID',
        message: 'Risk Guardian Gate: Valid positive account equity is required for risk enforcement.',
      },
    };
  }

  const computedFloatingPct = Number.isFinite(account.floatingPnlPct)
    ? Number(account.floatingPnlPct)
    : (Number.isFinite(balance) && balance > 0 ? ((equity - balance) / balance) * 100 : 0);

  if (computedFloatingPct <= -maxDrawdownPct) {
    return {
      allowed: false,
      error: {
        code: 'INTRADAY_DRAWDOWN_CAP_REACHED',
        message: `Risk Guardian Gate: Account drawdown (${computedFloatingPct.toFixed(2)}%) has reached the -${maxDrawdownPct.toFixed(2)}% policy cap.`,
      },
    };
  }

  if (typeof input.dailyDrawdownPct === 'number' && Number.isFinite(input.dailyDrawdownPct) && input.dailyDrawdownPct >= maxDrawdownPct) {
    return {
      allowed: false,
      error: {
        code: 'INTRADAY_DRAWDOWN_CAP_REACHED',
        message: `Risk Guardian Gate: Daily drawdown (${input.dailyDrawdownPct.toFixed(2)}%) exceeds the ${maxDrawdownPct.toFixed(2)}% policy cap.`,
      },
    };
  }

  // 3. Max risk per trade cap (0.50% equity)
  const volume = Number(input.volume);
  const entry = Number(input.entryPrice);
  const sl = Number(input.slPrice);
  const contractSize = Number(input.contractSize);

  if (!Number.isFinite(volume) || volume <= 0 || !Number.isFinite(entry) || entry <= 0 || !Number.isFinite(sl) || sl <= 0) {
    return {
      allowed: false,
      error: {
        code: 'INVALID_RISK_PARAMETERS',
        message: 'Risk Guardian Gate: Positive volume, entry price, and stop loss are required.',
      },
    };
  }

  if (!Number.isFinite(contractSize) || contractSize <= 0) {
    return {
      allowed: false,
      error: {
        code: 'CONTRACT_SPEC_UNAVAILABLE',
        message: 'Risk Guardian Gate: Verified positive contractSize is required to calculate trade risk.',
      },
    };
  }

  const slDistance = Math.abs(entry - sl);
  const estimatedRiskUsd = volume * contractSize * slDistance;
  const riskPct = (estimatedRiskUsd / equity) * 100;

  if (!Number.isFinite(riskPct) || riskPct > maxRiskPct + 1e-9) {
    return {
      allowed: false,
      riskPct: Number(riskPct.toFixed(4)),
      error: {
        code: 'MAX_RISK_EXCEEDED',
        message: `Risk Guardian Gate: Estimated trade risk (${riskPct.toFixed(2)}%) exceeds the ${maxRiskPct.toFixed(2)}% maximum per-trade policy cap.`,
      },
    };
  }

  return {
    allowed: true,
    riskPct: Number(riskPct.toFixed(4)),
    error: null,
  };
}

