import { describe, expect, test, beforeAll, afterAll, beforeEach } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { runWorkerOnce } from './worker.ts';
import { loadConfig } from './config.ts';
import { PGliteTestPool, asPgPool } from './test-pool.ts';

let pg: PGlite;
let testPool: PGliteTestPool;
let config: ReturnType<typeof loadConfig>;

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  const sql = await Bun.file(new URL('../../../migrations/0001_init.sql', import.meta.url)).text();
  await pg.exec(sql);

  testPool = new PGliteTestPool(pg);
  config = loadConfig({
    DATABASE_URL: 'postgres://unused',
    NODE_ENV: 'test',
    ADMIN_API_KEY: 'test-admin-key',
    OUTBOX_WEBHOOK_URL: 'http://localhost:9999/webhook',
    OUTBOX_SECRET: 'test-secret',
  } as NodeJS.ProcessEnv);
});

afterAll(async () => {
  await testPool.end();
});

async function ensureAppTenant(appId: string, tenantId: string) {
  await testPool.query(`INSERT INTO apps (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [appId, 'Test App']);
  await testPool.query(`INSERT INTO tenants (id, app_id, name) VALUES ($1, $2, $3) ON CONFLICT (app_id, id) DO NOTHING`, [tenantId, appId, 'Test Tenant']);
}

function seedWebhookEvent(appId: string, tenantId: string, status: 'RECEIVED' | 'PENDING' | 'FAILED' = 'RECEIVED', attempts = 0, nextRetry?: string) {
  const id = `wh_${Math.random().toString(36).slice(2)}`;
  return testPool.query(
    `INSERT INTO webhook_events (id, app_id, tenant_id, provider, provider_event_id, payload_sha256, payload_json, signature_valid, status, attempts, next_retry_at, last_error, updated_at, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NULL,now(),now())`,
    [id, appId, tenantId, 'midtrans', 'evt-1', 'sha256', '{}', true, status, attempts, nextRetry ?? new Date(Date.now() - 60_000).toISOString()],
  );
}

function seedOutboxEvent(appId: string, tenantId: string, status: 'PENDING' | 'FAILED' = 'PENDING', attempts = 0, nextRetry?: string) {
  const id = `ob_${Math.random().toString(36).slice(2)}`;
  return testPool.query(
    `INSERT INTO webhook_outbox (id, app_id, tenant_id, event_type, payload_json, status, attempts, next_retry_at, last_error, updated_at, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,now(),now())`,
    [id, appId, tenantId, 'payment_intent.succeeded', '{}', status, attempts, nextRetry ?? new Date(Date.now() - 60_000).toISOString()],
  );
}

describe('worker outbox retry + DLQ', () => {
  const APP = 'app-test';
  const TENANT = 'tenant-test';

  beforeEach(async () => {
    await testPool.query('DELETE FROM webhook_events');
    await testPool.query('DELETE FROM webhook_outbox');
    await ensureAppTenant(APP, TENANT);
  });

  test('webhook_events: FAILED event is retried and marked PROCESSED', async () => {
    await seedWebhookEvent(APP, TENANT, 'FAILED', 1);
    const result = await runWorkerOnce({ pool: asPgPool(testPool), config, pollIntervalMs: 1, maxRetries: 5 });
    expect(result.processed).toBeGreaterThan(0);
    const rows = await testPool.query('SELECT status FROM webhook_events WHERE app_id = $1 AND tenant_id = $2', [APP, TENANT]);
    expect(rows.rows.length).toBeGreaterThan(0);
    expect(rows.rows[0]!.status).toBe('PROCESSED');
  });

  test('webhook_outbox: failed delivery increments attempts and sets next_retry_at', async () => {
    await seedOutboxEvent(APP, TENANT, 'FAILED', 1);
    const result = await runWorkerOnce({ pool: asPgPool(testPool), config, pollIntervalMs: 1, maxRetries: 5 });
    expect(result.failed).toBeGreaterThan(0);
    const rows = await testPool.query('SELECT attempts, status FROM webhook_outbox WHERE app_id = $1 AND tenant_id = $2', [APP, TENANT]);
    expect(rows.rows.length).toBeGreaterThan(0);
    expect(rows.rows[0]!.attempts).toBe(2);
    expect(rows.rows[0]!.status).toBe('FAILED');
    expect(rows.rows[0]!.next_retry_at).not.toBeNull();
  });

  test('webhook_outbox: max retries moves to DLQ', async () => {
    await seedOutboxEvent(APP, TENANT, 'FAILED', 5);
    const result = await runWorkerOnce({ pool: asPgPool(testPool), config, pollIntervalMs: 1, maxRetries: 5 });
    const rows = await testPool.query('SELECT status FROM webhook_outbox WHERE app_id = $1 AND tenant_id = $2', [APP, TENANT]);
    expect(rows.rows.length).toBeGreaterThan(0);
    expect(rows.rows[0]!.status).toBe('DLQ');
  });

  test('exponential backoff increases delay', async () => {
    const APP2 = APP + '2';
    const TENANT2 = TENANT + '2';
    await ensureAppTenant(APP2, TENANT2);
    await seedOutboxEvent(APP, TENANT, 'FAILED', 1);
    await runWorkerOnce({ pool: asPgPool(testPool), config, pollIntervalMs: 1, maxRetries: 5 });
    const r1 = await testPool.query<{ next_retry_at: string }>('SELECT next_retry_at FROM webhook_outbox WHERE app_id = $1', [APP]);
    const t1 = new Date(r1.rows[0]!.next_retry_at).getTime();

    await seedOutboxEvent(APP2, TENANT2, 'FAILED', 2);
    await runWorkerOnce({ pool: asPgPool(testPool), config, pollIntervalMs: 1, maxRetries: 5 });
    const r2 = await testPool.query<{ next_retry_at: string }>('SELECT next_retry_at FROM webhook_outbox WHERE app_id = $1', [APP2]);
    const t2 = new Date(r2.rows[0]!.next_retry_at).getTime();

    expect(t2 - t1).toBeGreaterThan(1000);
  });
});