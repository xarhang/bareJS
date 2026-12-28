/**
 * Typed background job queue with concurrency control, exponential backoff, Dead-Letter Queue, and `BareStore` persistence.
 *
 * @module
 */

import { checkLimits } from '../core/check-limit';
import { requireAtomicStore } from './store-lock';
import { clusterLink, mainQueues } from '../core/cluster-link';
import { timerMs } from '../core/clock';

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
  onDeadLetter?: (job: DeadLetterJob) => void | Promise<void>;
  /**
   * Optional persistent `BareStore` (e.g. `sqliteStore()` or `upstashStore()`) so pending & DLQ jobs survive restarts.
   * Note: `barejs/queue` is an **in-process** queue (not a multi-pod distributed broker). The workers of `listenCluster()`
   * keep their jobs apart by themselves. When running multiple pods, scope `storeKey` per pod (e.g. `app:queue:${podName}`)
   * or use a dedicated distributed broker (BullMQ / QStash / SQS).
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

/** What a queue keeps in its store. */
interface StoredJobs {
  pending?: QueueJob[];
  active?: QueueJob[];
  delayed?: Array<{ job: QueueJob; runAt: number }>;
  deadLetters?: DeadLetterJob[];
}

interface Snapshot extends StoredJobs {
  /** Id of the queue that saved it. */
  writer?: string;
  savedAt?: number;
  /** Jobs of an earlier process that `restore()` has not taken over yet. */
  kept?: StoredJobs;
}

const mergeStored = (a: StoredJobs, b: StoredJobs): StoredJobs => {
  const join = <T>(x: T[] | undefined, y: T[] | undefined): T[] => [...(Array.isArray(x) ? x : []), ...(Array.isArray(y) ? y : [])];
  return {
    pending: join(a.pending, b.pending),
    active: join(a.active, b.active),
    delayed: join(a.delayed, b.delayed),
    deadLetters: join(a.deadLetters, b.deadLetters)
  };
};

/** A job can throw anything, also a value that cannot become a string. */
const errorText = (err: any): string => {
  try {
    return err?.message ? String(err.message) : String(err);
  } catch {
    return 'Unknown error';
  }
};

const canStore = (payload: unknown): boolean => {
  try {
    JSON.stringify(payload);
    return true;
  } catch {
    return false;
  }
};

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
   * When another instance holds the lock, it returns `0` and keeps the stored jobs. It takes them over once the lock has
   * expired, unless the other instance has saved in the meantime, so jobs of a process that crashed right after its start still run.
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
  const { concurrency: maxActive, retries, backoffMs: firstDelay, maxBackoffMs: maxDelay, maxQueueSize: maxJobs } = options;
  checkLimits('createQueue()', { concurrency: maxActive, retries, backoffMs: firstDelay, maxBackoffMs: maxDelay, maxQueueSize: maxJobs });
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const defaultRetries = Math.max(0, options.retries ?? 3);
  const backoffMs = Math.max(1, options.backoffMs ?? 100);
  const maxBackoffMs = Math.max(backoffMs, options.maxBackoffMs ?? 30_000);
  const maxQueueSize = Math.max(1, options.maxQueueSize ?? 10_000);
  const onDeadLetter = options.onDeadLetter;
  const persistStore = options.store;
  const baseKey = options.storeKey ?? 'bare:queue';
  const link = clusterLink();
  // Each save replaces the whole queue, so the workers of a cluster cannot use one key. A worker that replaces another
  // one has the same number, and so finds its jobs.
  const workerKey = (n: number) => `${baseKey}:w${n}`;
  const storeKey = link && !link.main ? workerKey(link.slot) : baseKey;
  /** How many workers have saved jobs with this `storeKey`. */
  const workersKey = `${baseKey}:workers`;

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
  let persistQueued = false;
  /** Whether the last save worked. */
  let saved = false;
  /** When a failed save was reported. */
  let reportedAt = 0;
  let writing: Promise<void> = Promise.resolve();
  let reading: Promise<unknown> | undefined;

  const me = crypto.randomUUID();
  /** Whether the jobs in the store are all ours. Until then a save must keep those of the process before. */
  let owned = false;
  let holdsLock = false;
  let lostClaim = false;
  /** What was stored when the claim was lost. If someone else saves after that, the other instance is alive. */
  let atLoss: Snapshot | undefined;
  let otherAlive = false;
  let kept: StoredJobs | undefined;
  let restoreTimer: ReturnType<typeof setTimeout> | undefined;
  let lookedForOthers = false;
  let adoptTimer: ReturnType<typeof setTimeout> | undefined;
  /** Payloads as they were before their handler got them, because it can make them impossible to store. */
  const payloadTexts = new Map<QueueJob, string>();

  const later = (fn: () => void, ms: number) => {
    clearTimeout(restoreTimer);
    restoreTimer = setTimeout(fn, ms);
    if (typeof (restoreTimer as any).unref === 'function') (restoreTimer as any).unref();
  };

  /** Jobs in the store that this queue did not put there. */
  const readForeign = async (store: QueuePersistStore): Promise<{ jobs: StoredJobs; snap: Snapshot | undefined }> => {
    const snap = (await store.get<Snapshot>(storeKey)) ?? undefined;
    if (lostClaim && snap && snap.writer !== me && (snap.writer !== atLoss?.writer || snap.savedAt !== atLoss?.savedAt)) otherAlive = true;
    return { snap, jobs: mergeStored(snap?.kept ?? {}, !snap || snap.writer === me ? {} : snap) };
  };

  const saveAll = async (store: QueuePersistStore) => {
    if (storeKey === baseKey) mainQueues.add(baseKey);
    if (!owned && (lostClaim || !kept)) {
      kept = (await readForeign(store)).jobs;
      kept.deadLetters = kept.deadLetters!.slice(-maxQueueSize);
    }
    const snapshot = (fix: <T extends QueueJob>(job: T) => T): Snapshot => ({
      writer: me,
      savedAt: Date.now(),
      pending: pending.map(fix),
      // Jobs still running are kept so a crash re-runs them (at-least-once delivery).
      active: Array.from(activeJobs, (job) => ({ ...fix(job) })),
      delayed: Array.from(delayedEntries.values(), (d) => ({ job: fix(d.job), runAt: d.runAt })),
      deadLetters: deadLetters.map(fix),
      ...(owned ? {} : { kept })
    });
    try {
      await store.set(storeKey, snapshot((job) => job));
    } catch (err) {
      const all = [...pending, ...activeJobs, ...deadLetters, ...Array.from(delayedEntries.values(), (d) => d.job)];
      if (all.every((job) => canStore(job.payload))) throw err;
      // One payload that became impossible to store must not cost the other jobs
      await store.set(storeKey, snapshot((job) => {
        if (canStore(job.payload)) return job;
        const text = payloadTexts.get(job);
        return { ...job, payload: text === undefined ? undefined : JSON.parse(text) };
      }));
    }
  };

  /** Saves the whole queue. Calls made while a save is waiting share it, because it stores the state of when it starts. */
  const persistSnapshot = (): Promise<void> => {
    if (!persistStore) return Promise.resolve();
    if (persistQueued) return persistChain;
    persistQueued = true;
    persistChain = persistChain
      .then(async () => {
        // A save before restore() has read the stored jobs would overwrite them
        while (reading) await reading.catch(() => {});
        persistQueued = false;
        saved = false;
        writing = saveAll(persistStore);
        await writing;
        saved = true;
      })
      .catch((err) => {
        if (Date.now() - reportedAt < 60_000) return;
        reportedAt = Date.now();
        console.error(`[BareJS Queue] The jobs of "${storeKey}" could not be saved, so they are lost if the process stops now. The next change tries again:`, err);
      });
    return persistChain;
  };

  const notifyDeadLetter = async (dl: DeadLetterJob) => {
    try {
      await onDeadLetter?.(dl);
    } catch {
      // An error in the hook, thrown or rejected, must not stop the queue or the process
    }
  };

  const checkDrained = () => {
    if (stopped ? activeJobs.size === 0 : (activeJobs.size === 0 && pending.length === 0 && timers.size === 0)) {
      while (drainWaiters.length > 0) {
        drainWaiters.shift()!();
      }
    }
  };

  const scheduleAt = (fn: () => void, runAt: number, job: QueueJob) => {
    // Timers overflow past 2^31-1 ms (about 24.8 days) and would fire at once
    const ms = runAt - Date.now();
    const t = setTimeout(() => {
      timers.delete(t);
      delayedEntries.delete(t);
      if (!stopped) {
        if (ms > 0x7fffffff) scheduleAt(fn, runAt, job);
        else fn();
      }
      checkDrained();
    }, Math.min(ms, 0x7fffffff));
    if (typeof (t as any).unref === 'function') (t as any).unref();
    timers.add(t);
    delayedEntries.set(t, { job, runAt });
  };

  const schedule = (fn: () => void, ms: number, job: QueueJob, skipPersist = false) => {
    scheduleAt(fn, Date.now() + ms, job);
    if (!skipPersist) persistSnapshot();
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
        void notifyDeadLetter(dl);
        continue;
      }

      activeJobs.add(job);
      job.attempts++;
      if (persistStore && canStore(job.payload)) {
        const text = JSON.stringify(job.payload);
        if (text !== undefined) payloadTexts.set(job, text);
      }
      Promise.resolve()
        .then(() => handler(job.payload, job))
        .then(() => {
          completed++;
        })
        .catch((err: any) => {
          failed++;
          // Off the list first: a save in between would hold the job twice, and a restart would run it twice
          activeJobs.delete(job);
          const text = payloadTexts.get(job);
          if (text !== undefined && !canStore(job.payload)) job.payload = JSON.parse(text);
          if (job.attempts <= job.maxRetries && stopped && persistStore) {
            pending.push(job); // restore() retries it
          } else if (job.attempts <= job.maxRetries && !stopped) {
            const delay = Math.min(maxBackoffMs, backoffMs * Math.pow(2, job.attempts - 1));
            schedule(() => {
              pending.push(job);
              pump();
              persistSnapshot();
            }, delay, job);
          } else {
            const dl: DeadLetterJob = {
              ...job,
              error: errorText(err),
              failedAt: Date.now()
            };
            deadLetters.push(dl);
            if (deadLetters.length > maxQueueSize) deadLetters.shift();
            void notifyDeadLetter(dl);
          }
        })
        .finally(() => {
          activeJobs.delete(job);
          payloadTexts.delete(job);
          pump();
          persistSnapshot();
          checkDrained();
        });
    }
    checkDrained();
  };

  const readSnapshot = async (store: QueuePersistStore, opts?: { claimLockMs?: number }): Promise<number> => {
    if (owned) return 0;
    const claimLockMs = opts?.claimLockMs === undefined ? 15_000 : Math.max(0, Math.floor(opts.claimLockMs));
    const lockKey = `${storeKey}:restore-lock`;
    let locked = false;
    if (claimLockMs > 0 && typeof store.incr === 'function') {
      requireAtomicStore(store, 'queue.restore()', 'set claimLockMs: 0');
      const { count, resetAt } = await store.incr(lockKey, claimLockMs);
      if (count > 1) {
        if (!lostClaim) {
          atLoss = (await readForeign(store)).snap;
          lostClaim = true;
        }
        const wait = Math.min(claimLockMs, Math.max(0, (resetAt || 0) - Date.now()));
        if (!stopped) later(() => { void takeOver(claimLockMs); }, wait + 50);
        return 0;
      }
      locked = true;
    }
    let stored: StoredJobs;
    try {
      stored = (await readForeign(store)).jobs;
    } catch (err) {
      // The next try must not find our own lock
      try { if (locked) await store.del(lockKey); } catch { /* It ends on its own */ }
      throw err;
    }
    owned = true;
    holdsLock = locked;
    lostClaim = false;
    kept = undefined;
    // Shows a queue that lost the claim that this one is alive
    if (locked && !stopped) later(() => { void persistSnapshot(); }, claimLockMs / 2);

    return take(stored);
  };

  /** Adds stored jobs to this queue. */
  const take = (stored: StoredJobs): number => {
    // `maxQueueSize` limits new jobs. These were accepted before.
    const now = Date.now();
    let restored = 0;
    for (const job of stored.active!) {
      if (job.attempts > job.maxRetries) {
        // Out of attempts: do not let a job that crashes the process run forever.
        deadLetters.push({ ...job, error: 'Process stopped while the job was running', failedAt: now });
      } else {
        pending.push(job);
      }
      restored++;
    }
    for (const job of stored.pending!) {
      pending.push(job);
      restored++;
    }
    for (const dl of stored.deadLetters!) {
      deadLetters.push(dl);
      restored++;
    }
    if (deadLetters.length > maxQueueSize) deadLetters.splice(0, deadLetters.length - maxQueueSize);
    for (const entry of stored.delayed!) {
      const job = entry?.job;
      if (!job) continue;
      const remaining = Math.max(0, (entry.runAt ?? 0) - now);
      if (remaining === 0) {
        pending.push(job);
      } else {
        schedule(() => {
          pending.push(job);
          pump();
          persistSnapshot();
        }, remaining, job, true);
      }
      restored++;
    }
    if (pending.length > 0 && handlers.size > 0) pump();
    return restored;
  };

  /** Keys with jobs that no process will restore, because the app ran with more workers, or without a cluster, before. */
  const ownerlessKeys = async (store: QueuePersistStore): Promise<string[]> => {
    const before = Number(await store.get<number>(workersKey)) || 0;
    const at = clusterLink();
    if (at?.main) return [];
    if (!at) return Array.from({ length: before }, (_, n) => workerKey(n));
    const { slots, main } = await at.call<{ slots: number; main: boolean }>('queueOwners', [baseKey]);
    if (before < slots) await store.set(workersKey, slots);
    if (at.slot !== 0) return [];
    return [...(main ? [] : [baseKey]), ...Array.from({ length: Math.max(0, before - slots) }, (_, n) => workerKey(slots + n))];
  };

  /**
   * Takes over jobs that have no owner any more. A key that is saved to within `waitMs` still has one. It is looked at
   * again a few times, because during an update the old processes may still be ending.
   */
  const adoptOthers = async (store: QueuePersistStore, waitMs: number, tries = 4): Promise<void> => {
    const seen = new Map<string, Snapshot>();
    for (const key of await ownerlessKeys(store)) {
      const snap = await store.get<Snapshot>(key);
      if (snap) seen.set(key, snap);
    }
    if (seen.size === 0) return;
    const adopt = async () => {
      const free = new Set(await ownerlessKeys(store));
      let isBusy = false;
      for (const [key, before] of seen) {
        if (stopped) return;
        const lockKey = `${key}:restore-lock`;
        if (!free.has(key)) continue;
        if (waitMs > 0 && store.incr && (await store.incr(lockKey, waitMs)).count > 1) {
          isBusy = true;
          continue;
        }
        const snap = await store.get<Snapshot>(key);
        if (!snap) continue;
        if (snap.writer !== before.writer || snap.savedAt !== before.savedAt) {
          isBusy = true;
          await store.del(lockKey);
          continue;
        }
        if (take(mergeStored(snap.kept ?? {}, snap)) > 0) {
          await persistSnapshot();
          if (!saved) continue;
        }
        await store.del(key);
        await store.del(lockKey);
      }
      if (isBusy && tries > 1) await adoptOthers(store, waitMs, tries - 1);
    };
    if (waitMs === 0) return adopt();
    clearTimeout(adoptTimer);
    adoptTimer = setTimeout(() => { adopt().catch(() => {}); }, waitMs + 50);
    (adoptTimer as any).unref?.();
  };

  /** After a lost claim: the other instance may have crashed. It is alive if it has saved since. */
  const takeOver = async (claimLockMs: number): Promise<void> => {
    try {
      await readForeign(persistStore!);
      if (!stopped && !owned && !otherAlive) await api.restore({ claimLockMs });
    } catch {
      if (!stopped && !owned) later(() => { void takeOver(claimLockMs); }, claimLockMs);
    }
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
      // One payload that cannot be stored would make every later save of the whole queue fail
      if (persistStore) JSON.stringify(payload);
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
      while (reading) await reading.catch(() => {});
      const current = writing.catch(() => {}).then(() => readSnapshot(persistStore, opts));
      reading = current;
      let restored: number;
      try {
        restored = await current;
      } finally {
        reading = undefined;
      }
      if (restored > 0) await persistSnapshot();
      if (owned && !lookedForOthers && !stopped) {
        lookedForOthers = true;
        await adoptOthers(persistStore, opts?.claimLockMs === undefined ? 15_000 : Math.max(0, Math.floor(opts.claimLockMs))).catch(() => {});
      }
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
        }, timerMs(timeoutMs));
      });
    },

    async stop() {
      stopped = true;
      clearTimeout(restoreTimer);
      clearTimeout(adoptTimer);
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
        try {
          if (holdsLock) await persistStore.del(`${storeKey}:restore-lock`);
        } catch {
          // The lock expires on its own
        }
      }
    }
  };

  return api;
};
