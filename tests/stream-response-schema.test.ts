/** A `response` schema also holds for replies that are sent in parts: `ctx.sse()` and generators. */
import { afterAll, describe, expect, it } from 'bun:test';
import { type } from 'arktype';
import * as v from 'valibot';
import { z } from 'zod';
import { BareJS, Type } from '../src';
import { ON_NODE } from '../src/core/lazy-request';
import { BareEdge } from '../src/edge';
import { tryLoadUws } from '../src/runtime/uws';

const row = (id: number) => ({ id, secret: 'SECRET', inner: { ok: true, secret: 'SECRET' } });
const wait = () => new Promise((r) => setTimeout(r, 1));
async function* rows(...list: any[]): AsyncGenerator<any> { for (const item of list) { await null; yield item; } }
const Row = Type.Object({ id: Type.Number(), inner: Type.Object({ ok: Type.Boolean() }) });
const schemas: Record<string, any> = {
  TypeBox: Row,
  'JSON Schema': { type: 'object', properties: { id: { type: 'number' }, inner: { type: 'object', properties: { ok: { type: 'boolean' } } } }, required: ['id'] },
  Zod: z.object({ id: z.number(), inner: z.object({ ok: z.boolean() }) }),
  'Zod, async': z.object({ id: z.number(), inner: z.object({ ok: z.boolean() }) }).refine(async ({ id }) => { await new Promise((r) => setTimeout(r, 6 - id)); return true; }),
  Valibot: v.object({ id: v.number(), inner: v.object({ ok: v.boolean() }) }),
  ArkType: type({ '+': 'delete', id: 'number', inner: { '+': 'delete', ok: 'boolean' } })
};
const envelopes: Record<string, any> = {
  TypeBox: Type.Object({ data: Row }),
  Zod: z.object({ data: schemas.Zod }),
  Valibot: v.object({ data: schemas.Valibot, event: v.optional(v.string()) })
};
const LINE = (id: number) => `data: {"id":${id},"inner":{"ok":true}}\n\n`;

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
const engines = !ON_NODE ? [undefined] : asNode(tryLoadUws) !== null ? ['http', 'uws'] : ['http'];
const servers: any[] = [];
afterAll(() => { for (const s of servers) s.stop(true); });
/** The text of the reply, by `app.fetch()` and from a real server of each engine. */
const both = async (add: (app: any) => void): Promise<string[]> => {
  const app: any = new BareJS();
  add(app);
  const texts = [await (await app.fetch(new Request('http://localhost/'))).text()];
  for (const engine of engines) {
    const served: any = new BareJS();
    add(served);
    const server: any = asNode(() => served.listen(0, '127.0.0.1', false, engine ? { engine } : {}));
    await server.ready;
    servers.push(server);
    texts.push(await (await fetch(`http://127.0.0.1:${server.port}/`)).text());
  }
  return texts;
};

describe('ctx.sse() with a response schema', () => {
  for (const [name, schema] of Object.entries(schemas)) {
    it(`${name}: leaves out what the schema does not name`, async () => {
      for (const text of await both((app) => app.get('/', { response: schema }, (ctx: any) => ctx.sse(rows(row(1), row(2)))))) expect(text).toBe(LINE(1) + LINE(2));
      const sent = await both((app) => app.get('/', { response: schema }, (ctx: any) => ctx.sse((send: any, close: any) => {
        for (const id of [1, 2, 3, 4, 5]) send(row(id), 'row', String(id));
        close();
      })));
      for (const text of sent) expect(text).toBe([1, 2, 3, 4, 5].map((id) => `id: ${id}\nevent: row\n${LINE(id)}`).join(''));
    });
  }
  for (const [name, schema] of Object.entries(envelopes)) {
    it(`${name}: the schema can also describe the whole event`, async () => {
      for (const text of await both((app) => app.get('/', { response: schema }, (ctx: any) => ctx.sse(rows({ event: 'row', id: 7, retry: 5, data: row(1) }, row(2)))))) {
        expect(text).toBe(`id: 7\nevent: row\nretry: 5\n${LINE(1)}${LINE(2)}`);
      }
    });
  }

  it('uses the schema of the status, and leaves other statuses alone', async () => {
    const response = { 200: Type.Object({ id: Type.Number() }), 201: Type.Object({ inner: Row.properties.inner }) };
    for (const [set, want] of [
      [(ctx: any) => ctx.status(201).sse(rows(row(1))), 'data: {"inner":{"ok":true}}\n\n'],
      [(ctx: any) => ctx.sse(rows(row(1)), { status: 201 }), 'data: {"inner":{"ok":true}}\n\n'],
      [(ctx: any) => ctx.sse(rows(row(1))), 'data: {"id":1}\n\n'],
      [(ctx: any) => ctx.status(202).sse(rows({ a: 1 })), 'data: {"a":1}\n\n']
    ] as any[]) for (const text of await both((app) => app.get('/', { response }, set))) expect(text).toBe(want);
  });

  it('sends what the schema makes of a value, also nothing', async () => {
    for (const response of [z.any().transform(() => null), { 200: z.any().transform(() => null) }]) {
      for (const text of await both((app) => app.get('/', { response }, (ctx: any) => ctx.sse(rows(row(1)))))) expect(text).toBe('data: null\n\n');
    }
  });

  it('sends text, numbers and events without data as they are', async () => {
    const list = ['a', 'b\nc', 5, null, true, { event: 'ping' }, { data: '[DONE]' }];
    const texts = await both((app) => app.get('/', { response: Row }, (ctx: any) => ctx.sse(rows(...list))));
    const plain = await both((app) => app.get('/', (ctx: any) => ctx.sse(rows(...list))));
    expect(texts).toEqual(plain);
  });

  it('an object of a class is cleaned, whatever it calls itself', async () => {
    class User { id = 1; secret = 'SECRET'; get [Symbol.toStringTag]() { return 'User'; } }
    class Shown extends User { toJSON() { return { id: 1, secret: 'SECRET' }; } }
    const response = Type.Object({ id: Type.Number() });
    for (const text of await both((app) => app.get('/', { response }, (ctx: any) => ctx.sse(rows(new User(), new Shown(), new Date(0)))))) {
      expect(text).toBe('data: {"id":1}\n\ndata: {"id":1}\n\ndata: "1970-01-01T00:00:00.000Z"\n\n');
    }
  });

  it('lists and unions are cleaned too', async () => {
    const response = Type.Union([Type.Array(Row), Type.Object({ total: Type.Number() })]);
    for (const text of await both((app) => app.get('/', { response }, (ctx: any) => ctx.sse(rows([row(1)], { total: 1, secret: 'SECRET' }))))) {
      expect(text).toBe('data: [{"id":1,"inner":{"ok":true}}]\n\ndata: {"total":1}\n\n');
    }
  });

  it('ends the stream at an event that does not match, and sends nothing of it', async () => {
    for (const [name, schema] of Object.entries(schemas)) {
      for (const make of [(ctx: any) => ctx.sse(rows(row(1), { id: 'x', secret: 'SECRET' }, row(2))), (ctx: any) => ctx.sse(async (send: any) => { send(row(1)); await wait(); send({ id: 'x', secret: 'SECRET' }); send(row(2)); })]) {
        const app: any = new BareJS();
        app.get('/', { response: schema }, make);
        const reader = (await app.fetch(new Request('http://localhost/'))).body.getReader();
        let text = '';
        let error: any;
        try { for (let s = await reader.read(); !s.done; s = await reader.read()) text += new TextDecoder().decode(s.value); } catch (e) { error = e; }
        expect([name, text.replace(LINE(1), '')]).toEqual([name, '']);
        expect(String(error)).toContain('does not match the response schema');
      }
    }
  });
});

describe('a generator with a response schema', () => {
  const want = '{"id":1,"inner":{"ok":true}}\n{"id":2,"inner":{"ok":true}}\n';
  for (const [name, schema] of Object.entries(schemas)) {
    it(`${name}: leaves out what the schema does not name`, async () => {
      const handlers: any[] = [async function* () { yield row(1); yield row(2); }, async function* (_ctx: any) { yield row(1); await wait(); yield row(2); }, () => rows(row(1), row(2)), function* () { yield row(1); yield row(2); }];
      for (const handler of handlers) {
        for (const text of await both((app) => app.get('/', { response: schema }, handler))) expect(text).toBe(want);
        const edge: any = new BareEdge();
        edge.get('/', { response: { 200: schema } }, handler);
        expect(await (await edge.fetch(new Request('http://localhost/'))).text()).toBe(want);
      }
    });
  }

  it('is closed when the reader leaves or a part does not match', async () => {
    for (const App of [BareJS, BareEdge] as any[]) {
      for (const bad of [false, true]) {
        let closed = 0;
        const app = new App().get('/', { response: Row }, async function* () { try { yield row(1); yield bad ? { id: 'x', secret: 'SECRET' } : row(2); yield row(3); } finally { closed++; } });
        const reader = (await app.fetch(new Request('http://localhost/'))).body.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).not.toContain('SECRET');
        if (bad) expect(await reader.read().then(() => 'read', () => 'error')).toBe('error');
        else await reader.cancel();
        await wait();
        expect(closed).toBe(1);
      }
    }
  });
});
