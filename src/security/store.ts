/** Configuration and type contract for `RateLimitStore`. */
export interface RateLimitStore {
  increment(key: string, windowMs: number): Promise<{ count: number; resetAt: number }> | { count: number; resetAt: number };
}

/** Configuration and type contract for `CachedIdempotentEntry`. */
export interface CachedIdempotentEntry {
  status: number;
  body?: any;
  rawBody?: ArrayBuffer;
  contentType?: string;
  /** Replayed safe headers (Location, Content-Location, ETag) */
  headers?: Record<string, string>;
  expiresAt: number;
  /** Hash of the cookies the response was produced for (custom stores must round-trip this field). */
  cookieTag?: string;
  /** Hash of the request body the response was produced for (custom stores must round-trip this field). */
  bodyHash?: string;
  /** @internal In-memory store only: the request ran, but its response is not in memory. */
  notKept?: boolean;
}

/** Configuration and type contract for `IdempotencyStore`. */
export interface IdempotencyStore {
  get(key: string): Promise<CachedIdempotentEntry | undefined> | CachedIdempotentEntry | undefined;
  set(key: string, entry: CachedIdempotentEntry, ttlMs: number): Promise<void> | void;
  acquire(key: string, ttlMs?: number): Promise<boolean> | boolean;
  acquireToken?(key: string, ttlMs?: number): Promise<string | null> | string | null;
  release(key: string, tokenOverride?: string): Promise<void> | void;
}

/** Configuration and type contract for `RevocationStore`. */
export interface RevocationStore {
  revoke(tokenOrJti: string, ttlMs: number): Promise<void> | void;
  isRevoked(tokenOrJti: string): Promise<boolean> | boolean;
}

/** Type definition for `SecurityStore`. */
export type SecurityStore = RateLimitStore & IdempotencyStore & RevocationStore;

/** @deprecated Use `SecurityStore` from `'barejs'` (or `BareStore` from `'barejs/store'` for the generic KV store interface). */
export type BareStore = SecurityStore;

/** Configuration and type contract for `RedisStoreOptions`. */
export interface RedisStoreOptions {
  /** Key prefix for all entries (default: 'barejs:') */
  prefix?: string;
}

/**
 * Lightweight Redis adapter compatible with both Bun.redis and ioredis.
 * Implements RateLimitStore, IdempotencyStore, and RevocationStore.
 */
export const redisStore = (client: any, options: RedisStoreOptions = {}): BareStore => {
  const prefix = options.prefix ?? 'barejs:';

  const useSend = typeof client.send === 'function';

  const cmdGet = (key: string) =>
    useSend ? client.send('GET', [key]) : client.get(key);

  const cmdDel = (key: string) =>
    useSend ? client.send('DEL', [key]) : client.del(key);

  const cmdIncr = (key: string) =>
    useSend ? client.send('INCR', [key]) : client.incr(key);

  const setWithTtl = async (key: string, value: string, ttlMs: number): Promise<void> => {
    if (useSend) {
      await client.send('SET', [key, value, 'PX', String(ttlMs)]);
      return;
    }
    try {
      await client.set(key, value, 'PX', ttlMs);
    } catch {
      await client.set(key, value);
      if (typeof client.pexpire === 'function') {
        await client.pexpire(key, ttlMs);
      } else if (typeof client.expire === 'function') {
        await client.expire(key, Math.max(1, Math.ceil(ttlMs / 1000)));
      }
    }
  };

  const setExpiry = async (fullKey: string, windowMs: number): Promise<void> => {
    if (useSend) {
      await client.send('PEXPIRE', [fullKey, String(windowMs)]);
    } else if (typeof client.pexpire === 'function') {
      await client.pexpire(fullKey, windowMs);
    } else if (typeof client.expire === 'function') {
      await client.expire(fullKey, Math.max(1, Math.ceil(windowMs / 1000)));
    }
  };

  const MAX_LOCK_TOKEN_KEYS = 10_000;
  const MAX_TOKENS_PER_KEY = 64;
  const LOCK_PRUNE_INTERVAL_MS = 10_000;
  let lastLockPruneAt = 0;
  const lockTokens = new Map<string, Array<{ token: string; expiresAt: number }>>();
  const RELEASE_LUA = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

  return {
    async increment(key: string, windowMs: number): Promise<{ count: number; resetAt: number }> {
      const fullKey = `${prefix}rl:${key}`;
      const count = Number(await cmdIncr(fullKey));
      if (count === 1) {
        await setExpiry(fullKey, windowMs);
      }
      let pttl = windowMs;
      let rawPttl: number | null = null;
      if (useSend) {
        rawPttl = Number(await client.send('PTTL', [fullKey]));
      } else if (typeof client.pttl === 'function') {
        rawPttl = Number(await client.pttl(fullKey));
      } else if (typeof client.ttl === 'function') {
        const t = Number(await client.ttl(fullKey));
        rawPttl = t < 0 ? t : t * 1000;
      }
      if (rawPttl === -1) {
        await setExpiry(fullKey, windowMs);
      } else if (rawPttl !== null && Number.isFinite(rawPttl) && rawPttl > 0) {
        pttl = rawPttl;
      }
      return { count, resetAt: Date.now() + pttl };
    },

    async get(key: string): Promise<CachedIdempotentEntry | undefined> {
      const raw = await cmdGet(`${prefix}idem:${key}`);
      if (!raw) return undefined;
      try {
        const parsed = JSON.parse(typeof raw === 'string' ? raw : String(raw));
        if (typeof parsed.rawBodyBase64 === 'string') {
          const bin = atob(parsed.rawBodyBase64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          return {
            status: parsed.status,
            rawBody: bytes.buffer,
            contentType: parsed.contentType,
            headers: parsed.headers,
            cookieTag: parsed.cookieTag,
            bodyHash: parsed.bodyHash,
            expiresAt: parsed.expiresAt
          };
        }
        return parsed;
      } catch {
        return undefined;
      }
    },

    async set(key: string, entry: CachedIdempotentEntry, ttlMs: number): Promise<void> {
      const serializable: any = {
        status: entry.status,
        expiresAt: entry.expiresAt
      };
      if (entry.cookieTag) serializable.cookieTag = entry.cookieTag;
      if (entry.bodyHash) serializable.bodyHash = entry.bodyHash;
      if (entry.rawBody !== undefined) {
        const bytes = new Uint8Array(entry.rawBody);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
          bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }
        serializable.rawBodyBase64 = btoa(bin);
        serializable.contentType = entry.contentType;
        if (entry.headers) serializable.headers = entry.headers;
      } else {
        serializable.body = entry.body;
        if (entry.headers) serializable.headers = entry.headers;
      }
      await setWithTtl(`${prefix}idem:${key}`, JSON.stringify(serializable), ttlMs);
    },

    async acquireToken(key: string, ttlMs: number = 30_000): Promise<string | null> {
      const lockKey = `${prefix}idem:lock:${key}`;
      const token = crypto.randomUUID();
      if (useSend) {
        const res = await client.send('SET', [lockKey, token, 'PX', String(ttlMs), 'NX']);
        return (res === 'OK' || res === true) ? token : null;
      }
      const res = await client.set(lockKey, token, 'PX', ttlMs, 'NX');
      return (res === 'OK' || res === true || res === 1) ? token : null;
    },

    async acquire(key: string, ttlMs: number = 30_000): Promise<boolean> {
      const token = await this.acquireToken!(key, ttlMs);
      if (!token) return false;
      const now = Date.now();
      if (lockTokens.size >= MAX_LOCK_TOKEN_KEYS && !lockTokens.has(key)) {
        if (now - lastLockPruneAt >= LOCK_PRUNE_INTERVAL_MS) {
          lastLockPruneAt = now;
          for (const [k, entries] of lockTokens) {
            if (entries.length === 0 || entries[entries.length - 1]!.expiresAt <= now) {
              lockTokens.delete(k);
            }
          }
        }
        while (lockTokens.size >= MAX_LOCK_TOKEN_KEYS) {
          const oldest = lockTokens.keys().next().value;
          if (oldest === undefined) break;
          lockTokens.delete(oldest);
        }
      }
      let q = lockTokens.get(key);
      if (!q) {
        q = [];
        lockTokens.set(key, q);
      }
      while (q.length >= MAX_TOKENS_PER_KEY) {
        q.shift();
      }
      q.push({ token, expiresAt: now + ttlMs });
      return true;
    },

    async release(key: string, tokenOverride?: string): Promise<void> {
      const lockKey = `${prefix}idem:lock:${key}`;
      let token = tokenOverride;
      if (token === undefined) {
        const q = lockTokens.get(key);
        const entry = q?.shift();
        token = entry?.token;
        if (q && q.length === 0) lockTokens.delete(key);
      }
      if (!token) return;
      if (useSend) {
        try {
          await client.send('EVAL', [RELEASE_LUA, '1', lockKey, token]);
          return;
        } catch {
          // Fallback if mock/client does not support EVAL
        }
      } else if (typeof client.eval === 'function') {
        try {
          await client.eval(RELEASE_LUA, 1, lockKey, token);
          return;
        } catch {
          // Fallback if mock/client does not support eval
        }
      }
      const current = await cmdGet(lockKey);
      if (current === token) {
        await cmdDel(lockKey);
      }
    },

    async revoke(tokenOrJti: string, ttlMs: number): Promise<void> {
      await setWithTtl(`${prefix}rev:${tokenOrJti}`, '1', ttlMs);
    },

    async isRevoked(tokenOrJti: string): Promise<boolean> {
      const val = await cmdGet(`${prefix}rev:${tokenOrJti}`);
      return val !== null && val !== undefined;
    }
  };
};
