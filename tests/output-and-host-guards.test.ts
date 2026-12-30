/** What a page must not show: the source of a function, and the tools of a local `mcp()` to another site. */
import { describe, expect, it } from 'bun:test';
import { BareJS } from '../src/core/bare';
import { isJsonType } from '../src/core/json-type';
import { mayBeRebound } from '../src/core/origin';
import { html } from '../src/utils/html';
import { jsx, renderToReadableStream, renderToString } from '../src/utils/jsx';
import { devtools } from '../src/utils/devtools';
import { mcp } from '../src/utils/mcp';
import { BareEdge } from '../src/edge';

const secret = (() => 'KEY-123') as any;

describe('a function in a page', () => {
  const page = () => jsx('div', {
    id: 'a', onClick: secret, title: secret, class: secret, style: { color: secret, width: '1px' },
    children: [secret, 'x', jsx('i', { style: secret, className: 'c' })]
  } as any);
  const want = '<div id="a" style="width:1px;">x<i class="c"></i></div>';

  it('is left out by JSX', async () => {
    expect(await renderToString(page())).toBe(want);
    expect(await new Response(renderToReadableStream(page())).text()).toBe(want);
  });

  it('is left out by html``', () => {
    expect(String(html`<b title="${secret}">${secret}${['x', secret]}</b>`)).toBe('<b title="">x</b>');
  });
});

describe('GET of mcp()', () => {
  const make = (allowedOrigins?: string[]) => {
    const app = new BareJS();
    app.get('/internal/report', { detail: { summary: 'Hidden plan' } }, (ctx) => ctx.text('x'));
    app.use(mcp({ allowedOrigins, resources: [{ uri: 'x:secret', name: 'Hidden plan', read: () => 'x' }] as any }));
    return async (host?: string) => {
      const res = await app.fetch(new Request('http://localhost/mcp', { headers: host ? { host } : {} }));
      expect(res.status).toBe(200);
      return await res.text();
    };
  };

  it('does not list the tools for a name that another site can point at this server', async () => {
    const get = make();
    for (const host of ['evil.com', 'evil.com:3000', 'localhost.evil.com', '127.0.0.1.evil.com', 'evil.com.', '%']) {
      const text = await get(host);
      expect(text).not.toMatch(/Hidden|internal|secret/);
      expect(text).toContain('allowedOrigins');
    }
  });

  it('lists them for an address, localhost and the names in allowedOrigins', async () => {
    const get = make();
    for (const host of [undefined, 'localhost:3000', 'app.localhost', '127.0.0.1:3000', '10.0.0.5', '[::1]:3000', '[fd00::1]']) expect(await get(host)).toContain('Hidden plan');
    expect(await make(['https://api.test'])('api.test')).toContain('Hidden plan');
    expect(await make(['https://api.test'])('evil.com')).not.toContain('Hidden plan');
    expect(await make(['*'])('api.test')).toContain('Hidden plan');
  });

  it('compares the port of the names in allowedOrigins', () => {
    const at = (host: string) => mayBeRebound(new Request('http://localhost/', { headers: { host } }), ['http://a.test:8080']);
    expect([at('a.test:8080'), at('A.test:8080'), at('a.test'), at('a.test:81')]).toEqual([false, false, true, true]);
  });
});

describe('the host of devtools()', () => {
  const make = (allowedHosts?: string[]) => {
    let deleted = 0;
    const app = new BareJS();
    app.use(devtools({ enabled: true, allowedHosts }));
    app.get('/hidden-plan', () => 'x');
    app.delete('/all', () => { deleted++; return 'x'; });
    const ask = async (host: string | undefined, path: string, method = 'GET') => {
      const headers: Record<string, string> = host === undefined ? {} : { host, origin: `http://${host}` };
      if (method === 'POST') headers['content-type'] = 'application/json';
      const res = await app.fetch(new Request(`http://localhost/__bare${path}`, { method, headers, body: method === 'POST' ? '{"method":"DELETE","path":"/all"}' : undefined }));
      const text = path === '/stream' ? (await res.body?.cancel(), '') : await res.text();
      return { status: res.status, text };
    };
    const all = async (host: string | undefined) => {
      const out = [];
      for (const [path, method] of [['', 'GET'], ['/api/state', 'GET'], ['/stream', 'GET'], ['/api/clear', 'POST'], ['/api/replay', 'POST']] as const) out.push(await ask(host, path, method));
      return out;
    };
    return { all, deleted: () => deleted };
  };

  it('is refused on every path when another site can point it at this machine', async () => {
    const { all, deleted } = make(['myapp.local', '.example.dev', '']);
    for (const host of ['evil.test', 'evil.test:3000', 'localhost.evil.test', '127.0.0.1.evil.test', 'evil.test.', 'myapp.local.evil.test', 'evilmyapp.local', 'a.myapp.local', 'evilexample.dev', '%']) {
      const got = await all(host);
      expect([host, got.map((x) => x.status)]).toEqual([host, [403, 403, 403, 403, 403]]);
      expect(got.map((x) => x.text).join()).not.toContain('hidden-plan');
      expect(got[0]!.text).toContain('allowedHosts');
    }
    expect(deleted()).toBe(0);
  });

  it('works for an address, localhost and the names in allowedHosts', async () => {
    for (const host of [undefined, 'localhost:3000', 'app.localhost', '127.0.0.1:3000', '192.168.1.5', '[::1]:3000']) expect((await make().all(host)).map((x) => x.status)).toEqual([200, 200, 200, 200, 200]);
    const { all, deleted } = make(['MyApp.local', '.example.dev']);
    for (const host of ['myapp.local', 'myapp.local:3000', 'MYAPP.local', 'example.dev', 'a.b.example.dev:81']) expect([host, (await all(host.toLowerCase())).map((x) => x.status)]).toEqual([host, [200, 200, 200, 200, 200]]);
    expect(deleted()).toBe(5);
    expect((await make(['*']).all('any.test')).map((x) => x.status)).toEqual([200, 200, 200, 200, 200]);
  });
});

it('only one valid type counts as JSON', () => {
  for (const type of ['application/json', 'Application/JSON ; charset=utf-8', 'application/problem+json', 'application/vnd.api+json;v=1', 'x/y+z+json']) expect([type, isJsonType(type)]).toEqual([type, true]);
  for (const type of ['text/plain, application/x+json', 'text/plain x/y+json', 'x y/z+json', 'multipart/form-data x/+json', 'a/b/c+json', 'application/+json', '/x+json', '+json', 'text/plain', '', null]) expect([type, isJsonType(type as any)]).toEqual([type, false]);
});

for (const App of [BareJS, BareEdge] as any[]) {
  it(`${App.name} keeps the text of an error to itself in production, wherever it is thrown`, async () => {
    const before = process.env.NODE_ENV;
    const log = console.error;
    process.env.NODE_ENV = 'production';
    console.error = () => {};
    try {
      const boom = (): never => { throw Object.assign(new Error('KEY-123'), { path: '/srv/KEY-123' }); };
      const late = async () => { await 1; boom(); };
      const after = async (_: any, next: any) => { await next(); boom(); };
      const make = (set: (app: any) => void) => { const app = new App(); set(app); return app; };
      const child = (own: boolean) => make((app) => { app.get('/x', boom); app.get('/y', after, () => 'y'); if (own) app.onError(boom); });
      const apps: Record<string, any> = {
        handler: make((app) => { app.get('/x', boom); app.get('/y', late); }),
        middleware: make((app) => { app.get('/x', boom, () => 'x'); app.get('/y', late, () => 'y'); }),
        after: make((app) => { app.use(after); app.get('/x', () => 'x'); app.get('/y', async () => 'y'); }),
        onError: make((app) => { app.onError(boom); app.get('/x', boom); app.get('/y', late); }),
        lateOnError: make((app) => { app.onError(late); app.get('/x', boom); app.get('/y', late); }),
        notFound: make((app) => { app.setNotFound(boom); }),
        onRequest: make((app) => { app.onRequest(boom); app.get('/x', () => 'x'); }),
        derive: make((app) => { app.derive(boom); app.get('/x', () => 'x'); app.get('/y', async () => 'y'); }),
        child: make((app) => app.route('/', child(false))),
        childOnError: make((app) => app.route('/', child(true))),
        reply: make((app) => { app.get('/x', () => ({ toJSON: boom })); app.get('/y', (ctx: any) => ctx.json({ get a() { return boom(); } })); })
      };
      for (const [name, app] of Object.entries(apps)) {
        for (const path of ['/x', '/y']) {
          const res = await app.fetch(new Request(`http://localhost${path}`));
          expect([name, path, res.status, (await res.text() + JSON.stringify([...res.headers])).includes('KEY-123')]).toEqual([name, path, res.status, false]);
        }
      }
    } finally {
      console.error = log;
      if (before === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = before;
    }
  });
}
