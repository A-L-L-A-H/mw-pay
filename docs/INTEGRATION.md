# Integrating a consumer app with mw-pay

CALO (`mw-ai-gateway-stack`) is the first consumer. The same steps apply to the ISP portal and future SaaS apps.

## 1. Provision the app and tenant

```sql
INSERT INTO apps (id, name) VALUES ('app-calo', 'CALO');
INSERT INTO tenants (id, app_id, name) VALUES ('tenant-calo', 'app-calo', 'CALO Indonesia');
```

Create the system accounts for the tenant (chart of accounts). Per-customer wallet accounts use these codes:

| Code | Type | Normal balance |
|---|---|---|
| `CASH_GATEWAY` | asset | debit |
| `CASH_BANK` | asset | debit |
| `PROMO_FUND` | asset | debit |
| `USER_CASH:<customer_id>` | liability | credit |
| `USER_PROMO:<customer_id>` | liability | credit |
| `REVENUE_USAGE` | revenue | credit |
| `REVENUE_SUBSCRIPTION` | revenue | credit |
| `REFUND_PAYABLE` | liability | credit |
| `FEE_EXPENSE` | expense | debit |

## 2. Issue a service credential

Generate a random token, store only its SHA-256 in `service_credentials`, and hand the raw token to the consumer app as a secret. Bind it to one `app_id` + `tenant_id`.

## 3. Replace local wallet writes

CALO today writes `users.balance_micro_idr`, `promo_credit_micro_idr`, `wallet_ledger`, and `wallet_holds`. Migrate in this order:

1. **Top-up.** Replace the direct `creditWallet` call with `POST /v1/payment-intents`. `mw-pay` creates the intent, gets a Snap token, and posts `CASH_GATEWAY → USER_CASH` when Midtrans settles.
2. **Promo grant.** Replace `creditPromoWallet` with `POST /v1/admin/promo-grants` (`X-Admin-Key` + `Idempotency-Key` headers; body `{appId, tenantId, customerId, amountMinor, reason?}`). It posts `PROMO_FUND → USER_PROMO` and returns `{journalId, replayed}`.
3. **Pre-authorization.** Replace `preauthorize` with `POST /v1/holds`. No journal is written; availability is `cash + promo - active holds`.
4. **Settlement.** Replace `settle` with `POST /v1/holds/:id/capture` using the same `request_id`. Promo is consumed first. The response reports `cash_minor`, `promo_minor`, and `overdrawn`.
5. **Failure / refund.** Replace `refundHold` with `POST /v1/holds/:id/void`. Refunds use `POST /v1/refunds`.

During migration CALO keeps a read-only cache for UI speed, but `mw-pay` becomes the writer of record. Never credit both systems for the same event; the `request_id` / `idempotency_key` is the join.

## 4. SDK example

```ts
import { MwPayClient } from '@mw-pay/sdk';

const pay = new MwPayClient({
  baseUrl: 'https://pay.e-isp.id',
  token: process.env.MW_PAY_TOKEN!,
});

// 1. top-up intent
const intent = await pay.createPaymentIntent(
  { amountMinor: 150_000n * 1_000_000n, customer: { externalRef: userId, email } },
  { idempotencyKey: `topup:${requestId}` },
);
// redirect the user to intent.checkoutUrl

// 2. usage hold
const hold = await pay.createHold(
  { customerId, requestId, amountMinor: preauthMinor },
  { idempotencyKey: `hold:${requestId}` },
);

// 3. capture actual usage
const captured = await pay.captureHold(
  hold.id,
  { actualMinor, requestId },
  { idempotencyKey: `capture:${requestId}` },
);
if (captured.overdrawn) flagWalletOverdraft(customerId);
```

Rules:

- Every mutation carries a stable `Idempotency-Key` — including `POST /v1/holds`, `/v1/holds/:id/capture`, and `/v1/holds/:id/void`. Reusing a key returns the stored response; generate a new key only for a genuinely new operation. Suggested keys: `hold:<requestId>`, `capture:<holdId>`, `void:<holdId>`.
- Never send `app_id` or `tenant_id` in a body; they come from the bearer credential. Exception: admin routes (`/v1/admin/*`) take them in the body and require `X-Admin-Key`.
- Amounts are strings on the wire (bigint minor units), never JSON numbers.

## 5. Webhooks from mw-pay to the consumer

`mw-pay` writes one row per state change to `webhook_outbox` and delivers it to the consumer URL configured for the app:

```json
{
  "type": "payment_intent.succeeded",
  "app_id": "app-calo",
  "tenant_id": "tenant-calo",
  "data": { "payment_intent_id": "pi_...", "invoice_id": "inv_...", "amount_minor": "150000000000" },
  "occurred_at": "2026-12-07T00:00:00.000Z"
}
```

Verify the `X-Mw-Pay-Signature` header with the shared secret before applying the event. Delivery retries with backoff; after the retry limit the row moves to `DLQ` and is visible for replay.

## 6. What CALO deletes

After the migration is verified for one billing cycle: `wallet.ts` write paths, `wallet_holds`, `wallet_ledger`, `topup_events` writes, and the direct Midtrans route. `routes/midtrans.ts` can be deleted once no other code imports it. Keep `usage_logs` for analytics; it is no longer the billing source.
