/** Stores on small stand-ins of their servers, and a clock that a case can move. Shared by the areas. */
import type { Target } from './core.ts';

export type StoreKind = 'memory' | 'sqlite' | 'd1' | 'upstash';
const clone = (v: any): any => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** The dist code reads the time from `Date.now()`, so a case can jump ahead. `frozen` also stops the clock. */
export const clockOf = (t: Target, frozen: boolean) => {
  const real = Date.now;
  const start = real();
  let ahead = 0;
  Date.now = frozen ? () => start + ahead : () => real() + ahead;
  t.cleanup(() => { Date.now = real; });
  return { skip: (ms: number) => { ahead += ms; } };
};

/** The commands that `upstashStore()` and `redisStore()` send, as Redis answers them. */
export const miniRedis = () => {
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

export const sqlite = async (t: Target): Promise<any> => {
  const bun = typeof (globalThis as any).Bun !== 'undefined';
  const mod: any = await import(bun ? 'bun:sqlite' : 'node:sqlite');
  const db = bun ? new mod.Database(':memory:') : new mod.DatabaseSync(':memory:');
  t.cleanup(() => { try { db.close(); } catch {} });
  return db;
};

/** Returns a function that opens the same data again, like a new process does. */
export const openStore = async (t: Target, kind: StoreKind, name?: string, db?: any): Promise<() => any> => {
  const S = await t.lib('store');
  if (kind === 'memory') {
    const s = S.memoryStore({ perWorker: name !== undefined });
    // Another process never shares objects with this one
    return () => ({ ...s, get: async (k: string) => clone(await s.get(k)), set: async (k: string, v: any, ttl: any) => s.set(k, clone(v), ttl) });
  }
  if (kind === 'upstash') {
    const run = miniRedis();
    const fetchImpl = async (_url: any, init: any) => {
      try { return Response.json({ result: run(JSON.parse(init.body)) }); } catch (e: any) { return Response.json({ error: e.message }); }
    };
    return () => S.upstashStore({ url: 'http://redis.test/', token: 'x', fetchImpl, prefix: name });
  }
  db ??= await sqlite(t);
  if (kind === 'sqlite') return () => S.sqliteStore(db, { tableName: name });
  const d1 = {
    prepare: (sql: string) => ({
      bind: (...p: any[]) => ({
        first: async () => db.prepare(sql).get(...p) ?? null,
        run: async () => { db.prepare(sql).run(...p); return { success: true }; },
        all: async () => ({ results: db.prepare(sql).all(...p) })
      })
    })
  };
  return () => S.d1Store(d1, { tableName: name });
};
