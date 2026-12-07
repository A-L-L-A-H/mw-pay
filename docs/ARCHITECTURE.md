# mw-pay Architecture

## Scope and non-goals

`mw-pay` is the single financial system of record for ecosystem products. It owns:

- multi-app / multi-tenant boundaries (`app_id`, `tenant_id` derived from service credentials)
- double-entry accounting (chart of accounts, immutable journal entries, balances)
- billing primitives (invoice, payment intent, usage hold/capture/void/refund)
- payment gateway adapter layer (Midtrans first, extensible)
- webhook receiver, idempotency, retry/DLQ, reconciliation
- typed API contract and consumer SDK

It does **not** replace `mw-ledger` / ROCK IT @ IT!. `mw-ledger` remains the cryptographic evidence ledger; `mw-pay` emits signed audit events to it for journal postings and gateway state changes.

## Audit findings that drive the design

| Source | Existing behavior | Consequence |
|---|---|---|
| `mw-ai-gateway-stack/apps/edge-api/src/wallet.ts` | wallet SQLite `balance_micro_idr`, `promo_credit_micro_idr`, `wallet_ledger` append-only log, `wallet_holds` with HELD/SETTLED/REFUNDED | One-off double-bucket model per app; no chart of accounts, no cross-app reporting; `refundHold` and `settle` use different ledger types |
| `mw-ai-gateway-stack/apps/edge-api/src/routes/billing.ts` | topup events, internal/Midtrans provider, webhook writes wallet directly | Webhook processing, wallet credit, and invoice state coupled in one handler; retry is best-effort |
| `mw-ai-gateway-stack/apps/edge-api/src/routes/midtrans.ts` | signature `SHA256(order_id + status_code + gross_amount + ServerKey)` | Invalid after a new Server Key is generated; must move to Signature Secret Key + SHA-512 |
| `A-L-L-A-H.COM/addons/works/models/isp_commercial.ts` | `isp.plan`, `isp.subscription`, `isp.invoice` with `company_id` | Tenant boundary example; ISP workflow stays in the consumer app and calls `mw-pay` for settlement |
| `mw-ledger/README.md` | append-only stream, SHA-256 hash chain, Ed25519 signatures, Merkle checkpoints | Evidence layer, not double-entry accounting; integration via audit event emission |

## Domain model

### Accounts

- `accounts`: chart of accounts. `code` unique per `(app_id, tenant_id)`. `type` in `asset | liability | equity | revenue | expense`. `currency` (default `IDR`), `normal_balance` (`debit | credit`), `is_system`.
- System accounts seeded per app+tenant:
  - `CASH_GATEWAY` (asset): money received from gateway clearing.
  - `CASH_BANK` (asset): manually settled bank transfers.
  - `USER_CASH` (liability): customer prepaid cash balance.
  - `USER_PROMO` (liability): promotional credit balance.
  - `REVENUE_USAGE` (revenue): consumed AI tokens / services.
  - `REVENUE_SUBSCRIPTION` (revenue): ISP / SaaS subscriptions.
  - `REFUND_PAYABLE` (liability): refunds owed to customers.
  - `FEE_EXPENSE` (expense): gateway fees.

### Journal entries

- `journal_entries`: immutable header. Fields: `app_id`, `tenant_id`, `idempotency_key`, `occurred_at`, `description`, `metadata_json`, `created_at`. `UNIQUE(app_id, tenant_id, idempotency_key)`.
- `journal_lines`: `journal_id`, `account_id`, `direction` (`debit | credit`), `amount_minor` (`BIGINT`, positive). `CHECK (amount_minor > 0)`.
- Posting rule: at least 2 lines, sum(debit) = sum(credit), same currency. Corrections are new entries with `reverses_journal_id` pointing to the original. No row is ever updated or deleted.
- Balances are derived by `SUM` over lines; a materialized `account_balances` projection may be added for reporting but never authoritative.

### Billing objects

- `customers`: `external_ref` (consumer app user id), `email`, `metadata_json`. Unique per `(app_id, tenant_id, external_ref)`.
- `invoices`: `number`, `customer_id`, `status` (`draft | open | paid | void | refunded`), `currency`, `total_minor`, `due_at`, `metadata_json`.
- `payment_intents`: `invoice_id?`, `customer_id`, `provider`, `amount_minor`, `status` (`requires_action | processing | succeeded | failed | canceled`), `provider_order_id`, `idempotency_key`.
- `holds`: `customer_id`, `request_id`, `amount_minor`, `promo_minor`, `cash_minor`, `status` (`HELD | CAPTURED | VOID`), `expires_at`.
- `refunds`: `payment_intent_id`, `amount_minor`, `reason`, `status`.
- `webhook_events`: provider, event id, raw payload hash, signature status, processing status (`RECEIVED | PROCESSED | FAILED | DLQ`), attempts, `next_retry_at`.
- `webhook_outbox`: per-consumer delivery of settled billing events; same retry/DLQ pattern.
- `reconciliation_runs`: provider, period, expected total, reported total, discrepancy, status.

### Posting examples (micro-IDR)

- Top-up paid: debit `CASH_GATEWAY` 100_000_000_000, credit `USER_CASH` 100_000_000_000.
- Promo grant: debit `PROMO_FUND` 10_000_000_000, credit `USER_PROMO` 10_000_000_000.
- Usage hold: no journal yet; reservation only.
- Usage capture: debit `USER_CASH` (cash part) + `USER_PROMO` (promo part), credit `REVENUE_USAGE`.
- Void hold: release reservation; no journal.
- Refund: debit `REFUND_PAYABLE`, credit `CASH_GATEWAY`; offsetting entry moves from `USER_CASH` to `REFUND_PAYABLE` when applicable.

## API surface (v1)

All endpoints require `Authorization: Bearer <service-token>` and `Idempotency-Key` on mutations.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/customers` | upsert customer by `external_ref` |
| `GET` | `/v1/customers/:id/balance` | cash + promo minor balances |
| `POST` | `/v1/invoices` | create invoice |
| `POST` | `/v1/payment-intents` | create intent; returns adapter checkout payload |
| `GET` | `/v1/payment-intents/:id` | poll status |
| `POST` | `/v1/holds` | reserve usage funds |
| `POST` | `/v1/holds/:id/capture` | settle actual usage (idempotent per request) |
| `POST` | `/v1/holds/:id/void` | release reservation |
| `POST` | `/v1/refunds` | refund a settled intent |
| `GET` | `/v1/journal-entries` | read-only journal for audit/reporting |
| `POST` | `/v1/webhooks/:provider` | gateway callback, signature-verified |
| `GET` | `/health` | liveness/readiness |

Request/response schemas are TypeBox and published as OpenAPI 3.1 plus a TypeScript SDK type package.

## Gateway adapter layer

```ts
interface PaymentGateway {
  createCheckout(input: CheckoutInput): Promise<CheckoutResult>;
  verifyWebhook(raw: Buffer, headers: Headers): WebhookVerification;
  getStatus(providerOrderId: string): Promise<ProviderStatus>;
  refund(input: RefundInput): Promise<ProviderRefund>;
}
```

Midtrans adapter specifics:

- Client Key: browser-facing Snap token initialization.
- Server Key: HTTP Basic auth for Snap/Core API calls.
- Signature Secret Key: webhook signature only.
- Signature: `SHA512(order_id + status_code + gross_amount + SignatureSecretKey)`, constant-time compare, raw body preserved for verification.
- Status mapping: `settlement` or `capture+accept` → paid; `pending` → processing; `deny`/`cancel`/`expire`/`capture+deny` → failed.

Source: Midtrans docs via Context7 (`docs.midtrans.com/docs/access-keys`, `docs.midtrans.com/docs/https-notification-webhooks`), read 2026-12-07.

## Multi-tenancy and security

- Service credentials are hashed at rest; scopes are per `(app_id, tenant_id)`.
- `app_id` and `tenant_id` come from the credential. Body-supplied values are rejected.
- Every mutating request requires `Idempotency-Key`; replay returns the stored response.
- Webhook payloads accept unknown fields but reject invalid signatures, unknown providers, and mismatched amounts.
- Outbox retry uses exponential backoff with a dead-letter queue; no silent drops.
- Send signed audit events to `mw-ledger` for journal postings, webhook state changes, and reconciliation outcomes.

## Data flow: CALO top-up (target state)

1. CALO calls `POST /v1/payment-intents` with `amount_minor`, `customer.external_ref`, idempotency key.
2. `mw-pay` creates a pending intent and calls Midtrans Snap with Server Key.
3. Midtrans calls `/v1/webhooks/midtrans`; `mw-pay` verifies with Signature Secret Key + SHA-512.
4. On success, in one DB transaction: mark intent paid, post `CASH_GATEWAY → USER_CASH`, emit webhook event + outbox event + mw-ledger audit event.
5. Outbox tells CALO "invoice paid, grant usage credit"; CALO reconciles by reading `/v1/customers/:id/balance`.

## Deployment

Bun + Fastify container, PostgreSQL 16, Coolify-managed. Compose file and `.env.example` will be added under T04. No SSH-based production deploy.
