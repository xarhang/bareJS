import { expect, test } from 'bun:test';
import { BareJS } from '../src/index';
import { ON_NODE } from '../src/core/lazy-request';
import { BareEdge } from '../src/edge';
import { formParams } from '../src/utils/form-params';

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

test('no server path gives a name without a value to URLSearchParams, which is slow at many of them on some Node.js versions', async () => {
  const query = { type: 'object', properties: { a: { type: 'string' } } } as any;
  const app = new BareJS()
    .get('/all', (c) => c.json(c.queryAll('a')))
    .get('/query', (c) => c.json(c.query))
    .get('/schema', { query }, (c: any) => c.json(c.query))
    .post('/form', async (c) => c.json([...(await c.req.formData()).keys()]));
  app.ws('/ws', { query, message() {} } as any);
  const edge = new BareEdge()
    .get('/query', (c) => c.json(c.query));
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
    if (ON_NODE) {
      const res = await fetch(`http://127.0.0.1:${port}/form`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'a&b&a' });
      expect(await res.json()).toEqual(['a', 'b', 'a']);
    }
  } finally {
    globalThis.URLSearchParams = Original;
    await app.stop();
  }
  expect(bare).toEqual([]);
});
