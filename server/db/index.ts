import { AsyncLocalStorage } from 'node:async_hooks';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { citext } from '@electric-sql/pglite/contrib/citext';
import pg from 'pg';
import { config } from '../config.js';

export type Row = Record<string, any>;

export interface Q {
  query<T = Row>(sql: string, params?: unknown[]): Promise<{ rows: T[]; rowCount: number }>;
  /** Multi-statement execution (migrations, DDL). */
  exec(sql: string): Promise<void>;
}

export interface TenantScope {
  orgId: string | null;
  userId?: string | null;
  isPlatformAdmin?: boolean;
}

interface TxStore {
  orgId: string | null;
  q: Q;
}

const txStore = new AsyncLocalStorage<TxStore>();

type Driver = 'pglite' | 'pg';

let driver: Driver = 'pglite';
let lite: PGlite | null = null;
let pool: pg.Pool | null = null;

/** PGlite is a single embedded connection, so access is serialised. */
let gate: Promise<void> = Promise.resolve();

async function serialise<T>(fn: () => Promise<T>): Promise<T> {
  if (txStore.getStore() || driver === 'pg') return fn();
  let release!: () => void;
  const previous = gate;
  gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

function wrapLite(): Q {
  return {
    async query<T = Row>(sql: string, params: unknown[] = []) {
      const res = await lite!.query<T>(sql, params as any[]);
      return { rows: (res.rows ?? []) as T[], rowCount: res.affectedRows ?? res.rows?.length ?? 0 };
    },
    async exec(sql: string) {
      await lite!.exec(sql);
    },
  };
}

function wrapClient(client: pg.PoolClient | pg.Pool): Q {
  return {
    async query<T = Row>(sql: string, params: unknown[] = []) {
      const res = await client.query(sql, params as any[]);
      return { rows: (res.rows ?? []) as T[], rowCount: res.rowCount ?? 0 };
    },
    async exec(sql: string) {
      await client.query(sql);
    },
  };
}

export async function dbExec(sql: string): Promise<void> {
  return serialise(async () => {
    const store = txStore.getStore();
    if (store) return store.q.exec(sql);
    if (driver === 'pglite') return wrapLite().exec(sql);
    await pool!.query(sql);
  });
}

export async function initDb(): Promise<void> {
  if (config.databaseUrl) {
    driver = 'pg';
    pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
    await pool.query('SELECT 1');
    return;
  }
  driver = 'pglite';
  lite = await PGlite.create({ dataDir: config.pgliteDir, extensions: { vector, citext } });
  await lite.waitReady;
}

export function dbDriver(): Driver {
  return driver;
}

/** Privileged connection (table owner). Bypasses RLS: use only for auth,
 *  platform-admin reads, background jobs and migrations. */
export async function dbQuery<T = Row>(
  sql: string,
  params: unknown[] = [],
): Promise<{ rows: T[]; rowCount: number }> {
  return serialise(async () => {
    const store = txStore.getStore();
    if (store) return store.q.query<T>(sql, params);
    if (driver === 'pglite') return wrapLite().query<T>(sql, params);
    const client = await pool!.connect();
    try {
      return await wrapClient(client).query<T>(sql, params);
    } finally {
      client.release();
    }
  });
}

export async function dbOne<T = Row>(sql: string, params: unknown[] = []): Promise<T | null> {
  const res = await dbQuery<T>(sql, params);
  return res.rows[0] ?? null;
}

async function beginTx(): Promise<{ q: Q; commit: () => Promise<void>; rollback: () => Promise<void>; end: () => Promise<void> }> {
  if (driver === 'pglite') {
    const q = wrapLite();
    await q.query('BEGIN');
    return {
      q,
      commit: async () => {
        await q.query('COMMIT');
      },
      rollback: async () => {
        try {
          await q.query('ROLLBACK');
        } catch {
          /* connection already aborted */
        }
      },
      end: async () => {},
    };
  }
  const client = await pool!.connect();
  const q = wrapClient(client);
  await q.query('BEGIN');
  return {
    q,
    commit: async () => {
      await q.query('COMMIT');
    },
    rollback: async () => {
      try {
        await q.query('ROLLBACK');
      } catch {
        /* ignore */
      }
    },
    end: async () => client.release(),
  };
}

/**
 * Runs `fn` inside a transaction where tenant isolation is enforced by
 * PostgreSQL row level security: the session is switched to the unprivileged
 * application role and `app.org_id` is bound for the lifetime of the
 * transaction. Any query that does not carry the matching org_id returns zero
 * rows, so a forgotten WHERE clause cannot leak another tenant's data.
 */
export async function withTenant<T>(scope: TenantScope, fn: (q: Q) => Promise<T>): Promise<T> {
  const existing = txStore.getStore();
  if (existing) {
    if (scope.orgId && existing.orgId && scope.orgId !== existing.orgId) {
      throw new Error('Attempted cross-tenant query inside an open transaction');
    }
    return fn(existing.q);
  }
  return serialise(async () => {
    const tx = await beginTx();
    try {
      await tx.q.query(`SET LOCAL ROLE ${config.dbRole}`);
      await tx.q.query(`SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)`, [
        scope.orgId ?? '',
        scope.userId ?? '',
      ]);
      if (scope.isPlatformAdmin) {
        await tx.q.query(`SELECT set_config('app.is_platform_admin', 'on', true)`);
      }
      // Register the open transaction so nested service calls reuse this
      // connection instead of waiting on the single-connection lock.
      const result = await txStore.run({ orgId: scope.orgId, q: tx.q }, () => fn(tx.q));
      await tx.commit();
      return result;
    } catch (error) {
      await tx.rollback();
      throw error;
    } finally {
      await tx.end();
    }
  });
}

/** Platform-console access: owner connection with the RLS admin bypass flag set
 *  for the transaction. Never used for tenant request paths. */
export async function withPlatform<T>(fn: (q: Q) => Promise<T>): Promise<T> {
  return withTransaction(async (q) => {
    await q.query(`SELECT set_config('app.is_platform_admin', 'on', true)`);
    return fn(q);
  });
}

/** Transaction as the owner role, still RLS-governed when orgId is supplied. */
export async function withTransaction<T>(fn: (q: Q) => Promise<T>): Promise<T> {
  const existing = txStore.getStore();
  if (existing) return fn(existing.q);
  return serialise(async () => {
    const tx = await beginTx();
    try {
      const result = await txStore.run({ orgId: null, q: tx.q }, () => fn(tx.q));
      await tx.commit();
      return result;
    } catch (error) {
      await tx.rollback();
      throw error;
    } finally {
      await tx.end();
    }
  });
}

export async function closeDb(): Promise<void> {
  if (lite) {
    await lite.close();
    lite = null;
  }
  if (pool) {
    await pool.end();
    pool = null;
  }
}
