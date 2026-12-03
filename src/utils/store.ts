import type { RateLimitStore } from '../security/store';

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
  keys?(prefix?: string): Promise<string[]>;
  close?(): Promise<void> | void;
}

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
      return entry.value as T;
    },
    async set<T = any>(key: string, value: T, ttlMs?: number): Promise<void> {
      if (!map.has(key)) pruneIfNeeded();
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
        if (!existing) pruneIfNeeded();
        const resetAt = now + ttlMs;
        map.set(key, { value: 1, expiresAt: resetAt });
        return { count: 1, resetAt };
      }
      const next = (Number(existing.value) || 0) + 1;
      existing.value = next;
      return { count: next, resetAt: existing.expiresAt || now + ttlMs };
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
    }
  };
};

export interface KvNamespaceLike {
  get(key: string, type?: 'text' | 'json'): Promise<any>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * Adapts a Cloudflare Workers KV namespace (or any compatible KV binding) to `BareStore`.
 */
export const kvStore = (kv: KvNamespaceLike, options: { prefix?: string } = {}): BareStore => {
  const prefix = options.prefix ?? 'bare:';
  const k = (key: string) => `${prefix}${key}`;

  return {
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
 * Bridges any `BareStore` (Memory, Upstash REST, Cloudflare KV, or custom SQLite/Redis)
 * directly into BareJS `rateLimit({ store: toRateLimitStore(myStore) })`.
 */
export const toRateLimitStore = (store: BareStore): RateLimitStore => ({
  async increment(key: string, windowMs: number) {
    return store.incr(`rl:${key}`, windowMs);
  }
});
