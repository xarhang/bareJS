import { describe, expect, test } from 'bun:test';
import { BareJS } from '../src/index';
import { BareEdge, rateLimit } from '../src/edge';
import { awsLambda } from '../src/adapters/aws-lambda';
import { bareClient } from '../src/client/index';
import { devtools } from '../src/utils/devtools';
import { metrics } from '../src/utils/metrics';

const cfReq = (path: string, ip: string, headers: Record<string, string> = {}): Request => {
  const req = new Request(`https://app.example${path}`, { headers: { 'cf-connecting-ip': ip, ...headers } });
  (req as any).cf = { colo: 'BKK' };
  return req;
};

describe('client address', () => {
  test('Cloudflare clients have separate rate limits and are not 127.0.0.1', async () => {
    const app = new BareEdge();
    app.use(rateLimit({ max: 1 }));
    app.get('/ip', (ctx) => ctx.ip);
    for (const ip of ['203.0.113.1', '203.0.113.2']) {
      const res = await app.fetch(cfReq('/ip', ip), {});
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(ip);
    }
    expect((await app.fetch(cfReq('//ip', '203.0.113.1'), {})).status).toBe(429);
  });

  test('X-Forwarded-For cannot replace the Cloudflare address', async () => {
    const app = new BareEdge({ trustProxy: true });
    app.get('/ip', (ctx) => ctx.ip);
    const res = await app.fetch(cfReq('/ip', '203.0.113.9', { 'x-forwarded-for': '10.0.0.1, 203.0.113.9' }), {});
    expect(await res.text()).toBe('203.0.113.9');
    const listed = new BareEdge({ trustProxy: ['198.51.100.7'] });
    listed.get('/ip', (ctx) => ctx.ip);
    const viaProxy = cfReq('/ip', '198.51.100.7', { 'x-forwarded-for': '1.1.1.1, 203.0.113.9, 198.51.100.7' });
    expect(await (await listed.fetch(viaProxy, {})).text()).toBe('203.0.113.9');
  });

  test('CF-Connecting-IP is not trusted outside Cloudflare', async () => {
    const app = new BareEdge();
    app.get('/ip', (ctx) => ctx.ip);
    const req = new Request('http://localhost/ip', { headers: { 'cf-connecting-ip': '6.6.6.6', cf: '1' } });
    expect(await (await app.fetch(req, { ip: '203.0.113.5' })).text()).toBe('203.0.113.5');
  });

  test('ALB events use the address that connected to the load balancer', async () => {
    const run = awsLambda(new BareJS().get('/ip', (ctx: any) => ctx.ip) as any);
    const call = async (xff?: string) =>
      (await run({
        httpMethod: 'GET',
        path: '/ip',
        requestContext: { elb: { targetGroupArn: 'arn' } },
        headers: { host: 'app.example', ...(xff ? { 'x-forwarded-for': xff } : {}) }
      })).body;
    expect(await call('127.0.0.1, 203.0.113.9')).toBe('203.0.113.9');
    expect(await call('203.0.113.9:51234')).toBe('203.0.113.9');
    expect(await call('[2001:db8::1]:51234')).toBe('2001:db8::1');
    expect(await call('2001:db8::1')).toBe('2001:db8::1');
    const v2 = await run({ version: '2.0', rawPath: '/ip', requestContext: { http: { method: 'GET', sourceIp: '9.9.9.9' } }, headers: { 'x-forwarded-for': '1.1.1.1' } });
    expect(v2.body).toBe('9.9.9.9');
  });
});

for (const [name, App] of [['BareEdge', BareEdge], ['BareJS', BareJS]] as Array<[string, any]>) {
  describe(name, () => {
    test('a Response kept in a constant does not carry headers to the next client', async () => {
      const EMPTY = new Response(null, { status: 204, headers: { 'x-own': '1' } });
      const app = new App();
      app.use((ctx: any, next: any) => {
        ctx.setHeader('x-user', ctx.query.u);
        ctx.setCookie('sid', ctx.query.u);
        return next();
      });
      app.get('/', () => EMPTY);
      await app.fetch(new Request('http://localhost/?u=alice'));
      const res: Response = await app.fetch(new Request('http://localhost/?u=bob'));
      expect(res.status).toBe(204);
      expect(res.headers.get('x-own')).toBe('1');
      expect(res.headers.get('x-user')).toBe('bob');
      expect(res.headers.getSetCookie()).toEqual(['sid=bob; Path=/; HttpOnly; SameSite=Lax']);
    });

    test('a param pattern is checked against the decoded value', async () => {
      const app = new App();
      app.get('/f/:name{[^.]+}', (ctx: any) => `ok:${ctx.params.name}`);
      app.get('/n/:id{[0-9]+}/x', (ctx: any) => `n:${ctx.params.id}`);
      const get = async (p: string) => {
        const res: Response = await app.fetch(new Request(`http://localhost${p}`));
        return res.status === 200 ? res.text() : res.status;
      };
      expect(await get('/f/%2e%2e%2fetc%2fpasswd')).toBe(404);
      expect(await get('/f/a%20b')).toBe('ok:a b');
      expect(await get('/f/%zz')).toBe('ok:%zz');
      expect(await get('/n/12/x')).toBe('n:12');
      expect(await get('/n/1%2f2/x')).toBe(404);
    });

    test('unknown paths cannot use up the metrics labels', async () => {
      const app = new App();
      app.use(metrics({ maxRoutes: 10 }));
      app.get('/orders', () => 'ok');
      app.get('/p/:slug', () => 'ok');
      for (let i = 0; i < 30; i++) {
        await app.fetch(new Request(`http://localhost/nope-${i}${'x'.repeat(4000)}`));
        await app.fetch(new Request(`http://localhost/p/${i}-${'x'.repeat(4000)}`));
        await app.fetch(new Request(`http://localhost/p/s-${i}`));
      }
      await app.fetch(new Request('http://localhost/orders'));
      const text = await (await app.fetch(new Request('http://localhost/metrics'))).text();
      expect(text).toContain('barejs_http_requests_total{method="GET",path="/orders",status="200"} 1');
      expect(text).toContain('path="/__other__",status="404"} 30');
      expect(text.length).toBeLessThan(30_000);
    });
  });
}

test('interpreted and compiled routers agree on param patterns', async () => {
  const { RadixNode } = await import('../src/core/radix');
  const tree = new RadixNode();
  tree.insert('/f/:name{[^.]+}', 'GET', () => 'x');
  const ctx: any = {};
  expect(tree.lookup('GET', '/f/a%2Eb', 0, ctx)).toBeNull();
  expect(typeof tree.lookup('GET', '/f/a%20b', 0, ctx)).toBe('function');
  expect(ctx.params.name).toBe('a b');
});

describe('BareEdge hooks', () => {
  test('hooks of a mounted app still run', async () => {
    const calls: string[] = [];
    const sub = new BareEdge();
    sub.onRequest((ctx) => {
      if (ctx.req.headers.get('x-key') !== 'k') throw Object.assign(new Error('denied'), { status: 401 });
    });
    sub.onResponse((_ctx, res) => { calls.push(`sub ${res.status}`); });
    sub.get('/secret', () => 'secret');
    const mid = new BareEdge();
    mid.route('/v1', sub);
    const app = new BareEdge();
    app.onResponse(() => { calls.push('app'); });
    app.route('/api', mid);
    app.get('/open', () => 'open');
    expect((await app.request('/api/v1/secret')).status).toBe(401);
    expect((await app.request('/api/v1/secret', { headers: { 'x-key': 'k' } })).status).toBe(200);
    expect((await app.request('/open')).status).toBe(200);
    expect(calls).toEqual(['sub 401', 'app', 'sub 200', 'app', 'app']);
  });

  test('a Response returned by onRequest ends the request', async () => {
    const app = new BareEdge();
    let ran = false;
    app.onRequest(() => new Response('no', { status: 403 }));
    app.get('/', () => { ran = true; return 'secret'; });
    expect((await app.request('/')).status).toBe(403);
    expect((await app.request('/missing')).status).toBe(403);
    expect(ran).toBe(false);
  });
});

describe('bareClient', () => {
  const recorder = () => {
    const urls: string[] = [];
    const client = bareClient<any>('http://api.example', {
      fetch: (async (u: any) => { urls.push(new URL(String(u)).href); return Response.json({}); }) as any
    });
    return { urls, client };
  };

  test('a segment from user input stays one segment', async () => {
    const { urls, client } = recorder();
    const rpc = client.rpc as any;
    await rpc.users['../admin?x=1#'].get();
    await rpc.users['%2e%2e'].get();
    await rpc['@me']['a-b'][':id'].get({ params: { id: 7 } });
    expect(urls).toEqual([
      'http://api.example/users/..%2Fadmin%3Fx%3D1%23'.replace('%3D', '='),
      'http://api.example/users/%252e%252e',
      'http://api.example/@me/a-b/7'
    ]);
    expect(() => rpc.users['..']).toThrow('Invalid path segment');
  });

  test('an empty path param does not reach the parent route', async () => {
    const { urls, client } = recorder();
    await expect(client.delete('/users/:id' as any, { params: { id: '' } } as any)).rejects.toThrow('Invalid path segment');
    expect(() => (client.rpc as any).users({ id: '' })).toThrow('Invalid path segment');
    await client.get('/users/:id?' as any, { params: { id: '' } } as any);
    expect(urls).toEqual(['http://api.example/users/']);
  });

  const sse = async (chunks: string[]) => {
    const enc = new TextEncoder();
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) { if (i < chunks.length) c.enqueue(enc.encode(chunks[i++]!)); else c.close(); }
    });
    const client = bareClient<any>('http://x', {
      fetch: (async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })) as any
    });
    const out: any[] = [];
    for await (const v of (await client.get('/s' as any)) as any) out.push(v);
    return out;
  };

  test('SSE frames are the same for every chunk split', async () => {
    const text = 'data: {"a":1,"__proto__":{"p":1}}\r\n\r\ndata: x\ndata: y\n\n: ping\n\r\nevent: e\r\ndata: 3\n\n\n\ndata: "end"';
    const expected = JSON.stringify([{ a: 1 }, 'x\ny', 3, 'end']);
    expect(JSON.stringify(await sse([text]))).toBe(expected);
    expect(JSON.stringify(await sse([...text]))).toBe(expected);
    for (let i = 1; i < text.length; i++) {
      expect(JSON.stringify(await sse([text.slice(0, i), text.slice(i)]))).toBe(expected);
    }
  });

  test('a large SSE frame takes linear time', async () => {
    const piece = 'a'.repeat(1024);
    const time = async (n: number) => {
      const t = performance.now();
      const [v] = await sse(['data: ', ...Array.from({ length: n }, () => piece), '\n\n']);
      expect(v.length).toBe(n * 1024);
      return performance.now() - t;
    };
    await time(500);
    expect(await time(8000)).toBeLessThan(1500);
  });
});

test('the client parses a large JSON reply without a callback for every value', async () => {
  const text = JSON.stringify([...Array.from({ length: 20_000 }, (_, i) => ({ id: i, n: `name${i}` })), JSON.parse('{"__proto__":{"p":1},"a":1}')]);
  const client = bareClient<any>('http://x', {
    fetch: (async () => new Response(text, { headers: { 'content-type': 'application/json' } })) as any
  });
  const parse = JSON.parse;
  let callbacks = 0;
  let res: any;
  JSON.parse = ((s: string, reviver?: any) =>
    parse(s, reviver && function (this: any, ...a: any[]) { callbacks++; return reviver.apply(this, a); })) as any;
  try {
    res = await client.get('/s' as any);
  } finally {
    JSON.parse = parse;
  }
  const data = Array.isArray(res) ? res : res.data;
  expect(data.length).toBe(20_001);
  expect(Object.keys(data[20_000])).toEqual(['a']);
  expect(callbacks).toBe(0);
});

describe('plugins', () => {
  test('WebSocket upgrades do not stay in the in-flight gauge', async () => {
    const app = new BareJS();
    app.use(metrics() as any);
    app.ws('/ws', { message() {} });
    app.onRequest(() => {});
    const raw: any = await app.listen(0, '127.0.0.1');
    let port = 0;
    for (let i = 0; i < 100 && !port; i++) {
      port = raw?.port || raw?.address?.()?.port || (app as any).server?.port || 0;
      if (!port) await new Promise((r) => setTimeout(r, 10));
    }
    for (let i = 0; i < 3; i++) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      await new Promise((r) => { ws.onopen = r; ws.onerror = r; });
      ws.close();
    }
    const text = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
    await app.stop(true);
    expect(text).toContain('barejs_http_requests_in_flight 0');
  });

  test('devtools always redacts credentials, also with redactHeaders', async () => {
    const app = new BareJS();
    app.use(devtools({ enabled: true, redactHeaders: ['X-Tenant'] }) as any);
    app.get('/x', () => 'x');
    await app.fetch(new Request('http://localhost/x', { headers: { authorization: 'Bearer SECRET1', 'x-tenant': 'SECRET2' } }));
    const state = await (await app.fetch(new Request('http://localhost/__bare/api/state'))).text();
    expect(state).toContain('"/x"');
    expect(state).not.toContain('SECRET');
  });

  test('devtools replay keeps the address of the caller', async () => {
    const app = new BareJS();
    app.use(devtools({ enabled: true }) as any);
    app.get('/local-only', (ctx: any) => (ctx.ip === '127.0.0.1' ? 'ok' : ctx.status(403).json({})));
    const res = await app.fetch(
      new Request('http://localhost/__bare/api/replay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'GET', path: '/local-only' }) }),
      '203.0.113.5' as any
    );
    expect(await res.json()).toEqual({ replayed: true, status: 403 });
  });

  test('devtools stays off on a Worker without NODE_ENV', async () => {
    const env = (globalThis as any).process.env;
    const saved = env.NODE_ENV;
    const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    try {
      delete env.NODE_ENV;
      Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Cloudflare-Workers' }, configurable: true });
      const app = new BareEdge();
      app.use(devtools());
      expect((await app.request('/__bare/api/state')).status).toBe(404);
    } finally {
      env.NODE_ENV = saved;
      if (nav) Object.defineProperty(globalThis, 'navigator', nav);
    }
  });

  test('a devtools stream reader that stops reading does not grow memory', async () => {
    const app = new BareJS();
    app.use(devtools({ enabled: true }) as any);
    app.get('/x', () => 'x');
    const res = await app.fetch(new Request('http://localhost/__bare/stream'));
    for (let i = 0; i < 400; i++) await app.fetch(new Request('http://localhost/x'));
    const reader = res.body!.getReader();
    let events = 0;
    while (true) {
      const r = await Promise.race([reader.read(), new Promise<null>((ok) => setTimeout(() => ok(null), 30))]);
      if (!r || r.done) break;
      events += new TextDecoder().decode(r.value).split('data: ').length - 1;
    }
    await reader.cancel();
    expect(events).toBeGreaterThan(50);
    expect(events).toBeLessThan(150);
  });
});
