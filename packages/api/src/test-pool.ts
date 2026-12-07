import { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'pg';

/**
 * PGlite-backed pool adapter for tests. Mirrors mw-identity/tests/pglite-pool.ts.
 * PGlite is single-connection; connect() serializes access with a mutex.
 * Consumed by: packages/api/src/server.test.ts, worker.test.ts, sdk test files.
 */
export interface TestQueryResult<R = Record<string, unknown>> {
  rows: R[];
  rowCount: number;
}

export interface TestPool {
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<TestQueryResult<R>>;
  exec(sql: string): Promise<unknown>;
  connect(): Promise<{ query: <R = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<TestQueryResult<R>>; release: () => void }>;
  end(): Promise<void>;
}

export class PGliteTestPool implements TestPool {
  private tail: Promise<void> = Promise.resolve();

  constructor(readonly db: PGlite) {}

  async query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<TestQueryResult<R>> {
    const result = await this.db.query(text, params as unknown[] | undefined);
    return { rows: result.rows as R[], rowCount: result.affectedRows ?? result.rows.length };
  }

  async exec(sql: string): Promise<unknown> {
    return this.db.exec(sql);
  }

  async connect(): Promise<{ query: <R = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<TestQueryResult<R>>; release: () => void }> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.tail;
    this.tail = previous.then(() => gate);
    await previous;
    return { query: this.query.bind(this), release };
  }

  async end(): Promise<void> {
    await this.db.close();
  }
}

/** Cast for PgStore/worker which expect pg.Pool. Test-only; runtime shape is compatible. */
export function asPgPool(pool: PGliteTestPool): Pool {
  return pool as unknown as Pool;
}