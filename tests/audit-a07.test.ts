import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import { BareJS, idempotency, rateLimit, timeout } from '../src/index';
import { BareEdge } from '../src/edge';
import { idempotency as edgeIdempotency } from '../src/security/edge-idempotency';
import type { IdempotencyStore } from '../src/security/store';
import { createMemory, storeMemoryDriver } from '../src/utils/memory';
import { createQueue } from '../src/utils/queue';
import { type BareStore, d1Store, memoryStore, sqliteStore, toIdempotencyStore } from '../src/utils/store';
import { defineWorkflow } from '../src/utils/workflow';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const post = (path: string, headers: Record<string, string> = {}, body?: string) =>
  new Request(`http://localhost${path}`, { method: 'POST', headers: { 'idempotency-key': 'k1', ...headers }, body });

describe('rateLimit() with a full table', () => {
  const setup = (windowMs: number) => {
    const app = new BareJS().use(rateLimit({ max: 2, windowMs, maxEntries: 100, keyGenerator: (c) => c.req.headers.get('x-id')! }));
    app.get('/', () => 'ok');
    return async (id: string) => (await app.fetch(new Request('http://localhost/', { headers: { 'x-id': id } }))).status;
  };

  it('gives new clients their own bucket when many of the oldest clients are limited', async () => {
    const hit = setup(60_000);
    for (let i = 0; i < 40; i++) for (let n = 0; n < 3; n++) await hit(`bad${i}`);
    for (let i = 0; i < 60; i++) await hit(`fill${i}`);
    let refused = 0;
    for (let i = 0; i < 50; i++) if ((await hit(`new${i}`)) === 429) refused++;
    expect(refused).toBe(0);
    for (let i = 0; i < 40; i++) expect(await hit(`bad${i}`)).toBe(429); // and nobody escapes the limit
  });

  it('reuses expired buckets of clients that were limited', async () => {
    const hit = setup(60);
    for (let i = 0; i < 100; i++) for (let n = 0; n < 3; n++) await hit(`bad${i}`);
    await sleep(80);
    let refused = 0;
    for (let i = 0; i < 50; i++) if ((await hit(`new${i}`)) === 429) refused++;
    expect(refused).toBe(0);
  });
});

for (const [name, App, idem] of [['idempotency()', BareJS, idempotency], ['edge idempotency()', BareEdge, edgeIdempotency]] as const) {
  describe(name, () => {
    const make = (handler: (ctx: any) => any, options: any = {}) => {
      const app: any = new (App as any)();
      app.use((idem as any)(options));
      app.post('/pay', handler);
      app.get('/pay', handler);
      return (req: Request): Promise<Response> => app.fetch(req);
    };

    it('never replays one API key to another', async () => {
      const run = make((c) => c.json({ caller: c.req.headers.get('x-api-key') }));
      await run(post('/pay', { 'x-api-key': 'alice' }, '{}'));
      expect(await (await run(post('/pay', { 'x-api-key': 'bob' }, '{}'))).json()).toEqual({ caller: 'bob' });
      expect((await run(post('/pay', { 'x-api-key': 'alice' }, '{}'))).headers.get('x-idempotent-replayed')).toBe('true');
    });

    it('refuses a key reused with a different query string', async () => {
      const run = make((c) => c.json({ to: c.query.to }));
      expect((await run(post('/pay?to=bob', {}, 'x'))).status).toBe(200);
      expect((await run(post('/pay?to=eve', {}, 'x'))).status).toBe(422);
      expect((await run(post('/pay?to=bob', {}, 'x'))).headers.get('x-idempotent-replayed')).toBe('true');
    });

    it('does not store responses of GET', async () => {
      let calls = 0;
      const run = make((c) => c.json({ n: ++calls }));
      for (let i = 0; i < 2; i++) await run(new Request('http://localhost/pay', { headers: { 'idempotency-key': 'g' } }));
      expect(calls).toBe(2);
    });

    it('replays headers that belong to the stored bytes', async () => {
      const run = make(() => new Response(Bun.gzipSync(new TextEncoder().encode('hello')), {
        headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'cache-control': 'no-store', 'set-cookie': 's=1' }
      }));
      await run(post('/pay'));
      const replay = await run(post('/pay'));
      expect(replay.headers.get('x-idempotent-replayed')).toBe('true');
      expect(replay.headers.get('content-encoding')).toBe('gzip');
      expect(replay.headers.get('cache-control')).toBe('no-store');
      expect(replay.headers.get('set-cookie')).toBeNull();
    });

    it('does not run the handler again when its result could not be stored', async () => {
      const kv = memoryStore();
      const store = toIdempotencyStore({ ...kv, set: async (k: string, v: any, ttl?: number) => {
        if (k.startsWith('idem:data:')) throw new Error('value too large');
        return kv.set(k, v, ttl);
      } } as BareStore);
      let charges = 0;
      const run = make((c) => c.json({ n: ++charges }), { store });
      expect((await run(post('/pay'))).status).toBe(200);
      expect((await run(post('/pay'))).status).toBe(409);
      expect(charges).toBe(1);
    });

    it('returns the result when the lock cannot be released, and still unlocks after an error', async () => {
      const kv = toIdempotencyStore(memoryStore());
      const broken: IdempotencyStore = { ...kv, release: async () => { throw new Error('down'); } };
      expect((await make((c) => c.json({ ok: 1 }), { store: broken })(post('/pay'))).status).toBe(200);
      let calls = 0;
      const run = make((c) => { if (++calls === 1) throw new Error('x'); return c.json({ ok: 1 }); }, { store: toIdempotencyStore(memoryStore()) });
      expect((await run(post('/pay'))).status).toBe(500);
      expect((await run(post('/pay'))).status).toBe(200);
    });
  });
}

it('a timeout with a store that is down does not cause an unhandled rejection', async () => {
  const seen: unknown[] = [];
  const onReject = (e: unknown) => { seen.push(e); };
  process.on('unhandledRejection', onReject);
  try {
    const store: IdempotencyStore = { ...toIdempotencyStore(memoryStore()), release: async () => { throw new Error('down'); } };
    const app = new BareJS().use(timeout(10)).use(idempotency({ store }));
    app.post('/pay', async () => { await sleep(40); return 'late'; });
    expect((await app.fetch(post('/pay'))).status).toBe(408);
    await sleep(60);
    expect(seen).toEqual([]);
  } finally {
    process.off('unhandledRejection', onReject);
  }
});

describe('stores', () => {
  it('memoryStore() does not scan all live entries for each new key', async () => {
    const store = memoryStore();
    for (let i = 0; i < 10_000; i++) await store.set(`a${i}`, i, 60_000);
    // Counts the entries that the store looks at. A time limit fails when the machine is busy.
    let visited = 0;
    const methods = [Symbol.iterator, 'entries', 'keys', 'values'] as const;
    const originals = methods.map((name) => (Map.prototype as any)[name]);
    methods.forEach((name, i) => {
      (Map.prototype as any)[name] = function (this: Map<unknown, unknown>) {
        const inner = originals[i].call(this);
        return { next: () => { visited++; return inner.next(); }, return: () => ({ done: true }), [Symbol.iterator]() { return this; } };
      };
    });
    try {
      for (let i = 0; i < 2_000; i++) await store.set(`b${i}`, i, 60_000);
    } finally {
      methods.forEach((name, i) => { (Map.prototype as any)[name] = originals[i]; });
    }
    // One scan per key would be 20 million. The store may look through all entries about once a second.
    expect(visited).toBeGreaterThan(1_999);
    expect(visited).toBeLessThan(500_000);
    expect((await store.keys!()).length).toBe(10_000);
  });

  const count = (db: Database) => (db.query('SELECT count(*) AS c FROM bare_kv').get() as any).c as number;

  it('sqliteStore() deletes expired rows that are never read again, and only those', async () => {
    const db = new Database(':memory:');
    const store = sqliteStore(db);
    await store.set('forever', 1);
    await store.set('later', 1, 60_000);
    for (let i = 0; i < 5000; i++) await store.incr(`ip${i}`, 1);
    await sleep(5);
    for (let i = 0; i < 5000; i++) await store.set('hot', i, 60_000);
    expect(count(db)).toBe(3);
    const plan = db.query('EXPLAIN QUERY PLAN SELECT k FROM bare_kv WHERE expires_at > 0 AND expires_at <= 5 ORDER BY expires_at LIMIT 9').all();
    expect(JSON.stringify(plan)).toContain('bare_kv_expires');
  });

  it('keys() uses the primary key and matches the prefix exactly', async () => {
    const db = new Database(':memory:');
    const d1 = d1Store({
      prepare: (sql) => ({ bind: (...p: any[]) => ({
        first: async () => db.query(sql).get(...p),
        run: async () => db.query(sql).run(...p),
        all: async () => ({ results: db.query(sql).all(...p) as any[] })
      }) })
    });
    const long = 'x'.repeat(60);
    for (const store of [sqliteStore(db), d1]) {
      for (const k of ['a%', 'a%b', 'aXb', 'A%b', 'a%\u{10ffff}z', 'a%é', 'b', `${long}1`]) await store.set(k, 1);
      expect((await store.keys!('a%')).sort()).toEqual(['a%', 'a%b', 'a%é', 'a%\u{10ffff}z'].sort());
      expect(await store.keys!(long)).toEqual([`${long}1`]);
      expect((await store.keys!()).length).toBe(8);
    }
    expect(JSON.stringify(db.query("EXPLAIN QUERY PLAN SELECT k FROM bare_kv WHERE k >= 'a' AND k < ('a' || x'ff')").all())).toContain('SEARCH');
  });
});

describe('createQueue() with a store', () => {
  it('saves once for a burst of enqueue() calls', async () => {
    const kv = memoryStore();
    let writes = 0;
    const queue = createQueue({ concurrency: 1, store: { ...kv, set: async (k, v) => { writes++; return kv.set(k, v); } } });
    queue.process('j', () => sleep(1000));
    for (let i = 0; i < 1000; i++) queue.enqueue('j', i);
    await sleep(10);
    expect(writes).toBeLessThan(5);
    const snap = await kv.get<any>('bare:queue');
    expect(snap.pending.length + snap.active.length).toBe(1000);
  });

  it('keeps stored jobs when a job is enqueued while restore() reads them', async () => {
    const kv = memoryStore();
    const job = (id: string) => ({ id, name: 'j', payload: id, attempts: 0, maxRetries: 3, createdAt: 1 });
    await kv.set('bare:queue', { pending: [job('old1'), job('old2')], active: [], delayed: [], deadLetters: [] });
    const slow = { ...kv, incr: async (k: string, t: number) => { await sleep(10); return kv.incr(k, t); } };
    const queue = createQueue({ store: slow });
    const seen: string[] = [];
    queue.process('j', (p: string) => { seen.push(p); });
    const restoring = queue.restore();
    queue.enqueue('j', 'new');
    expect(await restoring).toBe(2);
    await queue.drain(1000);
    expect(seen.sort()).toEqual(['new', 'old1', 'old2']);
  });

  it('restore() does not duplicate jobs that this process already holds', async () => {
    const queue = createQueue({ store: memoryStore(), concurrency: 1 });
    for (const id of ['a', 'b', 'c']) queue.enqueue('later', id, { delayMs: 60_000, id });
    await queue.drain(1);
    await queue.restore({ claimLockMs: 0 });
    expect(queue.stats().delayed).toBe(3);
    await queue.stop();
  });

  it('refuses a payload that cannot be stored instead of losing every later save', async () => {
    const queue = createQueue({ store: sqliteStore(new Database(':memory:')) });
    expect(() => queue.enqueue('j', { n: 1n })).toThrow();
    expect(queue.stats().pending).toBe(0);
  });

  it('still saves later jobs after a payload that cannot be stored', async () => {
    const kv = memoryStore();
    const queue = createQueue({ store: { ...kv, set: async (k, v) => kv.set(k, JSON.parse(JSON.stringify(v))) } });
    try { queue.enqueue('j', { n: 1n }); } catch {}
    queue.enqueue('j', 'good', { delayMs: 60_000 });
    await sleep(20);
    expect(JSON.stringify((await kv.get<any>('bare:queue')) ?? null)).toContain('"good"');
    await queue.stop();
  });

  it('restores a job that failed while stopping instead of moving it to the dead letters', async () => {
    const store = memoryStore();
    const queue = createQueue({ store });
    queue.process('j', async () => { await sleep(20); throw new Error('aborted'); });
    queue.enqueue('j', 1);
    await sleep(5);
    await queue.stop();
    expect(queue.deadLetter()).toEqual([]);
    const next = createQueue({ store });
    expect(await next.restore()).toBe(1);
    expect(next.stats().pending).toBe(1);
  });
});

it('a delay over 24.8 days does not run the job at once', async () => {
  const queue = createQueue();
  let ran = false;
  queue.process('j', () => { ran = true; });
  queue.enqueue('j', 1, { delayMs: 30 * 86_400_000 });
  await sleep(20);
  expect(ran).toBe(false);
  expect(queue.stats().delayed).toBe(1);
  await queue.stop();
});

it('a rejected onDeadLetter does not cause an unhandled rejection', async () => {
  const seen: unknown[] = [];
  const onReject = (e: unknown) => { seen.push(e); };
  process.on('unhandledRejection', onReject);
  try {
    const queue = createQueue({ retries: 0, onDeadLetter: async () => { throw new Error('log failed'); } });
    queue.process('j', () => { throw new Error('bad'); });
    queue.enqueue('j', 1);
    queue.enqueue('unknown', 1);
    await sleep(20);
    expect(seen).toEqual([]);
    expect(queue.deadLetter().length).toBe(2);
  } finally {
    process.off('unhandledRejection', onReject);
  }
});

describe('defineWorkflow() sleep index', () => {
  it('a completed run stays completed when the index cannot be updated, and is not resumed forever', async () => {
    const kv = memoryStore();
    let broken = false;
    const store: BareStore = { ...kv, get: async (k: string) => {
      if (broken && k === 'wf:sleep-idx:w') throw new Error('blip');
      return kv.get(k) as any;
    } };
    let bodies = 0;
    const wf = defineWorkflow('w', async (_: any, step) => { await step.sleep('s', 5); bodies++; return 'done'; }, { store, suspendOnSleep: true });
    await wf.start({}, { runId: 'r' });
    await sleep(10);
    broken = true;
    expect((await wf.resume('r')).status).toBe('completed');
    broken = false;
    await wf.resumeDue();
    expect(await wf.resumeDue()).toEqual([]);
    expect(bodies).toBe(1);
  });

  it('keeps the entry of a run that sleeps again', async () => {
    const wf = defineWorkflow('w2', async (_: any, step) => { await step.sleep('a', 5); await step.sleep('b', 30); return 1; }, { suspendOnSleep: true });
    await wf.start({}, { runId: 'r' });
    await sleep(10);
    expect((await wf.resumeDue())[0]!.status).toBe('waiting');
    await sleep(35);
    expect((await wf.resumeDue())[0]!.status).toBe('completed');
  });
});

describe('createMemory()', () => {
  const scope = { tenantId: 't', userId: 'u' };

  it('search() lets other work run and ranks as before', async () => {
    const memory = createMemory();
    for (let i = 0; i < 400; i++) await memory.save(scope, { id: `m${i}`, content: `${i === 7 ? 'needle ' : ''}` + `w${i} lorem ipsum `.repeat(1000).slice(0, 15_000) });
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 1);
    const hits = await memory.search(scope, 'needle');
    clearInterval(timer);
    expect(hits.map((h) => h.record.id)).toEqual(['m7']);
    expect(ticks).toBeGreaterThan(2);
  });

  it('list() checks expired ids in parallel', async () => {
    const kv = memoryStore();
    let open = 0;
    let rounds = 0;
    const memory = createMemory({ driver: storeMemoryDriver({ ...kv, get: async (k: string) => {
      if (open++ === 0) rounds++;
      await sleep(1);
      open--;
      return kv.get(k) as any;
    } }) });
    await kv.set('mem:t:u:default:idx', Array.from({ length: 1000 }, (_, i) => `id${i}`));
    expect(await memory.list(scope)).toEqual([]);
    expect(rounds).toBeLessThan(100);
    expect(await kv.get<any>('mem:t:u:default:idx')).toEqual([]);
  });
});
