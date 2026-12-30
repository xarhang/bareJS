/** Names such as `:user-id` or `:ລະຫັດ` work in a route, so the docs, `mcp()` and `bareClient()` have to know them too. */
import { describe, expect, it } from 'bun:test';
import { bareClient } from '../src/client';
import { BareJS } from '../src/core/bare';
import { BareEdge, generateOpenAPISpec } from '../src/edge';
import { mcp } from '../src/utils/mcp';

const PATHS: Array<[string, string, string[]]> = [
  ['/users/:user-id', '/users/{user-id}', ['user-id']],
  ['/files/:name.json', '/files/{name.json}', ['name.json']],
  ['/ids/:ລະຫັດ', '/ids/{ລະຫັດ}', ['ລະຫັດ']],
  ['/years/:the-year{[0-9]{4}}', '/years/{the-year}', ['the-year']],
  ['/a/:id/b/:id-2', '/a/{id}/b/{id-2}', ['id', 'id-2']],
  // A `/` in the pattern does not end the segment, and a pattern keeps its letters
  ['/slash/:id{[^/]+}', '/slash/{id}', ['id']],
  ['/escaped/:id{[^\\/]{4}}/b/:n{\\d+|a/b}', '/escaped/{id}/b/{n}', ['id', 'n']],
  ['/lao/:id{(20{1,2}2\\d|ລາວ)}', '/lao/{id}', ['id']],
  ['/plain/:id', '/plain/{id}', ['id']]
];

for (const App of [BareJS, BareEdge] as any[]) {
  describe(`names of path parameters on ${App.name}`, () => {
    it('are in the OpenAPI document', () => {
      for (const [path, shown, names] of PATHS) {
        const app = new App();
        app.get(path, (ctx: any) => ctx.params);
        const paths: any = generateOpenAPISpec(app.routes).paths;
        expect(Object.keys(paths)).toEqual([shown]);
        expect(paths[shown].get.parameters.map((p: any) => [p.name, p.in, p.required])).toEqual(names.map((n) => [n, 'path', true]));
      }
    });

    it('can have a pattern with a slash, also in a prefix', async () => {
      const app = new App({ prefix: '//v1//:org{[^/]+}' });
      app.get('/a//:id{[^\\/]+}', (ctx: any) => ctx.params);
      app.get('/n/:x{(a{2}|ລາວ)}', (ctx: any) => ctx.params);
      app.get('/o/:x{[a/]{1,2}}?', (ctx: any) => ({ x: ctx.params.x ?? 'none' }));
      app.group('/g/:t{[^/]+}', (g: any) => g.get('/:u{[}/]?b}', (ctx: any) => ctx.params));
      app.route('/r/:t{[^/]+}', new App().get('/:u{[^/]+}/end', (ctx: any) => ctx.params));
      const get = async (path: string) => {
        const res = await app.fetch(new Request(`http://localhost${path}`));
        return res.status === 200 ? await res.json() : res.status;
      };
      expect(await get('/v1/o1/a/7')).toEqual({ org: 'o1', id: '7' });
      expect(await get('/v1/o1/a/7/8')).toBe(404);
      expect(await get('/v1/o1/a/7%2F8')).toBe(404);
      expect(await get(`/v1/o1/n/${encodeURIComponent('ລາວ')}`)).toEqual({ org: 'o1', x: 'ລາວ' });
      expect(await get('/v1/o1/n/aaa')).toBe(404);
      expect(await get('/v1/o1/o/a%2F')).toEqual({ x: 'a/' });
      expect(await get('/v1/o1/o')).toEqual({ x: 'none' });
      expect(await get('/v1/o1/g/t1/b')).toEqual({ org: 'o1', t: 't1', u: 'b' });
      expect(await get('/v1/o1/g/t1/%7Db')).toEqual({ org: 'o1', t: 't1', u: '}b' });
      expect(await get('/v1/o1/r/t1/u1/end')).toEqual({ org: 'o1', t: 't1', u: 'u1' });
    });
  });
}

const callTool = async (app: any, name: string, args: any): Promise<any> => {
  const res = await app.fetch(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: name ? 'tools/call' : 'tools/list', params: name ? { name, arguments: args } : {} })
  }));
  return (await res.json() as any).result;
};

describe('names of path parameters', () => {
  it('are arguments of the tools of mcp()', async () => {
    const app = new BareJS();
    for (const [path] of PATHS) app.get(path, (ctx) => ctx.json(ctx.params));
    app.get('/opt/:the-lang?', (ctx) => ctx.json({ lang: ctx.params['the-lang'] ?? 'none' }));
    app.use(mcp());
    const { tools } = await callTool(app, '', {});
    for (const [path, , names] of PATHS) {
      const tool = tools[PATHS.findIndex(([p]) => p === path)];
      expect(tool?.inputSchema.required).toEqual(names);
      // The names that MCP clients accept
      expect(tool.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      const args = Object.fromEntries(names.map((n, i) => [n, `202${i}`]));
      expect(JSON.parse((await callTool(app, tool.name, args)).content[0].text)).toEqual(args);
    }
  });

  it('give each tool of mcp() its own name of at most 64 characters', async () => {
    const app = new BareJS();
    const long = `/${'organisations/'.repeat(6)}`;
    for (let i = 0; i < 12; i++) app.get(`${long}${i}`, (ctx) => ctx.json(i));
    app.use(mcp());
    const names = (await callTool(app, '', {})).tools.map((t: any) => t.name);
    expect(new Set(names).size).toBe(12);
    for (const [i, name] of names.entries()) {
      expect(name.length).toBeLessThanOrEqual(64);
      expect((await callTool(app, name, {})).content[0].text).toBe(String(i));
    }
  });

  it('are filled in by bareClient()', async () => {
    const app = new BareJS();
    for (const [path] of PATHS) app.get(path, (ctx) => ctx.json(ctx.params));
    app.get('/opt/:the-lang?', (ctx) => ctx.json({ lang: ctx.params['the-lang'] ?? 'none' }));
    const client: any = bareClient('http://localhost', { fetch: (url: any, init: any) => app.fetch(new Request(url, init)) } as any);
    for (const [path, , names] of PATHS) {
      const params = Object.fromEntries(names.map((n, i) => [n, `202${i}`]));
      expect(await client.get(path, { params })).toEqual(params);
    }
    // The query of the caller stays as it is
    let sent = '';
    await (bareClient('http://localhost', { fetch: async (url: any) => { sent = String(url); return Response.json(1); } } as any) as any)
      .get('/slash/:id{[^/]+}?to=http://a//b', { params: { id: '1' } });
    expect(sent).toBe('http://localhost/slash/1?to=http://a//b');
    expect(await client.get('/opt/:the-lang?')).toEqual({ lang: 'none' });
    expect(await client.get('/opt/:the-lang?', { params: { 'the-lang': 'lo' } })).toEqual({ lang: 'lo' });
  });
});

describe('the path of app.ws()', () => {
  const open = (app: any, url: string) => new Promise<any>((resolve) => {
    (bareClient(app) as any).ws(url).onClose((_: number, reason: string) => resolve(reason));
  });
  const wsApp = () => {
    const app = new BareJS();
    const show = { open: (ws: any) => ws.close(1000, JSON.stringify(ws.data.params)), message() {} };
    app.ws('/rooms/:room-id{[0-9]+}', show);
    app.ws('/chat/:lang?', show);
    app.ws('/files/:name{[^/]+}', show);
    app.group('/v1/:team{[a-z]+}', (g: any) => g.ws('/:user?', show));
    return app;
  };

  it('uses the pattern of a parameter', async () => {
    const app = wsApp();
    expect(await open(app, '/rooms/42')).toBe('{"room-id":"42"}');
    expect(await open(app, '/rooms/admin')).toBe('WS_NOT_FOUND');
    expect(await open(app, '/files/a.txt')).toBe('{"name":"a.txt"}');
    expect(await open(app, '/files/a%2Fb')).toBe('WS_NOT_FOUND');
    // What the handler gets is checked, not what was sent
    expect(await open(app, '/rooms/%34%32')).toBe('{"room-id":"42"}');
    expect(await open(app, '/v1/red/7')).toBe('{"team":"red","user":"7"}');
    expect(await open(app, '/v1/9/7')).toBe('WS_NOT_FOUND');
  });

  it('can leave out an optional parameter', async () => {
    const app = wsApp();
    expect(await open(app, '/chat/lo')).toBe('{"lang":"lo"}');
    expect(await open(app, '/chat')).toMatch(/^(\{\}|undefined)?$/);
    expect(await open(app, '/v1/red')).toBe('{"team":"red"}');
    const outer = new BareJS().route('/:tenant?', app);
    expect(await open(outer, '/chat/lo')).toBe('{"lang":"lo"}');
    expect(await open(outer, '/acme/chat/lo')).toBe('{"tenant":"acme","lang":"lo"}');
  });

  it('refuses a pattern that is no regular expression', () => {
    expect(() => new BareJS().ws('/x/:id{[}', { message() {} })).toThrow();
  });
});

it('toSSG() writes a page whose path has a colon inside a segment', async () => {
  const { mkdtempSync, readdirSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { toSSG } = await import('../src/utils/ssg');
  if (process.platform === 'win32') return;
  const dir = mkdtempSync(`${tmpdir()}/bare-ssg-`);
  try {
    const app = new BareJS();
    app.get('/docs:old', (ctx) => ctx.html('<p>old</p>'));
    app.get('/users/:id', (ctx) => ctx.html('<p>user</p>'));
    await (toSSG as any)(app, { dir });
    expect(readdirSync(dir).join()).toContain('docs:old');
    expect(readdirSync(dir).join()).not.toContain('users');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
