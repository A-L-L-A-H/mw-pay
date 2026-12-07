import { createHash, randomUUID } from 'node:crypto';
import { Pool, type PoolClient, type QueryResultRow } from 'pg';
import type {
  Account,
  AccountType,
  Direction,
  Hold,
  HoldStatus,
  JournalEntry,
  LedgerStore,
} from '../../ledger/src/ledger.ts';

export interface CustomerRow {
  id: string;
  appId: string;
  tenantId: string;
  externalRef: string;
  email: string | null;
  createdAt: string;
}

export interface InvoiceRow {
  id: string;
  appId: string;
  tenantId: string;
  number: string;
  customerId: string;
  status: 'draft' | 'open' | 'paid' | 'void' | 'refunded';
  totalMinor: bigint;
  dueAt: string | null;
  createdAt: string;
}

export interface PaymentIntentRow {
  id: string;
  appId: string;
  tenantId: string;
  invoiceId: string | null;
  customerId: string;
  provider: string;
  amountMinor: bigint;
  status: 'requires_action' | 'processing' | 'succeeded' | 'failed' | 'canceled';
  providerOrderId: string | null;
  createdAt: string;
}

export interface CredentialRow {
  appId: string;
  tenantId: string;
  scopes: string[];
}

interface AccountRow extends QueryResultRow {
  id: string;
  app_id: string;
  tenant_id: string;
  code: string;
  type: AccountType;
  normal_balance: Direction;
  currency: string;
}

interface JournalRow extends QueryResultRow {
  id: string;
  app_id: string;
  tenant_id: string;
  idempotency_key: string;
  description: string;
  occurred_at: Date | string;
  reverses_journal_id: string | null;
  metadata_json: Record<string, unknown> | null;
  created_at: Date | string;
}

interface LineRow extends QueryResultRow {
  account_id: string;
  direction: Direction;
  amount_minor: string;
}

interface HoldRow extends QueryResultRow {
  id: string;
  app_id: string;
  tenant_id: string;
  customer_id: string;
  request_id: string;
  amount_minor: string;
  status: HoldStatus;
  created_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toAccount(row: AccountRow): Account {
  return {
    id: row.id,
    appId: row.app_id,
    tenantId: row.tenant_id,
    code: row.code,
    type: row.type,
    normalBalance: row.normal_balance,
    currency: row.currency,
  };
}

function toHold(row: HoldRow): Hold {
  return {
    id: row.id,
    appId: row.app_id,
    tenantId: row.tenant_id,
    customerId: row.customer_id,
    requestId: row.request_id,
    amountMinor: BigInt(row.amount_minor),
    status: row.status,
    createdAt: iso(row.created_at),
  };
}

const SYSTEM_ACCOUNTS: readonly { code: string; name: string; type: AccountType; normalBalance: Direction }[] = [
  { code: 'CASH_GATEWAY', name: 'Gateway clearing', type: 'asset', normalBalance: 'debit' },
  { code: 'CASH_BANK', name: 'Bank clearing', type: 'asset', normalBalance: 'debit' },
  { code: 'PROMO_FUND', name: 'Promo fund', type: 'asset', normalBalance: 'debit' },
  { code: 'USER_CASH', name: 'Customer cash wallet', type: 'liability', normalBalance: 'credit' },
  { code: 'USER_PROMO', name: 'Customer promo wallet', type: 'liability', normalBalance: 'credit' },
  { code: 'REVENUE_USAGE', name: 'Usage revenue', type: 'revenue', normalBalance: 'credit' },
  { code: 'REVENUE_SUBSCRIPTION', name: 'Subscription revenue', type: 'revenue', normalBalance: 'credit' },
  { code: 'REFUND_PAYABLE', name: 'Refund payable', type: 'liability', normalBalance: 'credit' },
  { code: 'FEE_EXPENSE', name: 'Gateway fee expense', type: 'expense', normalBalance: 'debit' },
];

function deterministicAccountId(appId: string, tenantId: string, code: string): string {
  return `acc_${createHash('sha256').update(`${appId}|${tenantId}|${code}`).digest('hex').slice(0, 32)}`;
}

export class PgStore implements LedgerStore {
  constructor(readonly pool: Pool) {}

  async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async findCredentialByTokenHash(tokenSha256: string): Promise<CredentialRow | undefined> {
    const result = await this.pool.query(
      `SELECT app_id, tenant_id, scopes FROM service_credentials
       WHERE token_sha256 = $1 AND revoked_at IS NULL`,
      [tokenSha256],
    );
    const row = result.rows[0] as { app_id: string; tenant_id: string; scopes: string[] } | undefined;
    return row ? { appId: row.app_id, tenantId: row.tenant_id, scopes: row.scopes } : undefined;
  }

  // --- LedgerStore ---------------------------------------------------------

  async getAccount(appId: string, tenantId: string, accountId: string): Promise<Account | undefined> {
    const result = await this.pool.query(
      'SELECT * FROM accounts WHERE id = $1 AND app_id = $2 AND tenant_id = $3',
      [accountId, appId, tenantId],
    );
    const row = result.rows[0] as AccountRow | undefined;
    return row ? toAccount(row) : undefined;
  }

  async findAccountByCode(appId: string, tenantId: string, code: string): Promise<Account | undefined> {
    const result = await this.pool.query(
      'SELECT * FROM accounts WHERE app_id = $1 AND tenant_id = $2 AND code = $3',
      [appId, tenantId, code],
    );
    const row = result.rows[0] as AccountRow | undefined;
    return row ? toAccount(row) : undefined;
  }

  async findJournalByKey(appId: string, tenantId: string, key: string): Promise<JournalEntry | undefined> {
    const result = await this.pool.query(
      'SELECT * FROM journal_entries WHERE app_id = $1 AND tenant_id = $2 AND idempotency_key = $3',
      [appId, tenantId, key],
    );
    const row = result.rows[0] as JournalRow | undefined;
    if (!row) return undefined;
    const lines = await this.pool.query(
      'SELECT account_id, direction, amount_minor FROM journal_lines WHERE journal_id = $1 ORDER BY id',
      [row.id],
    );
    return {
      id: row.id,
      appId: row.app_id,
      tenantId: row.tenant_id,
      idempotencyKey: row.idempotency_key,
      description: row.description,
      occurredAt: iso(row.occurred_at),
      reversesJournalId: row.reverses_journal_id ?? undefined,
      metadata: row.metadata_json ?? {},
      lines: (lines.rows as LineRow[]).map((line) => ({
        accountId: line.account_id,
        direction: line.direction,
        amountMinor: BigInt(line.amount_minor),
      })),
      createdAt: iso(row.created_at),
    };
  }

  async insertJournal(entry: JournalEntry): Promise<void> {
    await this.transaction(async (client) => {
      const inserted = await client.query(
        `INSERT INTO journal_entries
           (id, app_id, tenant_id, idempotency_key, description, occurred_at, reverses_journal_id, metadata_json)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (app_id, tenant_id, idempotency_key) DO NOTHING`,
        [
          entry.id,
          entry.appId,
          entry.tenantId,
          entry.idempotencyKey,
          entry.description,
          entry.occurredAt,
          entry.reversesJournalId ?? null,
          JSON.stringify(entry.metadata),
        ],
      );
      if ((inserted.rowCount ?? 0) === 0) throw new Error('duplicate idempotency key');
      for (const line of entry.lines) {
        await client.query(
          'INSERT INTO journal_lines (journal_id, account_id, direction, amount_minor) VALUES ($1,$2,$3,$4)',
          [entry.id, line.accountId, line.direction, line.amountMinor.toString()],
        );
      }
    });
  }

  async rawBalanceMinor(appId: string, tenantId: string, accountId: string): Promise<bigint> {
    const result = await this.pool.query(
      `SELECT COALESCE(SUM(CASE WHEN l.direction = 'debit' THEN l.amount_minor ELSE -l.amount_minor END), 0) AS balance
       FROM journal_lines l
       JOIN journal_entries e ON e.id = l.journal_id
       WHERE e.app_id = $1 AND e.tenant_id = $2 AND l.account_id = $3`,
      [appId, tenantId, accountId],
    );
    const row = result.rows[0] as { balance: string } | undefined;
    return BigInt(row?.balance ?? '0');
  }

  async findHoldByRequest(appId: string, tenantId: string, requestId: string): Promise<Hold | undefined> {
    const result = await this.pool.query(
      'SELECT * FROM holds WHERE app_id = $1 AND tenant_id = $2 AND request_id = $3',
      [appId, tenantId, requestId],
    );
    const row = result.rows[0] as HoldRow | undefined;
    return row ? toHold(row) : undefined;
  }

  async findHoldById(appId: string, tenantId: string, holdId: string): Promise<Hold | undefined> {
    const result = await this.pool.query(
      'SELECT * FROM holds WHERE app_id = $1 AND tenant_id = $2 AND id = $3',
      [appId, tenantId, holdId],
    );
    const row = result.rows[0] as HoldRow | undefined;
    return row ? toHold(row) : undefined;
  }

  async activeHoldMinor(appId: string, tenantId: string, customerId: string): Promise<bigint> {
    const result = await this.pool.query(
      `SELECT COALESCE(SUM(amount_minor), 0) AS total FROM holds
       WHERE app_id = $1 AND tenant_id = $2 AND customer_id = $3 AND status = 'HELD'`,
      [appId, tenantId, customerId],
    );
    const row = result.rows[0] as { total: string } | undefined;
    return BigInt(row?.total ?? '0');
  }

  async insertHold(hold: Hold): Promise<void> {
    try {
      await this.pool.query(
        `INSERT INTO holds (id, app_id, tenant_id, customer_id, request_id, amount_minor, status, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [hold.id, hold.appId, hold.tenantId, hold.customerId, hold.requestId, hold.amountMinor.toString(), hold.status, hold.createdAt],
      );
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw new Error('duplicate request id');
      throw error;
    }
  }

  async updateHoldStatus(appId: string, tenantId: string, holdId: string, status: HoldStatus): Promise<void> {
    await this.pool.query(
      'UPDATE holds SET status = $1 WHERE id = $2 AND app_id = $3 AND tenant_id = $4',
      [status, holdId, appId, tenantId],
    );
  }

  // --- Accounts ------------------------------------------------------------

  async seedTenantAccounts(appId: string, tenantId: string): Promise<void> {
    for (const account of SYSTEM_ACCOUNTS) {
      await this.pool.query(
        `INSERT INTO accounts (id, app_id, tenant_id, code, name, type, normal_balance, is_system)
         VALUES ($1,$2,$3,$4,$5,$6,$7,true)
         ON CONFLICT (app_id, tenant_id, code) DO NOTHING`,
        [
          deterministicAccountId(appId, tenantId, account.code),
          appId,
          tenantId,
          account.code,
          account.name,
          account.type,
          account.normalBalance,
        ],
      );
    }
  }

  async seedCustomerAccounts(appId: string, tenantId: string, customerId: string): Promise<void> {
    await this.seedTenantAccounts(appId, tenantId);
    const wallets = [
      { code: `USER_CASH:${customerId}`, name: `Cash wallet ${customerId}`, type: 'liability', normalBalance: 'credit' },
      { code: `USER_PROMO:${customerId}`, name: `Promo wallet ${customerId}`, type: 'liability', normalBalance: 'credit' },
    ] as const;
    for (const wallet of wallets) {
      await this.pool.query(
        `INSERT INTO accounts (id, app_id, tenant_id, code, name, type, normal_balance, is_system)
         VALUES ($1,$2,$3,$4,$5,$6,$7,false)
         ON CONFLICT (app_id, tenant_id, code) DO NOTHING`,
        [
          deterministicAccountId(appId, tenantId, wallet.code),
          appId,
          tenantId,
          wallet.code,
          wallet.name,
          wallet.type,
          wallet.normalBalance,
        ],
      );
    }
  }

  // --- Customers -----------------------------------------------------------

  async ensureCustomer(appId: string, tenantId: string, externalRef: string, email?: string): Promise<CustomerRow> {
    const result = await this.pool.query(
      `INSERT INTO customers (id, app_id, tenant_id, external_ref, email)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (app_id, tenant_id, external_ref)
       DO UPDATE SET email = COALESCE(EXCLUDED.email, customers.email)
       RETURNING id, app_id, tenant_id, external_ref, email, created_at`,
      [`cus_${randomUUID()}`, appId, tenantId, externalRef, email ?? null],
    );
    const row = result.rows[0] as {
      id: string; app_id: string; tenant_id: string; external_ref: string; email: string | null; created_at: Date | string;
    };
    await this.seedCustomerAccounts(appId, tenantId, row.id);
    return {
      id: row.id,
      appId: row.app_id,
      tenantId: row.tenant_id,
      externalRef: row.external_ref,
      email: row.email,
      createdAt: iso(row.created_at),
    };
  }

  async getCustomer(appId: string, tenantId: string, customerId: string): Promise<CustomerRow | undefined> {
    const result = await this.pool.query(
      'SELECT id, app_id, tenant_id, external_ref, email, created_at FROM customers WHERE id = $1 AND app_id = $2 AND tenant_id = $3',
      [customerId, appId, tenantId],
    );
    const row = result.rows[0] as {
      id: string; app_id: string; tenant_id: string; external_ref: string; email: string | null; created_at: Date | string;
    } | undefined;
    return row
      ? { id: row.id, appId: row.app_id, tenantId: row.tenant_id, externalRef: row.external_ref, email: row.email, createdAt: iso(row.created_at) }
      : undefined;
  }

  // --- Invoices ------------------------------------------------------------

  async createInvoice(input: {
    appId: string; tenantId: string; number: string; customerId: string; totalMinor: bigint; dueAt?: string;
  }): Promise<InvoiceRow> {
    const result = await this.pool.query(
      `INSERT INTO invoices (id, app_id, tenant_id, number, customer_id, status, total_minor, due_at)
       VALUES ($1,$2,$3,$4,$5,'open',$6,$7) RETURNING *`,
      [`inv_${randomUUID()}`, input.appId, input.tenantId, input.number, input.customerId, input.totalMinor.toString(), input.dueAt ?? null],
    );
    return this.mapInvoice(result.rows[0] as Record<string, unknown>);
  }

  async getInvoice(appId: string, tenantId: string, invoiceId: string): Promise<InvoiceRow | undefined> {
    const result = await this.pool.query(
      'SELECT * FROM invoices WHERE id = $1 AND app_id = $2 AND tenant_id = $3',
      [invoiceId, appId, tenantId],
    );
    const row = result.rows[0] as Record<string, unknown> | undefined;
    return row ? this.mapInvoice(row) : undefined;
  }

  async markInvoicePaid(appId: string, tenantId: string, invoiceId: string): Promise<void> {
    await this.pool.query(
      "UPDATE invoices SET status = 'paid' WHERE id = $1 AND app_id = $2 AND tenant_id = $3 AND status = 'open'",
      [invoiceId, appId, tenantId],
    );
  }

  private mapInvoice(row: Record<string, unknown>): InvoiceRow {
    return {
      id: String(row.id),
      appId: String(row.app_id),
      tenantId: String(row.tenant_id),
      number: String(row.number),
      customerId: String(row.customer_id),
      status: row.status as InvoiceRow['status'],
      totalMinor: BigInt(String(row.total_minor)),
      dueAt: row.due_at ? iso(row.due_at as Date | string) : null,
      createdAt: iso(row.created_at as Date | string),
    };
  }

  // --- Payment intents -----------------------------------------------------

  async createIntent(input: {
    appId: string; tenantId: string; invoiceId?: string; customerId: string; provider: string;
    amountMinor: bigint; idempotencyKey: string;
  }): Promise<{ intent: PaymentIntentRow; replayed: boolean }> {
    const result = await this.pool.query(
      `INSERT INTO payment_intents
         (id, app_id, tenant_id, invoice_id, customer_id, provider, amount_minor, status, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'requires_action',$8)
       ON CONFLICT (app_id, tenant_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [`pi_${randomUUID()}`, input.appId, input.tenantId, input.invoiceId ?? null, input.customerId, input.provider, input.amountMinor.toString(), input.idempotencyKey],
    );
    if (result.rows[0]) return { intent: this.mapIntent(result.rows[0] as Record<string, unknown>), replayed: false };
    const existing = await this.pool.query(
      'SELECT * FROM payment_intents WHERE app_id = $1 AND tenant_id = $2 AND idempotency_key = $3',
      [input.appId, input.tenantId, input.idempotencyKey],
    );
    const row = existing.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new Error('intent idempotency conflict without a stored row');
    return { intent: this.mapIntent(row), replayed: true };
  }

  async getIntent(appId: string, tenantId: string, intentId: string): Promise<PaymentIntentRow | undefined> {
    const result = await this.pool.query(
      'SELECT * FROM payment_intents WHERE id = $1 AND app_id = $2 AND tenant_id = $3',
      [intentId, appId, tenantId],
    );
    const row = result.rows[0] as Record<string, unknown> | undefined;
    return row ? this.mapIntent(row) : undefined;
  }

  /** Webhooks carry our order id; no tenant context exists yet, so resolve by id. */
  async findIntentByOrderId(orderId: string): Promise<PaymentIntentRow | undefined> {
    const result = await this.pool.query('SELECT * FROM payment_intents WHERE id = $1', [orderId]);
    const row = result.rows[0] as Record<string, unknown> | undefined;
    return row ? this.mapIntent(row) : undefined;
  }

  async setIntentProviderOrder(intentId: string, providerOrderId: string): Promise<void> {
    await this.pool.query('UPDATE payment_intents SET provider_order_id = $1, updated_at = now() WHERE id = $2', [providerOrderId, intentId]);
  }

  async markIntentStatus(intentId: string, status: PaymentIntentRow['status']): Promise<void> {
    await this.pool.query('UPDATE payment_intents SET status = $1, updated_at = now() WHERE id = $2', [status, intentId]);
  }

  private mapIntent(row: Record<string, unknown>): PaymentIntentRow {
    return {
      id: String(row.id),
      appId: String(row.app_id),
      tenantId: String(row.tenant_id),
      invoiceId: row.invoice_id ? String(row.invoice_id) : null,
      customerId: String(row.customer_id),
      provider: String(row.provider),
      amountMinor: BigInt(String(row.amount_minor)),
      status: row.status as PaymentIntentRow['status'],
      providerOrderId: row.provider_order_id ? String(row.provider_order_id) : null,
      createdAt: iso(row.created_at as Date | string),
    };
  }

  // --- Webhooks and outbox -------------------------------------------------

  async recordWebhookEvent(input: {
    appId: string; tenantId: string; provider: string; providerEventId?: string;
    payloadSha256: string; payload: unknown; signatureValid: boolean; status: 'RECEIVED' | 'PROCESSED' | 'FAILED' | 'DLQ';
  }): Promise<string> {
    const id = `wh_${randomUUID()}`;
    await this.pool.query(
      `INSERT INTO webhook_events
         (id, app_id, tenant_id, provider, provider_event_id, payload_sha256, payload_json, signature_valid, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (app_id, tenant_id, provider, provider_event_id) DO NOTHING`,
      [id, input.appId, input.tenantId, input.provider, input.providerEventId ?? null, input.payloadSha256, JSON.stringify(input.payload), input.signatureValid, input.status],
    );
    return id;
  }

  async enqueueOutbox(input: {
    appId: string; tenantId: string; eventType: string; payload: unknown;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO webhook_outbox (id, app_id, tenant_id, event_type, payload_json, status, next_retry_at)
       VALUES ($1,$2,$3,$4,$5,'PENDING', now())`,
      [`ob_${randomUUID()}`, input.appId, input.tenantId, input.eventType, JSON.stringify(input.payload)],
    );
  }

  async provisionTenant(input: {
    appId: string;
    tenantId: string;
    tenantName: string;
    credentialName: string;
    tokenSha256: string;
  }): Promise<{ credentialId: string }> {
    const credentialId = `cred_${randomUUID()}`;
    await this.pool.query(
      'INSERT INTO apps (id, name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name',
      [input.appId, input.tenantName],
    );
    await this.pool.query(
      'INSERT INTO tenants (id, app_id, name) VALUES ($1, $2, $3) ON CONFLICT (app_id, id) DO UPDATE SET name = EXCLUDED.name',
      [input.tenantId, input.appId, input.tenantName],
    );
    await this.seedTenantAccounts(input.appId, input.tenantId);
    await this.pool.query(
      `INSERT INTO service_credentials (id, app_id, tenant_id, name, token_sha256, scopes)
       VALUES ($1, $2, $3, $4, $5, ARRAY['read','write'])
       ON CONFLICT (token_sha256) DO UPDATE SET name = EXCLUDED.name, revoked_at = NULL`,
      [credentialId, input.appId, input.tenantId, input.credentialName, input.tokenSha256],
    );
    return { credentialId };
  }

  async recordReconciliation(input: {
    appId: string;
    tenantId: string;
    provider: string;
    periodStart: string;
    periodEnd: string;
    expectedMinor: bigint;
    reportedMinor: bigint;
  }): Promise<{ id: string; discrepancyMinor: bigint; status: 'matched' | 'discrepancy' }> {
    const id = `rec_${randomUUID()}`;
    const discrepancyMinor = input.reportedMinor - input.expectedMinor;
    const status = discrepancyMinor === 0n ? 'matched' : 'discrepancy';
    await this.pool.query(
      `INSERT INTO reconciliation_runs
         (id, app_id, tenant_id, provider, period_start, period_end, expected_minor, reported_minor, discrepancy_minor, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        id,
        input.appId,
        input.tenantId,
        input.provider,
        input.periodStart,
        input.periodEnd,
        input.expectedMinor.toString(),
        input.reportedMinor.toString(),
        discrepancyMinor.toString(),
        status,
      ],
    );
    return { id, discrepancyMinor, status };
  }

  // --- Reporting -----------------------------------------------------------

  async listJournalEntries(appId: string, tenantId: string, limit: number, offset: number): Promise<JournalEntry[]> {
    const headers = await this.pool.query(
      'SELECT * FROM journal_entries WHERE app_id = $1 AND tenant_id = $2 ORDER BY created_at DESC LIMIT $3 OFFSET $4',
      [appId, tenantId, limit, offset],
    );
    const entries: JournalEntry[] = [];
    for (const row of headers.rows as JournalRow[]) {
      const lines = await this.pool.query(
        'SELECT account_id, direction, amount_minor FROM journal_lines WHERE journal_id = $1 ORDER BY id',
        [row.id],
      );
      entries.push({
        id: row.id,
        appId: row.app_id,
        tenantId: row.tenant_id,
        idempotencyKey: row.idempotency_key,
        description: row.description,
        occurredAt: iso(row.occurred_at),
        reversesJournalId: row.reverses_journal_id ?? undefined,
        metadata: row.metadata_json ?? {},
        lines: (lines.rows as LineRow[]).map((line) => ({
          accountId: line.account_id,
          direction: line.direction,
          amountMinor: BigInt(line.amount_minor),
        })),
        createdAt: iso(row.created_at),
      });
    }
    return entries;
  }
}
