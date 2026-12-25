import { afterEach, describe, expect, it } from 'bun:test';
import net from 'node:net';
import { BareJS } from '../src/index';
import { tryLoadUws } from '../src/runtime/uws';

const ON_NODE = !(globalThis as any).process?.versions?.bun;
/** The setup file puts a stand-in for `Bun` here, and with it BareJS does not load uWebSockets.js. */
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

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const takePort = async (): Promise<number> => {
  const other = net.createServer();
  await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => other.close(resolve)));
  return (other.address() as net.AddressInfo).port;
};
const newApp = () => new BareJS().get('/', () => 'up');

for (const engine of ON_NODE ? (['http', 'uws'] as const) : (['auto'] as const)) {
  describe.skipIf(engine === 'uws' && !hasUws)(`await app.listen() with engine ${engine}`, () => {
    it('rejects when the port is in use, and the app can start on another port', async () => {
      const port = await takePort();
      const app = newApp();
      await expect((async () => asNode(() => app.listen(port, '127.0.0.1', false, { engine })))()).rejects.toThrow(/in use|failed to listen/i);
      const server = await asNode(() => app.listen(0, '127.0.0.1', false, { engine }));
      cleanups.push(() => app.stop(true));
      expect(server.then).toBeUndefined();
      expect(await (await fetch(`http://127.0.0.1:${server.port}/`)).text()).toBe('up');
    });

    it('gives the server to every caller that waits', async () => {
      const app = newApp();
      const started = asNode(() => app.listen(0, 'localhost', false, { engine }));
      cleanups.push(() => app.stop(true));
      const [a, b] = await Promise.all([started, (async () => started)()]);
      expect(a).toBe(started);
      expect(b).toBe(started);
      expect(await started).toBe(started);
      expect(started.port).toBeGreaterThan(0);
    });
  });
}

describe('app.listen() twice on one app', () => {
  const up = (port: number, path = '/') => fetch(`http://127.0.0.1:${port}${path}`).then((r) => r.text(), () => 'closed');

  for (const engine of ON_NODE ? ['http', ...(hasUws ? ['uws'] : [])] : ['auto']) {
    it(`stops both servers, and hooks added later apply to both (${engine})`, async () => {
      const app = newApp();
      const handlers = process.listenerCount('SIGTERM');
      const ports: number[] = [];
      for (let i = 0; i < 2; i++) {
        await asNode(() => app.listen(0, '127.0.0.1', false, { engine: engine as any }));
        ports.push((app as any).server.port);
      }
      expect(process.listenerCount('SIGTERM')).toBe(handlers + 1);
      expect(await Promise.all(ports.map((p) => up(p)))).toEqual(['up', 'up']);
      app.onRequest(() => new Response('hook'));
      expect(await Promise.all(ports.map((p) => up(p)))).toEqual(['hook', 'hook']);
      await app.stop(true);
      expect(await Promise.all(ports.map((p) => up(p)))).toEqual(['closed', 'closed']);
      expect(process.listenerCount('SIGTERM')).toBe(handlers);

      await asNode(() => app.listen(0, '127.0.0.1', false, { engine: engine as any }));
      const last = (app as any).server.port;
      expect(await up(last)).toBe('hook');
      await app.stop(true);
      expect(await up(last)).toBe('closed');
    });
  }
});

it('derive() that returns ctx, or a copy of it, does not stop the server', async () => {
  let closed = 0;
  const own = () => ({ [Symbol.dispose]: () => { closed++; } });
  const app = new BareJS()
    .derive((ctx) => ctx as any)
    .derive(async (ctx) => ({ ...ctx, db: own() }))
    .derive((ctx) => ({ inner: ctx, copy: { ...ctx } }))
    .get('/', (ctx) => ctx.json({ db: typeof (ctx as any).db, ip: ctx.ip }));
  await app.listen(0, '127.0.0.1', false);
  cleanups.push(() => app.stop(true));
  for (let i = 1; i <= 3; i++) {
    const res = await fetch(`http://127.0.0.1:${(app as any).server.port}/`);
    expect(await res.json()).toEqual({ db: 'object', ip: '127.0.0.1' });
    expect(closed).toBe(i);
  }
});

describe.skipIf(!ON_NODE)('app.listen() on node:http', () => {
  it('does not leave a caller waiting when the server is closed before it starts', async () => {
    const started = newApp().listen(0, 'localhost', false, { engine: 'http' });
    started.close();
    expect(await started).toBe(started);
    started.close();
  });
});
