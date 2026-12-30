/** Answers to a body with very many errors, and what a stream or a guard of an unusual shape does. */
import { describe, expect, it } from 'bun:test';
import { type } from 'arktype';
import * as v from 'valibot';
import { z } from 'zod';
import { BareJS, Type } from '../src';
import { BareEdge } from '../src/edge';
import { standard, zod } from '../src/security/validators';
import { jsx, renderToReadableStream, streamResponse, Suspense } from '../src/utils/jsx';

const send = (app: any, path: string, body: string): Promise<Response> =>
  Promise.resolve(app.fetch(new Request(`http://localhost${path}`, { method: 'POST', body, headers: { 'content-type': 'application/json' } })));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (const [name, App] of [['BareJS', BareJS], ['BareEdge', BareEdge]] as Array<[string, any]>) {
  describe(`${name}: a body with very many errors`, () => {
    const lists: Array<[string, any]> = [['zod', z.record(z.string(), z.array(z.string()))], ['valibot', v.record(v.string(), v.array(v.string()))], ['arktype', type('Record<string, string[]>')]];
    for (const [lib, schema] of lists) {
      it(`${lib}: gets a short answer`, async () => {
        const app = new App().post('/', { body: schema }, () => 'ok').post('/old', lib === 'zod' ? zod(schema) : standard(schema), () => 'ok');
        const many = `{"a":[${Array(20_000).fill(0)}]}`;
        const longPath = `{"${'k'.repeat(20_000)}":[${Array(1000).fill(0)}]}`;
        for (const path of ['/', '/old']) {
          for (const body of [many, longPath]) {
            const res = await send(app, path, body);
            const text = await res.text();
            expect(res.status).toBe(400);
            expect(text.length).toBeLessThan(200_000);
            expect(text).toContain('string'); // it still says what is wrong
          }
        }
      });

      it(`${lib}: lists every error of a normal body`, async () => {
        const app = new App().post('/', { body: schema }, () => 'ok');
        const { error }: any = await (await send(app, '/', `{"a":[${Array(500).fill(0)}],"b":[1]}`)).json();
        expect(lib === 'zod' ? error.fieldErrors.a.length + error.fieldErrors.b.length : error.length).toBe(501);
      });
    }

    it('answers 400 when the wrong field has the name of a method of every object', async () => {
      const schema = z.object({}).catchall(z.number());
      const app = new App().post('/', { body: schema }, () => 'ok').post('/old', zod(schema), () => 'ok');
      for (const field of ['toString', 'valueOf', 'hasOwnProperty', 'a']) {
        for (const path of ['/', '/old']) {
          const res = await send(app, path, `{"${field}":"x"}`);
          expect([field, res.status]).toEqual([field, 400]);
          const answer: any = await res.json();
          expect(Object.keys((answer.error ?? answer.errors).fieldErrors)).toEqual([field]);
        }
      }
    });
  });

  it(`${name}: a guard of any shape stops the request`, async () => {
    const no = () => new Response('no', { status: 401 });
    const guards: Record<string, any> = {
      bound: function (this: any) { return this.no(); }.bind({ no }),
      proxy: new Proxy(async () => no(), {}),
      made: new Function('return new Response("no", { status: 401 })'),
      'a promise without async': () => new Promise((r) => setTimeout(() => r(no()), 1)),
      thenable: () => ({ then: (r: any) => r(no()) })
    };
    for (const [shape, guard] of Object.entries(guards)) {
      for (const end of [() => 'SECRET', () => ({ s: 'SECRET' }), (ctx: any) => ctx.json({ s: 'SECRET' })] as any[]) {
        const onRoute = new App().get('/', guard, end);
        const onApp = new App();
        onApp.use(guard);
        onApp.get('/', end);
        for (const app of [onRoute, onApp]) expect([shape, (await app.fetch(new Request('http://localhost/'))).status]).toEqual([shape, 401]);
      }
    }
  });

  it(`${name}: a macro that is off does not turn off the next one, and derive() cannot set a prototype`, async () => {
    const app = new App();
    app.macro({
      off: { beforeHandle: () => new Response('off', { status: 402 }) },
      auth: { beforeHandle: async () => new Response('no', { status: 401 }) },
      level: { beforeHandle: (_ctx: any, value: any) => new Response(String(value), { status: 403 }) }
    });
    app.derive(() => JSON.parse('{"__proto__":{"admin":true},"constructor":{"prototype":{"admin":true}},"fine":1}'));
    app.get('/a', { off: false, auth: 'x' }, () => 'SECRET').get('/b', { off: undefined, auth: 'x' }, () => 'SECRET').get('/c', { level: 0 }, () => 'SECRET');
    app.get('/d', { off: false }, (ctx: any) => ({ admin: ctx.admin ?? ({} as any).admin ?? null, fine: ctx.fine }));
    const ask = (path: string): Promise<Response> => Promise.resolve(app.fetch(new Request(`http://localhost${path}`)));
    expect([(await ask('/a')).status, (await ask('/b')).status, (await ask('/c')).status]).toEqual([401, 401, 403]);
    expect(await (await ask('/d')).json()).toEqual({ admin: null, fine: 1 });
  });
}

it('BareJS and BareEdge read a query value in the same way', async () => {
  const schemas: Record<string, any> = {
    number: Type.Object({ q: Type.Number() }), integer: Type.Object({ q: Type.Integer() }), boolean: Type.Object({ q: Type.Boolean() }),
    optional: Type.Object({ q: Type.Optional(Type.Number()) }), literal: Type.Object({ q: Type.Union([Type.Literal(1), Type.Literal('a')]) }), list: Type.Object({ q: Type.Array(Type.Number()) }),
    zod: z.object({ q: z.number() }), 'zod boolean': z.object({ q: z.boolean() }), valibot: v.object({ q: v.number() }), 'valibot list': v.object({ q: v.picklist(['a', '1']) })
  };
  const queries = ['q=1', 'q=1.5', 'q=', 'q=true', 'q=false', 'q=0', 'q=TRUE', 'q=a', 'q=1e3', 'q=0x10', 'q=NaN', 'q=Infinity', 'q=%201', 'q=1&q=2', 'q=null', 'q=9007199254740993', 'q=-0', 'q[]=1', ''];
  let good = 0;
  for (const [name, schema] of Object.entries(schemas)) {
    const apps = [BareJS, BareEdge].map((App: any) => new App().get('/', { query: schema }, (ctx: any) => ctx.json(ctx.query)));
    for (const query of queries) {
      const [a, b] = await Promise.all(apps.map(async (app: any) => { const res = await app.fetch(new Request(`http://localhost/?${query}`)); return [name, query, res.status, res.ok && await res.json()]; }));
      expect(b).toEqual(a);
      if (a![2] === 200) good++;
    }
  }
  expect(good).toBeGreaterThan(20);
});

describe('<Suspense>', () => {
  const Slow = async ({ ms, text, nested, fail }: any): Promise<any> => {
    await sleep(ms);
    if (fail) throw new Error('late');
    return nested ? jsx(Suspense, { fallback: '…', children: jsx(Slow, { ms: 5, text }) }) : text;
  };
  const page = (text: string, fail = false, ms = 10) => jsx('main', { children: [
    jsx(Suspense, { fallback: '…', children: jsx(Slow, { ms, text, nested: true, fail }) }),
    jsx(Suspense, { fallback: '…', children: jsx(Slow, { ms: 25 - ms, text, fail }) }),
    jsx(Suspense, { fallback: '…', children: jsx(Slow, { ms: 1, text: [null, undefined, false, true, text] }) })
  ] });

  it('a reader that leaves at any time causes no error', async () => {
    const errors: unknown[] = [];
    const note = (e: unknown) => { errors.push(e); };
    process.on('unhandledRejection', note);
    process.on('uncaughtException', note);
    try {
      for (const fail of [false, true]) {
        for (const reads of [0, 1, 2, 3]) {
          const reader = renderToReadableStream(page('x', fail)).getReader();
          for (let i = 0; i < reads; i++) await reader.read().catch(() => {});
          await reader.cancel('gone').catch(() => {});
        }
      }
      await sleep(60);
    } finally {
      process.off('unhandledRejection', note);
      process.off('uncaughtException', note);
    }
    expect(errors).toEqual([]);
  });

  it('pages that render at the same time do not mix', async () => {
    const pages = await Promise.all(Array.from({ length: 30 }, (_, i) => streamResponse(page(`<user${i}>`, false, i % 20)).text()));
    for (const [i, text] of pages.entries()) {
      expect(text.match(/user\d+/g)).toEqual([`user${i}`, `user${i}`, `user${i}`]);
      expect(text).not.toContain('<user');
      // Every place in the page is filled once
      expect((text.match(/id="B:\d+"/g) ?? []).map((x) => x.slice(6, -1)).sort()).toEqual((text.match(/id="S:\d+"/g) ?? []).map((x) => x.slice(6, -1)).sort());
    }
  });
});
