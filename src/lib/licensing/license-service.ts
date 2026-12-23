import crypto from 'crypto';
import {
  LicenseRecord,
  MemberRecord,
  LicenseValidationResult,
  ActivationTokenPayload,
  LICENSE_CONFIG,
} from './license-types';
import { hashLicenseKey, generateLicenseKey } from './device-identity';
import { AuditActor, AuditEventType, getLicenseRepository } from './storage';
import { signTokenPayload } from './local-token-manager';
import { requireStrongSecret, isForbiddenDefaultPassword, timingSafeStringEqual } from '../security/env-secrets';

/**
 * Resolves expiresInDays consistently across license creation paths:
 * - undefined | null | 0 => null (lifetime license, preserving existing semantics)
 * - finite positive/negative number => nowMs + days * 86_400_000
 * - NaN / Infinity => throws INVALID_EXPIRY_DAYS (fail-closed)
 */
export function resolveLicenseExpiresAt(expiresInDays?: number | null, nowMs: number = Date.now()): number | null {
  if (expiresInDays === undefined || expiresInDays === null || expiresInDays === 0) {
    return null;
  }
  if (typeof expiresInDays !== 'number' || !Number.isFinite(expiresInDays)) {
    throw new Error('INVALID_EXPIRY_DAYS');
  }
  return nowMs + expiresInDays * 24 * 60 * 60 * 1000;
}

export class LicenseService {
  /**
   * Admin: Create a new cryptographically random license key and store its hash only.
   * Retries on astronomically rare key-hash collision.
   */
  public async createLicense(
    params: {
      customerName?: string;
      customerEmail?: string;
      expiresInDays?: number;
      notes?: string;
    },
    actor?: AuditActor
  ): Promise<{ licenseKey: string; record: LicenseRecord }> {
    const repo = getLicenseRepository();
    const now = Date.now();
    const expiresAt = resolveLicenseExpiresAt(params.expiresInDays, now);

    for (let attempt = 0; attempt < 5; attempt++) {
      const rawKey = generateLicenseKey();
      const keyHash = hashLicenseKey(rawKey);
      const prefix = rawKey.substring(0, 8);
      const record: LicenseRecord = {
        licenseId: crypto.randomUUID(),
        licenseKeyHash: keyHash,
        licenseKeyPrefix: prefix,
        status: 'ACTIVE',
        maxDevices: LICENSE_CONFIG.MAX_DEVICES_PER_LICENSE,
        activatedDeviceHash: null,
        activatedAt: null,
        lastValidatedAt: null,
        customerName: params.customerName,
        customerEmail: params.customerEmail,
        createdAt: now,
        expiresAt,
        notes: params.notes,
      };
      try {
        const created = await repo.createLicense(record, actor);
        return { licenseKey: rawKey, record: created };
      } catch (err: any) {
        const msg = String(err?.message || '');
        if ((msg.includes('DUPLICATE_LICENSE') || msg.includes('DUPLICATE_LICENSE_KEY_HASH')) && attempt < 4) {
          continue;
        }
        throw err;
      }
    }
    throw new Error('LICENSE_GENERATION_COLLISION_EXHAUSTED');
  }

  /**
   * Atomically activate license on a device (1/1 slot enforcement).
   */
  public async activate(
    rawLicenseKey: string,
    deviceFingerprint: string,
    actor?: AuditActor
  ): Promise<{ success: boolean; token?: ActivationTokenPayload; error?: string; message?: string }> {
    if (!rawLicenseKey || !LICENSE_CONFIG.LICENSE_KEY_REGEX.test(rawLicenseKey.trim().toUpperCase())) {
      return {
        success: false,
        error: 'LICENSE_INVALID',
        message: 'License key format is invalid. Expected format: FEF-XXXX-XXXX-XXXX-XXXX',
      };
    }

    const keyHash = hashLicenseKey(rawLicenseKey);
    const result = await getLicenseRepository().activateLicenseAtomic(keyHash, deviceFingerprint, actor);

    if (!result.success || !result.record) {
      if (result.error === 'LICENSE_ALREADY_ACTIVATED_ON_ANOTHER_DEVICE') {
        return {
          success: false,
          error: result.error,
          message: 'License already activated on another computer. Each license is valid for 1 computer only.',
        };
      }
      return {
        success: false,
        error: result.error || 'LICENSE_INVALID',
        message: `Activation rejected: ${result.error || 'Invalid license key'}`,
      };
    }

    const record = result.record;
    const now = Date.now();
    const token = signTokenPayload({
      licenseId: record.licenseId,
      licenseKeyHash: record.licenseKeyHash,
      deviceFingerprint,
      issuedAt: now,
      lastValidatedAt: now,
      expiresAt: record.expiresAt,
    });

    return { success: true, token, message: 'License successfully activated.' };
  }

  /**
   * Validate existing token against durable repository and persist lastValidatedAt.
   */
  public async validate(
    token: ActivationTokenPayload,
    currentDeviceFingerprint: string
  ): Promise<LicenseValidationResult> {
    if (token.deviceFingerprint !== currentDeviceFingerprint) {
      return {
        valid: false,
        status: 'UNLICENSED',
        code: 'LICENSE_DEVICE_MISMATCH',
        message: 'Device fingerprint does not match the activated license.',
      };
    }

    const result = await getLicenseRepository().validateLicenseAtomic(token.licenseId, currentDeviceFingerprint);
    if (!result.valid) {
      return {
        valid: false,
        status: result.status,
        code: result.code as any,
        message: `License validation failed: ${result.code}`,
      };
    }

    // Defense-in-depth: confirm token licenseKeyHash matches the stored license record
    if (
      !result.record ||
      typeof token.licenseKeyHash !== 'string' ||
      !timingSafeStringEqual(token.licenseKeyHash, result.record.licenseKeyHash)
    ) {
      return {
        valid: false,
        status: 'UNLICENSED',
        code: 'LICENSE_INVALID',
        message: 'License token hash does not match the authoritative license record.',
      };
    }

    return {
      valid: true,
      status: 'ACTIVE',
      code: 'LICENSE_VALID',
      message: 'License is valid and authorized for this computer.',
      licenseId: result.record?.licenseId,
      customerName: result.record?.customerName,
      expiresAt: result.record?.expiresAt,
    };
  }

  public async suspendLicense(licenseId: string, actor?: AuditActor): Promise<LicenseRecord | null> {
    return getLicenseRepository().setLicenseStatus(licenseId, 'SUSPENDED', actor);
  }

  public async revokeLicense(licenseId: string, actor?: AuditActor): Promise<LicenseRecord | null> {
    return getLicenseRepository().setLicenseStatus(licenseId, 'REVOKED', actor);
  }

  public async activateLicenseAdmin(licenseId: string, actor?: AuditActor): Promise<LicenseRecord | null> {
    return getLicenseRepository().setLicenseStatus(licenseId, 'ACTIVE', actor);
  }

  public async resetDeviceActivation(licenseId: string, actor?: AuditActor): Promise<LicenseRecord | null> {
    return getLicenseRepository().resetDeviceBinding(licenseId, actor);
  }

  public async listLicenses(): Promise<LicenseRecord[]> {
    return getLicenseRepository().getAllLicenses();
  }

  public async getAuditLog(limit: number = 100, eventType?: AuditEventType | null) {
    return getLicenseRepository().getAuditLog(limit, eventType ?? null);
  }

  // ==========================================
  // MEMBER AUTHENTICATION & MANAGEMENT
  // ==========================================

  public hashPassword(password: string): string {
    const salt = requireStrongSecret('FEF_MEMBER_SALT', { minLength: 16 });
    return crypto.createHmac('sha256', salt).update(password).digest('hex');
  }

  public validateUsernameFormat(username: string): { valid: boolean; error?: string } {
    if (!username || typeof username !== 'string') {
      return { valid: false, error: 'Username is required.' };
    }
    const clean = username.trim().toLowerCase();
    if (clean.length < 3 || clean.length > 30) {
      return { valid: false, error: 'Username must be between 3 and 30 characters.' };
    }
    if (!/^[a-zA-Z0-9_.]+$/.test(clean)) {
      return { valid: false, error: 'Username may only contain letters, numbers, underscore (_), and period (.).' };
    }
    return { valid: true };
  }

  public validateMasterPasswordPolicy(password: string): { valid: boolean; error?: string } {
    if (!password || typeof password !== 'string') {
      return { valid: false, error: 'Password is required.' };
    }
    if (password.length < 12) {
      return { valid: false, error: 'Master password must be at least 12 characters long.' };
    }
    if (!/[A-Z]/.test(password)) return { valid: false, error: 'Master password must contain at least 1 uppercase letter.' };
    if (!/[a-z]/.test(password)) return { valid: false, error: 'Master password must contain at least 1 lowercase letter.' };
    if (!/[0-9]/.test(password)) return { valid: false, error: 'Master password must contain at least 1 number.' };
    if (!/[!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?`~]/.test(password)) {
      return { valid: false, error: 'Master password must contain at least 1 special character.' };
    }
    return { valid: true };
  }

  /**
   * Atomically creates a member and (optionally) a linked 1-device license key.
   * Enforces single active MASTER account and prevents orphaned licenses.
   */
  public async createMemberWithLicense(params: {
    email: string;
    password: string;
    name: string;
    username?: string | null;
    role?: 'MASTER' | 'MEMBER';
    assignedLicenseId?: string | null;
    autoCreateLicense?: boolean;
    expiresInDays?: number;
    mustChangePassword?: boolean;
    notes?: string;
    actor?: AuditActor;
  }): Promise<{
    success: boolean;
    member?: MemberRecord;
    license?: LicenseRecord | null;
    licenseKey?: string | null;
    error?: string;
  }> {
    const role = params.role || 'MEMBER';
    const passwordHash = this.hashPassword(params.password);
    let generatedLicenseKey: string | null = null;
    let newLicenseSpec: {
      licenseKeyHash: string;
      licenseKeyPrefix: string;
      expiresAt: number | null;
      notes?: string;
    } | null = null;

    if (role === 'MEMBER' && !params.assignedLicenseId && params.autoCreateLicense) {
      generatedLicenseKey = generateLicenseKey();
      const expiresAt = resolveLicenseExpiresAt(params.expiresInDays, Date.now());
      newLicenseSpec = {
        licenseKeyHash: hashLicenseKey(generatedLicenseKey),
        licenseKeyPrefix: generatedLicenseKey.substring(0, 8),
        expiresAt,
        notes: params.notes,
      };
    }

    const res = await getLicenseRepository().createMemberWithLicenseAtomic({
      email: params.email.trim().toLowerCase(),
      username: params.username ? params.username.trim().toLowerCase() : null,
      passwordHash,
      name: params.name.trim(),
      role,
      mustChangePassword: params.mustChangePassword ?? false,
      assignLicenseId: role === 'MASTER' ? null : (params.assignedLicenseId || null),
      newLicense: newLicenseSpec,
      actor: params.actor,
    });

    if (!res.success) {
      return { success: false, error: res.error };
    }

    return {
      success: true,
      member: res.member,
      license: res.license ?? null,
      licenseKey: generatedLicenseKey,
    };
  }

  public async registerMember(params: {
    email: string;
    password: string;
    name: string;
    username?: string | null;
    role?: 'MASTER' | 'MEMBER';
    assignedLicenseId?: string | null;
    mustChangePassword?: boolean;
    actor?: AuditActor;
  }): Promise<MemberRecord> {
    const res = await this.createMemberWithLicense({
      ...params,
      autoCreateLicense: false,
    });
    if (!res.success || !res.member) {
      throw new Error(res.error || 'MEMBER_REGISTRATION_FAILED');
    }
    return res.member;
  }

  public async authenticateMember(identifier: string, password: string): Promise<MemberRecord | null> {
    const repo = getLicenseRepository();
    const member = await repo.getMemberByIdentifier(identifier);
    if (!member || member.status === 'SUSPENDED') return null;

    const computedHash = this.hashPassword(password);
    const a = Buffer.from(member.passwordHash, 'utf8');
    const b = Buffer.from(computedHash, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }

    await repo.updateLastLogin(member.memberId);
    return repo.getMemberById(member.memberId);
  }

  public async changeMemberPassword(
    identifier: string,
    oldPassword: string,
    newPassword: string
  ): Promise<{ success: boolean; member?: MemberRecord; message?: string }> {
    const repo = getLicenseRepository();
    const member =
      (await repo.getMemberById(identifier)) || (await repo.getMemberByIdentifier(identifier));
    if (!member) return { success: false, message: 'Member not found.' };

    const oldHash = this.hashPassword(oldPassword);
    const a = Buffer.from(member.passwordHash, 'utf8');
    const b = Buffer.from(oldHash, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { success: false, message: 'Current password incorrect.' };
    }

    if (!newPassword || newPassword.length < 8) {
      return { success: false, message: 'New password must be at least 8 characters long.' };
    }

    const newHash = this.hashPassword(newPassword);
    const updated = await repo.updateMemberPassword(member.memberId, newHash, false, {
      actorMemberId: member.memberId,
      actorType: member.role === 'MASTER' ? 'MASTER' : 'MEMBER',
    });
    return { success: true, member: updated || undefined, message: 'Password updated successfully.' };
  }

  public async resetMemberTemporaryPassword(
    identifier: string,
    actor?: AuditActor
  ): Promise<{ success: boolean; tempPassword?: string; member?: MemberRecord; message?: string }> {
    const repo = getLicenseRepository();
    const member = identifier.includes('@')
      ? await repo.getMemberByEmail(identifier)
      : await repo.getMemberById(identifier);
    if (!member) return { success: false, message: 'Member not found.' };

    const tempPassword = this.generateTemporaryPassword();
    const tempHash = this.hashPassword(tempPassword);
    const updated = await repo.updateMemberPassword(member.memberId, tempHash, true, actor);

    return {
      success: true,
      tempPassword,
      member: updated || undefined,
      message: 'Temporary password generated.',
    };
  }

  public generateTemporaryPassword(): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%';
    let result = '';
    const bytes = crypto.randomBytes(12);
    for (let i = 0; i < 12; i++) {
      result += chars[bytes[i] % chars.length];
    }
    return result;
  }

  public async getMasterAccount(): Promise<MemberRecord | null> {
    const all = await getLicenseRepository().getAllMembers();
    return all.find((m) => m.role === 'MASTER' && m.status === 'ACTIVE') || null;
  }

  public async getAllMasterAccounts(): Promise<MemberRecord[]> {
    const all = await getLicenseRepository().getAllMembers();
    return all.filter((m) => m.role === 'MASTER');
  }

  public async createMasterAccount(params: {
    name: string;
    username: string;
    email: string;
    password: string;
  }): Promise<{ success: boolean; member?: MemberRecord; error?: string }> {
    const existingMaster = await this.getMasterAccount();
    if (existingMaster) {
      return {
        success: false,
        error: `An active MASTER account already exists (${existingMaster.username || existingMaster.email}).`,
      };
    }

    const usernameValidation = this.validateUsernameFormat(params.username);
    if (!usernameValidation.valid) return { success: false, error: usernameValidation.error };

    const cleanEmail = params.email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@') || !cleanEmail.includes('.')) {
      return { success: false, error: 'A valid email address is required.' };
    }

    const passwordValidation = this.validateMasterPasswordPolicy(params.password);
    if (!passwordValidation.valid) return { success: false, error: passwordValidation.error };

    const res = await this.createMemberWithLicense({
      name: params.name.trim(),
      username: params.username.trim().toLowerCase(),
      email: cleanEmail,
      password: params.password,
      role: 'MASTER',
      mustChangePassword: false,
      actor: { actorType: 'SYSTEM', reason: 'MASTER_BOOTSTRAP' },
    });

    if (!res.success || !res.member) {
      return { success: false, error: res.error || 'Failed to create Master record.' };
    }
    return { success: true, member: res.member };
  }

  public async resetMasterPassword(newPassword: string): Promise<{ success: boolean; member?: MemberRecord; error?: string }> {
    const master = await this.getMasterAccount();
    if (!master) {
      return { success: false, error: 'No active Master account exists to reset.' };
    }

    const passwordValidation = this.validateMasterPasswordPolicy(newPassword);
    if (!passwordValidation.valid) return { success: false, error: passwordValidation.error };

    const newHash = this.hashPassword(newPassword);
    const updated = await getLicenseRepository().updateMemberPassword(master.memberId, newHash, false, {
      actorMemberId: master.memberId,
      actorType: 'MASTER',
      reason: 'CLI_RESET',
    });
    return { success: true, member: updated || undefined };
  }

  public async bootstrapMasterAccount(email?: string, password?: string, name?: string): Promise<MemberRecord> {
    const existing = await this.getMasterAccount();
    if (existing) return existing;
    if (!email || typeof email !== 'string' || !email.includes('@')) {
      throw new Error('BOOTSTRAP_EMAIL_REQUIRED: Valid master email is required to bootstrap MASTER account.');
    }
    if (!password || typeof password !== 'string' || isForbiddenDefaultPassword(password)) {
      throw new Error('BOOTSTRAP_PASSWORD_REQUIRED: Explicit strong non-default password is required to bootstrap MASTER account.');
    }
    const passwordCheck = this.validateMasterPasswordPolicy(password);
    if (!passwordCheck.valid) {
      throw new Error(passwordCheck.error || 'BOOTSTRAP_PASSWORD_WEAK');
    }
    return this.registerMember({
      email: email.trim().toLowerCase(),
      username: 'master',
      password,
      name: name || 'Master Administrator',
      role: 'MASTER',
      mustChangePassword: false,
      actor: { actorType: 'SYSTEM', reason: 'MASTER_BOOTSTRAP' },
    });
  }

  public async deleteMember(memberId: string, actor?: AuditActor): Promise<boolean> {
    return getLicenseRepository().deleteMember(memberId, actor);
  }

  public async getMemberById(memberId: string): Promise<MemberRecord | null> {
    return getLicenseRepository().getMemberById(memberId);
  }

  public async getMemberByEmail(email: string): Promise<MemberRecord | null> {
    return getLicenseRepository().getMemberByEmail(email);
  }

  public async getMemberByUsername(username: string): Promise<MemberRecord | null> {
    return getLicenseRepository().getMemberByUsername(username);
  }

  public async getMemberByIdentifier(identifier: string): Promise<MemberRecord | null> {
    return getLicenseRepository().getMemberByIdentifier(identifier);
  }

  public async assignLicenseToMember(
    memberId: string,
    licenseId: string | null,
    actor?: AuditActor
  ): Promise<{ success: boolean; member?: MemberRecord; error?: string }> {
    return getLicenseRepository().assignLicenseAtomic(memberId, licenseId, actor);
  }

  public async getLicenseForMember(memberId: string): Promise<LicenseRecord | null> {
    const repo = getLicenseRepository();
    const member = await repo.getMemberById(memberId);
    if (!member || !member.assignedLicenseId) return null;
    return repo.getLicenseById(member.assignedLicenseId);
  }

  public async authorizeMemberDevice(
    memberId: string,
    deviceFingerprint: string
  ): Promise<{ success: boolean; token?: ActivationTokenPayload; error?: string; message?: string }> {
    const repo = getLicenseRepository();
    const member = await repo.getMemberById(memberId);
    if (!member) {
      return { success: false, error: 'MEMBER_NOT_FOUND', message: 'Member profile not found.' };
    }
    if (member.status === 'SUSPENDED') {
      return { success: false, error: 'MEMBER_SUSPENDED', message: 'Member account is suspended.' };
    }
    if (!member.assignedLicenseId) {
      return { success: false, error: 'NO_LICENSE_ASSIGNED', message: 'No active license assigned to this member.' };
    }

    const license = await repo.getLicenseById(member.assignedLicenseId);
    if (!license) {
      return { success: false, error: 'LICENSE_NOT_FOUND', message: 'Assigned license record not found.' };
    }

    const result = await repo.activateLicenseAtomic(license.licenseKeyHash, deviceFingerprint, {
      actorMemberId: memberId,
      actorType: 'MEMBER',
    });
    if (!result.success || !result.record) {
      if (result.error === 'LICENSE_ALREADY_ACTIVATED_ON_ANOTHER_DEVICE') {
        return {
          success: false,
          error: result.error,
          message: 'License is already active on another computer (1/1 device slots used).',
        };
      }
      return {
        success: false,
        error: result.error || 'ACTIVATION_FAILED',
        message: `Device authorization rejected: ${result.error}`,
      };
    }

    const now = Date.now();
    const token = signTokenPayload({
      licenseId: result.record.licenseId,
      licenseKeyHash: result.record.licenseKeyHash,
      deviceFingerprint,
      issuedAt: now,
      lastValidatedAt: now,
      expiresAt: result.record.expiresAt,
    });

    return {
      success: true,
      token,
      message: 'Device authorized successfully for this member account.',
    };
  }

  /**
   * Transactionally suspends member AND their linked license (so existing
   * activation tokens immediately stop validating).
   */
  public async suspendMember(memberId: string, actor?: AuditActor): Promise<MemberRecord | null> {
    const res = await getLicenseRepository().suspendMemberWithLicenseAtomic(memberId, actor);
    return res.success && res.member ? res.member : null;
  }

  public async reactivateMember(memberId: string, actor?: AuditActor): Promise<MemberRecord | null> {
    return getLicenseRepository().reactivateMember(memberId, actor);
  }
}

export const licenseService = new LicenseService();
