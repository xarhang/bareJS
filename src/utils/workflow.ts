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
  createdAt: number;
  updatedAt: number;
}

/** Configuration and type contract for `WorkflowOptions`. */
export interface WorkflowOptions {
  /** Durable backing store (defaults to in-memory `memoryStore()`; pass `upstashStore()` / `kvStore()` / SQLite for crash durability). */
  store?: BareStore;
  /** Optional key TTL in ms for persisted workflow state (default: 7 days). */
  ttlMs?: number;
  /** When `true`, `step.sleep()` suspends the run (`status: 'waiting'`) instead of holding an in-memory timer; call `resume(runId)` after `wakeAt`. */
  suspendOnSleep?: boolean;
}

/** Configuration and type contract for `BareWorkflow`. */
export interface BareWorkflow<In = any, Out = any> {
  readonly name: string;
  /** Starts a new workflow run (or resumes if `runId` already exists). */
  start(input: In, options?: { runId?: string }): Promise<WorkflowRunState<Out>>;
  /** Resumes an existing workflow run from its last persisted step. */
  resume(runId: string): Promise<WorkflowRunState<Out>>;
  /** Delivers an external event to a waiting workflow and automatically resumes it. */
  sendEvent<T = any>(runId: string, eventName: string, payload: T): Promise<WorkflowRunState<Out>>;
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
 * `step.sleep()`, and `step.waitForEvent()`. Edge-safe & 0 bytes in core when not imported.
 */
export const defineWorkflow = <In = any, Out = any>(
  name: string,
  handler: (input: In, step: WorkflowStepContext) => Promise<Out> | Out,
  options: WorkflowOptions = {}
): BareWorkflow<In, Out> => {
  const store = options.store ?? memoryStore();
  const ttlMs = options.ttlMs ?? 7 * 24 * 60 * 60 * 1000;
  const suspendOnSleep = options.suspendOnSleep === true;
  const runLocks = new Map<string, Promise<any>>();

  const withRunLock = <T>(runId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = runLocks.get(runId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tracked = next.then(() => {}, () => {}).finally(() => {
      if (runLocks.get(runId) === tracked) runLocks.delete(runId);
    });
    runLocks.set(runId, tracked);
    return next;
  };

  const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  const assertSafeKey = (kind: string, key: string) => {
    if (!key || FORBIDDEN_KEYS.has(key)) {
      throw new Error(`[BareJS Workflow] Invalid ${kind}: "${key}"`);
    }
  };

  const stateKey = (runId: string) => `wf:${encodeURIComponent(name)}:${encodeURIComponent(runId)}`;

  const saveState = async (state: WorkflowRunState<Out>) => {
    state.updatedAt = Date.now();
    await store.set(stateKey(state.runId), state, ttlMs);
  };

  const execute = async (state: WorkflowRunState<Out>): Promise<WorkflowRunState<Out>> => {
    if (state.status === 'completed') return state;
    state.status = 'running';
    state.error = undefined;
    state.waitingFor = undefined;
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
            await saveState(state);
            throw new WorkflowSuspendSignal('sleep', stepId);
          }
          await new Promise<void>((resolve) => setTimeout(resolve, remaining));
        }
        state.steps[stepId] = { status: 'completed', value: null };
        await saveState(state);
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
      await saveState(state);
      return state;
    } catch (err: any) {
      if (err instanceof WorkflowSuspendSignal) {
        return state;
      }
      state.status = 'failed';
      state.error = err?.message ? String(err.message) : String(err);
      await saveState(state);
      return state;
    }
  };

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

    resume(runId: string): Promise<WorkflowRunState<Out>> {
      return withRunLock(runId, async () => {
        const existing = await store.get<WorkflowRunState<Out>>(stateKey(runId));
        if (!existing) throw new Error(`[BareJS Workflow] Run "${runId}" not found`);
        return execute(existing);
      });
    },

    sendEvent<T = any>(runId: string, eventName: string, payload: T): Promise<WorkflowRunState<Out>> {
      assertSafeKey('eventName', eventName);
      return withRunLock(runId, async () => {
        const existing = await store.get<WorkflowRunState<Out>>(stateKey(runId));
        if (!existing) throw new Error(`[BareJS Workflow] Run "${runId}" not found`);
        existing.events[eventName] = payload;
        await saveState(existing);
        return execute(existing);
      });
    },

    async status(runId: string): Promise<WorkflowRunState<Out> | undefined> {
      return store.get<WorkflowRunState<Out>>(stateKey(runId));
    }
  };
};
