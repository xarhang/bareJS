import { describe, expect, it } from 'bun:test';
import { createQueue } from '../src/utils/queue';
import { memoryStore } from '../src/utils/store';
import { sendWebhook } from '../src/utils/webhooks';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Like a real database: what is stored does not change with the object. */
const database = () => {
  const m = memoryStore();
  return {
    ...m,
    set: async (k: string, v: any, ttl?: number) => m.set(k, JSON.parse(JSON.stringify(v)), ttl),
    get: async (k: string): Promise<any> => {
      const v = await m.get(k);
      return v && JSON.parse(JSON.stringify(v));
    }
  };
};
const KEY = 'bare:queue';
const job = (payload: any, more: any = {}) => ({ id: String(payload), name: 'j', payload, attempts: 0, maxRetries: 3, createdAt: 1, ...more });
const stored = (more: any) => ({ pending: [], active: [], delayed: [], deadLetters: [], ...more });

describe('queue: no job is lost or runs twice', () => {
  it('a process that is killed right after its start', async () => {
    const db = database();
    const ran: string[] = [];
    const q1 = createQueue({ store: db });
    await q1.restore({ claimLockMs: 200 });
    q1.enqueue('j', 'old', { delayMs: 60_000 });
    await sleep(5);
    // Killed: nothing of it is written any more
    const killed = await db.get(KEY);
    await q1.stop();
    await db.set(KEY, killed);
    await db.incr(`${KEY}:restore-lock`, 200);

    const q2 = createQueue({ store: db });
    q2.process('j', (p: any) => { ran.push(p); });
    expect(await q2.restore({ claimLockMs: 200 })).toBe(0);
    q2.enqueue('j', 'new');
    await sleep(20);
    expect(JSON.stringify(await db.get(KEY))).toContain('"old"');
    await sleep(400);
    expect(q2.stats().delayed).toBe(1);
    expect(ran).toEqual(['new']);
    await q2.stop();
    expect(JSON.stringify(await db.get(KEY)).split('"old"').length).toBe(2);
  });

  it('leaves the jobs to another instance that is alive', async () => {
    const db = database();
    await db.set(KEY, stored({ pending: [job('a')] }));
    const ran: string[] = [];
    const run = (name: string) => {
      const q = createQueue({ store: db });
      q.process('j', async (p: any) => { ran.push(`${name}:${p}`); await sleep(500); });
      return q;
    };
    const [q1, q2] = [run('1'), run('2')];
    const counts = await Promise.all([q1.restore({ claimLockMs: 150 }), q2.restore({ claimLockMs: 150 })]);
    expect(counts.sort()).toEqual([0, 1]);
    // Saves of the one that lost must not hide the signs of life of the other
    for (let i = 0; i < 8; i++) { await sleep(50); q2.enqueue('k', i, { delayMs: 60_000 }); q1.stats(); }
    expect(ran).toHaveLength(1);
    await Promise.all([q1.stop(), q2.stop()]);
  });

  it('more stored jobs than maxQueueSize', async () => {
    const db = database();
    await db.set(KEY, stored({ active: [job(0), job(1)], pending: [job(2), job(3)], delayed: [{ job: job(4), runAt: 1 }] }));
    const ran: number[] = [];
    const q = createQueue({ store: db, maxQueueSize: 3 });
    q.process('j', (p: any) => { ran.push(p); });
    expect(await q.restore()).toBe(5);
    await q.drain();
    expect(ran.sort()).toEqual([0, 1, 2, 3, 4]);
    await q.stop();
  });

  it('restore() again, also while a job runs', async () => {
    const db = database();
    const slow = { ...db, get: async (k: string) => { const v = await db.get(k); await sleep(20); return v; } };
    const q = createQueue({ store: slow, retries: 0 });
    let ran = 0;
    q.process('j', async () => { ran++; await sleep(15); });
    q.process('bad', () => { throw new Error('x'); });
    q.enqueue('j', 'pay');
    q.enqueue('bad', 1);
    await sleep(5);
    for (let i = 0; i < 3; i++) await q.restore({ claimLockMs: 0 });
    await sleep(60);
    expect(ran).toBe(1);
    expect(q.deadLetter()).toHaveLength(1);
    await q.stop();
  });

  it('restore() that fails once, and saves before restore()', async () => {
    for (const early of [false, true]) {
      const db = database();
      await db.set(KEY, stored({ pending: [job('old')] }));
      let failures = 1;
      const flaky = { ...db, get: async (k: string) => { if (failures-- > 0) throw new Error('store down'); return db.get(k); } };
      const ran: string[] = [];
      const q = createQueue({ store: flaky });
      q.process('j', (p: any) => { ran.push(p); });
      if (early) { q.enqueue('j', 'new'); await sleep(5); }
      if (!early) await expect(q.restore()).rejects.toThrow('store down');
      expect(await q.restore()).toBe(1);
      if (!early) q.enqueue('j', 'new');
      await sleep(20);
      expect(ran.sort()).toEqual(['new', 'old']);
      await q.stop();
    }
  });

  it('never calls restore(): the jobs of the last process stay stored', async () => {
    const db = database();
    await db.set(KEY, stored({ pending: [job('old')] }));
    for (let i = 0; i < 3; i++) {
      const q = createQueue({ store: db });
      q.process('j', () => {});
      q.enqueue('j', 'new');
      await sleep(5);
      await q.stop();
    }
    expect((await db.get(KEY)).kept.pending).toHaveLength(1);
  });

  it('a handler that makes its payload cyclic', async () => {
    const db = database();
    const q = createQueue({ store: db, backoffMs: 60_000 });
    q.process('j', (p: any) => { p.n = 2; p.self = p; throw new Error('x'); });
    let finish = () => {};
    const running = new Promise<void>((r) => { finish = r; });
    q.process('live', async (p: any) => { p.self = p; await running; });
    q.enqueue('j', { n: 1 });
    q.enqueue('live', { n: 3 });
    await sleep(5);
    q.enqueue('j', 'important', { delayMs: 60_000 });
    await sleep(5);
    const snap = await db.get(KEY);
    expect(snap.active.map((j: any) => j.payload)).toEqual([{ n: 3 }]);
    expect(snap.delayed.map((d: any) => d.job.payload)).toEqual([{ n: 1 }, 'important']);
    finish();
    await q.stop();
  });

  it('a failing job is never stored twice', async () => {
    const db = database();
    let twice = 0;
    const q = createQueue({
      store: { ...db, set: async (k: string, v: any) => { if (v.active.length + v.delayed.length + v.pending.length > 1) twice++; await db.set(k, v); } },
      backoffMs: 1
    });
    q.process('j', async () => { await sleep(1); throw new Error('x'); });
    q.enqueue('j', 1);
    await sleep(60);
    expect(twice).toBe(0);
    await q.stop();
  });

  it('a job that throws a value without a text', async () => {
    const q = createQueue({ retries: 0 });
    q.process('j', () => { throw Object.create(null); });
    q.enqueue('j', 1);
    await sleep(10);
    expect(q.deadLetter()[0]!.error).toBe('Unknown error');
  });
});

it('incr() gives a value that was stored without a TTL one', async () => {
  const s = memoryStore();
  await s.set('n', 5);
  expect((await s.incr('n', 20)).count).toBe(6);
  await sleep(30);
  expect((await s.incr('n', 20)).count).toBe(1);
});

it('sendWebhook() asks DNS for a name of digits and dots that is not an address', async () => {
  const dns = (process as any).getBuiltinModule('node:dns/promises');
  const { lookup } = dns;
  const asked: string[] = [];
  dns.lookup = async (name: string) => { asked.push(name); return [{ address: '10.0.0.1', family: 4 }]; };
  try {
    for (const host of ['0..', '127.1..', '2130706433..']) {
      await expect(sendWebhook(`http://${host}:9/`, { a: 1 }, { secret: 's', retries: 0 })).rejects.toThrow('Blocked');
    }
  } finally {
    dns.lookup = lookup;
  }
  expect(asked).toEqual(['0..', '127.1..', '2130706433..']);
});

it('sendWebhook() does not fall back to localhost when DNS has no address', async () => {
  const { createServer } = await import('node:http');
  const dns = (process as any).getBuiltinModule('node:dns/promises');
  let hits = 0;
  const srv = createServer((_q, r) => { hits++; r.end(); });
  await new Promise<void>((r) => srv.listen(0, 'localhost', r));
  const { lookup } = dns;
  dns.lookup = async () => [];
  try {
    await sendWebhook(`http://hook.test:${(srv.address() as any).port}/`, { a: 1 }, { secret: 's', retries: 0 }).catch(() => {});
  } finally {
    dns.lookup = lookup;
    srv.close();
  }
  expect(hits).toBe(0);
});
