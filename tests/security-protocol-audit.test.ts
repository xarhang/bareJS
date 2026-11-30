import { describe, expect, test } from 'bun:test';
import {
  BareJS,
  BareRouter,
  Type,
  bareAuth,
  createToken,
  normalizePoolSize
} from '../src/index';

describe('Protocol, Header Injection, SSE & Sub-Router Isolation Audit', () => {
  // ── 1. CRLF / Header Injection in setCookie & redirect ──
  test('ctx.setCookie rejects or strips CRLF in cookie name, path, and domain', async () => {
    const app = new BareJS()
      .get('/cookie-crlf', async (ctx) => {
        await ctx.setCookie('safe', 'val', { path: '/\r\nX-Injected: 1', domain: 'example.com\r\nSet-Cookie: evil=1' });
        return { ok: true };
      })
      .get('/redirect-crlf', (ctx) => ctx.redirect('https://example.com/\r\nX-Evil: 1'));

    const r1 = await app.request('/cookie-crlf');
    const sc = r1.headers.get('set-cookie') || '';
    expect(sc).not.toContain('\r');
    expect(sc).not.toContain('\n');
    expect(r1.headers.get('x-injected')).toBeNull();

    const r2 = await app.request('/redirect-crlf');
    expect(r2.headers.get('x-evil')).toBeNull();
    const loc = r2.headers.get('location') || '';
    expect(loc).not.toContain('\r');
    expect(loc).not.toContain('\n');

    const hdrApp = new BareJS().get('/hdr', (ctx) => ctx.setHeader('X-Trace', 'ok\r\nX-Injected: evil').json({ ok: true }));
    const r3 = await hdrApp.request('/hdr');
    expect(r3.status).toBe(200);
    expect(r3.headers.get('x-injected')).toBeNull();
    expect(r3.headers.get('x-trace')).not.toContain('\r');
    expect(r3.headers.get('x-trace')).not.toContain('\n');
  });

  // ── 2. SSE Frame Injection Resistance (event / id with CRLF) ──
  test('ctx.sse strips CRLF from event and id fields to prevent SSE frame injection', async () => {
    const app = new BareJS().get('/sse', (ctx) =>
      ctx.sse(async (send) => {
        send('hello', 'msg\r\ndata: injected', '1\r\nevent: fake');
      })
    );

    const res = await app.request('/sse');
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain('\ndata: injected');
    expect(body).not.toContain('\nevent: fake');
  });

  // ── 3. JWT Malformed Segments, Invalid Base64 & nbf (Not Before) ──
  test('bareAuth rejects malformed JWT segments, invalid base64, and future nbf tokens', async () => {
    const SECRET = 'jwt-protocol-audit-secret-32chars!';
    const app = new BareJS().get('/me', bareAuth({ secret: SECRET }), (ctx) => ({ sub: ctx.user?.sub }));

    const badTokens = [
      '',
      'only-one-part',
      'two.parts',
      'one.two.three.four',
      '!!!.!!!.!!!',
      'eyJhbGciOiJIUzI1NiJ9.not-json.sig'
    ];

    for (const tok of badTokens) {
      const r = await app.request('/me', { headers: { authorization: `Bearer ${tok}` } });
      expect(r.status).toBe(401);
    }

    // Future nbf (Not Before)
    const futureNbf = await createToken(
      { sub: 'u1', nbf: Math.floor(Date.now() / 1000) + 3600, exp: Math.floor(Date.now() / 1000) + 7200 },
      SECRET
    );
    const rNbf = await app.request('/me', { headers: { authorization: `Bearer ${futureNbf}` } });
    expect(rNbf.status).toBe(401);
  });

  // ── 4. Sub-Router Middleware Isolation ──
  test('middleware mounted on /admin sub-router does not leak to /public routes', async () => {
    const admin = new BareRouter()
      .use((ctx) => ctx.status(401).json({ error: 'admin only' }))
      .get('/dashboard', () => ({ secret: true }));

    const app = new BareJS()
      .get('/public', () => ({ public: true }))
      .route('/admin', admin);

    const rPub = await app.request('/public');
    expect(rPub.status).toBe(200);
    expect(await rPub.json()).toEqual({ public: true });

    const rAdmin = await app.request('/admin/dashboard');
    expect(rAdmin.status).toBe(401);
  });

  // ── 5. Oversized Content-Length Header & Malformed JSON Body ──
  test('schemaValidator rejects forged huge Content-Length (413) and malformed/empty JSON (400)', async () => {
    const app = new BareJS().post(
      '/submit',
      { body: Type.Object({ name: Type.String() }), maxBodySize: 64 },
      (ctx) => ({ name: ctx.body.name })
    );

    const rHugeHdr = await app.request('/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '9999999' },
      body: '{"name":"ok"}'
    });
    expect(rHugeHdr.status).toBe(413);

    const rEmpty = await app.request('/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: ''
    });
    expect(rEmpty.status).toBe(400);

    const rBadJson = await app.request('/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"name":'
    });
    expect(rBadJson.status).toBe(400);
  });

  // ── 6. Pool Size Boundary Clamping & Zero-Pool Mode ──
  test('normalizePoolSize clamps extreme/invalid values and new BareJS(0) works cleanly', async () => {
    expect(normalizePoolSize(0)).toBe(0);
    expect(normalizePoolSize(-100)).toBe(0);
    expect(normalizePoolSize(NaN)).toBe(1024);
    expect(normalizePoolSize(999_999)).toBe(65_536);

    const app = new BareJS(0).get('/zero-pool', () => ({ ok: true }));
    const r = await app.request('/zero-pool');
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
    await app.stop();
    await app.stop(); // idempotent stop must not throw
  });
});
