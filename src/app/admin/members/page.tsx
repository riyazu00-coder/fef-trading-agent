'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { BackgroundLiveChart } from '@/components/charts/BackgroundLiveChart';
import { MasterTopNav } from '@/components/cockpit/MasterTopNav';
import { MarketCategoryFilterBar } from '@/components/cockpit/MarketCategoryFilterBar';
import { MasterFooter } from '@/components/cockpit/MasterFooter';
import { MemberAccessGuard } from '@/components/common/MemberAccessGuard';
import { useMemberAuth } from '@/context/MemberAuthContext';

type AdminTab = 'MEMBERS' | 'LICENSES' | 'DEVICES' | 'AUDIT_LOG';

interface TelemetryDeviceItem {
  id: string;
  deviceId: string;
  deviceName: string;
  deviceRole: 'PRIMARY' | 'SECONDARY';
  status: 'ACTIVE' | 'REVOKED';
  rotationGraceActive: boolean;
  rotationGraceExpiresAt: number | null;
  createdAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
}

interface TelemetryDeviceAuditItem {
  id: string;
  eventType: string;
  deviceId: string;
  actorType: string;
  previousRole: string | null;
  newRole: string | null;
  outcome: string;
  reason: string | null;
  createdAt: number;
}

const CANONICAL_AUDIT_EVENTS = [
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
] as const;

const AUDIT_LIMIT_OPTIONS = [25, 50, 100, 200] as const;
const MAX_EXPIRY_DAYS = 3650;

interface MemberLicenseSummary {
  licenseId: string;
  prefix: string;
  status: string;
  deviceSlot: string;
  activatedAt: number | null;
  lastValidatedAt: number | null;
  expiresAt: number | null;
}

interface MemberItem {
  memberId: string;
  email: string;
  name: string;
  role: 'MASTER' | 'MEMBER';
  status: 'ACTIVE' | 'SUSPENDED';
  mustChangePassword: boolean;
  assignedLicenseId: string | null;
  createdAt: number;
  lastLoginAt: number | null;
  license?: MemberLicenseSummary | null;
}

interface LicenseItem {
  licenseId: string;
  licenseKeyPrefix: string;
  status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED' | 'EXPIRED';
  maxDevices: number;
  deviceSlot: '0/1' | '1/1';
  activatedAt: number | null;
  lastValidatedAt: number | null;
  customerName: string | null;
  customerEmail: string | null;
  createdAt: number;
  expiresAt: number | null;
  notes: string | null;
  assignedMember: {
    memberId: string;
    email: string;
    name: string;
    status: string;
  } | null;
}

interface AuditEntryItem {
  id: string;
  eventType: string;
  actorMemberId: string | null;
  actorType: string;
  targetMemberId: string | null;
  targetLicenseId: string | null;
  deviceHashPrefix: string | null;
  reason: string | null;
  metadata: Record<string, unknown>;
  createdAt: number;
}

function isExpiredTimestamp(expiresAt: number | null | undefined): boolean {
  return typeof expiresAt === 'number' && Number.isFinite(expiresAt) && Date.now() >= expiresAt;
}

function truncateId(id: string | null | undefined): string {
  if (!id) return '-';
  if (id.length <= 12) return id;
  return `${id.slice(0, 8)}...`;
}

function parseExpiryDaysInput(raw: string): { ok: boolean; value?: number; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: `Expiry must be a whole number between 1 and ${MAX_EXPIRY_DAYS}, or left blank for lifetime.` };
  }
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 1 || num > MAX_EXPIRY_DAYS) {
    return { ok: false, error: `Expiry must be between 1 and ${MAX_EXPIRY_DAYS} days, or left blank for lifetime.` };
  }
  return { ok: true, value: num };
}

function licenseStatusBadgeClass(status: string, expired: boolean): string {
  if (status === 'REVOKED') return 'bg-rose-500/20 text-rose-300 border border-rose-500/40';
  if (status === 'EXPIRED' || expired) return 'bg-orange-500/20 text-orange-300 border border-orange-500/40';
  if (status === 'SUSPENDED') return 'bg-amber-500/20 text-amber-300 border border-amber-500/40';
  return 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40';
}

function auditEventBadgeClass(eventType: string): string {
  if (eventType === 'REVOKE' || eventType === 'MEMBER_DELETE') {
    return 'bg-rose-500/20 text-rose-300 border border-rose-500/40';
  }
  if (eventType === 'SUSPEND' || eventType === 'MEMBER_SUSPEND' || eventType === 'EXPIRE') {
    return 'bg-amber-500/20 text-amber-300 border border-amber-500/40';
  }
  if (
    eventType === 'CREATE' ||
    eventType === 'MEMBER_CREATE' ||
    eventType === 'ACTIVATE' ||
    eventType === 'REACTIVATE' ||
    eventType === 'MEMBER_REACTIVATE'
  ) {
    return 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40';
  }
  return 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40';
}

function formatSafeMetadata(meta: Record<string, unknown> | undefined): string {
  if (!meta || typeof meta !== 'object') return '-';
  const entries = Object.entries(meta);
  if (entries.length === 0) return '-';
  const text = JSON.stringify(meta);
  return text.length > 140 ? `${text.slice(0, 140)}...` : text;
}

export default function AdminMembersPage() {
  const { isMaster } = useMemberAuth();
  const [activeTab, setActiveTab] = useState<AdminTab>('MEMBERS');

  // Shared status banners
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [warningMsg, setWarningMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Members state
  const [members, setMembers] = useState<MemberItem[]>([]);
  const [isLoadingMembers, setIsLoadingMembers] = useState<boolean>(true);
  const [membersError, setMembersError] = useState<string | null>(null);

  // Licenses state
  const [licenses, setLicenses] = useState<LicenseItem[]>([]);
  const [isLoadingLicenses, setIsLoadingLicenses] = useState<boolean>(false);
  const [licensesError, setLicensesError] = useState<string | null>(null);

  // Audit Log state
  const [auditEntries, setAuditEntries] = useState<AuditEntryItem[]>([]);
  const [isLoadingAudit, setIsLoadingAudit] = useState<boolean>(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [auditEventFilter, setAuditEventFilter] = useState<string>('ALL');
  const [auditLimit, setAuditLimit] = useState<number>(50);

  // Modal: CREATE NEW MEMBER
  const [isCreateMemberOpen, setIsCreateMemberOpen] = useState(false);
  const [createName, setCreateName] = useState('');
  const [createEmail, setCreateEmail] = useState('');
  const [createRole, setCreateRole] = useState<'MEMBER' | 'MASTER'>('MEMBER');
  const [autoCreateLicense, setAutoCreateLicense] = useState(true);
  const [createMemberExpiryDays, setCreateMemberExpiryDays] = useState('');
  const [createdCredentials, setCreatedCredentials] = useState<{
    email: string;
    tempPassword: string;
    licenseKey?: string | null;
    name: string;
  } | null>(null);
  const [isSubmittingMember, setIsSubmittingMember] = useState(false);

  // Modal: CREATE STANDALONE LICENSE
  const [isCreateLicenseOpen, setIsCreateLicenseOpen] = useState(false);
  const [licCustomerName, setLicCustomerName] = useState('');
  const [licCustomerEmail, setLicCustomerEmail] = useState('');
  const [licExpiryDays, setLicExpiryDays] = useState('');
  const [licNotes, setLicNotes] = useState('');
  const [createdLicense, setCreatedLicense] = useState<{
    licenseKey: string;
    prefix: string;
    expiresAt: number | null;
  } | null>(null);
  const [isSubmittingLicense, setIsSubmittingLicense] = useState(false);

  // Modal: ASSIGN / UNASSIGN LICENSE
  const [assignTargetLicense, setAssignTargetLicense] = useState<LicenseItem | null>(null);
  const [selectedMemberIdForAssign, setSelectedMemberIdForAssign] = useState<string>('');
  const [isAssigning, setIsAssigning] = useState(false);

  // Modal: ONE-TIME TEMP PASSWORD RESET
  const [resetPasswordResult, setResetPasswordResult] = useState<{
    email: string;
    tempPassword: string;
  } | null>(null);

  // Per-row duplicate-submission protection
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);

  // Telemetry Devices state
  const [devices, setDevices] = useState<TelemetryDeviceItem[]>([]);
  const [isLoadingDevices, setIsLoadingDevices] = useState<boolean>(false);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [deviceAuditEntries, setDeviceAuditEntries] = useState<TelemetryDeviceAuditItem[]>([]);
  const [isEnrollDeviceOpen, setIsEnrollDeviceOpen] = useState<boolean>(false);
  const [enrollDeviceId, setEnrollDeviceId] = useState<string>('');
  const [enrollDeviceName, setEnrollDeviceName] = useState<string>('');
  const [enrollDeviceRole, setEnrollDeviceRole] = useState<'PRIMARY' | 'SECONDARY'>('SECONDARY');
  const [isEnrollingDevice, setIsEnrollingDevice] = useState<boolean>(false);
  const [oneTimeDeviceSecret, setOneTimeDeviceSecret] = useState<{
    deviceId: string;
    title: string;
    secret: string;
  } | null>(null);

  const showTransientSuccess = (msg: string) => {
    setSuccessMsg(msg);
    setTimeout(() => {
      setSuccessMsg((prev) => (prev === msg ? null : prev));
    }, 5000);
  };

  const fetchMembers = useCallback(async () => {
    setIsLoadingMembers(true);
    setMembersError(null);
    try {
      const res = await fetch('/api/license/admin', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'LIST_MEMBERS' }),
      });
      const data = await res.json();
      if (res.ok && data.success && Array.isArray(data.members)) {
        setMembers(data.members);
      } else {
        setMembersError(data.message || data.error || 'Failed to load member records');
      }
    } catch (err: any) {
      setMembersError(err?.message || 'Network exception loading members');
    } finally {
      setIsLoadingMembers(false);
    }
  }, []);

  const fetchLicenses = useCallback(async () => {
    setIsLoadingLicenses(true);
    setLicensesError(null);
    try {
      const res = await fetch('/api/license/admin', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'LIST_LICENSES' }),
      });
      const data = await res.json();
      if (res.ok && data.success && Array.isArray(data.licenses)) {
        setLicenses(data.licenses);
      } else {
        setLicensesError(data.message || data.error || 'Failed to load license records');
      }
    } catch (err: any) {
      setLicensesError(err?.message || 'Network exception loading licenses');
    } finally {
      setIsLoadingLicenses(false);
    }
  }, []);

  const fetchAuditLog = useCallback(async (limitOverride?: number, eventTypeOverride?: string) => {
    const reqLimit = limitOverride ?? auditLimit;
    const reqFilter = eventTypeOverride ?? auditEventFilter;
    setIsLoadingAudit(true);
    setAuditError(null);
    try {
      const payload: { action: 'AUDIT_LOG'; limit: number; eventType?: string } = {
        action: 'AUDIT_LOG',
        limit: reqLimit,
      };
      if (reqFilter && reqFilter !== 'ALL') {
        payload.eventType = reqFilter;
      }
      const res = await fetch('/api/license/admin', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (res.ok && data.success && Array.isArray(data.entries)) {
        setAuditEntries(data.entries);
      } else {
        setAuditError(data.message || data.error || 'Failed to load audit log');
      }
    } catch (err: any) {
      setAuditError(err?.message || 'Network exception loading audit log');
    } finally {
      setIsLoadingAudit(false);
    }
  }, [auditLimit, auditEventFilter]);

  useEffect(() => {
    if (!isMaster) return;
    fetchMembers();
  }, [isMaster, fetchMembers]);

  const fetchDevices = useCallback(async () => {
    setIsLoadingDevices(true);
    setDevicesError(null);
    try {
      const [devRes, audRes] = await Promise.all([
        fetch('/api/license/admin', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'LIST_TELEMETRY_DEVICES' }),
        }),
        fetch('/api/license/admin', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'GET_TELEMETRY_DEVICE_AUDIT', limit: 50 }),
        }),
      ]);
      const devData = await devRes.json();
      if (devRes.ok && devData.success && Array.isArray(devData.devices)) {
        setDevices(devData.devices);
      } else {
        setDevicesError(devData.message || devData.error || 'Failed to load telemetry devices');
      }
      if (audRes.ok) {
        const audData = await audRes.json();
        if (audData.success && Array.isArray(audData.entries)) {
          setDeviceAuditEntries(audData.entries);
        }
      }
    } catch (err: any) {
      setDevicesError(err?.message || 'Network exception loading telemetry devices');
    } finally {
      setIsLoadingDevices(false);
    }
  }, []);

  useEffect(() => {
    if (!isMaster) return;
    if (activeTab === 'LICENSES') {
      fetchLicenses();
    } else if (activeTab === 'DEVICES') {
      fetchDevices();
    } else if (activeTab === 'AUDIT_LOG') {
      fetchAuditLog();
    }
  }, [isMaster, activeTab, fetchLicenses, fetchDevices, fetchAuditLog]);

  const handleRefreshActive = async () => {
    setErrorMsg(null);
    if (activeTab === 'MEMBERS') {
      await fetchMembers();
    } else if (activeTab === 'LICENSES') {
      await Promise.all([fetchLicenses(), fetchMembers()]);
    } else if (activeTab === 'DEVICES') {
      await fetchDevices();
    } else {
      await fetchAuditLog();
    }
  };

  const handleEnrollDeviceSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!enrollDeviceId.trim() || !enrollDeviceName.trim()) return;
    setIsEnrollingDevice(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/license/admin', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ENROLL_TELEMETRY_DEVICE',
          deviceId: enrollDeviceId.trim(),
          deviceName: enrollDeviceName.trim(),
          deviceRole: enrollDeviceRole,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success && data.secret && data.device) {
        setOneTimeDeviceSecret({
          deviceId: data.device.deviceId,
          title: 'DEVICE ENROLLED — COPY SIGNING SECRET NOW',
          secret: data.secret,
        });
        setEnrollDeviceId('');
        setEnrollDeviceName('');
        setEnrollDeviceRole('SECONDARY');
        setIsEnrollDeviceOpen(false);
        await fetchDevices();
      } else {
        setErrorMsg(data.message || data.error || 'Failed to enroll telemetry device');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Network error enrolling device');
    } finally {
      setIsEnrollingDevice(false);
    }
  };

  const handleRotateDeviceSecret = async (dev: TelemetryDeviceItem) => {
    const key = `tel-rotate:${dev.deviceId}`;
    if (busyActionKey === key) return;
    if (!confirm(`Rotate signing secret for ${dev.deviceId}? Previous secret expires automatically after 15 minutes.`)) return;
    setBusyActionKey(key);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/license/admin', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ROTATE_TELEMETRY_DEVICE_SECRET',
          deviceId: dev.deviceId,
          graceMinutes: 15,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success && data.secret) {
        setOneTimeDeviceSecret({
          deviceId: dev.deviceId,
          title: 'SECRET ROTATED — COPY NEW SIGNING SECRET NOW',
          secret: data.secret,
        });
        await fetchDevices();
      } else {
        setErrorMsg(data.message || data.error || 'Failed to rotate device secret');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Network error rotating secret');
    } finally {
      setBusyActionKey(null);
    }
  };

  const handleRevokeTelemetryDevice = async (dev: TelemetryDeviceItem) => {
    const key = `tel-revoke:${dev.deviceId}`;
    if (busyActionKey === key) return;
    if (!confirm(`IRREVERSIBLE ACTION: Immediately revoke telemetry device ${dev.deviceId}? Revoked devices cannot rotate secrets or send telemetry.`)) return;
    setBusyActionKey(key);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/license/admin', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'REVOKE_TELEMETRY_DEVICE', deviceId: dev.deviceId }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showTransientSuccess(`Telemetry device ${dev.deviceId} revoked.`);
        await fetchDevices();
      } else {
        setErrorMsg(data.message || data.error || 'Failed to revoke device');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Network error revoking device');
    } finally {
      setBusyActionKey(null);
    }
  };

  const handleToggleTelemetryDeviceRole = async (dev: TelemetryDeviceItem) => {
    const key = `tel-role:${dev.deviceId}`;
    if (busyActionKey === key) return;
    const nextRole = dev.deviceRole === 'PRIMARY' ? 'SECONDARY' : 'PRIMARY';
    if (!confirm(`Change role of ${dev.deviceId} to ${nextRole}?`)) return;
    setBusyActionKey(key);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/license/admin', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'UPDATE_TELEMETRY_DEVICE_ROLE', deviceId: dev.deviceId, deviceRole: nextRole }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showTransientSuccess(`Role for ${dev.deviceId} updated to ${nextRole}.`);
        await fetchDevices();
      } else {
        setErrorMsg(data.message || data.error || 'Failed to change device role');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Network error changing role');
    } finally {
      setBusyActionKey(null);
    }
  };

  // ==========================================
  // MEMBER ACTIONS
  // ==========================================

  const handleCreateMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!createName.trim() || !createEmail.trim()) return;

    setErrorMsg(null);
    setWarningMsg(null);

    const payload: Record<string, unknown> = {
      action: 'CREATE_MEMBER',
      name: createName.trim(),
      email: createEmail.trim(),
      role: createRole,
      autoCreateLicense: createRole === 'MEMBER' ? autoCreateLicense : false,
    };

    if (createRole === 'MEMBER' && autoCreateLicense && createMemberExpiryDays.trim() !== '') {
      const expCheck = parseExpiryDaysInput(createMemberExpiryDays);
      if (!expCheck.ok) {
        setErrorMsg(expCheck.error || 'INVALID_EXPIRY_DAYS');
        return;
      }
      payload.expiresInDays = expCheck.value;
    }

    setIsSubmittingMember(true);
    try {
      const res = await fetch('/api/license/admin', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setCreatedCredentials({
          name: createName.trim(),
          email: createEmail.trim(),
          tempPassword: data.tempPassword,
          licenseKey: data.licenseKey || null,
        });
        setCreateName('');
        setCreateEmail('');
        setCreateMemberExpiryDays('');
        await Promise.all([fetchMembers(), fetchLicenses()]);
      } else {
        setErrorMsg(data.message || data.error || 'Failed to create member');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Network error');
    } finally {
      setIsSubmittingMember(false);
    }
  };

  const handleResetDevice = async (licenseId: string, label: string) => {
    const key = `reset-device:${licenseId}`;
    if (busyActionKey === key) return;
    if (!confirm(`Reset 1/1 device slot for ${label}? This allows binding one new computer.`)) {
      return;
    }
    setBusyActionKey(key);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/license/admin', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'RESET_DEVICE', licenseId }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showTransientSuccess(`Device slot reset for ${label}. One new computer can now be bound.`);
        await Promise.all([fetchMembers(), fetchLicenses()]);
      } else {
        setErrorMsg(data.message || data.error || 'Device reset failed');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Network error');
    } finally {
      setBusyActionKey(null);
    }
  };

  const handleToggleSuspendMember = async (memberItem: MemberItem) => {
    const key = `toggle-member:${memberItem.memberId}`;
    if (busyActionKey === key) return;
    const isSuspended = memberItem.status === 'SUSPENDED';
    const action = isSuspended ? 'REACTIVATE_MEMBER' : 'SUSPEND_MEMBER';
    const confirmText = isSuspended
      ? `Reactivate member account for ${memberItem.email}? Note: any suspended linked license will remain SUSPENDED until explicitly activated.`
      : `Suspend access for ${memberItem.email}? Any linked license will also be suspended atomically.`;

    if (!confirm(confirmText)) return;

    setBusyActionKey(key);
    setErrorMsg(null);
    setWarningMsg(null);
    try {
      const res = await fetch('/api/license/admin', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, memberId: memberItem.memberId }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        if (action === 'REACTIVATE_MEMBER' && data.requiresExplicitLicenseActivation) {
          setWarningMsg(
            `Member ${memberItem.email} reactivated — linked license remains SUSPENDED until explicitly activated.`
          );
        } else {
          showTransientSuccess(
            action === 'REACTIVATE_MEMBER'
              ? `Member ${memberItem.email} reactivated.`
              : `Member ${memberItem.email} suspended.`
          );
        }
        await Promise.all([fetchMembers(), fetchLicenses()]);
      } else {
        setErrorMsg(data.message || data.error || 'Member status update failed');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Network error');
    } finally {
      setBusyActionKey(null);
    }
  };

  const handleResetPassword = async (memberItem: MemberItem) => {
    const key = `reset-pass:${memberItem.memberId}`;
    if (busyActionKey === key) return;
    if (!confirm(`Generate a new temporary password for ${memberItem.email}?`)) return;
    setBusyActionKey(key);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/license/admin', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'RESET_MEMBER_PASSWORD', memberId: memberItem.memberId }),
      });
      const data = await res.json();
      if (res.ok && data.success && data.tempPassword) {
        setResetPasswordResult({ email: memberItem.email, tempPassword: data.tempPassword });
        await fetchMembers();
      } else {
        setErrorMsg(data.message || data.error || 'Password reset failed');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Network error');
    } finally {
      setBusyActionKey(null);
    }
  };

  // ==========================================
  // LICENSE ACTIONS
  // ==========================================

  const handleCreateLicense = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const payload: Record<string, unknown> = {
      action: 'CREATE',
      customerName: licCustomerName.trim() || undefined,
      customerEmail: licCustomerEmail.trim() || undefined,
      notes: licNotes.trim() || undefined,
    };

    if (licExpiryDays.trim() !== '') {
      const expCheck = parseExpiryDaysInput(licExpiryDays);
      if (!expCheck.ok) {
        setErrorMsg(expCheck.error || 'INVALID_EXPIRY_DAYS');
        return;
      }
      payload.expiresInDays = expCheck.value;
    }

    setIsSubmittingLicense(true);
    try {
      const res = await fetch('/api/license/admin', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (res.ok && data.success && data.licenseKey) {
        setCreatedLicense({
          licenseKey: data.licenseKey,
          prefix: data.record?.licenseKeyPrefix || String(data.licenseKey).slice(0, 8),
          expiresAt: data.record?.expiresAt ?? null,
        });
        setLicCustomerName('');
        setLicCustomerEmail('');
        setLicExpiryDays('');
        setLicNotes('');
        await fetchLicenses();
      } else {
        setErrorMsg(data.message || data.error || 'Failed to create license');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Network error creating license');
    } finally {
      setIsSubmittingLicense(false);
    }
  };

  const handleLicenseLifecycle = async (
    action: 'SUSPEND' | 'ACTIVATE' | 'REVOKE',
    licenseId: string,
    prefix: string
  ) => {
    const key = `license:${action}:${licenseId}`;
    if (busyActionKey === key) return;
    let confirmMsg = '';
    if (action === 'SUSPEND') {
      confirmMsg = `Suspend license ${prefix}-••••? Validation tokens using this license will stop working until reactivated.`;
    } else if (action === 'ACTIVATE') {
      confirmMsg = `Explicitly activate suspended license ${prefix}-••••?`;
    } else {
      confirmMsg = `IRREVERSIBLE ACTION: Permanently revoke license ${prefix}-••••? Revoked licenses cannot be reactivated or reassigned.`;
    }
    if (!confirm(confirmMsg)) return;

    setBusyActionKey(key);
    setErrorMsg(null);
    setWarningMsg(null);
    try {
      const res = await fetch('/api/license/admin', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, licenseId }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        const label = action === 'SUSPEND' ? 'suspended' : action === 'ACTIVATE' ? 'activated' : 'permanently revoked';
        showTransientSuccess(`License ${prefix}-•••• ${label}.`);
        await Promise.all([fetchLicenses(), fetchMembers()]);
      } else {
        setErrorMsg(data.message || data.error || `License ${action} failed`);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || `Network error during ${action}`);
    } finally {
      setBusyActionKey(null);
    }
  };

  const openAssignModal = async (lic: LicenseItem) => {
    setErrorMsg(null);
    setAssignTargetLicense(lic);
    setSelectedMemberIdForAssign(lic.assignedMember?.memberId || '');
    if (members.length === 0) {
      await fetchMembers();
    }
  };

  const handleAssignLicenseSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!assignTargetLicense || !selectedMemberIdForAssign) return;
    setIsAssigning(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/license/admin', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ASSIGN_LICENSE',
          memberId: selectedMemberIdForAssign,
          licenseId: assignTargetLicense.licenseId,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showTransientSuccess(`License ${assignTargetLicense.licenseKeyPrefix}-•••• assigned.`);
        setAssignTargetLicense(null);
        setSelectedMemberIdForAssign('');
        await Promise.all([fetchLicenses(), fetchMembers()]);
      } else {
        setErrorMsg(data.message || data.error || 'License assignment failed');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Network error assigning license');
    } finally {
      setIsAssigning(false);
    }
  };

  const handleUnassignLicense = async (lic: LicenseItem) => {
    if (!lic.assignedMember) return;
    const key = `unassign:${lic.licenseId}`;
    if (busyActionKey === key) return;
    if (
      !confirm(
        `Unassign license ${lic.licenseKeyPrefix}-•••• from ${lic.assignedMember.email}?`
      )
    ) {
      return;
    }
    setBusyActionKey(key);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/license/admin', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ASSIGN_LICENSE',
          memberId: lic.assignedMember.memberId,
          licenseId: null,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showTransientSuccess(`License ${lic.licenseKeyPrefix}-•••• unassigned from ${lic.assignedMember.email}.`);
        setAssignTargetLicense(null);
        await Promise.all([fetchLicenses(), fetchMembers()]);
      } else {
        setErrorMsg(data.message || data.error || 'License unassign failed');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Network error unassigning license');
    } finally {
      setBusyActionKey(null);
    }
  };

  const copyText = (text: string, label: string) => {
    navigator.clipboard.writeText(text);
    showTransientSuccess(`${label} copied to clipboard.`);
  };

  const copyLoginDetails = (creds: { email: string; tempPassword: string; licenseKey?: string | null }) => {
    const text = `FEF CORTEX COMMUNITY ACCESS
Website: https://app.feftradingsolutions.com
Account Email: ${creds.email}
Temporary Password: ${creds.tempPassword}
${creds.licenseKey ? `License Key: ${creds.licenseKey}\n` : ''}
Note: You will be prompted to choose a permanent personal password on your first login.`;
    copyText(text, 'Login details');
  };

  const eligibleMembersForAssign = members.filter((m) => m.role !== 'MASTER');

  return (
    <div className="relative min-h-screen bg-[#030711] text-[#F8FAFC] flex flex-col font-sans selection:bg-[#22D3EE] selection:text-black overflow-x-hidden">
      <BackgroundLiveChart symbol="XAUUSD" isPositive={true} />

      <div className="relative z-10 flex flex-col p-2 sm:p-4 space-y-4 w-full max-w-[1920px] mx-auto">
        <MasterTopNav />
        <MarketCategoryFilterBar />

        <MemberAccessGuard
          title="MASTER OWNER ACCESS REQUIRED"
          description="The Member & License Administration Console is exclusively reserved for the FEF CORTEX Master Owner."
          requireMaster={true}
        >
          {/* Top Admin Command Header */}
          <div className="ghost-glass-panel rounded-2xl p-5 space-y-4 font-sans">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <div className="flex items-center space-x-2 flex-wrap gap-y-1">
                  <span className="text-xl">👑</span>
                  <h1 className="text-xl font-bold text-white uppercase tracking-[0.06em]">
                    MASTER CONSOLE &bull; LICENSING &amp; MEMBERS
                  </h1>
                  <span className="text-[9px] bg-amber-500/20 text-amber-300 border border-amber-500/40 px-2 py-0.5 rounded font-mono font-bold">
                    OWNER / MASTER ONLY
                  </span>
                </div>
                <p className="text-xs text-gray-400 mt-1">
                  Manage community member accounts, standalone single-device licenses, lifecycle controls, and the immutable audit log.
                </p>
              </div>

              <div className="flex items-center space-x-2 flex-wrap gap-y-2">
                {activeTab === 'MEMBERS' && (
                  <button
                    onClick={() => {
                      setCreatedCredentials(null);
                      setErrorMsg(null);
                      setIsCreateMemberOpen(true);
                    }}
                    className="px-4 py-2 bg-gradient-to-r from-cyan-500 to-teal-500 hover:from-cyan-400 hover:to-teal-400 text-black text-xs font-bold rounded-xl shadow-[0_0_20px_rgba(6,182,212,0.35)] flex items-center space-x-1.5 transition-all cursor-pointer"
                  >
                    <span>+</span>
                    <span>CREATE NEW MEMBER</span>
                  </button>
                )}

                {activeTab === 'LICENSES' && (
                  <button
                    onClick={() => {
                      setCreatedLicense(null);
                      setErrorMsg(null);
                      setIsCreateLicenseOpen(true);
                    }}
                    className="px-4 py-2 bg-gradient-to-r from-cyan-500 to-teal-500 hover:from-cyan-400 hover:to-teal-400 text-black text-xs font-bold rounded-xl shadow-[0_0_20px_rgba(6,182,212,0.35)] flex items-center space-x-1.5 transition-all cursor-pointer"
                  >
                    <span>+</span>
                    <span>CREATE LICENSE</span>
                  </button>
                )}

                {activeTab === 'DEVICES' && (
                  <button
                    onClick={() => {
                      setErrorMsg(null);
                      setIsEnrollDeviceOpen(true);
                    }}
                    className="px-4 py-2 bg-gradient-to-r from-cyan-500 to-teal-500 hover:from-cyan-400 hover:to-teal-400 text-black text-xs font-bold rounded-xl shadow-[0_0_20px_rgba(6,182,212,0.35)] flex items-center space-x-1.5 transition-all cursor-pointer"
                  >
                    <span>+</span>
                    <span>ENROLL DEVICE</span>
                  </button>
                )}

                <button
                  onClick={handleRefreshActive}
                  className="px-3 py-2 bg-white/5 hover:bg-white/10 border border-white/10 text-gray-300 text-xs font-mono rounded-xl transition-all cursor-pointer"
                  title="Refresh Active View"
                >
                  🔄 Refresh
                </button>
              </div>
            </div>

            {/* Navigation Tabs */}
            <div className="flex items-center space-x-2 border-t border-white/10 pt-3 overflow-x-auto">
              <button
                onClick={() => setActiveTab('MEMBERS')}
                className={`px-4 py-2 rounded-xl text-xs font-mono font-bold tracking-wider transition-all cursor-pointer whitespace-nowrap ${
                  activeTab === 'MEMBERS'
                    ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/50'
                    : 'bg-white/5 text-gray-400 border border-white/10 hover:bg-white/10 hover:text-white'
                }`}
              >
                MEMBERS ({members.length})
              </button>
              <button
                onClick={() => setActiveTab('LICENSES')}
                className={`px-4 py-2 rounded-xl text-xs font-mono font-bold tracking-wider transition-all cursor-pointer whitespace-nowrap ${
                  activeTab === 'LICENSES'
                    ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/50'
                    : 'bg-white/5 text-gray-400 border border-white/10 hover:bg-white/10 hover:text-white'
                }`}
              >
                LICENSES ({licenses.length})
              </button>
              <button
                onClick={() => setActiveTab('DEVICES')}
                className={`px-4 py-2 rounded-xl text-xs font-mono font-bold tracking-wider transition-all cursor-pointer whitespace-nowrap ${
                  activeTab === 'DEVICES'
                    ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/50'
                    : 'bg-white/5 text-gray-400 border border-white/10 hover:bg-white/10 hover:text-white'
                }`}
              >
                DEVICES ({devices.length})
              </button>
              <button
                onClick={() => setActiveTab('AUDIT_LOG')}
                className={`px-4 py-2 rounded-xl text-xs font-mono font-bold tracking-wider transition-all cursor-pointer whitespace-nowrap ${
                  activeTab === 'AUDIT_LOG'
                    ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/50'
                    : 'bg-white/5 text-gray-400 border border-white/10 hover:bg-white/10 hover:text-white'
                }`}
              >
                AUDIT LOG
              </button>
            </div>

            {successMsg && (
              <div className="p-3 rounded-xl bg-emerald-950/70 border border-emerald-500/50 text-emerald-200 text-xs font-mono flex items-center justify-between gap-2">
                <div className="flex items-center space-x-2">
                  <span>✓</span>
                  <span>{successMsg}</span>
                </div>
                <button onClick={() => setSuccessMsg(null)} className="text-emerald-300/70 hover:text-emerald-200">✕</button>
              </div>
            )}
            {warningMsg && (
              <div className="p-3 rounded-xl bg-amber-950/70 border border-amber-500/50 text-amber-200 text-xs font-mono flex items-center justify-between gap-2">
                <div className="flex items-center space-x-2">
                  <span>⚠️</span>
                  <span>{warningMsg}</span>
                </div>
                <button onClick={() => setWarningMsg(null)} className="text-amber-300/70 hover:text-amber-200">✕</button>
              </div>
            )}
            {errorMsg && (
              <div className="p-3 rounded-xl bg-rose-950/70 border border-rose-500/50 text-rose-200 text-xs font-mono flex items-center justify-between gap-2">
                <div className="flex items-center space-x-2">
                  <span>⚠️</span>
                  <span>{errorMsg}</span>
                </div>
                <button onClick={() => setErrorMsg(null)} className="text-rose-300/70 hover:text-rose-200">✕</button>
              </div>
            )}
          </div>

          {/* ========================================== */}
          {/* TAB 1: MEMBERS                             */}
          {/* ========================================== */}
          {activeTab === 'MEMBERS' && (
            <div className="ghost-glass-panel rounded-2xl overflow-hidden font-mono text-xs">
              {membersError && (
                <div className="p-4 bg-rose-950/50 border-b border-rose-500/30 text-rose-200 flex items-center justify-between">
                  <span>Error loading members: {membersError}</span>
                  <button
                    onClick={fetchMembers}
                    className="px-3 py-1 bg-rose-900/50 hover:bg-rose-800/60 border border-rose-500/40 rounded-lg text-[10px] cursor-pointer"
                  >
                    Retry
                  </button>
                </div>
              )}
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-white/10 bg-white/5 text-[10px] text-gray-400 uppercase tracking-wider">
                      <th className="p-3.5">Member Name &amp; Email</th>
                      <th className="p-3.5">Role</th>
                      <th className="p-3.5">Status</th>
                      <th className="p-3.5">License Key Prefix</th>
                      <th className="p-3.5">Device Slot</th>
                      <th className="p-3.5">Last Validated</th>
                      <th className="p-3.5">Created</th>
                      <th className="p-3.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5">
                    {isLoadingMembers ? (
                      <tr>
                        <td colSpan={8} className="p-8 text-center text-gray-500">
                          Loading member database...
                        </td>
                      </tr>
                    ) : members.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="p-8 text-center text-gray-500">
                          No community members registered yet. Click &quot;CREATE NEW MEMBER&quot; to provision the first member.
                        </td>
                      </tr>
                    ) : (
                      members.map((m) => {
                        const isMasterUser = m.role === 'MASTER';
                        const licExpired = isExpiredTimestamp(m.license?.expiresAt);
                        const licStatus = m.license
                          ? licExpired && m.license.status !== 'REVOKED'
                            ? 'EXPIRED'
                            : m.license.status
                          : null;
                        const hasLinkedLicenseMismatch =
                          !isMasterUser && m.status === 'ACTIVE' && m.license && licStatus !== 'ACTIVE';

                        return (
                          <tr key={m.memberId} className="hover:bg-white/[0.02] transition-colors">
                            <td className="p-3.5">
                              <div className="font-bold text-white font-sans">{m.name}</div>
                              <div className="text-[11px] text-gray-400">{m.email}</div>
                            </td>
                            <td className="p-3.5">
                              <span className={`px-2 py-0.5 rounded text-[9.5px] font-bold ${
                                isMasterUser
                                  ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                                  : 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                              }`}>
                                {m.role}
                              </span>
                            </td>
                            <td className="p-3.5 space-y-1">
                              <div>
                                <span className={`px-2 py-0.5 rounded text-[9.5px] font-bold ${
                                  m.status === 'ACTIVE'
                                    ? 'bg-emerald-500/20 text-emerald-300'
                                    : 'bg-rose-500/20 text-rose-300'
                                }`}>
                                  {m.status}
                                </span>
                              </div>
                              {hasLinkedLicenseMismatch && (
                                <div>
                                  <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40">
                                    LICENSE {licStatus}
                                  </span>
                                </div>
                              )}
                              {m.mustChangePassword && (
                                <div className="text-[9px] text-amber-400">Temp Pass Active</div>
                              )}
                            </td>
                            <td className="p-3.5">
                              {isMasterUser ? (
                                <span className="text-gray-500">N/A (Bypassed)</span>
                              ) : m.license ? (
                                <div className="space-y-1">
                                  <div className="text-cyan-300 font-bold">{m.license.prefix}-••••</div>
                                  <span className={`inline-block px-1.5 py-0.5 rounded text-[9px] font-bold ${licenseStatusBadgeClass(m.license.status, licExpired)}`}>
                                    {licStatus}
                                  </span>
                                </div>
                              ) : (
                                <span className="text-gray-500">No License</span>
                              )}
                            </td>
                            <td className="p-3.5">
                              {isMasterUser ? (
                                <span className="text-gray-500">Unlimited</span>
                              ) : m.license ? (
                                <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                                  m.license.deviceSlot === '1/1'
                                    ? 'bg-purple-950/60 text-purple-300 border border-purple-500/40'
                                    : 'bg-gray-800 text-gray-400'
                                }`}>
                                  {m.license.deviceSlot}
                                </span>
                              ) : (
                                <span className="text-gray-600">-</span>
                              )}
                            </td>
                            <td className="p-3.5 text-gray-400 text-[11px]">
                              {m.license?.lastValidatedAt
                                ? new Date(m.license.lastValidatedAt).toLocaleString('en-US', { dateStyle: 'short', timeStyle: 'short' })
                                : 'Never'}
                            </td>
                            <td className="p-3.5 text-gray-400 text-[11px]">
                              {new Date(m.createdAt).toLocaleDateString()}
                            </td>
                            <td className="p-3.5 text-right space-x-1.5 whitespace-nowrap">
                              {!isMasterUser && m.license && m.license.status === 'SUSPENDED' && !licExpired && (
                                <button
                                  onClick={() => handleLicenseLifecycle('ACTIVATE', m.license!.licenseId, m.license!.prefix)}
                                  className="px-2 py-1 bg-emerald-950/60 hover:bg-emerald-900/70 border border-emerald-500/50 text-emerald-300 text-[10px] rounded-lg transition-colors cursor-pointer"
                                  title="Explicitly activate suspended linked license"
                                >
                                  Activate License
                                </button>
                              )}

                              {!isMasterUser && m.license && m.license.deviceSlot === '1/1' && m.license.status !== 'REVOKED' && !licExpired && (
                                <button
                                  onClick={() => handleResetDevice(m.license!.licenseId, m.email)}
                                  className="px-2 py-1 bg-amber-950/50 hover:bg-amber-900/60 border border-amber-500/40 text-amber-300 text-[10px] rounded-lg transition-colors cursor-pointer"
                                  title="Reset 1/1 device slot"
                                >
                                  🔄 Reset Device
                                </button>
                              )}

                              {!isMasterUser && (
                                <button
                                  onClick={() => handleResetPassword(m)}
                                  className="px-2 py-1 bg-cyan-950/50 hover:bg-cyan-900/60 border border-cyan-500/40 text-cyan-300 text-[10px] rounded-lg transition-colors cursor-pointer"
                                  title="Generate new temporary password"
                                >
                                  🔑 Reset Pass
                                </button>
                              )}

                              {!isMasterUser && (
                                <button
                                  onClick={() => handleToggleSuspendMember(m)}
                                  className={`px-2 py-1 border text-[10px] rounded-lg transition-colors cursor-pointer ${
                                    m.status === 'ACTIVE'
                                      ? 'bg-rose-950/50 hover:bg-rose-900/60 border-rose-500/40 text-rose-300'
                                      : 'bg-emerald-950/50 hover:bg-emerald-900/60 border-emerald-500/40 text-emerald-300'
                                  }`}
                                >
                                  {m.status === 'ACTIVE' ? 'Suspend' : 'Reactivate'}
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* ========================================== */}
          {/* TAB 2: STANDALONE LICENSES                 */}
          {/* ========================================== */}
          {activeTab === 'LICENSES' && (
            <div className="ghost-glass-panel rounded-2xl overflow-hidden font-mono text-xs">
              {licensesError && (
                <div className="p-4 bg-rose-950/50 border-b border-rose-500/30 text-rose-200 flex items-center justify-between">
                  <span>Error loading licenses: {licensesError}</span>
                  <button
                    onClick={fetchLicenses}
                    className="px-3 py-1 bg-rose-900/50 hover:bg-rose-800/60 border border-rose-500/40 rounded-lg text-[10px] cursor-pointer"
                  >
                    Retry
                  </button>
                </div>
              )}
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-white/10 bg-white/5 text-[10px] text-gray-400 uppercase tracking-wider">
                      <th className="p-3.5">Prefix</th>
                      <th className="p-3.5">Status</th>
                      <th className="p-3.5">Device Slot</th>
                      <th className="p-3.5">Assigned Member</th>
                      <th className="p-3.5">Created</th>
                      <th className="p-3.5">Expires</th>
                      <th className="p-3.5">Last Validated</th>
                      <th className="p-3.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5">
                    {isLoadingLicenses ? (
                      <tr>
                        <td colSpan={8} className="p-8 text-center text-gray-500">
                          Loading license registry...
                        </td>
                      </tr>
                    ) : licenses.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="p-8 text-center text-gray-500">
                          No licenses found. Click &quot;CREATE LICENSE&quot; to generate a standalone single-device key.
                        </td>
                      </tr>
                    ) : (
                      licenses.map((lic) => {
                        const expired = isExpiredTimestamp(lic.expiresAt);
                        const displayStatus = expired && lic.status !== 'REVOKED' ? 'EXPIRED' : lic.status;
                        const canAssign = lic.status !== 'REVOKED' && lic.status !== 'EXPIRED' && !expired;
                        const canSuspend = lic.status === 'ACTIVE' && !expired;
                        const canActivate = lic.status === 'SUSPENDED' && !expired;
                        const canRevoke = lic.status === 'ACTIVE' || lic.status === 'SUSPENDED';
                        const canResetDevice = lic.deviceSlot === '1/1' && lic.status !== 'REVOKED' && !expired;

                        return (
                          <tr key={lic.licenseId} className="hover:bg-white/[0.02] transition-colors">
                            <td className="p-3.5">
                              <div className="text-cyan-300 font-bold">{lic.licenseKeyPrefix}-••••</div>
                              {(lic.customerName || lic.customerEmail) && (
                                <div className="text-[10px] text-gray-400 font-sans truncate max-w-[200px]">
                                  {lic.customerName || lic.customerEmail}
                                </div>
                              )}
                            </td>
                            <td className="p-3.5">
                              <span className={`px-2 py-0.5 rounded text-[9.5px] font-bold ${licenseStatusBadgeClass(lic.status, expired)}`}>
                                {displayStatus}
                              </span>
                            </td>
                            <td className="p-3.5">
                              <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                                lic.deviceSlot === '1/1'
                                  ? 'bg-purple-950/60 text-purple-300 border border-purple-500/40'
                                  : 'bg-gray-800 text-gray-400'
                              }`}>
                                {lic.deviceSlot}
                              </span>
                            </td>
                            <td className="p-3.5">
                              {lic.assignedMember ? (
                                <div>
                                  <div className="text-white text-[11px]">{lic.assignedMember.email}</div>
                                  <div className="text-[9.5px] text-gray-400">{lic.assignedMember.status}</div>
                                </div>
                              ) : (
                                <span className="text-gray-500">Unassigned</span>
                              )}
                            </td>
                            <td className="p-3.5 text-gray-400 text-[11px]">
                              {new Date(lic.createdAt).toLocaleDateString()}
                            </td>
                            <td className="p-3.5 text-[11px]">
                              {lic.expiresAt ? (
                                <span className={expired ? 'text-orange-300 font-bold' : 'text-gray-300'}>
                                  {new Date(lic.expiresAt).toLocaleDateString()}
                                </span>
                              ) : (
                                <span className="text-emerald-300/80">Lifetime</span>
                              )}
                            </td>
                            <td className="p-3.5 text-gray-400 text-[11px]">
                              {lic.lastValidatedAt
                                ? new Date(lic.lastValidatedAt).toLocaleString('en-US', { dateStyle: 'short', timeStyle: 'short' })
                                : 'Never'}
                            </td>
                            <td className="p-3.5 text-right space-x-1.5 whitespace-nowrap">
                              {canAssign && (
                                <button
                                  onClick={() => openAssignModal(lic)}
                                  className="px-2 py-1 bg-cyan-950/50 hover:bg-cyan-900/60 border border-cyan-500/40 text-cyan-300 text-[10px] rounded-lg transition-colors cursor-pointer"
                                >
                                  {lic.assignedMember ? 'Reassign' : 'Assign'}
                                </button>
                              )}

                              {lic.assignedMember && (
                                <button
                                  onClick={() => handleUnassignLicense(lic)}
                                  className="px-2 py-1 bg-white/5 hover:bg-white/10 border border-white/15 text-gray-300 text-[10px] rounded-lg transition-colors cursor-pointer"
                                >
                                  Unassign
                                </button>
                              )}

                              {canSuspend && (
                                <button
                                  onClick={() => handleLicenseLifecycle('SUSPEND', lic.licenseId, lic.licenseKeyPrefix)}
                                  className="px-2 py-1 bg-amber-950/50 hover:bg-amber-900/60 border border-amber-500/40 text-amber-300 text-[10px] rounded-lg transition-colors cursor-pointer"
                                >
                                  Suspend
                                </button>
                              )}

                              {canActivate && (
                                <button
                                  onClick={() => handleLicenseLifecycle('ACTIVATE', lic.licenseId, lic.licenseKeyPrefix)}
                                  className="px-2 py-1 bg-emerald-950/50 hover:bg-emerald-900/60 border border-emerald-500/40 text-emerald-300 text-[10px] rounded-lg transition-colors cursor-pointer"
                                >
                                  Activate
                                </button>
                              )}

                              {canResetDevice && (
                                <button
                                  onClick={() => handleResetDevice(lic.licenseId, `${lic.licenseKeyPrefix}-••••`)}
                                  className="px-2 py-1 bg-purple-950/50 hover:bg-purple-900/60 border border-purple-500/40 text-purple-300 text-[10px] rounded-lg transition-colors cursor-pointer"
                                >
                                  Reset Device
                                </button>
                              )}

                              {canRevoke && (
                                <button
                                  onClick={() => handleLicenseLifecycle('REVOKE', lic.licenseId, lic.licenseKeyPrefix)}
                                  className="px-2 py-1 bg-rose-950/50 hover:bg-rose-900/60 border border-rose-500/40 text-rose-300 text-[10px] rounded-lg transition-colors cursor-pointer"
                                >
                                  Revoke
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* ========================================== */}
          {/* TAB 2B: TELEMETRY DEVICES                  */}
          {/* ========================================== */}
          {activeTab === 'DEVICES' && (
            <div className="space-y-4">
              <div className="ghost-glass-panel rounded-2xl overflow-hidden font-mono text-xs">
                {devicesError && (
                  <div className="p-4 bg-rose-950/50 border-b border-rose-500/30 text-rose-200 flex items-center justify-between">
                    <span>Error loading telemetry devices: {devicesError}</span>
                    <button
                      onClick={fetchDevices}
                      className="px-3 py-1 bg-rose-900/50 hover:bg-rose-800/60 border border-rose-500/40 rounded-lg text-[10px] cursor-pointer"
                    >
                      Retry
                    </button>
                  </div>
                )}
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-white/10 bg-white/5 text-[10px] text-gray-400 uppercase tracking-wider">
                        <th className="p-3.5">Device ID</th>
                        <th className="p-3.5">Name</th>
                        <th className="p-3.5">Role</th>
                        <th className="p-3.5">Status</th>
                        <th className="p-3.5">Created</th>
                        <th className="p-3.5">Last Seen</th>
                        <th className="p-3.5 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/5">
                      {isLoadingDevices ? (
                        <tr>
                          <td colSpan={7} className="p-8 text-center text-gray-500">
                            Loading telemetry devices...
                          </td>
                        </tr>
                      ) : devices.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="p-8 text-center text-gray-500">
                            No telemetry devices enrolled yet. Click &quot;ENROLL DEVICE&quot; to register one.
                          </td>
                        </tr>
                      ) : (
                        devices.map((d) => (
                          <tr key={d.id} className="hover:bg-white/[0.02] transition-colors">
                            <td className="p-3.5 text-cyan-300 font-bold">{d.deviceId}</td>
                            <td className="p-3.5 text-white font-sans">{d.deviceName}</td>
                            <td className="p-3.5">
                              <span className={`px-2 py-0.5 rounded text-[9.5px] font-bold ${
                                d.deviceRole === 'PRIMARY'
                                  ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                                  : 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                              }`}>
                                {d.deviceRole}
                              </span>
                            </td>
                            <td className="p-3.5">
                              <span className={`px-2 py-0.5 rounded text-[9.5px] font-bold ${
                                d.status === 'ACTIVE'
                                  ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                                  : 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                              }`}>
                                {d.status}
                              </span>
                              {d.rotationGraceActive && (
                                <div className="text-[9px] text-amber-300 mt-0.5">Rotation Grace Active</div>
                              )}
                            </td>
                            <td className="p-3.5 text-gray-400 text-[11px]">{new Date(d.createdAt).toLocaleDateString()}</td>
                            <td className="p-3.5 text-gray-400 text-[11px]">
                              {d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString('en-US', { dateStyle: 'short', timeStyle: 'short' }) : 'Never'}
                            </td>
                            <td className="p-3.5 text-right space-x-1.5 whitespace-nowrap">
                              {d.status === 'ACTIVE' && (
                                <>
                                  <button
                                    onClick={() => handleRotateDeviceSecret(d)}
                                    className="px-2 py-1 bg-amber-950/50 hover:bg-amber-900/60 border border-amber-500/40 text-amber-300 text-[10px] rounded-lg cursor-pointer"
                                  >
                                    Rotate Secret
                                  </button>
                                  <button
                                    onClick={() => handleToggleTelemetryDeviceRole(d)}
                                    className="px-2 py-1 bg-cyan-950/50 hover:bg-cyan-900/60 border border-cyan-500/40 text-cyan-300 text-[10px] rounded-lg cursor-pointer"
                                  >
                                    Set {d.deviceRole === 'PRIMARY' ? 'SECONDARY' : 'PRIMARY'}
                                  </button>
                                  <button
                                    onClick={() => handleRevokeTelemetryDevice(d)}
                                    className="px-2 py-1 bg-rose-950/50 hover:bg-rose-900/60 border border-rose-500/40 text-rose-300 text-[10px] rounded-lg cursor-pointer"
                                  >
                                    Revoke
                                  </button>
                                </>
                              )}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {deviceAuditEntries.length > 0 && (
                <div className="ghost-glass-panel rounded-2xl overflow-hidden font-mono text-xs">
                  <div className="p-3.5 border-b border-white/10 bg-white/[0.03] text-[10px] uppercase tracking-wider text-gray-400">
                    Immutable Device Lifecycle Audit ({deviceAuditEntries.length})
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-white/10 bg-white/5 text-[10px] text-gray-400 uppercase tracking-wider">
                          <th className="p-3">Time</th>
                          <th className="p-3">Event</th>
                          <th className="p-3">Device ID</th>
                          <th className="p-3">Actor</th>
                          <th className="p-3">Reason</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/5">
                        {deviceAuditEntries.map((ev) => (
                          <tr key={ev.id}>
                            <td className="p-3 text-gray-400 text-[11px]">{new Date(ev.createdAt).toLocaleString('en-US', { dateStyle: 'short', timeStyle: 'medium' })}</td>
                            <td className="p-3 text-cyan-300 font-bold text-[10px]">{ev.eventType}</td>
                            <td className="p-3 text-white text-[11px]">{ev.deviceId}</td>
                            <td className="p-3 text-gray-400 text-[11px]">{ev.actorType}</td>
                            <td className="p-3 text-gray-400 text-[11px]">{ev.reason || '-'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ========================================== */}
          {/* TAB 3: IMMUTABLE AUDIT LOG                 */}
          {/* ========================================== */}
          {activeTab === 'AUDIT_LOG' && (
            <div className="ghost-glass-panel rounded-2xl overflow-hidden font-mono text-xs">
              <div className="p-4 border-b border-white/10 bg-white/[0.03] flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center space-x-2">
                  <span className="text-[10px] uppercase tracking-wider text-gray-400">Read-Only Immutable Audit Stream</span>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={auditEventFilter}
                    onChange={(e) => {
                      const next = e.target.value;
                      setAuditEventFilter(next);
                      fetchAuditLog(auditLimit, next);
                    }}
                    className="bg-black/60 border border-white/15 focus:border-cyan-400 text-cyan-200 text-xs py-1.5 px-2.5 rounded-lg outline-none"
                    aria-label="Filter audit events by type"
                  >
                    <option value="ALL">ALL EVENTS (15)</option>
                    {CANONICAL_AUDIT_EVENTS.map((ev) => (
                      <option key={ev} value={ev}>{ev}</option>
                    ))}
                  </select>

                  <select
                    value={auditLimit}
                    onChange={(e) => {
                      const next = Number(e.target.value);
                      setAuditLimit(next);
                      fetchAuditLog(next, auditEventFilter);
                    }}
                    className="bg-black/60 border border-white/15 focus:border-cyan-400 text-cyan-200 text-xs py-1.5 px-2.5 rounded-lg outline-none"
                    aria-label="Audit log limit"
                  >
                    {AUDIT_LIMIT_OPTIONS.map((lim) => (
                      <option key={lim} value={lim}>Last {lim}</option>
                    ))}
                  </select>
                </div>
              </div>

              {auditError && (
                <div className="p-4 bg-rose-950/50 border-b border-rose-500/30 text-rose-200 flex items-center justify-between">
                  <span>Error loading audit log: {auditError}</span>
                  <button
                    onClick={() => fetchAuditLog()}
                    className="px-3 py-1 bg-rose-900/50 hover:bg-rose-800/60 border border-rose-500/40 rounded-lg text-[10px] cursor-pointer"
                  >
                    Retry
                  </button>
                </div>
              )}

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-white/10 bg-white/5 text-[10px] text-gray-400 uppercase tracking-wider">
                      <th className="p-3.5">Timestamp</th>
                      <th className="p-3.5">Event</th>
                      <th className="p-3.5">Actor</th>
                      <th className="p-3.5">Target Member</th>
                      <th className="p-3.5">Target License</th>
                      <th className="p-3.5">Reason</th>
                      <th className="p-3.5">Safe Metadata</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5">
                    {isLoadingAudit ? (
                      <tr>
                        <td colSpan={7} className="p-8 text-center text-gray-500">
                          Loading immutable audit log...
                        </td>
                      </tr>
                    ) : auditEntries.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="p-8 text-center text-gray-500">
                          No audit events match the selected filter.
                        </td>
                      </tr>
                    ) : (
                      auditEntries.map((entry) => (
                        <tr key={entry.id} className="hover:bg-white/[0.02] transition-colors">
                          <td className="p-3.5 text-gray-300 text-[11px] whitespace-nowrap">
                            {new Date(entry.createdAt).toLocaleString('en-US', { dateStyle: 'short', timeStyle: 'medium' })}
                          </td>
                          <td className="p-3.5 whitespace-nowrap">
                            <span className={`px-2 py-0.5 rounded text-[9.5px] font-bold ${auditEventBadgeClass(entry.eventType)}`}>
                              {entry.eventType}
                            </span>
                          </td>
                          <td className="p-3.5 text-[11px] whitespace-nowrap">
                            <div className="text-white">{entry.actorType}</div>
                            {entry.actorMemberId && (
                              <div className="text-[10px] text-gray-500">{truncateId(entry.actorMemberId)}</div>
                            )}
                          </td>
                          <td className="p-3.5 text-gray-400 text-[11px] whitespace-nowrap">
                            {truncateId(entry.targetMemberId)}
                          </td>
                          <td className="p-3.5 text-gray-400 text-[11px] whitespace-nowrap">
                            {truncateId(entry.targetLicenseId)}
                          </td>
                          <td className="p-3.5 text-gray-300 text-[11px]">
                            {entry.reason || '-'}
                          </td>
                          <td className="p-3.5 text-gray-400 text-[10px] max-w-[300px] truncate" title={formatSafeMetadata(entry.metadata)}>
                            {formatSafeMetadata(entry.metadata)}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* ========================================== */}
          {/* MODAL: CREATE NEW MEMBER                   */}
          {/* ========================================== */}
          {isCreateMemberOpen && (
            <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4">
              <div className="bg-[#080E1A] border border-cyan-500/40 rounded-2xl max-w-lg w-full p-6 shadow-[0_0_50px_rgba(6,182,212,0.25)] font-mono space-y-4">
                <div className="flex items-center justify-between border-b border-white/10 pb-3">
                  <h3 className="text-sm font-bold text-white uppercase tracking-wider font-sans">
                    PROVISION NEW MEMBER ACCOUNT
                  </h3>
                  <button
                    onClick={() => setIsCreateMemberOpen(false)}
                    className="text-gray-400 hover:text-white cursor-pointer"
                  >
                    ✕
                  </button>
                </div>

                {!createdCredentials ? (
                  <form onSubmit={handleCreateMember} className="space-y-4">
                    {errorMsg && (
                      <div className="p-2.5 rounded-xl bg-rose-950/70 border border-rose-500/50 text-rose-200 text-[11px] font-mono">
                        ⚠️ {errorMsg}
                      </div>
                    )}
                    <div className="space-y-1">
                      <label className="text-[10px] text-gray-400 uppercase">Member Full Name:</label>
                      <input
                        type="text"
                        value={createName}
                        onChange={(e) => setCreateName(e.target.value)}
                        placeholder="e.g. John Doe"
                        required
                        disabled={isSubmittingMember}
                        className="w-full bg-black/60 border border-white/15 focus:border-cyan-400 text-cyan-200 text-xs py-2 px-3 rounded-xl outline-none"
                      />
                    </div>

                    <div className="space-y-1">
                      <label className="text-[10px] text-gray-400 uppercase">Email Address:</label>
                      <input
                        type="email"
                        value={createEmail}
                        onChange={(e) => setCreateEmail(e.target.value)}
                        placeholder="john.doe@example.com"
                        required
                        disabled={isSubmittingMember}
                        className="w-full bg-black/60 border border-white/15 focus:border-cyan-400 text-cyan-200 text-xs py-2 px-3 rounded-xl outline-none"
                      />
                    </div>

                    <div className="space-y-1">
                      <label className="text-[10px] text-gray-400 uppercase">Account Role:</label>
                      <select
                        value={createRole}
                        onChange={(e) => setCreateRole(e.target.value as 'MEMBER' | 'MASTER')}
                        className="w-full bg-black/60 border border-white/15 focus:border-cyan-400 text-cyan-200 text-xs py-2 px-3 rounded-xl outline-none"
                      >
                        <option value="MEMBER">MEMBER (Community — Single-Device License Required)</option>
                        <option value="MASTER">MASTER (Platform Owner — Unrestricted Access)</option>
                      </select>
                    </div>

                    {createRole === 'MEMBER' && (
                      <div className="space-y-3 pt-1">
                        <label className="flex items-center space-x-2 text-xs text-gray-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={autoCreateLicense}
                            onChange={(e) => setAutoCreateLicense(e.target.checked)}
                            className="rounded border-gray-600 text-cyan-500 focus:ring-cyan-500"
                          />
                          <span>Automatically generate and assign a new 1-device license key</span>
                        </label>

                        {autoCreateLicense && (
                          <div className="space-y-1">
                            <label className="text-[10px] text-gray-400 uppercase">
                              Expiry (days, blank = lifetime, max {MAX_EXPIRY_DAYS}):
                            </label>
                            <input
                              type="number"
                              min={1}
                              max={MAX_EXPIRY_DAYS}
                              step={1}
                              value={createMemberExpiryDays}
                              onChange={(e) => setCreateMemberExpiryDays(e.target.value)}
                              placeholder="Leave blank for lifetime"
                              disabled={isSubmittingMember}
                              className="w-full bg-black/60 border border-white/15 focus:border-cyan-400 text-cyan-200 text-xs py-2 px-3 rounded-xl outline-none"
                            />
                          </div>
                        )}
                      </div>
                    )}

                    <div className="p-3 rounded-xl bg-cyan-950/30 border border-cyan-500/20 text-[10.5px] text-cyan-300 font-sans leading-relaxed">
                      A cryptographically secure temporary password will be created automatically. The member will be required to choose their own personal password upon initial sign-in.
                    </div>

                    <div className="flex items-center justify-end space-x-2 pt-2 border-t border-white/10">
                      <button
                        type="button"
                        onClick={() => setIsCreateMemberOpen(false)}
                        className="px-4 py-2 bg-white/5 hover:bg-white/10 text-gray-400 text-xs rounded-xl cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={isSubmittingMember}
                        className="px-5 py-2 bg-cyan-500 hover:bg-cyan-400 text-black text-xs font-bold rounded-xl cursor-pointer"
                      >
                        {isSubmittingMember ? 'Provisioning...' : 'Provision Member'}
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="space-y-4">
                    <div className="p-3.5 rounded-xl bg-emerald-950/60 border border-emerald-500/40 text-emerald-200 text-xs space-y-2">
                      <div className="font-bold flex items-center space-x-1.5 text-sm">
                        <span>✓</span>
                        <span>Member Account Provisioned Successfully!</span>
                      </div>
                      <p className="text-[11px] text-gray-300 font-sans">
                        Provide these credentials to the member. The temporary password is shown <strong>ONLY ONCE</strong> and is securely hashed in the registry.
                      </p>
                    </div>

                    <div className="bg-black/60 p-3 rounded-xl border border-white/15 space-y-1.5 text-xs font-mono">
                      <div><span className="text-gray-500">Name:</span> <span className="text-white font-bold">{createdCredentials.name}</span></div>
                      <div><span className="text-gray-500">Email:</span> <span className="text-cyan-300">{createdCredentials.email}</span></div>
                      <div><span className="text-gray-500">Temp Password:</span> <span className="text-amber-300 font-bold bg-amber-950/40 px-2 py-0.5 rounded">{createdCredentials.tempPassword}</span></div>
                      {createdCredentials.licenseKey && (
                        <div><span className="text-gray-500">License Key:</span> <span className="text-emerald-300 font-bold">{createdCredentials.licenseKey}</span></div>
                      )}
                    </div>

                    <div className="flex flex-col sm:flex-row gap-2 pt-2 border-t border-white/10">
                      <button
                        onClick={() => copyLoginDetails(createdCredentials)}
                        className="flex-1 py-2.5 bg-cyan-500 hover:bg-cyan-400 text-black text-xs font-bold rounded-xl flex items-center justify-center space-x-1.5 shadow-lg cursor-pointer"
                      >
                        <span>📋</span>
                        <span>COPY LOGIN DETAILS</span>
                      </button>
                      <button
                        onClick={() => {
                          setIsCreateMemberOpen(false);
                          setCreatedCredentials(null);
                        }}
                        className="px-4 py-2.5 bg-white/10 hover:bg-white/15 text-white text-xs font-bold rounded-xl cursor-pointer"
                      >
                        Done
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ========================================== */}
          {/* MODAL: CREATE STANDALONE LICENSE           */}
          {/* ========================================== */}
          {isCreateLicenseOpen && (
            <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4">
              <div className="bg-[#080E1A] border border-cyan-500/40 rounded-2xl max-w-lg w-full p-6 shadow-[0_0_50px_rgba(6,182,212,0.25)] font-mono space-y-4">
                <div className="flex items-center justify-between border-b border-white/10 pb-3">
                  <h3 className="text-sm font-bold text-white uppercase tracking-wider font-sans">
                    CREATE STANDALONE LICENSE
                  </h3>
                  <button
                    onClick={() => setIsCreateLicenseOpen(false)}
                    className="text-gray-400 hover:text-white cursor-pointer"
                  >
                    ✕
                  </button>
                </div>

                {!createdLicense ? (
                  <form onSubmit={handleCreateLicense} className="space-y-4">
                    {errorMsg && (
                      <div className="p-2.5 rounded-xl bg-rose-950/70 border border-rose-500/50 text-rose-200 text-[11px] font-mono">
                        ⚠️ {errorMsg}
                      </div>
                    )}
                    <div className="space-y-1">
                      <label className="text-[10px] text-gray-400 uppercase">Customer Name (Optional):</label>
                      <input
                        type="text"
                        value={licCustomerName}
                        onChange={(e) => setLicCustomerName(e.target.value)}
                        placeholder="e.g. Jane Trader"
                        disabled={isSubmittingLicense}
                        className="w-full bg-black/60 border border-white/15 focus:border-cyan-400 text-cyan-200 text-xs py-2 px-3 rounded-xl outline-none"
                      />
                    </div>

                    <div className="space-y-1">
                      <label className="text-[10px] text-gray-400 uppercase">Customer Email (Optional):</label>
                      <input
                        type="email"
                        value={licCustomerEmail}
                        onChange={(e) => setLicCustomerEmail(e.target.value)}
                        placeholder="jane@example.com"
                        disabled={isSubmittingLicense}
                        className="w-full bg-black/60 border border-white/15 focus:border-cyan-400 text-cyan-200 text-xs py-2 px-3 rounded-xl outline-none"
                      />
                    </div>

                    <div className="space-y-1">
                      <label className="text-[10px] text-gray-400 uppercase">
                        Expiry (days, blank = lifetime, max {MAX_EXPIRY_DAYS}):
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={MAX_EXPIRY_DAYS}
                        step={1}
                        value={licExpiryDays}
                        onChange={(e) => setLicExpiryDays(e.target.value)}
                        placeholder="Leave blank for lifetime"
                        disabled={isSubmittingLicense}
                        className="w-full bg-black/60 border border-white/15 focus:border-cyan-400 text-cyan-200 text-xs py-2 px-3 rounded-xl outline-none"
                      />
                    </div>

                    <div className="space-y-1">
                      <label className="text-[10px] text-gray-400 uppercase">Notes (Optional):</label>
                      <textarea
                        rows={2}
                        value={licNotes}
                        onChange={(e) => setLicNotes(e.target.value)}
                        placeholder="Order / cohort reference"
                        disabled={isSubmittingLicense}
                        className="w-full bg-black/60 border border-white/15 focus:border-cyan-400 text-cyan-200 text-xs py-2 px-3 rounded-xl outline-none resize-none"
                      />
                    </div>

                    <div className="flex items-center justify-end space-x-2 pt-2 border-t border-white/10">
                      <button
                        type="button"
                        onClick={() => setIsCreateLicenseOpen(false)}
                        className="px-4 py-2 bg-white/5 hover:bg-white/10 text-gray-400 text-xs rounded-xl cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={isSubmittingLicense}
                        className="px-5 py-2 bg-cyan-500 hover:bg-cyan-400 text-black text-xs font-bold rounded-xl cursor-pointer"
                      >
                        {isSubmittingLicense ? 'Generating...' : 'Generate License'}
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="space-y-4">
                    <div className="p-3.5 rounded-xl bg-emerald-950/60 border border-emerald-500/40 text-emerald-200 text-xs space-y-2">
                      <div className="font-bold text-sm">✓ Standalone License Created</div>
                      <p className="text-[11px] text-gray-300 font-sans">
                        Copy this license key now. It is shown <strong>ONLY ONCE</strong> and only its cryptographic hash is stored.
                      </p>
                    </div>

                    <div className="bg-black/60 p-3 rounded-xl border border-white/15 space-y-1.5 text-xs font-mono">
                      <div><span className="text-gray-500">Prefix:</span> <span className="text-white">{createdLicense.prefix}-••••</span></div>
                      <div><span className="text-gray-500">License Key:</span> <span className="text-emerald-300 font-bold break-all">{createdLicense.licenseKey}</span></div>
                      <div>
                        <span className="text-gray-500">Expires:</span>{' '}
                        <span className="text-cyan-300">
                          {createdLicense.expiresAt ? new Date(createdLicense.expiresAt).toLocaleDateString() : 'Lifetime'}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-col sm:flex-row gap-2 pt-2 border-t border-white/10">
                      <button
                        onClick={() => copyText(createdLicense.licenseKey, 'License key')}
                        className="flex-1 py-2.5 bg-cyan-500 hover:bg-cyan-400 text-black text-xs font-bold rounded-xl cursor-pointer"
                      >
                        📋 COPY LICENSE KEY
                      </button>
                      <button
                        onClick={() => {
                          setIsCreateLicenseOpen(false);
                          setCreatedLicense(null);
                        }}
                        className="px-4 py-2.5 bg-white/10 hover:bg-white/15 text-white text-xs font-bold rounded-xl cursor-pointer"
                      >
                        Done
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ========================================== */}
          {/* MODAL: ASSIGN / UNASSIGN LICENSE           */}
          {/* ========================================== */}
          {assignTargetLicense && (
            <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4">
              <div className="bg-[#080E1A] border border-cyan-500/40 rounded-2xl max-w-md w-full p-6 shadow-[0_0_50px_rgba(6,182,212,0.25)] font-mono space-y-4">
                <div className="flex items-center justify-between border-b border-white/10 pb-3">
                  <h3 className="text-sm font-bold text-white uppercase tracking-wider font-sans">
                    ASSIGN LICENSE {assignTargetLicense.licenseKeyPrefix}-••••
                  </h3>
                  <button
                    onClick={() => setAssignTargetLicense(null)}
                    className="text-gray-400 hover:text-white cursor-pointer"
                  >
                    ✕
                  </button>
                </div>

                <form onSubmit={handleAssignLicenseSubmit} className="space-y-4">
                  {errorMsg && (
                    <div className="p-2.5 rounded-xl bg-rose-950/70 border border-rose-500/50 text-rose-200 text-[11px] font-mono">
                      ⚠️ {errorMsg}
                    </div>
                  )}
                  <div className="space-y-1">
                    <label className="text-[10px] text-gray-400 uppercase">Select Eligible Member (Non-MASTER):</label>
                    <select
                      value={selectedMemberIdForAssign}
                      onChange={(e) => setSelectedMemberIdForAssign(e.target.value)}
                      required
                      disabled={isAssigning}
                      className="w-full bg-black/60 border border-white/15 focus:border-cyan-400 text-cyan-200 text-xs py-2 px-3 rounded-xl outline-none"
                    >
                      <option value="">-- Choose a member --</option>
                      {eligibleMembersForAssign.map((m) => (
                        <option key={m.memberId} value={m.memberId}>
                          {m.email} ({m.status})
                        </option>
                      ))}
                    </select>
                  </div>

                  {eligibleMembersForAssign.length === 0 && (
                    <div className="text-[11px] text-amber-300 bg-amber-950/40 border border-amber-500/30 p-2.5 rounded-xl font-sans">
                      No non-MASTER members exist yet. Create a member in the Members tab first.
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2 pt-2 border-t border-white/10">
                    {assignTargetLicense.assignedMember ? (
                      <button
                        type="button"
                        onClick={() => handleUnassignLicense(assignTargetLicense)}
                        className="px-3 py-2 bg-rose-950/50 hover:bg-rose-900/60 border border-rose-500/40 text-rose-300 text-xs rounded-xl cursor-pointer"
                      >
                        Unassign Current
                      </button>
                    ) : (
                      <span />
                    )}

                    <div className="flex items-center space-x-2">
                      <button
                        type="button"
                        onClick={() => setAssignTargetLicense(null)}
                        className="px-4 py-2 bg-white/5 hover:bg-white/10 text-gray-400 text-xs rounded-xl cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={isAssigning || !selectedMemberIdForAssign}
                        className="px-4 py-2 bg-cyan-500 hover:bg-cyan-400 disabled:opacity-50 text-black text-xs font-bold rounded-xl cursor-pointer"
                      >
                        {isAssigning ? 'Assigning...' : 'Assign License'}
                      </button>
                    </div>
                  </div>
                </form>
              </div>
            </div>
          )}

          {/* ========================================== */}
          {/* MODAL: ENROLL TELEMETRY DEVICE             */}
          {/* ========================================== */}
          {isEnrollDeviceOpen && (
            <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4">
              <div className="bg-[#080E1A] border border-cyan-500/40 rounded-2xl max-w-md w-full p-6 shadow-[0_0_50px_rgba(6,182,212,0.25)] font-mono space-y-4">
                <div className="flex items-center justify-between border-b border-white/10 pb-3">
                  <h3 className="text-sm font-bold text-white uppercase tracking-wider font-sans">
                    ENROLL TELEMETRY DEVICE
                  </h3>
                  <button onClick={() => setIsEnrollDeviceOpen(false)} className="text-gray-400 hover:text-white cursor-pointer">✕</button>
                </div>
                <form onSubmit={handleEnrollDeviceSubmit} className="space-y-4">
                  {errorMsg && (
                    <div className="p-2.5 rounded-xl bg-rose-950/70 border border-rose-500/50 text-rose-200 text-[11px]">
                      ⚠️ {errorMsg}
                    </div>
                  )}
                  <div className="space-y-1">
                    <label className="text-[10px] text-gray-400 uppercase">Device ID (3-64 chars: a-z, 0-9, . _ : -):</label>
                    <input
                      type="text"
                      value={enrollDeviceId}
                      onChange={(e) => setEnrollDeviceId(e.target.value)}
                      placeholder="e.g. fef-win-primary-01"
                      required
                      disabled={isEnrollingDevice}
                      className="w-full bg-black/60 border border-white/15 focus:border-cyan-400 text-cyan-200 text-xs py-2 px-3 rounded-xl outline-none"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[10px] text-gray-400 uppercase">Device Display Name:</label>
                    <input
                      type="text"
                      value={enrollDeviceName}
                      onChange={(e) => setEnrollDeviceName(e.target.value)}
                      placeholder="e.g. Owner Windows MT5"
                      required
                      disabled={isEnrollingDevice}
                      className="w-full bg-black/60 border border-white/15 focus:border-cyan-400 text-cyan-200 text-xs py-2 px-3 rounded-xl outline-none"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[10px] text-gray-400 uppercase">Device Role:</label>
                    <select
                      value={enrollDeviceRole}
                      onChange={(e) => setEnrollDeviceRole(e.target.value as 'PRIMARY' | 'SECONDARY')}
                      className="w-full bg-black/60 border border-white/15 focus:border-cyan-400 text-cyan-200 text-xs py-2 px-3 rounded-xl outline-none"
                    >
                      <option value="SECONDARY">SECONDARY (Isolated Namespace Only)</option>
                      <option value="PRIMARY">PRIMARY (Publishes Public Cockpit Telemetry)</option>
                    </select>
                  </div>
                  <div className="flex items-center justify-end space-x-2 pt-2 border-t border-white/10">
                    <button type="button" onClick={() => setIsEnrollDeviceOpen(false)} className="px-4 py-2 bg-white/5 hover:bg-white/10 text-gray-400 text-xs rounded-xl cursor-pointer">
                      Cancel
                    </button>
                    <button type="submit" disabled={isEnrollingDevice} className="px-5 py-2 bg-cyan-500 hover:bg-cyan-400 text-black text-xs font-bold rounded-xl cursor-pointer">
                      {isEnrollingDevice ? 'Enrolling...' : 'Enroll Device'}
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}

          {/* ========================================== */}
          {/* MODAL: ONE-TIME TELEMETRY SIGNING SECRET   */}
          {/* ========================================== */}
          {oneTimeDeviceSecret && (
            <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4">
              <div className="bg-[#080E1A] border border-amber-500/40 rounded-2xl max-w-lg w-full p-6 shadow-[0_0_50px_rgba(245,158,11,0.2)] font-mono space-y-4">
                <div className="flex items-center justify-between border-b border-white/10 pb-3">
                  <h3 className="text-sm font-bold text-white uppercase tracking-wider font-sans">
                    {oneTimeDeviceSecret.title}
                  </h3>
                  <button onClick={() => setOneTimeDeviceSecret(null)} className="text-gray-400 hover:text-white cursor-pointer">✕</button>
                </div>
                <p className="text-[11px] text-amber-200 font-sans">
                  Device: <strong>{oneTimeDeviceSecret.deviceId}</strong> — This signing secret is shown <strong>ONLY ONCE</strong> and cannot be retrieved again. It is never stored in browser storage.
                </p>
                <div className="bg-black/60 p-3 rounded-xl border border-white/15 text-emerald-300 font-bold text-xs break-all select-all">
                  {oneTimeDeviceSecret.secret}
                </div>
                <div className="flex items-center justify-end space-x-2 pt-2 border-t border-white/10">
                  <button
                    onClick={() => copyText(oneTimeDeviceSecret.secret, 'Device signing secret')}
                    className="px-4 py-2 bg-cyan-500 hover:bg-cyan-400 text-black text-xs font-bold rounded-xl cursor-pointer"
                  >
                    Copy Secret
                  </button>
                  <button
                    onClick={() => setOneTimeDeviceSecret(null)}
                    className="px-4 py-2 bg-white/10 hover:bg-white/15 text-white text-xs font-bold rounded-xl cursor-pointer"
                  >
                    Done
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ========================================== */}
          {/* MODAL: ONE-TIME TEMPORARY PASSWORD RESET   */}
          {/* ========================================== */}
          {resetPasswordResult && (
            <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4">
              <div className="bg-[#080E1A] border border-amber-500/40 rounded-2xl max-w-md w-full p-6 shadow-[0_0_50px_rgba(245,158,11,0.2)] font-mono space-y-4">
                <div className="flex items-center justify-between border-b border-white/10 pb-3">
                  <h3 className="text-sm font-bold text-white uppercase tracking-wider font-sans">
                    NEW TEMPORARY PASSWORD
                  </h3>
                  <button
                    onClick={() => setResetPasswordResult(null)}
                    className="text-gray-400 hover:text-white cursor-pointer"
                  >
                    ✕
                  </button>
                </div>

                <p className="text-[11px] text-gray-300 font-sans">
                  Copy this temporary password for <strong>{resetPasswordResult.email}</strong>. It is shown <strong>ONLY ONCE</strong>.
                </p>

                <div className="bg-black/60 p-3 rounded-xl border border-white/15 text-amber-300 font-bold text-sm text-center select-all">
                  {resetPasswordResult.tempPassword}
                </div>

                <div className="flex items-center justify-end space-x-2 pt-2 border-t border-white/10">
                  <button
                    onClick={() => copyText(resetPasswordResult.tempPassword, 'Temporary password')}
                    className="px-4 py-2 bg-cyan-500 hover:bg-cyan-400 text-black text-xs font-bold rounded-xl cursor-pointer"
                  >
                    Copy Password
                  </button>
                  <button
                    onClick={() => setResetPasswordResult(null)}
                    className="px-4 py-2 bg-white/10 hover:bg-white/15 text-white text-xs font-bold rounded-xl cursor-pointer"
                  >
                    Done
                  </button>
                </div>
              </div>
            </div>
          )}
        </MemberAccessGuard>

        <MasterFooter />
      </div>
    </div>
  );
}
