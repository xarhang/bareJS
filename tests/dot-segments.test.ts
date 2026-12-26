import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import net from 'node:net';
import { BareJS, typebox } from '../src/index';
import { Type } from '@sinclair/typebox';
import { ON_NODE } from '../src/core/lazy-request';
import { serveUws, tryLoadUws } from '../src/runtime/uws';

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

/** Status and body for a path as it is written here. `fetch()` would send another one. */
const ask = (port: number, method: string, path: string, body = ''): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let text = '';
    socket.setTimeout(5000, () => socket.destroy(new Error(`no answer from ${path}`)));
    socket.on('error', reject);
    socket.on('data', (part) => { text += part; });
    socket.on('close', () => resolve(`${text.split(' ')[1]} ${text.slice(text.indexOf('\r\n\r\n') + 4)}`));
    const type = body ? `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n` : '';
    socket.write(`${method} ${path} HTTP/1.1\r\nHost: a.test\r\nConnection: close\r\n${type}\r\n${body}`);
  });

const app = (): BareJS => {
  const made = new BareJS();
  made.get('/', (ctx: any) => ctx.text('root'));
  made.get('/ctx/:id', (ctx: any) => ctx.text(`ctx ${ctx.params.id}`));
  made.get('/two/:a/:b', (ctx: any) => ctx.text(`two ${ctx.params.a} ${ctx.params.b}`));
  made.get('/static/:id', () => 'static');
  made.get('/zero/:id', () => ({ zero: true }));
  made.get('/late/:id', async () => ({ late: true }));
  made.post('/post/:id', (ctx: any) => ctx.text(`post ${ctx.params.id}`));
  made.post('/body/:id', typebox(Type.Object({ n: Type.Number() })), (ctx: any) => ctx.json({ id: ctx.params.id, n: ctx.body.n }));
  return made;
};

// A url parser makes `/ctx/..` to `/`, and `\` to `/`. Routes that the server matches itself get what was sent.
const OTHER = ['.', '..', '%2e', '%2E%2e', '.%2E', 'a\\b', '\\'];
const GETS = ['ctx', 'static', 'zero', 'late'];
const SAME: [string, string][] = [['a.b', 'a.b'], ['...', '...'], ['%2e%2e%2e', '...'], ['.a', '.a'], ['..%2Fa', '../a'], ['%5C', '\\'], ['a%2eb', 'a.b']];

for (const engine of ON_NODE ? ['http', 'uws'] as const : [undefined]) {
  for (const env of ['production', 'development']) {
    describe.skipIf(engine === 'uws' && !hasUws)(`dot segments in a path parameter, ${engine ?? 'default'} engine, ${env}`, () => {
      let port = 0;
      let server: any;
      const before = process.env.NODE_ENV;
      beforeAll(async () => {
        process.env.NODE_ENV = env;
        server = asNode(() => app().listen(0, '127.0.0.1', false, engine ? { engine } : {}));
        await server.ready;
        port = server.port;
      });
      afterAll(async () => {
        if (before === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = before;
        await server?.stop(true);
      });

      it('answers for the path that the url has', async () => {
        for (const value of OTHER) {
          const up = /^(?:\.|%2e){2}$/i.test(value);
          for (const route of GETS) {
            const got = await ask(port, 'GET', `/${route}/${value}`);
            if (up) expect([route, value, got]).toEqual([route, value, '200 root']);
            else expect([route, value, got.slice(0, 3)]).toEqual([route, value, '404']);
          }
          expect([value, (await ask(port, 'POST', `/post/${value}`)).slice(0, 3)]).not.toEqual([value, '200']);
          expect([value, (await ask(port, 'POST', `/body/${value}`, '{"n":1}')).slice(0, 3)]).not.toEqual([value, '200']);
        }
        expect((await ask(port, 'GET', '/two/a/%2e%2e')).slice(0, 3)).toBe('404');
        expect(await ask(port, 'GET', '/two/%2e%2e/ctx/b')).toBe('200 ctx b');
        expect(await ask(port, 'GET', '/two/a/..\\..\\')).toBe('200 root');
      });

      it('keeps all other values', async () => {
        for (const [sent, value] of SAME) {
          expect(await ask(port, 'GET', `/ctx/${sent}`)).toBe(`200 ctx ${value}`);
          expect(await ask(port, 'POST', `/post/${sent}`)).toBe(`200 post ${value}`);
          expect(JSON.parse((await ask(port, 'POST', `/body/${sent}`, '{"n":1}')).slice(4))).toEqual({ id: value, n: 1 });
          expect(await ask(port, 'GET', `/static/${sent}`)).toBe('200 static');
          expect(await ask(port, 'GET', `/zero/${sent}`)).toBe('200 {"zero":true}');
          expect(await ask(port, 'GET', `/late/${sent}`)).toBe('200 {"late":true}');
        }
      });
    });
  }
}

for (const engine of ON_NODE ? ['http', 'uws'] as const : [undefined]) {
  describe.skipIf(engine === 'uws' && !hasUws)(`the path of a WebSocket, ${engine ?? 'default'} engine`, () => {
    let port = 0;
    let server: any;
    beforeAll(async () => {
      const made = new BareJS();
      made.use(async (ctx: any, next: any) => (new URL(ctx.req.url).pathname.startsWith('/admin') ? ctx.status(401).json({}) : next()));
      made.ws('/admin/*', { open() {} });
      made.ws('/admin-only', { open() {} });
      made.ws('/ລາວ/my room/:room', { open(ws: any) { ws.send(`room ${ws.data.params.room}`); } });
      made.ws('/ວຽງຈັນ', { open(ws: any) { ws.send('room v'); } });
      made.ws('/chat/:room', { open(ws: any) { ws.send(`room ${ws.data.params.room}`); } });
      server = asNode(() => made.listen(0, '127.0.0.1', false, engine ? { engine } : {}));
      await server.ready;
      port = server.port;
    });
    afterAll(async () => { await server?.stop(true); });

    const upgrade = (path: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1');
        let text = '';
        socket.setTimeout(5000, () => socket.destroy(new Error(`no answer from ${path}`)));
        socket.on('error', reject);
        socket.on('close', () => resolve(text.split(' ')[1]!));
        socket.on('data', (part) => {
          text += part.toString('latin1');
          if (!text.startsWith('HTTP/1.1 101')) return socket.end();
          if (/room [\w.]+$/.test(text)) {
            resolve(`101 ${text.slice(text.lastIndexOf('room'))}`);
            socket.destroy();
          } else if (path.startsWith('/admin')) {
            resolve('101');
            socket.destroy();
          }
        });
        socket.write(`GET ${path} HTTP/1.1\r\nHost: a.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
      });

    it('matches the route that the url of the request has', async () => {
      for (const path of ['/admin/x', '/admin\\x', '/x/../admin/x', '/x/%2E%2e/admin/x', '/admin-only']) expect([path, await upgrade(path)]).toEqual([path, '401']);
      for (const path of ['/admin/..', '/admin/%2e%2e/', '/admin/x/../../y', '/admin/x/.%2e/%2E./y', '/admin/..\\', '/chat/..', '/chat/%2e', '/chat/a\\b', '/%61dmin/x', '/admi%6E/x', '/%61dmin-only', '/admin%2Donly', '/cha%74/a']) {
        expect([path, await upgrade(path)]).toEqual([path, '404']);
      }
      for (const [path, room] of [['/chat/a', 'a'], ['/chat/a.b', 'a.b'], ['/chat/...', '...'], ['/chat/b/../a', 'a'], ['/chat/%61', 'a'], [`${encodeURI('/ລາວ/my room')}/a`, 'a'], [encodeURI('/ວຽງຈັນ'), 'v']]) {
        expect([path, await upgrade(path!)]).toEqual([path, `101 room ${room}`]);
      }
    });
  });
}

describe('dot segments on the fast path of uWebSockets.js', () => {
  // The package is not a dependency, so this one runs everywhere
  it('leaves them to the slow path', async () => {
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const routes = new Map<string, Function>();
      const add = (path: string, fn: Function) => { routes.set(path, fn); };
      const uws: any = {
        us_socket_local_port: () => 1,
        us_listen_socket_close() {},
        App: () => ({ get: add, post: add, any() {}, listen: (_host: string, _port: number, cb: Function) => cb({}) })
      };
      const asked: string[] = [];
      const route = (path: string, method: string, rawHandler: Function, isPureStaticString = false, isTrulyZeroArg = isPureStaticString) =>
        ({ method, path, paramNames: ['id'], rawHandler, isPureStaticString, isTrulyZeroArg });
      serveUws({
        port: 0, hostname: '127.0.0.1', reusePort: false,
        uwsRoutes: [
          route('/ctx/:id', 'GET', (ctx: any) => ctx.text('fast')),
          route('/static/:id', 'GET', () => 'fast', true),
          route('/zero/:id', 'GET', () => 'fast', false, true),
          route('/post/:id', 'POST', (ctx: any) => ctx.text('fast'))
        ],
        fetch: async (req: Request) => { asked.push(new URL(req.url).pathname); return new Response('slow'); }
      } as any, uws);
      for (const [path, handle] of routes) {
        // `%5C` takes the slow path too, which gives the same answer
        for (const value of [...OTHER, ...SAME.map(([sent]) => sent).filter((sent) => sent !== '%5C')]) {
          const url = path.replace(':id', value);
          const body = await new Promise((resolve) => {
            const res: any = {
              writeStatus: () => res, writeHeader: () => res, cork: (fn: Function) => fn(), onAborted: () => res, close() {},
              onData: (cb: Function) => { cb(new ArrayBuffer(0), true); },
              getRemoteAddressAsText: () => Buffer.from('127.0.0.1'), write: () => true,
              end: (data: any) => resolve(Buffer.from(data ?? '').toString()),
              tryEnd: (data: any) => { resolve(Buffer.from(data).toString()); return [true, true]; }
            };
            const headers: Record<string, string> = { host: 'a.test' };
            handle(res, {
              getMethod: () => (path === '/post/:id' ? 'post' : 'get'), getUrl: () => url, getQuery: () => '', getParameter: () => value,
              getHeader: (name: string) => headers[name] ?? '', forEach: (cb: Function) => cb('host', 'a.test')
            });
          });
          expect([url, body]).toEqual([url, OTHER.includes(value) ? 'slow' : 'fast']);
        }
      }
      expect(asked.length).toBe(routes.size * OTHER.length);
      expect(asked).toContain('/ctx/a/b');
    } finally {
      if (before === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = before;
    }
  });
});
