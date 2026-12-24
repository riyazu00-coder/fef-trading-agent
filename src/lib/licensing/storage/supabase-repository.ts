import { createClient, SupabaseClient } from '@supabase/supabase-js';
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

function mapLicenseRow(row: any): LicenseRecord {
  return {
    licenseId: row.id,
    licenseKeyHash: row.license_key_hash,
    licenseKeyPrefix: row.license_key_prefix,
    status: row.status,
    maxDevices: row.max_devices ?? 1,
    activatedDeviceHash: row.activated_device_hash ?? null,
    activatedAt: row.activated_at ? Date.parse(row.activated_at) : null,
    lastValidatedAt: row.last_validated_at ? Date.parse(row.last_validated_at) : null,
    customerName: row.customer_name ?? undefined,
    customerEmail: row.customer_email ?? undefined,
    createdAt: Date.parse(row.created_at),
    expiresAt: row.expires_at ? Date.parse(row.expires_at) : null,
    notes: row.notes ?? undefined,
  };
}

function mapMemberRow(row: any): MemberRecord {
  return {
    memberId: row.id,
    email: row.email,
    username: row.username ?? null,
    passwordHash: row.password_hash,
    name: row.name,
    role: row.role,
    status: row.status,
    mustChangePassword: Boolean(row.must_change_password),
    assignedLicenseId: row.assigned_license_id ?? null,
    createdAt: Date.parse(row.created_at),
    lastLoginAt: row.last_login_at ? Date.parse(row.last_login_at) : null,
  };
}

export type UniqueConstraintErrorCode =
  | 'EMAIL_ALREADY_REGISTERED'
  | 'USERNAME_ALREADY_TAKEN'
  | 'MASTER_ALREADY_EXISTS'
  | 'DUPLICATE_LICENSE'
  | 'LICENSE_ALREADY_ASSIGNED';

export interface PostgresLikeError {
  code?: string;
  message?: string;
  details?: string;
  constraint?: string;
}

/**
 * Maps PostgreSQL unique_violation (23505) errors deterministically to
 * canonical FEF domain error codes without leaking SQL internals.
 */
export function mapPostgresUniqueError(error: PostgresLikeError | null | undefined): UniqueConstraintErrorCode | null {
  if (!error || error.code !== '23505') return null;

  const haystack = `${error.constraint || ''} ${error.message || ''} ${error.details || ''}`.toLowerCase();

  if (
    haystack.includes('uq_fef_members_email_lower') ||
    /key\s*\(\s*lower\(\s*trim\((?:both\s+from\s+)?email\)\s*\)\s*\)/.test(haystack) ||
    haystack.includes('key (email)')
  ) {
    return 'EMAIL_ALREADY_REGISTERED';
  }
  if (
    haystack.includes('uq_fef_members_username_lower') ||
    /key\s*\(\s*lower\(\s*trim\((?:both\s+from\s+)?username\)\s*\)\s*\)/.test(haystack) ||
    haystack.includes('key (username)')
  ) {
    return 'USERNAME_ALREADY_TAKEN';
  }
  if (haystack.includes('uq_fef_members_single_active_master') || haystack.includes('single_active_master') || haystack.includes('key (role)')) {
    return 'MASTER_ALREADY_EXISTS';
  }
  if (haystack.includes('uq_fef_members_assigned_license') || haystack.includes('key (assigned_license_id)')) {
    return 'LICENSE_ALREADY_ASSIGNED';
  }
  if (
    haystack.includes('fef_licenses_license_key_hash_key') ||
    haystack.includes('license_key_hash') ||
    haystack.includes('fef_licenses_pkey')
  ) {
    return 'DUPLICATE_LICENSE';
  }

  return null;
}

function mapAuditRow(row: any): LicenseAuditEntry {
  return {
    id: row.id,
    eventType: row.event_type,
    actorMemberId: row.actor_member_id ?? null,
    actorType: row.actor_type,
    targetMemberId: row.target_member_id ?? null,
    targetLicenseId: row.target_license_id ?? null,
    deviceHashPrefix: row.device_hash_prefix ?? null,
    reason: row.reason ?? null,
    metadata: row.metadata ?? {},
    createdAt: Date.parse(row.created_at),
  };
}

/**
 * Durable PostgreSQL / Supabase LicenseRepository implementation.
 *
 * SECURITY INVARIANTS:
 * - Server-side ONLY (refuses browser execution).
 * - Requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (never NEXT_PUBLIC_*).
 * - ZERO fallback to volatile RAM or local JSON on errors (fails closed).
 * - ZERO dual-write behavior.
 * - Uses atomic row-locked PostgreSQL RPC functions for lifecycle mutations.
 */
function formatSanitizedReadError(error: unknown, httpStatus?: unknown): string {
  const errObj =
    error && typeof error === 'object' ? (error as { code?: unknown; status?: unknown }) : {};
  const rawCode = typeof errObj.code === 'string' ? errObj.code.trim().toUpperCase() : '';
  const safeCode = /^[A-Z0-9_]{2,32}$/.test(rawCode) ? rawCode : 'UNSPECIFIED';

  const statusCandidate =
    typeof httpStatus === 'number'
      ? httpStatus
      : typeof errObj.status === 'number'
        ? errObj.status
        : null;
  const safeStatus =
    statusCandidate !== null &&
    Number.isInteger(statusCandidate) &&
    statusCandidate >= 100 &&
    statusCandidate <= 599
      ? `_HTTP_${statusCandidate}`
      : '';

  return `DB_READ_ERROR_${safeCode}${safeStatus}`;
}

export class SupabaseLicenseRepository implements LicenseRepository {
  public readonly mode = 'supabase' as const;
  private client: SupabaseClient;

  constructor(url?: string, serviceRoleKey?: string) {
    if (typeof window !== 'undefined') {
      throw new Error('SECURITY_VIOLATION: SupabaseLicenseRepository cannot run in browser context.');
    }

    const resolvedUrl = (url ?? process.env.SUPABASE_URL ?? '').trim();
    const resolvedKey = (serviceRoleKey ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? '').trim();

    if (!resolvedUrl || !resolvedKey) {
      throw new Error(
        'DB_NOT_CONFIGURED: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required when FEF_LICENSE_STORAGE_MODE=supabase. Fail-closed.'
      );
    }

    const requestTimeoutMs = Number(process.env.FEF_DB_TIMEOUT_MS || 8000);
    const timeoutFetch: typeof fetch = async (input, init) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
      try {
        return await fetch(input, { ...init, signal: init?.signal || controller.signal });
      } finally {
        clearTimeout(timer);
      }
    };

    this.client = createClient(resolvedUrl, resolvedKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: timeoutFetch },
    });
  }

  public async createLicense(record: LicenseRecord, actor?: AuditActor): Promise<LicenseRecord> {
    const { data, error } = await this.client.rpc('fef_create_license', {
      p_id: record.licenseId,
      p_license_key_hash: record.licenseKeyHash,
      p_license_prefix: record.licenseKeyPrefix,
      p_status: record.status,
      p_customer_name: record.customerName ?? null,
      p_customer_email: record.customerEmail ?? null,
      p_expires_at: record.expiresAt ? new Date(record.expiresAt).toISOString() : null,
      p_notes: record.notes ?? null,
      p_actor_member_id: actor?.actorMemberId ?? null,
      p_actor_type: actor?.actorType ?? 'ADMIN_API_KEY',
      p_reason: actor?.reason ?? null,
    });

    if (error) {
      const mapped = mapPostgresUniqueError(error);
      if (mapped === 'DUPLICATE_LICENSE') {
        throw new Error('DUPLICATE_LICENSE');
      }
      throw new Error(`DB_RPC_CREATE_LICENSE_FAILED: ${error.message}`);
    }

    if (!data?.success || !data?.license) {
      if (data?.error === 'DUPLICATE_LICENSE') {
        throw new Error('DUPLICATE_LICENSE');
      }
      throw new Error(`DB_CREATE_LICENSE_FAILED: ${data?.error || 'Empty response'}`);
    }

    return mapLicenseRow(data.license);
  }

  public async getLicenseById(licenseId: string): Promise<LicenseRecord | null> {
    const { data, error } = await this.client.from('fef_licenses').select('*').eq('id', licenseId).maybeSingle();
    if (error) throw new Error(`DB_READ_ERROR: ${error.message}`);
    return data ? mapLicenseRow(data) : null;
  }

  public async getLicensesByIds(licenseIds: string[]): Promise<LicenseRecord[]> {
    const uniqueIds = Array.from(
      new Set((licenseIds || []).map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean))
    );
    if (uniqueIds.length === 0) return [];

    const chunkSize = 200;
    const results: LicenseRecord[] = [];
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const { data, error } = await this.client.from('fef_licenses').select('*').in('id', chunk);
      if (error) throw new Error(`DB_READ_ERROR: ${error.message}`);
      for (const row of data || []) {
        results.push(mapLicenseRow(row));
      }
    }
    return results;
  }

  public async getLicenseByKeyHash(keyHash: string): Promise<LicenseRecord | null> {
    const { data, error } = await this.client.from('fef_licenses').select('*').eq('license_key_hash', keyHash).maybeSingle();
    if (error) throw new Error(`DB_READ_ERROR: ${error.message}`);
    return data ? mapLicenseRow(data) : null;
  }

  public async getAllLicenses(): Promise<LicenseRecord[]> {
    const { data, error } = await this.client.from('fef_licenses').select('*').order('created_at', { ascending: false });
    if (error) throw new Error(`DB_READ_ERROR: ${error.message}`);
    return (data || []).map(mapLicenseRow);
  }

  public async activateLicenseAtomic(
    licenseKeyHash: string,
    deviceFingerprint: string,
    actor?: AuditActor
  ): Promise<ActivateLicenseResult> {
    const { data, error } = await this.client.rpc('fef_activate_license', {
      p_license_key_hash: licenseKeyHash,
      p_device_fingerprint: deviceFingerprint,
      p_actor_member_id: actor?.actorMemberId ?? null,
    });
    if (error) throw new Error(`DB_RPC_ACTIVATE_FAILED: ${error.message}`);
    return {
      success: Boolean(data?.success),
      record: data?.license ? mapLicenseRow(data.license) : null,
      error: data?.error,
    };
  }

  public async validateLicenseAtomic(licenseId: string, deviceFingerprint: string): Promise<ValidateLicenseResult> {
    const { data, error } = await this.client.rpc('fef_validate_license', {
      p_license_id: licenseId,
      p_device_fingerprint: deviceFingerprint,
    });
    if (error) throw new Error(`DB_RPC_VALIDATE_FAILED: ${error.message}`);
    return {
      valid: Boolean(data?.valid),
      status: data?.status || 'UNLICENSED',
      code: data?.code || 'LICENSE_INVALID',
      record: data?.license ? mapLicenseRow(data.license) : null,
    };
  }

  public async setLicenseStatus(
    licenseId: string,
    status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED',
    actor?: AuditActor
  ): Promise<LicenseRecord | null> {
    const { data, error } = await this.client.rpc('fef_set_license_status', {
      p_license_id: licenseId,
      p_new_status: status,
      p_actor_member_id: actor?.actorMemberId ?? null,
      p_actor_type: actor?.actorType ?? 'ADMIN_API_KEY',
      p_reason: actor?.reason ?? null,
    });
    if (error) throw new Error(`DB_RPC_STATUS_FAILED: ${error.message}`);
    return data?.success && data?.license ? mapLicenseRow(data.license) : null;
  }

  public async resetDeviceBinding(licenseId: string, actor?: AuditActor): Promise<LicenseRecord | null> {
    const { data, error } = await this.client.rpc('fef_reset_device_binding', {
      p_license_id: licenseId,
      p_actor_member_id: actor?.actorMemberId ?? null,
      p_actor_type: actor?.actorType ?? 'ADMIN_API_KEY',
      p_reason: actor?.reason ?? null,
    });
    if (error) throw new Error(`DB_RPC_RESET_DEVICE_FAILED: ${error.message}`);
    return data?.success && data?.license ? mapLicenseRow(data.license) : null;
  }

  public async createMemberWithLicenseAtomic(input: CreateMemberWithLicenseInput): Promise<CreateMemberWithLicenseResult> {
    const { data, error } = await this.client.rpc('fef_create_member_with_license', {
      p_email: input.email,
      p_username: input.username ?? null,
      p_password_hash: input.passwordHash,
      p_name: input.name,
      p_role: input.role,
      p_must_change_password: Boolean(input.mustChangePassword),
      p_assign_license_id: input.assignLicenseId ?? null,
      p_new_license_key_hash: input.newLicense?.licenseKeyHash ?? null,
      p_new_license_prefix: input.newLicense?.licenseKeyPrefix ?? null,
      p_new_license_expires: input.newLicense?.expiresAt ? new Date(input.newLicense.expiresAt).toISOString() : null,
      p_new_license_notes: input.newLicense?.notes ?? null,
      p_actor_member_id: input.actor?.actorMemberId ?? null,
      p_actor_type: input.actor?.actorType ?? 'ADMIN_API_KEY',
    });
    if (error) {
      const mapped = mapPostgresUniqueError(error);
      if (mapped) {
        return { success: false, error: mapped };
      }
      throw new Error(`DB_RPC_CREATE_MEMBER_FAILED: ${error.message}`);
    }
    if (!data?.success) {
      return { success: false, error: data?.error || 'CREATE_MEMBER_FAILED' };
    }
    return {
      success: true,
      member: data.member ? mapMemberRow(data.member) : undefined,
      license: data.license ? mapLicenseRow(data.license) : null,
    };
  }

  public async assignLicenseAtomic(
    memberId: string,
    licenseId: string | null,
    actor?: AuditActor
  ): Promise<{ success: boolean; member?: MemberRecord; error?: string }> {
    const { data, error } = await this.client.rpc('fef_assign_license', {
      p_member_id: memberId,
      p_license_id: licenseId,
      p_actor_member_id: actor?.actorMemberId ?? null,
      p_actor_type: actor?.actorType ?? 'ADMIN_API_KEY',
    });
    if (error) {
      const mapped = mapPostgresUniqueError(error);
      if (mapped) {
        return { success: false, error: mapped };
      }
      throw new Error(`DB_RPC_ASSIGN_FAILED: ${error.message}`);
    }
    return {
      success: Boolean(data?.success),
      member: data?.member ? mapMemberRow(data.member) : undefined,
      error: data?.error,
    };
  }

  public async getMemberById(memberId: string): Promise<MemberRecord | null> {
    const { data, error, status } = await this.client.from('fef_members').select('*').eq('id', memberId).maybeSingle();
    if (error) throw new Error(formatSanitizedReadError(error, status));
    return data ? mapMemberRow(data) : null;
  }

  public async getMemberByEmail(email: string): Promise<MemberRecord | null> {
    const clean = email.trim().toLowerCase();
    if (!clean) return null;
    const { data, error, status } = await this.client.from('fef_members').select('*').eq('email', clean).maybeSingle();
    if (error) throw new Error(formatSanitizedReadError(error, status));
    return data ? mapMemberRow(data) : null;
  }

  public async getMemberByUsername(username: string): Promise<MemberRecord | null> {
    const clean = username.trim().toLowerCase();
    if (!clean) return null;
    const { data, error, status } = await this.client.from('fef_members').select('*').eq('username', clean).maybeSingle();
    if (error) throw new Error(formatSanitizedReadError(error, status));
    return data ? mapMemberRow(data) : null;
  }

  public async getMemberByIdentifier(identifier: string): Promise<MemberRecord | null> {
    const clean = identifier.trim().toLowerCase();
    if (clean.includes('@')) return this.getMemberByEmail(clean);
    return (await this.getMemberByUsername(clean)) || (await this.getMemberByEmail(clean));
  }

  public async getAllMembers(): Promise<MemberRecord[]> {
    const { data, error, status } = await this.client.from('fef_members').select('*').order('created_at', { ascending: false });
    if (error) throw new Error(formatSanitizedReadError(error, status));
    return (data || []).map(mapMemberRow);
  }

  public async suspendMemberWithLicenseAtomic(
    memberId: string,
    actor?: AuditActor
  ): Promise<{ success: boolean; member?: MemberRecord; error?: string }> {
    const { data, error } = await this.client.rpc('fef_suspend_member_with_license', {
      p_member_id: memberId,
      p_actor_member_id: actor?.actorMemberId ?? null,
      p_actor_type: actor?.actorType ?? 'ADMIN_API_KEY',
      p_reason: actor?.reason ?? null,
    });
    if (error) throw new Error(`DB_RPC_SUSPEND_MEMBER_FAILED: ${error.message}`);
    return {
      success: Boolean(data?.success),
      member: data?.member ? mapMemberRow(data.member) : undefined,
      error: data?.error,
    };
  }

  public async reactivateMember(memberId: string, actor?: AuditActor): Promise<MemberRecord | null> {
    const { data, error } = await this.client.rpc('fef_reactivate_member', {
      p_member_id: memberId,
      p_actor_member_id: actor?.actorMemberId ?? null,
      p_actor_type: actor?.actorType ?? 'ADMIN_API_KEY',
      p_reason: actor?.reason ?? null,
    });
    if (error) {
      const mapped = mapPostgresUniqueError(error);
      if (mapped) {
        throw new Error(mapped);
      }
      throw new Error(`DB_RPC_REACTIVATE_MEMBER_FAILED: ${error.message}`);
    }
    if (!data?.success) {
      if (data?.error === 'MASTER_ALREADY_EXISTS') {
        throw new Error('MASTER_ALREADY_EXISTS');
      }
      return null;
    }
    return data.member ? mapMemberRow(data.member) : null;
  }

  public async updateMemberPassword(
    memberId: string,
    passwordHash: string,
    mustChangePassword: boolean,
    actor?: AuditActor
  ): Promise<MemberRecord | null> {
    const { data, error } = await this.client.rpc('fef_update_member_password', {
      p_member_id: memberId,
      p_password_hash: passwordHash,
      p_must_change_password: mustChangePassword,
      p_actor_member_id: actor?.actorMemberId ?? null,
      p_actor_type: actor?.actorType ?? 'MEMBER',
      p_reason: actor?.reason ?? null,
    });
    if (error) throw new Error(`DB_RPC_UPDATE_PASSWORD_FAILED: ${error.message}`);
    return data?.success && data?.member ? mapMemberRow(data.member) : null;
  }

  public async updateLastLogin(memberId: string): Promise<MemberRecord | null> {
    const { data, error } = await this.client
      .from('fef_members')
      .update({ last_login_at: new Date().toISOString() })
      .eq('id', memberId)
      .select()
      .maybeSingle();
    if (error) throw new Error(`DB_UPDATE_ERROR: ${error.message}`);
    return data ? mapMemberRow(data) : null;
  }

  public async deleteMember(memberId: string, actor?: AuditActor): Promise<boolean> {
    const { data, error } = await this.client.rpc('fef_delete_member', {
      p_member_id: memberId,
      p_actor_member_id: actor?.actorMemberId ?? null,
      p_actor_type: actor?.actorType ?? 'ADMIN_API_KEY',
      p_reason: actor?.reason ?? null,
    });
    if (error) throw new Error(`DB_RPC_DELETE_MEMBER_FAILED: ${error.message}`);
    return Boolean(data?.deleted);
  }

  public async getAuditLog(limit: number = 100, eventType?: AuditEventType | null): Promise<LicenseAuditEntry[]> {
    const boundedLimit = Number.isFinite(limit) ? Math.min(Math.max(1, Math.floor(limit)), 200) : 50;
    let query = this.client.from('fef_license_audit_log').select('*');
    if (eventType) {
      query = query.eq('event_type', eventType);
    }
    const { data, error } = await query
      .order('created_at', { ascending: false })
      .limit(boundedLimit);
    if (error) throw new Error(`DB_READ_ERROR: ${error.message}`);
    return (data || []).map(mapAuditRow);
  }
}
