/**
 * FEF CORTEX — PHASE 9A.14 TELEMETRY DEVICE ENROLLMENT & SECRET REGISTRY
 *
 * Server-side ONLY. Provides admin-controlled enrollment, per-device 256-bit
 * signing secret generation, AES-256-GCM encrypted-at-rest storage + SHA-256
 * verifier hashes, bounded-grace secret rotation, immediate revocation,
 * role enforcement (single active PRIMARY), and immutable append-only audit log.
 *
 * SECURITY INVARIANTS:
 * - Zero plaintext signing secrets persisted or logged.
 * - Raw secrets returned ONLY ONCE during enrollment / rotation.
 * - Secret hashes & ciphertexts NEVER returned by list/sanitize helpers.
 * - Fails closed in production/serverless when storage or master key is unconfigured.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { requireStrongSecret, resolveStrongSecret } from '../security/env-secrets';

export type TelemetryDeviceRole = 'PRIMARY' | 'SECONDARY';
export type TelemetryDeviceStatus = 'ACTIVE' | 'REVOKED';
export type TelemetryDeviceAuditEventType =
  | 'DEVICE_ENROLL'
  | 'DEVICE_SECRET_ROTATE'
  | 'DEVICE_REVOKE'
  | 'DEVICE_ROLE_CHANGE'
  | 'DEVICE_REENROLL';

export const CANONICAL_TELEMETRY_DEVICE_AUDIT_EVENTS: readonly TelemetryDeviceAuditEventType[] = [
  'DEVICE_ENROLL',
  'DEVICE_SECRET_ROTATE',
  'DEVICE_REVOKE',
  'DEVICE_ROLE_CHANGE',
  'DEVICE_REENROLL',
];

export const MAX_ROTATION_GRACE_MINUTES = 1440; // 24h hard cap
export const DEFAULT_ROTATION_GRACE_MINUTES = 15;
const DEVICE_ID_REGEX = /^[a-z0-9._:\-]{3,64}$/;

export interface TelemetryDeviceActor {
  actorMemberId?: string | null;
  actorType: 'MASTER' | 'ADMIN_API_KEY' | 'SYSTEM';
  reason?: string | null;
}

export interface StoredTelemetryDeviceRecord {
  id: string;
  deviceId: string;
  deviceName: string;
  deviceRole: TelemetryDeviceRole;
  status: TelemetryDeviceStatus;
  version: number;
  secretHash: string;
  secretCiphertext: string;
  previousSecretHash: string | null;
  previousSecretCiphertext: string | null;
  rotationGraceExpiresAt: number | null;
  createdByMemberId: string | null;
  revokedByMemberId: string | null;
  revokedAt: number | null;
  lastSeenAt: number | null;
  metadata: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface SanitizedTelemetryDevice {
  id: string;
  deviceId: string;
  deviceName: string;
  deviceRole: TelemetryDeviceRole;
  status: TelemetryDeviceStatus;
  version: number;
  rotationGraceActive: boolean;
  rotationGraceExpiresAt: number | null;
  createdByMemberId: string | null;
  revokedByMemberId: string | null;
  revokedAt: number | null;
  lastSeenAt: number | null;
  metadata: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface TelemetryDeviceAuditEntry {
  id: string;
  eventType: TelemetryDeviceAuditEventType;
  deviceId: string;
  actorMemberId: string | null;
  actorType: 'MASTER' | 'ADMIN_API_KEY' | 'SYSTEM';
  previousRole: string | null;
  newRole: string | null;
  outcome: 'SUCCESS' | 'DENIED';
  reason: string | null;
  metadata: Record<string, unknown>;
  createdAt: number;
}

export interface DeviceSecretResolution {
  status: 'ACTIVE' | 'REVOKED' | 'NOT_FOUND';
  deviceRole?: TelemetryDeviceRole;
  version?: number;
  secrets?: string[]; // [currentSecret, optionalPreviousSecretWithinGrace]
}

export interface AuthoritativeDeviceState {
  status: 'ACTIVE' | 'REVOKED' | 'NOT_FOUND';
  deviceRole?: TelemetryDeviceRole;
  version?: number;
}

export function normalizeRegistryDeviceId(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('INVALID_DEVICE_ID');
  const clean = raw.trim().toLowerCase();
  if (!DEVICE_ID_REGEX.test(clean)) {
    throw new Error('INVALID_DEVICE_ID');
  }
  return clean;
}

export function generateDeviceSigningSecret(): string {
  // 256 bits of CSPRNG entropy (64 lowercase hex chars)
  return crypto.randomBytes(32).toString('hex');
}

export function hashDeviceSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
}

function deriveMasterEncryptionKey(): Buffer {
  const masterSecret = requireStrongSecret('FEF_TELEMETRY_DEVICE_MASTER_KEY', { minLength: 32 });
  return crypto.createHash('sha256').update(masterSecret, 'utf8').digest();
}

export function encryptDeviceSecret(plaintextSecret: string): string {
  const key = deriveMasterEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintextSecret, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptDeviceSecret(envelope: string): string {
  if (typeof envelope !== 'string' || !envelope.startsWith('v1:')) {
    throw new Error('INVALID_SECRET_ENVELOPE');
  }
  const parts = envelope.split(':');
  if (parts.length !== 4) throw new Error('INVALID_SECRET_ENVELOPE');
  const key = deriveMasterEncryptionKey();
  const iv = Buffer.from(parts[1], 'hex');
  const authTag = Buffer.from(parts[2], 'hex');
  const ciphertext = Buffer.from(parts[3], 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function isRegistryMasterKeyConfigured(): boolean {
  return resolveStrongSecret('FEF_TELEMETRY_DEVICE_MASTER_KEY', { minLength: 32 }).ok;
}

export function sanitizeDeviceMetadata(meta: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!meta || typeof meta !== 'object') return {};
  const clean: Record<string, unknown> = {};
  for (const k of Object.keys(meta)) {
    if (/secret|hash|cipher|token|pass|signature|key|credential/i.test(k)) continue;
    const v = meta[k];
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null) {
      clean[k] = typeof v === 'string' ? v.slice(0, 128) : v;
    }
  }
  return clean;
}

export function sanitizeTelemetryDevice(record: StoredTelemetryDeviceRecord, nowMs: number = Date.now()): SanitizedTelemetryDevice {
  const graceActive = Boolean(
    record.status === 'ACTIVE' &&
    record.previousSecretCiphertext &&
    record.rotationGraceExpiresAt &&
    record.rotationGraceExpiresAt > nowMs
  );
  return {
    id: record.id,
    deviceId: record.deviceId,
    deviceName: record.deviceName,
    deviceRole: record.deviceRole,
    status: record.status,
    version: typeof record.version === 'number' && Number.isInteger(record.version) ? record.version : 1,
    rotationGraceActive: graceActive,
    rotationGraceExpiresAt: graceActive ? record.rotationGraceExpiresAt : null,
    createdByMemberId: record.createdByMemberId ?? null,
    revokedByMemberId: record.revokedByMemberId ?? null,
    revokedAt: record.revokedAt ?? null,
    lastSeenAt: record.lastSeenAt ?? null,
    metadata: sanitizeDeviceMetadata(record.metadata),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function sanitizeTelemetryDeviceAuditEntry(entry: TelemetryDeviceAuditEntry): TelemetryDeviceAuditEntry {
  return {
    id: entry.id,
    eventType: entry.eventType,
    deviceId: entry.deviceId,
    actorMemberId: entry.actorMemberId ?? null,
    actorType: entry.actorType,
    previousRole: entry.previousRole ?? null,
    newRole: entry.newRole ?? null,
    outcome: entry.outcome,
    reason: entry.reason ? String(entry.reason).slice(0, 160) : null,
    metadata: sanitizeDeviceMetadata(entry.metadata),
    createdAt: entry.createdAt,
  };
}

function resolveStoragePaths() {
  const devicesFile = process.env.FEF_TELEMETRY_DEVICES_STORE_FILE
    ? path.resolve(process.env.FEF_TELEMETRY_DEVICES_STORE_FILE)
    : path.resolve(process.cwd(), 'data/fef-telemetry-devices.json');
  const auditFile = process.env.FEF_TELEMETRY_DEVICE_AUDIT_FILE
    ? path.resolve(process.env.FEF_TELEMETRY_DEVICE_AUDIT_FILE)
    : path.resolve(path.dirname(devicesFile), 'fef-telemetry-device-audit.json');
  const lockFile = `${devicesFile}.lock`;
  return { devicesFile, auditFile, lockFile };
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpFile, filePath);
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveMode(): 'supabase' | 'json' {
  const explicit = (process.env.FEF_LICENSE_STORAGE_MODE || '').trim().toLowerCase();
  const isProdOrServerless = process.env.VERCEL === '1' || process.env.NODE_ENV === 'production';
  if (explicit === 'supabase') return 'supabase';
  if (explicit === 'json') {
    if (process.env.VERCEL === '1' && process.env.FEF_ALLOW_LOCAL_JSON_STORE_FOR_TEST !== 'true') {
      throw new Error('STORAGE_CONFIG_INVALID: Local JSON telemetry device registry prohibited on Vercel.');
    }
    return 'json';
  }
  return isProdOrServerless ? 'supabase' : 'json';
}

function mapSupabaseDevice(row: any): StoredTelemetryDeviceRecord {
  return {
    id: row.id,
    deviceId: row.device_id,
    deviceName: row.device_name,
    deviceRole: row.device_role,
    status: row.status,
    version: typeof row.version === 'number' && Number.isInteger(row.version) ? row.version : 1,
    secretHash: row.secret_hash,
    secretCiphertext: row.secret_ciphertext,
    previousSecretHash: row.previous_secret_hash ?? null,
    previousSecretCiphertext: row.previous_secret_ciphertext ?? null,
    rotationGraceExpiresAt: row.rotation_grace_expires_at ? Date.parse(row.rotation_grace_expires_at) : null,
    createdByMemberId: row.created_by_member_id ?? null,
    revokedByMemberId: row.revoked_by_member_id ?? null,
    revokedAt: row.revoked_at ? Date.parse(row.revoked_at) : null,
    lastSeenAt: row.last_seen_at ? Date.parse(row.last_seen_at) : null,
    metadata: row.metadata || {},
    createdAt: Date.parse(row.created_at),
    updatedAt: Date.parse(row.updated_at),
  };
}

function mapSupabaseAudit(row: any): TelemetryDeviceAuditEntry {
  return {
    id: row.id,
    eventType: row.event_type,
    deviceId: row.device_id,
    actorMemberId: row.actor_member_id ?? null,
    actorType: row.actor_type,
    previousRole: row.previous_role ?? null,
    newRole: row.new_role ?? null,
    outcome: row.outcome,
    reason: row.reason ?? null,
    metadata: row.metadata || {},
    createdAt: Date.parse(row.created_at),
  };
}

const KNOWN_RPC_ERROR_CODES = [
  'INVALID_DEVICE_ID',
  'INVALID_DEVICE_NAME',
  'INVALID_DEVICE_ROLE',
  'DEVICE_ALREADY_EXISTS',
  'DEVICE_NOT_FOUND',
  'DEVICE_REVOKED',
  'DEVICE_ALREADY_REVOKED',
  'PRIMARY_DEVICE_ALREADY_EXISTS',
  'VERSION_CONFLICT',
];

function mapRpcError(error: any): Error {
  const msg = String(error?.message || '').trim();
  for (let i = 0; i < KNOWN_RPC_ERROR_CODES.length; i++) {
    const code = KNOWN_RPC_ERROR_CODES[i];
    if (msg === code || msg.includes(code)) {
      return new Error(code);
    }
  }
  if (error?.code === '23505') {
    const details = `${error?.details || ''} ${msg}`;
    if (details.includes('uq_fef_tel_single_active_primary')) {
      return new Error('PRIMARY_DEVICE_ALREADY_EXISTS');
    }
    return new Error('DEVICE_ALREADY_EXISTS');
  }
  return new Error('DB_WRITE_ERROR');
}

function getRegistryTimeoutMs(): number {
  const raw = Number(process.env.FEF_TELEMETRY_REGISTRY_TIMEOUT_MS || 3000);
  return Number.isFinite(raw) && raw >= 250 && raw <= 15000 ? Math.floor(raw) : 3000;
}

export class TelemetryDeviceRegistry {
  private getSupabaseClient(): SupabaseClient {
    if (typeof window !== 'undefined') {
      throw new Error('SECURITY_VIOLATION: TelemetryDeviceRegistry cannot run in browser context.');
    }
    const url = (process.env.SUPABASE_URL || '').trim();
    const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    if (!url || !key) {
      throw new Error('DB_NOT_CONFIGURED: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for telemetry device registry.');
    }
    const timeoutMs = getRegistryTimeoutMs();
    const boundedFetch: typeof fetch = (input, init) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const upstream = init?.signal;
      if (upstream) {
        if (upstream.aborted) controller.abort();
        else upstream.addEventListener('abort', () => controller.abort(), { once: true });
      }
      return fetch(input, { ...init, signal: controller.signal }).finally(() => clearTimeout(timer));
    };
    return createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: boundedFetch },
    });
  }

  private async withJsonLock<T>(
    fn: (snap: { devices: StoredTelemetryDeviceRecord[]; audit: TelemetryDeviceAuditEntry[] }) => T | Promise<T>
  ): Promise<T> {
    const { devicesFile, auditFile, lockFile } = resolveStoragePaths();
    const dir = path.dirname(lockFile);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    let acquired = false;
    for (let i = 0; i < 120; i++) {
      try {
        fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx', mode: 0o600 });
        acquired = true;
        break;
      } catch (err: any) {
        if (err.code !== 'EEXIST') throw new Error('STORAGE_LOCK_FAILED');
        await sleepMs(10 + Math.floor(Math.random() * 10));
      }
    }
    if (!acquired) throw new Error('STORAGE_LOCK_TIMEOUT');

    try {
      const devicesExisted = fs.existsSync(devicesFile);
      const prevDevicesRaw = devicesExisted ? fs.readFileSync(devicesFile, 'utf8') : null;
      const devices: StoredTelemetryDeviceRecord[] = prevDevicesRaw ? JSON.parse(prevDevicesRaw) : [];
      const audit: TelemetryDeviceAuditEntry[] = fs.existsSync(auditFile)
        ? JSON.parse(fs.readFileSync(auditFile, 'utf8'))
        : [];
      const snap = { devices, audit };
      const res = await fn(snap);
      atomicWriteJson(devicesFile, snap.devices);
      try {
        atomicWriteJson(auditFile, snap.audit);
      } catch {
        // Roll back devicesFile to avoid partial state without matching audit entry
        try {
          if (devicesExisted && prevDevicesRaw !== null) {
            const rbTmp = `${devicesFile}.rb.${process.pid}.${Date.now()}`;
            fs.writeFileSync(rbTmp, prevDevicesRaw, { encoding: 'utf8', mode: 0o600 });
            fs.renameSync(rbTmp, devicesFile);
          } else if (fs.existsSync(devicesFile)) {
            fs.unlinkSync(devicesFile);
          }
        } catch {}
        throw new Error('STORAGE_WRITE_FAILED');
      }
      return res;
    } finally {
      try {
        if (fs.existsSync(lockFile)) fs.unlinkSync(lockFile);
      } catch {}
    }
  }

  private appendJsonAudit(
    snap: { audit: TelemetryDeviceAuditEntry[] },
    entry: Omit<TelemetryDeviceAuditEntry, 'id' | 'createdAt'>
  ) {
    snap.audit.push({
      id: crypto.randomUUID(),
      ...entry,
      metadata: sanitizeDeviceMetadata(entry.metadata),
      createdAt: Date.now(),
    });
  }

  public async listDevices(): Promise<SanitizedTelemetryDevice[]> {
    const mode = resolveMode();
    const now = Date.now();
    if (mode === 'supabase') {
      const client = this.getSupabaseClient();
      const { data, error } = await client
        .from('fef_telemetry_devices')
        .select('*')
        .order('created_at', { ascending: false });
      if (error) throw new Error('DB_READ_ERROR');
      return (data || []).map((r) => sanitizeTelemetryDevice(mapSupabaseDevice(r), now));
    }
    const { devicesFile } = resolveStoragePaths();
    const devices: StoredTelemetryDeviceRecord[] = fs.existsSync(devicesFile)
      ? JSON.parse(fs.readFileSync(devicesFile, 'utf8'))
      : [];
    return devices
      .slice()
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((r) => sanitizeTelemetryDevice(r, now));
  }

  public async enrollDevice(input: {
    deviceId: string;
    deviceName: string;
    deviceRole?: TelemetryDeviceRole;
    actor: TelemetryDeviceActor;
    metadata?: Record<string, unknown>;
  }): Promise<{ device: SanitizedTelemetryDevice; secret: string }> {
    const deviceId = normalizeRegistryDeviceId(input.deviceId);
    const deviceName = String(input.deviceName || '').trim().slice(0, 120);
    if (deviceName.length < 2) throw new Error('INVALID_DEVICE_NAME');
    const role: TelemetryDeviceRole = input.deviceRole === 'PRIMARY' ? 'PRIMARY' : 'SECONDARY';
    const rawSecret = generateDeviceSigningSecret();
    const secretHash = hashDeviceSecret(rawSecret);
    const secretCiphertext = encryptDeviceSecret(rawSecret);
    const now = Date.now();
    const meta = sanitizeDeviceMetadata(input.metadata);
    const mode = resolveMode();

    if (mode === 'supabase') {
      const client = this.getSupabaseClient();
      const { data, error } = await client.rpc('fef_enroll_telemetry_device', {
        p_device_id: deviceId,
        p_device_name: deviceName,
        p_device_role: role,
        p_secret_hash: secretHash,
        p_secret_ciphertext: secretCiphertext,
        p_actor_member_id: input.actor.actorMemberId ?? null,
        p_actor_type: input.actor.actorType,
        p_reason: input.actor.reason ?? null,
        p_metadata: meta,
      });
      if (error || !data) throw mapRpcError(error);
      const row = Array.isArray(data) ? data[0] : data;
      if (!row) throw new Error('DB_WRITE_ERROR');
      return { device: sanitizeTelemetryDevice(mapSupabaseDevice(row), now), secret: rawSecret };
    }

    return this.withJsonLock((snap) => {
      const existing = snap.devices.find((d) => d.deviceId === deviceId);
      if (existing) {
        throw new Error(existing.status === 'REVOKED' ? 'DEVICE_REVOKED' : 'DEVICE_ALREADY_EXISTS');
      }
      if (role === 'PRIMARY' && snap.devices.some((d) => d.deviceRole === 'PRIMARY' && d.status === 'ACTIVE')) {
        throw new Error('PRIMARY_DEVICE_ALREADY_EXISTS');
      }
      const record: StoredTelemetryDeviceRecord = {
        id: crypto.randomUUID(),
        deviceId,
        deviceName,
        deviceRole: role,
        status: 'ACTIVE',
        version: 1,
        secretHash,
        secretCiphertext,
        previousSecretHash: null,
        previousSecretCiphertext: null,
        rotationGraceExpiresAt: null,
        createdByMemberId: input.actor.actorMemberId ?? null,
        revokedByMemberId: null,
        revokedAt: null,
        lastSeenAt: null,
        metadata: meta,
        createdAt: now,
        updatedAt: now,
      };
      snap.devices.push(record);
      this.appendJsonAudit(snap, {
        eventType: 'DEVICE_ENROLL',
        deviceId,
        actorMemberId: input.actor.actorMemberId ?? null,
        actorType: input.actor.actorType,
        previousRole: null,
        newRole: role,
        outcome: 'SUCCESS',
        reason: input.actor.reason ?? null,
        metadata: { deviceRole: role, version: 1 },
      });
      return { device: sanitizeTelemetryDevice(record, now), secret: rawSecret };
    });
  }

  public async rotateDeviceSecret(input: {
    deviceId: string;
    graceMinutes?: number;
    expectedVersion?: number;
    actor: TelemetryDeviceActor;
  }): Promise<{ device: SanitizedTelemetryDevice; secret: string }> {
    const deviceId = normalizeRegistryDeviceId(input.deviceId);
    const graceMin =
      typeof input.graceMinutes === 'number' && Number.isFinite(input.graceMinutes)
        ? Math.min(Math.max(0, Math.floor(input.graceMinutes)), MAX_ROTATION_GRACE_MINUTES)
        : DEFAULT_ROTATION_GRACE_MINUTES;
    const rawSecret = generateDeviceSigningSecret();
    const secretHash = hashDeviceSecret(rawSecret);
    const secretCiphertext = encryptDeviceSecret(rawSecret);
    const now = Date.now();
    const graceExpiresAt = graceMin > 0 ? now + graceMin * 60_000 : null;
    const mode = resolveMode();

    if (mode === 'supabase') {
      const client = this.getSupabaseClient();
      const { data, error } = await client.rpc('fef_rotate_telemetry_device_secret', {
        p_device_id: deviceId,
        p_new_secret_hash: secretHash,
        p_new_ciphertext: secretCiphertext,
        p_grace_minutes: graceMin,
        p_expected_version: typeof input.expectedVersion === 'number' ? input.expectedVersion : null,
        p_actor_member_id: input.actor.actorMemberId ?? null,
        p_actor_type: input.actor.actorType,
        p_reason: input.actor.reason ?? null,
      });
      if (error || !data) throw mapRpcError(error);
      const row = Array.isArray(data) ? data[0] : data;
      if (!row) throw new Error('DB_WRITE_ERROR');
      return { device: sanitizeTelemetryDevice(mapSupabaseDevice(row), now), secret: rawSecret };
    }

    return this.withJsonLock((snap) => {
      const rec = snap.devices.find((d) => d.deviceId === deviceId);
      if (!rec) throw new Error('DEVICE_NOT_FOUND');
      if (rec.status === 'REVOKED') throw new Error('DEVICE_REVOKED');
      const curVer = typeof rec.version === 'number' && Number.isInteger(rec.version) ? rec.version : 1;
      if (typeof input.expectedVersion === 'number' && curVer !== input.expectedVersion) {
        throw new Error('VERSION_CONFLICT');
      }

      rec.previousSecretHash = graceExpiresAt ? rec.secretHash : null;
      rec.previousSecretCiphertext = graceExpiresAt ? rec.secretCiphertext : null;
      rec.rotationGraceExpiresAt = graceExpiresAt;
      rec.secretHash = secretHash;
      rec.secretCiphertext = secretCiphertext;
      rec.version = curVer + 1;
      rec.updatedAt = now;

      this.appendJsonAudit(snap, {
        eventType: 'DEVICE_SECRET_ROTATE',
        deviceId,
        actorMemberId: input.actor.actorMemberId ?? null,
        actorType: input.actor.actorType,
        previousRole: rec.deviceRole,
        newRole: rec.deviceRole,
        outcome: 'SUCCESS',
        reason: input.actor.reason ?? null,
        metadata: { graceMinutes: graceMin, version: rec.version },
      });
      return { device: sanitizeTelemetryDevice(rec, now), secret: rawSecret };
    });
  }

  public async revokeDevice(input: {
    deviceId: string;
    actor: TelemetryDeviceActor;
  }): Promise<SanitizedTelemetryDevice> {
    const deviceId = normalizeRegistryDeviceId(input.deviceId);
    const now = Date.now();
    const mode = resolveMode();

    if (mode === 'supabase') {
      const client = this.getSupabaseClient();
      const { data, error } = await client.rpc('fef_revoke_telemetry_device', {
        p_device_id: deviceId,
        p_actor_member_id: input.actor.actorMemberId ?? null,
        p_actor_type: input.actor.actorType,
        p_reason: input.actor.reason ?? null,
      });
      if (error || !data) throw mapRpcError(error);
      const row = Array.isArray(data) ? data[0] : data;
      if (!row) throw new Error('DB_WRITE_ERROR');
      return sanitizeTelemetryDevice(mapSupabaseDevice(row), now);
    }

    return this.withJsonLock((snap) => {
      const rec = snap.devices.find((d) => d.deviceId === deviceId);
      if (!rec) throw new Error('DEVICE_NOT_FOUND');
      if (rec.status === 'REVOKED') throw new Error('DEVICE_ALREADY_REVOKED');
      const curVer = typeof rec.version === 'number' && Number.isInteger(rec.version) ? rec.version : 1;

      rec.status = 'REVOKED';
      rec.previousSecretHash = null;
      rec.previousSecretCiphertext = null;
      rec.rotationGraceExpiresAt = null;
      rec.revokedByMemberId = input.actor.actorMemberId ?? null;
      rec.revokedAt = now;
      rec.version = curVer + 1;
      rec.updatedAt = now;

      this.appendJsonAudit(snap, {
        eventType: 'DEVICE_REVOKE',
        deviceId,
        actorMemberId: input.actor.actorMemberId ?? null,
        actorType: input.actor.actorType,
        previousRole: rec.deviceRole,
        newRole: null,
        outcome: 'SUCCESS',
        reason: input.actor.reason ?? null,
        metadata: { version: rec.version },
      });
      return sanitizeTelemetryDevice(rec, now);
    });
  }

  public async updateDeviceRole(input: {
    deviceId: string;
    deviceRole: TelemetryDeviceRole;
    expectedVersion?: number;
    actor: TelemetryDeviceActor;
  }): Promise<SanitizedTelemetryDevice> {
    const deviceId = normalizeRegistryDeviceId(input.deviceId);
    if (input.deviceRole !== 'PRIMARY' && input.deviceRole !== 'SECONDARY') {
      throw new Error('INVALID_DEVICE_ROLE');
    }
    const now = Date.now();
    const mode = resolveMode();

    if (mode === 'supabase') {
      const client = this.getSupabaseClient();
      const { data, error } = await client.rpc('fef_update_telemetry_device_role', {
        p_device_id: deviceId,
        p_new_role: input.deviceRole,
        p_expected_version: typeof input.expectedVersion === 'number' ? input.expectedVersion : null,
        p_actor_member_id: input.actor.actorMemberId ?? null,
        p_actor_type: input.actor.actorType,
        p_reason: input.actor.reason ?? null,
      });
      if (error || !data) throw mapRpcError(error);
      const row = Array.isArray(data) ? data[0] : data;
      if (!row) throw new Error('DB_WRITE_ERROR');
      return sanitizeTelemetryDevice(mapSupabaseDevice(row), now);
    }

    return this.withJsonLock((snap) => {
      const rec = snap.devices.find((d) => d.deviceId === deviceId);
      if (!rec) throw new Error('DEVICE_NOT_FOUND');
      if (rec.status === 'REVOKED') throw new Error('DEVICE_REVOKED');
      const curVer = typeof rec.version === 'number' && Number.isInteger(rec.version) ? rec.version : 1;
      if (typeof input.expectedVersion === 'number' && curVer !== input.expectedVersion) {
        throw new Error('VERSION_CONFLICT');
      }
      const prevRole = rec.deviceRole;
      if (prevRole === input.deviceRole) {
        return sanitizeTelemetryDevice(rec, now);
      }
      if (
        input.deviceRole === 'PRIMARY' &&
        snap.devices.some((d) => d.deviceRole === 'PRIMARY' && d.status === 'ACTIVE' && d.deviceId !== deviceId)
      ) {
        throw new Error('PRIMARY_DEVICE_ALREADY_EXISTS');
      }
      rec.deviceRole = input.deviceRole;
      rec.version = curVer + 1;
      rec.updatedAt = now;
      this.appendJsonAudit(snap, {
        eventType: 'DEVICE_ROLE_CHANGE',
        deviceId,
        actorMemberId: input.actor.actorMemberId ?? null,
        actorType: input.actor.actorType,
        previousRole: prevRole,
        newRole: input.deviceRole,
        outcome: 'SUCCESS',
        reason: input.actor.reason ?? null,
        metadata: { version: rec.version },
      });
      return sanitizeTelemetryDevice(rec, now);
    });
  }

  public async getDeviceAuditLog(limit: number = 50, deviceId?: string | null): Promise<TelemetryDeviceAuditEntry[]> {
    const bounded = Number.isFinite(limit) ? Math.min(Math.max(1, Math.floor(limit)), 200) : 50;
    const safeDev = deviceId ? normalizeRegistryDeviceId(deviceId) : null;
    const mode = resolveMode();

    if (mode === 'supabase') {
      const client = this.getSupabaseClient();
      let q = client.from('fef_telemetry_device_audit_log').select('*');
      if (safeDev) q = q.eq('device_id', safeDev);
      const { data, error } = await q.order('created_at', { ascending: false }).limit(bounded);
      if (error) throw new Error('DB_READ_ERROR');
      return (data || []).map((r) => sanitizeTelemetryDeviceAuditEntry(mapSupabaseAudit(r)));
    }

    const { auditFile } = resolveStoragePaths();
    const audit: TelemetryDeviceAuditEntry[] = fs.existsSync(auditFile)
      ? JSON.parse(fs.readFileSync(auditFile, 'utf8'))
      : [];
    const filtered = safeDev ? audit.filter((e) => e.deviceId === safeDev) : audit;
    return filtered.slice(-bounded).reverse().map(sanitizeTelemetryDeviceAuditEntry);
  }

  public async resolveSigningSecretsForIngress(
    rawDeviceId: string,
    nowMs: number = Date.now()
  ): Promise<DeviceSecretResolution> {
    const deviceId = normalizeRegistryDeviceId(rawDeviceId);
    const mode = resolveMode();

    let rec: StoredTelemetryDeviceRecord | null = null;
    if (mode === 'supabase') {
      const client = this.getSupabaseClient();
      const { data, error } = await client
        .from('fef_telemetry_devices')
        .select('*')
        .eq('device_id', deviceId)
        .maybeSingle();
      if (error) throw new Error('DB_READ_ERROR');
      rec = data ? mapSupabaseDevice(data) : null;
    } else {
      const { devicesFile } = resolveStoragePaths();
      if (fs.existsSync(devicesFile)) {
        const devices: StoredTelemetryDeviceRecord[] = JSON.parse(fs.readFileSync(devicesFile, 'utf8'));
        rec = devices.find((d) => d.deviceId === deviceId) || null;
      }
    }

    if (!rec) return { status: 'NOT_FOUND' };
    if (rec.status === 'REVOKED') return { status: 'REVOKED' };

    const secrets: string[] = [decryptDeviceSecret(rec.secretCiphertext)];
    if (
      rec.previousSecretCiphertext &&
      rec.rotationGraceExpiresAt &&
      rec.rotationGraceExpiresAt > nowMs
    ) {
      secrets.push(decryptDeviceSecret(rec.previousSecretCiphertext));
    }
    return {
      status: 'ACTIVE',
      deviceRole: rec.deviceRole,
      version: typeof rec.version === 'number' && Number.isInteger(rec.version) ? rec.version : 1,
      secrets,
    };
  }

  /**
   * Lightweight authoritative status & role lookup for the ingress write boundary.
   * Does not decrypt secrets and never caches revoked state.
   */
  public async resolveAuthoritativeDeviceState(rawDeviceId: string): Promise<AuthoritativeDeviceState> {
    const deviceId = normalizeRegistryDeviceId(rawDeviceId);
    const mode = resolveMode();

    let row: { status: TelemetryDeviceStatus; deviceRole: TelemetryDeviceRole; version: number } | null = null;
    if (mode === 'supabase') {
      const client = this.getSupabaseClient();
      const { data, error } = await client
        .from('fef_telemetry_devices')
        .select('status, device_role, version')
        .eq('device_id', deviceId)
        .maybeSingle();
      if (error) throw new Error('DB_READ_ERROR');
      if (data) {
        row = {
          status: data.status as TelemetryDeviceStatus,
          deviceRole: data.device_role as TelemetryDeviceRole,
          version: typeof data.version === 'number' && Number.isInteger(data.version) ? data.version : 1,
        };
      }
    } else {
      const { devicesFile } = resolveStoragePaths();
      if (fs.existsSync(devicesFile)) {
        const devices: StoredTelemetryDeviceRecord[] = JSON.parse(fs.readFileSync(devicesFile, 'utf8'));
        const rec = devices.find((d) => d.deviceId === deviceId);
        if (rec) {
          row = {
            status: rec.status,
            deviceRole: rec.deviceRole,
            version: typeof rec.version === 'number' && Number.isInteger(rec.version) ? rec.version : 1,
          };
        }
      }
    }

    if (!row) return { status: 'NOT_FOUND' };
    if (row.status === 'REVOKED') return { status: 'REVOKED', version: row.version };
    return { status: 'ACTIVE', deviceRole: row.deviceRole, version: row.version };
  }

  public async touchLastSeen(rawDeviceId: string): Promise<void> {
    try {
      const deviceId = normalizeRegistryDeviceId(rawDeviceId);
      const now = Date.now();
      const mode = resolveMode();
      if (mode === 'supabase') {
        const client = this.getSupabaseClient();
        await client
          .from('fef_telemetry_devices')
          .update({ last_seen_at: new Date(now).toISOString() })
          .eq('device_id', deviceId)
          .eq('status', 'ACTIVE');
      } else {
        await this.withJsonLock((snap) => {
          const rec = snap.devices.find((d) => d.deviceId === deviceId && d.status === 'ACTIVE');
          if (rec) rec.lastSeenAt = now;
        });
      }
    } catch {
      // Non-fatal metadata update
    }
  }
}

export const telemetryDeviceRegistry = new TelemetryDeviceRegistry();
