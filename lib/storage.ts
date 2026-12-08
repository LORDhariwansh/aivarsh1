export interface OAuthTokenRecord {
  provider: 'meta_whatsapp';
  tenantId?: string;
  tokenType: string;
  expiresInSeconds?: number;
  scopes?: string[];
  receivedAt: string;
  // Sensitive credential passed strictly to encrypted DB persistence adapter
  accessToken: string;
}

export interface TokenPersistenceResult {
  persisted: boolean;
  storageMode: 'unconfigured' | 'database';
  integrationId?: string;
  message: string;
}

export interface TokenPersistenceAdapter {
  saveIntegrationToken: (record: OAuthTokenRecord) => Promise<TokenPersistenceResult>;
}

/**
 * Integration boundary for persistent Meta OAuth token storage.
 * Intentionally avoids saving permanent credentials in serverless memory or /tmp.
 * Wire a PostgreSQL/Supabase adapter backed by DATABASE_URL and envelope encryption
 * once the production database schema is provisioned.
 */
export const unconfiguredTokenPersistenceAdapter: TokenPersistenceAdapter = {
  async saveIntegrationToken(record: OAuthTokenRecord): Promise<TokenPersistenceResult> {
    if (!record.accessToken) {
      throw new Error('Cannot persist empty access token');
    }
    return {
      persisted: false,
      storageMode: 'unconfigured',
      message:
        'OAuth token exchange succeeded, but persistent database storage is not yet configured. Connect encrypted PostgreSQL/Supabase storage via TokenPersistenceAdapter before enabling production onboarding.',
    };
  },
};

export interface OAuthStateStore {
  consumeNonce: (nonce: string, expiresAtMs: number) => Promise<boolean>;
}

export interface IdempotencyStore {
  claimEvent: (eventKey: string, ttlMs?: number) => Promise<boolean>;
}

const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_LOCAL_CACHE_ENTRIES = 2000;

/**
 * Bounded warm-instance TTL cache.
 * Provides best-effort single-instance duplicate suppression in development and tests.
 * For guaranteed multi-instance deduplication in Vercel production, inject an Upstash Redis
 * or PostgreSQL-backed IdempotencyStore.
 */
export class InMemoryIdempotencyStore implements IdempotencyStore, OAuthStateStore {
  private readonly entries = new Map<string, number>();

  private pruneExpired(now: number): void {
    for (const [key, exp] of this.entries) {
      if (exp <= now) {
        this.entries.delete(key);
      }
    }
    while (this.entries.size >= MAX_LOCAL_CACHE_ENTRIES) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      this.entries.delete(oldestKey);
    }
  }

  public async claimEvent(
    eventKey: string,
    ttlMs: number = DEFAULT_IDEMPOTENCY_TTL_MS
  ): Promise<boolean> {
    const now = Date.now();
    const existingExp = this.entries.get(eventKey);
    if (existingExp && existingExp > now) {
      return false;
    }

    this.pruneExpired(now);
    this.entries.set(eventKey, now + ttlMs);
    return true;
  }

  public async consumeNonce(nonce: string, expiresAtMs: number): Promise<boolean> {
    const ttl = Math.max(expiresAtMs - Date.now(), 1000);
    return this.claimEvent(`oauth_nonce:${nonce}`, ttl);
  }

  public clear(): void {
    this.entries.clear();
  }
}

export const defaultIdempotencyStore = new InMemoryIdempotencyStore();
