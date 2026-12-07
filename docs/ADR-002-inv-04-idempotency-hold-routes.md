# ADR-002: INV-04 Idempotency-Key enforcement on hold/capture/void routes

**Date:** 2026-12-08
**Status:** Accepted
**Author:** mw-pay team

## Context

INV-04 states: *"Every mutation carries an Idempotency-Key. Reusing a key returns the stored response; generate a new key only for a genuinely new operation."*

During adversarial review (CALO session, 2026-12-07), three hold-related endpoints were found to silently drop the `Idempotency-Key` header:
- `POST /v1/holds` (create hold)
- `POST /v1/holds/:id/capture` (capture hold)
- `POST /v1/holds/:id/void` (void hold)

The server accepted requests without the header and the SDK (`MwPayClient.createHold/captureHold/voidHold`) accepted but ignored the `idempotencyKey` option.

This violated INV-04 and broke the idempotency contract that CALO's hardening (`ac609a9`) relied on. CALO's client already generated keys (`hold:<requestId>`, `capture:<holdId>`, `void:<holdId>`) but they never reached the server.

## Decision

1. **Enforce `Idempotency-Key` on all three routes** — return `400` with error `Idempotency-Key header is required` if missing or < 8 chars.

2. **Update SDK** — make `idempotencyKey` required in the options object for `createHold`, `captureHold`, `voidHold`. The key is forwarded as `Idempotency-Key` header.

3. **Suggested key patterns** (documented in `INTEGRATION.md`):
   - `hold:<requestId>` — one per unique hold request
   - `capture:<holdId>` — one per capture action
   - `void:<holdId>` — one per void action

4. **Idempotency semantics** — same key + same tenant + same app = replay stored response (no duplicate side effects). Different key = new operation.

5. **Admin routes (`/v1/admin/*`)** are exempt from INV-04 because they require `X-Admin-Key` and carry `app_id`/`tenant_id` in the body; they use their own `Idempotency-Key` for the specific operation (e.g., promo grant).

## Consequences

- **Breaking change:** Clients that previously omitted the header on hold/capture/void will now receive `400`. CALO has already hardened (`ac609a9`) and sends correct keys.
- **Correctness:** Duplicate hold/capture/void requests are now safely replayed instead of creating duplicate side effects.
- **Consistency:** All mutation endpoints (`/v1/payment-intents`, `/v1/refunds`, hold routes, admin routes) now uniformly enforce INV-04.

## Compliance

Verified by:
- Unit test `hold routes reject missing Idempotency-Key (INV-04)` in `packages/api/src/server.test.ts`.
- SDK tests pass required `idempotencyKey` options.
- 53/53 tests pass, typecheck green.
- Production smoke test: `POST /v1/holds` without key → `400` (verified live 2026-12-08).

## References

- INV-04 in ADR-001 (mw-pay-20261207).
- CALO hardening `ac609a9` (Idempotency-Key per mutation).
- TaskOS task T09 (commit `c394915`).