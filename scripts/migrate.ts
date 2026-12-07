import { Pool } from 'pg';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../packages/api/src/config.ts';

async function main() {
  const config = loadConfig();
  const pool = new Pool({ connectionString: config.databaseUrl, max: 5 });

  try {
    const lock = await pool.query('SELECT pg_try_advisory_lock(123456789) AS locked');
    if (!(lock.rows[0] as { locked: boolean }).locked) {
      throw new Error('Another migration is running');
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id SERIAL PRIMARY KEY,
        filename TEXT NOT NULL UNIQUE,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const migrationsDir = fileURLToPath(new URL('../migrations', import.meta.url));
    const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();

    for (const filename of files) {
      const applied = await pool.query('SELECT 1 FROM schema_migrations WHERE filename = $1', [filename]);
      if (applied.rowCount && applied.rowCount > 0) {
        console.log(`SKIP ${filename}`);
        continue;
      }
      console.log(`APPLY ${filename}`);
      await pool.query('BEGIN');
      try {
        await pool.query(readFileSync(new URL(`../migrations/${filename}`, import.meta.url), 'utf8'));
        await pool.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
        await pool.query('COMMIT');
      } catch (error) {
        await pool.query('ROLLBACK');
        throw error;
      }
    }
    console.log('All migrations applied');
  } finally {
    await pool.query('SELECT pg_advisory_unlock(123456789)');
    await pool.end();
  }
}

main().catch((error) => {
  console.error('Migration failed:', error);
  process.exit(1);
});