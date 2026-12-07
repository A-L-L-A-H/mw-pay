import { createHash } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyReply } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { MidtransClient, mapTransactionStatus, verifyMidtransNotification } from '../../gateway/src/midtrans.ts';
import {
  LedgerError,
  captureHold,
  createHold,
  customerBalance,
  grantPromo,
  refundTopUp,
  topUp,
  voidHold,
} from '../../ledger/src/ledger.ts';
import type { AppConfig } from './config.ts';
import type { PgStore } from './pg-store.ts';

declare module 'fastify' {
  interface FastifyRequest {
    auth?: { appId: string; tenantId: string; scopes: string[] };
  }
}

function httpError(statusCode: number, message: string): { readonly statusCode: number; readonly message: string } {
  return { statusCode, message };
}

function parseMinor(value: string, field: string): bigint {
  if (!/^\d+$/.test(value)) throw httpError(400, `${field} must be a non-negative integer string`);
  return BigInt(value);
}

function minorString(value: bigint): string {
  return value.toString();
}

function requireIdempotencyKey(request: FastifyRequest): string {
  const key = request.headers['idempotency-key'];
  if (typeof key !== 'string' || key.length < 8) {
    throw httpError(400, 'Idempotency-Key header is required');
  }
  return key;
}

function grossToMinor(gross: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(gross);
  if (!match) throw httpError(400, 'invalid gross_amount');
  const whole = match[1] ?? '0';
  const fraction = (match[2] ?? '').padEnd(6, '0');
  return BigInt(whole) * 1_000_000n + BigInt(fraction);
}

export function buildServer(options: { store: PgStore; config: AppConfig; midtrans?: MidtransClient }): FastifyInstance {
  const { store, config, midtrans } = options;
  const app = Fastify({ logger: { level: config.logLevel } }).withTypeProvider<TypeBoxTypeProvider>();

  app.decorateRequest('auth', null as unknown as FastifyRequest['auth']);

  app.addHook('preHandler', async (request) => {
    const path = request.url.split('?')[0] ?? '';
    if (path === '/health' || path.startsWith('/v1/webhooks/')) return;
    if (path.startsWith('/v1/admin/')) {
      const adminKey = request.headers['x-admin-key'];
      if (!config.adminApiKey || typeof adminKey !== 'string' || adminKey !== config.adminApiKey) {
        throw httpError(401, 'invalid admin key');
      }
      return;
    }
    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw httpError(401, 'missing bearer token');
    const token = header.slice('Bearer '.length);
    const credential = await store.findCredentialByTokenHash(createHash('sha256').update(token).digest('hex'));
    if (!credential) throw httpError(401, 'invalid service credential');
    request.auth = credential;
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof LedgerError) {
      const status = error.code === 'INSUFFICIENT_FUNDS' ? 409
        : error.code === 'CROSS_TENANT' ? 403
        : error.code === 'HOLD_NOT_FOUND' || error.code === 'ACCOUNT_NOT_FOUND' ? 404
        : 400;
      return reply.code(status).send({ error: error.code, message: error.message });
    }
    if ((error as { statusCode?: number }).statusCode) {
      const status = (error as { statusCode: number }).statusCode;
      return reply.code(status).send({ error: (error as { message: string }).message });
    }
    return reply.code(500).send({ error: 'INTERNAL', message: (error as Error).message });
  });

  app.get('/health', async () => {
    try {
      await store.pool.query('SELECT 1');
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });

  app.post('/v1/admin/tenants', {
    schema: {
      body: Type.Object({
        appId: Type.String({ minLength: 1 }),
        tenantId: Type.String({ minLength: 1 }),
        tenantName: Type.String({ minLength: 1 }),
        credentialName: Type.String({ minLength: 1 }),
      }),
    },
  }, async (request) => {
    const body = request.body as {
      appId: string;
      tenantId: string;
      tenantName: string;
      credentialName: string;
    };
    const rawToken = crypto.randomUUID().replace(/-/g, '');
    const tokenSha256 = createHash('sha256').update(rawToken).digest('hex');
    await store.provisionTenant({
      appId: body.appId,
      tenantId: body.tenantId,
      tenantName: body.tenantName,
      credentialName: body.credentialName,
      tokenSha256,
    });
    return { appId: body.appId, tenantId: body.tenantId, token: rawToken };
  });

  app.post('/v1/admin/promo-grants', {
    schema: {
      body: Type.Object({
        appId: Type.String({ minLength: 1 }),
        tenantId: Type.String({ minLength: 1 }),
        customerId: Type.String({ minLength: 1 }),
        amountMinor: Type.String({ pattern: '^\\d+$' }),
        reason: Type.Optional(Type.String()),
      }),
    },
  }, async (request) => {
    requireIdempotencyKey(request);
    const body = request.body as {
      appId: string; tenantId: string; customerId: string; amountMinor: string; reason?: string;
    };
    const customer = await store.getCustomer(body.appId, body.tenantId, body.customerId);
    if (!customer) throw httpError(404, 'customer not found');
    const amountMinor = parseMinor(body.amountMinor, 'amountMinor');
    if (amountMinor <= 0n) throw httpError(400, 'amountMinor must be positive');
    const result = await grantPromo(store, {
      appId: body.appId,
      tenantId: body.tenantId,
      customerId: body.customerId,
      amountMinor,
      idempotencyKey: requireIdempotencyKey(request),
      description: body.reason ?? 'promo grant',
    });
    return { journalId: result.entry.id, replayed: result.replayed };
  });

  app.post('/v1/customers', {
    schema: {
      body: Type.Object({
        externalRef: Type.String({ minLength: 1 }),
        email: Type.Optional(Type.String({ format: 'email' })),
      }),
    },
  }, async (request) => {
    const { appId, tenantId } = request.auth as { appId: string; tenantId: string };
    const body = request.body as { externalRef: string; email?: string };
    const customer = await store.ensureCustomer(appId, tenantId, body.externalRef, body.email);
    return { ...customer, createdAt: customer.createdAt };
  });

  app.get('/v1/customers/:id/balance', {
    schema: { params: Type.Object({ id: Type.String() }) },
  }, async (request: FastifyRequest<{ Params: { id: string } }>) => {
    const { appId, tenantId } = request.auth as { appId: string; tenantId: string };
    const id = request.params.id;
    const customer = await store.getCustomer(appId, tenantId, id);
    if (!customer) throw httpError(404, 'customer not found');
    const balance = await customerBalance(store, appId, tenantId, customer.id);
    return {
      customerId: customer.id,
      cashMinor: minorString(balance.cashMinor),
      promoMinor: minorString(balance.promoMinor),
      heldMinor: minorString(balance.heldMinor),
      availableMinor: minorString(balance.availableMinor),
      currency: 'IDR',
    };
  });

  app.post('/v1/invoices', {
    schema: {
      body: Type.Object({
        number: Type.String({ minLength: 1 }),
        customerId: Type.String(),
        totalMinor: Type.String({ pattern: '^\\d+$' }),
        dueAt: Type.Optional(Type.String()),
      }),
    },
  }, async (request) => {
    const { appId, tenantId } = request.auth as { appId: string; tenantId: string };
    const body = request.body as { number: string; customerId: string; totalMinor: string; dueAt?: string };
    const customer = await store.getCustomer(appId, tenantId, body.customerId);
    if (!customer) throw httpError(404, 'customer not found');
    const invoice = await store.createInvoice({
      appId,
      tenantId,
      number: body.number,
      customerId: body.customerId,
      totalMinor: parseMinor(body.totalMinor, 'totalMinor'),
      dueAt: body.dueAt,
    });
    return { ...invoice, totalMinor: minorString(invoice.totalMinor) };
  });

  app.post('/v1/payment-intents', {
    schema: {
      body: Type.Object({
        customerId: Type.String(),
        amountMinor: Type.String({ pattern: '^\\d+$' }),
        invoiceId: Type.Optional(Type.String()),
        provider: Type.Optional(Type.String()),
      }),
    },
  }, async (request) => {
    const { appId, tenantId } = request.auth as { appId: string; tenantId: string };
    const body = request.body as {
      customerId: string; amountMinor: string; invoiceId?: string; provider?: string;
    };
    const key = requireIdempotencyKey(request);
    const customer = await store.getCustomer(appId, tenantId, body.customerId);
    if (!customer) throw httpError(404, 'customer not found');
    const amountMinor = parseMinor(body.amountMinor, 'amountMinor');
    if (amountMinor <= 0n) throw httpError(400, 'amountMinor must be positive');

    const { intent, replayed } = await store.createIntent({
      appId,
      tenantId,
      invoiceId: body.invoiceId,
      customerId: body.customerId,
      provider: body.provider ?? 'midtrans',
      amountMinor,
      idempotencyKey: key,
    });

    let checkoutUrl: string | null = null;
    if (!replayed && intent.status === 'requires_action' && midtrans) {
      const customer = await store.getCustomer(appId, tenantId, body.customerId);
      if (!customer) throw httpError(404, 'customer not found');
      const checkout = await midtrans.createSnapCheckout({
        orderId: intent.id,
        amountMinor: intent.amountMinor,
        customer: { email: customer.email ?? 'no-reply@mw-pay.local' },
        metadata: { appId, tenantId, invoiceId: intent.invoiceId },
      });
      await store.setIntentProviderOrder(intent.id, intent.id);
      checkoutUrl = checkout.redirectUrl;
    }

    return {
      id: intent.id,
      status: intent.status,
      amountMinor: minorString(intent.amountMinor),
      checkoutUrl,
      replayed,
    };
  });

  app.get('/v1/payment-intents/:id', {
    schema: { params: Type.Object({ id: Type.String() }) },
  }, async (request: FastifyRequest<{ Params: { id: string } }>) => {
    const { appId, tenantId } = request.auth as { appId: string; tenantId: string };
    const id = request.params.id;
    const intent = await store.getIntent(appId, tenantId, id);
    if (!intent) throw httpError(404, 'payment intent not found');
    return { ...intent, amountMinor: minorString(intent.amountMinor) };
  });

  app.post('/v1/holds', {
    schema: {
      body: Type.Object({
        customerId: Type.String(),
        requestId: Type.String({ minLength: 1 }),
        amountMinor: Type.String({ pattern: '^\\d+$' }),
      }),
    },
  }, async (request) => {
    const { appId, tenantId } = request.auth as { appId: string; tenantId: string };
    requireIdempotencyKey(request);
    const body = request.body as { customerId: string; requestId: string; amountMinor: string };
    const customer = await store.getCustomer(appId, tenantId, body.customerId);
    if (!customer) throw httpError(404, 'customer not found');
    const result = await createHold(store, {
      appId,
      tenantId,
      customerId: body.customerId,
      requestId: body.requestId,
      amountMinor: parseMinor(body.amountMinor, 'amountMinor'),
    });
    return {
      ...result.hold,
      amountMinor: minorString(result.hold.amountMinor),
      replayed: result.replayed,
    };
  });

  app.post('/v1/holds/:id/capture', {
    schema: {
      params: Type.Object({ id: Type.String() }),
      body: Type.Object({ actualMinor: Type.String({ pattern: '^\\d+$' }) }),
    },
  }, async (request: FastifyRequest<{ Params: { id: string }; Body: { actualMinor: string } }>) => {
    const { appId, tenantId } = request.auth as { appId: string; tenantId: string };
    requireIdempotencyKey(request);
    const hold = await store.findHoldById(appId, tenantId, request.params.id);
    if (!hold) throw httpError(404, 'hold not found');
    const captured = await captureHold(store, {
      appId,
      tenantId,
      customerId: hold.customerId,
      requestId: hold.requestId,
      actualMinor: parseMinor(request.body.actualMinor, 'actualMinor'),
    });
    return {
      holdId: captured.hold.id,
      status: captured.hold.status,
      cashMinor: minorString(captured.cashMinor),
      promoMinor: minorString(captured.promoMinor),
      overdrawn: captured.overdrawn,
      replayed: captured.replayed,
      journalId: captured.journal?.id ?? null,
    };
  });

  app.post('/v1/holds/:id/void', {
    schema: { params: Type.Object({ id: Type.String() }) },
  }, async (request: FastifyRequest<{ Params: { id: string } }>) => {
    const { appId, tenantId } = request.auth as { appId: string; tenantId: string };
    requireIdempotencyKey(request);
    const id = request.params.id;
    const hold = await store.findHoldById(appId, tenantId, id);
    if (!hold) throw httpError(404, 'hold not found');
    const result = await voidHold(store, {
      appId,
      tenantId,
      customerId: hold.customerId,
      requestId: hold.requestId,
    });
    return { holdId: result.hold.id, status: result.hold.status, replayed: result.replayed };
  });

  app.post('/v1/refunds', {
    schema: {
      body: Type.Object({
        customerId: Type.String(),
        amountMinor: Type.String({ pattern: '^\\d+$' }),
        reason: Type.Optional(Type.String()),
      }),
    },
  }, async (request) => {
    const { appId, tenantId } = request.auth as { appId: string; tenantId: string };
    const body = request.body as { customerId: string; amountMinor: string; reason?: string };
    const key = requireIdempotencyKey(request);
    const customer = await store.getCustomer(appId, tenantId, body.customerId);
    if (!customer) throw httpError(404, 'customer not found');
    const result = await refundTopUp(store, {
      appId,
      tenantId,
      customerId: body.customerId,
      amountMinor: parseMinor(body.amountMinor, 'amountMinor'),
      idempotencyKey: `refund:${key}`,
      reason: body.reason,
    });
    return { journalId: result.entry.id, replayed: result.replayed };
  });

  app.get('/v1/journal-entries', {
    schema: {
      querystring: Type.Object({
        limit: Type.Optional(Type.Number()),
        offset: Type.Optional(Type.Number()),
      }),
    },
  }, async (request: FastifyRequest<{ Querystring: { limit?: number; offset?: number } }>) => {
    const { appId, tenantId } = request.auth as { appId: string; tenantId: string };
    const limit = Math.min(Number(request.query.limit ?? 50), 200);
    const offset = Number(request.query.offset ?? 0);
    if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset) || limit < 1 || offset < 0) {
      throw httpError(400, 'invalid pagination');
    }
    const entries = await store.listJournalEntries(appId, tenantId, limit, offset);
    return {
      entries: entries.map((entry) => ({
        ...entry,
        lines: entry.lines.map((line) => ({ ...line, amountMinor: minorString(line.amountMinor) })),
      })),
      limit,
      offset,
    };
  });

  app.post('/v1/webhooks/midtrans', async (request) => {
    if (!config.midtrans) throw httpError(503, 'Midtrans is not configured');
    const payload = request.body as {
      order_id?: string;
      status_code?: string;
      gross_amount?: string;
      signature_key?: string;
      transaction_id?: string;
      transaction_status?: string;
      fraud_status?: string;
    };
    if (!payload.order_id || !payload.status_code || !payload.gross_amount || !payload.signature_key || !payload.transaction_status) {
      throw httpError(400, 'invalid Midtrans notification');
    }

    const orderId = String(payload.order_id);
    const intent = await store.findIntentByOrderId(orderId);
    if (!intent) throw httpError(404, 'payment intent not found');

    const payloadSha256 = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const signatureValid = verifyMidtransNotification({
      order_id: orderId,
      status_code: payload.status_code,
      gross_amount: payload.gross_amount,
      signature_key: payload.signature_key,
    }, config.midtrans.signatureSecretKey);

    if (!signatureValid) {
      await store.recordWebhookEvent({
        appId: intent.appId,
        tenantId: intent.tenantId,
        provider: 'midtrans',
        providerEventId: payload.transaction_id,
        payloadSha256,
        payload,
        signatureValid: false,
        status: 'FAILED',
      });
      throw httpError(400, 'invalid Midtrans signature');
    }

    const grossMinor = grossToMinor(payload.gross_amount);
    if (grossMinor !== intent.amountMinor) {
      await store.recordWebhookEvent({
        appId: intent.appId,
        tenantId: intent.tenantId,
        provider: 'midtrans',
        providerEventId: payload.transaction_id,
        payloadSha256,
        payload,
        signatureValid: true,
        status: 'FAILED',
      });
      throw httpError(400, 'webhook amount mismatch');
    }

    const state = mapTransactionStatus({
      transaction_status: payload.transaction_status,
      fraud_status: payload.fraud_status,
    });

    // Process webhook regardless of current intent status to handle idempotent retries
    if (state === 'paid') {
      if (intent.status !== 'succeeded') {
        await topUp(store, {
          appId: intent.appId,
          tenantId: intent.tenantId,
          customerId: intent.customerId,
          amountMinor: intent.amountMinor,
          idempotencyKey: `topup:${intent.id}`,
          description: `Midtrans ${payload.transaction_id ?? orderId}`,
        });
        await store.markIntentStatus(intent.id, 'succeeded');
        if (intent.invoiceId) await store.markInvoicePaid(intent.appId, intent.tenantId, intent.invoiceId);
        await store.enqueueOutbox({
          appId: intent.appId,
          tenantId: intent.tenantId,
          eventType: 'payment_intent.succeeded',
          payload: {
            payment_intent_id: intent.id,
            invoice_id: intent.invoiceId,
            amount_minor: minorString(intent.amountMinor),
            provider: 'midtrans',
            occurred_at: new Date().toISOString(),
          },
        });
      }
    } else if (state === 'failed') {
      if (intent.status !== 'failed') {
        await store.markIntentStatus(intent.id, 'failed');
      }
    } else if (state === 'refunded') {
      if (intent.status !== 'failed') {
        await store.markIntentStatus(intent.id, 'failed');
      }
    } else {
      if (intent.status === 'requires_action') {
        await store.markIntentStatus(intent.id, 'processing');
      }
    }

    await store.recordWebhookEvent({
      appId: intent.appId,
      tenantId: intent.tenantId,
      provider: 'midtrans',
      providerEventId: payload.transaction_id,
      payloadSha256,
      payload,
      signatureValid: true,
      status: 'PROCESSED',
    });
    return { status: state, duplicate: intent.status === 'succeeded' || (state === 'failed' && intent.status === 'failed') };
  });

  return app;
}