import { afterEach, describe, expect, it } from 'bun:test';
import http2 from 'node:http2';
import net from 'node:net';
import { BareJS } from '../src/core/bare';
import {
  GrpcError,
  GrpcStatus,
  assertGrpcRuntime,
  createGrpcFrameDecoder,
  createGrpcServer,
  defineService,
  frameGrpcMessage,
  grpc,
  httpStatusToGrpcStatus,
  proto,
  type GrpcContext,
  type GrpcServer
} from '../src/grpc';

/** Each case here fails when one check in the gRPC server is taken out or turned around. */

const isDeno = typeof (globalThis as any).Deno !== 'undefined';
const describeGrpc = isDeno ? describe.skip : describe;
const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (check: () => unknown, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end; await later(5)) if (check()) return true;
  return false;
};

const Msg = proto.message({ n: proto.int32(1), s: proto.string(2) }, 'Msg');
type M = { n: number; s: string };
const msg = (n: number, s = '') => frameGrpcMessage(Msg.encode({ n, s }));

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const start = async (server: GrpcServer) => {
  const handle = await server.listen(0, { host: '127.0.0.1' });
  const client = http2.connect(`http://127.0.0.1:${handle.port}`);
  client.on('error', () => {});
  cleanup.push(() => handle.stop(0), () => client.destroy());
  return { handle, client, call: (path: string, body?: Uint8Array | null, headers: any = {}) => call(client, path, body, headers) };
};
const def = (handler: any, kind?: any) => ({ ...(kind ? { kind } : {}), request: Msg, response: Msg, handler });

interface Reply { status: number; message: string; out: M[]; headers: any; trailers: any }
/** Opens a call. `done` gives the reply; nothing is sent until `req.write()`. */
const open = (client: http2.ClientHttp2Session, path: string, headers: any = {}) => {
  const req = client.request({ ':method': 'POST', ':path': path, 'content-type': 'application/grpc', te: 'trailers', ...headers });
  const out: M[] = [];
  const decoder = createGrpcFrameDecoder(1 << 24, (p) => out.push(Msg.decode(p) as M));
  const reply: any = { out, headers: {}, trailers: {} };
  req.on('response', (h) => { reply.headers = h; });
  req.on('trailers', (h) => { reply.trailers = h; });
  req.on('data', (c: Uint8Array) => decoder.push(c));
  req.on('error', () => {});
  const done = new Promise<Reply>((resolve) => req.on('close', () => {
    const end = 'grpc-status' in reply.trailers ? reply.trailers : reply.headers;
    resolve({ ...reply, status: Number(end['grpc-status'] ?? -1), message: decodeURIComponent(end['grpc-message'] ?? '') });
  }));
  return { req, out, done };
};
const call = (client: http2.ClientHttp2Session, path: string, body: Uint8Array | null = msg(1), headers: any = {}): Promise<Reply> => {
  const { req, done } = open(client, path, headers);
  if (body) req.end(body); else req.end();
  return done;
};
const quiet = async <T>(fn: () => Promise<T>): Promise<{ value: T; logs: string[] }> => {
  const real = console.error;
  const logs: string[] = [];
  console.error = (...args: any[]) => { logs.push(args.map(String).join(' ')); };
  try { return { value: await fn(), logs }; } finally { console.error = real; }
};

/** The clock of the computer, which someone can set. */
const setClock = (ms: number) => {
  const real = Date.now;
  Date.now = () => real() + ms;
  cleanup.push(() => { Date.now = real; });
};

describeGrpc('gRPC when the clock is set back', () => {
  it('still ends a call at its deadline', async () => {
    const { call } = await start(createGrpcServer().service('S', { Go: def(async (m: M) => { setClock(-3_600_000); await later(1000); return m; }) }));
    const began = performance.now();
    expect((await call('/S/Go', msg(1), { 'grpc-timeout': '100m' })).status).toBe(GrpcStatus.DEADLINE_EXCEEDED);
    expect(performance.now() - began).toBeLessThan(900);
  });

  it('does not add up the resets of a whole hour', async () => {
    const { client } = await start(createGrpcServer({ maxRstPerSecond: 3 }).service('S', { Hold: def(() => later(200)) }));
    const reset = async () => {
      const { req } = open(client, '/S/Hold');
      req.end(msg(1));
      await later(20);
      req.close(http2.constants.NGHTTP2_CANCEL);
    };
    for (let i = 0; i < 3; i++) await reset();
    setClock(-3_600_000);
    await later(1000);
    for (let i = 0; i < 3; i++) await reset();
    await later(50);
    expect(client.closed || client.destroyed).toBe(false);
  });
});

describeGrpc('gRPC metadata that node:http2 refuses', () => {
  const bad = { 'retry-after': ['1', '2'] };
  const service = {
    Head: def((m: M, ctx: GrpcContext) => { Object.assign(ctx.responseMetadata, bad); return m; }),
    Trail: def((m: M, ctx: GrpcContext) => { Object.assign(ctx.trailers, bad); return m; }),
    Fail: def(() => { throw new GrpcError(GrpcStatus.NOT_FOUND, 'gone', bad); }),
    FailLate: def(async function* (m: M) { yield m; throw new GrpcError(GrpcStatus.NOT_FOUND, 'gone', bad); }, 'server-stream'),
    Echo: def((m: M, ctx: GrpcContext) => { Object.assign(ctx.responseMetadata, ctx.metadata, { 'proxy-connection': 'x', 'http2-settings': 'x' }); return m; })
  };

  it('is sent, and the call ends with its status', async () => {
    const { call } = await start(createGrpcServer().service('S', service));
    for (const [method, status, sent] of [['Head', 0, 1], ['Trail', 0, 1], ['Fail', 5, 0], ['FailLate', 5, 1]] as const) {
      const { value, logs } = await quiet(() => call(`/S/${method}`));
      expect([method, value.status, value.out.length, logs.length]).toEqual([method, status, sent, 0]);
      // The client is node:http2, which keeps the first of the two
      expect(value.headers['retry-after'] ?? value.trailers['retry-after']).toBe('1');
    }
  });

  it('lets a handler send the metadata of the request back', async () => {
    const { call } = await start(createGrpcServer().service('S', service));
    const body = msg(1, 'longer than the reply');
    const { value, logs } = await quiet(() => call('/S/Echo', body, { 'content-length': String(body.length), 'x-id': '7' }));
    expect([value.status, value.headers['x-id'], logs]).toEqual([0, '7', []]);
    expect(value.headers['content-length']).toBeUndefined();
  });
});

describeGrpc('gRPC when things happen together', () => {
  it('cuts the calls when a second stop() does not wait', async () => {
    for (const stop of [(h: any) => h.stop(0), (_: any, server: GrpcServer) => server.stop(0)]) {
      const server = createGrpcServer().service('S', { Hold: def(() => later(3000)) });
      const { handle, client } = await start(server);
      const { req, done } = open(client, '/S/Hold');
      req.end(msg(1));
      await later(50);
      const began = performance.now();
      const first = handle.stop(2500);
      await later(20);
      await stop(handle, server);
      await Promise.all([first, done]);
      expect(performance.now() - began).toBeLessThan(1500);
    }
  });

  it('a second stop() that waits too does not cut the calls', async () => {
    const { handle, client } = await start(createGrpcServer().service('S', { Slow: def(async (m: M) => { await later(150); return m; }) }));
    const { req, done } = open(client, '/S/Slow');
    req.end(msg(1));
    await later(40);
    await Promise.all([handle.stop(2000), later(20).then(() => handle.stop(2000))]);
    expect((await done).status).toBe(0);
  });

  it('stop(0) tells the handlers at once', async () => {
    let signal: AbortSignal | undefined;
    const { handle, client } = await start(createGrpcServer().service('S', { Hold: def((_: M, ctx: GrpcContext) => { signal = ctx.signal; return later(200); }) }));
    open(client, '/S/Hold').req.end(msg(1));
    await until(() => signal);
    const stopped = handle.stop(0);
    expect([signal!.aborted, (signal!.reason as GrpcError).status]).toEqual([true, GrpcStatus.UNAVAILABLE]);
    await stopped;
  });

  it('app.stop(true) after app.stop() cuts the calls too', async () => {
    const plugin = grpc({ port: 0, host: '127.0.0.1', services: [defineService('S', { Hold: def(() => later(4000)) })] });
    const app = new BareJS().use(plugin as any);
    await app.listen(0, '127.0.0.1');
    await until(() => plugin.port);
    const client = http2.connect(`http://127.0.0.1:${plugin.port}`);
    client.on('error', () => {});
    cleanup.push(() => client.destroy());
    const { req, done } = open(client, '/S/Hold');
    req.end(msg(1));
    await later(50);
    const began = performance.now();
    const first = app.stop();
    await later(20);
    await app.stop(true);
    await Promise.all([first, done]);
    expect(performance.now() - began).toBeLessThan(2000);
  });

  it('gives a handler nothing that came after a broken message', async () => {
    const seen: any[] = [];
    const read = async (input: AsyncIterable<M>) => {
      await later(40);
      try { for await (const m of input) seen.push(m.n); } catch (err: any) { seen.push(err.status); }
      return { n: 0, s: '' };
    };
    const { call } = await start(createGrpcServer().service('S', { Up: def(read, 'client-stream') }));
    const broken = frameGrpcMessage(new Uint8Array([0xff]));
    expect((await call('/S/Up', Buffer.concat([msg(1), broken, msg(3)]))).status).toBe(GrpcStatus.INVALID_ARGUMENT);
    expect(seen).toEqual([GrpcStatus.INVALID_ARGUMENT]);
  });

  it('a client that leaves in the middle of a complete reply has not cancelled the call', async () => {
    // Only a cancel in the middle of the work counts for the limit
    for (const [code, options] of [[http2.constants.NGHTTP2_CANCEL, { maxRstPerSecond: 3 }], [http2.constants.NGHTTP2_INTERNAL_ERROR, {}]] as const) {
      const signals: AbortSignal[] = [];
      const { client, call } = await start(createGrpcServer(options).service('S', {
        Big: def((_: M, ctx: GrpcContext) => { signals.push(ctx.signal); return { n: 1, s: 'x'.repeat(300_000) }; }),
        Go: def((m: M) => m)
      }));
      for (let i = 0; i < 6; i++) {
        // Nobody reads the reply, so most of it waits in the server
        const req = client.request({ ':method': 'POST', ':path': '/S/Big', 'content-type': 'application/grpc', te: 'trailers' });
        req.on('error', () => {});
        req.end(msg(1));
        await until(() => signals.length > i, 500);
        await later(10);
        req.close(code);
      }
      await later(50);
      expect([code, signals.map((s) => s.aborted)]).toEqual([code, Array(6).fill(false)]);
      expect((await call('/S/Go')).status).toBe(0);
    }
  });

  it('a handler can still read all messages of a client that sent them and left', async () => {
    const read: number[] = [];
    let ended: unknown = 'no';
    let begun = false;
    const { client } = await start(createGrpcServer().service('S', {
      In: def(async (input: AsyncIterable<M>, ctx: GrpcContext) => {
        begun = true;
        await until(() => ctx.signal.aborted);
        await later(20);
        try { for await (const m of input) read.push(m.n); ended = 'end'; } catch (err) { ended = err; }
        return { n: 1, s: '' };
      }, 'client-stream')
    }));
    const { req } = open(client, '/S/In');
    for (let n = 1; n <= 5; n++) req.write(msg(n));
    req.end();
    await until(() => begun);
    await later(30);
    req.close(http2.constants.NGHTTP2_CANCEL);
    await until(() => ended !== 'no');
    expect([read, ended]).toEqual([[1, 2, 3, 4, 5], 'end']);
  });

  it('starts no more timers for calls that have ended', async () => {
    const realSet = globalThis.setTimeout;
    const wait = (ms: number) => new Promise<void>((r) => realSet(r, ms));
    let timers = 0;
    globalThis.setTimeout = ((fn: any, ms: number, ...rest: any[]) => {
      // Apps of other tests in this process may still have timers
      if (/grpc[\\/]server/.test(new Error().stack ?? '')) timers++;
      return realSet(fn, ms, ...rest);
    }) as any;
    cleanup.push(() => { globalThis.setTimeout = realSet; });
    const { client } = await start(createGrpcServer().service('S', {
      Go: def((m: M) => m, 'client-stream'),
      Fail: def(() => { throw new GrpcError(GrpcStatus.NOT_FOUND); }, 'client-stream')
    }));
    for (const path of ['/S/Go', '/S/Fail', '/S/None']) {
      for (const cancel of [false, true]) {
        for (let i = 0; i < 20; i++) {
          const { req } = open(client, path);
          req.write(msg(1));
          if (cancel) realSet(() => req.close(http2.constants.NGHTTP2_CANCEL), i % 4);
        }
      }
    }
    await wait(150);
    client.destroy();
    await wait(50);
    timers = 0;
    // Each timer that goes on waits for one second at most
    await wait(1200);
    expect(timers).toBe(0);
  });

  it('keeps no timer of a call that has ended', async () => {
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    const long = new Set<unknown>();
    globalThis.setTimeout = ((fn: any, ms: number, ...rest: any[]) => {
      const timer = realSet(fn, ms, ...rest);
      if (ms > 1_000_000) long.add(timer);
      return timer;
    }) as any;
    globalThis.clearTimeout = ((timer: any) => { long.delete(timer); realClear(timer); }) as any;
    cleanup.push(() => { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; });
    let begun = 0;
    const { client, call } = await start(createGrpcServer().service('S', {
      Fail: def(() => { throw new GrpcError(GrpcStatus.NOT_FOUND); }),
      Hold: def((_: M, ctx: GrpcContext) => new Promise((r) => ctx.signal.addEventListener('abort', r))),
      Later: def((m: M) => new Promise((r) => { setImmediate(() => { begun += long.size; r(m); }); }))
    }));
    const hours = { 'grpc-timeout': '99H' };
    await call('/S/Later', msg(1), hours);
    await call('/S/Fail', msg(1), hours);
    const { req, done } = open(client, '/S/Hold', hours);
    req.end(msg(1));
    await later(30);
    req.close(http2.constants.NGHTTP2_CANCEL);
    await done;
    expect(await until(() => long.size === 0, 1000)).toBe(true);
    expect(begun).toBe(1);
  });

  it('sends the headers of a bidi call before the first message, and of a client stream with the reply', async () => {
    const { client } = await start(createGrpcServer().service('S', {
      Both: def(async function* (input: AsyncIterable<M>) { for await (const m of input) yield m; }, 'bidi-stream'),
      Up: def(async (input: AsyncIterable<M>) => { for await (const _ of input); return { n: 9, s: '' }; }, 'client-stream')
    }));
    for (const [path, early] of [['/S/Both', true], ['/S/Up', false]] as const) {
      const { req, done } = open(client, path);
      let headers = false;
      req.on('response', () => { headers = true; });
      req.write(new Uint8Array(0));
      (req as any).flushHeaders?.();
      await until(() => headers, 150);
      expect([path, headers]).toEqual([path, early]);
      req.end(msg(1));
      expect((await done).status).toBe(0);
    }
  });

  it('keeps DEADLINE_EXCEEDED when the handler fails because of it', async () => {
    const { call } = await start(createGrpcServer().service('S', {
      Many: def(async function* (m: M, ctx: GrpcContext) {
        yield m;
        await new Promise((_, fail) => ctx.signal.addEventListener('abort', () => fail(new Error('stopped'))));
      }, 'server-stream')
    }));
    const { value } = await quiet(() => call('/S/Many', msg(1), { 'grpc-timeout': '60m' }));
    expect([value.status, value.message, value.out.length]).toEqual([GrpcStatus.DEADLINE_EXCEEDED, 'Deadline exceeded', 1]);
  });

  it('sends all of a large reply while the client is still sending', async () => {
    const { client } = await start(createGrpcServer().service('S', { Up: def(() => ({ n: 1, s: 'x'.repeat(1_000_000) }), 'client-stream') }));
    const { req, done } = open(client, '/S/Up');
    req.pause();
    req.write(msg(1));
    await later(100);
    req.resume();
    const reply = await done;
    expect([reply.status, reply.out[0]?.s.length]).toEqual([0, 1_000_000]);
  });

  it('gives a handler that still reads nothing after its reply', async () => {
    const seen: any[] = [];
    let reading: Promise<unknown> | undefined;
    const { client } = await start(createGrpcServer().service('S', {
      Up: def((input: AsyncIterable<M>) => {
        reading = (async () => { try { for await (const m of input) seen.push(m.n); } catch (err: any) { seen.push(err.status); } })();
        return { n: 1, s: 'x'.repeat(1_000_000) };
      }, 'client-stream')
    }));
    const { req, done } = open(client, '/S/Up');
    req.pause();
    req.write(new Uint8Array(0));
    await until(() => reading);
    for (const part of [msg(7), frameGrpcMessage(new Uint8Array([0xff]))]) { req.write(part); await later(30); }
    req.end();
    req.resume();
    expect((await done).status).toBe(0);
    await reading;
    expect(seen).toEqual([]);
  });

  it('does not log a bad reply that nobody waits for', async () => {
    let ended = 0;
    const { client, call } = await start(createGrpcServer().service('S', {
      Go: def(async (_: M, ctx: GrpcContext) => {
        await new Promise((r) => ctx.signal.addEventListener('abort', r));
        ended++;
        return { n: Symbol('no number') };
      })
    }));
    const { logs } = await quiet(async () => {
      await call('/S/Go', msg(1), { 'grpc-timeout': '30m' });
      const { req, done } = open(client, '/S/Go');
      req.end(msg(1));
      await later(30);
      req.close(http2.constants.NGHTTP2_CANCEL);
      await done;
      await until(() => ended === 2);
      await later(20);
    });
    expect([ended, logs]).toEqual([2, []]);
  });

  it('does not run the next interceptor when the client has left', async () => {
    let second = 0;
    let left: Promise<unknown> | undefined;
    const server = createGrpcServer().service('S', { Go: def((m: M) => m) });
    server.use(async (ctx, next) => {
      left = new Promise((r) => ctx.signal.addEventListener('abort', r));
      await left;
      await next();
    });
    server.use(async (_, next) => { second++; await next(); });
    const { client } = await start(server);
    const { req, done } = open(client, '/S/Go');
    req.end(msg(1));
    await until(() => left);
    req.close(http2.constants.NGHTTP2_CANCEL);
    await done;
    await left;
    await later(20);
    expect(second).toBe(0);
  });
});

describeGrpc('gRPC beside app.listen()', () => {
  it('starts with the defaults of app.listen(), also where Node.js cannot share a port', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const listen = net.Server.prototype.listen;
    // As on macOS and Windows, where the tests run this too
    net.Server.prototype.listen = function (this: net.Server, ...args: any[]) {
      if (!process.versions.bun && args[0]?.reusePort) throw Object.assign(new Error('listen ENOTSUP'), { code: 'ENOTSUP' });
      return (listen as any).apply(this, args);
    } as any;
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    cleanup.push(() => { Object.defineProperty(process, 'platform', platform); net.Server.prototype.listen = listen; });
    const plugin = grpc({ port: 0, services: [defineService('S', { Go: def((m: M) => m) })] });
    const app = new BareJS().use(plugin as any);
    cleanup.push(() => app.stop(true));
    await app.listen(0, '127.0.0.1');
    await until(() => plugin.port);
    const client = http2.connect(`http://127.0.0.1:${plugin.port}`);
    client.on('error', () => {});
    cleanup.push(() => client.destroy());
    expect((await call(client, '/S/Go')).status).toBe(0);
  });
});

describeGrpc('gRPC request headers', () => {
  it('refuses a call without a content-type, and goes on', async () => {
    const { client, call } = await start(createGrpcServer().service('S', { Go: def((m: M) => m) }));
    const req = client.request({ ':method': 'POST', ':path': '/S/Go', te: 'trailers' });
    const status = new Promise((r) => { req.on('response', (h) => r(h['grpc-status'])); req.on('error', r); });
    req.end(msg(1));
    expect(await status).toBe(String(GrpcStatus.INVALID_ARGUMENT));
    expect((await call('/S/Go')).status).toBe(0);
  });

  it('counts each value of a header that comes several times', async () => {
    let calls = 0;
    const { call } = await start(createGrpcServer({ maxHeaderListBytes: 4096 }).service('S', { Go: def((m: M) => { calls++; return m; }) }));
    expect((await call('/S/Go', msg(1), { 'set-cookie': ['a=1', 'b=2'] })).status).toBe(0);
    // Bun refuses the call itself
    expect([GrpcStatus.RESOURCE_EXHAUSTED, -1]).toContain((await call('/S/Go', msg(1), { 'set-cookie': Array(8).fill('a'.repeat(1000)) })).status as any);
    expect(calls).toBe(1);
  });
});

describe('gRPC settings', () => {
  it('assertGrpcRuntime() knows Bun 1.5 and Node.js', () => {
    for (const v of ['1.5.0', '1.10.2', '2.0.0']) expect(() => assertGrpcRuntime(v, null)).not.toThrow();
    for (const v of ['1.4.9', '1.0.0', '0.9.9', 'canary']) expect(() => assertGrpcRuntime(v, '22.0.0')).toThrow(`found Bun ${v}`);
    expect(() => assertGrpcRuntime('1.4.9')).toThrow('found Bun 1.4.9');
    expect(() => assertGrpcRuntime(null, '22.0.0')).not.toThrow();
    for (const v of [null, undefined, '']) expect(() => assertGrpcRuntime(null, v)).toThrow('not available in edge runtimes');
  });

  it('maps every HTTP status', () => {
    const table = { 400: 3, 401: 16, 403: 7, 404: 5, 408: 4, 504: 4, 409: 10, 413: 8, 429: 8, 501: 12, 503: 14, 500: 13, 502: 13, 418: 2, 302: 2, 499: 2 };
    for (const [http, status] of Object.entries(table)) expect([http, httpStatusToGrpcStatus(Number(http))]).toEqual([http, status as any]);
  });
});

describeGrpc('createGrpcServer()', () => {
  it('refuses options and names that are not valid', () => {
    for (const name of ['maxMessageBytes', 'maxDepth', 'maxConcurrentStreams', 'maxSessionMemory', 'maxHeaderListPairs', 'maxHeaderListBytes', 'maxRstPerSecond']) {
      for (const v of [0, -1, 1.5, NaN, Infinity]) expect(() => createGrpcServer({ [name]: v })).toThrow(`${name} must be a positive integer (got ${v})`);
      createGrpcServer({ [name]: 1 });
    }
    for (const v of [-1, 1.5, NaN]) expect(() => createGrpcServer({ drainTimeoutMs: v })).toThrow('drainTimeoutMs must be a non-negative integer');
    createGrpcServer({ drainTimeoutMs: 0, defaultTimeoutMs: 0.5 });
    for (const v of [0, -1, NaN, Infinity]) expect(() => createGrpcServer({ defaultTimeoutMs: v })).toThrow('defaultTimeoutMs must be a positive finite number');
    const s = createGrpcServer();
    expect(() => s.use('x' as any)).toThrow('Interceptor must be a function');
    for (const name of ['', 5, 'a..b', 'a/b', 'a b']) expect(() => s.service(name as any, {})).toThrow('Invalid service name');
    for (const [method, d] of [['', def(() => {})], ['a/b', def(() => {})], ['a.b', def(() => {})], ['Go', undefined], ['Go', { request: Msg, response: Msg }]] as any) expect(() => s.service('S', { [method]: d })).toThrow('Invalid method definition');
    expect(s.use(() => {}).service('a.S-1_x', { 'Go-1_x': def(() => {}) })).toBe(s);
  });

  it('answers only POST with the gRPC type, on a known path', async () => {
    let calls = 0;
    const { call } = await start(createGrpcServer().service('S', { Go: def((m: M) => { calls++; return m; }) }));
    for (const type of ['application/grpc', 'application/grpc+proto', 'application/grpc; charset=x', 'Application/GRPC ;x']) expect([type, (await call('/S/Go', msg(5), { 'content-type': type })).out]).toEqual([type, [{ n: 5, s: '' }]]);
    expect(calls).toBe(4);
    for (const type of ['application/grpc-web', 'application/grpc+json', 'application/json', 'text/plain; application/grpc']) {
      const r = await call('/S/Go', msg(5), { 'content-type': type });
      expect([type, r.status, r.message]).toEqual([type, 3, 'Expected content-type: application/grpc']);
    }
    const put = await call('/S/Go', msg(5), { ':method': 'PUT' });
    expect([put.status, put.message, put.headers['content-type'], put.headers[':status']]).toEqual([12, 'gRPC requires HTTP POST', 'application/grpc', 200]);
    for (const path of ['/S/go', '/S', '/', '/S/Go/', '/S/Go?x']) expect(await call(path)).toMatchObject({ status: 12, message: `Method not found: ${path}` });
    expect((await call('/' + 'x'.repeat(300))).message).toBe(`Method not found: /${'x'.repeat(127)}`);
    expect(calls).toBe(4);
  });

  it('gives the handler the call', async () => {
    const seen: GrpcContext[] = [];
    const shutdown = new AbortController();
    const handler = (_: M, ctx: GrpcContext) => { seen.push(ctx); return { n: 1, s: '' }; };
    const { call } = await start(createGrpcServer({ shutdownSignal: () => shutdown.signal }).service('S', { Go: def(handler), St: def(handler, 'server-stream') }));
    const before = Date.now();
    await call('/S/Go', msg(1), { 'grpc-timeout': '5S', 'x-a': 'b' });
    await call('/S/St');
    const [a, b] = seen as any[];
    expect([a.service, a.method, a.path, a.kind, a.peerIp, a.metadata['x-a'], a.metadata[':path'], a.shutdownSignal, a.signal.aborted, a.user]).toEqual(['S', 'Go', '/S/Go', 'unary', '127.0.0.1', 'b', undefined, shutdown.signal, false, undefined]);
    expect(Object.keys(a.metadata).filter((k) => k.startsWith(':'))).toEqual([]);
    expect(a.deadline - before).toBeGreaterThanOrEqual(5000);
    expect(a.deadline - before).toBeLessThan(7000);
    expect([b.kind, b.deadline]).toEqual(['server-stream', undefined]);
    const { call: plain } = await start(createGrpcServer({ defaultTimeoutMs: 9000 }).service('S', { Go: def(handler) }));
    await plain('/S/Go');
    await plain('/S/Go', msg(1), { 'grpc-timeout': 'junk' });
    await plain('/S/Go', msg(1), { 'grpc-timeout': '1S' });
    expect(seen.slice(2).map((c) => Math.round((c.deadline! - Date.now()) / 1000))).toEqual([9, 9, 1]);
    expect(seen[2]!.shutdownSignal).toBeUndefined();
  });

  it('reads exactly one message for a unary call', async () => {
    const { call, client } = await start(createGrpcServer({ maxMessageBytes: 20 }).service('S', { Go: def((m: M) => m) }));
    const two = new Uint8Array([...msg(1), ...msg(2)]);
    const cases: Array<[Uint8Array | null, number, string]> = [
      [two, 3, 'Expected a single request message'], [null, 3, 'Incomplete gRPC request frame'], [msg(1).slice(0, -1), 3, 'Incomplete gRPC request frame'],
      [new Uint8Array([...msg(1), 0]), 3, 'Incomplete gRPC request frame'], [new Uint8Array([0, 0, 0, 0, 1, 0xff]), 3, 'Invalid protobuf message'],
      [msg(1, 'x'.repeat(16)), 0, ''], [msg(1, 'x'.repeat(17)), 8, 'gRPC message size 21 exceeds limit 20'], [new Uint8Array([1, 0, 0, 0, 0]), 12, 'gRPC message compression is not supported']
    ];
    for (const [body, status, message] of cases) {
      const r = await call('/S/Go', body);
      expect([r.status, r.message]).toEqual([status, message]);
    }
    const slow = open(client, '/S/Go');
    for (const b of msg(7)) { slow.req.write(new Uint8Array([b])); await later(1); }
    slow.req.end();
    expect((await slow.done).out).toEqual([{ n: 7, s: '' }]);
  });

  it('counts the size of a reply exactly, in one message and in a stream', async () => {
    const reply = (m: M) => ({ n: 0, s: 'x'.repeat(m.n) });
    const { call } = await start(createGrpcServer({ maxMessageBytes: 20 }).service('S', {
      Go: def(reply), St: def((m: M) => [{ n: 1, s: '' }, reply(m)], 'server-stream'), Undef: def(() => undefined)
    }));
    for (const path of ['/S/Go', '/S/St']) {
      expect((await call(path, msg(18))).status).toBe(0);
      expect(await call(path, msg(19))).toMatchObject({ status: 8, message: 'Response message size 21 exceeds limit 20' });
    }
    expect(await call('/S/Undef')).toMatchObject({ status: 0, message: '', out: [] });
  });

  it('streams every kind of result', async () => {
    const items = [1, 2, 3].map((n) => ({ n, s: '' }));
    const make: Record<string, () => unknown> = { Arr: () => items, Set: () => new Set(items), Gen: async function* () { yield* items; }, None: () => undefined, Num: () => 5, Null: () => null };
    const defs = (kind: string) => Object.fromEntries(Object.entries(make).map(([k, fn]) => [k, def(fn, kind)]));
    const { call } = await start(createGrpcServer().service('A', defs('server-stream')).service('B', defs('bidi-stream')));
    for (const svc of ['A', 'B']) for (const name of Object.keys(make)) {
      const r = await call(`/${svc}/${name}`);
      expect([svc, name, r.status, r.out]).toEqual([svc, name, 0, ['Arr', 'Set', 'Gen'].includes(name) ? items : []]);
    }
  });

  it('gives a handler all messages in order, however fast it reads', async () => {
    const sum = (wait: number) => async (input: AsyncIterable<M>) => { const all: number[] = []; for await (const m of input) { all.push(m.n); if (wait && m.n % 20 === 0) await later(wait); } return { n: all.length, s: String(all.every((v, i) => v === i + 1)) }; };
    const { client, call } = await start(createGrpcServer().service('S', { Fast: def(sum(0), 'client-stream'), Slow: def(sum(3), 'client-stream'), Echo: def(async function* (input: AsyncIterable<M>) { for await (const m of input) yield m; }, 'bidi-stream') }));
    const many = Buffer.concat(Array.from({ length: 200 }, (_, i) => msg(i + 1)));
    for (const path of ['/S/Fast', '/S/Slow']) {
      expect((await call(path, many)).out).toEqual([{ n: 200, s: 'true' }]);
      expect((await call(path, null)).out).toEqual([{ n: 0, s: 'true' }]);
    }
    expect((await call('/S/Echo', many)).out.map((m) => m.n)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    // One by one, with the answer before the next message
    const { req, out, done } = open(client, '/S/Echo');
    for (let i = 1; i < 5; i++) { req.write(msg(i)); expect(await until(() => out.length === i)).toBe(true); }
    req.end();
    expect((await done).status).toBe(0);
  });

  it('stops reading from the network while the handler does not read', async () => {
    for (const kind of ['client-stream', 'bidi-stream']) {
      let go!: () => void;
      const wait = new Promise<void>((r) => { go = r; });
      let count = 0;
      const { client } = await start(createGrpcServer({ maxMessageBytes: 200_000 }).service('S', { Go: def(async (input: AsyncIterable<M>) => { await wait; for await (const _ of input) count++; return kind === 'bidi-stream' ? [] : { n: count, s: '' }; }, kind) }));
      const { req, done } = open(client, '/S/Go');
      let sent = 0;
      const part = msg(1, 'x'.repeat(20_000));
      for (let i = 0; i < 300; i++) req.write(part, () => { sent++; });
      req.end();
      await later(80);
      const held = sent;
      expect([kind, held < 200]).toEqual([kind, true]);
      go();
      expect((await done).status).toBe(0);
      expect(count).toBe(300);
    }
  });

  it('holds at most 16 messages, or the bytes of one large message, for a handler that is behind', async () => {
    for (const kind of ['client-stream', 'bidi-stream']) for (const [size, most] of [[10, 16], [60_000, 4]] as const) {
      let read = 0;
      let go!: () => void;
      const wait = new Promise<void>((r) => { go = r; });
      const request: any = { encode: Msg.encode, decode: (b: Uint8Array) => { read++; return Msg.decode(b); } };
      let count = 0;
      const { client } = await start(createGrpcServer({ maxMessageBytes: 200_000 }).service('S', { Go: { kind: kind as any, request, response: Msg, handler: async (input: AsyncIterable<M>) => {
        await wait;
        for await (const _ of input) count++;
        return kind === 'bidi-stream' ? [] : { n: count, s: '' } as any;
      } } }));
      const { req, done } = open(client, '/S/Go');
      // In pieces of their own, because all messages of one piece are read together
      for (let i = 0; i < 40; i++) { req.write(msg(1, 'x'.repeat(size))); await later(1); }
      await later(30);
      expect(read).toBeGreaterThanOrEqual(most);
      expect(read).toBeLessThan(most + 6);
      go();
      req.end();
      expect([(await done).status, count]).toEqual([0, 40]);
    }
  });

  it('passes on a GrpcError of the codec, and of nothing else', async () => {
    const codec = (error: Error): any => ({ encode: Msg.encode, decode: () => { throw error; } });
    const { call } = await start(createGrpcServer().service('S', {
      Own: { request: codec(new GrpcError(GrpcStatus.OUT_OF_RANGE, 'far')), response: Msg, handler: (m: any) => m },
      Other: { request: codec(new Error('secret')), response: Msg, handler: (m: any) => m }
    }));
    expect(await call('/S/Own')).toMatchObject({ status: 11, message: 'far' });
    expect(await call('/S/Other')).toMatchObject({ status: 3, message: 'Invalid protobuf message' });
  });

  it('counts the resets of a connection exactly, for one second', async () => {
    for (const [resets, wait, alive] of [[5, 0, true], [6, 0, false], [8, 220, true]] as const) {
      const { client, call } = await start(createGrpcServer({ maxRstPerSecond: 5 }).service('S', { Go: def((m: M) => m), Hold: def(async (_: M, ctx: GrpcContext) => { while (!ctx.signal.aborted) await later(5); return { n: 1, s: '' }; }) }));
      for (let i = 0; i < resets; i++) {
        const { req } = open(client, '/S/Hold');
        req.write(msg(1));
        await later(5 + wait);
        req.close(http2.constants.NGHTTP2_CANCEL);
      }
      await later(60);
      expect([resets, wait, client.closed || client.destroyed]).toEqual([resets, wait, !alive]);
      if (alive) expect((await call('/S/Go')).status).toBe(0);
    }
  });

  it('counts a reset once, whatever its code', async () => {
    const { NGHTTP2_CANCEL, NGHTTP2_INTERNAL_ERROR, NGHTTP2_REFUSED_STREAM } = http2.constants;
    for (const code of [NGHTTP2_CANCEL, NGHTTP2_INTERNAL_ERROR, NGHTTP2_REFUSED_STREAM]) {
      const { client, call } = await start(createGrpcServer({ maxRstPerSecond: 5 }).service('S', { Go: def((m: M) => m), Hold: def(async (_: M, ctx: GrpcContext) => { while (!ctx.signal.aborted) await later(5); return { n: 1, s: '' }; }) }));
      for (const resets of [5, 1]) {
        for (let i = 0; i < resets; i++) {
          const { req } = open(client, '/S/Hold');
          req.write(msg(1));
          await later(5);
          req.close(code);
        }
        await later(60);
        expect([code, resets, client.closed || client.destroyed]).toEqual([code, resets, resets === 1]);
        if (resets === 5) expect((await call('/S/Go')).status).toBe(0);
      }
    }
  });

  it.skipIf(process.platform !== 'linux')('shares a port only when asked to', async () => {
    const one = await createGrpcServer().listen(0, { host: '127.0.0.1', reusePort: true });
    const two = await createGrpcServer().listen(one.port, { host: '127.0.0.1', reusePort: true });
    expect(two.port).toBe(one.port);
    await expect(createGrpcServer().listen(one.port, { host: '127.0.0.1' })).rejects.toMatchObject({ code: 'EADDRINUSE' });
    await Promise.all([one.stop(0), two.stop(0)]);
  });

  it('ends the input with an error when the request is damaged or cut', async () => {
    const seen: any[] = [];
    const read = async (input: AsyncIterable<M>) => { const it = input[Symbol.asyncIterator](); for (let i = 0; i < 9; i++) { try { const r = await it.next(); if (r.done) { seen.push('end', (await it.next()).done); return { n: 0, s: '' }; } seen.push(r.value.n); } catch (e: any) { seen.push(e.message); await it.next().catch((e2: any) => seen.push(e2 === e)); throw e; } } };
    const swallow = async (input: AsyncIterable<M>) => { try { for await (const _ of input); } catch {} return [] as any; };
    const { call } = await start(createGrpcServer().service('S', { C: def(read, 'client-stream'), B: def(read, 'bidi-stream'), Cs: def(swallow, 'client-stream'), Bs: def(swallow, 'bidi-stream') }));
    const bad = new Uint8Array([0, 0, 0, 0, 1, 0xff]);
    for (const [body, error, status] of [[msg(1).slice(0, -1), 'Incomplete gRPC frame', 3], [new Uint8Array([...bad, ...msg(2)]), 'Invalid protobuf message', 3], [new Uint8Array([1, 0, 0, 0, 0]), 'gRPC message compression is not supported', 12]] as const) {
      for (const path of ['/S/C', '/S/B']) {
        seen.length = 0;
        expect([path, (await call(path, body)).status, seen]).toEqual([path, status, [error, true]]);
      }
      if (body[0] === 1 || body.length > 6) for (const path of ['/S/Cs', '/S/Bs']) expect([path, (await call(path, body)).status]).toEqual([path, status]);
    }
    seen.length = 0;
    await call('/S/C', msg(4));
    expect(seen).toEqual([4, 'end', true]);
  });

  it('ends a call at its deadline, before and after the reply has started', async () => {
    const reasons: any[] = [];
    const note = (ctx: GrpcContext) => ctx.signal.addEventListener('abort', () => reasons.push((ctx.signal.reason as any).status));
    const { call, client } = await start(createGrpcServer().service('S', {
      Go: def(async (_: M, ctx: GrpcContext) => { note(ctx); await later(150); return { n: 1, s: '' }; }),
      St: def(async function* (_: M, ctx: GrpcContext) { note(ctx); yield { n: 1, s: '' }; await later(150); yield { n: 2, s: '' }; }, 'server-stream')
    }));
    expect(await call('/S/Go', msg(1), { 'grpc-timeout': '40m' })).toMatchObject({ status: 4, message: 'Deadline exceeded', out: [] });
    expect(await call('/S/St', msg(1), { 'grpc-timeout': '60m' })).toMatchObject({ status: 4, message: 'Deadline exceeded', out: [{ n: 1, s: '' }] });
    expect(reasons).toEqual([4, 4]);
    expect((await call('/S/Go', msg(1), { 'grpc-timeout': '0m' })).status).toBe(4);
    expect(reasons).toHaveLength(2);
    // Before the request has arrived in full
    const { req, done } = open(client, '/S/Go', { 'grpc-timeout': '30m' });
    req.on('response', () => req.close());
    expect((await done).status).toBe(4);
    expect((await call('/S/Go', msg(1), { 'grpc-timeout': '5S' })).status).toBe(0);
  });

  it('tells the handler that the client has left', async () => {
    const seen: any[] = [];
    const note = (ctx: GrpcContext) => ctx.signal.addEventListener('abort', () => seen.push([ctx.method, (ctx.signal.reason as any).status, (ctx.signal.reason as any).details]));
    let steps = 0;
    const { client } = await start(createGrpcServer().service('S', {
      Go: def(async (_: M, ctx: GrpcContext) => { note(ctx); await later(60); return { n: 1, s: '' }; }),
      St: def(async function* (_: M, ctx: GrpcContext) { note(ctx); while (steps < 100_000) { steps++; yield { n: 1, s: 'x'.repeat(1000) }; if (steps % 50 === 0) await later(1); } }, 'server-stream'),
      Bi: def(async (input: AsyncIterable<M>, ctx: GrpcContext) => { note(ctx); try { for await (const _ of input); } catch (e: any) { seen.push(e.status); } return []; }, 'bidi-stream')
    }));
    for (const method of ['Go', 'St', 'Bi']) {
      seen.length = 0;
      const { req } = open(client, `/S/${method}`);
      req.write(msg(1));
      if (method !== 'Bi') req.end();
      await later(25);
      if (method === 'Bi') req.destroy(); else req.close(http2.constants.NGHTTP2_CANCEL);
      expect([method, await until(() => seen.length >= (method === 'Bi' ? 2 : 1))]).toEqual([method, true]);
      expect(seen[0]).toEqual([method, 1, 'Client cancelled request']);
      if (method === 'Bi') expect(seen[1]).toBe(1);
    }
    const at = steps;
    await later(40);
    expect(steps - at).toBeLessThan(3);
  });

  it('ends a request that the client keeps open after the reply, with the whole reply sent first', async () => {
    const { client, call: ask } = await start(createGrpcServer({ maxConcurrentStreams: 10 }).service('S', {
      Early: def(() => ({ n: 7, s: 'x'.repeat(200_000) }), 'client-stream'),
      EarlyBidi: def(function* () { yield { n: 1 }; }, 'bidi-stream'),
      Bad: def(() => { throw new GrpcError(GrpcStatus.ABORTED, 'no'); }, 'client-stream'),
      Never: def(() => new Promise(() => {}))
    }));
    // More calls than the connection has places for
    for (let i = 0; i < 15; i++) {
      for (const [path, status, n] of [['/S/Early', 0, 7], ['/S/EarlyBidi', 0, 1], ['/S/Bad', GrpcStatus.ABORTED], ['/S/Never', GrpcStatus.DEADLINE_EXCEEDED]] as const) {
        const { req, done } = open(client, path, path === '/S/Never' ? { 'grpc-timeout': '20m' } : {});
        req.write(msg(1));
        const reply = await Promise.race([done, later(3000)]);
        expect([path, reply?.status, reply?.out[0]?.n]).toEqual([path, status, n]);
        expect(req.rstCode).toBe(0);
      }
    }
    expect((await ask('/S/Bad')).status).toBe(GrpcStatus.ABORTED);
  });

  it('ends the input of work that still reads after the reply', async () => {
    for (const count of [1, 60]) {
      let input: AsyncIterator<unknown> | undefined;
      const { client } = await start(createGrpcServer().service('S', {
        Early: def(async (messages: AsyncIterable<unknown>) => { input = messages[Symbol.asyncIterator](); await later(50); return { n: 1 }; }, 'client-stream')
      }));
      const { req, done } = open(client, '/S/Early');
      for (let i = 0; i < count; i++) req.write(msg(i));
      expect((await done).status).toBe(0);
      const read = (async () => { while (!(await input!.next()).done); })().then(() => 'end', () => 'end');
      expect(await Promise.race([read, later(2000)])).toBe('end');
    }
  });

  it('waits for a client that reads slowly', async () => {
    let made = 0;
    const { client } = await start(createGrpcServer().service('S', { St: def(async function* () { for (; made < 300; made++) yield { n: made, s: 'x'.repeat(20_000) }; }, 'server-stream') }));
    const req = client.request({ ':method': 'POST', ':path': '/S/St', 'content-type': 'application/grpc' });
    req.on('error', () => {});
    req.end(msg(1));
    await later(80);
    expect(made).toBeLessThan(150);
    let bytes = 0;
    req.on('data', (c: Uint8Array) => { bytes += c.length; });
    await new Promise((r) => req.on('close', r));
    expect([made, bytes > 6_000_000]).toEqual([300, true]);
  });

  it('sends only metadata that a header can hold', async () => {
    const meta = { 'X-Ok': 'a', list: ['a', 'b\n', 5 as any, 'c'], none: ['\n'], 'a-bin': 'QUI=', 'b-bin': 'no base64!', bad: 'a\r\nb', 'bad key': 'x', ':path': 'x', te: 'x', 'grpc-status': '9', num: 5 as any, '': 'x', long: '~ !' };
    const want = { 'x-ok': 'a', list: 'a, c', 'a-bin': 'QUI=', long: '~ !' };
    const own = (h: any) => Object.fromEntries(Object.entries(h).filter(([k]) => !k.startsWith(':') && !['content-type', 'grpc-status', 'grpc-message', 'date'].includes(k)));
    const { call } = await start(createGrpcServer().service('S', {
      Go: def((_: M, ctx: GrpcContext) => { Object.assign(ctx.responseMetadata, meta); Object.assign(ctx.trailers, meta); return { n: 1, s: '' }; }),
      Err: def(() => { throw new GrpcError(GrpcStatus.ABORTED, 'no', meta); }),
      Late: def(function* () { yield { n: 1, s: '' }; throw new GrpcError(GrpcStatus.ABORTED, 'no', meta); }, 'server-stream')
    }));
    const ok = await call('/S/Go');
    expect([own(ok.headers), own(ok.trailers), ok.status]).toEqual([want, want, 0]);
    const err = await call('/S/Err');
    expect([err.status, err.message, own(err.headers)]).toEqual([10, 'no', want]);
    const late = await call('/S/Late');
    expect([late.status, late.message, late.out.length, own(late.trailers)]).toEqual([10, 'no', 1, want]);
  });

  it('logs unknown errors once and tells the client nothing', async () => {
    const { call } = await start(createGrpcServer().service('S', {
      Go: def(() => { throw new Error('secret'); }), Late: def(async function* () { yield { n: 1, s: '' }; throw new Error('secret'); }, 'server-stream'), Known: def(() => { throw new GrpcError(GrpcStatus.NOT_FOUND, 'gone'); })
    }));
    const { value, logs } = await quiet(async () => [await call('/S/Go'), await call('/S/Late'), await call('/S/Known')]);
    expect(value.map((r) => [r.status, r.message])).toEqual([[13, 'Internal error'], [13, 'Internal error'], [5, 'gone']]);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toContain('[BareJS gRPC] Unhandled error in /S/Go: Error: secret');
  });

  it('runs interceptors in order around the handler, and lets each one stop the call', async () => {
    const order: string[] = [];
    const server = createGrpcServer()
      .use(async (ctx, next) => { order.push('a'); ctx.user = 'u'; await next(); order.push('A'); })
      .use(async (ctx, next) => { order.push('b'); if (ctx.metadata.stop) throw new GrpcError(GrpcStatus.PERMISSION_DENIED, 'stop'); await next(); order.push('B'); })
      .service('S', { Go: def((_: M, ctx: GrpcContext) => { order.push(`handler ${ctx.user}`); return { n: 1, s: '' }; }) });
    const { call } = await start(server);
    expect((await call('/S/Go')).status).toBe(0);
    expect(order.splice(0)).toEqual(['a', 'b', 'handler u', 'B', 'A']);
    expect(await call('/S/Go', msg(1), { stop: '1' })).toMatchObject({ status: 7, message: 'stop' });
    expect(order).toEqual(['a', 'b']);
  });

  it('asks authorize() before anything else', async () => {
    let calls = 0;
    const asked: any[] = [];
    const { call } = await start(createGrpcServer({
      authorize: (req) => {
        asked.push([req.path, req.peerIp, req.scheme, req.headers['x-status']]);
        const status = Number(req.headers['x-status']);
        if (status === 1) throw new Error('secret');
        return status ? { ok: false, status, ...(req.headers['x-text'] ? { message: String(req.headers['x-text']) } : {}) } : { ok: true, ...(req.headers['x-user'] ? { user: 'u', state: { k: 1 } } : {}) };
      }
    }).service('S', { Go: def((_: M, ctx: GrpcContext) => { calls++; return { n: 1, s: JSON.stringify([ctx.user ?? null, ctx.state]) }; }) }));
    expect((await call('/S/Go')).out[0]!.s).toBe('[null,{}]');
    expect((await call('/S/Go', msg(1), { 'x-user': '1' })).out[0]!.s).toBe('["u",{"k":1}]');
    expect(asked[0]).toEqual(['/S/Go', '127.0.0.1', 'http', undefined]);
    for (const [status, text, code, message] of [[401, 'who', 16, 'who'], [403, '', 7, ''], [500, 'secret', 13, 'Internal error'], [502, 'secret', 13, 'Internal error'], [503, 'later', 14, 'later'], [418, 'tea', 2, 'tea']] as const) {
      const r = await call('/S/Go', msg(1), { 'x-status': String(status), ...(text ? { 'x-text': text } : {}) });
      expect([status, r.status, r.message]).toEqual([status, code, message]);
    }
    expect((await quiet(() => call('/S/Go', msg(1), { 'x-status': '1' }))).value).toMatchObject({ status: 13, message: 'Internal error' });
    expect(calls).toBe(2);
  });

  it('counts the size of the headers exactly', async () => {
    let size = 0;
    const measure = await start(createGrpcServer({ authorize: ({ headers }) => {
      size = 0;
      for (const [k, v] of Object.entries(headers)) size += k.length + 32 + (Array.isArray(v) ? v.join('').length : String(v).length);
      return { ok: true };
    } }).service('S', { Go: def((m: M) => m) }));
    const headers = { 'x-long': 'v'.repeat(500), 'set-cookie': ['a=1', 'bb=22'] };
    expect((await measure.call('/S/Go', msg(1), headers)).status).toBe(0);
    // Bun's own client counts more bytes than are there, and refuses to send a list at the limit
    const onBun = typeof (globalThis as any).Bun !== 'undefined';
    for (const [max, status] of onBun ? [[size + 100, 0]] as const : [[size, 0], [size - 1, 8]] as const) {
      const { call } = await start(createGrpcServer({ maxHeaderListBytes: max }).service('S', { Go: def((m: M) => m) }));
      // The port has the same number of digits in `:authority` on every run that matters
      const r = await call('/S/Go', msg(1), { ...headers, ':authority': `127.0.0.1:${measure.handle.port}` });
      expect([max - size, r.status, r.message]).toEqual([max - size, status, status ? 'Header list exceeds limit' : '']);
    }
  });

  it('counts the size of the headers of any client exactly, on every runtime', async () => {
    const text = (v: string) => { const b = Buffer.from(v); return Buffer.concat([b.length < 127 ? Buffer.from([b.length]) : Buffer.from([127, ((b.length - 127) & 127) | 128, (b.length - 127) >> 7]), b]); };
    const list = [[':method', 'POST'], [':scheme', 'http'], [':path', '/S/Go'], [':authority', 'localhost'], ['content-type', 'application/grpc'], ['te', 'trailers'], ['x-long', 'v'.repeat(500)], ['set-cookie', 'a=1']] as const;
    const frame = (type: number, flags: number, id: number, body: Uint8Array = new Uint8Array()) => { const h = Buffer.alloc(9); h.writeUIntBE(body.length, 0, 3); h[3] = type; h[4] = flags; h.writeUInt32BE(id, 5); return Buffer.concat([h, body]); };
    const request = Buffer.concat([
      Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n'), frame(4, 0, 0),
      frame(1, 4, 1, Buffer.concat(list.map(([k, v]) => Buffer.concat([Buffer.from([0]), text(k), text(v)])))), frame(0, 1, 1, msg(1))
    ]);
    const size = list.reduce((sum, [k, v]) => sum + k.length + v.length + 32, 0);
    for (const [max, wanted] of [[size + 1, 1], [size, 1], [size - 1, 0]] as const) {
      let calls = 0;
      const { handle } = await start(createGrpcServer({ maxHeaderListBytes: max }).service('S', { Go: def((m: M) => { calls++; return m; }) }));
      let bytes = Buffer.alloc(0);
      const socket = net.connect(handle.port, '127.0.0.1', () => socket.write(request));
      socket.on('error', () => {}).on('data', (d) => { bytes = Buffer.concat([bytes, d]); });
      cleanup.push(() => socket.destroy());
      const answered = () => { for (let at = 0; at + 9 <= bytes.length; at += 9 + bytes.readUIntBE(at, 3)) if ([1, 3, 7].includes(bytes[at + 3]!)) return true; return false; };
      // Bun refuses a list that is too long with RST_STREAM or GOAWAY, before the server sees it
      expect([max - size, await until(answered), calls]).toEqual([max - size, true, wanted]);
    }
  });

  it('stop() lets calls end, ends the others after the limit, and frees the port', async () => {
    const make = (drainTimeoutMs?: number) => {
      const seen: any[] = [];
      const server = createGrpcServer(drainTimeoutMs === undefined ? {} : { drainTimeoutMs }).service('S', { Go: def(async (m: M, ctx: GrpcContext) => {
        ctx.signal.addEventListener('abort', () => seen.push((ctx.signal.reason as any).status));
        seen.push('start');
        for (const end = Date.now() + m.n; Date.now() < end && !ctx.signal.aborted;) await later(5);
        return { n: m.n, s: m.s.repeat(100_000) };
      }) });
      return { seen, server };
    };
    const timed = async (fn: () => Promise<unknown>) => { const t = Date.now(); await fn(); return Date.now() - t; };
    const a = make();
    const one = await start(a.server);
    const reply = one.call('/S/Go', msg(120, 'x'));
    await until(() => a.seen.length);
    const took = await timed(() => one.handle.stop());
    // The reply is larger than what the connection takes at once
    expect([(await reply).status, (await reply).out[0]!.s.length, a.seen]).toEqual([0, 100_000, ['start']]);
    expect(took).toBeGreaterThan(50);
    expect(took).toBeLessThan(2000);
    expect(await timed(() => one.handle.stop())).toBeLessThan(50);
    await expect(new Promise((_, reject) => { const c = http2.connect(`http://127.0.0.1:${one.handle.port}`); c.on('error', reject); c.on('connect', () => { c.destroy(); reject(new Error('still open')); }); })).rejects.toThrow(/refused|connect/i);

    for (const [limit, arg, low, high] of [[60, undefined, 40, 1500], [5000, 0, 0, 1000], [5000, 60, 40, 1500]] as const) {
      const b = make(limit);
      const two = await start(b.server);
      void two.call('/S/Go', msg(4000));
      await until(() => b.seen.length);
      const ms = await timed(() => (arg === undefined ? b.server.stop() : b.server.stop(arg)));
      expect(ms).toBeGreaterThanOrEqual(low);
      expect(ms).toBeLessThan(high);
      expect(await until(() => b.seen.length === 2)).toBe(true);
      expect(b.seen).toEqual(['start', 14]);
    }
    const idle = await start(make().server);
    expect(await timed(() => idle.handle.stop())).toBeLessThan(1000);
  });

  it('listen() fails when the port is taken, and says where it listens', async () => {
    const { handle } = await start(createGrpcServer());
    expect([handle.host, handle.port > 0]).toEqual(['127.0.0.1', true]);
    await expect(createGrpcServer().listen(handle.port, { host: '127.0.0.1' })).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });
});

describeGrpc('grpc() in an app', () => {
  const Go = def((_: M, ctx: GrpcContext) => ({ n: 1, s: JSON.stringify([ctx.user ?? null, ctx.state]) }));
  const run = async (app: any, options: any = {}, host = '127.0.0.1') => {
    const plugin = grpc({ port: 0, services: { S: { Go } }, ...options });
    app.use(plugin);
    expect(plugin.port).toBeUndefined();
    app.listen(0, host, false);
    expect(await until(() => plugin.port)).toBe(true);
    let stopped = false;
    const stop = async (now?: boolean) => { if (!stopped) { stopped = true; await app.stop(now); } };
    const client = http2.connect(`http://127.0.0.1:${plugin.port}`);
    client.on('error', () => {});
    cleanup.push(() => stop(true), () => client.destroy());
    return { plugin, client, stop, call: (headers: any = {}, path = '/S/Go') => call(client, path, msg(1), headers) };
  };

  it('refuses a service, port or app that is not valid', () => {
    for (const name of ['', 5, undefined]) expect(() => defineService(name as any, {})).toThrow('Service name must be a non-empty string');
    for (const methods of [undefined, null, 'x']) expect(() => defineService('S', methods as any)).toThrow('Service "S" methods must be an object');
    for (const port of [-1, 65_536, 1.5, NaN, '80']) expect(() => grpc({ port: port as any, services: [] })).toThrow(`port must be an integer in 0..65535 (got ${port})`);
    const make = (options: any) => grpc({ port: 65_535, services: [defineService('a.S', { Go }), defineService('a.T', { Go })], ...options });
    expect([make({}).name, make({}).seed, make({ host: 'h', port: 0 }).seed]).toEqual(['barejs:grpc', ':65535:a.S,a.T', 'h:0:a.S,a.T']);
    expect(make({}).toProto()).toContain('service T {');
    expect(make({ services: { 'a.S': { Go } } }).toProto('a')).toContain('package a;');
    for (const app of [{}, { _createGrpcGate() {} }, { _registerCompanion() {} }]) expect(() => make({}).install(app)).toThrow('requires a full BareJS server instance');
    expect(() => make({ maxDepth: 0 })).toThrow('maxDepth must be a positive integer');
  });

  it('gives what the middleware has set to the handler, and only the middleware before it runs', async () => {
    const app = new BareJS();
    const seen: string[] = [];
    app.use((ctx: any, next: any) => {
      seen.push(ctx.req.url, ctx.req.method, ctx.req.headers.getSetCookie().join('|'), ctx.ip);
      ctx.user = 'u';
      ctx.set('k', 1);
      for (const name of ['__proto__', 'constructor', 'prototype']) ctx.store.set(name, 'bad');
      ctx.store.set(5, 'bad');
      return next();
    });
    const order: string[] = [];
    const { call, plugin } = await run(app, { interceptors: [async (_: any, next: any) => { order.push('i'); await next(); }] });
    app.use(() => new Response('later', { status: 401 }));
    const r = await call({ 'set-cookie': ['a=1', 'b=2'] });
    expect([r.status, r.out[0]!.s, order]).toEqual([0, '["u",{"user":"u","k":1}]', ['i']]);
    expect(seen).toEqual([`http://127.0.0.1:${plugin.port}/S/Go`, 'POST', 'a=1|b=2', '127.0.0.1']);
    for (const [authority, want] of [['a.test', 'a.test'], ['a.test:99999', '127.0.0.1'], ['a.test:65535', 'a.test:65535'], ['a$b', '127.0.0.1'], ['a:b:5', '127.0.0.1'], ['[::1]:5', '[::1]:5'], ['[a]', '127.0.0.1'], ['1.2.3.999', '127.0.0.1']]) {
      seen.length = 0;
      expect((await call({ ':authority': authority })).status).toBe(0);
      expect([authority, new URL(seen[0]!).host, new URL(seen[0]!).pathname]).toEqual([authority, want!, '/S/Go']);
    }
    // HTTP/2 allows `host` in the place of `:authority`
    seen.length = 0;
    expect((await call({ host: 'h.test' })).status).toBe(0);
    expect(new URL(seen[0]!).host).toBe('h.test');
  });

  it('turns the answer of a middleware into a status and a message', async () => {
    const app = new BareJS();
    app.use((ctx: any, next: any) => {
      const status = Number(ctx.req.headers.get('x-status'));
      if (!status) return next();
      const type = ctx.req.headers.get('x-type');
      return new Response(JSON.parse(ctx.req.headers.get('x-body')!), { status, statusText: 'Text', headers: type ? { 'content-type': type } : {} });
    });
    const { call } = await run(app);
    const json = 'application/json';
    for (const [status, type, body, code, message] of [
      [401, json, '{"message":"m","error":"e"}', 16, 'm'], [403, json, '{"error":"e"}', 7, 'e'], [403, json, '{"message":5}', 7, 'Text'], [403, json, 'not json', 7, 'Text'], [403, json, 'null', 7, 'Text'],
      [429, 'text/plain', '  slow down ', 8, 'slow down'], [403, 'text/plain', 'x'.repeat(300), 7, 'x'.repeat(256)], [404, 'text/plain', ' ', 5, 'Text'],
      [500, 'text/plain', 'secret', 13, 'Internal error'], [503, 'text/plain', 'secret', 14, 'Internal error'], [499, 'text/plain', 'x', 2, 'x']
    ] as const) {
      const r = await call({ 'x-status': String(status), 'x-type': type, 'x-body': JSON.stringify(body) });
      expect([status, body.slice(0, 20), r.status, r.message, r.out.length]).toEqual([status, body.slice(0, 20), code, message, 0]);
    }
  });

  it('app.stop() waits for the calls, and app.stop(true) does not', async () => {
    for (const [now, wait, low, high] of [[false, 150, 60, 3000], [true, 4000, 0, 2000]] as const) {
      let started = false;
      const { client, stop } = await run(new BareJS(), { services: { S: { Go: def(async (_: M, ctx: GrpcContext) => { started = true; for (const end = Date.now() + wait; Date.now() < end && !ctx.signal.aborted;) await later(5); return { n: 1, s: '' }; }) } } });
      const reply = call(client, '/S/Go');
      await until(() => started);
      const t = Date.now();
      await stop(now);
      expect(Date.now() - t).toBeGreaterThanOrEqual(low);
      expect(Date.now() - t).toBeLessThan(high);
      expect((await reply).status === 0).toBe(!now);
    }
  });

  it('app.stop() right after app.listen() leaves nothing that listens', async () => {
    const probe = await createGrpcServer().listen(0, { host: '127.0.0.1' });
    const { port } = probe;
    await probe.stop(0);
    const app = new BareJS();
    app.use(grpc({ port, services: { S: { Go } } }));
    app.listen(0, '127.0.0.1', false);
    await app.stop(true);
    await later(50);
    const again = await createGrpcServer().listen(port, { host: '127.0.0.1' });
    await again.stop(0);
  });

  it('a reply of middleware with status 500 does not show its text, one with 403 does', async () => {
    for (const [status, text] of [[500, 'Internal error'], [403, 'the text']] as const) {
      const app = new BareJS();
      app.use((ctx) => ctx.status(status).json({ message: 'the text' }));
      expect([status, (await (await run(app, { host: '127.0.0.1' })).call()).message]).toEqual([status, text]);
    }
  });

  it('knows a call by its :authority, whatever a host header says', async () => {
    const seen: unknown[] = [];
    const app = new BareJS();
    app.use((ctx, next) => { seen.push(ctx.req.headers.get('host'), new URL(ctx.req.url).host); return next(); });
    const own = await run(app, { host: '127.0.0.1', interceptors: [(ctx: GrpcContext, next: () => Promise<void>) => { seen.push(ctx.metadata.host); return next(); }] });
    expect((await own.call({ ':authority': 'api.test', host: 'admin.test' })).status).toBe(0);
    expect((await own.call({ ':authority': 'api.test' })).status).toBe(0);
    expect(seen).toEqual(['api.test', 'api.test', undefined, 'api.test', 'api.test', undefined]);
  });

  it('gives middleware the address of each call, and only headers that a request can have', async () => {
    const seen: Array<[path: string, names: string[]]> = [];
    const app = new BareJS();
    app.use((ctx, next) => { seen.push([new URL(ctx.req.url).pathname, [...ctx.req.headers.keys()].sort()]); return next(); });
    const own = await run(app, { host: '127.0.0.1', services: { S: { Go, Other: Go } } });
    for (const path of ['/S/Go', '/S/Other', '/S/Other', '/S/Go']) expect((await own.call({}, path)).status).toBe(0);
    expect(seen).toEqual(['/S/Go', '/S/Other', '/S/Other', '/S/Go'].map((path) => [path, ['content-type', 'host', 'te']]));
    // HTTP/2 allows `host` in the place of `:authority`: it is one name, not two
    const hosts: unknown[] = [];
    const other = new BareJS();
    other.use((ctx, next) => { hosts.push(ctx.req.headers.get('host')); return next(); });
    expect((await (await run(other, { host: '127.0.0.1' })).call({ host: 'h.test' })).status).toBe(0);
    expect(hosts).toEqual(['h.test']);
  });

  it('listens where it is told', async () => {
    const own = await run(new BareJS(), { host: '127.0.0.1', drainTimeoutMs: 50 }, 'localhost');
    expect((await own.call()).status).toBe(0);
  });
});
