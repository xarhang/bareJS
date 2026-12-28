import { afterEach, describe, expect, it } from 'bun:test';
import { BareJS, bareAuth, circuitBreaker, rateLimit } from '../src';
import { bareAuth as edgeAuth } from '../src/edge';
import { memoryStore } from '../src/utils/store';
import { createStoreLock } from '../src/utils/store-lock';
import { createQueue } from '../src/utils/queue';
import { createOtlpExporter } from '../src/utils/otel';

/** The clock of a computer can be set back, for example by NTP or when a virtual machine goes on. Times can be longer than a timer holds. */

const real = Date.now;
let shift = 0;
Date.now = () => real() + shift;
afterEach(() => { shift = 0; });
const DAY = 86_400_000;
const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const ask = async (app: any, headers: any = {}) => (await app.fetch(new Request('http://x/', { headers }))).status;

describe('A clock that is set back a day', () => {
  it('does not keep circuitBreaker() open for a day', async () => {
    let up = false;
    const app = new BareJS().get('/', circuitBreaker({ failureThreshold: 1, resetTimeoutMs: 100 }), (ctx: any) => (up ? ctx.text('x') : ctx.status(503).text('')));
    await ask(app);
    up = true;
    shift = -DAY;
    expect(await ask(app)).toBe(503);
    await later(150);
    expect(await ask(app)).toBe(200);
  });

  it('does not keep a client out of rateLimit() for a day, and does not count from the start either', async () => {
    const kept = memoryStore();
    for (const store of [undefined, { increment: (key: string, ms: number) => kept.incr(key, ms) }]) {
      const app = new BareJS().get('/', rateLimit({ max: 2, windowMs: 150, keyGenerator: () => 'k', store } as any), (ctx: any) => ctx.text('x'));
      expect([await ask(app), await ask(app), await ask(app)]).toEqual([200, 200, 429]);
      shift = -DAY;
      expect(await ask(app)).toBe(429);
      await later(200);
      expect([await ask(app), await ask(app), await ask(app)]).toEqual([200, 200, 429]);
      shift = 0;
    }
  });

  it('changes the end of a counter only then, and not when incr() is called with another time', async () => {
    const store = memoryStore();
    const { resetAt } = await store.incr('k', 60_000);
    expect(await store.incr('k', 1000)).toEqual({ count: 2, resetAt });
    await store.set('plain', 1);
    const plain = await store.incr('plain', 60_000);
    expect(await store.incr('plain', 0)).toEqual({ count: 3, resetAt: plain.resetAt });
    shift = -DAY;
    const back = await store.incr('k', 1000);
    expect([back.count, Math.round((back.resetAt - Date.now()) / 1000)]).toEqual([3, 60]);
  });

  it('does not keep the old keys of a JWKS address for a day', async () => {
    const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const make = async (kid: string) => {
      const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
      const text = `${base64({ alg: 'ES256', kid })}.${base64({ sub: '1' })}`;
      const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(text));
      return { jwk: { ...await crypto.subtle.exportKey('jwk', pair.publicKey), kid, alg: 'ES256' }, headers: { authorization: `Bearer ${text}.${Buffer.from(signature).toString('base64url')}` } };
    };
    const [old, young, last] = await Promise.all(['old', 'young', 'last'].map(make));
    const realFetch = globalThis.fetch;
    let keys: unknown[] = [];
    globalThis.fetch = (async () => Response.json({ keys })) as any;
    try {
      for (const auth of [bareAuth, edgeAuth]) {
        keys = [old!.jwk];
        shift = 0;
        const app = new BareJS().get('/', auth({ jwksUri: 'https://keys.test/', algorithms: ['ES256'], jwksCacheTtlMs: 60_000 } as any), (ctx: any) => ctx.text('x'));
        expect(await ask(app, old!.headers)).toBe(200);
        keys = [young!.jwk];
        shift = -DAY;
        expect([await ask(app, old!.headers), await ask(app, young!.headers)]).toEqual([401, 200]);
        // An unknown key makes it look again, but not at once
        keys = [last!.jwk];
        expect(await ask(app, last!.headers)).toBe(401);
        shift = -2 * DAY;
        expect(await ask(app, last!.headers)).toBe(200);
      }
    } finally { globalThis.fetch = realFetch; }
  });
});

describe('A time longer than a timer holds', () => {
  it('does not renew a lock all the time', async () => {
    const store = memoryStore();
    let calls = 0;
    const lock = store.lock!.bind(store);
    store.lock = (...args: any) => { calls++; return (lock as any)(...args); };
    const run = createStoreLock(store, { ttlMs: 100 * DAY, retryMs: 5, timeoutMs: 100, onTimeout: String } as any) as any;
    await run('k', 'count', 'owner', () => later(60));
    expect(calls).toBe(1);
  });

  it('waits for the jobs of a queue', async () => {
    const queue = createQueue().process('job', () => later(60));
    void queue.enqueue('job', {});
    await later(5);
    expect(await queue.drain(Infinity)).toBe(true);
    await queue.stop();
  });

  it('does not send every span alone', async () => {
    let sent = 0;
    const exporter = createOtlpExporter({ url: 'http://x/', flushIntervalMs: Infinity, fetchImpl: async () => { sent++; return new Response(null); } } as any);
    exporter.record({ traceId: '0'.repeat(31) + '1', spanId: '0'.repeat(15) + '1', path: '/', method: 'GET', status: 200, durationMs: 1 } as any);
    await later(50);
    expect(sent).toBe(0);
    await (exporter as any).stop?.();
  });
});
