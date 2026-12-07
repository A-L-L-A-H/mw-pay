import { describe, expect, test, beforeAll, afterAll, beforeEach } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { PgStore } from './pg-store.ts';
import { loadConfig } from './config.ts';
import { buildServer } from './server.ts';
import { PGliteTestPool, asPgPool } from './test-pool.ts';
import { topUp } from '../../ledger/src/ledger.ts';
import { createHash, randomUUID } from 'node:crypto';

let pg: PGlite;
let testPool: PGliteTestPool;
let store: PgStore;
let config: ReturnType<typeof loadConfig>;
let server: Awaited<ReturnType<typeof buildServer>>;

async function createTestConfig() {
  const c = loadConfig({
    DATABASE_URL: 'postgres://unused',
    NODE_ENV: 'test',
    ADMIN_API_KEY: 'test-admin-key',
    MIDTRANS_CLIENT_KEY: 'test-client',
    MIDTRANS_SERVER_KEY: 'test-server',
    MIDTRANS_SIGNATURE_SECRET_KEY: 'test-secret',
  } as NodeJS.ProcessEnv);
  return c;
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  const sql = await Bun.file(new URL('../../../migrations/0001_init.sql', import.meta.url)).text();
  await pg.exec(sql);

  testPool = new PGliteTestPool(pg);
  config = await createTestConfig();
  store = new PgStore(asPgPool(testPool));
  server = await buildServer({ store, config });
  await server.ready();
});

afterAll(async () => {
  await server.close();
  await testPool.end();
});

function adminHeaders() {
  return { 'x-admin-key': 'test-admin-key' };
}

async function provisionTenant(appId: string, tenantId: string): Promise<string> {
  const rawToken = `mwp_${randomUUID().replace(/-/g, '')}`;
  const tokenSha256 = createHash('sha256').update(rawToken).digest('hex');
  await testPool.query(
    `INSERT INTO apps (id, name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`,
    [appId, 'Test App'],
  );
  await testPool.query(
    `INSERT INTO tenants (id, app_id, name) VALUES ($1, $2, $3) ON CONFLICT (app_id, id) DO UPDATE SET name = EXCLUDED.name`,
    [tenantId, appId, 'Test Tenant'],
  );
  await store.seedTenantAccounts(appId, tenantId);
  await testPool.query(
    `INSERT INTO service_credentials (id, app_id, tenant_id, name, token_sha256, scopes)
     VALUES ($1, $2, $3, $4, $5, ARRAY['read','write'])
     ON CONFLICT (token_sha256) DO UPDATE SET name = EXCLUDED.name, revoked_at = NULL`,
    [`cred_${randomUUID()}`, appId, tenantId, 'test-cred', tokenSha256],
  );
  return rawToken;
}

describe('server API', () => {
  const APP = 'app-calo';
  const TENANT = 'tenant-calo';

  beforeEach(async () => {
    await testPool.query('DELETE FROM journal_lines');
    await testPool.query('DELETE FROM journal_entries');
    await testPool.query('DELETE FROM payment_intents');
    await testPool.query('DELETE FROM holds');
    await testPool.query('DELETE FROM customers');
    await testPool.query('DELETE FROM accounts');
    await testPool.query('DELETE FROM service_credentials');
    await testPool.query('DELETE FROM tenants');
    await testPool.query('DELETE FROM apps');
  });

  test('health endpoint returns ok', async () => {
    const res = await server.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  test('admin tenant provisioning returns raw token once', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/v1/admin/tenants',
      headers: adminHeaders(),
      payload: { appId: APP, tenantId: TENANT, tenantName: 'Calo', credentialName: 'calo-key' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { token: string };
    expect(body.token).toBeDefined();
    expect(body.token.length).toBeGreaterThan(8);
  });

  test('customer create and balance', async () => {
    const token = await provisionTenant(APP, TENANT);
    const create = await server.inject({
      method: 'POST',
      url: '/v1/customers',
      headers: { authorization: `Bearer ${token}` },
      payload: { externalRef: 'cust-1', email: 'test@example.com' },
    });
    expect(create.statusCode).toBe(200);
    const customer = create.json() as { id: string };
    expect(customer.id).toBeDefined();

    const bal = await server.inject({
      method: 'GET',
      url: `/v1/customers/${customer.id}/balance`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(bal.statusCode).toBe(200);
    const balance = bal.json();
    expect(balance.cashMinor).toBe('0');
    expect(balance.promoMinor).toBe('0');
    expect(balance.heldMinor).toBe('0');
    expect(balance.availableMinor).toBe('0');
    expect(balance.currency).toBe('IDR');
  });

  test('hold guard rejects insufficient funds', async () => {
    const token = await provisionTenant(APP, TENANT);
    const create = await server.inject({
      method: 'POST',
      url: '/v1/customers',
      headers: { authorization: `Bearer ${token}` },
      payload: { externalRef: 'cust-2' },
    });
    const customer = create.json() as { id: string };

    const hold = await server.inject({
      method: 'POST',
      url: '/v1/holds',
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'idem-hold-test-1' },
      payload: { customerId: customer.id, requestId: 'req-1', amountMinor: '1000000' },
    });
    expect(hold.statusCode).toBe(409);
    const err = hold.json() as { error: string };
    expect(err.error).toBe('INSUFFICIENT_FUNDS');
  });

  test('hold routes reject missing Idempotency-Key (INV-04)', async () => {
    const token = await provisionTenant(APP, TENANT);
    const create = await server.inject({
      method: 'POST',
      url: '/v1/customers',
      headers: { authorization: `Bearer ${token}` },
      payload: { externalRef: 'cust-idem' },
    });
    const customer = create.json() as { id: string };

    const hold = await server.inject({
      method: 'POST',
      url: '/v1/holds',
      headers: { authorization: `Bearer ${token}` },
      payload: { customerId: customer.id, requestId: 'idem-missing', amountMinor: '1000000' },
    });
    expect(hold.statusCode).toBe(400);
    expect((hold.json() as { error: string }).error).toBe('Idempotency-Key header is required');
  });

  test('promo grant admin route posts PROMO_FUND to USER_PROMO and is idempotent', async () => {
    const token = await provisionTenant(APP, TENANT);
    const create = await server.inject({
      method: 'POST',
      url: '/v1/customers',
      headers: { authorization: `Bearer ${token}` },
      payload: { externalRef: 'cust-promo' },
    });
    const customer = create.json() as { id: string };

    const grant = await server.inject({
      method: 'POST',
      url: '/v1/admin/promo-grants',
      headers: { ...adminHeaders(), 'idempotency-key': 'promo-grant-1' },
      payload: { appId: APP, tenantId: TENANT, customerId: customer.id, amountMinor: '5000000' },
    });
    expect(grant.statusCode).toBe(200);
    const first = grant.json() as { journalId: string; replayed: boolean };
    expect(first.journalId).toBeDefined();
    expect(first.replayed).toBe(false);

    const balance = await server.inject({
      method: 'GET',
      url: `/v1/customers/${customer.id}/balance`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect((balance.json() as { promoMinor: string }).promoMinor).toBe('5000000');

    const replay = await server.inject({
      method: 'POST',
      url: '/v1/admin/promo-grants',
      headers: { ...adminHeaders(), 'idempotency-key': 'promo-grant-1' },
      payload: { appId: APP, tenantId: TENANT, customerId: customer.id, amountMinor: '5000000' },
    });
    expect(replay.statusCode).toBe(200);
    expect((replay.json() as { replayed: boolean }).replayed).toBe(true);
  });

  test('payment intent requires idempotency key', async () => {
    const token = await provisionTenant(APP, TENANT);
    const create = await server.inject({
      method: 'POST',
      url: '/v1/customers',
      headers: { authorization: `Bearer ${token}` },
      payload: { externalRef: 'cust-3' },
    });
    const customer = create.json() as { id: string };

    const noKey = await server.inject({
      method: 'POST',
      url: '/v1/payment-intents',
      headers: { authorization: `Bearer ${token}` },
      payload: { customerId: customer.id, amountMinor: '1000000' },
    });
    expect(noKey.statusCode).toBe(400);
    const err = noKey.json() as { error: string };
    expect(err.error).toBe('Idempotency-Key header is required');
  });

  test('holds idempotent on duplicate requestId', async () => {
    const token = await provisionTenant(APP, TENANT);
    const create = await server.inject({
      method: 'POST',
      url: '/v1/customers',
      headers: { authorization: `Bearer ${token}` },
      payload: { externalRef: 'cust-4' },
    });
    const customer = create.json() as { id: string };
    await topUp(store, {
      appId: APP,
      tenantId: TENANT,
      customerId: customer.id,
      amountMinor: 10_000_000n,
      idempotencyKey: `topup:${customer.id}`,
    });

    const first = await server.inject({
      method: 'POST',
      url: '/v1/holds',
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'idem-hold-test-1' },
      payload: { customerId: customer.id, requestId: 'dup-req', amountMinor: '1000000' },
    });
    expect(first.statusCode).toBe(200);
    const hold1 = first.json() as { id: string; replayed: boolean };
    expect(hold1.replayed).toBe(false);

    const second = await server.inject({
      method: 'POST',
      url: '/v1/holds',
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'idem-hold-test-1' },
      payload: { customerId: customer.id, requestId: 'dup-req', amountMinor: '1000000' },
    });
    expect(second.statusCode).toBe(200);
    const hold2 = second.json() as { id: string; replayed: boolean };
    expect(hold2.id).toBe(hold1.id);
    expect(hold2.replayed).toBe(true);
  });

  test('Midtrans webhook rejects invalid signature', async () => {
    const token = await provisionTenant(APP, TENANT);
    const create = await server.inject({
      method: 'POST',
      url: '/v1/customers',
      headers: { authorization: `Bearer ${token}` },
      payload: { externalRef: 'cust-5' },
    });
    const customer = create.json() as { id: string };
    const intent = await server.inject({
      method: 'POST',
      url: '/v1/payment-intents',
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'idem-webhook-1' },
      payload: { customerId: customer.id, amountMinor: '1000000' },
    });
    const pi = intent.json() as { id: string };

    const badSig = await server.inject({
      method: 'POST',
      url: '/v1/webhooks/midtrans',
      payload: {
        order_id: pi.id,
        status_code: '200',
        gross_amount: '1.00',
        signature_key: 'invalid',
        transaction_status: 'settlement',
      },
    });
    expect(badSig.statusCode).toBe(400);
    const err = badSig.json() as { error: string };
    expect(err.error).toBe('invalid Midtrans signature');
  });
});