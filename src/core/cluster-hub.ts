import { claimCronRun, claimCronSlot, createClusterPeer, cronRuns, endCronRun, mainQueues, setMainLink, workerCrons, type ClusterPeer } from './cluster-link';
import type { IdempotencyLimits } from '../security/idempotency-guard';
import { IdempotencyTable, runInTable } from '../security/idempotency-store';
import { RateTable } from '../security/rate-table';
import { makeRoomForRevoked, revokedTokens, setRevokedEntry } from '../security/revoked';
import { MAX_UNREAD, createReadReport, publishSize, warnDropped } from './ws-relay';
import { memoryStore, type BareStore } from '../utils/store';
import { recordTable } from '../utils/memory-driver';
import type { MemoryDriver } from '../utils/memory';

/** A worker as the main process sees it. */
export interface ClusterMember extends ClusterPeer {
  readonly slot: number;
  /** Set when it has the state that every worker needs before it serves. */
  joined: boolean;
  /** Revoked tokens that it still has to ask for. */
  unsentRevoked: Array<[string, number]>;
  /** Size of the published messages that it has not taken yet. */
  unread: number;
  /** Tells it how much of what it published was read. */
  reportRead(size: number): void;
}

const PRUNE_INTERVAL_MS = 60_000;

/** The shared state of `app.listenCluster()`. It lives in the main process, so it survives the end of any worker. */
export interface ClusterHub {
  /** Adds a worker. `post` sends it an IPC message. */
  join(slot: number, post: (message: any) => void): ClusterMember;
  /** The worker has ended. */
  leave(member: ClusterMember): void;
  /** Adds a cluster with `count` workers. Returns the number of its first worker. */
  reserveSlots(count: number): number;
  /** One of the clusters has stopped. After the last one, this process is an ordinary one again. */
  release(): void;
}

/** Numbers that only go up, by name. */
type Sums = Record<string, number[]>;

/** The counters of one `metrics()`. */
interface MetricsTotals {
  /** Counts of workers that have ended. Without them, counters would go down when a worker is replaced. */
  ended: Map<string, number[]>;
  /** The last answer of each worker. */
  last: Map<ClusterMember, Sums>;
}

const REVOKED_PER_MESSAGE = 20_000;
/** How long to wait for a busy worker. */
const WORKER_WAIT_MS = 2000;
/** Counters of ended workers that are kept per `metrics()`. Workers do not always see the same unregistered paths. */
const MAX_ENDED_COUNTERS = 20_000;

const addSums = (to: Map<string, number[]>, sums: Sums, limit = Infinity): void => {
  for (const name in sums) {
    const add = sums[name]!;
    const old = to.get(name);
    if (old) to.set(name, old.map((n, i) => n + (add[i] ?? 0)));
    else if (to.size < limit) to.set(name, add);
  }
};

const getOrCreate = <V>(map: Map<string, V>, key: string, create: () => V): V => {
  let v = map.get(key);
  if (v === undefined) map.set(key, (v = create()));
  return v;
};

const createClusterHub = (): ClusterHub => {
  const members = new Set<ClusterMember>();
  const limits = new Map<string, RateTable>();
  const idempotent = new Map<string, IdempotencyTable>();
  const stores = new Map<string, BareStore>();
  const memories = new Map<string, MemoryDriver>();
  const totals = new Map<string, MetricsTotals>();
  let nextSlot = 0;
  let clusters = 0;

  /**
   * Everyone but `from` gets it, however long that takes. Rejects when a worker does not confirm it in time, which is
   * well before `from` gives up on this process.
   */
  const tellOthers = async (from: ClusterMember | undefined, op: string, args: any[]): Promise<void> => {
    await Promise.all(Array.from(members, async (m) => {
      if (m === from || !m.joined) return;
      // Not a call: those are not sent to a worker that is behind with its answers
      m.cast(op, args);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<false>((resolve) => { timer = setTimeout(resolve, WORKER_WAIT_MS, false); });
      const confirmed = await Promise.race([m.call('confirm', []).then(() => true, () => false), timeout]);
      clearTimeout(timer);
      // A worker that has ended does not serve either
      if (!confirmed && members.has(m)) throw new Error(`worker ${m.slot} is busy and gets the change later`);
    }));
  };

  /** What workers can ask for. `from` is `undefined` when the main process itself asks. */
  const ops: Record<string, (from: ClusterMember | undefined, ...args: any[]) => any> = {
    /** The worker is about to serve. From here on it is told about every change. */
    join(from) {
      from!.joined = true;
      const now = Date.now();
      from!.unsentRevoked = [...revokedTokens].filter(([, exp]) => exp > now);
    },
    /** The next part of what was revoked before `join`, because all of it can be too much for one message. */
    nextRevoked(from) {
      return from!.unsentRevoked.splice(-REVOKED_PER_MESSAGE);
    },
    /** Returns the count, when it ends, and whether it belongs to this key alone. */
    rate(_from, id: string, key: string, windowMs: number, max: number, maxEntries: number) {
      const table = getOrCreate(limits, id, () => new RateTable(windowMs, max, maxEntries));
      const bucket = table.hit(key, Date.now());
      return [bucket.count, bucket.resetAt, bucket === table.overflow ? 0 : 1];
    },
    /** `action` on the state of one `idempotency()`. All of them are one step, so two workers cannot both get a key. */
    idempotency(_from, id: string, limits: IdempotencyLimits, action: string, key: string, arg: any, ttlMs: number, callers: string[]) {
      return runInTable(getOrCreate(idempotent, id, () => new IdempotencyTable(limits)), action, key, arg, ttlMs, callers);
    },
    /** A method of `memoryStore()`. */
    store(_from, id: string, maxEntries: number, method: 'get' | 'set' | 'del' | 'incr' | 'lock' | 'unlock' | 'keys', args: any[]) {
      const store = getOrCreate(stores, id, () => memoryStore({ maxEntries, perWorker: true }));
      return (store[method] as (...a: any[]) => any)(...args);
    },
    /** A method of `memoryDriver()`. */
    memory(_from, id: string, max: number, method: 'put' | 'get' | 'delete' | 'list', args: any[]) {
      const driver = getOrCreate(memories, id, () => recordTable(max));
      return (driver[method] as (...a: any[]) => any)(...args);
    },
    /** Asks every worker for its numbers. One that does not answer counts with those of its last answer. */
    async metrics(_from, id: string) {
      const { ended, last } = getOrCreate(totals, id, () => ({ ended: new Map(), last: new Map() }));
      const workers: Array<[number, unknown]> = [];
      await Promise.all(Array.from(members, async (m) => {
        if (!m.joined) return;
        const answered = m.call(`metrics:${id}`, []).then((reply) => {
          // It may have ended in the meantime, and then its counts are in `ended`
          if (reply && members.has(m)) last.set(m, reply.sums);
          return reply && members.has(m) ? reply.now : undefined;
        }, () => undefined);
        // Well before the worker that asks gives up on this process
        const now = await Promise.race([answered, new Promise<undefined>((resolve) => { setTimeout(resolve, WORKER_WAIT_MS).unref(); })]);
        if (now) workers.push([m.slot, now]);
      }));
      const sums = new Map(ended);
      for (const s of last.values()) addSums(sums, s);
      return { sums: Object.fromEntries(sums), workers: workers.sort((a, b) => a[0] - b[0]) };
    },
    /** For `createQueue()`: how many worker numbers are in use, and whether this process has a queue with this key. */
    queueOwners: (_from, storeKey: string) => ({ slots: nextSlot, main: mainQueues.has(storeKey) }),
    /** Answers once everything that was sent before it is done. */
    confirm: () => undefined,
    /** Tells the other workers, without waiting for them. */
    broadcast(from, op: string, args: any[]) {
      for (const m of members) if (m !== from && m.joined) m.cast(op, args);
    },
    /** Tells the other workers. */
    tell(from, op: string, args: any[]) {
      return tellOthers(from, op, args);
    },
    revoke(from, keys: string[], exp: number) {
      makeRoomForRevoked(keys.length);
      for (const key of keys) setRevokedEntry(key, exp);
      return tellOthers(from, 'revoke', [keys, exp]);
    },
    cronAdded(from, id: string) { if (from) workerCrons.add(id); },
    cronClaim: (from, id: string, intervalMs: number) => claimCronRun(id, intervalMs, from),
    cronSlot: (from, id: string, slot: number | null) => claimCronSlot(id, slot, from),
    cronEnd: (from, id: string) => endCronRun(id, from),
    /** A WebSocket message for the subscribers in the other workers. */
    publish(from, server: string, topic: string, data: string, isBinary: number) {
      const size = publishSize(topic, data);
      from?.reportRead(size);
      for (const m of members) {
        if (m === from || !m.joined) continue;
        if (m.unread + size > MAX_UNREAD) {
          warnDropped(`Cluster worker ${m.slot}`);
          continue;
        }
        m.unread += size;
        m.cast('publish', [server, topic, data, isBinary]);
      }
    },
    publishRead(from, size: number) {
      from!.unread -= size;
    }
  };

  setMainLink({
    main: true,
    slot: -1,
    call: async (op, args) => ops[op]!(undefined, ...args),
    cast: (op, args) => { void ops[op]!(undefined, ...args); },
    on: () => {}
  });

  const pruneTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, table] of limits) if (table.prune(now) === 0) limits.delete(id);
  }, PRUNE_INTERVAL_MS);
  pruneTimer.unref();

  return {
    join(slot, post) {
      const peer = createClusterPeer(post, (op, args) => {
        const run = ops[op];
        if (!run) throw new Error(`unknown operation ${JSON.stringify(op)}`);
        return run(member, ...args);
      });
      const member: ClusterMember = Object.assign(peer, {
        slot, joined: false, unsentRevoked: [], unread: 0, reportRead: createReadReport((size) => peer.cast('publishRead', [size]))
      });
      members.add(member);
      return member;
    },
    leave(member) {
      if (!members.delete(member)) return;
      member.close();
      for (const { ended, last } of totals.values()) {
        const sums = last.get(member);
        if (sums) addSums(ended, sums, MAX_ENDED_COUNTERS);
        last.delete(member);
      }
      for (const run of cronRuns.values()) {
        if (run.owner !== member) continue;
        run.owner = undefined;
        run.running = false;
      }
    },
    reserveSlots(count) {
      clusters++;
      nextSlot += count;
      return nextSlot - count;
    },
    release() {
      if (--clusters > 0) return;
      clearInterval(pruneTimer);
      hub = undefined;
      setMainLink(undefined);
    }
  };
};

let hub: ClusterHub | undefined;

/** The shared state of this process, for all apps that it starts. */
export const clusterHub = (): ClusterHub => (hub ??= createClusterHub());
