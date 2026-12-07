/**
 * Double-entry ledger engine. Pure domain logic; persistence is behind LedgerStore.
 * Money is bigint minor units. IDR uses micro units (1 IDR = 1_000_000).
 */

export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
export type Direction = 'debit' | 'credit';
export type HoldStatus = 'HELD' | 'CAPTURED' | 'VOID';

export interface Account {
  readonly id: string;
  readonly appId: string;
  readonly tenantId: string;
  readonly code: string;
  readonly type: AccountType;
  readonly normalBalance: Direction;
  readonly currency: string;
}

export interface JournalLineInput {
  readonly accountId: string;
  readonly direction: Direction;
  readonly amountMinor: bigint;
}

export interface JournalLine extends JournalLineInput {}

export interface JournalEntry {
  readonly id: string;
  readonly appId: string;
  readonly tenantId: string;
  readonly idempotencyKey: string;
  readonly description: string;
  readonly occurredAt: string;
  readonly reversesJournalId?: string;
  readonly metadata: Record<string, unknown>;
  readonly lines: readonly JournalLine[];
  readonly createdAt: string;
}

export interface PostJournalInput {
  readonly appId: string;
  readonly tenantId: string;
  readonly idempotencyKey: string;
  readonly description: string;
  readonly occurredAt?: string;
  readonly reversesJournalId?: string;
  readonly metadata?: Record<string, unknown>;
  readonly lines: readonly JournalLineInput[];
}

export interface PostJournalResult {
  readonly entry: JournalEntry;
  readonly replayed: boolean;
}

export interface Hold {
  readonly id: string;
  readonly appId: string;
  readonly tenantId: string;
  readonly customerId: string;
  readonly requestId: string;
  readonly amountMinor: bigint;
  readonly status: HoldStatus;
  readonly createdAt: string;
}

export interface CreateHoldInput {
  readonly appId: string;
  readonly tenantId: string;
  readonly customerId: string;
  readonly requestId: string;
  readonly amountMinor: bigint;
}

export interface CaptureHoldInput {
  readonly appId: string;
  readonly tenantId: string;
  readonly customerId: string;
  readonly requestId: string;
  readonly actualMinor: bigint;
  readonly description?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface CaptureHoldResult {
  readonly hold: Hold;
  readonly cashMinor: bigint;
  readonly promoMinor: bigint;
  readonly journal?: JournalEntry;
  readonly overdrawn: boolean;
  readonly replayed: boolean;
}

export type LedgerErrorCode =
  | 'UNBALANCED'
  | 'TOO_FEW_LINES'
  | 'NON_POSITIVE_AMOUNT'
  | 'ACCOUNT_NOT_FOUND'
  | 'CURRENCY_MISMATCH'
  | 'CROSS_TENANT'
  | 'INSUFFICIENT_FUNDS'
  | 'HOLD_NOT_FOUND'
  | 'HOLD_NOT_HELD'
  | 'DUPLICATE_REQUEST';

export class LedgerError extends Error {
  override readonly name = 'LedgerError';
  constructor(readonly code: LedgerErrorCode, message: string) {
    super(message);
  }
}

export interface LedgerStore {
  getAccount(appId: string, tenantId: string, accountId: string): Promise<Account | undefined>;
  findAccountByCode(appId: string, tenantId: string, code: string): Promise<Account | undefined>;
  findJournalByKey(appId: string, tenantId: string, key: string): Promise<JournalEntry | undefined>;
  /** Must reject atomically on duplicate (appId, tenantId, idempotencyKey). */
  insertJournal(entry: JournalEntry): Promise<void>;
  /** Raw signed balance: sum(debit) - sum(credit) for the account. */
  rawBalanceMinor(appId: string, tenantId: string, accountId: string): Promise<bigint>;
  findHoldByRequest(appId: string, tenantId: string, requestId: string): Promise<Hold | undefined>;
  findHoldById(appId: string, tenantId: string, holdId: string): Promise<Hold | undefined>;
  /** Returns active HELD total for a customer. */
  activeHoldMinor(appId: string, tenantId: string, customerId: string): Promise<bigint>;
  insertHold(hold: Hold): Promise<void>;
  updateHoldStatus(appId: string, tenantId: string, holdId: string, status: HoldStatus): Promise<void>;
}

const SYSTEM_ACCOUNTS = {
  cashGateway: 'CASH_GATEWAY',
  cashBank: 'CASH_BANK',
  userCash: 'USER_CASH',
  userPromo: 'USER_PROMO',
  promoFund: 'PROMO_FUND',
  revenueUsage: 'REVENUE_USAGE',
  revenueSubscription: 'REVENUE_SUBSCRIPTION',
  refundPayable: 'REFUND_PAYABLE',
  feeExpense: 'FEE_EXPENSE',
} as const;

export type SystemAccount = keyof typeof SYSTEM_ACCOUNTS;

export function systemAccountCode(account: SystemAccount): string {
  return SYSTEM_ACCOUNTS[account];
}

/** Liability/user accounts are normally credit; asset accounts normally debit. */
export function normalBalanceMinor(account: Account, rawMinor: bigint): bigint {
  return account.normalBalance === 'debit' ? rawMinor : -rawMinor;
}

async function requireAccount(
  store: LedgerStore,
  appId: string,
  tenantId: string,
  accountId: string,
): Promise<Account> {
  const account = await store.getAccount(appId, tenantId, accountId);
  if (!account) throw new LedgerError('ACCOUNT_NOT_FOUND', `account ${accountId} not found`);
  if (account.appId !== appId || account.tenantId !== tenantId) {
    throw new LedgerError('CROSS_TENANT', `account ${accountId} belongs to another tenant`);
  }
  return account;
}

function validateLines(lines: readonly JournalLineInput[]): void {
  if (lines.length < 2) {
    throw new LedgerError('TOO_FEW_LINES', 'a journal entry needs at least two lines');
  }
  for (const line of lines) {
    if (typeof line.amountMinor !== 'bigint' || line.amountMinor <= 0n) {
      throw new LedgerError('NON_POSITIVE_AMOUNT', `line amount must be a positive bigint: ${String(line.amountMinor)}`);
    }
  }
}

function totals(lines: readonly JournalLineInput[]): { debit: bigint; credit: bigint } {
  let debit = 0n;
  let credit = 0n;
  for (const line of lines) {
    if (line.direction === 'debit') debit += line.amountMinor;
    else credit += line.amountMinor;
  }
  return { debit, credit };
}

export interface PostOptions {
  readonly now?: () => string;
  readonly newId?: () => string;
}

/**
 * Posts an immutable, balanced journal entry. Replays the stored entry when the
 * idempotency key was already used, including under a concurrent duplicate
 * insert (the store rejects and the existing row is read back).
 */
export async function postJournal(
  store: LedgerStore,
  input: PostJournalInput,
  options: PostOptions = {},
): Promise<PostJournalResult> {
  validateLines(input.lines);

  const accounts: Account[] = [];
  for (const line of input.lines) {
    accounts.push(await requireAccount(store, input.appId, input.tenantId, line.accountId));
  }
  const currencies = new Set(accounts.map((account) => account.currency));
  if (currencies.size !== 1) {
    throw new LedgerError('CURRENCY_MISMATCH', 'all lines must use the same currency');
  }

  const { debit, credit } = totals(input.lines);
  if (debit !== credit) {
    throw new LedgerError('UNBALANCED', `debits ${debit} do not equal credits ${credit}`);
  }

  const existing = await store.findJournalByKey(input.appId, input.tenantId, input.idempotencyKey);
  if (existing) return { entry: existing, replayed: true };

  const now = options.now ?? (() => new Date().toISOString());
  const newId = options.newId ?? (() => crypto.randomUUID());
  const timestamp = now();
  const entry: JournalEntry = {
    id: newId(),
    appId: input.appId,
    tenantId: input.tenantId,
    idempotencyKey: input.idempotencyKey,
    description: input.description,
    occurredAt: input.occurredAt ?? timestamp,
    reversesJournalId: input.reversesJournalId,
    metadata: input.metadata ?? {},
    lines: input.lines.map((line) => ({ ...line })),
    createdAt: timestamp,
  };

  try {
    await store.insertJournal(entry);
    return { entry, replayed: false };
  } catch (error) {
    // Concurrent writer won the unique key; replay its entry.
    const raced = await store.findJournalByKey(input.appId, input.tenantId, input.idempotencyKey);
    if (raced) return { entry: raced, replayed: true };
    throw error;
  }
}

/** Correction is a new entry with every direction flipped. */
export async function reverseJournal(
  store: LedgerStore,
  entry: JournalEntry,
  options: PostOptions = {},
): Promise<PostJournalResult> {
  return postJournal(
    store,
    {
      appId: entry.appId,
      tenantId: entry.tenantId,
      idempotencyKey: `reversal:${entry.id}`,
      description: `reversal of ${entry.id}`,
      reversesJournalId: entry.id,
      metadata: { reverses: entry.id },
      lines: entry.lines.map((line) => ({
        accountId: line.accountId,
        direction: line.direction === 'debit' ? 'credit' : 'debit',
        amountMinor: line.amountMinor,
      })),
    },
    options,
  );
}

export async function accountBalanceMinor(
  store: LedgerStore,
  account: Account,
): Promise<bigint> {
  const raw = await store.rawBalanceMinor(account.appId, account.tenantId, account.id);
  return normalBalanceMinor(account, raw);
}

export interface CustomerBalance {
  readonly cashMinor: bigint;
  readonly promoMinor: bigint;
  readonly heldMinor: bigint;
  readonly availableMinor: bigint;
}

/** Reads system accounts for one customer. Accounts must already exist. */
export async function customerBalance(
  store: LedgerStore,
  appId: string,
  tenantId: string,
  customerId: string,
): Promise<CustomerBalance> {
  const cash = await store.findAccountByCode(appId, tenantId, `${SYSTEM_ACCOUNTS.userCash}:${customerId}`);
  const promo = await store.findAccountByCode(appId, tenantId, `${SYSTEM_ACCOUNTS.userPromo}:${customerId}`);
  if (!cash || !promo) {
    throw new LedgerError('ACCOUNT_NOT_FOUND', `customer ${customerId} has no wallet accounts`);
  }
  const cashMinor = await accountBalanceMinor(store, cash);
  const promoMinor = await accountBalanceMinor(store, promo);
  const heldMinor = await store.activeHoldMinor(appId, tenantId, customerId);
  return {
    cashMinor,
    promoMinor,
    heldMinor,
    availableMinor: cashMinor + promoMinor - heldMinor,
  };
}

export interface TopUpInput {
  readonly appId: string;
  readonly tenantId: string;
  readonly customerId: string;
  readonly amountMinor: bigint;
  readonly idempotencyKey: string;
  readonly description?: string;
}

async function requireAccountByCode(
  store: LedgerStore,
  appId: string,
  tenantId: string,
  code: string,
): Promise<Account> {
  const account = await store.findAccountByCode(appId, tenantId, code);
  if (!account) throw new LedgerError('ACCOUNT_NOT_FOUND', `account ${code} not found`);
  return account;
}

export async function topUp(
  store: LedgerStore,
  input: TopUpInput,
  options: PostOptions = {},
): Promise<PostJournalResult> {
  const gateway = await requireAccountByCode(store, input.appId, input.tenantId, SYSTEM_ACCOUNTS.cashGateway);
  const cash = await requireAccountByCode(store, input.appId, input.tenantId, `${SYSTEM_ACCOUNTS.userCash}:${input.customerId}`);
  return postJournal(
    store,
    {
      appId: input.appId,
      tenantId: input.tenantId,
      idempotencyKey: input.idempotencyKey,
      description: input.description ?? 'wallet top-up',
      lines: [
        { accountId: gateway.id, direction: 'debit', amountMinor: input.amountMinor },
        { accountId: cash.id, direction: 'credit', amountMinor: input.amountMinor },
      ],
    },
    options,
  );
}

export async function grantPromo(
  store: LedgerStore,
  input: TopUpInput,
  options: PostOptions = {},
): Promise<PostJournalResult> {
  const fund = await requireAccountByCode(store, input.appId, input.tenantId, SYSTEM_ACCOUNTS.promoFund);
  const promo = await requireAccountByCode(store, input.appId, input.tenantId, `${SYSTEM_ACCOUNTS.userPromo}:${input.customerId}`);
  return postJournal(
    store,
    {
      appId: input.appId,
      tenantId: input.tenantId,
      idempotencyKey: input.idempotencyKey,
      description: input.description ?? 'promo credit grant',
      lines: [
        { accountId: fund.id, direction: 'debit', amountMinor: input.amountMinor },
        { accountId: promo.id, direction: 'credit', amountMinor: input.amountMinor },
      ],
    },
    options,
  );
}

/**
 * Reserves funds for usage-based billing. No journal is written: the hold is a
 * reservation against existing wallet balances. Promo is consumed first at
 * capture time, so the split is decided then, not now.
 */
export async function createHold(
  store: LedgerStore,
  input: CreateHoldInput,
  options: PostOptions = {},
): Promise<{ hold: Hold; replayed: boolean }> {
  if (input.amountMinor <= 0n) {
    throw new LedgerError('NON_POSITIVE_AMOUNT', 'hold amount must be positive');
  }
  const existing = await store.findHoldByRequest(input.appId, input.tenantId, input.requestId);
  if (existing) {
    if (existing.customerId !== input.customerId) {
      throw new LedgerError('DUPLICATE_REQUEST', `request ${input.requestId} belongs to another customer`);
    }
    return { hold: existing, replayed: true };
  }

  const balance = await customerBalance(store, input.appId, input.tenantId, input.customerId);
  if (balance.availableMinor < input.amountMinor) {
    throw new LedgerError('INSUFFICIENT_FUNDS', `available ${balance.availableMinor} < hold ${input.amountMinor}`);
  }

  const now = options.now ?? (() => new Date().toISOString());
  const newId = options.newId ?? (() => crypto.randomUUID());
  const hold: Hold = {
    id: newId(),
    appId: input.appId,
    tenantId: input.tenantId,
    customerId: input.customerId,
    requestId: input.requestId,
    amountMinor: input.amountMinor,
    status: 'HELD',
    createdAt: now(),
  };
  await store.insertHold(hold);
  return { hold, replayed: false };
}

/**
 * Settles a hold against actual usage. Promo credit is consumed first, then
 * cash. Usage above the reserved amount is allowed and reported as overdrawn
 * when it pushes the cash wallet below zero.
 */
export async function captureHold(
  store: LedgerStore,
  input: CaptureHoldInput,
  options: PostOptions = {},
): Promise<CaptureHoldResult> {
  if (input.actualMinor < 0n) {
    throw new LedgerError('NON_POSITIVE_AMOUNT', 'actual usage cannot be negative');
  }
  const hold = await store.findHoldByRequest(input.appId, input.tenantId, input.requestId);
  if (!hold) throw new LedgerError('HOLD_NOT_FOUND', `hold for request ${input.requestId} not found`);
  if (hold.customerId !== input.customerId) {
    throw new LedgerError('CROSS_TENANT', 'hold belongs to another customer');
  }
  if (hold.status === 'VOID') throw new LedgerError('HOLD_NOT_HELD', 'hold was voided');
  if (hold.status === 'CAPTURED') {
    return { hold, cashMinor: 0n, promoMinor: 0n, overdrawn: false, replayed: true };
  }

  const balance = await customerBalance(store, input.appId, input.tenantId, input.customerId);
  const promoMinor = balance.promoMinor < input.actualMinor ? balance.promoMinor : input.actualMinor;
  const cashMinor = input.actualMinor - promoMinor;

  let journal: JournalEntry | undefined;
  if (input.actualMinor > 0n) {
    const cash = await requireAccountByCode(store, input.appId, input.tenantId, `${SYSTEM_ACCOUNTS.userCash}:${input.customerId}`);
    const promo = await requireAccountByCode(store, input.appId, input.tenantId, `${SYSTEM_ACCOUNTS.userPromo}:${input.customerId}`);
    const revenue = await requireAccountByCode(store, input.appId, input.tenantId, SYSTEM_ACCOUNTS.revenueUsage);
    const lines: JournalLineInput[] = [];
    if (promoMinor > 0n) lines.push({ accountId: promo.id, direction: 'debit', amountMinor: promoMinor });
    if (cashMinor > 0n) lines.push({ accountId: cash.id, direction: 'debit', amountMinor: cashMinor });
    lines.push({ accountId: revenue.id, direction: 'credit', amountMinor: input.actualMinor });
    const posted = await postJournal(
      store,
      {
        appId: input.appId,
        tenantId: input.tenantId,
        idempotencyKey: `hold-capture:${hold.id}`,
        description: input.description ?? `usage capture ${input.requestId}`,
        metadata: { holdId: hold.id, requestId: input.requestId, ...input.metadata },
        lines,
      },
      options,
    );
    journal = posted.entry;
  }

  await store.updateHoldStatus(input.appId, input.tenantId, hold.id, 'CAPTURED');
  return {
    hold: { ...hold, status: 'CAPTURED' },
    cashMinor,
    promoMinor,
    journal,
    overdrawn: cashMinor > balance.cashMinor,
    replayed: false,
  };
}

/** Releases a held reservation in full. Idempotent for VOID/CAPTURED states. */
export async function voidHold(
  store: LedgerStore,
  input: { appId: string; tenantId: string; customerId: string; requestId: string },
): Promise<{ hold: Hold; replayed: boolean }> {
  const hold = await store.findHoldByRequest(input.appId, input.tenantId, input.requestId);
  if (!hold) throw new LedgerError('HOLD_NOT_FOUND', `hold for request ${input.requestId} not found`);
  if (hold.customerId !== input.customerId) {
    throw new LedgerError('CROSS_TENANT', 'hold belongs to another customer');
  }
  if (hold.status !== 'HELD') return { hold, replayed: true };
  await store.updateHoldStatus(input.appId, input.tenantId, hold.id, 'VOID');
  return { hold: { ...hold, status: 'VOID' }, replayed: false };
}

export interface RefundInput {
  readonly appId: string;
  readonly tenantId: string;
  readonly customerId: string;
  readonly amountMinor: bigint;
  readonly idempotencyKey: string;
  readonly reason?: string;
}

/** Refunds a top-up: cash leaves the wallet and returns to the gateway clearing account. */
export async function refundTopUp(
  store: LedgerStore,
  input: RefundInput,
  options: PostOptions = {},
): Promise<PostJournalResult> {
  const cash = await requireAccountByCode(store, input.appId, input.tenantId, `${SYSTEM_ACCOUNTS.userCash}:${input.customerId}`);
  const gateway = await requireAccountByCode(store, input.appId, input.tenantId, SYSTEM_ACCOUNTS.cashGateway);
  return postJournal(
    store,
    {
      appId: input.appId,
      tenantId: input.tenantId,
      idempotencyKey: input.idempotencyKey,
      description: input.reason ?? 'top-up refund',
      lines: [
        { accountId: cash.id, direction: 'debit', amountMinor: input.amountMinor },
        { accountId: gateway.id, direction: 'credit', amountMinor: input.amountMinor },
      ],
    },
    options,
  );
}

/** Refunds consumed usage: revenue is reversed into the customer's cash wallet. */
export async function refundUsage(
  store: LedgerStore,
  input: RefundInput,
  options: PostOptions = {},
): Promise<PostJournalResult> {
  const revenue = await requireAccountByCode(store, input.appId, input.tenantId, SYSTEM_ACCOUNTS.revenueUsage);
  const cash = await requireAccountByCode(store, input.appId, input.tenantId, `${SYSTEM_ACCOUNTS.userCash}:${input.customerId}`);
  return postJournal(
    store,
    {
      appId: input.appId,
      tenantId: input.tenantId,
      idempotencyKey: input.idempotencyKey,
      description: input.reason ?? 'usage refund',
      lines: [
        { accountId: revenue.id, direction: 'debit', amountMinor: input.amountMinor },
        { accountId: cash.id, direction: 'credit', amountMinor: input.amountMinor },
      ],
    },
    options,
  );
}
