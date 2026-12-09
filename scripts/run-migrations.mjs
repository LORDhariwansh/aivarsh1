import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';

const rootDir = path.resolve(import.meta.dirname, '..');
const migrationsDir = path.join(rootDir, 'db', 'migrations');

const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl) {
  console.error('Error: DATABASE_URL environment variable is required to run database migrations.');
  process.exit(1);
}

let parsedUrl;
try {
  parsedUrl = new URL(databaseUrl);
} catch {
  console.error('Error: DATABASE_URL is not a valid PostgreSQL connection URL.');
  process.exit(1);
}

const isLocalHost =
  parsedUrl.hostname === 'localhost' ||
  parsedUrl.hostname === '127.0.0.1' ||
  parsedUrl.hostname === '::1';
const isManagedPooler =
  parsedUrl.hostname.endsWith('.supabase.com') || parsedUrl.hostname.endsWith('.supabase.co');
const sslMode = parsedUrl.searchParams.get('sslmode')?.toLowerCase();
parsedUrl.searchParams.delete('sslmode');

const strictCa =
  sslMode === 'verify-full' ||
  sslMode === 'verify-ca' ||
  (!isManagedPooler && sslMode !== 'no-verify' && sslMode !== 'require');

const pool = new Pool({
  connectionString: parsedUrl.toString(),
  max: 2,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 10_000,
  ssl:
    sslMode === 'disable' || (isLocalHost && !sslMode)
      ? false
      : { rejectUnauthorized: strictCa },
});

async function run() {
  if (!fs.existsSync(migrationsDir)) {
    console.log('No migrations directory found.');
    return;
  }

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
    `);

    for (const file of files) {
      const already = await client.query('SELECT 1 FROM schema_migrations WHERE id = $1', [file]);
      if (already.rowCount && already.rowCount > 0) {
        console.log(`Skipping already applied migration: ${file}`);
        continue;
      }

      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (id) VALUES ($1)', [file]);
        await client.query('COMMIT');
        console.log(`Applied migration: ${file}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    client.release();
    await pool.end();
  }
}

run().catch((err) => {
  console.error('Migration failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
