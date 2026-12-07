/** Typed client for the mw-pay v1 API. Amounts travel as decimal strings. */

export interface MwPayOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetch?: typeof fetch;
}

export interface MwPayCustomer {
  id: string;
  externalRef: string;
  email: string | null;
  createdAt: string;
}

export interface MwPayBalance {
  customerId: string;
  cashMinor: string;
  promoMinor: string;
  heldMinor: string;
  availableMinor: string;
  currency: string;
}

export interface MwPayInvoice {
  id: string;
  number: string;
  customerId: string;
  status: 'draft' | 'open' | 'paid' | 'void' | 'refunded';
  totalMinor: string;
  dueAt: string | null;
}

export interface MwPayIntent {
  id: string;
  status: 'requires_action' | 'processing' | 'succeeded' | 'failed' | 'canceled';
  amountMinor: string;
  checkoutUrl: string | null;
  replayed: boolean;
}

export interface MwPayHold {
  id: string;
  requestId: string;
  amountMinor: string;
  status: 'HELD' | 'CAPTURED' | 'VOID';
  replayed?: boolean;
}

export interface MwPayCapture {
  holdId: string;
  status: 'CAPTURED';
  cashMinor: string;
  promoMinor: string;
  overdrawn: boolean;
  replayed: boolean;
  journalId: string | null;
}

export class MwPayError extends Error {
  override readonly name = 'MwPayError';
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

interface RequestOptions {
  readonly body?: unknown;
  readonly idempotencyKey?: string;
}

export class MwPayClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: MwPayOptions) {
    this.fetchImpl = options.fetch ?? fetch;
  }

  private async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.options.token}`,
      Accept: 'application/json',
    };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;

    const response = await this.fetchImpl(`${this.options.baseUrl.replace(/\/$/, '')}${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });

    if (!response.ok) {
      const payload = await response.json().catch(() => ({})) as { error?: string; message?: string };
      throw new MwPayError(response.status, payload.error ?? 'HTTP_ERROR', payload.message ?? `mw-pay error ${response.status}`);
    }
    return await response.json() as T;
  }

  createCustomer(input: { externalRef: string; email?: string }): Promise<MwPayCustomer> {
    return this.request('POST', '/v1/customers', { body: input });
  }

  getBalance(customerId: string): Promise<MwPayBalance> {
    return this.request('GET', `/v1/customers/${encodeURIComponent(customerId)}/balance`);
  }

  createInvoice(input: { number: string; customerId: string; totalMinor: bigint; dueAt?: string }): Promise<MwPayInvoice> {
    return this.request('POST', '/v1/invoices', {
      body: { ...input, totalMinor: input.totalMinor.toString() },
    });
  }

  createPaymentIntent(
    input: { customerId: string; amountMinor: bigint; invoiceId?: string; provider?: string },
    opts: { idempotencyKey: string },
  ): Promise<MwPayIntent> {
    return this.request('POST', '/v1/payment-intents', {
      body: { ...input, amountMinor: input.amountMinor.toString() },
      idempotencyKey: opts.idempotencyKey,
    });
  }

  createHold(
    input: { customerId: string; requestId: string; amountMinor: bigint },
    opts: { idempotencyKey: string },
  ): Promise<MwPayHold> {
    return this.request('POST', '/v1/holds', {
      body: { ...input, amountMinor: input.amountMinor.toString() },
      idempotencyKey: opts.idempotencyKey,
    });
  }

  captureHold(
    holdId: string,
    input: { actualMinor: bigint },
    opts: { idempotencyKey: string },
  ): Promise<MwPayCapture> {
    return this.request('POST', `/v1/holds/${encodeURIComponent(holdId)}/capture`, {
      body: { actualMinor: input.actualMinor.toString() },
      idempotencyKey: opts.idempotencyKey,
    });
  }

  voidHold(
    holdId: string,
    opts: { idempotencyKey: string },
  ): Promise<{ holdId: string; status: 'VOID'; replayed: boolean }> {
    return this.request('POST', `/v1/holds/${encodeURIComponent(holdId)}/void`, {
      idempotencyKey: opts.idempotencyKey,
    });
  }

  refund(
    input: { customerId: string; amountMinor: bigint; reason?: string },
    opts: { idempotencyKey: string },
  ): Promise<{ journalId: string; replayed: boolean }> {
    return this.request('POST', '/v1/refunds', {
      body: { ...input, amountMinor: input.amountMinor.toString() },
      idempotencyKey: opts.idempotencyKey,
    });
  }
}
