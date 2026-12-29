/**
 * Unified pluggable KV store (`memoryStore`, `sqliteStore`, `upstashStore`, `d1Store`, `kvStore`) and middleware adapters.
 *
 * @module
 */

import { checkLimits } from '../core/check-limit';
import type { CachedIdempotentEntry, IdempotencyStore, RateLimitStore } from '../security/store';
import type { CacheLike } from './cache';
import { requireAtomicStore } from './store-lock';
import { isFetched, isStillEncoded, toWeakTag } from '../core/fetched';
import { clusterLink, sharedId, type ClusterLink } from '../core/cluster-link';
import { readBody } from '../core/read-body';
import { idempotencyLimits } from '../security/idempotency-guard';
import { memoryIdempotencyStore, setHidden, withLocalTokens } from '../security/idempotency-store';

/** A body that ends shortly after its client left is still stored. */
const ABORT_GRACE_MS = 5000;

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
  /**
   * Maximum number of keys kept in memory (default: `10_000`). The least recently used one is dropped. Locks and
   * unfinished workflows have as many places of their own, and so have the replies of `idempotency()`. Locks and
   * workflows are never dropped before they expire: when their places are full, new ones throw. Entries of cron jobs
   * and queues always have a place.
   */
  maxEntries?: number;
  /** Idempotency-Keys known until they expire (default: `1_000_000`), as for `idempotency()` without a store. */
  maxKnownKeys?: number;
  /** Keep a store of its own in each worker of `listenCluster()` (default: `false`). Then values can be anything, not only JSON. */
  perWorker?: boolean;
  /** Stores with the same name are one store in the workers of `listenCluster()`. Only needed for one that is created after the start. */
  name?: string;
}

/** Limit for all response bodies that `cache()` keeps in one `memoryStore()`, in base64 characters. */
const MAX_CACHED_BODY_CHARS = 64 * 1024 * 1024;

/** What `toIdempotencyStore()` uses of a `memoryStore()`, so that keys which clients choose do not take the room of locks. */
const IDEMPOTENCY = Symbol.for('barejs.store.idempotency');

/**
 * Bounded in-memory `BareStore` with TTL and LRU eviction.
 * Zero dependencies, Edge-safe.
 *
 * The workers of `listenCluster()` share it, so its values must be JSON there. Responses of `cache()` stay in the worker
 * that cached them, because sending them around would cost more than it saves, but `del()` removes them everywhere.
 */
export const memoryStore = (options: MemoryStoreOptions = {}): BareStore => {
  checkLimits('memoryStore()', { maxEntries: options.maxEntries, maxKnownKeys: options.maxKnownKeys });
  const maxEntries = Math.max(1, options.maxEntries ?? 10_000);
  const limits = idempotencyLimits({ maxKeys: maxEntries, maxKnownKeys: options.maxKnownKeys });
  const local = localStore(maxEntries);
  const withIdempotency = (store: BareStore, findLink: () => { link: ClusterLink; id: string } | undefined): BareStore =>
    setHidden(store, IDEMPOTENCY, memoryIdempotencyStore(limits, findLink));
  if (options.perWorker) return withIdempotency(local, () => undefined);
  const id = sharedId('store', options.name, memoryStore, maxEntries);
  const isLocal = (key: string) => key.startsWith('cache:');
  const forget = `forget:${id}`;
  const link = clusterLink();
  link?.on(forget, (key: string) => { void local.del(key); });
  const run = (at: ClusterLink, method: string, ...args: unknown[]): Promise<any> => at.call('store', [id, maxEntries, method, args]);
  const shared: BareStore = {
    async get<T = any>(key: string): Promise<T | undefined> {
      const at = clusterLink();
      if (!at || isLocal(key)) return local.get<T>(key);
      const text = await run(at, 'get', key);
      return text === undefined || text === null ? undefined : JSON.parse(text);
    },
    async set<T = any>(key: string, value: T, ttlMs?: number): Promise<void> {
      const at = clusterLink();
      if (!at || isLocal(key)) return local.set(key, value, ttlMs);
      return run(at, 'set', key, JSON.stringify(value) ?? 'null', ttlMs, placeOf(key, value) ?? null);
    },
    async del(key: string): Promise<void> {
      const at = clusterLink();
      if (!at) return local.del(key);
      if (!isLocal(key)) return run(at, 'del', key);
      await local.del(key);
      return at.call('tell', [forget, [key]]);
    },
    async incr(key: string, ttlMs: number) {
      const at = clusterLink();
      return at ? run(at, 'incr', key, ttlMs) : local.incr(key, ttlMs);
    },
    async lock(key: string, token: string, ttlMs: number): Promise<boolean> {
      const at = clusterLink();
      return at ? run(at, 'lock', key, JSON.stringify(token), ttlMs) : local.lock!(key, token, ttlMs);
    },
    async unlock(key: string, token: string): Promise<void> {
      const at = clusterLink();
      return at ? run(at, 'unlock', key, JSON.stringify(token)) : local.unlock!(key, token);
    },
    async keys(prefix = ''): Promise<string[]> {
      const own = await local.keys!(prefix);
      const at = clusterLink();
      return at ? [...(await run(at, 'keys', prefix)), ...own] : own;
    },
    // The other workers may still use what they share
    close: () => local.close!()
  };
  return withIdempotency(shared, () => {
    const at = clusterLink();
    return at && { link: at, id };
  });
};

/**
 * Where an entry is kept that must not be forgotten early, because that would run a payment, a workflow step or a job
 * twice. Each place has its own limit, so that keys which clients choose do not take the room of locks.
 */
type Place = 'idempotency' | 'locks' | 'jobs';

/** `undefined` for an entry that may be dropped when there are too many. */
const placeOf = (key: string, value: any): Place | undefined => {
  if (key.startsWith('idem:')) return 'idempotency';
  // The app has a fixed number of cron jobs and queues. A job with a cron text has one key per run, for an hour.
  if (key.startsWith('cron:') || key.startsWith('bare:queue') || isQueueSnapshot(value)) return 'jobs';
  if (key.startsWith('wf:') && value?.status !== 'completed' && value?.status !== 'failed') return 'locks';
};

/** A queue can have a `storeKey` of any name. */
const isQueueSnapshot = (value: any): boolean =>
  typeof value?.writer === 'string' && typeof value.savedAt === 'number' && Array.isArray(value.pending);

/** Belongs to something that has its place already, so it is not refused. */
const isPartOfKept = (key: string): boolean =>
  key.startsWith('idem:data:') || key.startsWith('idem:owner:') || key.startsWith('wf:sleep-idx:');

/** Jobs have no limit, but the keys of runs that are long over must not pile up. */
const JOBS_BEFORE_PRUNE = 100;

interface StoredValue {
  value: any;
  expiresAt: number;
  /** How long a counter lasts. Another call of `incr()` can have another time, and only the first one counts. */
  windowMs?: number;
}

const localStore = (maxEntries: number): BareStore => {
  const map = new Map<string, StoredValue>();
  const kept: Record<Place, Map<string, StoredValue>> = { idempotency: new Map(), locks: new Map(), jobs: new Map() };

  // Anyone can add `cache:` entries by changing the query string, so these are evicted first (never a lock or
  // a counter while there are any) and their bodies have a size limit. Key -> body size, oldest first.
  const cached = new Map<string, number>();
  let cachedBytes = 0;
  const find = (key: string): StoredValue | undefined =>
    kept.locks.get(key) ?? kept.idempotency.get(key) ?? kept.jobs.get(key) ?? map.get(key);
  const dropKept = (key: string) => {
    for (const place in kept) kept[place as Place].delete(key);
  };
  const drop = (key: string) => {
    map.delete(key);
    dropKept(key);
    cachedBytes -= cached.get(key) ?? 0;
    cached.delete(key);
  };
  const trackCached = (key: string, size: number) => {
    if (!key.startsWith('cache:')) return;
    cachedBytes += size - (cached.get(key) ?? 0);
    cached.delete(key);
    cached.set(key, size);
    while (cachedBytes > MAX_CACHED_BODY_CHARS) drop(cached.keys().next().value!);
  };

  const prunedAt = { idempotency: 0, locks: 0, jobs: 0 };
  const makeRoomIn = (place: Place) => {
    const table = kept[place];
    if (table.size < (place === 'jobs' ? JOBS_BEFORE_PRUNE : maxEntries)) return;
    const now = Date.now();
    if (now - prunedAt[place] >= 1000 || now < prunedAt[place]) {
      prunedAt[place] = now;
      for (const [k, entry] of table) {
        if (entry.expiresAt > 0 && now >= entry.expiresAt) table.delete(k);
      }
    }
    if (place !== 'jobs' && table.size >= maxEntries) {
      const what = place === 'locks' ? 'locks and unfinished workflows' : 'Idempotency-Keys';
      throw Object.assign(new Error(`[BareJS Store] memoryStore() is full of ${maxEntries} ${what} that must not be forgotten yet. Raise maxEntries, or use another store.`), { status: 503 });
    }
  };

  let lastPruneAt = 0;
  const pruneIfNeeded = () => {
    if (map.size < maxEntries) return;
    const now = Date.now();
    // Scanning a table full of live entries on every new key would make a key flood quadratic
    if (now - lastPruneAt >= 1000 || now < lastPruneAt) {
      lastPruneAt = now;
      for (const [k, entry] of map) {
        if (entry.expiresAt > 0 && now >= entry.expiresAt) drop(k);
      }
    }
    while (map.size >= maxEntries) {
      const oldest = cached.keys().next().value ?? map.keys().next().value;
      if (oldest === undefined) break;
      drop(oldest);
    }
  };

  return {
    async get<T = any>(key: string): Promise<T | undefined> {
      const entry = find(key);
      if (!entry) return undefined;
      if (entry.expiresAt > 0 && Date.now() >= entry.expiresAt) {
        drop(key);
        return undefined;
      }
      if (map.delete(key)) map.set(key, entry);
      trackCached(key, cached.get(key) ?? 0);
      return entry.value as T;
    },
    /** `place` comes from the worker, because the main process gets `value` as text. */
    async set<T = any>(key: string, value: T, ttlMs?: number, place: Place | null | undefined = placeOf(key, value)): Promise<void> {
      const expiresAt = ttlMs && ttlMs > 0 ? Date.now() + ttlMs : 0;
      if (place) {
        if (!kept[place].has(key) && !isPartOfKept(key)) makeRoomIn(place);
        drop(key);
        kept[place].set(key, { value, expiresAt });
        return;
      }
      dropKept(key);
      if (!map.delete(key)) pruneIfNeeded();
      map.set(key, { value, expiresAt });
      trackCached(key, (value as any)?.bodyB64?.length ?? 0);
    },
    async del(key: string): Promise<void> {
      drop(key);
    },
    async incr(key: string, ttlMs: number): Promise<{ count: number; resetAt: number }> {
      const now = Date.now();
      const existing = find(key);
      const place = placeOf(key, undefined);
      const into = place ? kept[place] : map;
      if (!existing || (existing.expiresAt > 0 && now >= existing.expiresAt)) {
        if (existing) drop(key);
        else if (place) makeRoomIn(place);
        else pruneIfNeeded();
        const resetAt = now + ttlMs;
        into.set(key, { value: 1, expiresAt: resetAt, windowMs: ttlMs });
        return { count: 1, resetAt };
      }
      const next = (Number(existing.value) || 0) + 1;
      // The clock was set back
      if (existing.windowMs !== undefined && existing.expiresAt - now > existing.windowMs) existing.expiresAt = now + existing.windowMs;
      // Like the other stores: a counter must not stay forever because `set()` made it without a TTL
      if (existing.expiresAt === 0) {
        existing.expiresAt = now + ttlMs;
        existing.windowMs = ttlMs;
      }
      existing.value = next;
      if (map.delete(key)) map.set(key, existing);
      return { count: next, resetAt: existing.expiresAt || now + ttlMs };
    },
    async lock(key: string, token: string, ttlMs: number): Promise<boolean> {
      // No await in here: reading and writing must be one step
      const held = find(key);
      const now = Date.now();
      if (held && held.value !== token && (held.expiresAt === 0 || now < held.expiresAt)) return false;
      const place = placeOf(key, undefined) ?? 'locks';
      if (!kept[place].has(key)) makeRoomIn(place);
      drop(key);
      kept[place].set(key, { value: token, expiresAt: now + ttlMs });
      return true;
    },
    async unlock(key: string, token: string): Promise<void> {
      if (find(key)?.value === token) drop(key);
    },
    async keys(prefix = ''): Promise<string[]> {
      const now = Date.now();
      const out: string[] = [];
      for (const table of [map, ...Object.values(kept)]) {
        for (const [k, entry] of table) {
          if (entry.expiresAt > 0 && now >= entry.expiresAt) drop(k);
          else if (!prefix || k.startsWith(prefix)) out.push(k);
        }
      }
      return out;
    },
    close() {
      map.clear();
      for (const table of Object.values(kept)) table.clear();
      cached.clear();
      cachedBytes = 0;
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
    createIndex: `CREATE INDEX IF NOT EXISTS "${table}_expires" ON ${t} (expires_at) WHERE expires_at > 0`,
    /** now, limit; deletes some of the rows that expired and were never read again */
    sweep: `DELETE FROM ${t} WHERE k IN (SELECT k FROM ${t} WHERE expires_at > 0 AND expires_at <= ? ORDER BY expires_at LIMIT ?)`,
    /** prefix, prefix; the byte FF sorts after every UTF-8 character */
    keys: `SELECT k, expires_at FROM ${t} WHERE k >= ? AND k < (? || x'ff')`,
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

/**
 * About one write in 64 deletes up to 256 expired rows, so they go faster than they can be added.
 * Random and not counted, because a Worker may create the store for each request.
 */
const isSweepDue = (): boolean => Math.random() * 64 < 1;
const SWEEP_LIMIT = 256;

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
  try {
    db.exec(sql.createIndex);
  } catch {
    // Only makes the sweep faster; a read-only database cannot add it
  }

  const stmtGet = db.prepare(sql.get);
  const stmtSet = db.prepare(sql.set);
  const stmtDel = db.prepare(sql.del);
  const stmtPrune = db.prepare(sql.prune);
  const stmtKeys = db.prepare(sql.keys);
  const stmtIncr = db.prepare(sql.incr);
  const stmtLock = db.prepare(sql.lock);
  const stmtUnlock = db.prepare(sql.unlock);
  const stmtSweep = db.prepare(sql.sweep);
  let closed = false;
  const sweep = () => {
    if (!isSweepDue()) return;
    try {
      stmtSweep.run(Date.now(), SWEEP_LIMIT);
    } catch {
      // The write itself is done; the next sweep tries again
    }
  };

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
      sweep();
    },
    async del(key: string): Promise<void> {
      stmtDel.run(key);
    },
    async incr(key: string, ttlMs: number): Promise<{ count: number; resetAt: number }> {
      const now = Date.now();
      const row = stmtIncr.get(key, '1', now + ttlMs, now, now);
      sweep();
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
      const rows = stmtKeys.all(prefix, prefix);
      const out: string[] = [];
      for (const r of rows) {
        if (r.expires_at > 0 && now >= r.expires_at) {
          stmtPrune.run(r.k, now);
          continue;
        }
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
  let ready = false;
  let creating: Promise<void> | undefined;
  const create = async () => {
    await db.prepare(sql.create).bind().run();
    ready = true;
    await db.prepare(sql.createIndex).bind().run().catch(() => {}); // only makes the sweep faster
  };
  const sweep = async () => {
    if (!isSweepDue()) return;
    try {
      await (await bind(sql.sweep, Date.now(), SWEEP_LIMIT)).run();
    } catch {
      // The write itself is done; the next sweep tries again
    }
  };
  const bind = async (statement: string, ...params: any[]) => {
    if (!ready) {
      const other = creating;
      const made = (creating ??= create());
      try {
        await made;
      } catch (err) {
        if (creating === made) creating = undefined;
        if (!other) throw err;
        // On Workers a promise dies with the request that made it, so this request makes the table itself
        await create();
      }
    }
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
      await sweep();
    },
    async del(key: string): Promise<void> {
      await (await bind(sql.del, key)).run();
    },
    async incr(key: string, ttlMs: number): Promise<{ count: number; resetAt: number }> {
      const now = Date.now();
      const row = await (await bind(sql.incr, key, '1', now + ttlMs, now, now)).first();
      await sweep();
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
      const { results } = await (await bind(sql.keys, prefix, prefix)).all();
      return results
        .filter((r) => (r.expires_at === 0 || r.expires_at > now) && r.k.startsWith(prefix))
        .map((r) => r.k);
    }
  };
};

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
 * Zero-dependency PostgreSQL `BareStore` adapter (`postgresStore(pool)`).
 * Works with `pg`, `@neondatabase/serverless`, `postgres.js`, and `Bun.sql`.
 */
export const postgresStore = (
  db: PostgresClientLike,
  options: PostgresStoreOptions = {}
): BareStore => {
  if (!db || (typeof db.query !== 'function' && typeof db.unsafe !== 'function')) {
    throw new TypeError('[BareJS Store] postgresStore() requires a client with query() or unsafe()');
  }
  const table = options.tableName ?? 'bare_store';
  if (!PG_IDENT_RE.test(table)) {
    throw new Error('[BareJS Store] Invalid PostgreSQL tableName');
  }
  const schema = options.schema;
  if (schema !== undefined && !PG_IDENT_RE.test(schema)) {
    throw new Error('[BareJS Store] Invalid PostgreSQL schema');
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

/** Duck-typed Redis/Valkey client accepted by `redisClientStore()` (`Bun.redis`, `ioredis`, `node-redis`). */
export interface RedisClientLike {
  send?(command: string, args?: Array<string | number>): Promise<any>;
  /** `ioredis`. Its `sendCommand()` takes a `Command` object, not an array. */
  call?(command: string, ...args: Array<string | number>): Promise<any>;
  options?: any;
  sendCommand?(args: Array<string | number>): Promise<any>;
  get?(key: string): Promise<any>;
  set?(key: string, value: string, ...args: any[]): Promise<any>;
  del?(key: string): Promise<any>;
  incr?(key: string): Promise<any>;
  pexpire?(key: string, ms: number): Promise<any>;
  pttl?(key: string): Promise<any>;
  eval?(script: string, numKeys: number, ...args: any[]): Promise<any>;
  scan?(cursor: string | number, ...args: any[]): Promise<any>;
  quit?(): Promise<any> | any;
  disconnect?(): Promise<any> | any;
  close?(): Promise<any> | any;
}

/** Options for `redisClientStore()`. */
export interface RedisClientStoreOptions {
  /** Key prefix for all stored entries (default: `'bare:'`). */
  prefix?: string;
}

const REDIS_INCR_LUA =
  "local c = redis.call('INCR', KEYS[1]); if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end; " +
  "local t = redis.call('PTTL', KEYS[1]); if t < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); t = tonumber(ARGV[1]) end; return {c, t}";
const REDIS_LOCK_LUA =
  "local cur = redis.call('GET', KEYS[1]); if not cur or cur == ARGV[1] then redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2]); return 1 end; return 0";
const REDIS_UNLOCK_LUA =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end; return 0";

/**
 * Zero-dependency Redis/Valkey `BareStore` adapter for `Bun.redis`, `ioredis`, or `node-redis`.
 * Supports atomic counters, owner-checked locks, and cursor-based `SCAN` key listing.
 */
export const redisClientStore = (
  client: RedisClientLike,
  options: RedisClientStoreOptions = {}
): BareStore => {
  const hasSend = typeof client?.send === 'function';
  const hasCall = typeof client?.call === 'function';
  const hasSendCommand = typeof client?.sendCommand === 'function';
  const hasMethods =
    typeof client?.get === 'function' &&
    typeof client?.set === 'function' &&
    typeof client?.del === 'function';
  if (!client || (!hasSend && !hasCall && !hasSendCommand && !hasMethods)) {
    throw new TypeError(
      '[BareJS Store] redisClientStore() requires a Redis client with send(), call(), sendCommand(), or get()/set()/del()'
    );
  }

  const prefix = options.prefix ?? 'bare:';
  const k = (key: string) => `${prefix}${key}`;
  // `ioredis` puts its own prefix before keys, but not before the pattern of SCAN, and leaves it in the result
  const outer = hasCall && !hasSend && typeof client.options?.keyPrefix === 'string' ? client.options.keyPrefix : '';
  let closed = false;

  const call = async (cmd: string, args: Array<string | number>): Promise<any> => {
    if (hasSend) return client.send!(cmd, args);
    if (hasCall) return client.call!(cmd, ...args);
    if (hasSendCommand) return client.sendCommand!([cmd, ...args]);
    const upper = cmd.toUpperCase();
    switch (upper) {
      case 'GET': return client.get!(String(args[0]));
      case 'SET': return client.set!(String(args[0]), String(args[1]), ...args.slice(2));
      case 'DEL': return client.del!(String(args[0]));
      case 'INCR': return client.incr!(String(args[0]));
      case 'PEXPIRE': return client.pexpire!(String(args[0]), Number(args[1]));
      case 'PTTL': return client.pttl!(String(args[0]));
      case 'EVAL': return client.eval!(String(args[0]), Number(args[1]), ...args.slice(2));
      case 'SCAN': return client.scan!(args[0]!, ...args.slice(1));
      default:
        throw new Error(`[BareJS Store] Redis client does not support command ${upper}`);
    }
  };

  const canEval = hasSend || hasCall || hasSendCommand || typeof client.eval === 'function';

  return {
    async get<T = any>(key: string): Promise<T | undefined> {
      const raw = await call('GET', [k(key)]);
      if (raw === null || raw === undefined) return undefined;
      return typeof raw === 'string' ? parseSqlValue(raw) : (raw as T);
    },
    async set<T = any>(key: string, value: T, ttlMs?: number): Promise<void> {
      const serialized = JSON.stringify(value) ?? 'null';
      if (ttlMs && ttlMs > 0) {
        await call('SET', [k(key), serialized, 'PX', String(Math.ceil(ttlMs))]);
      } else {
        await call('SET', [k(key), serialized]);
      }
    },
    async del(key: string): Promise<void> {
      await call('DEL', [k(key)]);
    },
    async incr(key: string, ttlMs: number): Promise<{ count: number; resetAt: number }> {
      const fullKey = k(key);
      const ms = Math.ceil(ttlMs);
      if (canEval) {
        const res = await call('EVAL', [REDIS_INCR_LUA, '1', fullKey, String(ms)]);
        if (Array.isArray(res) && res.length >= 2) {
          return { count: Number(res[0]), resetAt: Date.now() + Math.max(0, Number(res[1])) };
        }
      }
      const count = Number(await call('INCR', [fullKey]));
      let pttl = Number(await call('PTTL', [fullKey]));
      if (count === 1 || pttl < 0) {
        await call('PEXPIRE', [fullKey, String(ms)]);
        pttl = ms;
      }
      return { count, resetAt: Date.now() + Math.max(0, pttl) };
    },
    async lock(key: string, token: string, ttlMs: number): Promise<boolean> {
      const fullKey = k(key);
      const ms = String(Math.ceil(ttlMs));
      if (canEval) {
        return Number(await call('EVAL', [REDIS_LOCK_LUA, '1', fullKey, token, ms])) === 1;
      }
      const res = await call('SET', [fullKey, token, 'NX', 'PX', ms]);
      if (res === 'OK') return true;
      const current = await call('GET', [fullKey]);
      if (current === token) {
        await call('PEXPIRE', [fullKey, ms]);
        return true;
      }
      return false;
    },
    async unlock(key: string, token: string): Promise<void> {
      const fullKey = k(key);
      if (canEval) {
        await call('EVAL', [REDIS_UNLOCK_LUA, '1', fullKey, token]);
        return;
      }
      if ((await call('GET', [fullKey])) === token) {
        await call('DEL', [fullKey]);
      }
    },
    async keys(prefixFilter = ''): Promise<string[]> {
      const stored = `${outer}${prefix}`;
      const fullPrefix = `${stored}${prefixFilter}`;
      const pattern = `${fullPrefix.replace(/([*?[\]\\])/g, '\\$1')}*`;
      const found = new Set<string>();
      let cursor = '0';
      // Redis ends every scan with cursor 0, so no limit is needed, and one would leave keys out
      do {
        const res = await call('SCAN', [cursor, 'MATCH', pattern, 'COUNT', '1000']);
        let nextCursor = '0';
        let batch: any[] = [];
        if (Array.isArray(res) && res.length >= 2) {
          nextCursor = String(res[0]);
          batch = Array.isArray(res[1]) ? res[1] : [];
        } else if (res && typeof res === 'object') {
          nextCursor = String((res as any).cursor ?? '0');
          batch = Array.isArray((res as any).keys) ? (res as any).keys : [];
        }
        for (const rk of batch) {
          if (typeof rk !== 'string' || !rk.startsWith(stored)) continue;
          const stripped = rk.slice(stored.length);
          if (!prefixFilter || stripped.startsWith(prefixFilter)) found.add(stripped);
        }
        cursor = nextCursor;
      } while (cursor !== '0');
      return [...found];
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      if (typeof client.quit === 'function') await client.quit();
      else if (typeof client.disconnect === 'function') await client.disconnect();
      else if (typeof client.close === 'function') await client.close();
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
 * Responses larger than `maxSize` bytes (default: 10MB) are not stored.
 */
export const toCacheStore = (store: BareStore, defaultTtlMs = 60_000, maxSize = 10 * 1024 * 1024): CacheLike => ({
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
  async put(request: Request | string, response: Response, reader?: { signal?: AbortSignal }): Promise<void> {
    const key = typeof request === 'string' ? request : request.url;
    const cc = response.headers.get('cache-control');
    const ccLower = cc ? cc.toLowerCase() : '';
    if (ccLower.includes('no-store')) {
      response.body?.cancel().catch(() => {});
      return;
    }
    let ttlMs = defaultTtlMs;
    const m = cc?.match(/max-age=(\d+)/i);
    if (m) {
      const sec = Number(m[1]);
      if (sec <= 0) {
        response.body?.cancel().catch(() => {});
        await store.del(`cache:${key}`);
        return;
      }
      ttlMs = sec * 1000;
    }
    const isNullBody = response.status === 204 || response.status === 205 || response.status === 304;
    let bytes: Uint8Array | undefined;
    const body = isNullBody ? null : response.body;
    if (body) {
      const read = await readBody(body, maxSize, { signal: reader?.signal, graceMs: ABORT_GRACE_MS });
      if ('reader' in read) read.reader.cancel().catch(() => {});
      if (!('bytes' in read)) return;
      bytes = read.bytes;
    }
    const encoding = isFetched(response) ? response.headers.get('content-encoding') : null;
    const decoded = encoding !== null && !isStillEncoded(encoding, bytes);
    const headers: Array<[string, string]> = [];
    response.headers.forEach((v, k) => {
      if (!decoded) headers.push([k, v]);
      else if (k !== 'content-encoding' && k !== 'content-length') headers.push([k, k === 'etag' ? toWeakTag(v) : v]);
    });
    const bodyB64 = bytes ? bytesToBase64(bytes) : '';
    await store.set(`cache:${key}`, { status: response.status, headers, bodyB64 }, ttlMs);
  }
});

/**
 * Bridges any `BareStore` directly into BareJS `idempotency({ store: toIdempotencyStore(store) })`.
 */
export const toIdempotencyStore = (store: BareStore): IdempotencyStore => {
  requireAtomicStore(store, 'idempotency()');
  const own: IdempotencyStore | undefined = (store as any)[IDEMPOTENCY];
  if (own) return own;
  const adapter = {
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
      try {
        await store.set(`idem:owner:${key}`, token, ttlMs);
      } catch (err) {
        // The handler does not run. Without this, the key would be refused until the lock ends.
        try { await store.del(lockKey); } catch { /* It ends on its own */ }
        throw err;
      }
      return token;
    }
  };
  const unlock = async (key: string, token: string) => {
    if ((await store.get<string>(`idem:owner:${key}`)) === token) {
      await Promise.all([store.del(`idem:lock:${key}`), store.del(`idem:owner:${key}`)]);
    }
  };
  return { ...adapter, ...withLocalTokens(adapter, unlock) };
};
