/**
 * Unified pluggable KV store (`memoryStore`, `sqliteStore`, `upstashStore`, `d1Store`, `kvStore`) and middleware adapters.
 *
 * @module
 */

import type { CachedIdempotentEntry, IdempotencyStore, RateLimitStore } from '../security/store';
import type { CacheLike } from './cache';
import { requireAtomicStore } from './store-lock';

/**
 * Unified async key-value store interface shared across `rateLimit`, `cache`, `idempotency`,
 * `barejs/workflow`, and custom user state.
 */
export interface BareStore {
  get<T = any>(key: string): Promise<T | undefined>;
  set<T = any>(key: string, value: T, ttlMs?: number): Promise<void>;
  del(key: string): Promise<void>;
  /** Atomically increments a numeric counter and sets TTL on first write. */
  incr(key: string, ttlMs: number): Promise<{ count: number; resetAt: number }>;
  /**
   * Takes or renews the lock `key` for `token`, atomically. Returns `false` while another token holds it.
   * Stores without it are locked through `incr()`.
   */
  lock?(key: string, token: string, ttlMs: number): Promise<boolean>;
  /** Releases the lock `key` if `token` still holds it. */
  unlock?(key: string, token: string): Promise<void>;
  /** `false` when the store cannot update a key atomically. Features that need a lock refuse such a store. */
  readonly atomic?: boolean;
  keys?(prefix?: string): Promise<string[]>;
  close?(): Promise<void> | void;
}

/** Configuration and type contract for `MemoryStoreOptions`. */
export interface MemoryStoreOptions {
  /** Maximum number of keys kept in memory (LRU eviction, default: `10_000`). */
  maxEntries?: number;
}

/**
 * Bounded in-memory `BareStore` with TTL and LRU eviction.
 * Zero dependencies, Edge-safe.
 */
export const memoryStore = (options: MemoryStoreOptions = {}): BareStore => {
  const maxEntries = Math.max(1, options.maxEntries ?? 10_000);
  const map = new Map<string, { value: any; expiresAt: number }>();

  const pruneIfNeeded = () => {
    if (map.size < maxEntries) return;
    const now = Date.now();
    for (const [k, entry] of map) {
      if (entry.expiresAt > 0 && now >= entry.expiresAt) map.delete(k);
    }
    while (map.size >= maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  return {
    async get<T = any>(key: string): Promise<T | undefined> {
      const entry = map.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt > 0 && Date.now() >= entry.expiresAt) {
        map.delete(key);
        return undefined;
      }
      map.delete(key);
      map.set(key, entry);
      return entry.value as T;
    },
    async set<T = any>(key: string, value: T, ttlMs?: number): Promise<void> {
      if (map.has(key)) {
        map.delete(key);
      } else {
        pruneIfNeeded();
      }
      const expiresAt = ttlMs && ttlMs > 0 ? Date.now() + ttlMs : 0;
      map.set(key, { value, expiresAt });
    },
    async del(key: string): Promise<void> {
      map.delete(key);
    },
    async incr(key: string, ttlMs: number): Promise<{ count: number; resetAt: number }> {
      const now = Date.now();
      const existing = map.get(key);
      if (!existing || (existing.expiresAt > 0 && now >= existing.expiresAt)) {
        if (existing) map.delete(key);
        else pruneIfNeeded();
        const resetAt = now + ttlMs;
        map.set(key, { value: 1, expiresAt: resetAt });
        return { count: 1, resetAt };
      }
      const next = (Number(existing.value) || 0) + 1;
      existing.value = next;
      map.delete(key);
      map.set(key, existing);
      return { count: next, resetAt: existing.expiresAt || now + ttlMs };
    },
    async lock(key: string, token: string, ttlMs: number): Promise<boolean> {
      // No await in here: reading and writing must be one step
      const held = map.get(key);
      const now = Date.now();
      if (held && held.value !== token && (held.expiresAt === 0 || now < held.expiresAt)) return false;
      if (!held) pruneIfNeeded();
      map.delete(key);
      map.set(key, { value: token, expiresAt: now + ttlMs });
      return true;
    },
    async unlock(key: string, token: string): Promise<void> {
      if (map.get(key)?.value === token) map.delete(key);
    },
    async keys(prefix = ''): Promise<string[]> {
      const now = Date.now();
      const out: string[] = [];
      for (const [k, entry] of map) {
        if (entry.expiresAt > 0 && now >= entry.expiresAt) {
          map.delete(k);
          continue;
        }
        if (!prefix || k.startsWith(prefix)) out.push(k);
      }
      return out;
    },
    close() {
      map.clear();
    }
  };
};

/** Configuration and type contract for `UpstashStoreOptions`. */
export interface UpstashStoreOptions {
  /** Upstash Redis REST URL (e.g. `process.env.UPSTASH_REDIS_REST_URL`). */
  url: string;
  /** Upstash Redis REST token (e.g. `process.env.UPSTASH_REDIS_REST_TOKEN`). */
  token: string;
  /** Optional key prefix (default: `'bare:'`). */
  prefix?: string;
  /** Optional custom fetch implementation. */
  fetchImpl?: typeof fetch;
}

/**
 * Zero-dependency Upstash Redis REST `BareStore` over standard `fetch()`.
 * Works identically on Bun, Node.js, Deno, Cloudflare Workers, Vercel Edge, and AWS Lambda.
 */
export const upstashStore = (options: UpstashStoreOptions): BareStore => {
  const baseUrl = options.url.replace(/\/+$/, '');
  const token = options.token;
  const prefix = options.prefix ?? 'bare:';
  const fetchImpl = options.fetchImpl ?? fetch;

  const exec = async (cmd: Array<string | number>): Promise<any> => {
    const res = await fetchImpl(baseUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify(cmd)
    });
    if (!res.ok) throw new Error(`[BareJS Store] Upstash HTTP ${res.status}`);
    const body = (await res.json()) as { result?: any; error?: string };
    if (body.error) throw new Error(`[BareJS Store] Upstash error: ${body.error}`);
    return body.result;
  };

  const k = (key: string) => `${prefix}${key}`;

  return {
    async get<T = any>(key: string): Promise<T | undefined> {
      const raw = await exec(['GET', k(key)]);
      if (raw === null || raw === undefined) return undefined;
      if (typeof raw === 'string') {
        try { return JSON.parse(raw) as T; } catch { return raw as unknown as T; }
      }
      return raw as T;
    },
    async set<T = any>(key: string, value: T, ttlMs?: number): Promise<void> {
      const serialized = JSON.stringify(value);
      if (ttlMs && ttlMs > 0) {
        await exec(['SET', k(key), serialized, 'PX', Math.ceil(ttlMs)]);
      } else {
        await exec(['SET', k(key), serialized]);
      }
    },
    async del(key: string): Promise<void> {
      await exec(['DEL', k(key)]);
    },
    async incr(key: string, ttlMs: number): Promise<{ count: number; resetAt: number }> {
      const fullKey = k(key);
      const count = Number(await exec(['INCR', fullKey]));
      let pttl = Number(await exec(['PTTL', fullKey]));
      if (count === 1 || pttl < 0) {
        await exec(['PEXPIRE', fullKey, Math.ceil(ttlMs)]);
        pttl = Math.ceil(ttlMs);
      }
      return { count, resetAt: Date.now() + Math.max(0, pttl) };
    },
    async lock(key: string, token: string, ttlMs: number): Promise<boolean> {
      const script =
        "local v = redis.call('GET', KEYS[1]) if v and v ~= ARGV[1] then return 0 end redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2]) return 1";
      return Number(await exec(['EVAL', script, 1, k(key), token, Math.ceil(ttlMs)])) === 1;
    },
    async unlock(key: string, token: string): Promise<void> {
      const script = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";
      await exec(['EVAL', script, 1, k(key), token]);
    },
    async keys(prefixFilter = ''): Promise<string[]> {
      const fullPrefix = `${prefix}${prefixFilter}`;
      const escaped = fullPrefix.replace(/([*?[\]\\])/g, '\\$1');
      const rawKeys = await exec(['KEYS', `${escaped}*`]);
      if (!Array.isArray(rawKeys)) return [];
      const out: string[] = [];
      for (let i = 0; i < rawKeys.length; i++) {
        const rk = rawKeys[i];
        if (typeof rk !== 'string' || !rk.startsWith(prefix)) continue;
        const stripped = rk.slice(prefix.length);
        if (!prefixFilter || stripped.startsWith(prefixFilter)) {
          out.push(stripped);
        }
      }
      return out;
    }
  };
};

/** Configuration and type contract for `KvNamespaceLike`. */
export interface KvNamespaceLike {
  get(key: string, type?: 'text' | 'json'): Promise<any>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * Adapts a Cloudflare Workers KV namespace (or any compatible KV binding) to `BareStore`.
 *
 * KV is eventually consistent and has no atomic operations, so counters are approximate and locks are impossible.
 * Workflows, memory, cron, queue restore and idempotency refuse this store: use `d1Store()` for them.
 */
export const kvStore = (kv: KvNamespaceLike, options: { prefix?: string } = {}): BareStore => {
  const prefix = options.prefix ?? 'bare:';
  const k = (key: string) => `${prefix}${key}`;

  return {
    atomic: false,
    async get<T = any>(key: string): Promise<T | undefined> {
      const val = await kv.get(k(key), 'json');
      return val === null || val === undefined ? undefined : (val as T);
    },
    async set<T = any>(key: string, value: T, ttlMs?: number): Promise<void> {
      const opts = ttlMs && ttlMs > 0 ? { expirationTtl: Math.max(60, Math.ceil(ttlMs / 1000)) } : undefined;
      await kv.put(k(key), JSON.stringify(value), opts);
    },
    async del(key: string): Promise<void> {
      await kv.delete(k(key));
    },
    async incr(key: string, ttlMs: number): Promise<{ count: number; resetAt: number }> {
      const now = Date.now();
      const existing = await this.get<{ count: number; resetAt: number }>(key);
      if (!existing || now >= existing.resetAt) {
        const next = { count: 1, resetAt: now + ttlMs };
        await this.set(key, next, ttlMs);
        return next;
      }
      const next = { count: existing.count + 1, resetAt: existing.resetAt };
      await this.set(key, next, Math.max(1000, existing.resetAt - now));
      return next;
    }
  };
};

/**
 * Bridges any `BareStore` (Memory, SQLite, Upstash REST, Cloudflare KV)
 * directly into BareJS `rateLimit({ store: toRateLimitStore(myStore) })`.
 */
export const toRateLimitStore = (store: BareStore): RateLimitStore => ({
  async increment(key: string, windowMs: number) {
    return store.incr(`rl:${key}`, windowMs);
  }
});

/** Configuration and type contract for `SqliteDatabaseLike`. */
export interface SqliteDatabaseLike {
  exec(sql: string): any;
  prepare(sql: string): {
    get(...params: any[]): any;
    run(...params: any[]): any;
    all?(...params: any[]): any[];
  };
  close?(): void;
}

/** Statements shared by `sqliteStore()` and `d1Store()`. Every write is one statement, so it is atomic across processes. */
const sqlStatements = (tableName: string | undefined) => {
  const table = tableName ?? 'bare_kv';
  if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(table)) {
    throw new Error('[BareJS Store] Invalid SQLite tableName');
  }
  const t = `"${table}"`;
  const upsert = `INSERT INTO ${t} (k, v, expires_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET`;
  const expired = `${t}.expires_at > 0 AND ${t}.expires_at <= ?`;
  return {
    create: `CREATE TABLE IF NOT EXISTS ${t} (k TEXT PRIMARY KEY, v TEXT NOT NULL, expires_at INTEGER NOT NULL DEFAULT 0)`,
    /** k */
    get: `SELECT v, expires_at FROM ${t} WHERE k = ?`,
    /** k, v, expires_at */
    set: `${upsert} v = excluded.v, expires_at = excluded.expires_at`,
    /** k */
    del: `DELETE FROM ${t} WHERE k = ?`,
    /** k, now */
    prune: `DELETE FROM ${t} WHERE k = ? AND ${expired}`,
    /** pattern */
    keys: `SELECT k, expires_at FROM ${t} WHERE k LIKE ? ESCAPE '\\'`,
    /** k, '1', expires_at, now, now */
    incr:
      `${upsert} v = CASE WHEN ${expired} THEN '1' ELSE CAST(CAST(${t}.v AS INTEGER) + 1 AS TEXT) END, ` +
      `expires_at = CASE WHEN ${t}.expires_at > ? THEN ${t}.expires_at ELSE excluded.expires_at END RETURNING v, expires_at`,
    /** k, v, expires_at, now; returns a row when the lock was taken or renewed */
    lock: `${upsert} v = excluded.v, expires_at = excluded.expires_at WHERE ${t}.v = excluded.v OR (${expired}) RETURNING k`,
    /** k, v */
    unlock: `DELETE FROM ${t} WHERE k = ? AND v = ?`
  };
};

const parseSqlValue = (v: string): any => {
  try { return JSON.parse(v); } catch { return v; }
};

const escapeLike = (prefix: string): string => `${prefix.replace(/[\\%_]/g, '\\$&')}%`;

/**
 * Zero-dependency SQLite `BareStore` adapter. Processes that open the same database file can share it.
 * Works with `bun:sqlite` (`new Database(...)`), Node.js `node:sqlite` (`new DatabaseSync(...)`),
 * or `better-sqlite3`.
 */
export const sqliteStore = (
  db: SqliteDatabaseLike,
  options: { tableName?: string } = {}
): BareStore => {
  const sql = sqlStatements(options.tableName);
  try {
    // By default a write fails at once when another process is writing; wait for it unless a wait is already set
    if (Object.values(db.prepare('PRAGMA busy_timeout').get() ?? {})[0] === 0) db.exec('PRAGMA busy_timeout = 5000');
  } catch {
    // Not every driver supports pragmas
  }
  db.exec(sql.create);

  const stmtGet = db.prepare(sql.get);
  const stmtSet = db.prepare(sql.set);
  const stmtDel = db.prepare(sql.del);
  const stmtPrune = db.prepare(sql.prune);
  const stmtKeys = db.prepare(sql.keys);
  const stmtIncr = db.prepare(sql.incr);
  const stmtLock = db.prepare(sql.lock);
  const stmtUnlock = db.prepare(sql.unlock);
  let closed = false;

  return {
    async get<T = any>(key: string): Promise<T | undefined> {
      const row = stmtGet.get(key);
      if (!row) return undefined;
      const now = Date.now();
      if (row.expires_at > 0 && now >= row.expires_at) {
        stmtPrune.run(key, now);
        return undefined;
      }
      return parseSqlValue(row.v);
    },
    async set<T = any>(key: string, value: T, ttlMs?: number): Promise<void> {
      const expiresAt = ttlMs && ttlMs > 0 ? Date.now() + ttlMs : 0;
      const serialized = JSON.stringify(value);
      stmtSet.run(key, serialized === undefined ? 'null' : serialized, expiresAt);
    },
    async del(key: string): Promise<void> {
      stmtDel.run(key);
    },
    async incr(key: string, ttlMs: number): Promise<{ count: number; resetAt: number }> {
      const now = Date.now();
      const row = stmtIncr.get(key, '1', now + ttlMs, now, now);
      return { count: Number(row.v), resetAt: Number(row.expires_at) };
    },
    async lock(key: string, token: string, ttlMs: number): Promise<boolean> {
      const now = Date.now();
      return Boolean(stmtLock.get(key, JSON.stringify(token), now + ttlMs, now));
    },
    async unlock(key: string, token: string): Promise<void> {
      stmtUnlock.run(key, JSON.stringify(token));
    },
    async keys(prefix = ''): Promise<string[]> {
      if (!stmtKeys.all) return [];
      const now = Date.now();
      const rows = stmtKeys.all(escapeLike(prefix));
      const out: string[] = [];
      for (const r of rows) {
        if (r.expires_at > 0 && now >= r.expires_at) {
          stmtPrune.run(r.k, now);
          continue;
        }
        // SQLite LIKE is ASCII case-insensitive by default; enforce exact case-sensitive prefix isolation.
        if (prefix && !r.k.startsWith(prefix)) continue;
        out.push(r.k);
      }
      return out;
    },
    close() {
      if (closed) return;
      closed = true;
      try { db.close?.(); } catch {}
    }
  };
};

/** The parts of a Cloudflare D1 binding that `d1Store()` uses. */
export interface D1DatabaseLike {
  prepare(sql: string): {
    bind(...params: any[]): {
      first(): Promise<any>;
      run(): Promise<any>;
      all(): Promise<{ results: any[] }>;
    };
  };
}

/**
 * Cloudflare D1 `BareStore` adapter (`d1Store(env.DB)`). D1 runs each statement atomically on one primary
 * database, so locks and counters hold across Workers. Pass the binding itself, not a read-replica session.
 */
export const d1Store = (db: D1DatabaseLike, options: { tableName?: string } = {}): BareStore => {
  const sql = sqlStatements(options.tableName);
  let created: Promise<unknown> | undefined;
  const bind = async (statement: string, ...params: any[]) => {
    created ??= db.prepare(sql.create).bind().run().catch((err) => {
      created = undefined;
      throw err;
    });
    await created;
    return db.prepare(statement).bind(...params);
  };

  return {
    async get<T = any>(key: string): Promise<T | undefined> {
      const row = await (await bind(sql.get, key)).first();
      if (!row) return undefined;
      const now = Date.now();
      if (row.expires_at > 0 && now >= row.expires_at) {
        await (await bind(sql.prune, key, now)).run();
        return undefined;
      }
      return parseSqlValue(row.v);
    },
    async set<T = any>(key: string, value: T, ttlMs?: number): Promise<void> {
      const expiresAt = ttlMs && ttlMs > 0 ? Date.now() + ttlMs : 0;
      await (await bind(sql.set, key, JSON.stringify(value) ?? 'null', expiresAt)).run();
    },
    async del(key: string): Promise<void> {
      await (await bind(sql.del, key)).run();
    },
    async incr(key: string, ttlMs: number): Promise<{ count: number; resetAt: number }> {
      const now = Date.now();
      const row = await (await bind(sql.incr, key, '1', now + ttlMs, now, now)).first();
      return { count: Number(row.v), resetAt: Number(row.expires_at) };
    },
    async lock(key: string, token: string, ttlMs: number): Promise<boolean> {
      const now = Date.now();
      return Boolean(await (await bind(sql.lock, key, JSON.stringify(token), now + ttlMs, now)).first());
    },
    async unlock(key: string, token: string): Promise<void> {
      await (await bind(sql.unlock, key, JSON.stringify(token))).run();
    },
    async keys(prefix = ''): Promise<string[]> {
      const now = Date.now();
      const { results } = await (await bind(sql.keys, escapeLike(prefix))).all();
      return results
        .filter((r) => (r.expires_at === 0 || r.expires_at > now) && r.k.startsWith(prefix))
        .map((r) => r.k);
    }
  };
};

const bytesToBase64 = (bytes: Uint8Array): string => {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
};

const base64ToBytes = (b64: string): Uint8Array => {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
};

/**
 * Bridges any `BareStore` directly into `barejs/cache` (`cache({ cache: toCacheStore(store, 60_000) })`).
 */
export const toCacheStore = (store: BareStore, defaultTtlMs = 60_000): CacheLike => ({
  async match(request: Request | string): Promise<Response | undefined> {
    const key = typeof request === 'string' ? request : request.url;
    const entry = await store.get<{ status: number; headers: Array<[string, string]>; bodyB64?: string; body?: string }>(`cache:${key}`);
    if (!entry) return undefined;
    if (entry.status === 204 || entry.status === 205 || entry.status === 304) {
      return new Response(null, { status: entry.status, headers: entry.headers });
    }
    const body = entry.bodyB64 !== undefined ? base64ToBytes(entry.bodyB64) : entry.body;
    return new Response(body as any, { status: entry.status, headers: entry.headers });
  },
  async put(request: Request | string, response: Response): Promise<void> {
    const key = typeof request === 'string' ? request : request.url;
    const cc = response.headers.get('cache-control');
    const ccLower = cc ? cc.toLowerCase() : '';
    if (ccLower.includes('no-store')) return;
    let ttlMs = defaultTtlMs;
    const m = cc?.match(/max-age=(\d+)/i);
    if (m) {
      const sec = Number(m[1]);
      if (sec <= 0) {
        await store.del(`cache:${key}`);
        return;
      }
      ttlMs = sec * 1000;
    }
    const headers: Array<[string, string]> = [];
    response.headers.forEach((v, k) => headers.push([k, v]));
    const isNullBody = response.status === 204 || response.status === 205 || response.status === 304;
    const bodyB64 = isNullBody ? '' : bytesToBase64(new Uint8Array(await response.clone().arrayBuffer()));
    await store.set(`cache:${key}`, { status: response.status, headers, bodyB64 }, ttlMs);
  }
});

/**
 * Bridges any `BareStore` directly into BareJS `idempotency({ store: toIdempotencyStore(store) })`.
 */
export const toIdempotencyStore = (store: BareStore): IdempotencyStore => {
  requireAtomicStore(store, 'idempotency()');
  const localTokens = new Map<string, string[]>();
  return {
    async get(key: string) {
      const raw = await store.get<any>(`idem:data:${key}`);
      if (!raw) return undefined;
      if (typeof raw.rawBodyB64 === 'string') {
        return { ...raw, rawBody: base64ToBytes(raw.rawBodyB64).buffer };
      }
      return raw;
    },
    async set(key: string, entry: CachedIdempotentEntry, ttlMs: number) {
      let serialized: any = { ...entry };
      if (entry.rawBody instanceof ArrayBuffer) {
        serialized.rawBodyB64 = bytesToBase64(new Uint8Array(entry.rawBody));
        delete serialized.rawBody;
      }
      await store.set(`idem:data:${key}`, serialized, ttlMs);
    },
    async acquireToken(key: string, ttlMs = 30_000) {
      const lockKey = `idem:lock:${key}`;
      const { count } = await store.incr(lockKey, ttlMs);
      if (count !== 1) return null;
      const token = crypto.randomUUID();
      await store.set(`idem:owner:${key}`, token, ttlMs);
      return token;
    },
    async acquire(key: string, ttlMs = 30_000) {
      const token = await this.acquireToken!(key, ttlMs);
      if (!token) return false;
      let q = localTokens.get(key);
      if (!q) { q = []; localTokens.set(key, q); }
      q.push(token);
      return true;
    },
    async release(key: string, tokenOverride?: string) {
      let token = tokenOverride;
      if (token === undefined) {
        const q = localTokens.get(key);
        token = q?.pop();
        if (q && q.length === 0) localTokens.delete(key);
      }
      if (!token) return;
      const owner = await store.get<string>(`idem:owner:${key}`);
      if (owner === token) {
        await Promise.all([store.del(`idem:lock:${key}`), store.del(`idem:owner:${key}`)]);
      }
    }
  };
};
