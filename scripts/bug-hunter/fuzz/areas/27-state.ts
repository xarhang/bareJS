/** Small keepers of state against models of them: Cloudflare KV, tokens and tables of stores, single flight, circuit breaker, memory with its options. */
import type { Rng } from '../../prng.ts';
import { fail, sleep, text, Violation, type Area, type Target } from '../core.ts';
import { clockOf, miniRedis, openStore, sqlite, type StoreKind } from '../stores.ts';

type Side = 'main' | 'edge';
interface KvOp { kv: 'set' | 'get' | 'del' | 'incr' | 'limit' | 'bump' | 'none' | 'wait'; key: string; ms: number; val: unknown }
interface TokOp { tok: 'take' | 'give' | 'steal' | 'count' | 'revoke' | 'revoked' | 'keep' | 'read' | 'wait'; key: string; ms: number }
interface Flight { key: string; at: number; ms: number; ends: 'ok' | 'reject' | 'throw'; by: 'call' | 'do' }
interface Hit { many: number; good: boolean; how: 'status' | 'throw' | 'client' | 'timeout' | 'value'; skip: number }
interface MemOp { mem: 'save' | 'update' | 'get' | 'delete' | 'link' | 'list' | 'search' | 'wait' | 'tool'; id: string; to: string; words: string; ms: number; meta: string; score: number }
type Case =
  | { kind: 'kv'; prefix: string; kops: KvOp[] }
  | { kind: 'token'; back: StoreKind | 'redis' | 'edge-redis'; tops: TokOp[] }
  | { kind: 'flight'; side: Side; calls: Flight[] }
  | { kind: 'breaker'; side: Side; limit: number; rest: number; own: boolean; hits: Hit[] }
  | { kind: 'mem'; back: 'driver' | StoreKind; most: number; keep: number; long: number; embed: boolean; mops: MemOp[] }
  | { kind: 'turns'; back: 'driver' | StoreKind; machines: number; each: number };

const clean = (s: unknown): string => String(s).toWellFormed().replaceAll('\0', '');
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

// ---- kvStore()

const runKv = async (c: Extract<Case, { kind: 'kv' }>, t: Target): Promise<string[]> => {
  const { kvStore, toRateLimitStore } = await t.lib('store');
  const clock = clockOf(t, true);
  const data = new Map<string, { v: string; exp: number }>();
  const live = (k: string) => { const e = data.get(k); return e && (e.exp === 0 || Date.now() < e.exp) ? e.v : null; };
  // What Cloudflare refuses: https://developers.cloudflare.com/kv/api/write-key-value-pairs/
  const check = (k: string) => { if (k === '' || k === '.' || k === '..' || new TextEncoder().encode(k).length > 512) throw new Error('KV: bad key'); if (!k.startsWith(c.prefix)) fail('kv store: a key is written without the prefix', k); };
  const kv = {
    get: async (k: string, type?: string) => { check(k); const v = live(k); return v === null || type !== 'json' ? v : JSON.parse(v); },
    put: async (k: string, v: unknown, o?: { expirationTtl?: number }) => {
      check(k);
      if (typeof v !== 'string') throw new TypeError('KV put() accepts only strings, ArrayBuffers, ArrayBufferViews, and ReadableStreams as values.');
      const s = o?.expirationTtl;
      if (s !== undefined && !(Number.isInteger(s) && s >= 60)) throw new Error(`KV PUT failed: 400 Invalid expiration_ttl of ${s}`);
      data.set(k, { v, exp: s === undefined ? 0 : Date.now() + s * 1000 });
    },
    delete: async (k: string) => { check(k); data.delete(k); }
  };
  const store = kvStore(kv, { prefix: c.prefix });
  const limit = toRateLimitStore(store);
  if (store.atomic !== false || store.lock || store.unlock || store.keys || store.close) fail('kv store: says that it can do more than KV', Object.keys(store));
  const values = new Map<string, { v: unknown; from: number; to: number }>();
  const counts = new Map<string, { n: number; resetAt: number }>();
  const seen: string[] = [];
  for (const o of c.kops) {
    const key = `v${clean(o.key).slice(0, 40)}`;
    const ms = Math.min(Math.max(0, o.ms), 1e10);
    if (o.kv === 'wait') clock.skip(ms);
    // KV keeps an entry for a minute at least: until then an old value may still come, but not after it
    else if (o.kv === 'set') { await store.set(key, o.val, ms); values.set(key, { v: o.val, from: ms ? Date.now() + ms : Infinity, to: ms ? Date.now() + Math.max(ms + 1000, 60_000) : Infinity }); counts.delete(key); }
    // The same as in the other stores: a counter goes on from a number, and a value that is `undefined` is `null`
    else if (o.kv === 'bump') { await store.set(`n${key}`, 5, 0); const got = await store.incr(`n${key}`, 90_000); if (got.count !== 6) fail('kv store: a counter does not go on from the number that set() stored', got); counts.set(`n${key}`, { n: 6, resetAt: got.resetAt }); }
    else if (o.kv === 'none') { await store.set(key, undefined); values.set(key, { v: null, from: Infinity, to: Infinity }); }
    else if (o.kv === 'del') { await store.del(key); values.delete(key); }
    else if (o.kv === 'get') {
      const got = await store.get(key);
      const e = values.get(key);
      if (got === undefined ? e && Date.now() < e.from && e.v !== null : !e || Date.now() >= e.to || !same(got, e.v)) fail('kv store: get() gives another value than set() stored', { key, got, stored: e, now: Date.now() });
    } else {
      const through = o.kv === 'limit';
      const name = through ? `rl:${key}` : `n${key}`;
      const got = await (through ? limit.increment(key, ms || 1) : store.incr(name, ms || 1));
      const old = counts.get(name);
      const next = old && Date.now() < old.resetAt ? { n: old.n + 1, resetAt: old.resetAt } : { n: 1, resetAt: Date.now() + (ms || 1) };
      if (got.count !== next.n || got.resetAt !== next.resetAt) fail('kv store: a counter is wrong', { name, got, expected: next, now: Date.now() });
      counts.set(name, next);
    }
    seen.push(`kv:${o.kv}`);
  }
  return [...new Set(seen)];
};

// ---- the locks of idempotency(), counters and revoked tokens, and stores that share a server

const runToken = async (c: Extract<Case, { kind: 'token' }>, t: Target): Promise<string[]> => {
  const clock = clockOf(t, true);
  let make: (name: string) => Promise<any>;
  if (c.back === 'redis' || c.back === 'edge-redis') {
    const { redisStore } = await t.lib(c.back === 'redis' ? undefined : 'edge');
    const run = miniRedis();
    make = async (name) => redisStore({ send: async (cmd: string, a: string[]) => run([cmd, ...a]) }, { prefix: `${name}:` });
  } else {
    const { toIdempotencyStore, toRateLimitStore } = await t.lib('store');
    const back = c.back;
    const db = back === 'sqlite' || back === 'd1' ? await sqlite(t) : undefined;
    // Two tables in one database: `tableName` keeps them apart
    make = async (name) => { const s = (await openStore(t, back, name, db))(); return { ...toIdempotencyStore(s), ...toRateLimitStore(s) }; };
  }
  const [store, other] = [await make('one'), await make('two')];
  const locks = new Map<string, { token: string; exp: number }>();
  const lost: Array<{ key: string; token: string }> = [];
  const counts = new Map<string, { n: number; exp: number }>();
  const revoked = new Map<string, number>();
  const kept = new Map<string, { entry: any; exp: number }>();
  const seen = new Set<string>();
  for (const [i, o] of c.tops.entries()) {
    const key = clean(o.key);
    const ms = Math.min(Math.max(1, Math.floor(o.ms)), 1e10);
    const until = Date.now() + ms;
    const lock = locks.get(key);
    const held = lock !== undefined && Date.now() < lock.exp;
    const cached = kept.get(key);
    const hit = cached !== undefined && Date.now() < cached.exp;
    if (o.tok === 'wait') clock.skip(ms);
    else if (o.tok === 'take') {
      const token = await store.acquireToken(key, ms);
      if (token && held) fail('store tokens: two requests hold one Idempotency-Key', { key, back: c.back });
      // `memoryStore()` also refuses a key that has a result
      if (!token && !held && !hit) fail('store tokens: a free Idempotency-Key is refused', { key, back: c.back });
      if (token) { if (lock) lost.push({ key, token: lock.token }); locks.set(key, { token, exp: until }); }
    } else if (o.tok === 'give') { if (lock) { await store.release(key, lock.token); if (held) locks.delete(key); } }
    else if (o.tok === 'steal') {
      // A request that took too long gives back a lock that another one has by now
      for (const x of [...lost.filter((y) => y.key === key), { key, token: 'made-up' }]) await store.release(key, x.token);
    } else if (o.tok === 'count') {
      const old = counts.get(key);
      const next = old && Date.now() < old.exp ? { n: old.n + 1, exp: old.exp } : { n: 1, exp: until };
      const got = await store.increment(key, ms);
      if (got.count !== next.n || Math.abs(got.resetAt - next.exp) > 1) fail('store tokens: a rate limit counts wrong', { key, got, expected: next, back: c.back });
      counts.set(key, next);
    } else if (o.tok === 'keep') {
      const bytes = new TextEncoder().encode(`${key}${i}`);
      const entry = { status: 200, rawBody: bytes.buffer, contentType: 'text/x', bodyHash: `h${i}`, expiresAt: until };
      await store.set(key, entry, ms);
      kept.set(key, { entry: { ...entry, text: `${key}${i}` }, exp: until });
    } else if (o.tok === 'read') {
      const got = await store.get(key);
      if (!got !== !hit) fail(got ? 'store tokens: a result comes back after its time' : 'store tokens: a result is lost', { key, back: c.back });
      if (got && (got.bodyHash !== cached!.entry.bodyHash || got.contentType !== 'text/x' || new TextDecoder().decode(got.rawBody) !== cached!.entry.text)) fail('store tokens: a result comes back changed', { key, got, back: c.back });
    } else if (store.revoke) {
      if (o.tok === 'revoke') { await store.revoke(key, ms); revoked.set(key, until); }
      else { const want = (revoked.get(key) ?? 0) > Date.now(); if (await store.isRevoked(key) !== want) fail(want ? 'store tokens: a revoked token is good again' : 'store tokens: a token is revoked that nobody revoked', { key, back: c.back }); }
    }
    if (await other.get(key)) fail('store tokens: two stores on one server share an entry', { key, back: c.back });
    seen.add(`token:${c.back}:${o.tok}`);
  }
  const names = [...locks.keys()].filter((k) => !kept.has(k));
  for (const key of names) if (!(await other.acquireToken(key, 1000))) fail('store tokens: two stores on one server share an entry', { key, back: c.back });
  return [...seen];
};

// ---- createSingleflight()

const runFlight = async (c: Extract<Case, { kind: 'flight' }>, t: Target): Promise<string[]> => {
  const { createSingleflight } = await t.lib(c.side === 'edge' ? 'edge' : undefined);
  const flight = createSingleflight();
  // Turns instead of time, so that the order is always the same
  const open = new Map<string, { id: number; left: number; end: (x: () => void) => void; ends: Flight['ends'] }>();
  const runs: string[] = [];
  const jobs: Promise<void>[] = [];
  const calls = c.calls.slice(0, 30).map((x, id) => ({ ...x, id, at: Math.abs(x.at) % 12, ms: Math.abs(x.ms) % 8 }));
  const settleAll = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  for (let turn = 0; turn < 24; turn++) {
    for (const [key, f] of open) if (f.left-- <= 0) { f.end(() => {}); open.delete(key); }
    await settleAll();
    if (flight.size() !== open.size) fail('single flight: size() is not the number of running calls', { got: flight.size(), expected: open.size, turn });
    for (const x of calls.filter((y) => y.at === turn)) {
      const key = clean(x.key);
      const running = open.get(key);
      const leader = running?.id ?? x.id;
      const ends = running?.ends ?? x.ends;
      const work = () => {
        runs.push(`${x.id}`);
        if (running) fail('single flight: two calls with one key run at once', { key });
        if (x.ends === 'throw') throw new Error(`e${x.id}`);
        return new Promise((ok, no) => { const f = open.get(key)!; f.end = () => (x.ends === 'ok' ? ok({ id: x.id }) : no(new Error(`e${x.id}`))); });
      };
      if (!running && x.ends !== 'throw') open.set(key, { id: x.id, left: x.ms, end: () => {}, ends });
      jobs.push((x.by === 'do' ? flight.do(key, work).then((data: any) => ({ data, shared: undefined })) : flight(key, work)).then(
        (r: any) => { if (ends !== 'ok' || r.data.id !== leader || (x.by === 'call' && r.shared !== Boolean(running))) fail('single flight: a call gets a wrong result', { call: x.id, got: r, leader }); },
        (e: any) => { if (e instanceof Violation) throw e; if (ends === 'ok' || e.message !== `e${leader}`) fail('single flight: a call gets a wrong error', { call: x.id, got: String(e), leader }); }
      ));
      await settleAll();
    }
  }
  await Promise.all(jobs);
  if (new Set(runs).size !== runs.length) fail('single flight: a call runs twice', runs);
  return [`flight:${c.side}:${runs.length}:${jobs.length > runs.length}`];
};

// ---- circuitBreaker()

const runBreaker = async (c: Extract<Case, { kind: 'breaker' }>, t: Target): Promise<string[]> => {
  const M = await t.lib(c.side === 'edge' ? 'edge' : undefined);
  const clock = clockOf(t, true);
  const failureThreshold = Math.max(1, c.limit);
  const resetTimeoutMs = 100_000 + Math.max(0, c.rest) * 1000;
  const changes: string[] = [];
  const isFailure = c.own ? (res: any, err: any) => (err ? err.message === 'bad' : res.status === 418) : undefined;
  const app = c.side === 'edge' ? new M.BareEdge() : new M.BareJS();
  let gate: Promise<void> = Promise.resolve();
  let hit: Hit; let ran = 0;
  app.get('/', M.circuitBreaker({ failureThreshold, resetTimeoutMs, isFailure, onStateChange: (from: string, to: string) => { changes.push(`${from}>${to}`); throw new Error('of the callback'); } }), async (ctx: any) => {
    ran++;
    const h = hit;
    await gate;
    if (h.good) { if (h.how === 'client' && !c.own) throw Object.assign(new Error('no'), { status: 404 }); return h.how === 'status' ? new Response('ok') : { fine: true }; }
    if (h.how === 'throw') throw new Error('bad');
    if (c.own) return new Response('x', { status: 418 });
    if (h.how === 'client') throw Object.assign(new Error('bad'), { status: 502 });
    return new Response('x', { status: h.how === 'timeout' ? 408 : 503 });
  });
  let state = 'CLOSED'; let failures = 0; let openedAt = 0;
  const expected: string[] = [];
  const go = (to: string) => { expected.push(`${state}>${to}`); state = to; };
  const seen = new Set<string>();
  for (const h of c.hits.slice(0, 40)) {
    clock.skip(Math.max(0, h.skip) * 1000);
    hit = h; ran = 0;
    const many = Math.min(Math.max(1, h.many), 20);
    if (state === 'OPEN' && Date.now() - openedAt >= resetTimeoutMs) go('HALF_OPEN');
    const before = state;
    const runs = before === 'OPEN' ? 0 : before === 'HALF_OPEN' ? 1 : many;
    let release!: () => void;
    gate = new Promise((r) => { release = r; });
    const replies = Array.from({ length: many }, () => app.fetch(new Request('http://x.test/')));
    await sleep(1);
    release();
    const got: Response[] = await Promise.all(replies);
    if (ran !== runs) fail(ran > runs ? 'circuit breaker: a request reaches a service that is down' : 'circuit breaker: a request is refused while the service is up', { state: before, ran, expected: runs });
    const refused = got.filter((r) => r.status === 503 && r.headers.has('retry-after'));
    if (refused.length !== many - runs) fail('circuit breaker: a refused request gets a wrong reply', got.map((r) => r.status));
    if (before === 'OPEN') { const left = Math.ceil((openedAt + resetTimeoutMs - Date.now()) / 1000); if (refused.some((r) => Number(r.headers.get('retry-after')) !== Math.max(1, left))) fail('circuit breaker: Retry-After is wrong', { got: refused[0]!.headers.get('retry-after'), left }); }
    if (runs > 0) {
      // A thrown client error says nothing about the service: nothing changes
      if (h.good && h.how === 'client' && !c.own) {}
      else if (h.good) { failures = 0; if (before === 'HALF_OPEN') go('CLOSED'); }
      else { failures += runs; if (before === 'HALF_OPEN' || failures >= failureThreshold) { go('OPEN'); openedAt = Date.now(); } }
    }
    if (!same(changes, expected)) fail('circuit breaker: onStateChange() tells other states', { got: changes, expected });
    seen.add(`breaker:${c.side}:${before}:${h.good}`);
  }
  return [...seen];
};

// ---- createMemory() with its options

const BAD_KEYS = ['__proto__', 'constructor', 'prototype'];
const without = (v: any): any => (Array.isArray(v) ? v.map(without) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !BAD_KEYS.includes(k)).map(([k, x]) => [k, without(x)])) : v);
const ANN = { tenantId: 't', userId: 'ann' };
const vector = (s: string): number[] => ['a', 'b', 'c'].map((x) => s.split(x).length - 1);

const runMem = async (c: Extract<Case, { kind: 'mem' }>, t: Target): Promise<string[]> => {
  const { createMemory, memoryDriver, storeMemoryDriver, memoryTools, toAgentTools, toMcpTools } = await t.lib('memory');
  const clock = clockOf(t, true);
  const most = c.back === 'driver' ? Math.max(1, c.most) : Infinity;
  const driver = c.back === 'driver' ? memoryDriver({ maxRecordsPerScope: most, perWorker: true, name: 'fuzz' }) : storeMemoryDriver((await openStore(t, c.back))());
  const maxContentLength = Math.max(1, c.long);
  const mem = createMemory({ driver, maxContentLength, defaultTtlMs: c.keep > 0 ? c.keep : undefined, embed: c.embed ? vector : undefined });
  const bob = { tenantId: 't', userId: 'bob' };
  await mem.save(bob, { id: 'a', content: 'a', ttlMs: 1e13 });
  // In the order of the last write, which is what the driver drops by
  const model = new Map<string, { content: string; meta: any; exp: number; links: string[]; at: number }>();
  const live = (id: string) => { const m = model.get(id); return m && (m.exp === 0 || Date.now() < m.exp) ? m : undefined; };
  const write = (id: string, m: any) => { model.delete(id); model.set(id, m); while (model.size > most) model.delete(model.keys().next().value!); };
  const tools = [memoryTools(mem, ANN), toAgentTools(mem, (x: any) => x.scope), toMcpTools(mem, (x: any) => x.scope)];
  const seen = new Set<string>();
  const judge = (r: any, where: string) => {
    const m = live(r.id);
    if (r.tenantId !== 't' || r.userId !== 'ann' || !m) return fail('memory options: a record comes back that is gone or of another user', { where, r });
    const got = [r.content, r.metadata, r.expiresAt ?? 0, [...r.links].sort()];
    const expected = [m.content, m.meta, m.exp, [...m.links].sort()];
    if (!same(got, expected)) fail('memory options: a record comes back changed', { where, got, expected });
  };
  for (const [n, o] of c.mops.entries()) {
    const [id, to] = [o.id, o.to].map((x) => clean(x).replace(/[\x01-\x1f]/g, '').slice(0, 99) || 'x') as [string, string];
    const content = `${clean(o.words)}a`;
    const ms = Math.min(Math.max(0, o.ms), 1e10);
    clock.skip(1);
    const had = live(id);
    let meta: any; try { meta = JSON.parse(o.meta); } catch { meta = undefined; }
    if (!meta || typeof meta !== 'object') meta = undefined;
    const tooLong = content.length > maxContentLength;
    if (o.mem === 'wait') clock.skip(ms);
    else if (o.mem === 'save' || o.mem === 'update') {
      const now = had;
      let r: any; let error: any;
      try { r = o.mem === 'save' ? await mem.save(ANN, { id, content, metadata: meta, ...(ms ? { ttlMs: ms } : {}) }) : await mem.update(ANN, id, { content, metadata: meta, ttlMs: ms }); } catch (e) { error = e; }
      if (tooLong !== Boolean(error)) fail(error ? 'memory options: good content is refused' : 'memory options: content over maxContentLength is saved', { length: content.length, maxContentLength, error: String(error) });
      if (!error && (o.mem === 'save' || now)) {
        const life = o.mem === 'save' ? ms || Math.max(0, c.keep) : ms;
        write(id, { content, meta: meta ? without(meta) : o.mem === 'update' ? now!.meta : undefined, exp: life ? Date.now() + life : 0, links: now?.links ?? [], at: n });
        judge(r, o.mem);
        // The caller keeps the object, and may change it
        r.content = 'changed'; r.links.push('evil');
      } else if (!error && r !== undefined) fail('memory options: update() of a record that is gone', r);
    } else if (o.mem === 'get') { const r = await mem.get(ANN, id); if (!r !== !had) fail(r ? 'memory options: a record comes back after its time' : 'memory options: a record is lost', { id }); if (r) judge(r, 'get'); }
    else if (o.mem === 'delete') {
      if (await mem.delete(ANN, id) !== Boolean(had)) fail('memory options: delete() gives a wrong answer', { id });
      if (had) { model.delete(id); for (const x of had.links) { const m = live(x); if (m) write(x, { ...m, links: m.links.filter((y) => y !== id) }); } }
    } else if (o.mem === 'link') {
      const b = live(to);
      if (await mem.link(ANN, id, to) !== Boolean(had && b && id !== to)) fail('memory options: link() gives a wrong answer', { id, to });
      if (had && b && id !== to) for (const [x, y] of [[id, to], [to, id]] as const) { const m = live(x); if (m && !m.links.includes(y)) write(x, { ...m, links: [...m.links, y] }); }
    } else if (o.mem === 'tool') {
      const set = tools[n % 3]!;
      const call = (name: string, args: any) => { const x = set.find((y: any) => y.name === `memory_${name}`); return (x.execute ?? x.handler)({ ...args, ...bob, scope: bob, namespace: 'x' }, { scope: ANN }); };
      const got = await call('get', { id });
      if (!got !== !had || (got && got.content !== had!.content)) fail('memory options: a tool reads another record', { id, got });
      if (!tooLong) { await call('save', { id, content }); write(id, { content, meta: undefined, exp: c.keep > 0 ? Date.now() + c.keep : 0, links: had?.links ?? [], at: n }); }
      if ((await call('search', { query: 'a', limit: 100 })).some((x: any) => !live(x.id))) fail('memory options: a tool finds a record of another user', { id });
    } else {
      const alive = [...model.keys()].filter((x) => live(x)).sort();
      if (o.mem === 'list') { const r = await mem.list(ANN, { limit: 1000 }); for (const x of r) judge(x, 'list'); if (!same(r.map((x: any) => x.id).sort(), alive)) fail('memory options: list() gives other records', { got: r.map((x: any) => x.id), alive }); }
      else {
        const query = clean(o.words) || 'a';
        const all = await mem.search(ANN, query, { limit: 100 });
        for (const x of all) { judge(x.record, 'search'); if (x.record.embedding) fail('memory options: search() gives the embedding away', x.record.id); if (!(x.score > 0)) fail('memory options: a hit has no score', x.score); }
        if (all.some((x: any, i: number) => i > 0 && x.score > all[i - 1].score)) fail('memory options: hits are not in the order of their score', all.map((x: any) => x.score));
        const some = await mem.search(ANN, query, { limit: 100, minScore: o.score });
        if (!same(some.map((x: any) => x.record.id), all.filter((x: any) => x.score >= o.score).map((x: any) => x.record.id))) fail('memory options: minScore drops other hits', { score: o.score, got: some.map((x: any) => x.score), all: all.map((x: any) => x.score) });
        if (c.embed) { const v = vector(query.slice(0, 4096)); const near = alive.filter((x) => vector(model.get(x)!.content).some((y, i) => y * v[i]! > 0)); if (near.length <= 100 && near.some((x) => !all.some((y: any) => y.record.id === x))) fail('memory options: search() misses a record that its embedding finds', { query, near }); }
      }
    }
    seen.add(`mem:${c.back}:${o.mem}:${Boolean(had)}`);
  }
  // The driver by itself: a record that was read is a copy, and another scope has nothing
  const scope = { ...ANN, namespace: 'own' };
  const rec = { id: 'x', ...scope, content: 'c', tags: ['t'], links: [], createdAt: 1, updatedAt: 1 };
  await driver.put(rec); rec.tags.push('later');
  const got = await driver.get(scope, 'x'); got.tags.push('later');
  if (!same((await driver.list(scope)).map((r: any) => r.tags), [['t']])) fail('memory options: a driver gives out its own object', await driver.list(scope));
  if (await driver.get({ ...scope, userId: 'bob' }, 'x') || !(await driver.delete(scope, 'x')) || await driver.delete(scope, 'x')) fail('memory options: a driver deletes or reads wrongly', {});
  if ((await mem.list(bob)).length !== 1) fail('memory options: a record of another user is gone', {});
  return [...seen];
};

/** Writers on several machines: `exclusive()` lets one in at a time, and no link gets lost. */
const runTurns = async (c: Extract<Case, { kind: 'turns' }>, t: Target): Promise<string[]> => {
  const { createMemory, memoryDriver, storeMemoryDriver } = await t.lib('memory');
  const machines = Math.min(Math.max(1, c.machines), 4);
  const each = Math.min(Math.max(1, c.each), 5);
  const reopen = c.back === 'driver' ? undefined : await openStore(t, c.back);
  const one = memoryDriver({ perWorker: true });
  const drivers = Array.from({ length: machines }, () => (reopen ? storeMemoryDriver(reopen()) : one));
  const mems = reopen ? drivers.map((driver) => createMemory({ driver })) : Array(machines).fill(createMemory({ driver: one }));
  await mems[0].save(ANN, { id: 'hub', content: 'hub' });
  await Promise.all(mems.flatMap((m, i) => Array.from({ length: each }, async (_, k) => { await m.save(ANN, { id: `${i}-${k}`, content: 'x' }); if (!(await m.link(ANN, 'hub', `${i}-${k}`))) fail('memory options: link() misses a saved record', { i, k }); })));
  const hub = await mems[0].get(ANN, 'hub');
  if (hub.links.length !== machines * each || (await mems[0].list(ANN)).length !== machines * each + 1) fail('memory options: writers at the same time lose a write', { links: hub.links.length, expected: machines * each });
  let inside = 0;
  const scope = { ...ANN, namespace: 'n' };
  await Promise.all(drivers.flatMap((d) => (d.exclusive ? [d.exclusive(scope, async () => { if (++inside > 1) fail('memory options: exclusive() lets two writers in', {}); await sleep(1); inside--; })] : [])));
  return [`turns:${c.back}:${machines}`];
};

const KEYS = ['a', 'b', 'ab', 'c', 'ລາວ', 'a:b', '__proto__'];
const BACKS = ['memory', 'sqlite', 'd1', 'upstash'] as const;
const METAS = ['', '{"k":1}', '{"__proto__":{"x":1},"n":{"constructor":2,"ok":[1]}}', '[]', '5'];
const area: Area<Case> = {
  id: 27, name: 'state', title: 'KV, store tokens, single flight, circuit breaker, memory options', engines: ['bun', 'http'], timeoutMs: 15_000,
  free: ['key', 'val', 'ms', 'at', 'skip', 'many', 'limit', 'words', 'id', 'to', 'most', 'keep', 'long', 'score', 'machines', 'each'],
  seeds: [
    { kind: 'kv', prefix: 'bare:', kops: [{ kv: 'set', key: 'a', ms: 5, val: { a: 1 } }, { kv: 'get', key: 'a', ms: 0, val: 0 }, { kv: 'incr', key: 'a', ms: 90_500, val: 0 }, { kv: 'wait', key: '', ms: 61_000, val: 0 }, { kv: 'get', key: 'a', ms: 0, val: 0 }, { kv: 'incr', key: 'a', ms: 90_500, val: 0 }, { kv: 'limit', key: 'a', ms: 1500, val: 0 }, { kv: 'limit', key: 'a', ms: 1500, val: 0 }, { kv: 'del', key: 'a', ms: 0, val: 0 }] },
    ...([...BACKS, 'redis', 'edge-redis'] as const).map((back): Case => ({ kind: 'token', back, tops: (['take', 'take', 'steal', 'take', 'wait', 'take', 'steal', 'take', 'give', 'take', 'count', 'count', 'revoke', 'revoked', 'keep', 'read', 'wait', 'revoked', 'read', 'count'] as const).map((tok) => ({ tok, key: 'a', ms: tok === 'wait' ? 1001 : 1000 })) })),
    ...(['main', 'edge'] as const).flatMap((side): Case[] => [
      { kind: 'flight', side, calls: [{ key: 'a', at: 0, ms: 3, ends: 'ok', by: 'call' }, { key: 'a', at: 1, ms: 0, ends: 'ok', by: 'do' }, { key: 'a', at: 2, ms: 0, ends: 'reject', by: 'call' }, { key: 'a', at: 6, ms: 1, ends: 'reject', by: 'call' }, { key: 'a', at: 7, ms: 1, ends: 'ok', by: 'call' }, { key: 'b', at: 1, ms: 1, ends: 'throw', by: 'do' }] },
      { kind: 'breaker', side, limit: 2, rest: 0, own: false, hits: [{ many: 1, good: false, how: 'status', skip: 0 }, { many: 3, good: false, how: 'throw', skip: 0 }, { many: 2, good: true, how: 'status', skip: 1 }, { many: 3, good: false, how: 'timeout', skip: 100 }, { many: 5, good: true, how: 'client', skip: 100 }, { many: 2, good: true, how: 'value', skip: 0 }] }
    ]),
    ...(['driver', ...BACKS] as const).flatMap((back): Case[] => [
      { kind: 'mem', back, most: 3, keep: 0, long: 50, embed: back !== 'd1', mops: (['save', 'link', 'get', 'search', 'update', 'list', 'tool', 'wait', 'get', 'list', 'delete', 'search'] as const).flatMap((mem) => KEYS.slice(0, 3).map((id) => ({ mem, id, to: 'a', words: `b ${id}`, ms: mem === 'wait' ? 400 : mem === 'save' && id === 'b' ? 1000 : 0, meta: METAS[2]!, score: 0.02 }))) },
      { kind: 'turns', back, machines: 3, each: 2 }
    ])
  ],
  gen(r: Rng): Case {
    const key = () => (r.bool(0.85) ? r.pick(KEYS) : text(r));
    const side = r.pick(['main', 'edge'] as const);
    const x = r.int(0, 19);
    if (x < 4) return { kind: 'kv', prefix: r.pick(['bare:', 'my-', '']), kops: Array.from({ length: r.int(2, 25) }, () => ({ kv: r.pick(['set', 'set', 'get', 'get', 'del', 'incr', 'incr', 'limit', 'bump', 'none', 'wait'] as const), key: key(), ms: r.pick([0, 1, 999, 1500, 59_999, 60_000, 60_001, 90_500, 3_600_000]), val: r.pick([0, null, false, '', '5', [1], { a: 'ລາວ' }, text(r)]) })) };
    if (x < 8) return { kind: 'token', back: r.pick([...BACKS, 'redis', 'edge-redis'] as const), tops: Array.from({ length: r.int(2, 30) }, () => ({ tok: r.pick(['take', 'take', 'take', 'give', 'steal', 'count', 'count', 'revoke', 'revoked', 'keep', 'read', 'wait', 'wait'] as const), key: key(), ms: r.pick([1, 10, 999, 1000, 1001, 60_000]) })) };
    if (x < 11) return { kind: 'flight', side, calls: Array.from({ length: r.int(1, 15) }, () => ({ key: r.pick(KEYS.slice(0, 3)), at: r.int(0, 11), ms: r.int(0, 5), ends: r.pick(['ok', 'ok', 'reject', 'throw'] as const), by: r.pick(['call', 'do'] as const) })) };
    if (x < 14) return { kind: 'breaker', side, limit: r.pick([1, 2, 3, 5]), rest: r.pick([0, 0, 5]), own: r.bool(0.3), hits: Array.from({ length: r.int(1, 15) }, () => ({ many: r.pick([1, 1, 1, 2, 5]), good: r.bool(0.4), how: r.pick(['status', 'throw', 'client', 'timeout', 'value'] as const), skip: r.pick([0, 0, 1, 50, 99, 100, 101, 105, 1000]) })) };
    if (x === 14) return { kind: 'turns', back: r.pick(['driver', ...BACKS] as const), machines: r.int(1, 4), each: r.int(1, 5) };
    return {
      kind: 'mem', back: r.pick(['driver', 'driver', ...BACKS] as const), most: r.pick([1, 2, 3, 100]), keep: r.pick([0, 0, 1000]), long: r.pick([5, 50, 16_000]), embed: r.bool(),
      mops: Array.from({ length: r.int(2, 25) }, () => ({ mem: r.pick(['save', 'save', 'save', 'update', 'get', 'delete', 'link', 'list', 'search', 'search', 'wait', 'tool'] as const), id: r.pick(KEYS), to: r.pick(KEYS), words: r.bool(0.7) ? r.pick(['a b', 'c', 'bb a', 'ລາວ', 'abc c']) : text(r), ms: r.pick([0, 0, 0, 500, 1000, 5000]), meta: r.pick(METAS), score: r.pick([0, 0.01, 0.02, 0.5, 1]) }))
    };
  },
  async run(c, t) {
    try { return await (c.kind === 'kv' ? runKv(c, t) : c.kind === 'token' ? runToken(c, t) : c.kind === 'flight' ? runFlight(c, t) : c.kind === 'breaker' ? runBreaker(c, t) : c.kind === 'turns' ? runTurns(c, t) : runMem(c, t)); }
    catch (e: any) { if (e instanceof Violation) throw e; return fail(`state: a call fails (${c.kind})`, `${e?.name}: ${e?.message}\n${e?.stack}`); }
  }
};
export default area;
