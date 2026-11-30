import { describe, it, expect } from 'bun:test';
import {
  BareJS,
  Type,
  bareTreaty,
  bareClient,
  generateOpenAPISpec,
  isStatusResponseMap,
  type StandardSchemaV1
} from '../src/index';

describe('DX Parity Features (Per-Status Response, Strict bareTreaty, Macro, WS Schema)', () => {
  it('1. Per-status response schemas strip secrets per status code and emit full OpenAPI 3.1 responses', async () => {
    expect(isStatusResponseMap({ 200: Type.Object({ ok: Type.Boolean() }), 404: Type.Object({ error: Type.String() }) })).toBe(true);
    expect(isStatusResponseMap(Type.Object({ ok: Type.Boolean() }))).toBe(false);

    const app = new BareJS()
      .get('/items/:id', {
        params: Type.Object({ id: Type.Integer() }),
        response: {
          200: Type.Object({ id: Type.Number(), name: Type.String() }),
          404: Type.Object({ code: Type.String(), message: Type.String() })
        }
      }, (ctx) => {
        if (ctx.params.id === 0) {
          ctx.status(404);
          return { code: 'NOT_FOUND', message: 'Item missing', internalStack: 'SECRET_STACK' };
        }
        return { id: ctx.params.id, name: 'Widget', internalCost: 9999 };
      });

    const okRes = await app.request('/items/42');
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ id: 42, name: 'Widget' });

    const errRes = await app.request('/items/0');
    expect(errRes.status).toBe(404);
    expect(await errRes.json()).toEqual({ code: 'NOT_FOUND', message: 'Item missing' });

    const spec = generateOpenAPISpec(app.routes);
    const responses = spec.paths['/items/{id}'].get.responses;
    expect(responses['200'].description).toBe('Success');
    expect(responses['200'].content['application/json'].schema.properties.name.type).toBe('string');
    expect(responses['404'].description).toBe('Not Found');
    expect(responses['404'].content['application/json'].schema.properties.code.type).toBe('string');
  });

  it('2. Strict compile-time bareTreaty infers nested paths, params, body, response, and per-status errors', async () => {
    const app = new BareJS()
      .get('/users/:id/profile', {
        params: Type.Object({ id: Type.Integer() }),
        response: {
          200: Type.Object({ id: Type.Number(), role: Type.String() }),
          404: Type.Object({ reason: Type.String() })
        }
      }, (ctx) => {
        if (ctx.params.id === 999) {
          ctx.status(404);
          return { reason: 'missing' };
        }
        return { id: ctx.params.id, role: 'admin', secret: 'hidden' };
      })
      .post('/orders', {
        body: Type.Object({ item: Type.String(), qty: Type.Integer({ minimum: 1 }) }),
        response: Type.Object({ orderId: Type.String(), total: Type.Number() })
      }, (ctx) => ({ orderId: 'ord_1', total: ctx.body.qty * 10 }));

    const treaty = bareTreaty(app);

    const r1 = await treaty.users({ id: 7 }).profile.get();
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      const role: string = r1.data.role;
      expect(role).toBe('admin');
      expect((r1.data as any).secret).toBeUndefined();
    }

    const r404 = await treaty.users({ id: 999 }).profile.get();
    expect(r404.ok).toBe(false);
    expect(r404.status).toBe(404);
    if (!r404.ok) {
      const reason: string = r404.error.reason;
      expect(reason).toBe('missing');
    }

    const rPost = await treaty.orders.post({ body: { item: 'coffee', qty: 3 } });
    expect(rPost.ok).toBe(true);
    if (rPost.ok) {
      expect(rPost.data).toEqual({ orderId: 'ord_1', total: 30 });
    }

    // Also verify bareClient().safe gets typed errors
    const safeRes = await bareClient(app).safe.get('/users/:id/profile', { params: { id: 999 } });
    expect(safeRes.ok).toBe(false);
    if (!safeRes.ok) expect(safeRes.error.reason).toBe('missing');
  });

  it('3. Declarative app.macro() enforces beforeHandle, resolves typed ctx props, and isolates pool state', async () => {
    const app = new BareJS()
      .macro({
        requireApiKey: {
          beforeHandle(ctx, expected: string) {
            if (ctx.req.headers.get('x-api-key') !== expected) {
              return Response.json({ error: 'Unauthorized' }, { status: 401 });
            }
          }
        },
        withTenant: {
          resolve(ctx, _enabled: boolean) {
            return { tenantId: ctx.req.headers.get('x-tenant') || 'default' };
          }
        }
      })
      .get('/public', () => ({ open: true }))
      .get('/secret', { requireApiKey: 'top-secret', withTenant: true }, (ctx) => ({
        tenant: ctx.tenantId,
        ok: true
      }))
      .get('/opt-out', { requireApiKey: false, withTenant: false }, (ctx) => ({
        hasTenant: 'tenantId' in ctx
      }));

    expect((await app.request('/public')).status).toBe(200);
    expect((await app.request('/secret')).status).toBe(401);

    const authRes = await app.request('/secret', {
      headers: { 'x-api-key': 'top-secret', 'x-tenant': 'acme' }
    });
    expect(authRes.status).toBe(200);
    expect(await authRes.json()).toEqual({ tenant: 'acme', ok: true });

    // Verify pool cleanup & opt-out isolation
    const optOut = await app.request('/opt-out');
    expect(optOut.status).toBe(200);
    expect(await optOut.json()).toEqual({ hasTenant: false });
  });

  it('4. WebSocket schema validation fails closed on malformed JSON, sync/async Standard Schema errors, and bad upgrade query/headers', async () => {
    const asyncMsgSchema: StandardSchemaV1<{ text: string; room: string }> = {
      '~standard': {
        version: 1,
        vendor: 'test-async',
        async validate(input: unknown) {
          await Promise.resolve();
          if (
            input &&
            typeof input === 'object' &&
            typeof (input as any).text === 'string' &&
            (input as any).text.length > 0 &&
            typeof (input as any).room === 'string'
          ) {
            return { value: { text: (input as any).text, room: (input as any).room } };
          }
          return { issues: [{ message: 'Invalid WS message payload' }] };
        }
      }
    };

    const received: Array<{ text: string; room: string }> = [];
    const errors: string[] = [];

    const app = new BareJS()
      .ws('/ws/chat', {
        query: Type.Object({ token: Type.String({ minLength: 4 }) }),
        body: asyncMsgSchema,
        response: Type.Object({ echo: Type.String() }),
        onValidationError(ws, err) {
          errors.push(err.code);
          ws.send(JSON.stringify({ rejected: err.code }));
        },
        message(ws, msg) {
          received.push(msg);
          ws.send(JSON.stringify({ echo: `${msg.room}:${msg.text}` }));
        }
      });

    const treaty = bareTreaty(app);

    // 4a. Upgrade with invalid query token must fail closed (close 1008)
    const badWs = treaty.ws.chat.subscribe({ query: { token: 'no' } });
    let closedCode = 0;
    badWs.onClose((code) => { closedCode = code; });
    await new Promise((r) => setTimeout(r, 15));
    expect(closedCode).toBe(1008);

    // 4b. Upgrade with valid query token succeeds and validates async Standard Schema messages
    const ws = treaty.ws.chat.subscribe({ query: { token: 'valid-token' } });
    const inbox: any[] = [];
    ws.onMessage((d) => inbox.push(d));
    await new Promise((r) => setTimeout(r, 15));

    // Malformed JSON -> fail closed
    ws.send('{not-json' as any);
    // Invalid schema payload -> fail closed (async Standard Schema)
    ws.send({ text: '', room: 'general' });
    // Valid payload -> accepted and echoed
    ws.send({ text: 'hello', room: 'general' });

    await new Promise((r) => setTimeout(r, 25));
    expect(received).toEqual([{ text: 'hello', room: 'general' }]);
    expect(errors).toEqual(['WS_INVALID_JSON', 'WS_VALIDATION_FAILED']);
    expect(inbox).toContainEqual({ rejected: 'WS_INVALID_JSON' });
    expect(inbox).toContainEqual({ rejected: 'WS_VALIDATION_FAILED' });
    expect(inbox).toContainEqual({ echo: 'general:hello' });
    ws.close();
  });

  it('5. tracing() & serverTiming() propagate W3C traceparent, emit Server-Timing, and reject malformed traceparent', async () => {
    const { tracing, serverTiming } = await import('../src/index');
    const spans: any[] = [];
    const app = new BareJS()
      .use(tracing({ serverTiming: 'api', onSpan: (s) => spans.push(s) }))
      .get('/ping', (ctx) => ({ traceId: ctx.get('traceId'), spanId: ctx.get('spanId') }));

    const validTp = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const r1 = await app.request('/ping', { headers: { traceparent: validTp } });
    expect(r1.status).toBe(200);
    expect(r1.headers.get('server-timing')).toMatch(/^api;dur=\d+\.\d{2}$/);
    const outTp = r1.headers.get('traceparent')!;
    expect(outTp).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
    expect(spans.length).toBe(1);
    expect(spans[0].traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(spans[0].parentSpanId).toBe('00f067aa0ba902b7');

    // Malformed / all-zero traceparent must be replaced with a fresh valid traceId
    const r2 = await app.request('/ping', { headers: { traceparent: '00-00000000000000000000000000000000-0000000000000000-01' } });
    expect(r2.headers.get('traceparent')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(r2.headers.get('traceparent')).not.toContain('00000000000000000000000000000000');

    // serverTiming() shorthand emits Server-Timing without traceparent
    const app2 = new BareJS().use(serverTiming('db')).get('/ok', () => 'ok');
    const r3 = await app2.request('/ok');
    expect(r3.headers.get('server-timing')).toMatch(/^db;dur=\d+\.\d{2}$/);
    expect(r3.headers.get('traceparent')).toBeNull();
  });

  it('6. Radix >8 grouped sibling routes use O(1) null-prototype lookup and reject __proto__/toString', async () => {
    const app = new BareJS();
    for (let i = 0; i < 20; i++) {
      app.get(`/api/r${i}/:id`, (ctx) => ({ route: i, id: ctx.params.id }));
    }
    app.get('/api/special/:id/extra', (ctx) => ({ special: ctx.params.id }));

    const r1 = await app.request('/api/r15/abc');
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ route: 15, id: 'abc' });

    const rSpec = await app.request('/api/special/xyz/extra');
    expect(rSpec.status).toBe(200);
    expect(await rSpec.json()).toEqual({ special: 'xyz' });

    // Prototype keys must cleanly 404 (null-prototype dispatch map)
    expect((await app.request('/api/__proto__/abc')).status).toBe(404);
    expect((await app.request('/api/toString/abc')).status).toBe(404);
    expect((await app.request('/api/constructor/abc')).status).toBe(404);
  });

  it('7. file() 1-liner serves files with MIME/download headers and blocks traversal/null-bytes', async () => {
    const { file } = await import('../src/index');
    const app = new BareJS()
      .get('/pkg', () => file('package.json'))
      .get('/dl/:name', (ctx) => file(ctx.params.name, { root: '.', download: true }))
      .get('/missing', () => file('does-not-exist-9999.txt'));

    const r1 = await app.request('/pkg');
    expect(r1.status).toBe(200);
    expect(r1.headers.get('content-type')).toContain('application/json');
    const pkg = await r1.json();
    expect(pkg.name).toBe('barejs');

    const r2 = await app.request('/dl/package.json');
    expect(r2.status).toBe(200);
    expect(r2.headers.get('content-disposition')).toBe('attachment; filename="package.json"');

    // Traversal outside root -> 403
    const rEsc = await app.request('/dl/..%2F..%2Fetc%2Fpasswd');
    expect(rEsc.status).toBe(403);

    // Null byte -> 400
    expect(file('package.json\0.png').status).toBe(400);

    // Missing file -> 404
    expect((await app.request('/missing')).status).toBe(404);
  });

  it('8. Sync function* and async function* generators stream responses with pull backpressure', async () => {
    const app = new BareJS()
      .get('/stream-text', function* () {
        yield 'Hello ';
        yield 'BareJS';
        yield '!';
      })
      .get('/stream-ndjson', async function* () {
        yield { step: 1 };
        await Promise.resolve();
        yield { step: 2 };
      });

    const r1 = await app.request('/stream-text');
    expect(r1.status).toBe(200);
    expect(await r1.text()).toBe('Hello BareJS!');

    const r2 = await app.request('/stream-ndjson');
    expect(r2.status).toBe(200);
    const lines = (await r2.text()).trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toEqual([{ step: 1 }, { step: 2 }]);
  });

  it('9. Declarative RouteSchemas.cookies validates fail-closed, coerces types, and emits OpenAPI cookie params', async () => {
    const app = new BareJS().get('/session', {
      cookies: Type.Object({
        sid: Type.String({ minLength: 4 }),
        visits: Type.Optional(Type.Integer())
      })
    }, (ctx) => ({ sid: ctx.cookies.sid, visits: ctx.cookies.visits }));

    // Missing required cookie -> 400 COOKIES_INVALID
    const bad = await app.request('/session');
    expect(bad.status).toBe(400);
    expect((await bad.json()).code).toBe('COOKIES_INVALID');

    // Valid cookie with auto-coerced integer -> 200
    const ok = await app.request('/session', { headers: { cookie: 'sid=abcd1234; visits=5' } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ sid: 'abcd1234', visits: 5 });

    // OpenAPI 3.1 emits in: 'cookie'
    const spec = generateOpenAPISpec(app.routes);
    const cookieParams = spec.paths['/session'].get.parameters.filter((p: any) => p.in === 'cookie');
    expect(cookieParams.length).toBe(2);
    expect(cookieParams.find((p: any) => p.name === 'sid')?.required).toBe(true);
  });

  it('10. Composable app.use(plugin) inherits macros and routes across modular BareJS instances', async () => {
    const authPlugin = new BareJS()
      .macro({
        requireRole: {
          beforeHandle(ctx, role: string) {
            if (ctx.req.headers.get('x-role') !== role) {
              return Response.json({ error: 'Forbidden' }, { status: 403 });
            }
          },
          resolve(ctx, role: string) {
            return { verifiedRole: role };
          }
        }
      })
      .get('/plugin-ping', () => 'plugin-pong');

    const app = new BareJS()
      .use(authPlugin)
      .get('/admin-panel', { requireRole: 'superadmin' }, (ctx) => ({
        role: ctx.verifiedRole
      }));

    expect(await (await app.request('/plugin-ping')).text()).toBe('plugin-pong');
    expect((await app.request('/admin-panel')).status).toBe(403);

    const ok = await app.request('/admin-panel', { headers: { 'x-role': 'superadmin' } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ role: 'superadmin' });
  });
});
