import { describe, expect, it } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BareJS, compress, cors, file, idempotency, logger, rateLimit } from '../src/index';
import { BareEdge, idempotency as edgeIdempotency } from '../src/edge';
import { awsLambda } from '../src/adapters/aws-lambda';
import { bareRpc } from '../src/client/index';
import { bunDriver } from '../src/runtime/bun';
import { cache } from '../src/utils/cache';
import { createAgent, tokenBudgetInterceptor } from '../src/utils/agent';
import { createQueue } from '../src/utils/queue';
import { devtools } from '../src/utils/devtools';
import { etag } from '../src/utils/etag';
import { memoryStore, toCacheStore } from '../src/utils/store';
import { sendWebhook } from '../src/utils/webhooks';
import { nodeDriver } from '../src/runtime/node';

// `globalThis.Bun` also exists in vitest, as a stand-in
const ON_BUN = Boolean(process.versions.bun);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const req = (path: string, init?: RequestInit) => new Request(`http://a${path}`, init);
const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
  const { log, error } = console;
  console.log = console.error = () => {};
  try { return await run(); } finally { Object.assign(console, { log, error }); }
};
const raw = (port: number, data: string) => new Promise<string>((ok) => {
  let out = '';
  const socket = net.connect(port, '127.0.0.1', () => socket.write(data));
  socket.on('data', (d) => { out += d.toString('latin1'); });
  socket.on('error', () => {});
  socket.on('close', () => ok(out));
  setTimeout(() => socket.destroy(), 400);
});
const onBun = async (app: BareJS, run: (port: number) => Promise<void>) => {
  const env = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    await quiet(async () => { await app.listen(0, '127.0.0.1', false); });
    await run((app as any).server.port);
  } finally {
    process.env.NODE_ENV = env;
    await quiet(() => app.stop(true));
  }
};

describe('a header with any name can be a login', () => {
  const known = [
    'remote-user', 'x-forwarded-user', 'x-forwarded-email', 'x-forwarded-client-cert', 'x-ssl-client-s-dn', 'x-staff', 'badge', 'x-access-token',
    'x-api-key', 'cf-access-jwt-assertion', 'cf-access-client-id', 'x-goog-authenticated-user-email', 'x-amzn-oidc-data', 'fly-user', 'from'
  ];
  // Random names, so that no list of names can pass
  const random = () => ['', 'x-', 'x-forwarded-', 'cf-', 'x-amz-', 'x-acme-', 'cloudfront-', 'x-azure-'][Math.floor(Math.random() * 8)]! +
    Array.from({ length: 5 + Math.floor(Math.random() * 8) }, () => 'abcdefghijklmnopqrstuvwxyz'[Math.floor(Math.random() * 26)]).join('');
  const names = [...known, ...Array.from({ length: 150 }, random)];
  /** What browsers, CDNs and proxies send with every request. */
  const ordinary = {
    accept: '*/*', 'accept-language': 'lo', 'accept-encoding': 'gzip, br', 'user-agent': 'Mozilla/5.0', referer: 'http://a/', dnt: '1',
    'sec-ch-ua': '"Chrome"', 'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': '"Linux"', 'sec-fetch-mode': 'cors', 'sec-fetch-site': 'same-origin',
    'sec-gpc': '1', 'upgrade-insecure-requests': '1', priority: 'u=1', 'cache-control': 'no-cache', 'if-none-match': '"x"', 'x-requested-with': 'fetch',
    'x-forwarded-for': '1.1.1.1', 'x-forwarded-proto': 'https', 'x-forwarded-port': '443', 'x-real-ip': '1.1.1.1', via: '1.1 x',
    'cf-ray': '1', 'cf-connecting-ip': '1.1.1.1', 'cf-ipcountry': 'LA', 'cf-visitor': '{}', 'cdn-loop': 'cloudflare',
    'x-amz-cf-id': '1', 'x-amzn-trace-id': '1', 'cloudfront-viewer-country': 'LA', 'cloudfront-is-mobile-viewer': 'false',
    'x-vercel-id': '1', 'x-vercel-ip-country': 'LA', 'fly-client-ip': '1.1.1.1', 'x-azure-ref': '1',
    'x-request-id': '1', traceparent: '00-1-1-01', tracestate: 'a=1', 'x-b3-traceid': '1', 'sentry-trace': '1'
  };

  it('cache() does not give the answer of one user to another', async () => {
    await quiet(async () => {
      const app = new BareJS();
      app.get('/:h', cache({ cache: toCacheStore(memoryStore(), 60_000), cacheControl: 'public, max-age=60', wait: true }), (ctx: any) => new Response(`for ${ctx.req.headers.get(ctx.params.h)}`));
      for (const h of names) {
        await (await app.fetch(req(`/${h}`, { headers: { [h]: 'alice' } }))).text();
        expect([h, await (await app.fetch(req(`/${h}`, { headers: { [h]: 'bob' } }))).text()]).toEqual([h, 'for bob']);
        expect([h, await (await app.fetch(req(`/${h}`))).text()]).toEqual([h, 'for null']);
      }
    });
  });

  it('cache() still caches ordinary requests, `vary` and `ignoreHeaders`', async () => {
    let runs = 0;
    const app = new BareJS();
    app.get('/:x', cache({ cache: toCacheStore(memoryStore(), 60_000), wait: true, vary: 'x-shop', ignoreHeaders: ['X-Build'] }), () => new Response(String(++runs)));
    const get = async (path: string, headers: any) => (await app.fetch(req(path, { headers }))).text();
    expect([await get('/a', ordinary), await get('/a', { ...ordinary, 'user-agent': 'other', 'x-request-id': '2' })]).toEqual(['1', '1']);
    for (const h in ordinary) {
      const first = await get(`/${h}`, { [h]: (ordinary as any)[h] });
      expect([h, await get(`/${h}`, { [h]: (ordinary as any)[h] })]).toEqual([h, first]);
    }
    const shop = await get('/b', { 'x-shop': '1', 'x-build': '7' });
    expect(await get('/b', { 'x-shop': '1', 'x-build': '8' })).toBe(shop);
    expect(await get('/b', { 'x-shop': '2' })).not.toBe(shop);
  });

  it('cache() keeps the answers for two forwarded hosts apart', async () => {
    const app = new BareJS();
    app.get('/x', cache({ cache: toCacheStore(memoryStore(), 60_000), wait: true }), (ctx: any) => new Response(`https://${ctx.req.headers.get('x-forwarded-host') ?? 'a'}/`));
    await (await app.fetch(req('/x', { headers: { 'x-forwarded-host': 'evil.example' } }))).text();
    expect(await (await app.fetch(req('/x'))).text()).toBe('https://a/');
  });

  describe('cache() does not store a reply that depends on more than its key', () => {
    /** Asks as a first client and then as a second one. */
    const both = async (setup: (app: any, options: any) => void, first: any, second: any, options: any = {}, create: () => any = () => new BareJS()) =>
      quiet(async () => {
        const app = create();
        setup(app, { cache: toCacheStore(memoryStore(), 60_000), cacheControl: 'public, max-age=60', wait: true, ...options });
        const ask = async (headers: any) => {
          const res = await app.fetch(req('/x', { headers }), headers['x-forwarded-for'] ?? '9.9.9.9');
          return { text: await res.text(), headers: res.headers };
        };
        return [await ask(first), await ask(second)] as const;
      });
    const echo = (h: string) => (ctx: any) => new Response(`${h}=${ctx.req.headers.get(h)}`);
    const apps = [['BareJS', () => new BareJS()], ['BareEdge', () => new BareEdge()]] as const;

    for (const [name, create] of apps) {
      it(`${name}: any header that the handler reads`, async () => {
        for (const h of Object.keys(ordinary)) {
          if (/^(if-|cache-control|x-request-id|trace|x-b3|sentry|cf-ray|x-amz)/.test(h)) continue;
          const [, b] = await both((app, o) => app.get('/x', cache(o), echo(h)), { [h]: 'attacker' }, { [h]: 'victim' }, {}, create);
          expect(b.text).toBe(`${h}=victim`);
          const [, none] = await both((app, o) => app.get('/x', cache(o), echo(h)), { [h]: 'attacker' }, {}, {}, create);
          expect(none.text).toBe(`${h}=null`);
          const [, some] = await both((app, o) => app.get('/x', cache(o), echo(h)), {}, { [h]: 'victim' }, {}, create);
          expect(some.text).toBe(`${h}=victim`);
        }
      });

      it(`${name}: a header that middleware before cache() reads`, async () => {
        const [a, b] = await both((app, o) => app.get('/x', (ctx: any, next: any) => {
          ctx.lang = ctx.req.headers.get('accept-language');
          return next();
        }, cache(o), (ctx: any) => new Response(ctx.lang)), { 'accept-language': 'lo' }, { 'accept-language': 'en' }, {}, create);
        expect([a.text, b.text]).toEqual(['lo', 'en']);
        expect(a.headers.get('vary')).toContain('accept-language');
      });

      it(`${name}: ctx.ip, all headers, and middleware after cache()`, async () => {
        const [a, b] = await both((app, o) => app.get('/x', cache(o), (ctx: any) => new Response(String(ctx.ip))),
          { 'x-forwarded-for': '1.1.1.1' }, { 'x-forwarded-for': '2.2.2.2' }, {}, create);
        expect(a.text).not.toBe(b.text);
        expect(a.headers.get('cache-control')).toBe('private, max-age=60');
        const [, all] = await both((app, o) => app.get('/x', cache(o), (ctx: any) => {
          const names: string[] = [];
          ctx.req.headers.forEach((v: string) => names.push(v));
          return new Response(names.join());
        }), { accept: '1' }, { accept: '2' }, {}, create);
        expect(all.text).toBe('2');
        const [, guarded] = await both((app, o) => app.get('/x', cache(o), (ctx: any, next: any) => (ctx.ip === '1.1.1.1' ? next() : new Response('no', { status: 403 })), () => new Response('internal')),
          { 'x-forwarded-for': '1.1.1.1' }, { 'x-forwarded-for': '2.2.2.2' }, {}, create);
        expect(guarded.text).toBe('no');
      });
    }

    for (const [name, create] of apps) {
      for (const [where, set, get] of [
        ['ctx.get()', (c: any, v: any) => c.set('tenant', v), (c: any) => c.get('tenant')],
        ['ctx.store', (c: any, v: any) => c.store.set('tenant', v), (c: any) => [...c.store.values()].join()],
        ['ctx.tenant', (c: any, v: any) => { c.tenant = v; }, (c: any) => c.tenant],
        ['ctx.req.tenant', (c: any, v: any) => { c.req.tenant = v; }, (c: any) => c.req.tenant],
        ['a copy of ctx', (c: any, v: any) => { c.tenant = v; }, (c: any) => ({ ...c }).tenant],
        ['a frozen property', (c: any, v: any) => Object.defineProperty(c, 'tenant', { value: v }), (c: any) => c.tenant]
      ] as const) {
        it(`${name}: a value that middleware put in ${where}`, async () => {
          for (const asGlobal of [true, false]) {
            const run = async (first: string | undefined, second: string | undefined) => {
              const users = [first, second];
              const [a, b] = await both((app, o) => {
                // The request itself does not show who it is
                const login = (ctx: any, next: any) => { const u = users.shift(); if (u) set(ctx, u); return next(); };
                const handler = (ctx: any) => new Response(String(get(ctx) || 'nobody'));
                if (asGlobal) { app.use(login); app.get('/x', cache(o), handler); } else app.get('/x', login, cache(o), handler);
              }, {}, {}, {}, create);
              return [a.text, b.text];
            };
            expect(await run('a', 'b')).toEqual(['a', 'b']);
            expect(await run('a', undefined)).toEqual(['a', 'nobody']);
            expect(await run(undefined, 'b')).toEqual(['nobody', 'b']);
          }
        });
      }

      it(`${name}: still caches when the handler does not read the value, or it is in \`ignoreValues\``, async () => {
        for (const [options, read] of [[{}, false], [{ ignoreValues: ['db'] }, true]] as const) {
          let runs = 0;
          const [, b] = await both((app, o) => {
            app.use((ctx: any, next: any) => { ctx.db = {}; ctx.set('db', {}); return next(); });
            app.get('/x', cache(o), (ctx: any) => new Response(`${read && ctx.db && ctx.get('db') ? 'db' : 'none'} ${++runs}`));
          }, {}, {}, options, create);
          expect(b.text).toBe(read ? 'db 1' : 'none 1');
        }
      });

      it(`${name}: a header that global middleware reads`, async () => {
        const [a, b] = await both((app, o) => {
          let lang: any;
          app.use((ctx: any, next: any) => { lang = ctx.req.headers.get('accept-language'); return next(); });
          app.get('/x', cache(o), () => new Response(lang));
        }, { 'accept-language': 'lo' }, { 'accept-language': 'en' }, {}, create);
        expect([a.text, b.text]).toEqual(['lo', 'en']);
      });
    }

    for (const [name, create] of apps) {
      const login = (ctx: any, next: any) => {
        const user = ctx.req.headers.get('authorization');
        if (user) ctx.user = { id: user };
        return next();
      };
      const url = (ctx: any) => new URL(ctx.req.url).pathname;
      it(`${name}: a \`keyGenerator\` that leaves the caller out`, async () => {
        const handlers: Array<[any, any, any]> = [
          [(c: any) => c.user?.id, { authorization: 'a' }, { authorization: 'b' }],
          [(c: any) => c.get('user')?.id, { authorization: 'a' }, { authorization: 'b' }],
          [(c: any) => c.req.headers.get('authorization'), { authorization: 'a' }, { authorization: 'b' }],
          [(c: any) => c.req.headers.get('x-api-key'), { 'x-api-key': 'a' }, { 'x-api-key': 'b' }],
          [(c: any) => c.req.headers.get('cookie'), { cookie: 's=a' }, { cookie: 's=b' }],
          [(c: any) => c.cookies.s, { cookie: 's=a' }, { cookie: 's=b' }],
          [(c: any) => c.req.headers.get('x-forwarded-host'), { 'x-forwarded-host': 'a' }, { 'x-forwarded-host': 'b' }],
          [(c: any) => c.ip, { 'x-forwarded-for': '1.1.1.1' }, { 'x-forwarded-for': '2.2.2.2' }]
        ];
        for (const [read, first, second] of handlers) {
          for (const [x, y] of [[first, second], [first, {}], [{}, second]]) {
            const [a, b] = await both((app, o) => {
              // Parses the cookies before cache() does
              app.use((ctx: any, next: any) => { void ctx.cookies; return next(); }, login);
              app.get('/x', cache(o), (ctx: any) => new Response(`for ${read(ctx)}`));
            }, x, y, { keyGenerator: url }, create);
            expect(a.text).not.toBe(b.text);
            // `Vary` is enough for a header that every cache handles
            if (Object.keys(x)[0] && !('x-forwarded-host' in x)) expect(a.headers.get('cache-control')).toBe('private, max-age=60');
          }
        }
      });

      it(`${name}: a \`keyGenerator\` with the caller in it still caches`, async () => {
        const keys: Array<[any, any]> = [
          [(c: any) => `${url(c)}/${c.user?.id}`, {}],
          [(c: any) => `${url(c)}/${c.req.headers.get('authorization')}`, {}],
          [url, { ignoreValues: ['user'] }]
        ];
        for (const [keyGenerator, extra] of keys) {
          let runs = 0;
          const setup = (app: any, o: any) => app.get('/x', login, cache(o), (ctx: any) => new Response(`${ctx.user.id} ${++runs}`));
          const [, same] = await both(setup, { authorization: 'a' }, { authorization: 'a' }, { keyGenerator, ...extra }, create);
          expect(same.text).toBe('a 1');
          // A CDN does not know the key
          expect(same.headers.get('cache-control')).toBe(extra.ignoreValues ? 'public, max-age=60' : 'private, max-age=60');
          if (keyGenerator === url) continue;
          const [, other] = await both(setup, { authorization: 'a' }, { authorization: 'b' }, { keyGenerator }, create);
          expect(other.text).toBe('b 3');
        }
      });
    }

    it('no `public` on what a logged-in caller gets, also without a `keyGenerator`', async () => {
      for (const read of [(c: any) => c.user.id, (c: any) => c.req.headers.get('authorization')]) {
        const [a] = await both((app, o) => app.get('/x', (ctx: any, next: any) => { ctx.user = { id: 'a' }; return next(); }, cache(o),
          (ctx: any) => new Response(read(ctx))), { authorization: 'a' }, {});
        expect(a.headers.get('cache-control')).toBe('private, max-age=60');
      }
    });

    it('a forged key in the query', async () => {
      const app = new BareJS();
      app.get('/x', cache({ cache: toCacheStore(memoryStore(), 60_000), wait: true }), (ctx: any) => new Response(`${ctx.query.__bare_vary ? 'forged' : 'real'}`));
      const forged = `/x?__bare_vary=${encodeURIComponent('x-forwarded-host=shop.example')}`;
      await (await app.fetch(req(forged))).text();
      expect(await (await app.fetch(req('/x', { headers: { 'x-forwarded-host': 'shop.example' } }))).text()).toBe('real');
    });

    it('still caches behind rateLimit(), logger() and cors(), and with `vary`', async () => {
      let runs = 0;
      const [a, b] = await both((app, o) => {
        app.use(cors(), rateLimit(), logger());
        app.get('/x', cache(o), (ctx: any) => new Response(`${ctx.req.headers.get('accept-language')} ${++runs}`));
      }, { ...ordinary }, { ...ordinary, origin: 'http://b' }, { vary: 'Accept-Language' });
      expect([a.text, b.text]).toEqual(['lo 1', 'lo 1']);
      expect(b.headers.get('cache-control')).toBe('public, max-age=60');
    });
  });

  for (const [name, create, mw] of [['idempotency()', () => new BareJS(), idempotency], ['edge idempotency()', () => new BareEdge(), edgeIdempotency]] as const) {
    it(`${name} does not replay the answer of one user to another`, async () => {
      const app: any = create();
      let runs = 0;
      app.post('/:h', (mw as any)(), (ctx: any) => { runs++; return new Response(`for ${ctx.req.headers.get(ctx.params.h)}`); });
      const pay = async (h: string, headers: any) => {
        const res = await app.fetch(req(`/${h}`, { method: 'POST', headers: { 'idempotency-key': 'k', ...headers } }));
        return [res.status, await res.text()];
      };
      for (const h of names) {
        runs = 0;
        expect(await pay(h, { [h]: 'alice' })).toEqual([200, 'for alice']);
        expect([h, (await pay(h, { [h]: 'bob' }))[1].includes('alice')]).toEqual([h, false]);
        // A retry of the same user is replayed, also when tracing headers change
        expect(await pay(h, { [h]: 'alice', 'x-request-id': '2', traceparent: '2' })).toEqual([200, 'for alice']);
        expect(runs).toBeLessThanOrEqual(2);
      }
    });
  }

  it('devtools() hides them, and shows ordinary ones', async () => {
    const app = new BareJS();
    app.use(devtools({ enabled: true, showHeaders: ['x-shown'] }));
    app.get('/x', () => new Response('ok', { headers: { 'x-new-token': 'top-secret-value', vary: 'x' } }));
    await app.fetch(req('/x', { headers: { ...Object.fromEntries(names.map((h) => [h, 'top-secret-value'])), 'x-shown': 'visible-value', 'x-request-id': 'request-7' } }));
    const list = await (await app.fetch(req('/__bare/api/state'))).text();
    expect(list).not.toContain('top-secret-value');
    expect(list).toContain('visible-value');
    expect(list).toContain('request-7');
  });
});

describe('rateLimit()', () => {
  const setup = (options: any) => {
    const app = new BareJS();
    app.get('/x', rateLimit({ keyGenerator: (ctx: any) => ctx.req.headers.get('k'), ...options }), () => 'ok');
    return async (k: string) => (await app.fetch(req('/x', { headers: { k } }))).status;
  };

  it('limits new clients together while the table holds only limited ones', async () => {
    const hit = setup({ max: 100, maxEntries: 200 });
    for (let i = 0; i < 200; i++) for (let j = 0; j < 101; j++) await hit(`old${i}`);
    let passed = 0;
    for (let i = 0; i < 300; i++) if (await hit('new') === 200) passed++;
    expect(passed).toBeLessThanOrEqual(100);
  });

  it('does not drop a client that was just counted again', async () => {
    const hit = setup({ max: 5, windowMs: 200, maxEntries: 20 });
    await hit('me');
    for (let i = 0; i < 19; i++) await hit(`o${i}`);
    await wait(120);
    // Keeps the others alive in the table, so only the order decides
    await wait(100);
    for (let i = 0; i < 5; i++) expect(await hit('me')).toBe(200);
    for (let i = 0; i < 10; i++) await hit(`n${i}`);
    expect(await hit('me')).toBe(429);
  });
});

it('a limit that is NaN throws, instead of not existing', async () => {
  expect(() => rateLimit({ max: NaN })).toThrow(/"max" is not a number/);
  expect(() => rateLimit({ windowMs: NaN })).toThrow(/windowMs/);
  expect(() => createQueue({ concurrency: NaN, handler: async () => {} } as any)).toThrow(/concurrency/);
  expect(() => createAgent({ maxSteps: NaN, model: {}, tools: [] } as any)).toThrow(/maxSteps/);
  expect(() => tokenBudgetInterceptor({ maxTotalTokens: NaN })).toThrow(/maxTotalTokens/);
  await expect((async () => sendWebhook('https://example.com', {}, { secret: 'x'.repeat(32), retries: NaN } as any))()).rejects.toThrow(/retries/);
  await expect(sendWebhook('https://example.com', {}, { secret: 'x'.repeat(32), timeoutMs: NaN })).rejects.toThrow(/timeoutMs/);
  await expect(sendWebhook('https://example.com', {}, { secret: 'x'.repeat(32), backoffMs: NaN })).rejects.toThrow(/backoffMs/);
  const fetchImpl = (async () => new Response('ok')) as unknown as typeof fetch;
  expect(await sendWebhook('https://example.com', {}, { secret: 'x'.repeat(32), timeoutMs: Infinity, fetchImpl })).toMatchObject({ ok: true });
});

it('a limit that is a word throws, instead of not existing', async () => {
  const word = 'x' as any;
  for (const name of ['max', 'windowMs', 'maxEntries']) expect(() => rateLimit({ [name]: word })).toThrow(`rateLimit(): "${name}" is not a number`);
  for (const name of ['concurrency', 'maxQueueSize', 'retries', 'backoffMs']) expect(() => createQueue({ [name]: word })).toThrow('is not a number');
  for (const name of ['maxEntries', 'maxKnownKeys']) expect(() => memoryStore({ [name]: word })).toThrow(`"${name}" is not a number`);
  for (const name of ['maxKeys', 'maxBytes', 'maxKnownKeys']) expect(() => idempotency({ [name]: word })).toThrow('is not a number');
  expect(() => createAgent({ maxSteps: word, model: {}, tools: [] } as any)).toThrow(/maxSteps/);
  expect(() => tokenBudgetInterceptor({ maxTotalTokens: word })).toThrow(/maxTotalTokens/);
  await expect(sendWebhook('https://example.com', {}, { secret: 'x'.repeat(32), retries: word })).rejects.toThrow(/retries/);
  // An object is no limit either; digits from the environment are
  expect(() => rateLimit({ max: {} as any })).toThrow(/max/);
  const limited = new BareJS();
  limited.use(rateLimit({ max: '2' as any, windowMs: 60_000 }));
  limited.get('/', () => 'ok');
  const statuses: number[] = [];
  for (let i = 0; i < 3; i++) statuses.push((await limited.fetch(new Request('http://a.test/'))).status);
  expect(statuses).toEqual([200, 200, 429]);
});

it('a missing middleware or handler throws', () => {
  expect(() => new BareEdge().use(undefined as any)).toThrow(TypeError);
  expect(() => new BareEdge().use([] as any)).toThrow(TypeError);
  expect(() => (new BareJS() as any).get('/')).toThrow(/needs a handler/);
});

it('idempotency() on the app and on the route frees the key after an error', async () => {
  let runs = 0;
  const app = new BareJS();
  app.use(idempotency());
  app.post('/x', idempotency(), () => {
    if (++runs === 1) throw Object.assign(new Error('bad'), { status: 400 });
    return 'done';
  });
  const pay = () => app.fetch(req('/x', { method: 'POST', headers: { 'idempotency-key': 'k' } }));
  expect((await pay()).status).toBe(400);
  expect((await pay()).status).toBe(200);
  expect((await pay()).headers.get('x-idempotent-replayed')).toBe('true');
  expect(runs).toBe(2);
});

it('cache({ keyGenerator }) accepts any string', async () => {
  let runs = 0;
  const app = new BareJS();
  const kept = toCacheStore(memoryStore(), 60_000);
  app.get('/:id', cache({ cache: kept, keyGenerator: (ctx: any) => `products ${ctx.params.id}?` }), () => new Response(String(++runs)));
  const get = async (id: string) => { const t = await (await app.fetch(req(`/${id}`))).text(); await wait(2); return t; };
  expect([await get('1'), await get('1'), await get('2')]).toEqual(['1', '1', '2']);
});

it('file({ download }) accepts a name with half a surrogate pair', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'bare-file-')), 'a.txt');
  writeFileSync(path, 'x');
  const res = await file(path, { download: 'a\ud800' });
  expect(res.headers.get('content-disposition')).toContain("filename*=UTF-8''a%EF%BF%BD");
});

it('an upload name stays short enough for a file system', async () => {
  const app = new BareJS();
  app.post('/up', async (ctx: any) => (await ctx.upload()).files[0].safeName);
  const form = new FormData();
  form.append('f', new File(['x'], `${'n'.repeat(2000)}.png`, { type: 'image/png' }));
  const name = await (await app.fetch(req('/up', { method: 'POST', body: form }))).text();
  expect(name.length).toBeLessThanOrEqual(200);
  expect(name.endsWith('n.png')).toBe(true);
});

it('a log function that fails does not fail the request', async () => {
  await quiet(async () => {
    const app = new BareJS();
    app.useLog({ onLog() { throw new Error('disk full'); } } as any);
    app.get('/x', logger({ onLog() { throw new Error('disk full'); } } as any), () => 'ok');
    expect((await app.fetch(req('/x'))).status).toBe(200);
  });
});

it('onError() returning an object keeps the status of the error, as on BareEdge', async () => {
  for (const app of [new BareJS(), new BareEdge()] as any[]) {
    app.onError((err: Error) => ({ message: err.message }));
    app.get('/a', () => { throw Object.assign(new Error('gone'), { status: 404 }); });
    app.get('/b', () => { throw new Error('bug'); });
    expect((await app.fetch(req('/a'))).status).toBe(404);
    expect((await app.fetch(req('/b'))).status).toBe(500);
  }
});

it('the client keeps a segment with a tab or newline in one piece', async () => {
  const urls: string[] = [];
  const api: any = bareRpc('http://h', { fetch: async (url: any, init: any) => { urls.push(new Request(url, init).url); return Response.json({}); } } as any);
  for (const id of ['.\t.', '.\n.', '\r..', '\0']) await api.users[id].delete();
  expect(urls.length).toBe(4);
  for (const url of urls) expect(url).toMatch(/^http:\/\/h\/users\/.+/);
});

describe('awsLambda()', () => {
  const app = new BareJS();
  app.get('/q', (ctx: any) => String(ctx.query.q));
  app.get('/cookies', () => { const h = new Headers(); for (const c of ['a=1', 'b=2', 'c=3']) h.append('set-cookie', c); return new Response('x', { headers: h }); });
  app.get('/latin', () => new Response(new Uint8Array([0x61, 0xe9]), { headers: { 'content-type': 'text/plain; charset=latin1' } }));
  app.get('/bom', () => new Response(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]), { headers: { 'content-type': 'text/csv' } }));
  const call = (path: string, elb: boolean, query?: any) => awsLambda(app as any)({
    httpMethod: 'GET', path, headers: { host: 'a' }, queryStringParameters: query, requestContext: elb ? { elb: {} } : {}
  } as any);

  it('decodes the query once, for a load balancer and for API Gateway', async () => {
    expect((await call('/q', true, { q: 'a%20b%26c' })).body).toBe('a b&c');
    expect((await call('/q', false, { q: 'a%20b' })).body).toBe('a%20b');
  });

  it('sends every cookie through a load balancer without multi-value headers', async () => {
    const { headers } = await call('/cookies', true) as any;
    const names = Object.keys(headers).filter((k) => k.toLowerCase() === 'set-cookie');
    expect(names.map((k) => headers[k]).sort()).toEqual(['a=1', 'b=2', 'c=3']);
  });

  it('does not change bytes that are not UTF-8, or a byte order mark', async () => {
    const bytes = (r: any) => Buffer.from(r.body, r.isBase64Encoded ? 'base64' : 'utf8').toString('hex');
    expect(bytes(await call('/latin', false))).toBe('61e9');
    expect(bytes(await call('/bom', false))).toBe('efbbbf61');
  });
});

describe.skipIf(!ON_BUN)('on a Bun server', () => {
  it('a request without a Host matches only its own route', async () => {
    const app = new BareJS();
    app.onRequest(() => {});
    app.get('/admin/users', () => 'ADMIN');
    app.get('/url', (ctx: any) => ctx.req.url);
    await onBun(app, async (port) => {
      for (const start of ['HTTP/1.0\r\n', 'HTTP/1.1\r\nHost:\r\n']) {
        expect(await raw(port, `GET /public1/admin/users ${start}Connection: close\r\n\r\n`)).toMatch(/^HTTP\/1.1 (400|404)/);
        expect(await raw(port, `GET /url ${start}Connection: close\r\n\r\n`)).toMatch(/http:\/\/localhost\/url|^HTTP\/1.1 400/);
      }
    });
  });

  it('HEAD runs the middleware of an explicit HEAD route', async () => {
    const app = new BareJS();
    app.head('/u/me', () => new Response(null, { status: 401 }), () => new Response(null));
    app.get('/u/:id', () => 'user');
    await onBun(app, async (port) => {
      expect((await fetch(`http://127.0.0.1:${port}/u/me`, { method: 'HEAD' })).status).toBe(401);
      expect((await fetch(`http://127.0.0.1:${port}/u/7`)).status).toBe(200);
    });
  });

  it('keeps headers that were set before an error', async () => {
    const app = new BareJS();
    const fail = (ctx: any) => { ctx.setHeader('retry-after', '9'); throw Object.assign(new Error('slow down'), { status: 429 }); };
    app.get('/a', fail);
    app.get('/b', async (ctx: any) => fail(ctx));
    await onBun(app, async (port) => {
      for (const path of ['/a', '/b']) expect((await fetch(`http://127.0.0.1:${port}${path}`)).headers.get('retry-after')).toBe('9');
    });
  });

  it('compress() and etag() keep the type of text that they pass on', async () => {
    const app = new BareJS();
    app.get('/small', compress(), () => new Response('small'));
    app.get('/large', compress({ maxSize: 2000 }), () => new Response('x'.repeat(5000)));
    app.get('/etag', etag({ maxSize: 10 }), () => new Response('x'.repeat(100)));
    for (const path of ['/small', '/large', '/etag']) {
      const res = await app.fetch(req(path, { headers: { 'accept-encoding': 'gzip' } }));
      expect(res.headers.get('content-type')).toContain('text/plain');
    }
  });

  it('refuses tls without a key', () => {
    expect(() => bunDriver.serve({ port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1, fetch: () => new Response(''), tls: { key: undefined, cert: undefined } } as any)).toThrow(/tls/);
  });
});

it('Node.js: the address of a client that already left is not 127.0.0.1', async () => {
  const seen: (string | undefined)[] = [];
  const handle: any = nodeDriver.serve({
    port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1e6, engine: 'http',
    fetch: (_: Request, ip: any) => { seen.push(ip); return new Response('ok'); }
  });
  await handle.raw.ready;
  const server = handle.raw;
  const { EventEmitter } = await import('node:events');
  const { Writable } = await import('node:stream');
  const res: any = Object.assign(new Writable({ write(_c, _e, cb) { cb(); } }), { writeHead() {}, flushHeaders() {} });
  const incoming: any = Object.assign(new EventEmitter(), { url: '/', method: 'GET', headers: { host: 'a' }, rawHeaders: ['host', 'a'], socket: { remoteAddress: undefined }, resume() {} });
  server.emit('request', incoming, res);
  await wait(30);
  expect(seen).toEqual(['0.0.0.0']);
  await handle.stop(true);
});
