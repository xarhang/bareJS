import { expect, test } from 'bun:test';
import { BareJS, idempotency } from '../src/index';
import { BareJS as EdgeApp } from '../src/edge';
import { memoryStore, toIdempotencyStore } from '../src/utils/store';

const stores: Array<[string, () => any]> = [['memory', () => ({})], ['store', () => ({ store: toIdempotencyStore(memoryStore()) })]];

for (const [name, options] of stores) {
  const layers: Array<[string, () => any[]]> = [
    ['the outer one called by middleware of the app', () => { const outer = idempotency(options()); return [(ctx: any, next: any) => outer(ctx, next), idempotency(options())]; }],
    ['the inner one called by middleware of the app', () => { const inner = idempotency(options()); return [idempotency(options()), (ctx: any, next: any) => inner(ctx, next)]; }],
    ['both on the route', () => [idempotency(options()), idempotency(options())]],
    ['with other header names', () => [idempotency({ ...options(), headerName: 'X-First' }), idempotency(options())]]
  ];
  for (const [what, make] of layers) {
    test(`idempotency() twice, ${what}, ${name}: a failed request gives its key back, and a good one is stored once`, async () => {
      let runs = 0;
      const app = new BareJS().post('/', ...(make() as [any]), (ctx: any) => {
        runs++;
        if (runs <= 2) throw Object.assign(new Error('no'), { status: 400 });
        return ctx.json({ runs });
      });
      const send = async () => {
        const res = await app.fetch(new Request('http://localhost/', { method: 'POST', headers: { 'Idempotency-Key': 'k1' } }));
        return [res.status, await res.json()];
      };
      expect((await send())[0]).toBe(400);
      expect((await send())[0]).toBe(400);
      expect(await send()).toEqual([200, { runs: 3 }]);
      expect(await send()).toEqual([200, { runs: 3 }]);
      expect(runs).toBe(3);
    });
  }
}

test('app.use() covers the routes after it, on barejs and on barejs/edge', async () => {
  for (const App of [BareJS, EdgeApp] as any[]) {
    const deny = (ctx: any) => ctx.status(401).text('no');
    const app = new App()
      .get('/a', () => 'open')
      .get('/p/:id', () => 'open')
      .group('/g', (g: any) => { g.get('/a', () => 'open'); g.use(deny); g.get('/b', () => 'b'); })
      .use(deny)
      .get('/b', () => 'b')
      .get('/q/:id', () => 'b')
      .group('/h', (g: any) => { g.get('/a', () => 'b'); });
    const statusOf = async (path: string) => (await app.fetch(new Request(`http://localhost${path}`))).status;
    for (const path of ['/a', '/p/1', '/g/a']) expect([path, await statusOf(path)]).toEqual([path, 200]);
    for (const path of ['/b', '/q/1', '/g/b', '/h/a']) expect([path, await statusOf(path)]).toEqual([path, 401]);
  }
});

test('listRoutes() names WebSocket routes, and the hints about routes leave them out', () => {
  const app = new BareJS().get('/a/:id', () => 1).ws('/a/:name', { message() {} }).group('/g', (g: any) => g.ws('/ws', { message() {} }));
  expect(app.listRoutes()).toEqual([{ method: 'GET', path: '/a/:id' }, { method: 'WS', path: '/a/:name' }, { method: 'WS', path: '/g/ws' }]);
  expect(app.findRouteIssues()).toEqual([]);
});

