import { afterEach, describe, expect, it } from 'bun:test';
import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import { BareJS, Hash } from '../src/index';
import { BareEdge, EdgeContext } from '../src/edge';
import * as server from '../src/security/auth';
import * as edge from '../src/security/edge-auth';
import { Context } from '../src/core/context';
import { importHmacKey } from '../src/core/web-crypto';
import { compileNativeCheck } from '../src/security/native-schema';
import { validate } from '../src/security/validators';
import { mcp } from '../src/utils/mcp';
import { sendWebhook, signWebhookPayload, verifyWebhook } from '../src/utils/webhooks';

const b64 = (x: unknown) => Buffer.from(JSON.stringify(x)).toString('base64url');
const hmacKey = () => crypto.subtle.importKey('raw', new Uint8Array(32).fill(7), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
const wrongSecrets = async (): Promise<[string, any][]> => [
  ['Promise', Promise.resolve('real')], ['object', {}], ['array', []], ['function', () => 'x'], ['CryptoKey', await hmacKey()], ['number', 5],
  ['true', true], ['String object', new String('real')], ['typed array', new Uint8Array([1, 2])], ['null', null], ['undefined', undefined], ['empty', '']
];
const hs = (kid: unknown, secret = 's', claims: object = { sub: 'u' }) => {
  const data = `${b64({ alg: 'HS256', kid })}.${b64(claims)}`;
  return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`;
};
const status = async (App: any, mw: any, token: string): Promise<number> => {
  const app = new App();
  app.get('/x', mw, () => new Response('in'));
  return (await app.fetch(new Request('http://localhost/x', { headers: { authorization: `Bearer ${token}` } }))).status;
};
const sides: [string, any, any][] = [['BareJS', BareJS, server], ['BareEdge', BareEdge, edge]];

describe('a secret that is not a non-empty string is refused', () => {
  for (const [name, App, M] of sides) {
    it(`${name}: bareAuth() and createToken()`, async () => {
      for (const [, secret] of await wrongSecrets()) {
        for (const algorithms of [undefined, ['HS256'], ['HS512'], ['RS256', 'HS256']]) {
          expect(() => M.bareAuth({ secret, algorithms })).toThrow(/secret must/);
        }
        expect(() => M.bareAuth(secret)).toThrow(/secret must/);
      }
      expect(() => M.bareAuth({ secret: undefined, jwksUri: 'https://idp.test/', algorithms: ['RS256', 'HS256'] })).toThrow(/secret must/);
      for (const [kind, secret] of await wrongSecrets()) {
        if (kind !== 'CryptoKey') await expect(M.createToken({ sub: 'u' }, secret)).rejects.toThrow(/secret must/);
        if (kind !== 'CryptoKey') await expect(M.createToken({ sub: 'u' }, secret, { algorithm: 'HS512' })).rejects.toThrow(/secret must/);
      }
    });

    it(`${name}: strings and keys keep working where they are documented`, async () => {
      const token = await M.createToken({ sub: 'u' }, 's');
      expect(await status(App, M.bareAuth('s'), token)).toBe(200);
      expect(await status(App, M.bareAuth({ secret: 's' }), token)).toBe(200);
      expect((await M.createToken({ sub: 'u' }, await hmacKey())).split('.').length).toBe(3);
      const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
      const signed = await M.createToken({ sub: 'u' }, pair.privateKey);
      expect(await status(App, M.bareAuth({ publicKey: pair.publicKey }), signed)).toBe(200);
      expect(await status(App, M.bareAuth({ publicKey: pair.publicKey, secret: undefined }), signed)).toBe(200);
    });

    it(`${name}: basicAuth()`, () => {
      expect(() => M.basicAuth({ user: 'ops', pass: '' })).toThrow(/pass/);
      for (const bad of [undefined, Promise.resolve('x'), {}, new Uint8Array(2)]) {
        expect(() => M.basicAuth({ user: 'ops', pass: bad })).toThrow();
        expect(() => M.basicAuth({ user: bad, pass: 'x' })).toThrow();
      }
      expect(typeof M.basicAuth({ user: '', pass: 'x' })).toBe('function');
    });
  }

  it('signed cookies', async () => {
    const init = { headers: { cookie: `user=admin.${createHmac('sha256', '[object Promise]').update('user=admin').digest('base64url')}` } };
    for (const [, secret] of await wrongSecrets()) {
      for (const ctx of [new Context(new Request('http://localhost/', init)), new EdgeContext(new Request('http://localhost/', init))] as any[]) {
        await expect((async () => ctx.getSignedCookie('user', secret))()).rejects.toThrow(/secret must/);
        await expect((async () => ctx.setCookie('user', 'admin', { secret }))()).rejects.toThrow(/secret must/);
        expect(ctx._setCookies).toBeUndefined();
        ctx.setCookie('plain', 'x', { path: '/' });
        expect(ctx._setCookies.length).toBe(1);
      }
    }
  });

  it('webhooks, HMAC keys and password hashes', async () => {
    for (const [kind, secret] of await wrongSecrets()) {
      await expect(importHmacKey(secret)).rejects.toThrow(/secret must/);
      await expect(signWebhookPayload('{}', secret)).rejects.toThrow(/secret must/);
      let sent = 0;
      const fetchImpl = (async () => { sent++; return new Response(); }) as any;
      await expect(sendWebhook('https://x.test/', {}, { secret, fetchImpl })).rejects.toThrow(/secret must/);
      expect(sent).toBe(0);
      expect(() => verifyWebhook({ secret })).toThrow(/secret/);
      // An empty slot of a rotation is left out, a wrong type is not
      if (['undefined', 'null', 'empty'].includes(kind)) expect(typeof verifyWebhook({ secret: ['good', secret] })).toBe('function');
      else expect(() => verifyWebhook({ secret: ['good', secret] })).toThrow(/secret must/);
      if (kind !== 'empty') await expect(Hash.make(secret)).rejects.toThrow(/Password/);
    }
    const hash = await Hash.make('[object Promise]');
    expect(await Hash.verify(Promise.resolve('x') as any, hash)).toBe(false);
    expect(await Hash.verify('[object Promise]', hash)).toBe(true);
  });

  it('the error does not show the secret', () => {
    expect(() => server.bareAuth({ secret: ['hunter2'] as any })).toThrow(/^\[BareJS Auth\] bareAuth\(\) secret must be a string, got Array$/);
  });
});

describe('JWT kid and JWKS', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const good = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const rs = (kid?: string) => {
    const data = `${b64({ alg: 'RS256', kid })}.${b64({ sub: 'u' })}`;
    return `${data}.${sign('sha256', Buffer.from(data), pair.privateKey).toString('base64url')}`;
  };

  for (const [name, App, M] of sides) {
    it(`${name}: refuses a kid that is not a string`, async () => {
      for (const kid of [7, {}, null, [], true]) {
        expect(await status(App, M.bareAuth('s'), hs(kid))).toBe(401);
        expect(await status(App, M.bareAuth({ secret: 's', algorithms: ['HS256', 'HS384'] }), hs(kid))).toBe(401);
      }
      for (const kid of ['k', '', undefined]) expect(await status(App, M.bareAuth('s'), hs(kid))).toBe(200);
      await expect(M.createToken({ sub: 'u' }, 's', { kid: 7 })).rejects.toThrow(/kid/);
    });

    it(`${name}: skips bad JWKS entries`, async () => {
      const bad = [null, 7, 'x', [], {}, { kid: 'k1' }, { kty: 'RSA' }, { kty: 'RSA', kid: 'k1' }, { kty: 'RSA', kid: 'k1', n: good.n }];
      for (const keys of [...bad.map((entry) => [entry, good]), [...bad, good], [good, ...bad]]) {
        globalThis.fetch = (async () => Response.json({ keys })) as any;
        for (const kid of ['k1', undefined]) expect(await status(App, M.bareAuth({ jwksUri: 'https://idp.test/' }), rs(kid))).toBe(200);
      }
      globalThis.fetch = (async () => Response.json({ keys: bad })) as any;
      for (const kid of ['k1', undefined]) expect(await status(App, M.bareAuth({ jwksUri: 'https://idp.test/' }), rs(kid))).toBe(401);
      // A key of another issuer still does not verify
      const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' });
      globalThis.fetch = (async () => Response.json({ keys: [null, { ...other, kid: 'k1' }] })) as any;
      expect(await status(App, M.bareAuth({ jwksUri: 'https://idp.test/' }), rs('k1'))).toBe(401);
    });
  }
});

const post = (app: any, path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
  app.fetch(new Request(`http://localhost${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }));

describe('schemas', () => {
  it('an invalid regex in patternProperties throws where one in pattern does', () => {
    for (const bad of [
      { type: 'object', properties: { a: { type: 'string', pattern: '([' } } },
      { type: 'object', patternProperties: { '([': { type: 'string' } } },
      { type: 'object', properties: { a: { type: 'array', items: { patternProperties: { '([': {} } } } } }
    ]) {
      expect(() => compileNativeCheck(bad)).toThrow(/regular expression/i);
      expect(() => validate(bad)).toThrow(/regular expression/i);
      for (const part of ['body', 'query', 'params', 'headers', 'response']) {
        expect(() => new BareJS().post('/b', { [part]: bad } as any, () => 'x')).toThrow(/regular expression/i);
      }
    }
    expect(compileNativeCheck({ type: 'object', patternProperties: { '^a': { type: 'string' } } })({ a1: 1 }).ok).toBe(false);
  });

  it('Type.Optional() survives a schema that TypeBox cannot compile', async () => {
    const run = async (body: any, value: unknown, stripUnknown = false) => {
      const app = new BareJS();
      app.post('/b', { body, stripUnknown }, (c: any) => c.json({ body: c.body ?? null }));
      return (await post(app, '/b', value)).status;
    };
    const unsafe = Type.Unsafe({ type: 'string' });
    for (const strip of [false, true]) {
      const all = Type.Object({ a: Type.Optional(unsafe), b: Type.Optional(Type.Number()) });
      expect(await run(all, {}, strip)).toBe(200);
      expect(await run(all, { a: 'x' }, strip)).toBe(200);
      expect(await run(all, { a: 1 }, strip)).toBe(400);
      expect(await run(all, { b: 'x' }, strip)).toBe(400);
      expect(await run(Type.Object({ "q'": Type.Optional(Type.String()) }, { additionalProperties: false }), {}, strip)).toBe(200);
      expect(await run(Type.Object({ a: unsafe, b: Type.Optional(unsafe) }), { b: 'x' }, strip)).toBe(400);
      expect(await run({ type: 'object', properties: { a: { type: 'string' } } }, {}, strip)).toBe(400);
    }
    const app = new BareJS();
    app.post('/b', { body: Type.Optional(Type.Object({ a: unsafe })) }, () => 'in');
    expect((await app.fetch(new Request('http://localhost/b', { method: 'POST' }))).status).toBe(200);
    expect((await post(app, '/b', {})).status).toBe(400);
  });
});

describe('JSON-RPC', () => {
  const calls: string[] = [];
  const app = new BareJS();
  app.rpc('/rpc', {
    nothing: () => { calls.push('nothing'); },
    zero: () => 0,
    fail: () => { calls.push('fail'); throw new Error('x'); },
    refuse: async () => { throw Object.assign(new Error('no'), { status: 403 }); }
  });
  const call = (method: unknown, id?: unknown) => ({ jsonrpc: '2.0', method, ...(id === undefined ? {} : { id }) });

  it('a handler that returns nothing gives result: null', async () => {
    expect(await (await post(app, '/rpc', call('nothing', 1))).json()).toEqual({ jsonrpc: '2.0', result: null, id: 1 });
    expect(await (await post(app, '/rpc', call('zero', null))).json()).toEqual({ jsonrpc: '2.0', result: 0, id: null });
  });

  it('a notification is never answered, also when it fails', async () => {
    calls.length = 0;
    for (const body of [call('fail'), call('refuse'), call('unknown'), call('nothing'), [call('fail'), call('unknown'), call('nothing')]]) {
      const res = await post(app, '/rpc', body);
      expect(res.status).toBe(204);
      expect(await res.text()).toBe('');
    }
    expect(calls).toEqual(['fail', 'nothing', 'fail', 'nothing']);
    const mixed = await (await post(app, '/rpc', [call('fail'), call('fail', 'a'), call('unknown'), call('unknown', 2), 5])).json();
    expect(mixed.map((r: any) => [r.id, r.error.code])).toEqual([['a', -32603], [2, -32601], [null, -32600]]);
    // Not a valid request, so not a notification either
    expect((await (await post(app, '/rpc', { jsonrpc: '2.0', method: 1 })).json()).error.code).toBe(-32600);
  });

  it('an id of another type is an invalid request', async () => {
    calls.length = 0;
    for (const id of [{ toString: 1 }, [1], true]) {
      expect(await (await post(app, '/rpc', call('nothing', id))).json()).toEqual({ jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' }, id: null });
    }
    expect(calls).toEqual([]);
  });
});

describe('MCP', () => {
  const app = new BareJS();
  let hits = 0;
  app.get('/u/:id', (c: any) => { hits++; return c.json({ id: c.params.id, q: c.query.q }); });
  app.get('/files/*', () => { hits++; return 'file'; });
  app.use(mcp({ prompts: [{ name: 'p', get: (args) => [{ role: 'user', content: { type: 'text', text: String(args.who) } }] }] }));
  const odd = { toString: 1, valueOf: 1 };
  const rpc = (method: unknown, params?: unknown, id: unknown = 1) => post(app, '/mcp', { jsonrpc: '2.0', id, method, params });

  it('answers odd values with a JSON-RPC error', async () => {
    const wrong: [unknown, unknown][] = [
      ...[odd, [odd], 5, null, undefined, '', 'unknown'].map((name): [unknown, unknown] => ['tools/call', { name }]),
      ...[odd, [odd]].flatMap((v): [unknown, unknown][] => [
        ['tools/call', { name: 'get_u_by_id', arguments: { id: v } }],
        ['tools/call', { name: 'get_u_by_id', arguments: { id: '1', q: v } }],
        ['tools/call', { name: 'get_files_wildcard', arguments: { wildcard: v } }],
        ['prompts/get', { name: 'p', arguments: { who: v } }],
        ['prompts/get', { name: v }],
        ['resources/read', { uri: v }]
      ])
    ];
    for (const [method, params] of wrong) {
      const res = await rpc(method, params);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect([body.id, body.error?.code]).toEqual([1, -32602]);
    }
    expect(hits).toBe(0);
    for (const res of [await rpc(odd), await rpc('ping', {}, odd), await rpc('tools/call', { name: 'get_u_by_id' }, [odd])]) {
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe(-32600);
    }
    expect(await (await rpc('ping', {}, { a: 1 })).json()).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
  });

  it('still answers normal calls, and no notification', async () => {
    const ok = await (await rpc('tools/call', { name: 'get_u_by_id', arguments: { id: 7, q: true } }, 'a')).json();
    expect([ok.id, ok.result.isError, JSON.parse(ok.result.content[0].text)]).toEqual(['a', false, { id: '7', q: 'true' }]);
    expect((await (await rpc('prompts/get', { name: 'p', arguments: { who: 5 } })).json()).result.messages[0].content.text).toBe('5');
    for (const method of ['tools/call', 'unknown', 'notifications/x']) {
      const res = await post(app, '/mcp', { jsonrpc: '2.0', method, params: { name: odd } });
      expect([res.status, await res.text()]).toEqual([202, '']);
    }
  });
});

it('EdgeContext.send() answers like Context.send()', async () => {
  for (const code of [200, 201, 399, 400, 404, 500]) {
    const [a, b] = [Context, EdgeContext].map((C: any) => new C(new Request('http://localhost/')).status(code).send('m', { extra: 1 }) as Response);
    expect([b!.status, await b!.json()]).toEqual([a!.status, await a!.json()]);
  }
  const res = new EdgeContext(new Request('http://localhost/')).status(404).send('gone');
  expect(await res.json()).toEqual({ status: 'error', msg: 'gone' });
});
