import { Pool } from 'pg';
import { loadConfig } from './config.ts';
import { PgStore } from './pg-store.ts';
import { buildServer } from './server.ts';
import { MidtransClient } from '../../gateway/src/midtrans.ts';
import { runMigrations } from './migrate.ts';
import { startWorkerLoop } from './worker.ts';

async function main() {
  const config = loadConfig();
  const pool = new Pool({ connectionString: config.databaseUrl, max: 20 });
  const store = new PgStore(pool);
  const midtrans = config.midtrans ? new MidtransClient(config.midtrans) : undefined;

  if (config.autoMigrate) {
    await runMigrations(config.databaseUrl);
  }

  const app = buildServer({ store, config, midtrans });

  const shutdown = async () => {
    await app.close();
    await pool.end();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.listen({ port: config.port, host: '0.0.0.0' });
  console.log(`mw-pay API listening on :${config.port}`);

  if (config.outboxWebhookUrl) {
    void startWorkerLoop({ pool, config, pollIntervalMs: 15_000, maxRetries: 5 });
    console.log('mw-pay outbox worker started');
  }
}

main().catch((err) => {
  console.error('Failed to start mw-pay API:', err);
  process.exit(1);
});