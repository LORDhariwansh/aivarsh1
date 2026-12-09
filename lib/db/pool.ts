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

function resolveSslConfig(databaseUrl: string): false | { rejectUnauthorized: boolean } {
  const parsed = new URL(databaseUrl);
  const sslMode = parsed.searchParams.get('sslmode')?.toLowerCase();
  const isLocal =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '::1';

  if (sslMode === 'disable' || (isLocal && !sslMode)) {
    return false;
  }

  return {
    rejectUnauthorized: sslMode !== 'no-verify',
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

  const pool = new Pool({
    connectionString: databaseUrl,
    max: 5,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 8_000,
    query_timeout: 8_000,
    allowExitOnIdle: true,
    ssl: resolveSslConfig(databaseUrl),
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
