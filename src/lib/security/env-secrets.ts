import crypto from 'crypto';

/**
 * FEF CORTEX — FAIL-CLOSED ENVIRONMENT SECRET VALIDATOR
 *
 * Eliminates hardcoded cryptographic secret fallbacks.
 * Never logs, prints, or returns secret values in error messages.
 */

const FORBIDDEN_DEFAULT_SECRETS = new Set<string>([
  'fef_admin_secret_key_v1',
  'FEF_CORTEX_MEMBER_SESSION_SECRET_V1',
  'FEF_CORTEX_LOCAL_ACTIVATION_TOKEN_SECRET_V1',
  'FEF_CORTEX_STABLE_DEVICE_SALT_V1',
  'FEF_CORTEX_MEMBER_AUTH_SALT_V1',
  'MasterPassword123!',
  'fef_local_bridge_token_v1',
  'GENERATE_A_UNIQUE_HIGH_ENTROPY_SECRET',
  'REPLACE_WITH_SECURE_RANDOM_HEX_SECRET',
  'changeme',
  'secret',
  'password',
]);

export type SecretResolutionErrorCode =
  | 'SECRET_NOT_CONFIGURED'
  | 'SECRET_TOO_WEAK'
  | 'SECRET_DEFAULT_FORBIDDEN';

export interface SecretResolutionResult {
  ok: boolean;
  value: string | null;
  code?: SecretResolutionErrorCode;
  error?: string;
}

function stripOuterQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Resolves a required environment secret without throwing.
 * Never includes the secret value in error descriptions.
 */
export function resolveStrongSecret(
  envVarName: string,
  options: { minLength?: number } = {}
): SecretResolutionResult {
  const minLength = options.minLength ?? 32;
  const raw = process.env[envVarName];
  if (typeof raw !== 'string') {
    return {
      ok: false,
      value: null,
      code: 'SECRET_NOT_CONFIGURED',
      error: `Required environment secret '${envVarName}' is not configured. Fail-closed.`,
    };
  }

  const cleaned = stripOuterQuotes(raw);
  if (!cleaned) {
    return {
      ok: false,
      value: null,
      code: 'SECRET_NOT_CONFIGURED',
      error: `Required environment secret '${envVarName}' is empty. Fail-closed.`,
    };
  }

  if (FORBIDDEN_DEFAULT_SECRETS.has(cleaned) || /^(replace|generate|your_|todo|placeholder)/i.test(cleaned)) {
    return {
      ok: false,
      value: null,
      code: 'SECRET_DEFAULT_FORBIDDEN',
      error: `Environment secret '${envVarName}' uses a forbidden default or placeholder value. Configure a unique random secret.`,
    };
  }

  if (cleaned.length < minLength) {
    return {
      ok: false,
      value: null,
      code: 'SECRET_TOO_WEAK',
      error: `Environment secret '${envVarName}' does not meet minimum length requirement (${minLength} characters). Fail-closed.`,
    };
  }

  return { ok: true, value: cleaned };
}

/**
 * Resolves a required environment secret or throws a sanitized Error.
 */
export function requireStrongSecret(
  envVarName: string,
  options: { minLength?: number } = {}
): string {
  const res = resolveStrongSecret(envVarName, options);
  if (!res.ok || !res.value) {
    throw new Error(res.error || `Environment secret '${envVarName}' is invalid.`);
  }
  return res.value;
}

/**
 * Checks whether a password matches a forbidden default credential.
 */
export function isForbiddenDefaultPassword(password: string): boolean {
  if (!password || typeof password !== 'string') return true;
  return FORBIDDEN_DEFAULT_SECRETS.has(password.trim());
}

/**
 * Length-safe constant-time string comparison (prevents RangeError).
 */
export function timingSafeStringEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
