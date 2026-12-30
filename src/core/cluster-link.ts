/**
 * What the parts of BareJS that keep state in memory need to share it between the workers of `app.listenCluster()`.
 * The main process holds the state, and workers reach it over their IPC channel. No `node:*` imports, because
 * modules for the edge use it too. There, and under `app.listen()`, `clusterLink()` is `undefined`.
 */

/** Type of the IPC messages of this file. Their format may change in any version. */
export const CLUSTER_MESSAGE = 'BARE_CLUSTER';
/** Set by the main process for its workers: `<pid of the main process>:<number of the worker>`. */
export const CLUSTER_ENV = 'BARE_CLUSTER_LINK';

type Handler = (...args: any[]) => any;

/** One end of the connection between the main process and a worker. */
export interface ClusterPeer {
  /**
   * Runs `op` in the other process. Rejects with a 503 when no answer comes within about 5 seconds, or the other
   * process has ended. `onLate` gets an answer that comes after that, to undo what it did.
   */
  call<T = any>(op: string, args: any[], onLate?: (value: T) => void): Promise<T>;
  /** Runs `op` in the other process, without an answer. */
  cast(op: string, args: any[]): void;
  /** Takes an IPC message. Messages that are not from the other end are ignored. */
  receive(message: any): void;
  /** The other process has ended. */
  close(): void;
}

/** The connection of this process to the shared state. */
export interface ClusterLink extends Pick<ClusterPeer, 'call' | 'cast'> {
  /** `true` in the main process, which holds the state and serves no requests. */
  readonly main: boolean;
  /** Number of this worker, from 0. A worker that replaces another one has the same number. */
  readonly slot: number;
  /** Sets what this worker does when the main process asks it for `op`. */
  on(op: string, handler: Handler): void;
}

interface CronRun {
  startedAt: number;
  endedAt: number;
  running: boolean;
  /** The worker that runs the job each time, while it lives. */
  owner?: unknown;
  /** Of a job with a cron text: the last of its times that was given out. */
  slot?: number;
  /** When that was, in the time of `performance.now()`, which nobody can set. */
  slotAt?: number;
}

interface ClusterGlobal {
  link?: ClusterLink;
  /** Whether the environment was checked for a main process. */
  checked: boolean;
  /** Set when this worker starts to serve. */
  serving: boolean;
  /** How many instances each place in the code has created. */
  sites: Map<string, number>;
  crons: Map<string, CronRun>;
  /** In the main process: the jobs that workers have. */
  workerCrons: Set<string>;
  /** `storeKey` of the queues that this process has used outside of a worker. */
  queues: Set<string>;
  /** In a worker on Node.js: starts a server on a socket that the main process has too. */
  listen?: (server: any, where: any) => void;
}

// Every entry point in dist has its own copy of this module
const KEY = Symbol.for('barejs.cluster');
const shared: ClusterGlobal = ((globalThis as any)[KEY] ??= {
  checked: false, serving: false, sites: new Map(), crons: new Map(), workerCrons: new Set(), queues: new Set()
} satisfies ClusterGlobal);

/** An answer takes well under a millisecond, unless the other process is busy or stuck. */
const ANSWER_TICKS = 5;
const TICK_MS = 1000;

const unavailable = (why: string): Error =>
  Object.assign(new Error(`[BareJS] The shared state of the cluster is not available: ${why}`), { status: 503 });

const reportFailure = (err: unknown): void => console.error('[BareJS] Cluster message failed:', err);

type NonFinite = [path: Array<string | number>, number: string];
/** Deep enough for every argument and answer of BareJS, and an end for values that contain themselves. */
const MAX_DEPTH = 6;

/** Finds `Infinity` and `NaN`, which the JSON of `node:cluster` would turn into `null`. */
const findNonFinite = (value: any, path: Array<string | number> = [], found: NonFinite[] = []): NonFinite[] => {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) found.push([path, String(value)]);
  } else if (typeof value === 'object' && value !== null && path.length < MAX_DEPTH) {
    if (Array.isArray(value)) for (let i = 0; i < value.length; i++) findNonFinite(value[i], [...path, i], found);
    else for (const key of Object.keys(value)) findNonFinite(value[key], [...path, key], found);
  }
  return found;
};

const restoreNonFinite = (ops: any, found: NonFinite[]): void => {
  for (const [path, number] of found) {
    let at = ops;
    for (let i = 0; i < path.length - 1; i++) at = at?.[path[i]!];
    const key = path[path.length - 1]!;
    // Only what JSON made of it. A `toJSON()` may have changed the value.
    if (at && Object.hasOwn(at, key) && at[key] === null) at[key] = Number(number);
  }
};

/**
 * `post` sends one IPC message, and throws when the message holds a value that cannot be sent. `handle` runs what the
 * other end asks for.
 */
export const createClusterPeer = (post: (message: any) => void, handle: (op: string, args: any[]) => any): ClusterPeer => {
  interface Waiting { resolve: (v: any) => void; reject: (e: any) => void; onLate?: (v: any) => void; ticks: number }
  const waiting = new Map<number, Waiting>();
  let lastId = 0;
  /** How many calls got no answer in time. Until they do, new calls fail at once instead of piling up. */
  let late = 0;
  let closed = false;
  let out: any[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;

  const flush = () => {
    const ops = out;
    out = [];
    if (closed) return;
    try {
      postOps(ops);
    } catch {
      // One of them cannot be sent, such as a BigInt in a record. The others must not go unanswered for that.
      for (const op of ops) {
        try {
          postOps([op]);
        } catch (err) {
          refuse(op, err);
        }
      }
    }
  };
  const postOps = (ops: any[]) => {
    const odd = findNonFinite(ops);
    post(odd.length > 0 ? { type: CLUSTER_MESSAGE, ops, odd } : { type: CLUSTER_MESSAGE, ops });
  };
  const refuse = ([id]: any[], err: any) => {
    if (id === 0) return reportFailure(err);
    if (id < 0) return send([id, null, String(err?.message ?? err)]);
    const w = waiting.get(id);
    waiting.delete(id);
    w?.reject(err);
  };
  // One message for everything that this turn of the event loop has to say
  const send = (op: any[]) => {
    if (closed) return;
    if (out.push(op) === 1) setImmediate(flush);
  };
  // Counts ticks instead of time: after this process was busy itself, the answers are read before the next tick
  const tick = () => {
    if (waiting.size === 0) {
      clearInterval(timer);
      timer = undefined;
      return;
    }
    for (const w of waiting.values()) {
      if (++w.ticks !== ANSWER_TICKS) continue;
      if (late++ === 0) console.error('[BareJS] A process of the cluster does not answer.');
      w.reject(unavailable('no answer'));
    }
  };
  const answer = (id: number, result: any) => {
    const ok = (value: any) => send(value === undefined ? [-id] : [-id, value]);
    const fail = (err: any) => send([-id, null, String(err?.message ?? err)]);
    if (typeof result?.then === 'function') result.then(ok, fail);
    else ok(result);
  };

  return {
    call(op, args, onLate) {
      if (closed) return Promise.reject(unavailable('the connection is closed'));
      if (late > 0) return Promise.reject(unavailable('no answer'));
      const id = ++lastId;
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject, onLate, ticks: 0 });
        timer ??= setInterval(tick, TICK_MS);
        send([id, op, args]);
      });
    },
    cast(op, args) {
      send([0, op, args]);
    },
    receive(message) {
      if (message?.type !== CLUSTER_MESSAGE || !Array.isArray(message.ops)) return;
      if (message.odd) restoreNonFinite(message.ops, message.odd);
      for (const [id, what, extra] of message.ops) {
        if (id >= 0) {
          try {
            const result = handle(what, extra);
            if (id > 0) answer(id, result);
            else if (typeof result?.then === 'function') result.then(undefined, reportFailure);
          } catch (err) {
            if (id > 0) answer(id, Promise.reject(err));
            else reportFailure(err);
          }
          continue;
        }
        const w = waiting.get(-id);
        if (!w) continue;
        waiting.delete(-id);
        const inTime = w.ticks < ANSWER_TICKS;
        if (!inTime) late--;
        if (extra !== undefined) w.reject(new Error(`[BareJS] Shared state of the cluster: ${extra}`));
        else if (inTime) w.resolve(what);
        else w.onLate?.(what);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      timer = undefined;
      for (const w of waiting.values()) w.reject(unavailable('the other process has ended'));
      waiting.clear();
      late = 0;
      out = [];
    }
  };
};

const connectToMain = (): ClusterLink | undefined => {
  const proc = (globalThis as any).process;
  const [pid, slot] = String(proc?.env?.[CLUSTER_ENV] ?? '').split(':');
  // The variable also reaches processes that a worker starts. Those have another parent.
  if (!slot || typeof proc.send !== 'function' || Number(pid) !== proc.ppid) return undefined;
  const handlers = new Map<string, Handler>();
  const peer = createClusterPeer(
    (message) => {
      // Without a callback, an error would be an uncaught one. 'disconnect' reports the end of the channel.
      if (proc.connected) proc.send(message, undefined, undefined, () => {});
    },
    (op, args) => handlers.get(op)?.(...args)
  );
  proc.on('message', peer.receive);
  proc.on('disconnect', peer.close);
  // The channel alone must not keep a stopped worker alive
  proc.channel?.unref?.();
  return { main: false, slot: Number(slot), call: peer.call, cast: peer.cast, on: (op, fn) => { handlers.set(op, fn); } };
};

/**
 * Whether this is a worker whose main process ended before the worker was ready. Its parent is another process by then,
 * so it would take itself for a main process, and start a cluster that nobody ends.
 */
export const hasLostMain = async (): Promise<boolean> => {
  const proc = (globalThis as any).process;
  const [pid, slot] = String(proc?.env?.[CLUSTER_ENV] ?? '').split(':');
  if (!slot || typeof proc.send !== 'function') return false;
  if (Number(pid) !== proc.ppid) {
    try {
      proc.kill(Number(pid), 0);
      return false;
    } catch (err: any) {
      if (err?.code !== 'ESRCH') return false;
    }
    // Or it is a process that a worker started, with a channel of its own, which stays open. Bun notices the end of a
    // channel only while something listens for it.
    const heard = () => {};
    proc.on('disconnect', heard);
    for (let i = 0; i < 50 && proc.connected; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    proc.off('disconnect', heard);
  }
  return !proc.connected;
};

/** The connection to the shared state, or `undefined` when this process is not part of a cluster. */
export const clusterLink = (): ClusterLink | undefined => {
  if (shared.checked) return shared.link;
  shared.checked = true;
  return (shared.link = connectToMain());
};

export const setClusterListen = (listen: ClusterGlobal['listen']): void => {
  shared.listen = listen;
};

/** `server.listen(where)`, in a worker of `listenCluster()` on the port that they share. */
export const listenOn = (server: any, where: any, onListening?: () => void): void => {
  if (onListening) server.once('listening', onListening);
  if (shared.listen && where.reusePort) shared.listen(server, where);
  else server.listen(where);
};

/** Makes this process the main one, or with `undefined` an ordinary one. */
export const setMainLink = (link: ClusterLink | undefined): void => {
  shared.checked = true;
  shared.link = link;
  shared.workerCrons.clear();
};

/** From now on, instances with state are created in an order that may differ between workers. */
export const markServing = (): void => {
  shared.serving = true;
};

const hash = (s: string): string => {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (b >>> 0).toString(36) + (a >>> 0).toString(36);
};

/**
 * An id for an instance with state that is the same in every worker, because all of them run the same code: where
 * `factory` was called, its limits, and how many it made there before. `name` replaces all of that.
 */
export const sharedId = (kind: string, name: string | undefined, factory?: Handler, config?: unknown): string => {
  if (name !== undefined && factory) return hash(`${kind}\0=${name}`);
  let at = name ?? '';
  if (factory) {
    try {
      const trace: { stack?: unknown } = {};
      (Error as any).captureStackTrace?.(trace, factory);
      at = /[^\s()]+:\d+:\d+/.exec(String(trace.stack))?.[0] ?? '';
    } catch { /* the order alone has to do */ }
  }
  const site = `${kind}\0${at}\0${JSON.stringify(config)}`;
  const n = shared.sites.get(site) ?? 0;
  shared.sites.set(site, n + 1);
  if (n > 0 && factory && shared.serving && shared.link) {
    console.warn(
      `[BareJS] ${factory.name}() at ${at || 'an unknown place'} was called again after the start. Its state may not be shared between ` +
      'the cluster workers. Call it when the app starts, or give it a `name`.'
    );
  }
  return hash(`${site}\0${n}`);
};

/** The runs of cron jobs as far as this process knows. In the main process, those of all workers. */
export const cronRuns = shared.crons;
export const workerCrons = shared.workerCrons;
export const mainQueues = shared.queues;

/** Another worker takes a job over when its owner has not started it for this many intervals. */
const OWNER_GONE = 1.5;

/** Whether `owner` may run the job now. The same worker keeps running a job, so that it runs once per interval. */
export const claimCronRun = (id: string, intervalMs: number, owner: unknown): boolean => {
  const run = cronRuns.get(id);
  const now = Date.now();
  if (run) {
    if (run.running) return false;
    if (run.owner !== owner && (run.owner ? now - run.endedAt < intervalMs * OWNER_GONE : now - run.startedAt < intervalMs * 0.9)) return false;
  }
  cronRuns.set(id, { startedAt: now, endedAt: now, running: true, owner });
  return true;
};

/** For how long a time of a cron text stays given out. After that, the same time comes again only because the clock was set. */
export const SLOT_TTL_MS = 3_600_000;

/**
 * Whether `owner` may run a job with a cron text for its time `slot`, which only one worker gets. `null` is the run at
 * the start of the app.
 */
export const claimCronSlot = (id: string, slot: number | null, owner: unknown): boolean => {
  const run = cronRuns.get(id);
  const slotAt = performance.now();
  if (run) {
    if (slot === null || (run.slot !== undefined && slot <= run.slot && slotAt - run.slotAt! < SLOT_TTL_MS)) return false;
    // Also when the run before still goes on: this time is skipped, and a worker that comes late must not run it
    run.slot = slot;
    run.slotAt = slotAt;
    if (run.running) return false;
  }
  const now = Date.now();
  cronRuns.set(id, { startedAt: now, endedAt: now, running: true, owner, slot: slot ?? undefined, slotAt });
  return true;
};

/** Ends a run that `claimCronRun()` or `claimCronSlot()` allowed. */
export const endCronRun = (id: string, owner: unknown): void => {
  const run = cronRuns.get(id);
  if (!run || run.owner !== owner) return;
  run.running = false;
  run.endedAt = Date.now();
};
