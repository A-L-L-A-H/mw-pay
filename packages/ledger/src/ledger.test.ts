import { describe, expect, test } from 'bun:test';
import {
  LedgerError,
  captureHold,
  createHold,
  customerBalance,
  grantPromo,
  postJournal,
  refundTopUp,
  refundUsage,
  reverseJournal,
  topUp,
  voidHold,
  type Account,
  type Hold,
  type HoldStatus,
  type JournalEntry,
  type LedgerStore,
} from './ledger.ts';

const APP = 'app-calo';
const TENANT = 'tenant-calo';

interface MemoryState {
  accounts: Map<string, Account>;
  journals: Map<string, JournalEntry>;
  byKey: Map<string, JournalEntry>;
  holds: Map<string, Hold>;
}

function inMemoryStore(accounts: Account[]): LedgerStore & { state: MemoryState } {
  const state: MemoryState = {
    accounts: new Map(accounts.map((account) => [account.id, account])),
    journals: new Map(),
    byKey: new Map(),
    holds: new Map(),
  };
  return {
    state,
    async getAccount(appId, tenantId, accountId) {
      const account = state.accounts.get(accountId);
      if (!account || account.appId !== appId || account.tenantId !== tenantId) return undefined;
      return account;
    },
    async findAccountByCode(appId, tenantId, code) {
      return [...state.accounts.values()].find(
        (account) => account.appId === appId && account.tenantId === tenantId && account.code === code,
      );
    },
    async findJournalByKey(appId, tenantId, key) {
      return state.byKey.get(`${appId}|${tenantId}|${key}`);
    },
    async insertJournal(entry) {
      const key = `${entry.appId}|${entry.tenantId}|${entry.idempotencyKey}`;
      if (state.byKey.has(key)) throw new Error('duplicate idempotency key');
      state.byKey.set(key, entry);
      state.journals.set(entry.id, entry);
    },
    async rawBalanceMinor(appId, tenantId, accountId) {
      let raw = 0n;
      for (const journal of state.journals.values()) {
        if (journal.appId !== appId || journal.tenantId !== tenantId) continue;
        for (const line of journal.lines) {
          if (line.accountId !== accountId) continue;
          raw += line.direction === 'debit' ? line.amountMinor : -line.amountMinor;
        }
      }
      return raw;
    },
    async findHoldByRequest(appId, tenantId, requestId) {
      return [...state.holds.values()].find(
        (hold) => hold.appId === appId && hold.tenantId === tenantId && hold.requestId === requestId,
      );
    },
    async findHoldById(appId, tenantId, holdId) {
      const hold = state.holds.get(holdId);
      if (!hold || hold.appId !== appId || hold.tenantId !== tenantId) return undefined;
      return hold;
    },
    async activeHoldMinor(appId, tenantId, customerId) {
      let total = 0n;
      for (const hold of state.holds.values()) {
        if (hold.appId !== appId || hold.tenantId !== tenantId) continue;
        if (hold.customerId !== customerId || hold.status !== 'HELD') continue;
        total += hold.amountMinor;
      }
      return total;
    },
    async insertHold(hold) {
      for (const existing of state.holds.values()) {
        if (existing.appId === hold.appId && existing.tenantId === hold.tenantId && existing.requestId === hold.requestId) {
          throw new Error('duplicate request id');
        }
      }
      state.holds.set(hold.id, hold);
    },
    async updateHoldStatus(appId, tenantId, holdId, status: HoldStatus) {
      const hold = state.holds.get(holdId);
      if (!hold || hold.appId !== appId || hold.tenantId !== tenantId) throw new Error('hold not found');
      state.holds.set(holdId, { ...hold, status });
    },
  };
}

function account(partial: Partial<Account> & Pick<Account, 'id' | 'code' | 'type' | 'normalBalance'>): Account {
  return {
    appId: APP,
    tenantId: TENANT,
    currency: 'IDR',
    ...partial,
  };
}

function seed() {
  const accounts: Account[] = [
    account({ id: 'acc-gateway', code: 'CASH_GATEWAY', type: 'asset', normalBalance: 'debit' }),
    account({ id: 'acc-promo-fund', code: 'PROMO_FUND', type: 'asset', normalBalance: 'debit' }),
    account({ id: 'acc-revenue', code: 'REVENUE_USAGE', type: 'revenue', normalBalance: 'credit' }),
    account({ id: 'acc-c1-cash', code: 'USER_CASH:c1', type: 'liability', normalBalance: 'credit' }),
    account({ id: 'acc-c1-promo', code: 'USER_PROMO:c1', type: 'liability', normalBalance: 'credit' }),
  ];
  return inMemoryStore(accounts);
}

const MICRO = 1_000n;
const opts = { now: () => '2026-12-07T00:00:00.000Z' };

async function fund(store: LedgerStore, cash: bigint, promo = 0n) {
  if (cash > 0n) {
    await topUp(store, {
      appId: APP,
      tenantId: TENANT,
      customerId: 'c1',
      amountMinor: cash,
      idempotencyKey: `topup-${cash}`,
    }, opts);
  }
  if (promo > 0n) {
    await grantPromo(store, {
      appId: APP,
      tenantId: TENANT,
      customerId: 'c1',
      amountMinor: promo,
      idempotencyKey: `promo-${promo}`,
    }, opts);
  }
}

describe('postJournal', () => {
  test('posts a balanced entry once and replays it for the same idempotency key', async () => {
    const store = seed();
    const result = await postJournal(store, {
      appId: APP,
      tenantId: TENANT,
      idempotencyKey: 'j1',
      description: 'seed asset',
      lines: [
        { accountId: 'acc-gateway', direction: 'debit', amountMinor: 100n * MICRO },
        { accountId: 'acc-revenue', direction: 'credit', amountMinor: 100n * MICRO },
      ],
    }, opts);

    expect(result.replayed).toBe(false);
    const replay = await postJournal(store, {
      appId: APP,
      tenantId: TENANT,
      idempotencyKey: 'j1',
      description: 'ignored',
      lines: [
        { accountId: 'acc-gateway', direction: 'debit', amountMinor: 999n },
        { accountId: 'acc-revenue', direction: 'credit', amountMinor: 999n },
      ],
    }, opts);
    expect(replay.replayed).toBe(true);
    expect(replay.entry.id).toBe(result.entry.id);
  });

  test('rejects one-line and unbalanced entries', async () => {
    const store = seed();
    await expect(postJournal(store, {
      appId: APP,
      tenantId: TENANT,
      idempotencyKey: 'one',
      description: 'bad',
      lines: [{ accountId: 'acc-gateway', direction: 'debit', amountMinor: 1n }],
    })).rejects.toMatchObject({ code: 'TOO_FEW_LINES' });

    await expect(postJournal(store, {
      appId: APP,
      tenantId: TENANT,
      idempotencyKey: 'unbalanced',
      description: 'bad',
      lines: [
        { accountId: 'acc-gateway', direction: 'debit', amountMinor: 10n },
        { accountId: 'acc-revenue', direction: 'credit', amountMinor: 9n },
      ],
    })).rejects.toMatchObject({ code: 'UNBALANCED' });
  });

  test('rejects non-positive amounts and unknown accounts', async () => {
    const store = seed();
    await expect(postJournal(store, {
      appId: APP,
      tenantId: TENANT,
      idempotencyKey: 'zero',
      description: 'bad',
      lines: [
        { accountId: 'acc-gateway', direction: 'debit', amountMinor: 0n },
        { accountId: 'acc-revenue', direction: 'credit', amountMinor: 0n },
      ],
    })).rejects.toMatchObject({ code: 'NON_POSITIVE_AMOUNT' });

    await expect(postJournal(store, {
      appId: APP,
      tenantId: TENANT,
      idempotencyKey: 'missing',
      description: 'bad',
      lines: [
        { accountId: 'acc-nope', direction: 'debit', amountMinor: 1n },
        { accountId: 'acc-revenue', direction: 'credit', amountMinor: 1n },
      ],
    })).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
  });

  test('a concurrent duplicate key resolves to one entry', async () => {
    const store = seed();
    const run = () => postJournal(store, {
      appId: APP,
      tenantId: TENANT,
      idempotencyKey: 'race',
      description: 'race',
      lines: [
        { accountId: 'acc-gateway', direction: 'debit', amountMinor: 5n },
        { accountId: 'acc-revenue', direction: 'credit', amountMinor: 5n },
      ],
    }, opts);
    const [a, b] = await Promise.all([run(), run()]);
    expect(a.entry.id).toBe(b.entry.id);
    expect(store.state.journals.size).toBe(1);
  });

  test('reversal zeros the balance', async () => {
    const store = seed();
    const posted = await postJournal(store, {
      appId: APP,
      tenantId: TENANT,
      idempotencyKey: 'orig',
      description: 'orig',
      lines: [
        { accountId: 'acc-gateway', direction: 'debit', amountMinor: 50n },
        { accountId: 'acc-revenue', direction: 'credit', amountMinor: 50n },
      ],
    }, opts);
    await reverseJournal(store, posted.entry, opts);
    expect(await store.rawBalanceMinor(APP, TENANT, 'acc-gateway')).toBe(0n);
    expect(await store.rawBalanceMinor(APP, TENANT, 'acc-revenue')).toBe(0n);
  });
});

describe('wallet and holds', () => {
  test('top-up credits the customer wallet; balance is positive in normal direction', async () => {
    const store = seed();
    await fund(store, 100n * MICRO);
    const balance = await customerBalance(store, APP, TENANT, 'c1');
    expect(balance.cashMinor).toBe(100n * MICRO);
    expect(balance.availableMinor).toBe(100n * MICRO);
  });

  test('hold reserves funds and blocks a second hold above available', async () => {
    const store = seed();
    await fund(store, 100n * MICRO);
    await createHold(store, { appId: APP, tenantId: TENANT, customerId: 'c1', requestId: 'r1', amountMinor: 60n * MICRO }, opts);

    const balance = await customerBalance(store, APP, TENANT, 'c1');
    expect(balance.heldMinor).toBe(60n * MICRO);
    expect(balance.availableMinor).toBe(40n * MICRO);

    await expect(createHold(store, {
      appId: APP, tenantId: TENANT, customerId: 'c1', requestId: 'r2', amountMinor: 50n * MICRO,
    }, opts)).rejects.toBeInstanceOf(LedgerError);
  });

  test('duplicate hold request replays', async () => {
    const store = seed();
    await fund(store, 100n * MICRO);
    const first = await createHold(store, { appId: APP, tenantId: TENANT, customerId: 'c1', requestId: 'r1', amountMinor: 10n * MICRO }, opts);
    const again = await createHold(store, { appId: APP, tenantId: TENANT, customerId: 'c1', requestId: 'r1', amountMinor: 10n * MICRO }, opts);
    expect(again.replayed).toBe(true);
    expect(again.hold.id).toBe(first.hold.id);
  });

  test('capture consumes promo first, then cash, and is idempotent', async () => {
    const store = seed();
    await fund(store, 100n * MICRO, 30n * MICRO);
    await createHold(store, { appId: APP, tenantId: TENANT, customerId: 'c1', requestId: 'r1', amountMinor: 80n * MICRO }, opts);

    const captured = await captureHold(store, {
      appId: APP, tenantId: TENANT, customerId: 'c1', requestId: 'r1', actualMinor: 50n * MICRO,
    }, opts);
    expect(captured.promoMinor).toBe(30n * MICRO);
    expect(captured.cashMinor).toBe(20n * MICRO);
    expect(captured.overdrawn).toBe(false);

    const balance = await customerBalance(store, APP, TENANT, 'c1');
    expect(balance.promoMinor).toBe(0n);
    expect(balance.cashMinor).toBe(80n * MICRO);
    expect(balance.heldMinor).toBe(0n);

    const replay = await captureHold(store, {
      appId: APP, tenantId: TENANT, customerId: 'c1', requestId: 'r1', actualMinor: 50n * MICRO,
    }, opts);
    expect(replay.replayed).toBe(true);
    expect(store.state.journals.size).toBe(3); // top-up, promo, capture
  });

  test('void releases the reservation and forbids capture', async () => {
    const store = seed();
    await fund(store, 100n * MICRO);
    await createHold(store, { appId: APP, tenantId: TENANT, customerId: 'c1', requestId: 'r1', amountMinor: 70n * MICRO }, opts);

    const voided = await voidHold(store, { appId: APP, tenantId: TENANT, customerId: 'c1', requestId: 'r1' });
    expect(voided.hold.status).toBe('VOID');

    const balance = await customerBalance(store, APP, TENANT, 'c1');
    expect(balance.availableMinor).toBe(100n * MICRO);

    await expect(captureHold(store, {
      appId: APP, tenantId: TENANT, customerId: 'c1', requestId: 'r1', actualMinor: 10n * MICRO,
    }, opts)).rejects.toMatchObject({ code: 'HOLD_NOT_HELD' });
  });

  test('usage above hold is allowed; overdraft is reported when cash goes below zero', async () => {
    const store = seed();
    await fund(store, 10n * MICRO);
    await createHold(store, { appId: APP, tenantId: TENANT, customerId: 'c1', requestId: 'r1', amountMinor: 10n * MICRO }, opts);
    const captured = await captureHold(store, {
      appId: APP, tenantId: TENANT, customerId: 'c1', requestId: 'r1', actualMinor: 25n * MICRO,
    }, opts);
    expect(captured.overdrawn).toBe(true);
    const balance = await customerBalance(store, APP, TENANT, 'c1');
    expect(balance.cashMinor).toBe(-15n * MICRO);
  });
});

describe('refunds', () => {
  test('top-up refund returns cash to gateway', async () => {
    const store = seed();
    await fund(store, 100n * MICRO);
    await refundTopUp(store, {
      appId: APP, tenantId: TENANT, customerId: 'c1', amountMinor: 40n * MICRO, idempotencyKey: 'refund-1',
    }, opts);
    const balance = await customerBalance(store, APP, TENANT, 'c1');
    expect(balance.cashMinor).toBe(60n * MICRO);
  });

  test('usage refund credits the wallet back', async () => {
    const store = seed();
    await fund(store, 100n * MICRO);
    await postJournal(store, {
      appId: APP,
      tenantId: TENANT,
      idempotencyKey: 'usage-1',
      description: 'usage',
      lines: [
        { accountId: 'acc-c1-cash', direction: 'debit', amountMinor: 25n * MICRO },
        { accountId: 'acc-revenue', direction: 'credit', amountMinor: 25n * MICRO },
      ],
    }, opts);
    await refundUsage(store, {
      appId: APP, tenantId: TENANT, customerId: 'c1', amountMinor: 10n * MICRO, idempotencyKey: 'refund-usage-1',
    }, opts);
    const balance = await customerBalance(store, APP, TENANT, 'c1');
    expect(balance.cashMinor).toBe(85n * MICRO);
  });
});
