import { Pool } from 'pg';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Applies pending migrations under an advisory lock. Safe to run on every boot. */
export async function runMigrations(databaseUrl: string): Promise<void> {
  const pool = new Pool({ connectionString: databaseUrl, max: 5 });

  // Wait for database to be ready with retries
  for (let i = 0; i < 30; i++) {
    try {
      await pool.query('SELECT 1');
      console.log('migrate: database connection established');
      break;
    } catch (error) {
      if (i === 29) {
        console.error('migrate: database not ready after 30s:', error);
        throw new Error('Database not ready after 30s');
      }
      console.log(`migrate: waiting for database (${i + 1}/30)...`);
      await new Promise(r => setTimeout(r, 1000));
    }
  }

  try {
    const lock = await pool.query('SELECT pg_try_advisory_lock(123456789) AS locked');
    if (!(lock.rows[0] as { locked: boolean }).locked) {
      console.log('migrate: another instance holds the lock, skipping');
      return;
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id SERIAL PRIMARY KEY,
        filename TEXT NOT NULL UNIQUE,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const migrationsDir = fileURLToPath(new URL('../../../migrations', import.meta.url));
    const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();

    for (const filename of files) {
      const applied = await pool.query('SELECT 1 FROM schema_migrations WHERE filename = $1', [filename]);
      if (applied.rowCount && applied.rowCount > 0) continue;
      console.log(`migrate: applying ${filename}`);
      await pool.query('BEGIN');
      try {
        const sql = readFileSync(fileURLToPath(new URL(`../../../migrations/${filename}`, import.meta.url)), 'utf8');
        await pool.query(sql);
        await pool.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
        await pool.query('COMMIT');
        console.log(`migrate: applied ${filename}`);
      } catch (error) {
        await pool.query('ROLLBACK');
        throw error;
      }
    }
    console.log('migrate: up to date');
  } finally {
    await pool.query('SELECT pg_advisory_unlock(123456789)').catch(() => undefined);
    await pool.end();
  }
}
