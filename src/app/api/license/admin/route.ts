import { NextRequest, NextResponse } from 'next/server';
import { licenseService } from '@/lib/licensing/license-service';
import { licenseStore } from '@/lib/licensing/license-store';
import { LicenseRecord, MemberRecord } from '@/lib/licensing/license-types';
import { verifySessionToken } from '@/lib/licensing/member-session-token';
import { resolveStrongSecret, timingSafeStringEqual } from '@/lib/security/env-secrets';
import { checkApiRateLimit } from '@/lib/security/rate-limiter';
import { AuditActor, AuditEventType, LicenseAuditEntry } from '@/lib/licensing/storage';
import {
  telemetryDeviceRegistry,
  TelemetryDeviceRole,
} from '@/lib/telemetry/telemetry-device-registry';

export const dynamic = 'force-dynamic';

const MAX_EXPIRY_DAYS = 3650;

const CANONICAL_AUDIT_EVENTS: readonly AuditEventType[] = [
  'CREATE',
  'ASSIGN_LICENSE',
  'ACTIVATE',
  'VALIDATE',
  'EXPIRE',
  'SUSPEND',
  'REACTIVATE',
  'REVOKE',
  'DEVICE_RESET',
  'MEMBER_CREATE',
  'MEMBER_SUSPEND',
  'MEMBER_REACTIVATE',
  'MEMBER_DELETE',
  'PASSWORD_RESET',
  'PASSWORD_CHANGE',
];

const SAFE_ADMIN_ERROR_CODES: readonly string[] = [
  'EMAIL_ALREADY_REGISTERED',
  'USERNAME_ALREADY_TAKEN',
  'MASTER_ALREADY_EXISTS',
  'DUPLICATE_LICENSE',
  'LICENSE_ALREADY_ASSIGNED',
  'MASTER_CANNOT_HOLD_LICENSE',
  'DB_NOT_CONFIGURED',
  'STORAGE_CONFIG_INVALID',
  'STORAGE_LOCK_TIMEOUT',
  'INVALID_EXPIRY_DAYS',
  'INVALID_DEVICE_ID',
  'INVALID_DEVICE_NAME',
  'INVALID_DEVICE_ROLE',
  'DEVICE_ALREADY_EXISTS',
  'DEVICE_NOT_FOUND',
  'DEVICE_REVOKED',
  'DEVICE_ALREADY_REVOKED',
  'PRIMARY_DEVICE_ALREADY_EXISTS',
  'VERSION_CONFLICT',
  'SECRET_NOT_CONFIGURED',
  'SECRET_DEFAULT_FORBIDDEN',
  'SECRET_TOO_WEAK',
];

function sanitizeAdminError(err: unknown): string {
  const raw = typeof (err as any)?.message === 'string' ? (err as any).message.trim() : '';
  for (let i = 0; i < SAFE_ADMIN_ERROR_CODES.length; i++) {
    const code = SAFE_ADMIN_ERROR_CODES[i];
    if (raw === code || raw.startsWith(`${code}:`)) {
      return code;
    }
  }
  return 'INTERNAL_SERVER_ERROR';
}

function sanitizeMember(m: MemberRecord | null) {
  if (!m) return null;
  return {
    memberId: m.memberId,
    email: m.email,
    username: m.username ?? null,
    name: m.name,
    role: m.role || 'MEMBER',
    status: m.status || 'ACTIVE',
    mustChangePassword: Boolean(m.mustChangePassword),
    assignedLicenseId: m.assignedLicenseId ?? null,
    createdAt: m.createdAt,
    lastLoginAt: m.lastLoginAt ?? null,
  };
}

function sanitizeLicense(
  l: LicenseRecord,
  memberByLicenseId?: Map<string, { memberId: string; email: string; name: string; status: string }>
) {
  const holder = memberByLicenseId?.get(l.licenseId) || null;
  return {
    licenseId: l.licenseId,
    licenseKeyPrefix: l.licenseKeyPrefix,
    status: l.status,
    maxDevices: l.maxDevices,
    deviceSlot: l.activatedDeviceHash ? '1/1' : '0/1',
    activatedAt: l.activatedAt,
    lastValidatedAt: l.lastValidatedAt,
    customerName: l.customerName ?? null,
    customerEmail: l.customerEmail ?? null,
    createdAt: l.createdAt,
    expiresAt: l.expiresAt,
    notes: l.notes ?? null,
    assignedMember: holder,
  };
}

function sanitizeAuditMetadata(meta: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!meta || typeof meta !== 'object') return {};
  const clean: Record<string, unknown> = {};
  const keys = Object.keys(meta);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (/pass|secret|token|apikey|keyhash|licensekey|signature|credential/i.test(k)) {
      continue;
    }
    const v = meta[k];
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null) {
      clean[k] = typeof v === 'string' ? v.slice(0, 128) : v;
    }
  }
  return clean;
}

function sanitizeAuditEntry(e: LicenseAuditEntry) {
  return {
    id: e.id,
    eventType: e.eventType,
    actorMemberId: e.actorMemberId ?? null,
    actorType: e.actorType,
    targetMemberId: e.targetMemberId ?? null,
    targetLicenseId: e.targetLicenseId ?? null,
    deviceHashPrefix: e.deviceHashPrefix ?? null,
    reason: e.reason ? String(e.reason).slice(0, 160) : null,
    metadata: sanitizeAuditMetadata(e.metadata),
    createdAt: e.createdAt,
  };
}

function parseAdminExpiryDays(raw: unknown): { ok: boolean; value?: number; error?: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_EXPIRY_DAYS) {
    return { ok: false, error: 'INVALID_EXPIRY_DAYS' };
  }
  return { ok: true, value: raw };
}

function isNonEmptyId(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length >= 3 && val.trim().length <= 128;
}

async function isAuthorized(
  req: NextRequest
): Promise<{ authorized: boolean; isMasterSession?: boolean; actor?: AuditActor }> {
  // 1. Check API Key header (fail-closed if FEF_ADMIN_API_KEY is missing, weak, or default)
  const adminKeyRes = resolveStrongSecret('FEF_ADMIN_API_KEY', { minLength: 32 });
  const authHeader = req.headers.get('authorization') || req.headers.get('x-admin-key');
  if (authHeader && adminKeyRes.ok && adminKeyRes.value) {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (timingSafeStringEqual(token, adminKeyRes.value)) {
      return { authorized: true, actor: { actorType: 'ADMIN_API_KEY', actorMemberId: null } };
    }
  }

  // 2. Check Session Cookie for active MASTER role in authoritative store
  const sessionCookie = req.cookies.get('fef_member_session')?.value;
  if (sessionCookie) {
    const verified = verifySessionToken(sessionCookie);
    if (verified.valid && verified.memberId) {
      const member = await licenseService.getMemberById(verified.memberId);
      if (member && member.role === 'MASTER' && member.status === 'ACTIVE') {
        return {
          authorized: true,
          isMasterSession: true,
          actor: { actorType: 'MASTER', actorMemberId: member.memberId },
        };
      }
    }
  }

  return { authorized: false };
}

async function enforceAdminRateLimit(req: NextRequest): Promise<NextResponse | null> {
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || '127.0.0.1';
  const rl = await checkApiRateLimit('license-admin', ip, 30, 60);
  if (!rl.allowed) {
    return NextResponse.json(
      { success: false, error: 'RATE_LIMITED', message: 'Too many admin requests. Please wait 1 minute.' },
      { status: 429 }
    );
  }
  return null;
}

/**
 * GET /api/license/admin
 * List sanitized license summaries (Admin API Key / ACTIVE MASTER only).
 * Never exposes licenseKeyHash or full activatedDeviceHash.
 */
export async function GET(req: NextRequest) {
  try {
    const limited = await enforceAdminRateLimit(req);
    if (limited) return limited;

    const auth = await isAuthorized(req);
    if (!auth.authorized) {
      return NextResponse.json({ success: false, error: 'UNAUTHORIZED' }, { status: 401 });
    }

    const [rawLicenses, rawMembers] = await Promise.all([
      licenseService.listLicenses(),
      licenseStore.getAllMembers(),
    ]);

    const memberByLicenseId = new Map<string, { memberId: string; email: string; name: string; status: string }>();
    for (let i = 0; i < rawMembers.length; i++) {
      const m = rawMembers[i];
      if (m.assignedLicenseId) {
        memberByLicenseId.set(m.assignedLicenseId, {
          memberId: m.memberId,
          email: m.email,
          name: m.name,
          status: m.status || 'ACTIVE',
        });
      }
    }

    const licenses = rawLicenses.map((l) => sanitizeLicense(l, memberByLicenseId));
    return NextResponse.json({
      success: true,
      count: licenses.length,
      licenses,
    });
  } catch (err: any) {
    console.error('[LICENSE ADMIN GET ERROR]:', sanitizeAdminError(err));
    return NextResponse.json({ success: false, error: sanitizeAdminError(err) }, { status: 500 });
  }
}

/**
 * POST /api/license/admin
 * Atomic admin operations with strict validation, lifecycle transition guards,
 * sanitized responses (never exposing passwordHash or licenseKeyHash), and audit trail.
 */
export async function POST(req: NextRequest) {
  try {
    const limited = await enforceAdminRateLimit(req);
    if (limited) return limited;

    const auth = await isAuthorized(req);
    if (!auth.authorized) {
      return NextResponse.json({ success: false, error: 'UNAUTHORIZED' }, { status: 401 });
    }

    let body: any;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ success: false, error: 'INVALID_JSON' }, { status: 400 });
    }
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ success: false, error: 'INVALID_PAYLOAD' }, { status: 400 });
    }

    const action = typeof body.action === 'string' && body.action.trim() ? body.action.trim().toUpperCase() : '';
    if (!action) {
      return NextResponse.json({ success: false, error: 'MISSING_ACTION' }, { status: 400 });
    }
    const actor = auth.actor;

    switch (action) {
      case 'CREATE': {
        const expCheck = parseAdminExpiryDays(body.expiresInDays);
        if (!expCheck.ok) {
          return NextResponse.json(
            {
              success: false,
              error: 'INVALID_EXPIRY_DAYS',
              message: `expiresInDays must be an integer between 1 and ${MAX_EXPIRY_DAYS}, or omitted for lifetime.`,
            },
            { status: 400 }
          );
        }

        const customerName = typeof body.customerName === 'string' ? body.customerName.trim().slice(0, 120) : undefined;
        const customerEmail = typeof body.customerEmail === 'string' ? body.customerEmail.trim().toLowerCase().slice(0, 180) : undefined;
        const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 500) : undefined;

        const result = await licenseService.createLicense(
          {
            customerName: customerName || undefined,
            customerEmail: customerEmail || undefined,
            expiresInDays: expCheck.value,
            notes: notes || undefined,
          },
          actor
        );
        return NextResponse.json({
          success: true,
          licenseKey: result.licenseKey, // Shown ONCE upon creation
          record: sanitizeLicense(result.record),
        });
      }

      case 'SUSPEND': {
        if (!isNonEmptyId(body.licenseId)) {
          return NextResponse.json({ success: false, error: 'MISSING_LICENSE_ID' }, { status: 400 });
        }
        const existing = await licenseStore.getByLicenseId(body.licenseId.trim());
        if (!existing) {
          return NextResponse.json({ success: false, error: 'LICENSE_NOT_FOUND' }, { status: 404 });
        }
        if (existing.status === 'REVOKED') {
          return NextResponse.json({ success: false, error: 'CANNOT_SUSPEND_REVOKED_LICENSE' }, { status: 409 });
        }
        if (existing.status === 'EXPIRED' || (existing.expiresAt && Date.now() >= existing.expiresAt)) {
          return NextResponse.json({ success: false, error: 'CANNOT_SUSPEND_EXPIRED_LICENSE' }, { status: 409 });
        }
        if (existing.status === 'SUSPENDED') {
          return NextResponse.json({ success: false, error: 'LICENSE_ALREADY_SUSPENDED' }, { status: 409 });
        }
        const updated = await licenseService.suspendLicense(existing.licenseId, actor);
        return NextResponse.json({ success: Boolean(updated), record: updated ? sanitizeLicense(updated) : null });
      }

      case 'REVOKE': {
        if (!isNonEmptyId(body.licenseId)) {
          return NextResponse.json({ success: false, error: 'MISSING_LICENSE_ID' }, { status: 400 });
        }
        const existing = await licenseStore.getByLicenseId(body.licenseId.trim());
        if (!existing) {
          return NextResponse.json({ success: false, error: 'LICENSE_NOT_FOUND' }, { status: 404 });
        }
        if (existing.status === 'REVOKED') {
          return NextResponse.json({ success: false, error: 'LICENSE_ALREADY_REVOKED' }, { status: 409 });
        }
        const updated = await licenseService.revokeLicense(existing.licenseId, actor);
        return NextResponse.json({ success: Boolean(updated), record: updated ? sanitizeLicense(updated) : null });
      }

      case 'ACTIVATE': {
        if (!isNonEmptyId(body.licenseId)) {
          return NextResponse.json({ success: false, error: 'MISSING_LICENSE_ID' }, { status: 400 });
        }
        const existing = await licenseStore.getByLicenseId(body.licenseId.trim());
        if (!existing) {
          return NextResponse.json({ success: false, error: 'LICENSE_NOT_FOUND' }, { status: 404 });
        }
        if (existing.status === 'REVOKED') {
          return NextResponse.json(
            { success: false, error: 'CANNOT_ACTIVATE_REVOKED_LICENSE', message: 'Revoked licenses cannot be reactivated.' },
            { status: 409 }
          );
        }
        if (existing.status === 'EXPIRED' || (existing.expiresAt && Date.now() >= existing.expiresAt)) {
          return NextResponse.json(
            { success: false, error: 'CANNOT_ACTIVATE_EXPIRED_LICENSE', message: 'Expired licenses cannot be reactivated.' },
            { status: 409 }
          );
        }
        if (existing.status === 'ACTIVE') {
          return NextResponse.json({ success: false, error: 'LICENSE_ALREADY_ACTIVE' }, { status: 409 });
        }
        const updated = await licenseService.activateLicenseAdmin(existing.licenseId, actor);
        return NextResponse.json({ success: Boolean(updated), record: updated ? sanitizeLicense(updated) : null });
      }

      case 'RESET_DEVICE': {
        if (!isNonEmptyId(body.licenseId)) {
          return NextResponse.json({ success: false, error: 'MISSING_LICENSE_ID' }, { status: 400 });
        }
        const existing = await licenseStore.getByLicenseId(body.licenseId.trim());
        if (!existing) {
          return NextResponse.json({ success: false, error: 'LICENSE_NOT_FOUND' }, { status: 404 });
        }
        if (existing.status === 'REVOKED') {
          return NextResponse.json({ success: false, error: 'CANNOT_RESET_REVOKED_LICENSE' }, { status: 409 });
        }
        if (existing.status === 'EXPIRED' || (existing.expiresAt && Date.now() >= existing.expiresAt)) {
          return NextResponse.json({ success: false, error: 'CANNOT_RESET_EXPIRED_LICENSE' }, { status: 409 });
        }
        const updated = await licenseService.resetDeviceActivation(existing.licenseId, actor);
        return NextResponse.json({
          success: Boolean(updated),
          message: 'Device activation reset. License may now be activated on one new computer.',
          record: updated ? sanitizeLicense(updated) : null,
        });
      }

      case 'CREATE_MEMBER': {
        const { email, name, role = 'MEMBER', assignedLicenseId, autoCreateLicense } = body;
        if (typeof email !== 'string' || !email.trim() || typeof name !== 'string' || !name.trim()) {
          return NextResponse.json({ success: false, error: 'MISSING_FIELDS', message: 'Email and name are required.' }, { status: 400 });
        }
        if (role !== 'MEMBER' && role !== 'MASTER') {
          return NextResponse.json({ success: false, error: 'INVALID_ROLE' }, { status: 400 });
        }

        const expCheck = parseAdminExpiryDays(body.expiresInDays);
        if (!expCheck.ok) {
          return NextResponse.json(
            {
              success: false,
              error: 'INVALID_EXPIRY_DAYS',
              message: `expiresInDays must be an integer between 1 and ${MAX_EXPIRY_DAYS}, or omitted for lifetime.`,
            },
            { status: 400 }
          );
        }

        if (role === 'MASTER') {
          const existingMaster = await licenseService.getMasterAccount();
          if (existingMaster) {
            return NextResponse.json(
              { success: false, error: 'MASTER_ALREADY_EXISTS', message: 'Only one active MASTER account is permitted.' },
              { status: 409 }
            );
          }
        }

        const tempPassword = licenseService.generateTemporaryPassword();
        const res = await licenseService.createMemberWithLicense({
          email,
          password: tempPassword,
          name,
          role,
          assignedLicenseId: assignedLicenseId || null,
          autoCreateLicense: Boolean(autoCreateLicense),
          expiresInDays: expCheck.value,
          mustChangePassword: true,
          actor,
        });

        if (!res.success || !res.member) {
          const status = res.error === 'MASTER_ALREADY_EXISTS' || res.error?.includes('ALREADY') ? 409 : 400;
          return NextResponse.json({ success: false, error: res.error || 'CREATE_MEMBER_FAILED' }, { status });
        }

        return NextResponse.json({
          success: true,
          tempPassword,
          licenseKey: res.licenseKey || null,
          member: sanitizeMember(res.member),
        });
      }

      case 'ASSIGN_LICENSE': {
        if (!isNonEmptyId(body.memberId)) {
          return NextResponse.json({ success: false, error: 'MISSING_MEMBER_ID' }, { status: 400 });
        }
        const memberId = body.memberId.trim();
        const licenseId = body.licenseId === null || body.licenseId === undefined || body.licenseId === ''
          ? null
          : String(body.licenseId).trim();

        const targetMember = await licenseStore.getMemberById(memberId);
        if (!targetMember) {
          return NextResponse.json({ success: false, error: 'MEMBER_NOT_FOUND' }, { status: 404 });
        }
        if (targetMember.role === 'MASTER' && licenseId !== null) {
          return NextResponse.json({ success: false, error: 'MASTER_CANNOT_HOLD_LICENSE' }, { status: 400 });
        }
        if (licenseId !== null) {
          const lic = await licenseStore.getByLicenseId(licenseId);
          if (!lic) {
            return NextResponse.json({ success: false, error: 'LICENSE_NOT_FOUND' }, { status: 404 });
          }
          if (lic.status === 'REVOKED' || lic.status === 'EXPIRED' || (lic.expiresAt && Date.now() >= lic.expiresAt)) {
            return NextResponse.json(
              { success: false, error: 'LICENSE_NOT_ASSIGNABLE', message: 'Revoked or expired licenses cannot be assigned.' },
              { status: 409 }
            );
          }
        }

        const res = await licenseService.assignLicenseToMember(memberId, licenseId, actor);
        const status = res.success ? 200 : res.error === 'LICENSE_ALREADY_ASSIGNED' ? 409 : 400;
        return NextResponse.json(
          { success: res.success, member: res.member ? sanitizeMember(res.member) : null, error: res.error },
          { status }
        );
      }

      case 'SUSPEND_MEMBER': {
        if (!isNonEmptyId(body.memberId)) {
          return NextResponse.json({ success: false, error: 'MISSING_MEMBER_ID' }, { status: 400 });
        }
        const existing = await licenseStore.getMemberById(body.memberId.trim());
        if (!existing) {
          return NextResponse.json({ success: false, error: 'MEMBER_NOT_FOUND' }, { status: 404 });
        }
        if (existing.status === 'SUSPENDED') {
          return NextResponse.json({ success: false, error: 'MEMBER_ALREADY_SUSPENDED' }, { status: 409 });
        }
        const updated = await licenseService.suspendMember(existing.memberId, actor);
        return NextResponse.json({ success: Boolean(updated), member: sanitizeMember(updated) });
      }

      case 'REACTIVATE_MEMBER': {
        if (!isNonEmptyId(body.memberId)) {
          return NextResponse.json({ success: false, error: 'MISSING_MEMBER_ID' }, { status: 400 });
        }
        const existing = await licenseStore.getMemberById(body.memberId.trim());
        if (!existing) {
          return NextResponse.json({ success: false, error: 'MEMBER_NOT_FOUND' }, { status: 404 });
        }
        if (existing.status === 'ACTIVE') {
          return NextResponse.json({ success: false, error: 'MEMBER_ALREADY_ACTIVE' }, { status: 409 });
        }
        // Policy: Reactivating a member does NOT silently reactivate a suspended/revoked/expired license.
        // The admin must explicitly reactivate eligible suspended licenses in License Management.
        const updated = await licenseService.reactivateMember(existing.memberId, actor);
        const linkedLicense = updated?.assignedLicenseId
          ? await licenseStore.getByLicenseId(updated.assignedLicenseId)
          : null;
        return NextResponse.json({
          success: Boolean(updated),
          member: sanitizeMember(updated),
          linkedLicenseStatus: linkedLicense?.status ?? null,
          requiresExplicitLicenseActivation: Boolean(linkedLicense && linkedLicense.status === 'SUSPENDED'),
        });
      }

      case 'RESET_MEMBER_PASSWORD': {
        if (!isNonEmptyId(body.memberId)) {
          return NextResponse.json({ success: false, error: 'MISSING_MEMBER_ID' }, { status: 400 });
        }
        const existing = await licenseStore.getMemberById(body.memberId.trim());
        if (!existing) {
          return NextResponse.json({ success: false, error: 'MEMBER_NOT_FOUND' }, { status: 404 });
        }
        const res = await licenseService.resetMemberTemporaryPassword(existing.memberId, actor);
        return NextResponse.json({
          success: res.success,
          tempPassword: res.tempPassword,
          message: res.message,
          member: sanitizeMember(res.member || null),
        });
      }

      case 'LIST_MEMBERS': {
        const allMembers = await licenseStore.getAllMembers();
        const assignedLicenseIds = Array.from(
          new Set(
            allMembers
              .map((m: MemberRecord) => m.assignedLicenseId)
              .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          )
        );
        const linkedLicenses = assignedLicenseIds.length > 0
          ? await licenseStore.getLicensesByIds(assignedLicenseIds)
          : [];
        const licenseById = new Map<string, LicenseRecord>();
        for (let i = 0; i < linkedLicenses.length; i++) {
          licenseById.set(linkedLicenses[i].licenseId, linkedLicenses[i]);
        }

        const members = allMembers.map((m: MemberRecord) => {
          const license = m.assignedLicenseId ? (licenseById.get(m.assignedLicenseId) || null) : null;
          return {
            ...sanitizeMember(m),
            license: license
              ? {
                  licenseId: license.licenseId,
                  prefix: license.licenseKeyPrefix,
                  status: license.status,
                  deviceSlot: license.activatedDeviceHash ? '1/1' : '0/1',
                  activatedAt: license.activatedAt,
                  lastValidatedAt: license.lastValidatedAt,
                  expiresAt: license.expiresAt,
                }
              : null,
          };
        });
        return NextResponse.json({ success: true, count: members.length, members });
      }

      case 'LIST_LICENSES': {
        const [rawLicenses, rawMembers] = await Promise.all([
          licenseService.listLicenses(),
          licenseStore.getAllMembers(),
        ]);
        const memberByLicenseId = new Map<string, { memberId: string; email: string; name: string; status: string }>();
        for (let i = 0; i < rawMembers.length; i++) {
          const m = rawMembers[i];
          if (m.assignedLicenseId) {
            memberByLicenseId.set(m.assignedLicenseId, {
              memberId: m.memberId,
              email: m.email,
              name: m.name,
              status: m.status || 'ACTIVE',
            });
          }
        }
        const licenses = rawLicenses.map((l) => sanitizeLicense(l, memberByLicenseId));
        return NextResponse.json({ success: true, count: licenses.length, licenses });
      }

      case 'BOOTSTRAP_MASTER': {
        const { email, password, name } = body;
        if (!email || !password) {
          return NextResponse.json({ success: false, error: 'MISSING_CREDENTIALS' }, { status: 400 });
        }
        const master = await licenseService.bootstrapMasterAccount(email, password, name);
        return NextResponse.json({
          success: true,
          message: 'MASTER account initialized successfully.',
          master: sanitizeMember(master),
        });
      }

      case 'AUDIT_LOG': {
        const limit = typeof body.limit === 'number' && Number.isFinite(body.limit)
          ? Math.min(Math.max(1, Math.floor(body.limit)), 200)
          : 50;
        const eventTypeFilter = typeof body.eventType === 'string' && body.eventType.trim()
          ? body.eventType.trim().toUpperCase()
          : null;
        if (eventTypeFilter && !CANONICAL_AUDIT_EVENTS.includes(eventTypeFilter as AuditEventType)) {
          return NextResponse.json({ success: false, error: 'INVALID_AUDIT_EVENT_FILTER' }, { status: 400 });
        }

        const rawEntries = await licenseService.getAuditLog(
          limit,
          eventTypeFilter ? (eventTypeFilter as AuditEventType) : null
        );
        const entries = rawEntries.slice(0, limit).map(sanitizeAuditEntry);
        return NextResponse.json({ success: true, count: entries.length, entries });
      }

      case 'LIST_TELEMETRY_DEVICES': {
        const devices = await telemetryDeviceRegistry.listDevices();
        return NextResponse.json({ success: true, count: devices.length, devices });
      }

      case 'ENROLL_TELEMETRY_DEVICE': {
        const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
        const deviceName = typeof body.deviceName === 'string' ? body.deviceName.trim() : '';
        const deviceRole: TelemetryDeviceRole = body.deviceRole === 'PRIMARY' ? 'PRIMARY' : 'SECONDARY';
        try {
          const result = await telemetryDeviceRegistry.enrollDevice({
            deviceId,
            deviceName,
            deviceRole,
            actor: {
              actorMemberId: actor?.actorMemberId ?? null,
              actorType: actor?.actorType === 'MASTER' ? 'MASTER' : 'ADMIN_API_KEY',
              reason: typeof body.reason === 'string' ? body.reason.trim().slice(0, 120) : 'ADMIN_ENROLL',
            },
          });
          // Signing secret returned ONLY ONCE upon enrollment
          return NextResponse.json({
            success: true,
            device: result.device,
            secret: result.secret,
          });
        } catch (err: any) {
          const code = sanitizeAdminError(err);
          const status =
            code === 'DEVICE_ALREADY_EXISTS' || code === 'DEVICE_REVOKED' || code === 'PRIMARY_DEVICE_ALREADY_EXISTS'
              ? 409
              : code.startsWith('INVALID_')
              ? 400
              : 500;
          return NextResponse.json({ success: false, error: code }, { status });
        }
      }

      case 'ROTATE_TELEMETRY_DEVICE_SECRET': {
        const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
        const graceMinutes = typeof body.graceMinutes === 'number' ? body.graceMinutes : undefined;
        const expectedVersion = typeof body.expectedVersion === 'number' && Number.isInteger(body.expectedVersion)
          ? body.expectedVersion
          : undefined;
        try {
          const result = await telemetryDeviceRegistry.rotateDeviceSecret({
            deviceId,
            graceMinutes,
            expectedVersion,
            actor: {
              actorMemberId: actor?.actorMemberId ?? null,
              actorType: actor?.actorType === 'MASTER' ? 'MASTER' : 'ADMIN_API_KEY',
              reason: typeof body.reason === 'string' ? body.reason.trim().slice(0, 120) : 'ADMIN_ROTATE',
            },
          });
          return NextResponse.json({
            success: true,
            device: result.device,
            secret: result.secret,
          });
        } catch (err: any) {
          const code = sanitizeAdminError(err);
          const status =
            code === 'DEVICE_NOT_FOUND'
              ? 404
              : code === 'DEVICE_REVOKED' || code === 'VERSION_CONFLICT'
              ? 409
              : code.startsWith('INVALID_')
              ? 400
              : 500;
          return NextResponse.json({ success: false, error: code }, { status });
        }
      }

      case 'REVOKE_TELEMETRY_DEVICE': {
        const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
        try {
          const device = await telemetryDeviceRegistry.revokeDevice({
            deviceId,
            actor: {
              actorMemberId: actor?.actorMemberId ?? null,
              actorType: actor?.actorType === 'MASTER' ? 'MASTER' : 'ADMIN_API_KEY',
              reason: typeof body.reason === 'string' ? body.reason.trim().slice(0, 120) : 'ADMIN_REVOKE',
            },
          });
          return NextResponse.json({ success: true, device });
        } catch (err: any) {
          const code = sanitizeAdminError(err);
          const status =
            code === 'DEVICE_NOT_FOUND' ? 404 : code === 'DEVICE_ALREADY_REVOKED' ? 409 : code.startsWith('INVALID_') ? 400 : 500;
          return NextResponse.json({ success: false, error: code }, { status });
        }
      }

      case 'UPDATE_TELEMETRY_DEVICE_ROLE': {
        const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
        const deviceRole = body.deviceRole;
        const expectedVersion = typeof body.expectedVersion === 'number' && Number.isInteger(body.expectedVersion)
          ? body.expectedVersion
          : undefined;
        try {
          const device = await telemetryDeviceRegistry.updateDeviceRole({
            deviceId,
            deviceRole,
            expectedVersion,
            actor: {
              actorMemberId: actor?.actorMemberId ?? null,
              actorType: actor?.actorType === 'MASTER' ? 'MASTER' : 'ADMIN_API_KEY',
              reason: typeof body.reason === 'string' ? body.reason.trim().slice(0, 120) : 'ADMIN_ROLE_CHANGE',
            },
          });
          return NextResponse.json({ success: true, device });
        } catch (err: any) {
          const code = sanitizeAdminError(err);
          const status =
            code === 'DEVICE_NOT_FOUND'
              ? 404
              : code === 'DEVICE_REVOKED' || code === 'PRIMARY_DEVICE_ALREADY_EXISTS' || code === 'VERSION_CONFLICT'
              ? 409
              : code.startsWith('INVALID_')
              ? 400
              : 500;
          return NextResponse.json({ success: false, error: code }, { status });
        }
      }

      case 'GET_TELEMETRY_DEVICE_AUDIT': {
        const limit = typeof body.limit === 'number' && Number.isFinite(body.limit)
          ? Math.min(Math.max(1, Math.floor(body.limit)), 200)
          : 50;
        const deviceId = typeof body.deviceId === 'string' && body.deviceId.trim() ? body.deviceId.trim() : null;
        try {
          const entries = await telemetryDeviceRegistry.getDeviceAuditLog(limit, deviceId);
          return NextResponse.json({ success: true, count: entries.length, entries });
        } catch (err: any) {
          const code = sanitizeAdminError(err);
          const status = code.startsWith('INVALID_') ? 400 : 500;
          return NextResponse.json({ success: false, error: code }, { status });
        }
      }

      default:
        return NextResponse.json({ success: false, error: 'UNSUPPORTED_ACTION' }, { status: 400 });
    }
  } catch (err: any) {
    console.error('[LICENSE ADMIN POST ERROR]:', sanitizeAdminError(err));
    return NextResponse.json({ success: false, error: sanitizeAdminError(err) }, { status: 500 });
  }
}
