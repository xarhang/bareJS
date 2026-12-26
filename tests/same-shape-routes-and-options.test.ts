import { describe, expect, test } from 'bun:test';
import { BareJS, compress } from '../src/index';
import { ON_NODE } from '../src/core/lazy-request';
import { tryLoadUws } from '../src/runtime/uws';

const TEXT = 'compress me '.repeat(500);

/** Runs without the stand-in for `Bun` that vitest sets, so that the server is the one of Node.js. */
const asNode = <T>(run: () => T): T => {
  const bun = (globalThis as any).Bun;
  if (ON_NODE) delete (globalThis as any).Bun;
  try {
    return run();
  } finally {
    if (ON_NODE && bun) (globalThis as any).Bun = bun;
  }
};
const hasUws = ON_NODE && asNode(tryLoadUws) !== null;

for (const engine of [undefined, 'http', 'uws'] as const) describe.skipIf(engine === 'uws' && !hasUws)(`two routes that differ only in the names of their parameters, ${engine ?? 'default'} engine`, () => {
  const orders = [['id', 'name'], ['name', 'id'], ['id', 'name', 'id'], ['id', 'name', 'x', 'name']];
  test('the last one answers, through the server as through app.fetch()', async () => {
    for (const names of orders) {
      const app = new BareJS();
      names.forEach((name, i) => {
        app.get(`/u/:${name}/end`, (ctx: any) => ({ i, params: ctx.params }));
        app.get(`/u/:${name}`, (ctx: any) => ({ i, params: ctx.params }));
      });
      // Another method of the first path stays
      app.post(`/u/:${names[0]}`, () => 'post');
      app.all('/v/:b/:a', () => 'all');
      app.get('/v/:a/:b', () => 'first');
      app.all('/v/:b/:a', () => 'all again');
      app.get('/v/:a/:b', () => 'last');
      const server: any = asNode(() => app.listen(0, '127.0.0.1', false, { engine } as any));
      await server.ready;
      try {
        const last = names.length - 1;
        for (const path of ['/u/7', '/u/7/end']) {
          const expected = { i: last, params: { [names[last]!]: '7' } };
          expect(await (await app.fetch(new Request(`http://localhost${path}`))).json()).toEqual(expected);
          expect(await (await fetch(`http://127.0.0.1:${server.port}${path}`)).json()).toEqual(expected);
        }
        expect(await (await fetch(`http://127.0.0.1:${server.port}/u/7`, { method: 'POST' })).text()).toBe('post');
        expect(await (await fetch(`http://127.0.0.1:${server.port}/v/1/2`)).text()).toBe('last');
      } finally {
        server.stop(true);
      }
    }
  });
});

describe('compress({ encodings }) from code without types', () => {
  const encodingFor = async (encodings: any): Promise<string | null> => {
    const app = new BareJS();
    app.use(compress({ encodings }));
    app.get('/', (ctx: any) => ctx.text(TEXT));
    const res = await app.fetch(new Request('http://localhost/', { headers: { 'Accept-Encoding': 'gzip, br, foo' } }));
    expect(res.status).toBe(200);
    if (!res.headers.get('Content-Encoding')) expect(await res.text()).toBe(TEXT);
    return res.headers.get('Content-Encoding');
  };

  test('a value that is not a list of known names does not break the replies', async () => {
    for (const wrong of ['', 'foo', 5, true, {}, [], ['foo'], [null]]) expect(await encodingFor(wrong)).toBe(null);
    expect(await encodingFor('gzip')).toBe('gzip');
    expect(await encodingFor(['foo', 'gzip'])).toBe('gzip');
    expect(await encodingFor(undefined)).toBe('br');
    expect(await encodingFor(null)).toBe('br');
  });
});

describe('a schema that has only a condition', () => {
  const statusFor = async (body: any, value: string): Promise<number> => {
    const app = new BareJS();
    app.post('/', { body }, () => 'ok');
    return (await app.fetch(new Request('http://localhost/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: value }))).status;
  };

  test('takes any JSON that fits, not just objects', async () => {
    const $defs = { a: { not: { type: 'string' } } };
    for (const schema of [{ not: { type: 'string' } }, { $ref: '#/$defs/a', $defs }, { if: { type: 'string' }, then: false }]) {
      expect(await statusFor(schema, '[]')).toBe(200);
      expect(await statusFor(schema, '{"a":1}')).toBe(200);
      expect(await statusFor(schema, '"x"')).toBe(400);
    }
  });

  test('a schema with properties still needs an object', async () => {
    const schema = { properties: { a: { type: 'string' } }, not: { required: ['b'] } };
    expect(await statusFor(schema, '[]')).toBe(400);
    expect(await statusFor(schema, '{"a":"x"}')).toBe(200);
    expect(await statusFor(schema, '{"a":"x","b":1}')).toBe(400);
  });
});
