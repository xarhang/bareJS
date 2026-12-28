import { describe, expect, it } from 'bun:test';
import { BareJS, idempotency } from '../src';
import { cache } from '../src/utils/cache';
import { createMemory, storeMemoryDriver } from '../src/utils/memory';
import { memoryStore, toCacheStore, toIdempotencyStore, type BareStore } from '../src/utils/store';
import { createQueue } from '../src/utils/queue';
import { defineWorkflow } from '../src/utils/workflow';

/** Every single call to a store fails once: it throws, rejects, or does its work and then rejects. */

type Kind = 'throws' | 'rejects' | 'rejects late';
const failing = (at: number, kind: Kind) => {
  const real = memoryStore({ perWorker: true });
  let calls = 0;
  const store: any = {};
  for (const [name, method] of Object.entries(real) as Array<[string, any]>) {
    if (typeof method !== 'function') { store[name] = method; continue; }
    store[name] = (...args: any[]) => {
      if (++calls !== at) return method(...args);
      if (kind === 'throws') throw new Error('store down');
      if (kind === 'rejects') return Promise.reject(new Error('store down'));
      return Promise.resolve(method(...args)).then(() => { throw new Error('store down'); });
    };
  }
  return { store: store as BareStore, real, count: () => calls };
};
/** Runs `check` with a fault at the first call, at the second, and so on, until there are no more calls. */
const atEachCall = async (check: (fault: ReturnType<typeof failing>, label: string) => Promise<void>): Promise<number> => {
  const loose: unknown[] = [];
  const onLoose = (e: unknown) => { loose.push(e); };
  const { error, warn } = console;
  process.on('unhandledRejection', onLoose);
  console.error = console.warn = () => {};
  let at = 1;
  try {
    for (; ; at++) {
      let reached = false;
      for (const kind of ['throws', 'rejects', 'rejects late'] as const) {
        const fault = failing(at, kind);
        await check(fault, `call ${at} ${kind}`);
        reached ||= fault.count() >= at;
      }
      if (!reached) break;
    }
    await new Promise((r) => setTimeout(r, 5));
    expect(loose).toEqual([]);
  } finally {
    process.off('unhandledRejection', onLoose);
    Object.assign(console, { error, warn });
  }
  return at - 1;
};
const ask = async (app: BareJS, method: string) => (await app.fetch(new Request('http://x/', { method, ...(method === 'POST' && { body: '{}', headers: { 'content-type': 'application/json', 'idempotency-key': 'k' } }) }))).status;

describe('A store that fails at any call', () => {
  it('idempotency() never runs a handler twice, and does not keep a key that never ran', async () => {
    expect(await atEachCall(async ({ store }, label) => {
      let runs = 0;
      const app = new BareJS().post('/', idempotency({ store: toIdempotencyStore(store) }), (ctx: any) => { runs++; return ctx.json({}); });
      const statuses = [await ask(app, 'POST'), await ask(app, 'POST'), await ask(app, 'POST')];
      expect([label, runs <= 1, statuses.every((s) => [200, 409, 500].includes(s))]).toEqual([label, true, true]);
      // The one case that nobody can tell apart: the store has the lock, but said that it does not
      if (label !== 'call 2 rejects late') expect([label, runs]).toEqual([label, 1]);
    })).toBeGreaterThan(6);
  });

  it('cache() answers all the same', async () => {
    expect(await atEachCall(async ({ store }, label) => {
      const app = new BareJS().get('/', cache({ cache: toCacheStore(store), cacheControl: 'public, max-age=60' }), (ctx: any) => ctx.text('x'));
      for (let i = 0; i < 3; i++) expect([label, await ask(app, 'GET')]).toEqual([label, 200]);
    })).toBeGreaterThan(2);
  });

  it('a workflow ends when it is started again, and runs each step once', async () => {
    expect(await atEachCall(async ({ store }, label) => {
      const ran: string[] = [];
      const flow = defineWorkflow<unknown, number>('w', async (_, step) => {
        const a = await step.run('a', () => { ran.push('a'); return 1; });
        await step.sleep('s', 1);
        return step.run('b', () => { ran.push('b'); return a + 1; });
      }, { store, lockTtlMs: 50, lockTimeoutMs: 1000, lockRetryMs: 5 });
      let last: any;
      for (let i = 0; i < 3; i++) last = await flow.start({}, { runId: 'r' }).catch((e) => e);
      if (last instanceof Error) last = await flow.start({}, { runId: 'r' });
      expect([label, last.status, last.output, ran.join('')]).toEqual([label, 'completed', 2, 'ab']);
    })).toBeGreaterThan(8);
  });

  it('a queue runs each job once, and stop() never fails', async () => {
    expect(await atEachCall(async ({ store }, label) => {
      const ran: number[] = [];
      const make = () => createQueue({ store, storeKey: 'q', retries: 0 }).process('job', (n: number) => { ran.push(n); });
      const queue = make();
      await queue.restore().catch(() => {});
      for (const n of [1, 2, 3]) queue.enqueue('job', n);
      expect([label, await queue.drain(2000)]).toEqual([label, true]);
      await queue.stop();
      const next = make();
      await next.restore().catch(() => {});
      await next.drain(2000);
      await next.stop();
      expect([label, ran.sort()]).toEqual([label, [1, 2, 3]]);
    })).toBeGreaterThan(8);
  });

  it('createMemory() leaves no record that list() does not know', async () => {
    const scope = { tenantId: 't', userId: 'u' };
    // The first save makes less than 9 calls. After a lost unlock(), the next one would wait until the lock ends.
    expect(await atEachCall(async ({ store, real }, label) => {
      await createMemory({ driver: storeMemoryDriver(store) }).save(scope, { content: 'one' }).catch(() => {});
      const listed = await createMemory({ driver: storeMemoryDriver({ ...real, lock: async () => true }) }).list(scope);
      const stored = (await real.keys!('mem:')).filter((key) => key.includes(':r:'));
      expect([label, stored.length]).toEqual([label, listed.length]);
    })).toBeGreaterThan(6);
  });
});
