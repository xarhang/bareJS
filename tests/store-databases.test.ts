// The stores on a real Redis and a real PostgreSQL, with the clients that the documentation names.
// Needs TEST_REDIS_URL and TEST_POSTGRES_URL, which CI sets. Without them it is skipped.
import { afterAll, describe, expect, it } from 'bun:test';
import { postgresStore } from '../examples/postgres-store';
import { redisClientStore, type BareStore } from '../src/utils/store';

const redisUrl = process.env.TEST_REDIS_URL;
const pgUrl = process.env.TEST_POSTGRES_URL;
const isBun = typeof (globalThis as any).Bun !== 'undefined' && Boolean(process.versions.bun);
const run = crypto.randomUUID().slice(0, 8);
// By a variable, so that nothing loads them, or their types, without a database
const load = (name: string): Promise<any> => import(name);

const checkStore = (name: string, make: () => Promise<BareStore>): void => {
  it(name, async () => {
    const store = await make();
    try {
      await store.set('user', { name: 'ສອນ' }, 5000);
      expect(await store.get('user')).toEqual({ name: 'ສອນ' });
      await store.set('short', 1, 30);
      await new Promise((r) => setTimeout(r, 60));
      expect(await store.get('short')).toBeUndefined();
      await store.del('user');
      expect(await store.get('user')).toBeUndefined();

      const counts = await Promise.all(Array.from({ length: 100 }, () => store.incr('hits', 5000)));
      expect(new Set(counts.map((c) => c.count)).size).toBe(100);
      expect(Math.max(...counts.map((c) => c.count))).toBe(100);

      const winners = await Promise.all(Array.from({ length: 30 }, (_, i) => store.lock!('job', `t${i}`, 5000)));
      expect(winners.filter(Boolean).length).toBe(1);
      const owner = `t${winners.indexOf(true)}`;
      expect(await store.lock!('job', owner, 5000)).toBe(true);
      await store.unlock!('job', 'someone else');
      expect(await store.lock!('job', 'other', 5000)).toBe(false);
      await store.unlock!('job', owner);
      expect(await store.lock!('job', 'other', 30)).toBe(true);
      await new Promise((r) => setTimeout(r, 60));
      expect(await store.lock!('job', 'next', 5000)).toBe(true);

      for (const key of ['p%_a', 'pXYa', 'p*[a', 'p\\q']) await store.set(key, 1, 5000);
      expect(await store.keys!('p%')).toEqual(['p%_a']);
      expect(await store.keys!('p*[')).toEqual(['p*[a']);
      expect(await store.keys!('p\\')).toEqual(['p\\q']);
    } finally {
      await store.close!();
    }
  });
};

describe.skipIf(!redisUrl)('redisClientStore() on a real Redis', () => {
  const store = (client: any, name: string) => redisClientStore(client, { prefix: `${run}:${name}:` });

  checkStore('ioredis 6', async () => store(new (await load('ioredis')).default(redisUrl), 'io6'));
  checkStore('ioredis 5', async () => store(new (await load('ioredis5')).default(redisUrl), 'io5'));
  checkStore('ioredis with keyPrefix', async () =>
    store(new (await load('ioredis')).default(redisUrl, { keyPrefix: 'app[1]:' }), 'iop'));
  checkStore('node-redis', async () => store(await (await load('redis')).createClient({ url: redisUrl }).connect(), 'nr'));
  if (isBun) checkStore('Bun.RedisClient', async () => store(new (globalThis as any).Bun.RedisClient(redisUrl), 'bun'));

  it('keys() finds all keys of the store in a large database', async () => {
    const client = await (await load('redis')).createClient({ url: redisUrl }).connect();
    const fill = "for i = 1, 300000 do redis.call('SET', ARGV[1] .. i, '1', 'PX', 60000) end";
    await client.sendCommand(['EVAL', fill, '0', `other-${run}:`]);
    const large = store(client, 'large');
    for (let i = 0; i < 50; i++) await large.set(`wf:${i}`, i, 60_000);
    expect((await large.keys!('wf:')).length).toBe(50);
    await large.close!();
  }, 30_000);
});

describe.skipIf(!pgUrl)('postgresStore() of examples/ on a real PostgreSQL', () => {
  const table = (name: string) => `t_${run}_${name}`;
  const pool = async (options: object = {}) => new (await load('pg')).default.Pool({ connectionString: pgUrl, ...options });

  afterAll(async () => {
    const db = await pool();
    const { rows } = await db.query(`SELECT tablename FROM pg_tables WHERE tablename LIKE $1`, [`t\\_${run}\\_%`]);
    for (const row of rows) await db.query(`DROP TABLE "${row.tablename}"`);
    await db.query(`DROP ROLE IF EXISTS "app_${run}"`);
    await db.end();
  });

  checkStore('pg', async () => postgresStore(await pool(), { tableName: table('pg') }));
  checkStore('pg with a schema', async () => postgresStore(await pool(), { tableName: table('Schema'), schema: 'public' }));
  checkStore('postgres.js', async () =>
    postgresStore((await load('postgres')).default(pgUrl, { onnotice() {} }), { tableName: table('js') }));
  if (isBun) checkStore('Bun.SQL', async () => postgresStore(new (globalThis as any).Bun.SQL(pgUrl), { tableName: table('bun') }));

  it('several instances may make the table at the same time', async () => {
    const pools = await Promise.all(Array.from({ length: 8 }, () => pool({ max: 1 })));
    try {
      await Promise.all(pools.map((p) => p.query('SELECT 1')));
      for (let round = 0; round < 15; round++) {
        const results = await Promise.all(pools.map((p) => postgresStore(p, { tableName: table(`r${round}`) }).incr('k', 1000)));
        expect(Math.max(...results.map((r) => r.count))).toBe(8);
      }
    } finally {
      await Promise.all(pools.map((p) => p.end()));
    }
  });

  it('a role that may not create tables can use one that is there', async () => {
    const admin = await pool();
    const name = table('role');
    await postgresStore(admin, { tableName: name }).set('k', 1);
    await admin.query(`CREATE ROLE "app_${run}"`);
    await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "${name}" TO "app_${run}"`);
    const limited = await pool({ max: 1 });
    try {
      await limited.query(`SET ROLE "app_${run}"`);
      expect(await postgresStore(limited, { tableName: name }).get('k')).toBe(1);
      await expect(postgresStore(limited, { tableName: table('new') }).get('k')).rejects.toThrow(/permission denied/);
    } finally {
      await limited.end();
      await admin.end();
    }
  });
});
