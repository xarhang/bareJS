/**
 * Crash-resumable durable multi-step workflows (`defineWorkflow`, `step.run`, `step.sleep`, `step.waitForEvent`).
 *
 * @module
 */

import { memoryStore, type BareStore } from './store';

/** Configuration and type contract for `WorkflowStepContext`. */
export interface WorkflowStepContext {
  /**
   * Executes `fn` once and persists its JSON-serializable result under `stepId`.
   * On crash/retry/resume, returns the persisted result immediately without re-executing `fn`.
   */
  run<T>(stepId: string, fn: () => Promise<T> | T): Promise<T>;
  /**
   * Durable sleep: persists the wake-up timestamp. If the process restarts after the wake-up time,
   * resumes immediately without sleeping again.
   */
  sleep(stepId: string, ms: number): Promise<void>;
  /**
   * Pauses the workflow until `workflow.sendEvent(runId, eventName, payload)` is delivered.
   * Persists wait state so the workflow can be resumed across restarts.
   */
  waitForEvent<T = any>(stepId: string, eventName: string): Promise<T>;
}

/** Type definition for `WorkflowStatus`. */
export type WorkflowStatus = 'running' | 'waiting' | 'completed' | 'failed';

/** Configuration and type contract for `WorkflowRunState`. */
export interface WorkflowRunState<Out = any> {
  runId: string;
  name: string;
  status: WorkflowStatus;
  input: any;
  output?: Out;
  error?: string;
  steps: Record<string, { status: 'completed'; value: any } | { status: 'sleeping'; wakeAt: number }>;
  events: Record<string, any>;
  waitingFor?: { stepId: string; eventName: string };
  /** Epoch ms when a `suspendOnSleep` run is eligible to be resumed by `resume(runId)` or `resumeDue()`. */
  wakeAt?: number;
  createdAt: number;
  updatedAt: number;
}

/** Configuration and type contract for `WorkflowOptions`. */
export interface WorkflowOptions {
  /** Durable backing store (defaults to in-memory `memoryStore()`; pass `upstashStore()` / `kvStore()` / SQLite for crash durability). */
  store?: BareStore;
  /** Optional key TTL in ms for persisted workflow state (default: 7 days). */
  ttlMs?: number;
  /** When `true`, `step.sleep()` suspends the run (`status: 'waiting'`) instead of holding an in-memory timer; call `resume(runId)` or `resumeDue()` after `wakeAt`. */
  suspendOnSleep?: boolean;
  /** Distributed per-run lock TTL in ms using `store.incr()` (default: `30_000`; set `0` to disable distributed lock). */
  lockTtlMs?: number;
  /** Poll interval in ms while waiting for another worker's distributed run lock (default: `25`). */
  lockRetryMs?: number;
  /** Maximum time in ms to wait for another worker's distributed run lock before throwing (default: `5_000`). */
  lockTimeoutMs?: number;
}

/** Configuration and type contract for `BareWorkflow`. */
export interface BareWorkflow<In = any, Out = any> {
  readonly name: string;
  /** Starts a new workflow run (or resumes if `runId` already exists). */
  start(input: In, options?: { runId?: string }): Promise<WorkflowRunState<Out>>;
  /** Resumes an existing workflow run from its last persisted step. */
  resume(runId: string): Promise<WorkflowRunState<Out>>;
  /**
   * Resumes all suspended `step.sleep()` runs whose `wakeAt <= now`.
   * Wire into `app.cron('wf-wake', 5000, () => wf.resumeDue(), { store })` or Cloudflare Cron Triggers.
   */
  resumeDue(options?: { now?: number; limit?: number }): Promise<WorkflowRunState<Out>[]>;
  /**
   * Delivers an external event to a workflow and resumes it.
   * Persists the event under a dedicated key so concurrent workers cannot clobber it.
   * Pass `{ bufferIfNotFound: true }` to buffer webhooks that arrive before `start()` creates the run.
   */
  sendEvent<T = any>(
    runId: string,
    eventName: string,
    payload: T,
    options?: { bufferIfNotFound?: boolean }
  ): Promise<WorkflowRunState<Out>>;
  /** Reads the current persisted state of a workflow run. */
  status(runId: string): Promise<WorkflowRunState<Out> | undefined>;
}

class WorkflowSuspendSignal extends Error {
  constructor(
    public readonly kind: 'event' | 'sleep',
    public readonly stepId: string,
    public readonly eventName?: string
  ) {
    super(`WORKFLOW_SUSPEND:${kind}:${stepId}`);
  }
}

/**
 * Zero-dependency durable, crash-resumable multi-step workflow engine backed by `BareStore`.
 * Completed steps are persisted and replayed idempotently on restart; supports `step.run()`,
 * `step.sleep()`, `step.waitForEvent()`, distributed per-run locking, dedicated event keys,
 * and `resumeDue()` for serverless/cron wake-ups. Edge-safe & 0 bytes in core when not imported.
 */
export const defineWorkflow = <In = any, Out = any>(
  name: string,
  handler: (input: In, step: WorkflowStepContext) => Promise<Out> | Out,
  options: WorkflowOptions = {}
): BareWorkflow<In, Out> => {
  const store = options.store ?? memoryStore();
  const ttlMs = options.ttlMs ?? 7 * 24 * 60 * 60 * 1000;
  const suspendOnSleep = options.suspendOnSleep === true;
  const lockTtlMs = options.lockTtlMs === undefined ? 30_000 : Math.max(0, Math.floor(options.lockTtlMs));
  const lockRetryMs = Math.max(5, Math.floor(options.lockRetryMs ?? 25));
  const lockTimeoutMs = Math.max(lockRetryMs, Math.floor(options.lockTimeoutMs ?? 5_000));
  const runLocks = new Map<string, Promise<any>>();

  const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  const assertSafeKey = (kind: string, key: string) => {
    if (!key || FORBIDDEN_KEYS.has(key)) {
      throw new Error(`[BareJS Workflow] Invalid ${kind}: "${key}"`);
    }
  };

  const encodedName = encodeURIComponent(name);
  const stateKey = (runId: string) => `wf:${encodedName}:${encodeURIComponent(runId)}`;
  const lockKey = (runId: string) => `wf:lock:${encodedName}:${encodeURIComponent(runId)}`;
  const lockOwnerKey = (runId: string) => `wf:lock-owner:${encodedName}:${encodeURIComponent(runId)}`;
  const eventKey = (runId: string, eventName: string) =>
    `wf:evt:${encodedName}:${encodeURIComponent(runId)}:${encodeURIComponent(eventName)}`;
  const sleepIdxKey = `wf:sleep-idx:${encodedName}`;

  const withDistributedLock = async <T>(runId: string, fn: () => Promise<T>): Promise<T> => {
    if (lockTtlMs <= 0 || typeof store.incr !== 'function') return fn();
    const lk = lockKey(runId);
    const ok = lockOwnerKey(runId);
    const deadline = Date.now() + lockTimeoutMs;
    let acquired = false;
    while (true) {
      const { count } = await store.incr(lk, lockTtlMs);
      if (count === 1) {
        acquired = true;
        break;
      }
      if (Date.now() >= deadline) break;
      await new Promise<void>((r) => setTimeout(r, lockRetryMs));
    }
    if (!acquired) {
      throw new Error(`[BareJS Workflow] Run "${runId}" is locked by another worker`);
    }
    const token = crypto.randomUUID();
    await store.set(ok, token, lockTtlMs);
    try {
      return await fn();
    } finally {
      try {
        const owner = await store.get<string>(ok);
        if (owner === token) {
          await Promise.all([store.del(lk).catch(() => {}), store.del(ok).catch(() => {})]);
        }
      } catch {}
    }
  };

  const withRunLock = <T>(runId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = runLocks.get(runId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => withDistributedLock(runId, fn));
    const tracked = next.then(() => {}, () => {}).finally(() => {
      if (runLocks.get(runId) === tracked) runLocks.delete(runId);
    });
    runLocks.set(runId, tracked);
    return next;
  };

  const recordSleepIndex = async (runId: string, wakeAt: number) => {
    const raw = (await store.get<Record<string, number>>(sleepIdxKey)) ?? {};
    const idx: Record<string, number> = Object.assign(Object.create(null), raw);
    idx[runId] = wakeAt;
    await store.set(sleepIdxKey, idx, ttlMs);
  };

  const removeSleepIndex = async (runId: string) => {
    const raw = await store.get<Record<string, number>>(sleepIdxKey);
    if (!raw || !Object.hasOwn(raw, runId)) return;
    const idx: Record<string, number> = Object.assign(Object.create(null), raw);
    delete idx[runId];
    await store.set(sleepIdxKey, idx, ttlMs);
  };

  const saveState = async (state: WorkflowRunState<Out>) => {
    state.updatedAt = Date.now();
    await store.set(stateKey(state.runId), state, ttlMs);
  };

  const execute = async (state: WorkflowRunState<Out>): Promise<WorkflowRunState<Out>> => {
    if (state.status === 'completed') return state;
    state.status = 'running';
    state.error = undefined;
    state.waitingFor = undefined;
    state.wakeAt = undefined;
    await saveState(state);

    const stepCtx: WorkflowStepContext = {
      async run<T>(stepId: string, fn: () => Promise<T> | T): Promise<T> {
        assertSafeKey('stepId', stepId);
        const existing = Object.hasOwn(state.steps, stepId) ? state.steps[stepId] : undefined;
        if (existing && existing.status === 'completed') {
          return existing.value as T;
        }
        const value = await fn();
        state.steps[stepId] = { status: 'completed', value };
        await saveState(state);
        return value;
      },

      async sleep(stepId: string, ms: number): Promise<void> {
        assertSafeKey('stepId', stepId);
        const existing = Object.hasOwn(state.steps, stepId) ? state.steps[stepId] : undefined;
        if (existing && existing.status === 'completed') return;
        const wakeAt =
          existing && existing.status === 'sleeping' ? existing.wakeAt : Date.now() + Math.max(0, ms);
        if (!existing) {
          state.steps[stepId] = { status: 'sleeping', wakeAt };
          await saveState(state);
        }
        const remaining = wakeAt - Date.now();
        if (remaining > 0) {
          if (suspendOnSleep) {
            state.status = 'waiting';
            state.wakeAt = wakeAt;
            await saveState(state);
            await recordSleepIndex(state.runId, wakeAt);
            throw new WorkflowSuspendSignal('sleep', stepId);
          }
          await new Promise<void>((resolve) => setTimeout(resolve, remaining));
        }
        state.steps[stepId] = { status: 'completed', value: null };
        state.wakeAt = undefined;
        await saveState(state);
        await removeSleepIndex(state.runId);
      },

      async waitForEvent<T = any>(stepId: string, eventName: string): Promise<T> {
        assertSafeKey('stepId', stepId);
        assertSafeKey('eventName', eventName);
        const existing = Object.hasOwn(state.steps, stepId) ? state.steps[stepId] : undefined;
        if (existing && existing.status === 'completed') {
          return existing.value as T;
        }
        if (Object.hasOwn(state.events, eventName)) {
          const payload = state.events[eventName] as T;
          state.steps[stepId] = { status: 'completed', value: payload };
          delete state.events[eventName];
          await saveState(state);
          return payload;
        }
        const ek = eventKey(state.runId, eventName);
        const buffered = await store.get<{ payload: T }>(ek);
        if (buffered !== undefined) {
          await store.del(ek);
          state.steps[stepId] = { status: 'completed', value: buffered.payload };
          await saveState(state);
          return buffered.payload;
        }
        state.status = 'waiting';
        state.waitingFor = { stepId, eventName };
        await saveState(state);
        throw new WorkflowSuspendSignal('event', stepId, eventName);
      }
    };

    try {
      const output = await handler(state.input as In, stepCtx);
      state.status = 'completed';
      state.output = output;
      state.waitingFor = undefined;
      state.wakeAt = undefined;
      await saveState(state);
      await removeSleepIndex(state.runId);
      return state;
    } catch (err: any) {
      if (err instanceof WorkflowSuspendSignal) {
        return state;
      }
      state.status = 'failed';
      state.error = err?.message ? String(err.message) : String(err);
      state.wakeAt = undefined;
      await saveState(state);
      await removeSleepIndex(state.runId);
      return state;
    }
  };

  const resumeRun = (runId: string): Promise<WorkflowRunState<Out>> =>
    withRunLock(runId, async () => {
      const existing = await store.get<WorkflowRunState<Out>>(stateKey(runId));
      if (!existing) throw new Error(`[BareJS Workflow] Run "${runId}" not found`);
      return execute(existing);
    });

  return {
    name,
    start(input: In, opts?: { runId?: string }): Promise<WorkflowRunState<Out>> {
      const runId = opts?.runId ?? `wf_${crypto.randomUUID()}`;
      return withRunLock(runId, async () => {
        const existing = await store.get<WorkflowRunState<Out>>(stateKey(runId));
        if (existing) {
          return execute(existing);
        }
        const initial: WorkflowRunState<Out> = {
          runId,
          name,
          status: 'running',
          input,
          steps: Object.create(null),
          events: Object.create(null),
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
        await saveState(initial);
        return execute(initial);
      });
    },

    resume: resumeRun,

    async resumeDue(opts?: { now?: number; limit?: number }): Promise<WorkflowRunState<Out>[]> {
      const now = opts?.now ?? Date.now();
      const limit = Math.max(1, Math.floor(opts?.limit ?? 100));
      const idx = await store.get<Record<string, number>>(sleepIdxKey);
      if (!idx) return [];
      const dueIds: string[] = [];
      for (const [runId, wakeAt] of Object.entries(idx)) {
        if (typeof wakeAt === 'number' && wakeAt <= now) {
          dueIds.push(runId);
          if (dueIds.length >= limit) break;
        }
      }
      const resumed: WorkflowRunState<Out>[] = [];
      for (let i = 0; i < dueIds.length; i++) {
        const runId = dueIds[i]!;
        try {
          resumed.push(await resumeRun(runId));
        } catch (err: any) {
          if (String(err?.message ?? '').includes('not found')) {
            await removeSleepIndex(runId);
          }
        }
      }
      return resumed;
    },

    sendEvent<T = any>(
      runId: string,
      eventName: string,
      payload: T,
      opts?: { bufferIfNotFound?: boolean }
    ): Promise<WorkflowRunState<Out>> {
      assertSafeKey('eventName', eventName);
      const ek = eventKey(runId, eventName);
      // Persist event under its dedicated key BEFORE waiting on the run lock so an active
      // worker running an earlier step on another node cannot overwrite or lose this event.
      return store.set(ek, { payload }, ttlMs).then(() =>
        withRunLock(runId, async () => {
          const existing = await store.get<WorkflowRunState<Out>>(stateKey(runId));
          if (!existing) {
            if (opts?.bufferIfNotFound) {
              const now = Date.now();
              return {
                runId,
                name,
                status: 'waiting',
                input: undefined as any,
                steps: Object.create(null),
                events: { [eventName]: payload },
                createdAt: now,
                updatedAt: now
              };
            }
            await store.del(ek).catch(() => {});
            throw new Error(`[BareJS Workflow] Run "${runId}" not found`);
          }
          return execute(existing);
        })
      );
    },

    async status(runId: string): Promise<WorkflowRunState<Out> | undefined> {
      return store.get<WorkflowRunState<Out>>(stateKey(runId));
    }
  };
};
