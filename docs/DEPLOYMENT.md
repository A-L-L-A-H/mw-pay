# Deploying mw-pay

Production deploys go through Coolify only. Do not SSH into a host to run containers.

## Prerequisites

- A GitHub repository `A-L-L-A-H/mw-pay` (or the configured org repo) on branch `dev`.
- A Coolify project with one application and one PostgreSQL 16 database resource.
- Registered secrets in Coolify (never in git).

## Environment secrets

| Variable | Notes |
|---|---|
| `DATABASE_URL` | Coolify database connection string; use the internal hostname |
| `PORT` | `8080` |
| `LOG_LEVEL` | `info` in production |
| `MIDTRANS_IS_PRODUCTION` | `true` in production |
| `MIDTRANS_CLIENT_KEY` | Snap client key |
| `MIDTRANS_SERVER_KEY` | API authorization key; shown once by Midtrans |
| `MIDTRANS_SIGNATURE_SECRET_KEY` | webhook verification key; may equal the Server Key only for pre-rotation merchants |

`.env.example` lists the variable names with empty or placeholder values.

## Steps

1. Create the PostgreSQL resource in Coolify, then copy its internal connection string into `DATABASE_URL`.
2. Create the application from the GitHub repo, build pack Docker Compose, branch `dev`.
3. Add the secrets above under the application's Environment tab.
4. Deploy. The `migrate` service runs `bun run migrate` once; the `api` service starts after `db` is healthy and runs `AUTO_MIGRATE=true` on boot.
5. Confirm `GET /health` returns `{"ok":true}`.
6. Register the public URL + `/v1/webhooks/midtrans` in the Midtrans dashboard as the notification URL.

## Current deployment (2026-12-07)

- Coolify project `A-L-L-A-H-ECOYSYSTEM`, application `mw-pay` (uuid `23gct1lljthnzce68gucpsxa`), branch `dev`, URL `https://pay.e-isp.id`.
- Auto-deploy on push to `dev` is enabled; commit `d5eff67` is live with status `running:healthy`.
- Smoke verified: `GET /health` → `{"ok":true}`; `POST /v1/customers` with the CALO service token returns a customer; `POST /v1/holds` on an empty wallet returns `409 INSUFFICIENT_FUNDS`.

## Migrations

`bun run migrate` applies `migrations/*.sql` in filename order. Every migration is additive; a rollback is a forward migration, not a down script. Back up the database before a schema change.

## Reconciliation

Run the reconciliation job on a schedule against the Midtrans transaction report. A `reconciliation_runs` row with status `discrepancy` must page a human; it is never auto-adjusted.

## Local check

```bash
docker compose up --build
curl http://127.0.0.1:8080/health
```

The Compose stack uses `POSTGRES_PASSWORD` and `DATABASE_URL` from the shell or a local `.env` file. No credentials are committed.
