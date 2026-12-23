import { LicenseRecord, LicenseStatus, MemberRecord, UserRole } from '../license-types';

export type AuditEventType =
  | 'CREATE'
  | 'ASSIGN_LICENSE'
  | 'ACTIVATE'
  | 'VALIDATE'
  | 'EXPIRE'
  | 'SUSPEND'
  | 'REACTIVATE'
  | 'REVOKE'
  | 'DEVICE_RESET'
  | 'MEMBER_CREATE'
  | 'MEMBER_SUSPEND'
  | 'MEMBER_REACTIVATE'
  | 'MEMBER_DELETE'
  | 'PASSWORD_RESET'
  | 'PASSWORD_CHANGE';

export type AuditActorType = 'MASTER' | 'ADMIN_API_KEY' | 'MEMBER' | 'SYSTEM';

export interface AuditActor {
  actorMemberId?: string | null;
  actorType?: AuditActorType;
  reason?: string | null;
}

export interface LicenseAuditEntry {
  id: string;
  eventType: AuditEventType;
  actorMemberId: string | null;
  actorType: AuditActorType;
  targetMemberId: string | null;
  targetLicenseId: string | null;
  deviceHashPrefix: string | null;
  reason: string | null;
  metadata: Record<string, unknown>;
  createdAt: number;
}

export interface CreateMemberWithLicenseInput {
  email: string;
  username?: string | null;
  passwordHash: string;
  name: string;
  role: UserRole;
  mustChangePassword?: boolean;
  assignLicenseId?: string | null;
  newLicense?: {
    licenseKeyHash: string;
    licenseKeyPrefix: string;
    expiresAt: number | null;
    notes?: string;
  } | null;
  actor?: AuditActor;
}

export interface CreateMemberWithLicenseResult {
  success: boolean;
  member?: MemberRecord;
  license?: LicenseRecord | null;
  error?: string;
}

export interface ActivateLicenseResult {
  success: boolean;
  record: LicenseRecord | null;
  error?: string;
}

export interface ValidateLicenseResult {
  valid: boolean;
  status: LicenseStatus | 'UNLICENSED' | 'ERROR';
  code: string;
  record?: LicenseRecord | null;
}

export interface LicenseRepository {
  readonly mode: 'supabase' | 'json';

  createLicense(record: LicenseRecord, actor?: AuditActor): Promise<LicenseRecord>;
  getLicenseById(licenseId: string): Promise<LicenseRecord | null>;
  getLicensesByIds(licenseIds: string[]): Promise<LicenseRecord[]>;
  getLicenseByKeyHash(keyHash: string): Promise<LicenseRecord | null>;
  getAllLicenses(): Promise<LicenseRecord[]>;

  activateLicenseAtomic(
    licenseKeyHash: string,
    deviceFingerprint: string,
    actor?: AuditActor
  ): Promise<ActivateLicenseResult>;

  validateLicenseAtomic(
    licenseId: string,
    deviceFingerprint: string
  ): Promise<ValidateLicenseResult>;

  setLicenseStatus(
    licenseId: string,
    status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED',
    actor?: AuditActor
  ): Promise<LicenseRecord | null>;

  resetDeviceBinding(
    licenseId: string,
    actor?: AuditActor
  ): Promise<LicenseRecord | null>;

  createMemberWithLicenseAtomic(
    input: CreateMemberWithLicenseInput
  ): Promise<CreateMemberWithLicenseResult>;

  assignLicenseAtomic(
    memberId: string,
    licenseId: string | null,
    actor?: AuditActor
  ): Promise<{ success: boolean; member?: MemberRecord; error?: string }>;

  getMemberById(memberId: string): Promise<MemberRecord | null>;
  getMemberByEmail(email: string): Promise<MemberRecord | null>;
  getMemberByUsername(username: string): Promise<MemberRecord | null>;
  getMemberByIdentifier(identifier: string): Promise<MemberRecord | null>;
  getAllMembers(): Promise<MemberRecord[]>;

  suspendMemberWithLicenseAtomic(
    memberId: string,
    actor?: AuditActor
  ): Promise<{ success: boolean; member?: MemberRecord; error?: string }>;

  reactivateMember(
    memberId: string,
    actor?: AuditActor
  ): Promise<MemberRecord | null>;

  updateMemberPassword(
    memberId: string,
    passwordHash: string,
    mustChangePassword: boolean,
    actor?: AuditActor
  ): Promise<MemberRecord | null>;

  updateLastLogin(memberId: string): Promise<MemberRecord | null>;

  deleteMember(memberId: string, actor?: AuditActor): Promise<boolean>;

  getAuditLog(limit?: number, eventType?: AuditEventType | null): Promise<LicenseAuditEntry[]>;
}
