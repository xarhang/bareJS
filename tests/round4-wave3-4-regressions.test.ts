import { describe, it, expect } from 'bun:test';
import { Type } from '@sinclair/typebox';
import { BareJS } from '../src/core/bare';
import { BareEdge } from '../src/edge';
import { bareClient, bareTreaty } from '../src/client/index';
import { bareTransformer } from '../src/client/transformer';
import { mcp } from '../src/utils/mcp';
import { createMemory, storeMemoryDriver } from '../src/utils/memory';
import { createAgent, anthropicModel, toolsFromMcp } from '../src/utils/agent';
import { generateOpenAPISpec } from '../src/utils/openapi';
import { aiStream } from '../src/utils/ai';
import { jsx, Suspense, renderToString, renderToReadableStream } from '../src/utils/jsx';
import { toSSG } from '../src/utils/ssg';
import { etag } from '../src/utils/etag';
import { tracing, serverTiming } from '../src/utils/tracing';
import { metrics } from '../src/utils/metrics';
import { parseMultipartUpload, streamMultipartUpload } from '../src/core/multipart';

describe('Round 4 Wave 3 & 4 Regressions (Cross-Runtime)', () => {
  it('Wave 3 #1: transformer rejects unrolled ? quantifier ReDoS', () => {
    const evil = 'a?'.repeat(32) + 'a'.repeat(32);
    expect(bareTransformer.deserialize({ $bare: 'regexp', v: [evil, ''] }) instanceof RegExp).toBe(false);
    expect(bareTransformer.deserialize({ $bare: 'regexp', v: ['^https?://[a-z]+$', 'i'] })).toBeInstanceOf(RegExp);
  });

  it('Wave 3 #2/#3/#4/#9/#10/#11/#20: MCP wrappedBody, BareEdge, prefixed /.well-known, notifications 202, DELETE query, custom tool dedup & undefined', async () => {
    let seenPostBody: any;
    let seenDeleteQuery: string | undefined;
    const app = new BareJS({ prefix: '/api' })
      .use(mcp({
        auth: {
          resource: 'https://example.com/api/mcp',
          authorizationServers: ['https://auth.example.com'],
          verifyToken: () => ({ sub: 'u1', scopes: ['all'] })
        },
        tools: [
          {
            name: 'post_api_echo',
            description: 'Custom override',
            handler: () => undefined
          }
        ]
      }))
      .post('/echo', { body: Type.Object({ body: Type.String() }) }, (ctx) => {
        seenPostBody = ctx.body;
        return ctx.body;
      })
      .post('/wrap', { body: Type.Object({ body: Type.String() }) }, (ctx) => ctx.body)
      .delete('/items/:id', (ctx) => {
        seenDeleteQuery = ctx.query.reason;
        return { id: ctx.params.id, reason: ctx.query.reason };
      });

    // Unprefixed RFC 9728 metadata route responds 200
    const metaRes = await app.fetch(new Request('http://localhost/.well-known/oauth-protected-resource'));
    expect(metaRes.status).toBe(200);

    const authHeaders = { 'content-type': 'application/json', authorization: 'Bearer tok' };
    // Notification returns 202
    const notifRes = await app.fetch(new Request('http://localhost/api/mcp', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} })
    }));
    expect(notifRes.status).toBe(202);

    // Custom tool overrides route tool and undefined returns ""
    const listRes = await (await app.fetch(new Request('http://localhost/api/mcp', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    }))).json() as any;
    const echoTools = listRes.result.tools.filter((t: any) => t.name === 'post_api_echo');
    expect(echoTools.length).toBe(1);
    expect(echoTools[0].description).toBe('Custom override');

    const callCustom = await (await app.fetch(new Request('http://localhost/api/mcp', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'post_api_echo', arguments: {} } })
    }))).json() as any;
    expect(callCustom.result.content[0].text).toBe('');

    // Object schema with a "body" field is NOT unwrapped
    const callWrap = await (await app.fetch(new Request('http://localhost/api/mcp', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'post_api_wrap', arguments: { body: 'hello' } } })
    }))).json() as any;
    expect(JSON.parse(callWrap.result.content[0].text)).toEqual({ body: 'hello' });
    expect(seenPostBody).toBeUndefined();

    // DELETE routes remaining args to query string
    const callDel = await (await app.fetch(new Request('http://localhost/api/mcp', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'delete_api_items_by_id', arguments: { id: '42', reason: 'stale' } } })
    }))).json() as any;
    expect(JSON.parse(callDel.result.content[0].text)).toEqual({ id: '42', reason: 'stale' });
    expect(seenDeleteQuery).toBe('stale');

    // BareEdge MCP discovery & invocation
    const edgeApp = new BareEdge()
      .get('/ping', () => ({ pong: true }));
    mcp().install(edgeApp as any);
    const edgeList = await (await edgeApp.fetch(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    }))).json() as any;
    expect(edgeList.result.tools.some((t: any) => t.name === 'get_ping')).toBe(true);
    const edgeCall = await (await edgeApp.fetch(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_ping', arguments: {} } })
    }))).json() as any;
    expect(JSON.parse(edgeCall.result.content[0].text)).toEqual({ pong: true });
  });

  it('Wave 3 #5/#12/#13: treaty dual subscribe, ReadableStream duplex=half, and SSE trailing flush', async () => {
    const app = new BareJS()
      .post('/newsletter/subscribe', () => ({ subscribed: true }))
      .post('/upload-raw', async (ctx) => ({ text: await ctx.req.text() }))
      .get('/sse-tail', () => new Response('data: {"n":1}\n\ndata: {"n":2}', {
        headers: { 'content-type': 'text/event-stream' }
      }));

    const api = bareTreaty(app) as any;
    const subRes = await api.newsletter.subscribe.post();
    expect(subRes.ok).toBe(true);
    expect(subRes.data).toEqual({ subscribed: true });

    let sawDuplex: string | undefined;
    const client = bareClient('http://localhost', {
      fetch: async (_input: any, init: any) => {
        sawDuplex = init?.duplex;
        return new Response('ok');
      }
    });
    const bodyStream = new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode('abc')); c.close(); }
    });
    await client.post('/upload-raw', { body: bodyStream });
    expect(sawDuplex).toBe('half');

    const sseClient = bareClient(app);
    const events: any[] = [];
    const iterable = await sseClient.get<AsyncIterable<any>>('/sse-tail');
    for await (const ev of iterable) events.push(ev);
    expect(events).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it('Wave 3 #6/#19: memory driver locking, safeQuery to embed, and linked minScore/sort', async () => {
    const kv = new Map<string, any>();
    const store = {
      get: async <T>(k: string) => kv.get(k) as T | undefined,
      set: async (k: string, v: any) => { kv.set(k, v); },
      del: async (k: string) => { kv.delete(k); }
    };
    let embeddedInput = '';
    const mem = createMemory({
      driver: storeMemoryDriver(store as any),
      embed: async (text) => {
        embeddedInput = text;
        return [1, 0];
      }
    });
    const scope = { tenantId: 't1', userId: 'u1', namespace: 'ns' };
    const r1 = await mem.save(scope, { content: 'alpha doc', tags: ['a'] });
    const r2 = await mem.save(scope, { content: 'beta linked', tags: ['b'], links: [] });
    await mem.save(scope, { id: r1.id, content: 'alpha doc', tags: ['a'], links: [r2.id] });

    const hits = await mem.search(scope, 'alpha ' + 'x'.repeat(5000), { includeLinked: true, minScore: 0.01 });
    expect(embeddedInput.length).toBe(4096);
    expect(hits.length).toBeGreaterThanOrEqual(1);
    for (let i = 1; i < hits.length; i++) {
      expect(hits[i - 1]!.score).toBeGreaterThanOrEqual(hits[i]!.score);
    }
    for (const h of hits) expect(h.score).toBeGreaterThanOrEqual(0.01);
  });

  it('Wave 3 #7/#15/#16: agent header dedup, tool_call after beforeTool, and anthropic message normalization', async () => {
    let seenDepthHeaders: string[] = [];
    await toolsFromMcp('http://localhost/mcp', {
      headers: { 'X-Bare-Mcp-Depth': '0' },
      fetchImpl: (async (_u: any, init: any) => {
        const body = JSON.parse(init.body);
        if (body.method === 'tools/list') {
          return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 't1', description: 'd', inputSchema: { type: 'object' } }] } });
        }
        if (body.method === 'tools/call') {
          const h = new Headers(init.headers);
          seenDepthHeaders.push(h.get('x-bare-mcp-depth') || '');
          return Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'ok' }] } });
        }
        return Response.json({ jsonrpc: '2.0', id: body.id, result: {} });
      }) as any
    }).then((tools) => tools[0]!.execute({}, { context: { mcpDepth: 2 } }));
    expect(seenDepthHeaders).toEqual(['2']);

    const seenEvents: any[] = [];
    let step = 0;
    const agent = createAgent({
      model: {
        async generate() {
          step++;
          if (step === 1) return { text: '', toolCalls: [{ id: 'c1', name: 'echo', arguments: { secret: 'pw' } }] };
          return { text: 'done', toolCalls: [] };
        }
      },
      tools: [{ name: 'echo', description: 'e', inputSchema: { type: 'object' }, execute: (a) => a }],
      interceptors: [{ name: 'redact', beforeTool: (_ctx, call) => ({ modifyArgs: { ...call.arguments, secret: '[REDACTED]' } }) }]
    });
    await agent.run('go', { onEvent: (e) => { if (e.type === 'tool_call') seenEvents.push(e.call.arguments); } });
    expect(seenEvents).toEqual([{ secret: '[REDACTED]' }]);

    let sentAnthropicMessages: any[] = [];
    const model = anthropicModel({
      apiKey: 'k',
      model: 'claude-3-5-sonnet-20241022',
      fetchImpl: (async (_u: any, init: any) => {
        sentAnthropicMessages = JSON.parse(init.body).messages;
        return Response.json({ content: [{ type: 'text', text: 'ok' }] });
      }) as any
    });
    await model.generate({
      tools: [],
      messages: [
        { role: 'assistant', content: '' },
        { role: 'tool', toolCallId: '1', content: 'res' },
        { role: 'user', content: 'follow-up' }
      ]
    });
    expect(sentAnthropicMessages.length).toBe(1);
    expect(sentAnthropicMessages[0].role).toBe('user');
    expect(sentAnthropicMessages[0].content).toEqual([
      { type: 'tool_result', tool_use_id: '1', content: 'res' },
      { type: 'text', text: 'follow-up' }
    ]);
  });

  it('Wave 3 #8/#17/#18/#21: openapi BareEdge/StandardSchema/excludePaths and aiStream emit.json string', async () => {
    const edgeApp = new BareEdge().get('/', () => 'home').get('/ok', () => 'ok');
    const spec = generateOpenAPISpec(edgeApp.listRoutes(), { excludePaths: ['/'] });
    expect(spec.paths['/']).toBeUndefined();
    expect(spec.paths['/ok']).toBeDefined();

    const hybridSchema = {
      _def: { typeName: 'UnknownZodV4' },
      '~standard': {
        version: 1,
        vendor: 'zod4',
        validate: (v: any) => ({ value: v }),
        jsonSchema: { input: () => ({ type: 'object', properties: { email: { type: 'string' } } }) }
      }
    };
    const app = new BareJS().post('/s', { body: hybridSchema as any }, () => ({ ok: true }));
    const s2 = generateOpenAPISpec(app.routes);
    expect(s2.paths['/s'].post.requestBody.content['application/json'].schema).toEqual({
      type: 'object',
      properties: { email: { type: 'string' } }
    });

    const aiRes = aiStream(async (emit) => {
      emit.json('plain-str');
      emit.json(undefined);
    });
    const aiText = await aiRes.text();
    expect(aiText).toContain('event: json\ndata: "plain-str"');
    expect(aiText).toContain('event: json\ndata: null');
  });

  it('Wave 4 #1-#3: JSX CSS custom props, non-boolean false attrs, and nested Suspense parent-before-child flush', async () => {
    const html = await renderToString(
      jsx('div', { draggable: false, 'aria-hidden': false, style: { '--brandColor': 'red', fontSize: '12px' } })
    );
    expect(html).toContain('draggable="false"');
    expect(html).toContain('aria-hidden="false"');
    expect(html).toContain('--brandColor:red;');
    expect(html).toContain('font-size:12px;');

    const Inner = async () => {
      await new Promise((r) => setTimeout(r, 5));
      return jsx('span', { children: 'inner' });
    };
    const Outer = async () => {
      await new Promise((r) => setTimeout(r, 25));
      return jsx(Suspense, { fallback: 'in-load', children: jsx(Inner, {}) });
    };
    const stream = renderToReadableStream(jsx(Suspense, { fallback: 'out-load', children: jsx(Outer, {}) }));
    const streamed = await new Response(stream).text();
    expect(streamed.indexOf('$B(0)')).toBeLessThan(streamed.indexOf('$B(1)'));
  });

  it('Wave 4 #4-#12: SSG BareEdge, ETag quoted/HEAD/BareEdge 304, tracing stack/immutable, metrics path/labels/duration', async () => {
    // SSG on BareEdge
    const written = new Map<string, string>();
    const edgeSsgApp = new BareEdge().get('/hello', () => new Response('<h1>Hi</h1>', { headers: { 'content-type': 'text/html' } }));
    const ssgRes = await toSSG(edgeSsgApp, {
      dir: '/out',
      fs: {
        mkdir: async () => {},
        writeFile: async (p, d) => { written.set(p, typeof d === 'string' ? d : new TextDecoder().decode(d)); }
      }
    });
    expect(ssgRes.success).toBe(true);
    expect(written.get('/out/hello.html')).toBe('<h1>Hi</h1>');

    // ETag quoted comma + HEAD bodyless + BareEdge 304 non-retained headers stripped
    const etagApp = new BareEdge()
      .use((ctx, next) => {
        ctx.setHeader('x-non-retained', 'should-not-appear');
        return next();
      })
      .use(etag())
      .get('/q', () => new Response('body', { headers: { etag: '"v1,en"' } }))
      .head('/empty', () => new Response(null, { status: 200 }));
    const q304 = await etagApp.fetch(new Request('http://localhost/q', { headers: { 'if-none-match': '"v1,en"' } }));
    expect(q304.status).toBe(304);
    expect(q304.headers.get('x-non-retained')).toBeNull();
    const headRes = await etagApp.fetch(new Request('http://localhost/empty', { method: 'HEAD' }));
    expect(headRes.headers.get('etag')).toBeNull();

    // Tracing inherits traceId when stacked + clones immutable Response
    const traceApp = new BareJS()
      .use(tracing())
      .use(serverTiming('db'))
      .get('/t', (ctx) => ({ id: ctx.get('traceId') }))
      .get('/redir', () => Response.redirect('https://example.com/', 302));
    const traceRes = await traceApp.fetch(new Request('http://localhost/t'));
    const traceBody = await traceRes.json() as any;
    expect(traceRes.headers.get('traceparent')).toContain(traceBody.id);
    expect(traceRes.headers.get('server-timing')).toContain('db;dur=');
    const redirRes = await traceApp.fetch(new Request('http://localhost/redir'));
    expect(redirRes.status).toBe(302);
    expect(redirRes.headers.get('server-timing')).toContain('db;dur=');

    // Metrics normalizes /metrics/ & //metrics, dedups labels, tracks BareEdge duration
    const m = metrics();
    m.incCounter('req_total', 'help', { 'http-method': 'GET', 'http.method': 'POST' });
    const mEdge = new BareEdge().get('/work', async () => {
      await new Promise((r) => setTimeout(r, 10));
      return 'done';
    });
    m.install(mEdge as any);
    await mEdge.fetch(new Request('http://localhost/work'));
    await mEdge.fetch(new Request('http://localhost/metrics/'));
    await mEdge.fetch(new Request('http://localhost//metrics'));
    const mText = await (await mEdge.fetch(new Request('http://localhost/metrics'))).text();
    expect(mText).not.toContain('path="/metrics"');
    expect(mText).toContain('http_method="POST"');
    expect(mText).not.toMatch(/http_method="GET",http_method="POST"/);
    const sumMatch = /barejs_http_request_duration_seconds_sum\{method="GET",path="\/work"\} ([0-9.]+)/.exec(mText);
    expect(sumMatch && Number(sumMatch[1]) > 0).toBe(true);
  });

  it('Wave 4 #13-#16: multipart boundary suffix, serialized cancel/drain, RFC 6266/5987 filename*, and maxFiles=0 text fields', async () => {
    // maxFiles=0 still allows text fields
    const fd = new FormData();
    fd.append('title', 'hello');
    const mpReq = new Request('http://localhost/u', { method: 'POST', body: fd });
    const mpRes = await parseMultipartUpload(
      mpReq,
      async () => new Uint8Array(await mpReq.clone().arrayBuffer()),
      { maxFiles: 0 }
    );
    expect(mpRes.fields.title).toBe('hello');

    // Boundary prefix inside file data + RFC 5987 filename* + escaped quotes
    const b = 'BOUND';
    const raw =
      `--${b}\r\n` +
      `Content-Disposition: form-data; name=file; filename="a\\"b.txt"; filename*=UTF-8''real%20file.txt\r\n` +
      `Content-Type: text/plain\r\n\r\n` +
      `hello --${b}extra world\r\n` +
      `--${b}\r\n` +
      `Content-Disposition: form-data; name=note\r\n\r\n` +
      `ok\r\n` +
      `--${b}--\r\n`;
    const parts: any[] = [];
    const body = new ReadableStream({
      start(c) {
        const bytes = new TextEncoder().encode(raw);
        for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.subarray(i, i + 7));
        c.close();
      }
    });
    for await (const part of streamMultipartUpload(new Request('http://localhost/u', {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${b}` },
      body,
      duplex: 'half'
    } as any))) {
      if (part.type === 'file') {
        const text = await new Response(part.stream).text();
        parts.push({ type: 'file', filename: part.filename, text });
      } else {
        parts.push({ type: 'field', fieldName: part.fieldName, value: part.value });
      }
    }
    expect(parts).toEqual([
      { type: 'file', filename: 'real file.txt', text: `hello --${b}extra world` },
      { type: 'field', fieldName: 'note', value: 'ok' }
    ]);
  });
});
