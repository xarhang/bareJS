/**
 * Typed background job queue with concurrency control, exponential backoff, Dead-Letter Queue, and `BareStore` persistence.
 *
 * @module
 */

import { requireAtomicStore } from './store-lock';

/** Configuration and type contract for `QueuePersistStore`. */
export interface QueuePersistStore {
  get<T = any>(key: string): Promise<T | undefined>;
  set<T = any>(key: string, value: T, ttlMs?: number): Promise<void>;
  del(key: string): Promise<void>;
  /** Optional atomic increment (present on all `BareStore` implementations) used to guard `restore()` against duplicate claims across rolling-restart instances. */
  incr?(key: string, ttlMs: number): Promise<{ count: number; resetAt: number }>;
  /** `false` when `incr` is not atomic; `restore()` then needs `claimLockMs: 0`. */
  readonly atomic?: boolean;
}

/** Configuration and type contract for `QueueOptions`. */
export interface QueueOptions {
  /** Max concurrent jobs processed simultaneously (default: `4`). */
  concurrency?: number;
  /** Default retry attempts on failure (default: `3`). */
  retries?: number;
  /** Initial exponential backoff delay in ms (default: `100`). */
  backoffMs?: number;
  /** Maximum backoff delay cap in ms (default: `30_000`). */
  maxBackoffMs?: number;
  /** Maximum pending + delayed jobs allowed before rejecting (default: `10_000`). */
  maxQueueSize?: number;
  /** Optional hook called when a job exhausts all retries and moves to the dead-letter queue. */
  onDeadLetter?: (job: DeadLetterJob) => void;
  /**
   * Optional persistent `BareStore` (e.g. `sqliteStore()` or `upstashStore()`) so pending & DLQ jobs survive restarts.
   * Note: `barejs/queue` is an **in-process** queue (not a multi-pod distributed broker). When running multiple pods/workers,
   * scope `storeKey` per instance (e.g. `app:queue:${workerId}`) or use a dedicated distributed broker (BullMQ / QStash / SQS).
   */
  store?: QueuePersistStore;
  /** Storage key prefix when `store` is configured (default: `'bare:queue'`). */
  storeKey?: string;
}

/** Configuration and type contract for `EnqueueOptions`. */
export interface EnqueueOptions {
  /** Delay execution by `delayMs` milliseconds. */
  delayMs?: number;
  /** Override max retries for this job. */
  retries?: number;
  /** Custom job ID (defaults to auto-generated ID). */
  id?: string;
}

/** Configuration and type contract for `QueueJob`. */
export interface QueueJob<T = any> {
  id: string;
  name: string;
  payload: T;
  attempts: number;
  maxRetries: number;
  createdAt: number;
}

/** Configuration and type contract for `DeadLetterJob`. */
export interface DeadLetterJob<T = any> extends QueueJob<T> {
  error: string;
  failedAt: number;
}

/** Configuration and type contract for `QueueStats`. */
export interface QueueStats {
  pending: number;
  delayed: number;
  active: number;
  completed: number;
  failed: number;
  deadLetter: number;
}

/** Configuration and type contract for `BareQueue`. */
export interface BareQueue<Jobs extends Record<string, any> = {}> {
  /**
   * Register a job handler. Chaining `.process(name, handler)` automatically narrows
   * `enqueue()` to autocomplete registered job names and enforce payload types at compile time.
   */
  process<N extends string, T = N extends keyof Jobs ? Jobs[N] : any>(
    name: N,
    handler: (payload: T, job: QueueJob<T>) => Promise<void> | void
  ): BareQueue<Omit<Jobs, N> & Record<N, T>>;
  process<T>(
    name: string,
    handler: (payload: T, job: QueueJob<T>) => Promise<void> | void
  ): BareQueue<Jobs>;
  /**
   * Enqueue a job. When jobs are registered via chained `.process()` or `createQueue<JobMap>()`,
   * `name` and `payload` are strictly validated at compile time.
   */
  enqueue<K extends keyof Jobs extends never ? string : keyof Jobs & string>(
    name: K,
    payload: K extends keyof Jobs ? Jobs[K] : any,
    options?: EnqueueOptions
  ): string;
  /**
   * Restores persisted pending & dead-letter jobs from the configured `store` and resumes processing.
   * When `store.incr` is available, acquires a short claim lock (`claimLockMs`, default `15_000`; set `0` to disable)
   * so concurrent booting instances sharing a `storeKey` do not double-claim the same snapshot.
   */
  restore(options?: { claimLockMs?: number }): Promise<number>;
  stats(): QueueStats;
  deadLetter(): DeadLetterJob[];
  retryDeadLetter(id?: string): number;
  drain(timeoutMs?: number): Promise<boolean>;
  stop(): Promise<void>;
}

/**
 * Zero-dependency in-process background job queue with bounded concurrency,
 * delayed jobs, exponential backoff retries, dead-letter queue, optional `BareStore` persistence, and graceful drain.
 * Edge-safe & 0 bytes in core when not imported.
 */
export const createQueue = <Jobs extends Record<string, any> = {}>(
  options: QueueOptions = {}
): BareQueue<Jobs> => {
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const defaultRetries = Math.max(0, options.retries ?? 3);
  const backoffMs = Math.max(1, options.backoffMs ?? 100);
  const maxBackoffMs = Math.max(backoffMs, options.maxBackoffMs ?? 30_000);
  const maxQueueSize = Math.max(1, options.maxQueueSize ?? 10_000);
  const onDeadLetter = options.onDeadLetter;
  const persistStore = options.store;
  const storeKey = options.storeKey ?? 'bare:queue';

  const handlers = new Map<string, (payload: any, job: QueueJob<any>) => Promise<void> | void>();
  const pending: QueueJob[] = [];
  const deadLetters: DeadLetterJob[] = [];
  const delayedEntries = new Map<ReturnType<typeof setTimeout>, { job: QueueJob; runAt: number }>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const drainWaiters: Array<() => void> = [];

  const activeJobs = new Set<QueueJob>();
  let completed = 0;
  let failed = 0;
  let seq = 0;
  let stopped = false;

  let persistChain: Promise<void> = Promise.resolve();

  const persistSnapshot = (): Promise<void> => {
    if (!persistStore) return Promise.resolve();
    const snapshot = {
      pending: [...pending],
      // Jobs still running are kept so a crash re-runs them (at-least-once delivery).
      active: Array.from(activeJobs, (job) => ({ ...job })),
      delayed: Array.from(delayedEntries.values()),
      deadLetters: [...deadLetters]
    };
    persistChain = persistChain
      .catch(() => {})
      .then(() => persistStore.set(storeKey, snapshot))
      .catch(() => {});
    return persistChain;
  };

  const checkDrained = () => {
    if (stopped ? activeJobs.size === 0 : (activeJobs.size === 0 && pending.length === 0 && timers.size === 0)) {
      while (drainWaiters.length > 0) {
        drainWaiters.shift()!();
      }
    }
  };

  const schedule = (fn: () => void, ms: number, delayedJob?: QueueJob, skipPersist = false) => {
    const t = setTimeout(() => {
      timers.delete(t);
      delayedEntries.delete(t);
      if (!stopped) fn();
      checkDrained();
    }, ms);
    if (typeof (t as any).unref === 'function') (t as any).unref();
    timers.add(t);
    if (delayedJob) {
      delayedEntries.set(t, { job: delayedJob, runAt: Date.now() + ms });
      if (!skipPersist) persistSnapshot();
    }
  };

  const pump = () => {
    if (stopped) return;
    while (activeJobs.size < concurrency && pending.length > 0) {
      const job = pending.shift()!;
      const handler = handlers.get(job.name);
      if (!handler) {
        failed++;
        const dl: DeadLetterJob = {
          ...job,
          error: `No handler registered for job "${job.name}"`,
          failedAt: Date.now()
        };
        deadLetters.push(dl);
        if (deadLetters.length > maxQueueSize) deadLetters.shift();
        persistSnapshot();
        try { onDeadLetter?.(dl); } catch {}
        continue;
      }

      activeJobs.add(job);
      job.attempts++;
      Promise.resolve()
        .then(() => handler(job.payload, job))
        .then(() => {
          completed++;
        })
        .catch((err: any) => {
          failed++;
          if (job.attempts <= job.maxRetries && !stopped) {
            const delay = Math.min(maxBackoffMs, backoffMs * Math.pow(2, job.attempts - 1));
            schedule(() => {
              pending.push(job);
              pump();
              persistSnapshot();
            }, delay, job);
          } else {
            const dl: DeadLetterJob = {
              ...job,
              error: err?.message ? String(err.message) : String(err),
              failedAt: Date.now()
            };
            deadLetters.push(dl);
            if (deadLetters.length > maxQueueSize) deadLetters.shift();
            try { onDeadLetter?.(dl); } catch {}
          }
        })
        .finally(() => {
          activeJobs.delete(job);
          pump();
          persistSnapshot();
          checkDrained();
        });
    }
    checkDrained();
  };

  const api: BareQueue<Jobs> = {
    process(name: string, handler: (payload: any, job: QueueJob<any>) => Promise<void> | void) {
      handlers.set(name, handler);
      pump();
      return api as any;
    },

    enqueue(name, payload, opts = {}) {
      if (stopped) throw new Error('[BareJS Queue] Cannot enqueue on a stopped queue');
      if (pending.length + timers.size >= maxQueueSize) {
        throw new Error(`[BareJS Queue] Queue capacity exceeded (${maxQueueSize})`);
      }
      const id = opts.id ?? `job_${Date.now().toString(36)}_${++seq}`;
      const job: QueueJob = {
        id,
        name,
        payload,
        attempts: 0,
        maxRetries: Math.max(0, opts.retries ?? defaultRetries),
        createdAt: Date.now()
      };
      const delayMs = opts.delayMs ?? 0;
      if (delayMs > 0) {
        schedule(() => {
          pending.push(job);
          pump();
          persistSnapshot();
        }, delayMs, job);
      } else {
        pending.push(job);
        pump();
        persistSnapshot();
      }
      return id;
    },

    async restore(opts?: { claimLockMs?: number }) {
      if (!persistStore) return 0;
      const claimLockMs = opts?.claimLockMs === undefined ? 15_000 : Math.max(0, Math.floor(opts.claimLockMs));
      const lockKey = `${storeKey}:restore-lock`;
      if (claimLockMs > 0 && typeof persistStore.incr === 'function') {
        requireAtomicStore(persistStore, 'queue.restore()', 'set claimLockMs: 0');
        const { count } = await persistStore.incr(lockKey, claimLockMs);
        if (count > 1) return 0;
      }
      const snap = await persistStore.get<{
        pending?: QueueJob[];
        active?: QueueJob[];
        delayed?: Array<{ job: QueueJob; runAt: number }>;
        deadLetters?: DeadLetterJob[];
      }>(storeKey);
      if (!snap) return 0;
      let restored = 0;
      const known = new Set<string>([...pending, ...activeJobs].map((j) => j.id));
      if (Array.isArray(snap.active)) {
        for (const job of snap.active) {
          if (known.has(job.id)) continue;
          if (job.attempts > job.maxRetries) {
            // Out of attempts: do not let a job that crashes the process run forever.
            deadLetters.push({ ...job, error: 'Process stopped while the job was running', failedAt: Date.now() });
            if (deadLetters.length > maxQueueSize) deadLetters.shift();
            restored++;
          } else if (pending.length < maxQueueSize) {
            pending.push(job);
            restored++;
          }
        }
      }
      if (Array.isArray(snap.pending)) {
        for (const job of snap.pending) {
          if (pending.length < maxQueueSize) {
            pending.push(job);
            restored++;
          }
        }
      }
      if (Array.isArray(snap.deadLetters)) {
        for (const dl of snap.deadLetters) {
          if (deadLetters.length < maxQueueSize) {
            deadLetters.push(dl);
            restored++;
          }
        }
      }
      if (Array.isArray(snap.delayed)) {
        const now = Date.now();
        for (const entry of snap.delayed) {
          if (!entry?.job || pending.length + timers.size >= maxQueueSize) continue;
          const remaining = Math.max(0, (entry.runAt ?? 0) - now);
          if (remaining === 0) {
            pending.push(entry.job);
          } else {
            const job = entry.job;
            schedule(() => {
              pending.push(job);
              pump();
              persistSnapshot();
            }, remaining, job, true);
          }
          restored++;
        }
      }
      if (pending.length > 0 && handlers.size > 0) pump();
      if (restored > 0) await persistSnapshot();
      return restored;
    },

    stats() {
      return {
        pending: pending.length,
        delayed: timers.size,
        active: activeJobs.size,
        completed,
        failed,
        deadLetter: deadLetters.length
      };
    },

    deadLetter() {
      return deadLetters.slice();
    },

    retryDeadLetter(id?: string) {
      if (stopped) return 0;
      let count = 0;
      for (let i = deadLetters.length - 1; i >= 0; i--) {
        if (pending.length + timers.size >= maxQueueSize) break;
        const dl = deadLetters[i]!;
        if (id !== undefined && dl.id !== id) continue;
        deadLetters.splice(i, 1);
        pending.push({
          id: dl.id,
          name: dl.name,
          payload: dl.payload,
          attempts: 0,
          maxRetries: dl.maxRetries,
          createdAt: Date.now()
        });
        count++;
      }
      if (count > 0) {
        pump();
        persistSnapshot();
      }
      return count;
    },

    drain(timeoutMs = 10_000) {
      if (stopped ? activeJobs.size === 0 : (activeJobs.size === 0 && pending.length === 0 && timers.size === 0)) {
        return persistChain.then(() => true);
      }
      return new Promise<boolean>((resolve) => {
        let done = false;
        const finish = (ok: boolean) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (ok) {
            persistChain.then(() => resolve(true));
          } else {
            resolve(false);
          }
        };
        const waiter = () => finish(true);
        drainWaiters.push(waiter);
        const timer = setTimeout(() => {
          const idx = drainWaiters.indexOf(waiter);
          if (idx !== -1) drainWaiters.splice(idx, 1);
          finish(false);
        }, timeoutMs);
      });
    },

    async stop() {
      stopped = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      if (!persistStore) {
        pending.length = 0;
      } else {
        persistSnapshot();
      }
      await api.drain(5000);
      if (persistStore) {
        await persistSnapshot();
        await persistStore.del(`${storeKey}:restore-lock`).catch(() => {});
      }
    }
  };

  return api;
};
