/**
 * BareJS Example: a store of your own, here in PostgreSQL. Copy this file into your app and change it as you need.
 * Works with `pg`, `@neondatabase/serverless`, `postgres.js` and `Bun.sql`.
 * How to use it, and what to change for another database: docs/guide.md, "Write your own store"
 *
 * In your app, import the type from 'barejs/store'.
 */
import type { BareStore } from '../src/utils/store';

const parseSqlValue = (v: string): any => {
  try { return JSON.parse(v); } catch { return v; }
};

/** About one write in 64 deletes up to 256 expired rows, so they go faster than they can be added. */
const isSweepDue = (): boolean => Math.random() * 64 < 1;
const SWEEP_LIMIT = 256;

/** Duck-typed PostgreSQL client accepted by `postgresStore()` (`pg`, `postgres.js`, `Bun.sql`, Neon). */
export interface PostgresClientLike {
  query?(sql: string, params?: any[]): Promise<{ rows?: any[] } | any[]>;
  unsafe?(sql: string, params?: any[]): Promise<any[]>;
  end?(): Promise<void> | void;
  close?(): Promise<void> | void;
}

/** Options for `postgresStore()`. */
export interface PostgresStoreOptions {
  /** Table name (default: `'bare_store'`). Must match `/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/`. */
  tableName?: string;
  /** Optional PostgreSQL schema name (e.g. `'public'`). */
  schema?: string;
}

const PG_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;

/**
 * Keeps the state of a `BareStore` in one PostgreSQL table, which it makes when it is missing.
 * Counters and locks are one statement each, so several machines can share them.
 */
export const postgresStore = (
  db: PostgresClientLike,
  options: PostgresStoreOptions = {}
): BareStore => {
  if (!db || (typeof db.query !== 'function' && typeof db.unsafe !== 'function')) {
    throw new TypeError('postgresStore() requires a client with query() or unsafe()');
  }
  const table = options.tableName ?? 'bare_store';
  if (!PG_IDENT_RE.test(table)) {
    throw new Error('Invalid PostgreSQL tableName');
  }
  const schema = options.schema;
  if (schema !== undefined && !PG_IDENT_RE.test(schema)) {
    throw new Error('Invalid PostgreSQL schema');
  }
  const t = schema ? `"${schema}"."${table}"` : `"${table}"`;
  const sql = {
    exists: `SELECT to_regclass($1) IS NOT NULL AS found`,
    create: `CREATE TABLE IF NOT EXISTS ${t} (k TEXT PRIMARY KEY, v TEXT NOT NULL, expires_at BIGINT NOT NULL DEFAULT 0)`,
    createIndex: `CREATE INDEX IF NOT EXISTS "${table}_expires" ON ${t} (expires_at) WHERE expires_at > 0`,
    get: `SELECT v, expires_at FROM ${t} WHERE k = $1`,
    set: `INSERT INTO ${t} (k, v, expires_at) VALUES ($1, $2, $3) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, expires_at = EXCLUDED.expires_at`,
    del: `DELETE FROM ${t} WHERE k = $1`,
    prune: `DELETE FROM ${t} WHERE k = $1 AND ${t}.expires_at > 0 AND ${t}.expires_at <= $2`,
    sweep: `DELETE FROM ${t} WHERE k IN (SELECT k FROM ${t} WHERE expires_at > 0 AND expires_at <= $1 ORDER BY expires_at LIMIT $2)`,
    incr:
      `INSERT INTO ${t} (k, v, expires_at) VALUES ($1, '1', $2) ` +
      `ON CONFLICT (k) DO UPDATE SET ` +
      `v = CASE WHEN ${t}.expires_at > 0 AND ${t}.expires_at <= $3 THEN '1' ELSE ((${t}.v)::BIGINT + 1)::TEXT END, ` +
      `expires_at = CASE WHEN ${t}.expires_at > $3 THEN ${t}.expires_at ELSE EXCLUDED.expires_at END ` +
      `RETURNING v, expires_at`,
    lock:
      `INSERT INTO ${t} (k, v, expires_at) VALUES ($1, $2, $3) ` +
      `ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, expires_at = EXCLUDED.expires_at ` +
      `WHERE ${t}.v = EXCLUDED.v OR (${t}.expires_at > 0 AND ${t}.expires_at <= $4) ` +
      `RETURNING k`,
    unlock: `DELETE FROM ${t} WHERE k = $1 AND v = $2`,
    keys: `SELECT k, expires_at FROM ${t} WHERE ($1 = '' OR k LIKE $2 ESCAPE '\\')`
  };

  const rawExec = async (statement: string, params: any[] = []): Promise<any[]> => {
    const res =
      typeof db.query === 'function'
        ? await db.query(statement, params)
        : await db.unsafe!(statement, params);
    if (Array.isArray(res)) return res;
    if (res && Array.isArray((res as any).rows)) return (res as any).rows;
    return [];
  };

  let ready = false;
  let creating: Promise<void> | undefined;
  let closed = false;

  const tableExists = async (): Promise<boolean> => (await rawExec(sql.exists, [t]))[0]?.found === true;

  const ensureReady = async (): Promise<void> => {
    if (ready) return;
    if (!creating) {
      creating = (async () => {
        // Asked first: PostgreSQL wants the right to create tables even when the table is there
        if (await tableExists()) {
          ready = true;
          return;
        }
        try {
          await rawExec(sql.create);
        } catch (err) {
          // Fails when another instance makes the table at the same time, in spite of IF NOT EXISTS
          if (!(await tableExists())) throw err;
        }
        ready = true;
        try {
          await rawExec(sql.createIndex);
        } catch {
          // Optional index; ignore on read-only or restricted roles
        }
      })().catch((err) => {
        creating = undefined;
        throw err;
      });
    }
    await creating;
  };

  const exec = async (statement: string, params: any[] = []): Promise<any[]> => {
    await ensureReady();
    return rawExec(statement, params);
  };

  const sweep = async (): Promise<void> => {
    if (!isSweepDue()) return;
    try {
      await exec(sql.sweep, [Date.now(), SWEEP_LIMIT]);
    } catch {
      // Sweep is best-effort
    }
  };

  return {
    async get<T = any>(key: string): Promise<T | undefined> {
      const rows = await exec(sql.get, [key]);
      const row = rows[0];
      if (!row) return undefined;
      const expiresAt = Number(row.expires_at);
      const now = Date.now();
      if (expiresAt > 0 && now >= expiresAt) {
        await exec(sql.prune, [key, now]);
        return undefined;
      }
      return parseSqlValue(row.v);
    },
    async set<T = any>(key: string, value: T, ttlMs?: number): Promise<void> {
      const expiresAt = ttlMs && ttlMs > 0 ? Date.now() + Math.ceil(ttlMs) : 0;
      const serialized = JSON.stringify(value);
      await exec(sql.set, [key, serialized === undefined ? 'null' : serialized, expiresAt]);
      await sweep();
    },
    async del(key: string): Promise<void> {
      await exec(sql.del, [key]);
    },
    async incr(key: string, ttlMs: number): Promise<{ count: number; resetAt: number }> {
      const now = Date.now();
      const rows = await exec(sql.incr, [key, now + Math.ceil(ttlMs), now]);
      await sweep();
      const row = rows[0];
      return { count: Number(row?.v ?? 1), resetAt: Number(row?.expires_at ?? now + Math.ceil(ttlMs)) };
    },
    async lock(key: string, token: string, ttlMs: number): Promise<boolean> {
      const now = Date.now();
      const rows = await exec(sql.lock, [key, JSON.stringify(token), now + Math.ceil(ttlMs), now]);
      return rows.length > 0;
    },
    async unlock(key: string, token: string): Promise<void> {
      await exec(sql.unlock, [key, JSON.stringify(token)]);
    },
    async keys(prefix = ''): Promise<string[]> {
      const escaped = `${prefix.replace(/[\\%_]/g, '\\$&')}%`;
      const rows = await exec(sql.keys, [prefix, escaped]);
      const now = Date.now();
      const out: string[] = [];
      for (const row of rows) {
        const expiresAt = Number(row.expires_at);
        if (expiresAt > 0 && now >= expiresAt) {
          await exec(sql.prune, [row.k, now]);
          continue;
        }
        if (prefix && !String(row.k).startsWith(prefix)) continue;
        out.push(String(row.k));
      }
      return out;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      if (typeof db.end === 'function') await db.end();
      else if (typeof db.close === 'function') await db.close();
    }
  };
};
