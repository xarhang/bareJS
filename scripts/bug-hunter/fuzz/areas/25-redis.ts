/**
 * `redisClientStore()` and `redisStore()` on a real Redis, with each client that the documentation names, and several
 * machines at once: every machine is a store with a connection of its own.
 */
import type { Rng } from '../../prng.ts';
import { fail, sleep, text, Violation, type Area, type Target } from '../core.ts';

type Lib = 'bun' | 'ioredis' | 'ioredis5' | 'ioredis-prefix' | 'node-redis';
interface Op { op: 'set' | 'get' | 'del' | 'incr' | 'lock' | 'unlock' | 'keys' | 'wait'; by: number; key: string; short: boolean; val: unknown; tok: number }
type Case =
  | { kind: 'model'; libs: Lib[]; rops: Op[] }
  | { kind: 'race'; libs: Lib[]; what: 'incr' | 'lock' | 'takeover' | 'limit' | 'token'; each: number }
  | { kind: 'many'; lib: Lib; mine: number; others: boolean; key: string };

const base = process.env.FUZZ_REDIS_URL ?? '';
const isBun = typeof (globalThis as any).Bun !== 'undefined';
const SHORT = 60;
const LONG = 30_000;
const load = (name: string): Promise<any> => import(name);
const clean = (s: unknown): string => String(s).toWellFormed();
const inspect = (v: unknown): string => JSON.stringify(v) ?? 'undefined';

const fixLib = (lib: Lib): Lib => (lib === 'bun' && !isBun ? 'node-redis' : lib);
/** The database for the case with many keys of other programs: every `keys()` there reads all of them. */
const crowded = (): string => { const u = new URL(base); u.pathname = '/9'; return u.href; };
const connect = async (lib: Lib, t: Target, url = base): Promise<any> => {
  if (lib === 'bun') { const c = new (globalThis as any).Bun.RedisClient(url); t.cleanup(() => c.close()); return c; }
  if (lib === 'node-redis') { const c = await (await load('redis')).createClient({ url }).on('error', () => {}).connect(); t.cleanup(() => c.destroy()); return c; }
  const Redis = (await load(lib === 'ioredis5' ? 'ioredis5' : 'ioredis')).default;
  const c = new Redis(url, lib === 'ioredis-prefix' ? { keyPrefix: 'app[1]*:' } : {});
  c.on('error', () => {});
  t.cleanup(() => c.disconnect());
  return c;
};
let cases = 0;
/** Stores that share their keys, each with its own connection. A keyPrefix of the client belongs to the key. */
const machines = async (libs: Lib[], t: Target, url = base): Promise<{ stores: any[]; clients: any[]; prefix: string }> => {
  const { redisClientStore } = await t.lib('store');
  const fixed = libs.slice(0, 6).map(fixLib);
  if (fixed.length === 0) fixed.push('node-redis');
  if (fixed.includes('ioredis-prefix')) fixed.fill('ioredis-prefix');
  const clients = await Promise.all(fixed.map((lib) => connect(lib, t, url)));
  const prefix = `fuzz:${process.pid.toString(36)}${Date.now().toString(36)}${(cases++).toString(36)}:`;
  return { clients, prefix, stores: clients.map((c) => redisClientStore(c, { prefix })) };
};

const runModel = async (c: Extract<Case, { kind: 'model' }>, t: Target): Promise<string[]> => {
  const { stores } = await machines(c.libs, t);
  const values = new Map<string, { v: unknown; short: boolean }>();
  const counts = new Map<string, { n: number; short: boolean; resetAt: number }>();
  const locks = new Map<string, { tok: number; short: boolean }>();
  const seen = new Set<string>();
  // Entries with a short time live until the next `wait`. A step that is slow by itself is not judged.
  let since = 0;
  const slow = () => performance.now() - since > SHORT * 0.6;
  const wait = async () => {
    await sleep(SHORT + 25);
    for (const m of [values, counts, locks]) for (const [k, e] of m) if (e.short) m.delete(k);
  };
  const short = () => [values, counts, locks].some((m) => [...(m as Map<string, { short: boolean }>).values()].some((e) => e.short));
  for (const o of c.rops.slice(0, 40)) {
    if (short() && slow()) await wait();
    const s = stores[Math.abs(o.by) % stores.length];
    const key = clean(o.key);
    const ttl = o.short ? SHORT : LONG;
    if (o.short && !short()) since = performance.now();
    if (o.op === 'wait') await wait();
    else if (o.op === 'set') { await s.set(`v:${key}`, o.val, ttl); values.set(key, { v: o.val, short: o.short }); }
    else if (o.op === 'del') { await s.del(`v:${key}`); values.delete(key); }
    else if (o.op === 'get') {
      const got = await s.get(`v:${key}`);
      if (inspect(got) !== inspect(values.get(key)?.v) && !(short() && slow())) fail('redis store: get() gives another value than set() stored', { key, got, expected: values.get(key)?.v });
    } else if (o.op === 'incr') {
      const old = counts.get(key);
      const r = await s.incr(`n:${key}`, ttl);
      if (short() && slow()) { counts.delete(key); await s.del(`n:${key}`); continue; }
      if (r.count !== (old?.n ?? 0) + 1) fail('redis store: a counter is wrong', { key, got: r.count, expected: (old?.n ?? 0) + 1 });
      if (old && Math.abs(r.resetAt - old.resetAt) > 40) fail('redis store: a later count moves the end of the window', { key, moved: r.resetAt - old.resetAt });
      if (!old && Math.abs(r.resetAt - Date.now() - ttl) > 40) fail('redis store: the window of a counter has a wrong end', { key, left: r.resetAt - Date.now(), ttl });
      counts.set(key, old ? { ...old, n: r.count } : { n: 1, short: o.short, resetAt: r.resetAt });
    } else if (o.op === 'lock') {
      const held = locks.get(key);
      const got = await s.lock(`l:${key}`, `t${o.tok}`, ttl);
      if (short() && slow()) { if (got) locks.set(key, { tok: o.tok, short: o.short }); continue; }
      if (got !== (!held || held.tok === o.tok)) fail(got ? 'redis store: two owners have one lock' : 'redis store: a free lock is refused', { key, held: held?.tok, asked: o.tok });
      if (got) locks.set(key, { tok: o.tok, short: o.short });
    } else if (o.op === 'unlock') { await s.unlock(`l:${key}`, `t${o.tok}`); if (locks.get(key)?.tok === o.tok) locks.delete(key); }
    else {
      const got = [...await s.keys(`v:${key}`)].sort();
      const expected = [...values.keys()].filter((k) => k.startsWith(key)).map((k) => `v:${k}`).sort();
      if (inspect(got) !== inspect(expected) && !(short() && slow())) fail('redis store: keys() gives the wrong keys', { prefix: `v:${key}`, got, expected });
    }
    seen.add(`model:${o.op}:${o.short}`);
  }
  return [...seen];
};

const runRace = async (c: Extract<Case, { kind: 'race' }>, t: Target): Promise<string[]> => {
  const { stores, clients, prefix } = await machines(c.libs, t);
  const each = Math.max(1, Math.min(c.each, 200));
  const all = <T>(f: (i: number, k: number) => Promise<T>): Promise<T[]> => Promise.all(stores.flatMap((_, i) => Array.from({ length: each }, (_, k) => f(i, k))));
  const total = stores.length * each;
  const counted = (counts: number[]) => { if (new Set(counts).size !== total || Math.max(...counts) !== total) fail('redis store: machines that count at once lose counts', { total, different: new Set(counts).size, highest: Math.max(...counts) }); };
  const oneOf = (got: boolean[]) => { if (got.filter(Boolean).length !== 1) fail('redis store: machines that ask at once do not get exactly one lock', { asked: total, got: got.filter(Boolean).length }); };
  if (c.what === 'incr') counted((await all((i) => stores[i].incr('n', LONG))).map((r: any) => r.count));
  else if (c.what === 'lock' || c.what === 'takeover') {
    if (c.what === 'takeover') { await stores[0].lock('l', 'gone', 20); await sleep(35); }
    const got = await all((i, k) => stores[i].lock('l', `${i}:${k}`, LONG));
    oneOf(got as boolean[]);
    const winner = got.indexOf(true);
    // The others give back what they do not have, and the lock stays
    await all((i, k) => (i * each + k === winner ? Promise.resolve() : stores[i].unlock('l', `${i}:${k}`)));
    if (await stores[0].lock('l', 'next', LONG)) fail('redis store: a lock is taken from its owner by the unlock() of another', {});
  } else {
    // redisStore() knows send() of Bun and the methods of ioredis
    const { redisStore } = await t.lib();
    const usable = clients.map((x, i) => (typeof x.sendCommand === 'function' && typeof x.pexpire !== 'function' ? null : redisStore(x, { prefix: `${prefix}r${i * 0}:` })));
    if (usable.some((s) => s === null)) return ['race:none'];
    if (c.what === 'limit') counted((await all((i) => usable[i]!.increment('ip', LONG))).map((r: any) => r.count));
    else oneOf((await all((i) => usable[i]!.acquireToken('key', LONG))).map((x: any) => x !== null && x !== false && x !== undefined));
  }
  return [`race:${c.what}:${stores.length}`];
};

let filled = 0;
const runMany = async (c: Extract<Case, { kind: 'many' }>, t: Target): Promise<string[]> => {
  const { stores } = await machines([c.lib], t, c.others ? crowded() : base);
  if (c.others && Date.now() - filled > 240_000) {
    // Again before they expire
    filled = Date.now();
    const admin = await connect('node-redis', t, crowded());
    await admin.sendCommand(['EVAL', "for i = 1, 300000 do redis.call('SET', ARGV[1] .. i, '1', 'PX', 300000) end", '0', 'other:']);
  }
  const mine = Math.max(1, Math.min(c.mine, 3000));
  const key = clean(c.key);
  const names = Array.from({ length: mine }, (_, i) => `${key}${i}`);
  await Promise.all(names.map((n) => stores[0].set(n, 1, LONG)));
  await stores[0].set(`x${key}`, 1, LONG);
  const got: string[] = await stores[0].keys(key);
  const wanted = `x${key}`.startsWith(key) ? [...names, `x${key}`] : names;
  if (new Set(got).size !== got.length) fail('redis store: keys() gives a key twice', { got: got.length, different: new Set(got).size });
  if (got.length !== wanted.length) fail('redis store: keys() does not find all keys', { got: got.length, expected: wanted.length, others: c.others, prefix: key });
  return [`many:${c.others}`];
};

const LIBS: Lib[] = ['bun', 'ioredis', 'ioredis5', 'ioredis-prefix', 'node-redis'];
const WHATS = ['incr', 'lock', 'takeover', 'limit', 'token'] as const;
const KEYS = ['a', 'ab', 'a*', 'a?', 'a[b]', 'a\\', 'a%', '', 'ລາວ', ':'];
const step = (op: Op['op'], key = 'a', more: Partial<Op> = {}): Op => ({ op, by: 0, key, short: false, val: 1, tok: 1, ...more });

const area: Area<Case> = {
  id: 25, name: 'redis', title: 'Redis stores on a real Redis, with several machines at once', engines: ['bun', 'http'], needs: 'redis',
  timeoutMs: 20_000,
  free: ['key', 'val', 'by', 'each', 'mine'],
  seeds: [
    ...LIBS.map((lib): Case => ({ kind: 'model', libs: [lib], rops: [step('set', 'a*', { val: { a: ['ລາວ'] } }), step('set', 'ab'), step('get', 'a*'), step('keys', 'a*'), step('incr'), step('incr'), step('lock'), step('lock', 'a', { tok: 2 }), step('unlock', 'a', { tok: 2 }), step('lock', 'a', { tok: 3 }), step('incr', 'b', { short: true }), step('wait'), step('incr', 'b')] })),
    ...WHATS.map((what): Case => ({ kind: 'race', libs: ['ioredis', 'ioredis', 'ioredis5', 'ioredis'], what, each: 20 })),
    { kind: 'many', lib: 'node-redis', mine: 50, others: true, key: 'wf:' }
  ],
  gen(r: Rng): Case {
    const libs = Array.from({ length: r.int(1, 5) }, () => r.pick(LIBS));
    const k = r.int(0, 9);
    if (k === 0) return { kind: 'many', lib: r.pick(LIBS), mine: r.pick([1, 9, 10, 11, 99, 1000, 3000]), others: r.bool(0.3), key: r.pick(KEYS) };
    if (k <= 3) return { kind: 'race', libs, what: r.pick(WHATS), each: r.pick([1, 2, 10, 50, 200]) };
    return { kind: 'model', libs, rops: Array.from({ length: r.int(2, 25) }, () => ({ op: r.pick(['set', 'set', 'get', 'get', 'del', 'incr', 'incr', 'lock', 'lock', 'unlock', 'keys', 'wait'] as const), by: r.int(0, 4), key: r.bool(0.85) ? r.pick(KEYS) : text(r), short: r.bool(0.2), val: r.pick([0, null, false, '', '5', 'null', [1], { __proto__x: 1 }, 'ລາວ', text(r).toWellFormed()]), tok: r.int(1, 3) })) };
  },
  async run(c, t) {
    try { return await (c.kind === 'model' ? runModel(c, t) : c.kind === 'race' ? runRace(c, t) : runMany(c, t)); }
    catch (e: any) { if (e instanceof Violation) throw e; return fail('redis store: a call fails', `${e?.name}: ${e?.message}\n${e?.stack}`); }
  }
};
export default area;
