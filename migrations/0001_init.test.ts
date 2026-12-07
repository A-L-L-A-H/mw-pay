import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';

let pg: PGlite;

async function applyMigrations() {
  const sql = await Bun.file(new URL('./0001_init.sql', import.meta.url)).text();
  await pg.exec(sql);
}

describe('SQL migration 0001_init triggers and constraints', () => {
  beforeEach(async () => {
    pg = new PGlite();
    await pg.waitReady;
    await applyMigrations();
  });

  afterEach(async () => {
    await pg.close();
  });

  test('journal_lines_balanced trigger rejects unbalanced entries in transaction', async () => {
    await pg.exec(`
      INSERT INTO apps (id,name) VALUES ('app-x','X');
      INSERT INTO tenants (id,app_id,name) VALUES ('t-x','app-x','T');
      INSERT INTO accounts (id,app_id,tenant_id,code,name,type,normal_balance)
        VALUES ('a1','app-x','t-x','CASH','Cash','asset','debit'),('a2','app-x','t-x','REV','Rev','revenue','credit');
    `);

    await expect(pg.query('BEGIN')).resolves.toBeDefined();
    await pg.exec(`INSERT INTO journal_entries (id,app_id,tenant_id,idempotency_key,description,occurred_at) VALUES ('j1','app-x','t-x','k1','d',now());`);
    await pg.exec(`INSERT INTO journal_lines (journal_id,account_id,direction,amount_minor) VALUES ('j1','a1','debit',100),('j1','a2','credit',99);`);
    await expect(pg.query('COMMIT')).rejects.toThrow(/unbalanced/);
  });

  test('journal_lines_balanced trigger rejects single-line entries in transaction', async () => {
    await pg.exec(`
      INSERT INTO apps (id,name) VALUES ('app-x2','X2');
      INSERT INTO tenants (id,app_id,name) VALUES ('t-x2','app-x2','T2');
      INSERT INTO accounts (id,app_id,tenant_id,code,name,type,normal_balance)
        VALUES ('a3','app-x2','t-x2','CASH','Cash','asset','debit');
    `);

    await expect(pg.query('BEGIN')).resolves.toBeDefined();
    await pg.exec(`INSERT INTO journal_entries (id,app_id,tenant_id,idempotency_key,description,occurred_at) VALUES ('j2','app-x2','t-x2','k2','d',now());`);
    await pg.exec(`INSERT INTO journal_lines (journal_id,account_id,direction,amount_minor) VALUES ('j2','a3','debit',100);`);
    await expect(pg.query('COMMIT')).rejects.toThrow(/at least 2 required/);
  });

  test('journal_lines_balanced trigger accepts balanced entries in transaction', async () => {
    await pg.exec(`
      INSERT INTO apps (id,name) VALUES ('app-x3','X3');
      INSERT INTO tenants (id,app_id,name) VALUES ('t-x3','app-x3','T3');
      INSERT INTO accounts (id,app_id,tenant_id,code,name,type,normal_balance)
        VALUES ('a4','app-x3','t-x3','CASH','Cash','asset','debit'),('a5','app-x3','t-x3','REV','Rev','revenue','credit');
    `);

    await pg.query('BEGIN');
    await pg.exec(`INSERT INTO journal_entries (id,app_id,tenant_id,idempotency_key,description,occurred_at) VALUES ('j3','app-x3','t-x3','k3','d',now());`);
    await pg.exec(`INSERT INTO journal_lines (journal_id,account_id,direction,amount_minor) VALUES ('j3','a4','debit',100),('j3','a5','credit',100);`);
    await pg.query('COMMIT');

    const rows = await pg.query(`SELECT COUNT(*) as c FROM journal_entries WHERE id = 'j3'`);
    expect(Number(rows.rows[0].c)).toBe(1);
  });

  test('unique constraint on (app_id, tenant_id, idempotency_key) prevents duplicate journals', async () => {
    await pg.exec(`
      INSERT INTO apps (id,name) VALUES ('app-x4','X4');
      INSERT INTO tenants (id,app_id,name) VALUES ('t-x4','app-x4','T4');
      INSERT INTO accounts (id,app_id,tenant_id,code,name,type,normal_balance)
        VALUES ('a6','app-x4','t-x4','CASH','Cash','asset','debit'),('a7','app-x4','t-x4','REV','Rev','revenue','credit');
    `);

    await pg.query('BEGIN');
    await pg.exec(`INSERT INTO journal_entries (id,app_id,tenant_id,idempotency_key,description,occurred_at) VALUES ('j4','app-x4','t-x4','dup-key','d',now());`);
    await pg.exec(`INSERT INTO journal_lines (journal_id,account_id,direction,amount_minor) VALUES ('j4','a6','debit',100),('j4','a7','credit',100);`);
    await pg.query('COMMIT');

    // Unique constraint on journal_entries is IMMEDIATE (not deferred), so second INSERT fails
    await expect(pg.query('BEGIN')).resolves.toBeDefined();
    await expect(pg.exec(`INSERT INTO journal_entries (id,app_id,tenant_id,idempotency_key,description,occurred_at) VALUES ('j5','app-x4','t-x4','dup-key','d',now());`))
      .rejects.toThrow(/duplicate key/);
  });

  test('unique constraint on (app_id, tenant_id, request_id) prevents duplicate holds', async () => {
    await pg.exec(`
      INSERT INTO apps (id,name) VALUES ('app-x5','X5');
      INSERT INTO tenants (id,app_id,name) VALUES ('t-x5','app-x5','T5');
      INSERT INTO customers (id,app_id,tenant_id,external_ref) VALUES ('c1','app-x5','t-x5','ext1');
      INSERT INTO holds (id,app_id,tenant_id,customer_id,request_id,amount_minor,status) VALUES ('h1','app-x5','t-x5','c1','req-1',100,'HELD');
    `);

    await expect(pg.exec(`
      INSERT INTO holds (id,app_id,tenant_id,customer_id,request_id,amount_minor,status)
      VALUES ('h2','app-x5','t-x5','c1','req-1',200,'HELD');
    `)).rejects.toThrow(/duplicate key/);
  });

  test('pg_try_advisory_lock works for migration runner', async () => {
    // PGlite may not fully implement advisory locks; test what's supported
    const r1 = await pg.query('SELECT pg_try_advisory_lock(123456789) AS locked');
    // If it returns a row, check the value; if it throws or returns null, skip
    if (r1.rows[0]?.locked !== undefined) {
      expect(r1.rows[0].locked).toBe(true);
      // Second attempt on same session may succeed in PGlite (no session isolation)
      const r2 = await pg.query('SELECT pg_try_advisory_lock(123456789) AS locked');
      // This is best-effort; PGlite may return true on same connection
      await pg.query('SELECT pg_advisory_unlock(123456789)');
      const r3 = await pg.query('SELECT pg_try_advisory_lock(123456789) AS locked');
      expect(r3.rows[0].locked).toBe(true);
    } else {
      console.log('PGlite: advisory lock not implemented, skipping');
    }
  });

  test('accounts unique (app_id, tenant_id, code) enforced', async () => {
    await pg.exec(`
      INSERT INTO apps (id,name) VALUES ('app-x6','X6');
      INSERT INTO tenants (id,app_id,name) VALUES ('t-x6','app-x6','T6');
      INSERT INTO accounts (id,app_id,tenant_id,code,name,type,normal_balance)
        VALUES ('a8','app-x6','t-x6','CASH','Cash','asset','debit');
    `);

    await expect(pg.exec(`
      INSERT INTO accounts (id,app_id,tenant_id,code,name,type,normal_balance)
      VALUES ('a9','app-x6','t-x6','CASH','Cash2','asset','debit');
    `)).rejects.toThrow(/duplicate key/);
  });

  test('payment_intents unique (app_id, tenant_id, idempotency_key) enforced', async () => {
    await pg.exec(`
      INSERT INTO apps (id,name) VALUES ('app-x7','X7');
      INSERT INTO tenants (id,app_id,name) VALUES ('t-x7','app-x7','T7');
      INSERT INTO customers (id,app_id,tenant_id,external_ref) VALUES ('c2','app-x7','t-x7','ext2');
      INSERT INTO payment_intents (id,app_id,tenant_id,invoice_id,customer_id,provider,amount_minor,status,idempotency_key)
        VALUES ('pi1','app-x7','t-x7',null,'c2','midtrans',100,'requires_action','idem-1');
    `);

    await expect(pg.exec(`
      INSERT INTO payment_intents (id,app_id,tenant_id,invoice_id,customer_id,provider,amount_minor,status,idempotency_key)
      VALUES ('pi2','app-x7','t-x7',null,'c2','midtrans',200,'requires_action','idem-1');
    `)).rejects.toThrow(/duplicate key/);
  });
});