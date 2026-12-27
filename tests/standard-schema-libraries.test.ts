import { describe, expect, it } from 'bun:test';
import { toStandardJsonSchema } from '@valibot/to-json-schema';
import { type } from 'arktype';
import * as v from 'valibot';
import { BareJS, Z, standard } from '../src/index';
import { isStandardSchema } from '../src/security/validators';
import { mcp } from '../src/utils/mcp';

// The real packages: a schema of ArkType is a function, not an object (issue 109)
const libraries = {
  ArkType: { user: type({ name: 'string', 'age?': 'number' }), id: type({ id: '/^\\d+$/' }) },
  Valibot: {
    user: toStandardJsonSchema(v.object({ name: v.string(), age: v.optional(v.number()) })),
    id: toStandardJsonSchema(v.object({ id: v.pipe(v.string(), v.regex(/^\d+$/)) }))
  },
  Zod: { user: Z.object({ name: Z.string(), age: Z.number().optional() }), id: Z.object({ id: Z.string().regex(/^\d+$/) }) }
};
const post = (app: BareJS<any>, path: string, body: unknown) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

for (const [name, { user, id }] of Object.entries(libraries) as Array<[string, { user: any; id: any }]>) {
  describe(`schemas of ${name}`, () => {
    it('check the body, params, query, headers and cookies', async () => {
      const app = new BareJS();
      app.post('/body', { body: user }, (ctx) => ctx.body);
      app.get('/params/:id', { params: id }, (ctx) => ctx.params);
      app.get('/query', { query: id }, (ctx) => ctx.query);
      app.get('/headers', { headers: id }, () => 'ok');
      app.get('/cookies', { cookies: id }, () => 'ok');
      const good = await post(app, '/body', { name: 'a', age: 3 });
      expect([good.status, await good.json()]).toEqual([200, { name: 'a', age: 3 }]);
      expect((await post(app, '/body', { name: 1 })).status).toBe(400);
      const status = async (path: string, headers: Record<string, string> = {}) => (await app.request(path, { headers })).status;
      expect([await status('/params/7'), await status('/params/x')]).toEqual([200, 400]);
      expect([await status('/query?id=7'), await status('/query?id=x')]).toEqual([200, 400]);
      expect([await status('/headers', { id: '7' }), await status('/headers', { id: 'x' })]).toEqual([200, 400]);
      expect([await status('/cookies', { cookie: 'id=7' }), await status('/cookies', { cookie: 'id=x' })]).toEqual([200, 400]);
    });

    it('remove fields from the reply, and refuse a wrong one', async () => {
      const app = new BareJS();
      app.get('/one', { response: user }, () => ({ name: 'a', secret: 1 }) as any);
      app.get('/status', { response: { 200: user } }, () => ({ name: 'a', secret: 1 }) as any);
      app.get('/wrong', { response: user }, () => ({ name: 5 }) as any);
      expect(await (await app.request('/one')).json()).toEqual({ name: 'a' });
      expect(await (await app.request('/status')).json()).toEqual({ name: 'a' });
      expect((await app.request('/wrong')).status).toBe(500);
    });

    it('describe the route in the API docs and the MCP tool', async () => {
      const app = new BareJS();
      app.post('/users', { body: user }, (ctx) => ctx.body);
      app.docs('/docs', { title: 'x', version: '1' });
      app.use(mcp());
      const shape = { type: 'object', properties: { name: { type: 'string' }, age: { type: 'number' } }, required: ['name'] };
      const spec: any = await (await app.request('/docs/json')).json();
      expect(spec.paths['/users'].post.requestBody.content['application/json'].schema).toMatchObject(shape);
      const res = await app.request('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      });
      expect(((await res.json()) as any).result.tools[0].inputSchema).toMatchObject(shape);
    });

    it('work with standard()', async () => {
      expect(isStandardSchema(user)).toBe(true);
      const app = new BareJS().post('/x', standard(user), (ctx) => ctx.body);
      expect([(await post(app, '/x', { name: 'a' })).status, (await post(app, '/x', {})).status]).toEqual([200, 400]);
    });
  });
}

it('a schema of ArkType gives the type of ctx.body', () => {
  new BareJS().post('/x', { body: libraries.ArkType.user }, (ctx) => {
    const name: string = ctx.body.name;
    // @ts-expect-error: the schema has no such field
    ctx.body.missing;
    return name;
  });
});

it('a function that is not a schema is still refused', async () => {
  const app = new BareJS();
  app.post('/x', { body: (() => true) as any }, () => 'ran');
  expect((await post(app, '/x', {})).status).toBe(400);
});
