import { expect, test } from 'bun:test';
import { BareJS } from '../src/index';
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
