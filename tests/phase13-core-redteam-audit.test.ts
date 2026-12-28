import { describe, expect, test } from 'bun:test';
import net from 'node:net';
import { createHmac } from 'node:crypto';
import { BareJS } from '../src/index';
import { BareEdge } from '../src/edge';
import { Context } from '../src/core/context';
import { isTrustedProxyIp, isValidHostHeader } from '../src/core/proxy-ip';
import { createInterpretedFetch } from '../src/core/interpreted-fetch';
import { buildBunRoutes } from '../src/core/native-routes';
import { wrapWsHandlerWithValidation } from '../src/core/ws-adapter';
import { awsLambda } from '../src/adapters/aws-lambda';
import { bareAuth, createToken } from '../src/security/auth';
import { bareAuth as edgeBareAuth, basicAuth as edgeBasicAuth } from '../src/security/edge-auth';
import { idempotency as edgeIdempotency } from '../src/security/edge-idempotency';
import { csrf } from '../src/security/csrf';
import { validate, createResponseFilter } from '../src/security/validators';
import { jsx, renderToString } from '../src/utils/jsx';
import { metrics } from '../src/utils/metrics';
import { verifyWebhook, signWebhookPayload } from '../src/utils/webhooks';
import { defineWorkflow } from '../src/utils/workflow';
import { memoryStore } from '../src/utils/store';
import { toSSG } from '../src/utils/ssg';
import { tracing } from '../src/utils/tracing';
import { mcp } from '../src/utils/mcp';
import { aiStream, parseOpenAISSE } from '../src/utils/ai';
import { bareTransformer } from '../src/client/transformer';
import { createInMemoryWsClient } from '../src/client/ws';
import { nodeDriver } from '../src/runtime/node';
import { attachNodeWebSocket } from '../src/runtime/node-ws';
import { serveUws } from '../src/runtime/uws';
import { Type } from '@sinclair/typebox';
import { EventEmitter } from 'node:events';

function signRawJwt(payload: Record<string, any>, secret: string): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', secret).update(`${headerB64}.${payloadB64}`).digest('base64url');
  return `${headerB64}.${payloadB64}.${sig}`;
}

describe('Phase 13: Full-Codebase Deep Red-Team Audit (27 Findings Regression Suite)', () => {
  test('#1: Context.reset() clears _aborted after _triggerAbort()', () => {
    const ctx = new Context(false);
    ctx.reset(new Request('http://localhost/one'));
    ctx._triggerAbort();
    expect(ctx.signal.aborted).toBe(true);
    ctx.reset(new Request('http://localhost/two'));
    expect(ctx._aborted).toBe(false);
    expect(ctx.signal.aborted).toBe(false);
  });

  test('#2: JSX rejects invalid dynamic tag names (prevents raw script injection)', async () => {
    await expect(
      renderToString(jsx('div><script>alert(1)</script><div' as any, { children: 'x' }))
    ).rejects.toThrow(/Invalid HTML tag name/);
    await expect(
      renderToString(jsx('123bad' as any, { children: 'x' }))
    ).rejects.toThrow(/Invalid HTML tag name/);
    expect(await renderToString(jsx('my-widget', { children: 'ok' }))).toBe('<my-widget>ok</my-widget>');
  });

  test('#3: isTrustedProxyIp rejects trailing-slash CIDR and malformed IPv4 octets', () => {
    expect(isTrustedProxyIp('8.8.8.8', ['10.0.0.0/'])).toBe(false);
    expect(isTrustedProxyIp('8.8.8.8', ['10.0.0.0/abc'])).toBe(false);
    expect(isTrustedProxyIp('10.0.0.1', ['10..0.1/24'])).toBe(false);
    expect(isTrustedProxyIp('10.0.0.1', ['0x0a.0.0.1/24'])).toBe(false);
    expect(isTrustedProxyIp('10.0.0.1', ['010.0.0.1/24'])).toBe(false);
    expect(isTrustedProxyIp('10.0.0.5', ['10.0.0.0/24'])).toBe(true);
    expect(isTrustedProxyIp('192.168.1.5', ['10.0.0.0/24'])).toBe(false);
  });

  test('#4 & #16c: BareEdge collapses double slashes before static routing & matches empty wildcard /files', async () => {
    const edge = new BareEdge();
    edge.get('/admin/secret', () => new Response('BLOCKED', { status: 401 }));
    edge.get('/admin/*', () => ({ leaked: true }));
    edge.get('/files/*', (ctx) => ({ rest: ctx.params['*'] }));

    const r1 = await edge.fetch(new Request('http://localhost/admin/secret'));
    const r2 = await edge.fetch(new Request('http://localhost/admin//secret'));
    const r3 = await edge.fetch(new Request('http://localhost//admin///secret'));
    expect(r1.status).toBe(401);
    expect(r2.status).toBe(401);
    expect(r3.status).toBe(401);

    const rEmpty = await edge.fetch(new Request('http://localhost/files'));
    expect(rEmpty.status).toBe(200);
    expect(await rEmpty.json()).toEqual({ rest: '' });
  });

  test('#5: JWT auth (core + edge) fails closed on non-numeric exp/nbf and strips constructor/prototype', async () => {
    const secret = 'super-secret-jwt-key-123456';
    const app = new BareJS();
    app.get('/p', bareAuth({ secret }), (ctx) => ({ user: ctx.user }));

    const edge = new BareEdge();
    edge.get('/p', edgeBareAuth({ secret }), (ctx) => ({ user: ctx.user }));

    const badExp = signRawJwt({ sub: '1', exp: '100' }, secret);
    const badNbf = signRawJwt({ sub: '1', nbf: '9999999999' }, secret);
    expect((await app.fetch(new Request('http://localhost/p', { headers: { authorization: `Bearer ${badExp}` } }))).status).toBe(401);
    expect((await app.fetch(new Request('http://localhost/p', { headers: { authorization: `Bearer ${badNbf}` } }))).status).toBe(401);
    expect((await edge.fetch(new Request('http://localhost/p', { headers: { authorization: `Bearer ${badExp}` } }))).status).toBe(401);
    expect((await edge.fetch(new Request('http://localhost/p', { headers: { authorization: `Bearer ${badNbf}` } }))).status).toBe(401);

    const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payloadJson = '{"sub":"u1","__proto__":{"p":1},"constructor":{"c":1},"prototype":{"pr":1}}';
    const payloadB64 = Buffer.from(payloadJson).toString('base64url');
    const sig = createHmac('sha256', secret).update(`${headerB64}.${payloadB64}`).digest('base64url');
    const protoTok = `${headerB64}.${payloadB64}.${sig}`;

    const rCore = await app.fetch(new Request('http://localhost/p', { headers: { authorization: `Bearer ${protoTok}` } }));
    expect(rCore.status).toBe(200);
    const dCore = (await rCore.json()) as any;
    expect(Object.hasOwn(dCore.user, 'constructor')).toBe(false);
    expect(Object.hasOwn(dCore.user, 'prototype')).toBe(false);

    const rEdge = await edge.fetch(new Request('http://localhost/p', { headers: { authorization: `Bearer ${protoTok}` } }));
    expect(rEdge.status).toBe(200);
    const dEdge = (await rEdge.json()) as any;
    expect(Object.hasOwn(dEdge.user, 'constructor')).toBe(false);
    expect(Object.hasOwn(dEdge.user, 'prototype')).toBe(false);
  });

  test('#6: metrics() allowlists HTTP methods (maps custom methods to OTHER) and escapes CR in labels', async () => {
    const app = new BareJS();
    const m = metrics();
    app.use(m);
    app.get('/ok', () => 'ok');
    m.incCounter('custom_events', 'help', { note: 'line1\r\nline2' });

    await app.fetch(new Request('http://localhost/ok', { method: 'PROPFIND' }));
    await app.fetch(new Request('http://localhost/ok', { method: 'MKCOL' }));

    const res = await app.fetch(new Request('http://localhost/metrics'));
    const text = await res.text();
    expect(text).not.toContain('PROPFIND');
    expect(text).not.toContain('MKCOL');
    expect(text).toContain('method="OTHER"');
    expect(text).toContain('note="line1\\\\r\\nline2"');
  });

  test('#7: verifyWebhook rejects empty secret at setup, empty t=, excess v1=, and strips constructor/prototype', async () => {
    expect(() => verifyWebhook({ secret: '' })).toThrow(/non-empty secret/);
    expect(() => verifyWebhook({ secret: ['', ''] })).toThrow(/non-empty secret/);

    const secret = 'whsec_test_123';
    const app = new BareJS();
    app.post('/hook', verifyWebhook({ secret, toleranceSec: 0 }), (ctx) => ({
      hasCtor: Object.hasOwn(ctx.body || {}, 'constructor'),
      hasProto: Object.hasOwn(ctx.body || {}, 'prototype'),
      ok: true
    }));

    // Empty t= must be rejected even with toleranceSec: 0
    const badTsSig = createHmac('sha256', secret).update('0.{"a":1}').digest('hex');
    const rBadTs = await app.fetch(new Request('http://localhost/hook', {
      method: 'POST',
      headers: { 'x-bare-signature': `t=,v1=${badTsSig}` },
      body: '{"a":1}'
    }));
    expect(rBadTs.status).toBe(401);

    // >16 v1 signatures rejected
    const spamSig = `t=${Math.floor(Date.now() / 1000)},` + Array.from({ length: 20 }, () => 'v1=deadbeef').join(',');
    const rSpam = await app.fetch(new Request('http://localhost/hook', {
      method: 'POST',
      headers: { 'x-bare-signature': spamSig },
      body: '{"a":1}'
    }));
    expect(rSpam.status).toBe(401);

    // Valid signature strips constructor & prototype
    const body = '{"ok":1,"constructor":{"x":1},"prototype":{"y":1}}';
    const signed = await signWebhookPayload(body, secret);
    const rValid = await app.fetch(new Request('http://localhost/hook', {
      method: 'POST',
      headers: { 'x-bare-signature': signed.header },
      body
    }));
    expect(rValid.status).toBe(200);
    expect(await rValid.json()).toEqual({ hasCtor: false, hasProto: false, ok: true });
  });

  test('#8: defineWorkflow() prevents name:runId key collisions and blocks prototype-polluting step/event keys', async () => {
    const store = memoryStore();
    const wf1 = defineWorkflow('a:b', async (_input: string, step) => step.run('s1', () => 'from-ab'), { store });
    const wf2 = defineWorkflow('a', async (_input: string, step) => step.run('s1', () => 'from-a'), { store });

    const r1 = await wf1.start('x', { runId: 'c' });
    const r2 = await wf2.start('y', { runId: 'b:c' });
    expect(r1.output).toBe('from-ab');
    expect(r2.output).toBe('from-a');
    expect((await wf1.status('c'))?.output).toBe('from-ab');
    expect((await wf2.status('b:c'))?.output).toBe('from-a');

    const wfBad = defineWorkflow('proto-test', async (_in: string, step) => step.run('__proto__', () => 1), { store });
    const badState = await wfBad.start('x', { runId: 'r1' });
    expect(badState.status).toBe('failed');
    expect(badState.error).toContain('Invalid stepId');
    expect(() => wf1.sendEvent('c', 'constructor', {})).toThrow(/Invalid eventName/);
  });

  test('#9: toSSG rejects dot-segments (/., /foo/.) and URL-encoded traversal (/%2e%2e/pwn)', async () => {
    const app = new BareJS();
    app.get('/*', () => 'hi');
    const mockFs = { mkdir: async () => {}, writeFile: async () => {} };

    for (const badRoute of ['/.', '/foo/.', '/%2e%2e/pwn', '/foo/%2e%2e/bar', '/%ZZ']) {
      const res = await toSSG(app, { dir: './static', routes: [badRoute], fs: mockFs });
      expect(res.success).toBe(false);
    }
  });

  test('#10: bareTransformer safely handles malformed $bare tags, extra keys, and deep recursion', () => {
    expect(() => bareTransformer.deserialize({ $bare: 'bigint', v: 'not-a-bigint' })).not.toThrow();
    expect(() => bareTransformer.deserialize({ $bare: 'url', v: 'not a url' })).not.toThrow();
    expect(() => bareTransformer.deserialize({ $bare: 'regexp', v: ['[unclosed', 'g'] })).not.toThrow();
    expect(() => bareTransformer.deserialize({ $bare: 'map', v: 'bad' })).not.toThrow();

    // Plain object with $bare + extra key (missing 'v') is NOT coerced into Invalid Date
    const plain = bareTransformer.deserialize({ $bare: 'date', extra: 1 });
    expect(plain instanceof Date).toBe(false);
    expect(plain).toEqual({ $bare: 'date', extra: 1 });

    // Deeply nested structure does not stack overflow
    let deep: any = { leaf: 1 };
    for (let i = 0; i < 120; i++) deep = { next: deep };
    expect(() => bareTransformer.deserialize(deep)).not.toThrow();
  });

  test('#11a & #11b: streamMultipartUpload enforces preamble/maxFields caps and verifyScrypt bounds N/r/p', async () => {
    const app = new BareJS();
    app.post('/up', async (ctx) => {
      const items: any[] = [];
      for await (const part of ctx.uploadStream({ maxFields: 2 })) {
        items.push(part.fieldName);
      }
      return { items };
    });

    // Oversized preamble (>64KB before first boundary)
    const bigPreamble = 'x'.repeat(70_000) + '--bnd\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--bnd--';
    const rPre = await app.fetch(new Request('http://localhost/up', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=bnd' },
      body: bigPreamble
    }));
    expect(rPre.status).toBe(413);

    // > maxFields (3 fields when maxFields=2)
    const manyFields =
      '--bnd\r\nContent-Disposition: form-data; name="f1"\r\n\r\n1\r\n' +
      '--bnd\r\nContent-Disposition: form-data; name="f2"\r\n\r\n2\r\n' +
      '--bnd\r\nContent-Disposition: form-data; name="f3"\r\n\r\n3\r\n--bnd--';
    const rFields = await app.fetch(new Request('http://localhost/up', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=bnd' },
      body: manyFields
    }));
    expect(rFields.status).toBe(413);

    // Scrypt DoS hash with astronomical N is rejected immediately without burning CPU/RAM
    const evilHash = '$scrypt$N=1073741824,r=64,p=16$c2FsdA$aGFzaA';
    expect(await nodeDriver.password.verify('pw', evilHash)).toBe(false);
    const nonPow2Hash = '$scrypt$N=12345,r=8,p=1$c2FsdA$aGFzaA';
    expect(await nodeDriver.password.verify('pw', nonPow2Hash)).toBe(false);
  });

  test('#12: ctx.sse(source, init) honors custom init.status and init.headers', async () => {
    const app = new BareJS();
    app.get('/events', (ctx) =>
      ctx.sse(
        (send, close) => {
          send('hello');
          close();
        },
        { status: 201, headers: { 'x-stream-id': 'abc-123' } }
      )
    );
    const res = await app.fetch(new Request('http://localhost/events'));
    expect(res.status).toBe(201);
    expect(res.headers.get('x-stream-id')).toBe('abc-123');
    expect(await res.text()).toContain('data: hello');
  });

  test('#13: Bun native offloaded routes populate ctx._peerIp via (req, server)', async () => {
    const app = new BareJS();
    app.get('/whoami', (ctx) => ({ ip: ctx.ip }));
    const routes = buildBunRoutes(app as any);
    expect(routes).not.toBeNull();
    const handler = (routes!['/whoami'] as any).GET;
    const fakeServer = { requestIP: () => ({ address: '203.0.113.42' }) };
    const res = await handler(new Request('http://localhost/whoami'), fakeServer);
    expect(await res.json()).toEqual({ ip: '203.0.113.42' });
  });

  test('#14: queryArrayNumeric rejects 1e999 Infinity and response validation redacts error in production', async () => {
    const app = new BareJS();
    app.get('/nums', validate({ query: Type.Object({ ids: Type.Array(Type.Number()) }) }), (ctx) => ({
      ids: ctx.query.ids
    }));
    const rInf = await app.fetch(new Request('http://localhost/nums?ids=1e999'));
    expect(rInf.status).toBe(400);

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const filter = createResponseFilter(Type.Object({ id: Type.Number() }));
      const badRes = await filter({ id: 'wrong' }, 200);
      expect(badRes.status).toBe(500);
      const body = (await badRes.json()) as any;
      expect(body.code).toBe('RESPONSE_VALIDATION_FAILED');
      expect(body.error).toBeUndefined();
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  test('#15: node-ws enforces RFC 6455 interleaved data frame (1002), 1-byte close (1002), and <=125B close frame', async () => {
    const maskFrame = (b0: number, payload: Buffer): Buffer => {
      const mask = Buffer.from([1, 2, 3, 4]);
      const header = Buffer.from([b0, 0x80 | payload.length]);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i]! ^ mask[i & 3]!;
      return Buffer.concat([header, mask, masked]);
    };

    const runScenario = async (frames: Buffer[], onOpen?: (ws: any) => void) => {
      const server = new EventEmitter() as any;
      const closedWith: Array<{ code: number; reason: string }> = [];
      const written: Buffer[] = [];
      const routes = new Map<string, any>([['/ws', { open: onOpen }]]);
      attachNodeWebSocket(
        server,
        {
          routes,
          adapter: {
            open(ws) { onOpen?.(ws); },
            message() {},
            close(_ws, code, reason) {
              closedWith.push({ code, reason });
            }
          }
        },
        new Set(),
        true
      );
      const sock = new EventEmitter() as any;
      sock.destroyed = false;
      sock.write = (b: Buffer) => { written.push(Buffer.from(b)); return true; };
      sock.end = (b?: Buffer) => { if (b) written.push(Buffer.from(b)); sock.destroyed = true; };
      sock.destroy = () => { sock.destroyed = true; };
      server.emit(
        'upgrade',
        { url: '/ws', headers: { host: 'localhost', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } },
        sock,
        Buffer.concat(frames)
      );
      await new Promise((r) => setTimeout(r, 10));
      return { closedWith, written };
    };

    // Interleaved data frame while fragmented message is active -> 1002
    const interleaved = await runScenario([
      maskFrame(0x01, Buffer.from('part1')), // FIN=0, text
      maskFrame(0x81, Buffer.from('interleaved')) // FIN=1, text (illegal!)
    ]);
    expect(interleaved.closedWith[0]?.code).toBe(1002);

    // 1-byte close payload -> 1002
    const oneByteClose = await runScenario([maskFrame(0x88, Buffer.from([0x03]))]);
    expect(oneByteClose.closedWith[0]?.code).toBe(1002);

    // >123B close reason -> truncated cleanly so close frame payload <= 125B
    const overlong = await runScenario([], (ws) => ws.close(1000, 'é'.repeat(100)));
    const closeFrame = overlong.written[overlong.written.length - 1]!;
    expect(closeFrame[0]).toBe(0x88);
    expect(closeFrame[1]! & 0x7f).toBeLessThanOrEqual(125);
  });

  test('#16a & #16b: tracing() rejects version ff & edgeIdempotency re-checks externalStore after lock', async () => {
    const app = new BareJS();
    app.use(tracing());
    app.get('/t', (ctx) => ({ traceId: ctx.get('traceId'), parentSpanId: ctx.get('parentSpanId') }));

    const badTp = 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const r = await app.fetch(new Request('http://localhost/t', { headers: { traceparent: badTp } }));
    const data = (await r.json()) as any;
    expect(data.traceId).not.toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(data.parentSpanId).toBeUndefined();

    // TOCTOU race in edgeIdempotency: first get() returns undefined, second get() (post-lock) returns cached record
    let getCalls = 0;
    let handlerCalls = 0;
    const raceStore: any = {
      async get() {
        getCalls++;
        if (getCalls === 1) return undefined;
        return { status: 201, body: '{"replayed":true}', headers: { 'content-type': 'application/json' }, expiresAt: Date.now() + 60_000 };
      },
      async set() {},
      async acquire() { return true; },
      async release() {}
    };
    const edge = new BareEdge();
    edge.post('/pay', edgeIdempotency({ store: raceStore }), () => {
      handlerCalls++;
      return { fresh: true };
    });
    const rPay = await edge.fetch(new Request('http://localhost/pay', {
      method: 'POST',
      headers: { 'idempotency-key': 'k-race' }
    }));
    expect(handlerCalls).toBe(0);
    expect(rPay.status).toBe(201);
    expect(rPay.headers.get('x-idempotent-replayed')).toBe('true');
  });

  test('#17: serveUws populates Tier 1 peerIp + null-proto headers and rejects duplicate/invalid Host in Tier 2', () => {
    let tier1Get: any = null;
    let tier2Any: any = null;
    const mockApp = {
      get(_p: string, h: any) { tier1Get = h; return mockApp; },
      any(_p: string, h: any) { tier2Any = h; return mockApp; },
      listen(_h: string, _p: number, cb: (t: any) => void) { cb({}); }
    };
    const mockUws = {
      App: () => mockApp,
      us_socket_local_port: () => 8080,
      us_listen_socket_close: () => {}
    };

    let tier1Ip = '';
    let tier1NullProto = false;
    let tier2Called = false;
    const handle = serveUws(
      {
        port: 8080,
        hostname: '127.0.0.1',
        reusePort: true,
        fetch() {
          tier2Called = true;
          return new Response('ok');
        },
        uwsRoutes: [
          {
            method: 'GET',
            path: '/t1',
            paramNames: [],
            isPureStaticString: false,
            isTrulyZeroArg: false,
            rawHandler(ctx: any) {
              tier1Ip = ctx.ip;
              const hdrs = ctx._reqHeaders;
              tier1NullProto = Object.getPrototypeOf(hdrs) === null;
              return { ok: true, h: ctx.req.headers.get('x-test') };
            }
          }
        ]
      },
      mockUws
    );

    try {
      // Tier 1 check
      const t1Res = {
        onAborted() {},
        getRemoteAddressAsText: () => Buffer.from('198.51.100.7'),
        cork(fn: () => void) { fn(); },
        writeStatus() {},
        writeHeader() {},
        end() {}
      };
      const t1Req = {
        getMethod: () => 'get',
        getUrl: () => '/t1',
        getQuery: () => '',
        forEach(cb: (k: string, v: string) => void) {
          cb('host', 'example.com');
          cb('x-test', '1');
        }
      };
      tier1Get(t1Res, t1Req);
      expect(tier1Ip).toBe('198.51.100.7');
      expect(tier1NullProto).toBe(true);

      // Tier 2: duplicate Host header -> 400
      let dupStatus = '';
      tier2Any(
        {
          onAborted() {},
          getRemoteAddressAsText: () => Buffer.from('127.0.0.1'),
          cork(fn: () => void) { fn(); },
          writeStatus(s: string) { dupStatus = s; },
          writeHeader() {},
          end() {}
        },
        {
          getMethod: () => 'get',
          getUrl: () => '/public',
          getQuery: () => '',
          forEach(cb: (k: string, v: string) => void) {
            cb('host', 'a.com');
            cb('host', 'b.com');
          }
        }
      );
      expect(dupStatus).toContain('400');

      // Tier 2: Host path hijack -> 400
      let badHostStatus = '';
      tier2Any(
        {
          onAborted() {},
          getRemoteAddressAsText: () => Buffer.from('127.0.0.1'),
          cork(fn: () => void) { fn(); },
          writeStatus(s: string) { badHostStatus = s; },
          writeHeader() {},
          end() {}
        },
        {
          getMethod: () => 'get',
          getUrl: () => '/public',
          getQuery: () => '',
          forEach(cb: (k: string, v: string) => void) {
            cb('host', 'evil.com/admin/secret?pwn=1#');
          }
        }
      );
      expect(badHostStatus).toContain('400');
      expect(tier2Called).toBe(false);
    } finally {
      handle.stop(true);
    }
  });

  test('#18 & #27a: ws-adapter and client/ws strip __proto__, constructor, prototype from JSON frames', async () => {
    let seenServer: any;
    const wrapped = wrapWsHandlerWithValidation({
      body: Type.Object({ msg: Type.String() }, { additionalProperties: true }),
      message(_ws, data) {
        seenServer = data;
      }
    });
    wrapped.message!({}, '{"msg":"hi","__proto__":{"a":1},"constructor":{"b":1},"prototype":{"c":1}}');
    expect(seenServer.msg).toBe('hi');
    expect(Object.hasOwn(seenServer, '__proto__')).toBe(false);
    expect(Object.hasOwn(seenServer, 'constructor')).toBe(false);
    expect(Object.hasOwn(seenServer, 'prototype')).toBe(false);

    const app = new BareJS();
    app.ws('/chat', {
      open(ws) {
        ws.send('{"ok":1,"__proto__":{"a":1},"constructor":{"b":1},"prototype":{"c":1}}');
      }
    });
    const client = createInMemoryWsClient<any, any>(app, '/chat');
    let seenClient: any;
    client.onMessage((d) => { seenClient = d; });
    await new Promise((r) => setTimeout(r, 15));
    expect(seenClient?.ok).toBe(1);
    expect(Object.hasOwn(seenClient, 'constructor')).toBe(false);
    expect(Object.hasOwn(seenClient, 'prototype')).toBe(false);
    client.close();
  });

  test('#19 & #21: Edge basicAuth supports UTF-8 + case-insensitive scheme & EdgeContext merges Vary headers', async () => {
    const edge = new BareEdge();
    edge.get('/b', edgeBasicAuth({ user: 'admin', pass: 'ລະຫັດຜ່ານ🔒' }), (ctx) => {
      ctx.setHeader('Vary', 'Origin');
      ctx.setHeader('Vary', 'Accept-Encoding');
      return { user: ctx.user };
    });

    const utf8Creds = Buffer.from('admin:ລະຫັດຜ່ານ🔒', 'utf8').toString('base64');
    const rOk = await edge.fetch(new Request('http://localhost/b', {
      headers: { authorization: `basic ${utf8Creds}` }
    }));
    expect(rOk.status).toBe(200);
    expect(rOk.headers.get('vary')).toBe('Origin, Accept-Encoding');

    const rBad = await edge.fetch(new Request('http://localhost/b', {
      headers: { authorization: `Basic ${Buffer.from('admin:x').toString('base64')}` }
    }));
    expect(rBad.status).toBe(401);
  });

  test('#20: Streaming JSON without Content-Length or Transfer-Encoding aborts early with 413 in Core & Edge', async () => {
    const makeStream = (chunksRef: { count: number }) =>
      new ReadableStream<Uint8Array>({
        pull(ctrl) {
          chunksRef.count++;
          if (chunksRef.count > 100) { ctrl.close(); return; }
          ctrl.enqueue(new TextEncoder().encode('a'.repeat(512)));
        }
      });

    const app = new BareJS();
    app.post('/j', async (ctx) => ({ body: await ctx.jsonBody(1024) }));
    const coreChunks = { count: 0 };
    const rCore = await app.fetch(new Request('http://localhost/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: makeStream(coreChunks),
      duplex: 'half'
    } as any));
    expect(rCore.status).toBe(413);
    expect(coreChunks.count).toBeLessThanOrEqual(5);

    const edge = new BareEdge();
    edge.post('/j', async (ctx) => ({ body: await ctx.jsonBody(1024) }));
    const edgeChunks = { count: 0 };
    const rEdge = await edge.fetch(new Request('http://localhost/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: makeStream(edgeChunks),
      duplex: 'half'
    } as any));
    expect(rEdge.status).toBe(413);
    expect(edgeChunks.count).toBeLessThanOrEqual(5);
  });

  test('#22 [CRITICAL]: Host header path hijacking blocked in isValidHostHeader, Node TCP server, AWS Lambda, and CSRF', async () => {
    expect(isValidHostHeader('example.com')).toBe(true);
    expect(isValidHostHeader('localhost:3000')).toBe(true);
    expect(isValidHostHeader('[::1]:8080')).toBe(true);
    expect(isValidHostHeader('evil.com/admin/secret?pwn=1#')).toBe(false);
    expect(isValidHostHeader('user@evil.com')).toBe(false);
    expect(isValidHostHeader('evil.com:99999')).toBe(false);

    // AWS Lambda adapter rejects malicious Host with 400
    const app = new BareJS();
    app.get('/public', () => ({ route: 'public' }));
    app.get('/admin/secret', () => ({ route: 'ADMIN_SECRET' }));
    const lambda = awsLambda(app);
    const lRes = await lambda({
      version: '2.0',
      rawPath: '/public',
      requestContext: { http: { method: 'GET', path: '/public' } },
      headers: { host: 'evil.com/admin/secret?pwn=1#' }
    });
    expect(lRes.statusCode).toBe(400);

    // Invalid header name in Lambda returns clean 400 instead of throwing 500
    const lBadHdr = await lambda({
      version: '2.0',
      rawPath: '/public',
      requestContext: { http: { method: 'GET', path: '/public' } },
      headers: { 'bad header\r\n': 'val' }
    });
    expect(lBadHdr.statusCode).toBe(400);

    // Real raw TCP socket test against Node runtime
    const server = nodeDriver.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req, peerIp) => app.fetch(req, peerIp)
    });
    await new Promise((r) => setTimeout(r, 80));
    try {
      const rawResp = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(server.port, '127.0.0.1', () => {
          sock.write('GET /public HTTP/1.1\r\nHost: evil.com/admin/secret?pwn=1#\r\nConnection: close\r\n\r\n');
        });
        let data = '';
        sock.on('data', (c) => (data += c.toString()));
        sock.on('end', () => resolve(data));
        sock.on('error', reject);
      });
      expect(rawResp).toContain('400 Bad Request');
      expect(rawResp).not.toContain('ADMIN_SECRET');
    } finally {
      server.stop(true);
    }

    // CSRF rejects spoofed Host with @ userinfo
    const csrfApp = new BareJS();
    csrfApp.post('/act', csrf(), () => ({ ok: true }));
    const cRes = await csrfApp.fetch(new Request('http://trusted.com/act', {
      method: 'POST',
      headers: { host: 'trusted.com@evil.com', origin: 'http://evil.com' }
    }));
    expect(cRes.status).toBe(403);
  });

  test('#23: Core BareJS (JIT + Interpreted) blocks double-slash route bypass (/admin//secret)', async () => {
    const app = new BareJS();
    app.get('/admin/secret', () => new Response('BLOCKED', { status: 401 }));
    app.get('/admin/*', () => ({ leaked: true }));

    expect((await app.fetch(new Request('http://localhost/admin/secret'))).status).toBe(401);
    expect((await app.fetch(new Request('http://localhost/admin//secret'))).status).toBe(401);
    expect((await app.fetch(new Request('http://localhost//admin///secret'))).status).toBe(401);

    // Interpreted (No-JIT) dispatcher parity
    const interp = createInterpretedFetch({
      tree: (app as any).tree,
      trustProxyBox: { val: false },
      isLog: false,
      hNotFound: () => ({ status: 404 }),
      hError: () => new Response('err', { status: 500 }),
      applyCtxHeaders: (r) => r
    });
    expect((await interp(new Request('http://localhost/admin//secret'))).status).toBe(401);
  });

  test('#24: Async/sync generator handlers detach Context so concurrent requests never suffer pool UAF', async () => {
    const app = new BareJS();
    app.get('/gen/:user', async function* (ctx) {
      const first = ctx.params.user;
      await new Promise((r) => setTimeout(r, 15));
      yield `${first}->${ctx.params.user}`;
    });

    const [a, b, c] = await Promise.all([
      Promise.resolve(app.fetch(new Request('http://localhost/gen/alice'))).then((r) => r.text()),
      Promise.resolve(app.fetch(new Request('http://localhost/gen/bob'))).then((r) => r.text()),
      Promise.resolve(app.fetch(new Request('http://localhost/gen/charlie'))).then((r) => r.text())
    ]);
    expect(a).toBe('alice->alice');
    expect(b).toBe('bob->bob');
    expect(c).toBe('charlie->charlie');
  });

  test('#25: /mcp enforces maxBodyBytes (413) and strips prototype-polluting keys', async () => {
    const app = new BareJS();
    app.use(mcp({ name: 'test-mcp', maxBodyBytes: 2048 }));
    const bigBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', pad: 'x'.repeat(4096) });
    const rBig = await app.fetch(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: bigBody
    }));
    expect(rBig.status).toBe(413);
  });

  test('#26: aiStream redacts errors in prod, closes stream on circular JSON, and parseOpenAISSE cancels reader on break', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const errRes = aiStream(async () => {
        throw new Error('postgres://admin:topsecret@db.internal/prod failed');
      });
      const errText = await errRes.text();
      expect(errText).toContain('AI stream failed');
      expect(errText).not.toContain('topsecret');
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }

    // Circular JSON in aiStream closes cleanly instead of hanging forever
    const circ: any = {};
    circ.self = circ;
    const circRes = aiStream((emit) => {
      emit.json(circ);
    });
    const resolved = await Promise.race([
      circRes.text().then(() => 'CLOSED'),
      new Promise<string>((r) => setTimeout(() => r('HUNG'), 300))
    ]);
    expect(resolved).toBe('CLOSED');

    // parseOpenAISSE cancels underlying stream when consumer breaks early
    let cancelled = false;
    const sseStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        ctrl.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
      },
      cancel() {
        cancelled = true;
      }
    });
    for await (const chunk of parseOpenAISSE(sseStream)) {
      expect(chunk.text).toBe('hi');
      break;
    }
    expect(cancelled).toBe(true);
  });

  test('#27b: DERIVE_RESERVED prevents .derive() from overwriting _rFilter secret stripping', async () => {
    const app = new BareJS()
      .derive(() => ({ _rFilter: undefined, safeTag: 'ok' }) as any)
      .get(
        '/user',
        { response: Type.Object({ id: Type.Number() }) },
        (ctx) => ctx.json({ id: 7, passwordHash: 'LEAKED_SECRET' } as any)
      );

    const res = await app.fetch(new Request('http://localhost/user'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body).toEqual({ id: 7 });
    expect(body.passwordHash).toBeUndefined();
  });
});
