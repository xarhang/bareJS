import { expect, test } from 'bun:test';
import { BareJS } from '../src';
import { BareEdge } from '../src/edge';
import { cache } from '../src/utils/cache';
import { metrics } from '../src/utils/metrics';

for (const [name, make] of [['BareJS', () => new BareJS()], ['BareEdge', () => new BareEdge()]] as const) {
  test(`${name}: metrics() does not stop cache() from storing`, async () => {
    const kept = new Map<string, Response>();
    const store = {
      match: async (req: any) => kept.get(req.url)?.clone(),
      put: async (req: any, res: Response) => { kept.set(req.url, new Response(await res.text(), res)); }
    };
    const app: any = make();
    let runs = 0;
    app.use(metrics('/metrics'));
    app.get('/n', cache({ cache: store as any, wait: true }), () => ({ n: ++runs }));
    const get = async (path: string) => (await app.fetch(new Request(`http://localhost${path}`))).text();
    expect([await get('/n'), await get('/n')]).toEqual(['{"n":1}', '{"n":1}']);
    expect(await get('/metrics')).toContain('http_requests_in_flight 0');
  });
}
