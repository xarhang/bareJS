import { afterEach, describe, expect, it } from 'bun:test';
import * as Server from '../src/index';
import * as Edge from '../src/edge';
import * as Jwt from '../src/security/jwt-algs';
import { nodeDriver } from '../src/runtime/node';

const { getEcdsaTwinToken } = Jwt;

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const ecKey = async (kid: string) => {
  const pair: any = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { pair, jwk: { kty, crv, x, y, kid } as any };
};
const realFetch = globalThis.fetch;
const realNow = Date.now;
const realImport = crypto.subtle.importKey;
afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
  (crypto.subtle as any).importKey = realImport;
});

for (const [name, M, App] of [['server', Server, Server.BareJS], ['edge', Edge, Edge.BareEdge]] as any) {
  describe(`audit a05 (${name})`, () => {
    const guard = (...mws: any[]) => {
      const app = new App();
      app.get('/', ...mws, () => ({ ok: true }));
      return async (token: string) => (await app.request('/', { headers: { authorization: `Bearer ${token}` } })).status;
    };

    it('JWKS: a failing or empty endpoint is not fetched once per request, and recovers', async () => {
      const { pair, jwk } = await ecKey('k1');
      const good = await M.createToken({ sub: 'u' }, pair.privateKey, { kid: 'k1' });
      const junk = (kid: string) => `${b64({ alg: 'ES256', kid })}.${b64({})}.AAAA`;
      const down = [() => new Response('x', { status: 500 }), () => Response.json({ keys: [] }), () => Response.json({})];
      const hits = [0, 0, 0];
      let up = false;
      globalThis.fetch = (async (url: any) => {
        const n = Number(String(url).slice(-1));
        hits[n]!++;
        return up ? Response.json({ keys: [jwk] }) : down[n]!();
      }) as any;
      const calls = down.map((_, n) => guard(M.bareAuth({ jwksUri: `https://idp.test/${n}`, algorithms: ['ES256'] })));
      for (const [n, call] of calls.entries()) {
        for (let i = 0; i < 50; i++) expect(await call(junk(`z${i}`))).toBe(401);
        expect(hits[n]).toBeLessThanOrEqual(2);
      }
      up = true;
      await Bun.sleep(1050);
      for (const call of calls) expect(await call(good)).toBe(200);
    });

    it('JWKS: a 200 answer that is not a key set does not wipe the keys or extend their life', async () => {
      const { pair, jwk } = await ecKey('k1');
      const good = await M.createToken({ sub: 'u' }, pair.privateKey, { kid: 'k1' });
      let body: any = { keys: [jwk] };
      globalThis.fetch = (async () => Response.json(body)) as any;
      const call = guard(M.bareAuth({ jwksUri: 'https://idp.test/jwks', algorithms: ['ES256'], jwksCacheTtlMs: 60_000 }));
      expect(await call(good)).toBe(200);
      body = { error: 'busy' };
      expect(await call(`${b64({ alg: 'ES256', kid: 'zz' })}.${b64({})}.AAAA`)).toBe(401);
      expect(await call(good)).toBe(200);
      Date.now = () => realNow() + 61_000;
      expect(await call(good)).toBe(401);
    });

    it('JWKS: a key removed by a refresh during importKey is not cached', async () => {
      const a = await ecKey('old');
      const b = await ecKey('new');
      const oldTok = await M.createToken({ sub: 'u' }, a.pair.privateKey, { kid: 'old' });
      const newTok = await M.createToken({ sub: 'u' }, b.pair.privateKey, { kid: 'new' });
      let keys = [a.jwk];
      globalThis.fetch = (async () => Response.json({ keys })) as any;
      const call = guard(M.bareAuth({ jwksUri: 'https://idp.test/jwks', algorithms: ['ES256'] }));
      (crypto.subtle as any).importKey = async function (...args: any[]) {
        if (args[1]?.kid === 'old') await Bun.sleep(60);
        return (realImport as any).apply(crypto.subtle, args);
      };
      const first = call(oldTok);
      await Bun.sleep(20);
      keys = [b.jwk];
      expect(await call(newTok)).toBe(200);
      await first;
      expect(await call(oldTok)).toBe(401);
    });

    it('revokeToken() without a TTL lasts until the token expires', async () => {
      const call = guard(M.bareAuth('s'));
      const week = await M.createToken({ sub: 'w' }, 's', { expiresIn: '7d' });
      const forever = await M.createToken({ sub: 'f' }, 's');
      M.revokeToken(week);
      M.revokeToken(forever);
      Date.now = () => realNow() + 6 * 86_400_000;
      expect(await call(week)).toBe(401);
      expect(await call(forever)).toBe(401);
    });

    it('isRevoked() also sees the malleable twin of an ECDSA token', async () => {
      const { pair, jwk } = await ecKey('k');
      const tok = await M.createToken({ sub: 'u' }, pair.privateKey);
      const other = await M.createToken({ sub: 'v' }, pair.privateKey);
      const denied = new Set([tok]);
      for (const isRevoked of [(_p: any, t: string) => denied.has(t), async (_p: any, t: string) => denied.has(t),
        (_p: any, t: string) => (t === other ? false : Promise.resolve(denied.has(t)))]) {
        const call = guard(M.bareAuth({ publicKey: jwk, isRevoked }));
        expect(await call(tok)).toBe(401);
        expect(await call(getEcdsaTwinToken(tok)!)).toBe(401);
        expect(await call(other)).toBe(200);
      }
    });

    it('memory revocation still covers the twin', async () => {
      const { pair, jwk } = await ecKey('k');
      const tok = await M.createToken({ sub: 'u' }, pair.privateKey);
      const call = guard(M.bareAuth({ publicKey: jwk }));
      expect(await call(tok)).toBe(200);
      M.revokeToken(tok, 60_000);
      expect(await call(getEcdsaTwinToken(tok)!)).toBe(401);
    });

    it('basicAuth() without a user or password fails at startup', () => {
      expect(() => M.basicAuth({ user: undefined, pass: undefined })).toThrow();
      expect(() => M.basicAuth({ user: 'admin', pass: undefined })).toThrow();
    });

    it('hasRole() without a role fails at startup', () => {
      expect(() => M.hasRole(undefined)).toThrow();
      expect(() => M.hasRole('')).toThrow();
    });

    it('cors() refuses an async origin function instead of allowing every origin', async () => {
      for (const origin of [async () => false, async () => { throw new Error('db'); }] as any[]) {
        const app = new App();
        app.use(M.cors({ origin, credentials: true }));
        app.get('/', () => new Response('x'));
        const res = await app.request('/', { headers: { origin: 'https://evil.test' } });
        expect(res.status).toBe(500);
        expect(res.headers.get('access-control-allow-origin')).toBeNull();
      }
    });
  });
}

it('getDefaultRevokeTtlMs() is always a positive safe integer', () => {
  const tok = (p: unknown) => `${b64({})}.${b64(p)}.x`;
  for (const t of ['', 'jti', 'a.b', '..', 'a.b.c', 'a.b.c.d', tok(null), tok([]), tok({ exp: 1 }), tok({ exp: -1e308 }),
    tok({ exp: 1e308 }), tok({ exp: 'x' }), tok({ exp: 9e9 + 0.12345 }), tok({})]) {
    const ttl = Jwt.getDefaultRevokeTtlMs(t);
    expect(Number.isSafeInteger(ttl) && ttl >= 3600_000).toBe(true);
  }
});

it('Node.js bcrypt refuses passwords that would be cut at 72 bytes', async () => {
  const cfg: any = { algorithm: 'bcrypt', timeCost: 4, memoryCost: 0 };
  await expect(nodeDriver.password.hash('a'.repeat(73), cfg)).rejects.toThrow('72 bytes');
  await expect(nodeDriver.password.hash('ກ'.repeat(25), cfg)).rejects.toThrow('72 bytes');
  const h = await nodeDriver.password.hash('a'.repeat(72), cfg);
  expect(await nodeDriver.password.verify('a'.repeat(72), h)).toBe(true);
});
