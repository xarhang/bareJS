import type { ServeTlsOptions } from '../runtime/types';
import { clusterHub, type ClusterMember } from './cluster-hub';
import { CLUSTER_ENV, clusterLink, hasLostMain, markServing, type ClusterLink } from './cluster-link';
import { setRevokedEntry } from '../security/revoked';
import { timerMs } from './clock';
import { usableCpus } from './cpus';
import { listenInTurn, steerHub } from './steer';
import { borrowSockets, canLend, lendHub } from './lend-socket';

/** Configuration and type contract for `ClusterListenOptions`. */
export interface ClusterListenOptions {
  maxRequestBodySize?: number;
  trustProxy?: boolean | string[];
  engine?: 'auto' | 'http' | 'uws';
  tls?: ServeTlsOptions;
  /** Graceful drain timeout in ms before force-killing worker processes (default: `5000`). */
  drainTimeoutMs?: number;
}

/** Configuration and type contract for `ClusterAppLike`. */
export interface ClusterAppLike {
  listen(
    port?: number,
    hostname?: string,
    reusePort?: boolean,
    options?: ClusterListenOptions
  ): any;
  stop(closeActiveConnections?: boolean): Promise<void>;
  /** Ends the process once all its apps have stopped. */
  _exit?(): Promise<never>;
}

/** Workers that died sooner than this count as failing, and are started again more slowly each time. */
const HEALTHY_AFTER_MS = 10_000;
const MIN_RESTART_DELAY_MS = 200;
const MAX_RESTART_DELAY_MS = 5000;
const WORKER_READY = 'BARE_WORKER_READY';
const DRAIN = { type: 'DRAIN_REQUEST' };

/** A worker process of either runtime. */
interface WorkerProcess {
  /** Sends it an IPC message. Throws when the message holds a value that cannot be sent. */
  post(message: any): void;
  /** Asks it to finish its requests and end. */
  drain(): void;
  kill(): void;
}

interface WorkerEvents {
  /** `wanted`: the app ended this worker itself and does not want another one. */
  onExit(how: string, wanted?: boolean): void;
  onMessage(message: any): void;
}

interface LiveWorker extends WorkerProcess {
  ended: Promise<void>;
}

/** Keeps `count` workers running, and connects them to the shared state. `spawn` starts one of them. */
const superviseWorkers = (count: number, spawn: (slot: number, events: WorkerEvents) => WorkerProcess) => {
  const hub = clusterHub();
  const firstSlot = hub.reserveSlots(count);
  const live = new Set<LiveWorker>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let stopping = false;
  /** False until one worker has served. An app that cannot start at all must end instead of being started forever. */
  let everReady = false;
  let waiting: Array<() => void> = [];
  let onFirstReady!: () => void;
  let onNoneReady!: (err: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    onFirstReady = resolve;
    onNoneReady = reject;
  });

  const onReady = () => {
    everReady = true;
    onFirstReady();
    const restarts = waiting;
    waiting = [];
    for (const restart of restarts) restart();
  };

  const run = (slot: number, failures: number): void => {
    const startedAt = performance.now();
    let worker: LiveWorker | undefined;
    let ended = false;
    let onEnded!: () => void;
    const member: ClusterMember = hub.join(slot, (message) => worker?.post(message));
    const onExit = (how: string, wanted = false) => {
      if (ended) return;
      ended = true;
      hub.leave(member);
      if (worker) live.delete(worker);
      onEnded?.();
      if (stopping || wanted) return;
      const failed = performance.now() - startedAt < HEALTHY_AFTER_MS ? failures + 1 : 0;
      const delay = Math.min(MAX_RESTART_DELAY_MS, MIN_RESTART_DELAY_MS * 2 ** Math.max(0, failed - 1));
      const restart = () => {
        if (stopping) return;
        console.error(`[BareJS] A cluster worker ended (${how}). Starting a new one in ${delay} ms.`);
        // The delay also lets `stop()` run first when a signal reached all processes at once
        runLater(slot, failed, delay);
      };
      if (everReady) return restart();
      waiting.push(restart);
      if (waiting.length === count) onNoneReady(new Error(`[BareJS] No cluster worker could start. The last one ended with ${how}.`));
    };
    let started: WorkerProcess;
    try {
      started = spawn(slot, {
        onExit,
        onMessage: (message) => {
          if (message?.type === WORKER_READY) onReady();
          else member.receive(message);
        }
      });
    } catch (err) {
      ended = true;
      hub.leave(member);
      throw err;
    }
    if (ended) return;
    worker = { ...started, ended: new Promise<void>((resolve) => { onEnded = resolve; }) };
    live.add(worker);
  };

  const runLater = (slot: number, failures: number, delay: number): void => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      try {
        run(slot, failures);
      } catch (err: any) {
        // The system refused a new process, for example because memory is short: try again later
        if (stopping) return;
        console.error(`[BareJS] Could not start a cluster worker: ${err?.message ?? err}`);
        runLater(slot, failures, MAX_RESTART_DELAY_MS);
      }
    }, delay);
    timers.add(timer);
  };

  return {
    /** Resolves when a worker serves, and rejects when all of them ended before that. */
    async start() {
      for (let i = 0; i < count; i++) run(firstSlot + i, 0);
      await ready;
    },
    /** Ends all workers, and kills those that still run after `drainTimeoutMs`. No worker is started after this. */
    async stop(drainTimeoutMs: number) {
      stopping = true;
      waiting = [];
      onFirstReady();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      const workers = [...live];
      for (const w of workers) w.drain();
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(workers.map((w) => w.ended)),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            for (const w of workers) if (live.has(w)) w.kill();
            resolve();
          }, timerMs(drainTimeoutMs));
        })
      ]);
      clearTimeout(timer);
    },
    /** This cluster does not need the shared state any more. */
    release: () => hub.release()
  };
};

const spawnBunWorker = (steering: ReturnType<typeof steerHub> | undefined, slot: number, { onExit, onMessage }: WorkerEvents): WorkerProcess => {
  const member = steering?.join((message) => { if (child.connected) child.send(message); });
  const child = (globalThis as any).Bun.spawn([process.execPath, ...process.argv.slice(1)], {
    env: { ...process.env, [CLUSTER_ENV]: `${process.pid}:${slot}` },
    stdout: 'inherit',
    stderr: 'inherit',
    ipc: (message: any) => {
      member?.receive(message);
      onMessage(message);
    },
    onExit: (_: unknown, code: number | null, signal: number | null) => {
      member?.leave();
      onExit(signal ? `signal ${signal}` : `exit code ${code}`);
    }
  });
  const kill = (signal: string) => {
    try { child.kill(signal); } catch {}
  };
  return {
    post: (message) => { if (child.connected) child.send(message); },
    drain() {
      try {
        if (child.connected) return void child.send(DRAIN);
      } catch {}
      kill('SIGTERM');
    },
    kill: () => kill('SIGKILL')
  };
};

const forkNodeWorker = (cluster: any, lending: ReturnType<typeof lendHub>, slot: number, { onExit, onMessage }: WorkerEvents): WorkerProcess => {
  const w = cluster.fork({ [CLUSTER_ENV]: `${process.pid}:${slot}` });
  const member = lending.join(slot, (message, handle) => {
    if (w.isConnected()) w.send(message, handle, undefined, () => {});
  });
  w.on('message', (message: any) => {
    member.receive(message);
    onMessage(message);
  });
  // Sending to a worker that has just ended
  w.on('error', () => {});
  w.once('exit', (code: number | null, signal: string | null) => {
    member.leave();
    // `worker.disconnect()` and `worker.kill()`
    onExit(signal ? `signal ${signal}` : `exit code ${code}`, Boolean(w.exitedAfterDisconnect));
  });
  const kill = (signal: string) => {
    try { if (!w.isDead?.()) w.kill(signal); } catch {}
  };
  return {
    post: (message) => { if (w.isConnected()) w.send(message, undefined, undefined, () => {}); },
    drain() {
      try {
        if (w.isConnected()) return void w.send(DRAIN);
      } catch {}
      kill('SIGTERM');
    },
    kill: () => kill('SIGKILL')
  };
};

const defaultWorkers = async (): Promise<number> => {
  const os = await import('node:os');
  const reported = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  // Deno knows the limit of the container, and would ask the user for permission to read these files
  if (process.platform !== 'linux' || process.versions.deno) return reported;
  const { readFileSync } = await import('node:fs');
  return usableCpus(reported, (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
  });
};

/** Every cluster of this process that is stopping because of a signal. */
const stops = new Set<Promise<void>>();

/** `inTurn`: the main process has a `steerHub()`. */
const serveAsWorker = async (link: ClusterLink | undefined, inTurn: boolean, listen: () => any): Promise<void> => {
  if (link) {
    // Before the first request: a token that was revoked earlier must not work here
    link.on('revoke', (keys: string[], exp: number) => { for (const key of keys) setRevokedEntry(key, exp); });
    await link.call('join', []);
    let revoked: Array<[string, number]>;
    do {
      revoked = await link.call('nextRevoked', []);
      for (const [key, exp] of revoked) setRevokedEntry(key, exp);
    } while (revoked.length > 0);
  }
  if (!link) return void listen();
  const start = async () => {
    const server = listen();
    markServing();
    await (server?.ready ?? server);
  };
  try {
    if (inTurn) await listenInTurn(start);
    else await start();
  } catch (err) {
    console.error('[BareJS] A cluster worker could not start:', err);
    return;
  }
  process.send!({ type: WORKER_READY });
};

/**
 * Multi-core cluster launcher for Bun (`reusePort`) and Node.js (`node:cluster`).
 * The main process starts the workers, replaces those that die, and holds the state that they share. It serves no requests
 * itself, so a slow handler cannot hold up the state of the others. Workers that have not ended `drainTimeoutMs` after
 * `stop()` are killed.
 */
export async function startCluster(
  app: ClusterAppLike,
  runtimeName: string,
  port?: number,
  workers?: number,
  hostname: string = '0.0.0.0',
  options: ClusterListenOptions = {}
): Promise<{ stop: () => Promise<void> | void; workers: number }> {
  const count = Math.max(1, workers ?? (await defaultWorkers()));
  const drainTimeoutMs = Math.max(100, options.drainTimeoutMs ?? 5000);
  const link = clusterLink();
  const isWorker = link !== undefined && !link.main;
  let cluster: any;
  if (runtimeName !== 'bun') {
    const clusterMod: any = await import('node:cluster');
    cluster = clusterMod.default ?? clusterMod;
  }

  // node:cluster ends such a worker by itself
  if (!cluster && (await hasLostMain())) process.exit(0);

  // `barejs/node` on Bun has the workers of node:cluster
  const canSteer = process.platform === 'linux' && !cluster;

  // A process of another cluster, such as PM2's, is one of the workers there
  if (isWorker || count === 1 || cluster?.isPrimary === false) {
    if (isWorker) {
      // Typed as an emitter: with some versions of @types/node, the overloads of @types/bun hide all other event names
      const processEvents: NodeJS.EventEmitter = process;
      let ending = false;
      const end = () => {
        if (ending) return;
        ending = true;
        setTimeout(() => process.exit(0), timerMs(drainTimeoutMs)).unref();
        Promise.resolve(app.stop(false)).then(() => (app._exit ? app._exit() : process.exit(0)), () => process.exit(1));
      };
      // Ctrl-C and service managers signal every process of the cluster, so a worker can get the signal while it is
      // already stopping for the main process, and `stop()` has removed the handlers of the app. Without these, the
      // signal would then cut its running requests.
      processEvents.on('SIGINT', end);
      processEvents.on('SIGTERM', end);
      // The channel to the main process closes when that process ends, in any way. A worker left behind would keep
      // the port and go on serving the old version of the app. node:cluster ends its workers by itself.
      if (!cluster) processEvents.once('disconnect', end);
    }
    if (isWorker && cluster && canLend()) borrowSockets();
    await serveAsWorker(isWorker ? link : undefined, canSteer, () => app.listen(port, hostname, true, options));
    return { stop: () => app.stop(false), workers: isWorker ? count : 1 };
  }

  const lending = lendHub();
  const steering = canSteer ? steerHub() : undefined;
  const pool = superviseWorkers(count, cluster ? (slot, events) => forkNodeWorker(cluster, lending, slot, events) : (slot, events) => spawnBunWorker(steering, slot, events));
  const processEvents: NodeJS.EventEmitter = process;
  const onSignal = async () => {
    const run = stop();
    stops.add(run);
    // One signal ends the process for all its clusters
    await Promise.allSettled([...stops]);
    process.exit(0);
  };
  let stopped: Promise<void> | undefined;
  const stop = (): Promise<void> => (stopped ??= (async () => {
    steering?.close();
    lending.close();
    // The workers may still need the shared state for their last requests, so this process ends after them
    await Promise.all([pool.stop(drainTimeoutMs), app.stop(false)]);
    pool.release();
    processEvents.off('SIGINT', onSignal);
    processEvents.off('SIGTERM', onSignal);
  })());
  processEvents.on('SIGINT', onSignal);
  processEvents.on('SIGTERM', onSignal);
  try {
    await pool.start();
  } catch (err) {
    await stop().catch(() => {});
    throw err;
  }
  return { workers: count, stop };
}
