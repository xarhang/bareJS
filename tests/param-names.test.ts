/** Names such as `:user-id` or `:ລະຫັດ` work in a route, so the docs, `mcp()` and `bareClient()` have to know them too. */
import { describe, expect, it } from 'bun:test';
import { bareClient } from '../src/client';
import { BareJS } from '../src/core/bare';
import { BareEdge, generateOpenAPISpec } from '../src/edge';
import { mcp } from '../src/utils/mcp';

const PATHS: Array<[string, string, string[]]> = [
  ['/users/:user-id', '/users/{user-id}', ['user-id']],
  ['/files/:name.json', '/files/{name.json}', ['name.json']],
  ['/ids/:ລະຫັດ', '/ids/{ລະຫັດ}', ['ລະຫັດ']],
  ['/years/:the-year{[0-9]{4}}', '/years/{the-year}', ['the-year']],
  ['/a/:id/b/:id-2', '/a/{id}/b/{id-2}', ['id', 'id-2']],
  ['/plain/:id', '/plain/{id}', ['id']]
];

for (const App of [BareJS, BareEdge] as any[]) {
  describe(`names of path parameters on ${App.name}`, () => {
    it('are in the OpenAPI document', () => {
      for (const [path, shown, names] of PATHS) {
        const app = new App();
        app.get(path, (ctx: any) => ctx.params);
        const paths: any = generateOpenAPISpec(app.routes).paths;
        expect(Object.keys(paths)).toEqual([shown]);
        expect(paths[shown].get.parameters.map((p: any) => [p.name, p.in, p.required])).toEqual(names.map((n) => [n, 'path', true]));
      }
    });
  });
}

const callTool = async (app: any, name: string, args: any): Promise<any> => {
  const res = await app.fetch(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: name ? 'tools/call' : 'tools/list', params: name ? { name, arguments: args } : {} })
  }));
  return (await res.json() as any).result;
};

describe('names of path parameters', () => {
  it('are arguments of the tools of mcp()', async () => {
    const app = new BareJS();
    for (const [path] of PATHS) app.get(path, (ctx) => ctx.json(ctx.params));
    app.get('/opt/:the-lang?', (ctx) => ctx.json({ lang: ctx.params['the-lang'] ?? 'none' }));
    app.use(mcp());
    const { tools } = await callTool(app, '', {});
    for (const [path, , names] of PATHS) {
      const tool = tools[PATHS.findIndex(([p]) => p === path)];
      expect(tool?.inputSchema.required).toEqual(names);
      // The names that MCP clients accept
      expect(tool.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      const args = Object.fromEntries(names.map((n, i) => [n, `202${i}`]));
      expect(JSON.parse((await callTool(app, tool.name, args)).content[0].text)).toEqual(args);
    }
  });

  it('are filled in by bareClient()', async () => {
    const app = new BareJS();
    for (const [path] of PATHS) app.get(path, (ctx) => ctx.json(ctx.params));
    app.get('/opt/:the-lang?', (ctx) => ctx.json({ lang: ctx.params['the-lang'] ?? 'none' }));
    const client: any = bareClient('http://localhost', { fetch: (url: any, init: any) => app.fetch(new Request(url, init)) } as any);
    for (const [path, , names] of PATHS) {
      const params = Object.fromEntries(names.map((n, i) => [n, `202${i}`]));
      expect(await client.get(path, { params })).toEqual(params);
    }
    expect(await client.get('/opt/:the-lang?')).toEqual({ lang: 'none' });
    expect(await client.get('/opt/:the-lang?', { params: { 'the-lang': 'lo' } })).toEqual({ lang: 'lo' });
  });
});
