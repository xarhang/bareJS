import { afterEach, describe, expect, it } from 'bun:test';
import { Type } from '@sinclair/typebox';
import { createHmac } from 'node:crypto';
import {
  closeSync, mkdirSync, mkdtempSync, openSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BareJS, bareAuth, basicAuth, createToken } from '../src/index';
import { getDefaultRevokeTtlMs, getEcdsaTwinToken } from '../src/security/jwt-algs';
import { DEFAULT_FORMATS } from '../src/security/native-schema';
import { createProjectorEngine } from '../src/security/response-projector';
import { compileSingleSchema, unwrapSchema, validate } from '../src/security/validators';
import { runtime, setRuntime } from '../src/runtime';
import { openInside, openPlain } from '../src/utils/open-inside';
import { staticFile } from '../src/utils/static';

// Each test here fails when one check of the source is taken out, and was the only test to do so when it was added.

const isWin = process.platform === 'win32';
const b64 = (v: string | Uint8Array): string => Buffer.from(v).toString('base64url');
const SECRET = 's'.repeat(32);
const bearer = (token: string): Request => new Request('http://a.test/', { headers: { Authorization: `Bearer ${token}` } });
const guarded = (options: any): BareJS => {
  const app = new BareJS();
  app.get('/', bareAuth(options), () => ({ ok: true }));
  return app;
};
const hs256 = (payload: string, sig?: string): string => {
  const data = `${b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64(payload)}`;
  return `${data}.${sig ?? createHmac('sha256', SECRET).update(data).digest('base64url')}`;
};

const realNow = Date.now;
const realFetch = globalThis.fetch;
const realRuntime = runtime;
afterEach(() => {
  Date.now = realNow;
  globalThis.fetch = realFetch;
  setRuntime(realRuntime);
});

describe('tokens and passwords', () => {
  it('refuses a signature of the right length and alphabet that is not the right one', async () => {
    const app = guarded(SECRET);
    expect((await app.fetch(bearer(hs256('{"sub":"1"}')))).status).toBe(200);
    expect((await app.fetch(bearer(hs256('{"sub":"1"}', b64(new Uint8Array(32).fill(7)))))).status).toBe(401);
  });

  it('refuses exp and nbf that JSON turns into Infinity', async () => {
    const app = guarded(SECRET);
    expect((await app.fetch(bearer(hs256('{"exp":1e999}')))).status).toBe(401);
    expect((await app.fetch(bearer(hs256('{"nbf":-1e999}')))).status).toBe(401);
  });

  it('basicAuth() refuses credentials without a colon', async () => {
    const app = new BareJS();
    app.get('/', basicAuth({ user: 'admi', pass: 'admin' }), () => 'in');
    const ask = (text: string) => app.fetch(new Request('http://a.test/', { headers: { Authorization: `Basic ${Buffer.from(text).toString('base64')}` } }));
    expect((await ask('admi:admin')).status).toBe(200);
    // Without the check this reads as the user `admi` with the password `admin`
    expect((await ask('admin')).status).toBe(401);
  });

  it('revokes for one hour what does not have the three parts of a token', () => {
    const far = b64(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86_400 }));
    expect(getDefaultRevokeTtlMs(`h.${far}.s`)).toBeGreaterThan(80_000_000);
    expect(getDefaultRevokeTtlMs(`h.${far}`)).toBe(3_600_000);
    expect(getDefaultRevokeTtlMs(`h.${far}.s.x`)).toBe(3_600_000);
  });

  it('knows no second signature for a token without a payload or with a fourth part', () => {
    const header = b64('{"alg":"ES256"}');
    const sig = b64(new Uint8Array(64).fill(1));
    expect(getEcdsaTwinToken(`${header}.e30.${sig}`)?.startsWith(`${header}.e30.`)).toBe(true);
    expect(getEcdsaTwinToken(`${header}..${sig}`)).toBeNull();
    expect(getEcdsaTwinToken(`${header}.e30.${sig}.x`)).toBeNull();
  });

  it('bareAuth() with a revocation store always gives a promise', async () => {
    const mw = bareAuth({ secret: SECRET, revocationStore: { revoke: () => {}, isRevoked: async () => false } } as any);
    const ctx: any = { req: new Request('http://a.test/'), status: (status: number) => ({ send: (b: string) => new Response(b, { status }) }) };
    const reply: any = mw(ctx, (() => {}) as any);
    expect(reply).toBeInstanceOf(Promise);
    expect((await reply).status).toBe(401);
  });

  it('loads the keys also when they may be kept forever', async () => {
    const { privateKey, publicKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const jwk = await crypto.subtle.exportKey('jwk', publicKey);
    globalThis.fetch = (async () => Response.json({ keys: [jwk] })) as any;
    const app = guarded({ jwksUri: 'https://keys.test/jwks', algorithms: ['ES256'], jwksCacheTtlMs: Infinity });
    expect((await app.fetch(bearer(await createToken({ sub: '1' }, privateKey as any, { algorithm: 'ES256' } as any)))).status).toBe(200);
  });
});

describe('validation', () => {
  it('names the field of a wrong Type.Union body', async () => {
    const mw = validate(Type.Object({ v: Type.Union([Type.String(), Type.Null()]) }));
    const union = validate(Type.Union([Type.Object({ a: Type.String() }), Type.Object({ b: Type.String() })]));
    for (const [check, path] of [[mw, '/v'], [union, 'body']] as const) {
      const app = new BareJS();
      app.post('/', check, () => 'ok');
      const res = await app.fetch(new Request('http://a.test/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' }));
      const reply: any = await res.json();
      expect(res.status).toBe(400);
      expect(reply).toMatchObject({ code: 'VALIDATION_FAILED', path });
    }
  });

  it('counts the bytes of a byte order mark, which is not in the text', async () => {
    const app = new BareJS();
    app.post('/', async (ctx: any) => ctx.jsonBody(7));
    const send = (bytes: number[]) => {
      const req = new Request('http://a.test/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: new Uint8Array(bytes) });
      req.headers.delete('content-length');
      return app.fetch(req);
    };
    const text = [...Buffer.from('{"a":1}')];
    expect((await send(text)).status).toBe(200);
    expect((await send([0xef, 0xbb, 0xbf, ...text])).status).toBe(413);
  });

  it('an address without @ is no email', () => {
    expect(DEFAULT_FORMATS.email!('a@b.co')).toBe(true);
    expect(DEFAULT_FORMATS.email!('ab.co')).toBe(false);
  });

  it('multipleOf holds for very large numbers and for decimals', () => {
    const ok = (multipleOf: number, value: number): boolean => (compileSingleSchema({ type: 'number', multipleOf })(value) as any).ok;
    expect(ok(0.3, 1e15)).toBe(true);
    expect(ok(0.01, 1.13)).toBe(true);
    expect(ok(0.01, 1.135)).toBe(false);
  });

  it('keeps nested references fast', () => {
    const schema: any = { $ref: '#/$defs/N', $defs: { N: { type: 'object', properties: { n: { allOf: [{ $ref: '#/$defs/N' }, { $ref: '#/$defs/N' }] } } } } };
    let value: any = {};
    for (let i = 0; i < 24; i++) value = { n: value };
    const started = performance.now();
    expect((compileSingleSchema(schema)(value) as any).ok).toBe(true);
    // 2^24 checks without the memo, which take more than 10 s
    expect(performance.now() - started).toBeLessThan(2_000);
  }, 60_000);
});

describe('fields that a response schema does not name', () => {
  const { compileProjector } = createProjectorEngine({ compileSingleSchema, unwrapSchema });
  const D = { properties: { items: { properties: { c: { $ref: '#/$defs/D' } } } }, additionalProperties: false };
  const cases: Array<[string, any, any, any]> = [
    ['a schema that names nothing', {}, 1, 1],
    ['items twice', { allOf: [{ items: {} }, { items: [] }] }, [null], [null]],
    ['a pattern inside allOf', { allOf: [{ allOf: [{ patternProperties: { '^x_': {} } }] }, { additionalProperties: true }] }, { x_1: null }, { x_1: null }],
    ['a closed object without properties', { items: { anyOf: [{ anyOf: [{ properties: {}, additionalProperties: false }] }] } }, [{ name: 'x' }], [{}]],
    ['a closed definition behind two oneOf', { properties: { c: { oneOf: [{ oneOf: [{ $ref: '#/$defs/D' }] }] } }, $defs: { D } }, { c: { b: 'S' } }, { c: {} }],
    [
      'a tuple in one branch and a string in the other',
      { anyOf: [{ properties: { name: { prefixItems: [{ properties: {}, additionalProperties: false }] } } }, { properties: { id: {}, name: { type: 'string' } }, additionalProperties: false }] },
      { id: 2, name: [{ secret: 'S' }] },
      { name: [{}] }
    ],
    ['an empty oneOf', { allOf: [{ oneOf: [] }, { patternProperties: {} }] }, { x_1: 0.5 }, {}],
    ['items without a type', { items: {} }, [{ c: true }], [{ c: true }]],
    ['null', { properties: { id: { allOf: [{ properties: { a: {} } }] } } }, { id: null, s: 1 }, { id: null }]
  ];
  for (const [name, schema, value, expected] of cases) {
    it(name, () => expect(compileProjector(schema)(value)).toEqual(expected));
  }
});

describe.skipIf(isWin)('a file that changes while staticFile() answers', () => {
  const made: string[] = [];
  const T = 1_700_000_000;
  const write = (path: string, text: string, time = T): void => {
    writeFileSync(path, text);
    utimesSync(path, time, time);
  };
  const setup = () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'bare-gap-')));
    made.push(dir);
    const root = join(dir, 'root');
    mkdirSync(join(root, 'd'), { recursive: true });
    write(join(root, 'index.html'), 'the app');
    write(join(root, 'd', 'index.html'), 'hello');
    writeFileSync(join(dir, 'secret.txt'), 'SECRET');
    return { dir, root, file: join(root, 'd', 'index.html') };
  };
  const get = (mw: any, path: string, init: { method?: string; headers?: Record<string, string>; fallback?: boolean } = {}): Promise<Response> => mw(
    {
      req: new Request(`http://a.test${path}`, { method: init.method, headers: init.headers }),
      _isStaticFallback: init.fallback,
      status: (status: number) => ({ send: (b: string) => new Response(b, { status }) })
    },
    () => new Response('missing', { status: 404 })
  );
  /** Runs `change` after the file was found and before it is opened: only then does `staticFile()` ask for the runtime. */
  const between = (change: () => void): void => {
    let done = false;
    setRuntime(new Proxy(realRuntime, {
      get(target, key) {
        if (key === 'name' && !done) {
          done = true;
          change();
        }
        return (target as any)[key];
      }
    }));
  };
  afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it('refuses a symlink that leaves the folder', async () => {
    const { dir, root, file } = setup();
    const mw = staticFile(root);
    between(() => { rmSync(file); symlinkSync(join(dir, 'secret.txt'), file); });
    const res = await get(mw, '/d/');
    expect(await res.text()).toBe('Forbidden');
    expect(res.status).toBe(403);
  });

  const gone: Array<[string, (file: string, dir: string) => void]> = [
    ['was deleted', (file) => rmSync(file)],
    ['became a folder', (file) => { rmSync(file); mkdirSync(file); }],
    ['lost its folder to a file', (file) => { rmSync(join(file, '..'), { recursive: true }); writeFileSync(join(file, '..'), 'x'); }],
    ['became a socket', (file, dir) => { rmSync(file); renameSync(join(dir, 's'), file); }]
  ];
  for (const [name, change] of gone) {
    for (const spa of [false, true]) {
      it(`a file that ${name} is missing (spa: ${spa})`, async () => {
        const { dir, root, file } = setup();
        const server = createServer();
        await new Promise<void>((r) => server.listen(join(dir, 's'), r));
        try {
          const mw = staticFile(root, { spa });
          between(() => change(file, dir));
          const res = await get(mw, '/d/');
          expect([res.status, await res.text()]).toEqual([404, 'missing']);
        } finally {
          server.close();
        }
      });
    }
  }

  it('sends the length and the etag of the file that it opened', async () => {
    for (const [text, time] of [['a longer text', T], ['WORLD', T + 9], ['a longer text', T + 9]] as const) {
      const { root, file } = setup();
      const mw = staticFile(root);
      between(() => write(file, text, time));
      const res = await get(mw, '/d/');
      expect(await res.text()).toBe(text);
      expect(res.headers.get('etag')).toBe(`W/"${text.length.toString(16)}-${(time * 1000).toString(16)}"`);
    }
  });

  it('sends the compressed file that it checked', async () => {
    const { dir, root } = setup();
    write(join(root, 'a.js'), 'x'.repeat(100));
    write(join(root, 'real.br'), 'small');
    symlinkSync(join(root, 'real.br'), join(root, 'a.js.br'));
    const mw = staticFile(root, { precompressed: true });
    const headers = new Headers({ 'accept-encoding': 'br' });
    const req = new Request('http://a.test/a.js');
    Object.defineProperty(req, 'headers', {
      value: {
        get(name: string) {
          // Read after the checks and before the body
          if (name === 'range') { rmSync(join(root, 'real.br')); symlinkSync(join(dir, 'secret.txt'), join(root, 'real.br')); }
          return headers.get(name);
        }
      }
    });
    const res: Response = await mw({ req } as any, () => new Response('missing', { status: 404 }));
    expect(res.headers.get('content-encoding')).toBe('br');
    expect(await res.text()).toBe('small');
  });

  it('answers 403 for a file it knows that now leaves the folder, and keeps only `maxEntries` for `ttlMs`', async () => {
    const { dir, root } = setup();
    for (const n of ['1', '2', '3']) { mkdirSync(join(root, n)); write(join(root, n, 'index.html'), n); }
    const leave = (n: string) => { rmSync(join(root, n, 'index.html')); symlinkSync(join(dir, 'secret.txt'), join(root, n, 'index.html')); };
    let now = realNow();
    Date.now = () => now;
    const mw = staticFile(root, { cacheMetadata: { maxEntries: 2, ttlMs: 1_000 } });
    const status = async (n: string) => (await get(mw, `/${n}/`)).status;
    for (const n of ['1', '2', '3', '3']) expect(await status(n)).toBe(200);
    for (const n of ['1', '2', '3']) leave(n);
    // Not in the cache: a folder without an index.html. In the cache: a file that was replaced
    expect(await status('1')).toBe(404);
    expect(await status('2')).toBe(403);
    now += 1_001;
    expect(await status('3')).toBe(404);
  });

  it('does not answer HEAD for a fallback that is a folder', async () => {
    const { root } = setup();
    const mw = staticFile(root, { spa: true, spaFallback: 'd' });
    expect((await get(mw, '/nothing', { method: 'HEAD', fallback: true })).status).toBe(404);
  });

  it('never leaves the folder with an escaped slash', async () => {
    const { root } = setup();
    const mw = staticFile(root);
    expect((await get(mw, '/..%2f..%2fsecret.txt')).status).toBe(403);
  });

  it.skipIf(process.platform !== 'linux')('does not open a file that was deleted, and finds the place of the opened one', () => {
    const { root, file } = setup();
    const fd = openSync(file, 'r');
    try {
      const plain = openPlain(`/proc/self/fd/${fd}`, root);
      expect(plain?.realFile).toBe(file);
      plain?.close();
      // Another name for a folder inside the root
      symlinkSync(join(root, 'd'), join(root, 'e'));
      const opened = openInside(join(root, 'e', 'index.html'), root);
      expect(opened).not.toBeNull();
      opened?.close();
      rmSync(file);
      expect(openPlain(`/proc/self/fd/${fd}`, root)).toBeNull();
    } finally {
      closeSync(fd);
    }
  });
});
