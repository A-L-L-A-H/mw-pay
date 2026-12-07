# mw-pay

Centralized billing, double-entry accounting, and payment gateway for the A-L-L-A-H ecosystem.

Repository: `A-L-L-A-H/mw-pay` · branch `dev` · runtime Bun 1.4.5 + TypeScript · datastore PostgreSQL.

## Purpose

`mw-pay` owns money state for every ecosystem product. Consumer apps (CALO, ISP portal, SaaS apps) hold no balances and sign no payment API calls. They call `mw-pay` with a service credential and a stable `idempotency_key`.

- `mw-pay` is **financial accounting**: chart of accounts, immutable journal entries, invoices, holds/captures/refunds, gateway reconciliation.
- `mw-ledger` (ROCK IT @ IT!) is **cryptographic evidence**: append-only hash-chained events. It receives audit events from `mw-pay`; it is not a substitute for the accounting ledger.

## Modules (planned)

| Path | Responsibility |
|---|---|
| `packages/ledger` | Double-entry engine. Balanced journal posting, account balances, idempotent money movement. |
| `packages/billing` | Invoices, payment intents, usage holds/captures/voids, refunds. |
| `packages/gateway` | Payment provider adapters. Midtrans Snap/Core API first. |
| `packages/api` | HTTP API (Fastify + TypeBox), service auth, webhook receiver, outbox worker. |
| `packages/sdk` | Typed client and contract types for consumers. |
| `migrations` | PostgreSQL schema. |
| `docs` | ADR, architecture, deployment, integration guide. |

## Invariants

1. Money is stored in `BIGINT` minor units. IDR uses micro units (`1 IDR = 1_000_000 micro`) for CALO compatibility.
2. Every journal entry has at least two lines; debits equal credits exactly. Entries are append-only; corrections are new entries.
3. Money movement is idempotent per `(app_id, idempotency_key)`; the first response is cached and replayed.
4. Tenant isolation is enforced from the authenticated service credential, never from the request body.
5. Gateway webhook signatures use the Midtrans **Signature Secret Key** + SHA-512 (`order_id + status_code + gross_amount + key`), not the Server Key.
6. No secret in git. `.env.example` contains variable names only.

## Status

Design and skeleton. See `docs/ARCHITECTURE.md`, `docs/INTEGRATION.md`, and `docs/DEPLOYMENT.md`.
