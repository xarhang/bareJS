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

test('BareEdge: a request whose client leaves is no longer in flight, and is counted down once (issue 111)', async () => {
  const app = new BareEdge();
  let end = () => {};
  app.use(metrics('/metrics'));
  app.get('/slow', async () => { await new Promise<void>((r) => { end = r; }); return new Response('ok'); });
  const inFlight = async () => /in_flight (\d+)/.exec(await (await app.fetch(new Request('http://a/metrics'))).text())![1];
  const client = new AbortController();
  const left = app.fetch(new Request('http://a/slow', { signal: client.signal }));
  await new Promise((r) => setTimeout(r, 1));
  const endLeft = end;
  const stays = app.fetch(new Request('http://a/slow'));
  await new Promise((r) => setTimeout(r, 1));
  expect(await inFlight()).toBe('2');
  client.abort();
  expect(await inFlight()).toBe('1');
  endLeft();
  await left;
  expect(await inFlight()).toBe('1');
  end();
  await stays;
  expect(await inFlight()).toBe('0');
});
