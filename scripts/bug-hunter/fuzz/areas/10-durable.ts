/** Stores, idempotency(), queue, workflow, memory, cron and shutdown, compared with simple models. A "crash" is a store that stops answering its process. */
import type { Rng } from '../../prng.ts';
import { fail, sleep, text, type Area, type Target } from '../core.ts';
import { exchange, headerSafe, rawRequest } from '../net.ts';

type StoreKind = 'memory' | 'sqlite' | 'd1' | 'upstash';
/** One store call goes wrong: before or after it took effect. `crash` ends the process there. */
interface Fault { at: number; after: boolean; crash: boolean }
interface StoreOp { op: 'set' | 'get' | 'del' | 'incr' | 'bump' | 'lock' | 'unlock' | 'keys' | 'tick'; key: string; ttl: number; val: unknown; tok: number }
interface EvictOp { use: 'set' | 'get' | 'incr' | 'lock' | 'del'; name: number; cached: boolean; count: number }
interface Req { cred: 'auth' | 'apikey' | 'cookie' | 'none'; user: number; theme: number; key: string; verb: 'POST' | 'PUT' | 'DELETE' | 'GET'; query: string; body: string; type: 'json' | 'text' | 'multipart'; route: number; wave: number; delay: number }
type Thrown = 'error' | 'null' | 'string' | 'bare';
interface Job { due: 'none' | 'short' | 'long' | 'month'; fails: number; retries: number; dur: number; thrown: Thrown; payload: 'ok' | 'bigint' | 'cycle'; spoils: boolean; early: boolean }
interface Life { jobs: Job[]; later: boolean; idle: boolean; wait: number; again: boolean; end: 'crash' | 'stop' }
interface Step { act: 'run' | 'sleep' | 'event'; ms: number; val: unknown; same: boolean }
interface MemOp { does: 'save' | 'get' | 'update' | 'delete' | 'link' | 'list' | 'search'; scope: number; id: string; to: string; words: string }
type Case =
  | { kind: 'store'; store: StoreKind; sops: StoreOp[] }
  | { kind: 'evict'; max: number; eops: EvictOp[] }
  | { kind: 'idem'; app: 'main' | 'edge'; back: StoreKind | 'none' | 'redis' | 'legacy'; scoped: 'default' | 'cookies' | 'custom'; limit: number; end: string; faults: Fault[]; reqs: Req[] }
  | { kind: 'queue'; store: StoreKind; conc: number; room: number; claim: 'default' | 'off'; lag: boolean; hook: 'none' | 'throw' | 'reject'; faults: Fault[]; lives: Life[] }
  | { kind: 'workflow'; store: StoreKind; suspend: boolean; twin: boolean; early: boolean; faults: Fault[]; steps: Step[] }
  | { kind: 'memory'; back: StoreKind | 'none'; scopes: Array<{ tenant: string; user: string; ns: string }>; mops: MemOp[] }
  | { kind: 'cron'; every: 'short' | 'long' | 'bad'; interval: number; now: boolean; thrown: Thrown | 'none'; onerr: 'none' | 'throw' | 'reject' | 'ok'; back: StoreKind | 'none'; pods: number }
  | { kind: 'cost'; what: 'burst' | 'full' | 'expired' | 'search' }
  | { kind: 'stop'; stops: Array<{ call: 'stop' | 'drain'; gap: number }>; slow: number; thrown: Thrown | 'none' };

const clone = (v: any): any => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const fixText = (s: string): string => (s as any).toWellFormed();
const throwIt = (how: string): never => {
  if (how === 'null') throw null;
  if (how === 'string') throw 'text';
  if (how === 'bare') throw Object.create(null);
  throw new Error('fuzz');
};

/** The dist code reads the time from `Date.now()`, so a case can jump ahead. `frozen` also stops the clock. */
const clockOf = (t: Target, frozen: boolean) => {
  const real = Date.now;
  const start = real();
  let ahead = 0;
  Date.now = frozen ? () => start + ahead : () => real() + ahead;
  t.cleanup(() => { Date.now = real; });
  return { skip: (ms: number) => { ahead += ms; } };
};

/** The commands that `upstashStore()` and `redisStore()` send, as Redis answers them. */
const miniRedis = () => {
  const data = new Map<string, { v: string; exp: number }>();
  const live = (k: string) => {
    const e = data.get(k);
    if (e && e.exp > 0 && Date.now() >= e.exp) { data.delete(k); return undefined; }
    return e;
  };
  const glob = (p: string): RegExp => {
    let out = '';
    for (let i = 0; i < p.length; i++) {
      const lit = (c: string) => c.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
      if (p[i] === '\\' && i + 1 < p.length) out += lit(p[++i]!);
      else if (p[i] === '*') out += '[^]*';
      else if (p[i] === '?') out += '[^]';
      else if (p[i] === '[') {
        const end = p.indexOf(']', i + 1);
        out += `[${p.slice(i + 1, end === -1 ? undefined : end).replace(/[\\\]]/g, '\\$&')}]`;
        i = end === -1 ? p.length : end;
      } else out += lit(p[i]!);
    }
    return new RegExp(`^${out}$`);
  };
  return (cmd: any[]): any => {
    const [name, k, ...a] = cmd.map(String) as [string, string, ...string[]];
    const e = live(k);
    switch (name) {
      case 'GET': return e?.v ?? null;
      case 'SET': {
        if (a.includes('NX') && e) return null;
        data.set(k, { v: a[0]!, exp: a[1] === 'PX' ? Date.now() + Number(a[2]) : 0 });
        return 'OK';
      }
      case 'DEL': return data.delete(k) ? 1 : 0;
      case 'INCR': {
        if (e && !/^-?\d+$/.test(e.v)) throw new Error('ERR value is not an integer or out of range');
        const v = String(Number(e?.v ?? 0) + 1);
        data.set(k, { v, exp: e?.exp ?? 0 });
        return Number(v);
      }
      case 'PTTL': return !e ? -2 : e.exp === 0 ? -1 : e.exp - Date.now();
      case 'PEXPIRE': if (e) e.exp = Date.now() + Number(a[0]); return e ? 1 : 0;
      case 'KEYS': { const re = glob(k); return [...data.keys()].filter((x) => live(x) && re.test(x)); }
      case 'EVAL': {
        const [, key, tok, ttl] = a as [string, string, string, string?];
        const held = live(key!);
        if (ttl === undefined) return held?.v === tok ? (data.delete(key!), 1) : 0;
        if (held && held.v !== tok) return 0;
        data.set(key!, { v: tok!, exp: Date.now() + Number(ttl) });
        return 1;
      }
      default: throw new Error(`fuzzer: ${name}`);
    }
  };
};

const sqlite = async (t: Target): Promise<any> => {
  const bun = typeof (globalThis as any).Bun !== 'undefined';
  const mod: any = await import(bun ? 'bun:sqlite' : 'node:sqlite');
  const db = bun ? new mod.Database(':memory:') : new mod.DatabaseSync(':memory:');
  t.cleanup(() => { try { db.close(); } catch {} });
  return db;
};

/** Returns a function that opens the same data again, like a new process does. */
const openStore = async (t: Target, kind: StoreKind): Promise<() => any> => {
  const S = await t.lib('store');
  if (kind === 'memory') {
    const s = S.memoryStore();
    // Another process never shares objects with this one
    return () => ({ ...s, get: async (k: string) => clone(await s.get(k)), set: async (k: string, v: any, ttl: any) => s.set(k, clone(v), ttl) });
  }
  if (kind === 'upstash') {
    const run = miniRedis();
    const fetchImpl = async (_url: any, init: any) => {
      try { return Response.json({ result: run(JSON.parse(init.body)) }); } catch (e: any) { return Response.json({ error: e.message }); }
    };
    return () => S.upstashStore({ url: 'http://redis.test/', token: 'x', fetchImpl });
  }
  const db = await sqlite(t);
  if (kind === 'sqlite') return () => S.sqliteStore(db);
  const d1 = {
    prepare: (sql: string) => ({
      bind: (...p: any[]) => ({
        first: async () => db.prepare(sql).get(...p) ?? null,
        run: async () => { db.prepare(sql).run(...p); return { success: true }; },
        all: async () => ({ results: db.prepare(sql).all(...p) })
      })
    })
  };
  return () => S.d1Store(d1);
};

/** One process: counts its store calls, lets some fail, and may lose the store for good. */
class Process {
  dead = false;
  calls = 0;
  open = 0;
  failed = 0;
  store: any;
  constructor(inner: any, faults: Fault[], saved?: (key: string, value: any) => void, lag = false) {
    const wrap = (name: string) => async (...args: any[]) => {
      if (this.dead) throw new Error('fuzz: process ended');
      if (name === 'set') args[1] = clone(args[1]);
      const f = faults.find((x) => x.at === this.calls);
      this.calls++;
      this.open++;
      const stop = () => { this.failed++; if (f!.crash) this.dead = true; throw new Error('fuzz: store down'); };
      try {
        await (lag && name === 'get' ? sleep(1) : null);
        if (f && !f.after) stop();
        const r = await inner[name](...args);
        if (name === 'set') saved?.(args[0], args[1]);
        if (f) stop();
        return r;
      } finally { this.open--; }
    };
    this.store = Object.fromEntries(['get', 'set', 'del', 'incr', 'lock', 'unlock', 'keys'].filter((k) => inner[k]).map((k) => [k, wrap(k)]));
  }
}

/** Nothing here may end a process with an error that nobody can catch. */
const watchRejections = (t: Target) => {
  const seen: string[] = [];
  const note = (e: any) => { let s = 'unprintable'; try { s = String(e?.stack ?? e); } catch {} seen.push(s); };
  process.on('unhandledRejection', note);
  t.cleanup(() => { process.off('unhandledRejection', note); });
  return async (where: string) => {
    await sleep(1);
    if (seen.length > 0) fail(`durable: unhandled rejection in ${where}`, seen[0]!.slice(0, 500));
  };
};

const settle = async <T>(p: Promise<T>, ms: number, rule: string): Promise<T> => {
  let timer: any;
  try { return await Promise.race([p, new Promise<never>((_, no) => { timer = setTimeout(() => { try { fail(rule, `no end after ${ms} ms`); } catch (e) { no(e); } }, ms); })]); } finally { clearTimeout(timer); }
};

// ---- stores

const runStore = async (c: Extract<Case, { kind: 'store' }>, t: Target): Promise<string[]> => {
  const clock = clockOf(t, true);
  const reopen = await openStore(t, c.store);
  let store = reopen();
  const seen = new Set<string>();
  const model = new Map<string, { v: any; exp: number }>();
  const live = (k: string) => { const e = model.get(k); return e && (e.exp === 0 || Date.now() < e.exp) ? e : undefined; };
  // `memoryStore()` and the others differ here, so this gets one name whatever shows it
  const undated = new Set<string>();
  const bad = (what: string, detail: any) => fail(undated.has(detail.x ?? detail.n ?? detail.extra?.[0]) ? `store: ${c.store} incr() on a value without a TTL never expires` : `store: ${c.store} ${what}`, detail);
  for (const o of c.sops) {
    // node:sqlite reads text only up to the first NUL
    const free = c.store === 'sqlite' || c.store === 'd1' ? fixText(o.key).replaceAll('\0', '') : fixText(o.key);
    const ttl = Math.min(Math.max(0, o.ttl), 1e12);
    const [k, n, l] = [`k${free}`, `n${free}`, `l${free}`];
    const exp = ttl > 0 ? Date.now() + ttl : 0;
    let r: any;
    switch (o.op) {
      case 'tick': clock.skip(ttl); if (o.tok > 2) store = reopen(); break;
      case 'set': await store.set(k, o.val, ttl || undefined); model.set(k, { v: o.val, exp }); break;
      case 'bump': await store.set(n, o.tok + 1, ttl || undefined); model.set(n, { v: o.tok + 1, exp }); undated.delete(n); break;
      case 'del': for (const x of [k, n]) { await store.del(x); model.delete(x); undated.delete(x); } break;
      case 'get': {
        for (const x of [k, n]) {
          r = await store.get(x);
          const want = live(x);
          if (r !== undefined && !want) bad(model.has(x) ? 'returns an expired value' : 'returns a value that was never set', { x, r });
          if (JSON.stringify(r) !== JSON.stringify(want?.v)) bad(r === undefined ? 'lost a value' : 'returns another value', { x, r, want });
        }
        break;
      }
      case 'incr': {
        r = await store.incr(n, ttl || 1);
        const old = live(n);
        const next = { v: (old?.v ?? 0) + 1, exp: old?.exp || Date.now() + (ttl || 1) };
        model.set(n, next);
        if (old?.exp === 0) undated.add(n);
        else if (!old) undated.delete(n);
        if (r.count !== next.v) bad('incr() counts wrong', { n, r, next });
        if (Math.abs(r.resetAt - next.exp) > 1) bad('incr() returns another resetAt', { n, r, next, now: Date.now() });
        break;
      }
      case 'lock': {
        if (!store.lock) break;
        const free_ = !live(l) || live(l)!.v === `t${o.tok}`;
        r = await store.lock(l, `t${o.tok}`, ttl || 1);
        if (r !== free_) bad(r ? 'lock() lets two holders in' : 'lock() refuses a free lock', { l, o, held: live(l) });
        if (r) model.set(l, { v: `t${o.tok}`, exp: Date.now() + (ttl || 1) });
        break;
      }
      case 'unlock':
        if (!store.unlock) break;
        await store.unlock(l, `t${o.tok}`);
        if (live(l)?.v === `t${o.tok}`) model.delete(l);
        break;
      case 'keys':
        for (const p of [k, n, l, '']) {
          r = (await store.keys(p)).sort();
          const want = [...model.keys()].filter((x) => live(x) && x.startsWith(p)).sort();
          const extra = r.filter((x: string) => !want.includes(x));
          const missing = want.filter((x) => !r.includes(x));
          if (extra.length > 0) bad(extra.some((x: string) => !x.startsWith(p)) ? 'keys() returns keys of another prefix' : 'keys() returns expired or deleted keys', { p, extra });
          if (missing.length > 0) bad('keys() misses a key', { p, missing, r });
          if (r.length !== want.length) bad('keys() returns a key twice', { p, r });
        }
        break;
    }
    seen.add(`store:${c.store}:${o.op}:${o.op === 'lock' ? r : r === undefined}`);
  }
  return [...seen];
};

/** The last `max` keys that were used must still be there, and every lock; `cache:` entries may go at any time. */
const runEvict = async (c: Extract<Case, { kind: 'evict' }>, t: Target): Promise<string[]> => {
  clockOf(t, true);
  const max = Math.max(1, Math.min(200, c.max));
  const store = (await t.lib('store')).memoryStore({ maxEntries: max });
  /** Key -> what it is, in the order of the last use. Deleted keys keep their place, so the rule is on the safe side. */
  const used = new Map<string, string>();
  const evicted = (keys: Set<string>) => {
    const all = [...used];
    const lost = all.filter(([k, what], i) => !k.startsWith('cache:') && what !== 'gone' && (what === 'lock' || i >= all.length - max) && !keys.has(k));
    if (lost.length > 0) fail(`store: memory evicts a ${lost[0]![1]} that must still be there`, { lost: lost.slice(0, 5), max });
  };
  for (const o of c.eops) {
    for (let i = 0; i < Math.min(o.count, 300); i++) {
      const what = o.use === 'incr' ? 'counter' : o.use === 'lock' ? 'lock' : 'value';
      const key = `${o.cached && what === 'value' ? 'cache:' : ''}${what[0]}${o.name + i}`;
      if (o.use === 'get' && (await store.get(key)) === undefined) continue;
      if (o.use === 'del') await store.del(key);
      else if (o.use === 'set') await store.set(key, key, 60_000);
      else if (o.use === 'incr') await store.incr(key, 60_000);
      else if (o.use === 'lock' && store.lock) {
        const held = [...used.values()].filter((w) => w === 'lock').length;
        let isLocked: boolean;
        try { isLocked = await store.lock(key, 'me', 60_000); } catch (err) {
          // Locks have `maxEntries` places of their own, and a held one is never dropped for a new one
          if (held < max || used.get(key) === 'lock') fail('store: memory lock() throws while there is room', { key, held, max, err: String(err) });
          continue;
        }
        if (!isLocked) fail('store: memory lock() refuses its own holder', key);
      }
      if (o.use === 'lock' && !store.lock) continue;
      used.delete(key);
      used.set(key, o.use === 'del' ? 'gone' : what);
    }
    const keys = new Set<string>(await store.keys());
    if (keys.size > 2 * max) fail('store: memory keeps more than maxEntries of each kind', { max, size: keys.size });
    evicted(keys);
  }
  return [`evict:${max}:${c.eops.length > 3}`];
};

// ---- idempotency()

const KEPT = ['content-type', 'location', 'content-location', 'etag', 'content-encoding', 'content-disposition', 'content-language', 'cache-control', 'vary', 'content-security-policy', 'x-content-type-options'];
const ENDS = ['json', 'object', 'live', 'text', 'response', 'created', 'header', 'empty', 'schema', 'bytes', 'refuse', 'throw', 'sse'];

const runIdem = async (c: Extract<Case, { kind: 'idem' }>, t: Target): Promise<string[]> => {
  const M = await t.lib(c.app === 'edge' ? 'edge' : undefined);
  const S = await t.lib('store');
  const check = watchRejections(t);
  const seen = new Set<string>();
  let backing: any;
  let faulty: Process | undefined;
  if (c.back === 'redis') {
    const run = miniRedis();
    const main = await t.lib();
    faulty = new Process({ get: async (cmd: any[]) => run(cmd) }, c.faults);
    backing = main.redisStore({ send: (name: string, a: any[]) => faulty!.store.get([name, ...a]) });
  } else if (c.back !== 'none') {
    faulty = new Process((await openStore(t, c.back === 'legacy' ? 'memory' : c.back))(), c.faults);
    backing = S.toIdempotencyStore(faulty.store);
    // A custom store may have no tokens
    if (c.back === 'legacy') { const s = backing; backing = { get: s.get, set: s.set, acquire: (k: string, ms: number) => s.acquire(k, ms), release: (k: string) => s.release(k) }; }
  }
  const who = (ctx: any) => {
    const h = (n: string) => ctx.req.headers.get(n) ?? '';
    return `${h('authorization')}|${h('x-api-key')}|${/session=([^;]*)/.exec(h('cookie'))?.[1] ?? ''}`;
  };
  const running = new Map<string, number>();
  const wins = new Map<string, number>();
  const won = new Set<string>();
  let broken: [string, unknown] | undefined;
  let n = 0;
  const order: any = {};
  const timed = c.limit > 0;
  const handler = async (ctx: any): Promise<any> => {
    const q = new URL(ctx.req.url).searchParams;
    const group = ctx.req.headers.get('traceparent')!;
    const id = ++n;
    if (ctx.req.method !== 'GET') {
      const busy = (running.get(group) ?? 0) > 0;
      // Streams are never stored, so only two at the same time count
      if (busy || ((wins.get(group) ?? 0) > 0 && c.end !== 'sse')) {
        broken ??= [timed ? `idempotency: after a timeout the same key runs the handler again (${c.app})` : `idempotency: handler runs ${busy ? 'twice at the same time' : 'again after it succeeded'}${faulty && faulty.failed > 0 ? ' when the store failed' : ''} (${c.app})`, { group, busy }];
      }
    }
    running.set(group, (running.get(group) ?? 0) + 1);
    try {
      const b = await ctx.req.text();
      const d = Number(q.get('d'));
      if (d > 0) await sleep(d);
      if (c.end === 'throw') throw Object.assign(new Error('x'), { status: 418 });
      if (c.end === 'refuse') return ctx.status(400).json({ no: 1 });
      wins.set(group, (wins.get(group) ?? 0) + 1);
      won.add(ctx.req.headers.get('x-request-id'));
      const data = { who: who(ctx), q: q.get('q') ?? '', b, n: id };
      switch (c.end) {
        case 'object': return data;
        // One object of the application, changed by every request, as an in-memory table has it
        case 'live': return Object.assign(order, data);
        case 'schema': return { ...data, secret: 'hidden' };
        case 'text': return ctx.text(JSON.stringify(data));
        case 'header': ctx.setHeader('cache-control', 'private'); ctx.setHeader('etag', `"${id}"`); return ctx.json(data);
        case 'created': return ctx.status(201).json(data);
        case 'empty': return new Response(null, { status: 204, headers: { etag: `"${id}"`, location: `/r/${id}` } });
        case 'bytes': return new Response(new Uint8Array([0xff, 0, 0x80, id & 255]), { headers: { 'content-type': 'image/x', 'content-disposition': 'inline' } });
        case 'response': return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/vnd.x+json', 'content-encoding': 'identity', 'cache-control': 'private, max-age=5', vary: 'accept', 'content-language': 'lo', 'set-cookie': `mine=${id}` } });
        case 'sse': return new Response(`data: ${JSON.stringify(data)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
        default: return ctx.json(data);
      }
    } finally { running.set(group, running.get(group)! - 1); }
  };
  const app = c.app === 'edge' ? new M.BareEdge() : new M.BareJS();
  if (timed) app.use(M.timeout(Math.max(5, c.limit)));
  app.use(M.idempotency({
    ...(backing ? { store: backing } : {}),
    ...(c.scoped === 'cookies' ? { scopeCookies: ['session'] } : c.scoped === 'custom' ? { keyScope: who } : {})
  }));
  const str = { type: 'string' };
  const args = c.end === 'schema' && c.app === 'main' ? [{ response: { type: 'object', properties: { who: str, q: str, b: str, n: { type: 'number' } } } }, handler] : [handler];
  for (const m of ['get', 'post', 'put', 'delete']) for (const p of ['/r0', '/r1']) app[m](p, ...args);

  interface First { tag: string; cookie: string; status: number; head: string; bytes: string }
  const first = new Map<string, First>();
  const asked = new Map<string, Set<string>>();
  for (const wave of [...new Set(c.reqs.map((q) => q.wave))].sort((a, b) => a - b)) {
    const before = new Map(first);
    await Promise.all(c.reqs.filter((q) => q.wave === wave).map(async (q) => {
      const cred = headerSafe(`u${q.user}`);
      const h: Record<string, string> = { 'content-type': q.type === 'json' ? 'application/json' : q.type === 'text' ? 'text/plain' : 'multipart/form-data; boundary=x' };
      const key = headerSafe(q.key).replace(/[^\x20-\x7e]/g, '').trim();
      if (key) h['idempotency-key'] = key;
      if (q.cred === 'auth') h.authorization = `Bearer ${cred}`;
      if (q.cred === 'apikey') h['x-api-key'] = cred;
      const cookies = [...(q.cred === 'cookie' ? [`session=${cred}`] : []), ...(q.theme > 0 ? [`theme=${q.theme}`] : [])].join('; ');
      if (cookies) h.cookie = cookies;
      const me = `${h.authorization ?? ''}|${h['x-api-key'] ?? ''}|${q.cred === 'cookie' ? cred : ''}`;
      // With the default scope the cookies are compared, not part of the key
      const scope = c.scoped === 'default' ? me.replace(/[^|]*$/, '') : me;
      const group = `${q.verb} ${q.route & 1} ${encodeURIComponent(scope)} ${encodeURIComponent(key)}`;
      h['x-request-id'] = String(c.reqs.indexOf(q));
      h['traceparent'] = key ? group : `none${n}-${Math.random()}`;
      const body = q.verb === 'GET' ? undefined : q.body;
      const delay = Math.min(q.delay, 12);
      const query = `d=${delay}&q=${encodeURIComponent(fixText(q.query))}`;
      const res: Response = await app.fetch(new Request(`http://localhost/r${q.route & 1}?${query}`, { method: q.verb, headers: h, body }));
      const bytes = Buffer.from(await res.arrayBuffer());
      const replayed = res.headers.get('x-idempotent-replayed') === 'true';
      const at = `idem:${c.app}:${c.end}:${res.status}:${replayed}`;
      seen.add(at);
      const detail = { end: c.end, status: res.status, body: bytes.toString().slice(0, 200), me, q };
      const ok = res.status >= 200 && res.status < 300;
      const readable = ok && !['bytes', 'empty', 'sse'].includes(c.end);
      if (!timed && !ok && won.has(h['x-request-id']!)) fail(`idempotency: the answer of a handler that succeeded is lost when the store fails (${c.app})`, detail);
      const known = replayed ? first.get(group) : undefined;
      if (known && c.end === 'live' && known.bytes !== bytes.toString('latin1')) fail('idempotency: a replay changes when the application changes the object it returned', { ...detail, first: known.bytes });
      // The object that is still in use may change before the first reply is written, and then the replay repeats that
      if (readable && c.end !== 'live') {
        const got = JSON.parse(bytes.toString());
        if (got.who !== me) fail(`idempotency: result of another caller (${c.app})`, detail);
        if ('secret' in got && c.app === 'main') fail(`idempotency: field outside the response schema${replayed ? ' in a replay' : ''}`, detail);
        if (got.q !== fixText(q.query)) fail(`idempotency: result of another query string${c.reqs.some((x) => x.type === 'multipart') ? ' (multipart)' : ''} (${c.app})`, detail);
        if (q.type !== 'multipart' && fixText(got.b) !== fixText(body ?? '').replace(/^\ufeff/, '') && !c.reqs.some((x) => x.type === 'multipart')) fail(`idempotency: result of another body (${c.app})`, detail);
      }
      if (!key || q.verb === 'GET') {
        if (replayed) fail(`idempotency: ${key ? 'GET' : 'request without a key'} is answered from the store (${c.app})`, detail);
        return;
      }
      const head = KEPT.map((k) => `${k}=${res.headers.get(k)?.replace(/;\s*charset=utf-8$/i, '')}`).join('\n');
      const tag = `${q.type}|${query}|${q.body}`;
      if (replayed && res.headers.get('set-cookie')) fail('idempotency: replay sets a cookie', detail);
      const same = asked.get(group) ?? asked.set(group, new Set()).get(group)!;
      same.add(`${tag}|${cookies}`);
      if (ok && !replayed && c.end !== 'sse') first.set(group, { tag, cookie: cookies, status: res.status, head, bytes: bytes.toString('latin1') });
      const f = replayed ? first.get(group) : undefined;
      if (f && f.tag === tag) {
        if (f.status !== res.status) fail('idempotency: replay has another status', { ...detail, first: f.status });
        if (f.head !== head) fail('idempotency: replay has other headers', { ...detail, first: f.head, head });
        if (f.bytes !== bytes.toString('latin1')) fail('idempotency: replay has other bytes', { ...detail, first: f.bytes });
      }
      // An earlier wave has the answer: now the result is certain
      const old = before.get(group);
      if (!old || timed || (faulty && faulty.failed > 0)) return;
      const sameCookie = c.scoped !== 'default' || old.cookie === cookies;
      const multi = q.type === 'multipart' || old.tag.startsWith('multipart');
      const sameInput = old.tag.split('|').slice(1).join('|') === tag.split('|').slice(1).join('|');
      if (!sameCookie) { if (res.status !== 409) fail(`idempotency: other cookies are not refused (${c.app})`, detail); }
      else if (sameInput) { if (!replayed && (!multi || old.tag === tag)) fail(`idempotency: the same request is not replayed (${c.app})`, detail); }
      else if (!multi && res.status !== 422) fail(`idempotency: ${old.tag.split('|')[1] !== query ? 'result of another query string' : 'other body is not refused'} (${c.app})`, detail);
    }));
    if (broken) fail(broken[0], broken[1]);
  }
  if (timed) await sleep(14);
  if (broken) fail(broken[0], broken[1]);
  await check('idempotency()');
  return [...seen];
};

// ---- createQueue()

const SPOILT = 'a handler changed its payload to something that cannot be stored';
const RETAKEN = 'queue: a job runs twice in one process (restore() took a job that this process already has)';
const LONG = { none: 0, short: 2, long: 3_600_000, month: 30 * 86_400_000 };

const runQueue = async (c: Extract<Case, { kind: 'queue' }>, t: Target): Promise<string[]> => {
  const clock = clockOf(t, false);
  const { createQueue } = await t.lib('queue');
  const check = watchRejections(t);
  const reopen = await openStore(t, c.store);
  interface Rec { job: Job; id: number; tries: number; done: number; doneStopped: boolean; ids: Set<number>; at: number }
  const recs = new Map<number, Rec>();
  const seen = new Set<string>();
  /** Jobs that were in the store at some time. */
  const kept = new Set<number>();
  let next = 0;
  let problem: [string, unknown] | undefined;
  // What happened that could lose a job. With two of them the case says nothing about either
  const causes = new Set<string>();
  let over = false;
  t.cleanup(() => { over = true; });
  const room = Math.max(1, Math.min(c.room, 1000));
  let snapshot: any;
  const lives: Life[] = [...c.lives, { jobs: [], later: true, idle: false, wait: 0, again: false, end: 'stop' }];
  let unsafe = false;
  let bare = '';
  let q: any;
  for (let i = 0; i < lives.length; i++) {
    const life = lives[i]!;
    const last = i === lives.length - 1;
    const p = new Process(reopen(), last ? [] : c.faults.filter((f) => f.at % c.lives.length === i), (k, v) => {
      if (k !== 'bare:queue') return;
      snapshot = v;
      for (const x of [...v.pending, ...v.active, ...v.delayed]) kept.add((x.job ?? x).payload.n);
    }, c.lag);
    q = createQueue({
      concurrency: Math.max(1, Math.min(c.conc, 8)), backoffMs: 1, maxBackoffMs: 2, maxQueueSize: room, store: p.store,
      ...(c.hook === 'none' ? {} : { onDeadLetter: c.hook === 'throw' ? () => { throw new Error('hook'); } : async () => { if (!over) throw new Error('hook'); } })
    });
    const mine = q;
    const lists = ['pending', 'active', 'delayed'].flatMap((k) => (snapshot?.[k] ?? []).map((x: any) => (x.job ?? x).payload.n));
    const twice = new Set(lists.filter((x, at) => lists.indexOf(x) !== at));
    const doneHere = new Map<number, number>();
    t.cleanup(() => { p.dead = true; });
    q.process('j', async (payload: any) => {
      const r = recs.get(payload.n);
      if (p.dead || !r) return;
      if (LONG[r.job.due] > 1000 && Date.now() < r.at + LONG[r.job.due]) problem ??= [`queue: a job with a delay of ${r.job.due === 'month' ? 'more than 24.8 days' : 'an hour'} runs at once`, r];
      r.tries++;
      if (r.job.spoils) { payload.self = payload; causes.add(SPOILT); }
      if (r.job.dur > 0) await sleep(Math.min(r.job.dur, 8));
      if (p.dead) return;
      if (r.tries <= r.job.fails) {
        if (r.job.thrown === 'bare') bare = ' when a handler throws an object without a prototype';
        throwIt(r.job.thrown);
      }
      if ((doneHere.get(payload.n) ?? 0) > 0) problem ??= [twice.has(payload.n) ? 'queue: a job runs twice in one process (it was stored as running and as delayed)' : RETAKEN, { r, life: i }];
      if (r.doneStopped) problem ??= [lives.some((x) => x.again) ? RETAKEN : 'queue: a job that finished before stop() runs again', { r, life: i }];
      doneHere.set(payload.n, 1);
      r.done++;
    });
    const add = (job: Job) => {
      const n = ++next;
      const payload: any = { n };
      if (job.payload === 'bigint') payload.big = 1n;
      if (job.payload === 'cycle') payload.me = payload;
      const r: Rec = { job, id: n, tries: 0, done: 0, doneStopped: false, ids: new Set(), at: Date.now() };
      recs.set(n, r);
      try {
        q.enqueue('j', payload, { delayMs: LONG[job.due], retries: job.retries });
        if (job.payload !== 'ok') problem ??= ['queue: enqueue() accepts a payload that the store cannot hold', { job }];
      } catch {
        recs.delete(n);
      }
    };
    const stored = snapshot ? ['pending', 'active', 'delayed'].reduce((sum, k) => sum + (snapshot[k]?.length ?? 0), 0) : 0;
    // Old jobs that come back are more than maxQueueSize
    if (stored > 0 && stored + life.jobs.filter((j) => j.early).length > room) causes.add('the store had more than maxQueueSize jobs');
    if (life.later) clock.skip(16_000);
    const locked = c.claim === 'default' && (await reopen().get('bare:queue:restore-lock')) !== undefined;
    for (const j of life.jobs) if (j.early) add(j);
    // The application waits for something else before it calls restore()
    if (life.idle) await sleep(1);
    const opts = c.claim === 'off' ? { claimLockMs: 0 } : undefined;
    for (let tryNo = 0; tryNo < 6; tryNo++) {
      try {
        const got = await q.restore(opts);
        if (got === 0 && tryNo === 0 && (stored > 0 || snapshot?.deadLetters.length > 0)) causes.add(locked ? 'restore() found the lock of the earlier process and the next save replaced the stored jobs' : life.idle ? 'a save before the call of restore() replaced the stored jobs' : 'enqueue() before restore() replaced the stored jobs');
        break;
      } catch {
        if (tryNo > 0 || stored === 0 || p.dead) continue;
        if (c.claim === 'default') causes.add('restore() failed once, keeps its lock, and the next save replaced the stored jobs');
        else if (life.jobs.some((j) => j.early)) causes.add('restore() failed and a waiting save replaced the stored jobs');
      }
    }
    for (const j of life.jobs) if (!j.early) add(j);
    if (life.wait > 0) await sleep(Math.min(life.wait, 10));
    if (life.again && !p.dead) try { await q.restore(opts); } catch {}
    if (last) {
      let lastDone = -1;
      let stalled = 0;
      const expectedLong = [...recs.values()].filter((r) => LONG[r.job.due] > 1000).length;
      for (let k = 0; k < 1200 && stalled < 400; k++) {
        const s = mine.stats();
        if (s.pending + s.active === 0 && s.delayed <= expectedLong) break;
        const finished = [...recs.values()].reduce((sum, r) => sum + r.done, 0) + s.deadLetter;
        if (finished !== lastDone) { lastDone = finished; stalled = 0; } else stalled++;
        await sleep(k < 20 ? 1 : 5);
      }
      await sleep(4);
    } else if (life.end === 'stop' && !p.dead) {
      const failed = p.failed;
      await settle(mine.stop(), 6000, 'queue: stop() does not end');
      if (p.failed > failed) { unsafe = true; }
      else if (!causes.has(SPOILT)) {
        // Not the jobs that ended in a process that crashed before it saved that: those run again
        for (const r of recs.values()) if (doneHere.has(r.id)) r.doneStopped = true;
      }
    } else {
      // enqueue() has no answer when the job is safe, so give it time to write
      for (let k = 0; k < 50 && !p.dead; k++) { await sleep(0); if (p.open === 0 && k > 2) break; }
    }
    if (p.failed > 0) unsafe = true;
    if (!last) { p.dead = true; void mine.stop().catch(() => {}); }
    seen.add(`queue:${life.end}:${stored > 0}:${p.failed > 0}:${mine.stats().deadLetter > 0}`);
    if (problem) fail(problem[0], problem[1]);
    await check(`createQueue()${bare}`);
    // More time than one millisecond passes before a process starts again
    await sleep(2);
  }
  const dead = new Map<number, number>();
  for (const d of q.deadLetter()) dead.set(d.payload.n, (dead.get(d.payload.n) ?? 0) + 1);
  const waiting = q.stats().delayed;
  const missing: Rec[] = [];
  const inSnapshot = (id: number) =>
    ['delayed', 'active', 'pending'].some((k) =>
      (snapshot?.[k] ?? []).some((x: any) => (x.job ?? x)?.payload?.n === id)
    );
  let long = 0;
  for (const r of recs.values()) {
    if ((dead.get(r.id) ?? 0) > 1) fail('queue: a dead letter is stored twice', { r, count: dead.get(r.id) });
    if (dead.has(r.id) && r.done === 0 && r.tries <= r.job.retries) fail('queue: a job goes to the dead letters before its last retry', r);
    // `bare` is reported as an unhandled rejection, and only the last maxQueueSize dead letters are kept
    if (r.done > 0 || dead.has(r.id) || (r.tries > r.job.retries && ((bare && r.job.thrown === 'bare') || dead.size >= room))) continue;
    // Nobody can keep a job when the process ended before its first save
    if (unsafe && !kept.has(r.id)) continue;
    if (LONG[r.job.due] > 1000) long++;
    // Between two tries or still running when the snapshot was taken
    else if (!inSnapshot(r.id)) missing.push(r);
  }
  // A store that failed on the last save cannot have the job, and nothing could be done about it
  const cause = causes.size === 1 ? [...causes][0]! : causes.size > 1 || unsafe ? '' : 'no failure';
  if (cause && (missing.length > 0 || waiting < long)) fail(`queue: job lost (${cause})`, { missing: missing.slice(0, 3), waiting, long, snapshot: String(JSON.stringify(snapshot)).slice(0, 400) });
  if (waiting > long && !unsafe) fail('queue: a delayed job is there twice', { waiting, long });
  const stats = q.stats();
  if (!unsafe && missing.length === 0 && stats.pending + stats.active > 0) fail('queue: jobs that never run', stats);
  await settle(q.stop(), 6000, 'queue: stop() does not end');
  await check(`createQueue()${bare}`);
  return [...seen];
};

// ---- defineWorkflow()

const runWorkflow = async (c: Extract<Case, { kind: 'workflow' }>, t: Target): Promise<string[]> => {
  const clock = clockOf(t, false);
  const { defineWorkflow } = await t.lib('workflow');
  const check = watchRejections(t);
  const reopen = await openStore(t, c.store);
  const steps = c.steps.map((s, i) => ({ ...s, id: `${['s', 'toString', 'ຂັ້ນ ', '%2f:', '__proto'][i % 5]}${i}`, evt: s.same ? 'evt' : `evt${i}`, ms: Math.max(0, c.suspend ? s.ms : Math.min(s.ms, 3)) }));
  const saved = new Set<string>();
  const runs = new Map<string, number>();
  let problem: [string, unknown] | undefined;
  let active = 0;
  const onSave = (_k: string, v: any) => { if (v?.steps) for (const [id, s] of Object.entries<any>(v.steps)) if (s.status === 'completed') saved.add(id); };
  const seen = new Set<string>();
  const make = (p: Process) => defineWorkflow('w:%f', async (input: any, step: any) => {
    const out: any[] = [input];
    for (const s of steps) {
      if (s.act === 'sleep') { await step.sleep(s.id, s.ms); out.push('slept'); }
      else if (s.act === 'event') out.push(await step.waitForEvent(s.id, s.evt));
      else out.push(await step.run(s.id, async () => {
        if (p.dead) throw new Error('process ended');
        if (saved.has(s.id)) problem ??= ['workflow: a finished step runs again', { id: s.id }];
        if (active > 0) problem ??= ['workflow: two workers run one run at the same time', { id: s.id }];
        active++;
        runs.set(s.id, (runs.get(s.id) ?? 0) + 1);
        await sleep(0);
        active--;
        return s.val;
      }));
    }
    return out;
  }, { store: p.store, suspendOnSleep: c.suspend, lockRetryMs: 5, lockTimeoutMs: c.faults.length > 0 ? 100 : 5000 });
  const sent = (i: number) => ({ for: i });
  const want = JSON.stringify([{ in: 1 }, ...steps.map((s, i) => (s.act === 'sleep' ? 'slept' : s.act === 'event' ? sent(i) : s.val))]);
  const faults = [...c.faults].sort((a, b) => a.at - b.at).slice(0, 8);
  let life = 0;
  let state: any;
  let p = new Process(reopen(), faults.slice(0, 1), onSave);
  let wf = make(p);
  const restart = () => {
    life++;
    // The lock of a process that ended lasts until its time is over
    clock.skip(31_000);
    p.dead = true;
    p = new Process(reopen(), faults.slice(life, life + 1), onSave);
    wf = make(p);
  };
  const firstEvent = steps.findIndex((s) => s.act === 'event');
  if (c.early && firstEvent !== -1) {
    try { await wf.sendEvent('run/1', steps[firstEvent]!.evt, sent(firstEvent), { bufferIfNotFound: true }); } catch { restart(); }
  }
  for (let turn = 0; turn < steps.length * 2 + faults.length * 3 + 6; turn++) {
    try {
      // A lock whose answer got lost stays until its time is over
      if (state?.status === 'failed' && /is locked by/.test(state.error)) clock.skip(31_000);
      if (state?.status === 'waiting' && state.waitingFor) {
        const i = steps.findIndex((s) => s.id === state.waitingFor.stepId);
        state = await wf.sendEvent('run/1', steps[i]!.evt, sent(i));
      } else if (state?.status === 'waiting') {
        if (state.wakeAt > Date.now()) clock.skip(state.wakeAt - Date.now() + 1);
        const woke = await wf.resumeDue();
        // The index entry can be missing when the process ended right after it saved the run
        state = woke[0] ?? await wf.resume('run/1');
        seen.add(`workflow:woke:${woke.length}`);
      } else if (c.twin) {
        const other = make(p);
        [state] = await Promise.all([wf.start({ in: 1 }, { runId: 'run/1' }), other.start({ in: 1 }, { runId: 'run/1' })]);
      } else state = await wf.start({ in: 1 }, { runId: 'run/1' });
    } catch (e: any) {
      if (problem) break;
      if (p.failed === 0 && !(c.twin && /is locked by/.test(String(e?.message)))) fail('workflow: rejects without a store failure', String(e?.stack ?? e).slice(0, 400));
      seen.add('workflow:restart');
      state = undefined;
      restart();
      active = 0;
      continue;
    }
    if (problem) break;
    seen.add(`workflow:${c.store}:${state?.status}:${life}`);
    if (state?.status === 'failed' && p.failed === 0 && life === 0) fail('workflow: fails without a store failure', state.error);
    if (state?.status === 'completed') break;
  }
  if (problem) fail(problem[0], { ...(problem[1] as any), runs: [...runs] });
  if (state?.status !== 'completed') fail('workflow: never completes', { state: JSON.stringify(state).slice(0, 500), life });
  if (JSON.stringify(state.output) !== want) fail('workflow: wrong result', { got: JSON.stringify(state.output), want });
  // A step whose result was not saved may run once more, and only then
  for (const [id, n] of runs) if (n > 1 + p.failed + life) fail('workflow: a step runs too often', { id, n, life });
  let kept: any;
  try { kept = await wf.status('run/1'); } catch { kept = state; }
  if (JSON.stringify(kept?.output) !== want) fail('workflow: status() has another result', want);
  p.dead = true;
  await check('defineWorkflow()');
  return [...seen];
};

// ---- createMemory()

const runMemory = async (c: Extract<Case, { kind: 'memory' }>, t: Target): Promise<string[]> => {
  const { createMemory, storeMemoryDriver } = await t.lib('memory');
  const mem = createMemory(c.back === 'none' ? {} : { driver: storeMemoryDriver((await openStore(t, c.back))()) });
  const model = new Map<string, Map<string, { content: string; links: Set<string> }>>();
  const seen = new Set<string>();
  const okField = (s: string) => s.length > 0 && s.length <= 128 && !/[\0-\x1f]/.test(s);
  for (const o of c.mops) {
    const raw = c.scopes[o.scope % Math.max(1, c.scopes.length)];
    if (!raw) continue;
    const scope = { tenantId: fixText(raw.tenant), userId: fixText(raw.user), namespace: fixText(raw.ns) };
    const [id, to] = [fixText(o.id), fixText(o.to)];
    const name = JSON.stringify([scope.tenantId, scope.userId, scope.namespace]);
    const mine = model.get(name) ?? model.set(name, new Map()).get(name)!;
    const usesId = !['list', 'search'].includes(o.does);
    const valid = okField(scope.tenantId) && okField(scope.userId) && okField(scope.namespace) && (!usesId || okField(id)) && (o.does !== 'link' || okField(to));
    const content = `${name} ${fixText(o.words)} word`;
    let r: any;
    try {
      r = await (o.does === 'save' ? mem.save(scope, { id, content, tags: [name.slice(0, 60)] }) : o.does === 'update' ? mem.update(scope, id, { content }) : o.does === 'link' ? mem.link(scope, id, to)
        : o.does === 'list' ? mem.list(scope, { limit: 1000 }) : o.does === 'search' ? mem.search(scope, 'word', { limit: 100, includeLinked: true }) : o.does === 'delete' ? mem.delete(scope, id) : mem.get(scope, id));
    } catch (e: any) {
      if (valid) fail('memory: valid call throws', { o, scope, error: String(e?.message) });
      seen.add(`memory:${o.does}:refused`);
      continue;
    }
    if (!valid) fail('memory: invalid scope or id is accepted', { o, scope });
    const had = mine.get(id);
    if (o.does === 'save') mine.set(id, { content, links: had?.links ?? new Set() });
    if (o.does === 'update') { if ((r !== undefined) !== (had !== undefined)) fail('memory: update() of a missing record', { o, r }); if (had) had.content = content; }
    if (o.does === 'delete') { if (r !== (had !== undefined)) fail('memory: delete() returns the wrong answer', { o, r }); mine.delete(id); for (const x of mine.values()) x.links.delete(id); }
    if (o.does === 'link') {
      const other = mine.get(to);
      if (r !== Boolean(had && other && id !== to)) fail('memory: link() returns the wrong answer', { o, r });
      if (r) { had!.links.add(to); other!.links.add(id); }
    }
    const records: any[] = o.does === 'list' ? r : o.does === 'search' ? r.map((x: any) => x.record) : o.does === 'get' && r ? [r] : [];
    for (const x of records) {
      if (x.tenantId !== scope.tenantId || x.userId !== scope.userId || x.namespace !== scope.namespace || !x.content.startsWith(name)) fail('memory: record of another scope', { scope, x });
      const m = mine.get(x.id);
      if (!m || m.content !== x.content) fail('memory: returns another record than the one that was saved', { x, m });
      if (JSON.stringify([...x.links].sort()) !== JSON.stringify([...m!.links].sort())) fail('memory: links differ', { x, links: [...m!.links] });
    }
    if (o.does === 'get' && had && !r) fail('memory: lost a record', { o, scope });
    if ((o.does === 'list' || o.does === 'search') && records.length !== Math.min(mine.size, o.does === 'list' ? 1000 : 100)) fail(`memory: ${o.does}() misses records`, { got: records.length, want: mine.size });
    seen.add(`memory:${c.back}:${o.does}:${Boolean(r)}`);
  }
  return [...seen];
};

// ---- app.cron() and app.stop()

const runCron = async (c: Extract<Case, { kind: 'cron' }>, t: Target): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const check = watchRejections(t);
  const reopen = c.back === 'none' ? undefined : await openStore(t, c.back);
  let runs = 0;
  let active = 0;
  let overlap = false;
  const errors: unknown[] = [];
  const interval = c.every === 'short' ? 2 + (c.interval % 8) : c.every === 'long' ? 0x7fffffff + 1 + c.interval : [0, -1, NaN, Infinity][c.interval % 4]!;
  const apps = Array.from({ length: c.every === 'bad' ? 1 : Math.max(1, Math.min(c.pods, 4)) }, () => new BareJS());
  for (const app of apps) {
    t.cleanup(() => app.stop(true));
    let mine = 0;
    try {
      app.cron('job', interval, async () => {
        runs++;
        if (++mine > 1) overlap = true;
        active++;
        try { await sleep(6); if (c.thrown !== 'none') throwIt(c.thrown); } finally { active--; mine--; }
      }, {
        runOnStart: c.now, ...(reopen ? { store: reopen(), lockTtlMs: 60_000 } : {}),
        ...(c.onerr === 'none' ? {} : { onError: (e: unknown) => { errors.push(e); if (c.onerr === 'throw') throwIt('error'); return c.onerr === 'reject' ? Promise.reject(new Error('hook')) : undefined; } })
      });
    } catch (e) {
      if (c.every !== 'bad') throw e;
      return ['cron:refused'];
    }
  }
  if (c.every === 'bad') fail('cron: accepts an interval that is not a positive number', { interval });
  await sleep(25);
  const pods = reopen ? 1 : apps.length;
  if (c.every === 'long' && runs > (c.now ? pods : 0)) fail('cron: an interval over 24.8 days runs at once', { runs, interval });
  if (overlap) fail('cron: a job overlaps itself', { runs });
  if (reopen && runs > 1) fail('cron: two apps with one store run the same tick', { runs, pods: apps.length });
  if (c.onerr !== 'none' && c.thrown !== 'none' && active === 0 && errors.length !== runs) fail('cron: onError is not called', { runs, errors: errors.length });
  await Promise.all(apps.flatMap((a) => [a.stop(), a.stop()]));
  const after = runs;
  await sleep(interval < 20 ? 14 : 1);
  if (runs > after) fail('cron: runs after stop()', { after, runs });
  await check('cron()');
  return [`cron:${c.every}:${c.thrown}:${c.onerr}:${c.back}:${runs > 0}`];
};

const runStop = async (c: Extract<Case, { kind: 'stop' }>, t: Target): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const check = watchRejections(t);
  const app = new BareJS();
  let busy = 0;
  let hooks = 0;
  app.onStop(() => { hooks++; if (busy > 0) hooks += 100; if (c.thrown !== 'none') throwIt(c.thrown); });
  app.get('/slow', async () => { busy++; await sleep(20 + Math.min(c.slow, 30)); busy--; return 'done'; });
  const port = await t.serve(app);
  const reply = exchange(port, [rawRequest('GET', '/slow', [], undefined, true)], ['GET'], { ms: 4000 });
  for (let i = 0; i < 400 && busy === 0; i++) await sleep(1);
  const early: string[] = [];
  const all: Promise<unknown>[] = [];
  for (const s of c.stops) {
    all.push(app[s.call]().then(() => { if (busy > 0) early.push(s.call); }));
    if (s.gap > 0) await sleep(Math.min(s.gap, 10));
  }
  await settle(Promise.all(all), 4000, 'shutdown: stop() does not end');
  const r = (await reply).list[0];
  if (r?.body.toString() !== 'done') fail('shutdown: a request in flight is cut', { got: r?.status, stops: c.stops });
  if (early.length > 0) fail(`shutdown: ${early[0]}() ends while a request runs`, { early, stops: c.stops });
  if (c.stops.length > 0 && hooks !== 1) fail(hooks > 100 ? 'shutdown: onStop runs while a request runs' : 'shutdown: onStop does not run exactly once', { hooks });
  await check('stop()');
  return [`stop:${c.stops.length > 1}:${c.thrown}`];
};

// ---- cost: work that must not grow with the square of the input. Times are measured again before they count.

const runCost = async (c: Extract<Case, { kind: 'cost' }>, t: Target): Promise<string[]> => {
  const S = await t.lib('store');
  if (c.what === 'burst') {
    const { createQueue } = await t.lib('queue');
    let written = 0;
    let last = 0;
    const q = createQueue({ store: { get: async () => undefined, del: async () => {}, set: async (_k: string, v: any) => { last = JSON.stringify(v).length; written += last; } } });
    for (let i = 0; i < 400; i++) q.enqueue('j', { i }, { delayMs: 60_000 });
    await sleep(5);
    await q.stop();
    if (written > last * 40) fail('queue: every enqueue() of a burst writes the whole queue', { written, last });
  } else if (c.what === 'expired') {
    const clock = clockOf(t, true);
    const db = await sqlite(t);
    const s = S.sqliteStore(db);
    for (let i = 0; i < 1500; i++) await s.set(`k${i}`, 1, 1);
    clock.skip(1000);
    for (let i = 0; i < 2000; i++) await s.set('other', i);
    const left = db.prepare('SELECT count(*) AS n FROM bare_kv').get().n;
    if (left > 750) fail('store: sqlite never deletes expired rows', { left });
  } else if (c.what === 'full') {
    const time = async (max: number) => {
      const s = S.memoryStore({ maxEntries: max });
      for (let i = 0; i < 8000; i++) await s.set(`k${i}`, 1, 1e6);
      const at = performance.now();
      for (let i = 0; i < 1000; i++) await s.set(`n${i}`, 1, 1e6);
      return performance.now() - at;
    };
    const best = async (max: number) => Math.min(await time(max), await time(max), await time(max));
    const [full, roomy] = [await best(8000), await best(100_000)];
    if (full > 40 && full > roomy * 20) fail('store: memory scans all entries for each new key when it is full', { full, roomy });
  } else {
    const { createMemory } = await t.lib('memory');
    const scope = { tenantId: 't', userId: 'u' };
    const block = async () => {
      const mem = createMemory();
      const salt = Math.random().toString(36).slice(2, 6);
      for (let i = 0; i < 150; i++) await mem.save(scope, { content: Array.from({ length: 1200 }, (_, k) => `word${salt}${(i * 31 + k * 17) % 3000}`).join(' ') });
      let longest = 0;
      let at = performance.now();
      const began = at;
      const timer = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - at); at = now; }, 1);
      await mem.search(scope, 'word7 word70');
      clearInterval(timer);
      return { longest: Math.max(longest, performance.now() - at), total: performance.now() - began };
    };
    let r = await block();
    for (let i = 0; i < 2 && r.longest > 60 && r.longest > r.total * 0.6; i++) r = await block();
    if (r.longest > 60 && r.longest > r.total * 0.6) fail('memory: search() blocks the event loop until it ends', r);
  }
  return [`cost:${c.what}`];
};

// ---- cases

const STORES: StoreKind[] = ['memory', 'sqlite', 'd1', 'upstash'];
const KEYS = ['a', 'A', 'a%', 'a_', 'a*', 'a?', 'a[b]', 'a\\', 'ab', '', "a'b", 'a"', 'ລາວ', '😀', '\uffff', 'a\0b', '__proto__', '{a}', 'a^', 'a-b'];
const value = (r: Rng): unknown => r.pick<unknown>([0, 1, -1, '', null, true, false, '1', 'null', '{"a":1}', { a: { b: [1, 'x'] } }, [], {}, text(r), 1.5, { __proto__x: 1 }]);
const faultsOf = (r: Rng, max: number, crash: number): Fault[] => Array.from({ length: r.pick([0, 0, 1, 1, 2, 4]) }, () => ({ at: r.int(0, max), after: r.bool(), crash: r.bool(crash) }));
const jobOf = (r: Rng): Job => ({
  due: r.pick(['none', 'none', 'none', 'short', 'long', 'month'] as const), fails: r.pick([0, 0, 0, 1, 2, 9]), retries: r.pick([0, 1, 3]), dur: r.pick([0, 0, 1, 5]),
  thrown: r.pick(['error', 'error', 'error', 'null', 'string', 'bare'] as const), payload: r.pick(['ok', 'ok', 'ok', 'ok', 'ok', 'bigint', 'cycle'] as const), spoils: r.bool(0.05), early: r.bool(0.2)
});
const reqOf = (r: Rng, keys: string[]): Req => ({
  cred: r.pick(['auth', 'apikey', 'cookie', 'none'] as const), user: r.int(1, 2), theme: r.pick([0, 0, 1]), key: r.pick(keys), verb: r.pick(['POST', 'POST', 'POST', 'PUT', 'DELETE', 'GET'] as const),
  query: r.pick(['', '', 'x']), body: r.pick(['{}', '{}', '{"a":1}', '']), type: r.pick(['json', 'json', 'json', 'text', 'multipart'] as const), route: r.pick([0, 0, 1]), wave: r.int(0, 3), delay: r.pick([0, 0, 1, 4])
});
const J: Job = { due: 'none', fails: 0, retries: 3, dur: 0, thrown: 'error', payload: 'ok', spoils: false, early: false };
const L: Life = { jobs: [J], later: true, idle: false, wait: 3, again: false, end: 'stop' };
const Q: Req = { cred: 'auth', user: 1, theme: 0, key: 'k', verb: 'POST', query: '', body: '{}', type: 'json', route: 0, wave: 0, delay: 0 };
/** Mostly retries of one request, with one or two things changed. */
const retriesOf = (r: Rng, keys: string[]): Req[] => {
  const base = reqOf(r, keys);
  return Array.from({ length: r.int(2, 8) }, () => {
    const other: any = reqOf(r, keys);
    const next: any = { ...base, wave: other.wave };
    for (let n = r.int(0, 2); n > 0; n--) { const k = r.pick(Object.keys(base)); next[k] = other[k]; }
    return next;
  });
};
const queue = (over: object): Case => ({ kind: 'queue', store: 'memory', conc: 4, room: 100, claim: 'off', lag: false, hook: 'none', faults: [], lives: [L], ...over });
const idem = (over: object): Case => ({ kind: 'idem', app: 'main', back: 'none', scoped: 'default', limit: 0, end: 'json', faults: [], reqs: [Q, { ...Q, wave: 1 }], ...over });
const op = (o: StoreOp['op'], key = 'a', ttl = 0, tok = 1): StoreOp => ({ op: o, key, ttl, val: { x: tok }, tok });

const area: Area<Case> = {
  id: 10, name: 'durable', title: 'Stores, idempotency, queue, workflow, memory and cron against a model', engines: ['bun', 'http'],
  free: ['key', 'ttl', 'val', 'tok', 'name', 'count', 'max', 'at', 'wait', 'dur', 'fails', 'retries', 'room', 'user', 'theme', 'query', 'body', 'delay', 'wave', 'tenant', 'ns', 'id', 'to', 'words', 'interval', 'slow', 'gap', 'ms'],
  timeoutMs: 15_000,
  seeds: [
    ...STORES.map((store): Case => ({ kind: 'store', store, sops: [op('set', 'a%'), op('set', 'aB'), op('set', 'AB', 5), op('get', 'AB'), op('keys', 'a'), op('keys', 'a%'), op('tick', '', 5), op('get', 'AB'), op('keys', ''), op('incr', 'x', 10), op('incr', 'x', 99), op('tick', '', 10), op('incr', 'x', 10), op('lock', 'x', 10, 1), op('lock', 'x', 10, 2), op('unlock', 'x', 0, 2), op('lock', 'x', 10, 2), op('unlock', 'x', 0, 1), op('lock', 'x', 10, 2), op('del', 'a%'), op('get', 'a%')] })),
    { kind: 'evict', max: 5, eops: [{ use: 'lock', name: 1, cached: false, count: 1 }, { use: 'set', name: 1, cached: true, count: 50 }] },
    idem({}), idem({ app: 'edge' }), idem({ back: 'redis' }), idem({ back: 'upstash', end: 'bytes' }), idem({ end: 'live', reqs: [Q, { ...Q, user: 2, wave: 1 }, { ...Q, wave: 2 }] }), idem({ end: 'schema' }),
    ...(['main', 'edge'] as const).flatMap((app) => [
      idem({ app, reqs: [{ ...Q, verb: 'GET' }, { ...Q, verb: 'GET', wave: 1 }] }),
      idem({ app, reqs: [{ ...Q, cred: 'apikey' }, { ...Q, cred: 'apikey', user: 2, wave: 1 }] }),
      idem({ app, reqs: [{ ...Q, query: 'bob' }, { ...Q, query: 'eve', wave: 1 }] }),
      idem({ app, end: 'response' }), idem({ app, back: 'sqlite', limit: 5, reqs: [{ ...Q, delay: 12 }, { ...Q, wave: 1, delay: 12 }] }),
      idem({ app, back: 'memory', faults: [{ at: 4, after: false, crash: false }] }), idem({ app, back: 'memory', faults: [{ at: 5, after: false, crash: false }] }), idem({ app, back: 'memory', faults: [{ at: 6, after: false, crash: false }] })
    ]),
    queue({}), queue({ store: 'sqlite', lives: [{ ...L, jobs: [{ ...J, due: 'long' }, { ...J, due: 'month' }, { ...J, fails: 9 }], end: 'crash' }] }),
    queue({ hook: 'reject', lives: [{ ...L, jobs: [{ ...J, fails: 9, retries: 0 }] }] }),
    queue({ lives: [{ ...L, jobs: [{ ...J, payload: 'bigint' }, J] }] }),
    queue({ lives: [{ ...L, jobs: [{ ...J, fails: 1, dur: 5 }], wait: 1 }, L] }),
    queue({ claim: 'default', lag: true, lives: [{ ...L, jobs: [{ ...J, due: 'short' }], wait: 0 }, { ...L, jobs: [{ ...J, early: true }] }] }),
    { kind: 'workflow', store: 'sqlite', suspend: true, twin: false, early: false, faults: [], steps: [{ act: 'run', ms: 0, val: 1, same: false }, { act: 'sleep', ms: 1e10, val: 0, same: false }, { act: 'event', ms: 0, val: 0, same: true }, { act: 'event', ms: 0, val: 0, same: true }, { act: 'run', ms: 0, val: { a: 1 }, same: false }] },
    { kind: 'workflow', store: 'memory', suspend: false, twin: true, early: true, faults: [{ at: 5, after: true, crash: true }], steps: [{ act: 'run', ms: 0, val: 1, same: false }, { act: 'sleep', ms: 2, val: 0, same: false }, { act: 'event', ms: 0, val: 0, same: false }] },
    { kind: 'memory', back: 'memory', scopes: [{ tenant: 'a', user: 'b:c', ns: 'd' }, { tenant: 'a:b', user: 'c', ns: 'd' }], mops: [{ does: 'save', scope: 0, id: 'x', to: '', words: 'hi' }, { does: 'save', scope: 0, id: 'y', to: '', words: 'hi' }, { does: 'link', scope: 0, id: 'x', to: 'y', words: '' }, { does: 'get', scope: 1, id: 'x', to: '', words: '' }, { does: 'list', scope: 1, id: '', to: '', words: '' }, { does: 'search', scope: 0, id: '', to: '', words: '' }] },
    { kind: 'cron', every: 'long', interval: 5, now: false, thrown: 'none', onerr: 'none', back: 'none', pods: 1 },
    { kind: 'cron', every: 'short', interval: 1, now: true, thrown: 'error', onerr: 'reject', back: 'none', pods: 1 },
    { kind: 'cron', every: 'short', interval: 1, now: true, thrown: 'none', onerr: 'none', back: 'sqlite', pods: 3 },
    { kind: 'cron', every: 'bad', interval: 2, now: false, thrown: 'none', onerr: 'none', back: 'none', pods: 1 },
    ...(['burst', 'full', 'expired', 'search'] as const).map((what): Case => ({ kind: 'cost', what })),
    { kind: 'stop', stops: [{ call: 'stop', gap: 1 }, { call: 'stop', gap: 0 }], slow: 10, thrown: 'none' }
  ],
  gen(r: Rng): Case {
    const roll = r.next();
    const store = r.pick(STORES);
    if (roll < 0.2) {
      const keys = Array.from({ length: r.int(1, 6) }, () => (r.bool(0.7) ? r.pick(KEYS) : text(r)));
      const ops = ['set', 'set', 'get', 'get', 'del', 'incr', 'incr', 'bump', 'lock', 'lock', 'unlock', 'keys', 'keys', 'tick'] as const;
      return { kind: 'store', store, sops: Array.from({ length: r.int(2, 40) }, () => ({ op: r.pick(ops), key: r.pick(keys), ttl: r.pick([0, 1, 5, 10, 1000, 1e10]), val: value(r), tok: r.int(1, 3) })) };
    }
    if (roll < 0.25) return { kind: 'evict', max: r.pick([1, 2, 5, 20]), eops: Array.from({ length: r.int(1, 8) }, () => ({ use: r.pick(['set', 'get', 'incr', 'lock', 'del'] as const), name: r.int(0, 40), cached: r.bool(), count: r.pick([1, 1, 3, 30]) })) };
    if (roll < 0.5) {
      const keys = r.bool(0.8) ? ['k'] : ['k', text(r), ''];
      return {
        kind: 'idem', app: r.pick(['main', 'edge'] as const), back: r.pick(['none', 'none', 'redis', 'legacy', ...STORES] as const), scoped: r.pick(['default', 'default', 'cookies', 'custom'] as const), limit: r.pick([0, 0, 0, 0, 5]), end: r.pick(ENDS),
        faults: r.bool(0.4) ? faultsOf(r, 14, 0) : [], reqs: r.bool(0.7) ? retriesOf(r, keys) : Array.from({ length: r.int(2, 10) }, () => reqOf(r, keys))
      };
    }
    if (roll < 0.72) {
      return {
        kind: 'queue', store, conc: r.pick([1, 2, 4]), room: r.pick([100, 100, 100, 2, 5]), claim: r.pick(['default', 'off'] as const), lag: r.bool(0.3), hook: r.pick(['none', 'throw', 'reject'] as const), faults: r.bool(0.4) ? faultsOf(r, 16, 0.3) : [],
        lives: Array.from({ length: r.int(1, 3) }, () => ({ jobs: Array.from({ length: r.int(0, 6) }, () => jobOf(r)), later: r.bool(0.7), idle: r.bool(0.2), wait: r.pick([0, 0, 1, 4, 8]), again: r.bool(0.2), end: r.pick(['crash', 'stop'] as const) }))
      };
    }
    if (roll < 0.86) {
      return {
        kind: 'workflow', store, suspend: r.bool(0.6), twin: r.bool(0.2), early: r.bool(0.3), faults: faultsOf(r, 14, 0.6),
        steps: Array.from({ length: r.int(1, 6) }, () => ({ act: r.pick(['run', 'run', 'sleep', 'event'] as const), ms: r.pick([0, 1, 2, 1e10]), val: value(r), same: r.bool() }))
      };
    }
    if (roll < 0.95) {
      const parts = ['a', 'b', 'a:b', 'b:c', ':', '%3A', 'c', 'idx', 'A', '/', '..', text(r)];
      const ids = ['x', 'y', 'X', 'x:y', '__proto__', 'idx', text(r)];
      return {
        kind: 'memory', back: r.pick(['none', ...STORES] as const), scopes: Array.from({ length: r.int(1, 4) }, () => ({ tenant: r.pick(parts), user: r.pick(parts), ns: r.pick(parts) })),
        mops: Array.from({ length: r.int(2, 16) }, () => ({ does: r.pick(['save', 'save', 'save', 'get', 'get', 'update', 'delete', 'link', 'list', 'search'] as const), scope: r.int(0, 3), id: r.pick(ids), to: r.pick(ids), words: text(r) }))
      };
    }
    if (roll < 0.98) {
      return {
        kind: 'cron', every: r.pick(['short', 'short', 'long', 'bad'] as const), interval: r.pick([0, 1, 2, 5, 1000, 1e9, 1e15]), now: r.bool(), thrown: r.pick(['none', 'error', 'null', 'bare'] as const),
        onerr: r.pick(['none', 'throw', 'reject', 'ok'] as const), back: r.pick(['none', 'none', ...STORES] as const), pods: r.int(1, 3)
      };
    }
    if (roll < 0.99) return { kind: 'cost', what: r.pick(['burst', 'full', 'expired', 'search'] as const) };
    return { kind: 'stop', stops: Array.from({ length: r.int(1, 3) }, () => ({ call: r.pick(['stop', 'stop', 'drain'] as const), gap: r.pick([0, 0, 2, 8]) })), slow: r.int(0, 20), thrown: r.pick(['none', 'none', 'error', 'bare'] as const) };
  },
  run(c, t) {
    switch (c.kind) {
      case 'store': return runStore(c, t);
      case 'evict': return runEvict(c, t);
      case 'idem': return runIdem(c, t);
      case 'queue': return runQueue(c, t);
      case 'workflow': return runWorkflow(c, t);
      case 'memory': return runMemory(c, t);
      case 'cost': return runCost(c, t);
      case 'cron': return runCron(c, t);
      default: return runStop(c, t);
    }
  }
};
export default area;
