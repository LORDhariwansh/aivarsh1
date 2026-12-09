import { Pool, type QueryResult, type QueryResultRow } from 'pg';

export interface PgQueryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[]
  ): Promise<Pick<QueryResult<R>, 'rows' | 'rowCount'>>;
}

declare global {
  var __aivarshPgPools: Map<string, Pool> | undefined;
}

function getPoolRegistry(): Map<string, Pool> {
  if (!globalThis.__aivarshPgPools) {
    globalThis.__aivarshPgPools = new Map<string, Pool>();
  }
  return globalThis.__aivarshPgPools;
}

export function resolvePostgresConnectionOptions(databaseUrl: string): {
  connectionString: string;
  ssl: false | { rejectUnauthorized: boolean };
} {
  const parsed = new URL(databaseUrl);
  const sslMode = parsed.searchParams.get('sslmode')?.toLowerCase();
  const isLocal =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '::1';
  const isManagedPooler =
    parsed.hostname.endsWith('.supabase.com') || parsed.hostname.endsWith('.supabase.co');

  // Remove sslmode from URI so pg-connection-string never overrides explicit ssl options or stalls on no-verify
  parsed.searchParams.delete('sslmode');

  if (sslMode === 'disable' || (isLocal && !sslMode)) {
    return { connectionString: parsed.toString(), ssl: false };
  }

  const strictCa =
    sslMode === 'verify-full' ||
    sslMode === 'verify-ca' ||
    (!isManagedPooler && sslMode !== 'no-verify' && sslMode !== 'require');

  return {
    connectionString: parsed.toString(),
    ssl: {
      rejectUnauthorized: strictCa,
    },
  };
}

/**
 * Returns a warm-container singleton `pg.Pool` tuned for Vercel Serverless Functions:
 * low connection cap (`max: 5`), short idle eviction, `allowExitOnIdle: true`,
 * and unnamed parameterized queries compatible with PgBouncer transaction poolers.
 */
export function getPostgresPool(databaseUrl: string): Pool {
  const registry = getPoolRegistry();
  const existing = registry.get(databaseUrl);
  if (existing) {
    return existing;
  }

  const conn = resolvePostgresConnectionOptions(databaseUrl);
  const pool = new Pool({
    connectionString: conn.connectionString,
    max: 5,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 8_000,
    query_timeout: 8_000,
    allowExitOnIdle: true,
    ssl: conn.ssl,
  });

  pool.on('error', (err) => {
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'error',
        service: 'aivarsh-api',
        event: 'postgres_pool_idle_error',
        meta: { name: err.name, message: 'Unexpected PostgreSQL pool client error' },
      })
    );
  });

  registry.set(databaseUrl, pool);
  return pool;
}

export async function pingPostgresPool(db: PgQueryable): Promise<boolean> {
  const res = await db.query('SELECT 1 AS ok');
  return res.rows.length > 0;
}
