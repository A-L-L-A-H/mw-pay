/**
 * Midtrans adapter. Snap for checkout, Core API for status, SHA-512 notification
 * signature with the Signature Secret Key (Midtrans access keys, 28 Oct 2026).
 * The Server Key authenticates API calls only; it does not verify webhooks.
 */

import { createHash, timingSafeEqual } from 'node:crypto';

export interface MidtransConfig {
  readonly isProduction: boolean;
  readonly clientKey: string;
  readonly serverKey: string;
  readonly signatureSecretKey: string;
}

export interface SnapCheckoutInput {
  readonly orderId: string;
  readonly amountMinor: bigint;
  readonly customer: { readonly email: string; readonly name?: string };
  readonly enabledPayments?: readonly string[];
  readonly callbacks?: { readonly finish?: string; readonly error?: string; readonly pending?: string };
  readonly metadata?: Record<string, unknown>;
}

export interface SnapCheckoutResult {
  readonly token: string;
  readonly redirectUrl: string;
}

export interface MidtransNotification {
  readonly order_id: string;
  readonly status_code: string;
  readonly gross_amount: string;
  readonly signature_key: string;
  readonly transaction_id?: string;
  readonly transaction_status: string;
  readonly fraud_status?: string;
  readonly payment_type?: string;
  readonly transaction_time?: string;
}

export type PaymentState = 'pending' | 'paid' | 'failed' | 'refunded';

export class MidtransError extends Error {
  override readonly name = 'MidtransError';
  constructor(readonly status: number, message: string, readonly body?: string) {
    super(message);
  }
}

const SNAP_BASE = {
  sandbox: 'https://app.sandbox.midtrans.com/snap/v1',
  production: 'https://app.midtrans.com/snap/v1',
} as const;

const CORE_BASE = {
  sandbox: 'https://api.sandbox.midtrans.com/v2',
  production: 'https://api.midtrans.com/v2',
} as const;

const DEFAULT_PAYMENTS = [
  'qris', 'gopay', 'shopeepay', 'dana', 'ovo',
  'bca_va', 'bni_va', 'bri_va', 'mandiri_va', 'cimb_va', 'permata_va', 'other_va',
] as const;

/** IDR has no minor unit below rupiah; micro amount must divide exactly. */
export function microToWholeRupiah(amountMinor: bigint): bigint {
  if (amountMinor < 0n) throw new Error('amount must not be negative');
  const MICRO = 1_000_000n;
  if (amountMinor % MICRO !== 0n) {
    throw new Error(`micro amount ${amountMinor} is not a whole rupiah amount`);
  }
  return amountMinor / MICRO;
}

/**
 * Midtrans notification signature: SHA512(order_id + status_code + gross_amount + SignatureSecretKey).
 * The Server Key must not be used here once the merchant has rotated keys.
 */
export function midtransSignature(
  orderId: string,
  statusCode: string,
  grossAmount: string,
  signatureSecretKey: string,
): string {
  return createHash('sha512').update(`${orderId}${statusCode}${grossAmount}${signatureSecretKey}`).digest('hex');
}

export function verifyMidtransNotification(
  notification: Pick<MidtransNotification, 'order_id' | 'status_code' | 'gross_amount' | 'signature_key'>,
  signatureSecretKey: string,
): boolean {
  if (!notification.signature_key || !signatureSecretKey) return false;
  const expected = midtransSignature(
    notification.order_id,
    notification.status_code,
    notification.gross_amount,
    signatureSecretKey,
  );
  const provided = notification.signature_key.toLowerCase();
  const left = Buffer.from(provided, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export function mapTransactionStatus(notification: Pick<MidtransNotification, 'transaction_status' | 'fraud_status'>): PaymentState {
  const status = notification.transaction_status;
  if (status === 'settlement') return 'paid';
  if (status === 'capture') return notification.fraud_status === 'accept' ? 'paid' : 'failed';
  if (status === 'pending' || status === 'authorize') return 'pending';
  if (status === 'refund' || status === 'partial_refund') return 'refunded';
  return 'failed';
}

export interface MidtransClientOptions {
  readonly fetch?: typeof fetch;
}

export class MidtransClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: MidtransConfig, options: MidtransClientOptions = {}) {
    this.fetchImpl = options.fetch ?? fetch;
  }

  private get snapBase(): string {
    return this.config.isProduction ? SNAP_BASE.production : SNAP_BASE.sandbox;
  }

  private get coreBase(): string {
    return this.config.isProduction ? CORE_BASE.production : CORE_BASE.sandbox;
  }

  private authHeader(): string {
    if (!this.config.serverKey) throw new MidtransError(500, 'MIDTRANS_SERVER_KEY is not configured');
    return `Basic ${Buffer.from(`${this.config.serverKey}:`).toString('base64')}`;
  }

  async createSnapCheckout(input: SnapCheckoutInput): Promise<SnapCheckoutResult> {
    if (!this.config.clientKey) throw new MidtransError(500, 'MIDTRANS_CLIENT_KEY is not configured');
    const grossAmount = microToWholeRupiah(input.amountMinor);
    const response = await this.fetchImpl(`${this.snapBase}/transactions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: this.authHeader(),
      },
      body: JSON.stringify({
        transaction_details: { order_id: input.orderId, gross_amount: Number(grossAmount) },
        customer_details: { email: input.customer.email, first_name: input.customer.name },
        enabled_payments: input.enabledPayments ?? [...DEFAULT_PAYMENTS],
        callbacks: input.callbacks,
        metadata: input.metadata,
      }),
    });

    if (!response.ok) {
      throw new MidtransError(response.status, `Midtrans Snap error ${response.status}`, await response.text());
    }
    const data = await response.json() as { token?: string; redirect_url?: string };
    if (!data.token || !data.redirect_url) {
      throw new MidtransError(502, 'Midtrans Snap response missing token or redirect_url');
    }
    return { token: data.token, redirectUrl: data.redirect_url };
  }

  async getStatus(orderId: string): Promise<MidtransNotification & { payment_state: PaymentState }> {
    const response = await this.fetchImpl(`${this.coreBase}/${encodeURIComponent(orderId)}/status`, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: this.authHeader() },
    });
    if (!response.ok) {
      throw new MidtransError(response.status, `Midtrans status error ${response.status}`, await response.text());
    }
    const data = await response.json() as MidtransNotification;
    return { ...data, payment_state: mapTransactionStatus(data) };
  }
}
