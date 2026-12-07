import { createHash } from 'node:crypto';
import type { AppConfig } from './config.ts';
import type { JournalEntry } from '../../ledger/src/ledger.ts';

export interface AuditEvent {
  readonly type: 'journal_posted' | 'webhook_processed' | 'reconciliation_completed';
  readonly appId: string;
  readonly tenantId: string;
  readonly payload: object;
  readonly occurredAt: string;
  readonly signature?: string;
}

function canonicalJson(obj: object): string {
  return JSON.stringify(obj, Object.keys(obj).sort());
}

export async function signAuditEvent(
  event: Omit<AuditEvent, 'signature'>,
  secret: string,
): Promise<string> {
  return createHash('sha256').update(canonicalJson(event) + secret).digest('hex');
}

export async function emitAuditEvent(
  config: AppConfig,
  event: Omit<AuditEvent, 'signature'>,
): Promise<void> {
  if (!config.mwLedgerUrl) {
    console.warn('MW_LEDGER_URL not configured, skipping audit emission');
    return;
  }

  const signature = await signAuditEvent(event, config.mwLedgerUrl.split('/').pop() ?? '');
  const payload: AuditEvent = { ...event, signature };

  try {
    const response = await fetch(`${config.mwLedgerUrl}/api/v1/audit/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      console.error(`mw-ledger audit emission failed: ${response.status}`, await response.text());
    }
  } catch (error) {
    console.error('mw-ledger audit emission error:', error);
  }
}

export function buildJournalPostedEvent(
  appId: string,
  tenantId: string,
  entry: JournalEntry,
): Omit<AuditEvent, 'signature'> {
  return {
    type: 'journal_posted',
    appId,
    tenantId,
    payload: { journalId: entry.id, idempotencyKey: entry.idempotencyKey, lines: entry.lines.length },
    occurredAt: entry.createdAt,
  };
}

export function buildWebhookProcessedEvent(
  appId: string,
  tenantId: string,
  provider: string,
  webhookEventId: string,
  state: string,
): Omit<AuditEvent, 'signature'> {
  return {
    type: 'webhook_processed',
    appId,
    tenantId,
    payload: { provider, webhookEventId, state },
    occurredAt: new Date().toISOString(),
  };
}

export function buildReconciliationEvent(
  appId: string,
  tenantId: string,
  provider: string,
  periodStart: string,
  periodEnd: string,
  expectedMinor: bigint,
  reportedMinor: bigint,
  discrepancyMinor: bigint,
  status: 'matched' | 'discrepancy' | 'failed',
): Omit<AuditEvent, 'signature'> {
  return {
    type: 'reconciliation_completed',
    appId,
    tenantId,
    payload: { provider, periodStart, periodEnd, expectedMinor: expectedMinor.toString(), reportedMinor: reportedMinor.toString(), discrepancyMinor: discrepancyMinor.toString(), status },
    occurredAt: new Date().toISOString(),
  };
}
