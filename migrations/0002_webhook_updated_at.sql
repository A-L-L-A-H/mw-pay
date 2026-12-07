-- mw-pay 0002: add updated_at to webhook tables.
-- Run by packages/api/src/migrate.ts (runMigrations scans migrations/*.sql, applies
-- any filename not present in schema_migrations, so 0001 already-deployed DBs pick
-- this up on next boot). Columns are written by packages/api/src/worker.ts
-- (UPDATE ... SET status=..., updated_at=now() on retry/DLQ). Schemas touched:
-- webhook_events, webhook_outbox. Idempotent for fresh installs (IF NOT EXISTS).
-- User instruction: "Add API, worker, SDK, and SQL migration tests" + fix blockers.

ALTER TABLE webhook_events ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE webhook_outbox ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
