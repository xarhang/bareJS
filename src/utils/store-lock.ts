/**
 * Mutual exclusion on top of `BareStore.incr()`, shared by `barejs/workflow` and `barejs/memory`.
 */
import type { BareStore } from './store';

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
    if (ttlMs <= 0 || typeof store.incr !== 'function') return fn();
    const deadline = Date.now() + timeoutMs;
    while ((await store.incr(countKey, ttlMs)).count !== 1) {
      if (Date.now() >= deadline) throw new Error(onTimeout(name));
      await new Promise<void>((r) => setTimeout(r, retryMs));
    }
    const token = crypto.randomUUID();
    await store.set(ownerKey, token, ttlMs);
    const isOwner = async () => (await store.get<string>(ownerKey)) === token;

    // Without renewal, work that outlives ttlMs would let a second process in
    let renewing: Promise<void> = Promise.resolve();
    const timer = setInterval(() => {
      renewing = renewing
        .then(async () => {
          if (await isOwner()) await Promise.all([store.set(countKey, 1, ttlMs), store.set(ownerKey, token, ttlMs)]);
        })
        .catch(() => {});
    }, Math.max(1, Math.floor(ttlMs / 3)));
    (timer as any).unref?.();

    try {
      return await fn();
    } finally {
      clearInterval(timer);
      await renewing;
      try {
        if (await isOwner()) await Promise.all([store.del(countKey), store.del(ownerKey)]);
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
