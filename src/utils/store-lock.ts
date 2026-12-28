/**
 * Mutual exclusion on top of `BareStore`, shared by `barejs/workflow` and `barejs/memory`.
 */
import type { BareStore } from './store';
import { timerMs } from '../core/clock';

/** Throws when `store` cannot hold a lock. Failing here is better than a lock that lets two workers in. */
export const requireAtomicStore = (store: { readonly atomic?: boolean }, feature: string, optOut = ''): void => {
  if (store.atomic === false) {
    throw new Error(
      `[BareJS Store] ${feature} needs a store with atomic writes, and this one has none (Cloudflare KV is eventually consistent). ` +
        `Use d1Store(env.DB) or upstashStore() instead${optOut ? `, or ${optOut} if only one worker writes` : ''}.`
    );
  }
};

/** Options for `createStoreLock`. */
export interface StoreLockOptions {
  /** Lock lifetime in ms, renewed while the holder runs. `0` only locks inside this process. */
  ttlMs: number;
  /** Poll interval in ms while another process holds the lock. */
  retryMs: number;
  /** Maximum wait in ms before giving up. */
  timeoutMs: number;
  /** Error message when the wait times out. */
  onTimeout: (name: string) => string;
}

/** Runs functions one at a time per `name`, within this process and across processes sharing `store`. */
export const createStoreLock = (store: BareStore, options: StoreLockOptions) => {
  const { ttlMs, retryMs, timeoutMs, onTimeout } = options;
  const local = new Map<string, Promise<void>>();

  const acquireAndRun = async <T>(name: string, countKey: string, ownerKey: string, fn: () => Promise<T>): Promise<T> => {
    if (ttlMs <= 0 || (!store.lock && typeof store.incr !== 'function')) return fn();
    const token = crypto.randomUUID();
    const isOwner = async () => (await store.get<string>(ownerKey)) === token;
    const { acquire, renew, release } = store.lock && store.unlock
      ? {
          acquire: () => store.lock!(ownerKey, token, ttlMs),
          renew: () => store.lock!(ownerKey, token, ttlMs),
          release: () => store.unlock!(ownerKey, token)
        }
      : {
          acquire: async () => {
            if ((await store.incr(countKey, ttlMs)).count !== 1) return false;
            await store.set(ownerKey, token, ttlMs);
            return true;
          },
          renew: async () => {
            if (await isOwner()) await Promise.all([store.set(countKey, 1, ttlMs), store.set(ownerKey, token, ttlMs)]);
          },
          release: async () => {
            if (await isOwner()) await Promise.all([store.del(countKey), store.del(ownerKey)]);
          }
        };

    const deadline = performance.now() + timeoutMs;
    while (!(await acquire())) {
      if (performance.now() >= deadline) throw new Error(onTimeout(name));
      await new Promise<void>((r) => setTimeout(r, retryMs));
    }

    // Without renewal, work that outlives ttlMs would let a second process in
    let renewing: Promise<unknown> = Promise.resolve();
    const timer = setInterval(() => {
      renewing = renewing.then<unknown>(renew).catch(() => {});
    }, Math.max(1, timerMs(Math.floor(ttlMs / 3))));
    (timer as any).unref?.();

    try {
      return await fn();
    } finally {
      clearInterval(timer);
      await renewing;
      try {
        await release();
      } catch {
        // The lock expires on its own
      }
    }
  };

  return <T>(name: string, countKey: string, ownerKey: string, fn: () => Promise<T>): Promise<T> => {
    const next = (local.get(countKey) ?? Promise.resolve()).then(() => acquireAndRun(name, countKey, ownerKey, fn));
    const tracked: Promise<void> = next.then(() => {}, () => {}).finally(() => {
      if (local.get(countKey) === tracked) local.delete(countKey);
    });
    local.set(countKey, tracked);
    return next;
  };
};
