export interface RateLimitPolicy {
  keyPrefix: string;
  limit: number;
  windowMs: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtMs: number;
  retryAfterSeconds: number;
}

export interface RateLimitStore {
  consume: (bucketKey: string, limit: number, windowMs: number, nowMs?: number) => Promise<RateLimitDecision>;
}

interface BucketEntry {
  count: number;
  resetAtMs: number;
}

const MAX_BUCKETS = 5000;

export class InMemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, BucketEntry>();

  private pruneExpired(now: number): void {
    for (const [k, v] of this.buckets) {
      if (v.resetAtMs <= now) {
        this.buckets.delete(k);
      }
    }
    while (this.buckets.size >= MAX_BUCKETS) {
      const oldestKey = this.buckets.keys().next().value;
      if (!oldestKey) break;
      this.buckets.delete(oldestKey);
    }
  }

  public async consume(
    bucketKey: string,
    limit: number,
    windowMs: number,
    nowMs: number = Date.now()
  ): Promise<RateLimitDecision> {
    const existing = this.buckets.get(bucketKey);
    if (!existing || existing.resetAtMs <= nowMs) {
      this.pruneExpired(nowMs);
      const resetAtMs = nowMs + windowMs;
      this.buckets.set(bucketKey, { count: 1, resetAtMs });
      return {
        allowed: true,
        limit,
        remaining: Math.max(limit - 1, 0),
        resetAtMs,
        retryAfterSeconds: Math.ceil(windowMs / 1000),
      };
    }

    existing.count += 1;
    const allowed = existing.count <= limit;
    const remaining = Math.max(limit - existing.count, 0);
    const retryAfterSeconds = Math.max(Math.ceil((existing.resetAtMs - nowMs) / 1000), 1);

    return {
      allowed,
      limit,
      remaining,
      resetAtMs: existing.resetAtMs,
      retryAfterSeconds,
    };
  }

  public clear(): void {
    this.buckets.clear();
  }
}

export const defaultRateLimitStore = new InMemoryRateLimitStore();

export function extractClientIp(request: Request): string {
  const forwardedFor = request.headers.get('x-forwarded-for');
  if (forwardedFor) {
    const first = forwardedFor.split(',')[0]?.trim();
    if (first && first.length <= 64) {
      return first;
    }
  }
  const realIp = request.headers.get('x-real-ip')?.trim();
  if (realIp && realIp.length <= 64) {
    return realIp;
  }
  return 'unknown';
}

export function buildRateLimitHeaders(decision: RateLimitDecision): Record<string, string> {
  const headers: Record<string, string> = {
    'X-RateLimit-Limit': String(decision.limit),
    'X-RateLimit-Remaining': String(decision.remaining),
    'X-RateLimit-Reset': String(Math.ceil(decision.resetAtMs / 1000)),
  };
  if (!decision.allowed) {
    headers['Retry-After'] = String(decision.retryAfterSeconds);
  }
  return headers;
}
