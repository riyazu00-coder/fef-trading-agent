import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { LicenseRecord, MemberRecord } from '../license-types';
import {
  ActivateLicenseResult,
  AuditActor,
  AuditEventType,
  CreateMemberWithLicenseInput,
  CreateMemberWithLicenseResult,
  LicenseAuditEntry,
  LicenseRepository,
  ValidateLicenseResult,
} from './types';

function resolvePaths() {
  const storeFile = process.env.FEF_LICENSES_STORE_FILE
    ? path.resolve(process.env.FEF_LICENSES_STORE_FILE)
    : path.resolve(process.cwd(), 'data/fef-licenses-registry.json');
  const membersFile = process.env.FEF_MEMBERS_STORE_FILE
    ? path.resolve(process.env.FEF_MEMBERS_STORE_FILE)
    : path.resolve(process.cwd(), 'data/fef-members-registry.json');
  const auditFile = process.env.FEF_AUDIT_STORE_FILE
    ? path.resolve(process.env.FEF_AUDIT_STORE_FILE)
    : path.resolve(path.dirname(storeFile), 'fef-license-audit.json');
  const lockFile = process.env.FEF_STORE_LOCK_FILE
    ? path.resolve(process.env.FEF_STORE_LOCK_FILE)
    : path.resolve(process.cwd(), 'data/fef-licenses-registry.lock');
  return { storeFile, membersFile, auditFile, lockFile };
}

function cleanEnvVar(val: string | undefined): string {
  if (!val) return '';
  let str = val.trim();
  if ((str.startsWith('"') && str.endsWith('"')) || (str.startsWith("'") && str.endsWith("'"))) {
    str = str.slice(1, -1).trim();
  }
  return str;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpFile = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpFile, filePath);
}

interface SnapshotData {
  licenses: LicenseRecord[];
  members: MemberRecord[];
  auditLog: LicenseAuditEntry[];
}

/**
 * Local-development & isolated-test JSON implementation of LicenseRepository.
 *
 * HARDENED GUARANTEES:
 * - Async non-blocking lock acquisition; FAILS CLOSED on timeout (never proceeds unlocked).
 * - Never silently drops writes on EROFS/EACCES (throws explicit error).
 * - Restores full in-memory snapshot if a mutation throws before commit.
 * - Persists lastValidatedAt and append-only audit log entries atomically per operation.
 * - NOT intended for serverless production (use SupabaseLicenseRepository).
 */
export class JsonLicenseRepository implements LicenseRepository {
  public readonly mode = 'json' as const;

  private ensureDir(filePath: string): void {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  private loadSnapshot(): SnapshotData {
    const { storeFile, membersFile, auditFile } = resolvePaths();
    let licenses: LicenseRecord[] = [];
    let members: MemberRecord[] = [];
    let auditLog: LicenseAuditEntry[] = [];

    if (fs.existsSync(storeFile)) {
      licenses = JSON.parse(fs.readFileSync(storeFile, 'utf8')) as LicenseRecord[];
    }
    if (fs.existsSync(membersFile)) {
      const rawMembers = JSON.parse(fs.readFileSync(membersFile, 'utf8')) as MemberRecord[];
      members = rawMembers.map((m) => ({
        ...m,
        email: m.email.trim().toLowerCase(),
        username: m.username ? cleanEnvVar(m.username).toLowerCase() : null,
        role: m.role || 'MEMBER',
        status: m.status || 'ACTIVE',
        mustChangePassword: Boolean(m.mustChangePassword),
        assignedLicenseId: m.role === 'MASTER' ? null : (m.assignedLicenseId || null),
      }));
    }
    if (fs.existsSync(auditFile)) {
      auditLog = JSON.parse(fs.readFileSync(auditFile, 'utf8')) as LicenseAuditEntry[];
    }

    // Optional recovery/bootstrap-only MASTER hydration strictly isolated from customer licensing
    const envMasterEmail = cleanEnvVar(process.env.FEF_MASTER_EMAIL).toLowerCase();
    const envMasterPasswordHash = cleanEnvVar(process.env.FEF_MASTER_PASSWORD_HASH);
    if (envMasterEmail && envMasterPasswordHash) {
      const existingIdx = members.findIndex((m) => m.role === 'MASTER');
      const masterRecord: MemberRecord = {
        memberId: existingIdx >= 0 ? members[existingIdx].memberId : (cleanEnvVar(process.env.FEF_MASTER_ID) || crypto.randomUUID()),
        email: envMasterEmail,
        username: cleanEnvVar(process.env.FEF_MASTER_USERNAME).toLowerCase() || 'master',
        passwordHash: envMasterPasswordHash,
        name: cleanEnvVar(process.env.FEF_MASTER_NAME) || 'Master Administrator',
        role: 'MASTER',
        status: 'ACTIVE',
        mustChangePassword: false,
        assignedLicenseId: null,
        createdAt: existingIdx >= 0 ? members[existingIdx].createdAt : Date.now(),
        lastLoginAt: existingIdx >= 0 ? members[existingIdx].lastLoginAt : null,
      };
      if (existingIdx >= 0) members[existingIdx] = masterRecord;
      else members.push(masterRecord);
    }

    return { licenses, members, auditLog };
  }

  private persistSnapshot(snap: SnapshotData): void {
    const { storeFile, membersFile, auditFile } = resolvePaths();
    atomicWriteJson(storeFile, snap.licenses);
    atomicWriteJson(membersFile, snap.members);
    atomicWriteJson(auditFile, snap.auditLog);
  }

  private appendAudit(
    snap: SnapshotData,
    eventType: AuditEventType,
    opts: {
      actor?: AuditActor;
      targetMemberId?: string | null;
      targetLicenseId?: string | null;
      deviceFingerprint?: string | null;
      metadata?: Record<string, unknown>;
    }
  ): void {
    snap.auditLog.push({
      id: crypto.randomUUID(),
      eventType,
      actorMemberId: opts.actor?.actorMemberId ?? null,
      actorType: opts.actor?.actorType ?? 'SYSTEM',
      targetMemberId: opts.targetMemberId ?? null,
      targetLicenseId: opts.targetLicenseId ?? null,
      deviceHashPrefix: opts.deviceFingerprint ? opts.deviceFingerprint.slice(0, 8) : null,
      reason: opts.actor?.reason ?? null,
      metadata: opts.metadata ?? {},
      createdAt: Date.now(),
    });
  }

  private async withLock<T>(fn: (snap: SnapshotData) => T | Promise<T>): Promise<T> {
    const { lockFile } = resolvePaths();
    this.ensureDir(lockFile);

    const maxRetries = 60;
    const retryDelayMs = 15;
    let acquired = false;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx', mode: 0o600 });
        acquired = true;
        break;
      } catch (err: any) {
        if (err.code !== 'EEXIST') {
          throw new Error(`STORAGE_LOCK_FAILED: Cannot acquire registry lock (${err.code || err.message}). Fail-closed.`);
        }
        await sleepMs(retryDelayMs);
      }
    }

    if (!acquired) {
      throw new Error('STORAGE_LOCK_TIMEOUT: Could not acquire exclusive registry lock. Fail-closed (never proceeds unlocked).');
    }

    try {
      const snap = this.loadSnapshot();
      const backupJson = JSON.stringify(snap);
      try {
        const result = await fn(snap);
        this.persistSnapshot(snap);
        return result;
      } catch (innerErr) {
        // Explicit rollback of in-memory snapshot (nothing written to disk)
        const restored = JSON.parse(backupJson) as SnapshotData;
        snap.licenses = restored.licenses;
        snap.members = restored.members;
        snap.auditLog = restored.auditLog;
        throw innerErr;
      }
    } finally {
      try {
        if (fs.existsSync(lockFile)) {
          fs.unlinkSync(lockFile);
        }
      } catch {
        // Do not mask primary error
      }
    }
  }

  public async createLicense(record: LicenseRecord, actor?: AuditActor): Promise<LicenseRecord> {
    return this.withLock((snap) => {
      if (snap.licenses.some((l) => l.licenseKeyHash === record.licenseKeyHash)) {
        throw new Error('DUPLICATE_LICENSE');
      }
      snap.licenses.push({ ...record });
      this.appendAudit(snap, 'CREATE', { actor, targetLicenseId: record.licenseId });
      return { ...record };
    });
  }

  public async getLicenseById(licenseId: string): Promise<LicenseRecord | null> {
    const snap = this.loadSnapshot();
    const found = snap.licenses.find((l) => l.licenseId === licenseId);
    return found ? { ...found } : null;
  }

  public async getLicensesByIds(licenseIds: string[]): Promise<LicenseRecord[]> {
    const idSet = new Set(
      (licenseIds || []).map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)
    );
    if (idSet.size === 0) return [];
    const snap = this.loadSnapshot();
    return snap.licenses.filter((l) => idSet.has(l.licenseId)).map((l) => ({ ...l }));
  }

  public async getLicenseByKeyHash(keyHash: string): Promise<LicenseRecord | null> {
    const snap = this.loadSnapshot();
    const found = snap.licenses.find((l) => l.licenseKeyHash === keyHash);
    return found ? { ...found } : null;
  }

  public async getAllLicenses(): Promise<LicenseRecord[]> {
    return this.loadSnapshot().licenses.map((l) => ({ ...l }));
  }

  public async activateLicenseAtomic(
    licenseKeyHash: string,
    deviceFingerprint: string,
    actor?: AuditActor
  ): Promise<ActivateLicenseResult> {
    if (!deviceFingerprint || deviceFingerprint.trim().length < 16) {
      return { success: false, record: null, error: 'INVALID_DEVICE_FINGERPRINT' };
    }

    return this.withLock((snap) => {
      const rec = snap.licenses.find((l) => l.licenseKeyHash === licenseKeyHash);
      if (!rec) return { success: false, record: null, error: 'LICENSE_INVALID' };

      if (rec.status !== 'ACTIVE') {
        return { success: false, record: { ...rec }, error: `LICENSE_${rec.status}` };
      }

      if (rec.expiresAt && Date.now() >= rec.expiresAt) {
        rec.status = 'EXPIRED';
        this.appendAudit(snap, 'EXPIRE', { actor: { actorType: 'SYSTEM', reason: 'EXPIRED_ON_ACTIVATE' }, targetLicenseId: rec.licenseId, deviceFingerprint });
        return { success: false, record: { ...rec }, error: 'LICENSE_EXPIRED' };
      }

      if (rec.activatedDeviceHash && rec.activatedDeviceHash !== deviceFingerprint) {
        return { success: false, record: { ...rec }, error: 'LICENSE_ALREADY_ACTIVATED_ON_ANOTHER_DEVICE' };
      }

      const now = Date.now();
      if (!rec.activatedDeviceHash) {
        rec.activatedDeviceHash = deviceFingerprint;
        rec.activatedAt = now;
      }
      rec.lastValidatedAt = now;

      this.appendAudit(snap, 'ACTIVATE', { actor: actor || { actorType: 'MEMBER' }, targetLicenseId: rec.licenseId, deviceFingerprint });
      return { success: true, record: { ...rec } };
    });
  }

  public async validateLicenseAtomic(licenseId: string, deviceFingerprint: string): Promise<ValidateLicenseResult> {
    return this.withLock((snap) => {
      const rec = snap.licenses.find((l) => l.licenseId === licenseId);
      if (!rec) return { valid: false, status: 'UNLICENSED', code: 'LICENSE_INVALID' };

      if (!rec.activatedDeviceHash || rec.activatedDeviceHash !== deviceFingerprint) {
        return { valid: false, status: rec.status, code: 'LICENSE_ALREADY_ACTIVATED_ON_ANOTHER_DEVICE', record: { ...rec } };
      }
      if (rec.status === 'REVOKED') {
        return { valid: false, status: 'REVOKED', code: 'LICENSE_REVOKED', record: { ...rec } };
      }
      if (rec.status === 'SUSPENDED') {
        return { valid: false, status: 'SUSPENDED', code: 'LICENSE_SUSPENDED', record: { ...rec } };
      }
      if (rec.expiresAt && Date.now() >= rec.expiresAt) {
        rec.status = 'EXPIRED';
        this.appendAudit(snap, 'EXPIRE', { actor: { actorType: 'SYSTEM', reason: 'EXPIRED_ON_VALIDATE' }, targetLicenseId: rec.licenseId, deviceFingerprint });
        return { valid: false, status: 'EXPIRED', code: 'LICENSE_EXPIRED', record: { ...rec } };
      }

      rec.lastValidatedAt = Date.now();
      this.appendAudit(snap, 'VALIDATE', { actor: { actorType: 'SYSTEM' }, targetLicenseId: rec.licenseId, deviceFingerprint });
      return { valid: true, status: 'ACTIVE', code: 'LICENSE_VALID', record: { ...rec } };
    });
  }

  public async setLicenseStatus(
    licenseId: string,
    status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED',
    actor?: AuditActor
  ): Promise<LicenseRecord | null> {
    return this.withLock((snap) => {
      const rec = snap.licenses.find((l) => l.licenseId === licenseId);
      if (!rec) return null;
      rec.status = status;
      const evt: AuditEventType = status === 'SUSPENDED' ? 'SUSPEND' : status === 'REVOKED' ? 'REVOKE' : 'REACTIVATE';
      this.appendAudit(snap, evt, { actor, targetLicenseId: rec.licenseId });
      return { ...rec };
    });
  }

  public async resetDeviceBinding(licenseId: string, actor?: AuditActor): Promise<LicenseRecord | null> {
    return this.withLock((snap) => {
      const rec = snap.licenses.find((l) => l.licenseId === licenseId);
      if (!rec) return null;
      const oldFp = rec.activatedDeviceHash;
      rec.activatedDeviceHash = null;
      rec.activatedAt = null;
      rec.lastValidatedAt = Date.now();
      this.appendAudit(snap, 'DEVICE_RESET', { actor, targetLicenseId: rec.licenseId, deviceFingerprint: oldFp });
      return { ...rec };
    });
  }

  public async createMemberWithLicenseAtomic(input: CreateMemberWithLicenseInput): Promise<CreateMemberWithLicenseResult> {
    return this.withLock((snap) => {
      const email = input.email.trim().toLowerCase();
      const username = input.username ? input.username.trim().toLowerCase() : null;

      if (input.role === 'MASTER') {
        if (snap.members.some((m) => m.role === 'MASTER' && m.status === 'ACTIVE')) {
          return { success: false, error: 'MASTER_ALREADY_EXISTS' };
        }
      }

      if (snap.members.some((m) => m.email.toLowerCase() === email)) {
        return { success: false, error: 'EMAIL_ALREADY_REGISTERED' };
      }
      if (username && snap.members.some((m) => (m.username || '').toLowerCase() === username)) {
        return { success: false, error: 'USERNAME_ALREADY_TAKEN' };
      }

      let createdLicense: LicenseRecord | null = null;
      let assignedLicenseId: string | null = input.role === 'MASTER' ? null : (input.assignLicenseId || null);

      if (input.role === 'MEMBER' && !assignedLicenseId && input.newLicense) {
        if (snap.licenses.some((l) => l.licenseKeyHash === input.newLicense!.licenseKeyHash)) {
          return { success: false, error: 'DUPLICATE_LICENSE' };
        }
        createdLicense = {
          licenseId: crypto.randomUUID(),
          licenseKeyHash: input.newLicense.licenseKeyHash,
          licenseKeyPrefix: input.newLicense.licenseKeyPrefix,
          status: 'ACTIVE',
          maxDevices: 1,
          activatedDeviceHash: null,
          activatedAt: null,
          lastValidatedAt: null,
          customerName: input.name.trim(),
          customerEmail: email,
          createdAt: Date.now(),
          expiresAt: input.newLicense.expiresAt,
          notes: input.newLicense.notes,
        };
        snap.licenses.push(createdLicense);
        assignedLicenseId = createdLicense.licenseId;
        this.appendAudit(snap, 'CREATE', { actor: input.actor, targetLicenseId: createdLicense.licenseId });
      } else if (assignedLicenseId) {
        const existingLic = snap.licenses.find((l) => l.licenseId === assignedLicenseId);
        if (!existingLic) return { success: false, error: 'LICENSE_NOT_FOUND' };
        if (snap.members.some((m) => m.assignedLicenseId === assignedLicenseId)) {
          return { success: false, error: 'LICENSE_ALREADY_ASSIGNED' };
        }
      }

      const member: MemberRecord = {
        memberId: crypto.randomUUID(),
        email,
        username,
        passwordHash: input.passwordHash,
        name: input.name.trim(),
        role: input.role,
        status: 'ACTIVE',
        mustChangePassword: Boolean(input.mustChangePassword),
        assignedLicenseId,
        createdAt: Date.now(),
        lastLoginAt: null,
      };
      snap.members.push(member);
      this.appendAudit(snap, 'MEMBER_CREATE', {
        actor: input.actor,
        targetMemberId: member.memberId,
        targetLicenseId: assignedLicenseId,
      });

      return {
        success: true,
        member: { ...member },
        license: createdLicense ? { ...createdLicense } : null,
      };
    });
  }

  public async assignLicenseAtomic(
    memberId: string,
    licenseId: string | null,
    actor?: AuditActor
  ): Promise<{ success: boolean; member?: MemberRecord; error?: string }> {
    return this.withLock((snap) => {
      const member = snap.members.find((m) => m.memberId === memberId);
      if (!member) return { success: false, error: 'MEMBER_NOT_FOUND' };
      if (member.role === 'MASTER' && licenseId !== null) {
        return { success: false, error: 'MASTER_CANNOT_HOLD_LICENSE' };
      }
      if (licenseId !== null) {
        const lic = snap.licenses.find((l) => l.licenseId === licenseId);
        if (!lic) return { success: false, error: 'LICENSE_NOT_FOUND' };
        if (snap.members.some((m) => m.assignedLicenseId === licenseId && m.memberId !== memberId)) {
          return { success: false, error: 'LICENSE_ALREADY_ASSIGNED' };
        }
      }
      member.assignedLicenseId = licenseId;
      this.appendAudit(snap, 'ASSIGN_LICENSE', { actor, targetMemberId: memberId, targetLicenseId: licenseId });
      return { success: true, member: { ...member } };
    });
  }

  public async getMemberById(memberId: string): Promise<MemberRecord | null> {
    const found = this.loadSnapshot().members.find((m) => m.memberId === memberId);
    return found ? { ...found } : null;
  }

  public async getMemberByEmail(email: string): Promise<MemberRecord | null> {
    const clean = email.trim().toLowerCase();
    if (!clean) return null;
    const found = this.loadSnapshot().members.find((m) => m.email.toLowerCase() === clean);
    return found ? { ...found } : null;
  }

  public async getMemberByUsername(username: string): Promise<MemberRecord | null> {
    const clean = username.trim().toLowerCase();
    if (!clean) return null;
    const found = this.loadSnapshot().members.find((m) => (m.username || '').toLowerCase() === clean);
    return found ? { ...found } : null;
  }

  public async getMemberByIdentifier(identifier: string): Promise<MemberRecord | null> {
    const clean = identifier.trim().toLowerCase();
    if (clean.includes('@')) return this.getMemberByEmail(clean);
    return (await this.getMemberByUsername(clean)) || (await this.getMemberByEmail(clean));
  }

  public async getAllMembers(): Promise<MemberRecord[]> {
    return this.loadSnapshot().members.map((m) => ({ ...m }));
  }

  public async suspendMemberWithLicenseAtomic(
    memberId: string,
    actor?: AuditActor
  ): Promise<{ success: boolean; member?: MemberRecord; error?: string }> {
    return this.withLock((snap) => {
      const member = snap.members.find((m) => m.memberId === memberId);
      if (!member) return { success: false, error: 'MEMBER_NOT_FOUND' };
      member.status = 'SUSPENDED';

      if (member.assignedLicenseId) {
        const lic = snap.licenses.find((l) => l.licenseId === member.assignedLicenseId);
        if (lic && lic.status === 'ACTIVE') {
          lic.status = 'SUSPENDED';
          this.appendAudit(snap, 'SUSPEND', {
            actor: { ...actor, reason: 'LINKED_MEMBER_SUSPENDED' },
            targetMemberId: memberId,
            targetLicenseId: lic.licenseId,
          });
        }
      }

      this.appendAudit(snap, 'MEMBER_SUSPEND', { actor, targetMemberId: memberId, targetLicenseId: member.assignedLicenseId });
      return { success: true, member: { ...member } };
    });
  }

  public async reactivateMember(memberId: string, actor?: AuditActor): Promise<MemberRecord | null> {
    return this.withLock((snap) => {
      const member = snap.members.find((m) => m.memberId === memberId);
      if (!member) return null;
      if (
        member.role === 'MASTER' &&
        snap.members.some((m) => m.role === 'MASTER' && m.status === 'ACTIVE' && m.memberId !== memberId)
      ) {
        throw new Error('MASTER_ALREADY_EXISTS');
      }
      member.status = 'ACTIVE';
      this.appendAudit(snap, 'MEMBER_REACTIVATE', { actor, targetMemberId: memberId, targetLicenseId: member.assignedLicenseId });
      return { ...member };
    });
  }

  public async updateMemberPassword(
    memberId: string,
    passwordHash: string,
    mustChangePassword: boolean,
    actor?: AuditActor
  ): Promise<MemberRecord | null> {
    return this.withLock((snap) => {
      const member = snap.members.find((m) => m.memberId === memberId);
      if (!member) return null;
      member.passwordHash = passwordHash;
      member.mustChangePassword = mustChangePassword;
      this.appendAudit(snap, mustChangePassword ? 'PASSWORD_RESET' : 'PASSWORD_CHANGE', { actor, targetMemberId: memberId });
      return { ...member };
    });
  }

  public async updateLastLogin(memberId: string): Promise<MemberRecord | null> {
    return this.withLock((snap) => {
      const member = snap.members.find((m) => m.memberId === memberId);
      if (!member) return null;
      member.lastLoginAt = Date.now();
      return { ...member };
    });
  }

  public async deleteMember(memberId: string, actor?: AuditActor): Promise<boolean> {
    return this.withLock((snap) => {
      const idx = snap.members.findIndex((m) => m.memberId === memberId);
      if (idx < 0) return false;
      const removed = snap.members[idx];
      snap.members.splice(idx, 1);
      this.appendAudit(snap, 'MEMBER_DELETE', {
        actor: actor || { actorType: 'ADMIN_API_KEY' },
        targetMemberId: removed.memberId,
        targetLicenseId: removed.assignedLicenseId ?? null,
        metadata: {
          deletedMemberId: removed.memberId,
          role: removed.role,
          hadAssignedLicense: Boolean(removed.assignedLicenseId),
        },
      });
      return true;
    });
  }

  public async getAuditLog(limit: number = 100, eventType?: AuditEventType | null): Promise<LicenseAuditEntry[]> {
    const boundedLimit = Number.isFinite(limit) ? Math.min(Math.max(1, Math.floor(limit)), 200) : 50;
    const rawLog = this.loadSnapshot().auditLog;
    const filtered = eventType
      ? rawLog.filter((entry) => entry.eventType === eventType)
      : rawLog;
    return filtered.slice(-boundedLimit).reverse();
  }
}
