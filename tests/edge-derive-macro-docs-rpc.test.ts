import { describe, expect, test } from 'bun:test';
import { Type } from '@sinclair/typebox';
import { BareJS, bareAuth as nodeAuth } from '../src/index';
import { bareAuth, BareEdge, EdgeContext } from '../src/edge';
import { cache } from '../src/utils/cache';
import { mcp } from '../src/utils/mcp';

const SECRET = 'a-secret-that-is-long-enough-for-hs256';
const init = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: 'POST',
  body: typeof body === 'string' ? body : JSON.stringify(body),
  headers: { 'content-type': 'application/json', ...headers }
});
const show = async (res: Response) => ({ status: res.status, type: res.headers.get('content-type')?.split(';')[0], body: await res.text() });

/** Builds one app on both frameworks and compares every reply. */
const same = async (build: (app: any, auth: any) => any, calls: Array<[string, RequestInit?]>) => {
  const [full, edge] = [build(new BareJS(), nodeAuth), build(new BareEdge(), bareAuth)];
  const out: Array<Awaited<ReturnType<typeof show>>> = [];
  for (const [path, options] of calls) {
    const got = await show(await edge.request(path, options));
    expect({ path, ...got }).toEqual({ path, ...(await show(await full.request(path, options))) });
    out.push(got);
  }
  return out;
};

describe('derive() on BareEdge', () => {
  test('adds typed values for the routes after it, also in groups', async () => {
    const app = new BareEdge()
      .get('/before', (ctx) => ({ tenant: (ctx as any).tenant ?? null }))
      .derive((ctx) => ({ tenant: ctx.req.headers.get('x-tenant') ?? 'none' }))
      .derive(async (ctx) => ({ label: `t:${ctx.tenant}` }))
      .get('/a', (ctx) => {
        const label: string = ctx.label;
        return { label, tenant: ctx.tenant };
      })
      .post('/b', { body: Type.Object({ n: Type.Integer() }) }, (ctx) => ({ n: ctx.body.n + 1, label: ctx.label }))
      .group('/g', (g) => { g.get('/c', (ctx) => ctx.label); });
    const headers = { 'x-tenant': 'x' };
    expect(await (await app.request('/before', { headers })).json()).toEqual({ tenant: null });
    expect(await (await app.request('/a', { headers })).json()).toEqual({ label: 't:x', tenant: 'x' });
    expect(await (await app.request('/b', init({ n: 1 }, headers))).json()).toEqual({ n: 2, label: 't:x' });
    expect(await (await app.request('/g/c', { headers })).text()).toBe('t:x');
  });

  test('works as on BareJS', async () => {
    await same(
      (app) => app
        .onError((err: any, ctx: any) => ctx.status(err.status ?? 500).json({ error: err.message }))
        .derive((ctx: any) => {
          if (ctx.req.headers.has('x-fail')) throw Object.assign(new Error('no'), { status: 403 });
          return { user: { id: 7 }, json: 'taken', params: 1, constructor: 1, n: 1, ['__proto__x']: 2 };
        })
        .derive((ctx: any) => ({ n: ctx.n + 1 }))
        .derive(() => null)
        .get('/x/:id', (ctx: any) => ctx.json({ user: ctx.user, got: ctx.get('user'), id: ctx.params.id, n: ctx.n, own: Object.hasOwn(ctx, 'constructor') })),
      [['/x/5'], ['/x/5', { headers: { 'x-fail': '1' } }]]
    );
  });

  test('cannot replace anything of ctx itself, also when it returns a copy of ctx', async () => {
    const own = [...Object.getOwnPropertyNames(EdgeContext.prototype), ...Object.keys(new EdgeContext(new Request('http://x')))].filter((k) => k !== 'user');
    expect(own).toContain('_setCookies');
    expect(own).toContain('requestId');
    const app = new BareEdge()
      .derive(() => Object.fromEntries(own.map((k) => [k, 'replaced'])))
      .derive((ctx) => ({ ...ctx, extra: 1 }))
      .get('/:id', (ctx) => ctx.json({ id: ctx.params.id, replaced: own.filter((k) => (ctx as any)[k] === 'replaced'), extra: ctx.extra }));
    expect(await (await app.request('/5')).json()).toEqual({ id: '5', replaced: [], extra: 1 });
  });

  test('values stay with their request, and are closed after the reply, last one first', async () => {
    const closed: string[] = [];
    const value = (name: string, symbol: symbol) => ({ name, [symbol]: () => { closed.push(name); } });
    const app = new BareEdge()
      .derive(async (ctx) => {
        await new Promise((r) => setTimeout(r, Math.random() * 5));
        return { id: ctx.query.id };
      })
      .derive((ctx) => ({ a: value(`a${ctx.id}`, Symbol.dispose), b: value(`b${ctx.id}`, Symbol.asyncDispose) }))
      .get('/', async (ctx) => {
        await new Promise((r) => setTimeout(r, Math.random() * 5));
        expect(closed).not.toContain(ctx.a.name);
        return { id: ctx.id, a: ctx.a.name };
      })
      .get('/throws', () => { throw new Error('x'); });
    await Promise.all(Array.from({ length: 30 }, async (_, i) => {
      expect(await (await app.request(`/?id=${i}`)).json()).toEqual({ id: `${i}`, a: `a${i}` });
    }));
    expect(closed.length).toBe(60);
    closed.length = 0;
    expect((await app.request('/throws?id=1')).status).toBe(500);
    expect(closed).toEqual(['b1', 'a1']);
  });

  test('cache() does not store a reply that depends on a derived value', async () => {
    for (const app of [new BareJS(), new BareEdge()] as any[]) {
      app.derive((ctx: any) => ({ who: ctx.req.headers.get('x-who') })).get('/', cache({ ttl: '1m' } as any), (ctx: any) => ({ who: ctx.who }));
      const warn = console.warn;
      console.warn = () => {};
      try {
        for (const who of ['a', 'b']) expect(await (await app.request('/', { headers: { 'x-who': who } })).json()).toEqual({ who });
      } finally {
        console.warn = warn;
      }
    }
  });
});

describe('macro() on BareEdge', () => {
  test('gives routes typed options, also in groups', async () => {
    const app = new BareEdge()
      .derive((ctx) => ({ role: ctx.req.headers.get('x-role') }))
      .macro({
        need: {
          beforeHandle: (ctx, role: string) => (ctx.role === role ? undefined : ctx.status(403).json({ need: role })),
          resolve: (_ctx, role: string) => ({ checked: role })
        }
      })
      .get('/a', { need: 'admin' }, (ctx) => {
        const checked: string = ctx.checked;
        return { checked };
      })
      .group('/g', (g) => { g.post('/b', { need: 'editor', body: Type.Object({ n: Type.Integer() }) }, (ctx) => ({ n: ctx.body.n, checked: ctx.checked })); });
    expect((await app.request('/a')).status).toBe(403);
    expect(await (await app.request('/a', { headers: { 'x-role': 'admin' } })).json()).toEqual({ checked: 'admin' });
    expect((await app.request('/g/b', init({ n: 1 }, { 'x-role': 'admin' }))).status).toBe(403);
    expect(await (await app.request('/g/b', init({ n: 1 }, { 'x-role': 'editor' }))).json()).toEqual({ n: 1, checked: 'editor' });
  });

  test('works as on BareJS', async () => {
    const seen = await same(
      (app) => app
        .macro({
          stop: { beforeHandle: async (ctx: any, v: any) => (ctx.query.stop ? ctx.json({ stopped: v }) : undefined) },
          add: { resolve: async (_: any, v: any) => ({ added: v, user: { v } }) }
        })
        .macro({ __proto__x: null, constructor: { resolve: () => ({ bad: 1 }) } })
        .get('/on', { stop: 1, add: 0 }, (ctx: any) => ({ added: ctx.added, user: ctx.user }))
        .get('/off', { stop: false, add: undefined }, (ctx: any) => ({ added: ctx.added ?? null, bad: ctx.bad ?? null }))
        .get('/out', { stop: 'x', response: Type.Object({ added: Type.Integer() }) }, () => ({ added: 1, secret: 2 })),
      [['/on'], ['/on?stop=1'], ['/off?stop=1'], ['/out'], ['/out?stop=1']]
    );
    expect(seen.slice(1, 4).map((r) => r.body)).toEqual(['{"stopped":1}', '{"added":null,"bad":null}', '{"added":1}']);
  });

  test('an option without its macro stops the app at start', () => {
    expect(() => new BareEdge().get('/a', { need: 'x' } as any, () => 1)).toThrow('app.macro()');
    expect(() => new BareEdge().get('/a', { need: 'x' } as any, () => 1).macro({ need: {} })).toThrow('app.macro()');
    const sub = new BareEdge().macro({ need: { beforeHandle: (ctx) => ctx.status(403).json({}) } }).get('/a', { need: 1 }, () => 1);
    expect(() => new BareEdge().route('/s', sub).get('/b', { need: 1 } as any, () => 1)).toThrow('app.macro()');
  });
});

describe('docs()', () => {
  const build = (app: any, auth: any) => app
    .get('/open/:id', { params: Type.Object({ id: Type.Integer() }), detail: { summary: 'Open' } }, () => 1)
    .get('/hidden', () => 1)
    .use(auth({ secret: SECRET }))
    .post('/closed', { body: Type.Object({ n: Type.Integer() }) }, () => 1);
  const options = { title: 'T <b>', version: '2', excludePaths: ['/hidden'] };

  test('shows the same page and OpenAPI as on BareJS, before the login of later middleware', async () => {
    const [json, page] = await same((app, auth) => build(app.docs('/api-docs/', options), auth), [['/api-docs/json'], ['/api-docs'], ['/api-docs/'], ['//api-docs']]);
    const spec = JSON.parse(json!.body);
    expect(Object.keys(spec.paths)).toEqual(['/open/{id}', '/closed']);
    expect(spec.paths['/closed'].post.security).toEqual([{ bearerAuth: [] }]);
    expect(page!.body).toContain('data-url="/api-docs/json"');
    expect(page!.body).not.toContain('<b>');
    await same((app, auth) => build(app.docs({ title: 'T' }), auth), [['/docs/json'], ['/docs']]);
    for (const [App, auth] of [[BareJS, nodeAuth], [BareEdge, bareAuth]] as any[]) {
      expect((await build(new App(), auth).docs().request('/docs/json')).status).toBe(401);
    }
    expect((await new BareEdge().docs().request('/docs/json')).status).toBe(200);
  });

  test('with a prefix, or a path in another script, does not list itself', async () => {
    for (const App of [BareJS, BareEdge] as any[]) {
      const app = new App({ prefix: '/api' }).get('/x', () => 1).docs('/ເອກະສານ');
      expect(Object.keys((await (await app.request('/api/ເອກະສານ/json')).json()).paths)).toEqual(['/api/x']);
      const url = (await (await app.request('/api/ເອກະສານ')).text()).match(/data-url="([^"]*)"/)![1]!;
      expect((await app.request(url)).status).toBe(200);
    }
  });

  test('of a mounted app shows the paths and logins of its routes there', async () => {
    for (const App of [BareJS, BareEdge] as any[]) {
      const inner = () => new App().get('/x', () => 1).get('/secret', () => 1).docs('/docs', { title: 'T', excludePaths: ['/secret'] });
      const login = (ctx: any, next: any) => next();
      login.__isBareAuth = true;
      const sub = inner();
      const app = new App()
        .route('/v1', sub)
        .route('/v2', new App().route('/deep', sub))
        .group('/g', login, (g: any) => { g.get('/y', () => 1).docs('/docs', { title: 'T' }); })
        .use(login)
        .route('/:team', sub);
      for (const [base, paths, closed] of [['/v1', ['/v1/x'], false], ['/v2/deep', ['/v2/deep/x'], false], ['/g', ['/g/y'], true], ['/blue', ['/{team}/x'], true]] as const) {
        const url = (await (await app.request(`${base}/docs`)).text()).match(/data-url="([^"]*)"/)![1]!;
        expect(url).toBe(`${base}/docs/json`);
        const spec = await (await app.request(url)).json();
        expect(Object.keys(spec.paths)).toEqual([...paths]);
        expect(!!spec.paths[paths[0]].get.security).toBe(closed);
      }
      // The app that was mounted keeps its own
      expect(Object.keys((await (await sub.request('/docs/json')).json()).paths)).toEqual(['/x']);
    }
  });

  test('puts the address of the request into the page as text only', async () => {
    for (const App of [BareJS, BareEdge] as any[]) {
      const app = new App().route('/:team', new App().docs());
      const page = await (await app.request('/"><script>alert(1)<\'&/docs')).text();
      expect(page.match(/<script/g)!.length).toBe(2);
      expect(await (await app.request('//evil.example/docs')).text()).toContain('data-url="/evil.example/docs/json"');
    }
  });
});

describe('rpc() on BareEdge', () => {
  test('works as on BareJS', async () => {
    const one = (id: any, method = 'add') => ({ jsonrpc: '2.0', method, params: { a: 1, b: 2 }, id });
    const bodies: unknown[] = [
      one(1), [one(1), one('x')], one(1, 'zzz'), one(1, 'constructor'), one(1, 'bad'), one(1, 'secret'), one(1, 'none'), one(undefined), [one(undefined)],
      [], [one(1), one(2), one(3)], [null, 1], '{', '', 'null', '0', '"x"', { jsonrpc: '1.0', method: 'add', id: 1 }, one({}), one(1, 'who')
    ];
    await same(
      (app) => app
        .derive(() => ({ who: 'me' }))
        .rpc('/rpc', {
          add: ({ a, b }: any) => a + b,
          who: (_: any, ctx: any) => ctx.who,
          none: () => {},
          bad: () => { throw Object.assign(new Error('nope'), { expose: true }); },
          secret: () => { throw new Error('secret'); }
        }, { maxBatchSize: 2 }),
      [
        ...bodies.map((body): [string, RequestInit] => ['/rpc', init(body)]),
        // Without a JSON type, a page of another site could send it without asking first
        ['/rpc', init(one(1), { 'content-type': 'text/plain' })],
        ['/rpc', init(JSON.stringify(one(1)) + ' '.repeat(1024 * 1024))]
      ]
    );
    for (const maxBatchSize of [NaN, 'x'] as any[]) expect(() => new BareEdge().rpc('/rpc', {}, { maxBatchSize })).toThrow();
  });
});

test('detail.operationId is in the OpenAPI of both, once', async () => {
  for (const App of [BareJS, BareEdge] as any[]) {
    const app = new App().all('/a/:id?', { detail: { operationId: 'findA' } }, () => 1).get('/b', { detail: { summary: 'B' } }, () => 1).docs();
    const { paths } = await (await app.request('/docs/json')).json();
    expect(Object.values<any>(paths).flatMap((p) => Object.values<any>(p).map((op) => op.operationId)).filter(Boolean)).toEqual(['findA']);
  }
});

test('mcp() on BareEdge runs derive() and macros', async () => {
  const app = new BareEdge()
    .derive(() => ({ a: 1 }))
    .macro({ plus: { resolve: (ctx: any, n: number) => ({ sum: ctx.a + n }) } })
    .get('/sum', { plus: 2, detail: { operationId: 'sum' } }, (ctx: any) => ({ sum: ctx.sum }));
  app.use(mcp({ name: 't', version: '1', endpoint: '/mcp' }) as any);
  const res = await app.request('/mcp', init({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sum', arguments: {} } }, { accept: 'application/json, text/event-stream' }));
  expect(await res.text()).toContain('sum\\":3');
});
