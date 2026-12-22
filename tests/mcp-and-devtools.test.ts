import { describe, expect, test } from 'bun:test';
import { BareJS, bareAuth, createToken, Type } from '../src/index';
import { mcp } from '../src/utils/mcp';
import { devtools } from '../src/utils/devtools';

describe('Optional Subpaths: barejs/mcp & barejs/devtools', () => {
  test('barejs/mcp auto-discovers routes/schemas as MCP tools and executes tools/call in-memory with auth forwarding', async () => {
    const secret = 'mcp-test-secret-key-at-least-32-chars!!';
    const token = await createToken({ sub: 'agent-1', role: 'admin' }, secret);

    const app = new BareJS()
      .get(
        '/users/:id',
        {
          params: Type.Object({ id: Type.Number() }),
          query: Type.Object({ verbose: Type.Optional(Type.Boolean()) }),
          detail: { summary: 'Get user profile' }
        },
        (ctx) => ({ id: ctx.params.id, verbose: ctx.query.verbose ?? false })
      )
      .post(
        '/orders',
        bareAuth(secret),
        {
          body: Type.Object({ item: Type.String(), qty: Type.Number() }),
          detail: { summary: 'Create order' }
        },
        (ctx) => ({ createdBy: ctx.user.sub, item: ctx.body.item, qty: ctx.body.qty })
      )
      .use(
        mcp({
          path: '/mcp',
          name: 'orders-mcp',
          tools: [
            {
              name: 'server_time',
              description: 'Return current ISO timestamp',
              inputSchema: { type: 'object', properties: {} },
              handler: () => ({ now: '2026-12-03T00:00:00Z' })
            }
          ]
        })
      );

    // 1. GET /mcp discovery
    const info = await (await app.request('/mcp')).json();
    expect(info.protocol).toBe('mcp');
    expect(info.toolCount).toBe(3);

    // 2. initialize
    const initRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })
    });
    const initJson = await initRes.json();
    expect(initJson.result.protocolVersion).toBe('2025-03-26');
    expect(initJson.result.serverInfo.name).toBe('orders-mcp');

    // 3. tools/list
    const listJson = await (
      await app.request('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
      })
    ).json();
    const names = listJson.result.tools.map((t: any) => t.name);
    expect(names).toContain('get_users_by_id');
    expect(names).toContain('post_orders');
    expect(names).toContain('server_time');

    // 4. tools/call GET route with params & query
    const call1 = await (
      await app.request('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'get_users_by_id', arguments: { id: 42, verbose: true } }
        })
      })
    ).json();
    expect(call1.result.isError).toBe(false);
    expect(JSON.parse(call1.result.content[0].text)).toEqual({ id: 42, verbose: true });

    // 5. tools/call protected POST route WITHOUT auth -> fails with isError: true (401)
    const unauth = await (
      await app.request('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'post_orders', arguments: { item: 'book', qty: 2 } }
        })
      })
    ).json();
    expect(unauth.result.isError).toBe(true);

    // 6. tools/call protected POST route WITH forwarded Authorization header -> succeeds!
    const authCall = await (
      await app.request('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'post_orders', arguments: { item: 'book', qty: 2 } }
        })
      })
    ).json();
    expect(authCall.result.isError).toBe(false);
    expect(JSON.parse(authCall.result.content[0].text)).toEqual({
      createdBy: 'agent-1',
      item: 'book',
      qty: 2
    });

    // 7. tools/call custom tool
    const customCall = await (
      await app.request('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'server_time', arguments: {} }
        })
      })
    ).json();
    expect(customCall.result.isError).toBe(false);
    expect(JSON.parse(customCall.result.content[0].text)).toEqual({ now: '2026-12-03T00:00:00Z' });
  });

  test('barejs/devtools records traffic, redacts sensitive headers, computes p50/p95/p99, guards replay SSRF, and auto-disables in production', async () => {
    const prevEnv = process.env.NODE_ENV;
    try {
      // 1. Auto-disabled in production by default
      process.env.NODE_ENV = 'production';
      const prodApp = new BareJS().use(devtools()).get('/ping', () => 'pong');
      expect((await prodApp.request('/__bare')).status).toBe(404);

      // 2. Active in development
      process.env.NODE_ENV = 'development';
      const app = new BareJS()
        .use(devtools({ path: '/__bare', maxEntries: 50 }))
        .get('/hello', () => ({ msg: 'hi' }));

      // Dashboard HTML loads
      const ui = await app.request('/__bare');
      expect(ui.status).toBe(200);
      expect(await ui.text()).toContain('BareJS DevTools');

      // Hit route with sensitive Authorization header
      await app.request('/hello', { headers: { Authorization: 'Bearer super-secret-token' } });
      await app.request('/hello');

      const state = await (await app.request('/__bare/api/state')).json();
      expect(state.requests.length).toBe(2);
      expect(state.requests[0].path).toBe('/hello');
      expect(state.requests[0].reqHeaders.authorization).toBe('[REDACTED]');
      expect(state.metrics.length).toBe(1);
      expect(state.metrics[0].route).toBe('GET /hello');
      expect(state.metrics[0].count).toBe(2);

      // Replay works for relative paths and blocks SSRF URLs
      const replayOk = await app.request('/__bare/api/replay', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'GET', path: '/hello' })
      });
      expect(replayOk.status).toBe(200);
      expect((await replayOk.json()).status).toBe(200);

      const replaySsrf = await app.request('/__bare/api/replay', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'GET', path: '//evil.example/steal' })
      });
      expect(replaySsrf.status).toBe(400);

      // Clear resets ring buffer
      await app.request('/__bare/api/clear', { method: 'POST' });
      const cleared = await (await app.request('/__bare/api/state')).json();
      expect(cleared.requests.length).toBe(0);
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  test("DevTools /api/state normalizes root path to '/' and /stream closes on request abort", async () => {
    const app = new BareJS().use(devtools({ enabled: true })).get('/', () => 'home');
    const state = await (await app.request('/__bare/api/state')).json();
    expect(state.routes).toContainEqual({ method: 'GET', path: '/' });

    const ac = new AbortController();
    const res = await app.fetch(new Request('http://localhost/__bare/stream', { signal: ac.signal }));
    const reader = res.body!.getReader();
    try {
      const first = await reader.read();
      expect(first.done).toBe(false);
      ac.abort();
      const next = await Promise.race([
        reader.read().then((r) => ({ timedOut: false, done: r.done })),
        new Promise<{ timedOut: boolean; done: boolean }>((resolve) =>
          setTimeout(() => resolve({ timedOut: true, done: false }), 150)
        )
      ]);
      expect(next).toEqual({ timedOut: false, done: true });
    } finally {
      await reader.cancel().catch(() => {});
    }
  });
});
