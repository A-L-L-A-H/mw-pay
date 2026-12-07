-- mw-pay 0001_init
-- Money is stored in BIGINT minor units. IDR uses micro units (1 IDR = 1_000_000).
-- Journal rows are append-only: no UPDATE/DELETE path is exposed.

CREATE TABLE apps (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE tenants (
  id            TEXT PRIMARY KEY,
  app_id        TEXT NOT NULL REFERENCES apps(id),
  name          TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (app_id, id)
);

-- Bearer credentials are stored as SHA-256 hashes. The raw token is shown once.
CREATE TABLE service_credentials (
  id            TEXT PRIMARY KEY,
  app_id        TEXT NOT NULL REFERENCES apps(id),
  tenant_id     TEXT NOT NULL,
  name          TEXT NOT NULL,
  token_sha256  TEXT NOT NULL UNIQUE,
  scopes        TEXT[] NOT NULL DEFAULT ARRAY['read','write'],
  revoked_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (app_id, tenant_id) REFERENCES tenants(app_id, id)
);

CREATE TABLE accounts (
  id              TEXT PRIMARY KEY,
  app_id          TEXT NOT NULL,
  tenant_id       TEXT NOT NULL,
  code            TEXT NOT NULL,
  name            TEXT NOT NULL,
  type            TEXT NOT NULL CHECK (type IN ('asset','liability','equity','revenue','expense')),
  normal_balance  TEXT NOT NULL CHECK (normal_balance IN ('debit','credit')),
  currency        TEXT NOT NULL DEFAULT 'IDR',
  is_system       BOOLEAN NOT NULL DEFAULT false,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (app_id, tenant_id, code),
  FOREIGN KEY (app_id, tenant_id) REFERENCES tenants(app_id, id)
);

CREATE TABLE journal_entries (
  id                  TEXT PRIMARY KEY,
  app_id              TEXT NOT NULL,
  tenant_id           TEXT NOT NULL,
  idempotency_key     TEXT NOT NULL,
  description         TEXT NOT NULL,
  occurred_at         TIMESTAMPTZ NOT NULL,
  reverses_journal_id TEXT REFERENCES journal_entries(id),
  metadata_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (app_id, tenant_id, idempotency_key),
  FOREIGN KEY (app_id, tenant_id) REFERENCES tenants(app_id, id)
);

CREATE TABLE journal_lines (
  id          BIGSERIAL PRIMARY KEY,
  journal_id  TEXT NOT NULL REFERENCES journal_entries(id),
  account_id  TEXT NOT NULL REFERENCES accounts(id),
  direction   TEXT NOT NULL CHECK (direction IN ('debit','credit')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency    TEXT NOT NULL DEFAULT 'IDR'
);

CREATE INDEX journal_lines_journal_idx ON journal_lines (journal_id);
CREATE INDEX journal_lines_account_idx ON journal_lines (account_id);

-- Reject unbalanced or single-line entries at the database boundary.
CREATE OR REPLACE FUNCTION assert_journal_balanced() RETURNS trigger AS $$
DECLARE
  debit_total  BIGINT;
  credit_total BIGINT;
  line_count   INTEGER;
BEGIN
  SELECT
    COALESCE(SUM(CASE WHEN direction = 'debit' THEN amount_minor ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount_minor ELSE 0 END), 0),
    COUNT(*)
  INTO debit_total, credit_total, line_count
  FROM journal_lines
  WHERE journal_id = NEW.journal_id;

  IF line_count < 2 THEN
    RAISE EXCEPTION 'journal % has % lines; at least 2 required', NEW.journal_id, line_count;
  END IF;
  IF debit_total <> credit_total THEN
    RAISE EXCEPTION 'journal % unbalanced: debit % <> credit %', NEW.journal_id, debit_total, credit_total;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER journal_lines_balanced
  AFTER INSERT ON journal_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_journal_balanced();

CREATE TABLE customers (
  id            TEXT PRIMARY KEY,
  app_id        TEXT NOT NULL,
  tenant_id     TEXT NOT NULL,
  external_ref  TEXT NOT NULL,
  email         TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (app_id, tenant_id, external_ref),
  FOREIGN KEY (app_id, tenant_id) REFERENCES tenants(app_id, id)
);

CREATE TABLE invoices (
  id           TEXT PRIMARY KEY,
  app_id       TEXT NOT NULL,
  tenant_id    TEXT NOT NULL,
  number       TEXT NOT NULL,
  customer_id  TEXT NOT NULL REFERENCES customers(id),
  status       TEXT NOT NULL CHECK (status IN ('draft','open','paid','void','refunded')),
  currency     TEXT NOT NULL DEFAULT 'IDR',
  total_minor  BIGINT NOT NULL CHECK (total_minor >= 0),
  due_at       TIMESTAMPTZ,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (app_id, tenant_id, number),
  FOREIGN KEY (app_id, tenant_id) REFERENCES tenants(app_id, id)
);

CREATE TABLE payment_intents (
  id                 TEXT PRIMARY KEY,
  app_id             TEXT NOT NULL,
  tenant_id          TEXT NOT NULL,
  invoice_id         TEXT REFERENCES invoices(id),
  customer_id        TEXT NOT NULL REFERENCES customers(id),
  provider           TEXT NOT NULL,
  amount_minor       BIGINT NOT NULL CHECK (amount_minor > 0),
  status             TEXT NOT NULL CHECK (status IN ('requires_action','processing','succeeded','failed','canceled')),
  provider_order_id  TEXT,
  idempotency_key    TEXT NOT NULL,
  metadata_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (app_id, tenant_id, idempotency_key),
  FOREIGN KEY (app_id, tenant_id) REFERENCES tenants(app_id, id)
);

CREATE TABLE holds (
  id            TEXT PRIMARY KEY,
  app_id        TEXT NOT NULL,
  tenant_id     TEXT NOT NULL,
  customer_id   TEXT NOT NULL REFERENCES customers(id),
  request_id    TEXT NOT NULL,
  amount_minor  BIGINT NOT NULL CHECK (amount_minor > 0),
  status        TEXT NOT NULL CHECK (status IN ('HELD','CAPTURED','VOID')),
  expires_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (app_id, tenant_id, request_id),
  FOREIGN KEY (app_id, tenant_id) REFERENCES tenants(app_id, id)
);

CREATE TABLE refunds (
  id                TEXT PRIMARY KEY,
  app_id            TEXT NOT NULL,
  tenant_id         TEXT NOT NULL,
  payment_intent_id TEXT NOT NULL REFERENCES payment_intents(id),
  amount_minor      BIGINT NOT NULL CHECK (amount_minor > 0),
  reason            TEXT,
  status            TEXT NOT NULL CHECK (status IN ('pending','succeeded','failed')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (app_id, tenant_id) REFERENCES tenants(app_id, id)
);

CREATE TABLE webhook_events (
  id              TEXT PRIMARY KEY,
  app_id          TEXT NOT NULL,
  tenant_id       TEXT NOT NULL,
  provider        TEXT NOT NULL,
  provider_event_id TEXT,
  payload_sha256  TEXT NOT NULL,
  payload_json    JSONB NOT NULL,
  signature_valid BOOLEAN NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('RECEIVED','PROCESSED','FAILED','DLQ')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_retry_at   TIMESTAMPTZ,
  last_error      TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (app_id, tenant_id, provider, provider_event_id),
  FOREIGN KEY (app_id, tenant_id) REFERENCES tenants(app_id, id)
);

CREATE TABLE webhook_outbox (
  id              TEXT PRIMARY KEY,
  app_id          TEXT NOT NULL,
  tenant_id       TEXT NOT NULL,
  event_type      TEXT NOT NULL,
  payload_json    JSONB NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('PENDING','DELIVERED','FAILED','DLQ')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_retry_at   TIMESTAMPTZ,
  last_error      TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (app_id, tenant_id) REFERENCES tenants(app_id, id)
);

CREATE TABLE reconciliation_runs (
  id              TEXT PRIMARY KEY,
  app_id          TEXT NOT NULL,
  tenant_id       TEXT NOT NULL,
  provider        TEXT NOT NULL,
  period_start    TIMESTAMPTZ NOT NULL,
  period_end      TIMESTAMPTZ NOT NULL,
  expected_minor  BIGINT NOT NULL,
  reported_minor  BIGINT NOT NULL,
  discrepancy_minor BIGINT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('matched','discrepancy','failed')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (app_id, tenant_id) REFERENCES tenants(app_id, id)
);

CREATE TABLE idempotency_keys (
  app_id          TEXT NOT NULL,
  tenant_id       TEXT NOT NULL,
  key             TEXT NOT NULL,
  request_sha256  TEXT NOT NULL,
  response_json   JSONB,
  status_code     INTEGER,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (app_id, tenant_id, key)
);
