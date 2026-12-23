import { LicenseValidationResult, LICENSE_CONFIG } from './license-types';
import { getDeviceIdentity } from './device-identity';
import { loadLocalActivationToken, saveLocalActivationToken, clearLocalActivationToken } from './local-token-manager';
import { licenseService } from './license-service';

const STORAGE_CONFIG_ERROR_CODES = [
  'DB_NOT_CONFIGURED',
  'STORAGE_CONFIG_INVALID',
  'SECURITY_VIOLATION',
  'STORAGE_LOCK_FAILED',
  'STORAGE_LOCK_TIMEOUT',
  'SECRET_NOT_CONFIGURED',
  'SECRET_DEFAULT_FORBIDDEN',
  'SECRET_TOO_WEAK',
] as const;

const TRANSIENT_NETWORK_ERROR_CODES = new Set<string>([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const TRANSIENT_NETWORK_MSG_RE =
  /\b(fetch failed|network(?:\s+error)?|econnreset|econnrefused|etimedout|enotfound|eai_again|epipe|aborted|socket hang up|502 bad gateway|503 service unavailable|504 gateway timeout)\b/i;

export function isStorageConfigError(err: unknown): boolean {
  const msg = typeof (err as any)?.message === 'string' ? (err as any).message : '';
  for (let i = 0; i < STORAGE_CONFIG_ERROR_CODES.length; i++) {
    if (msg.includes(STORAGE_CONFIG_ERROR_CODES[i])) return true;
  }
  if (/required environment secret|environment secret '.*' (is|uses|does not)/i.test(msg)) {
    return true;
  }
  return false;
}

export function isTransientNetworkError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (isStorageConfigError(err)) return false;

  const anyErr = err as any;
  if (anyErr.name === 'AbortError') return true;
  if (typeof anyErr.code === 'string' && TRANSIENT_NETWORK_ERROR_CODES.has(anyErr.code)) {
    return true;
  }
  if (typeof anyErr.message === 'string' && TRANSIENT_NETWORK_MSG_RE.test(anyErr.message)) {
    return true;
  }
  return false;
}

export class ClientLicenseController {
  /**
   * Fast startup check: verifies local token, checks offline grace, or validates with server.
   * Completely zero-touch for normal operation.
   */
  public async evaluateClientLicense(): Promise<LicenseValidationResult> {
    const localToken = loadLocalActivationToken();

    if (!localToken) {
      return {
        valid: false,
        status: 'UNLICENSED',
        code: 'LICENSE_REQUIRED',
        message: 'No active license found on this computer. Activation is required.',
      };
    }

    let currentDevice;
    try {
      currentDevice = getDeviceIdentity();
    } catch {
      return {
        valid: false,
        status: 'ERROR',
        code: 'LICENSE_VALIDATION_UNAVAILABLE',
        message: 'Device identity salt is not configured on this server. Fail-closed.',
      };
    }

    // 1. Device match check
    if (localToken.deviceFingerprint !== currentDevice.fingerprint) {
      clearLocalActivationToken();
      return {
        valid: false,
        status: 'UNLICENSED',
        code: 'LICENSE_DEVICE_MISMATCH',
        message: 'License activation token belongs to a different computer.',
      };
    }

    // 2. Token expiry check
    if (localToken.expiresAt && Date.now() > localToken.expiresAt) {
      return {
        valid: false,
        status: 'EXPIRED',
        code: 'LICENSE_EXPIRED',
        message: 'License has expired.',
      };
    }

    // 3. Server-side durable validation
    try {
      const serverResult = await licenseService.validate(localToken, currentDevice.fingerprint);
      if (!serverResult.valid) {
        if (serverResult.code === 'LICENSE_REVOKED' || serverResult.code === 'LICENSE_ALREADY_ACTIVATED_ON_ANOTHER_DEVICE') {
          clearLocalActivationToken();
        }
        return serverResult;
      }

      localToken.lastValidatedAt = Date.now();
      saveLocalActivationToken(localToken);
      return serverResult;
    } catch (err: unknown) {
      // 1. Storage configuration / security / lock errors ALWAYS fail closed immediately (no offline grace bypass).
      if (isStorageConfigError(err)) {
        return {
          valid: false,
          status: 'ERROR',
          code: 'LICENSE_VALIDATION_UNAVAILABLE',
          message: 'License storage is not properly configured on this server. Fail-closed.',
        };
      }

      // 2. Only genuine transient network/transport failures may use the bounded offline grace window.
      if (!isTransientNetworkError(err)) {
        return {
          valid: false,
          status: 'ERROR',
          code: 'LICENSE_VALIDATION_UNAVAILABLE',
          message: 'License validation failed due to a server storage error. Access locked (fail-closed).',
        };
      }

      const timeSinceLastValidated = Date.now() - (localToken.lastValidatedAt || localToken.issuedAt);
      if (timeSinceLastValidated < LICENSE_CONFIG.OFFLINE_GRACE_PERIOD_MS) {
        return {
          valid: true,
          status: 'ACTIVE',
          code: 'LICENSE_VALID',
          message: 'License valid under offline grace period.',
          isOfflineGrace: true,
          licenseId: localToken.licenseId,
          expiresAt: localToken.expiresAt,
        };
      }

      return {
        valid: false,
        status: 'UNLICENSED',
        code: 'LICENSE_VALIDATION_UNAVAILABLE',
        message: 'License validation server unreachable and offline grace period expired.',
      };
    }
  }

  public async activateClient(rawLicenseKey: string): Promise<{ success: boolean; code?: string; message?: string }> {
    const currentDevice = getDeviceIdentity();
    const result = await licenseService.activate(rawLicenseKey, currentDevice.fingerprint);

    if (result.success && result.token) {
      saveLocalActivationToken(result.token);
      return { success: true, message: 'License activated successfully on this computer.' };
    }

    return { success: false, code: result.error, message: result.message };
  }

  /**
   * Deactivate/logout on this computer
   */
  public deactivateClient(): void {
    clearLocalActivationToken();
  }
}

export const clientLicenseController = new ClientLicenseController();

