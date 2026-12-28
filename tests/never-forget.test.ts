import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { BareJS, idempotency, isTokenRevoked, revokeToken } from '../src/index';
import { BareEdge, idempotency as edgeIdempotency, isTokenRevoked as isEdgeTokenRevoked, revokeToken as edgeRevokeToken } from '../src/edge';
import { revokedTokens, setRevokedEntry } from '../src/security/revoked';
import { memoryStore, toIdempotencyStore } from '../src/utils/store';
import { createQueue } from '../src/utils/queue';
import { defineWorkflow } from '../src/utils/workflow';

type Pay = (key: string, user?: string, address?: string) => Promise<Response>;

const engines: Array<[string, (options: any) => { pay: Pay; runs: Map<string, number> }]> = [
  ['BareJS', (options) => {
    const runs = new Map<string, number>();
    const app = new BareJS().trustProxy(true);
    app.post('/pay', idempotency(options), (ctx) => {
      const key = ctx.req.headers.get('idempotency-key')!;
      runs.set(key, (runs.get(key) ?? 0) + 1);
      return { key };
    });
    return { runs, pay: async (...args) => app.fetch(request(...args)) };
  }],
  ['BareEdge', (options) => {
    const runs = new Map<string, number>();
    const app = new BareEdge().trustProxy(true);
    app.post('/pay', edgeIdempotency(options), (ctx) => {
      const key = ctx.req.headers.get('idempotency-key')!;
      runs.set(key, (runs.get(key) ?? 0) + 1);
      return ctx.json({ key });
    });
    return { runs, pay: async (...args) => app.fetch(request(...args)) };
  }]
];

const request = (key: string, user?: string, address = '192.0.2.1') => new Request('http://localhost/pay', {
  method: 'POST', headers: { 'idempotency-key': key, 'x-forwarded-for': address, ...(user ? { authorization: `Bearer ${user}` } : {}) }
});

for (const [name, create] of engines) {
  describe(`idempotency() on ${name}`, () => {
    test('new keys never make an old request run again', async () => {
      const { pay, runs } = create({ maxKeys: 5 });
      for (let i = 0; i < 100; i++) expect((await pay(`k${i}`)).status).toBe(200);
      for (let i = 0; i < 100; i++) {
        const res = await pay(`k${i}`);
        if (i >= 95) {
          expect(res.headers.get('x-idempotent-replayed')).toBe('true');
        } else {
          expect(res.status).toBe(409);
          expect(((await res.json()) as any).code).toBe('IDEMPOTENT_RESULT_NOT_KEPT');
        }
      }
      expect([...runs.values()].every((n) => n === 1)).toBe(true);
    });

    test('one caller cannot take the room of the others, and a full memory refuses new keys', async () => {
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { pay, runs } = create({ maxKeys: 5, maxKnownKeys: 40 });
        const refused: Response[] = [];
        for (let i = 0; i < 60; i++) {
          const res = await pay(`h${i}`, 'greedy');
          if (res.status !== 200) refused.push(res);
        }
        expect(refused.length).toBe(40);
        expect(refused[0]!.status).toBe(503);
        expect(Number(refused[0]!.headers.get('retry-after'))).toBeGreaterThan(0);
        expect(((await refused[0]!.json()) as any).code).toBe('IDEMPOTENCY_STORE_FULL');
        // The scope can be a made-up header, so it does not help
        for (let i = 0; i < 60; i++) expect((await pay(`x${i}`, `made-up-${i}`)).status).toBe(503);
        expect((await pay('other', 'someone', '192.0.2.2')).status).toBe(200);
        // Nor do many addresses with the same scope
        expect((await pay('h', 'greedy', '192.0.2.3')).status).toBe(503);

        // Many callers together can fill it. Then nothing old is forgotten either
        for (let i = 0; i < 60; i++) await pay(`m${i}`, `user${i}`, `198.51.100.${i}`);
        expect(runs.size).toBe(40);
        for (let i = 0; i < 20; i++) expect([200, 409]).toContain((await pay(`h${i}`, 'greedy')).status);
        expect([...runs.values()].every((n) => n === 1)).toBe(true);
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    });

    test('expired keys make room again', async () => {
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { pay, runs } = create({ ttlMs: 60, maxKeys: 1, maxKnownKeys: 2 });
        expect((await pay('a')).status).toBe(200);
        expect((await pay('b')).status).toBe(503);
        await new Promise((r) => setTimeout(r, 80));
        expect((await pay('b')).status).toBe(200);
        expect((await pay('a')).status).toBe(503);
        await new Promise((r) => setTimeout(r, 80));
        expect((await pay('a')).status).toBe(200);
        expect(runs.get('a')).toBe(2);
      } finally {
        warn.mockRestore();
      }
    });
  });

  test(`idempotency() on ${name} with memoryStore() has the same limits, and leaves the room of locks alone`, async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const store = memoryStore({ maxEntries: 5, maxKnownKeys: 40 });
    const { pay, runs } = create({ store: toIdempotencyStore(store) });
    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) statuses.push((await pay(`k${i}`, `made-up-${i}`)).status);
    warn.mockRestore();
    expect(statuses).toEqual([...Array(20).fill(200), ...Array(20).fill(503)]);
    expect((await pay('other', 'someone', '192.0.2.2')).status).toBe(200);
    expect((await pay('other', 'someone', '192.0.2.2')).headers.get('x-idempotent-replayed')).toBe('true');
    expect((await pay('k0', 'made-up-0')).status).toBe(409);
    expect(runs.get('k0')).toBe(1);
    for (let i = 0; i < 5; i++) expect(await store.lock!(`lock${i}`, 'me', 1000)).toBe(true);
  });

  test(`a limit that is not a number throws on ${name}`, () => {
    expect(() => create({ maxKeys: NaN })).toThrow(TypeError);
    expect(() => create({ maxKnownKeys: NaN })).toThrow(TypeError);
  });
}

describe('revokeToken()', () => {
  afterEach(() => revokedTokens.clear());

  test('a revoked token stays revoked, however many follow', () => {
    const long = `aaaa.${'b'.repeat(400)}.cccc`;
    for (const [revoke, isRevoked] of [[revokeToken, isTokenRevoked], [edgeRevokeToken, isEdgeTokenRevoked]] as const) {
      revokedTokens.clear();
      revoke('jti-1', 60_000);
      revoke(long, 60_000);
      for (let i = 0; i < 20_000; i++) revoke(`other-${i}`, 60_000);
      expect(isRevoked('jti-1')).toBe(true);
      expect(isRevoked(long)).toBe(true);
      expect(isRevoked(`aaaa.${'b'.repeat(399)}c.cccc`)).toBe(false);
    }
  });

  test('expired entries leave the memory, and none that still counts', () => {
    // How many entries start a removal depends on what other tests have revoked, so cause one first
    for (let i = 0, size = -1; revokedTokens.size > size; i++) { size = revokedTokens.size; setRevokedEntry(`old-${i}`, 0); }
    expect(revokedTokens.size).toBe(0);
    // Removals stay rare: not before there are more than 1024
    for (let i = 0; i < 1024; i++) setRevokedEntry(`gone-${i}`, 0);
    expect(revokedTokens.size).toBe(1024);
    setRevokedEntry('one more', 0);
    expect(revokedTokens.size).toBe(0);
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    try {
      let most = 0;
      for (let i = 0; i < 50_000; i++) {
        clock.mockImplementation(() => now + i);
        revokeToken(`short-${i}`, 100);
        if (i % 100 === 0) revokeToken(`long-${i}`, 1e9);
        most = Math.max(most, revokedTokens.size);
      }
      expect(most).toBeLessThan(2500); // at most 600 of them have not expired
      for (let i = 0; i < 50_000; i += 100) expect(isTokenRevoked(`long-${i}`)).toBe(true);
      expect(isTokenRevoked('short-49999')).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  test('throws when there is no room, instead of forgetting one', () => {
    const exp = Date.now() + 60_000;
    revokeToken('first', 60_000);
    for (let i = 0; revokedTokens.size < 1_000_000; i++) revokedTokens.set(`t${i}`, exp);
    expect(() => revokeToken('one too many', 60_000)).toThrow('revocationStore');
    expect(isTokenRevoked('first')).toBe(true);
  });
});

describe('memoryStore() at its limit', () => {
  test('idempotency() keys, locks and jobs have places of their own', async () => {
    // A copy with other methods is used as it is, through the keys of the store
    const store = memoryStore({ maxEntries: 5 });
    const seen: string[] = [];
    const idem = toIdempotencyStore({ ...store, incr: async (key, ttlMs) => { seen.push(key); return store.incr(key, ttlMs); } });
    for (let i = 0; i < 3; i++) expect(await idem.acquire(`k${i}`, 60_000)).toBe(true); // a lock and its owner each
    await expect(idem.acquire('one-more', 60_000) as Promise<boolean>).rejects.toThrow('maxEntries');
    expect(seen.length).toBe(4);

    for (let i = 0; i < 5; i++) expect(await store.lock!(`lock${i}`, 'me', 60_000)).toBe(true);
    await expect(store.lock!('one-more', 'me', 60_000)).rejects.toThrow('maxEntries');

    expect(await store.lock!('cron:job:1', 'me', 60_000)).toBe(true);
    const queue = createQueue({ store, storeKey: 'my-jobs' });
    queue.enqueue('mail', 'hello', { delayMs: 60_000 });
    await new Promise((r) => setTimeout(r, 10));
    for (let i = 0; i < 50; i++) await store.set(`other${i}`, i);
    expect((await store.get('my-jobs')).delayed.length).toBe(1);
    await queue.stop();
  });

  test('toIdempotencyStore() also works without idempotency()', async () => {
    const idem = toIdempotencyStore(memoryStore());
    const token = await idem.acquireToken!('k', 1000);
    expect(typeof token).toBe('string');
    expect(await idem.acquireToken!('k', 1000)).toBeNull();
    await idem.release('k', 'someone else');
    expect(await idem.acquire('k', 1000)).toBe(false);
    await idem.release('k', token!);
    expect(await idem.acquire('k', 1000)).toBe(true);
    await idem.set('k', { status: 200, body: { a: 1 }, expiresAt: Date.now() + 1000 }, 1000);
    const entry = (await idem.get('k'))!;
    expect(JSON.parse(new TextDecoder().decode(entry.rawBody))).toEqual({ a: 1 });
    expect(await idem.get('x'.repeat(5000))).toBeUndefined();
  });

  test('keeps locks and drops other entries', async () => {
    const store = memoryStore({ maxEntries: 10 });
    expect(await store.lock!('job', 'A', 60_000)).toBe(true);
    for (let i = 0; i < 50; i++) await store.set(`k${i}`, i);
    expect(await store.lock!('job', 'B', 60_000)).toBe(false);
    expect(await store.get('k0')).toBeUndefined();
    expect(await store.get('k49')).toBe(49);
    expect((await store.keys!()).length).toBe(11);
    await store.unlock!('job', 'A');
    expect(await store.lock!('job', 'B', 60_000)).toBe(true);
  });

  test('refuses another lock when it is full of them, until one expires', async () => {
    const store = memoryStore({ maxEntries: 3 });
    for (const key of ['a', 'b', 'c']) await store.lock!(key, 'A', 30);
    await expect(store.lock!('d', 'A', 30)).rejects.toThrow('maxEntries');
    // An entry that is held already can be renewed, and others still have room
    expect(await store.lock!('a', 'A', 30)).toBe(true);
    await store.set('x', 1);
    expect(await store.get('x')).toBe(1);
    await new Promise((r) => setTimeout(r, 1050));
    expect(await store.lock!('d', 'A', 30)).toBe(true);
  });

  test('does not run a workflow step again, and lets finished runs go', async () => {
    const store = memoryStore({ maxEntries: 20 });
    let paid = 0;
    const flow = defineWorkflow('order', async (_input: unknown, step) => {
      await step.run('pay', () => { paid++; });
      return step.waitForEvent('shipped', 'shipped');
    }, { store });
    await flow.start({}, { runId: 'one' });
    for (let i = 0; i < 100; i++) await store.set(`k${i}`, i);
    await flow.start({}, { runId: 'one' });
    expect(paid).toBe(1);

    const quick = defineWorkflow('quick', async () => 'done', { store });
    for (let i = 0; i < 50; i++) expect((await quick.start({}, { runId: `q${i}` })).status).toBe('completed');
  });
});
