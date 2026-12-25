import { describe, it, expect } from 'bun:test';
import { EventEmitter } from 'node:events';
import { gunzipSync } from 'node:zlib';
import { BareJS } from '../src/index';
import { BareEdge } from '../src/edge';
import { compress } from '../src/utils/compress';
import { etag } from '../src/utils/etag';
import { attachNodeWebSocket } from '../src/runtime/node-ws';
import { bareTransformer } from '../src/client/transformer';
import { getEcdsaTwinToken } from '../src/security/jwt-algs';
import { bareAuth, createToken, revokeToken, isTokenRevoked } from '../src/security/auth';
import {
  bareAuth as edgeAuth,
  createToken as edgeCreateToken,
  revokeToken as edgeRevokeToken,
  isTokenRevoked as edgeIsTokenRevoked
} from '../src/security/edge-auth';
import { idempotency } from '../src/security/idempotency';
import { idempotency as edgeIdempotency } from '../src/security/edge-idempotency';
import { cors } from '../src/security/cors';
import { securityHeaders } from '../src/security/headers';
import { isTrustedProxyIp, isValidHostHeader } from '../src/core/proxy-ip';
import { sendWebhook } from '../src/utils/webhooks';
import { devtools } from '../src/utils/devtools';
import { mcp } from '../src/utils/mcp';

function buildMaskedFrame(
  fin: boolean,
  opcode: number,
  payload: Uint8Array,
  mask = [0x11, 0x22, 0x33, 0x44]
): Buffer {
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const len = payload.byteLength;
  const header =
    len < 126
      ? [b0, 0x80 | len, ...mask]
      : [b0, 0x80 | 126, (len >> 8) & 0xff, len & 0xff, ...mask];
  const out = Buffer.alloc(header.length + len);
  Buffer.from(header).copy(out, 0);
  for (let i = 0; i < len; i++) {
    out[header.length + i] = payload[i]! ^ mask[i & 3]!;
  }
  return out;
}

describe('Phase 14 Post-Fix Adversarial Red-Team Follow-up', () => {
  describe('1. compress & etag pass-through stream integrity beyond maxSize', () => {
    it('preserves exact byte content across boundaries, shared ArrayBuffer slices, and single/multi chunks', async () => {
      for (const size of [4999, 5000, 5001, 20_000]) {
        const backing = new Uint8Array(size + 200);
        for (let i = 0; i < backing.length; i++) backing[i] = 65 + (i % 26);
        const view = backing.subarray(100, 100 + size);

        for (const mode of ['single', 'split'] as const) {
          const app = new BareJS();
          app.use(compress({ maxSize: 5000, minSize: 10 }));
          app.use(etag({ maxSize: 5000 }));
          app.get('/stream', () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  if (mode === 'single') {
                    controller.enqueue(view);
                  } else {
                    for (let off = 0; off < view.byteLength; off += 777) {
                      controller.enqueue(view.subarray(off, Math.min(off + 777, view.byteLength)));
                    }
                  }
                  controller.close();
                }
              }),
              { headers: { 'content-type': 'text/plain' } }
            )
          );

          const res = await app.fetch(
            new Request('http://localhost/stream', { headers: { 'accept-encoding': 'gzip' } })
          );
          expect(res.status).toBe(200);
          let got = new Uint8Array(await res.arrayBuffer());
          const enc = res.headers.get('content-encoding');
          if (size > 5000) {
            expect(enc).toBeNull();
            expect(res.headers.get('etag')).toBeNull();
          } else if (enc === 'gzip') {
            got = new Uint8Array(gunzipSync(got));
          }
          expect(got.byteLength).toBe(view.byteLength);
          expect(Buffer.compare(Buffer.from(got), Buffer.from(view))).toBe(0);
        }
      }
    });
  });

  describe('2. node-ws UTF-8 validation across fragmented frames', () => {
    const VALID_KEY = 'dGhlIHNhbXBsZSBub25jZQ==';
    const runWsFrames = async (frames: Buffer[]) => {
      const server = new EventEmitter() as any;
      const messages: any[] = [];
      const closeCodes: number[] = [];
      attachNodeWebSocket(
        server,
        {
          routes: new Map([['/ws', {}]]),
          adapter: {
            open() {},
            message(_ws, msg) { messages.push(msg); },
            close(_ws, code) { closeCodes.push(code); }
          }
        },
        new Set(),
        true
      );
      const sock: any = new EventEmitter();
      sock.written = [] as Buffer[];
      sock.destroyed = false;
      sock.write = (b: any) => { sock.written.push(Buffer.isBuffer(b) ? b : Buffer.from(b)); return true; };
      sock.end = (b?: any) => { if (b) sock.written.push(Buffer.isBuffer(b) ? b : Buffer.from(b)); sock.destroyed = true; };
      sock.destroy = () => { sock.destroyed = true; };

      server.emit('upgrade', { url: '/ws', headers: { 'sec-websocket-key': VALID_KEY } }, sock, Buffer.alloc(0));
      await new Promise((r) => setTimeout(r, 10));
      for (const f of frames) sock.emit('data', f);
      await new Promise((r) => setTimeout(r, 10));
      return { messages, closeCodes, destroyed: sock.destroyed };
    };

    it('accepts multi-byte UTF-8 sequences split across fragmented frames (with empty continuation & interleaved ping)', async () => {
      const eBytes = Buffer.from('é', 'utf8'); // [0xC3, 0xA9]
      const r1 = await runWsFrames([
        buildMaskedFrame(false, 0x1, eBytes.subarray(0, 1)),
        buildMaskedFrame(true, 0x0, eBytes.subarray(1))
      ]);
      expect(r1.messages).toEqual(['é']);
      expect(r1.closeCodes).toEqual([]);
      expect(r1.destroyed).toBe(false);

      const multi = Buffer.from('€😀', 'utf8'); // 3 + 4 bytes
      const r2 = await runWsFrames([
        buildMaskedFrame(false, 0x1, multi.subarray(0, 1)),
        buildMaskedFrame(false, 0x0, multi.subarray(1, 2)),
        buildMaskedFrame(false, 0x0, Buffer.alloc(0)),
        buildMaskedFrame(true, 0x9, Buffer.from('ping')),
        buildMaskedFrame(false, 0x0, multi.subarray(2, 5)),
        buildMaskedFrame(true, 0x0, multi.subarray(5))
      ]);
      expect(r2.messages).toEqual(['€😀']);
      expect(r2.closeCodes).toEqual([]);
      expect(r2.destroyed).toBe(false);
    });

    it('keeps a byte order mark at the start of a text message', async () => {
      const text = '\uFEFFa';
      const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x61]);
      const r = await runWsFrames([
        buildMaskedFrame(true, 0x1, bytes),
        buildMaskedFrame(false, 0x1, bytes.subarray(0, 2)),
        buildMaskedFrame(true, 0x0, bytes.subarray(2))
      ]);
      expect(r.messages).toEqual([text, text]);
      expect(r.closeCodes).toEqual([]);
    });

    it('rejects truncated, overlong, and surrogate UTF-8 sequences with 1007', async () => {
      const rTrunc = await runWsFrames([
        buildMaskedFrame(false, 0x1, Buffer.from([0xc3])),
        buildMaskedFrame(true, 0x0, Buffer.from([0x41]))
      ]);
      expect(rTrunc.closeCodes).toEqual([1007]);
      expect(rTrunc.destroyed).toBe(true);

      const rOverlong = await runWsFrames([buildMaskedFrame(true, 0x1, Buffer.from([0xc0, 0x80]))]);
      expect(rOverlong.closeCodes).toEqual([1007]);
      expect(rOverlong.destroyed).toBe(true);

      const rSurrogate = await runWsFrames([buildMaskedFrame(true, 0x1, Buffer.from([0xed, 0xa0, 0x80]))]);
      expect(rSurrogate.closeCodes).toEqual([1007]);
      expect(rSurrogate.destroyed).toBe(true);
    });
  });

  describe('3. BareEdge double-slash Request Proxy compatibility & clone()', () => {
    it('supports headers, signal, json, bodyUsed, and preserves normalized URL on req.clone()', async () => {
      const app = new BareEdge();
      app.post('/a/b', async (c) => {
        const req = c.req;
        const cloned = req.clone();
        const cloned2 = cloned.clone();
        const clonedText = await cloned.text();
        const jsonBody = await req.json();
        return c.json({
          url: req.url,
          cloneUrl: cloned.url,
          clone2Url: cloned2.url,
          isReq: req instanceof Request,
          ct: req.headers.get('content-type'),
          hasSignal: req.signal instanceof AbortSignal,
          clonedText,
          jsonBody,
          used: req.bodyUsed
        });
      });

      const res = await app.fetch(
        new Request('http://example.com//a///b/?x=1', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"ok":true}'
        })
      );
      expect(res.status).toBe(200);
      const data: any = await res.json();
      expect(data.url).toBe('http://example.com/a/b/?x=1');
      expect(data.cloneUrl).toBe('http://example.com/a/b/?x=1');
      expect(data.clone2Url).toBe('http://example.com/a/b/?x=1');
      expect(data.isReq).toBe(true);
      expect(data.ct).toBe('application/json');
      expect(data.hasSignal).toBe(true);
      expect(data.clonedText).toBe('{"ok":true}');
      expect(data.jsonBody).toEqual({ ok: true });
      expect(data.used).toBe(true);
    });
  });

  describe('4. bareTransformer static ReDoS guard', () => {
    it('blocks exponential & polynomial ReDoS patterns while accepting safe patterns', () => {
      const evilPatterns = [
        '(a|aa)+$',
        '(a|a)*$',
        '(a+)+$',
        '(a*)*b',
        '([a-z]+)*$',
        '(.*a){20}',
        '(a+){2,}$',
        '^(([a-z])+.)+[A-Z]([a-z])+$',
        '((a|a))+$',
        '(?:a|aa)+$',
        '(?=(a+))\\1+$',
        '(a+)\\1+$',
        '(?<n>a+)\\k<n>$',
        '(a?){25}a{25}',
        '(a{0,1}){25}a{25}',
        '(a?)+$',
        'a*a*a*a*b',
        '.*.*.*.*x',
        '.*a.*b.*c',
        'a*a*b',
        '(?:a*)(?:a*)b',
        '(a*|x)a*b',
        'a*(a*|x)b',
        'a{1,10}a{1,10}b',
        '(?=a+)+$',
        'a{999999}'
      ];

      for (const pat of evilPatterns) {
        const out = bareTransformer.deserialize({ $bare: 'regexp', v: [pat, ''] });
        expect(out instanceof RegExp).toBe(false);
      }

      const safePatterns: Array<[string, string]> = [
        ['^[a-z]+$', ''],
        ['ab+c', 'gi'],
        ['(ab)+', ''],
        ['(?:ab)+', ''],
        ['^\\d{3}-\\d{4}$', ''],
        ['(?:foo|bar)', ''],
        ['(foo|bar)baz', ''],
        ['[a-z]+@[a-z]+\\.com', ''],
        ['^/api/v\\d+/users$', ''],
        ['\\p{L}+', 'u'],
        ['a(b)?c', ''],
        ['^https?://[a-z0-9.-]+/[a-z0-9/_-]+$', 'i']
      ];

      for (const [pat, flags] of safePatterns) {
        const out = bareTransformer.deserialize({ $bare: 'regexp', v: [pat, flags] });
        expect(out instanceof RegExp).toBe(true);
      }
    });
  });

  describe('5. P-521 (ES512) ECDSA malleable twin token & end-to-end revocation', () => {
    it('generates valid P-521 twins, rejects malformed/non-canonical/s=0, and blocks twin after revocation in bareAuth & edgeAuth', async () => {
      const kp521 = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-521' },
        true,
        ['sign', 'verify']
      );

      const tok1 = await createToken({ sub: 'p521-node' }, kp521.privateKey, { alg: 'ES512' });
      const twin1 = getEcdsaTwinToken(tok1);
      expect(twin1).not.toBeNull();
      expect(twin1).not.toBe(tok1);
      expect(getEcdsaTwinToken(twin1!)).toBe(tok1);

      // Malformed / non-canonical / zero-s rejected
      expect(getEcdsaTwinToken(tok1 + '=')).toBeNull();
      expect(getEcdsaTwinToken(tok1.slice(0, -1) + '!')).toBeNull();
      const [h, p] = tok1.split('.');
      const zeroSig = Buffer.alloc(132).toString('base64url');
      expect(getEcdsaTwinToken(`${h}.${p}.${zeroSig}`)).toBeNull();

      // Node bareAuth: revoke original -> twin must be rejected
      const app = new BareJS();
      app.use(bareAuth({ publicKey: kp521.publicKey, algorithms: ['ES512'] }));
      app.get('/me', (c) => c.json({ ok: true }));
      expect((await app.fetch(new Request('http://x/me', { headers: { authorization: `Bearer ${tok1}` } }))).status).toBe(200);
      expect((await app.fetch(new Request('http://x/me', { headers: { authorization: `Bearer ${twin1}` } }))).status).toBe(200);
      revokeToken(tok1, 60_000);
      expect(isTokenRevoked(twin1!)).toBe(true);
      expect((await app.fetch(new Request('http://x/me', { headers: { authorization: `Bearer ${tok1}` } }))).status).toBe(401);
      expect((await app.fetch(new Request('http://x/me', { headers: { authorization: `Bearer ${twin1}` } }))).status).toBe(401);

      // Edge bareAuth: revoke twin -> original must be rejected
      const tok2 = await edgeCreateToken({ sub: 'p521-edge' }, kp521.privateKey, { alg: 'ES512' });
      const twin2 = getEcdsaTwinToken(tok2)!;
      const eApp = new BareEdge();
      eApp.use(edgeAuth({ publicKey: kp521.publicKey, algorithms: ['ES512'] }));
      eApp.get('/me', (c) => c.json({ ok: true }));
      expect((await eApp.fetch(new Request('http://x/me', { headers: { authorization: `Bearer ${tok2}` } }))).status).toBe(200);
      expect((await eApp.fetch(new Request('http://x/me', { headers: { authorization: `Bearer ${twin2}` } }))).status).toBe(200);
      edgeRevokeToken(twin2, 60_000);
      expect(edgeIsTokenRevoked(tok2)).toBe(true);
      expect((await eApp.fetch(new Request('http://x/me', { headers: { authorization: `Bearer ${tok2}` } }))).status).toBe(401);
      expect((await eApp.fetch(new Request('http://x/me', { headers: { authorization: `Bearer ${twin2}` } }))).status).toBe(401);
    });
  });

  describe('6. Idempotency %3A / delimiter collision resistance (Node & Edge)', () => {
    it('prevents key collisions across method, path, scope, and %3A-encoded keys', async () => {
      for (const kind of ['node', 'edge'] as const) {
        let hits = 0;
        const app: any = kind === 'node' ? new BareJS() : new BareEdge();
        const mw =
          kind === 'node'
            ? idempotency({ keyScope: (c) => c.req.headers.get('x-scope') ?? '' })
            : edgeIdempotency({ keyScope: (c: any) => c.req.headers.get('x-scope') ?? '' });
        app.use(mw);
        app.post('/a:b', () => new Response(`hit-${++hits}`));
        app.post('/a', () => new Response(`hit-${++hits}`));

        const vectors: Array<[string, string, string]> = [
          ['x:y', '/a', 'z'],
          ['x', '/a', 'y:z'],
          ['x', '/a:b', 'c'],
          ['x', '/a', 'b:c'],
          ['x', '/a', 'a:b'],
          ['x', '/a', 'a%3Ab'],
          ['x', '/a', 'a%253Ab'],
          ['x%3Ay', '/a', 'z']
        ];

        const responses: string[] = [];
        for (const [scope, path, key] of vectors) {
          const r = await app.fetch(
            new Request(`http://h${path}`, {
              method: 'POST',
              headers: { 'x-scope': scope, 'idempotency-key': key },
              body: '{}'
            })
          );
          responses.push(await r.text());
        }
        expect(new Set(responses).size).toBe(vectors.length);

        // Identical tuple replays cached response with X-Idempotent-Replayed header
        const replay = await app.fetch(
          new Request('http://h/a', {
            method: 'POST',
            headers: { 'x-scope': 'x:y', 'idempotency-key': 'z' },
            body: '{}'
          })
        );
        expect(await replay.text()).toBe('hit-1');
        expect(replay.headers.get('x-idempotent-replayed')).toBe('true');
      }
    });
  });

  describe('7. Immutable Response header merging (Response.redirect, immutable 204, multi Set-Cookie)', () => {
    it('clones immutable Responses instead of dropping CORS, securityHeaders, and Set-Cookie', async () => {
      const makeImmutable = (r: Response): Response => {
        Object.defineProperty(r, 'headers', {
          value: new Proxy(r.headers, {
            get(t, p) {
              if (p === 'set' || p === 'append' || p === 'delete') {
                return () => { throw new TypeError('Headers are immutable'); };
              }
              const v = Reflect.get(t, p, t);
              return typeof v === 'function' ? v.bind(t) : v;
            }
          })
        });
        return r;
      };

      const app = new BareJS();
      app.use(cors({ origin: 'https://ok.test', credentials: true }));
      app.use(securityHeaders());
      app.get('/redir', () => Response.redirect('https://example.com/x', 302));
      app.get('/imm204', (c) => {
        c.setCookie('s', '1');
        return makeImmutable(new Response(null, { status: 204 }));
      });
      app.get('/immCookies', (c) => {
        c.setCookie('c3', '3');
        const h = new Headers();
        h.append('set-cookie', 'a=1; Path=/');
        h.append('set-cookie', 'b=2; HttpOnly');
        return makeImmutable(new Response('ok', { status: 200, headers: h }));
      });

      const rRedir = await app.fetch(new Request('http://x/redir', { headers: { origin: 'https://ok.test' } }));
      expect(rRedir.status).toBe(302);
      expect(rRedir.headers.get('access-control-allow-origin')).toBe('https://ok.test');
      expect(rRedir.headers.get('x-content-type-options')).toBe('nosniff');

      const r204 = await app.fetch(new Request('http://x/imm204', { headers: { origin: 'https://ok.test' } }));
      expect(r204.status).toBe(204);
      expect(r204.headers.get('access-control-allow-origin')).toBe('https://ok.test');
      expect(r204.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r204.headers.get('set-cookie')).toContain('s=1');

      const rCk = await app.fetch(new Request('http://x/immCookies', { headers: { origin: 'https://ok.test' } }));
      expect(rCk.status).toBe(200);
      expect(rCk.headers.get('access-control-allow-origin')).toBe('https://ok.test');
      expect(rCk.headers.get('x-content-type-options')).toBe('nosniff');
      const cookies: string[] = (rCk.headers as any).getSetCookie ? (rCk.headers as any).getSetCookie() : [rCk.headers.get('set-cookie') || ''];
      expect(cookies.join('; ')).toContain('a=1');
      expect(cookies.join('; ')).toContain('b=2');
      expect(cookies.join('; ')).toContain('c3=3');
    });
  });

  describe('8. proxy-ip IPv4-mapped IPv6 CIDR & Host header validation', () => {
    it('matches IPv4-mapped IPv6 CIDRs against both IPv4 and ::ffff: peers and rejects dot-only/empty-label Host headers', () => {
      expect(isTrustedProxyIp('::ffff:10.0.0.5', ['::ffff:10.0.0.0/104'])).toBe(true);
      expect(isTrustedProxyIp('10.0.0.5', ['::ffff:10.0.0.0/104'])).toBe(true);
      expect(isTrustedProxyIp('10.0.0.5', ['::ffff:0:0/96'])).toBe(true);
      expect(isTrustedProxyIp('192.168.1.1', ['::ffff:10.0.0.0/104'])).toBe(false);
      expect(isTrustedProxyIp('2001:db8::1', ['2001:db8::/32'])).toBe(true);
      expect(isTrustedProxyIp('2001:db8::1', ['2001:db8::/129'])).toBe(false);

      expect(isValidHostHeader('.')).toBe(false);
      expect(isValidHostHeader('..')).toBe(false);
      expect(isValidHostHeader('foo..bar')).toBe(false);
      expect(isValidHostHeader('.example.com')).toBe(false);
      expect(isValidHostHeader(':80')).toBe(false);
      expect(isValidHostHeader('[::1::2]')).toBe(false);
      expect(isValidHostHeader('[::1]:65536')).toBe(false);
      expect(isValidHostHeader('example.com:443')).toBe(true);
      expect(isValidHostHeader('example.com.')).toBe(true);
      expect(isValidHostHeader('[::1]:8080')).toBe(true);
    });
  });

  describe('9. sendWebhook exotic IPv6 SSRF ranges', () => {
    it('blocks SIIT IPv4-translated, RFC 8215 local-use NAT64, and RFC 6666 discard-only IPv6 addresses', async () => {
      for (const u of [
        'http://[::ffff:0:127.0.0.1]/',
        'http://[64:ff9b:1::127.0.0.1]/',
        'http://[100::1]/',
        'http://[0:0:0:0:0:ffff:7f00:1]/',
        'http://[::ffff:169.254.169.254]/',
        'http://[2002:7f00:0001::]/'
      ]) {
        let threw = false;
        try {
          await sendWebhook(u, { a: 1 }, { secret: 's', retries: 0, timeoutMs: 250 });
        } catch (err: any) {
          threw = String(err?.message || '').includes('Blocked');
        }
        expect(threw).toBe(true);
      }
    });
  });

  describe('10. DevTools percent-encoded & case-variant self-target replay guard', () => {
    it('rejects percent-encoded and case-variant DevTools replay paths with 400', async () => {
      const app = new BareJS();
      app.use(devtools({ enabled: true, allowReplay: true }));
      app.get('/ping', () => 'pong');
      await app.fetch(new Request('http://localhost/ping'));

      for (const badPath of [
        '/__bare/api/clear',
        '/%5f%5fbare/api/clear',
        '/%5F%5Fbare/api/state',
        '/a/../%5f%5fbare/api/clear',
        '/__BARE/api/clear',
        '/%2e%2e/__bare/api/clear'
      ]) {
        const res = await app.fetch(
          new Request('http://localhost/__bare/api/replay', {
            method: 'POST',
            headers: { 'content-type': 'application/json', host: 'localhost', origin: 'http://localhost' },
            body: JSON.stringify({ method: 'POST', path: badPath })
          })
        );
        expect(res.status).toBe(400);
      }
    });
  });

  describe('11. MCP double-encoded traversal guard & exclude without leading slash', () => {
    it('excludes routes without leading slash and rejects double-encoded traversal params', async () => {
      const app = new BareJS();
      app.get('/admin/secret', () => ({ secret: 'TOP_SECRET' }));
      app.get('/files/*', (c) => ({ path: c.params['*'] }));
      app.get('/users/:id', (c) => ({ id: c.params.id }));
      app.use(mcp({ exclude: ['admin'] }));

      const listRes: any = await (
        await app.fetch(
          new Request('http://localhost/mcp', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
          })
        )
      ).json();
      const names = listRes.result.tools.map((t: any) => t.name);
      expect(names.some((n: string) => n.includes('admin'))).toBe(false);

      for (const w of ['../admin/secret', '%2e%2e/admin/secret', '%252e%252e/admin/secret']) {
        const res: any = await (
          await app.fetch(
            new Request('http://localhost/mcp', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/call',
                params: { name: 'get_files_wildcard', arguments: { wildcard: w } }
              })
            })
          )
        ).json();
        expect(res.error).toBeDefined();
      }
    });
  });
});
