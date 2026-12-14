import { describe, expect, test } from 'bun:test';
import { BareJS, bareAuth, createToken, Type } from '../src/index';
import { mcp, getMcpAuth } from '../src/utils/mcp';
import { createMemory, memoryDriver, storeMemoryDriver, toMcpTools, toAgentTools } from '../src/utils/memory';
import { memoryStore } from '../src/utils/store';
import {
  createAgent, openaiModel, anthropicModel, toolsFromApp, toolsFromMcp,
  tokenBudgetInterceptor, toolApprovalInterceptor,
  type AgentModel, type AgentModelResponse
} from '../src/utils/agent';

const rpc = (method: string, params?: any, id = 1) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
const post = (app: BareJS, body: string, headers: Record<string, string> = {}) =>
  app.fetch(new Request('http://localhost/mcp', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body }));

describe('barejs/mcp OAuth 2.1 (RFC 9728)', () => {
  const makeApp = (extra: any = {}) =>
    new BareJS()
      .get('/ping', () => ({ pong: true }))
      .use(
        mcp({
          auth: {
            resource: 'https://api.example.com/mcp',
            authorizationServers: ['https://auth.example.com'],
            scopesSupported: ['mcp:read', 'mcp:write'],
            requiredScopes: ['mcp:read'],
            toolScopes: { post_admin: ['mcp:write'] },
            verifyToken: (t: string) =>
              t === 'good' ? { sub: 'u1', scopes: ['mcp:read'] }
              : t === 'writer' ? { sub: 'u2', scopes: ['mcp:read', 'mcp:write'] }
              : t === 'noscope' ? { sub: 'u3', scopes: [] }
              : t === 'boom' ? (() => { throw new Error('secret db error'); })()
              : null,
            ...extra
          },
          tools: [
            { name: 'whoami', description: 'who', inputSchema: { type: 'object', properties: {} }, handler: (_a, ctx) => ({ sub: getMcpAuth(ctx)!.sub, same: getMcpAuth(ctx) === ctx.get('mcpAuth') }) },
            { name: 'post_admin', description: 'admin', inputSchema: { type: 'object', properties: {} }, handler: () => 'ok' }
          ]
        })
      );

  test('serves root and path-scoped protected resource metadata', async () => {
    const app = makeApp();
    for (const p of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const res = await app.fetch(new Request('http://localhost' + p));
      expect(res.status).toBe(200);
      const j: any = await res.json();
      expect(j.resource).toBe('https://api.example.com/mcp');
      expect(j.authorization_servers).toEqual(['https://auth.example.com']);
      expect(j.bearer_methods_supported).toEqual(['header']);
      expect(j.scopes_supported).toEqual(['mcp:read', 'mcp:write']);
    }
  });

  test('401 with resource_metadata challenge when token missing / malformed / invalid / verifier throws', async () => {
    const app = makeApp();
    const want = 'resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/mcp"';
    let res = await post(app, rpc('initialize'));
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(`Bearer ${want}`);
    res = await post(app, rpc('initialize'), { authorization: 'Basic abc' });
    expect(res.status).toBe(401);
    for (const tok of ['nope', 'boom']) {
      res = await post(app, rpc('initialize'), { authorization: `Bearer ${tok}` });
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe(`Bearer error="invalid_token", ${want}`);
      expect(await res.text()).not.toContain('secret db error');
    }
  });

  test('403 insufficient_scope for global and per-tool scopes; principal exposed to handlers', async () => {
    const app = makeApp();
    let res = await post(app, rpc('initialize'), { authorization: 'Bearer noscope' });
    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toContain('error="insufficient_scope", scope="mcp:read"');

    res = await post(app, rpc('tools/call', { name: 'post_admin', arguments: {} }), { authorization: 'Bearer good' });
    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toContain('scope="mcp:read mcp:write"');

    res = await post(app, rpc('tools/call', { name: 'post_admin', arguments: {} }), { authorization: 'Bearer writer' });
    expect(res.status).toBe(200);

    res = await post(app, rpc('tools/call', { name: 'whoami', arguments: {} }), { authorization: 'bearer   good' });
    const j: any = await res.json();
    expect(JSON.parse(j.result.content[0].text)).toEqual({ sub: 'u1', same: true });
  });

  test('metadata routes are not exposed as tools; discovery is public unless protectDiscovery', async () => {
    const app = makeApp();
    const list: any = await (await post(app, rpc('tools/list'), { authorization: 'Bearer good' })).json();
    expect(list.result.tools.map((t: any) => t.name).sort()).toEqual(['get_ping', 'post_admin', 'whoami']);
    expect((await app.fetch(new Request('http://localhost/mcp'))).status).toBe(200);
    const locked = makeApp({ protectDiscovery: true });
    expect((await locked.fetch(new Request('http://localhost/mcp'))).status).toBe(401);
  });

  test('backward compatible: no auth option means no enforcement and no metadata routes', async () => {
    const app = new BareJS().use(mcp());
    expect((await post(app, rpc('initialize'))).status).toBe(200);
    expect((await app.fetch(new Request('http://localhost/.well-known/oauth-protected-resource'))).status).toBe(404);
  });

  test('works with bareAuth-signed JWTs through verifyToken', async () => {
    const secret = 'mcp-oauth-test-secret-key-at-least-32-chars!!';
    const token = await createToken({ sub: 'jwt-user', scope: 'mcp:read' }, secret);
    const app = new BareJS().use(
      mcp({
        auth: {
          resource: 'https://x.test/mcp',
          authorizationServers: ['https://a.test'],
          verifyToken: async (t) => {
            const [, body] = t.split('.');
            const claims = JSON.parse(atob(body!.replace(/-/g, '+').replace(/_/g, '/')));
            const sig = await createToken(claims, secret);
            return sig === t ? { sub: claims.sub, scopes: String(claims.scope).split(' ') } : null;
          }
        }
      })
    );
    expect((await post(app, rpc('ping'), { authorization: `Bearer ${token}` })).status).toBe(200);
    expect((await post(app, rpc('ping'), { authorization: `Bearer ${token}x` })).status).toBe(401);
  });
});

describe('barejs/memory', () => {
  const A = { tenantId: 't1', userId: 'alice' };
  const B = { tenantId: 't1', userId: 'bob' };
  const C = { tenantId: 't2', userId: 'alice' };

  for (const [label, mk] of [
    ['memoryDriver', () => createMemory()],
    ['storeMemoryDriver', () => createMemory({ driver: storeMemoryDriver(memoryStore()) })]
  ] as const) {
    test(`${label}: CRUD, tags, update, delete`, async () => {
      const m = mk();
      const r = await m.save(A, { content: 'Alice likes green tea', tags: ['pref'] });
      expect((await m.get(A, r.id))?.content).toBe('Alice likes green tea');
      expect((await m.update(A, r.id, { content: 'Alice likes oolong' }))?.content).toBe('Alice likes oolong');
      expect((await m.list(A, { tag: 'pref' })).length).toBe(1);
      expect(await m.delete(A, r.id)).toBe(true);
      expect(await m.get(A, r.id)).toBeUndefined();
    });

    test(`${label}: strict tenant/user/namespace isolation incl. links`, async () => {
      const m = mk();
      const a = await m.save(A, { content: 'secret roadmap alpha' });
      await m.save(B, { content: 'bob roadmap' });
      expect(await m.get(B, a.id)).toBeUndefined();
      expect(await m.get(C, a.id)).toBeUndefined();
      expect(await m.get({ ...A, namespace: 'other' }, a.id)).toBeUndefined();
      expect(await m.search(B, 'secret')).toEqual([]);
      expect(await m.delete(B, a.id)).toBe(false);
      expect(await m.update(B, a.id, { content: 'hacked' })).toBeUndefined();
      const b = await m.save(B, { content: 'bob note' });
      expect(await m.link(B, b.id, a.id)).toBe(false);
      expect((await m.get(A, a.id))?.content).toBe('secret roadmap alpha');
    });
  }

  test('ids that look like key delimiters cannot escape their scope (store driver)', async () => {
    const m = createMemory({ driver: storeMemoryDriver(memoryStore()) });
    const a = await m.save({ tenantId: 'a', userId: 'b:c' }, { content: 'x' });
    expect(await m.get({ tenantId: 'a:b', userId: 'c' }, a.id)).toBeUndefined();
  });

  test('validates scope, content and ids', async () => {
    const m = createMemory({ maxContentLength: 10 });
    await expect(m.save({ tenantId: '', userId: 'u' }, { content: 'x' })).rejects.toThrow('Invalid scope');
    await expect(m.save(A, { content: '   ' })).rejects.toThrow('non-empty');
    await expect(m.save(A, { content: 'x'.repeat(11) })).rejects.toThrow('exceeds');
    await expect(m.get(A, 'bad\nid')).rejects.toThrow('Invalid memory id');
  });

  test('BM25 ranking, tag filter, and multilingual Intl.Segmenter word search (EN/LA/TH/ZH/JA/VI + alphanumeric + NFC)', async () => {
    const m = createMemory();
    await m.save(A, { id: 'en', content: 'Deploy the API to production with Docker and BM25 v0.2.26', tags: ['ops'] });
    await m.save(A, { id: 'en2', content: 'Favorite food is pad thai' });
    await m.save(A, { id: 'la', content: 'ຂ້ອຍມັກກິນເຂົ້າໜຽວ ແລະ ດື່ມກາເຟລາວ' });
    await m.save(A, { id: 'th', content: 'ฉันชอบกินข้าวเหนียวมะม่วงตอนเช้า' });
    await m.save(A, { id: 'zh', content: '我喜欢喝中国茶和咖啡' });
    await m.save(A, { id: 'ja', content: '東京で美味しいラーメンを食べた' });
    await m.save(A, { id: 'vi', content: 'Tôi thích uống cà phê Việt Nam'.normalize('NFD') });

    const hits = await m.search(A, 'docker production');
    expect(hits[0]!.record.id).toBe('en');
    expect(hits[0]!.record.embedding).toBeUndefined();
    expect((await m.search(A, 'bm25 v0.2.26'))[0]!.record.id).toBe('en');
    expect((await m.search(A, 'food', { tags: ['ops'] })).length).toBe(0);
    expect((await m.search(A, 'ເຂົ້າໜຽວ'))[0]!.record.id).toBe('la');
    expect((await m.search(A, 'ກາເຟ'))[0]!.record.id).toBe('la');
    expect((await m.search(A, 'ข้าวเหนียว'))[0]!.record.id).toBe('th');
    expect((await m.search(A, '咖啡'))[0]!.record.id).toBe('zh');
    expect((await m.search(A, 'ラーメン'))[0]!.record.id).toBe('ja');
    expect((await m.search(A, 'cà phê'.normalize('NFC')))[0]!.record.id).toBe('vi');
  });

  test('hybrid RRF with embedder, links and includeLinked, TTL expiry', async () => {
    const embed = (t: string) => [t.includes('cat') ? 1 : 0, t.includes('car') ? 1 : 0];
    const m = createMemory({ embed });
    await m.save(A, { id: 'c', content: 'my cat sleeps' });
    await m.save(A, { id: 'r', content: 'my car is red' });
    const hits = await m.search(A, 'cat');
    expect(hits[0]!.record.id).toBe('c');
    expect(hits[0]!.vectorScore).toBeGreaterThan(0.9);
    expect(await m.link(A, 'c', 'r')).toBe(true);
    const linked = await m.search(A, 'cat', { includeLinked: true });
    expect(linked.map((h) => h.record.id)).toContain('r');
    expect(await m.delete(A, 'r')).toBe(true);
    expect((await m.get(A, 'c'))?.links).toEqual([]);

    const ttl = createMemory();
    await ttl.save(A, { id: 'e', content: 'ephemeral', ttlMs: 5 });
    await new Promise((r) => setTimeout(r, 15));
    expect(await ttl.get(A, 'e')).toBeUndefined();
    expect(await ttl.search(A, 'ephemeral')).toEqual([]);
  });

  test('toMcpTools resolves scope from ctx only (args cannot override) end-to-end via mcp()', async () => {
    const m = createMemory();
    await m.save(B, { content: 'bob private data' });
    const app = new BareJS().use(
      mcp({ tools: toMcpTools(m, (ctx) => ({ tenantId: 't1', userId: ctx.req.headers.get('x-user')! })) })
    );
    const call = async (name: string, args: any, user: string) => {
      const res: any = await (await post(app, rpc('tools/call', { name, arguments: args }), { 'x-user': user, 'x-tenant': 'x' })).json();
      return res.result.content[0].text;
    };
    await call('memory_save', { content: 'alice likes tea', tenantId: 't2', userId: 'bob' }, 'alice');
    const found = JSON.parse(await call('memory_search', { query: 'tea', userId: 'bob' }, 'alice'));
    expect(found.length).toBe(1);
    expect(JSON.parse(await call('memory_search', { query: 'private' }, 'alice'))).toEqual([]);
    expect(JSON.parse(await call('memory_search', { query: 'private' }, 'bob')).length).toBe(1);
  });
});

const scripted = (steps: AgentModelResponse[]): AgentModel & { calls: number } => {
  const m: any = { calls: 0, async generate() { return steps[Math.min(m.calls++, steps.length - 1)]!; } };
  return m;
};
const echoTool = { name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: { v: { type: 'string' } } }, execute: (a: any) => ({ echoed: a.v }) };

describe('barejs/agent', () => {
  test('tool loop runs tools and returns the final answer with usage', async () => {
    const model = scripted([
      { text: '', toolCalls: [{ id: 'c1', name: 'echo', arguments: { v: 'hi' } }], usage: { totalTokens: 10 } },
      { text: 'done: hi', toolCalls: [], usage: { totalTokens: 5 } }
    ]);
    const agent = createAgent({ model, tools: [echoTool], system: 'sys' });
    const r = await agent.run('go');
    expect(r.text).toBe('done: hi');
    expect(r.stopReason).toBe('stop');
    expect(r.steps).toBe(2);
    expect(r.usage.totalTokens).toBe(15);
    expect(r.messages.find((m) => m.role === 'tool')!.content).toBe('{"echoed":"hi"}');
  });

  test('unknown tools and throwing tools are reported to the model, not thrown', async () => {
    const model = scripted([
      { text: '', toolCalls: [{ id: '1', name: 'nope', arguments: {} }, { id: '2', name: 'bad', arguments: {} }] },
      { text: 'ok', toolCalls: [] }
    ]);
    const bad = { name: 'bad', description: '', inputSchema: {}, execute: () => { throw new Error('kaboom'); } };
    const r = await createAgent({ model, tools: [bad] }).run('x');
    const tools = r.messages.filter((m) => m.role === 'tool').map((m) => m.content);
    expect(tools[0]).toContain('Unknown tool');
    expect(tools[1]).toContain('kaboom');
  });

  test('maxSteps stops a runaway loop', async () => {
    const model = scripted([{ text: '', toolCalls: [{ id: 'c', name: 'echo', arguments: {} }] }]);
    const r = await createAgent({ model, tools: [echoTool], maxSteps: 3 }).run('x');
    expect(r.stopReason).toBe('max_steps');
    expect(model.calls).toBe(3);
  });

  test('interceptors: deny, modifyArgs, token budget abort, approval', async () => {
    const seen: any[] = [];
    const spy = { name: 'spy', execute: (a: any) => { seen.push(a); return 'ok'; }, description: '', inputSchema: {} };
    const model = () => scripted([
      { text: '', toolCalls: [{ id: 'c', name: 'spy', arguments: { a: 1 } }], usage: { totalTokens: 100 } },
      { text: 'end', toolCalls: [] }
    ]);
    await createAgent({ model: model(), tools: [spy], interceptors: [{ beforeTool: () => ({ modifyArgs: { a: 2 } }) }] }).run('x');
    expect(seen).toEqual([{ a: 2 }]);

    seen.length = 0;
    const denied = await createAgent({ model: model(), tools: [spy], interceptors: [toolApprovalInterceptor({ requireApprovalFor: ['spy'], approve: () => false })] }).run('x');
    expect(seen).toEqual([]);
    expect(denied.messages.find((m) => m.role === 'tool')!.content).toContain('Denied');

    const budget = await createAgent({ model: model(), tools: [spy], interceptors: [tokenBudgetInterceptor({ maxTotalTokens: 50 })] }).run('x');
    expect(budget.stopReason).toBe('aborted');
    expect(budget.abortReason).toContain('token budget');
  });

  test('AbortSignal cancels before the next model call', async () => {
    const ac = new AbortController();
    ac.abort();
    const r = await createAgent({ model: scripted([{ text: 'x', toolCalls: [] }]) }).run('x', { signal: ac.signal });
    expect(r.stopReason).toBe('cancelled');
  });

  test('openaiModel and anthropicModel map requests/responses (mock fetch)', async () => {
    let oaBody: any;
    const oa = openaiModel({
      apiKey: 'k', model: 'm', baseUrl: 'https://o.test/v1',
      fetchImpl: (async (url: string, init: any) => {
        oaBody = JSON.parse(init.body);
        expect(url).toBe('https://o.test/v1/chat/completions');
        expect(init.headers.authorization).toBe('Bearer k');
        return Response.json({ choices: [{ message: { content: null, tool_calls: [{ id: 't1', function: { name: 'echo', arguments: '{"v":"z"}' } }] } }], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } });
      }) as any
    });
    const r1 = await oa.generate({ messages: [{ role: 'user', content: 'hi' }], tools: [echoTool] });
    expect(r1.toolCalls).toEqual([{ id: 't1', name: 'echo', arguments: { v: 'z' } }]);
    expect(r1.usage?.totalTokens).toBe(7);
    expect(oaBody.tools[0].function.name).toBe('echo');

    let anBody: any;
    const an = anthropicModel({
      apiKey: 'k', model: 'm',
      fetchImpl: (async (_u: string, init: any) => {
        anBody = JSON.parse(init.body);
        expect(init.headers['x-api-key']).toBe('k');
        return Response.json({ content: [{ type: 'text', text: 'hey' }, { type: 'tool_use', id: 'u1', name: 'echo', input: { v: 1 } }], usage: { input_tokens: 2, output_tokens: 3 } });
      }) as any
    });
    const r2 = await an.generate({
      messages: [
        { role: 'system', content: 'S' }, { role: 'user', content: 'q' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'echo', arguments: {} }, { id: 'b', name: 'echo', arguments: {} }] },
        { role: 'tool', content: '1', toolCallId: 'a' }, { role: 'tool', content: '2', toolCallId: 'b' }
      ],
      tools: [echoTool]
    });
    expect(anBody.system).toBe('S');
    expect(anBody.messages[2].content.length).toBe(2); // tool results merged in one user turn
    expect(r2.text).toBe('hey');
    expect(r2.toolCalls[0]!.arguments).toEqual({ v: 1 });
    expect(r2.usage?.totalTokens).toBe(5);
  });

  test('provider errors do not leak the API key', async () => {
    const m = openaiModel({ apiKey: 'sk-secret', model: 'm', fetchImpl: (async () => new Response('nope', { status: 500 })) as any });
    const err = await m.generate({ messages: [], tools: [] }).catch((e) => e);
    expect(String(err.message)).toContain('500');
    expect(String(err.message)).not.toContain('sk-secret');
  });

  test('toolsFromApp / toolsFromMcp drive real routes via the in-process MCP server (auth applies)', async () => {
    const secret = 'agent-app-secret-key-at-least-32-chars!!';
    const token = await createToken({ sub: 'agent-u' }, secret);
    const app = new BareJS()
      .post('/orders', bareAuth(secret), { body: Type.Object({ item: Type.String() }) }, (ctx) => ({ by: ctx.user.sub, item: ctx.body.item }))
      .use(mcp());
    const tools = await toolsFromApp(app, { headers: { authorization: `Bearer ${token}` } });
    const order = tools.find((t) => t.name.includes('orders'))!;
    expect(JSON.parse(String(await order.execute({ item: 'pen' }, { context: {} })))).toEqual({ by: 'agent-u', item: 'pen' });
    const anon = await toolsFromApp(app);
    await expect(anon.find((t) => t.name.includes('orders'))!.execute({ item: 'pen' }, { context: {} })).rejects.toThrow();

    const viaFetch = await toolsFromMcp('http://localhost/mcp', { fetchImpl: ((u: any, i: any) => Promise.resolve(app.fetch(new Request(u, i)))) as any });
    expect(viaFetch.length).toBe(tools.length);
  });

  test('stream() emits SSE and Vercel data-stream frames', async () => {
    const mk = () => createAgent({
      model: scripted([{ text: '', toolCalls: [{ id: 'c', name: 'echo', arguments: { v: 's' } }] }, { text: 'final', toolCalls: [] }]),
      tools: [echoTool]
    });
    const sse = await mk().stream('go').text();
    expect(sse).toContain('event: tool_call');
    expect(sse).toContain('event: tool_result');
    expect(sse).toContain('"delta":"final"');
    expect(sse).toContain('event: done');
    const vercel = mk().stream('go', { format: 'vercel' });
    expect(vercel.headers.get('x-vercel-ai-data-stream')).toBe('v1');
    const frames = await vercel.text();
    expect(frames).toContain('0:"final"');
    expect(frames).toContain('9:{"toolCallId":"c"');
  });

  test('asWorkflow resumes a crashed run without re-running completed model/tool steps', async () => {
    let modelCalls = 0, toolCalls = 0, crash = true;
    const model: AgentModel = {
      async generate({ messages }) {
        modelCalls++;
        if (messages.some((m) => m.role === 'tool')) {
          if (crash) { crash = false; throw new Error('process died'); }
          return { text: 'recovered', toolCalls: [] };
        }
        return { text: '', toolCalls: [{ id: 'c1', name: 'count', arguments: {} }] };
      }
    };
    const count = { name: 'count', description: '', inputSchema: {}, execute: () => ++toolCalls };
    const wf = createAgent({ model, tools: [count] }).asWorkflow('agent-wf', { store: memoryStore() });
    const first = await wf.start({ input: 'go' }, { runId: 'r1' }).catch((e) => e);
    const state = first instanceof Error ? await wf.status('r1') : first;
    expect(state?.status).toBe('failed');
    const resumed = await wf.resume('r1');
    expect(resumed.status).toBe('completed');
    expect(resumed.output?.text).toBe('recovered');
    expect(toolCalls).toBe(1); // tool NOT re-executed on resume
    expect(modelCalls).toBe(3); // step1 (cached), step2 (crashed), step2 retry
  });
});
