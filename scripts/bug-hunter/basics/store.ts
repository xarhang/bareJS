/** Stores (`barejs/store`, `redisStore`) and their adapters for the middleware. */
import { EMOJI, LAO, TEXTS, WRONG, checksOf, each, eq, failsWith, is, ok, sleep, type Tools } from './lib.ts';

const check = checksOf('store');
const redis = checksOf('', 'edge');

/** The Redis commands that the adapters use, on a Map. */
const fakeRedis = () => {
  const data = new Map<string, { v: string; end: number }>();
  const live = (k: string) => { const e = data.get(k); if (e && e.end && Date.now() >= e.end) { data.delete(k); return undefined; } return e; };
  const run = (cmd: any[]): any => {
    const [name, ...a] = cmd.map(String) as [string, ...string[]];
    if (name === 'GET') return live(a[0]!)?.v ?? null;
    if (name === 'SET') { if (a.includes('NX') && live(a[0]!)) return null; data.set(a[0]!, { v: a[1]!, end: a[2] === 'PX' ? Date.now() + Number(a[3]) : 0 }); return 'OK'; }
    if (name === 'DEL') return data.delete(a[0]!) ? 1 : 0;
    if (name === 'INCR') { const e = live(a[0]!) ?? { v: '0', end: 0 }; e.v = String(Number(e.v) + 1); data.set(a[0]!, e); return Number(e.v); }
    if (name === 'PTTL') { const e = live(a[0]!); return !e ? -2 : e.end ? e.end - Date.now() : -1; }
    if (name === 'PEXPIRE') { const e = live(a[0]!); if (e) e.end = Date.now() + Number(a[1]); return 1; }
    if (name === 'EXISTS') return live(a[0]!) ? 1 : 0;
    if (name === 'KEYS') return [...data.keys()].filter((k) => k.startsWith(a[0]!.slice(0, -1).replace(/\\(.)/g, '$1')));
    if (name === 'SCAN') return ['0', run(['KEYS', a[a.indexOf('MATCH') + 1]])];
    if (name === 'EVAL' && /'INCR'/.test(a[0]!)) { const [, , key, ms] = a as [string, string, string, string]; const n = run(['INCR', key]); if (n === 1) run(['PEXPIRE', key, ms]); return [n, run(['PTTL', key])]; }
    if (name === 'EVAL') {
      const [script, , key, token, ms] = a as [string, string, string, string, string];
      const held = live(key)?.v;
      if (/'PX'/.test(script)) { if (held && held !== token) return 0; data.set(key, { v: token, end: Date.now() + Number(ms) }); return 1; }
      return held === token && data.delete(key) ? 1 : 0;
    }
    throw new Error(`fake redis: ${name}`);
  };
  return { data, run };
};
const sqlite = async (t: Tools, path = ':memory:'): Promise<any> => {
  const name = t.runtime === 'bun' ? 'bun:sqlite' : 'node:sqlite';
  const m = await import(name);
  const db = new (m.Database ?? m.DatabaseSync)(path);
  t.cleanup(() => { try { db.close(); } catch {} });
  return db;
};
/** A D1 binding over SQLite. */
const d1 = async (t: Tools) => {
  const db = await sqlite(t);
  return { prepare: (sql: string) => ({ bind: (...p: any[]) => { const s = db.prepare(sql); return { first: async () => s.get(...p) ?? null, run: async () => s.run(...p), all: async () => ({ results: s.all(...p) }) }; } }) };
};
const kv = () => {
  const data = new Map<string, string>(); const ttl: any[] = [];
  return { data, ttl, get: async (k: string, type?: string) => { const v = data.get(k); return v === undefined ? null : type === 'json' ? JSON.parse(v) : v; }, put: async (k: string, v: string, o?: any) => { data.set(k, v); ttl.push(o?.expirationTtl); }, delete: async (k: string) => { data.delete(k); } };
};
const upstash = (over: any = {}) => {
  const fake = fakeRedis(); const asked: any[] = [];
  const fetchImpl = async (url: any, init: any) => { asked.push([String(url), new Headers(init.headers).get('authorization')]); return Response.json({ result: fake.run(JSON.parse(init.body)) }); };
  return { fake, asked, options: { url: 'https://redis.test/', token: 'T', fetchImpl, ...over } };
};
/** A client like that of `node-redis`. */
const client = (fake = fakeRedis()) => ({ closed: 0, sendCommand: async (cmd: any[]) => fake.run(cmd), async close() { this.closed++; } });
const STORES: Record<string, (t: Tools) => Promise<any>> = {
  memoryStore: async (t) => t.lib.memoryStore(),
  sqliteStore: async (t) => t.lib.sqliteStore(await sqlite(t)),
  d1Store: async (t) => t.lib.d1Store(await d1(t)),
  upstashStore: async (t) => t.lib.upstashStore(upstash().options),
  redisClientStore: async (t) => t.lib.redisClientStore(client()),
  kvStore: async (t) => t.lib.kvStore(kv())
};
for (const [name, make] of Object.entries(STORES)) {
  const full = name !== 'kvStore';
  const closes = ['memoryStore', 'sqliteStore', 'redisClientStore'].includes(name);
  check({ covers: [name, `${name}().{get,set,del,incr${full ? ',lock,unlock,keys' : ''}${closes ? ',close' : ''}}()`, ...(full ? [] : [`${name}().atomic`])], kind: 'basic', name: `${name}: values, time to live, counters${full ? ', keys, locks' : ''}` }, async (t) => {
    const s = await make(t);
    for (const v of [LAO, 0, false, ...(full ? [null] : []), { a: [EMOJI] }, '5', 'null']) { await s.set('k', v); eq(await s.get('k'), v); }
    is(await s.get('none'), undefined);
    await s.del('k');
    await s.del('none');
    is(await s.get('k'), undefined);
    const one = await s.incr('n', 500);
    const two = await s.incr('n', 5000);
    eq([one.count, two.count], [1, 2]);
    ok(Math.abs(one.resetAt - Date.now() - 500) < 60 && Math.abs(two.resetAt - one.resetAt) < 60, 'the window starts with the first count');
    if (!full) { is(s.atomic, false); return; }
    await s.set('t', 1, 25);
    await s.incr('m', 25);
    is(await s.get('t'), 1);
    await sleep(45);
    eq([await s.get('t'), (await s.incr('m', 25)).count], [undefined, 1]);
    for (const k of ['p:1', 'p:2', 'P:3', 'p%', 'p_x']) await s.set(k, 1);
    eq([(await s.keys('p:')).sort(), (await s.keys('p%')), (await s.keys('p_'))], [['p:1', 'p:2'], ['p%'], ['p_x']]);
    ok((await s.keys()).includes('P:3'));
    eq([await s.lock('l', 'a', 40), await s.lock('l', 'b', 40), await s.lock('l', 'a', 40)], [true, false, true]);
    await s.unlock('l', 'b');
    is(await s.lock('l', 'b', 40), false);
    await s.unlock('l', 'a');
    is(await s.lock('l', 'b', 20), true);
    await sleep(35);
    is(await s.lock('l', 'a', 20), true);
    if (closes) await s.close();
  });
  check({ covers: [name, `${name}().{get,set,del,incr${full ? ',lock,unlock,keys' : ''}}()`], kind: 'wrong-input', name: `${name}: any key and text, value without JSON` }, async (t) => {
    const s = await make(t);
    await each(TEXTS.filter((k) => !(k.includes('\0') || k === '\ud800')), async (k) => {
      await s.set(k, k); is(await s.get(k), k);
      if (full) ok((await s.keys(k)).includes(k), 'keys(prefix) finds it');
      await s.del(k); is(await s.get(k), undefined);
    });
    await s.set('u', undefined);
    ok([undefined, null].includes(await s.get('u')));
    const loop: any = {}; loop.loop = loop;
    if (name !== 'memoryStore') await failsWith(() => s.set('c', loop), /./);
    for (const ttl of [0, -5, NaN]) { await s.set('t', 1, ttl); is(await s.get('t'), 1); }
  });
}
check({ covers: ['memoryStore.maxEntries', 'memoryStore'], kind: 'basic', name: 'drops the entry that was not used for the longest time' }, async (t) => {
  const s = t.lib.memoryStore({ maxEntries: 2 });
  await s.set('a', 1); await s.set('b', 2); await s.get('a'); await s.set('c', 3);
  eq((await s.keys()).sort(), ['a', 'c']);
});
check({ covers: ['memoryStore.maxEntries', '{sqliteStore,d1Store}.tableName'], kind: 'wrong-input', name: 'a strange limit keeps the store usable; a table name cannot carry SQL' }, async (t) => {
  await each([NaN, 'x'], (maxEntries: any) => failsWith(() => t.lib.memoryStore({ maxEntries }), /not a number/));
  await each([0, -1, null, undefined], async (maxEntries: any) => { const s = t.lib.memoryStore({ maxEntries }); await s.set('a', 1); await s.set('b', 2); is(await s.get('b'), 2); });
  const db = await sqlite(t); const binding = await d1(t);
  await each(['', 'a b', 'x"; DROP TABLE y; --', '1a', LAO, 'a'.repeat(65)], async (tableName) => { await failsWith(() => t.lib.sqliteStore(db, { tableName }), /tableName/); await failsWith(() => t.lib.d1Store(binding, { tableName }), /tableName/); });
});
check({ covers: ['{sqliteStore,d1Store}.tableName', '{kvStore,upstashStore}.prefix', 'upstashStore.{url,token,fetchImpl}'], kind: 'basic', name: 'table, prefix, address and token are used' }, async (t) => {
  const db = await sqlite(t);
  await t.lib.sqliteStore(db, { tableName: 'mine' }).set('a', 1);
  is(db.prepare('SELECT k FROM mine').get().k, 'a');
  const binding = await d1(t);
  await t.lib.d1Store(binding, { tableName: 'mine' }).set('a', 1);
  is((await binding.prepare('SELECT k FROM mine').bind().first()).k, 'a');
  const space = kv();
  await t.lib.kvStore(space, { prefix: 'p:' }).set('a', 1, 5000);
  eq([[...space.data.keys()], space.ttl], [['p:a'], [60]]);
  const u = upstash({ prefix: 'q:' });
  await t.lib.upstashStore(u.options).set('a', 1);
  eq([[...u.fake.data.keys()], u.asked], [['q:a'], [['https://redis.test', 'Bearer T']]]);
});
check({ covers: ['redisClientStore', 'redisClientStore.prefix', 'redisClientStore().close()'], kind: 'basic', name: 'the prefix is used, and close() closes the client once' }, async (t) => {
  const fake = fakeRedis();
  const c = client(fake);
  const s = t.lib.redisClientStore(c, { prefix: 'mine:' });
  await s.set('a', 1);
  await t.lib.redisClientStore(client(fake)).set('a', 2);
  eq([[...fake.data.keys()], await s.keys()], [['mine:a', 'bare:a'], ['a']]);
  await s.close(); await s.close();
  is(c.closed, 1);
});
check({ covers: ['redisClientStore'], kind: 'wrong-input', name: 'something that is no client is an error, and so is a client that fails' }, async (t) => {
  await each([null, undefined, {}, { get() {} }], (c: any) => failsWith(() => t.lib.redisClientStore(c), /Redis client/));
  await failsWith(() => t.lib.redisClientStore({ sendCommand: async () => { throw new Error('down'); } }).incr('a', 1), /down/);
});
check({ covers: ['upstashStore', 'upstashStore.{url,token,prefix,fetchImpl}', 'kvStore.prefix'], kind: 'wrong-input', name: 'an answer that is an error or not JSON is an error, not a value' }, async (t) => {
  for (const fetchImpl of [async () => new Response('no', { status: 500 }), async () => Response.json({ error: 'WRONGTYPE' }), async () => new Response('<html>'), async () => { throw new Error('down'); }]) {
    await failsWith(() => t.lib.upstashStore({ url: 'https://x.test', token: '', fetchImpl }).get('a'), /./);
  }
  await each([undefined, null], (url: any) => failsWith(() => t.lib.upstashStore({ url, token: 't' }), /./));
});
check({ covers: ['{memoryStore,sqliteStore,d1Store,upstashStore,redisClientStore}().atomic'], kind: 'basic', name: 'only a store without atomic steps says so' }, async (t) => {
  for (const [name, make] of Object.entries(STORES)) is((await make(t)).atomic === false, name === 'kvStore');
});
check({ covers: ['toRateLimitStore', 'toRateLimitStore().increment()', 'toCacheStore', 'toCacheStore().{match,put}()', 'toIdempotencyStore', 'toIdempotencyStore().{get,set,acquire,acquireToken,release}()'], kind: 'basic', name: 'a store behind each middleware' }, async (t) => {
  const { memoryStore, toRateLimitStore, toCacheStore, toIdempotencyStore } = t.lib;
  const base = memoryStore();
  const rl = toRateLimitStore(base);
  eq([(await rl.increment('k', 1000)).count, (await rl.increment('k', 1000)).count, (await rl.increment('z', 1000)).count], [1, 2, 1]);
  const c = toCacheStore(base, 60);
  is(await c.match('http://x.test/a'), undefined);
  const bytes = new Uint8Array([0, 255, 13, 10]);
  await c.put(new Request('http://x.test/a'), new Response(bytes, { status: 203, headers: { 'x-a': '1', 'content-type': 'image/png' } }));
  const hit = await c.match('http://x.test/a');
  eq([hit.status, hit.headers.get('x-a'), hit.headers.get('content-type'), new Uint8Array(await hit.arrayBuffer())], [203, '1', 'image/png', bytes]);
  await sleep(80);
  is(await c.match('http://x.test/a'), undefined);
  await idempotent(toIdempotencyStore(base));
});
const idempotent = async (s: any) => {
  const entry = { status: 201, rawBody: new Uint8Array([0, 200, 10]).buffer, contentType: 'x/y', headers: { location: '/1' }, expiresAt: Date.now() + 5000, cookieTag: 'c', bodyHash: 'b' };
  is(await s.get('k'), undefined);
  await s.set('k', entry, 5000);
  const back = await s.get('k');
  eq([back.status, new Uint8Array(back.rawBody), back.contentType, back.headers, back.cookieTag, back.bodyHash], [201, new Uint8Array([0, 200, 10]), 'x/y', { location: '/1' }, 'c', 'b']);
  await s.set('j', { status: 200, body: { a: LAO }, expiresAt: Date.now() + 5000 }, 5000);
  const plain = await s.get('j');
  eq(plain.body ?? JSON.parse(new TextDecoder().decode(plain.rawBody)), { a: LAO });
  eq([await s.acquire('l', 1000), await s.acquire('l', 1000)], [true, false]);
  await s.release('l');
  const token = await s.acquireToken('l', 1000);
  ok(typeof token === 'string' && token);
  is(await s.acquireToken('l', 1000), null);
  await s.release('l', 'not the token');
  is(await s.acquireToken('l', 1000), null);
  await s.release('l', token);
  ok(await s.acquireToken('l', 1000));
};
check({ covers: ['toCacheStore', 'toRateLimitStore', 'toIdempotencyStore', 'toCacheStore().{match,put}()', 'toIdempotencyStore().{acquire,acquireToken}()'], kind: 'wrong-input', name: 'damaged entries are a miss or an error; a store without atomic steps cannot lock' }, async (t) => {
  const { kvStore, memoryStore, toIdempotencyStore, toCacheStore } = t.lib;
  await failsWith(async () => { await toIdempotencyStore(kvStore(kv())).acquireToken('k', 100); }, /atomic|lock/i);
  const base = memoryStore();
  const c = toCacheStore(base, 1000);
  await c.put('http://x.test/', new Response('x'));
  for (const k of await base.keys()) await each([null, 5, 'x', {}, { status: 'x' }], async (v) => { await base.set(k, v); let r: any; try { r = await c.match('http://x.test/'); } catch (e) { ok(e instanceof Error); return; } ok(r === undefined || r instanceof Response); });
});

// ── redisStore of the main module, both client styles ───────────────────────
const redisClients = () => {
  const [a, b] = [fakeRedis(), fakeRedis()];
  const io: any = {};
  for (const n of ['GET', 'SET', 'DEL', 'INCR', 'PTTL', 'PEXPIRE', 'EXISTS']) io[n.toLowerCase()] = async (...x: any[]) => b.run([n, ...x]);
  io.eval = async (...x: any[]) => b.run(['EVAL', ...x]);
  return [{ client: { send: async (n: string, x: any[]) => a.run([n, ...x]) }, data: a.data }, { client: io, data: b.data }];
};
redis({ covers: ['redisStore', 'redisStore.prefix', 'redisStore().{increment,get,set,acquire,acquireToken,release,revoke,isRevoked}()'], kind: 'basic', name: 'works with the Bun and the ioredis client style' }, async (t) => {
  for (const { client, data } of redisClients()) {
    const s = t.lib.redisStore(client, { prefix: 'mine:' });
    const one = await s.increment('k', 900);
    eq([one.count, (await s.increment('k', 900)).count], [1, 2]);
    ok(Math.abs(one.resetAt - Date.now() - 900) < 60);
    await idempotent(s);
    is(await s.isRevoked('t'), false);
    await s.revoke('t', 30);
    is(await s.isRevoked('t'), true);
    await sleep(50);
    is(await s.isRevoked('t'), false);
    ok([...data.keys()].every((k) => k.startsWith('mine:')));
    await t.lib.redisStore(client).increment('d', 100);
    ok([...data.keys()].some((k) => k.startsWith('barejs:')));
  }
});
redis({ covers: ['redisStore', 'redisStore.prefix', 'redisStore().{increment,get,set,acquire,release,revoke,isRevoked}()'], kind: 'wrong-input', name: 'damaged entries are a miss, any key stays apart, a client that fails is an error' }, async (t) => {
  for (const { client, data } of redisClients()) {
    const s = t.lib.redisStore(client);
    await s.set('k', { status: 200, body: 1, expiresAt: 1 }, 1000);
    for (const e of data.values()) e.v = '{broken';
    is(await s.get('k'), undefined);
    await each(TEXTS, async (k) => { is((await s.increment(k, 1000)).count, 1); is(await s.isRevoked(k), false); await s.release(k); });
  }
  const down = t.lib.redisStore({ send: async () => { throw new Error('down'); } });
  for (const f of [() => down.increment('a', 1), () => down.isRevoked('a'), () => down.acquireToken('a')]) await failsWith(f, /down/);
  await each(WRONG.filter((v) => v == null), (v) => failsWith(async () => t.lib.redisStore(v).get('a'), /./));
});
check({ covers: ['memoryStore.maxKnownKeys'], kind: 'basic', name: 'idempotency() on a memoryStore() refuses new keys when the known ones are full' }, async (t) => {
  const main = await t.load('');
  const warn = console.warn;
  console.warn = () => {};
  t.cleanup(() => { console.warn = warn; });
  const app = new main.BareJS().use(main.idempotency({ store: t.lib.toIdempotencyStore(t.lib.memoryStore({ maxKnownKeys: 4 })) })).post('/', () => 'x');
  const pay = async (key: string) => (await app.request('/', { method: 'POST', headers: { 'idempotency-key': key } })).status;
  eq([await pay('a'), await pay('b'), await pay('c'), await pay('a')], [200, 200, 503, 200]);
});
