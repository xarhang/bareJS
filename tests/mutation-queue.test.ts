import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { mainQueues } from '../src/core/cluster-link';
import { createQueue } from '../src/utils/queue';

/** Each case here fails when one check in src/utils/queue.ts is taken out or turned around. */

const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, what: string) => {
  for (let i = 0; i < 400; i++) {
    if (ok()) return;
    await later(10);
  }
  throw new Error(`never happened: ${what}`);
};

/** A store that counts its calls. `hook` runs before each call, and can throw or change the data. */
const makeStore = (data: Record<string, any> = {}) => {
  const map = new Map<string, any>(Object.entries(data).map(([k, v]) => [k, structuredClone(v)]));
  const calls: string[] = [];
  const locks = new Map<string, { count: number; resetAt: number }>();
  const store = {
    map, calls, locks,
    hook: undefined as undefined | ((call: string) => void),
    count: (call: string) => calls.filter((c) => c === call).length,
    note(call: string) { calls.push(call); store.hook?.(call); },
    async get(key: string) { store.note(`get ${key}`); return structuredClone(map.get(key)); },
    async set(key: string, value: any) { store.note(`set ${key}`); map.set(key, JSON.parse(JSON.stringify(value))); },
    async del(key: string) { store.note(`del ${key}`); map.delete(key); locks.delete(key); },
    async incr(key: string, ttlMs: number) {
      store.note(`incr ${key}`);
      const now = Date.now();
      let lock = locks.get(key);
      if (!lock || lock.resetAt <= now) locks.set(key, lock = { count: 0, resetAt: now + ttlMs });
      lock.count++;
      return { ...lock };
    }
  };
  return store;
};
const job = (id: string, extra: object = {}) => ({ id, name: 'j', payload: id, attempts: 0, maxRetries: 3, createdAt: 1, ...extra });
const snap = (ids: string[], extra: object = {}) => ({ writer: 'old', savedAt: 1, pending: ids.map((id) => job(id)), active: [], delayed: [], deadLetters: [], ...extra });

const queues: Array<{ stop(): Promise<void> }> = [];
const make: typeof createQueue = (options) => {
  const q = createQueue(options);
  queues.push(q);
  return q as any;
};
const cluster = (globalThis as any)[Symbol.for('barejs.cluster')];
const linkBefore = { link: cluster.link, checked: cluster.checked };
afterEach(async () => {
  Object.assign(cluster, linkBefore);
  await Promise.all(queues.splice(0).map((q) => q.stop()));
});

describe('queue: running jobs', () => {
  it('runs a job once more for each retry', async () => {
    const q = make({ backoffMs: 1 });
    const runs: Record<string, number> = {};
    q.process('j', (id: string) => { runs[id] = (runs[id] ?? 0) + 1; throw new Error(id); });
    q.enqueue('j', 'none', { retries: 0 });
    q.enqueue('j', 'one', { retries: 1 });
    q.enqueue('j', 'three');
    expect(await q.drain(3000)).toBe(true);
    expect(runs).toEqual({ none: 1, one: 2, three: 4 });
    expect(q.stats()).toEqual({ pending: 0, delayed: 0, active: 0, completed: 0, failed: 7, deadLetter: 3 });
  });

  it('keeps the newest dead letters, up to maxQueueSize', async () => {
    const q = make({ maxQueueSize: 2, retries: 0 });
    q.process('j', () => { throw new Error('no'); });
    for (const id of ['a', 'b']) q.enqueue('j', id, { id });
    await q.drain();
    expect(q.deadLetter().map((d) => d.id)).toEqual(['a', 'b']);
    q.enqueue('j', 'c', { id: 'c' });
    await q.drain();
    expect(q.deadLetter().map((d) => d.id)).toEqual(['b', 'c']);
    // Jobs without a handler go another way
    const u = make({ maxQueueSize: 2 });
    u.process('known', () => {});
    for (const id of ['a', 'b']) u.enqueue('unknown' as any, id, { id });
    expect(u.deadLetter().map((d) => d.id)).toEqual(['a', 'b']);
    u.enqueue('unknown' as any, 'c', { id: 'c' });
    expect(u.deadLetter().map((d) => d.id)).toEqual(['b', 'c']);
  });

  it('gives a retry the payload as the handler left it', async () => {
    const q = make({ backoffMs: 1, retries: 1, store: makeStore() });
    const seen: number[] = [];
    q.process('j', (p: { n: number }) => { seen.push(p.n++); throw new Error('again'); });
    q.enqueue('j', { n: 0 });
    await q.drain();
    expect(seen).toEqual([0, 1]);
  });

  it('refuses new jobs after stop(), and drops the waiting ones when nothing stores them', async () => {
    const q = make();
    q.enqueue('j', 1);
    await q.stop();
    expect(q.stats().pending).toBe(0);
    expect(() => q.enqueue('j', 1)).toThrow('stopped queue');
    expect(q.retryDeadLetter()).toBe(0);
  });

  it('works without a store: restore() gives 0 and nothing is reported', async () => {
    const errors = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const q = make();
      expect(await q.restore()).toBe(0);
      q.process('j', () => {});
      q.enqueue('j', 1);
      expect(await q.drain()).toBe(true);
      await later(5);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it('does not keep the process alive for a delayed job, and waits longer than one timer can', () => {
    const real = globalThis.setTimeout;
    const now = spyOn(Date, 'now').mockReturnValue(1_000_000);
    const timers: Array<{ fn: () => void; ms: number; timer: any }> = [];
    (globalThis as any).setTimeout = (fn: () => void, ms: number) => {
      const timer: any = real(() => {}, 1e6);
      timers.push({ fn, ms, timer });
      return timer;
    };
    try {
      const q = createQueue();
      const ran: string[] = [];
      q.process('j', (id: string) => { ran.push(id); });
      q.enqueue('j', 'long', { delayMs: 0x7fffffff + 1000 });
      expect(timers[0]!.ms).toBe(0x7fffffff);
      expect(timers[0]!.timer.hasRef()).toBe(false);
      timers[0]!.fn();
      expect(q.stats()).toMatchObject({ delayed: 1, active: 0 });
      q.enqueue('j', 'edge', { delayMs: 0x7fffffff });
      timers[timers.length - 1]!.fn();
      expect(q.stats()).toMatchObject({ delayed: 1, active: 1 });
    } finally {
      for (const { timer } of timers) clearTimeout(timer);
      globalThis.setTimeout = real;
      now.mockRestore();
    }
  });
});

describe('queue: saving', () => {
  it('writes once when the store fails, and says so', async () => {
    const store = makeStore();
    store.hook = (call) => { if (call.startsWith('set')) throw new Error('disk full'); };
    const errors = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const q = make({ store, storeKey: 'k' });
      q.enqueue('j', 1);
      await later(20);
      expect(store.count('set k')).toBe(1);
      expect(errors).toHaveBeenCalledTimes(1);
    } finally {
      errors.mockRestore();
    }
  });

  it('does not write or read when nothing changed', async () => {
    const store = makeStore();
    const q = make({ store, storeKey: 'k' });
    expect(await q.restore({ claimLockMs: 0 })).toBe(0);
    expect(q.retryDeadLetter()).toBe(0);
    await later(20);
    expect(store.count('set k')).toBe(0);
    expect(store.calls.some((c) => c.startsWith('incr'))).toBe(false);
    expect(store.count('get k:workers')).toBe(1);
    const reads = store.count('get k');
    expect(await q.restore({ claimLockMs: 0 })).toBe(0);
    expect(store.count('get k:workers')).toBe(1);
    q.enqueue('j', 1);
    await later(20);
    q.enqueue('j', 2);
    await later(20);
    expect(store.count('set k')).toBe(2);
    expect(store.count('get k')).toBe(reads);
  });

  it('remembers which key a process used outside of a cluster', async () => {
    const main = make({ store: makeStore(), storeKey: 'mq:main' });
    main.enqueue('j', 1);
    await later(10);
    expect(mainQueues.has('mq:main')).toBe(true);
    Object.assign(cluster, { checked: true, link: { main: false, slot: 1, call: async () => ({ slots: 2, main: true }), cast() {}, on() {} } });
    const store = makeStore();
    const worker = make({ store, storeKey: 'mq:worker' });
    worker.enqueue('j', 1);
    await later(10);
    expect(store.map.has('mq:worker:w1')).toBe(true);
    expect(mainQueues.has('mq:worker')).toBe(false);
  });

  it('keeps a failed job of a stopping queue, on its last retry too', async () => {
    const store = makeStore();
    const q = make({ store, storeKey: 'k', retries: 1, backoffMs: 1 });
    let fail = () => {};
    let runs = 0;
    q.process('j', () => {
      if (++runs === 2) throw new Error('no more');
      return new Promise<void>((_, no) => { fail = () => no(new Error('late')); });
    });
    q.enqueue('j', 1, { id: 'a' });
    await later(5);
    const stopping = q.stop();
    fail();
    await stopping;
    expect(store.map.get('k').pending.map((j: any) => j.id)).toEqual(['a']);
    expect(store.map.get('k').deadLetters).toEqual([]);
  });
});

describe('queue: restore()', () => {
  it('sorts what it finds, and saves it as its own', async () => {
    const store = makeStore({
      k: snap(['p'], {
        active: [job('last', { attempts: 1, maxRetries: 1 }), job('over', { attempts: 2, maxRetries: 1 })],
        delayed: [null, {}, { job: job('due'), runAt: 1 }, { job: job('soon'), runAt: Date.now() + 60_000 }],
        deadLetters: [{ ...job('dead'), error: 'x', failedAt: 1 }]
      })
    });
    const q = make({ store, storeKey: 'k' });
    expect(await q.restore({ claimLockMs: 0 })).toBe(6);
    expect(q.stats()).toMatchObject({ pending: 3, delayed: 1, deadLetter: 2 });
    const saved = store.map.get('k');
    expect(saved.writer).not.toBe('old');
    expect(saved.pending.map((j: any) => j.id)).toEqual(['last', 'p', 'due']);
    expect(saved.deadLetters.map((j: any) => j.id)).toEqual(['over', 'dead']);
  });

  it('keeps the newest stored dead letters, up to maxQueueSize', async () => {
    const dead = (ids: string[]) => snap([], { deadLetters: ids.map((id) => ({ ...job(id), error: 'x', failedAt: 1 })) });
    for (const [ids, kept] of [[['a', 'b'], ['a', 'b']], [['a', 'b', 'c'], ['b', 'c']]] as const) {
      const q = make({ store: makeStore({ k: dead([...ids]) }), storeKey: 'k', maxQueueSize: 2 });
      await q.restore({ claimLockMs: 0 });
      expect(q.deadLetter().map((d) => d.id)).toEqual([...kept]);
    }
  });

  it('takes the lock once, and saves again before it ends', async () => {
    const store = makeStore({ k: snap(['a']) });
    const q = make({ store, storeKey: 'k' });
    expect(await q.restore({ claimLockMs: 200 })).toBe(1);
    expect(await q.restore({ claimLockMs: 200 })).toBe(0);
    expect(store.count('incr k:restore-lock')).toBe(1);
    expect(store.count('set k')).toBe(1);
    await until(() => store.count('set k') === 2, 'a second save');
    // Without a lock there is nobody to tell
    const free = makeStore({ k: snap(['a']) });
    await make({ store: free, storeKey: 'k' }).restore({ claimLockMs: 0 });
    await later(30);
    expect(free.count('set k')).toBe(1);
  });

  it('waits for the lock of another instance, then takes over its jobs', async () => {
    const store = makeStore({ k: snap(['a']) });
    store.locks.set('k:restore-lock', { count: 1, resetAt: Date.now() + 300 });
    const q = make({ store, storeKey: 'k' });
    expect(await q.restore({ claimLockMs: 1000 })).toBe(0);
    await later(150);
    expect(store.count('incr k:restore-lock')).toBe(1);
    await until(() => q.stats().pending === 1, 'the take-over');
  });

  it('does not take over from an instance that has saved', async () => {
    const store = makeStore({ k: snap(['a']) });
    store.locks.set('k:restore-lock', { count: 1, resetAt: Date.now() + 40 });
    const q = make({ store, storeKey: 'k' });
    expect(await q.restore({ claimLockMs: 40 })).toBe(0);
    store.map.set('k', snap(['a'], { savedAt: 2 }));
    await later(250);
    expect(q.stats().pending).toBe(0);
  });

  it('tries the take-over again when the store fails', async () => {
    const store = makeStore({ k: snap(['a']) });
    store.locks.set('k:restore-lock', { count: 1, resetAt: Date.now() + 40 });
    const q = make({ store, storeKey: 'k' });
    expect(await q.restore({ claimLockMs: 40 })).toBe(0);
    let failed = 0;
    store.hook = (call) => { if (call === 'get k' && failed++ === 0) throw new Error('offline'); };
    await until(() => q.stats().pending === 1, 'the second try');
    expect(failed).toBeGreaterThan(1);
  });
});

describe('queue: jobs of workers that are gone', () => {
  const two = () => makeStore({ 'k:workers': 2, 'k:w0': snap(['a']), 'k:w1': snap(['b']) });
  const taken = (q: any) => q.stats().pending;

  it('takes them at once without a lock', async () => {
    const store = two();
    const q = make({ store, storeKey: 'k' });
    await q.restore({ claimLockMs: 0 });
    expect(taken(q)).toBe(2);
    expect(store.map.has('k:w0') || store.map.has('k:w1')).toBe(false);
    expect(store.calls.some((c) => c.startsWith('incr'))).toBe(false);
  });

  it('leaves them stored when they cannot be saved again', async () => {
    const store = two();
    store.hook = (call) => { if (call === 'set k') throw new Error('disk full'); };
    const errors = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await make({ store, storeKey: 'k' }).restore({ claimLockMs: 0 });
      expect(store.map.has('k:w0') && store.map.has('k:w1')).toBe(true);
    } finally {
      errors.mockRestore();
    }
  });

  it('stops looking when the queue stops', async () => {
    const store = two();
    const q = make({ store, storeKey: 'k' });
    store.hook = (call) => { if (call === 'del k:w0') void q.stop(); };
    await q.restore({ claimLockMs: 0 });
    expect([store.map.has('k:w0'), store.map.has('k:w1')]).toEqual([false, true]);
  });

  it('leaves a key that got an owner while it waited, and skips one that is gone', async () => {
    const store = two();
    const q = make({ store, storeKey: 'k' });
    await q.restore({ claimLockMs: 20 });
    expect(taken(q)).toBe(0);
    store.map.set('k:workers', 1);
    await until(() => taken(q) === 1, 'the first key');
    await later(30);
    expect(store.map.has('k:w1')).toBe(true);
    const other = two();
    const p = make({ store: other, storeKey: 'k' });
    await p.restore({ claimLockMs: 20 });
    other.map.delete('k:w0');
    await until(() => taken(p) === 1, 'the second key');
  });

  it('looks again at a key that was saved to, by the same writer too', async () => {
    const store = makeStore({ 'k:workers': 1, 'k:w0': snap(['a']) });
    const lock = 'incr k:w0:restore-lock';
    store.hook = (call) => { if (call === lock && store.count(lock) === 1) store.map.set('k:w0', snap(['a'], { savedAt: 2 })); };
    const q = make({ store, storeKey: 'k' });
    await q.restore({ claimLockMs: 20 });
    await until(() => taken(q) === 1, 'the second look');
    expect(store.count(lock)).toBe(2);
    await later(100);
    expect(store.count(lock)).toBe(2);
  });

  it('gives up after four looks at a key that stays locked', async () => {
    const store = makeStore({ 'k:workers': 1, 'k:w0': snap(['a']) });
    store.locks.set('k:w0:restore-lock', { count: 1, resetAt: Date.now() + 60_000 });
    const q = make({ store, storeKey: 'k' });
    await q.restore({ claimLockMs: 5 });
    await later(500);
    expect(store.count('incr k:w0:restore-lock')).toBe(4);
    expect(taken(q)).toBe(0);
  });

  const under = (link: object, answer = { slots: 2, main: false }) => Object.assign(cluster, {
    checked: true, link: { main: false, slot: 0, call: async () => answer, cast() {}, on() {}, ...link }
  });
  const three = () => makeStore({ 'k:workers': 3, k: snap(['base']), 'k:w2': snap(['c']) });

  it('lets only the first worker take them', async () => {
    under({ slot: 0 });
    const store = three();
    const first = make({ store, storeKey: 'k' });
    await first.restore({ claimLockMs: 0 });
    expect(taken(first)).toBe(2);
    expect(store.map.has('k') || store.map.has('k:w2')).toBe(false);
    expect(store.map.get('k:workers')).toBe(3);
    under({ slot: 1 });
    const same = three();
    const second = make({ store: same, storeKey: 'k' });
    await second.restore({ claimLockMs: 0 });
    expect(taken(second)).toBe(0);
    under({ slot: 0 }, { slots: 2, main: true });
    const used = three();
    const worker = make({ store: used, storeKey: 'k' });
    await worker.restore({ claimLockMs: 0 });
    expect(used.map.has('k')).toBe(true);
  });

  it('notes the number of workers only when it grows', async () => {
    for (const [slots, writes] of [[3, 0], [4, 1]] as const) {
      under({ slot: 1 }, { slots, main: true });
      const store = three();
      await make({ store, storeKey: 'k' }).restore({ claimLockMs: 0 });
      expect(store.count('set k:workers')).toBe(writes);
      expect(store.map.get('k:workers')).toBe(slots);
    }
  });

  it('leaves them to the workers in the main process of a cluster', async () => {
    under({ main: true }, { slots: 0, main: true });
    const store = two();
    const q = make({ store, storeKey: 'k' });
    await q.restore({ claimLockMs: 0 });
    expect(taken(q)).toBe(0);
    expect(store.map.has('k:w0')).toBe(true);
  });
});
