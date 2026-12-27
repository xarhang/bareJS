import { afterEach, describe, expect, it } from 'bun:test';
import { createServer } from 'node:http';
import net from 'node:net';
import { gzipSync } from 'node:zlib';
import { createHmac } from 'node:crypto';
import { BareJS } from '../src/core/bare';
import { BareEdge } from '../src/edge';
import { Context } from '../src/core/context';
import { EdgeContext } from '../src/edge/context';
import { ChunkList, readBody } from '../src/core/read-body';
import { createNetworkWsClient } from '../src/client/ws';
import { tryLoadUws } from '../src/runtime/uws';
import { verifyWebhook } from '../src/utils/webhooks';

const ON_BUN = Boolean(process.versions.bun);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Runs `fn` without the `Bun` stand-in of the Node.js test setup, which makes uWebSockets.js look unsupported. */
const asNode = <T>(fn: () => T): T => {
  const g = globalThis as any;
  const standIn = Object.getOwnPropertyDescriptor(g, 'Bun');
  if (!standIn || ON_BUN) return fn();
  Object.defineProperty(g, 'Bun', { value: undefined, configurable: true, writable: true });
  try { return fn(); } finally { Object.defineProperty(g, 'Bun', standIn); }
};
// uWebSockets.js is not a dependency. Set NODE_PATH to a folder that has it to run these tests on it too.
const ENGINES = ON_BUN ? ['bun'] : asNode(tryLoadUws) ? ['http', 'uws'] : ['http'];

const running: BareJS<any, any, any>[] = [];
const listen = async (app: BareJS<any, any, any>, engine: string): Promise<number> => {
  running.push(app);
  const env = process.env.NODE_ENV;
  // The fast paths of the servers are only used in production
  process.env.NODE_ENV = 'production';
  try {
    const raw = asNode(() => app.listen(0, '127.0.0.1', false, engine === 'bun' ? {} : { engine: engine as any }));
    await raw?.ready;
  } finally {
    if (env === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = env;
  }
  return (app as any).server?.port ?? 0;
};
afterEach(async () => {
  for (const app of running.splice(0)) await app.stop(true);
});

interface Client { socket: net.Socket; data(): Buffer; clear(): void; closed(): boolean }
const connect = (port: number, first: string): Promise<Client> =>
  new Promise((resolve, reject) => {
    let got = Buffer.alloc(0);
    let closed = false;
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(first);
      resolve({ socket, data: () => got, clear: () => { got = Buffer.alloc(0); }, closed: () => closed });
    });
    socket.on('data', (d) => { got = Buffer.concat([got, d]); });
    socket.on('error', reject);
    socket.on('close', () => { closed = true; });
  });
const until = async (check: () => boolean, ms = 3000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) if (check()) return true;
  return check();
};
const http = async (port: number, method: string, path: string, host = 'a') => {
  const c = await connect(port, `${method} ${path} HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
  await until(() => c.data().includes('\r\n\r\n'));
  await sleep(20);
  c.socket.destroy();
  const [head, body] = c.data().toString('latin1').split('\r\n\r\n');
  return { status: Number(head!.slice(9, 12)), head: head!.toLowerCase(), body: body! };
};
const openWs = async (port: number, path = '/ws'): Promise<Client> => {
  const c = await connect(port, `GET ${path} HTTP/1.1\r\nHost: a\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
  await until(() => c.data().includes('\r\n\r\n'));
  const { data } = c;
  const start = data().indexOf('\r\n\r\n') + 4;
  return { ...c, data: () => data().subarray(start) };
};
const WS_HI = Buffer.from([0x81, 0x82, 0, 0, 0, 0, 0x68, 0x69]);

for (const engine of ENGINES) {
  describe(`audit fuzz: server lifecycle on ${engine}`, () => {
    it('two stop() or drain() at the same time wait for the same hooks', async () => {
      for (const how of ['stop', 'drain'] as const) {
        const app = new BareJS();
        const ev: string[] = [];
        app.onDrain(async () => { ev.push('drain'); await sleep(30); ev.push('drained'); });
        app.onStop(async () => { await sleep(10); ev.push('stopped'); });
        await listen(app, engine);
        const second: string[][] = [];
        await Promise.all([app[how](), app[how]().then(() => { second.push([...ev]); })]);
        expect(ev).toEqual(['drain', 'drained', 'stopped']);
        expect(second[0]).toEqual(ev);
      }
    });

    it('a second drain() waits for the running request', async () => {
      const app = new BareJS();
      let handled = false;
      app.get('/slow', async () => { await sleep(120); handled = true; return 'done'; });
      const port = await listen(app, engine);
      const c = await connect(port, 'GET /slow HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n');
      await sleep(40);
      void app.drain();
      await app.drain();
      expect(handled).toBe(true);
      c.socket.destroy();
    });

    it('hooks may wait for stop() and drain(), also of each other\'s app', async () => {
      const inTime = async (run: Promise<unknown>) => {
        const out = await Promise.race([run.then(() => 'ended'), sleep(2000).then(() => 'hangs')]);
        expect(out).toBe('ended');
      };
      for (const hook of ['onDrain', 'onStop'] as const) {
        for (const inner of ['stop', 'drain'] as const) {
          const app = new BareJS();
          app[hook](async () => { await sleep(1); await app[inner](); });
          await listen(app, engine);
          await inTime(Promise.all([app.stop(), app.drain()]));
        }
      }
      const a = new BareJS();
      const b = new BareJS();
      a.onStop(async () => { await sleep(5); await b.stop(); });
      b.onStop(async () => { await sleep(5); await a.stop(); });
      await listen(a, engine);
      await listen(b, engine);
      await inTime(Promise.all([a.stop(), b.stop()]));
    });

    it('runs the hooks again after another listen()', async () => {
      const app = new BareJS();
      let stops = 0;
      app.onStop(() => { stops++; });
      for (let i = 1; i <= 2; i++) {
        await listen(app, engine);
        await app.stop();
        await app.stop();
        expect(stops).toBe(i);
      }
    });

    it('one signal ends the process only after all apps have stopped', async () => {
      const a = new BareJS();
      const b = new BareJS();
      const ev: string[] = [];
      b.get('/slow', async () => { await sleep(150); return 'done'; });
      a.onStop(() => { ev.push('a'); });
      b.onStop(async () => { await sleep(10); ev.push('b'); });
      const before = new Set(process.listeners('SIGTERM'));
      await listen(a, engine);
      const port = await listen(b, engine);
      const c = await connect(port, 'GET /slow HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n');
      await sleep(40);
      const { exit, stdout } = process;
      const write = stdout.write;
      let at: string[] | undefined;
      process.exit = (() => { at ??= [...ev]; }) as any;
      stdout.write = (() => true) as any;
      try {
        for (const l of process.listeners('SIGTERM')) if (!before.has(l)) (l as any)('SIGTERM');
        await until(() => at !== undefined);
      } finally {
        process.exit = exit;
        stdout.write = write;
      }
      expect(at).toEqual(['a', 'b']);
      await until(() => c.data().includes('done'));
      expect(c.data().toString()).toContain('done');
      c.socket.destroy();
    });

    it('stop() waits for a stream returned by a sync handler, and for no reply that has ended', async () => {
      const stream = (chunks: number, ms: number) => new ReadableStream<Uint8Array>({
        async pull(k) {
          if (chunks-- === 0) return k.close();
          await sleep(ms);
          k.enqueue(new TextEncoder().encode(chunks === 0 ? 'end' : 'part'));
        }
      });
      const app = new BareJS();
      app.get('/zero', () => new Response(stream(5, 30)));
      app.get('/ctx', (c) => { c.setHeader('x-a', '1'); return new Response(stream(5, 30)); });
      app.get('/raw', () => stream(5, 30));
      app.get('/endless', () => new Response(stream(-1, 5)));
      app.head('/head', () => new Response(stream(-1, 5)));
      app.get('/fails', () => new Response(new ReadableStream({ pull(k) { if (ON_BUN) k.close(); else k.error(new Error('x')); } })));
      app.get('/locked', () => { const r = new Response(stream(2, 1)); if (!ON_BUN) r.body!.getReader(); return r; });
      const port = await listen(app, engine);
      // None of these may stay counted, or stop() would wait five seconds for them
      for (const [m, p] of [['GET', '/endless'], ['HEAD', '/endless'], ['HEAD', '/head'], ['GET', '/fails'], ['GET', '/locked']]) {
        const c = await connect(port, `${m} ${p} HTTP/1.1\r\nHost: a\r\n\r\n`);
        await sleep(30);
        c.socket.destroy();
      }
      const all = await Promise.all(['/zero', '/ctx', '/raw'].map((p) => connect(port, `GET ${p} HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n`)));
      await sleep(50);
      const start = Date.now();
      await app.stop();
      expect(Date.now() - start).toBeLessThan(2000);
      await sleep(30);
      for (const c of all) {
        expect(c.data().toString()).toContain('end');
        c.socket.destroy();
      }
    });

    it('stop() sends close code 1001 to a WebSocket and ends soon', async () => {
      const app = new BareJS();
      const ev: string[] = [];
      app.ws('/ws', { message() { ev.push('message'); }, close(_ws, code) { ev.push(`close ${code}`); } });
      const ws = await openWs(await listen(app, engine));
      ws.socket.once('data', () => {
        ws.socket.write(WS_HI);
        // The close frame of the client
        ws.socket.end(Buffer.from([0x88, 0x82, 0, 0, 0, 0, 0x03, 0xe9]));
      });
      const start = Date.now();
      await app.stop();
      expect(Date.now() - start).toBeLessThan(2000);
      await until(() => ws.data().length >= 4);
      expect(ws.data()[0]).toBe(0x88);
      expect(ws.data().readUInt16BE(2)).toBe(1001);
      await until(() => ev.length > 0);
      expect(ev).toEqual(['close 1001']);
    });

    it('stop(true) ends WebSockets, running requests and idle connections', async () => {
      const app = new BareJS();
      const peers = new Set<any>();
      let closes = 0;
      app.ws('/ws', {
        open(ws) { peers.add(ws); ws.subscribe('t'); },
        message(ws, m) { ws.send(m); },
        // Writes to sockets that are open, and to its own that is not
        close(ws) { closes++; for (const p of peers) p.send('left'); ws.publish('t', 'left'); }
      });
      app.get('/hang', async () => { await sleep(300); return 'late'; });
      app.get('/x', () => 'x');
      const port = await listen(app, engine);
      const all = [await openWs(port), await openWs(port)];
      all.push(await connect(port, 'GET /hang HTTP/1.1\r\nHost: a\r\n\r\n'), await connect(port, 'GET /x HTTP/1.1\r\nHost: a\r\n\r\n'));
      await sleep(50);
      await app.stop(true);
      await until(() => all.every((c) => c.closed()));
      expect(all.map((c) => c.closed())).toEqual([true, true, true, true]);
      expect(closes).toBe(2);
      await sleep(300);
    });

    it('a WebSocket whose upgrade was still being checked at stop() does not stay open', async () => {
      const app = new BareJS();
      let opened = false;
      app.use(async () => { await sleep(80); });
      app.ws('/ws', { open() { opened = true; }, message() {} });
      const port = await listen(app, engine);
      const upgrade = openWs(port);
      await sleep(30);
      await app.stop();
      const ws = await upgrade;
      await until(() => ws.closed() || ws.data()[0] === 0x88);
      expect(ws.closed() || ws.data()[0] === 0x88).toBe(true);
      expect(opened).toBe(false);
      ws.socket.destroy();
    });

    it('an idle connection is not answered after stop()', async () => {
      const app = new BareJS();
      app.get('/x', () => 'x');
      app.get('/c', (c) => c.text('x'));
      const port = await listen(app, engine);
      const c = await connect(port, 'GET /x HTTP/1.1\r\nHost: a\r\n\r\n');
      await sleep(40);
      await app.stop();
      c.clear();
      if (!c.closed()) c.socket.write('GET /c HTTP/1.1\r\nHost: a\r\n\r\n');
      await until(() => c.closed());
      expect(c.closed()).toBe(true);
      expect(c.data().length).toBe(0);
    });

    it('an onStart hook that throws does not stop listen(), and one may stop the app', async () => {
      const errors: string[] = [];
      const { error } = console;
      console.error = (...a: any[]) => { errors.push(a.join(' ')); };
      try {
        const app = new BareJS();
        let later = false;
        app.get('/', () => 'ok');
        app.onStart(() => { throw new Error('sync'); });
        app.onStart(async () => { throw new Error('async'); });
        app.onStart(() => { later = true; });
        const before = process.listenerCount('SIGTERM');
        const port = await listen(app, engine);
        expect(process.listenerCount('SIGTERM')).toBe(before + 1);
        expect(later).toBe(true);
        expect((await http(port, 'GET', '/')).body).toBe('ok');
        expect(errors.length).toBe(2);
        await app.stop();

        const short = new BareJS();
        let stopped: Promise<void> | undefined;
        short.onStart(() => { stopped = short.stop(); });
        asNode(() => short.listen(0, '127.0.0.1', false, engine === 'bun' ? {} : { engine: engine as any }));
        await stopped;
        expect(process.listenerCount('SIGTERM')).toBe(before);
      } finally {
        console.error = error;
      }
    });

    it('HEAD and a client that leaves stop every kind of stream source', async () => {
      const app = new BareJS();
      const live = new Map<string, number>();
      const run = (name: string, signal: AbortSignal) => {
        live.set(name, (live.get(name) ?? 0) + 1);
        const stop = () => { live.set(name, live.get(name)! - 1); };
        if (signal.aborted) stop();
        else signal.addEventListener('abort', stop, { once: true });
      };
      const body = (name: string, signal: AbortSignal) =>
        new ReadableStream<Uint8Array>({ start(k) { k.enqueue(new Uint8Array(3)); run(name, signal); } });
      let started = 0;
      const add = (at: string, ...mw: any[]) => {
        app.get(`${at}/sse`, ...mw, (c: any) => c.sse(async () => { started++; run(`${at}/sse`, c.signal); await new Promise(() => {}); }));
        app.get(`${at}/iter`, ...mw, (c: any) => c.sse((async function* () { started++; run(`${at}/iter`, c.signal); yield 1; await new Promise((r) => c.signal.addEventListener('abort', r)); })()));
        app.get(`${at}/response`, ...mw, (c: any) => new Response(body(`${at}/response`, c.signal)));
        app.get(`${at}/async`, ...mw, async (c: any) => { await sleep(1); return new Response(body(`${at}/async`, c.signal)); });
        app.get(`${at}/req`, ...mw, (c: any) => new Response(body(`${at}/req`, c.req.signal)));
        app.head(`${at}/head`, ...mw, (c: any) => new Response(body(`${at}/head`, c.signal)));
        app.all(`${at}/all`, ...mw, (c: any) => new Response(body(`${at}/all`, c.signal)));
      };
      add('');
      add('/mw', () => {});
      const port = await listen(app, engine);
      for (const method of ['GET', 'HEAD']) {
        started = 0;
        live.clear();
        await Promise.all(['', '/mw'].flatMap((at) => ['sse', 'iter', 'response', 'async', 'req', 'all', 'head']
          .filter((p) => method === 'HEAD' || p !== 'head')
          .map(async (p) => {
            const r = await http(port, method, `${at}/${p}`);
            expect(r.status).toBe(200);
            if (method === 'HEAD') {
              expect(r.body).toBe('');
              expect(r.head).not.toContain('content-length');
            }
          })));
        await until(() => [...live.values()].every((n) => n === 0), 1000);
        expect([...live].filter(([, n]) => n !== 0)).toEqual([]);
        // Nobody reads events after HEAD, so the source is not even started
        expect(started).toBe(method === 'HEAD' ? 0 : 4);
      }
    });

    it('HEAD has the status, the headers and no wrong length of GET', async () => {
      const app = new BareJS();
      const mw = () => {};
      app.get('/static', () => 'hello');
      app.get('/ctx', (c) => { c.setHeader('x-a', '1'); return c.text('hello'); });
      app.get('/mw', mw, (c) => { c.setHeader('x-a', '1'); return 'hello'; });
      app.get('/json', mw, async () => ({ a: 1 }));
      app.get('/own', mw, () => new Response('hello', { headers: { 'content-length': '5' } }));
      app.get('/err', (c) => { c.setHeader('retry-after', '1'); throw Object.assign(new Error('x'), { status: 429 }); });
      const port = await listen(app, engine);
      for (const path of ['/static', '/ctx', '/mw', '/json', '/own', '/err', '/missing']) {
        const get = await http(port, 'GET', path);
        const head = await http(port, 'HEAD', path);
        expect(head.status).toBe(get.status);
        expect(head.body).toBe('');
        const length = (h: string) => /content-length: (\d+)/.exec(h)?.[1];
        const headLength = length(head.head);
        if (headLength !== undefined || ON_BUN) expect(headLength).toBe(length(get.head));
        for (const name of ['x-a', 'retry-after']) expect(head.head.includes(name)).toBe(get.head.includes(name));
      }
    });

    it('a guarded HEAD route is not answered by the GET route of its path', async () => {
      const app = new BareJS();
      app.get('/data', () => 'open');
      app.head('/data', (c) => c.status(403).text(''), () => 'never');
      const port = await listen(app, engine);
      expect((await http(port, 'HEAD', '/data')).status).toBe(403);
      expect((await http(port, 'GET', '/data')).status).toBe(200);
    });

    it('answers odd results of a handler like app.fetch(), and stays up', async () => {
      const values: Record<string, () => unknown> = {
        nan: () => NaN, infinity: () => -Infinity, zero: () => -0, null: () => null, undefined: () => undefined, false: () => false, empty: () => '',
        bigint: () => 1n, symbol: () => Symbol('x'), date: () => new Date(NaN), fn: () => () => 1, boxed: () => Object(NaN), sparse: () => [NaN, , undefined],
        bare: () => Object.create(null), thenable: () => ({ then: 1 }), map: () => new Map([[1, 2]]), nested: () => Promise.resolve(Promise.resolve(NaN)),
        fake: () => Object.create(Response.prototype), trap: () => ({ get x() { throw new Error('x'); } }), proxy: () => new Proxy({}, { get() { throw new Error('x'); } })
      };
      const app = new BareJS();
      const make: Record<string, (value: () => unknown) => any> = {
        sync: (value) => (c: any) => (c.req.method, value()),
        async: (value) => async (c: any) => { await null; return c.params ? value() : 0; },
        early: (value) => async (c: any) => (c.params, value()),
        zero: (value) => () => value(),
        zeroAsync: (value) => async () => value()
      };
      const paths: string[] = [];
      for (const [name, value] of Object.entries(values)) {
        for (const [kind, handler] of Object.entries(make)) {
          app.get(`/${kind}/${name}`, handler(value));
          app.get(`/mw/${kind}/${name}`, () => {}, handler(value));
          app.post(`/post/${kind}/${name}`, handler(value));
          paths.push(`/${kind}/${name}`, `/mw/${kind}/${name}`, `/post/${kind}/${name}`);
        }
      }
      const port = await listen(app, engine);
      const answer = async (res: Response) => [res.status, res.status === 500 ? '' : await res.text()];
      for (const path of paths) {
        const init = path.startsWith('/post') ? { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } } : {};
        const served = await fetch(`http://127.0.0.1:${port}${path}`, init).then(answer);
        if (path.endsWith('/fake')) {
          // Bun sends an empty reply itself
          if (engine !== 'bun') expect([path, served[0]]).toEqual([path, 500]);
          continue;
        }
        const direct = await answer(await app.fetch(new Request(`http://a${path}`, init)));
        // Not JSON at all: uWebSockets.js answers `null`, the others 500
        if (/\/(symbol|fn|thenable)$/.test(path)) expect([200, 500]).toContain(served[0]);
        else expect([path, ...served]).toEqual([path, ...direct]);
      }
    });

    it('a Host that is not valid never gives a url that cannot be parsed', async () => {
      const app = new BareJS();
      app.get('/native', (c) => new URL(c.req.url).pathname);
      app.get('/mw', () => {}, (c) => new URL(c.req.url).pathname);
      const port = await listen(app, engine);
      for (const host of ['%', ':', 'a:b', 'a:99999', 'xn--a', '1.2.3.999', 'ok', 'ok:80', '[::1]']) {
        const valid = host.startsWith('ok') || host === '[::1]';
        for (const path of ['/native', '/mw', '//mw']) {
          const r = await http(port, 'GET', path, host);
          // Bun gives no error for these, so there the route sees `localhost`, as without a Host
          if (valid || r.status !== 400) expect([r.status, r.body.includes(path.replace('//', '/'))]).toEqual([200, true]);
          else expect(r.status).toBe(400);
        }
      }
    });

    it('a slow WebSocket client gets all messages, up to the limit of 16 MB', async () => {
      const app = new BareJS();
      const results: number[] = [];
      let closed = false;
      app.ws('/ws', {
        message(ws) { for (let i = 0; i < 100; i++) results.push(ws.send('x'.repeat(60_000))); },
        close() { closed = true; }
      });
      const port = await listen(app, engine);
      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => {});
      socket.write('GET /ws HTTP/1.1\r\nHost: a\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
      await new Promise((r) => socket.once('data', r));
      socket.pause();
      socket.write(WS_HI);
      await until(() => results.length === 100);
      let got = 0;
      socket.on('data', (d) => { got += d.length; });
      socket.resume();
      await until(() => got >= 100 * 60_004);
      expect(got).toBe(100 * 60_004);
      // Positive: sent. -1: queued. 0 would mean dropped.
      expect(results.every((r) => r > 0 || r === -1)).toBe(true);
      expect(results.includes(-1)).toBe(true);

      socket.pause();
      results.length = 0;
      for (let i = 0; i < 5; i++) socket.write(WS_HI);
      await until(() => results.length === 500);
      expect(results.includes(0)).toBe(true);
      socket.resume();
      // On Bun `send()` reports the loss and the connection stays
      if (engine !== 'bun') {
        await until(() => closed);
        expect(closed).toBe(true);
      }
      socket.destroy();
    });

    it('a body in one-byte chunks is read correctly, and one over the limit gets 413', async () => {
      const app = new BareJS();
      app.post('/bytes', async (c) => { const b = await c.rawBytes(); return `${b.length}:${b[0]}:${b[b.length - 1]}`; });
      app.post('/json', async (c) => ({ got: await c.jsonBody() }));
      app.post('/small', async (c) => String((await c.rawText(1000)).length));
      const port = await listen(app, engine);
      const send = async (path: string, body: string) => {
        const c = await connect(port, `POST ${path} HTTP/1.1\r\nHost: a\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n`);
        c.socket.write([...body].map((x) => `1\r\n${x}\r\n`).join('') + '0\r\n\r\n');
        await until(() => c.closed());
        return c.data().toString();
      };
      expect(await send('/bytes', `a${'-'.repeat(20_000)}z`)).toContain('20002:97:122');
      expect(await send('/json', JSON.stringify({ k: 'v'.repeat(5000) }))).toContain('v'.repeat(5000));
      expect(await send('/small', 'x'.repeat(1001))).toContain(' 413 ');
    });

    it('the network WebSocket client keeps messages that are sent before the connection is open', async () => {
      const app = new BareJS();
      const got: string[] = [];
      app.ws('/ws', { message(_ws, m) { got.push(String(m)); } });
      const port = await listen(app, engine);
      if (typeof WebSocket === 'undefined') return;
      const client = createNetworkWsClient(`http://127.0.0.1:${port}/ws`);
      client.onOpen(() => { client.send('third'); });
      client.send('first');
      client.send({ n: 2 });
      await until(() => got.length === 3);
      expect(got).toEqual(['first', '{"n":2}', 'third']);
      client.close();
    });
  });
}

if (!ON_BUN) {
  describe('audit fuzz: node:http', () => {
    it('stop() lets a slow client receive the rest of a reply', async () => {
      const size = 20_000_000;
      const app = new BareJS();
      app.get('/big', () => 'x'.repeat(size));
      const port = await listen(app, 'http');
      const socket = net.connect(port, '127.0.0.1', () => socket.write('GET /big HTTP/1.1\r\nHost: a\r\n\r\n'));
      let got = 0;
      let ended = false;
      socket.on('data', (d) => { got += d.length; });
      socket.on('close', () => { ended = true; });
      await new Promise((r) => socket.once('data', r));
      socket.pause();
      await sleep(50);
      const stopped = app.stop();
      await sleep(50);
      socket.resume();
      await until(() => ended);
      expect(got).toBeGreaterThan(size);
      await stopped;
    });
  });
}

if (!ON_BUN) {
  describe('audit fuzz: unread bodies on node:http', () => {
    it('a body nobody reads does not hold the connection, and a late reader still gets a large one', async () => {
      const app = new BareJS();
      let late: Promise<number> | undefined;
      app.post('/ignore', () => 'answered');
      app.post('/late', (c) => { late = sleep(150).then(async () => (await c.rawBytes()).length); return 'answered'; });
      const port = await listen(app, 'http');
      const answers = (c: Client) => c.data().toString().split('answered').length - 1;
      const head = (path: string) => `POST ${path} HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n`;
      const c = await connect(port, head('/ignore'));
      c.socket.write('1\r\nx\r\n'.repeat(100_000) + '0\r\n\r\n' + head('/ignore') + '0\r\n\r\n');
      await until(() => answers(c) === 2);
      expect(answers(c)).toBe(2);
      const size = 5_000_000;
      c.socket.write(head('/late') + `${size.toString(16)}\r\n${'x'.repeat(size)}\r\n0\r\n\r\n`);
      await until(() => late !== undefined);
      expect(await late).toBe(size);
      c.socket.destroy();
    });
  });
}

describe('audit fuzz: bodies and HEAD without a server', () => {
  const tiny = (bytes: Uint8Array) => new ReadableStream<Uint8Array>({
    start(k) {
      for (let i = 0; i < bytes.length; i++) k.enqueue(bytes.slice(i, i + 1));
      k.close();
    }
  });
  const post = (body: Uint8Array, headers: Record<string, string> = {}) =>
    new Request('http://localhost/', { method: 'POST', body: tiny(body), headers, duplex: 'half' } as any);

  it('ChunkList keeps the order and holds few objects', () => {
    const all: number[] = [];
    const list = new ChunkList();
    let n = 0;
    for (const size of [1, 1, 5000, 3, 0, 4096, 1023, 1, 1, 70_000, 2, ...Array.from({ length: 200_000 }, () => 1)]) {
      const chunk = Uint8Array.from({ length: size }, () => n++ & 255);
      for (const b of chunk) all.push(b);
      list.add(chunk);
    }
    expect(list.size).toBe(all.length);
    expect(list.parts().length).toBeLessThan(25);
    expect(Buffer.compare(Buffer.from(list.bytes()), Buffer.from(all))).toBe(0);
    expect(new ChunkList().bytes().length).toBe(0);
    const only = new Uint8Array(10);
    const one = new ChunkList();
    one.add(only);
    expect(one.bytes()).toBe(only);
  });

  it('readBody() returns what it read of a body over the limit', async () => {
    const read: any = await readBody(tiny(new Uint8Array(5000).fill(7)), 3000);
    expect(read.chunks.length).toBeLessThan(5);
    expect(read.chunks.reduce((s: number, c: Uint8Array) => s + c.length, 0)).toBe(3001);
  });

  it('every reader takes tiny chunks', async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ a: 'ລາວ'.repeat(700) }));
    const ctx = () => { const c = new Context(); c.req = post(bytes, { 'content-type': 'application/json' }); return c; };
    expect(Buffer.compare(Buffer.from(await ctx().rawBytes()), Buffer.from(bytes))).toBe(0);
    expect((await ctx().jsonBody()).a.length).toBe(2100);
    expect((await new EdgeContext(post(bytes)).jsonBody()).a.length).toBe(2100);
    for (const c of [ctx(), new EdgeContext(post(bytes))]) {
      expect(await c.jsonBody(100).then(() => 0, (e: any) => e.status)).toBe(413);
    }
    const signature = `sha256=${createHmac('sha256', 's').update(bytes).digest('hex')}`;
    const app = new BareJS();
    app.post('/', verifyWebhook({ secret: 's', header: 'x-hub-signature-256' }), () => 'ok');
    expect((await app.fetch(post(bytes, { 'x-hub-signature-256': signature }))).status).toBe(200);
  });

  it('BareEdge stops the source after HEAD, and leaves the request as it was', async () => {
    const app = new BareEdge();
    let live = 0;
    app.get('/', (c) => new Response(new ReadableStream({
      start() { live++; c.signal.addEventListener('abort', () => { live--; }, { once: true }); }
    }), { headers: { 'x-a': '1' } }));
    const req = new Request('http://localhost/', { method: 'HEAD' });
    for (let i = 0; i < 2; i++) {
      const res = await app.fetch(req);
      expect([res.status, res.headers.get('x-a'), res.body]).toEqual([200, '1', null]);
      expect(live).toBe(0);
      expect(req.signal.aborted).toBe(false);
    }
  });

  it('a client that leaves during HEAD still aborts the signal of the handler', async () => {
    const app = new BareJS();
    let aborted = false;
    app.get('/', async (c) => { c.onAbort(() => { aborted = true; }); await sleep(30); return String(aborted); });
    const gone = new AbortController();
    const res = app.fetch(new Request('http://localhost/', { method: 'HEAD', signal: gone.signal }));
    gone.abort();
    await sleep(1);
    expect(aborted).toBe(true);
    await res;
  });
});

describe('answers that share a connection', () => {
  for (const engine of ENGINES) {
    it(`${engine}: 100 Continue never lands between the headers and the body of a reply`, async () => {
      const app = new BareJS();
      app.post('/big', () => new Response('z'.repeat(9)));
      const port = await listen(app, engine);
      for (const body of ['Content-Length: 3\r\n\r\nabc', 'Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n']) {
        const c = await connect(port, `GET /x HTTP/1.1\r\nHost: a\r\n\r\nPOST /big HTTP/1.1\r\nHost: a\r\nExpect: 100-continue\r\n${body}`);
        await until(() => c.data().includes('zzzzzzzzz'));
        c.socket.destroy();
        expect(c.data().toString()).not.toMatch(/200 OK[^]*100 Continue/i);
        expect(c.data().toString()).toMatch(/\r\n\r\nz{9}$/);
      }
    });

    it(`${engine}: no body on a HEAD request that fails`, async () => {
      const app = new BareJS();
      app.get('/s', () => 'static');
      app.head('/h', (ctx: any) => { throw Object.assign(new Error(ctx.params.x ?? 'no'), { status: 409 }); });
      app.get('/ok', () => 'ok');
      const port = await listen(app, engine);
      for (const [path, host] of [['/s', 'a b'], ['/h', 'a'], ['/h', 'a b'], ['/none', 'a'], ['/none', 'a b']]) {
        const { head, body } = await http(port, 'HEAD', path!, host);
        // The server library itself refuses some requests, and then it closes the connection
        if (!body.includes('uWebSockets')) expect({ path, host, head, body }).toEqual({ path, host, head, body: '' });
      }
    });

    it(`${engine}: stop() lets a slow client get the whole of a large reply`, async () => {
      const size = 12_000_000;
      const app = new BareJS();
      app.get('/a', () => new Response(new Uint8Array(size).fill(97)));
      const port = await listen(app, engine);
      const socket = net.connect(port, '127.0.0.1', () => socket.write('GET /a HTTP/1.1\r\nHost: a\r\n\r\n'));
      let got = 0;
      let stopped = false;
      let early = false;
      socket.on('error', () => {});
      socket.on('data', (d) => {
        got += d.length;
        if (stopped && got < size / 2) early = true;
        socket.pause();
        setTimeout(() => socket.resume(), 1);
      });
      await sleep(50);
      void app.stop().then(() => { stopped = true; });
      await until(() => got > size, 5000);
      socket.destroy();
      expect(got).toBeGreaterThan(size);
      // Windows takes the whole reply from the server at once
      if (process.platform !== 'win32') expect(early).toBe(false);
    });

    it(`${engine}: half a surrogate pair is sent as valid UTF-8`, async () => {
      const app = new BareJS();
      app.get('/t', (ctx: any) => ctx.text('a\ud800b'));
      app.get('/r', () => 'a\ud800b');
      const port = await listen(app, engine);
      for (const path of ['/t', '/r']) expect((await http(port, 'GET', path)).body).toBe(Buffer.from('a\ufffdb').toString('latin1'));
    });
  }
});

it('idempotency() keeps little more than the bytes of a body in tiny chunks', async () => {
  const { idempotency } = await import('../src/security/idempotency');
  const { idempotency: edge } = await import('../src/security/edge-idempotency');
  for (const [app, mw] of [[new BareJS(), idempotency()], [new BareEdge(), edge()]] as any[]) {
    app.use(mw);
    let pulled = 0;
    app.post('/', async (ctx: any) => {
      const reader = ctx.req.body.getReader();
      const first = await reader.read();
      return new Response(`${first.value.byteLength} ${ctx.ip}`);
    });
    const body = new ReadableStream({ pull(c) { if (pulled++ === 5000) c.close(); else c.enqueue(new Uint8Array(1)); } });
    const init: any = { method: 'POST', body, duplex: 'half', headers: { 'idempotency-key': 'k' } };
    const res = await app.fetch(new Request('http://a/', init), '9.9.9.9');
    // One piece, not 5,000
    expect(await res.text()).toBe('5000 9.9.9.9');
  }
});

for (const engine of ENGINES) {
  it(`${engine}: half a surrogate pair in a WebSocket text or close reason is sent as valid UTF-8`, async () => {
    const app = new BareJS();
    const half = 'x\ud800y';
    app.get('/publish', () => { (app as any).server.raw.publish('room', half); return 'ok'; });
    app.ws('/ws', {
      open(ws: any) { ws.subscribe('room'); },
      message(ws: any, message: any) {
        const how = String(message);
        if (how === 'send') ws.send(half);
        else if (how === 'publish') ws.publish('room', half);
        else ws.close(4000, half);
      }
    } as any);
    const port = await listen(app, engine);
    const open = () => new Promise<{ ws: WebSocket; got: string[] }>((done) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const got: string[] = [];
      ws.onmessage = ({ data }) => { got.push(String(data)); };
      ws.onclose = ({ code, reason }) => { got.push(`${code} ${reason}`); };
      ws.onopen = () => done({ ws, got });
    });
    const [a, b] = [await open(), await open()];
    a.ws.send('publish');
    expect(await until(() => b.got.length === 1)).toBe(true);
    b.ws.send('send');
    expect(await until(() => b.got.length === 2)).toBe(true);
    // Node.js has no `publish()` for the whole server
    const forAll = engine !== 'http';
    if (forAll) expect((await http(port, 'GET', '/publish')).status).toBe(200);
    b.ws.send('close');
    expect(await until(() => b.got.at(-1)!.startsWith('4000'))).toBe(true);
    expect(b.got).toEqual([...Array(forAll ? 3 : 2).fill('x\ufffdy'), '4000 x\ufffdy']);
    expect(a.got).toEqual(forAll ? ['x\ufffdy'] : []);
    a.ws.close();
  });

  it(`${engine}: an invalid Host gives a url that can be parsed, or a 400`, async () => {
    const app = new BareJS();
    const read = (ctx: any) => { try { return new URL(ctx.req.url).pathname; } catch { return 'no url'; } };
    app.get('/a', read);
    app.get('/b', (ctx: any) => read(ctx));
    app.get('/c/:id', ({ req }: any) => { try { return new URL(req.url).pathname; } catch { return 'no url'; } });
    app.get('/d', (_c: any, next: any) => next(), read);
    app.get('/e', { response: { type: 'string' } } as any, read);
    app.get('/f', (ctx: any, next: any) => (new URL(ctx.req.url), next()), () => '/f');
    app.get('/g', function (ctx: any) { return new URL(arguments[0].req.url).pathname; });
    const port = await listen(app, engine);
    for (const path of ['/a', '/b', '/c/1', '/d', '/e', '/f', '/g']) {
      // A valid one in between, because the origin of the last valid url is remembered
      for (const host of ['', 'a', ':', '%', 'a%', '%zz', '[', 'a', '%', 'b:80', '[::1]', 'a b', 'a@b']) {
        const { status, body } = await http(port, 'GET', path, host);
        if (status !== 400) expect({ path, host, status, body }).toEqual({ path, host, status: 200, body: path });
      }
    }
  });

  it(`${engine}: a WebSocket text message keeps its byte order mark`, async () => {
    const app = new BareJS();
    app.ws('/ws', { message(ws: any, m: any) { ws.send(m); } });
    const port = await listen(app, engine);
    const c = await connect(port, 'GET /ws HTTP/1.1\r\nHost: a\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
    await until(() => c.data().includes('\r\n\r\n'));
    c.clear();
    c.socket.write(Buffer.from([0x81, 0x84, 0, 0, 0, 0, 0xef, 0xbb, 0xbf, 0x61]));
    await until(() => c.data().length >= 3);
    c.socket.destroy();
    expect(c.data().toString('hex')).toBe('8104efbbbf61');
  });
}

for (const engine of ENGINES) {
  it(`${engine}: chunks that are ready together all arrive, in order`, async () => {
    const app = new BareJS();
    const parts = (n: number, size: number, wait: boolean) => new Response(new ReadableStream({
      async start(k) {
        for (let i = 0; i < n; i++) {
          k.enqueue(new Uint8Array(size).fill(97 + i));
          k.enqueue(new Uint8Array(0));
          if (wait && i > 0) await new Promise((r) => setTimeout(r, 2));
        }
        k.close();
      }
    }));
    app.get('/s/:n/:size/:wait', (ctx: any) => parts(+ctx.params.n, +ctx.params.size, ctx.params.wait === '1'));
    const port = await listen(app, engine);
    for (const n of [0, 1, 2, 3, 5]) for (const size of [1, 100, 300_000]) for (const wait of [0, 1]) {
      const text = await (await fetch(`http://127.0.0.1:${port}/s/${n}/${size}/${wait}`)).text();
      expect({ n, size, length: text.length }).toEqual({ n, size, length: n * size });
      for (let i = 0; i < n; i++) expect(text[i * size] + text[(i + 1) * size - 1]).toBe(String.fromCharCode(97 + i).repeat(2));
    }
  });
}

describe('route order', () => {
  type Def = [method: string, path: string];
  const build = (App: any, defs: Def[]) => {
    const app = new App();
    for (const [m, p] of defs) app[m.toLowerCase()](p, (c: any) => c.json(`${m} ${p}`));
    return app;
  };
  const answer = async (app: any, method: string, path: string) => {
    const r = await app.fetch(new Request(`http://a${path}`, { method }));
    return r.status === 200 ? await r.json() : r.status;
  };

  it('a route of another method does not change which route answers', async () => {
    const get: Def[] = [['GET', '/:n{[0-9]+}/a'], ['GET', '/:n{[^.]+}/:id']];
    const patch: Def = ['PATCH', '/:n{[^.]+}'];
    for (const App of [BareJS, BareEdge]) {
      for (const defs of [get, [patch, ...get], [get[0]!, patch, get[1]!], [...get, patch]]) {
        const app = build(App, defs);
        expect(await answer(app, 'GET', '/0/a')).toBe('GET /:n{[0-9]+}/a');
        expect(await answer(app, 'GET', '/x/a')).toBe('GET /:n{[^.]+}/:id');
        if (defs.includes(patch)) expect(await answer(app, 'PATCH', '/0')).toBe('PATCH /:n{[^.]+}');
      }
    }
  });

  it('the same for many random route tables', async () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const segs = ['a', '0', ':n{[0-9]+}', ':n{[^.]+}', ':m{[a-z]+}', ':p'];
    for (let round = 0; round < 150; round++) {
      const defs: Def[] = [];
      for (let i = 0; i < 9; i++) {
        const def: Def = [['GET', 'PATCH', 'PUT'][rnd(3)]!, '/' + Array.from({ length: 1 + rnd(3) }, () => segs[rnd(segs.length)]).join('/')];
        if (!defs.some(([m, p]) => m === def[0] && p === def[1])) defs.push(def);
      }
      const all = build(BareJS, defs);
      const edge = build(BareEdge, defs);
      for (const method of ['GET', 'PATCH', 'PUT']) {
        const alone = build(BareJS, defs.filter(([m]) => m === method));
        for (const path of ['/a', '/0', '/a/0', '/0/a', '/x.y/a', '/0/0/a', '/a/b/0']) {
          const want = await answer(alone, method, path);
          if (want === 404) continue;
          expect({ defs, method, path, got: await answer(all, method, path) }).toEqual({ defs, method, path, got: want });
          expect({ defs, method, path, edge: await answer(edge, method, path) }).toEqual({ defs, method, path, edge: want });
        }
      }
    }
  });

  for (const engine of ENGINES) {
    it(`${engine}: HEAD goes to the same route on the server as in fetch()`, async () => {
      const tables: Def[][] = [
        [['GET', '/x'], ['ALL', '/:id']],
        [['GET', '/x'], ['HEAD', '/:id']],
        [['GET', '/x/:n?'], ['HEAD', '/:id{x+}']],
        [['GET', '/x.y/:n{\\d+}?'], ['ALL', '/:id']],
        [['GET', '/a/:b'], ['HEAD', '/a/c']],
        [['GET', '/a/:b'], ['HEAD', '/*']],
        [['GET', '/x'], ['HEAD', '/other']]
      ];
      for (const defs of tables) {
        const app = new BareJS();
        for (const [m, p] of defs) (app as any)[m.toLowerCase()](p, (c: any) => { c.setHeader('x-route', `${m} ${p}`); return c.text('body'); });
        const port = await listen(app, engine);
        for (const path of ['/x', '/x.y', '/a/c', '/a/z', '/other']) {
          const server = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'HEAD' });
          const direct = await app.fetch(new Request(`http://a${path}`, { method: 'HEAD' }));
          expect({ defs, path, got: [server.status, server.headers.get('x-route')] })
            .toEqual({ defs, path, got: [direct.status, direct.headers.get('x-route')] });
        }
      }
    });
  }
});

for (const engine of ENGINES) {
  it(`${engine}: a kept fetch() response is readable, also when the handler returns it at once`, async () => {
    const upstream = createServer((_, res) => {
      const body = gzipSync('page');
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': body.length });
      res.end(body);
    });
    await new Promise<void>((ok) => upstream.listen(0, '127.0.0.1', ok));
    try {
      const kept = await fetch(`http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}/`);
      const app = new BareJS();
      app.get('/plain', () => kept.clone());
      app.get('/async', async () => kept.clone());
      app.get('/ctx', (ctx: any) => { ctx.setHeader('x-a', '1'); return kept.clone(); });
      app.get('/both', async (ctx: any) => { ctx.setHeader('x-a', '1'); return kept.clone(); });
      app.get('/mw', async (_: any, next: any) => next(), () => kept.clone());
      app.post('/post', (ctx: any) => { ctx.setHeader('x-a', '1'); return kept.clone(); });
      const port = await listen(app, engine);
      for (const path of ['/plain', '/async', '/ctx', '/both', '/mw', '/post']) {
        const method = path === '/post' ? 'POST' : 'GET';
        const live = await fetch(`http://127.0.0.1:${port}${path}`, { method });
        expect([path, live.headers.get('content-encoding'), await live.text()]).toEqual([path, null, 'page']);
        if (method === 'GET' && path.includes('ctx')) expect(live.headers.get('x-a')).toBe('1');
        const inner = await app.fetch(new Request(`http://a${path}`, { method }));
        expect([path, inner.headers.get('content-encoding'), await inner.text()]).toEqual([path, null, 'page']);
      }
    } finally {
      upstream.close();
    }
  });
}
