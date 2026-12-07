import { Pool } from 'pg';
import type { AppConfig } from './config.ts';
import { createHash } from 'node:crypto';

export interface WorkerOptions {
  readonly pool: Pool;
  readonly config: AppConfig;
  readonly pollIntervalMs?: number;
  readonly maxRetries?: number;
}

export interface RetryableEvent {
  id: string;
  table: 'webhook_events' | 'webhook_outbox';
  attempts: number;
  nextRetryAt: Date | string | null;
  lastError: string | null;
}

const DEFAULT_POLL = 15_000;
const DEFAULT_MAX_RETRIES = 5;
const BACKOFF_BASE_MS = 2_000;
const JITTER_FACTOR = 0.2;

function backoff(attempts: number): number {
  const base = BACKOFF_BASE_MS * Math.pow(2, attempts);
  const jitter = base * JITTER_FACTOR * (Math.random() * 2 - 1);
  return Math.floor(base + jitter);
}

function now(): Date {
  return new Date();
}

async function fetchDueEvents(pool: Pool, table: 'webhook_events' | 'webhook_outbox', limit: number): Promise<RetryableEvent[]> {
  const result = await pool.query(
    `SELECT id, attempts, next_retry_at, last_error FROM ${table}
     WHERE status IN ('PENDING','FAILED') AND (next_retry_at IS NULL OR next_retry_at <= $1)
     ORDER BY COALESCE(next_retry_at, '1970-01-01') ASC
     LIMIT $2`,
    [now().toISOString(), limit]
  );
  return result.rows as RetryableEvent[];
}

async function processWebhookEvent(pool: Pool, eventId: string): Promise<void> {
  // This is a placeholder - actual processing is in server.ts webhook handler
  // The worker's job is to retry failed deliveries
  const result = await pool.query(
    `UPDATE webhook_events SET status = 'PROCESSED', updated_at = now() WHERE id = $1`,
    [eventId]
  );
  if (result.rowCount === 0) throw new Error(`webhook_event ${eventId} not found`);
}

async function processOutboxEvent(pool: Pool, config: AppConfig, eventId: string): Promise<void> {
  if (!config.outboxWebhookUrl || !config.outboxSecret) {
    // No outbox configured - just mark as delivered
    await pool.query(
      `UPDATE webhook_outbox SET status = 'DELIVERED', updated_at = now() WHERE id = $1`,
      [eventId]
    );
    return;
  }

  const result = await pool.query('SELECT payload_json FROM webhook_outbox WHERE id = $1', [eventId]);
  const row = result.rows[0] as { payload_json: object } | undefined;
  if (!row) throw new Error(`webhook_outbox ${eventId} not found`);

  const signature = createHash('sha256')
    .update(JSON.stringify(row.payload_json) + config.outboxSecret)
    .digest('hex');

  const response = await fetch(config.outboxWebhookUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Mw-Pay-Signature': signature,
    },
    body: JSON.stringify(row.payload_json),
  });

  if (!response.ok) throw new Error(`outbox delivery failed: ${response.status}`);
  await pool.query(
    `UPDATE webhook_outbox SET status = 'DELIVERED', updated_at = now() WHERE id = $1`,
    [eventId]
  );
}

async function processEvent(
  pool: Pool,
  config: AppConfig,
  event: RetryableEvent,
  maxRetries: number,
): Promise<void> {
  try {
    if (event.table === 'webhook_events') {
      await processWebhookEvent(pool, event.id);
    } else {
      await processOutboxEvent(pool, config, event.id);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const nextAttempts = event.attempts + 1;
    if (nextAttempts >= maxRetries) {
      await pool.query(
        `UPDATE ${event.table} SET status = 'DLQ', attempts = $1, last_error = $2, next_retry_at = NULL WHERE id = $3`,
        [nextAttempts, message, event.id]
      );
    } else {
      const nextRetryAt = new Date(Date.now() + backoff(nextAttempts)).toISOString();
      await pool.query(
        `UPDATE ${event.table} SET status = 'FAILED', attempts = $1, last_error = $2, next_retry_at = $3 WHERE id = $4`,
        [nextAttempts, message, nextRetryAt, event.id]
      );
    }
    throw error;
  }
}

export async function runWorkerOnce(
  options: WorkerOptions,
): Promise<{ processed: number; failed: number }> {
  const { pool, config, pollIntervalMs = DEFAULT_POLL, maxRetries = DEFAULT_MAX_RETRIES } = options;
  let processed = 0;
  let failed = 0;

  const due = await fetchDueEvents(pool, 'webhook_events', 100);
  for (const event of due) {
    try {
      await processEvent(pool, config, { ...event, table: 'webhook_events' }, maxRetries);
      processed++;
    } catch {
      failed++;
    }
  }

  if (config.outboxWebhookUrl) {
    const outboxDue = await fetchDueEvents(pool, 'webhook_outbox', 100);
    for (const event of outboxDue) {
      try {
        await processEvent(pool, config, { ...event, table: 'webhook_outbox' }, maxRetries);
        processed++;
      } catch {
        failed++;
      }
    }
  }

  return { processed, failed };
}

export async function startWorkerLoop(
  options: WorkerOptions,
): Promise<never> {
  while (true) {
    try {
      const result = await runWorkerOnce(options);
      if (result.processed > 0 || result.failed > 0) {
        console.log(`worker: processed=${result.processed} failed=${result.failed}`);
      }
    } catch (error) {
      console.error('worker loop error:', error);
    }
    await new Promise((resolve) => setTimeout(resolve, options.pollIntervalMs ?? 15_000));
  }
}
