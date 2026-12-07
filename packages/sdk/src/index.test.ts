import { describe, expect, test, beforeAll, afterAll, beforeEach } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { PgStore } from '../../api/src/pg-store.ts';
import { loadConfig } from '../../api/src/config.ts';
import { buildServer } from '../../api/src/server.ts';
import { MwPayClient } from './index.ts';
import { PGliteTestPool, asPgPool } from '../../api/src/test-pool.ts';
import { topUp } from '../../ledger/src/ledger.ts';
import { createHash, randomUUID } from 'node:crypto';

let pg: PGlite;
let testPool: PGliteTestPool;
let store: PgStore;
let config: ReturnType<typeof loadConfig>;
let server: Awaited<ReturnType<typeof buildServer>>;
let baseUrl: string;
let token: string;

const APP = 'app-calo';
const TENANT = 'tenant-calo';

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
  await server.listen({ port: 0, host: '127.0.0.1' });

  const address = server.server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind to a port');
  baseUrl = `http://127.0.0.1:${address.port}`;

  const rawToken = `mwp_${randomUUID().replace(/-/g, '')}`;
  token = rawToken;
  const tokenSha256 = createHash('sha256').update(rawToken).digest('hex');
  await testPool.query(
    `INSERT INTO apps (id, name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`,
    [APP, 'Test App'],
  );
  await testPool.query(
    `INSERT INTO tenants (id, app_id, name) VALUES ($1, $2, $3) ON CONFLICT (app_id, id) DO UPDATE SET name = EXCLUDED.name`,
    [TENANT, APP, 'Test Tenant'],
  );
  await store.seedTenantAccounts(APP, TENANT);
  await testPool.query(
    `INSERT INTO service_credentials (id, app_id, tenant_id, name, token_sha256, scopes)
     VALUES ($1, $2, $3, $4, $5, ARRAY['read','write'])
     ON CONFLICT (token_sha256) DO UPDATE SET name = EXCLUDED.name, revoked_at = NULL`,
    [`cred_${randomUUID()}`, APP, TENANT, 'test-cred', tokenSha256],
  );
});

afterAll(async () => {
  await server.close();
  await testPool.end();
});

describe('MwPayClient SDK', () => {
  let client: MwPayClient;

  beforeAll(() => {
    client = new MwPayClient({ baseUrl, token });
  });

  beforeEach(async () => {
    await testPool.query('DELETE FROM journal_lines');
    await testPool.query('DELETE FROM journal_entries');
    await testPool.query('DELETE FROM payment_intents');
    await testPool.query('DELETE FROM holds');
    await testPool.query('DELETE FROM customers');
    await testPool.query('DELETE FROM accounts WHERE NOT is_system');
  });

  test('createCustomer returns customer with id', async () => {
    const customer = await client.createCustomer({ externalRef: 'sdk-cust-1', email: 'sdk@test.com' });
    expect(customer.id).toBeDefined();
    expect(customer.externalRef).toBe('sdk-cust-1');
    expect(customer.email).toBe('sdk@test.com');
  });

  test('getBalance returns zero balance for new customer', async () => {
    const customer = await client.createCustomer({ externalRef: 'sdk-cust-2' });
    const balance = await client.getBalance(customer.id);
    expect(balance.customerId).toBe(customer.id);
    expect(balance.cashMinor).toBe('0');
    expect(balance.promoMinor).toBe('0');
    expect(balance.heldMinor).toBe('0');
    expect(balance.availableMinor).toBe('0');
    expect(balance.currency).toBe('IDR');
  });

  test('createHold rejects insufficient funds', async () => {
    const customer = await client.createCustomer({ externalRef: 'sdk-cust-3' });
    await expect(client.createHold({ customerId: customer.id, requestId: 'req-sdk-1', amountMinor: 1_000_000n }, { idempotencyKey: 'hold:req-sdk-1' }))
      .rejects.toBeInstanceOf(Error);
  });

  test('createHold succeeds after top-up via API (via client createHold path)', async () => {
    const customer = await client.createCustomer({ externalRef: 'sdk-cust-4' });
    await topUp(store, {
      appId: APP, tenantId: TENANT, customerId: customer.id,
      amountMinor: 10_000_000n, idempotencyKey: `topup:sdk-4`,
    });
    const hold = await client.createHold({ customerId: customer.id, requestId: 'req-sdk-2', amountMinor: 1_000_000n }, { idempotencyKey: 'hold:req-sdk-2' });
    expect(hold.id).toBeDefined();
    expect(hold.status).toBe('HELD');
  });

  test('voidHold releases reservation', async () => {
    const customer = await client.createCustomer({ externalRef: 'sdk-cust-5' });
    await topUp(store, {
      appId: APP, tenantId: TENANT, customerId: customer.id,
      amountMinor: 10_000_000n, idempotencyKey: `topup:sdk-5`,
    });
    const hold = await client.createHold({ customerId: customer.id, requestId: 'req-sdk-3', amountMinor: 1_000_000n }, { idempotencyKey: 'hold:req-sdk-3' });
    const voided = await client.voidHold(hold.id, { idempotencyKey: 'void:req-sdk-3' });
    expect(voided.holdId).toBe(hold.id);
    expect(voided.status).toBe('VOID');
  });

  test('MwPayError surfaces status and code', async () => {
    const badClient = new MwPayClient({ baseUrl, token: 'bad-token' });
    await expect(badClient.createCustomer({ externalRef: 'x' }))
      .rejects.toMatchObject({ status: 401, code: 'invalid service credential' });
  });
});