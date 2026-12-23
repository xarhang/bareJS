import { describe, it, expect } from 'bun:test';
import { BareJS } from '../src/core/bare';
import { BareEdge } from '../src/edge';
import { Context } from '../src/core/context';
import { EdgeContext } from '../src/edge/context';
import { Type } from '@sinclair/typebox';
import { z } from 'zod';
import { typebox, native, zod, standard } from '../src/security/validators';
import { securityHeaders } from '../src/security/headers';
import { csrf } from '../src/security/csrf';
import { cors } from '../src/security/cors';
import { basicAuth, bareAuth } from '../src/security/auth';
import { basicAuth as edgeBasicAuth, bareAuth as edgeBareAuth } from '../src/security/edge-auth';
import { idempotency } from '../src/security/idempotency';
import { idempotency as edgeIdempotency } from '../src/security/edge-idempotency';
import { matchWsRoute } from '../src/core/ws-match';
import { isTrustedProxyIp } from '../src/core/proxy-ip';
import { buildUwsRoutes } from '../src/core/native-routes';
import { bareClient } from '../src/client/index';

describe('Round 4 Wave 1 & 2 Regressions (Cross-Runtime)', () => {
  it('Wave 1 #1/#2/#10: response-projector handles $ref, anyOf/oneOf additionalProperties:false, and overlapping merges', async () => {
    const refSchema = {
      $defs: {
        Node: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            next: { $ref: '#/$defs/Node' }
          }
        }
      },
      $ref: '#/$defs/Node'
    };
    const unionSchema = {
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          properties: { kind: { const: 'a' }, val: { type: 'string' } },
          required: ['kind', 'val']
        },
        {
          type: 'object',
          additionalProperties: false,
          properties: { kind: { const: 'b' }, count: { type: 'number' } },
          required: ['kind', 'count']
        }
      ]
    };
    const overlapAnyOf = {
      anyOf: [
        { type: 'object', properties: { a: { type: 'string' } } },
        { type: 'object', properties: { b: { type: 'number' } } }
      ]
    };
    const app = new BareJS()
      .get('/ref', { response: refSchema }, () => ({
        name: 'a',
        passwordHash: 'secret',
        next: { name: 'b', secret: 'nope' }
      }))
      .get('/union', { response: unionSchema }, () => ({
        kind: 'a',
        val: 'ok',
        leaked: 'secret'
      }))
      .get('/overlap', { response: overlapAnyOf }, () => ({
        a: 'x',
        b: 1,
        hidden: 'no'
      }));

    expect(await (await app.fetch(new Request('http://localhost/ref'))).json()).toEqual({ name: 'a', next: { name: 'b' } });
    expect(await (await app.fetch(new Request('http://localhost/union'))).json()).toEqual({ kind: 'a', val: 'ok' });
    expect(await (await app.fetch(new Request('http://localhost/overlap'))).json()).toEqual({ a: 'x', b: 1 });
  });

  it('Wave 1 #3: standalone validators reject malformed JSON with 400 and Context.json(undefined) returns null', async () => {
    const stdSchema = {
      '~standard': {
        version: 1 as const,
        vendor: 'custom',
        validate: (v: unknown) => ({ value: v })
      }
    };
    const mws = [
      typebox(Type.Object({ a: Type.String() })),
      native({ a: { type: 'string' } }),
      zod(z.object({ a: z.string() })),
      standard(stdSchema)
    ];
    for (const mw of mws) {
      const app = new BareJS().post('/v', mw, (ctx) => ctx.body);
      const res = await app.fetch(new Request('http://localhost/v', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{invalid-json'
      }));
      expect(res.status).toBe(400);
    }

    const ctx = new Context().reset(new Request('http://localhost/u'));
    const r = ctx.json(undefined);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('null');
  });

  it('Wave 1 #4/#12/#13/#14: EdgeContext frozen headers, securityHeaders precedence, cors cleanup, csrf x-forwarded-host', async () => {
    const ectx = new EdgeContext(new Request('http://localhost/'));
    ectx._headers = Object.freeze({ 'x-init': '1' }) as any;
    ectx.setHeader('x-a', '2');
    ectx.appendHeader('x-init', '3');
    expect(ectx._headers!['x-a']).toBe('2');
    expect(ectx._headers!['x-init']).toBe('1, 3');

    const hdrApp = new BareJS()
      .use((ctx, next) => {
        ctx.setHeader('x-frame-options', 'SAMEORIGIN');
        return next();
      })
      .use(securityHeaders())
      .get('/h', () => 'ok');
    const hdrRes = await hdrApp.fetch(new Request('http://localhost/h'));
    expect(hdrRes.headers.get('x-frame-options')).toBe('SAMEORIGIN');

    const corsApp = new BareJS()
      .use((ctx, next) => {
        ctx.setHeader('access-control-allow-origin', 'https://bad.example');
        ctx.setHeader('access-control-allow-credentials', 'true');
        return next();
      })
      .use(cors({ origin: ['https://good.example'], credentials: true }))
      .get('/c', () => 'ok');
    const corsRes = await corsApp.fetch(new Request('http://localhost/c', { headers: { origin: 'https://evil.example' } }));
    expect(corsRes.headers.get('access-control-allow-origin')).toBeNull();
    expect(corsRes.headers.get('access-control-allow-credentials')).toBeNull();

    const csrfApp = new BareJS()
      .use(csrf({ allowedOrigins: ['https://app.example.com'] }))
      .post('/p', () => 'ok');
    const csrfRes = await csrfApp.fetch(new Request('http://internal/p', {
      method: 'POST',
      headers: {
        'x-forwarded-host': 'app.example.com',
        origin: 'https://app.example.com'
      }
    }));
    expect(csrfRes.status).toBe(200);
  });

  it('Wave 1 #5/#17: basicAuth user/username parity and edge-auth OpenAPI markers', async () => {
    const authHeader = 'Basic ' + btoa('admin:secret123');
    const app = new BareJS()
      .get('/node', basicAuth({ user: 'admin', pass: 'secret123' }), (ctx) => ctx.get('user'));
    const r1 = await app.fetch(new Request('http://localhost/node', { headers: { authorization: authHeader } }));
    expect(await r1.json()).toEqual({ user: 'admin', username: 'admin' });

    const edgeApp = new BareEdge()
      .get('/edge', edgeBasicAuth({ user: 'admin', pass: 'secret123' }), (ctx) => ctx.get('user'));
    const r2 = await edgeApp.fetch(new Request('http://localhost/edge', { headers: { authorization: authHeader } }));
    expect(await r2.json()).toEqual({ user: 'admin', username: 'admin' });

    expect((edgeBareAuth({ secret: 's'.repeat(32) }) as any).__isBareAuth).toBe(true);
    expect((edgeBasicAuth({ user: 'a', pass: 'b' }) as any).__isBasicAuth).toBe(true);
    expect(typeof bareAuth).toBe('function');
  });

  it('Wave 1 #7/#8/#16: idempotency path normalization, streaming bypass, and merged replay headers', async () => {
    let calls = 0;
    const idemMw = idempotency();
    const app = new BareJS()
      .use(idemMw)
      .post('/pay', (ctx) => {
        calls++;
        ctx.setHeader('location', '/receipt/1');
        return new Response(JSON.stringify({ ok: true, calls }), {
          status: 201,
          headers: { 'content-type': 'application/json', etag: '"r1"' }
        });
      });

    const r1 = await app.fetch(new Request('http://localhost/pay/', { method: 'POST', headers: { 'idempotency-key': 'k1' } }));
    const r2 = await app.fetch(new Request('http://localhost/pay', { method: 'POST', headers: { 'idempotency-key': 'k1' } }));
    const directCtx = new Context().reset(new Request('http://localhost//pay#frag', { method: 'POST', headers: { 'idempotency-key': 'k1' } }));
    const r3 = await idemMw(directCtx, () => undefined);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r2.headers.get('X-Idempotent-Replayed')).toBe('true');
    expect(r2.headers.get('location')).toBe('/receipt/1');
    expect(r2.headers.get('etag')).toBe('"r1"');
    expect(r3 instanceof Response && r3.headers.get('X-Idempotent-Replayed')).toBe('true');
    expect(calls).toBe(1);

    let edgeStreamCalls = 0;
    const edgeApp = new BareEdge()
      .use(edgeIdempotency())
      .post('/stream', () => {
        edgeStreamCalls++;
        const r = new Response('chunk', { status: 200, headers: { 'content-type': 'application/octet-stream' } });
        (r as any)[Symbol.for('barejs.streaming')] = true;
        return r;
      });
    await edgeApp.fetch(new Request('http://localhost/stream', { method: 'POST', headers: { 'idempotency-key': 's1' } }));
    await edgeApp.fetch(new Request('http://localhost/stream', { method: 'POST', headers: { 'idempotency-key': 's1' } }));
    expect(edgeStreamCalls).toBe(2);
  });

  it('Wave 2: SSE envelope check, WS exact match skip, optional param prefix truncation, proxy IPv4-mapped IPv6, and uWS handler filter', async () => {
    // SSE envelope vs normal object with id
    const sseApp = new BareJS().get('/events', (ctx) =>
      ctx.sse(async function* () {
        yield { id: 1, name: 'Alice', role: 'admin' } as any;
        yield { id: '2', event: 'ping', data: 'pong' } as any;
      }())
    );
    const sseText = await (await sseApp.fetch(new Request('http://localhost/events'))).text();
    expect(sseText).toContain('data: {"id":1,"name":"Alice","role":"admin"}');
    expect(sseText).toContain('id: 2\nevent: ping\ndata: pong');

    // WS exact-match skip for ':'
    const wsRoutes = new Map<string, any>([['/chat/:room', { open() {} }]]);
    expect(matchWsRoute(wsRoutes, 'ws://localhost/chat/:room')?.params).toEqual({ room: ':room' });
    expect(matchWsRoute(wsRoutes, 'ws://localhost/chat/%3Aroom')?.params).toEqual({ room: ':room' });

    // Optional params truncate as prefixes while keeping mid-path optional working
    const optApp = new BareJS()
      .get('/files/:a?/:b?', (ctx) => ctx.params)
      .get('/:lang?/docs', (ctx) => ctx.params);
    const registered = optApp.listRoutes().map((r) => r.path);
    expect(registered).toContain('/files');
    expect(registered).toContain('/files/:a');
    expect(registered).toContain('/files/:a/:b');
    expect(registered).not.toContain('/files/:b');
    expect(registered).toContain('/docs');
    expect(registered).toContain('/:lang/docs');

    // IPv4-mapped IPv6 hex form matches plain IPv4 trust rule
    expect(isTrustedProxyIp('::ffff:7f00:1', ['127.0.0.1'])).toBe(true);
    expect(isTrustedProxyIp('::ffff:c000:0201', ['127.0.0.1'])).toBe(false);

    // buildUwsRoutes skips handlers referencing unsupported UwsContext APIs
    const uwsApp = new BareJS()
      .get('/fast', () => 'ok')
      .get('/uses-cookies', (ctx) => ({ c: ctx.cookies.sid }))
      .get('/uses-defer', (ctx) => { ctx.defer(() => {}); return 'ok'; });
    const uwsEntries = buildUwsRoutes(uwsApp as any) ?? [];
    expect(uwsEntries.some((r) => r.path === '/fast')).toBe(true);
    expect(uwsEntries.some((r) => r.path === '/uses-cookies')).toBe(false);
    expect(uwsEntries.some((r) => r.path === '/uses-defer')).toBe(false);

    // In-memory WS queues messages sent inside client onOpen until server open() initializes state
    let serverReady = false;
    const seenBeforeReady: boolean[] = [];
    const wsApp = new BareJS().ws('/q', {
      open() {
        serverReady = true;
      },
      message(ws, msg) {
        seenBeforeReady.push(serverReady);
        ws.send(`got:${msg}`);
      }
    });
    const client = bareClient(wsApp).ws('/q');
    const reply = await new Promise<string>((resolve) => {
      client.onOpen(() => client.send('hi'));
      client.onMessage((d) => resolve(String(d)));
    });
    expect(reply).toBe('got:hi');
    expect(seenBeforeReady).toEqual([true]);
    client.close();
  });
});
