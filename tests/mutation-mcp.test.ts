import { afterEach, describe, expect, it } from 'bun:test';
import { BareJS } from '../src/index';
import { BareEdge } from '../src/edge';
import { getMcpAuth, mcp, type McpOptions } from '../src/utils/mcp';

/** Each case here fails when one check in src/utils/mcp.ts is taken out or turned around. */

type Rpc = { status: number; body: any; headers: Headers };

const post = async (app: any, body: unknown, headers: Record<string, string> = {}, path = '/mcp'): Promise<Rpc> => {
  const res: Response = await app.fetch(new Request(`http://a.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  }));
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text === '' ? undefined : JSON.parse(text) };
};
const rpc = (app: any, method: string, params?: unknown, headers?: Record<string, string>) =>
  post(app, { jsonrpc: '2.0', id: 1, method, params }, headers);
const call = (app: any, name: string, args?: unknown, headers?: Record<string, string>) =>
  rpc(app, 'tools/call', { name, arguments: args }, headers);
const listTools = async (app: any): Promise<any[]> => (await rpc(app, 'tools/list')).body.result.tools;
const names = async (app: any) => (await listTools(app)).map((t) => t.name).sort();
const text = (r: Rpc) => r.body.result?.content[0].text;
const withMcp = (options: McpOptions, routes: (app: any) => void = () => {}): any => {
  const app: any = new BareJS();
  routes(app);
  app.use(mcp(options));
  return app;
};

const env = process.env.NODE_ENV;
afterEach(() => { process.env.NODE_ENV = env; });

describe('mcp: the request', () => {
  const app = withMcp({ maxBodyBytes: 1024 });

  it('answers 415 for another type, also with parameters', async () => {
    expect((await post(app, '{}', { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await post(app, { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'content-type': 'Application/JSON; charset=utf-8' })).status).toBe(200);
  });

  it('counts the limit exactly, with and without Content-Length', async () => {
    const sized = (n: number) => {
      const base = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', p: '' });
      return base.replace('"p":""', `"p":"${'x'.repeat(n - base.length)}"`);
    };
    expect((await post(app, sized(1024))).status).toBe(200);
    expect((await post(app, sized(1025))).status).toBe(413);
    expect((await post(app, sized(1024), { 'content-length': '1024' })).status).toBe(200);
    expect((await post(app, '{}', { 'content-length': '1025' })).status).toBe(413);
  });

  it('refuses what is not a JSON-RPC request', async () => {
    expect((await post(app, '')).status).toBe(400);
    expect((await post(app, '{')).body.error.code).toBe(-32700);
    for (const bad of ['null', '1', '"x"', '[]', '[{"jsonrpc":"2.0","id":1,"method":"ping"}]', '{"id":1,"method":"ping"}', '{"jsonrpc":"2.0","id":1}', '{"jsonrpc":"2.0","id":{},"method":"ping"}']) {
      const r = await post(app, bad);
      expect([bad, r.status, r.body.error.code]).toEqual([bad, 400, -32600]);
    }
    expect((await post(app, { id: 7, method: 'ping' })).body.id).toBe(7);
    expect((await post(app, { jsonrpc: '2.0', id: [], method: 'ping' })).body.id).toBeNull();
  });

  it('hides the parser message in production', async () => {
    process.env.NODE_ENV = 'production';
    expect((await post(app, '{')).body.error.message).toBe('Parse error');
    process.env.NODE_ENV = 'test';
    expect((await post(app, '{')).body.error.message).not.toBe('Parse error');
  });

  it('answers 202 without a body to notifications only', async () => {
    expect((await post(app, { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    expect((await post(app, { jsonrpc: '2.0', id: 3, method: 'notifications/initialized' })).status).toBe(202);
    expect((await post(app, { jsonrpc: '2.0', method: 'notifications/cancelled' })).status).toBe(202);
    expect((await post(app, { jsonrpc: '2.0', method: 'ping' })).status).toBe(202);
    expect((await post(app, { jsonrpc: '2.0', id: 3, method: 'notifications/cancelled' })).body.error.code).toBe(-32601);
    expect((await post(app, { jsonrpc: '2.0', id: null, method: 'ping' })).body).toEqual({ jsonrpc: '2.0', id: null, result: {} });
  });

  it('refuses a foreign Origin', async () => {
    expect((await rpc(app, 'ping', {}, { origin: 'https://evil.test' })).status).toBe(403);
    const open = withMcp({ allowedOrigins: ['https://ok.test'] });
    expect((await rpc(open, 'ping', {}, { origin: 'https://ok.test' })).status).toBe(200);
  });

  it('names an unknown method', async () => {
    expect((await rpc(app, 'nope')).body.error).toEqual({ code: -32601, message: 'Method not found: nope' });
  });
});

describe('mcp: set-up', () => {
  it('cleans the endpoint path', async () => {
    for (const path of ['ai//mcp/', '/ai/mcp', 'ai/mcp']) {
      const app = withMcp({ path });
      expect((await app.fetch(new Request('http://a.test/ai/mcp'))).status).toBe(200);
    }
    const root = withMcp({ path: '/' });
    expect((await root.fetch(new Request('http://a.test/mcp'))).status).toBe(200);
  });

  it('names the server, and lists only the capabilities it has', async () => {
    const plain = (await rpc(withMcp({}), 'initialize')).body.result;
    expect(plain.serverInfo).toEqual({ name: 'barejs-mcp', version: '1.0.0' });
    expect(plain.capabilities).toEqual({ tools: {} });
    const full = (await rpc(withMcp({
      name: 'n', version: '2', resources: [{ uri: 'r:1', name: 'r', read: () => '' }], prompts: [{ name: 'p', get: () => [] }]
    }), 'initialize')).body.result;
    expect(full.serverInfo).toEqual({ name: 'n', version: '2' });
    expect(full.capabilities).toEqual({ tools: {}, resources: {}, prompts: {} });
  });

  it('describes itself on GET', async () => {
    const app = withMcp({
      resources: [{ uri: 'r:1', name: 'r', description: 'R', read: () => '' }, { uri: 'r:2', name: 'q', read: () => '' }],
      prompts: [{ name: 'p', description: 'P', get: () => [] }, { name: 'o', get: () => [] }]
    }, (a) => a.get('/x', () => 'x'));
    const info: any = await (await app.fetch(new Request('http://a.test/mcp'))).json();
    expect(info.toolCount).toBe(1);
    expect(info.resources).toEqual([{ uri: 'r:1', name: 'r', description: 'R' }, { uri: 'r:2', name: 'q' }]);
    expect(info.prompts).toEqual([{ name: 'p', description: 'P' }, { name: 'o' }]);
    expect([info.resourceCount, info.promptCount]).toEqual([2, 2]);
  });
});

describe('mcp: which routes become tools', () => {
  const routes = (app: any) => {
    app.get('/', () => 'root');
    app.get('/a', () => 'a');
    app.get('/a/:id', (ctx: any) => ctx.params.id);
    app.get('/files/*', (ctx: any) => ctx.params['*'] ?? 'none');
    app.post('/a', () => 'made');
    app.put('/a', () => 'put');
    app.patch('/a', () => 'patched');
    app.delete('/a', () => 'gone');
    app.options('/a', () => 'opts');
    app.get('/docs', () => 'docs');
    app.get('/docs/more', () => 'docs');
    app.get('/docsearch', () => 'search');
    app.get('/health', () => 'ok');
    app.get('/healthz', () => 'ok');
    app.get('/__bare/x', () => 'x');
    app.get('/secret/x', () => 's');
  };

  it('leaves out OPTIONS, HEAD, its own endpoint and the excluded prefixes', async () => {
    const app = withMcp({ exclude: ['secret/'] }, routes);
    const list = await listTools(app);
    const described = list.map((t) => t.description).sort();
    expect(described).toEqual(['DELETE /a', 'GET /', 'GET /a', 'GET /a/{id}', 'GET /docsearch', 'GET /files/{wildcard}', 'PATCH /a', 'POST /a', 'PUT /a']);
    expect(new Set(list.map((t) => t.name)).size).toBe(list.length);
    const byId = list.find((t) => t.description === 'GET /a/{id}');
    expect(byId.inputSchema.required).toEqual(['id']);
    expect(byId.inputSchema.properties.id).toBeDefined();
    const files = list.find((t) => t.description === 'GET /files/{wildcard}');
    expect(files.inputSchema.required).toEqual(['wildcard']);
    expect(list.find((t) => t.description === 'GET /a').inputSchema).toEqual({ type: 'object', properties: {} });
  });

  it('honours include, maxTools and the count of custom tools', async () => {
    const custom = { name: 'mine', description: 'm', inputSchema: undefined as any, handler: () => 'm' };
    expect(await names(withMcp({ include: (r) => r.path === '/a' && r.method === 'GET' }, routes))).toHaveLength(1);
    expect(await names(withMcp({ maxTools: 2.9, tools: [custom] }, routes))).toHaveLength(3);
    expect(await names(withMcp({ maxTools: 0, tools: [custom] }, routes))).toEqual(['mine']);
    expect((await names(withMcp({ maxTools: Infinity }, routes))).length).toBeGreaterThan(5);
    expect((await listTools(withMcp({ tools: [custom] })))[0].inputSchema).toEqual({ type: 'object', properties: {} });
  });

  it('honours detail.mcp in both modes', async () => {
    const flagged = (app: any) => {
      app.get('/yes', { detail: { mcp: true } } as any, () => 'y');
      app.get('/no', { detail: { mcp: false } } as any, () => 'n');
      app.get('/plain', () => 'p');
      app.get('/other', { detail: { mcp: 'x' } } as any, () => 'o');
    };
    const paths = async (o: McpOptions) => (await listTools(withMcp(o, flagged))).map((t) => t.description).sort();
    expect(await paths({})).toEqual(['GET /other', 'GET /plain', 'GET /yes']);
    expect(await paths({ expose: 'annotated' })).toEqual(['GET /yes']);
  });

  it('adds a number to a name used twice, and a custom tool wins', async () => {
    const twice = (app: any) => {
      app.get('/a-b', () => 'dash');
      app.get('/a_b', () => 'under');
      app.get('/a.b', () => 'dot');
    };
    const list = await names(withMcp({}, twice));
    expect(list).toHaveLength(3);
    expect(new Set(list).size).toBe(3);
    const taken = list[0]!;
    const app = withMcp({ tools: [{ name: taken, description: 'mine', inputSchema: {}, handler: () => 'custom' }] }, twice);
    const now = await listTools(app);
    expect(now.filter((t) => t.name === taken)).toHaveLength(1);
    expect(now).toHaveLength(3);
    expect(text(await call(app, taken))).toBe('custom');
  });

  it('finds routes added later', async () => {
    const app = withMcp({}, (a) => a.get('/one', () => '1'));
    expect(await names(app)).toHaveLength(1);
    app.get('/two', () => '2');
    expect(await names(app)).toHaveLength(2);
  });

  it('takes the fields of the body schema, and a body that is not an object as `body`', async () => {
    const app = withMcp({}, (a) => {
      a.post('/obj/:id', { body: { type: 'object', properties: { id: { type: 'number' }, n: { type: 'number' }, s: { type: 'string' } }, required: ['n'] } } as any,
        async (ctx: any) => ({ id: ctx.params.id, body: ctx.body }));
      a.post('/list', { body: { type: 'array', items: { type: 'number' } } } as any, async (ctx: any) => ({ body: ctx.body }));
      a.post('/free', async (ctx: any) => ({ body: await ctx.jsonBody() }));
      a.get('/find', { query: { type: 'object', properties: { q: { type: 'string' }, page: { type: 'string' } }, required: ['q'] } } as any, (ctx: any) => ctx.query);
      a.post('/mix', { query: { type: 'object', properties: { q: { type: 'string' } } }, body: { type: 'object', properties: { b: { type: 'string' } } } } as any, (ctx: any) => ({ query: ctx.query, body: ctx.body }));
    });
    const list = await listTools(app);
    const tool = (d: string) => list.find((t) => t.description === d);
    const obj = tool('POST /obj/{id}');
    expect(Object.keys(obj.inputSchema.properties).sort()).toEqual(['id', 'n', 's']);
    expect(obj.inputSchema.properties.id.type).toBe('string');
    expect(obj.inputSchema.required.sort()).toEqual(['id', 'n']);
    expect(tool('POST /list').inputSchema.required).toEqual(['body']);
    expect(tool('GET /find').inputSchema.required).toEqual(['q']);
    const run = async (d: string, args: unknown) => JSON.parse(text(await call(app, tool(d).name, args)));
    expect(await run('POST /obj/{id}', { id: 'k', n: 1 })).toEqual({ id: 'k', body: { n: 1 } });
    expect(await run('POST /list', { body: [1, 2] })).toEqual({ body: [1, 2] });
    expect(await run('POST /free', { any: 1 })).toEqual({ body: { any: 1 } });
    expect(await run('GET /find', { q: 'x y', page: '2' })).toEqual({ q: 'x y', page: '2' });
    expect(await run('POST /mix', { q: '1', b: '2' })).toEqual({ query: { q: '1' }, body: { b: '2' } });
    expect((await call(app, tool('GET /find').name, { q: { toString: 1 } })).body.error.message).toBe('Invalid query parameter: q');
  });
});

describe('mcp: other kinds of app and route', () => {
  /** An app that only has what `mcp()` needs, with routes written as they are. */
  const fake = (routes: object) => {
    const on: Record<string, any> = {};
    const app: any = {
      ...routes,
      get: () => {}, post: (path: string, handler: any) => { on[path] = handler; },
      fetch: async (req: Request) => new Response(`${req.method} ${new URL(req.url).pathname} ${await req.text()}`)
    };
    mcp().install(app);
    const send = async (method: string, params: unknown) => {
      const req = new Request('http://a.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      return (await on['/mcp']({ req, signal: req.signal })).json();
    };
    return send;
  };

  it('reads the routes of an app that lists them another way', async () => {
    const handler = () => {};
    const kinds: object[] = [
      { registeredRoutes: [{ method: 'GET', path: '/x', middlewares: [], handler }] },
      { registeredRoutes: [{ method: 'GET', path: '/x' }] },
      { listRoutes: () => [{ method: 'GET', path: '/x' }] }
    ];
    for (const kind of kinds) {
      const send = fake(kind);
      const { tools } = (await send('tools/list', {})).result;
      expect(tools.map((t: any) => t.description)).toEqual(['GET /x']);
      expect((await send('tools/call', { name: tools[0].name })).result.content[0].text).toBe('GET /x ');
    }
    expect((await fake({})('tools/list', {})).result.tools).toEqual([]);
  });

  it('takes the body as it is for POST, PUT and PATCH without a schema', async () => {
    const app = withMcp({}, (a) => {
      for (const m of ['post', 'put', 'patch', 'delete']) a[m]('/free', async (ctx: any) => ({ q: ctx.query, body: await ctx.req.text() }));
      a.get('/odd', { body: { type: 'object', properties: { b: { type: 'string' } } } } as any, () => 'odd');
    });
    const seen: Record<string, unknown> = {};
    for (const t of await listTools(app)) seen[t.description] = text(await call(app, t.name, { b: '1' }));
    const asBody = JSON.stringify({ q: {}, body: '{"b":"1"}' });
    expect(seen).toMatchObject({ 'POST /free': asBody, 'PUT /free': asBody, 'PATCH /free': asBody, 'DELETE /free': JSON.stringify({ q: { b: '1' }, body: '' }) });
    expect(seen['GET /odd']).toBeDefined();
  });

  it('gives a route on the edge its env and execution context', async () => {
    const app = new BareEdge();
    app.get('/env', (ctx: any) => ctx.json({ env: ctx.env, waits: typeof ctx.executionCtx?.waitUntil }));
    app.use(mcp() as any);
    const run = async (...rest: any[]) => {
      const res = await (app.fetch as any)(new Request('http://a.test/mcp', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_env' } })
      }), ...rest);
      return JSON.parse(((await res.json()) as any).result.content[0].text);
    };
    expect(await run({ KEY: 'v' })).toEqual({ env: { KEY: 'v' }, waits: 'undefined' });
    expect(await run({ KEY: 'v' }, { waitUntil() {} })).toEqual({ env: { KEY: 'v' }, waits: 'function' });
  });

  it('does not call a body that was read already too large', async () => {
    const app: any = new BareJS();
    app.use(async (ctx: any, next: any) => { await ctx.req.text(); return next(); });
    app.use(mcp());
    const res = await app.fetch(new Request('http://a.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' }));
    expect(res.status).not.toBe(413);
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it('needs a wildcard under a fixed part only when the route says so', async () => {
    const app = withMcp({}, (a) => a.get('/w/*', (ctx: any) => new URL(ctx.req.url).pathname));
    expect(text(await call(app, 'get_w_wildcard', {}))).toBe('/w');
    expect(text(await call(app, 'get_w_wildcard', { wildcard: null }))).toBe('/w');
  });
});

describe('mcp: calling a tool', () => {
  const app = withMcp({
    tools: [
      { name: 'echo', description: 'e', inputSchema: {}, handler: (args) => args },
      { name: 'word', description: 'w', inputSchema: {}, handler: () => 'word' },
      { name: 'nothing', description: 'n', inputSchema: {}, handler: () => undefined },
      { name: 'fails', description: 'f', inputSchema: {}, handler: () => { throw new Error('secret path'); } },
      { name: 'empty', description: 'f', inputSchema: {}, handler: () => { throw null; } }
    ]
  }, (a) => {
    a.get('/head', (ctx: any) => ({ auth: ctx.req.headers.get('authorization'), other: ctx.req.headers.get('x-other'), depth: ctx.req.headers.get('x-bare-mcp-depth') }));
    a.get('/bad', (ctx: any) => ctx.status(418).text('teapot'));
    a.get('/big', () => new Response(new Uint8Array(10 * 1024 * 1024 + 1).fill(97)));
    a.get('/full', () => new Response(new Uint8Array(10 * 1024 * 1024).fill(97)));
    a.get('/none', () => new Response(null, { status: 204 }));
    a.get('/cut', () => new Response(new ReadableStream({
      start(c) { const b = new TextEncoder().encode('ສະບາຍ'); for (const x of b) c.enqueue(new Uint8Array([x])); c.close(); }
    })));
  });

  it('checks the name and the arguments', async () => {
    for (const params of [undefined, {}, { name: 1 }, { name: '' }]) expect((await rpc(app, 'tools/call', params)).body.error.message).toBe('Invalid tool name');
    expect((await call(app, 'zzz')).body.error.message).toBe('Unknown MCP tool: zzz');
    for (const args of [undefined, null, 5, [1, 2]]) expect(text(await call(app, 'echo', args))).toBe('{}');
    const r = await post(app, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo","arguments":{"a":{"__proto__":{"x":1},"constructor":2,"prototype":3,"b":[1,{"c":null}]}}}}');
    expect(JSON.parse(text(r))).toEqual({ a: { b: [1, { c: null }] } });
  });

  it('gives the result of a custom tool, and hides its error in production', async () => {
    expect((await call(app, 'word')).body.result).toEqual({ content: [{ type: 'text', text: 'word' }], isError: false });
    expect(text(await call(app, 'nothing'))).toBe('');
    expect((await call(app, 'fails')).body.result).toEqual({ content: [{ type: 'text', text: 'secret path' }], isError: true });
    expect(text(await call(app, 'empty'))).toBe('Tool execution failed');
    process.env.NODE_ENV = 'production';
    expect(text(await call(app, 'fails'))).toBe('Tool execution failed');
  });

  it('forwards only the listed headers', async () => {
    const seen = JSON.parse(text(await call(app, 'get_head', {}, { authorization: 'Bearer t', 'x-other': 'no' })));
    expect(seen).toEqual({ auth: 'Bearer t', other: null, depth: '1' });
    const other = withMcp({ forwardHeaders: ['X-Other'] }, (a) => a.get('/head', (ctx: any) => ({ auth: ctx.req.headers.get('authorization'), other: ctx.req.headers.get('x-other') })));
    expect(JSON.parse(text(await call(other, 'get_head', {}, { authorization: 'Bearer t', 'x-other': 'yes' })))).toEqual({ auth: null, other: 'yes' });
  });

  it('says when the route failed or its reply is too large', async () => {
    expect((await call(app, 'get_bad')).body.result).toEqual({ content: [{ type: 'text', text: 'teapot' }], isError: true });
    expect((await call(app, 'get_none')).body.result).toEqual({ content: [{ type: 'text', text: '' }], isError: false });
    expect((await call(app, 'get_cut')).body.result).toEqual({ content: [{ type: 'text', text: 'ສະບາຍ' }], isError: false });
    expect((await call(app, 'get_big')).body.result).toEqual({ content: [{ type: 'text', text: 'Tool response is too large' }], isError: true });
    const full = (await call(app, 'get_full')).body.result;
    expect([full.isError, full.content[0].text.length]).toEqual([false, 10 * 1024 * 1024]);
  });

  it('counts the depth, and refuses one that is not a whole number', async () => {
    const at = (depth: string, a = app) => call(a, 'word', {}, { 'x-bare-mcp-depth': depth });
    expect(text(await at('0'))).toBe('word');
    expect(text(await at(' '))).toBe('word');
    for (const bad of ['-1', '0.5', 'x']) expect((await at(bad)).body.error.message).toBe('Invalid x-bare-mcp-depth header');
    expect((await at('1')).body.error).toEqual({ code: -32000, message: 'Max MCP recursion depth (1) exceeded' });
    const deep = withMcp({ maxDepth: 2, tools: [{ name: 'word', description: 'w', inputSchema: {}, handler: () => 'word' }] });
    expect(text(await at('1', deep))).toBe('word');
    expect((await at('2', deep)).body.error.code).toBe(-32000);
  });

  it.each(['while it is read', 'before'])('stops reading a stream when the client has left %s', async (when) => {
    let cancelled = false;
    const gone = new AbortController();
    const slow = withMcp({}, (a) => a.get('/slow', () => {
      if (when === 'before') gone.abort();
      return new Response(new ReadableStream({
        start(c) { c.enqueue(new Uint8Array([97])); },
        cancel() { cancelled = true; }
      }));
    }));
    const reply = slow.fetch(new Request('http://a.test/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: gone.signal,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_slow' } })
    })).catch(() => {});
    setTimeout(() => gone.abort(), 30);
    await Promise.race([reply, new Promise((_, no) => setTimeout(() => no(new Error('still reading')), 3000))]);
    expect(cancelled).toBe(true);
  });
});

describe('mcp: the path of a tool', () => {
  const app = withMcp({ exclude: ['/a/hidden'] }, (a) => {
    a.get('/a/me', () => 'me');
    a.get('/a/:id', (ctx: any) => `id ${ctx.params.id}`);
    a.get('/a/:id/b/:n?', (ctx: any) => `b ${ctx.params.id} ${ctx.params.n ?? 'none'}`);
    a.get('/n/:n{[0-9]+}', (ctx: any) => `n ${ctx.params.n}`);
    a.get('/f/*', (ctx: any) => `f ${new URL(ctx.req.url).pathname}`);
    a.get('/f/deep/*', () => 'deep');
    a.get('/f/own', () => 'own');
    a.post('/f/posted', () => 'posted');
  });
  const tool = async (d: string) => (await listTools(app)).find((t) => t.description === d).name;
  const run = async (d: string, args: unknown) => {
    const r = await call(app, await tool(d), args);
    return r.body.error?.message ?? text(r);
  };

  it('fills parameters, and encodes them', async () => {
    expect(await run('GET /a/{id}', { id: 'x' })).toBe('id x');
    expect(await run('GET /a/{id}', { id: 'a b?c#d%' })).toBe('id a b?c#d%');
    expect(await run('GET /a/{id}', { id: 0 })).toBe('id 0');
    expect(await run('GET /a/{id}/b', { id: 'x' })).toBe('b x none');
    expect(await run('GET /a/{id}/b/{n}', { id: 'x', n: null })).toBe('Resolved path shadows a higher-priority route');
    expect(await run('GET /a/{id}/b/{n}', { id: 'x', n: 'y' })).toBe('b x y');
  });

  it('refuses a parameter that leaves its place in the path', async () => {
    for (const id of ['.', '..', 'x/y', 'x\\y', 'x\0', '%2e%2e', '%2F', '%5c', '%252e', '%25252F', { toString: 1 }]) {
      expect([id, await run('GET /a/{id}', { id })]).toEqual([id, 'Invalid path parameter: id']);
    }
  });

  it('refuses a path that belongs to another or an excluded route', async () => {
    expect(await run('GET /a/{id}', { id: 'me' })).toBe('Resolved path shadows a higher-priority route');
    expect(await run('GET /a/{id}', { id: 'hidden' })).toBe('Resolved path targets an excluded route');
    expect(await run('GET /a/{id}', {})).toBe('Resolved path does not match tool route pattern');
    expect(await run('GET /n/{n}', { n: '12' })).toBe('n 12');
    expect(await run('GET /n/{n}', { n: '12a' })).toBe('Resolved path does not match tool route pattern');
    expect(await run('GET /n/{n}', { n: 'a12' })).toBe('Resolved path does not match tool route pattern');
  });

  it('checks each part of a wildcard', async () => {
    expect(await run('GET /f/{wildcard}', { wildcard: 'a/b c' })).toBe('f /f/a/b%20c');
    expect(await run('GET /f/{wildcard}', { wildcard: '//a' })).toBe('f /f/a');
    for (const wildcard of ['a//b', './a', '../a', 'a/..', 'a/.', 'a\\b', 'a\0', '%2e%2e/a', 'a%2Fb', 'a%255Cb', { toString: 1 }]) {
      expect([wildcard, await run('GET /f/{wildcard}', { wildcard })]).toEqual([wildcard, 'Invalid path parameter: wildcard']);
    }
    expect(await run('GET /f/{wildcard}', { wildcard: 'own' })).toBe('Resolved path shadows a higher-priority route');
    expect(await run('GET /f/{wildcard}', { wildcard: 'deep/x' })).toBe('Resolved path shadows a higher-priority route');
    expect(await run('GET /f/{wildcard}', { wildcard: 'posted' })).toBe('f /f/posted');
    expect(await run('GET /f/deep/{wildcard}', { wildcard: 'x' })).toBe('deep');
  });

  it('knows which route the router prefers', async () => {
    const order = withMcp({}, (a) => {
      a.get('/x/:any/end', () => 'any');
      a.get('/x/:num{[0-9]+}/end', () => 'num');
      a.get('/x/fixed/:tail', () => 'tail');
      a.all('/y/all', () => 'all');
      a.get('/y/:id', () => 'id');
      a.get('/*', () => 'star');
      a.get('/', () => 'root');
    });
    const list = await listTools(order);
    const at = async (d: string, args: unknown) => {
      const r = await call(order, list.find((t) => t.description === d).name, args);
      return r.body.error?.message ?? text(r);
    };
    const shadowed = 'Resolved path shadows a higher-priority route';
    expect(await at('GET /x/{any}/end', { any: 'w' })).toBe('any');
    expect(await at('GET /x/{any}/end', { any: '7' })).toBe(shadowed);
    expect(await at('GET /x/{num}/end', { num: '7' })).toBe('num');
    expect(await at('GET /x/{any}/end', { any: 'fixed' })).toBe(shadowed);
    expect(await at('GET /x/fixed/{tail}', { tail: 'end' })).toBe('tail');
    expect(await at('GET /y/{id}', { id: 'all' })).toBe(shadowed);
    expect(await at('GET /{wildcard}', { wildcard: 'q' })).toBe('star');
    expect(await at('GET /{wildcard}', { wildcard: 'y/1' })).toBe(shadowed);
    expect(await at('GET /', {})).toBe('root');
  });
});

describe('mcp: a tool reaches its own route only', () => {
  const hidden = { detail: { mcp: false } } as any;

  it.each([['BareJS', () => new BareJS()], ['BareEdge', () => new BareEdge()]])('%s: not a wildcard under a fixed part', async (_, create: () => any) => {
    const app = create();
    app.get('/:team/users', (ctx: any) => ctx.text(`users of ${ctx.params.team}`));
    app.get('/admin/*', ...(app instanceof BareJS ? [hidden] : []), (ctx: any) => ctx.text('hidden'));
    app.use(mcp({ exclude: ['/admin/none'] }));
    const list = await listTools(app);
    const users = list.find((t) => t.description === 'GET /{team}/users').name;
    expect(text(await call(app, users, { team: 'blue' }))).toBe('users of blue');
    expect((await call(app, users, { team: 'admin' })).body.error?.message).toBe('Resolved path shadows a higher-priority route');
  });

  it('agrees with the router on random routes', async () => {
    let seed = 20261228;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
    const pick = <T>(list: T[]): T => list[rnd(list.length)]!;
    const parts = ['a', 'b', '1', ':x', ':y', ':n{[0-9]+}', ':w{[a-z]+}'];
    let ran = 0;
    let refused = 0;
    for (let round = 0; round < 150; round++) {
      const paths = new Map<string, string>();
      for (let i = 0; i < 5; i++) {
        const path = Array.from({ length: 1 + rnd(3) }, () => pick(parts));
        if (rnd(4) === 0) path.push('*');
        const names = path.filter((s) => s[0] === ':').map((s) => s.slice(0, 2));
        const open = '/' + path.join('/').replace(/:(\w)(\{[^}]*\})?/g, '{$1}').replace(/\*$/, '{wildcard}');
        // Two routes that differ only in a name or a pattern have one description
        if (new Set(names).size === names.length && !paths.has(open)) paths.set(open, '/' + path.join('/'));
      }
      const app: any = round % 2 === 0 ? new BareJS() : new BareEdge();
      for (const [open, path] of paths) app.get(path, () => new Response(open));
      app.use(mcp());
      for (const tool of await listTools(app)) {
        const open = tool.description.slice(4);
        for (let k = 0; k < 3; k++) {
          const args = Object.fromEntries(Object.keys(tool.inputSchema.properties).map((key) => [key, pick(key === 'wildcard' ? ['a', 'b/1', '1/a'] : ['a', 'b', '1', 'q'])]));
          const direct = await (await app.fetch(new Request(`http://a.test${open.replace(/\{(\w+)\}/g, (_: string, key: string) => args[key])}`))).text();
          const r = await call(app, tool.name, args);
          if (r.body.error) {
            refused++;
            expect([open, args, direct]).not.toEqual([open, args, open]);
          } else {
            ran++;
            expect([open, args, text(r)]).toEqual([open, args, open]);
          }
        }
      }
    }
    expect(ran).toBeGreaterThan(500);
    expect(refused).toBeGreaterThan(50);
  });
});

describe('mcp: auth', () => {
  const seen: string[] = [];
  const make = (extra: Record<string, unknown> = {}, prefix = '') => {
    const app: any = new BareJS(prefix ? { prefix } as any : undefined);
    app.get('/r', () => 'r');
    app.use(mcp({
      tools: [{ name: 'who', description: 'w', inputSchema: {}, handler: (_, ctx) => getMcpAuth(ctx) }, { name: 'admin', description: 'a', inputSchema: {}, handler: () => 'done' }],
      auth: {
        resource: 'https://api.test/mcp/',
        authorizationServers: ['https://login.test'],
        verifyToken: (token) => {
          seen.push(token);
          if (token === 'throws') throw new Error('no');
          if (token === 'false') return false;
          if (token === 'nosub') return {} as any;
          if (token === 'numsub') return { sub: 5 } as any;
          if (token === 'blank') return { sub: ' ' };
          return { sub: 'u', scopes: token.split(',') };
        },
        ...extra
      } as any
    }));
    return app;
  };
  const who = (app: any, authorization?: string, name = 'who') => call(app, name, {}, authorization === undefined ? {} : { authorization });

  it('refuses a request without a good token', async () => {
    const app = make();
    const none = await who(app);
    expect(none.status).toBe(401);
    expect(none.body.error).toEqual({ code: -32001, message: 'Unauthorized' });
    expect(none.headers.get('www-authenticate')).toBe('Bearer resource_metadata="https://api.test/.well-known/oauth-protected-resource/mcp"');
    for (const h of ['Basic x', 'Bearer', 'Bearer a b', 'xBearer a']) expect((await who(app, h)).headers.get('www-authenticate')).not.toContain('invalid_token');
    for (const token of ['throws', 'false', 'nosub', 'numsub', 'blank']) {
      const r = await who(app, `Bearer ${token}`);
      expect([token, r.status, r.headers.get('www-authenticate')!.includes('error="invalid_token"')]).toEqual([token, 401, true]);
    }
    seen.length = 0;
    expect((await who(app, `Bearer ${'t'.repeat(16_385)}`)).status).toBe(401);
    expect(seen).toEqual([]);
    expect((await who(app, `Bearer ${'t'.repeat(16_384)}`)).status).toBe(200);
    expect(JSON.parse(text(await who(app, 'bearer \t good')))).toEqual({ sub: 'u', scopes: ['good'] });
  });

  it('asks for the scopes of the server and of the tool', async () => {
    const app = make({ requiredScopes: ['read'], toolScopes: { admin: ['admin', 'read'], who: [] } });
    const denied = await who(app, 'Bearer other');
    expect(denied.status).toBe(403);
    expect(denied.body.error).toEqual({ code: -32003, message: 'Forbidden' });
    expect(denied.headers.get('www-authenticate')).toContain('error="insufficient_scope", scope="read", ');
    expect((await who(app, 'Bearer read')).status).toBe(200);
    const tool = await who(app, 'Bearer read', 'admin');
    expect(tool.status).toBe(403);
    expect(tool.headers.get('www-authenticate')).toContain('scope="read admin"');
    expect(text(await who(app, 'Bearer read,admin', 'admin'))).toBe('done');
    expect(text(await who(make({ toolScopes: { other: ['x'] } }), 'Bearer read', 'admin'))).toBe('done');
    expect((await who(make({ toolScopes: { admin: ['x'] } }), 'Bearer read', 'admin')).headers.get('www-authenticate')).toContain('scope="x"');
  });

  it('protects discovery only when asked', async () => {
    const get = (app: any, headers = {}) => app.fetch(new Request('http://a.test/mcp', { headers }));
    expect((await get(make())).status).toBe(200);
    expect((await get(make({ protectDiscovery: true }))).status).toBe(401);
    expect((await get(make({ protectDiscovery: true }), { authorization: 'Bearer ok' })).status).toBe(200);
  });

  it('serves the metadata outside of the prefix, and not as a tool', async () => {
    const meta = async (app: any, path: string) => app.fetch(new Request(`http://a.test${path}`));
    const app = make({ scopesSupported: ['read'], resourceDocumentation: 'https://d.test' });
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      expect(await (await meta(app, path)).json()).toEqual({
        resource: 'https://api.test/mcp/', authorization_servers: ['https://login.test'], bearer_methods_supported: ['header'],
        scopes_supported: ['read'], resource_documentation: 'https://d.test'
      });
    }
    expect(Object.keys(await (await meta(make(), '/.well-known/oauth-protected-resource')).json())).toEqual(['resource', 'authorization_servers', 'bearer_methods_supported']);
    const list = (await rpc(app, 'tools/list', {}, { authorization: 'Bearer x' })).body.result.tools;
    expect(list.map((t: any) => t.name).sort()).toEqual(['admin', 'get_r', 'who']);
    const root = make({ resource: 'https://api.test' });
    expect((await who(root)).headers.get('www-authenticate')).toBe('Bearer resource_metadata="https://api.test/.well-known/oauth-protected-resource"');
  });
});

describe('mcp: under a prefix', () => {
  it('leaves out its own endpoint, and keeps the prefix for later routes', async () => {
    const app: any = new BareJS();
    app.group('/v1', (g: any) => {
      g.get('/x', () => 'x');
      g.use(mcp({ auth: { resource: 'https://api.test/v1/mcp', authorizationServers: [], verifyToken: () => ({ sub: 'u' }) } }));
      g.get('/later', () => 'later');
    });
    const at = (path: string) => app.fetch(new Request(`http://a.test${path}`));
    expect((await at('/v1/later')).status).toBe(200);
    expect((await at('/.well-known/oauth-protected-resource')).status).toBe(200);
    const r = await post(app, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { authorization: 'Bearer x' }, '/v1/mcp');
    const described = r.body.result.tools.map((t: any) => t.description).sort();
    expect(described).toEqual(['GET /v1/later', 'GET /v1/x']);
  });
});

describe('mcp: resources and prompts', () => {
  const app = withMcp({
    resources: [
      { uri: 'r:text', name: 'text', description: 'T', mimeType: 'text/plain', read: () => 'hello' },
      { uri: 'r:bare', name: 'bare', read: () => 'x' },
      { uri: 'r:blob', name: 'blob', mimeType: 'text/plain', read: () => ({ blob: 'AA==', mimeType: 'image/png', uri: 'r:other' }) },
      { uri: 'r:obj', name: 'obj', read: () => ({ text: '' }) },
      { uri: 'r:null', name: 'null', read: () => null as any },
      { uri: 'r:fail', name: 'fail', read: () => { throw new Error('secret'); } },
      { uri: 'r:odd', name: 'odd', read: () => { throw undefined; } }
    ],
    prompts: [
      { name: 'list', description: 'L', arguments: [{ name: 'a', required: true }, { name: 'b' }], get: (args) => [{ role: 'user', content: { type: 'text', text: JSON.stringify(args) } }] },
      { name: 'object', description: 'O', get: () => ({ description: 'own', messages: [] }) },
      { name: 'inherit', description: 'I', get: () => ({ messages: [] }) },
      { name: 'plain', get: () => [] },
      { name: 'args', get: (args) => ({ description: JSON.stringify(args), messages: [] }) },
      { name: 'null', get: () => null as any },
      { name: 'fail', get: () => { throw new Error('secret'); } },
      { name: 'odd', get: () => { throw undefined; } }
    ]
  });
  const read = async (uri: unknown) => { const { body } = await rpc(app, 'resources/read', { uri }); return body.error ?? body.result.contents[0]; };
  const prompt = async (name: unknown, args?: unknown) => { const { body } = await rpc(app, 'prompts/get', { name, arguments: args }); return body.error ?? body.result; };

  it('lists them with only the fields they have', async () => {
    const { resources } = (await rpc(app, 'resources/list')).body.result;
    expect(resources.slice(0, 2)).toEqual([{ uri: 'r:text', name: 'text', description: 'T', mimeType: 'text/plain' }, { uri: 'r:bare', name: 'bare' }]);
    const { prompts } = (await rpc(app, 'prompts/list')).body.result;
    expect(prompts[0]).toEqual({ name: 'list', description: 'L', arguments: [{ name: 'a', required: true }, { name: 'b' }] });
    expect(prompts[3]).toEqual({ name: 'plain' });
  });

  it('reads a resource', async () => {
    expect(await read('r:text')).toEqual({ uri: 'r:text', mimeType: 'text/plain', text: 'hello' });
    expect(await read('r:bare')).toEqual({ uri: 'r:bare', text: 'x' });
    expect(await read('r:blob')).toEqual({ uri: 'r:other', mimeType: 'image/png', blob: 'AA==' });
    expect(await read('r:obj')).toEqual({ uri: 'r:obj', text: '' });
    expect(await read('r:null')).toEqual({ uri: 'r:null' });
    expect(await read('')).toEqual({ code: -32602, message: 'Invalid resource URI' });
    expect(await read(4)).toEqual({ code: -32602, message: 'Invalid resource URI' });
    expect(await read('r:zzz')).toEqual({ code: -32602, message: 'Unknown MCP resource: r:zzz' });
    expect((await rpc(app, 'resources/read')).body.error.message).toBe('Invalid resource URI');
    expect(await read('r:fail')).toEqual({ code: -32603, message: 'secret' });
    expect(await read('r:odd')).toEqual({ code: -32603, message: 'Resource read failed' });
    process.env.NODE_ENV = 'production';
    expect(await read('r:fail')).toEqual({ code: -32603, message: 'Resource read failed' });
  });

  it('gets a prompt', async () => {
    const sent = await prompt('list', { a: 1, b: null, c: true });
    expect(sent.description).toBe('L');
    expect(JSON.parse(sent.messages[0].content.text)).toEqual({ a: '1', c: 'true' });
    for (const args of [undefined, null, 'a', ['a'], { b: 1 }, { a: null }]) expect((await prompt('list', args)).message).toBe('Missing required prompt argument: a');
    for (const args of [['a'], 'ab', 7, null]) expect((await prompt('args', args)).description).toBe('{}');
    expect((await prompt('list', { a: { toString: 1 } })).message).toBe('Invalid prompt arguments');
    expect(await prompt('object')).toEqual({ description: 'own', messages: [] });
    expect(await prompt('inherit')).toEqual({ description: 'I', messages: [] });
    expect(await prompt('plain')).toEqual({ messages: [] });
    expect(await prompt('null')).toEqual({ messages: [] });
    expect((await prompt('')).message).toBe('Invalid prompt name');
    expect((await prompt(3)).message).toBe('Invalid prompt name');
    expect((await prompt('zzz')).message).toBe('Unknown MCP prompt: zzz');
    expect((await prompt('fail')).message).toBe('secret');
    expect((await prompt('odd')).message).toBe('Prompt execution failed');
    process.env.NODE_ENV = 'production';
    expect((await prompt('fail')).message).toBe('Prompt execution failed');
  });
});
