/**
 * Stores for `idempotency()` that look a key up and lock it in one step. Zero `node:*` imports.
 */
import type { CachedIdempotentEntry, IdempotencyStore } from './store';
import type { ClusterLink } from '../core/cluster-link';
import { sha256Hex } from '../core/web-crypto';
import { type IdempotencyLimits, IdempotencyMemory, ownBuffer } from './idempotency-guard';

/** A store that does all it can in one step, because each step can take a message to the main process and back. */
export interface OneStepStore extends IdempotencyStore {
  /**
   * Returns the stored result, or a token when the key is locked for the caller now, or the seconds to wait when there is
   * no room for a new key, or nothing when it is in use. `callers` come from `callersOf()`.
   */
  begin(key: string, ttlMs: number, callers: string[]): Promise<{ entry?: CachedIdempotentEntry; token?: string; wait?: number }>;
  // `set()` also releases the lock
}

export const isOneStep = (store: IdempotencyStore): store is OneStepStore => 'begin' in store;

/** Sets a property that `{ ...object }` leaves out: a copy with other methods must use those, and not a shorter way around them. */
export const setHidden = <T extends object>(object: T, name: PropertyKey, value: unknown): T =>
  Object.defineProperty(object, name, { value });

const PRUNE_INTERVAL_MS = 60_000;

/** Results and locks. */
export class IdempotencyTable {
  private readonly results: IdempotencyMemory;
  private readonly locks = new Map<string, { token: string; expiresAt: number; callers: string[] }>();
  private prunedAt = Date.now();

  constructor(limits: IdempotencyLimits) {
    this.results = new IdempotencyMemory(limits);
  }

  get(key: string): CachedIdempotentEntry | undefined {
    return this.results.get(key);
  }

  begin(key: string, token: string, ttlMs: number, callers: string[]): { isLocked: boolean; entry?: CachedIdempotentEntry; wait?: number } {
    const now = Date.now();
    this.prune(now);
    const entry = this.results.get(key);
    if (entry) return { isLocked: false, entry };
    if (now < (this.locks.get(key)?.expiresAt ?? 0)) return { isLocked: false };
    const wait = this.results.waitFor(callers);
    if (wait) return { isLocked: false, wait };
    this.locks.set(key, { token, expiresAt: now + ttlMs, callers });
    return { isLocked: true };
  }

  set(key: string, entry: CachedIdempotentEntry): void {
    this.results.set(key, entry, this.locks.get(key)?.callers ?? []);
    this.locks.delete(key);
  }

  unlock(key: string, token: string): void {
    if (this.locks.get(key)?.token === token) this.locks.delete(key);
  }

  /** Forgets the locks of requests that never ended, or whose worker did. */
  private prune(now: number): void {
    if (now - this.prunedAt < PRUNE_INTERVAL_MS && now >= this.prunedAt) return;
    this.prunedAt = now;
    for (const [key, lock] of this.locks) if (now >= lock.expiresAt) this.locks.delete(key);
  }
}

/** Where the table is: in this process, or in the main process of `listenCluster()`. */
interface TableAccess {
  begin(key: string, token: string, ttlMs: number, callers: string[]): Promise<ReturnType<IdempotencyTable['begin']>>;
  get(key: string): Promise<CachedIdempotentEntry | undefined>;
  set(key: string, entry: CachedIdempotentEntry): Promise<void>;
  unlock(key: string, token: string): Promise<void>;
}

/** `acquire()` and `release()` without a token, for a store that needs one. */
export const withLocalTokens = (
  store: Required<Pick<IdempotencyStore, 'acquireToken'>>, unlock: (key: string, token: string) => Promise<void>
): Pick<IdempotencyStore, 'acquire' | 'release'> => {
  const tokens = new Map<string, string[]>();
  return {
    async acquire(key, ttlMs) {
      const token = await store.acquireToken(key, ttlMs);
      if (!token) return false;
      const own = tokens.get(key);
      if (own) own.push(token);
      else tokens.set(key, [token]);
      return true;
    },
    async release(key, token) {
      if (token === undefined) {
        const own = tokens.get(key);
        token = own?.pop();
        if (own?.length === 0) tokens.delete(key);
      }
      if (token) await unlock(key, token);
    }
  };
};

const isNullBodyStatus = (status: number) => status === 204 || status === 205 || status === 304;
const encoder = new TextEncoder();
const MAX_TEXT = 512;
/** Clients choose the length of the key, and it stays in memory. */
const short = async (text: string): Promise<string> => (text.length > MAX_TEXT ? sha256Hex(text) : text);

/** The result as bytes: an object would keep an unknown amount of memory, and the app could still change it. */
const asBytes = ({ body, ...entry }: CachedIdempotentEntry, maxSize: number): CachedIdempotentEntry => {
  if (isNullBodyStatus(entry.status) || entry.notKept) return entry;
  if (!entry.rawBody) {
    try {
      entry.rawBody = ownBuffer(encoder.encode(JSON.stringify(body ?? null) ?? 'null'));
      entry.contentType = 'application/json';
    } catch { /* not plain JSON */ }
  }
  if (entry.rawBody && entry.rawBody.byteLength <= maxSize) return entry;
  const { cookieTag, bodyHash, status, expiresAt } = entry;
  return { cookieTag, bodyHash, status, expiresAt, notKept: true };
};

const storeOver = (table: () => TableAccess, maxSize: number): OneStepStore => {
  const store = {
    async begin(key: string, ttlMs: number, callers: string[]) {
      const token = crypto.randomUUID();
      const { isLocked, entry, wait } = await table().begin(await short(key), token, ttlMs, await Promise.all(callers.map(short)));
      return isLocked ? { token } : { entry, wait };
    },
    async get(key: string) {
      return table().get(await short(key));
    },
    async set(key: string, entry: CachedIdempotentEntry) {
      await table().set(await short(key), asBytes(entry, maxSize));
    },
    async acquireToken(key: string, ttlMs = 30_000) {
      const { token, wait } = await store.begin(key, ttlMs, []);
      if (wait) throw Object.assign(new Error('[BareJS] Too many recent Idempotency-Keys. Raise maxKnownKeys, or use another store.'), { status: 503 });
      return token ?? null;
    }
  };
  const { begin, ...methods } = store;
  const all = { ...methods, ...withLocalTokens(store, async (key, token) => table().unlock(await short(key), token)) };
  return setHidden(all, 'begin', begin) as IdempotencyStore as OneStepStore;
};

const access = (table: IdempotencyTable): TableAccess => ({
  begin: async (...args) => table.begin(...args),
  get: async (key) => table.get(key),
  set: async (key, entry) => table.set(key, entry),
  unlock: async (key, token) => table.unlock(key, token)
});

const toWire = (entry: CachedIdempotentEntry | undefined): any =>
  entry && { ...entry, rawBody: entry.rawBody && Buffer.from(entry.rawBody).toString('base64') };
const fromWire = (entry: any): CachedIdempotentEntry | undefined =>
  // Copied, because a small Buffer is a part of a large one
  entry ? { ...entry, rawBody: typeof entry.rawBody === 'string' ? ownBuffer(Buffer.from(entry.rawBody, 'base64')) : undefined } : undefined;

/** What the main process does when a worker asks for `action`. */
export const runInTable = (table: IdempotencyTable, action: string, key: string, arg: any, ttlMs: number, callers: string[]): unknown => {
  switch (action) {
    case 'begin': {
      const { isLocked, entry, wait } = table.begin(key, arg, ttlMs, callers);
      return [isLocked, toWire(entry), wait];
    }
    case 'get':
      return toWire(table.get(key));
    case 'set':
      return table.set(key, fromWire(arg)!);
    case 'unlock':
      return table.unlock(key, arg);
  }
};

const accessOverLink = (link: ClusterLink, id: string, limits: IdempotencyLimits): TableAccess => {
  const argsOf = (action: string, key: string, ...args: unknown[]): unknown[] => [id, limits, action, key, ...args];
  /** The handler has run, so this must arrive, even when the main process is too busy to confirm it now. */
  const tell = async (action: string, key: string, arg: unknown): Promise<void> => {
    link.cast('idempotency', argsOf(action, key, arg));
    await link.call('confirm', []).catch(() => {});
  };
  return {
    async begin(key, token, ttlMs, callers) {
      const [isLocked, entry, wait] = await link.call<[boolean, any?, number?]>('idempotency', argsOf('begin', key, token, ttlMs, callers), ([isLockedNow]) => {
        // The request was answered with an error by then. Its lock must not stop the retry.
        if (isLockedNow) link.cast('idempotency', argsOf('unlock', key, token));
      });
      return { isLocked, entry: fromWire(entry), wait };
    },
    get: async (key) => fromWire(await link.call('idempotency', argsOf('get', key))),
    set: (key, entry) => tell('set', key, toWire(entry)),
    unlock: (key, token) => tell('unlock', key, token)
  };
};

/** Keeps results and locks in the main process of `listenCluster()`. */
export const clusterIdempotencyStore = (link: ClusterLink, id: string, limits: IdempotencyLimits, maxSize: number): OneStepStore => {
  const remote = accessOverLink(link, id, limits);
  return storeOver(() => remote, maxSize);
};

/** Keeps results and locks in this process, or in the main process while `findLink()` gives the way to it. */
export const memoryIdempotencyStore = (limits: IdempotencyLimits, findLink: () => { link: ClusterLink; id: string } | undefined): OneStepStore => {
  let local: TableAccess | undefined;
  let remote: TableAccess | undefined;
  return storeOver(() => {
    const at = findLink();
    if (at) return (remote ??= accessOverLink(at.link, at.id, limits));
    return (local ??= access(new IdempotencyTable(limits)));
  }, 10 * 1024 * 1024);
};
