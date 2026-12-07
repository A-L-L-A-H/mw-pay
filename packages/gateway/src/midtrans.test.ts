import { describe, expect, test } from 'bun:test';
import {
  MidtransClient,
  MidtransError,
  mapTransactionStatus,
  microToWholeRupiah,
  midtransSignature,
  verifyMidtransNotification,
  type MidtransConfig,
} from './midtrans.ts';

const CONFIG: MidtransConfig = {
  isProduction: false,
  clientKey: 'client-key',
  serverKey: 'server-key',
  signatureSecretKey: 'sig-secret',
};

// SHA512('order-1' + '200' + '150000.00' + 'sig-secret')
const VECTOR = 'fd848f14138392301dd7753aa12b0e072b0afd669f5d2c96a4049515129096d1259757d1e49adea56b9182259beadae5cfb20d84b6cd0e2527740005b35c827c';

describe('signature verification', () => {
  test('matches the SHA-512 vector with the Signature Secret Key', () => {
    expect(midtransSignature('order-1', '200', '150000.00', 'sig-secret')).toBe(VECTOR);
  });

  test('accepts a valid notification', () => {
    expect(verifyMidtransNotification({
      order_id: 'order-1',
      status_code: '200',
      gross_amount: '150000.00',
      signature_key: VECTOR,
    }, 'sig-secret')).toBe(true);
  });

  test('rejects a tampered amount, a wrong key, and a Server-Key signature', () => {
    const base = {
      order_id: 'order-1',
      status_code: '200',
      gross_amount: '150000.00',
      signature_key: VECTOR,
    };
    expect(verifyMidtransNotification({ ...base, gross_amount: '1.00' }, 'sig-secret')).toBe(false);
    expect(verifyMidtransNotification(base, 'other-secret')).toBe(false);

    const serverKeySignature = midtransSignature('order-1', '200', '150000.00', 'server-key');
    expect(verifyMidtransNotification({ ...base, signature_key: serverKeySignature }, 'sig-secret')).toBe(false);
  });

  test('rejects empty signature or empty secret', () => {
    expect(verifyMidtransNotification({
      order_id: 'o', status_code: '200', gross_amount: '1.00', signature_key: '',
    }, 'sig-secret')).toBe(false);
    expect(verifyMidtransNotification({
      order_id: 'o', status_code: '200', gross_amount: '1.00', signature_key: VECTOR,
    }, '')).toBe(false);
  });
});

describe('status mapping', () => {
  test('maps settlement to paid', () => {
    expect(mapTransactionStatus({ transaction_status: 'settlement' })).toBe('paid');
  });

  test('capture depends on fraud_status', () => {
    expect(mapTransactionStatus({ transaction_status: 'capture', fraud_status: 'accept' })).toBe('paid');
    expect(mapTransactionStatus({ transaction_status: 'capture', fraud_status: 'deny' })).toBe('failed');
    expect(mapTransactionStatus({ transaction_status: 'capture' })).toBe('failed');
  });

  test('pending stays pending; refunds are separate', () => {
    expect(mapTransactionStatus({ transaction_status: 'pending' })).toBe('pending');
    expect(mapTransactionStatus({ transaction_status: 'refund' })).toBe('refunded');
    expect(mapTransactionStatus({ transaction_status: 'partial_refund' })).toBe('refunded');
  });

  test('deny, cancel, expire, and unknown become failed', () => {
    for (const status of ['deny', 'cancel', 'expire', 'failure', 'whatever']) {
      expect(mapTransactionStatus({ transaction_status: status })).toBe('failed');
    }
  });
});

describe('amount conversion', () => {
  test('converts whole-rupiah micro amounts exactly', () => {
    expect(microToWholeRupiah(150_000n * 1_000_000n)).toBe(150_000n);
    expect(microToWholeRupiah(0n)).toBe(0n);
  });

  test('rejects fractional rupiah and negative amounts', () => {
    expect(() => microToWholeRupiah(1n)).toThrow('not a whole rupiah amount');
    expect(() => microToWholeRupiah(-1_000_000n)).toThrow('must not be negative');
  });
});

describe('Snap checkout', () => {
  test('posts to sandbox Snap with Basic Server Key and the rupiah amount', async () => {
    let captured: { url: string; init: RequestInit } | undefined;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      captured = { url: String(url), init: init ?? {} };
      return new Response(JSON.stringify({ token: 'snap-token', redirect_url: 'https://snap.example/redirect' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const client = new MidtransClient(CONFIG, { fetch: fetchImpl });
    const result = await client.createSnapCheckout({
      orderId: 'order-1',
      amountMinor: 150_000n * 1_000_000n,
      customer: { email: 'buyer@example.com', name: 'Buyer' },
      metadata: { invoiceId: 'inv-1' },
    });

    expect(result).toEqual({ token: 'snap-token', redirectUrl: 'https://snap.example/redirect' });
    expect(captured?.url).toBe('https://app.sandbox.midtrans.com/snap/v1/transactions');
    const headers = captured?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Basic ${Buffer.from('server-key:').toString('base64')}`);
    const body = JSON.parse(String(captured?.init.body));
    expect(body.transaction_details).toEqual({ order_id: 'order-1', gross_amount: 150_000 });
    expect(body.customer_details.email).toBe('buyer@example.com');
    expect(body.metadata).toEqual({ invoiceId: 'inv-1' });
  });

  test('surfaces provider errors with status and body', async () => {
    const fetchImpl = (async () => new Response('{"error_message":"bad"}', { status: 401 })) as unknown as typeof fetch;
    const client = new MidtransClient(CONFIG, { fetch: fetchImpl });
    await expect(client.createSnapCheckout({
      orderId: 'order-1',
      amountMinor: 1_000_000n,
      customer: { email: 'buyer@example.com' },
    })).rejects.toBeInstanceOf(MidtransError);
  });

  test('refuses to call Snap without a configured Server Key', async () => {
    const client = new MidtransClient({ ...CONFIG, serverKey: '' }, {
      fetch: (async () => new Response('{}')) as unknown as typeof fetch,
    });
    await expect(client.createSnapCheckout({
      orderId: 'order-1',
      amountMinor: 1_000_000n,
      customer: { email: 'buyer@example.com' },
    })).rejects.toMatchObject({ status: 500 });
  });
});
