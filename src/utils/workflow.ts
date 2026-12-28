/**
 * Crash-resumable durable multi-step workflows (`defineWorkflow`, `step.run`, `step.sleep`, `step.waitForEvent`).
 *
 * @module
 */

import { checkLimits } from '../core/check-limit';
import { memoryStore, type BareStore } from './store';
import { createStoreLock, requireAtomicStore } from './store-lock';
import { encodeKey } from '../core/encode';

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
  steps: Record<string, { status: 'completed'; value: any; eventId?: string } | { status: 'sleeping'; wakeAt: number }>;
  events: Record<string, any>;
  waitingFor?: { stepId: string; eventName: string };
  /** Epoch ms when a `suspendOnSleep` run is eligible to be resumed by `resume(runId)` or `resumeDue()`. */
  wakeAt?: number;
  createdAt: number;
  updatedAt: number;
}

/** Configuration and type contract for `WorkflowOptions`. */
export interface WorkflowOptions {
  /** Durable backing store (defaults to in-memory `memoryStore()`; pass `sqliteStore()`, `upstashStore()` or `d1Store()` for crash durability). */
  store?: BareStore;
  /** Optional key TTL in ms for persisted workflow state (default: 7 days). */
  ttlMs?: number;
  /** When `true`, `step.sleep()` suspends the run (`status: 'waiting'`) instead of holding an in-memory timer; call `resume(runId)` or `resumeDue()` after `wakeAt`. */
  suspendOnSleep?: boolean;
  /** Distributed per-run lock TTL in ms using `store.incr()` (default: `30_000`, renewed while a run is active; set `0` to disable distributed lock). */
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
  checkLimits('defineWorkflow()', { ttlMs, lockTtlMs: options.lockTtlMs, lockRetryMs: options.lockRetryMs, lockTimeoutMs: options.lockTimeoutMs });
  const suspendOnSleep = options.suspendOnSleep === true;
  const lockTtlMs = options.lockTtlMs === undefined ? 30_000 : Math.max(0, Math.floor(options.lockTtlMs));
  const lockRetryMs = Math.max(5, Math.floor(options.lockRetryMs ?? 25));
  const lockTimeoutMs = Math.max(lockRetryMs, Math.floor(options.lockTimeoutMs ?? 5_000));
  if (lockTtlMs > 0) requireAtomicStore(store, 'defineWorkflow()', 'set lockTtlMs: 0');
  const lock = createStoreLock(store, {
    ttlMs: lockTtlMs,
    retryMs: lockRetryMs,
    timeoutMs: lockTimeoutMs,
    onTimeout: (runId) => `[BareJS Workflow] Run "${runId}" is locked by another worker`
  });

  const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  const assertSafeKey = (kind: string, key: string) => {
    if (!key || FORBIDDEN_KEYS.has(key)) {
      throw new Error(`[BareJS Workflow] Invalid ${kind}: "${key}"`);
    }
  };

  const encodedName = encodeKey(name);
  const stateKey = (runId: string) => `wf:${encodedName}:${encodeKey(runId)}`;
  const lockKey = (runId: string) => `wf:lock:${encodedName}:${encodeKey(runId)}`;
  const lockOwnerKey = (runId: string) => `wf:lock-owner:${encodedName}:${encodeKey(runId)}`;
  const eventKey = (runId: string, eventName: string) =>
    `wf:evt:${encodedName}:${encodeKey(runId)}:${encodeKey(eventName)}`;
  const sleepIdxKey = `wf:sleep-idx:${encodedName}`;

  const withRunLock = <T>(runId: string, fn: () => Promise<T>): Promise<T> =>
    lock(runId, lockKey(runId), lockOwnerKey(runId), fn);

  // Every sleeping run shares this one entry, so its read-modify-write needs a lock of its own
  const updateSleepIndex = (change: (idx: Record<string, number>) => boolean): Promise<void> =>
    lock('sleep index', `${sleepIdxKey}:lock`, `${sleepIdxKey}:lock-owner`, async () => {
      const idx: Record<string, number> = Object.assign(
        Object.create(null),
        await store.get<Record<string, number>>(sleepIdxKey)
      );
      if (!change(idx)) return;
      const lastWake = Object.values(idx).reduce((a, b) => Math.max(a, b), 0);
      await store.set(sleepIdxKey, idx, ttlMs + Math.max(0, lastWake - Date.now()));
    });

  const recordSleepIndex = (runId: string, wakeAt: number) =>
    updateSleepIndex((idx) => {
      idx[runId] = wakeAt;
      return true;
    });

  /** Never fails: the run is already saved, and `resumeDue()` removes an entry that stays behind. */
  const removeSleepIndex = async (runId: string) => {
    try {
      const raw = await store.get<Record<string, number>>(sleepIdxKey);
      if (!raw || !Object.hasOwn(raw, runId)) return;
      await updateSleepIndex((idx) => delete idx[runId]);
    } catch {
      // Tried again by resumeDue()
    }
  };

  const saveState = async (state: WorkflowRunState<Out>) => {
    state.updatedAt = Date.now();
    // A sleeping run must outlive its sleep, however long that is
    let sleepMs = 0;
    for (const step of Object.values(state.steps)) {
      if (step.status === 'sleeping') sleepMs = Math.max(sleepMs, step.wakeAt - state.updatedAt);
    }
    await store.set(stateKey(state.runId), state, ttlMs + sleepMs);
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
          // Timers overflow past 2^31-1 ms (about 24.8 days) and would fire at once
          for (let left = remaining; left > 0; left = wakeAt - Date.now()) {
            await new Promise<void>((resolve) => setTimeout(resolve, Math.min(left, 0x7fffffff)));
          }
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
        const buffered = await store.get<{ id?: string; payload: T }>(ek);
        if (buffered !== undefined) {
          const { id: eventId, payload } = buffered;
          // An earlier step took this event, but the process stopped before it was deleted
          const isUsed = eventId !== undefined &&
            Object.values(state.steps).some((s) => s.status === 'completed' && s.eventId === eventId);
          if (!isUsed) {
            state.steps[stepId] = { status: 'completed', value: payload, ...(eventId ? { eventId } : {}) };
            await saveState(state);
          }
          await store.del(ek);
          if (!isUsed) return payload;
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
      const awake: string[] = [];
      for (let i = 0; i < dueIds.length; i++) {
        const runId = dueIds[i]!;
        try {
          const run = await resumeRun(runId);
          if (run.wakeAt === undefined) awake.push(runId);
          resumed.push(run);
        } catch (err: any) {
          if (String(err?.message ?? '').includes('not found')) {
            await removeSleepIndex(runId);
          }
        }
      }
      if (awake.length > 0) {
        // Entries that could not be removed earlier would resume these runs on every call. A newer sleep is kept.
        await updateSleepIndex((cur) => {
          const stale = awake.filter((id) => cur[id]! <= now);
          for (const id of stale) delete cur[id];
          return stale.length > 0;
        }).catch(() => {});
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
      return store.set(ek, { id: crypto.randomUUID(), payload }, ttlMs).then(() =>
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
            try { await store.del(ek); } catch { /* It ends on its own */ }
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
