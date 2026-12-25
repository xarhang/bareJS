import { expect, test } from 'bun:test';
import { BareJS } from '../src/index';
import { ON_NODE } from '../src/core/lazy-request';
import { BareEdge } from '../src/edge';
import { awsLambda } from '../src/adapters/aws-lambda';
import { idempotency } from '../src/security/idempotency';
import { formParams, readsForm } from '../src/utils/form-params';

test('formParams() reads the same as URLSearchParams', () => {
  const parts = ['a', 'b', '&', '=', '?', '+', '%', '%3D', '%26', '\n', '\u00e9', '\ud800', '#', ' '];
  // Every text of up to three parts, and each of them behind a question mark
  const texts = [''];
  for (let i = 0, from = 0; i < 3; i++) {
    const to = texts.length;
    for (; from < to; from++) for (const p of parts) texts.push(texts[from]! + p);
  }
  for (const text of texts.flatMap((t) => [t, `?${t}`])) expect([...formParams(text)]).toEqual([...new URLSearchParams(text)]);
});

test('formParams() reads a long text in linear time', () => {
  const start = performance.now();
  expect([...formParams('a&'.repeat(1_000_000)).keys()].length).toBe(1_000_000);
  expect(performance.now() - start).toBeLessThan(5000);
}, 60_000);

test('queryAll() keeps names without a value', async () => {
  const app = new BareJS().get('/', (c) => c.json(c.queryAll('a')));
  expect(await (await app.fetch(new Request('http://localhost/?a&b&a=1&a=&a%3D=2'))).json()).toEqual(['', '1', '']);
});

test('a JSON body of only a byte order mark gets one answer on every path', async () => {
  const app = new BareJS().post('/', { body: { type: 'object', properties: { a: { type: 'string' } } } }, () => 'ok');
  const server: any = await app.listen(0, '127.0.0.1');
  try {
    const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '\ufeff' };
    const port = server?.port ?? (app as any).server?.port;
    const [wire, direct] = [await fetch(`http://127.0.0.1:${port}/`, init), await app.fetch(new Request('http://localhost/', init))];
    expect(wire.status).toBe(400);
    expect(await wire.text()).toBe(await direct.text());
  } finally {
    await app.stop();
  }
});

const FORM_TYPES = ['application/x-www-form-urlencoded; charset=utf-8', 'application/x-www-form-urlencoded; x=multipart/form-data', 'text/plain, Application/X-WWW-Form-Urlencoded'];

test('a form is read as the runtime reads it', async () => {
  const boundary = 'multipart/form-data; boundary=x; y=application/x-www-form-urlencoded';
  const part = '--x\r\nContent-Disposition: form-data; name="f"\r\n\r\na&b\r\n--x--\r\n';
  const read = (req: Request) => req.formData().then((form) => JSON.stringify([...form]), () => 'refused');
  for (const type of [...FORM_TYPES, boundary, 'application/x-www-form-urlencoded, a/b', 'application/x-www-form-urlencodedx', 'text/plain']) {
    for (const body of ['a&b=1&a=2&c=%26+x&=y', '?a', '\ufeffa=1', new Uint8Array([97, 61, 255]), '', part]) {
      const make = () => new Request('http://localhost/', { method: 'POST', headers: { 'content-type': type }, body });
      expect(await read(readsForm(make()))).toBe(await read(make()));
    }
  }
  const used = readsForm(new Request('http://localhost/', { method: 'POST', headers: { 'content-type': FORM_TYPES[0]! }, body: 'a' }));
  await used.text();
  expect(await read(used)).toBe('refused');
});

test('no server path gives a name without a value to URLSearchParams, which is slow at many of them on some Node.js versions', async () => {
  const query = { type: 'object', properties: { a: { type: 'string' } } } as any;
  const app = new BareJS()
    .get('/all', (c) => c.json(c.queryAll('a')))
    .get('/query', (c) => c.json(c.query))
    .get('/schema', { query }, (c: any) => c.json(c.query))
    .post('/form', async (c) => c.json([...(await c.req.formData()).keys()]))
    .post('/copy', async (c) => {
      const copy = await c.req.clone().formData();
      // Both can be read
      return c.json([...copy.keys()].length === [...(await c.req.formData()).keys()].length ? [...copy.keys()] : 'differs');
    })
    .post('/once', idempotency(), async (c) => c.json([...(await c.req.formData()).keys()]))
    .post('/upload', async (c) => c.json((await c.upload()).fields));
  app.ws('/ws', { query, message() {} } as any);
  const edge = new BareEdge()
    .get('/query', (c) => c.json(c.query))
    .post('/form', async (c) => c.json([...(await c.req.formData()).keys()]))
    .post('/copy', async (c) => c.json([...(await c.req.clone().clone().formData()).keys()]));
  const hooked = new BareJS()
    .onRequest(() => undefined)
    .post('/form', async (c) => c.json([...(await c.req.formData()).keys()]));
  const server: any = await app.listen(0, '127.0.0.1');
  const port = server?.port ?? (app as any).server?.port;
  const Original = globalThis.URLSearchParams;
  const bare: string[] = [];
  globalThis.URLSearchParams = class extends Original {
    constructor(init?: any) {
      if (typeof init === 'string' && /(^|&)[^=&]+(&|$)/.test(init)) bare.push(init);
      super(init);
    }
  } as any;
  try {
    for (const path of ['/all', '/query', '/schema']) {
      expect((await app.fetch(new Request(`http://localhost${path}?a&b&a`))).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${port}${path}?a&b&a`)).status).toBe(200);
    }
    expect((await edge.fetch(new Request('http://localhost/query?a&b&a'))).status).toBe(200);
    await (app as any)._authorizeWs({ handler: (app as any).wsRoutes.get('/ws'), params: {} }, new Request('http://localhost/ws?a&b&a'), '127.0.0.1');
    // Bun and Deno read forms themselves, without this class
    if (ON_NODE) {
      for (const type of FORM_TYPES) {
        const init = { method: 'POST', headers: { 'content-type': type } };
        const chunked = () => ({ ...init, headers: { ...init.headers, 'idempotency-key': `${Math.random()}` }, body: new Blob(['a&b&a']).stream(), duplex: 'half' }) as any;
        expect(await (await fetch(`http://127.0.0.1:${port}/form`, { ...init, body: 'a&b&a' })).json()).toEqual(['a', 'b', 'a']);
        expect(await (await fetch(`http://127.0.0.1:${port}/once`, chunked())).json()).toEqual(['a', 'b', 'a']);
        const { body } = await awsLambda(app)({ version: '2.0', rawPath: '/form', headers: init.headers, body: 'a&b&a', requestContext: { http: { method: 'POST' } } } as any);
        expect(JSON.parse(body!)).toEqual(['a', 'b', 'a']);
        // Requests of the app, or of a server that calls `app.fetch()`
        for (const [target, path] of [[app, '/form'], [app, '/copy'], [edge, '/form'], [edge, '/copy'], [hooked, '/form']] as const) {
          expect(await (await target.fetch(new Request(`http://localhost${path}`, { ...init, body: 'a&b&a' }))).json()).toEqual(['a', 'b', 'a']);
        }
      }
      const upload = await fetch(`http://127.0.0.1:${port}/upload`, { method: 'POST', headers: { 'content-type': FORM_TYPES[1]! }, body: 'a&b&a' });
      expect(await upload.json()).toEqual({ a: '', b: '' });
    }
  } finally {
    globalThis.URLSearchParams = Original;
    await app.stop();
  }
  expect(bare).toEqual([]);
});
