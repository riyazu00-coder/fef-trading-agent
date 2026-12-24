/**
 * FEF CORTEX — API RATE LIMITER
 *
 * Uses Upstash Redis REST (KV_REST_API_URL / KV_REST_API_TOKEN) when configured
 * for distributed serverless enforcement; falls back to bounded in-memory Map
 * for local single-process development/testing.
 */

const MAX_LOCAL_BUCKETS = 5000;
const localBuckets = new Map<string, { count: number; resetAt: number }>();

/**
 * Removes only expired entries from the local in-memory fallback map.
 * Never wipes active rate-limit buckets wholesale.
 */
export function pruneExpiredBuckets(now: number = Date.now()): number {
  let removed = 0;
  localBuckets.forEach((entry, key) => {
    if (now > entry.resetAt) {
      localBuckets.delete(key);
      removed++;
    }
  });
  return removed;
}

export function getLocalBucketCount(): number {
  return localBuckets.size;
}

export function clearLocalBucketsForTest(): void {
  localBuckets.clear();
}

export interface RateLimitOptions {
  /**
   * When true, never silently fall back to process-local buckets if Upstash KV
   * is unconfigured, times out, or errors — fail closed with unavailable=true.
   */
  requireDistributed?: boolean;
  /** Optional Upstash request timeout in ms (bounded 250..10000, default 2000). */
  timeoutMs?: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  distributed: boolean;
  unavailable?: boolean;
  retryAfterSec?: number;
  enforcement: 'DISTRIBUTED_KV' | 'LOCAL_ONLY' | 'FAIL_CLOSED_UNAVAILABLE';
}

function resolveKvCredentials(): { kvUrl: string; kvToken: string } {
  const rawUrl = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '')
    .trim()
    .replace(/^["']|["']$/g, '');
  const kvUrl = rawUrl.replace(/\/pipeline\/?$/, '').replace(/\/$/, '');
  const kvToken = (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '')
    .trim()
    .replace(/^["']|["']$/g, '');
  return { kvUrl, kvToken };
}

export async function checkApiRateLimit(
  namespace: string,
  identifier: string,
  maxRequests: number = 10,
  windowSec: number = 60,
  options: RateLimitOptions = {}
): Promise<RateLimitResult> {
  const safeId = String(identifier || 'unknown').slice(0, 128);
  const bucketKey = `fef:rl:${namespace}:${safeId}`;
  const requireDistributed = Boolean(options.requireDistributed);
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? Math.min(Math.max(250, Math.floor(options.timeoutMs)), 10_000)
      : 2000;

  const { kvUrl, kvToken } = resolveKvCredentials();

  if (kvUrl && kvToken) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      // Atomic single-roundtrip Upstash pipeline: INCR + EXPIRE NX (2 cmds instead of 3 — 33% quota reduction).
      // TTL is omitted on the happy path; safe retryAfterSec falls back to windowSec.
      const pipeRes = await fetch(`${kvUrl}/pipeline`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${kvToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify([
          ['INCR', bucketKey],
          ['EXPIRE', bucketKey, String(windowSec), 'NX'],
        ]),
        cache: 'no-store',
        signal: controller.signal,
      });
      if (pipeRes.ok) {
        const json = await pipeRes.json();
        if (Array.isArray(json) && json.length >= 1 && !json[0]?.error) {
          const count = Number(json[0]?.result);
          if (Number.isFinite(count) && count >= 1) {
            return {
              allowed: count <= maxRequests,
              remaining: Math.max(0, maxRequests - count),
              distributed: true,
              retryAfterSec: count > maxRequests ? windowSec : undefined,
              enforcement: 'DISTRIBUTED_KV',
            };
          }
        }
        console.warn('[RateLimiter] Upstash item error');
      } else {
        console.warn(`[RateLimiter] Upstash HTTP ${pipeRes.status}`);
      }
      if (requireDistributed) {
        return {
          allowed: false,
          remaining: 0,
          distributed: false,
          unavailable: true,
          retryAfterSec: 15,
          enforcement: 'FAIL_CLOSED_UNAVAILABLE',
        };
      }
    } catch {
      if (requireDistributed) {
        return {
          allowed: false,
          remaining: 0,
          distributed: false,
          unavailable: true,
          retryAfterSec: 15,
          enforcement: 'FAIL_CLOSED_UNAVAILABLE',
        };
      }
      // Fall through to bounded local fallback only for callers that explicitly allow LOCAL_ONLY
    } finally {
      clearTimeout(timer);
    }
  } else if (requireDistributed) {
    return {
      allowed: false,
      remaining: 0,
      distributed: false,
      unavailable: true,
      retryAfterSec: 15,
      enforcement: 'FAIL_CLOSED_UNAVAILABLE',
    };
  }

  const now = Date.now();
  const entry = localBuckets.get(bucketKey);
  if (!entry || now > entry.resetAt) {
    if (localBuckets.size >= MAX_LOCAL_BUCKETS) {
      pruneExpiredBuckets(now);
      // If still at capacity after pruning expired buckets, evict only the single earliest-expiring entry
      if (localBuckets.size >= MAX_LOCAL_BUCKETS) {
        let oldestKey: string | null = null;
        let oldestReset = Infinity;
        localBuckets.forEach((val, key) => {
          if (val.resetAt < oldestReset) {
            oldestReset = val.resetAt;
            oldestKey = key;
          }
        });
        if (oldestKey) localBuckets.delete(oldestKey);
      }
    }
    localBuckets.set(bucketKey, { count: 1, resetAt: now + windowSec * 1000 });
    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - 1),
      distributed: false,
      enforcement: 'LOCAL_ONLY',
    };
  }
  entry.count += 1;
  const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
  return {
    allowed: entry.count <= maxRequests,
    remaining: Math.max(0, maxRequests - entry.count),
    distributed: false,
    retryAfterSec: entry.count > maxRequests ? retryAfterSec : undefined,
    enforcement: 'LOCAL_ONLY',
  };
}
