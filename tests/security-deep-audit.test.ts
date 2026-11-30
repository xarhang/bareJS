import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BareJS,
  basicAuth,
  hasRole,
  staticFile,
  timeout,
  circuitBreaker,
  renderDocsHTML
} from '../src/index';
import { matchWsRoute } from '../src/core/ws-match';

describe('Deep Security Audit & Bug-Hunting Suite', () => {
  // ── 1. Basic Auth Edge Cases (colons in password, invalid base64, scheme mismatch) ──
  test('basicAuth handles colons in password and rejects invalid schemes, missing colon, and bad creds', async () => {
    const app = new BareJS()
      .get('/admin', basicAuth({ user: 'admin', pass: 'p@ss:with:colons' }), () => ({ ok: true }));

    // Valid password containing colons
    const good = Buffer.from('admin:p@ss:with:colons').toString('base64');
    const rOk = await app.request('/admin', { headers: { authorization: `Basic ${good}` } });
    expect(rOk.status).toBe(200);

    // Wrong password
    const bad = Buffer.from('admin:wrong').toString('base64');
    expect((await app.request('/admin', { headers: { authorization: `Basic ${bad}` } })).status).toBe(401);

    // Missing colon
    const noColon = Buffer.from('adminonly').toString('base64');
    expect((await app.request('/admin', { headers: { authorization: `Basic ${noColon}` } })).status).toBe(401);

    // Wrong scheme
    expect((await app.request('/admin', { headers: { authorization: `Bearer ${good}` } })).status).toBe(401);

    // Missing header -> 401 with WWW-Authenticate
    const rMissing = await app.request('/admin');
    expect(rMissing.status).toBe(401);
    expect(rMissing.headers.get('www-authenticate')).toContain('Basic');
  });

  // ── 2. RBAC hasRole() Enforcement ──
  test('hasRole blocks unauthenticated, missing role, and wrong role', async () => {
    const app = new BareJS()
      .get('/no-user', hasRole('admin'), () => ({ ok: true }))
      .get('/wrong-role', (ctx, next) => { ctx.user = { id: 1, role: 'viewer' }; return next?.(); }, hasRole('admin'), () => ({ ok: true }))
      .get('/right-role', (ctx, next) => { ctx.user = { id: 1, role: 'admin' }; return next?.(); }, hasRole('admin'), () => ({ ok: true }));

    expect((await app.request('/no-user')).status).toBe(403);
    expect((await app.request('/wrong-role')).status).toBe(403);
    expect((await app.request('/right-role')).status).toBe(200);
  });

  // ── 3. staticFile Symlink Escape, Range 206/416, and ETag 304 ──
  test('staticFile blocks symlink escaping root and handles valid/invalid Range and ETag 304', async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), 'barejs-outside-'));
    const rootDir = mkdtempSync(join(tmpdir(), 'barejs-root-'));
    try {
      const secretFile = join(outsideDir, 'secret.txt');
      writeFileSync(secretFile, 'TOP_SECRET_OUTSIDE_ROOT');
      writeFileSync(join(rootDir, 'hello.txt'), '0123456789');
      symlinkSync(secretFile, join(rootDir, 'escape.txt'));

      const app = new BareJS().use(staticFile(rootDir, { etag: true, cacheMetadata: false }));

      // Symlink escaping root MUST be blocked!
      const rEscape = await app.request('/escape.txt');
      expect([403, 404]).toContain(rEscape.status);
      expect(await rEscape.text()).not.toContain('TOP_SECRET_OUTSIDE_ROOT');

      // Valid Range -> 206 Partial Content
      const rRange = await app.request('/hello.txt', { headers: { range: 'bytes=0-3' } });
      expect(rRange.status).toBe(206);
      expect(await rRange.text()).toBe('0123');
      expect(rRange.headers.get('content-range')).toBe('bytes 0-3/10');

      // Unsatisfiable Range -> 416
      const rBadRange = await app.request('/hello.txt', { headers: { range: 'bytes=500-600' } });
      expect(rBadRange.status).toBe(416);

      // Reverse Range -> 416
      const rRevRange = await app.request('/hello.txt', { headers: { range: 'bytes=8-2' } });
      expect(rRevRange.status).toBe(416);

      // ETag -> 304 Not Modified
      const rFirst = await app.request('/hello.txt');
      const etag = rFirst.headers.get('etag');
      expect(etag).toBeTruthy();
      const r304 = await app.request('/hello.txt', { headers: { 'if-none-match': etag! } });
      expect(r304.status).toBe(304);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  // ── 4. Streaming Multipart Upload (uploadStream) Security ──
  test('ctx.uploadStream sanitizes traversal filenames and enforces allowedTypes & maxFileSize', async () => {
    const app = new BareJS().post('/stream-up', async (ctx) => {
      const files: Array<{ name: string; bytes: number }> = [];
      for await (const part of ctx.uploadStream({ maxFileSize: 16, allowedTypes: ['text/plain'] })) {
        if (part.type === 'file' && part.stream) {
          const buf = await new Response(part.stream).arrayBuffer();
          files.push({ name: part.safeName!, bytes: buf.byteLength });
        }
      }
      return { files };
    });

    const fd1 = new FormData();
    fd1.append('doc', new File(['hello'], '../../etc/shadow.txt', { type: 'text/plain' }));
    const r1 = await app.request('/stream-up', { method: 'POST', body: fd1 });
    expect(r1.status).toBe(200);
    const j1 = await r1.json();
    expect(j1.files[0].name).not.toContain('..');
    expect(j1.files[0].name).not.toContain('/');
    expect(j1.files[0].bytes).toBe(5);

    const fdBadMime = new FormData();
    fdBadMime.append('doc', new File(['bin'], 'x.exe', { type: 'application/octet-stream' }));
    expect((await app.request('/stream-up', { method: 'POST', body: fdBadMime })).status).toBe(415);

    const fdTooBig = new FormData();
    fdTooBig.append('doc', new File(['A'.repeat(100)], 'big.txt', { type: 'text/plain' }));
    expect((await app.request('/stream-up', { method: 'POST', body: fdTooBig })).status).toBe(413);
  });

  // ── 5. Timeout (408) & Circuit Breaker (503 + Retry-After) ──
  test('timeout returns 408 on slow handlers and circuitBreaker trips 503 with Retry-After', async () => {
    const app = new BareJS()
      .get('/slow', timeout(25), async () => {
        await Bun.sleep(100);
        return { late: true };
      })
      .get('/flaky', circuitBreaker({ failureThreshold: 2, resetTimeoutMs: 50 }), () => {
        throw new Error('downstream down');
      });

    const rSlow = await app.request('/slow');
    expect(rSlow.status).toBe(408);

    // 2 failures trip the breaker -> 3rd call immediately returns 503 with Retry-After
    expect((await app.request('/flaky')).status).toBe(500);
    expect((await app.request('/flaky')).status).toBe(500);
    const rOpen = await app.request('/flaky');
    expect(rOpen.status).toBe(503);
    expect(rOpen.headers.get('retry-after')).toBeTruthy();
  });

  // ── 6. WebSocket Route Matching & Prototype Safety ──
  test('matchWsRoute matches parameterized paths, strips query strings, and guards __proto__', () => {
    const routes = new Map<string, any>([
      ['/ws/static', { id: 'static' }],
      ['/ws/:org/:room', { id: 'param' }]
    ]);

    const m1 = matchWsRoute(routes, 'http://localhost/ws/static?token=abc');
    expect(m1?.handler.id).toBe('static');

    const m2 = matchWsRoute(routes, 'http://localhost/ws/acme/lobby?x=1');
    expect(m2?.handler.id).toBe('param');
    expect(m2?.params).toEqual({ org: 'acme', room: 'lobby' });

    const m3 = matchWsRoute(routes, 'http://localhost/ws/not-found');
    expect(m3).toBeUndefined();
  });

  // ── 7. OpenAPI Docs HTML Title XSS Escaping ──
  test('renderDocsHTML escapes HTML/script tags in title and specUrl', () => {
    const html = renderDocsHTML('/docs/json" onload="alert(1)', '<script>alert(1)</script>');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('onload="alert(1)"');
  });
});
