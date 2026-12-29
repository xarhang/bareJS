import { describe, expect, it } from 'bun:test';
import { postgresStore, type PostgresClientLike } from '../examples/postgres-store';
import {
  redisClientStore,
  toCacheStore,
  toIdempotencyStore,
  toRateLimitStore,
  type RedisClientLike
} from '../src/utils/store';
import { defineWorkflow } from '../src/utils/workflow';

function createMockPg(mode: 'query' | 'unsafe' = 'query') {
  const rows = new Map<string, { k: string; v: string; expires_at: string }>();
  const statements: string[] = [];
  let closedCount = 0;

  const handle = async (sql: string, params: any[] = []): Promise<any[]> => {
    statements.push(sql);
    if (sql.startsWith('SELECT to_regclass')) return [{ found: statements.some((x) => x.startsWith('CREATE TABLE')) }];
    if (sql.startsWith('CREATE TABLE') || sql.startsWith('CREATE INDEX')) return [];

    if (sql.startsWith('SELECT v, expires_at FROM')) {
      const row = rows.get(String(params[0]));
      return row ? [{ v: row.v, expires_at: row.expires_at }] : [];
    }

    if (sql.startsWith('DELETE FROM') && sql.includes('IN (SELECT')) {
      const now = Number(params[0]);
      const limit = Number(params[1]);
      let deleted = 0;
      for (const [k, r] of rows.entries()) {
        if (deleted >= limit) break;
        const exp = Number(r.expires_at);
        if (exp > 0 && exp <= now) {
          rows.delete(k);
          deleted++;
        }
      }
      return [];
    }

    if (sql.startsWith('DELETE FROM') && sql.includes('expires_at <=')) {
      const k = String(params[0]);
      const now = Number(params[1]);
      const r = rows.get(k);
      if (r && Number(r.expires_at) > 0 && Number(r.expires_at) <= now) rows.delete(k);
      return [];
    }

    if (sql.startsWith('DELETE FROM') && sql.includes('AND v =')) {
      const k = String(params[0]);
      const v = String(params[1]);
      const r = rows.get(k);
      if (r && r.v === v) rows.delete(k);
      return [];
    }

    if (sql.startsWith('DELETE FROM')) {
      rows.delete(String(params[0]));
      return [];
    }

    if (sql.startsWith('INSERT INTO') && sql.includes('RETURNING v, expires_at')) {
      const k = String(params[0]);
      const exp = Number(params[1]);
      const now = Number(params[2]);
      const existing = rows.get(k);
      if (!existing || (Number(existing.expires_at) > 0 && Number(existing.expires_at) <= now)) {
        const next = { k, v: '1', expires_at: String(exp) };
        rows.set(k, next);
        return [{ v: next.v, expires_at: next.expires_at }];
      }
      const nextCount = String(Number(existing.v) + 1);
      const nextExp = Number(existing.expires_at) > exp ? existing.expires_at : existing.expires_at;
      const next = { k, v: nextCount, expires_at: String(Number(existing.expires_at) > now ? existing.expires_at : exp) };
      rows.set(k, next);
      void nextExp;
      return [{ v: next.v, expires_at: next.expires_at }];
    }

    if (sql.startsWith('INSERT INTO') && sql.includes('RETURNING k')) {
      const k = String(params[0]);
      const v = String(params[1]);
      const exp = Number(params[2]);
      const now = Number(params[3]);
      const existing = rows.get(k);
      if (!existing || existing.v === v || (Number(existing.expires_at) > 0 && Number(existing.expires_at) <= now)) {
        rows.set(k, { k, v, expires_at: String(exp) });
        return [{ k }];
      }
      return [];
    }

    if (sql.startsWith('INSERT INTO')) {
      const k = String(params[0]);
      rows.set(k, { k, v: String(params[1]), expires_at: String(params[2]) });
      return [];
    }

    if (sql.startsWith('SELECT k, expires_at FROM')) {
      const prefix = String(params[0]);
      const pattern = String(params[1]);
      // Convert escaped LIKE pattern to RegExp to verify SQL escaping
      let reStr = '^';
      for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i]!;
        if (ch === '\\' && i + 1 < pattern.length) {
          reStr += pattern[++i]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        } else if (ch === '%') {
          reStr += '.*';
        } else if (ch === '_') {
          reStr += '.';
        } else {
          reStr += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }
      }
      reStr += '$';
      const re = new RegExp(reStr);
      return [...rows.values()]
        .filter((r) => prefix === '' || re.test(r.k))
        .map((r) => ({ k: r.k, expires_at: r.expires_at }));
    }

    throw new Error(`Unhandled mock SQL: ${sql}`);
  };

  const client: PostgresClientLike =
    mode === 'query'
      ? {
          query: async (sql, params) => ({ rows: await handle(sql, params) }),
          end: async () => { closedCount++; }
        }
      : {
          unsafe: async (sql, params) => handle(sql, params),
          close: async () => { closedCount++; }
        };

  return { client, rows, statements, getClosedCount: () => closedCount };
}

function createMockRedis(mode: 'send' | 'ioredis' = 'send') {
  const data = new Map<string, { v: string; expiresAt: number }>();
  let closedCount = 0;

  const isLive = (key: string): boolean => {
    const entry = data.get(key);
    if (!entry) return false;
    if (entry.expiresAt > 0 && Date.now() >= entry.expiresAt) {
      data.delete(key);
      return false;
    }
    return true;
  };

  const exec = async (cmd: string, args: Array<string | number>): Promise<any> => {
    const upper = cmd.toUpperCase();
    if (upper === 'GET') {
      const k = String(args[0]);
      return isLive(k) ? data.get(k)!.v : null;
    }
    if (upper === 'SET') {
      const k = String(args[0]);
      const v = String(args[1]);
      let nx = false;
      let px = 0;
      for (let i = 2; i < args.length; i++) {
        const flag = String(args[i]).toUpperCase();
        if (flag === 'NX') nx = true;
        if (flag === 'PX') px = Number(args[++i]);
      }
      if (nx && isLive(k)) return null;
      data.set(k, { v, expiresAt: px > 0 ? Date.now() + px : 0 });
      return 'OK';
    }
    if (upper === 'DEL') {
      return data.delete(String(args[0])) ? 1 : 0;
    }
    if (upper === 'INCR') {
      const k = String(args[0]);
      const cur = isLive(k) ? Number(data.get(k)!.v) : 0;
      const next = cur + 1;
      const exp = isLive(k) ? data.get(k)!.expiresAt : 0;
      data.set(k, { v: String(next), expiresAt: exp });
      return next;
    }
    if (upper === 'PEXPIRE') {
      const k = String(args[0]);
      if (!isLive(k)) return 0;
      data.get(k)!.expiresAt = Date.now() + Number(args[1]);
      return 1;
    }
    if (upper === 'PTTL') {
      const k = String(args[0]);
      if (!isLive(k)) return -2;
      const exp = data.get(k)!.expiresAt;
      return exp === 0 ? -1 : Math.max(0, exp - Date.now());
    }
    if (upper === 'EVAL') {
      const script = String(args[0]);
      const k = String(args[2]);
      if (script.includes("redis.call('INCR'")) {
        const ms = Number(args[3]);
        const c = await exec('INCR', [k]);
        if (c === 1) await exec('PEXPIRE', [k, ms]);
        let t = await exec('PTTL', [k]);
        if (t < 0) {
          await exec('PEXPIRE', [k, ms]);
          t = ms;
        }
        return [c, t];
      }
      if (script.includes("redis.call('SET'")) {
        const token = String(args[3]);
        const ms = Number(args[4]);
        const cur = await exec('GET', [k]);
        if (cur !== null && cur !== token) return 0;
        data.set(k, { v: token, expiresAt: Date.now() + ms });
        return 1;
      }
      if (script.includes("redis.call('DEL'")) {
        const token = String(args[3]);
        const cur = await exec('GET', [k]);
        if (cur === token) {
          data.delete(k);
          return 1;
        }
        return 0;
      }
      throw new Error(`Unhandled Lua: ${script}`);
    }
    if (upper === 'SCAN') {
      const cursor = Number(args[0]);
      const matchIdx = args.findIndex((a) => String(a).toUpperCase() === 'MATCH');
      const pattern = matchIdx >= 0 ? String(args[matchIdx + 1]) : '*';
      let reStr = '^';
      for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i]!;
        if (ch === '\\' && i + 1 < pattern.length) {
          reStr += pattern[++i]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        } else if (ch === '*') {
          reStr += '.*';
        } else if (ch === '?') {
          reStr += '.';
        } else {
          reStr += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }
      }
      reStr += '$';
      const re = new RegExp(reStr);
      const matching = [...data.keys()].filter((k) => isLive(k) && re.test(k));
      // Return 2 keys per page to exercise multi-page SCAN loops
      const pageSize = 2;
      const page = matching.slice(cursor, cursor + pageSize);
      const next = cursor + pageSize < matching.length ? String(cursor + pageSize) : '0';
      return [next, page];
    }
    throw new Error(`Unhandled Redis cmd: ${upper}`);
  };

  const client: RedisClientLike =
    mode === 'send'
      ? {
          send: (cmd, args = []) => exec(cmd, args),
          quit: async () => { closedCount++; }
        }
      : {
          get: (k) => exec('GET', [k]),
          set: (k, v, ...rest) => exec('SET', [k, v, ...rest]),
          del: (k) => exec('DEL', [k]),
          incr: (k) => exec('INCR', [k]),
          pexpire: (k, ms) => exec('PEXPIRE', [k, ms]),
          pttl: (k) => exec('PTTL', [k]),
          eval: (script, n, ...rest) => exec('EVAL', [script, n, ...rest]),
          scan: (cursor, ...rest) => exec('SCAN', [cursor, ...rest]),
          disconnect: async () => { closedCount++; }
        };

  return { client, data, getClosedCount: () => closedCount };
}

describe('postgresStore() of examples/', () => {
  it('validates client, tableName, and schema against invalid inputs / SQL injection', () => {
    expect(() => postgresStore({} as any)).toThrow(TypeError);
    const { client } = createMockPg();
    expect(() => postgresStore(client, { tableName: 'bad; DROP TABLE users;' })).toThrow(/Invalid PostgreSQL tableName/);
    expect(() => postgresStore(client, { schema: 'public" ; --' })).toThrow(/Invalid PostgreSQL schema/);
  });

  it('handles CRUD, TTL expiry, string BIGINT timestamps, incr, locks, escaped keys, and bridges (query mode)', async () => {
    const pg = createMockPg('query');
    const store = postgresStore(pg.client, { schema: 'app', tableName: 'kv_state' });

    await store.set('user:1', { name: 'Sar' }, 1000);
    expect(await store.get('user:1')).toEqual({ name: 'Sar' });
    expect(pg.statements.some((s) => s.includes('"app"."kv_state"'))).toBe(true);

    // Expire manually and verify lazy prune
    pg.rows.get('user:1')!.expires_at = String(Date.now() - 10);
    expect(await store.get('user:1')).toBeUndefined();
    expect(pg.rows.has('user:1')).toBe(false);

    // incr + reset after expiry
    const c1 = await store.incr('rl:ip', 5000);
    const c2 = await store.incr('rl:ip', 5000);
    expect(c1.count).toBe(1);
    expect(c2.count).toBe(2);
    expect(typeof c2.resetAt).toBe('number');
    pg.rows.get('rl:ip')!.expires_at = String(Date.now() - 5);
    const c3 = await store.incr('rl:ip', 5000);
    expect(c3.count).toBe(1);

    // lock acquire, contention, renewal, expired takeover, owner-checked unlock
    expect(await store.lock!('job:1', 'owner-a', 5000)).toBe(true);
    expect(await store.lock!('job:1', 'owner-b', 5000)).toBe(false);
    expect(await store.lock!('job:1', 'owner-a', 5000)).toBe(true);
    await store.unlock!('job:1', 'owner-b'); // wrong owner ignored
    expect(await store.lock!('job:1', 'owner-b', 5000)).toBe(false);
    await store.unlock!('job:1', 'owner-a');
    expect(await store.lock!('job:1', 'owner-b', 5000)).toBe(true);

    // LIKE wildcard escaping in keys()
    await store.set('p_1:a', 1);
    await store.set('pX1:b', 2);
    await store.set('p%2:c', 3);
    expect(await store.keys!('p_1:')).toEqual(['p_1:a']);
    expect(await store.keys!('p%2:')).toEqual(['p%2:c']);

    // Bridges + workflow integration
    const rl = toRateLimitStore(store);
    expect((await rl.increment('client-1', 1000)).count).toBe(1);
    const cache = toCacheStore(store);
    await cache.put('k1', new Response('cached-ok'));
    expect(await (await cache.match('k1'))?.text()).toBe('cached-ok');
    const idem = toIdempotencyStore(store);
    const tok = await idem.acquireToken!('req-1', 5000);
    expect(typeof tok).toBe('string');
    await idem.release('req-1', tok!);

    const wf = defineWorkflow('pg-order', async (input: { n: number }, step) => {
      const doubled = await step.run('double', () => input.n * 2);
      return { doubled };
    }, { store });
    const run = await wf.start({ n: 21 });
    expect((await wf.status(run.runId))?.output).toEqual({ doubled: 42 });

    await store.close!();
    await store.close!();
    expect(pg.getClosedCount()).toBe(1);
  });

  it('works with unsafe() clients (postgres.js / Bun.sql)', async () => {
    const pg = createMockPg('unsafe');
    const store = postgresStore(pg.client);
    await store.set('hello', 'world');
    expect(await store.get('hello')).toBe('world');
    await store.del('hello');
    expect(await store.get('hello')).toBeUndefined();
    await store.close!();
    expect(pg.getClosedCount()).toBe(1);
  });
});

describe('redisClientStore', () => {
  it('rejects incompatible clients', () => {
    expect(() => redisClientStore({} as any)).toThrow(TypeError);
  });

  it('supports send() clients (Bun.redis) with Lua incr/lock/unlock and multi-page SCAN', async () => {
    const redis = createMockRedis('send');
    const store = redisClientStore(redis.client, { prefix: 't:' });

    await store.set('a', { ok: true }, 2000);
    expect(await store.get('a')).toEqual({ ok: true });
    await store.set('b', 'str');
    await store.set('c', 3);
    await store.set('d', 4);
    await store.set('other:1', 99);

    const all = (await store.keys!('')).sort();
    expect(all).toEqual(['a', 'b', 'c', 'd', 'other:1']);
    expect(await store.keys!('other:')).toEqual(['other:1']);

    expect((await store.incr('cnt', 5000)).count).toBe(1);
    expect((await store.incr('cnt', 5000)).count).toBe(2);

    expect(await store.lock!('lk', 't1', 5000)).toBe(true);
    expect(await store.lock!('lk', 't2', 5000)).toBe(false);
    expect(await store.lock!('lk', 't1', 5000)).toBe(true);
    await store.unlock!('lk', 't2');
    expect(await store.lock!('lk', 't2', 5000)).toBe(false);
    await store.unlock!('lk', 't1');
    expect(await store.lock!('lk', 't2', 5000)).toBe(true);

    const rl = toRateLimitStore(store);
    expect((await rl.increment('u1', 1000)).count).toBe(1);

    const wf = defineWorkflow('redis-job', async (input: { v: string }, step) => {
      return step.run('echo', () => input.v.toUpperCase());
    }, { store });
    const run = await wf.start({ v: 'ok' });
    expect((await wf.status(run.runId))?.output).toBe('OK');

    await store.close!();
    await store.close!();
    expect(redis.getClosedCount()).toBe(1);
  });

  it('supports ioredis-style method clients', async () => {
    const redis = createMockRedis('ioredis');
    const store = redisClientStore(redis.client);
    await store.set('x', 123);
    expect(await store.get('x')).toBe(123);
    await store.del('x');
    expect(await store.get('x')).toBeUndefined();
    expect((await store.incr('k', 1000)).count).toBe(1);
    expect(await store.lock!('l', 'a', 1000)).toBe(true);
    await store.unlock!('l', 'a');
    await store.close!();
    expect(redis.getClosedCount()).toBe(1);
  });
});
