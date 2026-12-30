import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BareJS } from '../src/index';
import { createMemory, storeMemoryDriver } from '../src/utils/memory';
import { createQueue } from '../src/utils/queue';
import {
  d1Store, kvStore, memoryStore, sqliteStore, toIdempotencyStore, toRateLimitStore, upstashStore,
  type BareStore, type D1DatabaseLike
} from '../src/utils/store';
import { defineWorkflow } from '../src/utils/workflow';
import { createStoreLock } from '../src/utils/store-lock';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The D1 binding API on top of a local SQLite database. */
const fakeD1 = (db: any): D1DatabaseLike => ({
  prepare: (sql) => ({
    bind: (...params) => ({
      first: async () => { await sleep(1); return db.prepare(sql).get(...params) ?? null; },
      run: async () => { await sleep(1); return db.prepare(sql).run(...params); },
      all: async () => { await sleep(1); return { results: db.prepare(sql).all(...params) }; }
    })
  })
});

/** An Upstash endpoint that knows the two lock scripts. */
const fakeUpstash = (): typeof fetch => {
  const data = new Map<string, { v: string; until: number }>();
  const live = (k: string) => {
    const e = data.get(k);
    return e && e.until > Date.now() ? e.v : null;
  };
  return (async (_url: string, init: any) => {
    await sleep(1);
    const [cmd, ...a] = JSON.parse(init.body);
    let result: any = null;
    if (cmd === 'GET') result = live(a[0]);
    else if (cmd === 'SET') data.set(a[0], { v: a[1], until: a[3] ? Date.now() + a[3] : Infinity });
    else if (cmd === 'DEL') data.delete(a[0]);
    else if (cmd === 'EVAL') {
      const [script, , key, token, ttl] = a;
      const held = live(key);
      result = 0;
      if (script.includes("'DEL'")) {
        if (held === token) result = Number(data.delete(key));
      } else if (held === null || held === token) {
        data.set(key, { v: token, until: Date.now() + ttl });
        result = 1;
      }
    }
    return Response.json({ result });
  }) as any;
};

describe('BareStore locks', () => {
  let dir = '';
  const open: any[] = [];
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'barejs-lock-')); });
  afterAll(() => {
    for (const db of open) db.close();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      // Bun keeps the file open until its statements are collected, and Windows then refuses this
      if (process.platform !== 'win32') throw err;
    }
  });
  const database = (file: string) => {
    const db = new Database(join(dir, file));
    // Do not wait for the disk after each write: on Windows that took 20 to 230 ms, for 46 writes in one test
    db.exec('PRAGMA synchronous = OFF');
    open.push(db);
    return db as any;
  };

  // Each entry returns two stores that share their data, like two processes do
  const stores: Array<[string, () => [BareStore, BareStore]]> = [
    ['memoryStore', () => { const s = memoryStore(); return [s, s]; }],
    ['sqliteStore', () => [sqliteStore(database('sqlite.db')), sqliteStore(database('sqlite.db'))]],
    ['d1Store', () => { const db = fakeD1(database('d1.db')); return [d1Store(db), d1Store(db)]; }],
    ['upstashStore', () => {
      const options = { url: 'http://upstash.test', token: 't', fetchImpl: fakeUpstash() };
      return [upstashStore(options), upstashStore(options)];
    }]
  ];

  for (const [name, make] of stores) {
    it(`${name}: one holder at a time, renewable, and only the holder releases`, async () => {
      const [a, b] = make();
      const taken = await Promise.all(['t1', 't2', 't3', 't4'].map((t, i) => (i % 2 ? a : b).lock!('job', t, 5_000)));
      expect(taken.filter(Boolean).length).toBe(1);
      const winner = `t${taken.indexOf(true) + 1}`;
      expect(await b.lock!('job', winner, 5_000)).toBe(true);
      await b.unlock!('job', 'someone-else');
      expect(await a.lock!('job', 'late', 5_000)).toBe(false);
      await a.unlock!('job', winner);
      expect(await b.lock!('job', 'late', 20)).toBe(true);
      await sleep(40);
      expect(await a.lock!('job', 'after-expiry', 5_000)).toBe(true);
    });

    it(`${name}: two processes that change one memory both keep their change`, async () => {
      const scope = { tenantId: 't', userId: 'u' };
      const [a, b] = make().map((store) => createMemory({ driver: storeMemoryDriver(store) })) as [any, any];
      await a.save(scope, { id: 'x', content: 'old' });
      await Promise.all([a.save(scope, { id: 'y', content: 'y' }), b.save(scope, { id: 'z', content: 'z' })]);
      await Promise.all([
        a.update(scope, 'x', { content: 'new' }),
        b.update(scope, 'x', { tags: ['kept'] }),
        a.link(scope, 'x', 'y'),
        b.link(scope, 'x', 'z')
      ]);
      const x = await a.get(scope, 'x');
      expect(x).toMatchObject({ content: 'new', tags: ['kept'] });
      expect([...x.links].sort()).toEqual(['y', 'z']);
    });
  }

  it('d1Store reads, counts, expires and lists like the other stores', async () => {
    // A clock of its own: on a slow disk the 300 ms could be over before the first check
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const store = d1Store(fakeD1(database('d1-basic.db')), { tableName: 'app_kv' });
      await store.set('a:1', { ok: true });
      await store.set('a:2', 'text', 300);
      await store.set('A:3', null);
      expect(await store.get('a:1')).toEqual({ ok: true });
      expect(await store.keys!('a:')).toEqual(['a:1', 'a:2']);
      now += 320;
      expect(await store.get('a:2')).toBeUndefined();
      const counts = await Promise.all(Array.from({ length: 5 }, () => store.incr('hits', 300)));
      expect(counts.map((c) => c.count).sort()).toEqual([1, 2, 3, 4, 5]);
      expect(new Set(counts.map((c) => c.resetAt)).size).toBe(1);
      now += 320;
      expect((await store.incr('hits', 300)).count).toBe(1);
      await store.del('a:1');
      expect(await store.get('a:1')).toBeUndefined();
      expect(() => d1Store({} as any, { tableName: 'x"; DROP' })).toThrow('tableName');
    } finally {
      Date.now = realNow;
    }
  });

  it('refuses Cloudflare KV wherever a lock is needed', async () => {
    const data = new Map<string, string>();
    const kv = kvStore({
      get: async (k) => JSON.parse(data.get(k) ?? 'null'),
      put: async (k, v) => { data.set(k, v); },
      delete: async (k) => { data.delete(k); }
    });
    expect(() => defineWorkflow('w', () => 1, { store: kv })).toThrow('d1Store');
    expect(() => storeMemoryDriver(kv)).toThrow('d1Store');
    expect(() => toIdempotencyStore(kv)).toThrow('d1Store');
    expect(() => new BareJS().cron('c', 60_000, () => {}, { store: kv })).toThrow('d1Store');
    await expect(createQueue({ store: kv }).restore()).rejects.toThrow('d1Store');

    // Still fine without a lock
    expect((await toRateLimitStore(kv).increment('ip', 1_000)).count).toBe(1);
    expect((await defineWorkflow('w', () => 1, { store: kv, lockTtlMs: 0 }).start({})).output).toBe(1);
    const memory = createMemory({ driver: storeMemoryDriver(kv, { lock: false }) });
    await memory.save({ tenantId: 't', userId: 'u' }, { id: 'a', content: 'hello' });
    expect((await memory.list({ tenantId: 't', userId: 'u' })).length).toBe(1);
    expect(await createQueue({ store: kv }).restore({ claimLockMs: 0 })).toBe(0);
  });
});

it('a holder whose lock ran out does not release or renew the lock of the next one, in a store without lock()', async () => {
  const { lock: _lock, unlock: _unlock, ...store } = memoryStore() as any;
  const run = () => createStoreLock(store, { ttlMs: 60_000, retryMs: 1, timeoutMs: 50, onTimeout: () => 'busy' });
  await run()('a', 'count', 'owner', async () => {
    // As if the first lock ran out and another process took it
    await store.set('owner', 'other', 60_000);
  });
  expect(await store.get('owner')).toBe('other');
  await expect(run()('a', 'count', 'owner', async () => {})).rejects.toThrow('busy');
});

it('a key with the signs of a Redis pattern lists only itself', async () => {
  const sent: string[] = [];
  const store = upstashStore({ url: 'https://redis.test', token: 't', prefix: 'p:', fetchImpl: (async (_: any, init: any) => { sent.push(JSON.parse(init.body)[1]); return Response.json({ result: [] }); }) as any });
  await store.keys!('a*b?[c]\\');
  expect(sent).toEqual(['p:a\\*b\\?\\[c\\]\\\\*']);
});
