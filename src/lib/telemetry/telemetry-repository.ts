/**
 * FEF TRADING SOLUTIONS — PERSISTENT TELEMETRY REPOSITORY
 *
 * Server-side durable telemetry abstraction backed by Upstash Redis REST API
 * (using KV_REST_API_URL and KV_REST_API_TOKEN) with memory fallback for test environments.
 *
 * Implements:
 * - Atomic replay protection (SET NX EX)
 * - Heartbeat persistence with 10s TTL
 * - Account status persistence
 * - Quotes persistence with 15s TTL
 * - Candle persistence with timeframe-aware TTL (hours/days, not deleted on heartbeat expiry)
 */

import {
  AccountStatusPayload,
  CandleSnapshotPayload,
  ClosedCandleItem,
  HeartbeatPayload,
  QuoteItem,
} from './telemetry-contract';

export interface StoredRecord<T> {
  data: T;
  deviceId: string;
  capturedAt: string;
  receivedAt: string;
  sequence: number;
}

export interface TelemetryConfig {
  heartbeatTtlSec: number;
  quoteTtlSec: number;
  nonceTtlSec: number;
}

export const DEFAULT_TELEMETRY_CONFIG: TelemetryConfig = {
  heartbeatTtlSec: 180, // Free-tier 60s push cadence with safe headroom before eviction
  quoteTtlSec: 180, // Packed quote snapshot TTL aligned with 60s cloud cadence
  nonceTtlSec: 120, // Nonce stored for 120s (exceeds replay timestamp tolerance)
};

export interface PackedQuoteSnapshot {
  schemaVersion: 1;
  deviceId: string;
  capturedAt: string;
  receivedAt: string;
  sequence: number;
  quotes: Record<string, StoredRecord<QuoteItem>>;
}

// Public-only short read-through cache (NEVER used for writes, nonces, rate limiting, or device-scoped reads)
const globalReadCache: Map<string, { value: any; cachedAt: number }> =
  (globalThis as any).__fef_telemetry_read_cache__ || new Map();
(globalThis as any).__fef_telemetry_read_cache__ = globalReadCache;

// Global memory store shared across route invocations in serverless warm container
const globalMemoryStore: Map<string, { value: any; expiresAt: number }> =
  (globalThis as any).__fef_telemetry_memory_store__ || new Map();
(globalThis as any).__fef_telemetry_memory_store__ = globalMemoryStore;

export class TelemetryRepository {
  private kvUrl: string;
  private kvToken: string;
  private config: TelemetryConfig;

  // In-memory fallback store (shares state across container lifecycle)
  private memoryStore: Map<string, { value: any; expiresAt: number }> = globalMemoryStore;

  constructor(
    kvUrl?: string,
    kvToken?: string,
    config: TelemetryConfig = DEFAULT_TELEMETRY_CONFIG
  ) {
    const rawUrl = (kvUrl || process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/^["']|["']$/g, '');
    this.kvUrl = rawUrl.replace(/\/pipeline\/?$/, '').replace(/\/$/, '');
    this.kvToken = (kvToken || process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '').trim().replace(/^["']|["']$/g, '');
    this.config = config;
  }

  public getKvUrl(): string {
    const raw = (this.kvUrl || process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/^["']|["']$/g, '');
    return raw.replace(/\/pipeline\/?$/, '').replace(/\/$/, '');
  }

  public getKvToken(): string {
    return (this.kvToken || process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '').trim().replace(/^["']|["']$/g, '');
  }

  public isCloudStoreConfigured(): boolean {
    return Boolean(this.getKvUrl() && this.getKvToken());
  }

  /**
   * Volatile RAM fallback is strictly restricted to local dev / isolated tests.
   * On production / Vercel serverless runtimes, unconfigured or failing cloud KV
   * MUST fail closed so replay protection and telemetry truth are never silently broken.
   */
  public isMemoryFallbackAllowed(): boolean {
    if (process.env.FEF_ALLOW_MEMORY_TELEMETRY_FOR_TEST === 'true') return true;
    const isProdOrServerless = process.env.VERCEL === '1' || process.env.NODE_ENV === 'production';
    return !isProdOrServerless;
  }

  private getRequestTimeoutMs(): number {
    const raw = Number(process.env.FEF_TELEMETRY_KV_TIMEOUT_MS || 3000);
    return Number.isFinite(raw) && raw >= 250 && raw <= 15000 ? Math.floor(raw) : 3000;
  }

  /**
   * Execute raw Upstash Redis command via REST API with bounded timeout.
   * Fails closed in production/serverless when cloud KV is unconfigured or unavailable.
   */
  private async execRedisCommand(command: string[]): Promise<any> {
    if (!this.isCloudStoreConfigured()) {
      if (!this.isMemoryFallbackAllowed()) {
        throw new Error('TELEMETRY_STORE_NOT_CONFIGURED');
      }
      return this.execMemoryCommand(command);
    }

    const kvUrl = this.getKvUrl();
    const kvToken = this.getKvToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.getRequestTimeoutMs());

    try {
      const res = await fetch(`${kvUrl}/pipeline`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${kvToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify([command]),
        signal: controller.signal,
      });

      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data) && data.length > 0) {
          if (data[0].error) {
            if (!this.isMemoryFallbackAllowed()) {
              console.warn('[TelemetryRepository] Upstash Redis item error (production fail-closed)');
              throw new Error('TELEMETRY_STORE_UNAVAILABLE');
            }
            console.warn('[TelemetryRepository] Upstash Redis item error, falling back to local memoryStore');
            return this.execMemoryCommand(command);
          }
          this.execMemoryCommand(command);
          return data[0].result;
        }
      }

      if (!this.isMemoryFallbackAllowed()) {
        console.warn(`[TelemetryRepository] Upstash HTTP ${res.status} (production fail-closed)`);
        throw new Error('TELEMETRY_STORE_UNAVAILABLE');
      }
      console.warn(`[TelemetryRepository] Upstash status ${res.status}, falling back to local memoryStore`);
      return this.execMemoryCommand(command);
    } catch (err: any) {
      if (err?.message === 'TELEMETRY_STORE_UNAVAILABLE' || err?.message === 'TELEMETRY_STORE_NOT_CONFIGURED') {
        throw err;
      }
      if (!this.isMemoryFallbackAllowed()) {
        const safeErrName = err && typeof err.name === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(err.name) ? err.name : 'Error';
        console.warn(`[TelemetryRepository] Upstash request failed (${safeErrName}, production fail-closed)`);
        throw new Error('TELEMETRY_STORE_UNAVAILABLE');
      }
      console.warn('[TelemetryRepository] Upstash request failed, falling back to local memoryStore');
      return this.execMemoryCommand(command);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Execute multiple commands in a single atomic HTTP roundtrip via /pipeline.
   * Fails closed in production/serverless when cloud KV is unconfigured or unavailable.
   */
  public async execRedisPipeline(commands: string[][]): Promise<any[]> {
    if (!this.isCloudStoreConfigured()) {
      if (!this.isMemoryFallbackAllowed()) {
        throw new Error('TELEMETRY_STORE_NOT_CONFIGURED');
      }
      return commands.map((cmd) => this.execMemoryCommand(cmd));
    }
    if (commands.length === 0) return [];

    const kvUrl = this.getKvUrl();
    const kvToken = this.getKvToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.getRequestTimeoutMs());

    try {
      const res = await fetch(`${kvUrl}/pipeline`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${kvToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(commands),
        signal: controller.signal,
      });

      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          commands.forEach((cmd) => this.execMemoryCommand(cmd));
          return data.map((item, idx) => {
            if (item.error) {
              if (!this.isMemoryFallbackAllowed()) {
                console.warn('[TelemetryRepository] Upstash pipeline item error (production fail-closed)');
                throw new Error('TELEMETRY_STORE_UNAVAILABLE');
              }
              return this.execMemoryCommand(commands[idx]);
            }
            return item.result;
          });
        }
      }

      if (!this.isMemoryFallbackAllowed()) {
        console.warn(`[TelemetryRepository] Upstash pipeline HTTP ${res.status} (production fail-closed)`);
        throw new Error('TELEMETRY_STORE_UNAVAILABLE');
      }
      console.warn(`[TelemetryRepository] Upstash pipeline status ${res.status}, falling back to local memoryStore`);
      return commands.map((cmd) => this.execMemoryCommand(cmd));
    } catch (err: any) {
      if (err?.message === 'TELEMETRY_STORE_UNAVAILABLE' || err?.message === 'TELEMETRY_STORE_NOT_CONFIGURED') {
        throw err;
      }
      if (!this.isMemoryFallbackAllowed()) {
        const safeErrName = err && typeof err.name === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(err.name) ? err.name : 'Error';
        console.warn(`[TelemetryRepository] Upstash pipeline failed (${safeErrName}, production fail-closed)`);
        throw new Error('TELEMETRY_STORE_UNAVAILABLE');
      }
      console.warn('[TelemetryRepository] Upstash pipeline request failed, falling back to local memoryStore');
      return commands.map((cmd) => this.execMemoryCommand(cmd));
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Test-only memory fallback implementation
   */
  private execMemoryCommand(command: string[]): any {
    const now = Date.now();
    const [cmd, key, arg1, arg2, arg3] = command;

    switch (cmd.toUpperCase()) {
      case 'SET': {
        const value = arg1;
        let ttlMs = 0;
        let nx = false;

        for (let i = 2; i < command.length; i++) {
          if (command[i].toUpperCase() === 'EX') {
            ttlMs = parseInt(command[i + 1], 10) * 1000;
          }
          if (command[i].toUpperCase() === 'NX') {
            nx = true;
          }
        }

        const existing = this.memoryStore.get(key);
        if (nx && existing && existing.expiresAt > now) {
          return null; // Already exists
        }

        this.memoryStore.set(key, {
          value,
          expiresAt: ttlMs > 0 ? now + ttlMs : Infinity,
        });
        return 'OK';
      }

      case 'GET': {
        const item = this.memoryStore.get(key);
        if (!item) return null;
        if (item.expiresAt <= now) {
          this.memoryStore.delete(key);
          return null;
        }
        return item.value;
      }

      case 'MGET': {
        const keys = command.slice(1);
        return keys.map((k) => {
          const it = this.memoryStore.get(k);
          if (!it || it.expiresAt <= now) return null;
          return it.value;
        });
      }

      case 'DEL': {
        const existed = this.memoryStore.delete(key);
        return existed ? 1 : 0;
      }

      default:
        throw new Error(`Unsupported memory command: ${cmd}`);
    }
  }

  private static readonly SAFE_DEVICE_ID_REGEX = /^[a-zA-Z0-9._:\-]{1,64}$/;

  public normalizeDeviceId(deviceId: string): string {
    const clean = typeof deviceId === 'string' ? deviceId.trim() : '';
    if (!TelemetryRepository.SAFE_DEVICE_ID_REGEX.test(clean)) {
      throw new Error('INVALID_DEVICE_ID');
    }
    return clean;
  }

  /**
   * Controls whether a device may publish to the shared public `:latest` aggregate keys.
   * When FEF_TELEMETRY_PRIMARY_DEVICE_ID (or single device env) is configured, ONLY that
   * authorized primary device may update shared public telemetry keys — secondary devices
   * stay strictly isolated under their own deviceId namespaces and cannot overwrite public state.
   */
  public shouldPublishToPublicLatest(deviceId: string): boolean {
    const safeId = this.normalizeDeviceId(deviceId);
    const primary = (
      process.env.FEF_TELEMETRY_PRIMARY_DEVICE_ID ||
      process.env.FEF_TELEMETRY_DEVICE_ID ||
      process.env.FEF_REMOTE_DEVICE_ID ||
      ''
    ).trim();
    if (!primary) return true;
    return safeId === primary;
  }

  // =========================================================================
  // REPLAY PROTECTION (ATOMIC NONCE CONSUMPTION)
  // =========================================================================

  /**
   * Consume a nonce atomically scoped strictly to deviceId.
   * Returns true if the nonce is fresh and recorded successfully.
   * Returns false if the nonce was already consumed (replay detected).
   */
  public async consumeNonce(deviceId: string, nonce: string): Promise<boolean> {
    const safeDev = this.normalizeDeviceId(deviceId);
    const safeNonce = typeof nonce === 'string' ? nonce.trim() : '';
    if (!TelemetryRepository.SAFE_DEVICE_ID_REGEX.test(safeNonce)) {
      throw new Error('INVALID_NONCE');
    }
    const key = `cortex:telemetry:v1:nonce:${safeDev}:${safeNonce}`;
    // SET key 1 EX ttl NX (Set if Not eXists with EXpiry)
    const result = await this.execRedisCommand([
      'SET',
      key,
      '1',
      'EX',
      String(this.config.nonceTtlSec),
      'NX',
    ]);
    return result === 'OK';
  }

  // =========================================================================
  // HEARTBEAT (DEVICE-SCOPED + POLICY-GATED PUBLIC LATEST)
  // =========================================================================

  public async saveHeartbeat(
    deviceId: string,
    capturedAt: string,
    sequence: number,
    payload: HeartbeatPayload,
    publishToPublicLatest?: boolean
  ): Promise<void> {
    const safeDev = this.normalizeDeviceId(deviceId);
    const key = `cortex:telemetry:v1:heartbeat:${safeDev}`;
    const record: StoredRecord<HeartbeatPayload> = {
      data: payload,
      deviceId: safeDev,
      capturedAt,
      receivedAt: new Date().toISOString(),
      sequence,
    };
    const jsonStr = JSON.stringify(record);
    const cmds: string[][] = [['SET', key, jsonStr, 'EX', String(this.config.heartbeatTtlSec)]];

    const allowPublic = typeof publishToPublicLatest === 'boolean'
      ? publishToPublicLatest
      : this.shouldPublishToPublicLatest(safeDev);
    if (allowPublic) {
      cmds.push(['SET', 'cortex:telemetry:v1:heartbeat:latest', jsonStr, 'EX', String(this.config.heartbeatTtlSec)]);
    }
    await this.execRedisPipeline(cmds);
  }

  public async getHeartbeatForDevice(deviceId: string): Promise<StoredRecord<HeartbeatPayload> | null> {
    const safeDev = this.normalizeDeviceId(deviceId);
    const result = await this.execRedisCommand(['GET', `cortex:telemetry:v1:heartbeat:${safeDev}`]);
    if (!result) return null;
    try {
      const parsed = JSON.parse(result) as StoredRecord<HeartbeatPayload>;
      return parsed && parsed.deviceId === safeDev ? parsed : null;
    } catch {
      return null;
    }
  }

  public async getLatestHeartbeat(deviceId?: string): Promise<StoredRecord<HeartbeatPayload> | null> {
    if (deviceId) return this.getHeartbeatForDevice(deviceId);
    const result = await this.execRedisCommand(['GET', 'cortex:telemetry:v1:heartbeat:latest']);
    if (!result) return null;
    try {
      return JSON.parse(result);
    } catch {
      return null;
    }
  }

  // =========================================================================
  // ACCOUNT STATUS (DEVICE-SCOPED + POLICY-GATED PUBLIC LATEST)
  // =========================================================================

  public async saveAccountStatus(
    deviceId: string,
    capturedAt: string,
    sequence: number,
    payload: AccountStatusPayload,
    publishToPublicLatest?: boolean
  ): Promise<void> {
    const safeDev = this.normalizeDeviceId(deviceId);
    const record: StoredRecord<AccountStatusPayload> = {
      data: payload,
      deviceId: safeDev,
      capturedAt,
      receivedAt: new Date().toISOString(),
      sequence,
    };
    const jsonStr = JSON.stringify(record);
    const cmds: string[][] = [['SET', `cortex:telemetry:v1:account:${safeDev}`, jsonStr, 'EX', '180']];
    const allowPublic = typeof publishToPublicLatest === 'boolean'
      ? publishToPublicLatest
      : this.shouldPublishToPublicLatest(safeDev);
    if (allowPublic) {
      cmds.push(['SET', 'cortex:telemetry:v1:account:latest', jsonStr, 'EX', '180']);
    }
    await this.execRedisPipeline(cmds);
  }

  public async getAccountStatusForDevice(deviceId: string): Promise<StoredRecord<AccountStatusPayload> | null> {
    const safeDev = this.normalizeDeviceId(deviceId);
    const result = await this.execRedisCommand(['GET', `cortex:telemetry:v1:account:${safeDev}`]);
    if (!result) return null;
    try {
      const parsed = JSON.parse(result) as StoredRecord<AccountStatusPayload>;
      return parsed && parsed.deviceId === safeDev ? parsed : null;
    } catch {
      return null;
    }
  }

  public async getLatestAccountStatus(deviceId?: string): Promise<StoredRecord<AccountStatusPayload> | null> {
    if (deviceId) return this.getAccountStatusForDevice(deviceId);
    const result = await this.execRedisCommand(['GET', 'cortex:telemetry:v1:account:latest']);
    if (!result) return null;
    try {
      return JSON.parse(result);
    } catch {
      return null;
    }
  }

  // =========================================================================
  // QUOTE SNAPSHOTS (DEVICE-SCOPED + POLICY-GATED PUBLIC LATEST)
  // =========================================================================

  private static readonly QUOTE_INDEX_KEY = 'cortex:telemetry:v1:quote:index';
  private static readonly PACKED_QUOTES_LATEST_KEY = 'cortex:telemetry:v1:quotes:latest';

  public static getPackedQuotesKeyForDevice(deviceId: string): string {
    return `cortex:telemetry:v1:quotes:${deviceId}`;
  }

  public async saveQuoteSnapshot(
    deviceId: string,
    capturedAt: string,
    sequence: number,
    quotes: QuoteItem[],
    publishToPublicLatest?: boolean
  ): Promise<void> {
    const safeDev = this.normalizeDeviceId(deviceId);
    const receivedAt = new Date().toISOString();
    const publishPublic = typeof publishToPublicLatest === 'boolean'
      ? publishToPublicLatest
      : this.shouldPublishToPublicLatest(safeDev);

    const bounded = quotes.slice(0, 50);
    if (bounded.length === 0) return;

    const packedMap: Record<string, StoredRecord<QuoteItem>> = {};
    for (const q of bounded) {
      if (
        q &&
        typeof q.symbol === 'string' &&
        typeof q.bid === 'number' &&
        typeof q.ask === 'number' &&
        isFinite(q.bid) &&
        isFinite(q.ask)
      ) {
        packedMap[q.symbol] = {
          data: q,
          deviceId: safeDev,
          capturedAt,
          receivedAt,
          sequence,
        };
      }
    }

    if (Object.keys(packedMap).length === 0) return;

    const packedSnapshot: PackedQuoteSnapshot = {
      schemaVersion: 1,
      deviceId: safeDev,
      capturedAt,
      receivedAt,
      sequence,
      quotes: packedMap,
    };
    const serialized = JSON.stringify(packedSnapshot);

    // Compact packed snapshot: 1-2 SET commands total instead of 52 individual symbol SETs!
    const commands: string[][] = [
      ['SET', TelemetryRepository.getPackedQuotesKeyForDevice(safeDev), serialized, 'EX', String(this.config.quoteTtlSec)],
    ];
    if (publishPublic) {
      commands.push(['SET', TelemetryRepository.PACKED_QUOTES_LATEST_KEY, serialized, 'EX', String(this.config.quoteTtlSec)]);
    }
    await this.execRedisPipeline(commands);
  }

  private parsePackedQuotes(raw: string | null, expectedDeviceId?: string): Record<string, StoredRecord<QuoteItem>> | null {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as PackedQuoteSnapshot;
      if (!parsed || parsed.schemaVersion !== 1 || !parsed.quotes || typeof parsed.quotes !== 'object') {
        return null;
      }
      if (expectedDeviceId && parsed.deviceId !== expectedDeviceId) return null;
      const output: Record<string, StoredRecord<QuoteItem>> = {};
      for (const [sym, record] of Object.entries(parsed.quotes)) {
        if (
          record &&
          (!expectedDeviceId || record.deviceId === expectedDeviceId) &&
          record.data &&
          typeof record.data.symbol === 'string' &&
          typeof record.data.bid === 'number' &&
          typeof record.data.ask === 'number' &&
          isFinite(record.data.bid) &&
          isFinite(record.data.ask)
        ) {
          output[sym] = record;
        }
      }
      return output;
    } catch {
      return null;
    }
  }

  public async getLatestQuote(symbol: string, deviceId?: string): Promise<StoredRecord<QuoteItem> | null> {
    const safeDev = deviceId ? this.normalizeDeviceId(deviceId) : undefined;
    // Try packed snapshot first (1 GET)
    const packedKey = safeDev
      ? TelemetryRepository.getPackedQuotesKeyForDevice(safeDev)
      : TelemetryRepository.PACKED_QUOTES_LATEST_KEY;
    const packedRaw = await this.execRedisCommand(['GET', packedKey]);
    const packedMap = this.parsePackedQuotes(packedRaw, safeDev);
    if (packedMap && packedMap[symbol]) {
      return packedMap[symbol];
    }

    // Migration-safe backward-compatible fallback to legacy per-symbol key
    const legacyKey = safeDev
      ? `cortex:telemetry:v1:quote:${safeDev}:${symbol}`
      : `cortex:telemetry:v1:quote:${symbol}`;
    const result = await this.execRedisCommand(['GET', legacyKey]);
    if (!result) return null;
    try {
      const parsed = JSON.parse(result) as StoredRecord<QuoteItem>;
      if (safeDev && parsed?.deviceId !== safeDev) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  public async getQuotesForDevice(deviceId: string): Promise<Record<string, StoredRecord<QuoteItem>>> {
    const safeDev = this.normalizeDeviceId(deviceId);
    try {
      // Try packed snapshot first (1 GET instead of GET + MGET 25 keys)
      const packedRaw = await this.execRedisCommand(['GET', TelemetryRepository.getPackedQuotesKeyForDevice(safeDev)]);
      const packed = this.parsePackedQuotes(packedRaw, safeDev);
      if (packed) return packed;

      // Migration-safe legacy fallback
      const indexRaw = await this.execRedisCommand(['GET', `cortex:telemetry:v1:quote-index:${safeDev}`]);
      if (!indexRaw) return {};
      const symbols = JSON.parse(indexRaw);
      if (!Array.isArray(symbols) || symbols.length === 0) return {};
      const bounded = symbols.slice(0, 50);
      const quoteKeys = bounded.map((sym) => `cortex:telemetry:v1:quote:${safeDev}:${sym}`);
      const results: (string | null)[] = await this.execRedisCommand(['MGET', ...quoteKeys]);
      const output: Record<string, StoredRecord<QuoteItem>> = {};
      for (let i = 0; i < bounded.length; i++) {
        const raw = results[i];
        if (!raw) continue;
        try {
          const record: StoredRecord<QuoteItem> = JSON.parse(raw);
          if (
            record &&
            record.deviceId === safeDev &&
            record.data &&
            typeof record.data.symbol === 'string' &&
            typeof record.data.bid === 'number' &&
            typeof record.data.ask === 'number' &&
            isFinite(record.data.bid) &&
            isFinite(record.data.ask)
          ) {
            output[record.data.symbol] = record;
          }
        } catch {}
      }
      return output;
    } catch {
      return {};
    }
  }

  public async getLatestQuotes(deviceId?: string): Promise<Record<string, StoredRecord<QuoteItem>>> {
    if (deviceId) return this.getQuotesForDevice(deviceId);
    try {
      // Try packed snapshot first (1 GET instead of GET + MGET 25 keys)
      const packedRaw = await this.execRedisCommand(['GET', TelemetryRepository.PACKED_QUOTES_LATEST_KEY]);
      const packed = this.parsePackedQuotes(packedRaw);
      if (packed) return packed;

      // Migration-safe legacy fallback
      const indexRaw = await this.execRedisCommand(['GET', TelemetryRepository.QUOTE_INDEX_KEY]);
      if (!indexRaw) return {};

      let symbols: string[];
      try {
        symbols = JSON.parse(indexRaw);
      } catch {
        return {};
      }

      if (!Array.isArray(symbols) || symbols.length === 0) return {};
      const bounded = symbols.slice(0, 50);
      const quoteKeys = bounded.map((sym) => `cortex:telemetry:v1:quote:${sym}`);
      const results: (string | null)[] = await this.execRedisCommand(['MGET', ...quoteKeys]);

      const output: Record<string, StoredRecord<QuoteItem>> = {};
      for (let i = 0; i < bounded.length; i++) {
        const raw = results[i];
        if (!raw) continue;
        try {
          const record: StoredRecord<QuoteItem> = JSON.parse(raw);
          if (
            record &&
            record.data &&
            typeof record.data.symbol === 'string' &&
            typeof record.data.bid === 'number' &&
            typeof record.data.ask === 'number' &&
            isFinite(record.data.bid) &&
            isFinite(record.data.ask)
          ) {
            output[record.data.symbol] = record;
          }
        } catch {}
      }

      return output;
    } catch {
      return {};
    }
  }

  // =========================================================================
  // CANDLE SNAPSHOTS (DEVICE-SCOPED + POLICY-GATED PUBLIC LATEST)
  // =========================================================================

  public async saveCandleSnapshot(
    deviceId: string,
    capturedAt: string,
    sequence: number,
    payload: CandleSnapshotPayload,
    publishToPublicLatest?: boolean
  ): Promise<void> {
    const safeDev = this.normalizeDeviceId(deviceId);
    const record: StoredRecord<CandleSnapshotPayload> = {
      data: payload,
      deviceId: safeDev,
      capturedAt,
      receivedAt: new Date().toISOString(),
      sequence,
    };
    let ttlSec = 86400;
    if (payload.timeframe === 'M1' || payload.timeframe === 'M5') ttlSec = 7200;
    else if (payload.timeframe === 'M15' || payload.timeframe === 'M30') ttlSec = 21600;
    else if (payload.timeframe === 'D1') ttlSec = 604800;

    const jsonStr = JSON.stringify(record);
    const cmds: string[][] = [
      ['SET', `cortex:telemetry:v1:candles:${safeDev}:${payload.canonicalSymbol}:${payload.timeframe}`, jsonStr, 'EX', String(ttlSec)],
    ];
    const allowPublic = typeof publishToPublicLatest === 'boolean'
      ? publishToPublicLatest
      : this.shouldPublishToPublicLatest(safeDev);
    if (allowPublic) {
      cmds.push(['SET', `cortex:telemetry:v1:candles:${payload.canonicalSymbol}:${payload.timeframe}`, jsonStr, 'EX', String(ttlSec)]);
    }
    await this.execRedisPipeline(cmds);
  }

  public async getLatestCandles(
    symbol: string,
    timeframe: string,
    deviceId?: string
  ): Promise<StoredRecord<CandleSnapshotPayload> | null> {
    const key = deviceId
      ? `cortex:telemetry:v1:candles:${this.normalizeDeviceId(deviceId)}:${symbol}:${timeframe}`
      : `cortex:telemetry:v1:candles:${symbol}:${timeframe}`;
    const result = await this.execRedisCommand(['GET', key]);
    if (!result) return null;
    try {
      const parsed = JSON.parse(result) as StoredRecord<CandleSnapshotPayload>;
      if (deviceId && parsed?.deviceId !== this.normalizeDeviceId(deviceId)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  // =========================================================================
  // INTELLIGENCE SNAPSHOT (DEVICE-SCOPED + POLICY-GATED PUBLIC LATEST)
  // =========================================================================

  public async saveIntelligenceSnapshot(
    deviceId: string,
    capturedAt: string,
    sequence: number,
    payload: any,
    publishToPublicLatest?: boolean
  ): Promise<void> {
    const safeDev = this.normalizeDeviceId(deviceId);
    const record: StoredRecord<any> = {
      data: payload,
      deviceId: safeDev,
      capturedAt,
      receivedAt: new Date().toISOString(),
      sequence,
    };
    const jsonStr = JSON.stringify(record);
    const cmds: string[][] = [['SET', `cortex:telemetry:v1:intelligence:${safeDev}`, jsonStr, 'EX', '300']];
    const allowPublic = typeof publishToPublicLatest === 'boolean'
      ? publishToPublicLatest
      : this.shouldPublishToPublicLatest(safeDev);
    if (allowPublic) {
      cmds.push(['SET', 'cortex:telemetry:v1:intelligence:latest', jsonStr, 'EX', '300']);
    }
    await this.execRedisPipeline(cmds);
  }

  public async getLatestIntelligenceSnapshot(deviceId?: string): Promise<StoredRecord<any> | null> {
    const safeDev = deviceId ? this.normalizeDeviceId(deviceId) : null;
    const key = safeDev ? `cortex:telemetry:v1:intelligence:${safeDev}` : 'cortex:telemetry:v1:intelligence:latest';
    const result = await this.execRedisCommand(['GET', key]);
    if (!result) return null;
    try {
      const parsed = JSON.parse(result) as StoredRecord<any>;
      if (safeDev && parsed?.deviceId !== safeDev) return null;
      return parsed;
    } catch {
      return null;
    }
  }
}

// Global singleton instance for production serverless execution
export const telemetryRepository = new TelemetryRepository();
